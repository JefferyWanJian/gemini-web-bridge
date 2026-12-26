declare const __GWB_REVISION__: string | undefined;

function getBuildRevision(): string {
  if (typeof __GWB_REVISION__ === 'string' && /^(?:[a-f0-9]{7,40}|dev)$/i.test(__GWB_REVISION__)) {
    return __GWB_REVISION__.toLowerCase();
  }
  return 'dev';
}

import {
  DaemonToExtensionMessage,
  ExtensionToDaemonMessage,
  isHeartbeatStale,
  isLoopbackWsUrl,
  sanitizeLocalBridgeWsUrl
} from '../shared/local-bridge-protocol';
import type { AttachmentPayload, UploadTransferPayload } from '../shared/attachments';
import type { GeminiModelMode, GeminiNewChatMode, GeminiThinkingLevel } from '../shared/conversation';
import {
  AttachmentStatus,
  BridgeErrorCode,
  CompletionGateDiagnostics,
  DEFAULT_LOCAL_BRIDGE_CONFIG,
  DeliveryPhase,
  DraftAuditEvent,
  LOCAL_BRIDGE_ALARM_NAME,
  LOCAL_BRIDGE_CONFIG_KEY,
  LocalBridgeConfig,
  LocalBridgeStatus,
  SessionQueueState
} from '../shared/types';

export interface LocalBridgeHandlers {
  onAskGemini: (req: {
    requestId: string;
    prompt: string;
    targetId: string | null;
    switchModel?: GeminiModelMode;
    thinkingLevel?: GeminiThinkingLevel;
    thinkingLevelExplicit?: boolean;
    newChatMode?: GeminiNewChatMode;
    newChat: boolean;
    accountIndex?: number | null;
    preferPopup?: boolean;
    autoClearOrphanDraft?: boolean;
    autoClearBlockedReason?: string;
    timeoutMs?: number;
    files?: UploadTransferPayload[];
  }) => Promise<{ taskId: string }>;
  onCancelTask: (taskId: string) => Promise<void>;
  onResetBridge?: (opts: {
    resetId: string;
    clearQueue?: boolean;
    reason?: string;
  }) => Promise<{ clearedTaskId: string | null; clearedQueueCount: number }>;
  getQueueState: () => SessionQueueState;
}

const RECONNECT_DELAYS_MS = [2_000, 5_000, 10_000, 30_000];

export class LocalBridgeClient {
  private readonly handlers: LocalBridgeHandlers;
  private config: LocalBridgeConfig = { ...DEFAULT_LOCAL_BRIDGE_CONFIG };
  private socket: WebSocket | null = null;
  private connected = false;
  private lastError: string | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastDaemonSeenAt = 0;
  private lastPingAt = 0;

  private readonly requestToTask = new Map<string, string>();
  private readonly taskToRequest = new Map<string, string>();

  constructor(handlers: LocalBridgeHandlers) {
    this.handlers = handlers;
  }

  async init(): Promise<void> {
    await this.loadConfig();
    if (this.config.enabled && this.config.token.trim()) {
      await this.scheduleReconnectAlarm(true);
      this.connect();
    } else {
      await this.scheduleReconnectAlarm(false);
    }
  }

  async loadConfig(): Promise<LocalBridgeConfig> {
    try {
      const raw = await chrome.storage.local.get(LOCAL_BRIDGE_CONFIG_KEY);
      const saved = raw[LOCAL_BRIDGE_CONFIG_KEY] as Partial<LocalBridgeConfig> | undefined;
      const savedWsUrl =
        typeof saved?.wsUrl === 'string' && saved.wsUrl.trim()
          ? saved.wsUrl.trim()
          : DEFAULT_LOCAL_BRIDGE_CONFIG.wsUrl;
      this.config = {
        enabled: Boolean(saved?.enabled),
        wsUrl: sanitizeLocalBridgeWsUrl(savedWsUrl) || DEFAULT_LOCAL_BRIDGE_CONFIG.wsUrl,
        token: typeof saved?.token === 'string' ? saved.token.trim() : ''
      };
    } catch {
      this.config = { ...DEFAULT_LOCAL_BRIDGE_CONFIG };
    }
    return { ...this.config };
  }

  async updateConfig(next: LocalBridgeConfig): Promise<LocalBridgeStatus> {
    const rawWsUrl = next.wsUrl.trim() || DEFAULT_LOCAL_BRIDGE_CONFIG.wsUrl;
    const sanitizedWsUrl = sanitizeLocalBridgeWsUrl(rawWsUrl);
    if (!sanitizedWsUrl) {
      this.lastError = '无效的 WebSocket URL';
      return this.getStatus();
    }
    const normalized: LocalBridgeConfig = {
      enabled: Boolean(next.enabled),
      wsUrl: sanitizedWsUrl,
      token: next.token.trim()
    };

    if (normalized.enabled && !isLoopbackWsUrl(normalized.wsUrl)) {
      this.lastError = '仅允许连接本机 ws://127.0.0.1 或 ws://localhost 地址';
      return this.getStatus();
    }

    this.config = normalized;
    this.lastError = null;
    await chrome.storage.local.set({ [LOCAL_BRIDGE_CONFIG_KEY]: normalized });

    this.disconnect();
    if (normalized.enabled && normalized.token) {
      await this.scheduleReconnectAlarm(true);
      this.connect();
    } else {
      await this.scheduleReconnectAlarm(false);
    }
    return this.getStatus();
  }

  getConfig(): LocalBridgeConfig {
    return {
      ...this.config,
      wsUrl: sanitizeLocalBridgeWsUrl(this.config.wsUrl) || this.config.wsUrl
    };
  }

  private isSocketStale(now: number = Date.now()): boolean {
    if (!this.connected || !this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    return isHeartbeatStale(this.lastDaemonSeenAt, now);
  }

  getStatus(): LocalBridgeStatus {
    const snap = this.handlers.getQueueState();
    const stale = this.isSocketStale();
    return {
      enabled: this.config.enabled,
      connected: this.connected && !stale,
      stale,
      wsUrl: sanitizeLocalBridgeWsUrl(this.config.wsUrl) || this.config.wsUrl,
      lastError: stale ? '连接心跳超时，正在重连…' : this.lastError,
      activeTaskId: snap.activeTask?.taskId ?? null,
      queueLength: snap.queue.length
    };
  }

  ensureConnected(): void {
    if (!this.config.enabled || !this.config.token) {
      return;
    }
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      if (this.isSocketStale()) {
        this.markStaleAndRetry();
        return;
      }
      return;
    }
    if (this.socket && this.socket.readyState === WebSocket.CONNECTING) {
      return;
    }
    this.connect();
  }

  private markStaleAndRetry(): void {
    const ws = this.socket;
    this.socket = null;
    this.connected = false;
    this.lastDaemonSeenAt = 0;
    this.lastError = '连接心跳超时，正在重连…';
    if (ws) {
      try {
        ws.close(4000, 'heartbeat timeout');
      } catch {
        // ignore close errors
      }
    }
    this.scheduleRetry();
  }

  private async scheduleReconnectAlarm(active: boolean): Promise<void> {
    try {
      if (active) {
        await chrome.alarms.create(LOCAL_BRIDGE_ALARM_NAME, { periodInMinutes: 0.5 });
      } else {
        await chrome.alarms.clear(LOCAL_BRIDGE_ALARM_NAME);
      }
    } catch {
      // Ignore alarm errors in non-extension test environments
    }
  }

  private connect(): void {
    if (!this.config.enabled || !this.config.token) {
      return;
    }
    if (!isLoopbackWsUrl(this.config.wsUrl)) {
      this.lastError = '拒绝连接非本机 WebSocket 地址';
      return;
    }

    this.clearReconnectTimer();
    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        // ignore
      }
      this.socket = null;
    }

    const wsUrl = sanitizeLocalBridgeWsUrl(this.config.wsUrl);
    if (!wsUrl || !isLoopbackWsUrl(wsUrl)) {
      this.lastError = '无效的 WebSocket URL';
      return;
    }

    try {
      // Chrome includes the URL in failed connection diagnostics.
      const credential = Array.from(new TextEncoder().encode(this.config.token),
        byte => byte.toString(16).padStart(2, '0')).join('');
      const ws = new WebSocket(wsUrl, ['gemini-bridge', 'auth.' + credential]);
      this.socket = ws;

      ws.addEventListener('open', () => {
        if (this.socket !== ws) return;
        // A new daemon connection cannot own tasks accepted on a previous socket.
        this.taskToRequest.clear();
        this.requestToTask.clear();
        this.connected = true;
        this.lastError = null;
        this.reconnectAttempt = 0;
        this.lastDaemonSeenAt = Date.now();
        this.lastPingAt = 0;
        const version = chrome.runtime.getManifest?.().version ?? '1.2.3';
        this.send({
          type: 'HELLO',
          fixedConversations: true,
          fixedModelSwitch: true,
          fixedNewChatModelSwitch: true,
          fixedNewChatTaskMode: true,
          supportsFileUpload: true,
          orphanDraftAutoClear: true,
          extensionVersion: version,
          extensionRevision: getBuildRevision()
        });
        this.sendStatusReport();
      });

      ws.addEventListener('message', (event) => {
        if (this.socket !== ws) return;
        this.lastDaemonSeenAt = Date.now();
        const raw = typeof event.data === 'string' ? event.data : '';
        if (!raw) return;
        void this.handleDaemonMessage(raw);
      });

      ws.addEventListener('error', () => {
        if (this.socket !== ws) return;
        this.lastError = '无法连接本地桥接守护进程（请确认已启动 bridge:daemon 或本地 MCP 服务）';
      });

      ws.addEventListener('close', (ev) => {
        if (this.socket !== ws) return;
        this.connected = false;
        this.socket = null;
        this.lastDaemonSeenAt = 0;
        if (ev.code === 4001 || ev.code === 1008) {
          this.lastError = '认证失败：请检查扩展中的 Bridge Token 是否与本地一致';
        } else if (!this.lastError) {
          this.lastError = `连接已断开 (code ${ev.code})`;
        }
        this.scheduleRetry();
      });
    } catch (err) {
      this.connected = false;
      this.lastError = err instanceof Error ? err.message : String(err);
      this.scheduleRetry();
    }
  }

  private disconnect(): void {
    this.clearReconnectTimer();
    this.connected = false;
    if (this.socket) {
      const ws = this.socket;
      this.socket = null;
      try {
        ws.close(1000, 'config updated');
      } catch {
        // ignore
      }
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleRetry(): void {
    if (!this.config.enabled || !this.config.token) {
      return;
    }
    this.clearReconnectTimer();
    const delay =
      RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)] ?? 30_000;
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private send(msg: ExtensionToDaemonMessage): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return;
    }
    try {
      this.socket.send(JSON.stringify(msg));
    } catch {
      // ignore send errors on closing socket
    }
  }

  sendStatusReport(): void {
    const snap = this.handlers.getQueueState();
    this.send({
      type: 'STATUS_REPORT',
      activeTaskId: snap.activeTask?.taskId ?? null,
      queueLength: snap.queue.length
    });
  }

  private async handleDaemonMessage(raw: string): Promise<void> {
    let msg: DaemonToExtensionMessage;
    try {
      msg = JSON.parse(raw) as DaemonToExtensionMessage;
    } catch {
      return;
    }

    switch (msg.type) {
      case 'HELLO_ACK':
        return;

      case 'PING': {
        this.lastPingAt = Date.now();
        const snap = this.handlers.getQueueState();
        this.send({
          type: 'PONG',
          ts: msg.ts,
          activeTaskId: snap.activeTask?.taskId ?? null,
          queueLength: snap.queue.length
        });
        return;
      }

      case 'GET_STATUS':
        this.sendStatusReport();
        return;

      case 'RESET_BRIDGE': {
        let clearedTaskId: string | null = null;
        let clearedQueueCount = 0;
        if (this.handlers.onResetBridge) {
          const res = await this.handlers.onResetBridge({
            resetId: msg.resetId,
            clearQueue: msg.clearQueue,
            reason: msg.reason
          });
          clearedTaskId = res.clearedTaskId;
          clearedQueueCount = res.clearedQueueCount;
        } else {
          const snap = this.handlers.getQueueState();
          if (snap.activeTask?.taskId) {
            clearedTaskId = snap.activeTask.taskId;
            await this.handlers.onCancelTask(snap.activeTask.taskId);
          }
        }
        this.taskToRequest.clear();
        this.requestToTask.clear();
        const snap = this.handlers.getQueueState();
        this.send({
          type: 'RESET_ACK',
          resetId: msg.resetId,
          clearedTaskId,
          clearedQueueCount,
          activeTaskId: snap.activeTask?.taskId ?? null,
          queueLength: snap.queue.length
        });
        this.sendStatusReport();
        return;
      }

      case 'ASK_GEMINI': {
        if (msg.targetId === undefined || msg.newChat !== (msg.targetId === null)) {
          this.send({ type: 'TASK_ERROR', requestId: msg.requestId, taskId: null,
            code: 'CONVERSATION_NAVIGATION_FAILED', message: 'Upgrade daemon' });
          return;
        }
        const originSocket = this.socket;
        try {
          const { taskId } = await this.handlers.onAskGemini({
            requestId: msg.requestId,
            prompt: msg.prompt,
            targetId: msg.targetId,
            switchModel: msg.switchModel,
            ...(msg.thinkingLevel !== undefined ? { thinkingLevel: msg.thinkingLevel } : {}),
            ...(msg.thinkingLevelExplicit !== undefined ? { thinkingLevelExplicit: msg.thinkingLevelExplicit } : {}),
            ...(msg.newChatMode !== undefined ? { newChatMode: msg.newChatMode } : {}),
            newChat: msg.newChat,
            accountIndex: msg.accountIndex,
            preferPopup: msg.preferPopup,
            ...(msg.autoClearOrphanDraft === true ? { autoClearOrphanDraft: true } : {}),
            ...(msg.autoClearBlockedReason ? { autoClearBlockedReason: msg.autoClearBlockedReason } : {}),
            timeoutMs: msg.timeoutMs,
            ...(Array.isArray(msg.files) && msg.files.length > 0 ? { files: msg.files } : {})
          });
          if (!originSocket || originSocket !== this.socket) {
            await this.handlers.onCancelTask(taskId);
            return;
          }
          this.requestToTask.set(msg.requestId, taskId);
          this.taskToRequest.set(taskId, msg.requestId);
          this.send({
            type: 'TASK_ACCEPTED',
            requestId: msg.requestId,
            taskId
          });
          this.sendStatusReport();
        } catch (err) {
          this.send({
            type: 'TASK_ERROR',
            requestId: msg.requestId,
            taskId: null,
            code: 'INTERNAL_ERROR',
            message: err instanceof Error ? err.message : String(err)
          });
        }
        return;
      }

      case 'CANCEL_REQUEST': {
        const taskId = this.requestToTask.get(msg.requestId) ?? msg.taskId ?? null;
        if (taskId) {
          await this.handlers.onCancelTask(taskId);
          this.cleanupMapping(taskId);
        }
        this.sendStatusReport();
        return;
      }
    }
  }

  private cleanupMapping(taskId: string): string | null {
    const requestId = this.taskToRequest.get(taskId) ?? null;
    if (requestId) {
      this.taskToRequest.delete(taskId);
      this.requestToTask.delete(requestId);
    }
    return requestId;
  }

  notifyChunk(taskId: string, text: string, diagnostics?: CompletionGateDiagnostics): void {
    const requestId = this.taskToRequest.get(taskId);
    if (!requestId) return;
    this.send({
      type: 'TASK_CHUNK',
      requestId,
      taskId,
      text,
      ...(diagnostics ? { diagnostics } : {})
    });
  }

  ownsTask(taskId: string): boolean {
    return this.connected && this.taskToRequest.has(taskId);
  }

  notifyConversation(taskId: string, conversationId: string): void {
    const requestId = this.taskToRequest.get(taskId);
    if (requestId) this.send({ type: 'TASK_CONVERSATION', requestId, conversationId });
  }

  notifyDone(
    taskId: string,
    finalText: string,
    modelLabel: string | null,
    attachments?: AttachmentPayload[],
    attachmentError?: string,
    conversationId?: string,
    attachmentStatus?: AttachmentStatus
  ): void {
    const requestId = this.cleanupMapping(taskId);
    if (!requestId) {
      this.sendStatusReport();
      return;
    }
    const payload: ExtensionToDaemonMessage = {
      type: 'TASK_DONE',
      conversationId,
      requestId,
      taskId,
      finalText,
      modelLabel
    };
    if (Array.isArray(attachments) && attachments.length > 0) {
      payload.attachments = attachments;
    }
    if (attachmentStatus) {
      payload.attachmentStatus = attachmentStatus;
    }
    if (attachmentError) {
      payload.attachmentError = attachmentError;
    }
    this.send(payload);
    this.sendStatusReport();
  }

  notifyError(
    taskId: string,
    code: BridgeErrorCode,
    message: string,
    diagnostics?: Record<string, unknown>,
    phase?: DeliveryPhase
  ): void {
    const requestId = this.cleanupMapping(taskId);
    if (!requestId) {
      this.sendStatusReport();
      return;
    }
    this.send({
      type: 'TASK_ERROR',
      requestId,
      taskId,
      code,
      message,
      ...(phase ? { phase } : {}),
      ...(diagnostics ? { diagnostics } : {})
    });
    this.sendStatusReport();
  }

  notifyDraftAudit(taskId: string, audit: DraftAuditEvent): void {
    const requestId = this.taskToRequest.get(taskId);
    if (!requestId) return;
    this.send({
      type: 'TASK_DRAFT_AUDIT',
      requestId,
      taskId,
      audit
    });
  }

  notifyEmergencyStop(): void {
    for (const [taskId, requestId] of this.taskToRequest.entries()) {
      this.send({
        type: 'TASK_ERROR',
        requestId,
        taskId,
        code: 'CANCELLED',
        message: '用户触发了紧急熔断停止'
      });
    }
    this.taskToRequest.clear();
    this.requestToTask.clear();
    this.sendStatusReport();
  }
}
