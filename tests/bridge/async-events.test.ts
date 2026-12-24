// @vitest-environment node
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const daemonMod: any = await import('../../bridge/daemon.mjs');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const eventBusMod: any = await import('../../bridge/event-bus.mjs');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const jobStoreMod: any = await import('../../bridge/job-store.mjs');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mcpMod: any = await import('../../bridge/mcp-server.mjs');

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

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

function makeTempDir(prefix = 'gwb-async-'): string {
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
      if (typeof chunk === 'string') {
        rawChunks.push(Buffer.from(encoder.encode(chunk)));
      } else {
        rawChunks.push(Buffer.from(chunk));
      }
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
    const bodyBuf = Buffer.concat(rawChunks);
    const bodyText = decoder.decode(bodyBuf);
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
    msg: { requestId: string; prompt: string; targetId: string | null; preferPopup?: boolean; newChat?: boolean }
  ) => void
) {
  const emitter = new MiniEmitter();
  const ws = Object.assign(emitter, {
    isOpen: true,
    sent: [] as unknown[],
    ping: () => true,
    close() {
      if (!this.isOpen) return;
      this.isOpen = false;
      emitter.emit('close', 1000, 'closed');
    },
    sendJson(obj: unknown) {
      this.sent.push(obj);
      const msg = obj as {
        type?: string;
        requestId?: string;
        prompt?: string;
        targetId?: string | null;
        preferPopup?: boolean;
        newChat?: boolean;
      };
      if (msg.type === 'ASK_GEMINI' && msg.requestId && typeof msg.prompt === 'string') {
        onAsk(
          (replyObj) => emitter.emit('message', JSON.stringify(replyObj)),
          {
            requestId: msg.requestId,
            prompt: msg.prompt,
            targetId: msg.targetId ?? null,
            preferPopup: msg.preferPopup,
            newChat: msg.newChat
          }
        );
      }
      return true;
    }
  });
  return ws;
}

function waitMs(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

describe('event-bus persistence, retention, cursor expiry, and sanitization', () => {
  it('persists events with 0600 mode and resumes monotonically across restarts', () => {
    const dir = makeTempDir();
    const eventsPath = join(dir, 'events.json');
    let now = Date.parse('2026-12-01T00:00:00.000Z');
    const bus1 = eventBusMod.createEventBus({ eventsPath, now: () => new Date(now) });

    const e1 = bus1.publish({
      eventType: 'job.queued',
      jobId: 'job_0000000000000001',
      status: 'queued',
      channel: 'muse-cloud',
      taskName: 'Muse-深度研究'
    });
    now += 1000;
    const e2 = bus1.publish({
      eventType: 'job.done',
      jobId: 'job_0000000000000001',
      conversationId: '0123456789abcdef',
      status: 'done',
      textPreview: 'A'.repeat(700),
      attachments: [
        {
          id: 'att_abcdef123456',
          filename: 'chart.png',
          mimeType: 'image/png',
          size: 128,
          kind: 'image',
          stored: true,
          downloadPath: '/attachments/att_abcdef123456/chart.png',
          path: '/secret/local/path/chart.png',
          localUrl: 'http://127.0.0.1:18765/attachments/att_abcdef123456/chart.png',
          downloadUrl: 'https://example.ts.net:8443/attachments/att_abcdef123456/chart.png',
          base64: TINY_PNG_BASE64
        }
      ],
      terminal: true
    });

    expect(e1.cursor).toBe(1);
    expect(e2.cursor).toBe(2);
    expect(e2.textPreview.length).toBe(500);
    expect(e2.attachments).toEqual([
      {
        id: 'att_abcdef123456',
        filename: 'chart.png',
        mimeType: 'image/png',
        size: 128,
        kind: 'image',
        stored: true,
        downloadPath: '/attachments/att_abcdef123456/chart.png'
      }
    ]);

    const rawFile = readFileSync(eventsPath, 'utf8');
    expect(rawFile).not.toContain(TINY_PNG_BASE64);
    expect(rawFile).not.toContain('/secret/local/path');
    expect(rawFile).not.toContain('downloadUrl');
    expect(statSync(eventsPath).mode & 0o777).toBe(0o600);

    // Duplicate terminal (jobId, done) must be ignored
    expect(
      bus1.publish({
        eventType: 'job.done',
        jobId: 'job_0000000000000001',
        status: 'done',
        terminal: true
      })
    ).toBeNull();

    // Restart with a brand new instance
    const bus2 = eventBusMod.createEventBus({ eventsPath, now: () => new Date(now + 1000) });
    expect(bus2.getLatestCursor()).toBe(2);
    expect(bus2.getMinCursor()).toBe(1);

    // Repeated pull returns exact same slice
    const slice1 = bus2.getEventsSince(1);
    const slice2 = bus2.getEventsSince(1);
    expect(slice1).toEqual(slice2);
    expect(slice1.map((e: { cursor: number }) => e.cursor)).toEqual([2]);

    // Cursor never goes backwards after restart
    const e3 = bus2.publish({
      eventType: 'job.queued',
      jobId: 'job_0000000000000002',
      status: 'queued'
    });
    expect(e3.cursor).toBe(3);

    // Duplicate terminal remains deduped after restart
    expect(
      bus2.publish({
        eventType: 'job.done',
        jobId: 'job_0000000000000001',
        status: 'done',
        terminal: true
      })
    ).toBeNull();
  });

  it('prunes by 7-day retention and 1000 max entries and returns 410 CURSOR_EXPIRED strictly', async () => {
    const dir = makeTempDir();
    const eventsPath = join(dir, 'events.json');
    let now = Date.parse('2026-12-01T00:00:00.000Z');
    const bus = eventBusMod.createEventBus({
      eventsPath,
      eventRetentionDays: 7,
      eventMaxEntries: 1000,
      now: () => new Date(now)
    });

    // Write 1005 events (within retention) -> should keep cursors 6..1005, minCursor = 6
    for (let i = 1; i <= 1005; i += 1) {
      bus.publish({
        eventType: 'job.queued',
        jobId: `job_${String(i).padStart(16, '0')}`,
        status: 'queued'
      });
    }
    expect(bus.getLatestCursor()).toBe(1005);
    expect(bus.getMinCursor()).toBe(6);

    // Boundary: since === minCursor - 1 (5) succeeds and returns 6..1005
    const okRes = await bus.waitForEvents({ since: 5, timeoutMs: 0, limit: 100 });
    expect(okRes.events[0].cursor).toBe(6);
    expect(okRes.events.length).toBe(100);
    expect(okRes.next_cursor).toBe(105);
    expect(okRes.min_cursor).toBe(6);
    expect(okRes.latest_cursor).toBe(1005);

    // since < minCursor - 1 (4) rejects with 410 CURSOR_EXPIRED
    await expect(bus.waitForEvents({ since: 4, timeoutMs: 0 })).rejects.toMatchObject({
      statusCode: 410,
      code: 'CURSOR_EXPIRED',
      min_cursor: 6,
      latest_cursor: 1005
    });

    // Advance past 7 days -> all events expire, minCursor = latestCursor + 1 (1006)
    now += 7 * 24 * 60 * 60 * 1000 + 1;
    const reloaded = eventBusMod.createEventBus({
      eventsPath,
      eventRetentionDays: 7,
      eventMaxEntries: 1000,
      now: () => new Date(now)
    });
    expect(reloaded.getMinCursor()).toBe(1006);
    expect(reloaded.getLatestCursor()).toBe(1005);

    // since === minCursor - 1 (1005) returns empty array (caught up)
    const caughtUp = await reloaded.waitForEvents({ since: 1005, timeoutMs: 0 });
    expect(caughtUp.events).toEqual([]);
    expect(caughtUp.min_cursor).toBe(1006);
    expect(caughtUp.latest_cursor).toBe(1005);

    // since === 1004 (< 1005) returns 410 CURSOR_EXPIRED
    await expect(reloaded.waitForEvents({ since: 1004, timeoutMs: 0 })).rejects.toMatchObject({
      statusCode: 410,
      code: 'CURSOR_EXPIRED',
      min_cursor: 1006,
      latest_cursor: 1005
    });
  });

  it('allows late done event after timed_out for same jobId while deduping duplicates', () => {
    const bus = eventBusMod.createEventBus({ ephemeral: true });
    const e1 = bus.publish({
      eventType: 'job.timed_out',
      jobId: 'job_1111111111111111',
      status: 'timed_out',
      errorCode: 'TIMEOUT',
      terminal: true
    });
    const e1Dup = bus.publish({
      eventType: 'job.timed_out',
      jobId: 'job_1111111111111111',
      status: 'timed_out',
      errorCode: 'TIMEOUT',
      terminal: true
    });
    const e2 = bus.publish({
      eventType: 'job.done',
      jobId: 'job_1111111111111111',
      status: 'done',
      lateResult: true,
      terminal: true
    });
    const e2Dup = bus.publish({
      eventType: 'job.done',
      jobId: 'job_1111111111111111',
      status: 'done',
      lateResult: true,
      terminal: true
    });

    expect(e1?.cursor).toBe(1);
    expect(e1Dup).toBeNull();
    expect(e2?.cursor).toBe(2);
    expect(e2?.lateResult).toBe(true);
    expect(e2Dup).toBeNull();
  });
});

describe('job-store persistence, permissions, projection, and sorting', () => {
  it('stores whitelisted job fields with 0600 mode, lists newest first, and prunes after 7 days', () => {
    const dir = makeTempDir();
    const jobsPath = join(dir, 'jobs.json');
    let now = Date.parse('2026-12-01T00:01:00.000Z');
    const store = jobStoreMod.createJobStore({ jobsPath, now: () => new Date(now) });

    store.create({
      jobId: 'job_aaaaaaaaaaaaaaaa',
      requestId: 'req_1',
      status: 'done',
      channel: 'muse',
      taskName: 'Muse-X选题参谋',
      conversationId: '0123456789abcdef',
      prompt: 'MUST_NOT_BE_STORED',
      idempotencyKey: 'idem-1',
      replyPreview: 'first',
      createdAt: '2026-12-01T00:00:01.000Z',
      updatedAt: '2026-12-01T00:00:02.000Z'
    });
    store.create({
      jobId: 'job_bbbbbbbbbbbbbbbb',
      requestId: 'req_2',
      status: 'queued',
      channel: 'cloud',
      createdAt: '2026-12-01T00:00:03.000Z',
      updatedAt: '2026-12-01T00:00:04.000Z'
    });

    expect(statSync(jobsPath).mode & 0o777).toBe(0o600);
    const raw = readFileSync(jobsPath, 'utf8');
    expect(raw).not.toContain('MUST_NOT_BE_STORED');

    const reloaded = jobStoreMod.createJobStore({ jobsPath, now: () => new Date(now) });
    const recent = reloaded.listRecent(50);
    expect(recent.map((j: { jobId: string }) => j.jobId)).toEqual([
      'job_bbbbbbbbbbbbbbbb',
      'job_aaaaaaaaaaaaaaaa'
    ]);
    expect(recent[1]).not.toHaveProperty('requestId');
    expect(recent[1]).not.toHaveProperty('prompt');
    expect(reloaded.getByIdempotencyKey('idem-1')?.jobId).toBe('job_aaaaaaaaaaaaaaaa');

    // Past 7 days: terminal done job is pruned while unfinished queued job stays for startup recovery
    now += 8 * 24 * 60 * 60 * 1000;
    const aged = jobStoreMod.createJobStore({ jobsPath, now: () => new Date(now) });
    expect(aged.listRecent(50).map((j: { jobId: string }) => j.jobId)).toEqual([
      'job_bbbbbbbbbbbbbbbb'
    ]);
  });
});

describe('daemon async jobs, FIFO, idempotency, late results, restart recovery, and MCP tools', () => {
  it('returns 202 immediately, serializes FIFO, deduplicates idempotency_key, and blocks secrets', async () => {
    const dir = makeTempDir();
    const outDir = makeTempDir('gwb-files-');
    const token = 'test-async-token';
    const daemon = daemonMod.createBridgeDaemon({
      port: 18765,
      token,
      ephemeral: true,
      authDir: dir,
      configDir: dir,
      outputDir: outDir,
      minIntervalMs: 5
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);

    let inFlight = 0;
    let maxInFlight = 0;
    const dispatched: Array<{ prompt: string; requestId: string; preferPopup?: boolean }> = [];
    const pendingResponders: Array<(send: (obj: unknown) => void, requestId: string, prompt: string) => void> = [];

    const mockWs = createMockExtension((sendToDaemon, msg) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      dispatched.push({ prompt: msg.prompt, requestId: msg.requestId, preferPopup: msg.preferPopup });
      sendToDaemon({ type: 'TASK_ACCEPTED', requestId: msg.requestId, taskId: `t_${msg.prompt}` });
      pendingResponders.push((send, reqId, prompt) => {
        inFlight -= 1;
        send({
          type: 'TASK_DONE',
          requestId: reqId,
          taskId: `t_${prompt}`,
          conversationId: '0123456789abcdef',
          finalText: `Done: ${prompt}`
        });
      });
      setTimeout(() => {
        const fn = pendingResponders.shift();
        fn?.(sendToDaemon, msg.requestId, msg.prompt);
      }, 25);
    });
    daemon.attachExtensionSocket(mockWs);
    mockWs.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, extensionVersion: '1.2.3' }));

    // Auth required
    expect((await invoke('/v1/jobs', { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await invoke('/v1/events/wait')).status).toBe(401);
    expect((await invoke('/v1/jobs')).status).toBe(401);

    // Secret detection blocks submission before enqueueing
    const secretRes = await invoke('/v1/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ prompt: `leak ${'sk-' + '1234567890abcdefghij'}` })
    });
    expect(secretRes.status).toBe(400);
    expect((await secretRes.json() as { code: string }).code).toBe('SECRET_DETECTED');
    expect(dispatched.length).toBe(0);

    // Route conflict checks
    const conflictRes = await invoke('/v1/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ prompt: 'hi', task_name: 'A', task: 'B' })
    });
    expect(conflictRes.status).toBe(400);

    // Start long-poll BEFORE submitting job 1 (wakes immediately on queued event)
    const waitPromise = invoke('/v1/events/wait?since=0&timeout=5', {
      headers: { Authorization: `Bearer ${token}` }
    });

    // Submit job 1 with aliases (no_popup, channel, idempotency_key)
    const sub1 = await invoke('/v1/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        prompt: 'JOB_ONE',
        channel: 'muse-cloud',
        no_popup: true,
        new_chat: true,
        idempotency_key: 'idem-job-1'
      })
    });
    expect(sub1.status).toBe(202);
    const sub1Json = (await sub1.json()) as {
      jobId: string;
      status: string;
      cursor: number;
      next_cursor: number;
      deduplicated: boolean;
    };
    expect(sub1Json.status).toBe('queued');
    expect(sub1Json.deduplicated).toBe(false);
    expect(sub1Json.cursor).toBe(1);

    // Long-poll wakes with queued/started events
    const waitRes = await waitPromise;
    expect(waitRes.status).toBe(200);
    const waitJson = (await waitRes.json()) as { events: Array<{ jobId: string; status: string }>; timedOut: boolean };
    expect(waitJson.timedOut).toBe(false);
    expect(waitJson.events.some((e) => e.jobId === sub1Json.jobId)).toBe(true);

    // Duplicate idempotency_key returns existing job without re-enqueueing
    const sub1Dup = await invoke('/v1/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        prompt: 'JOB_ONE_RETRY',
        new_chat: true,
        idempotency_key: 'idem-job-1'
      })
    });
    expect(sub1Dup.status).toBe(202);
    const sub1DupJson = (await sub1Dup.json()) as { jobId: string; deduplicated: boolean };
    expect(sub1DupJson.jobId).toBe(sub1Json.jobId);
    expect(sub1DupJson.deduplicated).toBe(true);

    // Submit job 2 (queues behind job 1)
    const sub2 = await invoke('/v1/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ prompt: 'JOB_TWO', new_chat: true, channel: 'muse-worker' })
    });
    expect(sub2.status).toBe(202);
    const sub2Json = (await sub2.json()) as { jobId: string };

    // Wait for both jobs to complete
    let cursor = 0;
    const seenDone = new Set<string>();
    for (let attempt = 0; attempt < 20 && seenDone.size < 2; attempt += 1) {
      const r = await invoke(`/v1/events/wait?since=${cursor}&timeout=2`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const j = (await r.json()) as {
        next_cursor: number;
        events: Array<{ jobId: string; status: string; terminal: boolean }>;
      };
      cursor = j.next_cursor;
      for (const e of j.events) {
        if (e.terminal && e.status === 'done') seenDone.add(e.jobId);
      }
    }

    expect(seenDone.has(sub1Json.jobId)).toBe(true);
    expect(seenDone.has(sub2Json.jobId)).toBe(true);
    expect(maxInFlight).toBe(1);
    expect(dispatched.map((d) => d.prompt)).toEqual(['JOB_ONE', 'JOB_TWO']);
    expect(dispatched[0]?.preferPopup).toBe(false);

    // Verify terminal events persisted on disk with 0600 mode (terminal-first durability)
    const eventsPath = join(dir, 'events.json');
    const jobsPath = join(dir, 'jobs.json');
    expect(statSync(eventsPath).mode & 0o777).toBe(0o600);
    expect(statSync(jobsPath).mode & 0o777).toBe(0o600);
    const persistedEvents = JSON.parse(readFileSync(eventsPath, 'utf8')) as {
      events: Array<{ jobId: string; status: string; terminal: boolean }>;
    };
    expect(
      persistedEvents.events.some((e) => e.jobId === sub1Json.jobId && e.status === 'done' && e.terminal)
    ).toBe(true);
    expect(
      persistedEvents.events.some((e) => e.jobId === sub2Json.jobId && e.status === 'done' && e.terminal)
    ).toBe(true);

    // GET /v1/jobs & GET /v1/jobs/:jobId
    const listRes = await invoke('/v1/jobs?limit=10', { headers: { Authorization: `Bearer ${token}` } });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { jobs: Array<{ jobId: string; status: string; replyPreview: string }> };
    expect(listJson.jobs.length).toBe(2);

    const getRes = await invoke(`/v1/jobs/${sub1Json.jobId}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { job: { jobId: string; status: string; replyPreview: string } };
    expect(getJson.job.status).toBe('done');
    expect(getJson.job.replyPreview).toBe('Done: JOB_ONE');
    expect(getJson.job).not.toHaveProperty('prompt');

    const notFound = await invoke('/v1/jobs/job_0000000000000000', {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(notFound.status).toBe(404);

    // Idle wait times out cleanly
    const idleWait = await invoke(`/v1/events/wait?since=${cursor}&timeout=0.05`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(idleWait.status).toBe(200);
    const idleJson = (await idleWait.json()) as { events: unknown[]; timedOut: boolean };
    expect(idleJson.events).toEqual([]);
    expect(idleJson.timedOut).toBe(true);
  });

  it('retrieves full UTF-8 replies across restarts without expanding job or event previews', async () => {
    const dir = makeTempDir();
    const options = { ephemeral: true, authDir: dir, configDir: dir, outputDir: dir, token: 'test-only' };
    const daemon = daemonMod.createBridgeDaemon(options);
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);
    const headers = { Authorization: `Bearer ${options.token}` };
    const text = '你好🙂！'.repeat(2500) + 'END_OF_REPLY';
    const mockWs = createMockExtension((send, { requestId }) => {
      send({
        type: 'TASK_DONE', requestId, taskId: 't_long', finalText: text,
        conversationId: '0123456789abcdef'
      });
    });
    daemon.attachExtensionSocket(mockWs);
    mockWs.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, extensionVersion: '1.2.3' }));
    const submitted = await invoke('/v1/jobs', {
      method: 'POST', headers, body: JSON.stringify({ prompt: 'private input', new_chat: true })
    });
    expect(submitted.status).toBe(202);
    const { jobId } = await submitted.json() as { jobId: string };
    await vi.waitFor(() => expect(daemon.jobStore.getByJobId(jobId)?.status).toBe('done'));
    const path = `/v1/jobs/${jobId}/result`;
    const response = await invoke(path, { headers });
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toEqual({
      ok: true, jobId, status: 'done', delivery: 'sent', conversationId: '0123456789abcdef',
      text, textLength: text.length, textBytes: Buffer.byteLength(text), truncated: false,
      attachments: [], attachmentStatus: null, attachmentError: null, savedAt: expect.any(String)
    });
    const preview = text.slice(0, 500);
    const events = readFileSync(join(dir, 'events.json'), 'utf8');
    const jobs = readFileSync(join(dir, 'jobs.json'), 'utf8');
    expect(JSON.parse(events).events.at(-1).textPreview).toBe(preview);
    expect(JSON.parse(jobs).entries[0].replyPreview).toBe(preview);
    expect(events + jobs).not.toContain('END_OF_REPLY');
    for (const uri of ['/v1/jobs', `/v1/jobs/${jobId}`, '/v1/events/wait?since=0&timeout=0']) {
      const data = await (await invoke(uri, { headers })).text();
      expect(data).toContain(preview);
      expect(data).not.toContain('END_OF_REPLY');
    }
    const persisted = readFileSync(join(dir, 'job-results', `${jobId}.json`), 'utf8');
    expect(persisted).not.toContain('private input');
    expect(persisted).not.toContain(options.token);
    expect({ ok: true, ...JSON.parse(persisted) }).toEqual(result);
    await activeDaemons.pop()!.stop();
    const restarted = daemonMod.createBridgeDaemon(options);
    activeDaemons.push(restarted);
    expect(await (await createInMemoryHttpCall(restarted)(path, { headers })).json()).toEqual(result);
  });

  it('serves a character-safe 2 MiB prefix from an ephemeral daemon without writing bridge state', async () => {
    const home = makeTempDir();
    vi.stubEnv('GEMINI_BRIDGE_HOME', home);
    vi.stubEnv('GEMINI_BRIDGE_CONFIG_DIR', home);
    try {
      const daemon = daemonMod.createBridgeDaemon({
        ephemeral: true, outputDir: makeTempDir(), token: 'test-only'
      });
      activeDaemons.push(daemon);
      const invoke = createInMemoryHttpCall(daemon);
      const headers = { Authorization: `Bearer ${daemon.authConfig.token}` };
      const prefix = '界'.repeat(Math.floor(2 * 1024 * 1024 / 3));
      const text = prefix + '🙂尾';
      const mockWs = createMockExtension((send, { requestId }) => {
        send({ type: 'TASK_DONE', requestId, conversationId: '0123456789abcdef', finalText: text });
      });
      daemon.attachExtensionSocket(mockWs);
      mockWs.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, extensionVersion: '1.2.3' }));
      const sub = await invoke('/v1/jobs', {
        method: 'POST', headers, body: JSON.stringify({ prompt: 'large', new_chat: true })
      });
      const { jobId } = await sub.json() as { jobId: string };
      await vi.waitFor(() => expect(daemon.jobStore.getByJobId(jobId)?.status).toBe('done'));
      const response = await invoke(`/v1/jobs/${jobId}/result`, { headers });
      expect(response.status).toBe(200);
      const result = await response.json() as { text: string };
      expect(result.text === prefix).toBe(true);
      expect(result).toMatchObject({ textLength: text.length, textBytes: Buffer.byteLength(text), truncated: true });
      expect(daemon.jobResultStore.dir).toBeNull();
      expect(readdirSync(home)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('authenticates before decoding and returns job state only for known IDs without results', async () => {
    const dir = makeTempDir();
    const daemon = daemonMod.createBridgeDaemon({
      ephemeral: true, authDir: dir, outputDir: dir, token: 'test-only', logger: () => {}
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);
    const headers = { Authorization: `Bearer ${daemon.authConfig.token}` };
    const missing = { ok: false, code: 'JOB_RESULT_NOT_FOUND', error: 'Job result not found' };
    const get = (id: string) => invoke(`/v1/jobs/${id}/result`, { headers });
    expect((await invoke('/v1/jobs/job_0000000000000000/result')).status).toBe(401);
    expect((await invoke('/v1/jobs/%/result')).status).toBe(401);
    const malformed = await get('%');
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ code: 'INVALID_JOB_ID' });
    for (const id of ['job_0000000000000000', 'job_bad', '..%2Fjobs', 'req_ABCDEF%00', 'req_%5C..%5Cabc']) {
      const res = await get(id);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(missing);
    }
    const jobId = 'req_abcDEF_123-';
    for (const [status, delivery] of [['queued', null], ['started', 'unknown'], ['failed', 'not_sent'], ['done', 'sent']]) {
      daemon.jobStore.create({ jobId, status, delivery });
      const res = await get(jobId);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ ...missing, status, delivery });
    }
  });

  it('settles done and publishes the event when independent result persistence fails', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'job-results'), 'not a directory');
    const logs: string[] = [];
    const daemon = daemonMod.createBridgeDaemon({
      ephemeral: true, authDir: dir, outputDir: dir, token: 'test-only',
      logger: (s: string) => logs.push(s)
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);
    const headers = { Authorization: `Bearer ${daemon.authConfig.token}` };
    const mockWs = createMockExtension((send, { requestId }) => {
      send({ type: 'TASK_DONE', requestId, conversationId: '0123456789abcdef', finalText: 'result body' });
    });
    daemon.attachExtensionSocket(mockWs);
    mockWs.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, extensionVersion: '1.2.3' }));
    const sub = await invoke('/v1/jobs', {
      method: 'POST', headers, body: JSON.stringify({ prompt: 'private input', new_chat: true })
    });
    const { jobId } = await sub.json() as { jobId: string };
    await vi.waitFor(() => expect(daemon.jobStore.getByJobId(jobId)?.status).toBe('done'));
    expect(daemon.eventBus.getEventsSince(0).at(-1)).toMatchObject({ jobId, status: 'done', terminal: true });
    expect((await invoke(`/v1/jobs/${jobId}/result`, { headers })).status).toBe(404);
    expect(logs.join(' ')).toContain('job_result_persist_failed');
    expect(logs.join(' ')).not.toContain('result body');
    expect(logs.join(' ')).not.toContain(dir);
  });

  it('captures late TASK_DONE (with image attachment) after 504 TIMEOUT without resending', async () => {
    const dir = makeTempDir();
    const outDir = makeTempDir('gwb-late-files-');
    const token = 'test-late-token';
    const daemon = daemonMod.createBridgeDaemon({
      port: 18765,
      token,
      ephemeral: true,
      authDir: dir,
      configDir: dir,
      outputDir: outDir,
      minIntervalMs: 5,
      minRequestTimeoutMs: 40,
      acceptTimeoutMs: 500
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);

    let askCount = 0;
    let savedSend: ((obj: unknown) => void) | null = null;
    let savedReqId = '';
    let savedTaskId = '';

    const mockWs = createMockExtension((sendToDaemon, msg) => {
      askCount += 1;
      savedSend = sendToDaemon;
      savedReqId = msg.requestId;
      savedTaskId = `task_late_${askCount}`;
      sendToDaemon({ type: 'TASK_ACCEPTED', requestId: msg.requestId, taskId: savedTaskId });
      // Do NOT send TASK_DONE yet; let timeout fire!
    });
    daemon.attachExtensionSocket(mockWs);
    mockWs.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, extensionVersion: '1.2.3' }));

    const sub = await invoke('/v1/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ prompt: 'Generate image', new_chat: true, timeout_ms: 40 })
    });
    expect(sub.status).toBe(202);
    const { jobId } = (await sub.json()) as { jobId: string };

    // Wait for timed_out terminal event
    await waitMs(90);
    const jobAfterTimeout = (await (
      await invoke(`/v1/jobs/${jobId}`, { headers: { Authorization: `Bearer ${token}` } })
    ).json()) as { job: { status: string; errorCode: string } };
    expect(jobAfterTimeout.job.status).toBe('timed_out');
    expect(jobAfterTimeout.job.errorCode).toBe('TIMEOUT');

    // Extension sends late CANCELLED ack — must be ignored (not overwrite timed_out)
    savedSend!({
      type: 'TASK_ERROR',
      requestId: savedReqId,
      taskId: savedTaskId,
      code: 'CANCELLED',
      message: 'cancelled after timeout'
    });
    const stillTimedOut = (await (
      await invoke(`/v1/jobs/${jobId}`, { headers: { Authorization: `Bearer ${token}` } })
    ).json()) as { job: { status: string } };
    expect(stillTimedOut.job.status).toBe('timed_out');

    const resultPath = `/v1/jobs/${jobId}/result`;
    const headers = { Authorization: `Bearer ${token}` };
    const beforeLate = await invoke(resultPath, { headers });
    expect(beforeLate.status).toBe(404);
    expect(await beforeLate.json()).toMatchObject({ code: 'JOB_RESULT_NOT_FOUND', status: 'timed_out' });

    // Now extension delivers the late TASK_DONE with an image attachment
    const lateText = 'Late image ready 图片🖼️'.repeat(100);
    savedSend!({
      type: 'TASK_DONE',
      requestId: savedReqId,
      taskId: savedTaskId,
      conversationId: 'fedcba9876543210',
      finalText: lateText,
      attachments: [
        {
          filename: 'late.png',
          mimeType: 'image/png',
          base64: TINY_PNG_BASE64,
          kind: 'image',
          source: 'img'
        }
      ]
    });

    await waitMs(50);

    // Must NOT have resent ASK_GEMINI
    expect(askCount).toBe(1);

    // Job updated to done with lateResult: true and /attachments/... downloadPath
    const finalJobRes = await invoke(`/v1/jobs/${jobId}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const finalJob = ((await finalJobRes.json()) as {
      job: {
        status: string;
        lateResult?: boolean;
        conversationId: string;
        replyPreview: string;
        attachments: Array<{ stored: boolean; downloadPath: string }>;
      };
    }).job;
    expect(finalJob.status).toBe('done');
    expect(finalJob.lateResult).toBe(true);
    expect(finalJob.conversationId).toBe('fedcba9876543210');
    expect(finalJob.replyPreview).toBe(lateText.slice(0, 500));
    const late = await invoke(resultPath, { headers });
    expect(late.status).toBe(200);
    expect(await late.json()).toMatchObject({
      jobId, text: lateText, lateResult: true, status: 'done', delivery: 'sent', attachments: finalJob.attachments
    });
    const raw = readFileSync(join(dir, 'job-results', `${jobId}.json`), 'utf8');
    expect(JSON.parse(raw)).toMatchObject({ text: lateText, lateResult: true });
    expect(raw).not.toContain(TINY_PNG_BASE64);
    expect(raw).not.toContain('Generate image');
    expect(raw).not.toContain(outDir);
    expect(finalJob.attachments.length).toBe(1);
    expect(finalJob.attachments[0]?.stored).toBe(true);
    expect(finalJob.attachments[0]?.downloadPath).toMatch(/^\/attachments\/att_/);

    // Persisted events.json and jobs.json must NOT contain inline base64
    expect(readFileSync(join(dir, 'events.json'), 'utf8')).not.toContain(TINY_PNG_BASE64);
    expect(readFileSync(join(dir, 'jobs.json'), 'utf8')).not.toContain(TINY_PNG_BASE64);

    // Attachment is downloadable with Bearer auth
    const dl = await invoke(finalJob.attachments[0]!.downloadPath, {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(dl.status).toBe(200);
    expect(dl.headers['content-type']).toBe('image/png');

    // Sync /bridge/ask timeout followed by late TASK_DONE (matched via taskId even without requestId) is also captured
    const syncTimeoutRes = await invoke('/bridge/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ prompt: 'Sync timeout test', new_chat: true, timeout_ms: 40 })
    });
    expect(syncTimeoutRes.status).toBe(504);
    savedSend!({
      type: 'TASK_DONE',
      taskId: savedTaskId,
      conversationId: '0123456789abcdef',
      finalText: 'Sync late recovery'
    });
    await waitMs(40);
    expect(askCount).toBe(2);
    const listAfter = (await (
      await invoke('/v1/jobs?limit=10', { headers: { Authorization: `Bearer ${token}` } })
    ).json()) as { jobs: Array<{ replyPreview: string; lateResult?: boolean }> };
    expect(listAfter.jobs.some((j) => j.replyPreview === 'Sync late recovery' && j.lateResult === true)).toBe(true);
  });

  it('converges unfinished queued/started jobs to failed DAEMON_RESTARTED on startup without resending', async () => {
    const dir = makeTempDir();
    const outDir = makeTempDir('gwb-recover-');
    const jobsPath = join(dir, 'jobs.json');
    const preSeed = {
      version: 1,
      entries: [
        {
          jobId: 'job_00000000000000aa',
          requestId: 'req_aa',
          taskId: null,
          status: 'queued',
          channel: 'muse-cloud',
          taskName: 'Muse-深度研究',
          conversationId: null,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
          errorCode: null,
          errorMessage: null,
          replyPreview: null,
          attachments: [],
          idempotencyKey: 'idem-q',
          cursor: 1,
          terminalCursor: null
        },
        {
          jobId: 'job_00000000000000bb',
          requestId: 'req_bb',
          taskId: 't_bb',
          status: 'started',
          channel: 'muse-worker',
          taskName: null,
          conversationId: '0123456789abcdef',
          createdAt: '2026-12-01T00:00:01.000Z',
          updatedAt: '2026-12-01T00:00:02.000Z',
          errorCode: null,
          errorMessage: null,
          replyPreview: null,
          attachments: [],
          idempotencyKey: null,
          cursor: 2,
          terminalCursor: null
        }
      ]
    };
    writeFileSync(jobsPath, JSON.stringify(preSeed, null, 2), { mode: 0o600 });
    chmodSync(jobsPath, 0o600);

    const token = 'test-recover-token';
    const daemon = daemonMod.createBridgeDaemon({
      port: 18765,
      token,
      ephemeral: true,
      authDir: dir,
      configDir: dir,
      outputDir: outDir,
      minIntervalMs: 5
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);

    let askCount = 0;
    const mockWs = createMockExtension(() => {
      askCount += 1;
    });
    daemon.attachExtensionSocket(mockWs);
    mockWs.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, extensionVersion: '1.2.3' }));

    await waitMs(20);
    expect(askCount).toBe(0);

    const jobsRes = (await (
      await invoke('/v1/jobs', { headers: { Authorization: `Bearer ${token}` } })
    ).json()) as { jobs: Array<{ jobId: string; status: string; errorCode: string; errorMessage: string }> };
    expect(jobsRes.jobs.length).toBe(2);
    for (const job of jobsRes.jobs) {
      expect(job.status).toBe('failed');
      expect(job.errorCode).toBe('DAEMON_RESTARTED');
      expect(job.errorMessage).toContain('人工核对');
    }

    const waitRes = (await (
      await invoke('/v1/events/wait?since=0&timeout=0', { headers: { Authorization: `Bearer ${token}` } })
    ).json()) as { events: Array<{ jobId: string; status: string; errorCode: string; terminal: boolean }> };
    expect(waitRes.events.length).toBe(2);
    expect(waitRes.events.every((e) => e.terminal && e.status === 'failed' && e.errorCode === 'DAEMON_RESTARTED')).toBe(
      true
    );
  });

  it('aborts pending long-poll cleanly on daemon.stop()', async () => {
    const daemon = daemonMod.createBridgeDaemon({ port: 18765, token: 'stop-tok', ephemeral: true });
    const invoke = createInMemoryHttpCall(daemon);

    const waitPromise = invoke('/v1/events/wait?since=0&timeout=30', {
      headers: { Authorization: 'Bearer stop-tok' }
    });
    await waitMs(20);
    await daemon.stop();

    const res = await waitPromise;
    expect(res.status).toBe(200);
    const json = (await res.json()) as { events: unknown[]; timedOut: boolean };
    expect(json.events).toEqual([]);
    expect(json.timedOut).toBe(false);
  });

  it('exposes and executes all 5 MCP async tools including 410 CURSOR_EXPIRED propagation', async () => {
    const dir = makeTempDir();
    const outDir = makeTempDir('gwb-mcp-async-');
    const token = 'mcp-async-tok';
    const daemon = daemonMod.createBridgeDaemon({
      port: 18765,
      token,
      ephemeral: true,
      authDir: dir,
      configDir: dir,
      outputDir: outDir,
      eventMaxEntries: 2,
      minIntervalMs: 5
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);

    const mockWs = createMockExtension((sendToDaemon, msg) => {
      sendToDaemon({
        type: 'TASK_DONE',
        requestId: msg.requestId,
        taskId: `t_${msg.requestId}`,
        conversationId: '0123456789abcdef',
        finalText: `MCP async: ${msg.prompt}`
      });
    });
    daemon.attachExtensionSocket(mockWs);
    mockWs.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, extensionVersion: '1.2.3' }));

    const handleRpc = mcpMod.createMcpHandler(
      { host: '127.0.0.1', port: 18765, token, authFilePath: '/tmp/test-auth.json' },
      {
        autoStart: false,
        fetchImpl: (url: string, opts?: { method?: string; headers?: Record<string, string>; body?: string }) => {
          const parsed = new URL(url);
          return invoke(parsed.pathname + parsed.search, opts);
        }
      }
    );

    const listToolsRes = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const names = listToolsRes.result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual([
      'ask_gemini_web',
      'gemini_bridge_status',
      'gemini_submit_job',
      'gemini_wait_events',
      'gemini_list_jobs',
      'gemini_get_job',
      'gemini_get_job_result'
    ]);

    const submitRes = await handleRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'gemini_submit_job',
        arguments: { prompt: 'hello async', new_chat: true, channel: 'muse-worker', idempotency_key: 'mcp-1' }
      }
    });
    expect(submitRes.result.isError).toBeUndefined();
    const jobId = submitRes.result.structuredContent.jobId as string;
    expect(submitRes.result.structuredContent.status).toBe('queued');
    expect(submitRes.result.structuredContent.deduplicated).toBe(false);

    // Wait for completion (eventMaxEntries=2 will also push min_cursor > 1)
    await waitMs(30);

    const expiredRes = await handleRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'gemini_wait_events', arguments: { since: 0, timeout: 1 } }
    });
    expect(expiredRes.result.isError).toBe(true);
    expect(expiredRes.result.structuredContent.code).toBe('CURSOR_EXPIRED');
    expect(expiredRes.result.structuredContent.min_cursor).toBeGreaterThan(1);

    const jobsRes = await handleRpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'gemini_list_jobs', arguments: { limit: 10 } }
    });
    expect(jobsRes.result.isError).toBeUndefined();
    expect(jobsRes.result.structuredContent.jobs[0].jobId).toBe(jobId);

    const getRes = await handleRpc({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'gemini_get_job', arguments: { jobId } }
    });
    expect(getRes.result.isError).toBeUndefined();
    expect(getRes.result.structuredContent.job.status).toBe('done');
    expect(getRes.result.structuredContent.job.replyPreview).toBe('MCP async: hello async');

    const full = await handleRpc({
      jsonrpc: '2.0', id: 8, method: 'tools/call',
      params: { name: 'gemini_get_job_result', arguments: { job_id: jobId } }
    });
    expect(full.result.isError).toBeUndefined();
    expect(full.result.structuredContent).toMatchObject({
      jobId, text: 'MCP async: hello async', truncated: false
    });
    const missingResult = await handleRpc({
      jsonrpc: '2.0', id: 9, method: 'tools/call',
      params: { name: 'gemini_get_job_result', arguments: { jobId: 'job_0000000000000000' } }
    });
    expect(missingResult.result.isError).toBe(true);
    expect(missingResult.result.structuredContent).toMatchObject({ status: 404, code: 'JOB_RESULT_NOT_FOUND' });

    const latestWait = await handleRpc({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'gemini_wait_events',
        arguments: { since: expiredRes.result.structuredContent.min_cursor - 1, timeout: 1 }
      }
    });
    expect(latestWait.result.isError).toBeUndefined();
    expect(latestWait.result.structuredContent.events.length).toBeGreaterThan(0);

    const missingJob = await handleRpc({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'gemini_get_job', arguments: { jobId: 'job_0000000000000000' } }
    });
    expect(missingJob.result.isError).toBe(true);
    expect(missingJob.result.structuredContent.code).toBe('JOB_NOT_FOUND');
  });
});
