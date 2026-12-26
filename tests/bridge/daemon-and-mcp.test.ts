// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { isLoopbackWsUrl } from '../../src/shared/local-bridge-protocol';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const daemonMod: any = await import('../../bridge/daemon.mjs');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mcpMod: any = await import('../../bridge/mcp-server.mjs');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const formatMod: any = await import('../../bridge/openai-format.mjs');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const wsMod: any = await import('../../bridge/ws-server.mjs');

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

interface ActiveDaemon {
  stop: () => Promise<void>;
}

const activeDaemons: ActiveDaemon[] = [];

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop();
    await d?.stop();
  }
});

function createInMemoryHttpCall(daemon: { handleHttpRequest: (req: unknown, res: unknown) => Promise<void> }) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  return async (
    path: string,
    opts: { method?: string; headers?: Record<string, string>; body?: string } = {}
  ): Promise<{ ok: boolean; status: number; text: () => Promise<string>; json: () => Promise<unknown> }> => {
    const req = Object.assign(new MiniEmitter(), {
      method: opts.method ?? 'GET',
      url: path,
      headers: Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
      destroy: () => undefined
    });

    let statusCode = 200;
    const chunks: string[] = [];
    let ended = false;
    let resolveEnd!: () => void;
    const endPromise = new Promise<void>((r) => {
      resolveEnd = r;
    });

    const pushChunk = (chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true }));
    };

    const res = {
      get writableEnded() {
        return ended;
      },
      writeHead(code: number) {
        statusCode = code;
      },
      write(chunk: string | Uint8Array) {
        pushChunk(chunk);
      },
      end(chunk?: string | Uint8Array) {
        if (chunk !== undefined) {
          pushChunk(chunk);
        }
        ended = true;
        resolveEnd();
      }
    };

    const handlerPromise = daemon.handleHttpRequest(req, res);
    queueMicrotask(() => {
      if (opts.body) {
        req.emit('data', encoder.encode(opts.body));
      }
      req.emit('end');
    });

    await Promise.all([handlerPromise, endPromise]);
    const bodyText = chunks.join('');
    return {
      ok: statusCode >= 200 && statusCode < 300,
      status: statusCode,
      text: async () => bodyText,
      json: async () => JSON.parse(bodyText)
    };
  };
}

function createMockExtensionSocket(
  onAsk: (sendToDaemon: (obj: unknown) => void, msg: { requestId: string; prompt: string; targetId: string | null; switchModel?: string; thinkingLevel?: string; thinkingLevelExplicit?: boolean; newChatMode?: string; newChat: boolean }) => void
) {
  const emitter = new MiniEmitter();
  const ws = Object.assign(emitter, {
    isOpen: true,
    ping: () => true,
    close() {
      if (!this.isOpen) return;
      this.isOpen = false;
      emitter.emit('close', 1000, 'closed');
    },
    sendJson(obj: unknown) {
      const msg = obj as { type?: string; requestId?: string; prompt?: string; targetId?: string | null; switchModel?: string; thinkingLevel?: string; thinkingLevelExplicit?: boolean; newChatMode?: string; newChat?: boolean };
      if (msg.type === 'ASK_GEMINI' && msg.requestId && typeof msg.prompt === 'string') {
        onAsk(
          (replyObj) => emitter.emit('message', JSON.stringify(replyObj)),
          { requestId: msg.requestId, prompt: msg.prompt, targetId: msg.targetId ?? null, switchModel: msg.switchModel, thinkingLevel: msg.thinkingLevel, thinkingLevelExplicit: msg.thinkingLevelExplicit, newChatMode: msg.newChatMode, newChat: Boolean(msg.newChat) }
        );
      }
      return true;
    }
  });
  return ws;
}

function buildMaskedClientTextFrame(text: string): Uint8Array {
  const payload = new TextEncoder().encode(text);
  const mask = new Uint8Array([0x12, 0x34, 0x56, 0x78]);
  let header: Uint8Array;
  if (payload.length < 126) {
    header = new Uint8Array([0x81, 0x80 | payload.length]);
  } else {
    header = new Uint8Array(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header[2] = (payload.length >> 8) & 0xff;
    header[3] = payload.length & 0xff;
  }
  const out = new Uint8Array(header.length + mask.length + payload.length);
  out.set(header, 0);
  out.set(mask, header.length);
  for (let i = 0; i < payload.length; i++) {
    out[header.length + mask.length + i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
  }
  return out;
}

describe('Local Bridge security, RFC 6455 WS & formatting helpers', () => {
  it('allows only loopback ws protocol URLs', () => {
    const wsProto = 'ws:';
    const wssProto = 'wss:';
    const httpProto = 'http:';
    expect(isLoopbackWsUrl(`${wsProto}//127.0.0.1:18765/ws`)).toBe(true);
    expect(isLoopbackWsUrl(`${wsProto}//localhost:18765/ws`)).toBe(true);
    expect(isLoopbackWsUrl(`${wsProto}//[::1]:18765/ws`)).toBe(true);
    expect(isLoopbackWsUrl(`${wsProto}//203.0.113.5:18765/ws`)).toBe(false);
    expect(isLoopbackWsUrl(`${wssProto}//127.0.0.1:18765/ws`)).toBe(false);
    expect(isLoopbackWsUrl(`${httpProto}//127.0.0.1:18765/ws`)).toBe(false);
  });

  it('computes RFC 6455 accept key and decodes short + extended masked client frames', () => {
    expect(wsMod.computeAcceptKey('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');

    const fakeSocket = Object.assign(new MiniEmitter(), {
      destroyed: false,
      written: [] as Uint8Array[],
      write(buf: Uint8Array) {
        this.written.push(buf);
      },
      end() {
        this.destroyed = true;
      }
    });
    const ws = new wsMod.SimpleWebSocket(fakeSocket);
    const received: string[] = [];
    ws.on('message', (txt: string) => received.push(txt));

    const shortMsg = '{"type":"HELLO"}';
    const longMsg = 'A'.repeat(300);
    fakeSocket.emit('data', buildMaskedClientTextFrame(shortMsg));
    fakeSocket.emit('data', buildMaskedClientTextFrame(longMsg));

    expect(received).toEqual([shortMsg, longMsg]);
  });

  it('formats OpenAI messages and computes incremental SSE deltas', () => {
    expect(formatMod.formatOpenAIMessagesToPrompt([{ role: 'user', content: 'Hello' }])).toBe('Hello');
    expect(
      formatMod.formatOpenAIMessagesToPrompt([
        { role: 'system', content: 'Be terse.' },
        { role: 'user', content: [{ type: 'text', text: 'Explain MV3.' }] }
      ])
    ).toBe('[System]\nBe terse.\n\n[User]\nExplain MV3.');
    expect(formatMod.computeIncrementalDelta('Hello', 'Hello world')).toBe(' world');
  });
});

describe('Local Bridge Daemon + OpenAI-compatible API + MCP Server', () => {
  it('enforces Bearer auth and returns 503 when extension is disconnected', async () => {
    const daemon = daemonMod.createBridgeDaemon({ port: 18765, token: 'token-abc', ephemeral: true, minIntervalMs: 5 });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);

    const unauth = await invoke('/v1/models');
    expect(unauth.status).toBe(401);

    const models = await invoke('/v1/models', { headers: { Authorization: 'Bearer token-abc' } });
    expect(models.status).toBe(200);
    const modelsJson = (await models.json()) as { data: Array<{ id: string }> };
    expect(modelsJson.data.map((m) => m.id)).toContain('gemini-web');

    const res = await invoke('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-abc' },
      body: JSON.stringify({ model: 'gemini-web', messages: [{ role: 'user', content: 'Hi' }] })
    });
    expect(res.status).toBe(503);
  });

  it('handles OpenAI non-streaming, SSE streaming, secret blocking, and FIFO serialization', async () => {
    const token = 'token-xyz';
    const daemon = daemonMod.createBridgeDaemon({ port: 18765, token, ephemeral: true, minIntervalMs: 10 });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);
    const dispatchOrder: string[] = [];

    const mockWs = createMockExtensionSocket((sendToDaemon, msg) => {
      dispatchOrder.push(msg.prompt);
      sendToDaemon({ type: 'TASK_ACCEPTED', requestId: msg.requestId, taskId: `t_${msg.requestId}` });
      setTimeout(() => {
        sendToDaemon({
          type: 'TASK_CHUNK',
          requestId: msg.requestId,
          taskId: `t_${msg.requestId}`,
          text: `Echo: ${msg.prompt.slice(0, 4)}`
        });
      }, 10);
      setTimeout(() => {
        sendToDaemon({
          type: 'TASK_DONE', conversationId: '0123456789abcdef',
          requestId: msg.requestId,
          taskId: `t_${msg.requestId}`,
          finalText: `Echo: ${msg.prompt}`,
          modelLabel: 'Gemini 2.5 Pro'
        });
      }, 25);
    });
    daemon.attachExtensionSocket(mockWs);
    mockWs.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, extensionVersion: '1.2.0-test' }));

    // Secret blocking check
    const secretRes = await invoke('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        model: 'gemini-web',
        messages: [{ role: 'user', content: `Here is my key ${'sk-' + '1234567890abcdefghij'}` }]
      })
    });
    expect(secretRes.status).toBe(400);

    // Concurrent requests should execute strictly in FIFO order
    const [r1, r2] = (await Promise.all([
      invoke('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: 'gemini-web', messages: [{ role: 'user', content: 'FIRST_REQ' }] })
      }).then((r) => r.json()),
      invoke('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: 'gemini-web', messages: [{ role: 'user', content: 'SECOND_REQ' }] })
      }).then((r) => r.json())
    ])) as Array<{ choices: Array<{ message: { content: string } }> }>;

    expect(r1?.choices[0]?.message.content).toBe('Echo: FIRST_REQ');
    expect(r2?.choices[0]?.message.content).toBe('Echo: SECOND_REQ');
    expect(dispatchOrder).toEqual(['FIRST_REQ', 'SECOND_REQ']);

    // SSE streaming check
    const streamRes = await invoke('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        model: 'gemini-web',
        stream: true,
        messages: [{ role: 'user', content: 'STREAM_ME' }]
      })
    });
    expect(streamRes.status).toBe(200);
    const sseText = await streamRes.text();
    expect(sseText).toContain('chat.completion.chunk');
    expect(sseText).toContain('data: [DONE]');
    const assembled = sseText
      .split('\n\n')
      .filter((block) => block.startsWith('data: {'))
      .map((block) => JSON.parse(block.slice(6)) as { choices?: Array<{ delta?: { content?: string } }> })
      .map((chunk) => chunk.choices?.[0]?.delta?.content ?? '')
      .join('');
    expect(assembled).toBe('Echo: STREAM_ME');

    mockWs.close();
  });

  it('serves MCP JSON-RPC initialize, tools/list, gemini_bridge_status, and ask_gemini_web', async () => {
    const token = 'token-mcp';
    const daemon = daemonMod.createBridgeDaemon({ port: 18765, token, ephemeral: true, minIntervalMs: 5 });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);

    const mockWs = createMockExtensionSocket((sendToDaemon, msg) => {
      sendToDaemon({
        type: 'TASK_DONE', conversationId: '0123456789abcdef',
        requestId: msg.requestId,
        taskId: `t_${msg.requestId}`,
        finalText: `MCP Reply for: ${msg.prompt} (newChat=${msg.newChat})`,
        modelLabel: 'Gemini 2.5 Pro'
      });
    });
    daemon.attachExtensionSocket(mockWs);
    mockWs.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, extensionVersion: '1.2.0-test' }));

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

    const initRes = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    expect(initRes.result.serverInfo.name).toBe('gemini-web-bridge');

    const listRes = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const toolNames = listRes.result.tools.map((t: { name: string }) => t.name);
    expect(toolNames).toEqual([
      'ask_gemini_web',
      'gemini_bridge_status',
      'gemini_submit_job',
      'gemini_wait_events',
      'gemini_list_jobs',
      'gemini_get_job',
      'gemini_get_job_result'
    ]);

    const statusRes = await handleRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'gemini_bridge_status', arguments: {} }
    });
    const statusJson = JSON.parse(statusRes.result.content[0].text);
    expect(statusJson.extensionConnected).toBe(true);

    const askRes = await handleRpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'ask_gemini_web', arguments: { prompt: 'Review this diff', new_chat: true } }
    });
    expect(askRes.result.isError).toBeUndefined();
    expect(askRes.result.content[0].text).toBe('MCP Reply for: Review this diff (newChat=true)');
    const pinned = await handleRpc({
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'ask_gemini_web', arguments: {
        prompt: 'Continue', conversation: '0123456789abcdef', new_chat: true
      } }
    });
    expect(pinned.result.structuredContent.conversationId).toBe('0123456789abcdef');
    expect(pinned.result.content[0].text).toContain('newChat=false');

    mockWs.close();
  });
});

it('authenticates WebSocket without reflecting the credential and survives a reset', () => {
  const daemon = daemonMod.createBridgeDaemon({ token: 'abc', ephemeral: true });
  activeDaemons.push(daemon);
  for (const credential of ['bad', '616263']) {
    const writes: string[] = [];
    const socket = Object.assign(new MiniEmitter(), {
      write: (line: string) => writes.push(line),
      destroy: () => undefined,
      end: () => undefined
    });
    daemon.server.emit('upgrade', {
      url: '/ws',
      headers: {
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'sec-websocket-protocol': 'gemini-bridge, auth.' + credential
      }
    }, socket);
    expect(writes[0]).not.toContain('auth.');
    if (credential === 'bad') {
      expect(writes[0]).toContain('401 Unauthorized');
    } else {
      expect(writes[0]).toContain('Sec-WebSocket-Protocol: gemini-bridge');
      socket.emit('error', new Error('connection reset'));
    }
  }
});

it('refreshes auth for status and ask in the same MCP session without replaying a request', async () => {
  const daemon = daemonMod.createBridgeDaemon({ token: 'current', ephemeral: true });
  activeDaemons.push(daemon);
  const invoke = createInMemoryHttpCall(daemon);
  let submissions = 0;
  const socket = createMockExtensionSocket((send, msg) => {
    submissions++;
    send({ type: 'TASK_DONE', conversationId: '0123456789abcdef', requestId: msg.requestId, taskId: 'test', finalText: 'done' });
  });
  daemon.attachExtensionSocket(socket);
  socket.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));
  let token = 'stale';
  const rpc = mcpMod.createMcpHandler(
    () => ({ host: '127.0.0.1', port: 18765, token }),
    { autoStart: false, fetchImpl: (url: string, opts: Parameters<typeof invoke>[1]) =>
      invoke(new URL(url).pathname, opts) }
  );
  const call = async (name: string) => (await rpc({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { prompt: 'test' } }
  })).result.content[0].text;
  expect(JSON.parse(await call('gemini_bridge_status'))).toMatchObject({
    extensionConnected: true, authenticated: false, authHttpStatus: 401, ready: false
  });
  expect(await call('ask_gemini_web')).toContain('401');
  expect(submissions).toBe(0);
  token = 'current';
  expect(JSON.parse(await call('gemini_bridge_status'))).toMatchObject({
    authenticated: true, authHttpStatus: 200, ready: true
  });
  expect(await call('ask_gemini_web')).toBe('done');
  expect(submissions).toBe(1);
});

it('serializes first creation, pins explicit URLs across JSON/SSE and never falls back', async () => {
  const id = 'aaaaaaaaaaaaaaaa';
  const other = 'bbbbbbbbbbbbbbbb';
  const token = crypto.randomUUID();
  const daemon = daemonMod.createBridgeDaemon({ ephemeral: true, token, minIntervalMs: 1 });
  activeDaemons.push(daemon);
  const seen: Array<string | null> = [];
  const ws = createMockExtensionSocket((send, { requestId, targetId, newChat }) => {
    seen.push(targetId);
    expect(newChat).toBe(targetId === null);
    setTimeout(() => {
      if (targetId === 'cccccccccccccccc') {
        send({ type: 'TASK_ERROR', requestId, code: 'CONVERSATION_NOT_FOUND' });
      } else {
        send({ type: 'TASK_DONE', requestId, conversationId: targetId ?? id, finalText: 'ok' });
      }
    }, 5);
  });
  daemon.attachExtensionSocket(ws);
  const invoke = createInMemoryHttpCall(daemon);
  const ask = (extra = {}) => invoke('/v1/chat/completions', {
    method: 'POST', headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'test' }], ...extra })
  });
  expect((await ask()).status).toBe(503);
  ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));
  const pair = await Promise.all([ask(), ask({ new_chat: false })]);
  for (const r of pair) expect(await r.json()).toMatchObject({ conversationId: id });
  expect(await (await ask({ conversation: other, new_chat: true })).json()).toMatchObject({ conversationId: other });
  expect(await (await ask({ stream: true, conversation: 'https://gemini.google.com/app/' + other })).text())
    .toContain('"conversationId":"' + other + '"');
  for (const model of ['氦', 'Neon']) {
    expect((await ask({ conversation: other, model })).status).toBe(422);
  }
  for (const conversation of [null, '', 'foo', id + '/', 'https://gemini.google.com/share/' + id,
    'https://example.org/app/' + id, 'https://gemini.google.com/app/' + id + '?x',
    'https://gemini.google.com/u/0/../app/' + id]) {
    expect((await ask({ conversation })).status).toBe(400);
  }
  expect((await ask({ task_name: 'unknown' })).status).toBe(404);
  expect(await (await ask({ conversation: 'cccccccccccccccc' })).json())
    .toMatchObject({ error: { code: 'CONVERSATION_NOT_FOUND' } });
  expect(await (await ask()).json()).toMatchObject({ conversationId: id });
  expect(seen).toEqual([null, id, other, other, 'cccccccccccccccc', id]);
});

it('keeps early ID after a failed generation and refuses a different completion ID', async () => {
  const token = crypto.randomUUID();
  const daemon = daemonMod.createBridgeDaemon({ ephemeral: true, token, minIntervalMs: 0 });
  activeDaemons.push(daemon);
  const id = '0123456789abcdef';
  const seen: Array<string | null> = [];
  const ws = createMockExtensionSocket((send, { requestId, targetId }) => {
    seen.push(targetId);
    if (!targetId) {
      send({ type: 'TASK_CONVERSATION', requestId, conversationId: id });
      send({ type: 'TASK_ERROR', requestId, code: 'TIMEOUT' });
    } else {
      send({ type: 'TASK_DONE', requestId, conversationId: 'aaaaaaaaaaaaaaaa', finalText: 'wrong' });
    }
  });
  daemon.attachExtensionSocket(ws);
  ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));
  const invoke = createInMemoryHttpCall(daemon);
  const ask = () => invoke('/bridge/ask', {
    method: 'POST', headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ prompt: 'test' })
  });
  expect(await (await ask()).json()).toMatchObject({ code: 'TIMEOUT' });
  expect(await (await ask()).json()).toMatchObject({ code: 'CONVERSATION_MISMATCH' });
  expect(seen).toEqual([null, id]);
});

it('pins three connector paths independently of body fields and passes model requests only to a bound target', async () => {
  const { mkdtempSync, rmSync, readFileSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { mergeMuseBindings }: any = await import('../../bridge/bind-muse.mjs');
  const configDir = mkdtempSync(join(tmpdir(), 'scoped-'));
  try {
    const token = crypto.randomUUID();
    const daemon = daemonMod.createBridgeDaemon({ configDir, ephemeral: true, token, minIntervalMs: 0 });
    activeDaemons.push(daemon);
    const seen: unknown[] = [];
    const ws = createMockExtensionSocket((send, { requestId, targetId, switchModel, newChat }) => {
      seen.push([targetId, switchModel, newChat]);
      send({ type: 'TASK_DONE', requestId, conversationId: targetId, finalText: 'ok' });
    });
    daemon.attachExtensionSocket(ws);
    ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, fixedModelSwitch: true }));
    const invoke = createInMemoryHttpCall(daemon);
    const ask = (prefix: string, extra = {}) => invoke(prefix + '/v1/chat/completions', {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'test' }], ...extra })
    });
    expect((await ask('/muse/x')).status).toBe(404);
    expect((await ask('', { model: 'Neon' })).status).toBe(422);
    expect((await ask('/muse/x', { task_name: 'Muse 通用' })).status).toBe(400);
    expect((await ask('/muse/radar', { conversation: 'aaaaaaaaaaaaaaaa' })).status).toBe(400);
    expect((await ask('/muse/invalid')).status).toBe(404);
    const map = {
      'Muse-X选题参谋': 'aaaaaaaaaaaaaaaa', 'Muse-AI工具雷达': 'bbbbbbbbbbbbbbbb', 'Muse-深度研究': 'cccccccccccccccc'
    };
    const file = join(configDir, 'conversations.json');
    writeFileSync(file, '{"other":"dddddddddddddddd"}');
    expect(() => mergeMuseBindings({ ...map, 'Muse-深度研究': map['Muse-X选题参谋'] }, { configDir })).toThrow();
    mergeMuseBindings(map, { configDir });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ other: 'dddddddddddddddd', ...map });
    expect((await ask('/muse/x', { new_chat: true, model: '氦' })).status).toBe(200);
    expect((await ask('/muse/radar', { model: 'Neon' })).status).toBe(200);
    expect(await (await ask('/muse/research', { stream: true })).text()).toContain(map['Muse-深度研究']);
    expect(seen).toEqual([
      [map['Muse-X选题参谋'], 'helium', false],
      [map['Muse-AI工具雷达'], 'neon', false],
      [map['Muse-深度研究'], undefined, false]
    ]);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

it('maps split task error codes to HTTP statuses and emits sanitized failure logs', async () => {
  const expectedStatuses: Array<[string, number]> = [
    ['TIMEOUT', 504],
    ['PAGE_UNRESPONSIVE', 504],
    ['EXTENSION_NO_ACK', 504],
    ['CANCELLED', 499],
    ['SECRET_DETECTED', 400],
    ['MODEL_SWITCH_UNSUPPORTED', 422],
    ['MODEL_SWITCH_FAILED', 502],
    ['PAGE_BUSY', 409],
    ['DRAFT_PRESENT', 409],
    ['AUTH_REQUIRED', 503],
    ['GEMINI_BLOCKED', 503],
    ['INPUT_NOT_READY', 503],
    ['GEMINI_ERROR_BANNER', 502],
    ['GEMINI_RATE_LIMITED', 502],
    ['CONVERSATION_HISTORY_MISSING', 502],
    ['CONVERSATION_MISMATCH', 502],
    ['CONVERSATION_NOT_FOUND', 502],
    ['CONVERSATION_NAVIGATION_FAILED', 502],
    ['POST_SUBMIT_VERIFY_FAILED', 502],
    ['INJECT_VERIFY_FAILED', 502],
    ['SELECTOR_FAILED', 502],
    ['GEMINI_TAB_CLOSED', 502],
    ['TAB_NAVIGATED', 502],
    ['ATTACHMENT_FAILED', 502],
    ['INTERNAL_ERROR', 502],
    ['UNKNOWN_FUTURE_CODE', 502]
  ];
  for (const [code, status] of expectedStatuses) {
    expect(daemonMod.mapTaskErrorStatus(code)).toBe(status);
  }

  const logs: string[] = [];
  const token = 'SECRET_BEARER_TOKEN_XYZ';
  const targetId = '2ea905a6947d9480';
  const daemon = daemonMod.createBridgeDaemon({
    ephemeral: true,
    token,
    minIntervalMs: 0,
    logger: (line: string) => logs.push(line)
  });
  activeDaemons.push(daemon);
  let currentCode = 'PAGE_BUSY';
  const ws = createMockExtensionSocket((send, { requestId }) => {
    send({ type: 'TASK_ACCEPTED', requestId, taskId: 'task_diag_1' });
    send({
      type: 'TASK_ERROR',
      requestId,
      taskId: 'task_diag_1',
      code: currentCode,
      message: '页面忙或输入未就绪',
      diagnostics: {
        stage: 'wait_ready',
        reason: currentCode === 'PAGE_BUSY' ? 'stop_button_visible' : 'input_disabled',
        expectedId: targetId,
        expectedAccountIndex: 0,
        actualOrigin: 'https://user:pass@gemini.google.com/app?token=SECRET_Q#SECRET_H',
        actualPath: `/app/${targetId}?token=SECRET_Q#SECRET_H`,
        hasQuery: true,
        hasHash: true,
        hasStopButton: currentCode === 'PAGE_BUSY',
        inputDisabled: currentCode === 'INPUT_NOT_READY',
        prompt: 'SECRET_PROMPT_VALUE',
        draft: 'SECRET_DRAFT_VALUE',
        bannerText: 'SECRET_BANNER_VALUE',
        cookie: 'SECRET_COOKIE_VALUE'
      }
    });
  });
  daemon.attachExtensionSocket(ws);
  ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));
  const invoke = createInMemoryHttpCall(daemon);

  const busyRes = await invoke('/bridge/ask', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ prompt: 'SECRET_PROMPT_VALUE', conversation: targetId })
  });
  expect(busyRes.status).toBe(409);
  const busyJson = await busyRes.json();
  expect(busyJson).toMatchObject({
    ok: false,
    code: 'PAGE_BUSY',
    diagnostics: {
      stage: 'wait_ready',
      reason: 'stop_button_visible',
      expectedId: targetId,
      actualOrigin: 'https://gemini.google.com',
      actualPath: `/app/${targetId}`,
      hasQuery: true,
      hasHash: true,
      hasStopButton: true
    }
  });

  currentCode = 'INPUT_NOT_READY';
  const inputRes = await invoke('/bridge/ask', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ prompt: 'SECRET_PROMPT_VALUE', conversation: targetId })
  });
  expect(inputRes.status).toBe(503);

  expect(logs.length).toBe(2);
  const firstLog = logs[0] ?? '';
  expect(firstLog).toContain('[GeminiWebBridge] request_failed ');
  const parsed = JSON.parse(firstLog.slice('[GeminiWebBridge] request_failed '.length));
  expect(parsed).toMatchObject({
    event: 'request_failed',
    taskId: 'task_diag_1',
    route: { id: targetId, accountIndex: 0, taskName: null },
    code: 'PAGE_BUSY',
    httpStatus: 409,
    diagnostics: {
      stage: 'wait_ready',
      reason: 'stop_button_visible',
      expectedId: targetId,
      actualOrigin: 'https://gemini.google.com',
      actualPath: `/app/${targetId}`,
      hasQuery: true,
      hasHash: true,
      hasStopButton: true
    }
  });
  const combined = JSON.stringify(busyJson) + '\n' + logs.join('\n');
  for (const secret of [
    'SECRET_PROMPT_VALUE',
    'SECRET_DRAFT_VALUE',
    'SECRET_BANNER_VALUE',
    'SECRET_COOKIE_VALUE',
    'SECRET_Q',
    'SECRET_H',
    'SECRET_BEARER_TOKEN_XYZ',
    'user:pass'
  ]) {
    expect(combined).not.toContain(secret);
  }
});

it('preserves sanitized inject stats keys while stripping raw prompt/draft fields', () => {
  const sanitized = daemonMod.sanitizeDiagnosticsForLog({
    stage: 'inject',
    reason: 'inject_verify_failed',
    hasDraft: true,
    draftMatches: true,
    draftCleared: true,
    promptLength: 120,
    inputLength: 120,
    promptLineCount: 4,
    inputLineCount: 4,
    injectReturnedOk: false,
    injectMethod: 'none',
    sendButtonFound: true,
    sendButtonPresent: true,
    sendButtonDisabled: true,
    diffKind: 'whitespace_diff',
    prompt: 'MUST_NOT_APPEAR_PROMPT',
    draft: 'MUST_NOT_APPEAR_DRAFT'
  });
  expect(sanitized).toEqual({
    stage: 'inject',
    reason: 'inject_verify_failed',
    hasDraft: true,
    draftMatches: true,
    draftCleared: true,
    promptLength: 120,
    inputLength: 120,
    promptLineCount: 4,
    inputLineCount: 4,
    injectReturnedOk: false,
    injectMethod: 'none',
    sendButtonFound: true,
    sendButtonPresent: true,
    sendButtonDisabled: true,
    diffKind: 'whitespace_diff'
  });
});

it('emits sanitized attachment_warning log on ok:true with attachmentError or rejected attachments', async () => {
  const logs: string[] = [];
  const token = 'SECRET_DAEMON_TOKEN';
  const targetId = '2ea905a6947d9480';
  const daemon = daemonMod.createBridgeDaemon({
    ephemeral: true,
    token,
    minIntervalMs: 0,
    logger: (line: string) => logs.push(line)
  });
  activeDaemons.push(daemon);
  let mode: 'error' | 'rejected' = 'error';
  const ws = createMockExtensionSocket((send, { requestId }) => {
    send({ type: 'TASK_ACCEPTED', requestId, taskId: 'task_att_warn' });
    if (mode === 'error') {
      send({
        type: 'TASK_DONE',
        requestId,
        taskId: 'task_att_warn',
        conversationId: targetId,
        finalText: 'SECRET_FINAL_TEXT',
        attachmentError:
          '附件提取失败：https://user:pass@gemini.google.com/img.png?token=SECRET_TOKEN_XYZ#SECRET_HASH http_status_403'
      });
    } else {
      send({
        type: 'TASK_DONE',
        requestId,
        taskId: 'task_att_warn',
        conversationId: targetId,
        finalText: 'ok',
        attachments: [
          {
            filename: 'bad.exe',
            mimeType: 'application/x-msdownload',
            size: 16,
            base64: Buffer.from('MZ12345678901234').toString('base64')
          }
        ]
      });
    }
  });
  daemon.attachExtensionSocket(ws);
  ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));
  const invoke = createInMemoryHttpCall(daemon);

  const res1 = await invoke('/bridge/ask', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ prompt: 'SECRET_PROMPT', conversation: targetId })
  });
  expect(res1.status).toBe(200);
  expect((await res1.json())).toMatchObject({ ok: true });

  mode = 'rejected';
  const res2 = await invoke('/bridge/ask', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ prompt: 'second', conversation: targetId })
  });
  expect(res2.status).toBe(200);

  expect(logs).toHaveLength(2);
  const first = JSON.parse((logs[0] ?? '').slice('[GeminiWebBridge] attachment_warning '.length));
  expect(logs[0]).toContain('[GeminiWebBridge] attachment_warning ');
  expect(first).toMatchObject({
    event: 'attachment_warning',
    taskId: 'task_att_warn',
    route: { id: targetId, accountIndex: 0, taskName: null },
    attachmentCount: 0,
    storedCount: 0,
    rejectedCount: 0
  });
  expect(first.attachmentError).toContain('[redacted_url]');
  expect(first.attachmentError).toContain('http_status_403');

  const second = JSON.parse((logs[1] ?? '').slice('[GeminiWebBridge] attachment_warning '.length));
  expect(second).toMatchObject({
    event: 'attachment_warning',
    taskId: 'task_att_warn',
    route: { id: targetId, accountIndex: 0, taskName: null },
    attachmentCount: 1,
    storedCount: 0,
    rejectedCount: 1,
    rejectedReasons: ['executable_not_allowed']
  });

  const combined = logs.join('\n');
  for (const secret of [
    'SECRET_TOKEN_XYZ',
    'SECRET_HASH',
    'SECRET_PROMPT',
    'SECRET_FINAL_TEXT',
    'SECRET_DAEMON_TOKEN',
    'user:pass'
  ]) {
    expect(combined).not.toContain(secret);
  }
});

it('gates new_chat default helium+high and thinkingLevel on fixedNewChatModelSwitch without altering fixed or bound default routes', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const configDir = mkdtempSync(join(tmpdir(), 'gwb-newchat-'));
  try {
    const token = crypto.randomUUID();
    const fixedId = '0123456789abcdef';
    const defaultId = 'fedcba9876543210';
    writeFileSync(join(configDir, 'muse-default.json'), JSON.stringify({ id: defaultId, accountIndex: 0 }));

    const logs: string[] = [];
    const seen: Array<[string | null, string | undefined, string | undefined, boolean]> = [];
    const daemon = daemonMod.createBridgeDaemon({
      configDir,
      authDir: configDir,
      ephemeral: true,
      token,
      minIntervalMs: 0,
      logger: (line: string) => logs.push(line)
    });
    activeDaemons.push(daemon);

    const makeWs = (hello: Record<string, unknown>) => {
      const ws = createMockExtensionSocket((send, { requestId, targetId, switchModel, thinkingLevel, newChat }) => {
        seen.push([targetId, switchModel, thinkingLevel, newChat]);
        send({ type: 'TASK_DONE', requestId, conversationId: targetId ?? '1111111111111111', finalText: 'ok' });
      });
      daemon.attachExtensionSocket(ws);
      ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, ...hello }));
    };

    const invoke = createInMemoryHttpCall(daemon);
    const ask = (body: Record<string, unknown>) =>
      invoke('/bridge/ask', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ prompt: 'test', ...body })
      });

    // 1. Older extension lacking fixedNewChatModelSwitch:
    // - auto-default on new_chat is skipped cleanly with a warning log
    // - explicit new_chat model/thinking_level fails 422
    // - bound conversation switchModel still works when fixedModelSwitch: true
    // - bound conversation thinking_level fails 422
    makeWs({ fixedModelSwitch: true });
    expect((await ask({ new_chat: true })).status).toBe(200);
    expect(logs.some((l) => l.includes('fixedNewChatModelSwitch'))).toBe(true);
    expect((await ask({ new_chat: true, model: 'helium' })).status).toBe(422);
    expect((await ask({ new_chat: true, thinking_level: 'high' })).status).toBe(422);
    expect((await ask({ conversation: fixedId, model: 'neon' })).status).toBe(200);
    expect((await ask({ conversation: fixedId, thinking_level: 'low' })).status).toBe(422);
    expect(seen).toEqual([
      [null, undefined, undefined, true],
      [fixedId, 'neon', undefined, false]
    ]);

    // 2. Upgraded extension declaring fixedNewChatModelSwitch: true
    seen.length = 0;
    makeWs({ fixedModelSwitch: true, fixedNewChatModelSwitch: true });
    // Default unset config -> helium + high on new_chat only
    expect((await ask({ new_chat: true })).status).toBe(200);
    // Explicit model overrides without sneaking in default thinkingLevel
    expect((await ask({ new_chat: true, model: 'neon' })).status).toBe(200);
    // Explicit compound model & explicit model + thinking_level
    expect((await ask({ new_chat: true, model: '氦高' })).status).toBe(200);
    expect((await ask({ new_chat: true, model: 'neon', thinking_level: 'low' })).status).toBe(200);
    // Explicit generic model="gemini-web" skips auto-default
    expect((await ask({ new_chat: true, model: 'gemini-web' })).status).toBe(200);
    // Fixed conversation and existing muse-default.json stay untouched
    expect((await ask({ conversation: fixedId })).status).toBe(200);
    expect((await ask({})).status).toBe(200);
    expect(seen).toEqual([
      [null, 'helium', 'high', true],
      [null, 'neon', undefined, true],
      [null, 'helium', 'high', true],
      [null, 'neon', 'low', true],
      [null, undefined, undefined, true],
      [fixedId, undefined, undefined, false],
      [defaultId, undefined, undefined, false]
    ]);

    // 3. Config null disables auto-default; thinkingLevel null defaults model only
    seen.length = 0;
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ defaultNewChatModel: null }));
    expect((await ask({ new_chat: true })).status).toBe(200);
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ defaultNewChatModel: 'helium', defaultNewChatThinkingLevel: null }));
    expect((await ask({ new_chat: true })).status).toBe(200);
    expect(seen).toEqual([
      [null, undefined, undefined, true],
      [null, 'helium', undefined, true]
    ]);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

it('exposes and forwards thinking_level in MCP ask_gemini_web and gemini_submit_job', async () => {
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    if (url.endsWith('/health')) {
      return new Response(JSON.stringify({ ok: true, extensionConnected: true }), { status: 200 });
    }
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    seen.push({ url, body });
    if (url.endsWith('/bridge/ask')) {
      return new Response(JSON.stringify({ ok: true, text: 'done', conversationId: '0123456789abcdef' }), { status: 200 });
    }
    return new Response(JSON.stringify({ jobId: 'job_1', status: 'queued' }), { status: 202 });
  };
  const rpc = mcpMod.createMcpHandler(
    { host: '127.0.0.1', port: 18765, token: 'tok', authFilePath: '/tmp/auth.json' },
    { autoStart: false, fetchImpl }
  );
  const toolsRes = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tools = toolsRes.result.tools as Array<{ name: string; inputSchema: { properties: Record<string, { description?: string }> } }>;
  const askTool = tools.find((t) => t.name === 'ask_gemini_web')!;
  const submitTool = tools.find((t) => t.name === 'gemini_submit_job')!;
  expect(askTool.inputSchema.properties.thinking_level).toBeDefined();
  expect(submitTool.inputSchema.properties.thinking_level).toBeDefined();
  expect(askTool.inputSchema.properties.model?.description).toContain('new_chat');
  expect(submitTool.inputSchema.properties.model?.description).toContain('new_chat');

  await rpc({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'ask_gemini_web', arguments: { prompt: 'p1', new_chat: true, model: 'helium', thinking_level: 'high' } }
  });
  await rpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'gemini_submit_job', arguments: { prompt: 'p2', new_chat: true, model: 'neon', thinking_level: 'medium' } }
  });
  expect(seen).toEqual([
    { url: 'http://127.0.0.1:18765/bridge/ask', body: expect.objectContaining({ model: 'helium', thinking_level: 'high', new_chat: true }) },
    { url: 'http://127.0.0.1:18765/v1/jobs', body: expect.objectContaining({ model: 'neon', thinking_level: 'medium', new_chat: true }) }
  ]);
});

it('validates new_chat_mode, gates task mode on fixedNewChatTaskMode, and relaxes default thinkingLevel in task mode', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const configDir = mkdtempSync(join(tmpdir(), 'gwb-taskmode-'));
  try {
    const token = crypto.randomUUID();
    const fixedId = '0123456789abcdef';
    const defaultId = 'fedcba9876543210';
    writeFileSync(join(configDir, 'muse-default.json'), JSON.stringify({ id: defaultId, accountIndex: 0 }));

    const seen: Array<{
      targetId: string | null;
      switchModel: string | undefined;
      thinkingLevel: string | undefined;
      thinkingLevelExplicit: boolean | undefined;
      newChatMode: string | undefined;
      newChat: boolean;
    }> = [];
    const daemon = daemonMod.createBridgeDaemon({
      configDir,
      authDir: configDir,
      ephemeral: true,
      token,
      minIntervalMs: 0
    });
    activeDaemons.push(daemon);

    const makeWs = (hello: Record<string, unknown>) => {
      const ws = createMockExtensionSocket(
        (send, { requestId, targetId, switchModel, thinkingLevel, thinkingLevelExplicit, newChatMode, newChat }) => {
          seen.push({ targetId, switchModel, thinkingLevel, thinkingLevelExplicit, newChatMode, newChat });
          send({ type: 'TASK_DONE', requestId, conversationId: targetId ?? '2222222222222222', finalText: 'ok' });
        }
      );
      daemon.attachExtensionSocket(ws);
      ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, ...hello }));
    };

    const invoke = createInMemoryHttpCall(daemon);
    const ask = (body: Record<string, unknown>) =>
      invoke('/bridge/ask', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ prompt: 'test', ...body })
      });
    const submitJob = (body: Record<string, unknown>) =>
      invoke('/v1/jobs', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ prompt: 'test', ...body })
      });
    const status = () =>
      invoke('/v1/bridge/status', {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` }
      });
    const health = () =>
      invoke('/health', {
        method: 'GET'
      });

    const readJson = async (res: { json: () => Promise<unknown> }) =>
      (await res.json()) as Record<string, unknown>;

    // 1. Old extension without fixedNewChatTaskMode
    makeWs({ fixedModelSwitch: true, fixedNewChatModelSwitch: true });
    expect((await readJson(await status())).fixedNewChatTaskMode).toBe(false);
    expect((await readJson(await health())).fixedNewChatTaskMode).toBe(false);

    // Invalid value -> 400
    const badAsk = await ask({ new_chat: true, new_chat_mode: 'tasks' });
    expect(badAsk.status).toBe(400);
    expect((await readJson(badAsk)).code).toBe('INVALID_NEW_CHAT_MODE');
    const badJob = await submitJob({ new_chat: true, new_chat_mode: 'invalid' });
    expect(badJob.status).toBe(400);
    expect((await readJson(badJob)).code).toBe('INVALID_NEW_CHAT_MODE');

    // Explicit task on bound conversation / task_name / non-fresh -> 422
    const boundTask = await ask({ conversation: fixedId, new_chat_mode: 'task' });
    expect(boundTask.status).toBe(422);
    expect((await readJson(boundTask)).code).toBe('TASK_MODE_REQUIRES_NEW_CHAT');
    const namedTask = await ask({ task_name: 'Muse-深度研究', new_chat_mode: 'task' });
    expect(namedTask.status).toBe(422);
    expect((await readJson(namedTask)).code).toBe('TASK_MODE_REQUIRES_NEW_CHAT');
    const defaultTask = await ask({ new_chat_mode: 'task' });
    expect(defaultTask.status).toBe(422);
    expect((await readJson(defaultTask)).code).toBe('TASK_MODE_REQUIRES_NEW_CHAT');

    // Explicit task on new_chat without capability -> 503
    const unsupportedAsk = await ask({ new_chat: true, new_chat_mode: 'task' });
    expect(unsupportedAsk.status).toBe(503);
    const unsupportedAskJson = await readJson(unsupportedAsk);
    expect(unsupportedAskJson.code).toBe('NEW_CHAT_TASK_MODE_UNSUPPORTED');
    expect(unsupportedAskJson.delivery).toBe('not_sent');
    const unsupportedJob = await submitJob({ new_chat: true, new_chat_mode: 'task' });
    expect(unsupportedJob.status).toBe(503);
    expect((await readJson(unsupportedJob)).code).toBe('NEW_CHAT_TASK_MODE_UNSUPPORTED');

    // Also verify /v1/chat/completions non-stream and stream return 503 when capability missing
    const chatReq = (stream: boolean) =>
      invoke('/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          model: 'gemini-web',
          stream,
          new_chat: true,
          new_chat_mode: 'task',
          messages: [{ role: 'user', content: 'test' }]
        })
      });
    const nonStreamRes = await chatReq(false);
    expect(nonStreamRes.status).toBe(503);
    expect(((await readJson(nonStreamRes)).error as Record<string, unknown>)?.code).toBe('NEW_CHAT_TASK_MODE_UNSUPPORTED');
    const streamRes = await chatReq(true);
    expect(streamRes.status).toBe(503);
    expect(((await readJson(streamRes)).error as Record<string, unknown>)?.code).toBe('NEW_CHAT_TASK_MODE_UNSUPPORTED');

    // Config defaultNewChatMode: 'task' without capability -> 503 on new_chat, bound unchanged
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ defaultNewChatMode: 'task' }));
    const cfgUnsupported = await ask({ new_chat: true });
    expect(cfgUnsupported.status).toBe(503);
    expect((await readJson(cfgUnsupported)).code).toBe('NEW_CHAT_TASK_MODE_UNSUPPORTED');
    expect((await ask({ new_chat: true, new_chat_mode: 'chat' })).status).toBe(200);
    expect((await ask({ conversation: fixedId })).status).toBe(200);
    expect((await ask({ conversation: fixedId, new_chat_mode: 'chat' })).status).toBe(200);
    expect(seen).toEqual([
      { targetId: null, switchModel: 'helium', thinkingLevel: 'high', thinkingLevelExplicit: false, newChatMode: undefined, newChat: true },
      { targetId: fixedId, switchModel: undefined, thinkingLevel: undefined, thinkingLevelExplicit: undefined, newChatMode: undefined, newChat: false },
      { targetId: fixedId, switchModel: undefined, thinkingLevel: undefined, thinkingLevelExplicit: undefined, newChatMode: undefined, newChat: false }
    ]);

    // 2. Upgraded extension advertising fixedNewChatTaskMode: true
    seen.length = 0;
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ defaultNewChatMode: 'chat' }));
    makeWs({ fixedModelSwitch: true, fixedNewChatModelSwitch: true, fixedNewChatTaskMode: true });
    expect((await readJson(await status())).fixedNewChatTaskMode).toBe(true);
    expect((await readJson(await health())).fixedNewChatTaskMode).toBe(true);

    // Default chat mode keeps helium + high unchanged
    expect((await ask({ new_chat: true })).status).toBe(200);
    // Explicit task mode defaults to neon (relaxing default thinkingLevel)
    expect((await ask({ new_chat: true, new_chat_mode: 'task' })).status).toBe(200);
    // Explicit task mode model override works
    expect((await ask({ new_chat: true, new_chat_mode: 'task', model: 'helium' })).status).toBe(200);
    // Explicit task mode with caller-explicit thinking_level keeps thinkingLevelExplicit: true
    expect((await ask({ new_chat: true, new_chat_mode: 'task', model: 'helium high' })).status).toBe(200);
    expect((await ask({ new_chat: true, new_chat_mode: 'task', thinking_level: 'low' })).status).toBe(200);
    // Config defaultNewChatMode: 'task' applies only to new_chat: true; explicit chat overrides
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ defaultNewChatMode: 'task' }));
    expect((await ask({ new_chat: true })).status).toBe(200);
    expect((await ask({ new_chat: true, new_chat_mode: 'chat' })).status).toBe(200);
    expect((await ask({ conversation: fixedId })).status).toBe(200);
    // Explicit defaultNewChatModel config overrides task-mode neon default (including null disable)
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ defaultNewChatMode: 'task', defaultNewChatModel: null }));
    expect((await ask({ new_chat: true })).status).toBe(200);
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ defaultNewChatMode: 'task', defaultNewChatModel: 'helium' }));
    expect((await ask({ new_chat: true })).status).toBe(200);

    expect(seen).toEqual([
      { targetId: null, switchModel: 'helium', thinkingLevel: 'high', thinkingLevelExplicit: false, newChatMode: 'chat', newChat: true },
      { targetId: null, switchModel: 'neon', thinkingLevel: undefined, thinkingLevelExplicit: undefined, newChatMode: 'task', newChat: true },
      { targetId: null, switchModel: 'helium', thinkingLevel: undefined, thinkingLevelExplicit: undefined, newChatMode: 'task', newChat: true },
      { targetId: null, switchModel: 'helium', thinkingLevel: 'high', thinkingLevelExplicit: true, newChatMode: 'task', newChat: true },
      { targetId: null, switchModel: 'neon', thinkingLevel: 'low', thinkingLevelExplicit: true, newChatMode: 'task', newChat: true },
      { targetId: null, switchModel: 'neon', thinkingLevel: undefined, thinkingLevelExplicit: undefined, newChatMode: 'task', newChat: true },
      { targetId: null, switchModel: 'helium', thinkingLevel: 'high', thinkingLevelExplicit: false, newChatMode: 'chat', newChat: true },
      { targetId: fixedId, switchModel: undefined, thinkingLevel: undefined, thinkingLevelExplicit: undefined, newChatMode: undefined, newChat: false },
      { targetId: null, switchModel: undefined, thinkingLevel: undefined, thinkingLevelExplicit: undefined, newChatMode: 'task', newChat: true },
      { targetId: null, switchModel: 'helium', thinkingLevel: undefined, thinkingLevelExplicit: undefined, newChatMode: 'task', newChat: true }
    ]);

    // Safe diagnostic sanitizer preserves model-switch diagnostic keys and scrubs secrets/URLs
    expect(
      daemonMod.sanitizeDiagnosticsForLog({
        stage: 'model_switch',
        reason: 'model_confirm_timeout',
        modelButtonCount: 1,
        targetModel: 'neon',
        parsedPrimary: 'helium',
        parsedThinkingLevel: null,
        hasPickerPrimarySpan: true,
        hasPickerSecondarySpan: false,
        rawPrimary: '氦 https://secret.example/x?token=abc',
        modelAriaLabel: '打开模式选择器 Bearer supersecretvalue123456',
        menuItemChecked: false,
        confirmElapsedMs: 3005,
        prompt: 'must-be-dropped'
      })
    ).toEqual({
      stage: 'model_switch',
      reason: 'model_confirm_timeout',
      modelButtonCount: 1,
      targetModel: 'neon',
      parsedPrimary: 'helium',
      parsedThinkingLevel: null,
      hasPickerPrimarySpan: true,
      hasPickerSecondarySpan: false,
      rawPrimary: '氦 [redacted_url]',
      modelAriaLabel: '打开模式选择器 Bearer [redacted]',
      menuItemChecked: false,
      confirmElapsedMs: 3005
    });
    expect(
      daemonMod.sanitizeDiagnosticsForLog({
        stage: 'model_switch',
        reason: 'thinking_level_menu_timeout',
        selected: false,
        menuFound: true,
        menuAlreadyOpen: false,
        triggerRevealed: true,
        triggerAriaExpanded: false,
        triggerHasControls: true,
        visibleMenuCount: 1,
        hoverSent: true,
        clickFallbackSent: true,
        recoveryHoverSent: true,
        recoveryClickSent: false,
        triggerClickCount: 1,
        triggerTag: 'gem-menu-item',
        triggerMatchSource: 'byValue',
        prompt: 'must-be-dropped',
        token: 'must-be-dropped',
        cookie: 'must-be-dropped'
      })
    ).toEqual({
      stage: 'model_switch',
      reason: 'thinking_level_menu_timeout',
      selected: false,
      menuFound: true,
      menuAlreadyOpen: false,
      triggerRevealed: true,
      triggerAriaExpanded: false,
      triggerHasControls: true,
      visibleMenuCount: 1,
      hoverSent: true,
      clickFallbackSent: true,
      recoveryHoverSent: true,
      recoveryClickSent: false,
      triggerClickCount: 1,
      triggerTag: 'gem-menu-item',
      triggerMatchSource: 'byValue'
    });
    // Reject invalid triggerTag / triggerMatchSource values
    expect(
      daemonMod.sanitizeDiagnosticsForLog({
        triggerTag: 'div onclick=alert(1)',
        triggerMatchSource: 'secret_value'
      })
    ).toBeUndefined();

    // extensionRevision is sanitized and exposed on both /health and /v1/bridge/status
    makeWs({
      fixedModelSwitch: true,
      fixedNewChatModelSwitch: true,
      fixedNewChatTaskMode: true,
      extensionVersion: '1.2.3',
      extensionRevision: 'E3A4B39AB89E'
    });
    const revStatus = await readJson(await status());
    const revHealth = await readJson(await health());
    expect(revStatus.extensionVersion).toBe('1.2.3');
    expect(revStatus.extensionRevision).toBe('e3a4b39ab89e');
    expect(revHealth.extensionVersion).toBe('1.2.3');
    expect(revHealth.extensionRevision).toBe('e3a4b39ab89e');

    makeWs({
      fixedModelSwitch: true,
      extensionVersion: '1.2.3',
      extensionRevision: 'not-a-valid-rev-or-secret-token'
    });
    expect((await readJson(await status())).extensionRevision).toBeNull();
    expect((await readJson(await health())).extensionRevision).toBeNull();
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

it('exposes and forwards new_chat_mode in MCP ask_gemini_web and gemini_submit_job', async () => {
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    if (url.endsWith('/health')) {
      return new Response(JSON.stringify({ ok: true, extensionConnected: true }), { status: 200 });
    }
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    seen.push({ url, body });
    if (url.endsWith('/bridge/ask')) {
      return new Response(JSON.stringify({ ok: true, text: 'done', conversationId: '0123456789abcdef' }), { status: 200 });
    }
    return new Response(JSON.stringify({ jobId: 'job_2', status: 'queued' }), { status: 202 });
  };
  const rpc = mcpMod.createMcpHandler(
    { host: '127.0.0.1', port: 18765, token: 'tok', authFilePath: '/tmp/auth.json' },
    { autoStart: false, fetchImpl }
  );
  const toolsRes = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tools = toolsRes.result.tools as Array<{
    name: string;
    inputSchema: { properties: Record<string, { enum?: string[]; description?: string }> };
  }>;
  const askTool = tools.find((t) => t.name === 'ask_gemini_web')!;
  const submitTool = tools.find((t) => t.name === 'gemini_submit_job')!;
  expect(askTool.inputSchema.properties.new_chat_mode?.enum).toEqual(['chat', 'task']);
  expect(submitTool.inputSchema.properties.new_chat_mode?.enum).toEqual(['chat', 'task']);
  expect(askTool.inputSchema.properties.new_chat_mode?.description).toContain('chat');
  expect(submitTool.inputSchema.properties.new_chat_mode?.description).toContain('task');

  await rpc({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'ask_gemini_web', arguments: { prompt: 'p1', new_chat: true, new_chat_mode: 'task' } }
  });
  await rpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'gemini_submit_job', arguments: { prompt: 'p2', new_chat: true, new_chat_mode: 'chat' } }
  });
  expect(seen).toEqual([
    { url: 'http://127.0.0.1:18765/bridge/ask', body: expect.objectContaining({ new_chat: true, new_chat_mode: 'task' }) },
    { url: 'http://127.0.0.1:18765/v1/jobs', body: expect.objectContaining({ new_chat: true, new_chat_mode: 'chat' }) }
  ]);
});
