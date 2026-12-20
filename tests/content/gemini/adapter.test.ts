import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import geminiHtml from '../../fixtures/gemini-dom.html?raw';
import { detectAuthAndErrorState, extractCleanMarkdown } from '../../../src/content/gemini/extractor';
import { injectTextAndVerify, randomDelayMs } from '../../../src/content/gemini/human-sim';
import { GeminiAdapter, GeminiAdapterError } from '../../../src/content/gemini/adapter';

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
      code: 'PAGE_UNRESPONSIVE'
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

  it.each(['redirect', 'missing history', 'wrong account', 'draft'])('does not click on %s', async reason => {
    const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
    let url = base + '/' + id;
    if (reason === 'wrong account') url = url.replace('/app', '/u/2/app');
    if (reason === 'missing history') doc.querySelector('model-response')!.remove();
    if (reason === 'draft') doc.querySelector('.ql-editor')!.textContent = 'unfinished';
    const click = vi.fn();
    doc.querySelector('.send-button')!.addEventListener('click', click);
    const result = new GeminiAdapter(doc, () => url).sendAndStream('hello', options());
    const check = expect(result).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
    if (reason === 'redirect') url = base;
    await vi.advanceTimersByTimeAsync(11000);
    await check;
    expect(click).not.toHaveBeenCalled();
  });
});
