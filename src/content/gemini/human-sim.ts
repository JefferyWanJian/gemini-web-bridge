import { LIMITS } from '../../shared/types';

export interface InjectResult {
  ok: boolean;
  method: 'execCommand' | 'nativeSetter' | 'paste' | 'none';
  reason?: string;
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
    return el.value.trim();
  }
  return (el.textContent ?? '').trim();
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

function tryExecCommandInsert(el: HTMLElement, text: string): boolean {
  const doc = el.ownerDocument;
  if (!doc || typeof doc.execCommand !== 'function') {
    return false;
  }
  try {
    el.focus();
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

function tryNativeSetter(el: HTMLElement, text: string): boolean {
  try {
    el.focus();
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

function tryPasteEvent(el: HTMLElement, text: string): boolean {
  try {
    el.focus();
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
      el.textContent = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 3-tier rich-text injection with mandatory post-assertion verifying both
 * non-empty input text and enabled send button so framework state desync
 * ("text visible, sends empty") is caught before clicking submit.
 */
export function injectTextAndVerify(
  inputEl: HTMLElement,
  sendBtnGetter: () => HTMLElement | null,
  text: string
): InjectResult {
  const attempts: Array<{ name: InjectResult['method']; run: () => boolean }> = [
    { name: 'execCommand', run: () => tryExecCommandInsert(inputEl, text) },
    { name: 'nativeSetter', run: () => tryNativeSetter(inputEl, text) },
    { name: 'paste', run: () => tryPasteEvent(inputEl, text) }
  ];

  for (const attempt of attempts) {
    const ran = attempt.run();
    if (!ran) {
      continue;
    }
    const hasText = readInputText(inputEl).length > 0;
    const btnReady = isButtonEnabled(sendBtnGetter());
    if (hasText && btnReady) {
      return { ok: true, method: attempt.name };
    }
  }

  return {
    ok: false,
    method: 'none',
    reason: 'Editor state did not sync or send button remained disabled after injection'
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
