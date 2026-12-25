// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GeminiAdapter, GeminiAdapterError } from '../../../src/content/gemini/adapter';
import {
  clearInputElement,
  injectTextAndVerifyAsync,
  readInputText
} from '../../../src/content/gemini/human-sim';
import {
  cleanupBridgeAttachmentChips,
  getComposerAttachmentChips
} from '../../../src/content/gemini/uploads';
import type { DraftAuditEvent } from '../../../src/shared/types';

function makeGeminiNewChatDoc(initialDraft = '') {
  const doc = new DOMParser().parseFromString(
    `<main>
      <bard-mode-switcher><button>Helium High</button></bard-mode-switcher>
      <infinite-scroller></infinite-scroller>
      <input-area-v2>
        <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
        <button class="send-button" aria-label="Send message" disabled>Send</button>
      </input-area-v2>
    </main>`,
    'text/html'
  );
  const input = doc.querySelector<HTMLElement>('.ql-editor')!;
  const sendBtn = doc.querySelector<HTMLButtonElement>('button.send-button')!;
  input.textContent = initialDraft;
  sendBtn.disabled = initialDraft.trim().length === 0;

  doc.execCommand = ((cmd: string, _ui: boolean, value?: string) => {
    const live = doc.querySelector<HTMLElement>('.ql-editor');
    const liveBtn = doc.querySelector<HTMLButtonElement>('button.send-button');
    if (!live) return false;
    if (cmd === 'insertText') {
      live.textContent = value ?? '';
      if (liveBtn) liveBtn.disabled = readInputText(live).length === 0;
      return true;
    }
    if (cmd === 'delete') {
      live.textContent = '';
      if (liveBtn) liveBtn.disabled = true;
      return true;
    }
    return false;
  }) as typeof doc.execCommand;

  return { doc, input, sendBtn };
}

function replaceEditorInShell(doc: Document, text: string, sendDisabled = false): HTMLElement {
  const rich = doc.querySelector('rich-textarea')!;
  const replacement = doc.createElement('div');
  replacement.className = 'ql-editor';
  replacement.setAttribute('contenteditable', 'true');
  replacement.setAttribute('role', 'textbox');
  replacement.textContent = text;
  rich.innerHTML = '';
  rich.appendChild(replacement);
  const sendBtn = doc.querySelector<HTMLButtonElement>('button.send-button');
  if (sendBtn) sendBtn.disabled = sendDisabled;
  return replacement;
}

describe('Muse draft self-healing (content adapter, human-sim, uploads)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('(a1) repairs 1x in-place when replacement editor carries owned text and submits once', async () => {
    const { doc, sendBtn } = makeGeminiNewChatDoc();
    let clicks = 0;
    sendBtn.addEventListener('click', () => {
      clicks += 1;
    });
    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/u/0/app');
    const controller = new AbortController();
    const prompt = 'Repair owned text test prompt';

    const promise = adapter.sendAndStream(prompt, {
      newChat: true,
      route: { id: null, accountIndex: 0 },
      signal: controller.signal,
      humanDelayRange: [200, 200],
      completionStableMs: 200,
      throttleMs: 50,
      pageResponseTimeoutMs: 5000,
      onDelta: () => {}
    });

    await vi.advanceTimersByTimeAsync(50);
    // Replace editor node inside same input-area-v2 carrying the exact owned text.
    const replaced = replaceEditorInShell(doc, prompt, false);
    expect(replaced.isConnected).toBe(true);

    await vi.advanceTimersByTimeAsync(200);
    expect(clicks).toBe(1);

    controller.abort();
    await expect(promise).rejects.toMatchObject({ code: 'CANCELLED', phase: 'post_submit' });
    // After submit_intent / click, adapter must NEVER clear the editor.
    expect(readInputText(replaced)).toBe(prompt);
  });

  it('(a2) repairs 1x in-place on empty remount by reinjecting once and submitting once', async () => {
    const { doc, sendBtn } = makeGeminiNewChatDoc();
    let clicks = 0;
    sendBtn.addEventListener('click', () => {
      clicks += 1;
    });
    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/u/0/app');
    const controller = new AbortController();
    const prompt = 'Empty remount repair prompt';

    const promise = adapter.sendAndStream(prompt, {
      newChat: true,
      route: { id: null, accountIndex: 0 },
      signal: controller.signal,
      humanDelayRange: [200, 200],
      completionStableMs: 200,
      throttleMs: 50,
      pageResponseTimeoutMs: 5000,
      onDelta: () => {}
    });

    await vi.advanceTimersByTimeAsync(50);
    const replaced = replaceEditorInShell(doc, '', true);

    await vi.advanceTimersByTimeAsync(250);
    expect(clicks).toBe(1);
    expect(readInputText(replaced)).toBe(prompt);

    controller.abort();
    await expect(promise).rejects.toMatchObject({ code: 'CANCELLED', phase: 'post_submit' });
  });

  it('(a3 + b) aborts cleanly on second replacement and clears CURRENT live node without leaking orphan draft', async () => {
    const { doc, sendBtn } = makeGeminiNewChatDoc();
    let clicks = 0;
    sendBtn.addEventListener('click', () => {
      clicks += 1;
    });
    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/u/0/app');
    const controller = new AbortController();
    const prompt = 'Double replacement abort prompt';
    const origExec = doc.execCommand;
    let firstInsert = true;
    doc.execCommand = ((cmd: string, ui: boolean, value?: string) => {
      const ok = origExec.call(doc, cmd, ui, value);
      if (cmd === 'insertText' && firstInsert) {
        firstInsert = false;
        // Replace #1 carrying owned text during tier 1 -> triggers 1x in-place repair.
        replaceEditorInShell(doc, prompt, false);
        return false;
      }
      return ok;
    }) as typeof doc.execCommand;

    const promise = adapter.sendAndStream(prompt, {
      newChat: true,
      route: { id: null, accountIndex: 0 },
      signal: controller.signal,
      humanDelayRange: [200, 200],
      completionStableMs: 200,
      throttleMs: 50,
      onDelta: () => {}
    });

    await vi.advanceTimersByTimeAsync(50);
    // Replace #2 inside humanDelay -> repair budget exhausted -> must abort and clear live node!
    const secondLive = replaceEditorInShell(doc, prompt, false);
    const outcome = promise.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(250);
    const err = await outcome;
    expect(err).toBeInstanceOf(GeminiAdapterError);
    expect((err as GeminiAdapterError).code).toBe('INPUT_NOT_READY');
    expect((err as GeminiAdapterError).phase).toBe('pre_submit');
    expect((err as GeminiAdapterError).diagnostics?.reason).toBe('input_replaced');
    expect((err as GeminiAdapterError).diagnostics?.repairOutcome).toBe('repair_exhausted');
    expect(clicks).toBe(0);
    // Current LIVE replaced node is cleared (not just detached old node).
    expect(readInputText(secondLive)).toBe('');
  });

  it('(b) abort cleanup clears current live replaced node and leaves zero orphan draft', async () => {
    const { doc, sendBtn } = makeGeminiNewChatDoc();
    let clicks = 0;
    sendBtn.addEventListener('click', () => {
      clicks += 1;
    });
    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/u/0/app');
    const controller = new AbortController();
    const prompt = 'Abort live node cleanup prompt';

    const promise = adapter.sendAndStream(prompt, {
      newChat: true,
      route: { id: null, accountIndex: 0 },
      signal: controller.signal,
      humanDelayRange: [500, 500],
      onDelta: () => {}
    });

    await vi.advanceTimersByTimeAsync(50);
    // Replace editor node with owned text, then abort before submit.
    const liveNode = replaceEditorInShell(doc, prompt, false);
    const outcome = promise.catch((e: unknown) => e);
    controller.abort();
    await vi.advanceTimersByTimeAsync(50);
    const err = await outcome;
    expect(err).toBeInstanceOf(GeminiAdapterError);
    expect((err as GeminiAdapterError).code).toBe('CANCELLED');
    expect((err as GeminiAdapterError).phase).toBe('pre_submit');
    expect((err as GeminiAdapterError).diagnostics?.draftCleared).toBe(true);
    expect(clicks).toBe(0);
    expect(readInputText(liveNode)).toBe('');
  });

  it('(c) never clears foreign edit during abort and never clears after submit_intent', async () => {
    const { doc } = makeGeminiNewChatDoc();
    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/u/0/app');
    const controller = new AbortController();

    const p1 = adapter.sendAndStream('Original bridge prompt', {
      newChat: true,
      route: { id: null, accountIndex: 0 },
      signal: controller.signal,
      humanDelayRange: [500, 500],
      onDelta: () => {}
    });
    await vi.advanceTimersByTimeAsync(50);
    const input = doc.querySelector<HTMLElement>('.ql-editor')!;
    input.textContent = 'Unrelated human edit';
    const o1 = p1.catch((e: unknown) => e);
    controller.abort();
    await vi.advanceTimersByTimeAsync(20);
    await o1;
    expect(readInputText(input)).toBe('Unrelated human edit');

    // Guarded clearInputElement re-checks after focus.
    const focusChangedEl = doc.createElement('div');
    focusChangedEl.setAttribute('contenteditable', 'true');
    focusChangedEl.textContent = 'keep me';
    let allow = true;
    const origFocus = focusChangedEl.focus.bind(focusChangedEl);
    focusChangedEl.focus = () => {
      origFocus();
      allow = false;
    };
    doc.body.appendChild(focusChangedEl);
    expect(clearInputElement(focusChangedEl, { guard: () => allow })).toBe(false);
    expect(focusChangedEl.textContent).toBe('keep me');

    // Guarded injectTextAndVerifyAsync stops when canMutate flips false.
    const guardEl = doc.createElement('div');
    guardEl.setAttribute('contenteditable', 'true');
    guardEl.textContent = 'foreign';
    doc.body.appendChild(guardEl);
    const injectRes = await injectTextAndVerifyAsync(guardEl, () => null, 'overwrite?', {
      canMutate: () => false
    });
    expect(injectRes.ok).toBe(false);
    expect(guardEl.textContent).toBe('foreign');
  });

  it('(d) post-click CONVERSATION_MISMATCH emits explicit phase=post_submit', async () => {
    const { doc, sendBtn } = makeGeminiNewChatDoc();
    let currentUrl = 'https://gemini.google.com/u/0/app';
    let clicks = 0;
    sendBtn.addEventListener('click', () => {
      clicks += 1;
      // Simulate unexpected route/account redirect right after click!
      currentUrl = 'https://gemini.google.com/u/1/app/0123456789abcdef';
    });
    const adapter = new GeminiAdapter(doc, () => currentUrl);
    const controller = new AbortController();

    const promise = adapter.sendAndStream('Post click mismatch test', {
      newChat: true,
      route: { id: null, accountIndex: 0 },
      signal: controller.signal,
      humanDelayRange: [50, 50],
      throttleMs: 50,
      onDelta: () => {}
    });
    const caught = promise.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(200);
    const err = await caught;
    expect(clicks).toBe(1);
    expect(err).toBeInstanceOf(GeminiAdapterError);
    expect((err as GeminiAdapterError).code).toBe('CONVERSATION_MISMATCH');
    expect((err as GeminiAdapterError).phase).toBe('post_submit');
  });

  it('(f) opt-in auto-clear succeeds with sanitized metadata audit and fails closed on stop/reappear/unknown', async () => {
    const secretDraft = 'TOP_SECRET_DRAFT_LINE_1\nTOP_SECRET_DRAFT_LINE_2';
    const audits: DraftAuditEvent[] = [];
    const { doc, sendBtn } = makeGeminiNewChatDoc(secretDraft);
    let clicks = 0;
    sendBtn.addEventListener('click', () => {
      clicks += 1;
    });
    const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/u/0/app');
    const controller = new AbortController();

    const promise = adapter.sendAndStream('Fresh prompt', {
      newChat: true,
      route: { id: null, accountIndex: 0 },
      autoClearOrphanDraft: true,
      draftClearVerifyMs: 250,
      onDraftAudit: (a) => audits.push(a),
      signal: controller.signal,
      humanDelayRange: [50, 50],
      throttleMs: 50,
      onDelta: () => {}
    });

    await vi.advanceTimersByTimeAsync(400);
    expect(clicks).toBe(1);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      event: 'draft_auto_cleared',
      scope: '0:new',
      draftLength: secretDraft.length,
      lineCount: 2
    });
    expect(audits[0]!.hashPrefix).toMatch(/^[a-f0-9]{8}$/);
    expect(JSON.stringify(audits[0])).not.toContain('TOP_SECRET');
    controller.abort();
    await promise.catch(() => {});

    // Fail closed when stop button visible (generation_active)
    const busy = makeGeminiNewChatDoc(secretDraft);
    const stopBtn = busy.doc.createElement('button');
    stopBtn.className = 'stop-button';
    stopBtn.setAttribute('aria-label', 'Stop response');
    busy.doc.querySelector('input-area-v2')!.appendChild(stopBtn);
    const busyAdapter = new GeminiAdapter(busy.doc, () => 'https://gemini.google.com/u/0/app');
    const busyPromise = busyAdapter
      .sendAndStream('Blocked prompt', {
        newChat: true,
        route: { id: null, accountIndex: 0 },
        autoClearOrphanDraft: true,
        draftClearVerifyMs: 250,
        signal: new AbortController().signal,
        onDelta: () => {}
      })
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10_500);
    expect(await busyPromise).toMatchObject({ code: 'PAGE_BUSY' });

    // Fail closed with unresolved_unknown_guard
    const guarded = makeGeminiNewChatDoc(secretDraft);
    const guardedAdapter = new GeminiAdapter(guarded.doc, () => 'https://gemini.google.com/u/0/app');
    const gErr = await guardedAdapter
      .sendAndStream('Blocked prompt', {
        newChat: true,
        route: { id: null, accountIndex: 0 },
        autoClearOrphanDraft: false,
        autoClearBlockedReason: 'unresolved_unknown_guard',
        signal: new AbortController().signal,
        onDelta: () => {}
      })
      .catch((e: unknown) => e);
    expect(gErr).toBeInstanceOf(GeminiAdapterError);
    expect((gErr as GeminiAdapterError).code).toBe('DRAFT_PRESENT');
    expect((gErr as GeminiAdapterError).phase).toBe('pre_submit');
    expect((gErr as GeminiAdapterError).diagnostics?.reason).toBe('unresolved_unknown_guard');
    expect(readInputText(guarded.input)).toBe(secretDraft);

    // Fail closed if draft reappears during ~250ms verify window
    const sticky = makeGeminiNewChatDoc(secretDraft);
    const stickyAdapter = new GeminiAdapter(sticky.doc, () => 'https://gemini.google.com/u/0/app');
    const stickyPromise = stickyAdapter
      .sendAndStream('Blocked prompt', {
        newChat: true,
        route: { id: null, accountIndex: 0 },
        autoClearOrphanDraft: true,
        draftClearVerifyMs: 250,
        signal: new AbortController().signal,
        onDelta: () => {}
      })
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(100);
    sticky.doc.querySelector<HTMLElement>('.ql-editor')!.textContent = 'restored draft';
    await vi.advanceTimersByTimeAsync(200);
    const sErr = await stickyPromise;
    expect(sErr).toBeInstanceOf(GeminiAdapterError);
    expect((sErr as GeminiAdapterError).code).toBe('DRAFT_PRESENT');
    expect((sErr as GeminiAdapterError).diagnostics?.reason).toBe('clear_failed');
    expect((sErr as GeminiAdapterError).diagnostics?.draftReappeared).toBe(true);
  });

  it('guards upload chip cleanup against removing unknown/human chips', () => {
    const doc = new DOMParser().parseFromString('<input-area-v2></input-area-v2>', 'text/html');
    const root = doc.querySelector('input-area-v2')!;
    const makeChip = (id: string) => {
      const chip = doc.createElement('uploader-file-preview');
      chip.setAttribute('data-id', id);
      const rm = doc.createElement('button');
      rm.setAttribute('aria-label', 'Remove file');
      rm.addEventListener('click', () => chip.remove());
      chip.appendChild(rm);
      root.appendChild(chip);
      return chip;
    };
    const owned = makeChip('owned');
    const human = makeChip('human');
    const ok = cleanupBridgeAttachmentChips(root, new Set<Element>(), null, {
      ownedChips: new Set<Element>([owned])
    });
    expect(ok).toBe(false);
    const remaining = getComposerAttachmentChips(root);
    expect(remaining).toContain(human);
    expect(remaining).not.toContain(owned);
  });
});
