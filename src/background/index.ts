import type { AttachmentDescriptor, UploadTransferPayload } from '../shared/attachments';
import {
  BridgeCommand,
  BridgeErrorCode,
  DeliveryPhase,
  LIMITS,
  LOCAL_BRIDGE_ALARM_NAME,
  LOCAL_BRIDGE_SOURCE_TAB_ID,
  SessionTask,
  WATCHDOG_ALARM_NAME
} from '../shared/types';
import { ensureGeminiContentReady, isMissingReceiverError } from './content-readiness';
import { LocalBridgeClient } from './local-bridge';
import { ensureGeminiTab, isGeminiChatUrl } from './tab-manager';
import { createNavigationMismatchError, waitForTabComplete } from './navigation';
import { pageId } from '../shared/conversation';
import { SessionTaskStore } from './task-store';

const GEMINI_ORIGIN = 'https://gemini.google.com';

const store = new SessionTaskStore({
  get: (key) => chrome.storage.session.get(key),
  set: (items) => chrome.storage.session.set(items)
});

// Tracks tabs currently undergoing initial dispatch loading so tabs.onUpdated
// does not falsely abort a newly created Gemini tab before EXECUTE_ON_GEMINI.
const dispatchingGeminiTabs = new Set<number>();

// Keeps inbound upload bytes strictly in memory so chrome.storage.session
// quota (10 MiB in MV3) is never exceeded by binary attachment payloads.
const pendingTaskUploads = new Map<string, UploadTransferPayload[]>();

const localBridge = new LocalBridgeClient({
  onAskGemini: async (req) => {
    const prevActive = store.getSnapshot().activeTask;
    const reconciled = await store.reconcileState(Date.now(), isTabAlive);
    notifyLocalBridgeIfTaskFailed(prevActive, reconciled.state.lastCompletedTask);
    const { task, shouldDispatchImmediately } = await store.enqueue({
      sourceTabId: LOCAL_BRIDGE_SOURCE_TAB_ID,
      conversationId: `local:${req.requestId}`,
      prompt: req.prompt,
      trigger: 'local_bridge',
      route: {
        id: req.targetId,
        switchModel: req.switchModel,
        ...(req.thinkingLevel !== undefined ? { thinkingLevel: req.thinkingLevel } : {}),
        ...(req.thinkingLevelExplicit !== undefined ? { thinkingLevelExplicit: req.thinkingLevelExplicit } : {}),
        ...(req.newChatMode !== undefined ? { newChatMode: req.newChatMode } : {}),
        accountIndex: req.accountIndex ?? 0,
        preferPopup: req.preferPopup
      },
      ...(req.autoClearOrphanDraft === true ? { autoClearOrphanDraft: true } : {}),
      ...(req.autoClearBlockedReason ? { autoClearBlockedReason: req.autoClearBlockedReason } : {}),
      newChat: req.newChat,
      timeoutMs: req.timeoutMs
    });
    if (Array.isArray(req.files) && req.files.length > 0) {
      pendingTaskUploads.set(task.taskId, req.files);
    }
    if (shouldDispatchImmediately) {
      void dispatchToGemini(task, {
        accountIndex: req.accountIndex,
        preferPopup: req.preferPopup ?? true
      });
    } else if (reconciled.nextToRun) {
      void dispatchToGemini(reconciled.nextToRun);
    }
    return { taskId: task.taskId };
  },
  onCancelTask: async (taskId) => {
    pendingTaskUploads.delete(taskId);
    const res = await store.cancelTask(taskId);
    await sendAbortToGemini(res.abortedGeminiTabId, res.abortedTaskId, true);
    if (res.abortedGeminiTabId !== null && res.abortedGeminiTabId !== undefined) {
      dispatchingGeminiTabs.delete(res.abortedGeminiTabId);
    }
    if (res.nextToRun) {
      void dispatchToGemini(res.nextToRun);
    }
  },
  onResetBridge: async ({ clearQueue, reason }) => {
    pendingTaskUploads.clear();
    const res = await store.forceReset({ clearQueue, reason });
    dispatchingGeminiTabs.clear();
    await sendAbortToGemini(res.abortedGeminiTabId, res.abortedTaskId, true);
    if (!res.nextToRun) {
      await chrome.alarms.clear(WATCHDOG_ALARM_NAME);
    } else {
      void dispatchToGemini(res.nextToRun);
    }
    return {
      clearedTaskId: res.abortedTaskId ?? null,
      clearedQueueCount: res.clearedQueueCount
    };
  },
  getQueueState: () => store.getSnapshot()
});

function isGeminiOriginUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    return new URL(url).origin === GEMINI_ORIGIN;
  } catch {
    return false;
  }
}

async function isTabAlive(tabId: number): Promise<boolean> {
  try {
    const tab = await chrome.tabs.get(tabId);
    return isGeminiOriginUrl(tab?.url);
  } catch {
    return false;
  }
}

function getReadinessApis() {
  return {
    tabs: { get: (tabId: number) => chrome.tabs.get(tabId) },
    sendMessage: (tabId: number, message: BridgeCommand) =>
      chrome.tabs.sendMessage(tabId, message) as Promise<unknown>,
    scripting: chrome.scripting
      ? {
          executeScript: (injection: { target: { tabId: number }; files: string[] }) =>
            chrome.scripting.executeScript({
              target: injection.target,
              files: injection.files
            })
        }
      : undefined,
    timeoutMs: 2_000,
    retries: 6,
    retryDelayMs: 200
  };
}

async function sendWithRetry(tabId: number, command: BridgeCommand, attempts = 4): Promise<void> {
  let lastErr: unknown = null;
  for (let i = 0; i < attempts; i++) {
    try {
      await chrome.tabs.sendMessage(tabId, command);
      return;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (!isMissingReceiverError(err)) {
        throw err;
      }
      if (i === attempts - 1) break;
      const recovery = await ensureGeminiContentReady(tabId, getReadinessApis());
      if (!recovery.ready) {
        throw Object.assign(
          new Error(
            `Gemini 页面内容脚本未就绪（${recovery.reason ?? 'unresponsive'}）：${recovery.error ?? '页面未响应'}`
          ),
          { code: 'PAGE_UNRESPONSIVE' }
        );
      }
      await new Promise((r) => setTimeout(r, 250 * (i + 1)));
    }
  }
  throw Object.assign(
    lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? '发送任务失败')),
    { code: 'PAGE_UNRESPONSIVE' }
  );
}

async function dispatchToGemini(
  task: SessionTask,
  opts: { accountIndex?: number | null; preferPopup?: boolean } = {}
): Promise<void> {
  let boundTabId: number | null = null;
  let routedIpcDispatched = false;
  try {
    if (task.trigger === 'local_bridge' && !task.route) throw new Error('Legacy local task stopped');
    await chrome.alarms.create(WATCHDOG_ALARM_NAME, {
      periodInMinutes: LIMITS.ALARM_PERIOD_MINUTES
    });

    const target = await ensureGeminiTab(
      { tabs: chrome.tabs, windows: chrome.windows },
      {
        ...opts,
        ...(task.route ? { route: task.route, preferPopup: task.route.preferPopup } : {}),
        newChat: task.newChat,
        // Occluded popups can stall after the first response chunk on macOS.
        focusPopup: task.trigger === 'local_bridge'
      }
    );
    boundTabId = target.tabId;
    dispatchingGeminiTabs.add(target.tabId);

    await store.bindGeminiTab(task.taskId, target.tabId, target.mode);
    await waitForTabComplete(target.tabId, task.route);
    const preReadyTab = await chrome.tabs.get(target.tabId).catch(() => null);
    if (preReadyTab?.discarded) {
      throw Object.assign(
        new Error('Gemini 标签页已被浏览器休眠/丢弃，请激活标签页后重试'),
        { code: 'TAB_SLEEPING', diagnostics: { stage: 'wait_ready', tabDiscarded: true } }
      );
    }

    const readiness = await ensureGeminiContentReady(target.tabId, getReadinessApis());
    if (!readiness.ready) {
      throw Object.assign(
        new Error(
          `Gemini 页面内容脚本未就绪（${readiness.reason ?? 'unresponsive'}）：${readiness.error ?? '页面未响应'}`
        ),
        { code: 'PAGE_UNRESPONSIVE' }
      );
    }

    const pendingFiles = pendingTaskUploads.get(task.taskId);
    const command: BridgeCommand = {
      type: task.route ? 'EXECUTE_FIXED_V2' : 'EXECUTE_ON_GEMINI',
      payload: {
        taskId: task.taskId,
        route: task.route,
        ...(task.autoClearOrphanDraft === true ? { autoClearOrphanDraft: true } : {}),
        ...(task.autoClearBlockedReason ? { autoClearBlockedReason: task.autoClearBlockedReason } : {}),
        prompt: task.prompt,
        newChat: task.newChat,
        timeoutMs: task.timeoutMs,
        ...(pendingFiles && pendingFiles.length > 0 ? { files: pendingFiles } : {})
      }
    };
    if (task.route) {
      const tab = await chrome.tabs.get(target.tabId);
      if (tab.pendingUrl || pageId(tab.url ?? '', task.route.accountIndex) !== task.route.id) {
        throw createNavigationMismatchError(task.route, tab, 'post_ready_check');
      }
      // Mark before IPC. Lost acknowledgement must never replay a submission.
      if (!await store.markTaskDispatched(task.taskId)) {
        pendingTaskUploads.delete(task.taskId);
        return;
      }
      routedIpcDispatched = true;
      if (store.getSnapshot().activeTask?.taskId !== task.taskId) {
        pendingTaskUploads.delete(task.taskId);
        return;
      }
      if (!localBridge.ownsTask(task.taskId)) throw new Error('Request connection lost');
      const reply = await chrome.tabs.sendMessage(target.tabId, command);
      pendingTaskUploads.delete(task.taskId);
      if (!reply?.ok) throw new Error('Fixed conversation receiver unavailable');
    } else {
      await sendWithRetry(target.tabId, command);
      pendingTaskUploads.delete(task.taskId);
      await store.markTaskDispatched(task.taskId);
    }
  } catch (err) {
    pendingTaskUploads.delete(task.taskId);
    const message = err instanceof Error ? err.message : String(err);
    const errCode =
      err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
    const failureCode: BridgeErrorCode =
      errCode === 'TAB_SLEEPING'
        ? 'TAB_SLEEPING'
        : errCode === 'PAGE_UNRESPONSIVE'
          ? 'PAGE_UNRESPONSIVE'
          : errCode === 'SELECTOR_MISMATCH'
            ? 'SELECTOR_MISMATCH'
            : errCode === 'CONVERSATION_SWITCH_TIMEOUT'
              ? 'CONVERSATION_SWITCH_TIMEOUT'
              : task.route
                ? 'CONVERSATION_NAVIGATION_FAILED'
                : 'INTERNAL_ERROR';
    const errMsg =
      failureCode === 'PAGE_UNRESPONSIVE'
        ? `Gemini 页面未响应：${message}`
        : failureCode === 'TAB_SLEEPING'
          ? message
          : `无法连接 Gemini 标签页：${message}`;
    const diagnostics =
      err && typeof err === 'object' && 'diagnostics' in err &&
      err.diagnostics && typeof err.diagnostics === 'object'
        ? (err.diagnostics as Record<string, unknown>)
        : undefined;
    const failurePhase: DeliveryPhase = routedIpcDispatched ? 'indeterminate' : 'pre_submit';
    const res = await store.failTask(task.taskId, failureCode, errMsg);
    localBridge.notifyError(task.taskId, failureCode, errMsg, diagnostics, failurePhase);
    if (res.nextToRun) {
      await dispatchToGemini(res.nextToRun);
    }
  } finally {
    if (boundTabId !== null) {
      dispatchingGeminiTabs.delete(boundTabId);
    }
  }
}

async function sendAbortToGemini(
  tabId: number | null | undefined,
  taskId: string | null | undefined,
  force = false
): Promise<void> {
  if (typeof tabId !== 'number' || (!taskId && !force)) {
    return;
  }
  const cmd: BridgeCommand = {
    type: 'ABORT_ON_GEMINI',
    payload: { taskId: taskId ?? '', ...(force ? { force: true } : {}) }
  };
  await chrome.tabs.sendMessage(tabId, cmd).catch(() => undefined);
}

function notifyLocalBridgeIfTaskFailed(prevActive: SessionTask | null, nextLastCompleted: SessionTask | null): void {
  if (!prevActive || !nextLastCompleted || prevActive.taskId !== nextLastCompleted.taskId) {
    return;
  }
  if (nextLastCompleted.status === 'failed' || nextLastCompleted.status === 'cancelled') {
    localBridge.notifyError(
      nextLastCompleted.taskId,
      nextLastCompleted.errorCode ?? 'INTERNAL_ERROR',
      nextLastCompleted.errorMessage ?? 'Task aborted'
    );
  }
}

async function failTaskAndContinue(
  taskId: string,
  code: BridgeErrorCode,
  message: string,
  phase?: DeliveryPhase
): Promise<void> {
  const res = await store.failTask(taskId, code, message);
  localBridge.notifyError(taskId, code, message, undefined, phase);
  if (res.nextToRun) {
    await dispatchToGemini(res.nextToRun);
  }
}

// Reconcile state synchronously enqueued on SW cold start; all handlers await bootPromise first
const bootPromise = store
  .reconcileState(Date.now(), isTabAlive)
  .then(async (res) => {
    await localBridge.init();
    let nextToRun = res.nextToRun;
    const active = res.state.activeTask;
    if (nextToRun) {
      await dispatchToGemini(nextToRun);
      return;
    }
    if (active && active.geminiTabId !== null) {
      const readiness = await ensureGeminiContentReady(active.geminiTabId, getReadinessApis());
      if (readiness.ready && readiness.taskId === active.taskId) {
        // The content script is still executing this task (SW wake, not a tab reload).
      } else if (!active.dispatchedAt) {
        // The prompt was never confirmed as submitted to the page, so dispatching is safe.
        await dispatchToGemini(active);
      } else {
        const reason = readiness.ready
          ? '扩展重载后原任务的内容脚本状态已丢失，已停止该任务以避免重复生成，请重新发起'
          : `扩展重载或页面失联后内容脚本未就绪（${readiness.reason ?? 'unresponsive'}），已停止该任务以避免重复生成`;
        const fail = await store.failTask(active.taskId, 'PAGE_UNRESPONSIVE', reason);
        localBridge.notifyError(active.taskId, 'PAGE_UNRESPONSIVE', reason, undefined, 'indeterminate');
        if (fail.nextToRun) nextToRun = fail.nextToRun;
      }
    } else if (active && active.geminiTabId === null && !active.dispatchedAt) {
      await dispatchToGemini(active);
    }
    if (nextToRun) {
      await dispatchToGemini(nextToRun);
    }
  });

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === LOCAL_BRIDGE_ALARM_NAME) {
    void bootPromise.then(() => localBridge.ensureConnected());
    return;
  }
  if (alarm.name !== WATCHDOG_ALARM_NAME) {
    return;
  }
  void bootPromise
    .then(async () => {
      const prevActive = store.getSnapshot().activeTask;
      const res = await store.reconcileState(Date.now(), isTabAlive);
      notifyLocalBridgeIfTaskFailed(prevActive, res.state.lastCompletedTask);
      if (prevActive?.taskId !== res.state.activeTask?.taskId) {
        localBridge.sendStatusReport();
      }
      if (res.nextToRun) {
        await dispatchToGemini(res.nextToRun);
      }
      if (!res.state.activeTask && res.state.queue.length === 0) {
        await chrome.alarms.clear(WATCHDOG_ALARM_NAME);
      }
      localBridge.ensureConnected();
    });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  dispatchingGeminiTabs.delete(tabId);
  void bootPromise
    .then(async () => {
      const prevActive = store.getSnapshot().activeTask;
      const res = await store.handleTabClosedOrNavigated(tabId, 'GEMINI_TAB_CLOSED');
      notifyLocalBridgeIfTaskFailed(prevActive, res.state.lastCompletedTask);
      if (res.nextToRun) {
        await dispatchToGemini(res.nextToRun);
      }
    });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  const leftGeminiOrigin = typeof changeInfo.url === 'string' && !isGeminiChatUrl(changeInfo.url);
  const checkDocument = changeInfo.status === 'complete' && !dispatchingGeminiTabs.has(tabId);
  if (!leftGeminiOrigin && !checkDocument) {
    return;
  }
  void bootPromise.then(async () => {
    const snapshot = store.getSnapshot();
    if (snapshot.activeTask?.geminiTabId === tabId) {
      const prevActive = snapshot.activeTask;
      // Gemini assigns a conversation URL via history.pushState on the first reply.
      // Only a replaced document loses its running content-script task.
      if (!leftGeminiOrigin) {
        const readiness = await ensureGeminiContentReady(tabId, getReadinessApis());
        if (readiness.ready && readiness.taskId === prevActive.taskId) return;
        if (store.getSnapshot().activeTask?.taskId !== prevActive.taskId) return;
        if (readiness.ready && !prevActive.dispatchedAt) {
          void dispatchToGemini(prevActive);
          return;
        }
        const reason = readiness.ready
          ? '扩展重载或页面刷新导致原任务内容脚本状态丢失，已停止该任务以避免重复生成'
          : `Gemini 页面未响应（${readiness.reason ?? 'unresponsive'}），已停止当前任务`;
        await failTaskAndContinue(
          prevActive.taskId,
          'PAGE_UNRESPONSIVE',
          reason,
          prevActive.dispatchedAt ? 'indeterminate' : 'pre_submit'
        );
        return;
      }
      const res = await store.handleTabClosedOrNavigated(tabId, 'TAB_NAVIGATED');
      notifyLocalBridgeIfTaskFailed(prevActive, res.state.lastCompletedTask);
      if (res.nextToRun) {
        await dispatchToGemini(res.nextToRun);
      }
    }
  });
});

chrome.runtime.onMessage.addListener((message: BridgeCommand, sender, sendResponse) => {
  const handle = async (): Promise<unknown> => {
    await bootPromise;
    switch (message.type) {
      case 'GET_MY_TAB_ID': {
        return { ok: true, tabId: sender.tab?.id ?? null };
      }

      case 'GET_LOCAL_BRIDGE_STATUS': {
        return {
          ok: true,
          status: localBridge.getStatus(),
          config: localBridge.getConfig()
        };
      }

      case 'UPDATE_LOCAL_BRIDGE_CONFIG': {
        const status = await localBridge.updateConfig(message.payload);
        return { ok: true, status, config: localBridge.getConfig() };
      }

      case 'SUBMIT_TASK': {
        const sourceTabId = sender.tab?.id;
        if (typeof sourceTabId !== 'number') {
          return { ok: false, error: 'Missing source tab id' };
        }
        const { task, shouldDispatchImmediately } = await store.enqueue({
          sourceTabId,
          conversationId: message.payload.conversationId,
          prompt: message.payload.prompt,
          trigger: message.payload.trigger,
          newChat: message.payload.newChat
        });
        if (shouldDispatchImmediately) {
          void dispatchToGemini(task, {
            accountIndex: message.payload.accountIndex,
            preferPopup: message.payload.preferPopup
          });
        }
        return { ok: true, task };
      }

      case 'CANCEL_TASK': {
        const res = await store.cancelTask(message.payload.taskId);
        localBridge.notifyError(message.payload.taskId, 'CANCELLED', 'Task cancelled by user');
        await sendAbortToGemini(res.abortedGeminiTabId, res.abortedTaskId);
        if (res.nextToRun) {
          void dispatchToGemini(res.nextToRun);
        }
        return { ok: true };
      }

      case 'EMERGENCY_STOP': {
        const res = await store.emergencyStop();
        localBridge.notifyEmergencyStop();
        await sendAbortToGemini(res.abortedGeminiTabId, res.abortedTaskId);
        await chrome.alarms.clear(WATCHDOG_ALARM_NAME);
        return { ok: true, generationEpoch: res.state.generationEpoch };
      }

      case 'GEMINI_CONVERSATION': {
        const active = store.getSnapshot().activeTask;
        if (!active?.route || sender.tab?.id !== active.geminiTabId || active.taskId !== message.payload.taskId) {
          return { ok: false };
        }
        localBridge.notifyConversation(active.taskId, message.payload.conversationId);
        return { ok: true };
      }

      case 'GEMINI_STARTED': {
        const active = store.getSnapshot().activeTask;
        if (!active || sender.tab?.id !== active.geminiTabId) {
          return { ok: false, error: 'Untrusted Gemini sender tab' };
        }
        await store.updateModelAndTimeout(message.payload.taskId, message.payload.modelLabel);
        return { ok: true };
      }

      case 'GEMINI_CHUNK': {
        const active = store.getSnapshot().activeTask;
        if (!active || sender.tab?.id !== active.geminiTabId) {
          return { ok: false, error: 'Untrusted Gemini sender tab' };
        }
        if (message.payload.text) {
          await store.publishChunk(message.payload.taskId, message.payload.text);
        }
        localBridge.notifyChunk(
          message.payload.taskId,
          message.payload.text,
          message.payload.diagnostics
        );
        return { ok: true };
      }

      case 'GEMINI_DONE': {
        const active = store.getSnapshot().activeTask;
        if (!active || sender.tab?.id !== active.geminiTabId) {
          return { ok: false, error: 'Untrusted Gemini sender tab' };
        }
        const modelLabel = active.modelLabel;
        const attachments = Array.isArray(message.payload.attachments)
          ? message.payload.attachments
          : [];
        const attachmentDescriptors: AttachmentDescriptor[] = attachments.map((item) => ({
          filename: item.filename,
          mimeType: item.mimeType,
          size: item.size,
          ...(item.kind ? { kind: item.kind } : {}),
          ...(item.source ? { source: item.source } : {}),
          ...(typeof item.responseIndex === 'number' ? { responseIndex: item.responseIndex } : {}),
          ...(typeof item.order === 'number' ? { order: item.order } : {})
        }));
        const attachmentStatus = message.payload.attachmentStatus;
        const attachmentError =
          typeof message.payload.attachmentError === 'string' && message.payload.attachmentError.trim()
            ? message.payload.attachmentError.trim()
            : undefined;
        const res = await store.completeTask(
          message.payload.taskId,
          message.payload.finalText,
          attachmentDescriptors,
          Date.now(),
          attachmentStatus
        );
        localBridge.notifyDone(
          message.payload.taskId,
          message.payload.finalText,
          modelLabel,
          attachments,
          attachmentError,
          message.payload.conversationId,
          attachmentStatus
        );
        if (res.nextToRun) {
          void dispatchToGemini(res.nextToRun);
        }
        return { ok: true };
      }

      case 'GEMINI_DRAFT_AUDIT': {
        const active = store.getSnapshot().activeTask;
        if (!active || sender.tab?.id !== active.geminiTabId || active.taskId !== message.payload.taskId) {
          return { ok: false, error: 'Untrusted Gemini sender tab' };
        }
        localBridge.notifyDraftAudit(message.payload.taskId, message.payload.audit);
        return { ok: true };
      }

      case 'GEMINI_ERROR': {
        const active = store.getSnapshot().activeTask;
        if (!active || sender.tab?.id !== active.geminiTabId) {
          return { ok: false, error: 'Untrusted Gemini sender tab' };
        }
        const res = await store.failTask(
          message.payload.taskId,
          message.payload.code,
          message.payload.message
        );
        localBridge.notifyError(
          message.payload.taskId,
          message.payload.code,
          message.payload.message,
          message.payload.diagnostics,
          message.payload.phase
        );
        if (res.nextToRun) {
          void dispatchToGemini(res.nextToRun);
        }
        return { ok: true };
      }

      default:
        return { ok: false };
    }
  };

  void handle().then(sendResponse);
  return true;
});
