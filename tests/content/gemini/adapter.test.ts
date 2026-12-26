import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import geminiHtml from '../../fixtures/gemini-dom.html?raw';
import { detectAuthAndErrorState, extractCleanMarkdown } from '../../../src/content/gemini/extractor';
import {
  clearInputElement,
  injectTextAndVerify,
  injectTextAndVerifyAsync,
  normalizeComparableText,
  randomDelayMs,
  readInputText
} from '../../../src/content/gemini/human-sim';
import { GeminiAdapter, GeminiAdapterError } from '../../../src/content/gemini/adapter';

function markImageLoaded(img: HTMLImageElement, width = 1024): void {
  Object.defineProperties(img, {
    complete: { value: true, configurable: true },
    naturalWidth: { value: width, configurable: true }
  });
}

describe('Gemini adapter, injector & clean markdown extractor', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps human delay within [1200, 2400] and fails injection if send button stays disabled', () => {
    expect(randomDelayMs(1200, 2400, () => 0)).toBe(1200);
    expect(randomDelayMs(1200, 2400, () => 0.9999)).toBe(2400);

    const doc = new DOMParser().parseFromString(
      '<div contenteditable="true"></div><button disabled>Send</button>',
      'text/html'
    );
    const input = doc.querySelector('div')!;
    const btn = doc.querySelector('button')!;

    const res = injectTextAndVerify(input, () => btn, 'Hello Gemini');
    expect(res.ok).toBe(false);
  });

  it('extracts clean markdown stripping thinking blocks, KaTeX duplicates, and Copy buttons', () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const resp = doc.querySelector('model-response') as HTMLElement;
    const cleaned = extractCleanMarkdown(resp);

    expect(cleaned).not.toContain('内部思考过程');
    expect(cleaned).not.toContain('Copy code');
    expect(cleaned).toContain('$E=mc^2$');
    expect(cleaned).not.toContain('E=mc2');
    expect(cleaned).toContain('```typescript');
    expect(cleaned).toContain('const ok = true;');
  });

  it('detects UNAUTHENTICATED and BLOCKED states accurately', () => {
    const emptyDoc = new DOMParser().parseFromString('<main></main>', 'text/html');
    expect(detectAuthAndErrorState(emptyDoc, 'https://accounts.google.com/ServiceLogin')).toBe(
      'UNAUTHENTICATED'
    );

    const captchaDoc = new DOMParser().parseFromString(
      '<body><div>Please complete reCAPTCHA to verify you are human</div></body>',
      'text/html'
    );
    expect(detectAuthAndErrorState(captchaDoc, 'https://gemini.google.com/app')).toBe('BLOCKED');
  });

  it.each(['inline', 'sibling'])('requires stable text, absent stop and %s actions', async (layout) => {
    const doc = new DOMParser().parseFromString(
      `<main>
        <bard-mode-switcher><button>Gemini Pro Thinking</button></bard-mode-switcher>
        <infinite-scroller></infinite-scroller>
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
          <button class="send-button" aria-label="Send message">Send</button>
          <button class="stop-button" aria-label="Stop response">Stop</button>
        </input-area-v2>
      </main>`,
      'text/html'
    );

    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/app');
    const deltas: string[] = [];
    const controller = new AbortController();

    const promise = adapter.sendAndStream('测试问题', {
      newChat: false,
      onDelta: (t) => deltas.push(t),
      signal: controller.signal,
      completionStableMs: 2500,
      throttleMs: 100,
      humanDelayRange: [10, 10]
    });

    await vi.advanceTimersByTimeAsync(50);

    // Append streaming response while stop button is still visible
    const scroller = doc.querySelector('infinite-scroller')!;
    const modelResp = doc.createElement('model-response');
    const content = doc.createElement('message-content');
    content.textContent = '第一段回答';
    modelResp.appendChild(content);
    scroller.appendChild(modelResp);

    // Advance 3000ms while stop button is STILL visible -> must NOT resolve yet
    let resolved = false;
    void promise.then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(3000);
    expect(resolved).toBe(false);
    expect(deltas).toContain('第一段回答');

    // Remove stop button and add end-state message-actions
    doc.querySelector('.stop-button')?.remove();
    const actions = doc.createElement('message-actions');
    const copyBtn = doc.createElement('button');
    copyBtn.setAttribute('aria-label', 'Copy response');
    actions.appendChild(copyBtn);
    if (layout === 'inline') {
      modelResp.appendChild(actions);
    } else {
      copyBtn.setAttribute('aria-label', '答得好');
      scroller.appendChild(copyBtn);
    }

    await vi.advanceTimersByTimeAsync(2700);
    const finalText = await promise;
    expect(finalText).toBe('第一段回答');
  });

  it('rejects immediately on rate-limit error banner instead of returning error text as answer', async () => {
    const doc = new DOMParser().parseFromString(
      `<main>
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
          <button class="send-button" aria-label="Send message">Send</button>
        </input-area-v2>
      </main>`,
      'text/html'
    );

    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/app');
    const promise = adapter.sendAndStream('测试限流', {
      newChat: false,
      onDelta: () => undefined,
      signal: new AbortController().signal,
      throttleMs: 100,
      humanDelayRange: [10, 10]
    });

    await vi.advanceTimersByTimeAsync(50);

    const alert = doc.createElement('div');
    alert.setAttribute('role', 'alert');
    alert.textContent = 'Something went wrong. You reached the rate limit.';
    doc.querySelector('main')!.appendChild(alert);

    const assertion = expect(promise).rejects.toMatchObject({
      code: 'GEMINI_RATE_LIMITED'
    } satisfies Partial<GeminiAdapterError>);
    await vi.advanceTimersByTimeAsync(200);
    await assertion;
  });

  it('reports attachment extraction failures while still resolving the text reply', async () => {
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'image/png' : null) },
      body: {
        getReader: () => {
          throw new Error('stream read failed');
        }
      }
    });
    const doc = new DOMParser().parseFromString(
      `<main>
        <infinite-scroller></infinite-scroller>
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
          <button class="send-button" aria-label="Send message">Send</button>
          <button class="stop-button" aria-label="Stop response">Stop</button>
        </input-area-v2>
      </main>`,
      'text/html'
    );
    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/app');
    const onAttachments = vi.fn();
    const onAttachmentError = vi.fn();
    const promise = adapter.sendAndStream('附件失败测试', {
      newChat: false,
      onDelta: () => undefined,
      onAttachments,
      onAttachmentError,
      attachmentExtraction: { fetchImpl: fetchImpl as never, clickWaitMs: 0 },
      signal: new AbortController().signal,
      completionStableMs: 2500,
      throttleMs: 100,
      humanDelayRange: [10, 10]
    });

    await vi.advanceTimersByTimeAsync(50);
    const scroller = doc.querySelector('infinite-scroller')!;
    const modelResp = doc.createElement('model-response');
    const content = doc.createElement('message-content');
    content.textContent = '正文仍然返回';
    const img = doc.createElement('img');
    img.setAttribute('src', 'blob:https://gemini.example/attachment');
    img.setAttribute('data-filename', 'broken.png');
    markImageLoaded(img);
    content.appendChild(img);
    modelResp.appendChild(content);
    scroller.appendChild(modelResp);
    doc.querySelector('.stop-button')?.remove();
    const actions = doc.createElement('message-actions');
    const copyBtn = doc.createElement('button');
    copyBtn.setAttribute('aria-label', 'Copy response');
    actions.appendChild(copyBtn);
    modelResp.appendChild(actions);

    await vi.advanceTimersByTimeAsync(2700);
    expect(await promise).toBe('正文仍然返回');
    expect(onAttachments).toHaveBeenCalledWith([]);
    expect(onAttachmentError).toHaveBeenCalledTimes(1);
    expect(String(onAttachmentError.mock.calls[0]?.[0])).toContain('附件提取失败');
  });

  it('completes image-only assistant responses and extracts the generated image', async () => {
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    const fetchImpl = async () => {
      const bytes = new Uint8Array(png);
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      return {
        ok: true,
        status: 200,
        headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'image/png' : null) },
        arrayBuffer: async () => buffer.slice(0)
      };
    };
    const doc = new DOMParser().parseFromString(
      `<main>
        <infinite-scroller></infinite-scroller>
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
          <button class="send-button" aria-label="Send message">Send</button>
          <button class="stop-button" aria-label="Stop response">Stop</button>
        </input-area-v2>
      </main>`,
      'text/html'
    );
    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/app');
    let captured: Array<{ filename: string; mimeType: string; size: number }> = [];
    const onAttachments = vi.fn((items) => {
      captured = items;
    });
    const onDelta = vi.fn();
    const promise = adapter.sendAndStream('只生成一张图，不要文字', {
      newChat: false,
      onDelta,
      onAttachments,
      attachmentExtraction: { fetchImpl: fetchImpl as never, clickWaitMs: 0 },
      signal: new AbortController().signal,
      completionStableMs: 2500,
      throttleMs: 100,
      humanDelayRange: [10, 10]
    });

    await vi.advanceTimersByTimeAsync(50);
    const scroller = doc.querySelector('infinite-scroller')!;
    const modelResp = doc.createElement('model-response');
    const content = doc.createElement('message-content');
    const img = doc.createElement('img');
    img.setAttribute('src', 'blob:https://gemini.google.com/image-only');
    img.setAttribute('data-filename', 'green.png');
    markImageLoaded(img);
    content.appendChild(img);
    modelResp.appendChild(content);
    scroller.appendChild(modelResp);
    doc.querySelector('.stop-button')?.remove();
    const actions = doc.createElement('message-actions');
    const copyBtn = doc.createElement('button');
    copyBtn.setAttribute('aria-label', 'Copy response');
    actions.appendChild(copyBtn);
    modelResp.appendChild(actions);

    await vi.advanceTimersByTimeAsync(2700);
    const finalText = await promise;
    expect(finalText).toBe('');
    expect(onDelta).not.toHaveBeenCalledWith(expect.stringContaining('x'));
    expect(onAttachments).toHaveBeenCalledTimes(1);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ filename: 'green.png', mimeType: 'image/png', size: png.length });
  });

  it('does not let a hanging attachment fetch block task completion', async () => {
    const fetchImpl = () => new Promise<never>(() => undefined);
    const doc = new DOMParser().parseFromString(
      `<main>
        <infinite-scroller></infinite-scroller>
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
          <button class="send-button" aria-label="Send message">Send</button>
          <button class="stop-button" aria-label="Stop response">Stop</button>
        </input-area-v2>
      </main>`,
      'text/html'
    );
    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/app');
    const onAttachments = vi.fn();
    const onAttachmentError = vi.fn();
    const promise = adapter.sendAndStream('附件抓取挂起测试', {
      newChat: false,
      onDelta: () => undefined,
      onAttachments,
      onAttachmentError,
      attachmentExtraction: { fetchImpl: fetchImpl as never, clickWaitMs: 0 },
      attachmentTimeoutMs: 100,
      signal: new AbortController().signal,
      completionStableMs: 2500,
      throttleMs: 100,
      humanDelayRange: [10, 10]
    });

    await vi.advanceTimersByTimeAsync(50);
    const scroller = doc.querySelector('infinite-scroller')!;
    const modelResp = doc.createElement('model-response');
    const content = doc.createElement('message-content');
    content.textContent = '文本先返回';
    const img = doc.createElement('img');
    img.setAttribute('src', 'blob:https://gemini.google.com/hanging');
    img.setAttribute('data-filename', 'slow.png');
    markImageLoaded(img);
    content.appendChild(img);
    modelResp.appendChild(content);
    scroller.appendChild(modelResp);
    doc.querySelector('.stop-button')?.remove();
    const actions = doc.createElement('message-actions');
    const copyBtn = doc.createElement('button');
    copyBtn.setAttribute('aria-label', 'Copy response');
    actions.appendChild(copyBtn);
    modelResp.appendChild(actions);

    await vi.advanceTimersByTimeAsync(2700);
    await vi.advanceTimersByTimeAsync(200);
    expect(await promise).toBe('文本先返回');
    expect(onAttachments).toHaveBeenCalledWith([]);
    expect(onAttachmentError).toHaveBeenCalledTimes(1);
    expect(String(onAttachmentError.mock.calls[0]?.[0])).toContain('附件提取超时');
  });

  it('reports PAGE_UNRESPONSIVE when Gemini ignores a submitted prompt', async () => {
    const doc = new DOMParser().parseFromString(
      `<main>
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
          <button class="send-button" aria-label="Send message">Send</button>
        </input-area-v2>
      </main>`,
      'text/html'
    );
    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/app');
    const promise = adapter.sendAndStream('页面无响应测试', {
      newChat: false,
      onDelta: () => undefined,
      signal: new AbortController().signal,
      throttleMs: 50,
      pageResponseTimeoutMs: 200,
      humanDelayRange: [10, 10]
    });

    await vi.advanceTimersByTimeAsync(50);
    const assertion = expect(promise).rejects.toMatchObject({
      code: 'PAGE_UNRESPONSIVE',
      diagnostics: expect.objectContaining({
        responseStarted: false,
        hasMedia: false,
        lastTextLength: 0
      })
    } satisfies Partial<GeminiAdapterError>);
    await vi.advanceTimersByTimeAsync(400);
    await assertion;
  });

  it('emits attachments extracted from the new assistant response only', async () => {
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    const fetched: string[] = [];
    const fetchImpl = async (url: string) => {
      fetched.push(url);
      const bytes = new Uint8Array(png);
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      return {
        ok: true,
        status: 200,
        headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'image/png' : null) },
        arrayBuffer: async () => buffer.slice(0)
      };
    };

    const doc = new DOMParser().parseFromString(
      `<main>
        <bard-mode-switcher><button>Gemini Pro</button></bard-mode-switcher>
        <infinite-scroller>
          <model-response>
            <message-content><img src="blob:https://gemini.google.com/old" data-filename="old.png"></message-content>
          </model-response>
        </infinite-scroller>
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
          <button class="send-button" aria-label="Send message">Send</button>
          <button class="stop-button" aria-label="Stop response">Stop</button>
        </input-area-v2>
      </main>`,
      'text/html'
    );

    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/app');
    const controller = new AbortController();
    let captured: Array<{ filename: string; mimeType: string; size: number; base64?: string }> = [];
    const onAttachments = vi.fn((items) => {
      captured = items;
    });

    const promise = adapter.sendAndStream('画出新图片', {
      newChat: false,
      onDelta: () => undefined,
      onAttachments,
      attachmentExtraction: { fetchImpl: fetchImpl as never, clickWaitMs: 0 },
      signal: controller.signal,
      completionStableMs: 2500,
      throttleMs: 100,
      humanDelayRange: [10, 10]
    });

    await vi.advanceTimersByTimeAsync(50);
    const scroller = doc.querySelector('infinite-scroller')!;
    const modelResp = doc.createElement('model-response');
    const content = doc.createElement('message-content');
    content.textContent = '新回复';
    const img = doc.createElement('img');
    img.setAttribute('src', 'blob:https://gemini.google.com/new');
    img.setAttribute('data-filename', 'new.png');
    markImageLoaded(img);
    content.appendChild(img);
    modelResp.appendChild(content);
    scroller.appendChild(modelResp);

    doc.querySelector('.stop-button')?.remove();
    const actions = doc.createElement('message-actions');
    const copyBtn = doc.createElement('button');
    copyBtn.setAttribute('aria-label', 'Copy response');
    actions.appendChild(copyBtn);
    modelResp.appendChild(actions);

    await vi.advanceTimersByTimeAsync(2700);
    const finalText = await promise;
    expect(finalText).toBe('新回复');
    expect(onAttachments).toHaveBeenCalledTimes(1);
    expect(fetched).toEqual(['blob:https://gemini.google.com/new']);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      filename: 'new.png',
      mimeType: 'image/png',
      size: png.length
    });
    expect(captured[0]?.base64).toBe(Buffer.from(png).toString('base64'));
  });
});

describe('fixed Gemini page identity', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const id = '0123456789abcdef';
  const base = 'https://gemini.google.com/app';
  const options = () => ({
    newChat: true, route: { id, accountIndex: 0 }, onDelta: vi.fn(),
    signal: new AbortController().signal, humanDelayRange: [20, 20] as [number, number],
    throttleMs: 10, completionStableMs: 30, onConversation: vi.fn(), onAttachments: vi.fn()
  });

  it('submits twice to one document, observes the new ID before completion and avoids new chat', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelector('model-response')!.remove();
    const scroller = doc.querySelector('infinite-scroller')!;
    let url = base;
    const adapter = new GeminiAdapter(doc, () => url);
    const click = vi.fn(() => {
      url = base + '/' + id;
      const turn = doc.createElement('user-query');
      turn.textContent = 'hello';
      const response = doc.createElement('model-response');
      const content = doc.createElement('message-content');
      content.textContent = 'world';
      const canvas = doc.createElement('canvas-panel');
      canvas.setAttribute('data-filename', 'result.txt');
      const text = doc.createElement('textarea');
      text.textContent = 'attachment';
      canvas.append(text);
      response.append(content, canvas, doc.createElement('message-actions'));
      scroller.append(turn, response);
      doc.querySelector('.ql-editor')!.textContent = '';
    });
    doc.querySelector('.send-button')!.addEventListener('click', click);
    for (const target of [null, id]) {
      const opts = options();
      const result = adapter.sendAndStream('hello', { ...opts, route: { id: target, accountIndex: 0 } });
      await vi.advanceTimersByTimeAsync(35);
      expect(opts.onConversation).toHaveBeenCalledWith(id);
      await vi.advanceTimersByTimeAsync(100);
      expect(await result).toBe('world');
      expect(opts.onAttachments).toHaveBeenCalledWith([
        expect.objectContaining({ filename: 'result.txt', kind: 'canvas' })
      ]);
    }
    expect(click).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['redirect', 'CONVERSATION_MISMATCH', { stage: 'pre_submit', reason: 'conversation_id_mismatch', urlMatched: false }],
    ['missing history', 'CONVERSATION_HISTORY_MISSING', { stage: 'wait_ready', reason: 'conversation_history_empty', assistantMessageCount: 0 }],
    ['wrong account', 'CONVERSATION_MISMATCH', { stage: 'wait_ready', reason: 'unexpected_url', urlMatched: false }],
    ['draft', 'DRAFT_PRESENT', { stage: 'pre_inject', reason: 'draft_present', hasDraft: true, draftMatches: false }]
  ] as const)('does not click on %s', async (reason, expectedCode, expectedDiag) => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    let url = base + '/' + id;
    if (reason === 'wrong account') url = url.replace('/app', '/u/2/app');
    if (reason === 'missing history') doc.querySelector('model-response')!.remove();
    if (reason === 'draft') doc.querySelector('.ql-editor')!.textContent = 'unfinished';
    const click = vi.fn();
    doc.querySelector('.send-button')!.addEventListener('click', click);
    const result = new GeminiAdapter(doc, () => url).sendAndStream('hello', options());
    const check = expect(result).rejects.toMatchObject({
      code: expectedCode,
      diagnostics: expectedDiag
    });
    if (reason === 'redirect') url = base;
    await vi.advanceTimersByTimeAsync(11000);
    await check;
    expect(click).not.toHaveBeenCalled();
  });

  it.each([
    ['input_missing', 'INPUT_NOT_READY', 'input_missing', (doc: Document) => {
      doc.querySelector('.ql-editor')!.remove();
    }],
    ['input_disabled', 'INPUT_NOT_READY', 'input_disabled', (doc: Document) => {
      doc.querySelector('.ql-editor')!.setAttribute('aria-disabled', 'true');
    }],
    ['input_not_unique', 'INPUT_NOT_READY', 'input_not_unique', (doc: Document) => {
      const clone = doc.querySelector('.ql-editor')!.cloneNode(true);
      doc.querySelector('rich-textarea')!.append(clone);
    }],
    ['stop_button_visible', 'PAGE_BUSY', 'stop_button_visible', (doc: Document) => {
      const stop = doc.createElement('button');
      stop.className = 'stop-button';
      stop.setAttribute('aria-label', 'Stop response');
      stop.textContent = 'Stop';
      doc.body.append(stop);
    }],
    ['visible_error_banner', 'GEMINI_ERROR_BANNER', 'visible_error_banner', (doc: Document) => {
      const banner = doc.createElement('div');
      banner.setAttribute('role', 'alert');
      banner.textContent = 'SECRET_BANNER_VALUE';
      doc.body.append(banner);
    }]
  ] as const)('classifies 10s readiness failure %s with safe diagnostics', async (_name, expectedCode, expectedReason, mutate) => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    mutate(doc);
    const url = base + '/' + id;
    const result = new GeminiAdapter(doc, () => url).sendAndStream('SECRET_PROMPT_VALUE', options());
    const caught = result.then(() => null, (err: unknown) => err as { code?: string; message?: string; diagnostics?: Record<string, unknown> });
    await vi.advanceTimersByTimeAsync(11000);
    const err = await caught;
    expect(err?.code).toBe(expectedCode);
    expect(err?.diagnostics?.reason).toBe(expectedReason);
    const serialized = JSON.stringify(err?.diagnostics ?? {});
    expect(serialized).not.toContain('SECRET_PROMPT_VALUE');
    expect(serialized).not.toContain('SECRET_BANNER_VALUE');
    expect(err?.message ?? '').not.toContain('SECRET_PROMPT_VALUE');
    expect(err?.message ?? '').not.toContain('SECRET_BANNER_VALUE');
  });

  it('redacts prompt, draft, query and hash secrets from mismatch diagnostics', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelector('.ql-editor')!.textContent = 'SECRET_DRAFT_VALUE';
    const url = `${base.replace('/app', '/u/1/app')}/${id}?token=SECRET_Q#SECRET_H`;
    const result = new GeminiAdapter(doc, () => url).sendAndStream('SECRET_PROMPT_VALUE', options());
    const caught = result.then(() => null, (err: unknown) => err as { code?: string; message?: string; diagnostics?: Record<string, unknown> });
    await vi.advanceTimersByTimeAsync(50);
    const err = await caught;
    expect(err?.code).toBe('CONVERSATION_MISMATCH');
    expect(err?.diagnostics).toMatchObject({
      stage: 'wait_ready',
      reason: 'unexpected_url',
      expectedId: id,
      expectedAccountIndex: 0,
      actualOrigin: 'https://gemini.google.com',
      actualPath: `/u/1/app/${id}`,
      hasQuery: true,
      hasHash: true,
      urlMatched: false,
      hasDraft: true,
      draftMatches: false
    });
    const combined = `${err?.message ?? ''}\n${JSON.stringify(err?.diagnostics ?? {})}`;
    for (const secret of ['SECRET_PROMPT_VALUE', 'SECRET_DRAFT_VALUE', 'SECRET_Q', 'SECRET_H', 'token=']) {
      expect(combined).not.toContain(secret);
    }
  });

  it('rejects with INJECT_VERIFY_FAILED when input text mutates before submit', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const url = base + '/' + id;
    const opts = options();
    const result = new GeminiAdapter(doc, () => url).sendAndStream('SECRET_PROMPT_VALUE', {
      ...opts,
      humanDelayRange: [20, 20]
    });
    const caught = result.then(() => null, (err: unknown) => err as { code?: string; message?: string; diagnostics?: Record<string, unknown> });
    await vi.advanceTimersByTimeAsync(5);
    doc.querySelector('.ql-editor')!.textContent = 'SECRET_DRAFT_VALUE';
    await vi.advanceTimersByTimeAsync(50);
    const err = await caught;
    expect(err?.code).toBe('INJECT_VERIFY_FAILED');
    expect(err?.diagnostics).toMatchObject({
      stage: 'pre_submit',
      reason: 'prompt_text_mismatch',
      draftMatches: false
    });
    const combined = `${err?.message ?? ''}\n${JSON.stringify(err?.diagnostics ?? {})}`;
    expect(combined).not.toContain('SECRET_PROMPT_VALUE');
    expect(combined).not.toContain('SECRET_DRAFT_VALUE');
  });

  it('binds a new conversation when user-query includes screen-reader prefix and .query-text-line', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelector('model-response')!.remove();
    const scroller = doc.querySelector('infinite-scroller')!;
    let url = base;
    const prompt = '第一行问题\n第二行问题';
    const adapter = new GeminiAdapter(doc, () => url);
    doc.querySelector('.send-button')!.addEventListener('click', () => {
      url = base + '/' + id;
      const turn = doc.createElement('user-query');
      const queryText = doc.createElement('div');
      queryText.className = 'query-text';
      const srLabel = doc.createElement('h5');
      srLabel.className = 'cdk-visually-hidden screen-reader-user-query-label';
      srLabel.textContent = `你说 ${prompt}`;
      const line1 = doc.createElement('p');
      line1.setAttribute('dir', 'auto');
      line1.className = 'query-text-line ng-star-inserted';
      line1.setAttribute('aria-hidden', 'true');
      const span1 = doc.createElement('span');
      span1.textContent = '第一行问题';
      line1.append(span1);
      const line2 = doc.createElement('p');
      line2.setAttribute('dir', 'auto');
      line2.className = 'query-text-line ng-star-inserted';
      line2.setAttribute('aria-hidden', 'true');
      const span2 = doc.createElement('span');
      span2.textContent = '第二行问题';
      line2.append(span2);
      queryText.append(srLabel, line1, line2);
      turn.append(queryText);

      const response = doc.createElement('model-response');
      const content = doc.createElement('message-content');
      content.textContent = '已收到真实 DOM 问题';
      response.append(content, doc.createElement('message-actions'));
      scroller.append(turn, response);
      doc.querySelector('.ql-editor')!.textContent = '';
    });

    const opts = options();
    const result = adapter.sendAndStream(prompt, { ...opts, route: { id: null, accountIndex: 0 } });
    await vi.advanceTimersByTimeAsync(35);
    expect(opts.onConversation).toHaveBeenCalledWith(id);
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toBe('已收到真实 DOM 问题');
  });

  it('strips visually-hidden screen-reader labels when .query-text-line is absent', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelector('model-response')!.remove();
    const scroller = doc.querySelector('infinite-scroller')!;
    let url = base;
    const prompt = '无行包装的测试问题';
    const adapter = new GeminiAdapter(doc, () => url);
    doc.querySelector('.send-button')!.addEventListener('click', () => {
      url = base + '/' + id;
      const turn = doc.createElement('user-query');
      const queryText = doc.createElement('div');
      queryText.className = 'query-text';
      const srLabel = doc.createElement('h5');
      srLabel.className = 'cdk-visually-hidden screen-reader-user-query-label';
      srLabel.textContent = `你说 ${prompt}`;
      const visible = doc.createElement('span');
      visible.textContent = prompt;
      queryText.append(srLabel, visible);
      turn.append(queryText);

      const response = doc.createElement('model-response');
      const content = doc.createElement('message-content');
      content.textContent = 'fallback ok';
      response.append(content, doc.createElement('message-actions'));
      scroller.append(turn, response);
      doc.querySelector('.ql-editor')!.textContent = '';
    });

    const opts = options();
    const result = adapter.sendAndStream(prompt, { ...opts, route: { id: null, accountIndex: 0 } });
    await vi.advanceTimersByTimeAsync(35);
    expect(opts.onConversation).toHaveBeenCalledWith(id);
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toBe('fallback ok');
  });

  it('rejects a new conversation when extracted .query-text-line does not match the prompt', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelector('model-response')!.remove();
    const scroller = doc.querySelector('infinite-scroller')!;
    let url = base;
    const adapter = new GeminiAdapter(doc, () => url);
    doc.querySelector('.send-button')!.addEventListener('click', () => {
      url = base + '/' + id;
      const turn = doc.createElement('user-query');
      const queryText = doc.createElement('div');
      queryText.className = 'query-text';
      const srLabel = doc.createElement('h5');
      srLabel.className = 'cdk-visually-hidden screen-reader-user-query-label';
      srLabel.textContent = '你说 别人的问题';
      const line = doc.createElement('p');
      line.setAttribute('dir', 'auto');
      line.className = 'query-text-line ng-star-inserted';
      line.setAttribute('aria-hidden', 'true');
      const span = doc.createElement('span');
      span.textContent = '别人的问题';
      line.append(span);
      queryText.append(srLabel, line);
      turn.append(queryText);
      scroller.append(turn);
      doc.querySelector('.ql-editor')!.textContent = '';
    });

    const opts = options();
    const result = adapter.sendAndStream('我发送的问题', { ...opts, route: { id: null, accountIndex: 0 } });
    const check = expect(result).rejects.toMatchObject({
      code: 'POST_SUBMIT_VERIFY_FAILED',
      diagnostics: { stage: 'post_submit', reason: 'user_query_mismatch', userQueryCount: 1, promptMatches: false }
    });
    await vi.advanceTimersByTimeAsync(100);
    await check;
    expect(opts.onConversation).not.toHaveBeenCalled();
  });

  it('extends conversation_id wait past 20s when fresh route is visibly alive and binds once URL transitions', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelector('model-response')!.remove();
    const scroller = doc.querySelector('infinite-scroller')!;
    let url = base;
    const prompt = '延迟绑定对话 ID 测试';
    const adapter = new GeminiAdapter(doc, () => url);
    doc.querySelector('.send-button')!.addEventListener('click', () => {
      const turn = doc.createElement('user-query');
      const queryText = doc.createElement('div');
      queryText.className = 'query-text';
      const line = doc.createElement('p');
      line.className = 'query-text-line';
      line.textContent = prompt;
      queryText.append(line);
      turn.append(queryText);
      scroller.append(turn);

      const stopBtn = doc.createElement('button');
      stopBtn.className = 'stop-button';
      stopBtn.setAttribute('aria-label', 'Stop response');
      stopBtn.textContent = 'Stop';
      doc.querySelector('input-area-v2')!.append(stopBtn);
      doc.querySelector('.ql-editor')!.textContent = '';
    });

    const opts = options();
    const result = adapter.sendAndStream(prompt, {
      ...opts,
      throttleMs: 500,
      taskTimeoutMs: 60_000,
      route: { id: null, accountIndex: 0 }
    });

    await vi.advanceTimersByTimeAsync(25_000);
    expect(opts.onConversation).not.toHaveBeenCalled();

    url = base + '/' + id;
    await vi.advanceTimersByTimeAsync(600);
    expect(opts.onConversation).toHaveBeenCalledWith(id);

    const response = doc.createElement('model-response');
    const content = doc.createElement('message-content');
    content.textContent = 'delayed id ok';
    response.append(content, doc.createElement('message-actions'));
    scroller.append(response);
    doc.querySelector('.stop-button')?.remove();

    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toBe('delayed id ok');
  });

  it('keeps 20s conversation_id_timeout when fresh route shows neither stop button nor user-query', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelector('model-response')!.remove();
    const adapter = new GeminiAdapter(doc, () => base);
    doc.querySelector('.send-button')!.addEventListener('click', () => {
      doc.querySelector('.ql-editor')!.textContent = '';
    });

    const opts = options();
    const result = adapter.sendAndStream('无响应新对话测试', {
      ...opts,
      throttleMs: 500,
      taskTimeoutMs: 60_000,
      route: { id: null, accountIndex: 0 }
    });

    const check = expect(result).rejects.toMatchObject({
      code: 'POST_SUBMIT_VERIFY_FAILED',
      diagnostics: expect.objectContaining({
        stage: 'post_submit',
        reason: 'conversation_id_timeout',
        hasStopButton: false,
        userQueryCount: 0,
        conversationIdTimeoutMs: 20_000,
        conversationIdExtended: false
      })
    });
    await vi.advanceTimersByTimeAsync(21_000);
    await check;
    expect(opts.onConversation).not.toHaveBeenCalled();
  });

  it('enforces bounded extended cap from taskTimeoutMs when URL never transitions on an alive fresh route', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelector('model-response')!.remove();
    const scroller = doc.querySelector('infinite-scroller')!;
    const prompt = '持续运行但无 URL 切换测试';
    const adapter = new GeminiAdapter(doc, () => base);
    doc.querySelector('.send-button')!.addEventListener('click', () => {
      const turn = doc.createElement('user-query');
      const queryText = doc.createElement('div');
      queryText.className = 'query-text';
      const line = doc.createElement('p');
      line.className = 'query-text-line';
      line.textContent = prompt;
      queryText.append(line);
      turn.append(queryText);
      scroller.append(turn);

      const stopBtn = doc.createElement('button');
      stopBtn.className = 'stop-button';
      stopBtn.setAttribute('aria-label', 'Stop response');
      stopBtn.textContent = 'Stop';
      doc.querySelector('input-area-v2')!.append(stopBtn);
      doc.querySelector('.ql-editor')!.textContent = '';
    });

    let settled = false;
    const opts = options();
    const result = adapter.sendAndStream(prompt, {
      ...opts,
      throttleMs: 500,
      taskTimeoutMs: 60_000,
      route: { id: null, accountIndex: 0 }
    });
    result.then(() => { settled = true; }, () => { settled = true; });

    await vi.advanceTimersByTimeAsync(49_000);
    expect(settled).toBe(false);

    const check = expect(result).rejects.toMatchObject({
      code: 'POST_SUBMIT_VERIFY_FAILED',
      diagnostics: expect.objectContaining({
        stage: 'post_submit',
        reason: 'conversation_id_timeout',
        hasStopButton: true,
        userQueryCount: 1,
        conversationIdTimeoutMs: 50_000,
        conversationIdExtended: true
      })
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await check;
    expect(opts.onConversation).not.toHaveBeenCalled();
  });

  it('caps extended conversation_id wait at 60s hard ceiling for longer tasks', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelector('model-response')!.remove();
    const scroller = doc.querySelector('infinite-scroller')!;
    const prompt = '长超时上限测试';
    const adapter = new GeminiAdapter(doc, () => base);
    doc.querySelector('.send-button')!.addEventListener('click', () => {
      const turn = doc.createElement('user-query');
      const queryText = doc.createElement('div');
      queryText.className = 'query-text';
      const line = doc.createElement('p');
      line.className = 'query-text-line';
      line.textContent = prompt;
      queryText.append(line);
      turn.append(queryText);
      scroller.append(turn);
      doc.querySelector('.ql-editor')!.textContent = '';
    });

    let settled = false;
    const result = adapter.sendAndStream(prompt, {
      ...options(),
      throttleMs: 500,
      taskTimeoutMs: 120_000,
      route: { id: null, accountIndex: 0 }
    });
    result.then(() => { settled = true; }, () => { settled = true; });

    await vi.advanceTimersByTimeAsync(59_000);
    expect(settled).toBe(false);

    const check = expect(result).rejects.toMatchObject({
      code: 'POST_SUBMIT_VERIFY_FAILED',
      diagnostics: expect.objectContaining({
        stage: 'post_submit',
        reason: 'conversation_id_timeout',
        userQueryCount: 1,
        conversationIdTimeoutMs: 60_000,
        conversationIdExtended: true
      })
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await check;
  });
});

describe('model selection in a verified conversation', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const id = '0123456789abcdef';

  it.each(['success', 'reverse', 'redirect', 'missing', 'unchanged', 'ambiguous'])('handles %s without retries', async scenario => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const button = doc.querySelector('bard-mode-switcher button')!;
    const success = scenario === 'success' || scenario === 'reverse';
    button.textContent = scenario === 'reverse' ? 'Neon' : '氦';
    const menu = doc.createElement('div');
    menu.id = 'model-list';
    const option = doc.createElement('button');
    option.setAttribute('role', 'menuitemradio');
    option.textContent = scenario === 'reverse' ? '氦' : 'Neon';
    button.addEventListener('click', () => {
      if (scenario === 'missing') return;
      button.setAttribute('aria-controls', menu.id);
      menu.append(option);
      if (scenario === 'ambiguous') menu.append(option.cloneNode(true));
      doc.body.append(menu);
    });
    let url = 'https://gemini.google.com/app/' + id;
    const select = vi.fn(() => {
      if (scenario !== 'unchanged') button.textContent = option.textContent;
      if (scenario === 'redirect') url = 'https://gemini.google.com/app';
      menu.remove();
    });
    option.addEventListener('click', select);
    const click = vi.fn(() => {
      const response = doc.createElement('model-response');
      const image = doc.createElement('img');
      image.src = 'blob:https://gemini.google.com/generated';
      image.dataset.filename = 'result.png';
      markImageLoaded(image);
      response.append(image, doc.createElement('message-actions'));
      doc.querySelector('infinite-scroller')!.append(response);
    });
    doc.querySelector('.send-button')!.addEventListener('click', click);
    const onConversation = vi.fn();
    const onAttachments = vi.fn();
    const result = new GeminiAdapter(doc, () => url).sendAndStream('draw', {
      route: { id, accountIndex: 0, switchModel: scenario === 'reverse' ? 'helium' : 'neon' }, newChat: false, signal: new AbortController().signal,
      onConversation, onAttachments, onDelta: vi.fn(), humanDelayRange: [10, 10], throttleMs: 20,
      completionStableMs: 80, attachmentExtraction: {
        clickWaitMs: 0, fetchImpl: async () => ({
          ok: true, headers: { get: key => key === 'content-type' ? 'image/png' : null },
          arrayBuffer: async () => new Uint8Array([137,80,78,71,13,10,26,10]).buffer
        })
      }
    });
    const check = success ? expect(result).resolves.toBe('') :
      expect(result).rejects.toMatchObject({ code: scenario === 'redirect' ? 'CONVERSATION_NAVIGATION_FAILED' :
        scenario === 'unchanged' ? 'MODEL_SWITCH_FAILED' : 'MODEL_SWITCH_UNSUPPORTED' });
    await vi.advanceTimersByTimeAsync(4000);
    await check;
    expect(click).toHaveBeenCalledTimes(success ? 1 : 0);
    expect(select.mock.calls.length).toBeLessThanOrEqual(1);
    if (success) {
      expect(select).toHaveBeenCalledTimes(1);
      expect(onConversation).toHaveBeenCalledWith(id);
      expect(onAttachments).toHaveBeenCalledWith([expect.objectContaining({ filename: 'result.png' })]);
    }
  });

  it.each([
    { name: 'Neon -> 氦', initial: 'Neon', target: 'helium' as const, expectedBtn: '氦' },
    { name: '氦 -> Neon', initial: '氦', target: 'neon' as const, expectedBtn: 'Neon' }
  ])('switches real gem-menu-item options bidirectionally ($name)', async ({ initial, target, expectedBtn }) => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const button = doc.querySelector('bard-mode-switcher button') as HTMLElement;
    button.textContent = initial;
    button.setAttribute('aria-label', `打开模式选择器，当前模式为“${initial}”`);

    const makeMenuItem = (labelText: string, sublabelText: string, opts?: { selected?: boolean; badge?: string }) => {
      const item = doc.createElement('gem-menu-item');
      item.setAttribute('role', 'menuitemradio');
      const content = doc.createElement('gem-menu-item-content');
      content.className = opts?.selected
        ? 'selected checkmark-only ng-star-inserted'
        : 'ng-star-inserted';
      const labelContainer = doc.createElement('div');
      labelContainer.className = 'label-container';
      const label = doc.createElement('span');
      label.className = 'label';
      label.textContent = ` ${labelText} `;
      const sublabel = doc.createElement('div');
      sublabel.className = 'sublabel ng-star-inserted';
      sublabel.textContent = sublabelText;
      labelContainer.append(label, sublabel);
      content.append(labelContainer);
      if (opts?.badge) {
        const trailing = doc.createElement('div');
        trailing.className = 'trailing-container';
        const badge = doc.createElement('div');
        badge.className = 'badge trailing-badge';
        badge.textContent = opts.badge;
        trailing.append(badge);
        content.append(trailing);
      }
      item.append(content);
      return item;
    };

    const menu = doc.createElement('div');
    menu.id = 'cdk-overlay-model-menu';
    const autoItem = makeMenuItem('自动', '根据需求调整回答');
    const heliumItem = makeMenuItem('日常帮助', '氦', { selected: initial === '氦', badge: '新' });
    const neonItem = makeMenuItem('更深入的分析', 'Neon', { selected: initial === 'Neon' });
    const carbonItem = makeMenuItem('代码和复杂工作', 'Carbon');
    menu.append(autoItem, heliumItem, neonItem, carbonItem);

    const onSelect = vi.fn((chosen: string) => {
      button.textContent = chosen;
      button.setAttribute('aria-label', `打开模式选择器，当前模式为“${chosen}”`);
      menu.remove();
    });
    autoItem.addEventListener('click', () => onSelect('自动'));
    heliumItem.addEventListener('click', () => onSelect('氦'));
    neonItem.addEventListener('click', () => onSelect('Neon'));
    carbonItem.addEventListener('click', () => onSelect('Carbon'));

    button.addEventListener('click', () => {
      button.setAttribute('aria-controls', menu.id);
      doc.body.append(menu);
    });

    const url = 'https://gemini.google.com/app/' + id;
    const sendClick = vi.fn(() => {
      const response = doc.createElement('model-response');
      const content = doc.createElement('message-content');
      content.textContent = `reply from ${button.textContent}`;
      response.append(content, doc.createElement('message-actions'));
      doc.querySelector('infinite-scroller')!.append(response);
    });
    doc.querySelector('.send-button')!.addEventListener('click', sendClick);

    const onConversation = vi.fn();
    const result = new GeminiAdapter(doc, () => url).sendAndStream('test switch', {
      route: { id, accountIndex: 0, switchModel: target },
      newChat: false,
      signal: new AbortController().signal,
      onConversation,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toBe(`reply from ${expectedBtn}`);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(expectedBtn);
    expect(sendClick).toHaveBeenCalledTimes(1);
    expect(onConversation).toHaveBeenCalledWith(id);
  });

  it.each(['only-other-models', 'ambiguous-sublabel'])('rejects %s in real gem-menu-item DOM without sending', async scenario => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const button = doc.querySelector('bard-mode-switcher button') as HTMLElement;
    button.textContent = '自动';
    button.setAttribute('aria-label', '打开模式选择器，当前模式为“自动”');

    const makeMenuItem = (labelText: string, sublabelText: string) => {
      const item = doc.createElement('gem-menu-item');
      item.setAttribute('role', 'menuitemradio');
      const content = doc.createElement('gem-menu-item-content');
      const labelContainer = doc.createElement('div');
      labelContainer.className = 'label-container';
      const label = doc.createElement('span');
      label.className = 'label';
      label.textContent = ` ${labelText} `;
      const sublabel = doc.createElement('div');
      sublabel.className = 'sublabel ng-star-inserted';
      sublabel.textContent = sublabelText;
      labelContainer.append(label, sublabel);
      content.append(labelContainer);
      item.append(content);
      return item;
    };

    const menu = doc.createElement('div');
    menu.id = 'cdk-overlay-model-menu';
    menu.append(
      makeMenuItem('自动', '根据需求调整回答'),
      makeMenuItem('代码和复杂工作', 'Carbon')
    );
    if (scenario === 'ambiguous-sublabel') {
      menu.append(
        makeMenuItem('更深入的分析', 'Neon'),
        makeMenuItem('实验版分析', 'Neon')
      );
    }

    button.addEventListener('click', () => {
      button.setAttribute('aria-controls', menu.id);
      doc.body.append(menu);
    });

    const sendClick = vi.fn();
    doc.querySelector('.send-button')!.addEventListener('click', sendClick);

    const url = 'https://gemini.google.com/app/' + id;
    const result = new GeminiAdapter(doc, () => url).sendAndStream('test reject', {
      route: { id, accountIndex: 0, switchModel: 'neon' },
      newChat: false,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });

    const check = expect(result).rejects.toMatchObject({ code: 'MODEL_SWITCH_UNSUPPORTED' });
    await vi.advanceTimersByTimeAsync(4000);
    await check;
    expect(sendClick).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'GeminiNeon -> 氦', initialText: 'GeminiNeon', initialAria: 'Gemini Neon', target: 'helium' as const, expectedText: 'Gemini氦', expectedAria: 'Gemini 氦' },
    { name: 'Gemini氦 -> Neon', initialText: 'Gemini氦', initialAria: 'Gemini 氦', target: 'neon' as const, expectedText: 'GeminiNeon', expectedAria: 'Gemini Neon' }
  ])('switches narrow popup button with unlinked gem-menu ($name)', async ({ initialText, initialAria, target, expectedText, expectedAria }) => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const button = doc.querySelector('bard-mode-switcher button') as HTMLElement;
    button.textContent = initialText;
    button.setAttribute('aria-label', `打开模式选择器，当前模式为“${initialAria}”`);
    button.removeAttribute('aria-controls');
    button.removeAttribute('aria-owns');
    button.removeAttribute('aria-expanded');

    const makeMenuItem = (labelText: string, sublabelText: string, selected = false) => {
      const item = doc.createElement('gem-menu-item');
      item.setAttribute('role', 'menuitemradio');
      const content = doc.createElement('gem-menu-item-content');
      content.className = selected ? 'selected checkmark-only ng-star-inserted' : 'ng-star-inserted';
      const labelContainer = doc.createElement('div');
      labelContainer.className = 'label-container';
      const label = doc.createElement('span');
      label.className = 'label';
      label.textContent = ` ${labelText} `;
      const sublabel = doc.createElement('div');
      sublabel.className = 'sublabel ng-star-inserted';
      sublabel.textContent = sublabelText;
      labelContainer.append(label, sublabel);
      content.append(labelContainer);
      item.append(content);
      return item;
    };

    const menu = doc.createElement('gem-menu');
    menu.setAttribute('role', 'menu');
    menu.id = 'ng-menu-a20896-23';
    const autoItem = makeMenuItem('自动', '根据需求调整回答');
    const heliumItem = makeMenuItem('日常帮助', '氦', initialText === 'Gemini氦');
    const neonItem = makeMenuItem('更深入的分析', 'Neon', initialText === 'GeminiNeon');
    const carbonItem = makeMenuItem('代码和复杂工作', 'Carbon');
    menu.append(autoItem, heliumItem, neonItem, carbonItem);

    const onSelect = vi.fn((text: string, aria: string) => {
      button.textContent = text;
      button.setAttribute('aria-label', `打开模式选择器，当前模式为“${aria}”`);
      menu.remove();
    });
    heliumItem.addEventListener('click', () => onSelect('Gemini氦', 'Gemini 氦'));
    neonItem.addEventListener('click', () => onSelect('GeminiNeon', 'Gemini Neon'));

    button.addEventListener('click', () => {
      doc.body.append(menu);
    });

    const url = 'https://gemini.google.com/app/' + id;
    const sendClick = vi.fn(() => {
      const response = doc.createElement('model-response');
      const content = doc.createElement('message-content');
      content.textContent = `popup reply ${button.textContent}`;
      response.append(content, doc.createElement('message-actions'));
      doc.querySelector('infinite-scroller')!.append(response);
    });
    doc.querySelector('.send-button')!.addEventListener('click', sendClick);

    const result = new GeminiAdapter(doc, () => url).sendAndStream('narrow popup test', {
      route: { id, accountIndex: 0, switchModel: target },
      newChat: false,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toBe(`popup reply ${expectedText}`);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(expectedText, expectedAria);
    expect(sendClick).toHaveBeenCalledTimes(1);
  });

  it('rejects narrow popup when two visible unlinked menus exist', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const button = doc.querySelector('bard-mode-switcher button') as HTMLElement;
    button.textContent = 'GeminiNeon';
    button.setAttribute('aria-label', '打开模式选择器，当前模式为“Gemini Neon”');
    button.removeAttribute('aria-controls');
    button.removeAttribute('aria-owns');
    button.removeAttribute('aria-expanded');

    const buildMenu = (menuId: string) => {
      const menu = doc.createElement('gem-menu');
      menu.setAttribute('role', 'menu');
      menu.id = menuId;
      const item = doc.createElement('gem-menu-item');
      item.setAttribute('role', 'menuitemradio');
      const sublabel = doc.createElement('div');
      sublabel.className = 'sublabel';
      sublabel.textContent = '氦';
      item.append(sublabel);
      menu.append(item);
      return menu;
    };

    button.addEventListener('click', () => {
      doc.body.append(buildMenu('ng-menu-1'), buildMenu('ng-menu-2'));
    });

    const sendClick = vi.fn();
    doc.querySelector('.send-button')!.addEventListener('click', sendClick);

    const url = 'https://gemini.google.com/app/' + id;
    const result = new GeminiAdapter(doc, () => url).sendAndStream('two menus test', {
      route: { id, accountIndex: 0, switchModel: 'helium' },
      newChat: false,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });

    const check = expect(result).rejects.toMatchObject({ code: 'MODEL_SWITCH_UNSUPPORTED' });
    await vi.advanceTimersByTimeAsync(1000);
    await check;
    expect(sendClick).not.toHaveBeenCalled();
  });

  function buildLiveModeFixture(
    doc: Document,
    initialMode: string,
    initialLevel: string,
    opts?: {
      withAriaControls?: boolean;
      withSpans?: boolean;
      withModeMenuDataTestId?: boolean;
      autoCloseOnModeClick?: boolean;
      autoCloseOnLevelClick?: boolean;
      skipSubmenu?: boolean;
      ignoreEscape?: boolean;
      driftLevelBeforeSend?: boolean;
    }
  ) {
    const button = doc.querySelector('bard-mode-switcher button') as HTMLElement;
    button.setAttribute('data-test-id', 'bard-mode-menu-button');
    button.setAttribute('aria-haspopup', 'true');
    button.setAttribute('aria-expanded', 'false');
    button.removeAttribute('aria-controls');
    button.removeAttribute('aria-owns');

    let currentMode = initialMode;
    let currentLevel = initialLevel;
    const renderButton = () => {
      while (button.firstChild) button.removeChild(button.firstChild);
      if (opts?.withSpans !== false) {
        const container = doc.createElement('div');
        container.setAttribute('data-test-id', 'logo-pill-label-container');
        const p = doc.createElement('span');
        p.className = 'gds-body-m picker-primary-text';
        p.textContent = currentMode;
        const s = doc.createElement('span');
        s.className = 'gds-body-m picker-secondary-text';
        s.textContent = currentLevel;
        const icon = doc.createElement('gem-icon');
        icon.setAttribute('fonticonname', 'keyboard_arrow_down');
        container.append(p, s, icon);
        button.append(container);
      } else {
        button.textContent = `${currentMode}${currentLevel}`;
      }
      button.setAttribute(
        'aria-label',
        `打开模式选择器，当前模式为“${currentMode} ${currentLevel}”`
      );
    };
    renderButton();

    const makeRadioItem = (labelText: string, sublabelText: string, selected = false, disabled = false) => {
      const item = doc.createElement('gem-menu-item');
      item.setAttribute('role', 'menuitemradio');
      if (disabled) item.setAttribute('aria-disabled', 'true');
      const content = doc.createElement('gem-menu-item-content');
      content.className = selected ? 'selected checkmark-only' : '';
      const labelContainer = doc.createElement('div');
      labelContainer.className = 'label-container';
      const label = doc.createElement('span');
      label.className = 'label';
      label.textContent = labelText;
      const sublabel = doc.createElement('div');
      sublabel.className = 'sublabel';
      sublabel.textContent = sublabelText;
      labelContainer.append(label, sublabel);
      content.append(labelContainer);
      item.append(content);
      return item;
    };

    const mainMenu = doc.createElement('gem-menu');
    mainMenu.setAttribute('role', 'menu');
    if (opts?.withModeMenuDataTestId !== false) {
      mainMenu.setAttribute('data-test-id', 'gem-mode-menu');
    }
    mainMenu.id = 'ng-menu-main';

    const autoItem = makeRadioItem('自动', '根据需求调整回答', currentMode === '自动');
    const heliumItem = makeRadioItem('日常帮助', '氦', currentMode === '氦');
    const neonItem = makeRadioItem('更深入的分析', 'Neon', currentMode === 'Neon');
    const carbonItem = makeRadioItem('代码和复杂工作', 'Carbon', false, true);
    const divider = doc.createElement('mat-divider');
    divider.setAttribute('role', 'separator');
    const thinkingTrigger = doc.createElement('gem-menu-item');
    thinkingTrigger.setAttribute('value', 'thinking_level');
    thinkingTrigger.setAttribute('role', 'menuitem');
    thinkingTrigger.setAttribute('aria-haspopup', 'true');
    thinkingTrigger.setAttribute('aria-expanded', 'false');
    thinkingTrigger.textContent = '思考等级';

    const submenu = doc.createElement('gem-menu');
    submenu.setAttribute('role', 'menu');
    submenu.id = 'ng-menu-thinking';
    const lowItem = makeRadioItem('低', '快速、高效', currentLevel === '低');
    const medItem = makeRadioItem('中', '深度适中', currentLevel === '中');
    const highItem = makeRadioItem('高', '超级详尽', currentLevel === '高');
    submenu.append(lowItem, medItem, highItem);

    mainMenu.append(autoItem, heliumItem, neonItem, carbonItem, divider, thinkingTrigger);

    const closeAllMenus = () => {
      submenu.remove();
      mainMenu.remove();
      button.setAttribute('aria-expanded', 'false');
      thinkingTrigger.setAttribute('aria-expanded', 'false');
    };

    const modeClicks = vi.fn();
    const triggerClicks = vi.fn();
    const levelClicks = vi.fn();
    const buttonClicks = vi.fn();
    const escapeEvents = vi.fn();

    doc.addEventListener('keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Escape') {
        escapeEvents();
        if (!opts?.ignoreEscape) closeAllMenus();
      }
    });
    mainMenu.addEventListener('keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Escape') {
        escapeEvents();
        if (!opts?.ignoreEscape) closeAllMenus();
      }
    });

    heliumItem.addEventListener('click', () => {
      modeClicks('氦');
      currentMode = '氦';
      renderButton();
      if (opts?.autoCloseOnModeClick !== false) closeAllMenus();
    });
    neonItem.addEventListener('click', () => {
      modeClicks('Neon');
      currentMode = 'Neon';
      renderButton();
      if (opts?.autoCloseOnModeClick !== false) closeAllMenus();
    });
    thinkingTrigger.addEventListener('click', () => {
      triggerClicks();
      if (opts?.skipSubmenu) return;
      thinkingTrigger.setAttribute('aria-expanded', 'true');
      thinkingTrigger.setAttribute('aria-controls', submenu.id);
      mainMenu.append(submenu);
    });
    for (const [el, lvl] of [[lowItem, '低'], [medItem, '中'], [highItem, '高']] as const) {
      el.addEventListener('click', () => {
        levelClicks(lvl);
        currentLevel = lvl;
        renderButton();
        if (opts?.autoCloseOnLevelClick !== false) closeAllMenus();
      });
    }
    button.addEventListener('click', () => {
      buttonClicks();
      button.setAttribute('aria-expanded', 'true');
      if (opts?.withAriaControls !== false) {
        button.setAttribute('aria-controls', mainMenu.id);
      }
      doc.body.append(mainMenu);
    });

    return {
      button,
      mainMenu,
      submenu,
      modeClicks,
      triggerClicks,
      levelClicks,
      buttonClicks,
      escapeEvents,
      setState: (m: string, l: string) => {
        currentMode = m;
        currentLevel = l;
        renderButton();
      }
    };
  }

  it('parses live 氦 高 button spans and combined text with 0 clicks when already matched', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelectorAll('user-query, model-response').forEach(n => n.remove());
    const fx = buildLiveModeFixture(doc, '氦', '高');
    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/app');
    expect(adapter.detectModelLabel()).toBe('氦 高');

    const sendClick = vi.fn(() => {
      const response = doc.createElement('model-response');
      const content = doc.createElement('message-content');
      content.textContent = 'ok';
      response.append(content, doc.createElement('message-actions'));
      doc.querySelector('infinite-scroller')!.append(response);
    });
    doc.querySelector('.send-button')!.addEventListener('click', sendClick);

    const url = 'https://gemini.google.com/app';
    let currentUrl = url;
    const result = new GeminiAdapter(doc, () => currentUrl).sendAndStream('hi', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    // Advance into post-submit URL binding
    const origClick = sendClick.getMockImplementation()!;
    sendClick.mockImplementation(() => {
      const uq = doc.createElement('user-query');
      const qt = doc.createElement('div');
      qt.className = 'query-text';
      qt.textContent = 'hi';
      uq.append(qt);
      doc.querySelector('infinite-scroller')!.append(uq);
      currentUrl = `https://gemini.google.com/app/${id}`;
      origClick();
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toBe('ok');
    expect(fx.buttonClicks).not.toHaveBeenCalled();
    expect(fx.modeClicks).not.toHaveBeenCalled();
    expect(fx.triggerClicks).not.toHaveBeenCalled();
    expect(fx.levelClicks).not.toHaveBeenCalled();

    // Combined text fallback ("氦高") without spans also matches helium + high with 0 clicks
    const doc2 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc2.querySelectorAll('user-query, model-response').forEach(n => n.remove());
    const fx2 = buildLiveModeFixture(doc2, '氦', '高', { withSpans: false });
    const adapter2 = new GeminiAdapter(doc2, () => 'https://gemini.google.com/app');
    expect(adapter2.detectModelLabel()).toBe('氦高');
    let currentUrl2 = 'https://gemini.google.com/app';
    doc2.querySelector('.send-button')!.addEventListener('click', () => {
      const uq = doc2.createElement('user-query');
      uq.textContent = 'hello';
      const response = doc2.createElement('model-response');
      const content = doc2.createElement('message-content');
      content.textContent = 'ok2';
      response.append(content, doc2.createElement('message-actions'));
      doc2.querySelector('infinite-scroller')!.append(uq, response);
      currentUrl2 = `https://gemini.google.com/app/${id}`;
    });
    const res2 = new GeminiAdapter(doc2, () => currentUrl2).sendAndStream('hello', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await res2).toBe('ok2');
    expect(fx2.buttonClicks).not.toHaveBeenCalled();
  });

  it('performs 1-step thinking_level switch (氦 中 -> helium+high) and 2-step switch (Neon 低 -> helium+high) on new_chat', async () => {
    // 1-step: primary already helium, only thinking_level changes
    const doc1 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc1.querySelectorAll('user-query, model-response').forEach(n => n.remove());
    const fx1 = buildLiveModeFixture(doc1, '氦', '中', { withAriaControls: false });
    let url1 = 'https://gemini.google.com/app';
    doc1.querySelector('.send-button')!.addEventListener('click', () => {
      const uq = doc1.createElement('user-query');
      uq.textContent = 'one-step';
      const response = doc1.createElement('model-response');
      const content = doc1.createElement('message-content');
      content.textContent = 'one-step-done';
      response.append(content, doc1.createElement('message-actions'));
      doc1.querySelector('infinite-scroller')!.append(uq, response);
      url1 = `https://gemini.google.com/app/${id}`;
    });
    const res1 = new GeminiAdapter(doc1, () => url1).sendAndStream('one-step', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(1500);
    expect(await res1).toBe('one-step-done');
    expect(fx1.modeClicks).not.toHaveBeenCalled();
    expect(fx1.triggerClicks).toHaveBeenCalledTimes(1);
    expect(fx1.levelClicks).toHaveBeenCalledWith('高');

    // 2-step: Neon 低 -> helium + high (mode menu closes after mode click, re-opens for thinking level)
    const doc2 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc2.querySelectorAll('user-query, model-response').forEach(n => n.remove());
    const fx2 = buildLiveModeFixture(doc2, 'Neon', '低', { autoCloseOnModeClick: true });
    let url2 = 'https://gemini.google.com/app';
    doc2.querySelector('.send-button')!.addEventListener('click', () => {
      const uq = doc2.createElement('user-query');
      uq.textContent = 'two-step';
      const response = doc2.createElement('model-response');
      const content = doc2.createElement('message-content');
      content.textContent = 'two-step-done';
      response.append(content, doc2.createElement('message-actions'));
      doc2.querySelector('infinite-scroller')!.append(uq, response);
      url2 = `https://gemini.google.com/app/${id}`;
    });
    const res2 = new GeminiAdapter(doc2, () => url2).sendAndStream('two-step', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(await res2).toBe('two-step-done');
    expect(fx2.modeClicks).toHaveBeenCalledWith('氦');
    expect(fx2.triggerClicks).toHaveBeenCalledTimes(1);
    expect(fx2.levelClicks).toHaveBeenCalledWith('高');
  });

  it('does not treat nested thinking_level submenu as ambiguous and cleans up with Escape on failure or unclosed menu', async () => {
    // Unlinked main menu with detached overlay thinking_level submenu visible simultaneously
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const fx = buildLiveModeFixture(doc, 'Neon', '低', {
      withAriaControls: false,
      withModeMenuDataTestId: false,
      skipSubmenu: true
    });
    const detachedSub = doc.createElement('gem-menu');
    detachedSub.setAttribute('role', 'menu');
    detachedSub.id = 'detached-thinking-sub';
    for (const lbl of ['低', '中', '高']) {
      const item = doc.createElement('gem-menu-item');
      item.setAttribute('role', 'menuitemradio');
      const span = doc.createElement('span');
      span.className = 'label';
      span.textContent = lbl;
      item.append(span);
      detachedSub.append(item);
    }
    doc.body.append(detachedSub);
    doc.addEventListener('keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Escape') detachedSub.remove();
    });

    const sendClick = vi.fn();
    doc.querySelector('.send-button')!.addEventListener('click', sendClick);
    const result = new GeminiAdapter(doc, () => `https://gemini.google.com/app/${id}`).sendAndStream('nested test', {
      route: { id, accountIndex: 0, switchModel: 'helium' },
      newChat: false,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    // Should succeed switching to helium (detached thinking submenu is excluded)
    const orig = sendClick.getMockImplementation();
    void orig;
    doc.querySelector('.send-button')!.addEventListener('click', () => {
      const response = doc.createElement('model-response');
      const content = doc.createElement('message-content');
      content.textContent = 'nested-ok';
      response.append(content, doc.createElement('message-actions'));
      doc.querySelector('infinite-scroller')!.append(response);
    });
    await vi.advanceTimersByTimeAsync(1500);
    expect(await result).toBe('nested-ok');
    expect(fx.modeClicks).toHaveBeenCalledWith('氦');
    detachedSub.remove();

    // Timeout opening thinking_level submenu triggers Escape cleanup
    const doc2 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const fx2 = buildLiveModeFixture(doc2, '氦', '低', { skipSubmenu: true });
    const sendClick2 = vi.fn();
    doc2.querySelector('.send-button')!.addEventListener('click', sendClick2);
    const res2 = new GeminiAdapter(doc2, () => `https://gemini.google.com/app/${id}`).sendAndStream('esc test', {
      route: { id, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: false,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    const check2 = expect(res2).rejects.toMatchObject({
      code: 'MODEL_SWITCH_UNSUPPORTED',
      diagnostics: expect.objectContaining({ reason: 'thinking_level_menu_timeout' })
    });
    await vi.advanceTimersByTimeAsync(4000);
    await check2;
    expect(fx2.escapeEvents).toHaveBeenCalled();
    expect(fx2.button.getAttribute('aria-expanded')).toBe('false');
    expect(sendClick2).not.toHaveBeenCalled();

    // Menu refuses to close after switching -> MODEL_SWITCH_FAILED / menu_close_timeout
    const doc3 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const fx3 = buildLiveModeFixture(doc3, '氦', '低', {
      autoCloseOnLevelClick: false,
      ignoreEscape: true
    });
    const sendClick3 = vi.fn();
    doc3.querySelector('.send-button')!.addEventListener('click', sendClick3);
    const res3 = new GeminiAdapter(doc3, () => `https://gemini.google.com/app/${id}`).sendAndStream('stuck menu', {
      route: { id, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: false,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    const check3 = expect(res3).rejects.toMatchObject({
      code: 'MODEL_SWITCH_FAILED',
      diagnostics: expect.objectContaining({ reason: 'menu_close_timeout' })
    });
    await vi.advanceTimersByTimeAsync(2000);
    await check3;
    expect(fx3.escapeEvents).toHaveBeenCalled();
    expect(sendClick3).not.toHaveBeenCalled();
  });

  it('re-checks both mode and thinkingLevel pre-submit and rejects drift without sending', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelectorAll('user-query, model-response').forEach(n => n.remove());
    const fx = buildLiveModeFixture(doc, '氦', '低');
    const sendClick = vi.fn();
    doc.querySelector('.send-button')!.addEventListener('click', sendClick);

    const res = new GeminiAdapter(doc, () => 'https://gemini.google.com/app').sendAndStream('drift test', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [200, 200],
      throttleMs: 20,
      completionStableMs: 80
    });
    // Let switch complete (including 600ms hover-wait before click fallback), then drift thinking level before submit click
    await vi.advanceTimersByTimeAsync(1000);
    fx.setState('氦', '低');
    const check = expect(res).rejects.toMatchObject({
      code: 'MODEL_SWITCH_FAILED',
      diagnostics: expect.objectContaining({ reason: 'model_changed_before_submit' })
    });
    await vi.advanceTimersByTimeAsync(1000);
    await check;
    expect(sendClick).not.toHaveBeenCalled();
  });

  it('verifies empty history on new_chat and non-empty history on fixed route during selectModel', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelectorAll('user-query, model-response').forEach(n => n.remove());
    const fx = buildLiveModeFixture(doc, 'Neon', '低');
    // Inject a stray user-query after menu opens on new_chat
    fx.button.addEventListener('click', () => {
      const uq = doc.createElement('user-query');
      uq.textContent = 'stray';
      doc.querySelector('infinite-scroller')!.append(uq);
    });
    const sendClick = vi.fn();
    doc.querySelector('.send-button')!.addEventListener('click', sendClick);
    const res = new GeminiAdapter(doc, () => 'https://gemini.google.com/app').sendAndStream('new chat guard', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    const check = expect(res).rejects.toMatchObject({
      code: 'CONVERSATION_NAVIGATION_FAILED',
      diagnostics: expect.objectContaining({ reason: 'unexpected_user_query' })
    });
    await vi.advanceTimersByTimeAsync(1000);
    await check;
    expect(sendClick).not.toHaveBeenCalled();
  });
});

describe('inject synchronization, Quill normalization, cleanup & safe diagnostics', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const id = '2ea905a6947d9480';
  const url = `https://gemini.google.com/u/0/app/${id}`;

  it('reads Quill <p>, <p><br></p>, NBSP, CRLF and zero-width chars consistently', () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const editor = doc.querySelector('.ql-editor') as HTMLElement;

    // Empty Quill placeholder paragraph and zero-width-only content must read empty
    const emptyP = doc.createElement('p');
    emptyP.append(doc.createElement('br'));
    editor.replaceChildren(emptyP);
    expect(readInputText(editor)).toBe('');

    const zwP = doc.createElement('p');
    zwP.textContent = '\u200b\ufeff';
    editor.replaceChildren(zwP);
    expect(readInputText(editor)).toBe('');

    // Multi-line Quill content with NBSP, blank line, and ZWSP
    const p1 = doc.createElement('p');
    p1.textContent = '第一行\u00a0内容';
    const blank = doc.createElement('p');
    blank.append(doc.createElement('br'));
    const p2 = doc.createElement('p');
    p2.textContent = '第二行\u200b内容';
    editor.replaceChildren(p1, blank, p2);

    expect(readInputText(editor)).toBe('第一行 内容\n\n第二行内容');
    expect(normalizeComparableText(readInputText(editor))).toBe(
      normalizeComparableText('第一行 内容\r\n\r\n第二行内容\r\n')
    );
  });

  it('waits for async send button enablement without cascading to nativeSetter/paste', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const editor = doc.querySelector('.ql-editor') as HTMLElement;
    const sendBtn = doc.querySelector('.send-button') as HTMLButtonElement;
    sendBtn.disabled = true;

    const pasteListener = vi.fn();
    editor.addEventListener('paste', pasteListener);

    const execCommand = vi.fn((cmd: string, _ui?: boolean, value?: string) => {
      if (cmd === 'insertText' && typeof value === 'string') {
        // Simulate Quill inserting <p> with NBSP + ZWSP while Angular enables sendBtn 150ms later
        const p1 = doc.createElement('p');
        p1.textContent = '第一行\u00a0测试';
        const p2 = doc.createElement('p');
        p2.textContent = '第二行\u200b测试';
        editor.replaceChildren(p1, p2);
        setTimeout(() => {
          sendBtn.disabled = false;
        }, 150);
        return true;
      }
      return false;
    });
    Object.defineProperty(doc, 'execCommand', { value: execCommand, configurable: true });

    const onClick = vi.fn(() => {
      const response = doc.createElement('model-response');
      const content = doc.createElement('message-content');
      content.textContent = 'async ok';
      response.append(content, doc.createElement('message-actions'));
      doc.querySelector('infinite-scroller')!.append(response);
      editor.replaceChildren();
    });
    sendBtn.addEventListener('click', onClick);

    const result = new GeminiAdapter(doc, () => url).sendAndStream('第一行 测试\r\n第二行测试', {
      route: { id, accountIndex: 0 },
      newChat: false,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [20, 20],
      throttleMs: 10,
      completionStableMs: 30
    });

    await vi.advanceTimersByTimeAsync(300);
    expect(await result).toBe('async ok');
    expect(execCommand).toHaveBeenCalledTimes(1);
    expect(pasteListener).not.toHaveBeenCalled();
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('clears previous attempt output before paste fallback so text is never duplicated', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const editor = doc.querySelector('.ql-editor') as HTMLElement;
    const sendBtn = doc.querySelector('.send-button') as HTMLButtonElement;
    // Start with disabled button so execCommand/nativeSetter wait and fall through;
    // only paste enables the button and appends to whatever is currently inside editor.
    sendBtn.disabled = true;

    const execCommand = vi.fn((cmd: string, _ui?: boolean, value?: string) => {
      if (cmd === 'insertText' && typeof value === 'string') {
        editor.textContent = value;
        return true;
      }
      if (cmd === 'delete') {
        editor.replaceChildren();
        return true;
      }
      return false;
    });
    Object.defineProperty(doc, 'execCommand', { value: execCommand, configurable: true });

    let lengthAtPaste = -1;
    editor.addEventListener('paste', (evt) => {
      lengthAtPaste = readInputText(editor).length;
      const text = (evt as ClipboardEvent).clipboardData?.getData('text/plain') ?? 'hello paste';
      // Appending intentionally to verify clear ran before paste
      editor.textContent = readInputText(editor) + text;
      sendBtn.disabled = false;
    });

    const promise = injectTextAndVerifyAsync(editor, () => sendBtn, 'hello paste', {
      pollIntervalMs: 10,
      attemptWaitMs: 20,
      finalAttemptWaitMs: 40
    });
    await vi.advanceTimersByTimeAsync(100);
    const res = await promise;

    expect(lengthAtPaste).toBe(0);
    expect(res).toMatchObject({ ok: true, method: 'paste', textMatches: true });
    expect(readInputText(editor)).toBe('hello paste');
  });

  it('clears bridge-injected draft on inject failure and emits sanitized stats diagnostics', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const editor = doc.querySelector('.ql-editor') as HTMLElement;
    const sendBtn = doc.querySelector('.send-button') as HTMLButtonElement;
    sendBtn.disabled = true;

    const secretPrompt = 'SECRET_MULTI\nLINE_PROMPT';
    const adapter = new GeminiAdapter(doc, () => url);
    const first = adapter.sendAndStream(secretPrompt, {
      route: { id, accountIndex: 0 },
      newChat: false,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 10,
      completionStableMs: 30
    });
    const caught = first.then(
      () => null,
      (err: unknown) => err as GeminiAdapterError
    );
    await vi.advanceTimersByTimeAsync(2000);
    const err = await caught;

    expect(err?.code).toBe('INJECT_VERIFY_FAILED');
    expect(err?.diagnostics).toMatchObject({
      stage: 'inject',
      reason: 'inject_verify_failed',
      hasDraft: true,
      draftMatches: true,
      draftCleared: true,
      injectReturnedOk: false,
      injectMethod: 'none',
      sendButtonFound: true,
      sendButtonDisabled: true,
      promptLength: secretPrompt.length,
      inputLength: secretPrompt.length,
      promptLineCount: 2,
      inputLineCount: 2
    });
    expect(JSON.stringify(err?.diagnostics ?? {})).not.toContain('SECRET_MULTI');
    expect(JSON.stringify(err?.diagnostics ?? {})).not.toContain('LINE_PROMPT');
    // Crucial: leftover draft was cleared so next call does NOT deadlock on 409 DRAFT_PRESENT
    expect(readInputText(editor)).toBe('');

    // Re-enable button and send next call on the same adapter/DOM
    sendBtn.disabled = false;
    sendBtn.addEventListener('click', () => {
      const response = doc.createElement('model-response');
      const content = doc.createElement('message-content');
      content.textContent = 'recovered after inject failure';
      response.append(content, doc.createElement('message-actions'));
      doc.querySelector('infinite-scroller')!.append(response);
      editor.replaceChildren();
    });
    const second = adapter.sendAndStream('next prompt', {
      route: { id, accountIndex: 0 },
      newChat: false,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 10,
      completionStableMs: 30
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(await second).toBe('recovered after inject failure');
  });

  it('clears bridge-injected draft on pre_submit mismatch so next request is not deadlocked', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const editor = doc.querySelector('.ql-editor') as HTMLElement;
    const sendBtn = doc.querySelector('.send-button') as HTMLButtonElement;
    const adapter = new GeminiAdapter(doc, () => url);

    const first = adapter.sendAndStream('SECRET_ORIG', {
      route: { id, accountIndex: 0 },
      newChat: false,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [20, 20],
      throttleMs: 10,
      completionStableMs: 30
    });
    const caught = first.then(
      () => null,
      (err: unknown) => err as GeminiAdapterError
    );
    await vi.advanceTimersByTimeAsync(5);
    editor.textContent = 'SECRET_ORIGSECRET_ORIG';
    await vi.advanceTimersByTimeAsync(50);
    const err = await caught;

    expect(err?.code).toBe('INJECT_VERIFY_FAILED');
    expect(err?.diagnostics).toMatchObject({
      stage: 'pre_submit',
      reason: 'prompt_text_mismatch',
      draftMatches: false,
      draftCleared: true,
      injectReturnedOk: true,
      sendButtonFound: true,
      sendButtonDisabled: false,
      diffKind: 'length_diff',
      promptLength: 'SECRET_ORIG'.length,
      inputLength: 'SECRET_ORIGSECRET_ORIG'.length
    });
    expect(JSON.stringify(err?.diagnostics ?? {})).not.toContain('SECRET_ORIG');
    expect(readInputText(editor)).toBe('');

    sendBtn.addEventListener('click', () => {
      const response = doc.createElement('model-response');
      const content = doc.createElement('message-content');
      content.textContent = 'recovered after pre_submit mismatch';
      response.append(content, doc.createElement('message-actions'));
      doc.querySelector('infinite-scroller')!.append(response);
      editor.replaceChildren();
    });
    const second = adapter.sendAndStream('follow-up', {
      route: { id, accountIndex: 0 },
      newChat: false,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 10,
      completionStableMs: 30
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(await second).toBe('recovered after pre_submit mismatch');
  });

  it('preserves user mismatched draft and unknown-origin matching draft without deleting or sending', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const editor = doc.querySelector('.ql-editor') as HTMLElement;
    const click = vi.fn();
    doc.querySelector('.send-button')!.addEventListener('click', click);

    // Case 1: user handwritten mismatched draft
    editor.textContent = 'USER_SECRET_DRAFT';
    const adapter = new GeminiAdapter(doc, () => url);
    const mismatchErr = await adapter
      .sendAndStream('BRIDGE_SECRET_PROMPT', {
        route: { id, accountIndex: 0 },
        newChat: false,
        signal: new AbortController().signal,
        onDelta: vi.fn(),
        humanDelayRange: [10, 10]
      })
      .then(() => null, (e: unknown) => e as GeminiAdapterError);

    expect(mismatchErr?.code).toBe('DRAFT_PRESENT');
    expect(mismatchErr?.diagnostics).toMatchObject({
      stage: 'pre_inject',
      reason: 'draft_present',
      hasDraft: true,
      draftMatches: false,
      diffKind: 'length_diff',
      promptLength: 'BRIDGE_SECRET_PROMPT'.length,
      inputLength: 'USER_SECRET_DRAFT'.length
    });
    expect(readInputText(editor)).toBe('USER_SECRET_DRAFT');
    expect(JSON.stringify(mismatchErr?.diagnostics ?? {})).not.toContain('USER_SECRET_DRAFT');
    expect(JSON.stringify(mismatchErr?.diagnostics ?? {})).not.toContain('BRIDGE_SECRET_PROMPT');

    // Case 2: unknown-origin draft that happens to match prompt
    editor.textContent = 'SAME_PROMPT_SECRET';
    const sameErr = await adapter
      .sendAndStream('SAME_PROMPT_SECRET', {
        route: { id, accountIndex: 0 },
        newChat: false,
        signal: new AbortController().signal,
        onDelta: vi.fn(),
        humanDelayRange: [10, 10]
      })
      .then(() => null, (e: unknown) => e as GeminiAdapterError);

    expect(sameErr?.code).toBe('DRAFT_PRESENT');
    expect(sameErr?.diagnostics).toMatchObject({
      stage: 'pre_inject',
      reason: 'draft_matches_prompt',
      hasDraft: true,
      draftMatches: true,
      diffKind: 'none'
    });
    expect(readInputText(editor)).toBe('SAME_PROMPT_SECRET');
    expect(click).not.toHaveBeenCalled();

    expect(clearInputElement(editor)).toBe(true);
    expect(readInputText(editor)).toBe('');
  });

  it('recovers when a previous failed inject could not clear and the exact same prompt is retried', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const editor = doc.querySelector('.ql-editor') as HTMLElement;
    const sendBtn = doc.querySelector('.send-button') as HTMLButtonElement;
    sendBtn.disabled = true;

    const origReplaceChildren = editor.replaceChildren.bind(editor);
    let blockClear = true;
    editor.replaceChildren = (...nodes: (Node | string)[]) => {
      if (blockClear) {
        return;
      }
      origReplaceChildren(...nodes);
    };

    const adapter = new GeminiAdapter(doc, () => url);
    const first = adapter.sendAndStream('retry-owned-prompt', {
      route: { id, accountIndex: 0 },
      newChat: false,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 10,
      completionStableMs: 30
    });
    const caught = first.then(() => null, (e: unknown) => e as GeminiAdapterError);
    await vi.advanceTimersByTimeAsync(2000);
    const err = await caught;
    expect(err?.code).toBe('INJECT_VERIFY_FAILED');
    expect(err?.diagnostics?.draftCleared).toBe(false);
    expect(readInputText(editor)).toBe('retry-owned-prompt');

    // Different prompt must NOT clear the owned leftover
    const otherErr = await adapter
      .sendAndStream('different-prompt', {
        route: { id, accountIndex: 0 },
        newChat: false,
        signal: new AbortController().signal,
        onDelta: vi.fn(),
        humanDelayRange: [10, 10]
      })
      .then(() => null, (e: unknown) => e as GeminiAdapterError);
    expect(otherErr?.code).toBe('DRAFT_PRESENT');
    expect(readInputText(editor)).toBe('retry-owned-prompt');

    // Same prompt clears the owned leftover and succeeds once clear & sendBtn work
    blockClear = false;
    sendBtn.disabled = false;
    sendBtn.addEventListener('click', () => {
      const response = doc.createElement('model-response');
      const content = doc.createElement('message-content');
      content.textContent = 'owned leftover recovered';
      response.append(content, doc.createElement('message-actions'));
      doc.querySelector('infinite-scroller')!.append(response);
      origReplaceChildren();
    });
    const retry = adapter.sendAndStream('retry-owned-prompt', {
      route: { id, accountIndex: 0 },
      newChat: false,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 10,
      completionStableMs: 30
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(await retry).toBe('owned leftover recovered');
  });

  it('recovers when a lightbox overlay hides model-response with aria-hidden="true" instead of reporting CONVERSATION_HISTORY_MISSING', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const main = doc.querySelector('main') as HTMLElement;
    main.setAttribute('aria-hidden', 'true');

    const overlay = doc.createElement('div');
    overlay.className = 'cdk-overlay-pane';
    const previewImg = doc.createElement('img');
    previewImg.src = 'blob:https://gemini.google.com/preview';
    const closeBtn = doc.createElement('button');
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.textContent = 'Close';
    overlay.append(previewImg, closeBtn);
    doc.body.append(overlay);

    const onClose = vi.fn(() => {
      overlay.remove();
      main.removeAttribute('aria-hidden');
    });
    closeBtn.addEventListener('click', onClose);

    const sendBtn = doc.querySelector('.send-button') as HTMLButtonElement;
    sendBtn.addEventListener('click', () => {
      const response = doc.createElement('model-response');
      const content = doc.createElement('message-content');
      content.textContent = 'recovered from lightbox';
      response.append(content, doc.createElement('message-actions'));
      doc.querySelector('infinite-scroller')!.append(response);
      doc.querySelector('.ql-editor')!.replaceChildren();
    });

    const adapter = new GeminiAdapter(doc, () => url);
    const result = adapter.sendAndStream('after lightbox', {
      route: { id, accountIndex: 0 },
      newChat: false,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 10,
      completionStableMs: 30
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(await result).toBe('recovered from lightbox');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('reports INPUT_NOT_READY with overlay diagnostics (not CONVERSATION_HISTORY_MISSING) when lightbox stays open', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const main = doc.querySelector('main') as HTMLElement;
    main.setAttribute('aria-hidden', 'true');

    const overlay = doc.createElement('div');
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    const previewImg = doc.createElement('img');
    previewImg.src = 'blob:https://gemini.google.com/stuck-preview';
    overlay.append(previewImg);
    doc.body.append(overlay);

    const escSeen = vi.fn();
    overlay.addEventListener('keydown', escSeen);

    const adapter = new GeminiAdapter(doc, () => url);
    const result = adapter.sendAndStream('blocked by lightbox', {
      route: { id, accountIndex: 0 },
      newChat: false,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 10,
      completionStableMs: 30
    });
    const caught = result.then(() => null, (err: unknown) => err as GeminiAdapterError);
    await vi.advanceTimersByTimeAsync(11000);
    const err = await caught;

    expect(escSeen).toHaveBeenCalled();
    expect(err?.code).toBe('INPUT_NOT_READY');
    expect(err?.code).not.toBe('CONVERSATION_HISTORY_MISSING');
    expect(err?.diagnostics).toMatchObject({
      stage: 'wait_ready',
      reason: 'overlay_blocking_history',
      hasOpenOverlay: true,
      rawAssistantMessageCount: 1,
      ariaHiddenAssistantCount: 1,
      assistantMessageCount: 0
    });
  });

  it('waits briefly when text stabilizes before img finishes loading at 600ms and extracts attachment once', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: (n: string) => (n.toLowerCase() === 'content-type' ? 'image/png' : null) },
      arrayBuffer: async () => png.buffer.slice(0)
    }));

    const doc = new DOMParser().parseFromString(
      `<main>
        <infinite-scroller></infinite-scroller>
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
          <button class="send-button" aria-label="Send message">Send</button>
          <button class="stop-button" aria-label="Stop response">Stop</button>
        </input-area-v2>
      </main>`,
      'text/html'
    );
    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/app');
    const onAttachments = vi.fn();
    const onAttachmentError = vi.fn();

    const promise = adapter.sendAndStream('生成一张猫图', {
      newChat: false,
      onDelta: vi.fn(),
      onAttachments,
      onAttachmentError,
      attachmentExtraction: { fetchImpl: fetchMock as never, clickWaitMs: 0 },
      signal: new AbortController().signal,
      completionStableMs: 200,
      throttleMs: 50,
      mediaReadyPollMs: 300,
      mediaReadyTimeoutMs: 5000,
      humanDelayRange: [10, 10]
    });

    await vi.advanceTimersByTimeAsync(50);
    const scroller = doc.querySelector('infinite-scroller')!;
    const modelResp = doc.createElement('model-response');
    const content = doc.createElement('message-content');
    content.textContent = '你的图片准备就绪';
    modelResp.appendChild(content);
    doc.querySelector('.stop-button')?.remove();
    const actions = doc.createElement('message-actions');
    const copyBtn = doc.createElement('button');
    copyBtn.setAttribute('aria-label', 'Copy response');
    actions.appendChild(copyBtn);
    modelResp.appendChild(actions);
    scroller.appendChild(modelResp);

    // Stabilize text & enter media wait loop
    await vi.advanceTimersByTimeAsync(350);
    expect(fetchMock).not.toHaveBeenCalled();

    // 600ms after stabilization, image mounts and finishes loading
    await vi.advanceTimersByTimeAsync(600);
    const genImg = doc.createElement('generated-image');
    const img = doc.createElement('img');
    img.setAttribute('src', 'blob:https://gemini.google.com/delayed-cat');
    img.setAttribute('data-filename', 'cat.png');
    markImageLoaded(img, 1024);
    genImg.appendChild(img);
    content.appendChild(genImg);

    await vi.advanceTimersByTimeAsync(400);
    expect(await promise).toBe('你的图片准备就绪');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onAttachments).toHaveBeenCalledWith([
      expect.objectContaining({ filename: 'cat.png', mimeType: 'image/png', size: png.length })
    ]);
    expect(onAttachmentError).not.toHaveBeenCalled();
  });

  it('adds zero extra delay for plain-text responses without media cues', async () => {
    const doc = new DOMParser().parseFromString(
      `<main>
        <infinite-scroller></infinite-scroller>
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
          <button class="send-button" aria-label="Send message">Send</button>
          <button class="stop-button" aria-label="Stop response">Stop</button>
        </input-area-v2>
      </main>`,
      'text/html'
    );
    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/app');
    let settled = false;
    const promise = adapter
      .sendAndStream('普通纯文本问答', {
        newChat: false,
        onDelta: vi.fn(),
        signal: new AbortController().signal,
        completionStableMs: 200,
        throttleMs: 50,
        mediaReadyTimeoutMs: 9000,
        humanDelayRange: [10, 10]
      })
      .then((t) => {
        settled = true;
        return t;
      });

    await vi.advanceTimersByTimeAsync(50);
    const modelResp = doc.createElement('model-response');
    const content = doc.createElement('message-content');
    content.textContent = '这是纯文本回答';
    const actions = doc.createElement('message-actions');
    const copyBtn = doc.createElement('button');
    copyBtn.setAttribute('aria-label', 'Copy response');
    actions.appendChild(copyBtn);
    modelResp.append(content, actions);
    doc.querySelector('infinite-scroller')!.appendChild(modelResp);
    doc.querySelector('.stop-button')?.remove();

    await vi.advanceTimersByTimeAsync(300);
    expect(settled).toBe(true);
    expect(await promise).toBe('这是纯文本回答');
  });

  it('reports sanitized attachmentError when image fetch returns 403', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 403,
      headers: { get: () => null },
      arrayBuffer: async () => new ArrayBuffer(0)
    }));
    const doc = new DOMParser().parseFromString(
      `<main>
        <infinite-scroller></infinite-scroller>
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
          <button class="send-button" aria-label="Send message">Send</button>
          <button class="stop-button" aria-label="Stop response">Stop</button>
        </input-area-v2>
      </main>`,
      'text/html'
    );
    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/app');
    const onAttachmentError = vi.fn();
    const promise = adapter.sendAndStream('403附件测试', {
      newChat: false,
      onDelta: vi.fn(),
      onAttachmentError,
      attachmentExtraction: { fetchImpl: fetchMock as never, clickWaitMs: 0 },
      signal: new AbortController().signal,
      completionStableMs: 100,
      throttleMs: 50,
      humanDelayRange: [10, 10]
    });

    await vi.advanceTimersByTimeAsync(50);
    const modelResp = doc.createElement('model-response');
    const content = doc.createElement('message-content');
    content.textContent = '正文保留';
    const img = doc.createElement('img');
    img.setAttribute('src', 'https://user:pass@gemini.google.com/denied.png?token=SECRET_TOKEN_XYZ#SECRET_HASH');
    img.setAttribute('data-filename', 'denied.png');
    markImageLoaded(img);
    content.appendChild(img);
    const actions = doc.createElement('message-actions');
    const copyBtn = doc.createElement('button');
    copyBtn.setAttribute('aria-label', 'Copy response');
    actions.appendChild(copyBtn);
    modelResp.append(content, actions);
    doc.querySelector('infinite-scroller')!.appendChild(modelResp);
    doc.querySelector('.stop-button')?.remove();

    await vi.advanceTimersByTimeAsync(250);
    expect(await promise).toBe('正文保留');
    expect(onAttachmentError).toHaveBeenCalledTimes(1);
    const errText = String(onAttachmentError.mock.calls[0]?.[0] ?? '');
    expect(errText).toContain('http_status_403');
    expect(errText).not.toContain('SECRET_TOKEN_XYZ');
    expect(errText).not.toContain('SECRET_HASH');
    expect(errText).not.toContain('user:pass');
  });

  it('waits past 2.5s stability when Veo says video is generating and extracts <video><source> once mounted', async () => {
    const mp4 = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0
    ]);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: (n: string) => (n.toLowerCase() === 'content-type' ? 'video/mp4' : null) },
      arrayBuffer: async () => mp4.buffer.slice(0)
    }));

    const doc = new DOMParser().parseFromString(
      `<main>
        <infinite-scroller></infinite-scroller>
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
          <button class="send-button" aria-label="Send message">Send</button>
          <button class="stop-button" aria-label="Stop response">Stop</button>
        </input-area-v2>
      </main>`,
      'text/html'
    );
    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/app');
    const onAttachments = vi.fn();
    const onAttachmentError = vi.fn();
    let settled = false;

    const promise = adapter
      .sendAndStream('请生成一条视频：一只猫在沙滩奔跑', {
        newChat: false,
        onDelta: vi.fn(),
        onAttachments,
        onAttachmentError,
        attachmentExtraction: { fetchImpl: fetchMock as never, clickWaitMs: 0 },
        signal: new AbortController().signal,
        completionStableMs: 200,
        throttleMs: 50,
        taskTimeoutMs: 60_000,
        humanDelayRange: [10, 10]
      })
      .then((text) => {
        settled = true;
        return text;
      });

    await vi.advanceTimersByTimeAsync(50);
    const scroller = doc.querySelector('infinite-scroller')!;
    const modelResp = doc.createElement('model-response');
    const content = doc.createElement('message-content');
    content.textContent = '正在生成视频，这可能需要几分钟时间，请稍后回来查看完成状态。';
    const actions = doc.createElement('message-actions');
    const copyBtn = doc.createElement('button');
    copyBtn.setAttribute('aria-label', 'Copy response');
    actions.appendChild(copyBtn);
    modelResp.append(content, actions);
    scroller.appendChild(modelResp);
    doc.querySelector('.stop-button')?.remove();

    // Well past 2.5s stability and old 9s media timeout: must STILL be waiting!
    await vi.advanceTimersByTimeAsync(15_000);
    expect(settled).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    // Ready text appears before <video> mounts: must STILL wait!
    content.textContent = '你的视频已准备就绪！';
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    // Now <video><source src="...mp4"> mounts
    const video = doc.createElement('video');
    const source = doc.createElement('source');
    source.setAttribute('src', 'https://gemini.google.com/veo/beach-cat.mp4');
    source.setAttribute('type', 'video/mp4');
    video.appendChild(source);
    content.appendChild(video);

    await vi.advanceTimersByTimeAsync(500);
    expect(await promise).toBe('你的视频已准备就绪！');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onAttachments).toHaveBeenCalledWith([
      expect.objectContaining({
        filename: 'beach-cat.mp4',
        mimeType: 'video/mp4',
        kind: 'video',
        size: mp4.length
      })
    ]);
    expect(onAttachmentError).not.toHaveBeenCalled();
  });
});

describe('new-chat chat/task mode switching', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const convId = '3fa85f6457174562';

  function buildNewChatModeFixture(
    doc: Document,
    initialMode: 'chat' | 'task',
    initialModel = '氦',
    initialLevel = '高',
    opts?: {
      withDataValue?: boolean;
      ignoreClick?: boolean;
      withThinkingTrigger?: boolean;
      onEvent?: (ev: string) => void;
      taskStripsThinkingLevel?: boolean;
    }
  ) {
    const withDataValue = opts?.withDataValue !== false;
    const taskStripsLevel = opts?.taskStripsThinkingLevel !== false;
    const withThinkingTrigger = opts?.withThinkingTrigger !== false;
    let currentToggleMode: 'chat' | 'task' = initialMode;
    let currentModel = initialModel;
    let currentLevel = initialLevel;

    const inputArea = doc.querySelector('input-area-v2') ?? doc.body;
    doc.querySelectorAll('bard-mode-switcher, button[data-test-id="bard-mode-menu-button"]').forEach(n => n.remove());
    const row = doc.createElement('div');
    row.className = 'gem-segmented-button-row-channel';
    row.setAttribute('style', `--gem-segment-count: 2; --gem-active-index: ${initialMode === 'task' ? 1 : 0};`);

    const makeSegBtn = (mode: 'chat' | 'task', value: string, label: string) => {
      const host = doc.createElement('gem-segmented-button');
      host.className = 'gem-segmented-button gem-segmented-button-size-small';
      if (withDataValue) host.setAttribute('data-value', value);
      const btn = doc.createElement('button');
      btn.className = 'mat-ripple gem-segmented-button-action';
      const content = doc.createElement('span');
      content.className = 'gem-segmented-button-content';
      const span = doc.createElement('span');
      span.className = 'gds-body-m';
      span.textContent = label;
      content.append(span);
      btn.append(content);
      host.append(btn);
      return { host, btn };
    };

    const chatSeg = makeSegBtn('chat', '0', '对话');
    const taskSeg = makeSegBtn('task', '40', '任务');
    row.append(chatSeg.host, taskSeg.host);
    inputArea.prepend(row);

    const switcher = doc.createElement('bard-mode-switcher');
    const modelBtn = doc.createElement('button');
    modelBtn.setAttribute('data-test-id', 'bard-mode-menu-button');
    modelBtn.setAttribute('aria-haspopup', 'menu');
    modelBtn.setAttribute('aria-expanded', 'false');
    switcher.append(modelBtn);
    inputArea.append(switcher);

    const renderModeButton = () => {
      const showLevel = !(currentToggleMode === 'task' && taskStripsLevel);
      const primarySpan = doc.createElement('span');
      primarySpan.className = 'picker-primary-text';
      primarySpan.textContent = currentModel;
      modelBtn.replaceChildren(primarySpan);
      if (showLevel) {
        const secondarySpan = doc.createElement('span');
        secondarySpan.className = 'picker-secondary-text';
        secondarySpan.textContent = currentLevel;
        modelBtn.append(doc.createTextNode(' '), secondarySpan);
      }
      const label = showLevel ? `${currentModel} ${currentLevel}` : currentModel;
      modelBtn.setAttribute('aria-label', `打开模式选择器，当前模式为“${label}”`);
    };

    const renderToggle = () => {
      row.setAttribute(
        'style',
        `--gem-segment-count: 2; --gem-active-index: ${currentToggleMode === 'task' ? 1 : 0};`
      );
      const chatActive = currentToggleMode === 'chat';
      chatSeg.btn.setAttribute('aria-pressed', String(chatActive));
      taskSeg.btn.setAttribute('aria-pressed', String(!chatActive));
      chatSeg.host.classList.toggle('gem-segmented-button-selected', chatActive);
      taskSeg.host.classList.toggle('gem-segmented-button-selected', !chatActive);
      const editor = doc.querySelector('.ql-editor');
      if (editor) {
        editor.setAttribute(
          'data-placeholder',
          chatActive ? '输入 @ 可使用关联应用、skill 等更多功能' : '描述任务'
        );
      }
      renderModeButton();
    };
    renderToggle();

    const mainMenu = doc.createElement('gem-menu');
    mainMenu.setAttribute('role', 'menu');
    mainMenu.setAttribute('data-test-id', 'gem-mode-menu');
    mainMenu.id = 'mode-menu-task-test';

    const makeMenuItem = (label: string, sublabel: string) => {
      const item = doc.createElement('gem-menu-item');
      item.setAttribute('role', 'menuitemradio');
      const content = doc.createElement('gem-menu-item-content');
      const lc = doc.createElement('div');
      lc.className = 'label-container';
      const l = doc.createElement('span');
      l.className = 'label';
      l.textContent = label;
      const s = doc.createElement('div');
      s.className = 'sublabel';
      s.textContent = sublabel;
      lc.append(l, s);
      content.append(lc);
      item.append(content);
      return item;
    };

    const heliumItem = makeMenuItem('日常帮助', '氦');
    const neonItem = makeMenuItem('更深入的分析', 'Neon');
    mainMenu.append(heliumItem, neonItem);

    const thinkingTrigger = doc.createElement('gem-menu-item');
    thinkingTrigger.setAttribute('value', 'thinking_level');
    thinkingTrigger.setAttribute('role', 'menuitem');
    thinkingTrigger.setAttribute('aria-haspopup', 'true');
    thinkingTrigger.setAttribute('aria-expanded', 'false');
    thinkingTrigger.textContent = '思考等级';

    const submenu = doc.createElement('gem-menu');
    submenu.setAttribute('role', 'menu');
    submenu.id = 'thinking-submenu-task-test';
    const highItem = makeMenuItem('高', '超级详尽');
    const lowItem = makeMenuItem('低', '快速、高效');
    submenu.append(lowItem, highItem);
    if (withThinkingTrigger) {
      mainMenu.append(thinkingTrigger);
    }

    const closeAll = () => {
      submenu.remove();
      mainMenu.remove();
      modelBtn.setAttribute('aria-expanded', 'false');
      thinkingTrigger.setAttribute('aria-expanded', 'false');
    };

    const toggleClicks: string[] = [];
    const modelBtnClicks = vi.fn();
    const modeItemClicks: string[] = [];
    const escapeEvents = vi.fn();

    doc.addEventListener('keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Escape') {
        escapeEvents();
        closeAll();
      }
    });

    chatSeg.btn.addEventListener('click', () => {
      toggleClicks.push('chat');
      opts?.onEvent?.('toggle:chat');
      if (opts?.ignoreClick) return;
      currentToggleMode = 'chat';
      renderToggle();
    });
    taskSeg.btn.addEventListener('click', () => {
      toggleClicks.push('task');
      opts?.onEvent?.('toggle:task');
      if (opts?.ignoreClick) return;
      currentToggleMode = 'task';
      renderToggle();
    });
    modelBtn.addEventListener('click', () => {
      modelBtnClicks();
      opts?.onEvent?.('model:open');
      modelBtn.setAttribute('aria-expanded', 'true');
      modelBtn.setAttribute('aria-controls', mainMenu.id);
      doc.body.append(mainMenu);
    });
    heliumItem.addEventListener('click', () => {
      modeItemClicks.push('氦');
      opts?.onEvent?.('model:select:helium');
      currentModel = '氦';
      renderModeButton();
      closeAll();
    });
    neonItem.addEventListener('click', () => {
      modeItemClicks.push('Neon');
      opts?.onEvent?.('model:select:neon');
      currentModel = 'Neon';
      renderModeButton();
      closeAll();
    });
    thinkingTrigger.addEventListener('click', () => {
      opts?.onEvent?.('thinking:open');
      thinkingTrigger.setAttribute('aria-expanded', 'true');
      thinkingTrigger.setAttribute('aria-controls', submenu.id);
      mainMenu.append(submenu);
    });
    highItem.addEventListener('click', () => {
      opts?.onEvent?.('thinking:high');
      currentLevel = '高';
      renderModeButton();
      closeAll();
    });
    lowItem.addEventListener('click', () => {
      opts?.onEvent?.('thinking:low');
      currentLevel = '低';
      renderModeButton();
      closeAll();
    });

    return {
      row,
      chatBtn: chatSeg.btn,
      taskBtn: taskSeg.btn,
      modelBtn,
      toggleClicks,
      modelBtnClicks,
      modeItemClicks,
      escapeEvents
    };
  }

  function wireSubmitReply(doc: Document, prompt: string, reply: string, setUrl: (u: string) => void) {
    const sendClick = vi.fn(() => {
      const uq = doc.createElement('user-query');
      const qt = doc.createElement('div');
      qt.className = 'query-text';
      qt.textContent = prompt;
      uq.append(qt);
      const response = doc.createElement('model-response');
      const content = doc.createElement('message-content');
      content.textContent = reply;
      response.append(content, doc.createElement('message-actions'));
      doc.querySelector('infinite-scroller')!.append(uq, response);
      setUrl(`https://gemini.google.com/app/${convId}`);
    });
    doc.querySelector('.send-button')!.addEventListener('click', sendClick);
    return sendClick;
  }

  it('switches chat <-> task via aria-pressed, switches task BEFORE model selection, and relaxes default thinkingLevel', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelectorAll('user-query, model-response').forEach(n => n.remove());
    const events: string[] = [];
    const fx = buildNewChatModeFixture(doc, 'chat', 'Neon', '低', {
      onEvent: (ev) => events.push(ev)
    });
    let currentUrl = 'https://gemini.google.com/app';
    wireSubmitReply(doc, 'run task', 'task ok', (u) => { currentUrl = u; });

    const onModelDetected = vi.fn();
    const res = new GeminiAdapter(doc, () => currentUrl).sendAndStream('run task', {
      route: {
        id: null,
        accountIndex: 0,
        newChatMode: 'task',
        switchModel: 'helium',
        thinkingLevel: 'high',
        thinkingLevelExplicit: false
      },
      newChat: true,
      signal: new AbortController().signal,
      onModelDetected,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });

    await vi.advanceTimersByTimeAsync(1500);
    expect(await res).toBe('task ok');
    expect(fx.taskBtn.getAttribute('aria-pressed')).toBe('true');
    expect(fx.chatBtn.getAttribute('aria-pressed')).toBe('false');
    expect(events[0]).toBe('toggle:task');
    expect(events.slice(1)).toEqual(['model:open', 'model:select:helium']);
    expect(onModelDetected).toHaveBeenCalledWith('氦');
  });

  it('accepts already-selected task mode with 氦 and 0 clicks (and supports text fallback without data-value)', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelectorAll('user-query, model-response').forEach(n => n.remove());
    const fx = buildNewChatModeFixture(doc, 'chat', '氦', '高', { withDataValue: false });
    let currentUrl = 'https://gemini.google.com/app';
    wireSubmitReply(doc, 'fallback task', 'fallback ok', (u) => { currentUrl = u; });

    const res = new GeminiAdapter(doc, () => currentUrl).sendAndStream('fallback task', {
      route: {
        id: null,
        accountIndex: 0,
        newChatMode: 'task',
        switchModel: 'helium',
        thinkingLevel: 'high',
        thinkingLevelExplicit: false
      },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });

    await vi.advanceTimersByTimeAsync(1200);
    expect(await res).toBe('fallback ok');
    expect(fx.toggleClicks).toEqual(['task']);
    expect(fx.modelBtnClicks).not.toHaveBeenCalled();
  });

  it('restores chat mode and helium+high cleanly when starting from task mode', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelectorAll('user-query, model-response').forEach(n => n.remove());
    const fx = buildNewChatModeFixture(doc, 'task', '氦', '高');
    let currentUrl = 'https://gemini.google.com/app';
    wireSubmitReply(doc, 'back to chat', 'chat ok', (u) => { currentUrl = u; });

    const onModelDetected = vi.fn();
    const res = new GeminiAdapter(doc, () => currentUrl).sendAndStream('back to chat', {
      route: {
        id: null,
        accountIndex: 0,
        newChatMode: 'chat',
        switchModel: 'helium',
        thinkingLevel: 'high',
        thinkingLevelExplicit: false
      },
      newChat: true,
      signal: new AbortController().signal,
      onModelDetected,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });

    await vi.advanceTimersByTimeAsync(1200);
    expect(await res).toBe('chat ok');
    expect(fx.toggleClicks).toEqual(['chat']);
    expect(fx.chatBtn.getAttribute('aria-pressed')).toBe('true');
    expect(fx.taskBtn.getAttribute('aria-pressed')).toBe('false');
    expect(fx.modelBtnClicks).not.toHaveBeenCalled();
    expect(onModelDetected).toHaveBeenCalledWith('氦 高');
  });

  it('fails clearly when thinking_level is explicitly requested in task mode and submenu lacks it', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelectorAll('user-query, model-response').forEach(n => n.remove());
    const fx = buildNewChatModeFixture(doc, 'chat', '氦', '高', { withThinkingTrigger: false });
    let currentUrl = 'https://gemini.google.com/app';
    const sendClick = wireSubmitReply(doc, 'explicit level', 'should not send', (u) => { currentUrl = u; });

    const res = new GeminiAdapter(doc, () => currentUrl).sendAndStream('explicit level', {
      route: {
        id: null,
        accountIndex: 0,
        newChatMode: 'task',
        switchModel: 'helium',
        thinkingLevel: 'high',
        thinkingLevelExplicit: true
      },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });

    const check = expect(res).rejects.toMatchObject({
      code: 'MODEL_SWITCH_UNSUPPORTED',
      diagnostics: expect.objectContaining({ reason: 'thinking_level_trigger_missing' })
    });
    await vi.advanceTimersByTimeAsync(4500);
    await check;
    expect(fx.taskBtn.getAttribute('aria-pressed')).toBe('true');
    expect(fx.escapeEvents).toHaveBeenCalled();
    expect(sendClick).not.toHaveBeenCalled();
  });

  it('fails before sending when task toggle is missing, while chat mode stays compatible without toggle', async () => {
    const doc1 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc1.querySelectorAll('user-query, model-response').forEach(n => n.remove());
    const sendClick1 = wireSubmitReply(doc1, 'task no toggle', 'nope', () => undefined);

    const res1 = new GeminiAdapter(doc1, () => 'https://gemini.google.com/app').sendAndStream('task no toggle', {
      route: { id: null, accountIndex: 0, newChatMode: 'task' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    const check1 = expect(res1).rejects.toMatchObject({
      code: 'NEW_CHAT_MODE_UNSUPPORTED',
      diagnostics: expect.objectContaining({ reason: 'new_chat_mode_toggle_missing' })
    });
    await vi.advanceTimersByTimeAsync(3500);
    await check1;
    expect(sendClick1).not.toHaveBeenCalled();

    const doc2 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc2.querySelectorAll('user-query, model-response').forEach(n => n.remove());
    let url2 = 'https://gemini.google.com/app';
    wireSubmitReply(doc2, 'chat no toggle', 'chat fine', (u) => { url2 = u; });

    const res2 = new GeminiAdapter(doc2, () => url2).sendAndStream('chat no toggle', {
      route: { id: null, accountIndex: 0, newChatMode: 'chat' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(1200);
    expect(await res2).toBe('chat fine');
  });

  it('fails with NEW_CHAT_MODE_SWITCH_FAILED when click does not flip aria-pressed', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelectorAll('user-query, model-response').forEach(n => n.remove());
    buildNewChatModeFixture(doc, 'chat', '氦', '高', { ignoreClick: true });
    const sendClick = wireSubmitReply(doc, 'stuck toggle', 'nope', () => undefined);

    const res = new GeminiAdapter(doc, () => 'https://gemini.google.com/app').sendAndStream('stuck toggle', {
      route: { id: null, accountIndex: 0, newChatMode: 'task' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    const check = expect(res).rejects.toMatchObject({
      code: 'NEW_CHAT_MODE_SWITCH_FAILED',
      diagnostics: expect.objectContaining({ reason: 'new_chat_mode_confirm_timeout' })
    });
    await vi.advanceTimersByTimeAsync(4000);
    await check;
    expect(sendClick).not.toHaveBeenCalled();
  });

  it('switches to Neon on live Task-mode DOM (data-mode-id, keyboard_arrow_down icon, no secondary span) and restores to Chat', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelectorAll('user-query, model-response, bard-mode-switcher, button[data-test-id="bard-mode-menu-button"]').forEach(n => n.remove());

    let currentToggleMode: 'chat' | 'task' = 'chat';
    let currentModel: '氦' | 'Neon' = '氦';
    const currentLevel = '高';
    const events: string[] = [];

    const inputArea = doc.querySelector('input-area-v2') ?? doc.body;
    const row = doc.createElement('div');
    row.className = 'gem-segmented-button-row-channel';
    const makeSeg = (value: string, label: string, pressed: boolean) => {
      const host = doc.createElement('gem-segmented-button');
      host.setAttribute('data-value', value);
      const btn = doc.createElement('button');
      btn.setAttribute('aria-pressed', String(pressed));
      btn.textContent = label;
      host.append(btn);
      return { host, btn };
    };
    const chatSeg = makeSeg('0', '对话', true);
    const taskSeg = makeSeg('40', '任务', false);
    row.append(chatSeg.host, taskSeg.host);
    inputArea.prepend(row);

    const switcher = doc.createElement('bard-mode-switcher');
    // Extra helper button inside bard-mode-switcher must NOT make modelButton() ambiguous.
    const extraBtn = doc.createElement('button');
    extraBtn.textContent = 'helper';
    const modelBtn = doc.createElement('button');
    modelBtn.setAttribute('data-test-id', 'bard-mode-menu-button');
    modelBtn.setAttribute('aria-haspopup', 'true');
    modelBtn.setAttribute('aria-expanded', 'false');
    modelBtn.setAttribute('aria-controls', 'ng-menu-a1315-734');
    switcher.append(extraBtn, modelBtn);
    inputArea.append(switcher);

    const renderModeBtn = () => {
      const container = doc.createElement('div');
      container.setAttribute('data-test-id', 'logo-pill-label-container');
      container.className = 'logo-pill-label-container input-area-switch-label ng-star-inserted';
      const primary = doc.createElement('span');
      primary.className = 'gds-body-m picker-primary-text ng-star-inserted';
      primary.textContent = currentModel;
      container.append(primary);
      let label: string = currentModel;
      if (currentToggleMode === 'chat') {
        const secondary = doc.createElement('span');
        secondary.className = 'gds-body-m picker-secondary-text ng-star-inserted';
        secondary.textContent = currentLevel;
        container.append(doc.createTextNode(' '), secondary);
        label = `${currentModel} ${currentLevel}`;
      }
      const icon = doc.createElement('gem-icon');
      icon.setAttribute('fonticonname', 'keyboard_arrow_down');
      icon.textContent = 'keyboard_arrow_down';
      container.append(icon);
      modelBtn.replaceChildren(container);
      modelBtn.setAttribute('aria-label', `打开模式选择器，当前模式为“${label}”`);
    };
    renderModeBtn();

    const menu = doc.createElement('gem-menu');
    menu.setAttribute('role', 'menu');
    menu.id = 'ng-menu-a1315-734';
    const makeLiveItem = (modeId: string, label: string, sublabel: string, checked: boolean) => {
      const item = doc.createElement('gem-menu-item');
      item.setAttribute('role', 'menuitemradio');
      item.setAttribute('data-mode-id', modeId);
      item.setAttribute('aria-checked', String(checked));
      item.setAttribute('aria-haspopup', 'false');
      const l = doc.createElement('span');
      l.className = 'label';
      l.textContent = label;
      const s = doc.createElement('div');
      s.className = 'sublabel';
      s.textContent = sublabel;
      item.append(l, s);
      return item;
    };
    const heliumItem = makeLiveItem('56fdd199312815e2', '日常帮助', '氦', true);
    const neonItem = makeLiveItem('e6fa609c3fa255c0', '更深入的分析', 'Neon', false);
    const carbonItem = makeLiveItem('upsell_MODE_CATEGORY_ULTRA', '代码和复杂工作', 'Carbon', false);
    menu.append(heliumItem, neonItem, carbonItem);

    taskSeg.btn.addEventListener('click', () => {
      events.push('toggle:task');
      currentToggleMode = 'task';
      chatSeg.btn.setAttribute('aria-pressed', 'false');
      taskSeg.btn.setAttribute('aria-pressed', 'true');
      renderModeBtn();
    });
    chatSeg.btn.addEventListener('click', () => {
      events.push('toggle:chat');
      currentToggleMode = 'chat';
      chatSeg.btn.setAttribute('aria-pressed', 'true');
      taskSeg.btn.setAttribute('aria-pressed', 'false');
      renderModeBtn();
    });
    modelBtn.addEventListener('click', () => {
      events.push('model:open');
      modelBtn.setAttribute('aria-expanded', 'true');
      doc.body.append(menu);
    });
    neonItem.addEventListener('click', () => {
      events.push('model:select:neon');
      currentModel = 'Neon';
      heliumItem.setAttribute('aria-checked', 'false');
      neonItem.setAttribute('aria-checked', 'true');
      menu.remove();
      modelBtn.setAttribute('aria-expanded', 'false');
      renderModeBtn();
    });

    let currentUrl = 'https://gemini.google.com/app';
    let expectedPrompt = 'task neon';
    doc.querySelector('.send-button')!.addEventListener('click', () => {
      const uq = doc.createElement('user-query');
      const qt = doc.createElement('div');
      qt.className = 'query-text';
      qt.textContent = expectedPrompt;
      uq.append(qt);
      const response = doc.createElement('model-response');
      const content = doc.createElement('message-content');
      content.textContent = 'neon ok';
      response.append(content, doc.createElement('message-actions'));
      doc.querySelector('infinite-scroller')!.append(uq, response);
      currentUrl = `https://gemini.google.com/app/${convId}`;
    });
    const onModelDetected = vi.fn();
    const res = new GeminiAdapter(doc, () => currentUrl).sendAndStream('task neon', {
      route: { id: null, accountIndex: 0, newChatMode: 'task', switchModel: 'neon' },
      newChat: true,
      signal: new AbortController().signal,
      onModelDetected,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(1500);
    expect(await res).toBe('neon ok');
    expect(events).toEqual(['toggle:task', 'model:open', 'model:select:neon']);
    expect(modelBtn.getAttribute('aria-label')).toBe('打开模式选择器，当前模式为“Neon”');
    expect(onModelDetected).toHaveBeenCalledWith('Neon');

    // Switching back to Chat restores "Neon 高" without touching the menu
    doc.querySelectorAll('user-query, model-response').forEach(n => n.remove());
    doc.querySelector('.ql-editor')!.textContent = '';
    expectedPrompt = 'back chat';
    currentUrl = 'https://gemini.google.com/app';
    const onModelDetected2 = vi.fn();
    events.length = 0;
    const res2 = new GeminiAdapter(doc, () => currentUrl).sendAndStream('back chat', {
      route: { id: null, accountIndex: 0, newChatMode: 'chat', switchModel: 'neon', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onModelDetected: onModelDetected2,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(1500);
    expect(await res2).toBe('neon ok');
    expect(events).toEqual(['toggle:chat']);
    expect(modelBtn.getAttribute('aria-label')).toBe('打开模式选择器，当前模式为“Neon 高”');
    expect(onModelDetected2).toHaveBeenCalledWith('Neon 高');
  });

  it('gives model confirmation a dedicated post-click timeout budget and emits safe diagnostics on model_confirm_timeout', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelectorAll('user-query, model-response').forEach(n => n.remove());
    const fx = buildNewChatModeFixture(doc, 'task', '氦', '高');

    // Case 1: Slow menu open (2.5s) + slow update after click (1.2s = 3.7s total > old shared 3s deadline)
    // must still succeed with the dedicated 3s post-click confirm window.
    const slowMenu = doc.createElement('gem-menu');
    slowMenu.setAttribute('role', 'menu');
    slowMenu.id = 'slow-mode-menu';
    const slowNeon = doc.createElement('gem-menu-item');
    slowNeon.setAttribute('role', 'menuitemradio');
    slowNeon.setAttribute('aria-checked', 'false');
    const l = doc.createElement('span');
    l.className = 'label';
    l.textContent = '更深入的分析';
    const s = doc.createElement('div');
    s.className = 'sublabel';
    s.textContent = 'Neon';
    slowNeon.append(l, s);
    slowMenu.append(slowNeon);

    const newBtn = fx.modelBtn.cloneNode(true) as HTMLElement;
    fx.modelBtn.replaceWith(newBtn);
    newBtn.setAttribute('aria-controls', slowMenu.id);
    newBtn.addEventListener('click', () => {
      newBtn.setAttribute('aria-expanded', 'true');
      setTimeout(() => {
        doc.body.append(slowMenu);
      }, 2500);
    });
    slowNeon.addEventListener('click', () => {
      setTimeout(() => {
        const p = doc.createElement('span');
        p.className = 'picker-primary-text';
        p.textContent = 'Neon';
        newBtn.replaceChildren(p);
        newBtn.setAttribute('aria-label', '打开模式选择器，当前模式为“Neon”');
        newBtn.setAttribute('aria-expanded', 'false');
        slowMenu.remove();
      }, 1200);
    });

    let url1 = 'https://gemini.google.com/app';
    wireSubmitReply(doc, 'slow neon', 'slow ok', (u) => { url1 = u; });
    const res1 = new GeminiAdapter(doc, () => url1).sendAndStream('slow neon', {
      route: { id: null, accountIndex: 0, newChatMode: 'task', switchModel: 'neon' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await res1).toBe('slow ok');

    // Case 2: Button never updates after click -> model_confirm_timeout with safe diagnostics
    const doc2 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc2.querySelectorAll('user-query, model-response').forEach(n => n.remove());
    const fx2 = buildNewChatModeFixture(doc2, 'task', '氦', '高');
    const stuckMenu = doc2.createElement('gem-menu');
    stuckMenu.setAttribute('role', 'menu');
    stuckMenu.id = 'stuck-mode-menu';
    const stuckNeon = doc2.createElement('gem-menu-item');
    stuckNeon.setAttribute('role', 'menuitemradio');
    stuckNeon.setAttribute('aria-checked', 'true');
    const sl = doc2.createElement('span');
    sl.className = 'label';
    sl.textContent = '更深入的分析';
    const ss = doc2.createElement('div');
    ss.className = 'sublabel';
    ss.textContent = 'Neon';
    stuckNeon.append(sl, ss);
    stuckMenu.append(stuckNeon);
    const stuckBtn = fx2.modelBtn.cloneNode(true) as HTMLElement;
    fx2.modelBtn.replaceWith(stuckBtn);
    stuckBtn.setAttribute('aria-controls', stuckMenu.id);
    stuckBtn.addEventListener('click', () => {
      stuckBtn.setAttribute('aria-expanded', 'true');
      doc2.body.append(stuckMenu);
    });
    const sendClick2 = wireSubmitReply(doc2, 'stuck model', 'nope', () => undefined);
    const res2 = new GeminiAdapter(doc2, () => 'https://gemini.google.com/app').sendAndStream('stuck model', {
      route: { id: null, accountIndex: 0, newChatMode: 'task', switchModel: 'neon' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    const check2 = expect(res2).rejects.toMatchObject({
      code: 'MODEL_SWITCH_FAILED',
      diagnostics: expect.objectContaining({
        reason: 'model_confirm_timeout',
        selected: true,
        modelButtonCount: 1,
        targetModel: 'neon',
        parsedPrimary: 'helium',
        parsedThinkingLevel: null,
        hasPickerPrimarySpan: true,
        hasPickerSecondarySpan: false,
        rawPrimary: '氦',
        modelAriaLabel: '打开模式选择器，当前模式为“氦”',
        menuItemChecked: true
      })
    });
    await vi.advanceTimersByTimeAsync(4500);
    await check2;
    expect(sendClick2).not.toHaveBeenCalled();
  });

  it('falls back to aria-label when picker-primary-text is non-empty but unparseable', async () => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc.querySelectorAll('user-query, model-response, bard-mode-switcher, button[data-test-id="bard-mode-menu-button"]').forEach(n => n.remove());
    const btn = doc.createElement('button');
    btn.setAttribute('data-test-id', 'bard-mode-menu-button');
    btn.setAttribute('aria-label', '打开模式选择器，当前模式为“Neon”');
    const primary = doc.createElement('span');
    primary.className = 'picker-primary-text';
    primary.textContent = 'Neon · 任务';
    btn.append(primary);
    doc.querySelector('input-area-v2')!.append(btn);

    let url = 'https://gemini.google.com/app';
    wireSubmitReply(doc, 'fallback aria', 'aria ok', (u) => { url = u; });
    const res = new GeminiAdapter(doc, () => url).sendAndStream('fallback aria', {
      route: { id: null, accountIndex: 0, switchModel: 'neon' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(1200);
    expect(await res).toBe('aria ok');
  });

  it('polls for delayed modelButton() hydration and logs modelButtonCount on missing/duplicate failures', async () => {
    // (a1) Delayed hydration: button appears 400ms after input is ready
    const doc1 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc1.querySelectorAll('user-query, model-response, bard-mode-switcher, button[data-test-id="bard-mode-menu-button"]').forEach(n => n.remove());
    let url1 = 'https://gemini.google.com/app';
    wireSubmitReply(doc1, 'delayed btn', 'hydrated ok', (u) => { url1 = u; });
    setTimeout(() => {
      const btn = doc1.createElement('button');
      btn.setAttribute('data-test-id', 'bard-mode-menu-button');
      btn.setAttribute('aria-label', '打开模式选择器，当前模式为“氦 高”');
      const p = doc1.createElement('span');
      p.className = 'picker-primary-text';
      p.textContent = '氦';
      const s = doc1.createElement('span');
      s.className = 'picker-secondary-text';
      s.textContent = '高';
      btn.append(p, doc1.createTextNode(' '), s);
      doc1.querySelector('input-area-v2')!.append(btn);
    }, 400);
    const res1 = new GeminiAdapter(doc1, () => url1).sendAndStream('delayed btn', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(1500);
    expect(await res1).toBe('hydrated ok');

    // (a2) Persistently missing -> modelButtonCount: 0
    const doc2 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc2.querySelectorAll('user-query, model-response, bard-mode-switcher, button[data-test-id="bard-mode-menu-button"]').forEach(n => n.remove());
    const sendClick2 = wireSubmitReply(doc2, 'missing btn', 'nope', () => undefined);
    const res2 = new GeminiAdapter(doc2, () => 'https://gemini.google.com/app').sendAndStream('missing btn', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    const check2 = expect(res2).rejects.toMatchObject({
      code: 'MODEL_SWITCH_UNSUPPORTED',
      diagnostics: expect.objectContaining({
        reason: 'model_button_missing',
        modelButtonCount: 0,
        modelButtonDisabled: null
      })
    });
    await vi.advanceTimersByTimeAsync(3500);
    await check2;
    expect(sendClick2).not.toHaveBeenCalled();

    // (a3) Persistently duplicate -> modelButtonCount: 2
    const doc3 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc3.querySelectorAll('user-query, model-response, bard-mode-switcher, button[data-test-id="bard-mode-menu-button"]').forEach(n => n.remove());
    for (let i = 0; i < 2; i++) {
      const btn = doc3.createElement('button');
      btn.setAttribute('data-test-id', 'bard-mode-menu-button');
      btn.textContent = '氦 高';
      doc3.querySelector('input-area-v2')!.append(btn);
    }
    const sendClick3 = wireSubmitReply(doc3, 'dup btn', 'nope', () => undefined);
    const res3 = new GeminiAdapter(doc3, () => 'https://gemini.google.com/app').sendAndStream('dup btn', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    const check3 = expect(res3).rejects.toMatchObject({
      code: 'MODEL_SWITCH_UNSUPPORTED',
      diagnostics: expect.objectContaining({
        reason: 'model_button_missing',
        modelButtonCount: 2,
        modelButtonDisabled: null
      })
    });
    await vi.advanceTimersByTimeAsync(3500);
    await check3;
    expect(sendClick3).not.toHaveBeenCalled();
  });

  it('waits for async hover-open thinking_level submenu without clicking, falls back to click after hover timeout, and logs safe timeout diagnostics', async () => {
    const buildHoverFixture = (
      doc: Document,
      mode: 'hover-opens' | 'click-opens' | 'stuck'
    ) => {
      doc.querySelectorAll('user-query, model-response, bard-mode-switcher, button[data-test-id="bard-mode-menu-button"]').forEach(n => n.remove());
      const btn = doc.createElement('button');
      btn.setAttribute('data-test-id', 'bard-mode-menu-button');
      btn.setAttribute('aria-haspopup', 'true');
      btn.setAttribute('aria-expanded', 'false');
      btn.setAttribute('aria-controls', 'hover-main-menu');
      const render = (lvl: string) => {
        const p = doc.createElement('span');
        p.className = 'picker-primary-text';
        p.textContent = '氦';
        const s = doc.createElement('span');
        s.className = 'picker-secondary-text';
        s.textContent = lvl;
        btn.replaceChildren(p, doc.createTextNode(' '), s);
        btn.setAttribute('aria-label', `打开模式选择器，当前模式为“氦 ${lvl}”`);
      };
      render('低');
      doc.querySelector('input-area-v2')!.append(btn);

      const mainMenu = doc.createElement('gem-menu');
      mainMenu.setAttribute('role', 'menu');
      mainMenu.id = 'hover-main-menu';
      const trigger = doc.createElement('gem-menu-item');
      trigger.setAttribute('value', 'thinking_level');
      trigger.setAttribute('role', 'menuitem');
      trigger.setAttribute('aria-haspopup', 'true');
      trigger.setAttribute('aria-expanded', 'false');
      trigger.setAttribute('aria-controls', 'hover-submenu');
      trigger.textContent = '思考等级';
      mainMenu.append(trigger);

      const submenu = doc.createElement('gem-menu');
      submenu.setAttribute('role', 'menu');
      submenu.id = 'hover-submenu';
      const highItem = doc.createElement('gem-menu-item');
      highItem.setAttribute('role', 'menuitemradio');
      const hl = doc.createElement('span');
      hl.className = 'label';
      hl.textContent = '高';
      highItem.append(hl);
      submenu.append(highItem);

      let triggerClicks = 0;
      let hoverEvents = 0;
      const openSubmenu = () => {
        trigger.setAttribute('aria-expanded', 'true');
        mainMenu.append(submenu);
      };
      btn.addEventListener('click', () => {
        btn.setAttribute('aria-expanded', 'true');
        doc.body.append(mainMenu);
      });
      trigger.addEventListener('mouseenter', () => {
        hoverEvents++;
        if (mode === 'hover-opens') {
          setTimeout(openSubmenu, 150);
        }
      });
      trigger.addEventListener('click', () => {
        triggerClicks++;
        if (mode === 'hover-opens') {
          // A spurious click during async hover open would toggle it shut!
          submenu.remove();
          trigger.setAttribute('aria-expanded', 'false');
        } else if (mode === 'click-opens') {
          openSubmenu();
        }
      });
      highItem.addEventListener('click', () => {
        render('高');
        submenu.remove();
        mainMenu.remove();
        trigger.setAttribute('aria-expanded', 'false');
        btn.setAttribute('aria-expanded', 'false');
      });
      doc.addEventListener('keydown', (e) => {
        if ((e as KeyboardEvent).key === 'Escape') {
          submenu.remove();
          mainMenu.remove();
          btn.setAttribute('aria-expanded', 'false');
        }
      });
      return { getTriggerClicks: () => triggerClicks, getHoverEvents: () => hoverEvents };
    };

    // (b) Async hover open at 150ms succeeds with 0 clicks on trigger
    const doc1 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const fx1 = buildHoverFixture(doc1, 'hover-opens');
    let url1 = 'https://gemini.google.com/app';
    wireSubmitReply(doc1, 'hover open', 'hover ok', (u) => { url1 = u; });
    const res1 = new GeminiAdapter(doc1, () => url1).sendAndStream('hover open', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(1500);
    expect(await res1).toBe('hover ok');
    expect(fx1.getHoverEvents()).toBe(1);
    expect(fx1.getTriggerClicks()).toBe(0);

    // (c) Hover does not open -> falls back to reliableClick(trigger) once after hover wait
    const doc2 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const fx2 = buildHoverFixture(doc2, 'click-opens');
    let url2 = 'https://gemini.google.com/app';
    wireSubmitReply(doc2, 'click fallback', 'click ok', (u) => { url2 = u; });
    const res2 = new GeminiAdapter(doc2, () => url2).sendAndStream('click fallback', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(await res2).toBe('click ok');
    expect(fx2.getHoverEvents()).toBe(1);
    expect(fx2.getTriggerClicks()).toBe(1);

    // (d) Neither hover nor click opens submenu -> thinking_level_menu_timeout with safe diagnostics
    const doc3 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    buildHoverFixture(doc3, 'stuck');
    const sendClick3 = wireSubmitReply(doc3, 'stuck submenu', 'nope', () => undefined);
    const res3 = new GeminiAdapter(doc3, () => 'https://gemini.google.com/app').sendAndStream('stuck submenu', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    const check3 = expect(res3).rejects.toMatchObject({
      code: 'MODEL_SWITCH_UNSUPPORTED',
      diagnostics: expect.objectContaining({
        reason: 'thinking_level_menu_timeout',
        selected: false,
        menuFound: true,
        menuAlreadyOpen: false,
        triggerRevealed: true,
        triggerAriaExpanded: false,
        triggerHasControls: true,
        visibleMenuCount: 1
      })
    });
    await vi.advanceTimersByTimeAsync(4000);
    await check3;
    expect(sendClick3).not.toHaveBeenCalled();
  });

  it('opens live nested thinking_level submenu on mouseover (0 clicks) and recovers once from stuck aria-expanded="true"', async () => {
    const buildLiveThinkingFixture = (
      doc: Document,
      opts: {
        initialExpanded?: boolean;
        openOn: 'mouseover' | 'recovery-hover' | 'recovery-click' | 'never';
      }
    ) => {
      doc.querySelectorAll('user-query, model-response, bard-mode-switcher, button[data-test-id="bard-mode-menu-button"]').forEach(n => n.remove());
      const btn = doc.createElement('button');
      btn.setAttribute('data-test-id', 'bard-mode-menu-button');
      btn.setAttribute('aria-haspopup', 'true');
      btn.setAttribute('aria-expanded', 'false');
      btn.setAttribute('aria-controls', 'ng-menu-a6585-1');
      const render = (lvl: string) => {
        const p = doc.createElement('span');
        p.className = 'picker-primary-text';
        p.textContent = '氦';
        const s = doc.createElement('span');
        s.className = 'picker-secondary-text';
        s.textContent = lvl;
        btn.replaceChildren(p, doc.createTextNode(' '), s);
        btn.setAttribute('aria-label', `打开模式选择器，当前模式为“氦 ${lvl}”`);
      };
      render('低');
      doc.querySelector('input-area-v2')!.append(btn);

      const mainMenu = doc.createElement('gem-menu');
      mainMenu.setAttribute('role', 'menu');
      mainMenu.id = 'ng-menu-a6585-1';
      mainMenu.setAttribute('data-visible', 'true');
      const trigger = doc.createElement('gem-menu-item');
      trigger.setAttribute('value', 'thinking_level');
      trigger.setAttribute('role', 'menuitem');
      trigger.setAttribute('aria-haspopup', 'true');
      trigger.setAttribute('aria-expanded', opts.initialExpanded ? 'true' : 'false');
      trigger.textContent = '思考等级';
      mainMenu.append(trigger);

      const submenuWrap = doc.createElement('div');
      submenuWrap.className = 'submenu-container ng-star-inserted';
      const submenu = doc.createElement('gem-menu');
      submenu.setAttribute('role', 'menu');
      submenu.setAttribute('data-visible', 'true');
      submenu.id = 'ng-menu-a6585-2';
      for (const [label, sub] of [['低', '快速、高效'], ['中', '深度适中'], ['高', '超级详尽']] as const) {
        const item = doc.createElement('gem-menu-item');
        item.setAttribute('role', 'menuitemradio');
        const l = doc.createElement('span');
        l.className = 'label';
        l.textContent = label;
        const s = doc.createElement('div');
        s.className = 'sublabel';
        s.textContent = sub;
        item.append(l, s);
        if (label === '高') {
          item.addEventListener('click', () => {
            render('高');
            submenuWrap.remove();
            mainMenu.remove();
            btn.setAttribute('aria-expanded', 'false');
          });
        }
        submenu.append(item);
      }
      submenuWrap.append(submenu);

      const events: string[] = [];
      let triggerClicks = 0;
      const mountSubmenu = () => {
        trigger.setAttribute('aria-expanded', 'true');
        trigger.setAttribute('aria-controls', 'ng-menu-a6585-2');
        mainMenu.append(submenuWrap);
      };
      btn.addEventListener('click', () => {
        btn.setAttribute('aria-expanded', 'true');
        doc.body.append(mainMenu);
      });
      trigger.addEventListener('pointerenter', () => events.push('pointerenter'));
      trigger.addEventListener('mouseenter', () => events.push('mouseenter'));
      trigger.addEventListener('mouseover', (e) => {
        expect(e.bubbles).toBe(true);
        events.push('mouseover');
        if (opts.openOn === 'mouseover' || opts.openOn === 'recovery-hover') {
          mountSubmenu();
        }
      });
      trigger.addEventListener('click', () => {
        triggerClicks++;
        events.push('click');
        if (opts.openOn === 'recovery-click') {
          mountSubmenu();
        }
      });
      doc.addEventListener('keydown', (e) => {
        if ((e as KeyboardEvent).key === 'Escape') {
          submenuWrap.remove();
          mainMenu.remove();
          btn.setAttribute('aria-expanded', 'false');
        }
      });
      return { events, getTriggerClicks: () => triggerClicks };
    };

    // 1. Live structure: ONLY mouseover (bubbles: true) opens nested div.submenu-container > gem-menu (0 clicks)
    const doc1 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const fx1 = buildLiveThinkingFixture(doc1, { openOn: 'mouseover' });
    let url1 = 'https://gemini.google.com/app';
    wireSubmitReply(doc1, 'mouseover open', 'mo ok', (u) => { url1 = u; });
    const res1 = new GeminiAdapter(doc1, () => url1).sendAndStream('mouseover open', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(1200);
    expect(await res1).toBe('mo ok');
    const expectedHover = typeof PointerEvent === 'function'
      ? ['pointerenter', 'mouseenter', 'mouseover']
      : ['mouseenter', 'mouseover'];
    expect(fx1.events).toEqual(expectedHover);
    expect(fx1.getTriggerClicks()).toBe(0);

    // 2. Stuck aria-expanded="true" with no submenu -> waits 250ms, runs 1 recovery hover (succeeds, 0 clicks)
    const doc2 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const fx2 = buildLiveThinkingFixture(doc2, { initialExpanded: true, openOn: 'recovery-hover' });
    let url2 = 'https://gemini.google.com/app';
    wireSubmitReply(doc2, 'recover hover', 'rh ok', (u) => { url2 = u; });
    const res2 = new GeminiAdapter(doc2, () => url2).sendAndStream('recover hover', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(2200);
    expect(await res2).toBe('rh ok');
    expect(fx2.events).toEqual(expectedHover);
    expect(fx2.getTriggerClicks()).toBe(0);

    // 3. Stuck aria-expanded="true" where hover fails -> waits 600ms + 600ms, performs 1 recovery click (capped)
    const doc3 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const fx3 = buildLiveThinkingFixture(doc3, { initialExpanded: true, openOn: 'recovery-click' });
    let url3 = 'https://gemini.google.com/app';
    wireSubmitReply(doc3, 'recover click', 'rc ok', (u) => { url3 = u; });
    const res3 = new GeminiAdapter(doc3, () => url3).sendAndStream('recover click', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(2800);
    expect(await res3).toBe('rc ok');
    expect(fx3.getTriggerClicks()).toBe(1);

    // 4. Stuck aria-expanded="true" that never mounts -> strictly capped at 1 hover sequence + 1 click
    const doc4 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const fx4 = buildLiveThinkingFixture(doc4, { initialExpanded: true, openOn: 'never' });
    const sendClick4 = wireSubmitReply(doc4, 'never mounts', 'nope', () => undefined);
    const res4 = new GeminiAdapter(doc4, () => 'https://gemini.google.com/app').sendAndStream('never mounts', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    const check4 = expect(res4).rejects.toMatchObject({
      code: 'MODEL_SWITCH_UNSUPPORTED',
      diagnostics: expect.objectContaining({
        reason: 'thinking_level_menu_timeout',
        triggerRevealed: true,
        hoverSent: false,
        clickFallbackSent: false,
        recoveryHoverSent: true,
        recoveryClickSent: true,
        triggerClickCount: 1,
        triggerTag: 'gem-menu-item',
        triggerMatchSource: 'byValue',
        triggerAriaExpanded: true,
        triggerHasControls: false,
        visibleMenuCount: 1
      })
    });
    await vi.advanceTimersByTimeAsync(4000);
    await check4;
    expect(fx4.events).toEqual([...expectedHover, 'click']);
    expect(fx4.getTriggerClicks()).toBe(1);
    expect(sendClick4).not.toHaveBeenCalled();
  });

  it('polls for cold-hydrated task toggle (1200ms), skips toggle stall on chat without toggle, avoids premature click at 350ms hover, and caps total trigger clicks at 1', async () => {
    // 1. Task mode toggle hydrates at 1200ms after inputCount=1 -> succeeds cleanly
    const doc1 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc1.querySelectorAll('user-query, model-response, bard-mode-switcher, button[data-test-id="bard-mode-menu-button"]').forEach(n => n.remove());
    let url1 = 'https://gemini.google.com/app';
    wireSubmitReply(doc1, 'cold task', 'cold task ok', (u) => { url1 = u; });
    setTimeout(() => {
      buildNewChatModeFixture(doc1, 'chat', '氦', '高');
    }, 1200);
    const res1 = new GeminiAdapter(doc1, () => url1).sendAndStream('cold task', {
      route: { id: null, accountIndex: 0, newChatMode: 'task', switchModel: 'neon' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(2500);
    expect(await res1).toBe('cold task ok');

    // 2. Chat mode waits for modelButton hydration (1000ms) and honors toggle when both appear together
    const doc2 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc2.querySelectorAll('user-query, model-response, bard-mode-switcher, button[data-test-id="bard-mode-menu-button"]').forEach(n => n.remove());
    let url2 = 'https://gemini.google.com/app';
    wireSubmitReply(doc2, 'cold chat', 'cold chat ok', (u) => { url2 = u; });
    let chatToggleClicks = 0;
    setTimeout(() => {
      const fx = buildNewChatModeFixture(doc2, 'task', '氦', '高');
      fx.chatBtn.addEventListener('click', () => { chatToggleClicks++; });
    }, 1000);
    const res2 = new GeminiAdapter(doc2, () => url2).sendAndStream('cold chat', {
      route: { id: null, accountIndex: 0, newChatMode: 'chat' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(await res2).toBe('cold chat ok');
    expect(chatToggleClicks).toBe(1);

    // 3. hoverWaitMs=600ms: submenu opening at 350ms after mouseover succeeds with 0 clicks
    const doc3 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc3.querySelectorAll('user-query, model-response, bard-mode-switcher, button[data-test-id="bard-mode-menu-button"]').forEach(n => n.remove());
    const btn3 = doc3.createElement('button');
    btn3.setAttribute('data-test-id', 'bard-mode-menu-button');
    btn3.setAttribute('aria-expanded', 'false');
    btn3.setAttribute('aria-controls', 'slow-hover-main');
    const renderBtn3 = (lvl: string) => {
      const p = doc3.createElement('span');
      p.className = 'picker-primary-text';
      p.textContent = '氦';
      const s = doc3.createElement('span');
      s.className = 'picker-secondary-text';
      s.textContent = lvl;
      btn3.replaceChildren(p, doc3.createTextNode(' '), s);
      btn3.setAttribute('aria-label', `打开模式选择器，当前模式为“氦 ${lvl}”`);
    };
    renderBtn3('低');
    doc3.querySelector('input-area-v2')!.append(btn3);
    const main3 = doc3.createElement('gem-menu');
    main3.setAttribute('role', 'menu');
    main3.id = 'slow-hover-main';
    const trig3 = doc3.createElement('gem-menu-item');
    trig3.setAttribute('value', 'thinking_level');
    trig3.setAttribute('role', 'menuitem');
    trig3.setAttribute('aria-expanded', 'false');
    trig3.setAttribute('aria-controls', 'slow-hover-sub');
    trig3.textContent = '思考等级';
    main3.append(trig3);
    const sub3 = doc3.createElement('gem-menu');
    sub3.setAttribute('role', 'menu');
    sub3.id = 'slow-hover-sub';
    const high3 = doc3.createElement('gem-menu-item');
    high3.setAttribute('role', 'menuitemradio');
    const hl3 = doc3.createElement('span');
    hl3.className = 'label';
    hl3.textContent = '高';
    high3.append(hl3);
    sub3.append(high3);
    let clicks3 = 0;
    btn3.addEventListener('click', () => { btn3.setAttribute('aria-expanded', 'true'); doc3.body.append(main3); });
    trig3.addEventListener('mouseover', () => {
      setTimeout(() => { trig3.setAttribute('aria-expanded', 'true'); main3.append(sub3); }, 350);
    });
    trig3.addEventListener('click', () => { clicks3++; });
    high3.addEventListener('click', () => { renderBtn3('高'); sub3.remove(); main3.remove(); btn3.setAttribute('aria-expanded', 'false'); });
    let url3 = 'https://gemini.google.com/app';
    wireSubmitReply(doc3, 'hover 350ms', 'hover350 ok', (u) => { url3 = u; });
    const res3 = new GeminiAdapter(doc3, () => url3).sendAndStream('hover 350ms', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(1500);
    expect(await res3).toBe('hover350 ok');
    expect(clicks3).toBe(0);

    // 4. First click flips aria-expanded="true" without submenu -> recovery hovers once, NEVER clicks a second time!
    const doc4 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc4.querySelectorAll('user-query, model-response, bard-mode-switcher, button[data-test-id="bard-mode-menu-button"]').forEach(n => n.remove());
    const btn4 = doc4.createElement('button');
    btn4.setAttribute('data-test-id', 'bard-mode-menu-button');
    btn4.setAttribute('aria-expanded', 'false');
    btn4.setAttribute('aria-controls', 'cap-click-main');
    const p4 = doc4.createElement('span');
    p4.className = 'picker-primary-text';
    p4.textContent = '氦';
    const s4 = doc4.createElement('span');
    s4.className = 'picker-secondary-text';
    s4.textContent = '低';
    btn4.append(p4, doc4.createTextNode(' '), s4);
    doc4.querySelector('input-area-v2')!.append(btn4);
    const main4 = doc4.createElement('gem-menu');
    main4.setAttribute('role', 'menu');
    main4.id = 'cap-click-main';
    const trig4 = doc4.createElement('gem-menu-item');
    trig4.setAttribute('value', 'thinking_level');
    trig4.setAttribute('role', 'menuitem');
    trig4.setAttribute('aria-expanded', 'false');
    trig4.textContent = '思考等级';
    main4.append(trig4);
    let clicks4 = 0;
    btn4.addEventListener('click', () => { btn4.setAttribute('aria-expanded', 'true'); doc4.body.append(main4); });
    trig4.addEventListener('click', () => {
      clicks4++;
      trig4.setAttribute('aria-expanded', trig4.getAttribute('aria-expanded') === 'true' ? 'false' : 'true');
    });
    const sendClick4 = wireSubmitReply(doc4, 'cap click', 'nope', () => undefined);
    const res4 = new GeminiAdapter(doc4, () => 'https://gemini.google.com/app').sendAndStream('cap click', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    const check4 = expect(res4).rejects.toMatchObject({
      code: 'MODEL_SWITCH_UNSUPPORTED',
      diagnostics: expect.objectContaining({
        reason: 'thinking_level_menu_timeout',
        hoverSent: true,
        clickFallbackSent: true,
        recoveryHoverSent: true,
        recoveryClickSent: false,
        triggerClickCount: 1,
        triggerAriaExpanded: true,
        triggerTag: 'gem-menu-item',
        triggerMatchSource: 'byValue'
      })
    });
    await vi.advanceTimersByTimeAsync(4000);
    await check4;
    expect(clicks4).toBe(1);
    expect(sendClick4).not.toHaveBeenCalled();
  });

  it('supports compact 520x760 inline thinking_level accordion (0-wait 1-click, 0-click when pre-expanded, 1-click cap on missing items, and Gemini Helium label parsing)', async () => {
    const buildAccordionFixture = (
      doc: Document,
      opts: { initialExpanded?: boolean; expandOnClick?: boolean; initialLevel?: '低' | '中' | '高' }
    ) => {
      doc.querySelectorAll('user-query, model-response, bard-mode-switcher, button[data-test-id="bard-mode-menu-button"]').forEach(n => n.remove());
      let currentLevel = opts.initialLevel ?? '低';

      // Compact-width top-bar button without data-test-id, inside bard-mode-switcher.
      const switcher = doc.createElement('bard-mode-switcher');
      const btn = doc.createElement('button');
      btn.setAttribute('aria-haspopup', 'true');
      btn.setAttribute('aria-expanded', 'false');
      const renderBtn = () => {
        const p = doc.createElement('span');
        p.className = 'picker-primary-text';
        p.textContent = 'Gemini Helium';
        const s = doc.createElement('span');
        s.className = 'picker-secondary-text';
        s.textContent = currentLevel;
        btn.replaceChildren(p, doc.createTextNode(' '), s);
        btn.setAttribute('aria-label', `打开模式选择器，当前模式为“Gemini Helium”`);
      };
      renderBtn();
      switcher.append(btn);
      doc.querySelector('input-area-v2')!.append(switcher);

      const mainMenu = doc.createElement('gem-menu');
      mainMenu.setAttribute('role', 'menu');
      // Sibling model items inside mainMenu must NEVER be matched as thinking_level items.
      const modelHelium = doc.createElement('gem-menu-item');
      modelHelium.setAttribute('role', 'menuitemradio');
      modelHelium.setAttribute('data-mode-id', '56fdd199312815e2');
      modelHelium.textContent = '日常帮助 氦';
      const modelNeon = doc.createElement('gem-menu-item');
      modelNeon.setAttribute('role', 'menuitemradio');
      modelNeon.setAttribute('data-mode-id', 'e6fa609c3fa255c0');
      modelNeon.textContent = '更深入的分析 Neon';

      const trigger = doc.createElement('gem-menu-item');
      trigger.setAttribute('value', 'thinking_level');
      trigger.className = 'expandable ng-star-inserted';
      trigger.setAttribute('role', 'menuitem');
      trigger.setAttribute('aria-haspopup', 'false');
      trigger.setAttribute('aria-expanded', opts.initialExpanded ? 'true' : 'false');
      const trigLabel = doc.createElement('span');
      trigLabel.className = 'label';
      trigLabel.textContent = '思考等级';
      trigger.append(trigLabel);

      let triggerClicks = 0;
      let hoverEvents = 0;
      const mountInlineOptions = () => {
        for (const [lvl, sub] of [['低', '快速、高效'], ['中', '深度适中'], ['高', '超级详尽']] as const) {
          const item = doc.createElement('gem-menu-item');
          item.setAttribute('role', 'menuitemradio');
          item.setAttribute('aria-haspopup', 'false');
          item.textContent = `${lvl} ${sub}`;
          item.addEventListener('click', (e) => {
            e.stopPropagation();
            currentLevel = lvl;
            renderBtn();
            mainMenu.remove();
            btn.setAttribute('aria-expanded', 'false');
          });
          trigger.append(item);
        }
      };
      if (opts.initialExpanded && opts.expandOnClick !== false) {
        mountInlineOptions();
      }
      mainMenu.append(modelHelium, modelNeon, trigger);

      btn.addEventListener('click', () => {
        btn.setAttribute('aria-expanded', 'true');
        doc.body.append(mainMenu);
      });
      trigger.addEventListener('mouseover', () => { hoverEvents++; });
      trigger.addEventListener('click', () => {
        triggerClicks++;
        const nextExpanded = trigger.getAttribute('aria-expanded') !== 'true';
        trigger.setAttribute('aria-expanded', String(nextExpanded));
        if (opts.expandOnClick !== false && nextExpanded) {
          mountInlineOptions();
        }
      });
      doc.addEventListener('keydown', (e) => {
        if ((e as KeyboardEvent).key === 'Escape') {
          mainMenu.remove();
          btn.setAttribute('aria-expanded', 'false');
        }
      });
      return { btn, getTriggerClicks: () => triggerClicks, getHoverEvents: () => hoverEvents };
    };

    // (a) Collapsed inline accordion: skips 600ms hover wait, clicks once, selects high from inline children
    const doc1 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const fx1 = buildAccordionFixture(doc1, { initialExpanded: false, expandOnClick: true });
    let url1 = 'https://gemini.google.com/app';
    wireSubmitReply(doc1, 'accordion high', 'acc high ok', (u) => { url1 = u; });
    const res1 = new GeminiAdapter(doc1, () => url1).sendAndStream('accordion high', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(1200);
    expect(await res1).toBe('acc high ok');
    expect(fx1.getHoverEvents()).toBe(0);
    expect(fx1.getTriggerClicks()).toBe(1);

    // (b) Already-expanded inline accordion with visible items: 0 clicks (never closes it!)
    const doc2 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const fx2 = buildAccordionFixture(doc2, { initialExpanded: true, expandOnClick: true });
    let url2 = 'https://gemini.google.com/app';
    wireSubmitReply(doc2, 'accordion preopen', 'acc preopen ok', (u) => { url2 = u; });
    const res2 = new GeminiAdapter(doc2, () => url2).sendAndStream('accordion preopen', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'medium' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(1200);
    expect(await res2).toBe('acc preopen ok');
    expect(fx2.getHoverEvents()).toBe(0);
    expect(fx2.getTriggerClicks()).toBe(0);

    // (c) Click flips aria-expanded="true" with no inline children -> timeout with triggerClickCount=1 (never toggles closed)
    const doc3 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    const fx3 = buildAccordionFixture(doc3, { initialExpanded: false, expandOnClick: false });
    const sendClick3 = wireSubmitReply(doc3, 'accordion stuck', 'nope', () => undefined);
    const res3 = new GeminiAdapter(doc3, () => 'https://gemini.google.com/app').sendAndStream('accordion stuck', {
      route: { id: null, accountIndex: 0, switchModel: 'helium', thinkingLevel: 'high' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    const check3 = expect(res3).rejects.toMatchObject({
      code: 'MODEL_SWITCH_UNSUPPORTED',
      diagnostics: expect.objectContaining({
        reason: 'thinking_level_menu_timeout',
        hoverSent: false,
        clickFallbackSent: true,
        triggerClickCount: 1,
        triggerAriaExpanded: true,
        triggerHasControls: false,
        triggerTag: 'gem-menu-item',
        triggerMatchSource: 'byValue',
        visibleMenuCount: 1
      })
    });
    await vi.advanceTimersByTimeAsync(4000);
    await check3;
    expect(fx3.getHoverEvents()).toBe(0);
    expect(fx3.getTriggerClicks()).toBe(1);
    expect(sendClick3).not.toHaveBeenCalled();

    // Verify compact top-bar aria-label "打开模式选择器，当前模式为“Gemini Helium”" parses as helium with 0 clicks
    const doc4 = new DOMParser().parseFromString(geminiHtml, 'text/html');
    doc4.querySelectorAll('user-query, model-response, bard-mode-switcher, button[data-test-id="bard-mode-menu-button"]').forEach(n => n.remove());
    const btn4 = doc4.createElement('button');
    btn4.setAttribute('aria-label', '打开模式选择器，当前模式为“Gemini Helium”');
    const sw4 = doc4.createElement('bard-mode-switcher');
    sw4.append(btn4);
    doc4.querySelector('input-area-v2')!.append(sw4);
    let url4 = 'https://gemini.google.com/app';
    wireSubmitReply(doc4, 'compact label', 'compact ok', (u) => { url4 = u; });
    const res4 = new GeminiAdapter(doc4, () => url4).sendAndStream('compact label', {
      route: { id: null, accountIndex: 0, switchModel: 'helium' },
      newChat: true,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      humanDelayRange: [10, 10],
      throttleMs: 20,
      completionStableMs: 80
    });
    await vi.advanceTimersByTimeAsync(1200);
    expect(await res4).toBe('compact ok');
  });
});
