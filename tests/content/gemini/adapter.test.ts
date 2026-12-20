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
});
