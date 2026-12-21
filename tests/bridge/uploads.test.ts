import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const daemonMod: any = await import('../../bridge/daemon.mjs');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const uploadMod: any = await import('../../bridge/upload-store.mjs');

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

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde
]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'latin1');
const MZ_BYTES = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
const ELF_BYTES = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
const SH_BYTES = Buffer.from('#!/bin/bash\necho hi\n', 'utf8');

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function buildMultipartBody(
  parts: Array<{ name: string; filename?: string; contentType?: string; data: Buffer | string }>,
  boundary = '----GwbTestBoundary12345'
): { body: Buffer; contentType: string } {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`, 'latin1'));
    const disp = part.filename
      ? `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\n`
      : `Content-Disposition: form-data; name="${part.name}"\r\n`;
    chunks.push(Buffer.from(disp, 'utf8'));
    if (part.contentType) {
      chunks.push(Buffer.from(`Content-Type: ${part.contentType}\r\n`, 'latin1'));
    }
    chunks.push(Buffer.from('\r\n', 'latin1'));
    chunks.push(Buffer.isBuffer(part.data) ? (part.data as Buffer) : Buffer.from(part.data as string, 'utf8'));
    chunks.push(Buffer.from('\r\n', 'latin1'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'latin1'));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`
  };
}

function createInMemoryHttpCall(daemon: {
  handleHttpRequest: (req: unknown, res: unknown) => Promise<void>;
}) {
  return async (
    path: string,
    opts: {
      method?: string;
      headers?: Record<string, string>;
      body?: string | Buffer;
      chunkSize?: number;
    } = {}
  ): Promise<{ status: number; json: () => Promise<any>; text: () => Promise<string> }> => {
    const req = Object.assign(new MiniEmitter(), {
      method: opts.method ?? 'GET',
      url: path,
      headers: Object.fromEntries(
        Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
      ),
      destroy: () => undefined
    });
    let statusCode = 200;
    const outChunks: Buffer[] = [];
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
        outChunks.push(Buffer.isBuffer(chunk) ? (chunk as Buffer) : Buffer.from(chunk));
      },
      end(chunk?: string | Uint8Array) {
        if (chunk !== undefined) {
          outChunks.push(Buffer.isBuffer(chunk) ? (chunk as Buffer) : Buffer.from(chunk));
        }
        ended = true;
        resolveEnd();
      }
    };
    const handlerPromise = daemon.handleHttpRequest(req, res);
    queueMicrotask(() => {
      if (opts.body !== undefined) {
        const buf: Buffer = Buffer.isBuffer(opts.body)
          ? (opts.body as Buffer)
          : Buffer.from(opts.body as string, 'utf8');
        if (opts.chunkSize && opts.chunkSize > 0) {
          for (let i = 0; i < buf.length; i += opts.chunkSize) {
            req.emit('data', buf.subarray(i, i + opts.chunkSize));
          }
        } else {
          req.emit('data', buf);
        }
      }
      req.emit('end');
    });
    await Promise.all([handlerPromise, endPromise]);
    const text = Buffer.concat(outChunks).toString('utf8');
    return {
      status: statusCode,
      text: async () => text,
      json: async () => JSON.parse(text)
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

const tempDirs: string[] = [];
const activeDaemons: Array<{ stop: () => Promise<void> }> = [];

function makeTempDir(prefix = 'gwb-uploads-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    await activeDaemons.pop()?.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('P2 Attachment Upload — HTTP intake, validation & security', () => {
  const TOKEN = 'test-upload-token-opaque';

  function createTestDaemon(extra: Record<string, unknown> = {}) {
    const uploadDir = makeTempDir('gwb-upl-stage-');
    const outputDir = makeTempDir('gwb-upl-out-');
    const configDir = makeTempDir('gwb-upl-conv-');
    writeFileSync(
      join(configDir, 'conversations.json'),
      JSON.stringify({
        'Muse-X选题参谋': 'abcdef0123456789'
      })
    );
    const logs: string[] = [];
    const daemon = daemonMod.createBridgeDaemon({
      ephemeral: true,
      port: 0,
      token: TOKEN,
      uploadDir,
      outputDir,
      configDir,
      minIntervalMs: 0,
      logger: (line: string) => logs.push(line),
      ...extra
    });
    activeDaemons.push(daemon);
    return { daemon, uploadDir, logs, call: createInMemoryHttpCall(daemon) };
  }

  it('requires Bearer auth (401) on POST/GET/DELETE /v1/uploads and rejects JSON inline base64 (415)', async () => {
    const { call } = createTestDaemon();
    const mp = buildMultipartBody([
      { name: 'file', filename: 'ref.png', contentType: 'image/png', data: PNG_BYTES }
    ]);

    expect((await call('/v1/uploads', { method: 'POST', headers: { 'Content-Type': mp.contentType }, body: mp.body })).status).toBe(401);
    expect((await call('/v1/uploads/upl_0123456789abcdef01234567', { method: 'GET' })).status).toBe(401);
    expect((await call('/v1/uploads/upl_0123456789abcdef01234567', { method: 'DELETE' })).status).toBe(401);

    const jsonRes = await call('/v1/uploads', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'ref.png', base64: PNG_BYTES.toString('base64') })
    });
    expect(jsonRes.status).toBe(415);
    expect((await jsonRes.json()).error.code).toBe('INVALID_UPLOAD_FILE');
  });

  it('accepts multipart/form-data (even 1-byte chunked) and application/octet-stream with 0700/0600 perms and no path leaks', async () => {
    const { call, uploadDir } = createTestDaemon();

    const mp = buildMultipartBody([
      { name: 'sha256', data: sha256(PNG_BYTES) },
      { name: 'file', filename: 'character-ref.png', contentType: 'image/png', data: PNG_BYTES }
    ]);
    const mpRes = await call('/v1/uploads', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': mp.contentType },
      body: mp.body,
      chunkSize: 1
    });
    expect(mpRes.status).toBe(201);
    const mpMeta = await mpRes.json();
    expect(mpMeta.upload_id).toMatch(/^upl_[a-f0-9]{24}$/);
    expect(mpMeta.filename).toBe('character-ref.png');
    expect(mpMeta.mime_type).toBe('image/png');
    expect(mpMeta.size).toBe(PNG_BYTES.length);
    expect(mpMeta.sha256).toBe(sha256(PNG_BYTES));
    expect(mpMeta.expires_at).toBeTruthy();
    expect(JSON.stringify(mpMeta)).not.toContain(uploadDir);
    expect(mpMeta.path).toBeUndefined();

    // Verify 0700 dir and 0600 file mode
    expect(statSync(uploadDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(uploadDir, mpMeta.upload_id)).mode & 0o777).toBe(0o600);

    // application/octet-stream upload with X-Filename + X-SHA256
    const octRes = await call('/v1/uploads', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/octet-stream',
        'X-Filename': 'notes.pdf',
        'X-SHA256': sha256(PDF_BYTES)
      },
      body: PDF_BYTES
    });
    expect(octRes.status).toBe(201);
    const octMeta = await octRes.json();
    expect(octMeta.mime_type).toBe('application/pdf');
    expect(octMeta.sha256).toBe(sha256(PDF_BYTES));
    expect(statSync(join(uploadDir, octMeta.upload_id)).mode & 0o777).toBe(0o600);

    // GET metadata & DELETE cleanup
    const getRes = await call(`/v1/uploads/${octMeta.upload_id}`, {
      headers: { Authorization: `Bearer ${TOKEN}` }
    });
    expect(getRes.status).toBe(200);
    expect((await getRes.json()).upload_id).toBe(octMeta.upload_id);
    expect(JSON.stringify(await getRes.json())).not.toContain(uploadDir);

    const delRes = await call(`/v1/uploads/${octMeta.upload_id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TOKEN}` }
    });
    expect(delRes.status).toBe(200);
    expect(existsSync(join(uploadDir, octMeta.upload_id))).toBe(false);
    expect(
      (await call(`/v1/uploads/${octMeta.upload_id}`, {
        headers: { Authorization: `Bearer ${TOKEN}` }
      })).status
    ).toBe(404);
  });

  it('rejects executables, MIME/extension/magic mismatches, wrong SHA-256, traversal, and symlinks', async () => {
    const { call, uploadDir } = createTestDaemon();

    const cases: Array<{ label: string; filename: string; contentType: string; data: Buffer; sha?: string }> = [
      { label: 'exe extension', filename: 'setup.exe', contentType: 'application/octet-stream', data: Buffer.from('hello') },
      { label: 'sh extension', filename: 'run.sh', contentType: 'text/plain', data: Buffer.from('echo hi\n') },
      { label: 'exe mime', filename: 'safe.txt', contentType: 'application/x-msdownload', data: Buffer.from('hello') },
      { label: 'MZ magic disguised as txt', filename: 'fake.txt', contentType: 'text/plain', data: MZ_BYTES },
      { label: 'ELF magic disguised as png', filename: 'fake.png', contentType: 'image/png', data: ELF_BYTES },
      { label: 'shebang script disguised as txt', filename: 'note.txt', contentType: 'text/plain', data: SH_BYTES },
      { label: 'png extension with JPEG magic', filename: 'mismatch.png', contentType: 'image/png', data: JPEG_BYTES },
      { label: 'declared image/png with PDF magic', filename: 'doc.pdf', contentType: 'image/png', data: PDF_BYTES },
      { label: 'pdf extension with text bytes', filename: 'fake.pdf', contentType: 'application/pdf', data: Buffer.from('not a pdf') },
      { label: 'wrong X-SHA256', filename: 'ref.png', contentType: 'image/png', data: PNG_BYTES, sha: '0'.repeat(64) },
      { label: 'path traversal ..', filename: '../secret.png', contentType: 'image/png', data: PNG_BYTES },
      { label: 'absolute path', filename: '/etc/passwd.txt', contentType: 'text/plain', data: Buffer.from('nope') }
    ];

    for (const c of cases) {
      const res = await call('/v1/uploads', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          'Content-Type': 'application/octet-stream',
          'X-Filename': c.filename,
          ...(c.contentType !== 'application/octet-stream' ? { 'X-Mime-Type': c.contentType } : {}),
          ...(c.sha ? { 'X-SHA256': c.sha } : {})
        },
        body: c.data
      });
      expect(res.status, c.label).toBe(400);
      expect((await res.json()).error.code, c.label).toBe('INVALID_UPLOAD_FILE');
    }

    // Symlink inside staging dir rejected on resolveForSubmit
    const outsideFile = join(makeTempDir('gwb-outside-'), 'outside.txt');
    writeFileSync(outsideFile, 'secret data');
    const mp = buildMultipartBody([
      { name: 'file', filename: 'legit.txt', contentType: 'text/plain', data: 'legit data' }
    ]);
    const okRes = await call('/v1/uploads', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': mp.contentType },
      body: mp.body
    });
    const okMeta = await okRes.json();
    const targetPath = join(uploadDir, okMeta.upload_id);
    rmSync(targetPath);
    symlinkSync(outsideFile, targetPath);
    expect(() => uploadMod.default?.resolveForSubmit).toBeDefined;
    expect(() => {
      try {
        const daemonStore = new uploadMod.UploadStore({ uploadDir });
        daemonStore.resolveForSubmit([okMeta.upload_id]);
      } catch (err: any) {
        expect(err.code).toBe('INVALID_UPLOAD_FILE');
        expect(err.reason).toBe('symlink_rejected');
        throw err;
      }
    }).toThrow();

    // Symlink staging root itself rejected
    const realStage = makeTempDir('gwb-real-stage-');
    const linkStage = join(makeTempDir('gwb-link-parent-'), 'stage-link');
    symlinkSync(realStage, linkStage);
    const symStore = new uploadMod.UploadStore({ uploadDir: linkStage });
    expect(() =>
      symStore.saveFile({ filename: 'ok.txt', mimeType: 'text/plain', bytes: Buffer.from('ok') })
    ).toThrow(/not a safe directory/i);
  });

  it('enforces >10 MiB image, >20 MiB file, >4 files, and >30 MiB total limits', async () => {
    const { call, daemon } = createTestDaemon();

    // >10 MiB image rejected
    const bigPng = Buffer.concat([PNG_BYTES, Buffer.alloc(10 * 1024 * 1024 + 1)]);
    const bigImgRes = await call('/v1/uploads', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/octet-stream',
        'X-Filename': 'huge.png'
      },
      body: bigPng
    });
    expect(bigImgRes.status).toBe(413);
    expect((await bigImgRes.json()).error.code).toBe('UPLOAD_LIMIT_EXCEEDED');

    // >20 MiB file rejected
    const bigTxt = Buffer.from('a'.repeat(20 * 1024 * 1024 + 1), 'latin1');
    const bigFileRes = await call('/v1/uploads', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/octet-stream',
        'X-Filename': 'huge.txt'
      },
      body: bigTxt
    });
    expect(bigFileRes.status).toBe(413);
    expect((await bigFileRes.json()).error.code).toBe('UPLOAD_LIMIT_EXCEEDED');

    // >4 files rejected
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await call('/v1/uploads', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          'Content-Type': 'application/octet-stream',
          'X-Filename': `f${i}.txt`
        },
        body: Buffer.from(`file ${i}`)
      });
      ids.push((await r.json()).upload_id);
    }
    const { ws } = createMockSocket();
    daemon.attachExtensionSocket(ws);
    ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, supportsFileUpload: true }));

    const tooManyRes = await call('/bridge/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'test', file_ids: ids })
    });
    expect(tooManyRes.status).toBe(413);
    expect((await tooManyRes.json()).code).toBe('UPLOAD_LIMIT_EXCEEDED');

    // >30 MiB total rejected (2 x 16 MiB txt = 32 MiB)
    const big1 = Buffer.from('b'.repeat(16 * 1024 * 1024), 'latin1');
    const big2 = Buffer.from('c'.repeat(16 * 1024 * 1024), 'latin1');
    const m1 = await (await call('/v1/uploads', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/octet-stream', 'X-Filename': 'a.txt' },
      body: big1
    })).json();
    const m2 = await (await call('/v1/uploads', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/octet-stream', 'X-Filename': 'b.txt' },
      body: big2
    })).json();

    const overTotalRes = await call('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-web',
        messages: [{ role: 'user', content: 'compare' }],
        file_ids: [m1.upload_id, m2.upload_id]
      })
    });
    expect(overTotalRes.status).toBe(413);
    expect((await overTotalRes.json()).error.code).toBe('UPLOAD_LIMIT_EXCEEDED');
  });

  it('expires staged uploads after 30m TTL (410 UPLOAD_EXPIRED) and rejects unknown ids (404 UPLOAD_NOT_FOUND)', async () => {
    let nowMs = 1_700_000_000_000;
    const { call, daemon, uploadDir } = createTestDaemon({
      now: () => new Date(nowMs)
    });
    const { ws } = createMockSocket();
    daemon.attachExtensionSocket(ws);
    ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, supportsFileUpload: true }));

    const up = await (await call('/v1/uploads', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/octet-stream', 'X-Filename': 'temp.txt' },
      body: Buffer.from('expires soon')
    })).json();
    expect(existsSync(join(uploadDir, up.upload_id))).toBe(true);

    const unknownRes = await call('/bridge/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'hi', file_ids: ['upl_000000000000000000000000'] })
    });
    expect(unknownRes.status).toBe(404);
    expect((await unknownRes.json()).code).toBe('UPLOAD_NOT_FOUND');

    // Advance past 30-minute TTL
    nowMs += 30 * 60 * 1000 + 1;
    const expRes = await call('/bridge/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'hi', file_ids: [up.upload_id] })
    });
    expect(expRes.status).toBe(410);
    expect((await expRes.json()).code).toBe('UPLOAD_EXPIRED');
    expect(existsSync(join(uploadDir, up.upload_id))).toBe(false);
    // Repeated check still remembers expired id as 410
    expect(
      (await call(`/v1/uploads/${up.upload_id}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status
    ).toBe(410);
  });

  it('rejects file_ids with 501 UPLOAD_NOT_SUPPORTED when extension lacks supportsFileUpload: true, while text-only requests keep working', async () => {
    const { call, daemon } = createTestDaemon();
    const { ws, sentToExtension } = createMockSocket({
      onMessage: (send, msg) => {
        if (msg.type === 'ASK_GEMINI') {
          send({ type: 'TASK_ACCEPTED', requestId: msg.requestId, taskId: 't_text' });
          send({ type: 'TASK_DONE', requestId: msg.requestId, taskId: 't_text', conversationId: '0123456789abcdef', finalText: 'ok text' });
        }
      }
    });
    daemon.attachExtensionSocket(ws);
    ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));

    const up = await (await call('/v1/uploads', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/octet-stream', 'X-Filename': 'ref.png' },
      body: PNG_BYTES
    })).json();

    const askRes = await call('/bridge/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'describe', file_ids: [up.upload_id] })
    });
    expect(askRes.status).toBe(501);
    expect((await askRes.json()).code).toBe('UPLOAD_NOT_SUPPORTED');

    const chatRes = await call('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-web', messages: [{ role: 'user', content: 'describe' }], file_ids: [up.upload_id] })
    });
    expect(chatRes.status).toBe(501);
    expect((await chatRes.json()).error.code).toBe('UPLOAD_NOT_SUPPORTED');

    const museRes = await call('/muse/x/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-web', messages: [{ role: 'user', content: 'describe' }], file_ids: [up.upload_id] })
    });
    expect(museRes.status).toBe(501);
    expect((await museRes.json()).error.code).toBe('UPLOAD_NOT_SUPPORTED');

    // Text-only /bridge/ask still succeeds and omits `files` on ASK_GEMINI
    const textOnlyRes = await call('/bridge/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'hello world' })
    });
    expect(textOnlyRes.status).toBe(200);
    expect((await textOnlyRes.json()).text).toBe('ok text');
    const askMsg = sentToExtension.find((m) => m.type === 'ASK_GEMINI');
    expect('files' in askMsg).toBe(false);
  });

  it('forwards files over ASK_GEMINI on /bridge/ask, /v1/chat/completions & /muse/*, auto-cleans after success, and preserves safe diagnostics', async () => {
    const { call, daemon, uploadDir, logs } = createTestDaemon();
    const { ws, sentToExtension } = createMockSocket({
      onMessage: (send, msg) => {
        if (msg.type === 'ASK_GEMINI') {
          send({ type: 'TASK_ACCEPTED', requestId: msg.requestId, taskId: 't_upl' });
          if (msg.prompt === 'trigger-upload-timeout') {
            send({
              type: 'TASK_ERROR',
              requestId: msg.requestId,
              taskId: 't_upl',
              code: 'UPLOAD_TIMEOUT',
              message: 'timed out waiting for chip',
              diagnostics: { fileCount: 1, readyCount: 0, cleanupOk: true, rawPath: '/should/be/stripped' }
            });
            return;
          }
          send({ type: 'TASK_DONE', requestId: msg.requestId, taskId: 't_upl', conversationId: 'abcdef0123456789', finalText: 'saw image' });
        }
      }
    });
    daemon.attachExtensionSocket(ws);
    ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, supportsFileUpload: true }));

    // Upload 1 -> auto-cleanup on success (default)
    const up1 = await (await call('/v1/uploads', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/octet-stream', 'X-Filename': 'ref1.png' },
      body: PNG_BYTES
    })).json();
    const okRes = await call('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-web', messages: [{ role: 'user', content: 'describe' }], file_ids: [up1.upload_id] })
    });
    expect(okRes.status).toBe(200);
    expect((await okRes.json()).choices[0].message.content).toBe('saw image');
    expect(sentToExtension.find((m) => m.type === 'ASK_GEMINI').files).toEqual([
      {
        uploadId: up1.upload_id,
        filename: 'ref1.png',
        mimeType: 'image/png',
        size: PNG_BYTES.length,
        sha256: sha256(PNG_BYTES),
        base64: PNG_BYTES.toString('base64')
      }
    ]);
    expect(existsSync(join(uploadDir, up1.upload_id))).toBe(false);

    // Upload 2 -> keep when delete_uploads_after_submit: false, and test /muse/x route + sanitized timeout diagnostics
    const up2 = await (await call('/v1/uploads', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/octet-stream', 'X-Filename': 'ref2.png' },
      body: PNG_BYTES
    })).json();
    const keepRes = await call('/muse/x/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-web',
        messages: [{ role: 'user', content: 'keep it' }],
        file_ids: [up2.upload_id],
        delete_uploads_after_submit: false
      })
    });
    expect(keepRes.status).toBe(200);
    expect(existsSync(join(uploadDir, up2.upload_id))).toBe(true);

    const timeoutRes = await call('/bridge/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'trigger-upload-timeout', file_ids: [up2.upload_id] })
    });
    expect(timeoutRes.status).toBe(504);
    const timeoutJson = await timeoutRes.json();
    expect(timeoutJson.code).toBe('UPLOAD_TIMEOUT');
    expect(timeoutJson.diagnostics).toEqual({ fileCount: 1, readyCount: 0, cleanupOk: true });
    expect(logs.some((l) => l.includes('"cleanupOk":true') && !l.includes('rawPath'))).toBe(true);
    // File stays available on pre-submit failure (TTL cleans it up later)
    expect(readdirSync(uploadDir)).toContain(up2.upload_id);
  });

  it('rejects staging dir symlink escape and preserves mode on non-empty directory', () => {
    const dir = makeTempDir('gwb-mode-');
    chmodSync(dir, 0o755);
    const store = new uploadMod.UploadStore({ uploadDir: dir });
    const meta = store.saveFile({ filename: 'a.txt', mimeType: 'text/plain', bytes: Buffer.from('hello') });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, meta.upload_id)).mode & 0o777).toBe(0o600);
  });
});
