import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GeminiAdapter,
  MEDIA_INTENT_RE,
  classifyPromptMediaIntent
} from '../../../src/content/gemini/adapter';
import {
  MEDIA_PLACEHOLDER_TEXT_RE,
  VIDEO_GENERATING_TEXT_RE,
  classifyPendingMediaSource
} from '../../../src/content/gemini/attachments';
import type { CompletionGateDiagnostics } from '../../../src/shared/types';

function makeChatDoc(turnsHtml = '', includeStop = true): Document {
  return new DOMParser().parseFromString(
    `<main>
      <bard-mode-switcher><button>Gemini Pro Thinking</button></bard-mode-switcher>
      <infinite-scroller>${turnsHtml}</infinite-scroller>
      <input-area-v2>
        <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
        <button class="send-button" aria-label="Send message">Send</button>
        ${includeStop ? '<button class="stop-button" aria-label="Stop response">Stop</button>' : ''}
      </input-area-v2>
    </main>`,
    'text/html'
  );
}

describe('B4: hasEndActionBar under infinite-scroller virtualization', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('completes when virtualization removes earlier turns (global action count <= baseline)', async () => {
    // Baseline has 2 completed turns with message-actions (baselineActionCount = 2).
    const doc = makeChatDoc(
      `
      <model-response id="turn-1">
        <message-content><p>Old 1</p></message-content>
        <message-actions><button aria-label="Copy response">Copy</button></message-actions>
      </model-response>
      <model-response id="turn-2">
        <message-content><p>Old 2</p></message-content>
        <message-actions><button aria-label="Copy response">Copy</button></message-actions>
      </model-response>
      `,
      true
    );

    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/app/2ea905a6947d9480');
    const gates: CompletionGateDiagnostics[] = [];
    const promise = adapter.sendAndStream('总结一下今天的安排', {
      newChat: false,
      onDelta: (_t, gate) => {
        if (gate) gates.push(gate);
      },
      onGateUpdate: (gate) => gates.push(gate),
      signal: new AbortController().signal,
      completionStableMs: 200,
      throttleMs: 50,
      humanDelayRange: [10, 10]
    });

    await vi.advanceTimersByTimeAsync(50);

    // Virtualizer unmounts turn-1 and turn-2 while mounting new turn-3!
    // Global visible message-actions count drops from 2 -> 1 (<= baselineActionCount).
    doc.querySelector('#turn-1')?.remove();
    doc.querySelector('#turn-2')?.remove();
    const scroller = doc.querySelector('infinite-scroller')!;
    const turn3 = doc.createElement('model-response');
    turn3.id = 'turn-3';
    const content = doc.createElement('message-content');
    content.textContent = '新的回答内容';
    turn3.appendChild(content);
    scroller.appendChild(turn3);

    // While stop button is visible and turn-3 has no action bar yet -> must NOT resolve.
    let settled = false;
    void promise.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(400);
    expect(settled).toBe(false);

    // Now stop disappears and turn-3 mounts its own message-actions (global count = 1 < baseline 2!).
    doc.querySelector('.stop-button')?.remove();
    const actions = doc.createElement('message-actions');
    const copyBtn = doc.createElement('button');
    copyBtn.setAttribute('aria-label', 'Copy response');
    actions.appendChild(copyBtn);
    turn3.appendChild(actions);

    await vi.advanceTimersByTimeAsync(400);
    expect(await promise).toBe('新的回答内容');
    expect(gates.some((g) => g.phase === 'streaming' && g.stopVisible)).toBe(true);
    expect(gates.some((g) => g.phase === 'streaming' && !g.stopVisible && g.actionBarPresent)).toBe(
      true
    );
    expect(gates.some((g) => g.phase === 'extracting' && g.actionBarPresent)).toBe(true);
  });

  it('does not treat an existing turn action bar as completion before a new response mounts', async () => {
    const doc = makeChatDoc(
      `
      <model-response id="turn-1">
        <message-content><p>Old 1</p></message-content>
        <message-actions><button aria-label="Copy response">Copy</button></message-actions>
      </model-response>
      `,
      false
    );
    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/app');
    let settled = false;
    const promise = adapter.sendAndStream('新问题', {
      newChat: false,
      onDelta: () => undefined,
      signal: new AbortController().signal,
      completionStableMs: 100,
      throttleMs: 50,
      pageResponseTimeoutMs: 500,
      humanDelayRange: [10, 10]
    });
    const rejection = expect(promise).rejects.toMatchObject({ code: 'PAGE_UNRESPONSIVE' });
    promise.then(
      () => {
        settled = true;
      },
      () => undefined
    );

    await vi.advanceTimersByTimeAsync(600);
    expect(settled).toBe(false);
    await rejection;
  });
});

describe('B5: tightened media regexes, mediaMatchSource, and videoWaitPending', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects radar/topic prose in MEDIA_INTENT_RE and matches direct creation prompts', () => {
    const negativePrompts = [
      '本周 AI 雷达：帮我生成一份选题汇总，重点关注 AI 视频和 Veo 3 动态',
      '帮我生成本周 AI 视频行业趋势分析报告',
      '请生成一份报告，分析今年视频生成与图片生成市场的发展趋势',
      '生成一段介绍视频模型的文字',
      'Summarize recent AI radar topics about Veo, video generation, and generated images',
      'Explain how Veo compares with other video models'
    ];
    for (const p of negativePrompts) {
      expect(MEDIA_INTENT_RE.test(p), `should NOT match: ${p}`).toBe(false);
      expect(classifyPromptMediaIntent(p), `intent should be none: ${p}`).toBe('none');
    }

    const positiveImagePrompts = [
      '生成一张绿色圆形图标',
      '只生成一张图，不要文字',
      '生成一张猫图',
      'Create a green circular icon',
      'Generate an image of a mountain lake'
    ];
    for (const p of positiveImagePrompts) {
      expect(MEDIA_INTENT_RE.test(p), `should match: ${p}`).toBe(true);
      expect(classifyPromptMediaIntent(p), `intent should be image: ${p}`).toBe('image');
    }

    const positiveVideoPrompts = [
      '帮我生成一段10秒视频',
      '请生成一条视频：一只猫在沙滩奔跑',
      '生成一个竖屏短视频',
      'Generate a 10s video of a cat'
    ];
    for (const p of positiveVideoPrompts) {
      expect(MEDIA_INTENT_RE.test(p), `should match: ${p}`).toBe(true);
      expect(classifyPromptMediaIntent(p), `intent should be video: ${p}`).toBe('video');
    }
  });

  it('tightens MEDIA_PLACEHOLDER_TEXT_RE and VIDEO_GENERATING_TEXT_RE and classifies mediaMatchSource', () => {
    const negativeTexts = [
      'The environment is ready (准备就绪) and logs were generated while generating metrics.',
      '图片有 PNG 和 WebP 等格式，在浏览器中按需加载。',
      '视频在弱网环境下可能需要几分钟缓冲才能播放。',
      'AI 雷达：Veo 视频生成工具目前处于生成中状态。'
    ];
    for (const t of negativeTexts) {
      expect(MEDIA_PLACEHOLDER_TEXT_RE.test(t), `placeholder should NOT match: ${t}`).toBe(false);
      expect(VIDEO_GENERATING_TEXT_RE.test(t), `video generating should NOT match: ${t}`).toBe(
        false
      );
    }

    expect(MEDIA_PLACEHOLDER_TEXT_RE.test('正在生成图片，请稍候')).toBe(true);
    expect(MEDIA_PLACEHOLDER_TEXT_RE.test('图片准备就绪')).toBe(true);
    expect(MEDIA_PLACEHOLDER_TEXT_RE.test('Generating your image')).toBe(true);
    expect(MEDIA_PLACEHOLDER_TEXT_RE.test('Your video is ready')).toBe(true);
    expect(
      VIDEO_GENERATING_TEXT_RE.test('正在生成视频，这可能需要几分钟时间，请稍后回来查看完成状态。')
    ).toBe(true);

    // classifyPendingMediaSource distinguishes dom_node, video_state, placeholder_text, none
    const docNone = new DOMParser().parseFromString(
      '<model-response><message-content><p>Veo 方案已准备就绪，generated report.</p></message-content></model-response>',
      'text/html'
    );
    expect(classifyPendingMediaSource(docNone.querySelector('model-response')!)).toBe('none');

    const docPlaceholder = new DOMParser().parseFromString(
      '<model-response><message-content><p>正在生成图片，请稍候</p></message-content></model-response>',
      'text/html'
    );
    expect(classifyPendingMediaSource(docPlaceholder.querySelector('model-response')!)).toBe(
      'placeholder_text'
    );

    const docVideoText = new DOMParser().parseFromString(
      '<model-response><message-content><p>正在生成视频，请稍候</p></message-content></model-response>',
      'text/html'
    );
    expect(classifyPendingMediaSource(docVideoText.querySelector('model-response')!)).toBe(
      'video_state'
    );

    const docDomNode = new DOMParser().parseFromString(
      '<model-response><message-content><video></video></message-content></model-response>',
      'text/html'
    );
    expect(classifyPendingMediaSource(docDomNode.querySelector('model-response')!)).toBe(
      'dom_node'
    );
  });

  it('does not hold text-only radar prose until 120s timeout even if reply mentions video generating text', async () => {
    const doc = makeChatDoc('', true);
    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/app');
    const onAttachmentStatus = vi.fn();
    const onAttachmentError = vi.fn();

    const promise = adapter.sendAndStream(
      '本周 AI 雷达：帮我生成一份选题汇总，重点关注 AI 视频和 Veo 3 动态',
      {
        newChat: false,
        onDelta: () => undefined,
        onAttachmentStatus,
        onAttachmentError,
        signal: new AbortController().signal,
        completionStableMs: 200,
        throttleMs: 50,
        taskTimeoutMs: 120_000,
        humanDelayRange: [10, 10]
      }
    );

    await vi.advanceTimersByTimeAsync(50);
    const scroller = doc.querySelector('infinite-scroller')!;
    const modelResp = doc.createElement('model-response');
    const content = doc.createElement('message-content');
    // Text quotes Gemini's video status phrase, with NO <video> DOM node and NO video-gen prompt intent.
    content.textContent = '行业观察：某些产品会显示“正在生成视频”，用户需等待准备就绪。';
    const actions = doc.createElement('message-actions');
    const copyBtn = doc.createElement('button');
    copyBtn.setAttribute('aria-label', 'Copy response');
    actions.appendChild(copyBtn);
    modelResp.append(content, actions);
    scroller.appendChild(modelResp);
    doc.querySelector('.stop-button')?.remove();

    // Must settle quickly after completionStableMs — NOT wait 120s!
    await vi.advanceTimersByTimeAsync(500);
    const text = await promise;
    expect(text).toContain('行业观察');
    expect(onAttachmentStatus).toHaveBeenCalledWith('none');
    expect(onAttachmentError).not.toHaveBeenCalled();
  });

  it('still waits for real empty <video> DOM node even without video-generation prompt intent', async () => {
    const doc = makeChatDoc('', true);
    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/app');
    let settled = false;

    const promise = adapter
      .sendAndStream('给我一点灵感', {
        newChat: false,
        onDelta: () => undefined,
        signal: new AbortController().signal,
        completionStableMs: 200,
        throttleMs: 50,
        taskTimeoutMs: 30_000,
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
    content.textContent = '正在准备';
    const video = doc.createElement('video');
    content.appendChild(video);
    const actions = doc.createElement('message-actions');
    const copyBtn = doc.createElement('button');
    copyBtn.setAttribute('aria-label', 'Copy response');
    actions.appendChild(copyBtn);
    modelResp.append(content, actions);
    scroller.appendChild(modelResp);
    doc.querySelector('.stop-button')?.remove();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(settled).toBe(false);

    // Mount video src and let it finish (abort/cleanup not needed if source ready)
    video.setAttribute('src', 'data:video/mp4;base64,AAAA');
    await vi.advanceTimersByTimeAsync(500);
    await promise;
    expect(settled).toBe(true);
  });
});
