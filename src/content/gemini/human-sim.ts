import { LIMITS } from '../../shared/types';

export type TextDiffKind = 'none' | 'empty' | 'whitespace_diff' | 'length_diff' | 'content_diff';

export interface InjectResult {
  ok: boolean;
  method: 'execCommand' | 'nativeSetter' | 'paste' | 'none';
  reason?: string;
  textMatches?: boolean;
  sendButtonFound?: boolean;
  sendButtonDisabled?: boolean | null;
  diffKind?: TextDiffKind;
}

export interface ClearInputOptions {
  guard?: (el: HTMLElement) => boolean;
}

export interface AsyncInjectOptions {
  signal?: AbortSignal;
  pollIntervalMs?: number;
  attemptWaitMs?: number;
  finalAttemptWaitMs?: number;
  canMutate?: (el: HTMLElement) => boolean;
  onBeforeMutate?: (el: HTMLElement) => void;
  onAfterMutate?: (el: HTMLElement) => void;
}

const ZERO_WIDTH_RE = /[\u200b-\u200d\u2060\ufeff]/g;
const BLOCK_TAGS = new Set([
  'P',
  'DIV',
  'LI',
  'BLOCKQUOTE',
  'PRE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6'
]);

export function normalizeNewlinesAndSpaces(s: string): string {
  return s
    .replace(ZERO_WIDTH_RE, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ');
}

export function normalizeComparableText(s: string): string {
  return normalizeNewlinesAndSpaces(s).replace(/\s+/g, '');
}

export function countTextLines(s: string): number {
  if (s.length === 0) return 0;
  return s.replace(/\r\n?/g, '\n').split('\n').length;
}

export function classifyTextDiff(expected: string, actual: string): TextDiffKind {
  if (actual.length === 0) return 'empty';
  if (expected === actual) return 'none';
  const normExpected = normalizeComparableText(expected);
  const normActual = normalizeComparableText(actual);
  if (normExpected === normActual) return 'whitespace_diff';
  if (normExpected.length !== normActual.length) return 'length_diff';
  return 'content_diff';
}

function readNodeTextPreservingBreaks(node: Node): string {
  if (node.nodeType === 3) {
    return node.nodeValue ?? '';
  }
  if (node.nodeType !== 1) {
    return '';
  }
  const el = node as Element;
  if (el.tagName === 'BR') {
    return '\n';
  }
  const children = Array.from(el.childNodes);
  const hasBlockChild = children.some(
    (child) => child.nodeType === 1 && BLOCK_TAGS.has((child as Element).tagName)
  );
  if (!hasBlockChild) {
    // Treat Quill's empty placeholder paragraph (<p><br></p>) as an empty line.
    if (
      BLOCK_TAGS.has(el.tagName) &&
      children.length === 1 &&
      children[0]?.nodeType === 1 &&
      (children[0] as Element).tagName === 'BR'
    ) {
      return '';
    }
    return children.map(readNodeTextPreservingBreaks).join('');
  }
  const lines: string[] = [];
  let inlineBuf = '';
  const flushInline = () => {
    if (inlineBuf.length > 0) {
      lines.push(inlineBuf);
      inlineBuf = '';
    }
  };
  for (const child of children) {
    if (child.nodeType === 1 && BLOCK_TAGS.has((child as Element).tagName)) {
      flushInline();
      lines.push(readNodeTextPreservingBreaks(child));
    } else {
      inlineBuf += readNodeTextPreservingBreaks(child);
    }
  }
  flushInline();
  return lines.join('\n');
}

export function randomDelayMs(
  min: number = LIMITS.HUMAN_DELAY_MIN_MS,
  max: number = LIMITS.HUMAN_DELAY_MAX_MS,
  rng: () => number = Math.random
): number {
  const safeMin = Math.min(min, max);
  const safeMax = Math.max(min, max);
  return Math.floor(safeMin + rng() * (safeMax - safeMin + 1));
}

export function readInputText(el: HTMLElement): string {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    return normalizeNewlinesAndSpaces(el.value).trim();
  }
  return normalizeNewlinesAndSpaces(readNodeTextPreservingBreaks(el)).trim();
}

export function clearInputElement(el: HTMLElement, opts?: ClearInputOptions): boolean {
  try {
    if (opts?.guard && !opts.guard(el)) {
      return false;
    }
    el.focus();
    // Re-check guard after focus in case focus triggered a remount or user activity.
    if (!el.isConnected || (opts?.guard && !opts.guard(el))) {
      return false;
    }
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
      const proto =
        el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc?.set) {
        desc.set.call(el, '');
      } else {
        el.value = '';
      }
      el.dispatchEvent(
        typeof InputEvent === 'function'
          ? new InputEvent('input', {
              inputType: 'deleteContentBackward',
              bubbles: true,
              composed: true
            })
          : new Event('input', { bubbles: true })
      );
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return readInputText(el).length === 0;
    }

    const doc = el.ownerDocument;
    if (doc && typeof doc.execCommand === 'function') {
      const sel = doc.getSelection?.();
      if (sel) {
        const range = doc.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      doc.execCommand('delete', false);
    }
    if (readInputText(el).length > 0) {
      if (!el.isConnected || (opts?.guard && !opts.guard(el))) {
        return false;
      }
      el.replaceChildren();
      el.dispatchEvent(
        typeof InputEvent === 'function'
          ? new InputEvent('input', {
              inputType: 'deleteContentBackward',
              bubbles: true,
              composed: true
            })
          : new Event('input', { bubbles: true })
      );
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return readInputText(el).length === 0;
  } catch {
    return false;
  }
}

export function isButtonEnabled(btn: HTMLElement | null): boolean {
  if (!btn) {
    return false;
  }
  if (btn instanceof HTMLButtonElement && btn.disabled) {
    return false;
  }
  if (btn.getAttribute('aria-disabled') === 'true') {
    return false;
  }
  return true;
}

function tryExecCommandInsert(
  el: HTMLElement,
  text: string,
  guard?: (el: HTMLElement) => boolean
): boolean {
  const doc = el.ownerDocument;
  if (!doc || typeof doc.execCommand !== 'function') {
    return false;
  }
  try {
    if (guard && !guard(el)) return false;
    el.focus();
    if (!el.isConnected || (guard && !guard(el))) return false;
    const sel = doc.getSelection?.();
    if (sel) {
      const range = doc.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    return doc.execCommand('insertText', false, text);
  } catch {
    return false;
  }
}

function tryNativeSetter(
  el: HTMLElement,
  text: string,
  guard?: (el: HTMLElement) => boolean
): boolean {
  try {
    if (guard && !guard(el)) return false;
    el.focus();
    if (!el.isConnected || (guard && !guard(el))) return false;
    if (el instanceof HTMLTextAreaElement) {
      const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
      if (desc?.set) {
        desc.set.call(el, text);
      } else {
        el.value = text;
      }
    } else {
      el.textContent = text;
    }
    const inputEvt =
      typeof InputEvent === 'function'
        ? new InputEvent('input', {
            inputType: 'insertText',
            data: text,
            bubbles: true,
            composed: true
          })
        : new Event('input', { bubbles: true });
    el.dispatchEvent(inputEvt);
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  } catch {
    return false;
  }
}

function tryPasteEvent(
  el: HTMLElement,
  text: string,
  guard?: (el: HTMLElement) => boolean
): boolean {
  try {
    if (guard && !guard(el)) return false;
    // Clear previous attempt output first so paste never appends/duplicates text.
    if (guard && !clearInputElement(el, { guard })) return false;
    if (!guard) clearInputElement(el);
    if (!el.isConnected || (guard && !guard(el))) return false;
    el.focus();
    if (!el.isConnected || (guard && !guard(el))) return false;
    const dt = typeof DataTransfer === 'function' ? new DataTransfer() : null;
    if (dt) {
      dt.setData('text/plain', text);
    }
    const pasteEvt =
      typeof ClipboardEvent === 'function'
        ? new ClipboardEvent('paste', {
            bubbles: true,
            cancelable: true,
            clipboardData: dt ?? undefined
          })
        : new Event('paste', { bubbles: true, cancelable: true });
    el.dispatchEvent(pasteEvt);
    if (!readInputText(el)) {
      if (!el.isConnected || (guard && !guard(el))) return false;
      el.textContent = text;
      el.dispatchEvent(
        typeof InputEvent === 'function'
          ? new InputEvent('input', {
              inputType: 'insertFromPaste',
              data: text,
              bubbles: true,
              composed: true
            })
          : new Event('input', { bubbles: true })
      );
    }
    return true;
  } catch {
    return false;
  }
}

interface InjectSnapshot {
  textMatches: boolean;
  sendButtonFound: boolean;
  sendButtonDisabled: boolean | null;
  diffKind: TextDiffKind;
}

function inspectInjectState(
  inputEl: HTMLElement,
  sendBtnGetter: () => HTMLElement | null,
  expectedText: string
): InjectSnapshot {
  const actual = readInputText(inputEl);
  const btn = sendBtnGetter();
  const sendButtonFound = Boolean(btn);
  const sendButtonDisabled = btn ? !isButtonEnabled(btn) : null;
  const textMatches =
    actual.length > 0 && normalizeComparableText(actual) === normalizeComparableText(expectedText);
  return {
    textMatches,
    sendButtonFound,
    sendButtonDisabled,
    diffKind: classifyTextDiff(expectedText, actual)
  };
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function buildInjectAttempts(
  inputEl: HTMLElement,
  text: string,
  guard?: (el: HTMLElement) => boolean
) {
  return [
    { name: 'execCommand' as const, run: () => tryExecCommandInsert(inputEl, text, guard) },
    { name: 'nativeSetter' as const, run: () => tryNativeSetter(inputEl, text, guard) },
    { name: 'paste' as const, run: () => tryPasteEvent(inputEl, text, guard) }
  ];
}

function buildInjectFailureReason(snap: InjectSnapshot): string {
  if (!snap.textMatches) {
    return `Editor text did not match prompt after injection (${snap.diffKind})`;
  }
  if (!snap.sendButtonFound) {
    return 'Send button was not visible after injection';
  }
  return 'Send button remained disabled after injection';
}

/**
 * 3-tier rich-text injection with mandatory post-assertion verifying both
 * normalized prompt equality and enabled send button so framework state desync
 * ("text visible, sends empty" or doubled text) is caught before clicking submit.
 */
export function injectTextAndVerify(
  inputEl: HTMLElement,
  sendBtnGetter: () => HTMLElement | null,
  text: string
): InjectResult {
  const attempts = buildInjectAttempts(inputEl, text);
  let lastSnap: InjectSnapshot = inspectInjectState(inputEl, sendBtnGetter, text);

  for (const attempt of attempts) {
    const ran = attempt.run();
    if (!ran) {
      continue;
    }
    lastSnap = inspectInjectState(inputEl, sendBtnGetter, text);
    if (lastSnap.textMatches && lastSnap.sendButtonFound && !lastSnap.sendButtonDisabled) {
      return {
        ok: true,
        method: attempt.name,
        textMatches: true,
        sendButtonFound: true,
        sendButtonDisabled: false,
        diffKind: lastSnap.diffKind
      };
    }
  }

  return {
    ok: false,
    method: 'none',
    reason: buildInjectFailureReason(lastSnap),
    textMatches: lastSnap.textMatches,
    sendButtonFound: lastSnap.sendButtonFound,
    sendButtonDisabled: lastSnap.sendButtonDisabled,
    diffKind: lastSnap.diffKind
  };
}

/**
 * Async variant for rich editors (e.g. Quill + Angular) that update the send
 * button asynchronously after insertText/input events. Polls immediately at
 * 0ms first (zero added latency on happy path) before waiting for DOM settle,
 * and avoids cascading to fallback tiers unless the current tier fails to
 * settle within its window.
 */
export async function injectTextAndVerifyAsync(
  inputEl: HTMLElement,
  sendBtnGetter: () => HTMLElement | null,
  text: string,
  opts: AsyncInjectOptions = {}
): Promise<InjectResult> {
  const pollIntervalMs = opts.pollIntervalMs ?? 50;
  const attemptWaitMs = opts.attemptWaitMs ?? 400;
  const finalAttemptWaitMs = opts.finalAttemptWaitMs ?? 700;
  const canMutate = opts.canMutate;
  const attempts = buildInjectAttempts(inputEl, text, canMutate);
  let lastSnap: InjectSnapshot = inspectInjectState(inputEl, sendBtnGetter, text);

  for (let i = 0; i < attempts.length; i++) {
    if (opts.signal?.aborted || !inputEl.isConnected) {
      break;
    }
    if (canMutate && !canMutate(inputEl)) {
      break;
    }
    const attempt = attempts[i]!;
    opts.onBeforeMutate?.(inputEl);
    let ran = false;
    try {
      ran = attempt.run();
    } finally {
      opts.onAfterMutate?.(inputEl);
    }
    if (!ran) {
      if (canMutate && !canMutate(inputEl)) {
        break;
      }
      continue;
    }
    const waitMs = i === attempts.length - 1 ? finalAttemptWaitMs : attemptWaitMs;
    const deadline = Date.now() + waitMs;
    while (true) {
      lastSnap = inspectInjectState(inputEl, sendBtnGetter, text);
      if (lastSnap.textMatches && lastSnap.sendButtonFound && !lastSnap.sendButtonDisabled) {
        return {
          ok: true,
          method: attempt.name,
          textMatches: true,
          sendButtonFound: true,
          sendButtonDisabled: false,
          diffKind: lastSnap.diffKind
        };
      }
      if (
        !inputEl.isConnected ||
        opts.signal?.aborted ||
        (canMutate && !canMutate(inputEl)) ||
        Date.now() >= deadline
      ) {
        break;
      }
      await sleepWithAbort(pollIntervalMs, opts.signal);
    }
  }

  return {
    ok: false,
    method: 'none',
    reason: buildInjectFailureReason(lastSnap),
    textMatches: lastSnap.textMatches,
    sendButtonFound: lastSnap.sendButtonFound,
    sendButtonDisabled: lastSnap.sendButtonDisabled,
    diffKind: lastSnap.diffKind
  };
}

export function reliableClick(el: HTMLElement): void {
  el.scrollIntoView?.({ block: 'center' });
  el.focus();
  const rect = el.getBoundingClientRect?.() ?? { left: 0, top: 0, width: 20, height: 20 };
  const clientX = Math.round(rect.left + rect.width / 2);
  const clientY = Math.round(rect.top + rect.height / 2);

  const mouseInit: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY,
    button: 0
  };

  if (typeof PointerEvent === 'function') {
    el.dispatchEvent(new PointerEvent('pointerdown', { ...mouseInit, pointerType: 'mouse' }));
  }
  el.dispatchEvent(new MouseEvent('mousedown', mouseInit));
  if (typeof PointerEvent === 'function') {
    el.dispatchEvent(new PointerEvent('pointerup', { ...mouseInit, pointerType: 'mouse' }));
  }
  el.dispatchEvent(new MouseEvent('mouseup', mouseInit));
  el.click();
}
