// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const daemonMod: any = await import('../../bridge/daemon.mjs');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const eventBusMod: any = await import('../../bridge/event-bus.mjs');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const circuitMod: any = await import('../../bridge/circuit-breaker.mjs');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mcpMod: any = await import('../../bridge/mcp-server.mjs');

class MiniEmitter {
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  on(event: string, fn: (...args: unknown[]) => void): this {
    const arr = this.listeners.get(event) ?? [];
    arr.push(fn);
    this.listeners.set(event, arr);
    return this;
  }

  off(event: string, fn: (...args: unknown[]) => void): this {
    const arr = this.listeners.get(event);
    if (!arr) return this;
    const idx = arr.indexOf(fn);
    if (idx !== -1) arr.splice(idx, 1);
    return this;
  }

  removeListener(event: string, fn: (...args: unknown[]) => void): this {
    return this.off(event, fn);
  }

  emit(event: string, ...args: unknown[]): boolean {
    const arr = [...(this.listeners.get(event) ?? [])];
    for (const fn of arr) fn(...args);
    return arr.length > 0;
  }
}

const tempDirs: string[] = [];
const activeDaemons: Array<{ stop: () => Promise<void> }> = [];

function makeTempDir(prefix = 'gwb-resilience-events-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop();
    await d?.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createInMemoryHttpCall(daemon: { handleHttpRequest: (req: unknown, res: unknown) => Promise<void> }) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  return async (
    path: string,
    opts: { method?: string; headers?: Record<string, string>; body?: string } = {}
  ): Promise<{
    ok: boolean;
    status: number;
    text: () => Promise<string>;
    json: () => Promise<unknown>;
    headers: Record<string, string>;
  }> => {
    const req = Object.assign(new MiniEmitter(), {
      method: opts.method ?? 'GET',
      url: path,
      headers: Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
      destroy: () => undefined
    });

    let statusCode = 200;
    let resHeaders: Record<string, string> = {};
    const rawChunks: Buffer[] = [];
    let ended = false;
    let resolveEnd!: () => void;
    const endPromise = new Promise<void>((r) => {
      resolveEnd = r;
    });

    const pushChunk = (chunk: string | Uint8Array | Buffer) => {
      rawChunks.push(typeof chunk === 'string' ? Buffer.from(encoder.encode(chunk)) : Buffer.from(chunk));
    };

    const res = Object.assign(new MiniEmitter(), {
      get writableEnded() {
        return ended;
      },
      writeHead(code: number, headers?: Record<string, string | number>) {
        statusCode = code;
        if (headers) {
          resHeaders = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
        }
      },
      write(chunk: string | Uint8Array | Buffer) {
        pushChunk(chunk);
      },
      end(chunk?: string | Uint8Array | Buffer) {
        if (chunk !== undefined) pushChunk(chunk);
        ended = true;
        resolveEnd();
      }
    });

    const handlerPromise = daemon.handleHttpRequest(req, res);
    queueMicrotask(() => {
      if (opts.body) req.emit('data', encoder.encode(opts.body));
      req.emit('end');
    });

    await Promise.all([handlerPromise, endPromise]);
    const bodyText = decoder.decode(Buffer.concat(rawChunks));
    return {
      ok: statusCode >= 200 && statusCode < 300,
      status: statusCode,
      headers: resHeaders,
      text: async () => bodyText,
      json: async () => JSON.parse(bodyText)
    };
  };
}

function createMockExtension(
  onAsk: (
    sendToDaemon: (obj: unknown) => void,
    msg: { requestId: string; prompt: string; targetId: string | null; newChat?: boolean }
  ) => void
) {
  const emitter = new MiniEmitter();
  const sent: unknown[] = [];
  const ws = Object.assign(emitter, {
    isOpen: true,
    sent,
    ping: () => true,
    close(code = 1000, reason = 'closed') {
      if (!this.isOpen) return;
      this.isOpen = false;
      emitter.emit('close', code, reason);
    },
    sendJson(obj: unknown) {
      sent.push(obj);
      const msg = obj as { type?: string; requestId?: string; prompt?: string; targetId?: string | null; newChat?: boolean };
      if (msg.type === 'ASK_GEMINI' && msg.requestId && typeof msg.prompt === 'string') {
        onAsk(
          (replyObj) => emitter.emit('message', JSON.stringify(replyObj)),
          {
            requestId: msg.requestId,
            prompt: msg.prompt,
            targetId: msg.targetId ?? null,
            newChat: Boolean(msg.newChat)
          }
        );
      }
      return true;
    }
  });
  return ws;
}

const waitMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ALLOWED_ATTENTION_KEYS = [
  'channel',
  'cursor',
  'eventId',
  'eventType',
  'jobId',
  'reasonCode',
  'severity',
  'source',
  'taskName',
  'timestamp'
];

describe('resilience events, delivery semantics, circuit breaker, and token fingerprint', () => {
  it('enforces strict metadata allowlist and rejects unallowlisted enums on attention events', () => {
    const dir = makeTempDir();
    const bus = eventBusMod.createEventBus({
      authDir: dir,
      configDir: dir,
      ephemeral: true
    });

    // Unallowlisted reasonCode / severity / source must be ignored cleanly
    expect(bus.publishAttention({ reasonCode: 'NOT_ALLOWED', severity: 'warning', source: 'extension' })).toBeNull();
    expect(bus.publishAttention({ reasonCode: 'AUTH_REQUIRED', severity: 'fatal', source: 'gemini' })).toBeNull();
    expect(bus.publishAttention({ reasonCode: 'AUTH_REQUIRED', severity: 'error', source: 'unknown_src' })).toBeNull();
    expect(bus.getLatestCursor()).toBe(0);

    // Extra sensitive fields and poisoned labels must be stripped/redacted
    const evt = bus.publishAttention({
      reasonCode: 'AUTH_REQUIRED',
      severity: 'error',
      source: 'gemini',
      jobId: 'job_0123456789abcdef',
      channel: 'https://example.com/?token=sk-secret1234567890',
      taskName: '/Users/alice/.gemini-web-bridge/auth.json',
      prompt: 'SUPER_SECRET_PROMPT',
      reply: 'SUPER_SECRET_REPLY',
      token: 'RAW_TOKEN_VALUE',
      cookie: 'SID=secret-cookie',
      errorMessage: 'leak https://secret.example/a?b=c',
      textPreview: 'should not exist'
    });

    expect(evt).not.toBeNull();
    expect(Object.keys(evt).sort()).toEqual(ALLOWED_ATTENTION_KEYS);
    expect(evt.eventType).toBe('bridge.needs_attention');
    expect(evt.reasonCode).toBe('AUTH_REQUIRED');
    expect(evt.severity).toBe('error');
    expect(evt.source).toBe('gemini');
    expect(evt.jobId).toBe('job_0123456789abcdef');
    expect(evt.channel).toBeNull();
    expect(evt.taskName).toBeNull();

    const rawFile = readFileSync(join(dir, 'events.json'), 'utf8');
    expect(rawFile).not.toContain('SUPER_SECRET_PROMPT');
    expect(rawFile).not.toContain('SUPER_SECRET_REPLY');
    expect(rawFile).not.toContain('RAW_TOKEN_VALUE');
    expect(rawFile).not.toContain('secret-cookie');
    expect(rawFile).not.toContain('sk-secret');
    expect(rawFile).not.toContain('/Users/alice');
    expect(rawFile).not.toContain('?token=');
  });

  it('persists activeAttention dedup across restarts even after event pruning and emits recovered once', async () => {
    const dir = makeTempDir();
    const token = 'dedup-tok';
    const baseTime = Date.parse('2026-12-24T02:00:00.000Z');
    let nowMs = baseTime;

    const d1 = daemonMod.createBridgeDaemon({
      token,
      ephemeral: true,
      authDir: dir,
      configDir: dir,
      eventMaxEntries: 2,
      extensionDisconnectGraceMs: 0,
      attentionCheckDebounceMs: 15_000,
      now: () => new Date(nowMs)
    });
    activeDaemons.push(d1);
    const invoke1 = createInMemoryHttpCall(d1);

    // timeout=0 peek MUST skip extension attention check
    const peekRes = await invoke1('/v1/events/wait?since=0&timeout=0', {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(peekRes.status).toBe(200);
    expect(((await peekRes.json()) as { events: unknown[] }).events).toEqual([]);
    expect(d1.eventBus.getLatestCursor()).toBe(0);

    // Active long-poll (timeout > 0) detects disconnected extension and wakes immediately
    const wait1 = await invoke1('/v1/events/wait?since=0&timeout=5', {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(wait1.status).toBe(200);
    const w1Json = (await wait1.json()) as {
      events: Array<{ cursor: number; eventType: string; reasonCode: string; source: string; severity: string }>;
      timedOut: boolean;
    };
    expect(w1Json.timedOut).toBe(false);
    expect(w1Json.events).toHaveLength(1);
    expect(w1Json.events[0]).toMatchObject({
      eventType: 'bridge.needs_attention',
      reasonCode: 'EXTENSION_DISCONNECTED',
      source: 'extension',
      severity: 'warning'
    });

    // Push 2 unrelated job events so the original attention event is pruned out of events ring buffer
    d1.eventBus.publish({ eventType: 'job.queued', jobId: 'job_aaaaaaaaaaaaaaaa', status: 'queued', delivery: 'not_sent' });
    d1.eventBus.publish({ eventType: 'job.done', jobId: 'job_aaaaaaaaaaaaaaaa', status: 'done', delivery: 'sent', terminal: true });
    expect(d1.eventBus.getMinCursor()).toBe(2);

    // Verify 410 CURSOR_EXPIRED still works cleanly alongside attention events
    const expiredRes = await invoke1('/v1/events/wait?since=0&timeout=1', {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(expiredRes.status).toBe(410);
    expect(await expiredRes.json()).toMatchObject({
      code: 'CURSOR_EXPIRED',
      min_cursor: 2,
      latest_cursor: 3
    });

    await d1.stop();

    // Restart daemon against same events.json; dedup must survive restart & pruning!
    nowMs += 60_000;
    const d2 = daemonMod.createBridgeDaemon({
      token,
      ephemeral: true,
      authDir: dir,
      configDir: dir,
      eventMaxEntries: 2,
      extensionDisconnectGraceMs: 0,
      attentionCheckDebounceMs: 15_000,
      now: () => new Date(nowMs)
    });
    activeDaemons.push(d2);
    const invoke2 = createInMemoryHttpCall(d2);

    const wait2 = await invoke2('/v1/events/wait?since=3&timeout=0.05', {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(wait2.status).toBe(200);
    const w2Json = (await wait2.json()) as { events: unknown[]; timedOut: boolean };
    expect(w2Json.events).toEqual([]);
    expect(w2Json.timedOut).toBe(true);
    expect(d2.eventBus.getLatestCursor()).toBe(3);

    // Reconnect wakes an active long-poll with bridge.recovered once
    const waitRecoverPromise = invoke2('/v1/events/wait?since=3&timeout=5', {
      headers: { Authorization: `Bearer ${token}` }
    });
    await waitMs(15);
    const mockWs = createMockExtension(() => {});
    d2.attachExtensionSocket(mockWs);
    mockWs.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));

    const waitRecover = await waitRecoverPromise;
    expect(waitRecover.status).toBe(200);
    const recJson = (await waitRecover.json()) as {
      events: Array<{ eventType: string; reasonCode: string; source: string; severity: string }>;
      timedOut: boolean;
    };
    expect(recJson.timedOut).toBe(false);
    expect(recJson.events).toHaveLength(1);
    expect(recJson.events[0]).toMatchObject({
      eventType: 'bridge.recovered',
      reasonCode: 'EXTENSION_DISCONNECTED',
      source: 'extension',
      severity: 'info'
    });

    // Second reconnect does not emit duplicate bridge.recovered
    const mockWs2 = createMockExtension(() => {});
    d2.attachExtensionSocket(mockWs2);
    expect(d2.eventBus.getLatestCursor()).toBe(4);
    expect(d2.eventBus.getActiveAttention()).toEqual([]);
  });

  it('debounces active long-poll checks and respects disconnect grace period', async () => {
    const dir = makeTempDir();
    const token = 'debounce-tok';
    let nowMs = Date.parse('2026-12-24T03:00:00.000Z');
    const daemon = daemonMod.createBridgeDaemon({
      token,
      ephemeral: true,
      authDir: dir,
      configDir: dir,
      extensionDisconnectGraceMs: 2_000,
      attentionCheckDebounceMs: 15_000,
      now: () => new Date(nowMs)
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);

    // Within grace window (t=0): no event emitted
    const duringGrace = await invoke('/v1/events/wait?since=0&timeout=0.05', {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(((await duringGrace.json()) as { events: unknown[] }).events).toEqual([]);

    // Past grace window (t=2500ms): first check emits EXTENSION_DISCONNECTED
    nowMs += 2_500;
    const afterGrace = await invoke('/v1/events/wait?since=0&timeout=1', {
      headers: { Authorization: `Bearer ${token}` }
    });
    const agJson = (await afterGrace.json()) as { events: Array<{ reasonCode: string }> };
    expect(agJson.events).toHaveLength(1);
    expect(agJson.events[0]?.reasonCode).toBe('EXTENSION_DISCONNECTED');

    // Verify debounce skips re-checking inside 15s after first active long-poll check
    const dir2 = makeTempDir();
    let nowMs2 = Date.parse('2026-12-24T04:00:00.000Z');
    const d2 = daemonMod.createBridgeDaemon({
      token,
      ephemeral: true,
      authDir: dir2,
      configDir: dir2,
      extensionDisconnectGraceMs: 0,
      attentionCheckDebounceMs: 15_000,
      heartbeatTimeoutMs: 50,
      now: () => new Date(nowMs2)
    });
    activeDaemons.push(d2);
    const invoke2 = createInMemoryHttpCall(d2);

    // Trigger first check at t=0
    const first = await invoke2('/v1/events/wait?since=0&timeout=1', {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(((await first.json()) as { events: unknown[] }).events).toHaveLength(1);

    // Recover extension, then let it clear active attention; within 15s debounce, long-poll skips check
    const ws = createMockExtension(() => {});
    d2.attachExtensionSocket(ws);
    expect(d2.eventBus.getLatestCursor()).toBe(2); // bridge.recovered
    ws.isOpen = false; // drop without close event so grace=0 path doesn't bypass debounce
    nowMs2 += 5_000;
    const withinDebounce = await invoke2('/v1/events/wait?since=2&timeout=0.05', {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(((await withinDebounce.json()) as { events: unknown[] }).events).toEqual([]);

    // Past 15s debounce -> next active long-poll detects disconnected extension and wakes
    nowMs2 += 11_000;
    const afterDebounce = await invoke2('/v1/events/wait?since=2&timeout=1', {
      headers: { Authorization: `Bearer ${token}` }
    });
    const adJson = (await afterDebounce.json()) as { events: Array<{ eventType: string; reasonCode: string }> };
    expect(adJson.events).toHaveLength(1);
    expect(adJson.events[0]).toMatchObject({
      eventType: 'bridge.needs_attention',
      reasonCode: 'EXTENSION_DISCONNECTED'
    });

    // Verify EXTENSION_STALE event on stale heartbeat close
    const staleWs = createMockExtension(() => {});
    d2.attachExtensionSocket(staleWs);
    await waitMs(80);
    const staleWaitPromise = invoke2('/v1/events/wait?since=4&timeout=2', {
      headers: { Authorization: `Bearer ${token}` }
    });
    // Trigger stale detection via request path when heartbeatTimeoutMs=50 has elapsed
    const staleReq = await invoke2('/v1/jobs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'stale probe', new_chat: true })
    });
    expect(staleReq.status).toBe(503);
    expect(await staleReq.json()).toMatchObject({ code: 'EXTENSION_STALE', delivery: 'not_sent' });
    const staleWait = await staleWaitPromise;
    const staleWaitJson = (await staleWait.json()) as { events: Array<{ eventType: string; reasonCode: string }> };
    expect(staleWaitJson.events).toHaveLength(1);
    expect(staleWaitJson.events[0]).toMatchObject({
      eventType: 'bridge.needs_attention',
      reasonCode: 'EXTENSION_STALE'
    });
  });

  it('emits needs_attention and recovered for AUTH_REQUIRED, GEMINI_BLOCKED, GEMINI_RATE_LIMITED, and CONVERSATION_PENDING', async () => {
    const dir = makeTempDir();
    const token = 'attn-gemini-tok';
    // Seed pending default conversation
    writeFileSync(join(dir, 'muse-default.json'), JSON.stringify({ pending: 'stuck-owner', accountIndex: 0 }));

    const daemon = daemonMod.createBridgeDaemon({
      token,
      ephemeral: true,
      authDir: dir,
      configDir: dir,
      minIntervalMs: 0,
      extensionDisconnectGraceMs: 5_000
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);

    let mode: 'auth' | 'blocked' | 'rate_limit' | 'ok' = 'auth';
    const ws = createMockExtension((send, msg) => {
      if (mode === 'auth') {
        send({ type: 'TASK_ERROR', requestId: msg.requestId, code: 'AUTH_REQUIRED', message: 'login needed' });
      } else if (mode === 'blocked') {
        send({ type: 'TASK_ERROR', requestId: msg.requestId, code: 'GEMINI_BLOCKED', message: 'captcha' });
      } else if (mode === 'rate_limit') {
        send({ type: 'TASK_ERROR', requestId: msg.requestId, code: 'GEMINI_RATE_LIMITED', message: 'slow down' });
      } else {
        send({ type: 'TASK_DONE', requestId: msg.requestId, taskId: `t_${msg.requestId}`, conversationId: '0123456789abcdef', finalText: 'ok' });
      }
    });
    daemon.attachExtensionSocket(ws);
    ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));

    // 1. CONVERSATION_PENDING on default conversation route (pre-dispatch -> not_sent)
    const pendRes = await invoke('/bridge/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'default route test', channel: 'muse-default' })
    });
    expect(pendRes.status).toBe(409);
    expect(await pendRes.json()).toMatchObject({ ok: false, code: 'CONVERSATION_PENDING', delivery: 'not_sent' });

    // 2. AUTH_REQUIRED -> not_sent
    mode = 'auth';
    const authRes = await invoke('/bridge/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'p1', new_chat: true, channel: 'c1' })
    });
    expect(authRes.status).toBe(503);
    expect(await authRes.json()).toMatchObject({ ok: false, code: 'AUTH_REQUIRED', delivery: 'not_sent' });

    // 3. GEMINI_BLOCKED -> not_sent
    mode = 'blocked';
    const blockedRes = await invoke('/bridge/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'p2', new_chat: true, channel: 'c1' })
    });
    expect(blockedRes.status).toBe(503);
    expect(await blockedRes.json()).toMatchObject({ ok: false, code: 'GEMINI_BLOCKED', delivery: 'not_sent' });

    // 4. GEMINI_RATE_LIMITED -> unknown (post-submit error banner per adapter.ts)
    mode = 'rate_limit';
    const rateRes = await invoke('/bridge/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'p3', new_chat: true, channel: 'c1' })
    });
    expect(rateRes.status).toBe(502);
    expect(await rateRes.json()).toMatchObject({ ok: false, code: 'GEMINI_RATE_LIMITED', delivery: 'unknown' });

    // 5. Explicit conversation success recovers source='gemini' (3 reasons) but NOT CONVERSATION_PENDING!
    mode = 'ok';
    const okExplicit = await invoke('/bridge/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'p4', conversation: '0123456789abcdef', channel: 'c1' })
    });
    expect(okExplicit.status).toBe(200);
    expect(await okExplicit.json()).toMatchObject({ ok: true, conversationId: '0123456789abcdef' });

    const remainingActive = daemon.eventBus.getActiveAttention();
    expect(remainingActive.map((a: { reasonCode: string }) => a.reasonCode)).toEqual(['CONVERSATION_PENDING']);

    // 6. Once default conversation binding is resolved, default route success clears CONVERSATION_PENDING
    writeFileSync(join(dir, 'muse-default.json'), JSON.stringify({ id: '0123456789abcdef', accountIndex: 0 }));
    const okDefault = await invoke('/bridge/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'p5', channel: 'muse-default' })
    });
    expect(okDefault.status).toBe(200);
    expect(daemon.eventBus.getActiveAttention()).toEqual([]);

    const allEvents = daemon.eventBus.getEventsSince(0, 100);
    const needed = allEvents.filter((e: { eventType: string }) => e.eventType === 'bridge.needs_attention');
    const recovered = allEvents.filter((e: { eventType: string }) => e.eventType === 'bridge.recovered');
    expect(needed.map((e: { reasonCode: string }) => e.reasonCode).sort()).toEqual([
      'AUTH_REQUIRED',
      'CONVERSATION_PENDING',
      'GEMINI_BLOCKED',
      'GEMINI_RATE_LIMITED'
    ]);
    expect(recovered.map((e: { reasonCode: string }) => e.reasonCode).sort()).toEqual([
      'AUTH_REQUIRED',
      'CONVERSATION_PENDING',
      'GEMINI_BLOCKED',
      'GEMINI_RATE_LIMITED'
    ]);
  });

  it('tracks delivery accurately across pre-dispatch, timeout, EXTENSION_NO_ACK, restart, done, and late TASK_DONE', async () => {
    const dir = makeTempDir();
    const token = 'delivery-tok';

    // Seed two unfinished jobs in jobs.json: one queued (not_sent), one started (unknown)
    writeFileSync(
      join(dir, 'jobs.json'),
      JSON.stringify({
        version: 1,
        entries: [
          {
            jobId: 'job_1111111111111111',
            requestId: 'req_queued1',
            status: 'queued',
            delivery: 'not_sent',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          },
          {
            jobId: 'job_2222222222222222',
            requestId: 'req_started1',
            status: 'started',
            delivery: 'unknown',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }
        ]
      })
    );

    const daemon = daemonMod.createBridgeDaemon({
      token,
      ephemeral: true,
      authDir: dir,
      configDir: dir,
      minIntervalMs: 0,
      minRequestTimeoutMs: 20,
      acceptTimeoutMs: 40,
      extensionDisconnectGraceMs: 5_000
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);

    // Check DAEMON_RESTARTED recovery delivery semantics
    expect(daemon.jobStore.getByJobId('job_1111111111111111')).toMatchObject({
      status: 'failed',
      errorCode: 'DAEMON_RESTARTED',
      delivery: 'not_sent'
    });
    expect(daemon.jobStore.getByJobId('job_2222222222222222')).toMatchObject({
      status: 'failed',
      errorCode: 'DAEMON_RESTARTED',
      delivery: 'unknown'
    });

    // Pre-dispatch rejection: extension disconnected
    const disconnRes = await invoke('/v1/jobs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'offline', new_chat: true })
    });
    expect(disconnRes.status).toBe(503);
    expect(await disconnRes.json()).toMatchObject({ code: 'EXTENSION_DISCONNECTED', delivery: 'not_sent' });

    let mode: 'no_ack' | 'timeout_then_late' | 'draft' | 'done' = 'no_ack';
    let lastReqId = '';
    let sendFn!: (obj: unknown) => void;
    const ws = createMockExtension((send, msg) => {
      sendFn = send;
      lastReqId = msg.requestId;
      if (mode === 'no_ack') {
        // Never send TASK_ACCEPTED
      } else if (mode === 'timeout_then_late') {
        send({ type: 'TASK_ACCEPTED', requestId: msg.requestId, taskId: 'task_late_1' });
      } else if (mode === 'draft') {
        send({ type: 'TASK_ERROR', requestId: msg.requestId, code: 'DRAFT_PRESENT', message: 'draft present' });
      } else {
        send({
          type: 'TASK_DONE',
          requestId: msg.requestId,
          taskId: 'task_ok_1',
          conversationId: '0123456789abcdef',
          finalText: 'all good'
        });
      }
    });
    daemon.attachExtensionSocket(ws);
    ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));

    // Secret scanner pre-dispatch -> not_sent
    const secretRes = await invoke('/v1/jobs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'my key is sk-1234567890abcdefghijklmnop', new_chat: true })
    });
    expect(secretRes.status).toBe(400);
    expect(await secretRes.json()).toMatchObject({ code: 'SECRET_DETECTED', delivery: 'not_sent' });

    // EXTENSION_NO_ACK -> unknown (conservative: WS frame already left daemon)
    mode = 'no_ack';
    const noAckJobRes = await invoke('/v1/jobs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'no ack', new_chat: true, timeout_ms: 200 })
    });
    expect(noAckJobRes.status).toBe(202);
    const noAckJobId = ((await noAckJobRes.json()) as { jobId: string; delivery: string }).jobId;
    await waitMs(80);
    expect(daemon.jobStore.getByJobId(noAckJobId)).toMatchObject({
      status: 'timed_out',
      errorCode: 'EXTENSION_NO_ACK',
      delivery: 'unknown'
    });

    // DRAFT_PRESENT (pre-submit extension abort) -> not_sent
    mode = 'draft';
    const draftJobRes = await invoke('/v1/jobs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'draft', new_chat: true })
    });
    const draftJobId = ((await draftJobRes.json()) as { jobId: string }).jobId;
    await waitMs(30);
    expect(daemon.jobStore.getByJobId(draftJobId)).toMatchObject({
      status: 'failed',
      errorCode: 'DRAFT_PRESENT',
      delivery: 'not_sent'
    });

    // TIMEOUT -> unknown, then late TASK_DONE -> sent!
    mode = 'timeout_then_late';
    const lateJobRes = await invoke('/v1/jobs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'slow', new_chat: true, timeout_ms: 30 })
    });
    const lateJobId = ((await lateJobRes.json()) as { jobId: string }).jobId;
    await waitMs(70);
    expect(daemon.jobStore.getByJobId(lateJobId)).toMatchObject({
      status: 'timed_out',
      errorCode: 'TIMEOUT',
      delivery: 'unknown'
    });
    sendFn({
      type: 'TASK_DONE',
      requestId: lastReqId,
      taskId: 'task_late_1',
      conversationId: '0123456789abcdef',
      finalText: 'late arrival'
    });
    await waitMs(30);
    expect(daemon.jobStore.getByJobId(lateJobId)).toMatchObject({
      status: 'done',
      delivery: 'sent',
      lateResult: true,
      replyPreview: 'late arrival'
    });

    // Normal completion -> sent
    mode = 'done';
    const okJobRes = await invoke('/v1/jobs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'ok', new_chat: true })
    });
    const okJobId = ((await okJobRes.json()) as { jobId: string }).jobId;
    await waitMs(30);
    expect(daemon.jobStore.getByJobId(okJobId)).toMatchObject({
      status: 'done',
      delivery: 'sent',
      replyPreview: 'all good'
    });

    // Verify events.json stores explicit delivery fields on job events
    const jobEvents = daemon.eventBus.getEventsSince(0, 100);
    const lateDoneEvt = jobEvents.find(
      (e: { jobId: string; status: string }) => e.jobId === lateJobId && e.status === 'done'
    );
    expect(lateDoneEvt).toMatchObject({ delivery: 'sent', lateResult: true });
    const draftEvt = jobEvents.find((e: { jobId: string; status: string }) => e.jobId === draftJobId && e.status === 'failed');
    expect(draftEvt).toMatchObject({ delivery: 'not_sent', errorCode: 'DRAFT_PRESENT' });
  });

  it('keeps circuit breaker disabled by default, trips per-source/global with 429 CIRCUIT_OPEN, and recovers after window reset', async () => {
    const defaultBreaker = circuitMod.createCircuitBreaker();
    expect(defaultBreaker.enabled).toBe(false);
    expect(defaultBreaker.getStatus().enabled).toBe(false);

    const dir = makeTempDir();
    const token = 'breaker-tok';
    let nowMs = Date.parse('2026-12-24T05:00:00.000Z');
    const daemon = daemonMod.createBridgeDaemon({
      token,
      ephemeral: true,
      authDir: dir,
      configDir: dir,
      minIntervalMs: 0,
      maxJobsPerHour: 3,
      maxJobsPerSourcePerHour: 2,
      breakerWindowMs: 10_000,
      extensionDisconnectGraceMs: 5_000,
      now: () => new Date(nowMs)
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);

    const ws = createMockExtension((send, msg) => {
      send({
        type: 'TASK_DONE',
        requestId: msg.requestId,
        taskId: `t_${msg.requestId}`,
        conversationId: '0123456789abcdef',
        finalText: 'ok'
      });
    });
    daemon.attachExtensionSocket(ws);
    ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));

    // Source A: 2 allowed
    const a1 = await invoke('/v1/jobs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'a1', new_chat: true, channel: 'src-a', idempotency_key: 'a1-key' })
    });
    expect(a1.status).toBe(202);
    const a2 = await invoke('/v1/jobs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'a2', new_chat: true, channel: 'src-a' })
    });
    expect(a2.status).toBe(202);

    // Source A duplicate idempotency_key still succeeds without consuming quota
    const a1Dup = await invoke('/v1/jobs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'a1', new_chat: true, channel: 'src-a', idempotency_key: 'a1-key' })
    });
    expect(a1Dup.status).toBe(202);
    expect(await a1Dup.json()).toMatchObject({ deduplicated: true });

    // Source A 3rd job trips per-source breaker (429 CIRCUIT_OPEN, delivery: not_sent)
    const a3 = await invoke('/v1/jobs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'a3', new_chat: true, channel: 'src-a' })
    });
    expect(a3.status).toBe(429);
    expect(a3.headers['retry-after']).toBeDefined();
    expect(await a3.json()).toMatchObject({
      ok: false,
      code: 'CIRCUIT_OPEN',
      delivery: 'not_sent',
      scope: 'source',
      limit: 2,
      count: 2
    });

    // Source B is still allowed (global count is 2/3)
    const b1 = await invoke('/bridge/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'b1', new_chat: true, channel: 'src-b' })
    });
    expect(b1.status).toBe(200);

    // Now global limit 3/3 is reached, so even Source C is rejected via /bridge/ask
    const c1 = await invoke('/bridge/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'c1', new_chat: true, channel: 'src-c' })
    });
    expect(c1.status).toBe(429);
    expect(await c1.json()).toMatchObject({
      ok: false,
      code: 'CIRCUIT_OPEN',
      delivery: 'not_sent',
      scope: 'global',
      limit: 3
    });

    // Only one CIRCUIT_OPEN attention event emitted despite multiple trips
    const attnOpen = daemon.eventBus
      .getEventsSince(0, 100)
      .filter((e: { eventType: string; reasonCode: string }) => e.eventType === 'bridge.needs_attention' && e.reasonCode === 'CIRCUIT_OPEN');
    expect(attnOpen).toHaveLength(1);
    expect(attnOpen[0].source).toBe('breaker');

    // Authenticated /v1/bridge/status exposes breaker state
    const statusRes = await invoke('/v1/bridge/status', {
      headers: { Authorization: `Bearer ${token}` }
    });
    const statusJson = (await statusRes.json()) as { circuitBreaker: { enabled: boolean; open: boolean; globalCount: number } };
    expect(statusJson.circuitBreaker).toMatchObject({ enabled: true, open: true, globalCount: 3 });

    // Advance past rolling window -> request succeeds and emits bridge.recovered
    nowMs += 11_000;
    const recoveredReq = await invoke('/v1/jobs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'after reset', new_chat: true, channel: 'src-a' })
    });
    expect(recoveredReq.status).toBe(202);
    const attnRecovered = daemon.eventBus
      .getEventsSince(0, 100)
      .filter((e: { eventType: string; reasonCode: string }) => e.eventType === 'bridge.recovered' && e.reasonCode === 'CIRCUIT_OPEN');
    expect(attnRecovered).toHaveLength(1);
  });

  it('exposes authTokenFingerprint ONLY on authenticated /v1/bridge/status and MCP status, never on /health', async () => {
    const dir = makeTempDir();
    const token = 'super-secret-fingerprint-token-xyz';
    const fullHash = createHash('sha256').update(token).digest('hex');
    const expectedFp = fullHash.slice(0, 8);

    const daemon = daemonMod.createBridgeDaemon({
      token,
      ephemeral: true,
      authDir: dir,
      configDir: dir,
      extensionDisconnectGraceMs: 5_000
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);

    // Unauthenticated /health MUST NOT expose authTokenFingerprint, circuitBreaker, activeAttention, token, or full hash
    const healthRes = await invoke('/health');
    expect(healthRes.status).toBe(200);
    const healthText = await healthRes.text();
    const healthJson = JSON.parse(healthText) as Record<string, unknown>;
    expect(healthJson.authTokenFingerprint).toBeUndefined();
    expect(healthJson.circuitBreaker).toBeUndefined();
    expect(healthJson.activeAttention).toBeUndefined();
    expect(healthText).not.toContain(token);
    expect(healthText).not.toContain(fullHash);
    expect(healthText).not.toContain(expectedFp);

    // Unauthenticated /v1/bridge/status rejected
    expect((await invoke('/v1/bridge/status')).status).toBe(401);

    // Authenticated /v1/bridge/status exposes 8 lowercase hex chars matching SHA-256 prefix
    const statusRes = await invoke('/v1/bridge/status', {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(statusRes.status).toBe(200);
    const statusText = await statusRes.text();
    const statusJson = JSON.parse(statusText) as { authTokenFingerprint: string };
    expect(statusJson.authTokenFingerprint).toMatch(/^[0-9a-f]{8}$/);
    expect(statusJson.authTokenFingerprint).toBe(expectedFp);
    expect(statusText).not.toContain(token);
    expect(statusText).not.toContain(fullHash);

    // MCP gemini_bridge_status surfaces authTokenFingerprint when authenticated
    const handleRpc = mcpMod.createMcpHandler(
      { host: '127.0.0.1', port: 18765, token, authFilePath: join(dir, 'auth.json') },
      {
        autoStart: false,
        fetchImpl: (url: string, opts?: { method?: string; headers?: Record<string, string>; body?: string }) =>
          invoke(new URL(url).pathname, opts)
      }
    );
    const mcpStatus = await handleRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'gemini_bridge_status', arguments: {} }
    });
    const mcpJson = JSON.parse(mcpStatus.result.content[0].text) as {
      authenticated: boolean;
      authTokenFingerprint: string;
    };
    expect(mcpJson.authenticated).toBe(true);
    expect(mcpJson.authTokenFingerprint).toBe(expectedFp);

    // MCP gemini_bridge_status with bad token omits authTokenFingerprint
    const badRpc = mcpMod.createMcpHandler(
      { host: '127.0.0.1', port: 18765, token: 'wrong-token', authFilePath: join(dir, 'auth.json') },
      {
        autoStart: false,
        fetchImpl: (url: string, opts?: { method?: string; headers?: Record<string, string>; body?: string }) =>
          invoke(new URL(url).pathname, opts)
      }
    );
    const badStatus = await badRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'gemini_bridge_status', arguments: {} }
    });
    const badJson = JSON.parse(badStatus.result.content[0].text) as {
      authenticated: boolean;
      authTokenFingerprint?: string;
    };
    expect(badJson.authenticated).toBe(false);
    expect(badJson.authTokenFingerprint).toBeUndefined();
  });
});
