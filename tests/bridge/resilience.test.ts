// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import {
  isHeartbeatStale,
  sanitizeLocalBridgeWsUrl
} from '../../src/shared/local-bridge-protocol';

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
  while (activeDaemons.length > 0) {
    await activeDaemons.pop()?.stop();
  }
});

function createInMemoryHttpCall(daemon: {
  handleHttpRequest: (req: unknown, res: unknown) => Promise<void>;
}) {
  const encoder = new TextEncoder();
  return async (
    path: string,
    opts: { method?: string; headers?: Record<string, string>; body?: string } = {}
  ): Promise<{ status: number; text: () => Promise<string>; json: () => Promise<unknown> }> => {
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
  autoPong?: boolean;
  onAsk?: (
    sendToDaemon: (obj: unknown) => void,
    msg: { requestId: string; prompt: string }
  ) => void;
} = {}) {
  const emitter = new MiniEmitter();
  const sentToExtension: Array<{ type?: string; requestId?: string }> = [];
  const ws = Object.assign(emitter, {
    isOpen: true,
    ping: () => true,
    close(closeCode = 1000, reason = 'closed') {
      if (!this.isOpen) return;
      this.isOpen = false;
      emitter.emit('close', closeCode, reason);
    },
    sendJson(obj: unknown) {
      const msg = obj as { type?: string; requestId?: string; prompt?: string };
      sentToExtension.push(msg);
      if (msg.type === 'PING' && options.autoPong) {
        emitter.emit('message', JSON.stringify({ type: 'PONG', ts: Date.now() }));
      }
      if (msg.type === 'ASK_GEMINI' && msg.requestId && typeof msg.prompt === 'string') {
        options.onAsk?.(
          (replyObj) => emitter.emit('message', JSON.stringify(replyObj)),
          { requestId: msg.requestId, prompt: msg.prompt }
        );
      }
      return true;
    }
  });
  return { ws, sentToExtension };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('WebSocket heartbeat, stale health, URL hygiene and diagnostics', () => {
  it('strips embedded credentials and token-like query params from runtime WS URLs', () => {
    expect(sanitizeLocalBridgeWsUrl('ws://127.0.0.1:18765/ws?token=secret#frag')).toBe(
      'ws://127.0.0.1:18765/ws'
    );
    const sanitized = sanitizeLocalBridgeWsUrl(
      'ws://user:pass@127.0.0.1:18765/ws?auth=abc&key=xyz&x=1'
    );
    expect(sanitized).not.toContain('user');
    expect(sanitized).not.toContain('pass');
    expect(sanitized).not.toContain('abc');
    expect(sanitized).not.toContain('xyz');
    expect(sanitized).toContain('x=1');
    expect(sanitizeLocalBridgeWsUrl('http://127.0.0.1:18765/ws')).toBe('');
    expect(isHeartbeatStale(1000, 2000, 1500)).toBe(false);
    expect(isHeartbeatStale(1000, 2000, 999)).toBe(true);
    expect(isHeartbeatStale(0, 999999, 1)).toBe(false);
  });

  it('reports healthy extension, exposes only credential-free WS URL in /health', async () => {
    const token = 'secret-runtime-token-xyz';
    const daemon = daemonMod.createBridgeDaemon({
      port: 18765,
      token,
      ephemeral: true,
      minIntervalMs: 1,
      heartbeatIntervalMs: 1000,
      heartbeatTimeoutMs: 5000
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);
    const { ws } = createMockSocket();
    daemon.attachExtensionSocket(ws);
    ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, extensionVersion: '1.2.0-test' }));

    const health = await invoke('/health');
    const text = await health.text();
    const json = JSON.parse(text) as {
      wsUrl: string;
      extensionConnected: boolean;
      extensionHealthy: boolean;
      extensionSocketOpen: boolean;
      extensionStale: boolean;
    };
    expect(json).toMatchObject({
      wsUrl: 'ws://127.0.0.1:18765/ws',
      extensionConnected: true,
      extensionHealthy: true,
      extensionSocketOpen: true,
      extensionStale: false
    });
    expect(text).not.toContain(token);
    expect(text).not.toContain('auth.');
  });

  it('marks an idle socket stale and refuses to dispatch new tasks to it', async () => {
    const daemon = daemonMod.createBridgeDaemon({
      port: 18765,
      token: 'token-stale',
      ephemeral: true,
      minIntervalMs: 1,
      heartbeatIntervalMs: 1000,
      heartbeatTimeoutMs: 35,
      acceptTimeoutMs: 200
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);
    const { ws } = createMockSocket();
    daemon.attachExtensionSocket(ws);
    ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, extensionVersion: '1.2.0-test' }));

    await sleep(60);
    const health = await invoke('/health');
    const healthJson = (await health.json()) as {
      extensionConnected: boolean;
      extensionSocketOpen: boolean;
      extensionHealthy: boolean;
      extensionStale: boolean;
    };
    expect(healthJson).toMatchObject({
      extensionConnected: false,
      extensionHealthy: false,
      extensionSocketOpen: true,
      extensionStale: true
    });

    const res = await invoke('/bridge/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-stale' },
      body: JSON.stringify({ prompt: 'stale dispatch', new_chat: true })
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, code: 'EXTENSION_STALE' });
    expect(ws.isOpen).toBe(false);
  });

  it('keeps the connection healthy on PONG and closes it when heartbeat expires', async () => {
    const daemonHealthy = daemonMod.createBridgeDaemon({
      port: 18765,
      token: 'token-pong',
      ephemeral: true,
      minIntervalMs: 1,
      heartbeatIntervalMs: 15,
      heartbeatTimeoutMs: 60
    });
    activeDaemons.push(daemonHealthy);
    const invokeHealthy = createInMemoryHttpCall(daemonHealthy);
    const { ws: pongWs } = createMockSocket({ autoPong: true });
    daemonHealthy.attachExtensionSocket(pongWs);
    pongWs.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));
    await sleep(70);
    const healthyJson = (await (await invokeHealthy('/health')).json()) as {
      extensionConnected: boolean;
      extensionHealthy: boolean;
      extensionLastPongAgeMs: number | null;
      extensionLastError: string | null;
    };
    expect(healthyJson.extensionConnected).toBe(true);
    expect(healthyJson.extensionHealthy).toBe(true);
    expect(healthyJson.extensionLastPongAgeMs).not.toBeNull();
    expect(healthyJson.extensionLastError).toBeNull();

    const daemonStale = daemonMod.createBridgeDaemon({
      port: 18765,
      token: 'token-nopong',
      ephemeral: true,
      minIntervalMs: 1,
      heartbeatIntervalMs: 10,
      heartbeatTimeoutMs: 30
    });
    activeDaemons.push(daemonStale);
    const invokeStale = createInMemoryHttpCall(daemonStale);
    const { ws: silentWs } = createMockSocket();
    daemonStale.attachExtensionSocket(silentWs);
    silentWs.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));
    await sleep(80);
    const staleJson = (await (await invokeStale('/health')).json()) as {
      extensionConnected: boolean;
      extensionSocketOpen: boolean;
      extensionLastError: string | null;
    };
    expect(staleJson.extensionConnected).toBe(false);
    expect(staleJson.extensionSocketOpen).toBe(false);
    expect(staleJson.extensionLastError).toBe('EXTENSION_STALE');
  });

  it('fails an active request with EXTENSION_STALE when heartbeat expires mid-task', async () => {
    const daemon = daemonMod.createBridgeDaemon({
      port: 18765,
      token: 'token-midtask',
      ephemeral: true,
      minIntervalMs: 1,
      heartbeatIntervalMs: 10,
      heartbeatTimeoutMs: 25,
      acceptTimeoutMs: 2000
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);
    const { ws } = createMockSocket({ onAsk: () => undefined });
    daemon.attachExtensionSocket(ws);
    ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));
    const startedAt = Date.now();
    const res = await invoke('/bridge/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-midtask' },
      body: JSON.stringify({ prompt: 'mid-task heartbeat loss', new_chat: true })
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, code: 'EXTENSION_STALE' });
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });
});

describe('Distinct diagnostics: not accepted, page unresponsive, Gemini timeout, attachment failure', () => {
  it('distinguishes extension accept timeout (EXTENSION_NO_ACK) from Gemini generation timeout', async () => {
    const daemonNoAck = daemonMod.createBridgeDaemon({
      port: 18765,
      token: 'token-noack',
      ephemeral: true,
      minIntervalMs: 1,
      acceptTimeoutMs: 30,
      minRequestTimeoutMs: 1000,
      heartbeatIntervalMs: 1000,
      heartbeatTimeoutMs: 5000
    });
    activeDaemons.push(daemonNoAck);
    const invokeNoAck = createInMemoryHttpCall(daemonNoAck);
    const { ws: wsNoAck, sentToExtension } = createMockSocket({ onAsk: () => undefined });
    daemonNoAck.attachExtensionSocket(wsNoAck);
    wsNoAck.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));
    const noAck = await invokeNoAck('/bridge/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-noack' },
      body: JSON.stringify({ prompt: 'no accept', new_chat: true, timeout_ms: 1000 })
    });
    expect(noAck.status).toBe(504);
    expect(await noAck.json()).toMatchObject({
      ok: false,
      code: 'EXTENSION_NO_ACK',
      diagnostics: { stage: 'accepting', accepted: false }
    });
    expect(sentToExtension.some((m) => m.type === 'CANCEL_REQUEST')).toBe(true);

    const daemonTimeout = daemonMod.createBridgeDaemon({
      port: 18765,
      token: 'token-timeout',
      ephemeral: true,
      minIntervalMs: 1,
      acceptTimeoutMs: 1000,
      minRequestTimeoutMs: 20,
      heartbeatIntervalMs: 1000,
      heartbeatTimeoutMs: 5000
    });
    activeDaemons.push(daemonTimeout);
    const invokeTimeout = createInMemoryHttpCall(daemonTimeout);
    const { ws: wsTimeout, sentToExtension: timeoutSent } = createMockSocket({
      onAsk: (send, msg) => {
        send({ type: 'TASK_ACCEPTED', requestId: msg.requestId, taskId: 't_timeout' });
      }
    });
    daemonTimeout.attachExtensionSocket(wsTimeout);
    wsTimeout.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));
    const timedOut = await invokeTimeout('/bridge/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-timeout' },
      body: JSON.stringify({ prompt: 'slow gemini', new_chat: true, timeout_ms: 40 })
    });
    expect(timedOut.status).toBe(504);
    const timedOutJson = (await timedOut.json()) as {
      code: string;
      error: string;
      diagnostics: { stage: string; accepted: boolean; chunksReceived: number };
    };
    expect(timedOutJson.code).toBe('TIMEOUT');
    expect(timedOutJson.error).toContain('Gemini 生成超时');
    expect(timedOutJson.diagnostics).toMatchObject({
      stage: 'gemini',
      accepted: true,
      chunksReceived: 0
    });
    expect(timeoutSent.some((m) => m.type === 'CANCEL_REQUEST')).toBe(true);
  });

  it('passes through PAGE_UNRESPONSIVE and ATTACHMENT_FAILED task errors with distinct codes/status', async () => {
    const daemon = daemonMod.createBridgeDaemon({
      port: 18765,
      token: 'token-errors',
      ephemeral: true,
      minIntervalMs: 1,
      acceptTimeoutMs: 1000,
      heartbeatIntervalMs: 1000,
      heartbeatTimeoutMs: 5000
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);
    let nextError: { code: string; message: string; diagnostics?: Record<string, unknown> } = {
      code: 'PAGE_UNRESPONSIVE',
      message: 'page stuck',
      diagnostics: { elapsedMs: 20000, lastTextLength: 0, hasMedia: false }
    };
    const { ws } = createMockSocket({
      onAsk: (send, msg) => {
        send({ type: 'TASK_ACCEPTED', requestId: msg.requestId, taskId: 't_err' });
        send({ type: 'TASK_ERROR', requestId: msg.requestId, taskId: 't_err', ...nextError });
      }
    });
    daemon.attachExtensionSocket(ws);
    ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));

    const pageRes = await invoke('/bridge/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-errors' },
      body: JSON.stringify({ prompt: 'page stuck', new_chat: true })
    });
    expect(pageRes.status).toBe(504);
    expect(await pageRes.json()).toMatchObject({
      ok: false,
      code: 'PAGE_UNRESPONSIVE',
      diagnostics: { elapsedMs: 20000, lastTextLength: 0, hasMedia: false }
    });

    nextError = { code: 'ATTACHMENT_FAILED', message: 'attachment pipe failed' };
    const attRes = await invoke('/bridge/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-errors' },
      body: JSON.stringify({ prompt: 'attachment fail', new_chat: true })
    });
    expect(attRes.status).toBe(502);
    expect(await attRes.json()).toMatchObject({ ok: false, code: 'ATTACHMENT_FAILED' });
  });

  it('surfaces extension attachmentError and disk-save failures without losing the text reply', async () => {
    const daemon = daemonMod.createBridgeDaemon({
      port: 18765,
      token: 'token-attach',
      ephemeral: true,
      minIntervalMs: 1,
      acceptTimeoutMs: 1000,
      heartbeatIntervalMs: 1000,
      heartbeatTimeoutMs: 5000
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);
    const { ws } = createMockSocket({
      onAsk: (send, msg) => {
        send({
          type: 'TASK_DONE', conversationId: '0123456789abcdef',
          requestId: msg.requestId,
          taskId: 't_attach',
          finalText: 'text still returned',
          modelLabel: 'Gemini',
          attachmentError: '附件提取失败：boom'
        });
      }
    });
    daemon.attachExtensionSocket(ws);
    ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));

    const res = await invoke('/bridge/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-attach' },
      body: JSON.stringify({ prompt: 'attachment error', new_chat: true })
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; text: string; attachmentError: string };
    expect(json.ok).toBe(true);
    expect(json.text).toBe('text still returned');
    expect(json.attachmentError).toContain('附件提取失败');
    expect(json).not.toHaveProperty('attachments');

    daemon.attachmentStore.saveAll = async () => {
      throw new Error('disk full');
    };
    const { ws: ws2 } = createMockSocket({
      onAsk: (send, msg) => {
        send({
          type: 'TASK_DONE', conversationId: '0123456789abcdef',
          requestId: msg.requestId,
          taskId: 't_attach2',
          finalText: 'text survives save failure',
          modelLabel: 'Gemini',
          attachments: [
            { filename: 'a.txt', mimeType: 'text/plain', size: 1, base64: 'YQ==' }
          ]
        });
      }
    });
    ws.close();
    daemon.attachExtensionSocket(ws2);
    ws2.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));
    const v1 = await invoke('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-attach' },
      body: JSON.stringify({
        model: 'gemini-web',
        messages: [{ role: 'user', content: 'save failure' }]
      })
    });
    expect(v1.status).toBe(200);
    const v1Json = (await v1.json()) as {
      choices: Array<{ message: { content: string; attachmentError?: string } }>;
      attachmentError?: string;
    };
    expect(v1Json.choices[0]?.message.content).toBe('text survives save failure');
    expect(v1Json.attachmentError).toContain('附件回传落盘失败');
    expect(v1Json.attachmentError).toContain('disk full');
    expect(v1Json.choices[0]?.message.attachmentError).toContain('disk full');
  });
});
