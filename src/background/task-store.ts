import type { AttachmentDescriptor } from '../shared/attachments';
import {
  AttachmentStatus,
  BridgeErrorCode,
  GeminiWindowMode,
  LIMITS,
  SESSION_STATE_KEY,
  SessionQueueState,
  SessionTask
} from '../shared/types';
import { resolveTimeoutMs } from './tab-manager';

export interface SessionStorageAdapter {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface EnqueueInput {
  sourceTabId: number;
  conversationId: string;
  prompt: string;
  trigger: 'slash' | 'review' | 'auto' | 'local_bridge';
  route?: import('../shared/conversation').GeminiRoute;
  newChat: boolean;
  timeoutMs?: number;
  nowMs?: number;
}

export interface TransitionResult {
  state: SessionQueueState;
  nextToRun: SessionTask | null;
  abortedTaskId?: string | null;
  abortedGeminiTabId?: number | null;
}

function createInitialState(): SessionQueueState {
  return {
    version: 1,
    generationEpoch: 1,
    activeTask: null,
    queue: [],
    lastCompletedTask: null
  };
}

function generateTaskId(nowMs: number): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `task_${nowMs}_${rand}`;
}

export class SessionTaskStore {
  private readonly storage: SessionStorageAdapter;
  private state: SessionQueueState = createInitialState();
  private loaded = false;
  private opQueue: Promise<unknown> = Promise.resolve();

  constructor(storage: SessionStorageAdapter) {
    this.storage = storage;
  }

  /**
   * Serializes all state reads/mutations/persists to eliminate MV3 concurrent
   * read-modify-write lost updates between GEMINI_CHUNK, CANCEL_TASK, and reconcileState.
   */
  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opQueue.then(fn, fn);
    this.opQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private async loadUnlocked(): Promise<void> {
    const raw = await this.storage.get(SESSION_STATE_KEY);
    const saved = raw[SESSION_STATE_KEY] as SessionQueueState | undefined;
    if (saved && saved.version === 1) {
      this.state = {
        version: 1,
        generationEpoch: saved.generationEpoch ?? 1,
        activeTask: saved.activeTask ?? null,
        queue: Array.isArray(saved.queue) ? saved.queue : [],
        lastCompletedTask: saved.lastCompletedTask ?? null
      };
    } else {
      this.state = createInitialState();
    }
    this.loaded = true;
  }

  private async ensureLoadedUnlocked(): Promise<void> {
    if (!this.loaded) {
      await this.loadUnlocked();
    }
  }

  private async persistUnlocked(): Promise<void> {
    await this.storage.set({ [SESSION_STATE_KEY]: structuredClone(this.state) });
  }

  load(): Promise<SessionQueueState> {
    return this.runExclusive(async () => {
      await this.loadUnlocked();
      return this.getSnapshot();
    });
  }

  getSnapshot(): SessionQueueState {
    return structuredClone(this.state);
  }

  enqueue(input: EnqueueInput): Promise<{ task: SessionTask; shouldDispatchImmediately: boolean }> {
    return this.runExclusive(async () => {
      await this.ensureLoadedUnlocked();
      const nowMs = input.nowMs ?? Date.now();
      const requestedTimeout =
        typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
          ? Math.min(Math.max(5_000, Math.floor(input.timeoutMs)), LIMITS.THINKING_TIMEOUT_MS)
          : LIMITS.STANDARD_TIMEOUT_MS;
      const task: SessionTask = {
        taskId: generateTaskId(nowMs),
        sourceTabId: input.sourceTabId,
        conversationId: input.conversationId,
        generationEpoch: this.state.generationEpoch,
        prompt: input.prompt,
        trigger: input.trigger,
        route: input.route,
        newChat: input.newChat,
        status: 'queued',
        geminiTabId: null,
        windowMode: null,
        modelLabel: null,
        timeoutMs: requestedTimeout,
        createdAt: nowMs,
        startedAt: null,
        deadlineAt: null,
        latestChunk: '',
        finalText: null,
        errorCode: null,
        errorMessage: null
      };

      let shouldDispatchImmediately = false;
      if (!this.state.activeTask) {
        task.status = 'running';
        task.startedAt = nowMs;
        task.deadlineAt = nowMs + task.timeoutMs;
        this.state.activeTask = task;
        shouldDispatchImmediately = true;
      } else {
        this.state.queue.push(task);
      }

      await this.persistUnlocked();
      return { task: structuredClone(task), shouldDispatchImmediately };
    });
  }

  bindGeminiTab(
    taskId: string,
    geminiTabId: number,
    windowMode: GeminiWindowMode,
    nowMs: number = Date.now()
  ): Promise<SessionTask | null> {
    return this.runExclusive(async () => {
      await this.ensureLoadedUnlocked();
      const active = this.state.activeTask;
      if (!active || active.taskId !== taskId || active.status !== 'running') {
        return null;
      }
      active.geminiTabId = geminiTabId;
      active.windowMode = windowMode;
      active.startedAt = active.startedAt ?? nowMs;
      active.deadlineAt = nowMs + active.timeoutMs;
      await this.persistUnlocked();
      return structuredClone(active);
    });
  }

  markTaskDispatched(
    taskId: string,
    nowMs: number = Date.now()
  ): Promise<SessionTask | null> {
    return this.runExclusive(async () => {
      await this.ensureLoadedUnlocked();
      const active = this.state.activeTask;
      if (!active || active.taskId !== taskId || active.status !== 'running') {
        return null;
      }
      if (active.route && active.dispatchedAt != null) return null;
      active.dispatchedAt = nowMs;
      await this.persistUnlocked();
      return structuredClone(active);
    });
  }

  updateModelAndTimeout(
    taskId: string,
    modelLabel: string,
    nowMs: number = Date.now()
  ): Promise<SessionTask | null> {
    return this.runExclusive(async () => {
      await this.ensureLoadedUnlocked();
      const active = this.state.activeTask;
      if (!active || active.taskId !== taskId || active.status !== 'running') {
        return null;
      }
      active.modelLabel = modelLabel;
      active.timeoutMs = Math.max(active.timeoutMs, resolveTimeoutMs(modelLabel));
      active.deadlineAt = (active.startedAt ?? nowMs) + active.timeoutMs;
      await this.persistUnlocked();
      return structuredClone(active);
    });
  }

  publishChunk(taskId: string, chunkText: string): Promise<boolean> {
    return this.runExclusive(async () => {
      await this.ensureLoadedUnlocked();
      const active = this.state.activeTask;
      if (!active || active.taskId !== taskId || active.status !== 'running') {
        return false;
      }
      active.latestChunk = chunkText;
      await this.persistUnlocked();
      return true;
    });
  }

  private promoteNextUnlocked(nowMs: number): SessionTask | null {
    const next = this.state.queue.shift() ?? null;
    if (next) {
      next.status = 'running';
      next.startedAt = nowMs;
      next.deadlineAt = nowMs + next.timeoutMs;
      this.state.activeTask = next;
    } else {
      this.state.activeTask = null;
    }
    return next ? structuredClone(next) : null;
  }

  private async failTaskUnlocked(
    taskId: string,
    code: BridgeErrorCode,
    message: string,
    nowMs: number
  ): Promise<TransitionResult> {
    const active = this.state.activeTask;
    if (!active || active.taskId !== taskId || active.status !== 'running') {
      return { state: this.getSnapshot(), nextToRun: null };
    }
    active.status = 'failed';
    active.errorCode = code;
    active.errorMessage = message;
    this.state.lastCompletedTask = structuredClone(active);

    const nextToRun = this.promoteNextUnlocked(nowMs);
    await this.persistUnlocked();
    return { state: this.getSnapshot(), nextToRun };
  }

  completeTask(
    taskId: string,
    finalText: string,
    attachmentsOrNow?: AttachmentDescriptor[] | number,
    nowMs: number = Date.now(),
    attachmentStatus?: AttachmentStatus
  ): Promise<TransitionResult> {
    return this.runExclusive(async () => {
      await this.ensureLoadedUnlocked();
      const active = this.state.activeTask;
      if (!active || active.taskId !== taskId || active.status !== 'running') {
        return { state: this.getSnapshot(), nextToRun: null };
      }
      const attachments = Array.isArray(attachmentsOrNow) ? attachmentsOrNow : undefined;
      const effectiveNow = typeof attachmentsOrNow === 'number' ? attachmentsOrNow : nowMs;
      active.status = 'completed';
      active.finalText = finalText;
      active.latestChunk = finalText;
      if (attachments && attachments.length > 0) {
        active.attachments = attachments;
      }
      if (attachmentStatus) {
        active.attachmentStatus = attachmentStatus;
      }
      this.state.lastCompletedTask = structuredClone(active);

      const nextToRun = this.promoteNextUnlocked(effectiveNow);
      await this.persistUnlocked();
      return { state: this.getSnapshot(), nextToRun };
    });
  }

  failTask(
    taskId: string,
    code: BridgeErrorCode,
    message: string,
    nowMs: number = Date.now()
  ): Promise<TransitionResult> {
    return this.runExclusive(async () => {
      await this.ensureLoadedUnlocked();
      return this.failTaskUnlocked(taskId, code, message, nowMs);
    });
  }

  cancelTask(taskId: string, nowMs: number = Date.now()): Promise<TransitionResult> {
    return this.runExclusive(async () => {
      await this.ensureLoadedUnlocked();
      const active = this.state.activeTask;
      if (active && active.taskId === taskId && active.status === 'running') {
        const abortedGeminiTabId = active.geminiTabId;
        active.status = 'cancelled';
        active.errorCode = 'CANCELLED';
        active.errorMessage = 'Task cancelled by user';
        this.state.lastCompletedTask = structuredClone(active);
        const nextToRun = this.promoteNextUnlocked(nowMs);
        await this.persistUnlocked();
        return {
          state: this.getSnapshot(),
          nextToRun,
          abortedTaskId: taskId,
          abortedGeminiTabId
        };
      }

      const idx = this.state.queue.findIndex((t) => t.taskId === taskId);
      if (idx !== -1) {
        this.state.queue.splice(idx, 1);
        await this.persistUnlocked();
      }
      return { state: this.getSnapshot(), nextToRun: null };
    });
  }

  emergencyStop(): Promise<TransitionResult> {
    return this.forceReset({ clearQueue: true, reason: 'Emergency stop triggered' });
  }

  forceReset(
    opts: { clearQueue?: boolean; reason?: string } = {}
  ): Promise<TransitionResult & { clearedQueueCount: number }> {
    return this.runExclusive(async () => {
      await this.ensureLoadedUnlocked();
      const clearQueue = opts.clearQueue !== false;
      const reason = opts.reason || 'Bridge state reset';
      this.state.generationEpoch += 1;
      let abortedTaskId: string | null = null;
      let abortedGeminiTabId: number | null = null;

      if (this.state.activeTask) {
        abortedTaskId = this.state.activeTask.taskId;
        abortedGeminiTabId = this.state.activeTask.geminiTabId;
        this.state.activeTask.status = 'cancelled';
        this.state.activeTask.errorCode = 'CANCELLED';
        this.state.activeTask.errorMessage = reason;
        this.state.lastCompletedTask = structuredClone(this.state.activeTask);
        this.state.activeTask = null;
      }

      const clearedQueueCount = clearQueue ? this.state.queue.length : 0;
      let nextToRun: SessionTask | null = null;
      if (clearQueue) {
        this.state.queue = [];
      } else if (this.state.queue.length > 0) {
        nextToRun = this.promoteNextUnlocked(Date.now());
      }
      await this.persistUnlocked();
      return {
        state: this.getSnapshot(),
        nextToRun,
        abortedTaskId,
        abortedGeminiTabId,
        clearedQueueCount
      };
    });
  }

  handleTabClosedOrNavigated(
    tabId: number,
    code: 'GEMINI_TAB_CLOSED' | 'TAB_NAVIGATED',
    nowMs: number = Date.now()
  ): Promise<TransitionResult> {
    return this.runExclusive(async () => {
      await this.ensureLoadedUnlocked();
      this.state.queue = this.state.queue.filter((t) => t.sourceTabId !== tabId);

      const active = this.state.activeTask;
      if (active && (active.geminiTabId === tabId || active.sourceTabId === tabId)) {
        const reason =
          code === 'GEMINI_TAB_CLOSED'
            ? 'Gemini 工作标签页已被关闭，任务已中止'
            : 'Gemini 工作标签页发生刷新或跳转，任务已中止';
        return this.failTaskUnlocked(active.taskId, code, reason, nowMs);
      }

      await this.persistUnlocked();
      return { state: this.getSnapshot(), nextToRun: null };
    });
  }

  reconcileState(
    nowMs: number,
    isTabAlive: (tabId: number) => Promise<boolean>
  ): Promise<TransitionResult> {
    return this.runExclusive(async () => {
      await this.ensureLoadedUnlocked();
      const active = this.state.activeTask;
      if (!active) {
        if (this.state.queue.length > 0) {
          const nextToRun = this.promoteNextUnlocked(nowMs);
          await this.persistUnlocked();
          return { state: this.getSnapshot(), nextToRun };
        }
        return { state: this.getSnapshot(), nextToRun: null };
      }

      const effectiveDeadline =
        active.deadlineAt ??
        (active.startedAt !== null ? active.startedAt + active.timeoutMs : active.createdAt + active.timeoutMs);
      if (effectiveDeadline !== null && nowMs >= effectiveDeadline) {
        return this.failTaskUnlocked(
          active.taskId,
          'TIMEOUT',
          `任务超过最大等待时间 (${Math.round(active.timeoutMs / 1000)}s)`,
          nowMs
        );
      }

      if (active.geminiTabId !== null) {
        const alive = await isTabAlive(active.geminiTabId);
        if (!alive) {
          return this.failTaskUnlocked(
            active.taskId,
            'GEMINI_TAB_CLOSED',
            'SW 恢复对账发现 Gemini 标签页已关闭，已自动解锁队列',
            nowMs
          );
        }
      }

      return { state: this.getSnapshot(), nextToRun: null };
    });
  }
}
