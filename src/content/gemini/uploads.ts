import {
  sanitizeFilename,
  UPLOAD_LIMITS,
  UploadTransferPayload
} from '../../shared/attachments';
import { isElementVisible } from '../../shared/selectors';
import { BridgeErrorCode } from '../../shared/types';
import { isButtonEnabled, reliableClick } from './human-sim';

const COMPOSER_AREA_SELECTORS = [
  'input-area-v2',
  'input-area',
  'form'
];

const CHIP_SELECTOR = [
  'uploader-file-preview',
  'file-preview',
  '.file-preview-container',
  '[data-test-id*="file-preview" i]',
  '[data-test-id*="attachment-chip" i]',
  '.attachment-preview',
  '.input-area-file-preview'
].join(', ');

const CHIP_DISMISS_SELECTOR = [
  'button[aria-label*="Remove" i]',
  'button[aria-label*="Delete" i]',
  'button[aria-label*="移除"]',
  'button[aria-label*="删除"]',
  'button[aria-label*="Close" i]',
  'button[aria-label*="关闭"]',
  'button[data-test-id*="remove" i]',
  'button[data-test-id*="delete" i]'
].join(', ');

const PROGRESS_INDICATOR_SELECTOR = [
  'mat-progress-spinner',
  'mat-spinner',
  'mat-progress-bar',
  '[role="progressbar"]',
  '.upload-progress',
  '.uploading',
  '[aria-busy="true"]'
].join(', ');

const UPLOAD_ERROR_SELECTOR = [
  '[role="alert"]',
  '.upload-error',
  '.error-message-container'
].join(', ');

export interface CleanupChipsOptions {
  guard?: () => boolean;
  ownedChips?: Set<Element>;
}

export interface UploadInjectionSession {
  composerRoot: HTMLElement;
  inputEl: HTMLInputElement;
  inputEls: HTMLInputElement[];
  baselineChips: Set<Element>;
  ownedChips: Set<Element>;
  expectedCount: number;
  cleanup: () => boolean;
}

export interface UploadFailureInfo {
  code: BridgeErrorCode;
  message: string;
  diagnostics: Record<string, unknown>;
}

export function decodeBase64ToBytes(raw: string): Uint8Array | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\s+/g, '');
  if (!cleaned) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) return null;
  if (cleaned.length % 4 === 1) return null;
  try {
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function toOwnedBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw {
      code: 'UPLOAD_FAILED' as BridgeErrorCode,
      message: '浏览器环境不支持 SHA-256 校验',
      diagnostics: { reason: 'sha256_unavailable' }
    } satisfies UploadFailureInfo;
  }
  const digest = await subtle.digest('SHA-256', toOwnedBuffer(bytes));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function verifyAndBuildFiles(
  uploads: UploadTransferPayload[]
): Promise<File[]> {
  if (!Array.isArray(uploads) || uploads.length === 0) return [];
  if (uploads.length > UPLOAD_LIMITS.MAX_FILES_PER_REQUEST) {
    throw {
      code: 'UPLOAD_LIMIT_EXCEEDED' as BridgeErrorCode,
      message: `单次请求最多允许上传 ${UPLOAD_LIMITS.MAX_FILES_PER_REQUEST} 个文件`,
      diagnostics: { reason: 'too_many_files', fileCount: uploads.length, readyCount: 0 }
    } satisfies UploadFailureInfo;
  }

  const files: File[] = [];
  let totalBytes = 0;

  for (const item of uploads) {
    const bytes = decodeBase64ToBytes(item.base64);
    if (!bytes || bytes.length === 0) {
      throw {
        code: 'INVALID_UPLOAD_FILE' as BridgeErrorCode,
        message: '待注入附件数据无效或为空',
        diagnostics: { reason: 'invalid_base64', fileCount: uploads.length, readyCount: 0 }
      } satisfies UploadFailureInfo;
    }

    const isImage = item.mimeType.toLowerCase().startsWith('image/');
    const sizeLimit = isImage ? UPLOAD_LIMITS.MAX_IMAGE_BYTES : UPLOAD_LIMITS.MAX_FILE_BYTES;
    if (bytes.length > sizeLimit || (Number.isFinite(item.size) && bytes.length !== item.size)) {
      throw {
        code: (bytes.length > sizeLimit ? 'UPLOAD_LIMIT_EXCEEDED' : 'INVALID_UPLOAD_FILE') as BridgeErrorCode,
        message: bytes.length > sizeLimit ? '待注入附件超出大小限制' : '待注入附件大小校验失败',
        diagnostics: {
          reason: bytes.length > sizeLimit ? 'file_too_large' : 'size_mismatch',
          fileCount: uploads.length,
          readyCount: 0
        }
      } satisfies UploadFailureInfo;
    }

    totalBytes += bytes.length;
    if (totalBytes > UPLOAD_LIMITS.MAX_TOTAL_BYTES) {
      throw {
        code: 'UPLOAD_LIMIT_EXCEEDED' as BridgeErrorCode,
        message: '待注入附件总大小超出限制',
        diagnostics: { reason: 'total_size_exceeded', fileCount: uploads.length, readyCount: 0 }
      } satisfies UploadFailureInfo;
    }

    const expectedSha = typeof item.sha256 === 'string' ? item.sha256.trim().toLowerCase() : '';
    if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
      throw {
        code: 'INVALID_UPLOAD_FILE' as BridgeErrorCode,
        message: '待注入附件缺少有效 SHA-256 校验值',
        diagnostics: { reason: 'missing_sha256', fileCount: uploads.length, readyCount: 0 }
      } satisfies UploadFailureInfo;
    }
    const actualSha = await computeSha256Hex(bytes);
    if (actualSha !== expectedSha) {
      throw {
        code: 'INVALID_UPLOAD_FILE' as BridgeErrorCode,
        message: '待注入附件 SHA-256 校验不匹配',
        diagnostics: { reason: 'sha256_mismatch', fileCount: uploads.length, readyCount: 0 }
      } satisfies UploadFailureInfo;
    }

    const safeName = sanitizeFilename(item.filename, 'upload');
    files.push(new File([toOwnedBuffer(bytes)], safeName, { type: item.mimeType || 'application/octet-stream' }));
  }

  return files;
}

export function findComposerRoot(doc: Document, inputEl?: HTMLElement | null): HTMLElement {
  if (inputEl) {
    for (const sel of COMPOSER_AREA_SELECTORS) {
      const ancestor = inputEl.closest<HTMLElement>(sel);
      if (ancestor) return ancestor;
    }
    if (inputEl.parentElement) return inputEl.parentElement;
  }
  for (const sel of COMPOSER_AREA_SELECTORS) {
    const found = Array.from(doc.querySelectorAll<HTMLElement>(sel)).filter(isElementVisible);
    if (found.length === 1 && found[0]) return found[0];
  }
  return doc.querySelector<HTMLElement>('main') ?? doc.body;
}

function inputAcceptsFile(inp: HTMLInputElement, file: File): boolean {
  const acceptRaw = (inp.getAttribute('accept') ?? '').trim().toLowerCase();
  if (!acceptRaw) return false;
  const tokens = acceptRaw.split(',').map((t) => t.trim()).filter(Boolean);
  const mime = (file.type || '').trim().toLowerCase();
  const extIdx = file.name.lastIndexOf('.');
  const ext = extIdx > 0 ? file.name.slice(extIdx).toLowerCase() : '';
  return tokens.some((tok) => {
    if (tok === '*/*') return true;
    if (tok.endsWith('/*')) {
      return mime.startsWith(tok.slice(0, -1));
    }
    if (tok.startsWith('.')) {
      return Boolean(ext) && tok === ext;
    }
    return Boolean(mime) && tok === mime;
  });
}

export function findComposerFileInputForFile(
  composerRoot: ParentNode,
  file: File,
  fileCount: number
): HTMLInputElement {
  // File inputs are routinely visually hidden (display:none/opacity:0), so do not filter by visibility.
  const inputs = Array.from(composerRoot.querySelectorAll<HTMLInputElement>('input[type="file"]')).filter(
    (inp) => !inp.disabled
  );
  if (inputs.length === 0) {
    throw {
      code: 'UPLOAD_FAILED' as BridgeErrorCode,
      message: '未在 Gemini 输入区找到文件上传控件 (input[type="file"])',
      diagnostics: { reason: 'file_input_missing', fileCount, readyCount: 0, cleanupOk: true }
    } satisfies UploadFailureInfo;
  }
  if (inputs.length === 1) {
    return inputs[0]!;
  }

  const matching = inputs.filter((inp) => inputAcceptsFile(inp, file));
  if (matching.length === 0) {
    throw {
      code: 'UPLOAD_FAILED' as BridgeErrorCode,
      message: '未在 Gemini 输入区找到匹配该文件类型的上传控件',
      diagnostics: { reason: 'file_input_missing', fileCount, readyCount: 0, cleanupOk: true }
    } satisfies UploadFailureInfo;
  }
  if (matching.length === 1) {
    return matching[0]!;
  }

  // Gemini renders a duplicate document input inside the menu list (images-files-uploader / mat-action-list)
  // alongside the direct hidden uploader inputs under div.hidden-uploader > uploader.
  const direct = matching.filter(
    (inp) => !inp.closest('mat-action-list, images-files-uploader')
  );
  if (direct.length === 1) {
    return direct[0]!;
  }

  throw {
    code: 'UPLOAD_FAILED' as BridgeErrorCode,
    message: 'Gemini 输入区存在多个匹配的文件上传控件，无法唯一确认',
    diagnostics: { reason: 'file_input_ambiguous', fileCount, readyCount: 0, cleanupOk: true }
  } satisfies UploadFailureInfo;
}

export function findUniqueComposerFileInput(
  composerRoot: ParentNode,
  fileCount: number
): HTMLInputElement {
  // File inputs are routinely visually hidden (display:none/opacity:0), so do not filter by visibility.
  const inputs = Array.from(composerRoot.querySelectorAll<HTMLInputElement>('input[type="file"]'));
  if (inputs.length === 0) {
    throw {
      code: 'UPLOAD_FAILED' as BridgeErrorCode,
      message: '未在 Gemini 输入区找到文件上传控件 (input[type="file"])',
      diagnostics: { reason: 'file_input_missing', fileCount, readyCount: 0, cleanupOk: true }
    } satisfies UploadFailureInfo;
  }
  if (inputs.length > 1) {
    throw {
      code: 'UPLOAD_FAILED' as BridgeErrorCode,
      message: 'Gemini 输入区存在多个文件上传控件，无法唯一确认',
      diagnostics: { reason: 'file_input_ambiguous', fileCount, readyCount: 0, cleanupOk: true }
    } satisfies UploadFailureInfo;
  }
  return inputs[0]!;
}

export function getComposerAttachmentChips(composerRoot: ParentNode): HTMLElement[] {
  const raw = Array.from(composerRoot.querySelectorAll<HTMLElement>(CHIP_SELECTOR)).filter(
    isElementVisible
  );
  // Keep only outermost chip elements so nested preview wrappers are not double-counted.
  const rawSet = new Set<Element>(raw);
  return raw.filter((el) => {
    let cursor = el.parentElement;
    while (cursor && cursor !== composerRoot) {
      if (rawSet.has(cursor)) return false;
      cursor = cursor.parentElement;
    }
    return true;
  });
}

function findChipDismissButton(chip: Element): HTMLElement | null {
  const candidates = Array.from(chip.querySelectorAll<HTMLElement>(CHIP_DISMISS_SELECTOR)).filter(
    (btn) => isElementVisible(btn) && !btn.matches(':disabled, [aria-disabled="true"]')
  );
  return candidates.length === 1 ? candidates[0]! : null;
}

export function hasPendingUploadIndicator(node: Element): boolean {
  if (node.matches?.(PROGRESS_INDICATOR_SELECTOR) && isElementVisible(node)) {
    return true;
  }
  const nested = Array.from(node.querySelectorAll(PROGRESS_INDICATOR_SELECTOR));
  return nested.some(isElementVisible);
}

function hasPendingComposerIndicatorOutsideBaseline(
  composerRoot: ParentNode,
  baselineChips: Set<Element>
): boolean {
  const indicators = Array.from(composerRoot.querySelectorAll(PROGRESS_INDICATOR_SELECTOR));
  for (const ind of indicators) {
    if (!isElementVisible(ind)) continue;
    let insideBaseline = false;
    for (const base of baselineChips) {
      if (base === ind || base.contains(ind)) {
        insideBaseline = true;
        break;
      }
    }
    if (!insideBaseline) return true;
  }
  return false;
}

function hasVisibleUploadError(composerRoot: ParentNode): boolean {
  const errors = Array.from(composerRoot.querySelectorAll(UPLOAD_ERROR_SELECTOR));
  return errors.some((el) => isElementVisible(el) && (el.textContent ?? '').trim().length > 0);
}

export function cleanupBridgeAttachmentChips(
  composerRoot: ParentNode,
  baselineChips: Set<Element>,
  inputEl?: HTMLInputElement | HTMLInputElement[] | null,
  opts?: CleanupChipsOptions
): boolean {
  if (opts?.guard && !opts.guard()) {
    return false;
  }
  let ok = true;
  try {
    const ownedChips = opts?.ownedChips;
    const enforceOwned = Boolean(ownedChips && ownedChips.size > 0);
    const currentChips = getComposerAttachmentChips(composerRoot);
    const addedChips = currentChips.filter((chip) => !baselineChips.has(chip));
    for (const chip of addedChips) {
      if (opts?.guard && !opts.guard()) {
        return false;
      }
      // Never remove unknown/human chips once owned chip identities have been recorded.
      if (enforceOwned && !ownedChips!.has(chip)) {
        ok = false;
        continue;
      }
      const dismissBtn = findChipDismissButton(chip);
      if (!dismissBtn) {
        ok = false;
        continue;
      }
      reliableClick(dismissBtn);
    }
    const inputs = Array.isArray(inputEl) ? inputEl : inputEl ? [inputEl] : [];
    for (const inp of inputs) {
      if (inp && inp.isConnected) {
        try {
          inp.value = '';
        } catch {
          // ignore read-only file input clear errors in synthetic environments
        }
      }
    }
    const remaining = getComposerAttachmentChips(composerRoot).filter(
      (chip) => !baselineChips.has(chip) && (!enforceOwned || ownedChips!.has(chip))
    );
    if (remaining.length > 0) {
      ok = false;
    }
  } catch {
    ok = false;
  }
  return ok;
}

export function injectFilesIntoComposer(
  doc: Document,
  composerRoot: HTMLElement,
  files: File[],
  opts?: { cleanupGuard?: () => boolean }
): UploadInjectionSession {
  const groups = new Map<HTMLInputElement, File[]>();
  for (const file of files) {
    const targetInput = findComposerFileInputForFile(composerRoot, file, files.length);
    const bucket = groups.get(targetInput) ?? [];
    bucket.push(file);
    groups.set(targetInput, bucket);
  }
  const inputEls = Array.from(groups.keys());
  const baselineChips = new Set<Element>(getComposerAttachmentChips(composerRoot));
  const ownedChips = new Set<Element>();
  const view = doc.defaultView;
  const DataTransferCtor =
    (view as (Window & typeof globalThis) | null)?.DataTransfer ??
    (typeof DataTransfer === 'function' ? DataTransfer : undefined);

  if (typeof DataTransferCtor !== 'function') {
    throw {
      code: 'UPLOAD_FAILED' as BridgeErrorCode,
      message: '浏览器环境不支持 DataTransfer 文件注入',
      diagnostics: { reason: 'datatransfer_unavailable', fileCount: files.length, readyCount: 0, cleanupOk: true }
    } satisfies UploadFailureInfo;
  }

  try {
    for (const [inputEl, groupFiles] of groups.entries()) {
      const dt = new DataTransferCtor();
      for (const file of groupFiles) {
        dt.items.add(file);
      }
      inputEl.files = dt.files;
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    }
  } catch {
    const cleanupOk = cleanupBridgeAttachmentChips(composerRoot, baselineChips, inputEls, {
      ownedChips,
      guard: opts?.cleanupGuard
    });
    throw {
      code: 'UPLOAD_FAILED' as BridgeErrorCode,
      message: '无法通过 DataTransfer 注入待上传文件',
      diagnostics: { reason: 'inject_files_failed', fileCount: files.length, readyCount: 0, cleanupOk }
    } satisfies UploadFailureInfo;
  }

  return {
    composerRoot,
    inputEl: inputEls[0]!,
    inputEls,
    baselineChips,
    ownedChips,
    expectedCount: files.length,
    cleanup: () =>
      cleanupBridgeAttachmentChips(composerRoot, baselineChips, inputEls, {
        ownedChips,
        guard: opts?.cleanupGuard
      })
  };
}

export function injectFilesIntoInput(
  doc: Document,
  inputEl: HTMLInputElement,
  files: File[],
  composerRoot: HTMLElement,
  opts?: { cleanupGuard?: () => boolean }
): UploadInjectionSession {
  const baselineChips = new Set<Element>(getComposerAttachmentChips(composerRoot));
  const ownedChips = new Set<Element>();
  const view = doc.defaultView;
  const DataTransferCtor =
    (view as (Window & typeof globalThis) | null)?.DataTransfer ??
    (typeof DataTransfer === 'function' ? DataTransfer : undefined);

  if (typeof DataTransferCtor !== 'function') {
    throw {
      code: 'UPLOAD_FAILED' as BridgeErrorCode,
      message: '浏览器环境不支持 DataTransfer 文件注入',
      diagnostics: { reason: 'datatransfer_unavailable', fileCount: files.length, readyCount: 0, cleanupOk: true }
    } satisfies UploadFailureInfo;
  }

  try {
    const dt = new DataTransferCtor();
    for (const file of files) {
      dt.items.add(file);
    }
    inputEl.files = dt.files;
    inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    inputEl.dispatchEvent(new Event('input', { bubbles: true }));
  } catch {
    const cleanupOk = cleanupBridgeAttachmentChips(composerRoot, baselineChips, inputEl, {
      ownedChips,
      guard: opts?.cleanupGuard
    });
    throw {
      code: 'UPLOAD_FAILED' as BridgeErrorCode,
      message: '无法通过 DataTransfer 注入待上传文件',
      diagnostics: { reason: 'inject_files_failed', fileCount: files.length, readyCount: 0, cleanupOk }
    } satisfies UploadFailureInfo;
  }

  return {
    composerRoot,
    inputEl,
    inputEls: [inputEl],
    baselineChips,
    ownedChips,
    expectedCount: files.length,
    cleanup: () =>
      cleanupBridgeAttachmentChips(composerRoot, baselineChips, inputEl, {
        ownedChips,
        guard: opts?.cleanupGuard
      })
  };
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('ABORTED'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('ABORTED'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function waitForUploadsReady(
  session: UploadInjectionSession,
  getSendBtn: () => HTMLElement | null,
  opts: {
    signal: AbortSignal;
    timeoutMs?: number;
    pollMs?: number;
  }
): Promise<{ readyCount: number }> {
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : UPLOAD_LIMITS.READY_TIMEOUT_MS;
  const pollMs =
    typeof opts.pollMs === 'number' && Number.isFinite(opts.pollMs) && opts.pollMs > 0
      ? opts.pollMs
      : UPLOAD_LIMITS.READY_POLL_MS;
  const deadline = Date.now() + timeoutMs;

  let readyCount = 0;
  while (true) {
    if (opts.signal.aborted) {
      const cleanupOk = session.cleanup();
      throw {
        code: 'CANCELLED' as BridgeErrorCode,
        message: '附件上传等待期间任务已取消',
        diagnostics: {
          reason: 'signal_aborted',
          fileCount: session.expectedCount,
          readyCount,
          cleanupOk
        }
      } satisfies UploadFailureInfo;
    }

    if (hasVisibleUploadError(session.composerRoot)) {
      const cleanupOk = session.cleanup();
      throw {
        code: 'UPLOAD_FAILED' as BridgeErrorCode,
        message: 'Gemini 页面报告附件上传失败',
        diagnostics: {
          reason: 'upload_error_banner',
          fileCount: session.expectedCount,
          readyCount,
          cleanupOk
        }
      } satisfies UploadFailureInfo;
    }

    const currentChips = getComposerAttachmentChips(session.composerRoot);
    const addedChips = currentChips.filter((chip) => !session.baselineChips.has(chip));
    if (addedChips.length <= session.expectedCount) {
      for (const chip of addedChips) {
        session.ownedChips.add(chip);
      }
    }
    readyCount = addedChips.filter((chip) => !hasPendingUploadIndicator(chip)).length;
    const composerBusy = hasPendingComposerIndicatorOutsideBaseline(
      session.composerRoot,
      session.baselineChips
    );
    const sendReady = isButtonEnabled(getSendBtn());

    if (
      addedChips.length >= session.expectedCount &&
      readyCount >= addedChips.length &&
      !composerBusy &&
      sendReady
    ) {
      return { readyCount };
    }

    if (Date.now() >= deadline) {
      const cleanupOk = session.cleanup();
      throw {
        code: 'UPLOAD_TIMEOUT' as BridgeErrorCode,
        message: `等待附件上传就绪超时（${timeoutMs}ms）`,
        diagnostics: {
          reason: addedChips.length < session.expectedCount
            ? 'preview_chip_missing'
            : composerBusy || readyCount < addedChips.length
              ? 'upload_still_pending'
              : 'send_button_disabled',
          fileCount: session.expectedCount,
          readyCount,
          cleanupOk
        }
      } satisfies UploadFailureInfo;
    }

    const remaining = deadline - Date.now();
    try {
      await sleepAbortable(Math.min(pollMs, Math.max(1, remaining)), opts.signal);
    } catch {
      const cleanupOk = session.cleanup();
      throw {
        code: 'CANCELLED' as BridgeErrorCode,
        message: '附件上传等待期间任务已取消',
        diagnostics: {
          reason: 'signal_aborted',
          fileCount: session.expectedCount,
          readyCount,
          cleanupOk
        }
      } satisfies UploadFailureInfo;
    }
  }
}
