import { describe, expect, it, vi } from 'vitest';
import {
  AttachmentFetchFn,
  collectAssistantAttachmentGroups,
  extractAttachmentsFromResponse
} from '../../../src/content/gemini/attachments';

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function pngBytes(): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
}

function makeFetch(
  routes: Record<string, { bytes: Uint8Array; mime: string; headers?: Record<string, string> }>
) {
  const fetchImpl = vi.fn(async (url: string) => {
    const key = Object.keys(routes).find((candidate) => url === candidate || url.endsWith(candidate));
    if (!key) {
      return {
        ok: false,
        status: 404,
        headers: { get: () => null },
        arrayBuffer: async () => new ArrayBuffer(0)
      };
    }
    const route = routes[key]!;
    const headers: Record<string, string> = {
      'content-type': route.mime,
      ...(route.headers ?? {})
    };
    const bytes = route.bytes;
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    return {
      ok: true,
      status: 200,
      headers: {
        get: (name: string) => headers[name.toLowerCase()] ?? null
      },
      arrayBuffer: async () => buffer.slice(0)
    };
  });
  return { fetchImpl: fetchImpl as unknown as AttachmentFetchFn, mock: fetchImpl };
}

function decodeBase64(value: string | undefined): string {
  return value ? Buffer.from(value, 'base64').toString('utf8') : '';
}

function parse(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

describe('Gemini assistant response attachment extractor', () => {
  it('extracts blob images from assistant responses and ignores user uploads', async () => {
    const doc = parse(`
      <main>
        <user-query>
          <img src="blob:https://gemini.google.com/user-upload" data-filename="user.png">
          <a href="https://gemini.google.com/files/user.pdf" download="user.pdf">user file</a>
        </user-query>
        <model-response>
          <message-content>
            <p>Here is your generated image:</p>
            <generated-image>
              <img src="blob:https://gemini.google.com/generated-1" data-filename="generated.png" alt="Generated art">
            </generated-image>
          </message-content>
          <message-actions><button aria-label="Copy response">Copy</button></message-actions>
        </model-response>
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>
        </input-area-v2>
      </main>
    `);
    const png = pngBytes();
    const { fetchImpl, mock } = makeFetch({
      'blob:https://gemini.google.com/generated-1': { bytes: png, mime: 'image/png' }
    });

    const groups = await collectAssistantAttachmentGroups(doc, { fetchImpl });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.responseIndex).toBe(0);
    const [att] = groups[0]!.attachments;
    expect(att).toMatchObject({
      filename: 'generated.png',
      mimeType: 'image/png',
      size: png.byteLength,
      kind: 'image',
      source: 'image',
      responseIndex: 0,
      order: 0
    });
    expect(att?.base64).toBe(Buffer.from(png).toString('base64'));
    expect(mock).toHaveBeenCalledTimes(1);
    expect(String(mock.mock.calls[0]?.[0])).toBe('blob:https://gemini.google.com/generated-1');
    expect(mock.mock.calls.some((args) => String(args[0]).includes('user-'))).toBe(false);
  });

  it('extracts download links and download buttons with data URLs, skipping normal links', async () => {
    const doc = parse(`
      <main>
        <model-response>
          <message-content>
            <p>Files ready. <a href="https://example.com/article">citation</a></p>
            <a href="https://gemini.google.com/files/report.pdf" download="report.pdf">Download PDF</a>
            <button aria-label="Download sheet.xlsx" data-url="https://gemini.google.com/files/sheet.xlsx">Download</button>
            <button aria-label="Download script" data-url="https://gemini.google.com/files/run.sh">Download</button>
            <a href="https://gemini.google.com/files/malware.exe" download="malware.exe">Download</a>
          </message-content>
        </model-response>
      </main>
    `);
    const pdf = bytesOf('%PDF-1.4\n% fake pdf\n');
    const xlsx = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    const { fetchImpl, mock } = makeFetch({
      'https://gemini.google.com/files/report.pdf': {
        bytes: pdf,
        mime: 'application/pdf',
        headers: { 'content-disposition': 'attachment; filename="report.pdf"' }
      },
      'https://gemini.google.com/files/sheet.xlsx': {
        bytes: xlsx,
        mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      }
    });

    const attachments = await extractAttachmentsFromResponse(
      doc.querySelector('model-response')!,
      { fetchImpl }
    );
    expect(attachments).toHaveLength(2);
    expect(attachments[0]).toMatchObject({
      filename: 'report.pdf',
      mimeType: 'application/pdf',
      size: pdf.byteLength,
      kind: 'file',
      source: 'file'
    });
    expect(decodeBase64(attachments[0]?.base64)).toBe('%PDF-1.4\n% fake pdf\n');
    expect(attachments[1]).toMatchObject({
      filename: 'sheet.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      size: xlsx.byteLength
    });
    expect(Buffer.from(attachments[1]!.base64!, 'base64').equals(Buffer.from(xlsx))).toBe(true);
    expect(mock).toHaveBeenCalledTimes(2);
    expect(mock.mock.calls.some((args) => String(args[0]).includes('example.com'))).toBe(false);
    expect(mock.mock.calls.some((args) => String(args[0]).includes('.exe'))).toBe(false);
    expect(mock.mock.calls.some((args) => String(args[0]).includes('.sh'))).toBe(false);
  });

  it('captures downloads produced by click-only download buttons within the page context', async () => {
    const doc = parse(`
      <main>
        <model-response>
          <message-content>
            <button id="dl" aria-label="Download notes.txt">Download</button>
          </message-content>
        </model-response>
      </main>
    `);
    const button = doc.querySelector('#dl')!;
    button.addEventListener('click', () => {
      const a = doc.createElement('a');
      a.setAttribute('href', 'blob:https://gemini.google.com/captured-1');
      a.setAttribute('download', 'notes.txt');
      doc.body.appendChild(a);
    });
    const text = bytesOf('captured file content');
    const { fetchImpl } = makeFetch({
      'blob:https://gemini.google.com/captured-1': { bytes: text, mime: 'text/plain' }
    });

    const attachments = await extractAttachmentsFromResponse(
      doc.querySelector('model-response')!,
      { fetchImpl, clickWaitMs: 30 }
    );
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      filename: 'notes.txt',
      mimeType: 'text/plain',
      kind: 'file'
    });
    expect(decodeBase64(attachments[0]?.base64)).toBe('captured file content');
  });

  it('collects Canvas markdown/plain text directly as attachments', async () => {
    const doc = parse(`
      <main>
        <model-response>
          <message-content>
            <canvas-panel data-filename="plan.md" data-canvas-type="markdown">
              <h2>Plan</h2>
              <pre><code># Plan

- step 1</code></pre>
              <button>Copy</button>
            </canvas-panel>
            <canvas-panel data-filename="raw.txt">
              <textarea>plain canvas output</textarea>
              <button>Copy</button>
            </canvas-panel>
          </message-content>
        </model-response>
      </main>
    `);
    const { fetchImpl, mock } = makeFetch({});

    const attachments = await extractAttachmentsFromResponse(
      doc.querySelector('model-response')!,
      { fetchImpl, source: 'assistant_response' }
    );
    expect(attachments).toHaveLength(2);
    expect(attachments[0]).toMatchObject({
      filename: 'plan.md',
      mimeType: 'text/markdown',
      kind: 'canvas'
    });
    expect(decodeBase64(attachments[0]?.base64)).toContain('# Plan');
    expect(decodeBase64(attachments[0]?.base64)).toContain('- step 1');
    expect(decodeBase64(attachments[0]?.base64)).not.toContain('Copy');
    expect(attachments[0]?.size).toBe(attachments[0]?.base64?.length ? Buffer.from(attachments[0]!.base64!, 'base64').length : 0);
    expect(attachments[1]).toMatchObject({
      filename: 'raw.txt',
      mimeType: 'text/plain',
      kind: 'canvas'
    });
    expect(decodeBase64(attachments[1]?.base64)).toBe('plain canvas output');
    expect(mock).not.toHaveBeenCalled();
  });

  it('captures real Gemini Canvas editor text and does not click share/export menus', async () => {
    const doc = parse(`
      <main>
        <model-response>
          <message-content>
            <div>我将为你创建名为 hello.md 的 Markdown 文档。</div>
            <div aria-label="Canvas 编辑器" contenteditable="true" role="textbox">Hello 这是 Canvas 测试文本。</div>
            <button id="share-export">分享和导出</button>
            <div>已为你创建好 hello.md 文档。</div>
          </message-content>
        </model-response>
      </main>
    `);
    const clicked = vi.fn();
    doc.querySelector('#share-export')!.addEventListener('click', clicked);
    const { fetchImpl, mock } = makeFetch({});

    const attachments = await extractAttachmentsFromResponse(
      doc.querySelector('model-response')!,
      { fetchImpl, clickWaitMs: 0 }
    );
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      filename: 'hello.md',
      mimeType: 'text/markdown',
      kind: 'canvas'
    });
    expect(decodeBase64(attachments[0]?.base64)).toContain('Hello');
    expect(decodeBase64(attachments[0]?.base64)).toContain('这是 Canvas 测试文本');
    expect(clicked).not.toHaveBeenCalled();
    expect(mock).not.toHaveBeenCalled();
  });

  it('groups attachments per assistant response and can skip old messages', async () => {
    const doc = parse(`
      <main>
        <model-response>
          <message-content><img src="blob:https://gemini.google.com/old-img" data-filename="old.png"></message-content>
        </model-response>
        <model-response>
          <message-content><img src="blob:https://gemini.google.com/new-img" data-filename="new.png"></message-content>
        </model-response>
      </main>
    `);
    const png = pngBytes();
    const { fetchImpl, mock } = makeFetch({
      'blob:https://gemini.google.com/old-img': { bytes: png, mime: 'image/png' },
      'blob:https://gemini.google.com/new-img': { bytes: png, mime: 'image/png' }
    });

    const onlyNew = await collectAssistantAttachmentGroups(doc, { fromIndex: 1, fetchImpl });
    expect(onlyNew).toHaveLength(1);
    expect(onlyNew[0]?.responseIndex).toBe(1);
    expect(onlyNew[0]?.attachments[0]?.filename).toBe('new.png');
    expect(mock).toHaveBeenCalledTimes(1);
    expect(String(mock.mock.calls[0]?.[0])).toContain('new-img');

    const all = await collectAssistantAttachmentGroups(doc, { fetchImpl });
    expect(all.map((g) => g.responseIndex)).toEqual([0, 1]);
    expect(all[0]?.attachments[0]?.filename).toBe('old.png');
    expect(all[1]?.attachments[0]?.filename).toBe('new.png');
  });

  it('returns metadata only for files exceeding the configured size limit and rejects executables by magic', async () => {
    const doc = parse(`
      <main>
        <model-response>
          <message-content>
            <img src="blob:https://gemini.google.com/big.png" data-filename="big.png">
            <img src="blob:https://gemini.google.com/exec.png" data-filename="disguised.png">
          </message-content>
        </model-response>
      </main>
    `);
    const bigPng = pngBytes();
    const executable = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);
    const { fetchImpl } = makeFetch({
      'blob:https://gemini.google.com/big.png': {
        bytes: bigPng,
        mime: 'image/png',
        headers: { 'content-length': '9999' }
      },
      'blob:https://gemini.google.com/exec.png': { bytes: executable, mime: 'image/png' }
    });

    const attachments = await extractAttachmentsFromResponse(
      doc.querySelector('model-response')!,
      { fetchImpl, maxFileBytes: 16, clickWaitMs: 0 }
    );
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      filename: 'big.png',
      mimeType: 'image/png',
      size: 9999,
      overLimit: true
    });
    expect(attachments[0]?.base64).toBeUndefined();
  });

  it('times out a hanging in-page fetch instead of blocking extraction forever', async () => {
    const doc = parse(`
      <main>
        <model-response>
          <message-content>
            <img src="blob:https://gemini.google.com/hanging.png" data-filename="hanging.png">
          </message-content>
        </model-response>
      </main>
    `);
    const startedAt = Date.now();
    const attachments = await extractAttachmentsFromResponse(
      doc.querySelector('model-response')!,
      { fetchImpl: (() => new Promise(() => undefined)) as unknown as AttachmentFetchFn, fetchTimeoutMs: 20 }
    );
    expect(attachments).toEqual([]);
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  it('safely skips fetch failures and invalid data URLs without throwing', async () => {
    const doc = parse(`
      <main>
        <model-response>
          <message-content>
            <img src="blob:https://gemini.google.com/missing.png" data-filename="missing.png">
            <img src="data:image/png;base64,@@@invalid@@@" data-filename="broken.png">
          </message-content>
        </model-response>
      </main>
    `);
    const { fetchImpl } = makeFetch({});
    const attachments = await extractAttachmentsFromResponse(
      doc.querySelector('model-response')!,
      { fetchImpl }
    );
    expect(attachments).toEqual([]);
  });

  it('reports sanitized failure reasons for 403, network error, disallowed_mime, hidden_aria, no_src, and zero_bytes without leaking secrets', async () => {
    const doc = parse(`
      <main>
        <model-response>
          <message-content>
            <img id="img-403" src="https://user:pass@gemini.google.com/a.png?token=SECRET_TOKEN_XYZ#SECRET_HASH" data-filename="a.png">
            <img id="img-net" src="https://gemini.google.com/net.png?token=SECRET_TOKEN_XYZ" data-filename="net.png">
            <img id="img-mime" src="https://gemini.google.com/bad-media?token=SECRET_TOKEN_XYZ" data-mime="audio/x-unknown">
            <img id="img-zero" src="https://gemini.google.com/zero.png?token=SECRET_TOKEN_XYZ" data-filename="zero.png">
            <img id="img-nosrc" data-filename="empty.png">
            <div aria-hidden="true">
              <generated-image>
                <img id="img-hidden" src="https://gemini.google.com/hidden.png?token=SECRET_TOKEN_XYZ" data-filename="hidden.png">
              </generated-image>
            </div>
          </message-content>
        </model-response>
      </main>
    `);
    for (const id of ['img-403', 'img-net', 'img-mime', 'img-zero']) {
      const el = doc.querySelector(`#${id}`)!;
      Object.defineProperties(el, {
        complete: { value: true, configurable: true },
        naturalWidth: { value: 512, configurable: true }
      });
    }
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('/a.png')) {
        return {
          ok: false,
          status: 403,
          headers: { get: () => null },
          arrayBuffer: async () => new ArrayBuffer(0)
        };
      }
      if (url.includes('/net.png')) {
        throw new TypeError(`Failed to fetch ${url}`);
      }
      if (url.includes('/bad-media')) {
        const bytes = new Uint8Array([1, 2, 3, 4]);
        return {
          ok: true,
          status: 200,
          headers: { get: (n: string) => (n.toLowerCase() === 'content-type' ? 'audio/x-unknown' : null) },
          arrayBuffer: async () => bytes.buffer.slice(0)
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: (n: string) => (n.toLowerCase() === 'content-type' ? 'image/png' : null) },
        arrayBuffer: async () => new ArrayBuffer(0)
      };
    }) as unknown as AttachmentFetchFn;

    const { extractAttachmentsDetailed } = await import('../../../src/content/gemini/attachments');
    const result = await extractAttachmentsDetailed(doc.querySelector('model-response')!, {
      fetchImpl,
      clickWaitMs: 0
    });

    expect(result.attachments).toEqual([]);
    const reasons = result.failures.map((f) => f.reason);
    expect(reasons).toContain('http_status_403');
    expect(reasons).toContain('cors_or_network');
    expect(reasons).toContain('disallowed_mime');
    expect(reasons).toContain('zero_bytes');
    expect(reasons).toContain('no_src');
    expect(reasons).toContain('hidden_aria');
    expect(result.attachmentError).toBeTruthy();
    expect(result.attachmentError).toContain('附件提取失败');

    const serialized = JSON.stringify(result);
    for (const secret of ['SECRET_TOKEN_XYZ', 'SECRET_HASH', 'user:pass', 'token=']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('extracts Veo <video><source> and video download buttons while skipping share/mute/play buttons', async () => {
    const mp4 = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0
    ]);
    const doc = parse(`
      <main>
        <model-response>
          <message-content>
            <p>你的视频已准备就绪！</p>
            <video controls>
              <source src="https://gemini.google.com/veo/clip.mp4" type="video/mp4">
            </video>
            <button id="btn-dl" aria-label="下载视频">下载视频</button>
            <button id="btn-share" aria-label="分享视频">分享视频</button>
            <button id="btn-mute" aria-label="将视频静音">将视频静音</button>
            <button id="btn-play" aria-label="播放视频">播放视频</button>
          </message-content>
        </model-response>
      </main>
    `);
    const shareClicked = vi.fn();
    const muteClicked = vi.fn();
    const playClicked = vi.fn();
    doc.querySelector('#btn-share')!.addEventListener('click', shareClicked);
    doc.querySelector('#btn-mute')!.addEventListener('click', muteClicked);
    doc.querySelector('#btn-play')!.addEventListener('click', playClicked);

    const { fetchImpl, mock } = makeFetch({
      'https://gemini.google.com/veo/clip.mp4': { bytes: mp4, mime: 'video/mp4' }
    });
    const { extractAttachmentsDetailed } = await import('../../../src/content/gemini/attachments');
    const result = await extractAttachmentsDetailed(doc.querySelector('model-response')!, {
      fetchImpl,
      clickWaitMs: 0
    });

    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0]).toMatchObject({
      filename: 'clip.mp4',
      mimeType: 'video/mp4',
      kind: 'video',
      source: 'video',
      size: mp4.byteLength
    });
    expect(result.attachmentError).toBeUndefined();
    expect(mock).toHaveBeenCalledTimes(1);
    expect(shareClicked).not.toHaveBeenCalled();
    expect(muteClicked).not.toHaveBeenCalled();
    expect(playClicked).not.toHaveBeenCalled();
  });

  it('rejects oversized videos and tracks sanitized video failure reasons without leaking query tokens', async () => {
    const mp4 = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0, 1, 2, 3, 4
    ]);
    const doc = parse(`
      <main>
        <model-response>
          <message-content>
            <video src="https://gemini.google.com/v/big.mp4?token=SECRET_V_1"></video>
            <video src="https://gemini.google.com/v/deny.mp4?token=SECRET_V_2"></video>
            <video src="https://gemini.google.com/v/cors.mp4?token=SECRET_V_3"></video>
            <video src="https://gemini.google.com/v/empty.mp4?token=SECRET_V_4"></video>
            <video src="https://gemini.google.com/v/bad-mime?token=SECRET_V_5" data-mime="video/x-msvideo"></video>
            <video></video>
          </message-content>
        </model-response>
      </main>
    `);
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('/big.mp4')) {
        return {
          ok: true,
          status: 200,
          headers: {
            get: (n: string) =>
              n.toLowerCase() === 'content-type'
                ? 'video/mp4'
                : n.toLowerCase() === 'content-length'
                  ? '99999'
                  : null
          },
          arrayBuffer: async () => mp4.buffer.slice(0)
        };
      }
      if (url.includes('/deny.mp4')) {
        return {
          ok: false,
          status: 403,
          headers: { get: () => null },
          arrayBuffer: async () => new ArrayBuffer(0)
        };
      }
      if (url.includes('/cors.mp4')) {
        throw new TypeError(`CORS blocked ${url}`);
      }
      if (url.includes('/empty.mp4')) {
        return {
          ok: true,
          status: 200,
          headers: { get: (n: string) => (n.toLowerCase() === 'content-type' ? 'video/mp4' : null) },
          arrayBuffer: async () => new ArrayBuffer(0)
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: (n: string) => (n.toLowerCase() === 'content-type' ? 'video/x-msvideo' : null) },
        arrayBuffer: async () => mp4.buffer.slice(0)
      };
    }) as unknown as AttachmentFetchFn;

    const { extractAttachmentsDetailed } = await import('../../../src/content/gemini/attachments');
    const result = await extractAttachmentsDetailed(doc.querySelector('model-response')!, {
      fetchImpl,
      maxVideoBytes: 1024,
      clickWaitMs: 0
    });

    expect(result.attachments).toEqual([]);
    const reasons = result.failures.map((f) => f.reason);
    expect(reasons).toContain('video_too_large');
    expect(reasons).toContain('video_http_status_403');
    expect(reasons).toContain('video_cors_or_network');
    expect(reasons).toContain('video_empty');
    expect(reasons).toContain('video_disallowed_mime');
    expect(reasons).toContain('video_no_src');
    expect(result.attachmentError).toContain('video_too_large');
    const serialized = JSON.stringify(result);
    for (const secret of ['SECRET_V_1', 'SECRET_V_2', 'SECRET_V_3', 'SECRET_V_4', 'SECRET_V_5', 'token=']) {
      expect(serialized).not.toContain(secret);
    }
  });
});
