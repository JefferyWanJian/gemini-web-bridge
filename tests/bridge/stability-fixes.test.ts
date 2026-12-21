// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionStorageAdapter, SessionTaskStore } from '../../src/background/task-store';
import { LocalBridgeClient } from '../../src/background/local-bridge';
import { GeminiAdapter, GeminiAdapterError } from '../../src/content/gemini/adapter';
import { GeminiTaskTracker } from '../../src/content/gemini/task-tracker';
import { readInputText } from '../../src/content/gemini/human-sim';
import geminiHtml from '../fixtures/gemini-dom.html?raw';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const daemonMod: any = await import('../../bridge/daemon.mjs');

class MiniEmitter {
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  on(event: string, fn: (...args: unknown[]) => void): this {
    const arr = this.listeners.get(event) ?? [];
    arr.push(fn);
    this.listeners.set(event, arr);
    return this;
  }

  emit(event: string, ...args: unknown[]): boolean {
    const arr = this.listeners.get(event) ?? [];
    for (const fn of arr) fn(...args);
    return arr.length > 0;
  }
}

const activeDaemons: Array<{ stop: () => Promise<void> }> = [];

afterEach(async () => {
  vi.useRealTimers();
  while (activeDaemons.length > 0) {
    await activeDaemons.pop()?.stop();
  }
});

function createMemoryStorage(): SessionStorageAdapter {
  const map = new Map<string, unknown>();
  return {
    async get(key: string) {
      return map.has(key) ? { [key]: structuredClone(map.get(key)) } : {};
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) {
        map.set(k, structuredClone(v));
      }
    }
  };
}

function createInMemoryHttpCall(daemon: {
  handleHttpRequest: (req: unknown, res: unknown) => Promise<void>;
}) {
  const encoder = new TextEncoder();
  return async (
    path: string,
    opts: { method?: string; headers?: Record<string, string>; body?: string } = {}
  ): Promise<{ status: number; text: () => Promise<string>; json: () => Promise<any> }> => {
    const req = Object.assign(new MiniEmitter(), {
      method: opts.method ?? 'GET',
      url: path,
      headers: Object.fromEntries(
        Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
      ),
      destroy: () => undefined
    });
    let statusCode = 200;
    const chunks: string[] = [];
    let ended = false;
    let resolveEnd!: () => void;
    const endPromise = new Promise<void>((r) => {
      resolveEnd = r;
    });
    const res = {
      get writableEnded() {
        return ended;
      },
      writeHead(code: number) {
        statusCode = code;
      },
      write(chunk: string | Uint8Array) {
        chunks.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
      },
      end(chunk?: string | Uint8Array) {
        if (chunk !== undefined) {
          chunks.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
        }
        ended = true;
        resolveEnd();
      }
    };
    const handlerPromise = daemon.handleHttpRequest(req, res);
    queueMicrotask(() => {
      if (opts.body) req.emit('data', encoder.encode(opts.body));
      req.emit('end');
    });
    await Promise.all([handlerPromise, endPromise]);
    const bodyText = chunks.join('');
    return {
      status: statusCode,
      text: async () => bodyText,
      json: async () => JSON.parse(bodyText)
    };
  };
}

function createMockSocket(options: {
  onMessage?: (send: (obj: unknown) => void, msg: any) => void;
} = {}) {
  const emitter = new MiniEmitter();
  const sentToExtension: any[] = [];
  const ws = Object.assign(emitter, {
    isOpen: true,
    ping: () => true,
    close(closeCode = 1000, reason = 'closed') {
      if (!this.isOpen) return;
      this.isOpen = false;
      emitter.emit('close', closeCode, reason);
    },
    sendJson(obj: unknown) {
      sentToExtension.push(obj);
      options.onMessage?.((reply) => emitter.emit('message', JSON.stringify(reply)), obj);
      return true;
    }
  });
  return { ws, sentToExtension };
}

describe('Item 32 stability fixes — Issue 3 (lock TTL, cancel, status & reset)', () => {
  it('auto-reclaims expired active task in GeminiTaskTracker and supports force clear', () => {
    const tracker = new GeminiTaskTracker(4, 1000);
    expect(tracker.begin('t_stuck', 1000, 100)).toEqual({ action: 'start' });
    expect(tracker.begin('t_stuck', 1000, 500)).toEqual({ action: 'duplicate_active' });
    expect(tracker.getActiveState(1099).activeTaskId).toBe('t_stuck');
    expect(tracker.reclaimIfExpired(1100)).toBe('t_stuck');
    expect(tracker.active).toBeNull();

    tracker.begin('t_force', 60_000, 2000);
    tracker.clearActive('other_id', true);
    expect(tracker.active).toBeNull();
  });

  it('forceReset clears active task and queue in SessionTaskStore and reconcile catches missing deadlineAt', async () => {
    const storage = createMemoryStorage();
    const store = new SessionTaskStore(storage);
    const first = await store.enqueue({
      sourceTabId: -1,
      conversationId: 'local:1',
      prompt: 'Q1',
      trigger: 'local_bridge',
      newChat: false,
      timeoutMs: 10_000,
      nowMs: 1000
    });
    await store.enqueue({
      sourceTabId: -1,
      conversationId: 'local:2',
      prompt: 'Q2',
      trigger: 'local_bridge',
      newChat: false,
      timeoutMs: 10_000,
      nowMs: 1100
    });

    const reset = await store.forceReset({ clearQueue: true, reason: 'manual_reset' });
    expect(reset.abortedTaskId).toBe(first.task.taskId);
    expect(reset.clearedQueueCount).toBe(1);
    expect(reset.state.activeTask).toBeNull();
    expect(reset.state.queue).toHaveLength(0);
    expect(reset.state.generationEpoch).toBe(2);

    // Missing deadlineAt falls back to startedAt + timeoutMs
    const stuck = await store.enqueue({
      sourceTabId: -1,
      conversationId: 'local:3',
      prompt: 'Q3',
      trigger: 'local_bridge',
      newChat: false,
      timeoutMs: 10_000,
      nowMs: 5000
    });
    const raw = (await storage.get('geminiBridgeSessionState')) as {
      geminiBridgeSessionState: { activeTask: { deadlineAt: number | null } };
    };
    raw.geminiBridgeSessionState.activeTask.deadlineAt = null;
    await storage.set(raw);
    const reloaded = new SessionTaskStore(storage);
    await reloaded.load();
    const rec = await reloaded.reconcileState(15_001, async () => true);
    expect(rec.state.activeTask).toBeNull();
    expect(rec.state.lastCompletedTask?.taskId).toBe(stuck.task.taskId);
    expect(rec.state.lastCompletedTask?.errorCode).toBe('TIMEOUT');
  });

  it('exposes authenticated /v1/bridge/status & /v1/bridge/reset, updates lock on PONG, and never leaks tokens', async () => {
    const token = 'test-auth-token-stability';
    const daemon = daemonMod.createBridgeDaemon({
      ephemeral: true,
      token,
      minIntervalMs: 0,
      heartbeatIntervalMs: 1000,
      heartbeatTimeoutMs: 5000
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);

    // Unauthorized access rejected
    expect((await invoke('/v1/bridge/status')).status).toBe(401);
    expect((await invoke('/v1/bridge/reset', { method: 'POST', body: '{}' })).status).toBe(401);

    const { ws, sentToExtension } = createMockSocket({
      onMessage: (send, msg) => {
        if (msg.type === 'RESET_BRIDGE') {
          send({
            type: 'RESET_ACK',
            resetId: msg.resetId,
            clearedTaskId: 'task_stale_99',
            clearedQueueCount: 0,
            activeTaskId: null,
            queueLength: 0
          });
        }
      }
    });
    daemon.attachExtensionSocket(ws);
    ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));

    // PONG piggybacks activeTaskId & queueLength
    ws.emit(
      'message',
      JSON.stringify({
        type: 'PONG',
        ts: Date.now(),
        activeTaskId: 'task_stale_99',
        queueLength: 0
      })
    );

    const statusRes = await invoke('/v1/bridge/status', {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(statusRes.status).toBe(200);
    const statusText = await statusRes.text();
    const statusJson = JSON.parse(statusText);
    expect(statusJson.lockState.extensionQueueState.activeTaskId).toBe('task_stale_99');
    expect(statusJson.lockState.extensionLockStale).toBe(true);
    expect(statusText).not.toContain(token);

    const resetRes = await invoke('/v1/bridge/reset', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ clear_queue: true, reason: 'test_stuck_lock' })
    });
    expect(resetRes.status).toBe(200);
    const resetJson = await resetRes.json();
    expect(resetJson).toMatchObject({
      ok: true,
      extensionAcked: true,
      extensionReset: { clearedTaskId: 'task_stale_99', clearedQueueCount: 0 },
      after: {
        activeRequestId: null,
        daemonQueueLength: 0,
        extensionQueueState: { activeTaskId: null, queueLength: 0 },
        extensionLockStale: false
      }
    });
    expect(sentToExtension.some((m) => m.type === 'RESET_BRIDGE')).toBe(true);
  });

  it('sends taskId hint on CANCEL_REQUEST timeout and keeps read-only status responsive during busy request', async () => {
    const token = 'test-auth-token-busy';
    const daemon = daemonMod.createBridgeDaemon({
      ephemeral: true,
      token,
      minIntervalMs: 0,
      minRequestTimeoutMs: 20,
      acceptTimeoutMs: 1000,
      heartbeatIntervalMs: 1000,
      heartbeatTimeoutMs: 5000
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);
    const { ws, sentToExtension } = createMockSocket({
      onMessage: (send, msg) => {
        if (msg.type === 'ASK_GEMINI') {
          send({ type: 'TASK_ACCEPTED', requestId: msg.requestId, taskId: 'task_slow_1' });
        }
      }
    });
    daemon.attachExtensionSocket(ws);
    ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));

    const slowPromise = invoke('/bridge/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'slow task', new_chat: true, timeout_ms: 80 })
    });

    await new Promise((r) => setTimeout(r, 15));

    // Read-only status endpoint does NOT block behind active request
    const statusRes = await invoke('/v1/bridge/status', {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(statusRes.status).toBe(200);
    expect((await statusRes.json()).lockState.activeRequestTaskId).toBe('task_slow_1');

    // fail_if_busy returns explicit 503 BRIDGE_BUSY immediately instead of hanging
    const busyRes = await invoke('/bridge/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'second', new_chat: true, fail_if_busy: true })
    });
    expect(busyRes.status).toBe(503);
    expect(await busyRes.json()).toMatchObject({ ok: false, code: 'BRIDGE_BUSY' });

    const slowRes = await slowPromise;
    expect(slowRes.status).toBe(504);
    const cancelMsg = sentToExtension.find((m) => m.type === 'CANCEL_REQUEST');
    expect(cancelMsg).toMatchObject({
      type: 'CANCEL_REQUEST',
      taskId: 'task_slow_1',
      reason: 'timeout'
    });
  });
});

describe('Item 32 stability fixes — Issue 2 (video timeout chain & attachmentStatus)', () => {
  it('raises server.requestTimeout above MAX_TIMEOUT_MS and defaults video prompts to 300s', () => {
    expect(daemonMod.resolveRequestTimeoutMs({ prompt: '请用 Veo 生成一段视频' })).toBe(300_000);
    expect(daemonMod.resolveRequestTimeoutMs({ model: 'veo-video' })).toBe(300_000);
    expect(daemonMod.resolveRequestTimeoutMs({ explicitTimeoutMs: 360_000, prompt: 'video' })).toBe(360_000);
    expect(daemonMod.resolveRequestTimeoutMs({ model: 'gemini-web-thinking' })).toBe(600_000);
    expect(daemonMod.resolveRequestTimeoutMs({ prompt: 'hello' })).toBe(120_000);

    const daemon = daemonMod.createBridgeDaemon({ ephemeral: true, token: 't' });
    activeDaemons.push(daemon);
    expect(daemon.server.requestTimeout).toBeGreaterThan(600_000);
  });

  it('forwards structured attachmentStatus on /bridge/ask, /v1/chat/completions, and SSE final chunk', async () => {
    const token = 'test-attach-status';
    const daemon = daemonMod.createBridgeDaemon({
      ephemeral: true,
      token,
      minIntervalMs: 0,
      heartbeatIntervalMs: 1000,
      heartbeatTimeoutMs: 5000
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);
    let nextStatus = 'pending';
    let nextError = '媒体仍在生成或未就绪（等待超时），已保留文本回复';
    const { ws } = createMockSocket({
      onMessage: (send, msg) => {
        if (msg.type === 'ASK_GEMINI') {
          send({
            type: 'TASK_DONE',
            requestId: msg.requestId,
            taskId: 'task_att_1',
            conversationId: '0123456789abcdef',
            finalText: '正在生成视频...',
            modelLabel: 'Gemini',
            attachmentStatus: nextStatus,
            attachmentError: nextError
          });
        }
      }
    });
    daemon.attachExtensionSocket(ws);
    ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));

    const askRes = await invoke('/bridge/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: '生成视频', new_chat: true })
    });
    expect(askRes.status).toBe(200);
    expect(await askRes.json()).toMatchObject({
      ok: true,
      attachmentStatus: 'pending',
      attachmentError: nextError
    });

    nextStatus = 'missing';
    nextError = '检测到媒体生成语境或节点但未提取到附件';
    const v1Res = await invoke('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-web',
        messages: [{ role: 'user', content: 'generate a video' }],
        stream: false
      })
    });
    const v1Json = await v1Res.json();
    expect(v1Json.attachmentStatus).toBe('missing');
    expect(v1Json.choices[0].message.attachmentStatus).toBe('missing');

    const sseRes = await invoke('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-web',
        messages: [{ role: 'user', content: 'generate a video' }],
        stream: true
      })
    });
    expect(await sseRes.text()).toContain('"attachmentStatus":"missing"');
  });

  it('reports attachmentStatus=missing when a media-intended prompt yields no attachments', async () => {
    vi.useFakeTimers();
    const id = '9acb5a00c90ff7f3';
    const url = `https://gemini.google.com/u/0/app/${id}`;
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const sendBtn = doc.querySelector('.send-button') as HTMLButtonElement;
    sendBtn.addEventListener('click', () => {
      const response = doc.createElement('model-response');
      const content = doc.createElement('message-content');
      content.textContent = '已完成处理';
      response.append(content, doc.createElement('message-actions'));
      doc.querySelector('infinite-scroller')!.append(response);
      doc.querySelector('.ql-editor')!.replaceChildren();
    });

    let capturedStatus: string | undefined;
    let capturedError: string | undefined;
    const adapter = new GeminiAdapter(doc, () => url);
    const p = adapter.sendAndStream('请生成一段海边日落视频', {
      route: { id, accountIndex: 0 },
      newChat: false,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      onAttachmentStatus: (s) => {
        capturedStatus = s;
      },
      onAttachmentError: (e) => {
        capturedError = e;
      },
      humanDelayRange: [10, 10],
      throttleMs: 10,
      completionStableMs: 30,
      mediaReadyTimeoutMs: 0
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(await p).toBe('已完成处理');
    expect(capturedStatus).toBe('missing');
    expect(capturedError).toContain('未提取到附件');
  });
});

describe('Item 32 stability fixes — Issue 1 (safe 409 draft metadata) & Issue 5 (error taxonomy)', () => {
  it('returns safe draft fingerprint metadata without raw draft text and distinguishes bridge-owned vs human drafts', async () => {
    vi.useFakeTimers();
    const id = '9acb5a00c90ff7f3';
    const url = `https://gemini.google.com/u/0/app/${id}`;
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const editor = doc.querySelector('.ql-editor') as HTMLElement;
    const sendBtn = doc.querySelector('.send-button') as HTMLButtonElement;

    // 1. Human draft -> isBridgeOwned: false, raw text never echoed, draft preserved
    editor.textContent = 'HUMAN_PRIVATE_NOTE_123';
    const adapter = new GeminiAdapter(doc, () => url);
    const humanErr = await adapter
      .sendAndStream('scheduled prompt', {
        route: { id, accountIndex: 0 },
        newChat: false,
        signal: new AbortController().signal,
        onDelta: vi.fn(),
        humanDelayRange: [10, 10]
      })
      .then(() => null, (e: unknown) => e as GeminiAdapterError);

    expect(humanErr?.code).toBe('DRAFT_PRESENT');
    expect(humanErr?.diagnostics).toMatchObject({
      isBridgeOwned: false,
      draftLength: 'HUMAN_PRIVATE_NOTE_123'.length
    });
    expect(typeof humanErr?.diagnostics?.draftHash).toBe('string');
    expect((humanErr?.diagnostics?.draftHash as string).length).toBe(16);
    expect(JSON.stringify(humanErr?.diagnostics)).not.toContain('HUMAN_PRIVATE_NOTE_123');
    expect(readInputText(editor)).toBe('HUMAN_PRIVATE_NOTE_123');

    // 2. Failed bridge inject where clear fails -> next different prompt sees isBridgeOwned: true
    editor.replaceChildren();
    sendBtn.disabled = true;
    const origReplace = editor.replaceChildren.bind(editor);
    editor.replaceChildren = () => undefined;

    const failPromise = adapter
      .sendAndStream('bridge-owned-text', {
        route: { id, accountIndex: 0 },
        newChat: false,
        signal: new AbortController().signal,
        onDelta: vi.fn(),
        humanDelayRange: [10, 10],
        throttleMs: 10,
        completionStableMs: 30
      })
      .then(() => null, (e: unknown) => e as GeminiAdapterError);
    await vi.advanceTimersByTimeAsync(2000);
    const injectErr = await failPromise;
    expect(injectErr?.code).toBe('INJECT_VERIFY_FAILED');

    const owned409 = await adapter
      .sendAndStream('different-next-prompt', {
        route: { id, accountIndex: 0 },
        newChat: false,
        signal: new AbortController().signal,
        onDelta: vi.fn(),
        humanDelayRange: [10, 10]
      })
      .then(() => null, (e: unknown) => e as GeminiAdapterError);
    expect(owned409?.code).toBe('DRAFT_PRESENT');
    expect(owned409?.diagnostics?.isBridgeOwned).toBe(true);
    expect(owned409?.diagnostics?.draftHash).toBe(owned409?.diagnostics?.bridgeDraftHash);
    expect(typeof owned409?.diagnostics?.bridgeDraftTimestamp).toBe('string');
    expect(JSON.stringify(owned409?.diagnostics)).not.toContain('bridge-owned-text');
    editor.replaceChildren = origReplace;
  });

  it('differentiates SELECTOR_MISMATCH (user queries present, 0 assistant nodes) and TAB_SLEEPING', async () => {
    vi.useFakeTimers();
    const id = '2ea905a6947d9480';
    const url = `https://gemini.google.com/u/0/app/${id}`;

    // SELECTOR_MISMATCH case matching real 2026-12-20 log pattern
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelector('model-response')!.remove();
    const uq = doc.createElement('user-query');
    uq.textContent = 'previous user question';
    doc.querySelector('infinite-scroller')!.append(uq);

    const p1 = new GeminiAdapter(doc, () => url).sendAndStream('hi', {
      route: { id, accountIndex: 0 },
      newChat: false,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10]
    });
    const check1 = expect(p1).rejects.toMatchObject({
      code: 'SELECTOR_MISMATCH',
      diagnostics: {
        reason: 'selector_mismatch_with_user_queries',
        userQueryCount: 1,
        rawModelResponseCount: 0
      }
    });
    await vi.advanceTimersByTimeAsync(11_000);
    await check1;

    // TAB_SLEEPING case when document.visibilityState === 'hidden'
    const docHidden = new DOMParser().parseFromString(geminiHtml, 'text/html');
    docHidden.querySelector('model-response')!.remove();
    Object.defineProperty(docHidden, 'visibilityState', { value: 'hidden', configurable: true });
    const p2 = new GeminiAdapter(docHidden, () => url).sendAndStream('hi', {
      route: { id, accountIndex: 0 },
      newChat: false,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10]
    });
    const check2 = expect(p2).rejects.toMatchObject({
      code: 'TAB_SLEEPING',
      diagnostics: {
        reason: 'tab_hidden_or_throttled',
        documentVisibilityState: 'hidden'
      }
    });
    await vi.advanceTimersByTimeAsync(11_000);
    await check2;

    // HTTP status mapping check
    expect(daemonMod.mapTaskErrorStatus('BRIDGE_BUSY')).toBe(503);
    expect(daemonMod.mapTaskErrorStatus('TAB_SLEEPING')).toBe(503);
    expect(daemonMod.mapTaskErrorStatus('SELECTOR_MISMATCH')).toBe(502);
    expect(daemonMod.mapTaskErrorStatus('CONVERSATION_SWITCH_TIMEOUT')).toBe(504);
    expect(daemonMod.mapTaskErrorStatus('EXTENSION_DISCONNECTED')).toBe(503);
    expect(daemonMod.mapTaskErrorStatus('EXTENSION_STALE')).toBe(503);
  });

  it('LocalBridgeClient piggybacks queue state on PONG, handles RESET_BRIDGE, and refreshes status on cancel/error', async () => {
    const sent: any[] = [];
    const listeners = new Map<string, Array<(ev?: any) => void>>();
    const mockWs = {
      readyState: 1,
      addEventListener(type: string, fn: (ev?: any) => void) {
        const arr = listeners.get(type) ?? [];
        arr.push(fn);
        listeners.set(type, arr);
      },
      send(raw: string) {
        sent.push(JSON.parse(raw));
      },
      close() {
        this.readyState = 3;
      }
    };
    const origWs = globalThis.WebSocket;
    const origChrome = (globalThis as any).chrome;
    let activeTaskId: string | null = 'task_stuck_77';
    let queueLength = 1;
    const cancelled: string[] = [];

    (globalThis as any).WebSocket = class {
      static OPEN = 1;
      static CONNECTING = 0;
      constructor() {
        return mockWs;
      }
    };
    (globalThis as any).chrome = {
      storage: { local: { get: async () => ({}), set: async () => undefined } },
      alarms: { create: async () => undefined, clear: async () => undefined },
      runtime: { getManifest: () => ({ version: '1.2.3' }) }
    };

    try {
      const client = new LocalBridgeClient({
        onAskGemini: async () => ({ taskId: 'task_new' }),
        onCancelTask: async (taskId) => {
          cancelled.push(taskId);
          activeTaskId = null;
          queueLength = 0;
        },
        onResetBridge: async () => {
          const prev = activeTaskId;
          const prevQueue = queueLength;
          activeTaskId = null;
          queueLength = 0;
          return { clearedTaskId: prev, clearedQueueCount: prevQueue };
        },
        getQueueState: () =>
          ({
            version: 1,
            generationEpoch: 1,
            activeTask: activeTaskId ? ({ taskId: activeTaskId } as any) : null,
            queue: Array.from({ length: queueLength }, (_, i) => ({ taskId: `q${i}` }) as any),
            lastCompletedTask: null
          })
      });

      await client.updateConfig({
        enabled: true,
        wsUrl: 'ws://127.0.0.1:18765/ws',
        token: 'dummy-local-token'
      });
      for (const fn of listeners.get('open') ?? []) fn();

      // PING -> PONG piggybacks activeTaskId and queueLength
      for (const fn of listeners.get('message') ?? []) {
        fn({ data: JSON.stringify({ type: 'PING', ts: 123 }) });
      }
      await Promise.resolve();
      expect(sent.find((m) => m.type === 'PONG')).toMatchObject({
        type: 'PONG',
        ts: 123,
        activeTaskId: 'task_stuck_77',
        queueLength: 1
      });

      // CANCEL_REQUEST with taskId hint (even without requestToTask mapping) cancels and emits STATUS_REPORT
      sent.length = 0;
      for (const fn of listeners.get('message') ?? []) {
        fn({ data: JSON.stringify({ type: 'CANCEL_REQUEST', requestId: 'req_missing', taskId: 'task_stuck_77' }) });
      }
      await new Promise((r) => setTimeout(r, 10));
      expect(cancelled).toEqual(['task_stuck_77']);
      expect(sent.some((m) => m.type === 'STATUS_REPORT' && m.activeTaskId === null && m.queueLength === 0)).toBe(true);

      // RESET_BRIDGE invokes handler, sends RESET_ACK and STATUS_REPORT
      activeTaskId = 'task_stuck_88';
      queueLength = 2;
      sent.length = 0;
      for (const fn of listeners.get('message') ?? []) {
        fn({ data: JSON.stringify({ type: 'RESET_BRIDGE', resetId: 'rst_1', clearQueue: true }) });
      }
      await new Promise((r) => setTimeout(r, 10));
      expect(sent.find((m) => m.type === 'RESET_ACK')).toMatchObject({
        type: 'RESET_ACK',
        resetId: 'rst_1',
        clearedTaskId: 'task_stuck_88',
        clearedQueueCount: 2,
        activeTaskId: null,
        queueLength: 0
      });
      expect(sent.some((m) => m.type === 'STATUS_REPORT' && m.activeTaskId === null)).toBe(true);

      // notifyError for an unmapped task still emits STATUS_REPORT
      sent.length = 0;
      client.notifyError('task_unmapped', 'TIMEOUT', 'expired');
      expect(sent.some((m) => m.type === 'STATUS_REPORT')).toBe(true);
    } finally {
      globalThis.WebSocket = origWs;
      (globalThis as any).chrome = origChrome;
    }
  });
});
