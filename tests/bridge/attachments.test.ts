// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttachmentStore, sanitizeFilename } from '../../bridge/attachment-store.mjs';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const daemonMod: any = await import('../../bridge/daemon.mjs');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mcpMod: any = await import('../../bridge/mcp-server.mjs');

const tempDirs: string[] = [];
const activeDaemons: Array<{ stop: () => Promise<void> }> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gwb-attachments-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const daemon = activeDaemons.pop();
    await daemon?.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function b64(text: string | Buffer): string {
  return Buffer.isBuffer(text) ? text.toString('base64') : Buffer.from(text, 'utf8').toString('base64');
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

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

function createInMemoryHttpCall(daemon: {
  handleHttpRequest: (req: unknown, res: unknown) => Promise<void>;
}) {
  const encoder = new TextEncoder();

  return async (
    path: string,
    opts: { method?: string; headers?: Record<string, string>; body?: string } = {}
  ): Promise<{
    ok: boolean;
    status: number;
    headers: Record<string, string>;
    body: Buffer;
    text: () => Promise<string>;
    json: () => Promise<unknown>;
  }> => {
    const req = Object.assign(new MiniEmitter(), {
      method: opts.method ?? 'GET',
      url: path,
      headers: Object.fromEntries(
        Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
      ),
      destroy: () => undefined
    });

    let statusCode = 200;
    let responseHeaders: Record<string, string> = {};
    const chunks: Buffer[] = [];
    let ended = false;
    let resolveEnd!: () => void;
    const endPromise = new Promise<void>((r) => {
      resolveEnd = r;
    });
    const pushChunk = (chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
    };
    const res = {
      get writableEnded() {
        return ended;
      },
      writeHead(code: number, headers?: Record<string, unknown>) {
        statusCode = code;
        if (headers && typeof headers === 'object') {
          responseHeaders = Object.fromEntries(
            Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])
          );
        }
      },
      write(chunk: string | Uint8Array) {
        pushChunk(chunk);
      },
      end(chunk?: string | Uint8Array) {
        if (chunk !== undefined) pushChunk(chunk);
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
    const body = Buffer.concat(chunks);
    return {
      ok: statusCode >= 200 && statusCode < 300,
      status: statusCode,
      headers: responseHeaders,
      body,
      text: async () => body.toString('utf8'),
      json: async () => JSON.parse(body.toString('utf8'))
    };
  };
}

function createMockExtensionSocket(
  onAsk: (
    sendToDaemon: (obj: unknown) => void,
    msg: { requestId: string; prompt: string; newChat: boolean }
  ) => void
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
      const msg = obj as { type?: string; requestId?: string; prompt?: string; newChat?: boolean };
      if (msg.type === 'ASK_GEMINI' && msg.requestId && typeof msg.prompt === 'string') {
        onAsk(
          (replyObj) => emitter.emit('message', JSON.stringify(replyObj)),
          { requestId: msg.requestId, prompt: msg.prompt, newChat: Boolean(msg.newChat) }
        );
      }
      return true;
    }
  });
  return ws;
}

describe('AttachmentStore persistence, type whitelist and safety', () => {
  const fixedNow = () => new Date('2026-12-20T10:30:00');

  it('writes into a date directory, sanitizes filenames, and reloads registry', async () => {
    const dir = makeTempDir();
    const store = new AttachmentStore({ outputDir: dir, now: fixedNow });
    const content = 'hello attachment content';
    const [meta] = await store.saveAll([
      {
        filename: '../../etc/My Report?.txt',
        mimeType: 'text/plain',
        size: content.length,
        base64: b64(content),
        kind: 'file',
        source: 'test',
        responseIndex: 2,
        order: 3
      }
    ]);
    expect(meta.stored).toBe(true);
    expect(meta.id).toMatch(/^att_[a-f0-9]{16}$/);
    expect(meta.filename).toBe('My Report_.txt');
    expect(sanitizeFilename(meta.filename)).toBe(meta.filename);
    expect(meta.path.startsWith(join(dir, '2026-12-20'))).toBe(true);
    expect(existsSync(meta.path)).toBe(true);
    expect(readFileSync(meta.path, 'utf8')).toBe(content);
    expect(meta).toMatchObject({
      mimeType: 'text/plain',
      size: Buffer.byteLength(content),
      kind: 'file',
      source: 'test',
      responseIndex: 2,
      order: 3,
      dateDir: '2026-12-20',
      downloadPath: `/attachments/${meta.id}/${encodeURIComponent('My Report_.txt')}`
    });

    const reloaded = new AttachmentStore({ outputDir: dir });
    const resolved = reloaded.resolveDownload(meta.id, meta.filename);
    expect(resolved?.meta.filename).toBe('My Report_.txt');
    expect(readFileSync(resolved!.filePath, 'utf8')).toBe(content);
    expect(reloaded.resolveDownload(meta.id, 'other.txt')).toBeNull();
    expect(reloaded.resolveDownload(meta.id, '../My Report_.txt')).toBeNull();
    expect(reloaded.resolveDownload('../x', 'a.txt')).toBeNull();
  });

  it('avoids overwriting an existing stored file name', async () => {
    const dir = makeTempDir();
    const store = new AttachmentStore({ outputDir: dir, now: fixedNow });
    store._generateId = () => 'att_aaaaaaaaaaaaaaaa';
    const [first, second] = await store.saveAll([
      { filename: 'same.txt', mimeType: 'text/plain', size: 1, base64: b64('1') },
      { filename: 'same.txt', mimeType: 'text/plain', size: 1, base64: b64('2') }
    ]);
    expect(first.stored).toBe(true);
    expect(second.stored).toBe(true);
    expect(first.storedFilename).not.toBe(second.storedFilename);
    expect(first.storedFilename).toBe('att_aaaaaaaaaaaaaaaa__same.txt');
    expect(second.storedFilename).toBe('att_aaaaaaaaaaaaaaaa__same_1.txt');
    expect(readFileSync(first.path, 'utf8')).toBe('1');
    expect(readFileSync(second.path, 'utf8')).toBe('2');
  });

  it('rejects executable files, disallowed extensions and mismatched magic', async () => {
    const dir = makeTempDir();
    const store = new AttachmentStore({ outputDir: dir, now: fixedNow, maxCount: 50 });
    const mz = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);
    const results = await store.saveAll([
      { filename: 'setup.exe', mimeType: 'application/octet-stream', base64: b64(mz) },
      { filename: 'innocent.txt', mimeType: 'text/plain', base64: b64(mz) },
      { filename: 'innocent.txt', mimeType: 'application/x-msdownload', base64: b64('hello') },
      { filename: 'run.sh', mimeType: 'text/x-shellscript', base64: b64('echo hi') },
      { filename: 'archive.rar', mimeType: 'application/vnd.rar', base64: b64('rar') },
      { filename: 'fake.pdf', mimeType: 'application/pdf', base64: b64('not a pdf') },
      { filename: 'fake.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', base64: b64('not zip') },
      { filename: 'notes.md', mimeType: 'text/markdown', base64: b64('# Heading') },
      { filename: 'photo.png', mimeType: 'image/png', base64: b64(PNG_BYTES) },
      { filename: 'doc.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', base64: b64(Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2])) },
      { filename: 'bundle.zip', mimeType: 'application/zip', base64: b64(Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2])) },
      { filename: 'data.json', mimeType: 'application/json', base64: b64('{"ok":true}') }
    ]);

    const reasons = results.map((r: { stored: boolean; reason?: string; filename: string }) => ({
      stored: r.stored,
      reason: r.reason,
      filename: r.filename
    }));
    expect(reasons[0]).toMatchObject({ stored: false, reason: 'executable_not_allowed' });
    expect(reasons[1]).toMatchObject({ stored: false, reason: 'executable_not_allowed' });
    expect(reasons[2]).toMatchObject({ stored: false, reason: 'executable_not_allowed' });
    expect(reasons[3]).toMatchObject({ stored: false, reason: 'executable_not_allowed' });
    expect(reasons[4]).toMatchObject({ stored: false, reason: 'type_not_allowed' });
    expect(reasons[5]).toMatchObject({ stored: false, reason: 'type_mismatch' });
    expect(reasons[6]).toMatchObject({ stored: false, reason: 'type_mismatch' });
    for (const idx of [7, 8, 9, 10, 11]) {
      expect(results[idx].stored).toBe(true);
      expect(existsSync(results[idx].path)).toBe(true);
    }
    const storedFiles = readdirSync(join(dir, '2026-12-20'));
    expect(storedFiles).toHaveLength(5);
    for (const rejectedIdx of [0, 1, 2, 3, 4, 5, 6]) {
      expect(results[rejectedIdx].path).toBeUndefined();
      expect(store.resolveDownload(results[rejectedIdx].id)).toBeNull();
    }
  });

  it('returns metadata only for oversized files and handles invalid base64 safely', async () => {
    const dir = makeTempDir();
    const store = new AttachmentStore({
      outputDir: dir,
      now: fixedNow,
      maxFileBytes: 8,
      maxCount: 20
    });
    const results = await store.saveAll([
      { filename: 'small.txt', mimeType: 'text/plain', base64: b64('12345') },
      { filename: 'big.txt', mimeType: 'text/plain', base64: b64('123456789') },
      { filename: 'over-limit.txt', mimeType: 'text/plain', size: 4096, overLimit: true },
      { filename: 'invalid.txt', mimeType: 'text/plain', base64: '@@@not-base64@@@' },
      { filename: 'missing.txt', mimeType: 'text/plain' },
      null,
      'garbage'
    ]);
    expect(results).toHaveLength(5);
    expect(results[0].stored).toBe(true);
    expect(results[1]).toMatchObject({
      stored: false,
      rejected: true,
      reason: 'file_too_large',
      size: 9
    });
    expect(results[2]).toMatchObject({
      stored: false,
      reason: 'file_too_large',
      size: 4096
    });
    expect(results[3]).toMatchObject({ stored: false, reason: 'invalid_base64' });
    expect(results[4]).toMatchObject({ stored: false, reason: 'missing_content' });
    expect(existsSync(results[0].path)).toBe(true);
    for (const rejected of results.slice(1)) {
      expect(rejected.path).toBeUndefined();
      expect(store.resolveDownload(rejected.id)).toBeNull();
    }
    const files = readdirSync(join(dir, '2026-12-20'));
    expect(files).toEqual([results[0].storedFilename]);
  });

  it('enforces attachment count and total size limits', async () => {
    const dirCount = makeTempDir();
    const countStore = new AttachmentStore({ outputDir: dirCount, now: fixedNow, maxCount: 2 });
    const many = await countStore.saveAll([
      { filename: 'a.txt', mimeType: 'text/plain', base64: b64('aaaa') },
      { filename: 'b.txt', mimeType: 'text/plain', base64: b64('bbbb') },
      { filename: 'c.txt', mimeType: 'text/plain', base64: b64('cccc') }
    ]);
    expect(many).toHaveLength(2);
    expect(many.every((m: { stored: boolean }) => m.stored)).toBe(true);
    expect(readdirSync(join(dirCount, '2026-12-20'))).toHaveLength(2);

    const dirTotal = makeTempDir();
    const totalStore = new AttachmentStore({
      outputDir: dirTotal,
      now: fixedNow,
      maxTotalBytes: 10
    });
    const total = await totalStore.saveAll([
      { filename: 'a.txt', mimeType: 'text/plain', base64: b64('aaaa') },
      { filename: 'b.txt', mimeType: 'text/plain', base64: b64('bbbb') },
      { filename: 'c.txt', mimeType: 'text/plain', base64: b64('cccc') }
    ]);
    expect(total.map((m: { stored: boolean }) => m.stored)).toEqual([true, true, false]);
    expect(total[2].reason).toBe('total_size_exceeded');
    expect(existsSync(total[2].path)).toBe(false);
    expect(totalStore.resolveDownload(total[2].id)).toBeNull();
  });

  it('blocks symlink escape on download', async () => {
    const dir = makeTempDir();
    const outsideDir = makeTempDir();
    const secretPath = join(outsideDir, 'secret.txt');
    writeFileSync(secretPath, 'outside secret');
    const store = new AttachmentStore({ outputDir: dir, now: fixedNow });
    const [meta] = await store.saveAll([
      { filename: 'safe.txt', mimeType: 'text/plain', base64: b64('safe') }
    ]);
    expect(meta.stored).toBe(true);
    unlinkSync(meta.path);
    symlinkSync(secretPath, meta.path);
    expect(store.resolveDownload(meta.id, meta.filename)).toBeNull();
    expect(store.resolveDownload(meta.id, '../secret.txt')).toBeNull();
  });
});

describe('Daemon attachments: /bridge/ask, OpenAI, MCP and download channel', () => {
  function setup(overrides: Record<string, unknown> = {}) {
    const dir = makeTempDir();
    const token = 'token-attachments-test';
    const daemon = daemonMod.createBridgeDaemon({
      port: 18765,
      token,
      ephemeral: true,
      minIntervalMs: 1,
      outputDir: dir,
      now: () => new Date('2026-12-20T15:00:00'),
      publicBaseUrl: 'https://your-mac.tailnet.ts.net:8443',
      ...overrides
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);
    let nextAttachments: unknown[] = [];
    const mockWs = createMockExtensionSocket((sendToDaemon, msg) => {
      sendToDaemon({
        type: 'TASK_DONE', conversationId: '0123456789abcdef',
        requestId: msg.requestId,
        taskId: `t_${msg.requestId}`,
        finalText: 'Reply text from Gemini',
        modelLabel: 'Gemini 2.5 Pro',
        attachments: nextAttachments
      });
    });
    daemon.attachExtensionSocket(mockWs);
    mockWs.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, extensionVersion: '1.2.0-test' }));
    return {
      daemon,
      invoke,
      token,
      dir,
      setAttachments(items: unknown[]) {
        nextAttachments = items;
      },
      close: async () => {
        mockWs.close();
        await daemon.stop();
      }
    };
  }

  it('persists TASK_DONE attachments and serves them over the authenticated download route', async () => {
    const ctx = setup();
    const content = 'Generated attachment body — 你好\n';
    const base64 = b64(content);
    ctx.setAttachments([
      {
        filename: 'report.txt',
        mimeType: 'text/plain',
        size: Buffer.byteLength(content),
        base64,
        kind: 'file',
        source: 'file',
        responseIndex: 0,
        order: 0
      }
    ]);
    const token = ctx.token;
    const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

    const ask = await ctx.invoke('/bridge/ask', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ prompt: 'Make a report', new_chat: true })
    });
    expect(ask.status).toBe(200);
    const askJson = (await ask.json()) as {
      ok: boolean;
      text: string;
      attachments: Array<Record<string, unknown>>;
    };
    expect(askJson.ok).toBe(true);
    expect(askJson.text).toBe('Reply text from Gemini');
    expect(askJson.attachments).toHaveLength(1);
    const meta = askJson.attachments[0]!;
    expect(meta).toMatchObject({
      filename: 'report.txt',
      mimeType: 'text/plain',
      size: Buffer.byteLength(content),
      kind: 'file',
      source: 'file',
      stored: true,
      dateDir: '2026-12-20',
      downloadPath: `/attachments/${meta.id}/${encodeURIComponent('report.txt')}`
    });
    expect(meta.id).toMatch(/^att_[a-f0-9]{16}$/);
    expect(String(meta.path).startsWith(join(ctx.dir, '2026-12-20'))).toBe(true);
    expect(readFileSync(String(meta.path), 'utf8')).toBe(content);
    expect(String(meta.downloadUrl)).toBe(
      `https://your-mac.tailnet.ts.net:8443${meta.downloadPath}`
    );
    expect(String(meta.localUrl)).toBe(`http://127.0.0.1:18765${meta.downloadPath}`);
    const askBodyText = await ask.text();
    expect(askBodyText).not.toContain(base64);
    expect(askJson.attachments[0]).not.toHaveProperty('base64');

    const downloadPath = String(meta.downloadPath);
    const download = await ctx.invoke(downloadPath, {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(download.status).toBe(200);
    expect(download.body.equals(Buffer.from(content, 'utf8'))).toBe(true);
    expect(download.headers['content-type']).toBe('text/plain');
    expect(download.headers['content-disposition']).toContain('attachment; filename="report.txt"');
    expect(download.headers['content-disposition']).toContain("filename*=UTF-8''report.txt");
    expect(download.headers['x-content-type-options']).toBe('nosniff');

    const noAuth = await ctx.invoke(downloadPath);
    expect(noAuth.status).toBe(401);

    const missing = await ctx.invoke('/attachments/att_ffffffffffffffff/report.txt', {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(missing.status).toBe(404);

    const wrongName = await ctx.invoke(`/attachments/${meta.id}/other.txt`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(wrongName.status).toBe(404);

    const traversal = await ctx.invoke(
      `/attachments/${meta.id}/..%2F..%2Fetc%2Fpasswd`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(traversal.status).toBe(404);

    const traversalId = await ctx.invoke('/attachments/..%2F..%2Fetc%2Fpasswd', {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(traversalId.status).toBe(404);
  });

  it('returns attachment metadata for OpenAI non-streaming/streaming and MCP without inline base64', async () => {
    const ctx = setup();
    const token = ctx.token;
    const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    const base64 = b64(PNG_BYTES);
    ctx.setAttachments([
      {
        filename: 'generated.png',
        mimeType: 'image/png',
        size: PNG_BYTES.length,
        base64,
        kind: 'image',
        source: 'image',
        order: 0
      }
    ]);

    const nonStream = await ctx.invoke('/v1/chat/completions', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'gemini-web',
        messages: [{ role: 'user', content: 'Draw an image' }]
      })
    });
    expect(nonStream.status).toBe(200);
    const nonStreamText = await nonStream.text();
    expect(nonStreamText).not.toContain(base64);
    const nonStreamJson = JSON.parse(nonStreamText) as {
      choices: Array<{ message: { content: string; attachments?: unknown[] } }>;
      attachments?: Array<Record<string, unknown>>;
    };
    expect(nonStreamJson.choices[0]?.message.content).toBe('Reply text from Gemini');
    expect(nonStreamJson.attachments).toHaveLength(1);
    expect(nonStreamJson.choices[0]?.message.attachments).toHaveLength(1);
    expect(nonStreamJson.attachments?.[0]).toMatchObject({
      filename: 'generated.png',
      mimeType: 'image/png',
      size: PNG_BYTES.length,
      stored: true
    });
    expect(nonStreamJson.attachments?.[0]).not.toHaveProperty('base64');
    expect(String(nonStreamJson.attachments?.[0]?.downloadUrl)).toContain('/attachments/');

    const stream = await ctx.invoke('/v1/chat/completions', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'gemini-web',
        stream: true,
        messages: [{ role: 'user', content: 'Draw an image stream' }]
      })
    });
    expect(stream.status).toBe(200);
    const sseText = await stream.text();
    expect(sseText).toContain('data: [DONE]');
    expect(sseText).not.toContain(base64);
    const chunks = sseText
      .split('\n\n')
      .filter((block) => block.startsWith('data: {'))
      .map((block) => JSON.parse(block.slice(6)) as {
        choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
        attachments?: Array<Record<string, unknown>>;
      });
    expect(chunks.map((c) => c.choices?.[0]?.delta?.content ?? '').join('')).toBe(
      'Reply text from Gemini'
    );
    const finalChunk = chunks[chunks.length - 1];
    expect(finalChunk?.choices?.[0]?.finish_reason).toBe('stop');
    expect(finalChunk?.attachments).toHaveLength(1);
    expect(finalChunk?.attachments?.[0]?.filename).toBe('generated.png');
    expect(finalChunk?.attachments?.[0]).not.toHaveProperty('base64');

    const handleRpc = mcpMod.createMcpHandler(
      { host: '127.0.0.1', port: 18765, token, authFilePath: '/tmp/test-auth.json' },
      {
        autoStart: false,
        fetchImpl: (url: string, opts?: { method?: string; headers?: Record<string, string>; body?: string }) => {
          const parsed = new URL(url);
          return ctx.invoke(parsed.pathname + parsed.search, opts);
        }
      }
    );
    const askRes = await handleRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ask_gemini_web', arguments: { prompt: 'Draw an image MCP', new_chat: true } }
    });
    expect(askRes.result.isError).toBeUndefined();
    expect(askRes.result.content[0].text).toBe('Reply text from Gemini');
    expect(askRes.result.content).toHaveLength(2);
    const attachmentPayload = JSON.parse(askRes.result.content[1].text) as {
      attachments: Array<Record<string, unknown>>;
    };
    expect(attachmentPayload.attachments).toHaveLength(1);
    expect(attachmentPayload.attachments[0]).toMatchObject({
      filename: 'generated.png',
      mimeType: 'image/png',
      stored: true
    });
    expect(attachmentPayload.attachments[0]).not.toHaveProperty('base64');
    expect(askRes.result.structuredContent.conversationId).toBe('0123456789abcdef');
    expect(askRes.result.structuredContent.attachments).toHaveLength(1);
  });

  it('keeps responses identical when there are no attachments', async () => {
    const ctx = setup();
    const token = ctx.token;
    const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    ctx.setAttachments([]);

    const ask = await ctx.invoke('/bridge/ask', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ prompt: 'No attachments please', new_chat: true })
    });
    const askJson = (await ask.json()) as Record<string, unknown>;
    expect(askJson).toEqual({
      conversationId: '0123456789abcdef',
      ok: true,
      text: 'Reply text from Gemini',
      model: 'Gemini 2.5 Pro',
      taskId: expect.any(String)
    });

    const completion = await ctx.invoke('/v1/chat/completions', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'gemini-web',
        messages: [{ role: 'user', content: 'No attachments please' }]
      })
    });
    const completionJson = (await completion.json()) as {
      choices: Array<{ message: Record<string, unknown> }>;
    };
    expect(completionJson).not.toHaveProperty('attachments');
    expect(completionJson.choices[0]?.message).toEqual({
      role: 'assistant',
      content: 'Reply text from Gemini'
    });

    const handleRpc = mcpMod.createMcpHandler(
      { host: '127.0.0.1', port: 18765, token, authFilePath: '/tmp/test-auth.json' },
      {
        autoStart: false,
        fetchImpl: (url: string, opts?: { method?: string; headers?: Record<string, string>; body?: string }) => {
          const parsed = new URL(url);
          return ctx.invoke(parsed.pathname + parsed.search, opts);
        }
      }
    );
    const askRes = await handleRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ask_gemini_web', arguments: { prompt: 'No attachments please' } }
    });
    expect(askRes.result.content).toHaveLength(2);
    expect(askRes.result.content[0].text).toBe('Reply text from Gemini');
    expect(askRes.result.structuredContent).toMatchObject({ conversationId: '0123456789abcdef' });
  });

  it('uses persisted non-sensitive config publicBaseUrl when no env or option is provided', async () => {
    const previousEnv = process.env.GEMINI_BRIDGE_PUBLIC_BASE_URL;
    delete process.env.GEMINI_BRIDGE_PUBLIC_BASE_URL;
    let mockWs: ReturnType<typeof createMockExtensionSocket> | null = null;
    try {
      const dir = makeTempDir();
      const configDir = makeTempDir();
      writeFileSync(
        join(configDir, 'config.json'),
        `${JSON.stringify({ publicBaseUrl: 'https://persisted.tailnet.example:8443/' }, null, 2)}\n`,
        { mode: 0o600 }
      );
      const token = 'token-config-test';
      const daemon = daemonMod.createBridgeDaemon({
        port: 18765,
        token,
        ephemeral: true,
        minIntervalMs: 1,
        outputDir: dir,
        now: () => new Date('2026-12-20T16:00:00'),
        configDir
      });
      activeDaemons.push(daemon);
      const invoke = createInMemoryHttpCall(daemon);
      mockWs = createMockExtensionSocket((sendToDaemon, msg) => {
        sendToDaemon({
          type: 'TASK_DONE', conversationId: '0123456789abcdef',
          requestId: msg.requestId,
          taskId: 't_config',
          finalText: 'Configured reply',
          modelLabel: 'Gemini',
          attachments: [
            {
              filename: 'configured.txt',
              mimeType: 'text/plain',
              size: 3,
              base64: b64('cfg'),
              kind: 'file'
            }
          ]
        });
      });
      daemon.attachExtensionSocket(mockWs);
      mockWs.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, extensionVersion: '1.2.0-test' }));

      const health = await invoke('/health');
      const healthJson = (await health.json()) as { attachmentsPublicBaseUrl: string };
      expect(healthJson.attachmentsPublicBaseUrl).toBe('https://persisted.tailnet.example:8443');

      const ask = await invoke('/bridge/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ prompt: 'Config persistence check', new_chat: true })
      });
      expect(ask.status).toBe(200);
      const askJson = (await ask.json()) as {
        attachments: Array<{ downloadPath: string; downloadUrl: string; localUrl: string }>;
      };
      const meta = askJson.attachments[0]!;
      expect(meta.downloadUrl).toBe(
        `https://persisted.tailnet.example:8443${meta.downloadPath}`
      );
      expect(meta.localUrl).toBe(`http://127.0.0.1:18765${meta.downloadPath}`);
    } finally {
      mockWs?.close();
      if (previousEnv === undefined) {
        delete process.env.GEMINI_BRIDGE_PUBLIC_BASE_URL;
      } else {
        process.env.GEMINI_BRIDGE_PUBLIC_BASE_URL = previousEnv;
      }
    }
  });

  it('rejects executable, oversized, invalid-base64 and path-traversal payloads from the extension', async () => {
    const ctx = setup({ maxAttachmentBytes: 1024 });
    const token = ctx.token;
    const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    const mz = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);
    ctx.setAttachments([
      { filename: 'evil.exe', mimeType: 'application/octet-stream', base64: b64(mz) },
      { filename: 'large.txt', mimeType: 'text/plain', size: 2048, overLimit: true },
      { filename: 'broken.txt', mimeType: 'text/plain', base64: '@@@invalid@@@' },
      { filename: '../../etc/../safe.txt', mimeType: 'text/plain', base64: b64('safe body') }
    ]);

    const ask = await ctx.invoke('/bridge/ask', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ prompt: 'Security check', new_chat: true })
    });
    expect(ask.status).toBe(200);
    const json = (await ask.json()) as { attachments: Array<Record<string, unknown>> };
    expect(json.attachments).toHaveLength(4);
    expect(json.attachments[0]).toMatchObject({ stored: false, reason: 'executable_not_allowed' });
    expect(json.attachments[1]).toMatchObject({ stored: false, reason: 'file_too_large' });
    expect(json.attachments[2]).toMatchObject({ stored: false, reason: 'invalid_base64' });
    expect(json.attachments[3]).toMatchObject({ stored: true, filename: 'safe.txt' });
    expect(String(json.attachments[3]!.path).startsWith(join(ctx.dir, '2026-12-20'))).toBe(true);
    const safeFilename = String(json.attachments[3]!.filename);
    expect(safeFilename).not.toContain('/');
    expect(safeFilename).not.toContain('..');

    for (const rejected of json.attachments.slice(0, 3)) {
      const id = String(rejected.id);
      expect(rejected.path).toBeUndefined();
      expect(rejected.downloadUrl).toBeUndefined();
      const download = await ctx.invoke(`/attachments/${id}/anything.txt`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      expect(download.status).toBe(404);
    }
    const safeDownload = await ctx.invoke(String(json.attachments[3]!.downloadPath), {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(safeDownload.status).toBe(200);
    expect(safeDownload.body.toString('utf8')).toBe('safe body');
  });

  it('returns 404 when a registered file is replaced by a symlink escaping the output root', async () => {
    const ctx = setup();
    const token = ctx.token;
    const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    ctx.setAttachments([
      { filename: 'link.txt', mimeType: 'text/plain', base64: b64('original') }
    ]);
    const ask = await ctx.invoke('/bridge/ask', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ prompt: 'Symlink check', new_chat: true })
    });
    const json = (await ask.json()) as { attachments: Array<Record<string, unknown>> };
    const meta = json.attachments[0]!;
    const outsideDir = makeTempDir();
    const outsideFile = join(outsideDir, 'secret.txt');
    writeFileSync(outsideFile, 'outside secret');
    unlinkSync(String(meta.path));
    symlinkSync(outsideFile, String(meta.path));

    const download = await ctx.invoke(String(meta.downloadPath), {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(download.status).toBe(404);
  });

  it('validates MP4/WebM/MOV magic bytes, rejects spoofed headers and oversized videos, and serves video/mp4 with Range support', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const wsMod: any = await import('../../bridge/ws-server.mjs');
    expect(wsMod.MAX_FRAME_BYTES).toBeGreaterThanOrEqual(150 * 1024 * 1024);

    const mp4Bytes = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypisom', 'ascii'),
      Buffer.alloc(12)
    ]);
    const webmBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]);
    const movFtypBytes = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x14]),
      Buffer.from('ftypqt  ', 'ascii'),
      Buffer.alloc(8)
    ]);
    const movMoovBytes = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x10]),
      Buffer.from('moov', 'ascii'),
      Buffer.alloc(8)
    ]);
    const spoofedAvifAsMp4 = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypavif', 'ascii'),
      Buffer.alloc(12)
    ]);
    const spoofedExecAsMp4 = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);

    const storeDir = makeTempDir();
    const store = new AttachmentStore({ outputDir: storeDir, maxVideoBytes: 64 });
    const stored = await store.saveAll([
      { filename: 'veo.mp4', mimeType: 'video/mp4', kind: 'video', base64: b64(mp4Bytes) },
      { filename: 'veo.webm', mimeType: 'video/webm', kind: 'video', base64: b64(webmBytes) },
      { filename: 'veo-ftyp.mov', mimeType: 'video/quicktime', kind: 'video', base64: b64(movFtypBytes) },
      { filename: 'veo-moov.mov', mimeType: 'video/quicktime', kind: 'video', base64: b64(movMoovBytes) },
      { filename: 'fake-png.mp4', mimeType: 'video/mp4', kind: 'video', base64: b64(PNG_BYTES) },
      { filename: 'fake-avif.mp4', mimeType: 'video/mp4', kind: 'video', base64: b64(spoofedAvifAsMp4) },
      { filename: 'wrong-container.webm', mimeType: 'video/webm', kind: 'video', base64: b64(mp4Bytes) },
      { filename: 'fake-mov.mov', mimeType: 'video/quicktime', kind: 'video', base64: b64('not-a-mov') },
      { filename: 'evil.mp4', mimeType: 'video/mp4', kind: 'video', base64: b64(spoofedExecAsMp4) },
      { filename: 'huge.mp4', mimeType: 'video/mp4', kind: 'video', base64: b64(Buffer.concat([mp4Bytes, Buffer.alloc(60)])) }
    ]);

    expect(stored[0]).toMatchObject({ stored: true, kind: 'video', mimeType: 'video/mp4', filename: 'veo.mp4' });
    expect(stored[1]).toMatchObject({ stored: true, kind: 'video', mimeType: 'video/webm', filename: 'veo.webm' });
    expect(stored[2]).toMatchObject({ stored: true, kind: 'video', mimeType: 'video/quicktime', filename: 'veo-ftyp.mov' });
    expect(stored[3]).toMatchObject({ stored: true, kind: 'video', mimeType: 'video/quicktime', filename: 'veo-moov.mov' });
    expect(stored[4]).toMatchObject({ stored: false, rejected: true, reason: 'type_mismatch' });
    expect(stored[5]).toMatchObject({ stored: false, rejected: true, reason: 'type_mismatch' });
    expect(stored[6]).toMatchObject({ stored: false, rejected: true, reason: 'type_mismatch' });
    expect(stored[7]).toMatchObject({ stored: false, rejected: true, reason: 'type_mismatch' });
    expect(stored[8]).toMatchObject({ stored: false, rejected: true, reason: 'executable_not_allowed' });
    expect(stored[9]).toMatchObject({ stored: false, rejected: true, reason: 'video_too_large' });

    const ctx = setup();
    const token = ctx.token;
    ctx.setAttachments([
      { filename: 'clip.mp4', mimeType: 'video/mp4', kind: 'video', base64: b64(mp4Bytes) }
    ]);
    const ask = await ctx.invoke('/bridge/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ prompt: 'Generate a video', new_chat: true })
    });
    const json = (await ask.json()) as { attachments: Array<Record<string, unknown>> };
    expect(json.attachments[0]).toMatchObject({ stored: true, kind: 'video', mimeType: 'video/mp4' });

    const downloadPath = String(json.attachments[0]!.downloadPath);
    const unauth = await ctx.invoke(downloadPath);
    expect(unauth.status).toBe(401);

    const download = await ctx.invoke(downloadPath, {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(download.status).toBe(200);
    expect(download.headers['content-type']).toBe('video/mp4');
    expect(download.headers['accept-ranges']).toBe('bytes');
    expect(download.body.equals(mp4Bytes)).toBe(true);

    const partial = await ctx.invoke(downloadPath, {
      headers: { Authorization: `Bearer ${token}`, Range: 'bytes=4-7' }
    });
    expect(partial.status).toBe(206);
    expect(partial.headers['content-range']).toBe(`bytes 4-7/${mp4Bytes.length}`);
    expect(partial.body.toString('ascii')).toBe('ftyp');
  });
});
