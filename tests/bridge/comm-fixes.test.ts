// @vitest-environment node
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const fsAny: any = await import('node:fs');
const httpModuleName = 'node:http';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const httpAny: any = await import(/* @vite-ignore */ httpModuleName);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const authMod: any = await import('../../bridge/auth.mjs');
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
    for (const fn of arr) {
      fn(...args);
    }
    return arr.length > 0;
  }
}

const tempDirs: string[] = [];
const activeDaemons: Array<{ stop: () => Promise<void> }> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gwb-comm-fixes-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop();
    await d?.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createInMemoryHttpCall(daemon: {
  handleHttpRequest: (req: unknown, res: unknown) => Promise<void>;
}) {
  return async (
    path: string,
    opts: { method?: string; headers?: Record<string, string>; body?: string } = {}
  ): Promise<{ status: number; body: string }> => {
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
        chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      },
      end(chunk?: string | Uint8Array) {
        if (chunk !== undefined) {
          chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        }
        ended = true;
        resolveEnd();
      }
    };

    const handlerPromise = daemon.handleHttpRequest(req, res);
    queueMicrotask(() => {
      if (opts.body) {
        req.emit('data', Buffer.from(opts.body, 'utf8'));
      }
      req.emit('end');
    });
    await Promise.all([handlerPromise, endPromise]);
    return { status: statusCode, body: chunks.join('') };
  };
}

function parseAuthFailedLogs(logs: string[]): Array<Record<string, unknown>> {
  return logs
    .filter((line) => line.includes('[GeminiWebBridge] auth_failed '))
    .map((line) => JSON.parse(line.split('[GeminiWebBridge] auth_failed ')[1]!));
}

function rawHttpUpgrade(
  port: number,
  path: string,
  headers: Record<string, string> = {}
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpAny.request({
      hostname: '127.0.0.1',
      port,
      path,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        ...headers
      }
    });
    req.on('response', (res: { resume: () => void; statusCode?: number }) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('upgrade', (_res: unknown, socket: { destroy: () => void }) => {
      socket.destroy();
      resolve(101);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('A1: redacted rate-limited auth_failed logging', () => {
  it('logs redacted auth_failed records on HTTP 401 and rate-limits 1/15s per key with suppressedCount', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T04:00:00.000Z'));

    const logs: string[] = [];
    const authDir = makeTempDir();
    const daemon = daemonMod.createBridgeDaemon({
      ephemeral: true,
      port: 0,
      authDir,
      token: 'valid-secret-token-for-test-0001',
      logger: (line: string) => logs.push(line)
    });
    activeDaemons.push(daemon);
    const call = createInMemoryHttpCall(daemon);

    // 1. Bearer auth failure repeated 3 times within 15s
    for (let i = 0; i < 3; i++) {
      const r = await call('/v1/models?foo=SECRET_QUERY_VAL', {
        headers: {
          Authorization: 'Bearer BAD_BEARER_TOKEN_12345',
          Cookie: 'session=SECRET_COOKIE_ABC'
        }
      });
      expect(r.status).toBe(401);
    }

    // 2. Query token auth failure
    expect((await call('/v1/models?token=BAD_QUERY_TOKEN_67890')).status).toBe(401);

    // 3. Multiple auth sources
    expect(
      (
        await call('/v1/models?token=BAD_MULTI_Q', {
          headers: { Authorization: 'Bearer BAD_MULTI_B' }
        })
      ).status
    ).toBe(401);

    // 4. No auth source on different pathname
    expect((await call('/v1/bridge/status')).status).toBe(401);

    let records = parseAuthFailedLogs(logs);
    expect(records).toHaveLength(4);
    expect(records[0]).toMatchObject({
      event: 'auth_failed',
      transport: 'http',
      method: 'GET',
      pathname: '/v1/models',
      authSource: 'bearer',
      suppressedCount: 0
    });
    expect(Object.keys(records[0]!).sort()).toEqual([
      'authSource',
      'event',
      'method',
      'pathname',
      'suppressedCount',
      'transport',
      'ts'
    ]);
    expect(records[1]).toMatchObject({
      pathname: '/v1/models',
      authSource: 'query',
      suppressedCount: 0
    });
    expect(records[2]).toMatchObject({
      pathname: '/v1/models',
      authSource: 'multiple',
      suppressedCount: 0
    });
    expect(records[3]).toMatchObject({
      pathname: '/v1/bridge/status',
      authSource: 'none',
      suppressedCount: 0
    });

    // Advance past 15s window and trigger bearer failure again -> suppressedCount = 2
    vi.advanceTimersByTime(15_001);
    expect(
      (
        await call('/v1/models', {
          headers: { Authorization: 'Bearer BAD_BEARER_RETRY' }
        })
      ).status
    ).toBe(401);

    records = parseAuthFailedLogs(logs);
    expect(records).toHaveLength(5);
    expect(records[4]).toMatchObject({
      event: 'auth_failed',
      transport: 'http',
      pathname: '/v1/models',
      authSource: 'bearer',
      suppressedCount: 2
    });

    const joined = logs.join('\n');
    for (const secret of [
      'valid-secret-token-for-test-0001',
      'BAD_BEARER_TOKEN_12345',
      'BAD_QUERY_TOKEN_67890',
      'BAD_MULTI_Q',
      'BAD_MULTI_B',
      'BAD_BEARER_RETRY',
      'SECRET_QUERY_VAL',
      'SECRET_COOKIE_ABC',
      '?foo=',
      '?token='
    ]) {
      expect(joined).not.toContain(secret);
    }
  });

  it('logs redacted rate-limited auth_failed records on WS /ws 401 upgrades', async () => {
    const logs: string[] = [];
    const authDir = makeTempDir();
    const daemon = daemonMod.createBridgeDaemon({
      ephemeral: true,
      port: 0,
      authDir,
      token: 'valid-ws-secret-token-0002',
      logger: (line: string) => logs.push(line)
    });
    activeDaemons.push(daemon);
    const info = await daemon.start();

    const s1 = await rawHttpUpgrade(info.port, '/ws?extra=WS_QUERY_SECRET', {
      'Sec-WebSocket-Protocol': 'gemini-bridge, auth.deadbeefbadtoken'
    });
    const s2 = await rawHttpUpgrade(info.port, '/ws', {
      'Sec-WebSocket-Protocol': 'gemini-bridge, auth.deadbeefbadtoken2'
    });
    const s3 = await rawHttpUpgrade(info.port, '/ws?token=WS_BAD_QUERY_TOKEN', {
      Cookie: 'sid=WS_COOKIE_SECRET'
    });

    expect([s1, s2, s3]).toEqual([401, 401, 401]);

    const records = parseAuthFailedLogs(logs);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      event: 'auth_failed',
      transport: 'ws',
      method: 'GET',
      pathname: '/ws',
      authSource: 'ws_protocol',
      suppressedCount: 0
    });
    expect(records[1]).toMatchObject({
      event: 'auth_failed',
      transport: 'ws',
      method: 'GET',
      pathname: '/ws',
      authSource: 'query',
      suppressedCount: 0
    });

    const joined = logs.join('\n');
    for (const secret of [
      'valid-ws-secret-token-0002',
      'deadbeefbadtoken',
      'WS_QUERY_SECRET',
      'WS_BAD_QUERY_TOKEN',
      'WS_COOKIE_SECRET',
      '?token=',
      '?extra='
    ]) {
      expect(joined).not.toContain(secret);
    }
  });
});

describe('A3: ensureAuthConfig avoids spurious auth.json rewrite', () => {
  it('skips rewrite (mtime and inode unchanged) when content and 0600 mode match', () => {
    const authDir = makeTempDir();
    const first = authMod.ensureAuthConfig({
      authDir,
      port: 19999,
      token: 'stable-test-token-value'
    });
    expect(existsSync(first.authFilePath)).toBe(true);

    // Backdate mtime so any rewrite is unambiguously detectable.
    const oldTime = new Date('2025-01-01T00:00:00.000Z');
    fsAny.utimesSync(first.authFilePath, oldTime, oldTime);
    const before = fsAny.statSync(first.authFilePath);
    expect(before.mode & 0o777).toBe(0o600);

    const second = authMod.ensureAuthConfig({ authDir });
    const after = fsAny.statSync(first.authFilePath);
    expect(second.token).toBe('stable-test-token-value');
    expect(second.port).toBe(19999);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o600);

    // Mode drift alone should restore 0600 without rewriting file content/mtime.
    chmodSync(first.authFilePath, 0o644);
    fsAny.utimesSync(first.authFilePath, oldTime, oldTime);
    authMod.ensureAuthConfig({ authDir });
    const afterChmod = fsAny.statSync(first.authFilePath);
    expect(afterChmod.mode & 0o777).toBe(0o600);
    expect(afterChmod.ino).toBe(before.ino);

    // Content mismatch should atomically write and leave no .tmp. files behind.
    writeFileSync(first.authFilePath, '{"host":"127.0.0.1","port":19998,"token":"other"}\n', {
      mode: 0o600
    });
    authMod.ensureAuthConfig({ authDir, port: 19999, token: 'stable-test-token-value' });
    const afterRewrite = fsAny.statSync(first.authFilePath);
    expect(afterRewrite.mode & 0o777).toBe(0o600);
    expect(readdirSync(authDir).filter((f) => f.includes('.tmp.'))).toEqual([]);
  });
});

describe('A2/E: completion-gate diagnostics allowlist and TIMEOUT propagation', () => {
  it('keeps valid completion-gate keys in sanitizeDiagnosticsForLog and rejects invalid values', () => {
    const valid = daemonMod.sanitizeDiagnosticsForLog({
      stage: 'gemini',
      phase: 'extracting',
      stopVisible: false,
      actionBarPresent: true,
      videoState: 'ready_pending',
      lastTextLength: 42.9,
      mediaMatchSource: 'video_state',
      extraUnsafe: 'MUST_DROP'
    });
    expect(valid).toEqual({
      stage: 'gemini',
      phase: 'extracting',
      stopVisible: false,
      actionBarPresent: true,
      videoState: 'ready_pending',
      lastTextLength: 42,
      mediaMatchSource: 'video_state'
    });

    const invalid = daemonMod.sanitizeDiagnosticsForLog({
      phase: 'bogus_phase',
      videoState: 'bogus_video',
      mediaMatchSource: 'bogus_source',
      lastTextLength: -5
    });
    expect(invalid).toBeUndefined();
  });

  it('merges TASK_CHUNK completion-gate diagnostics into TIMEOUT diagnostics without inflating chunksReceived', async () => {
    const authDir = makeTempDir();
    const daemon = daemonMod.createBridgeDaemon({
      ephemeral: true,
      port: 0,
      authDir,
      token: 'gate-timeout-test-token',
      minRequestTimeoutMs: 50,
      requestTtlGraceMs: 5_000,
      logger: () => undefined
    });
    activeDaemons.push(daemon);

    let capturedReqId = '';
    const emitter = new MiniEmitter();
    const ws = Object.assign(emitter, {
      isOpen: true,
      sendJson(obj: Record<string, unknown>) {
        if (obj.type === 'ASK_GEMINI') {
          capturedReqId = String(obj.requestId);
          queueMicrotask(() => {
            emitter.emit(
              'message',
              JSON.stringify({
                type: 'TASK_ACCEPTED',
                requestId: capturedReqId,
                taskId: 't_gate_1'
              })
            );
            emitter.emit(
              'message',
              JSON.stringify({
                type: 'TASK_CHUNK',
                requestId: capturedReqId,
                taskId: 't_gate_1',
                text: 'Partial reply',
                diagnostics: {
                  phase: 'streaming',
                  stopVisible: true,
                  actionBarPresent: false,
                  videoState: 'none',
                  lastTextLength: 13,
                  mediaMatchSource: 'none'
                }
              })
            );
            // Gate-only update with unchanged text -> updates gate, does NOT inflate chunksReceived
            emitter.emit(
              'message',
              JSON.stringify({
                type: 'TASK_CHUNK',
                requestId: capturedReqId,
                taskId: 't_gate_1',
                text: 'Partial reply',
                diagnostics: {
                  phase: 'streaming',
                  stopVisible: false,
                  actionBarPresent: false,
                  videoState: 'none',
                  lastTextLength: 13,
                  mediaMatchSource: 'none'
                }
              })
            );
          });
        }
      },
      close() {
        this.isOpen = false;
      },
      ping() {
        return undefined;
      }
    });

    daemon.attachExtensionSocket(ws);
    emitter.emit(
      'message',
      JSON.stringify({
        type: 'HELLO',
        fixedConversations: true,
        fixedModelSwitch: true,
        extensionVersion: '1.2.3'
      })
    );

    const call = createInMemoryHttpCall(daemon);
    const res = await call('/bridge/ask', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer gate-timeout-test-token',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        prompt: 'hello',
        timeout_ms: 120
      })
    });

    expect(res.status).toBe(504);
    const payload = JSON.parse(res.body);
    expect(payload.code).toBe('TIMEOUT');
    expect(payload.diagnostics).toMatchObject({
      stage: 'gemini',
      accepted: true,
      chunksReceived: 1,
      phase: 'streaming',
      stopVisible: false,
      actionBarPresent: false,
      videoState: 'none',
      lastTextLength: 13,
      mediaMatchSource: 'none'
    });
  });
});
