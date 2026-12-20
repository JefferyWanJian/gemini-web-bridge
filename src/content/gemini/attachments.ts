import {
  ATTACHMENT_LIMITS,
  AttachmentPayload,
  classifyAttachment,
  extensionForMime,
  getExtension,
  mimeForFilename,
  normalizeMime,
  sanitizeFilename,
  uint8ArrayToBase64
} from '../../shared/attachments';
import { GEMINI_SELECTORS, isElementVisible, queryAllStrict } from '../../shared/selectors';

export interface AttachmentFetchHeaders {
  get(name: string): string | null;
}

export interface AttachmentFetchResponse {
  ok: boolean;
  status?: number;
  headers?: AttachmentFetchHeaders;
  body?: { getReader?: () => { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel?: () => Promise<void> } } | null;
  arrayBuffer?: () => Promise<ArrayBuffer>;
  blob?: () => Promise<{ arrayBuffer(): Promise<ArrayBuffer>; size?: number }>;
}

export type AttachmentFetchFn = (
  url: string,
  init?: { credentials?: RequestCredentials }
) => Promise<AttachmentFetchResponse>;

export interface AttachmentExtractionOptions {
  maxFileBytes?: number;
  maxCount?: number;
  maxTotalBytes?: number;
  maxCanvasChars?: number;
  responseIndex?: number;
  source?: string;
  fetchImpl?: AttachmentFetchFn;
  fetchTimeoutMs?: number;
  captureDownloads?: boolean;
  clickWaitMs?: number;
  sleepImpl?: (ms: number) => Promise<void>;
}

const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

export interface AttachmentGroup {
  responseIndex: number;
  attachments: AttachmentPayload[];
}

interface FetchedResource {
  headerMime: string;
  contentDisposition: string;
  contentLength: number;
  bytes?: Uint8Array;
  tooLarge: boolean;
  size: number;
}

type Candidate =
  | {
      type: 'url';
      element: Element;
      url?: string;
      filename?: string;
      mimeHint?: string;
      kindHint?: 'image' | 'file';
      clickTarget?: Element;
    }
  | {
      type: 'canvas';
      element: Element;
      text: string;
      filename?: string;
      mimeType?: string;
    };

const DOWNLOAD_RE = /(?:download|下载|导出|export|另存为|save\s+as)/i;
const ICON_RE = /(?:avatar|logo|icon|favicon|emoji|spinner|badge)/i;
const DOWNLOAD_FILENAME_RE =
  /([^\s"'<>|/\\]+\.(?:pdf|docx?|xlsx?|pptx?|zip|txt|text|md|markdown|json|csv|tsv|xml|ya?ml|html?|css|js|mjs|cjs|tsx?|jsx|py|java|c|cc|cpp|h|hpp|cs|go|rs|rb|php|sql|log|ini|toml|conf|png|jpe?g|gif|webp|bmp|avif|ico|tiff?|svg))/i;

function resolveUrl(raw: string, doc: Document): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^(?:blob:|data:)/i.test(trimmed)) return trimmed;
  try {
    return new URL(trimmed, doc.baseURI || 'https://gemini.google.com/').href;
  } catch {
    return trimmed;
  }
}

function urlPathBasename(url: string): string {
  try {
    if (url.startsWith('data:')) return '';
    const parsed = new URL(url, 'https://gemini.google.com/');
    if (!parsed.pathname) return '';
    const segment = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  } catch {
    return '';
  }
}

function isInsideUserArea(el: Element): boolean {
  return el.closest('user-query, user-message, input-area-v2, input-area, rich-textarea, .ql-editor') !== null;
}

function isInsideChrome(el: Element): boolean {
  return el.closest('message-actions, [role="toolbar"], header, nav') !== null;
}

function isHidden(el: Element): boolean {
  if (el.closest('[hidden], [aria-hidden="true"]')) return true;
  try {
    return !isElementVisible(el);
  } catch {
    return false;
  }
}

function getDomOrderValue(a: Element, b: Element): number {
  if (a === b) return 0;
  const pos = a.compareDocumentPosition(b);
  if (pos & 4) return -1; // DOCUMENT_POSITION_FOLLOWING
  if (pos & 2) return 1; // DOCUMENT_POSITION_PRECEDING
  return 0;
}

function sortCandidates(candidates: Candidate[]): Candidate[] {
  return candidates.sort((a, b) => getDomOrderValue(a.element, b.element));
}

function filenameFromLabel(label: string | null | undefined): string | undefined {
  if (!label) return undefined;
  const match = DOWNLOAD_FILENAME_RE.exec(label);
  return match?.[1];
}

function readAttr(el: Element, names: string[]): string {
  for (const name of names) {
    const value = el.getAttribute(name);
    if (value && value.trim()) return value.trim();
  }
  return '';
}

function findRelatedUrl(element: Element, root: Element): string | undefined {
  const direct = readAttr(element, [
    'data-download-url',
    'data-href',
    'data-url',
    'data-src',
    'ng-reflect-href',
    'ng-reflect-url',
    'ng-reflect-src',
    'href'
  ]);
  if (direct) {
    const url = resolveUrl(direct, element.ownerDocument);
    if (url && !/^(?:javascript:|#)/i.test(url)) return url;
  }

  let cursor: Element | null = element.parentElement;
  let depth = 0;
  while (cursor && depth < 4) {
    const links = Array.from(cursor.querySelectorAll('a[href], [data-download-url], [data-url]'));
    for (const link of links) {
      if (isInsideUserArea(link)) continue;
      if (link === element) continue;
      const href = readAttr(link, ['data-download-url', 'data-href', 'data-url', 'href']);
      if (!href) continue;
      const url = resolveUrl(href, element.ownerDocument);
      if (url && !/^(?:javascript:|#)/i.test(url)) return url;
    }
    const images = Array.from(cursor.querySelectorAll('img[src]'));
    for (const img of images) {
      if (isInsideChrome(img)) continue;
      const src = img.getAttribute('src') ?? '';
      if (!src) continue;
      const url = resolveUrl(src, element.ownerDocument);
      if (/^(?:blob:|data:image\/|https?:)/i.test(url)) return url;
    }
    if (cursor === root) break;
    cursor = cursor.parentElement;
    depth++;
  }
  return undefined;
}

function scanImages(root: Element): Candidate[] {
  const out: Candidate[] = [];
  root.querySelectorAll('img').forEach((img) => {
    if (isInsideUserArea(img) || isInsideChrome(img) || isHidden(img)) return;
    const src = img.getAttribute('src') ?? '';
    if (!src) return;
    if (/^data:image\/svg\+xml/i.test(src)) return;
    const hintText = `${img.getAttribute('alt') ?? ''} ${img.getAttribute('class') ?? ''} ${img.id ?? ''}`;
    if (ICON_RE.test(hintText) && !img.getAttribute('data-filename')) return;
    const width = Number.parseInt(img.getAttribute('width') ?? '', 10);
    const height = Number.parseInt(img.getAttribute('height') ?? '', 10);
    if (Number.isFinite(width) && width > 0 && width <= 24) return;
    if (Number.isFinite(height) && height > 0 && height <= 24) return;

    const url = resolveUrl(src, img.ownerDocument);
    if (!url) return;
    const dataMime = /^data:([^;,]+)/i.exec(src)?.[1];
    const mimeHint = normalizeMime(img.getAttribute('data-mime') || dataMime || '');
    const explicitName = readAttr(img, ['data-filename', 'download']);
    const alt = (img.getAttribute('alt') ?? '').trim();
    const altName = getExtension(alt) ? alt : '';
    out.push({
      type: 'url',
      element: img,
      url,
      filename: explicitName || altName || urlPathBasename(url) || undefined,
      mimeHint,
      kindHint: 'image'
    });
  });
  return out;
}

function scanLinks(root: Element): Candidate[] {
  const out: Candidate[] = [];
  root.querySelectorAll('a[href]').forEach((a) => {
    if (isInsideUserArea(a) || isHidden(a)) return;
    const hrefRaw = (a.getAttribute('href') ?? '').trim();
    if (!hrefRaw || /^(?:javascript:|#|mailto:)/i.test(hrefRaw)) return;
    const url = resolveUrl(hrefRaw, a.ownerDocument);
    if (!url) return;

    const hasDownloadAttr = a.hasAttribute('download');
    const explicitName = readAttr(a, ['download', 'data-filename']);
    const basename = urlPathBasename(url);
    const ext = getExtension(explicitName || basename);
    const label = [a.getAttribute('aria-label'), a.getAttribute('title'), a.textContent]
      .filter(Boolean)
      .join(' ');
    const labelName = filenameFromLabel(label);
    const isBlobOrData = /^(?:blob:|data:)/i.test(url);
    const labelDownload = DOWNLOAD_RE.test(label);

    let filename = explicitName || basename || labelName || undefined;
    if (!filename) {
      const directName = a.getAttribute('download');
      if (directName) filename = directName;
    }

    if (ext && !isAllowedCandidateExtension(ext)) {
      // Explicit executable / unsupported extension: never fetch it.
      return;
    }

    const allowedByExt = Boolean(ext && isAllowedCandidateExtension(ext));
    const downloadish =
      hasDownloadAttr || allowedByExt || isBlobOrData || (labelDownload && Boolean(labelName));
    if (!downloadish) return;

    // A plain blob/image link without download semantics is still only treated
    // as a file if it carries an allowed extension or an explicit download cue.
    const mimeHint = normalizeMime(a.getAttribute('data-mime') || mimeForFilename(filename ?? ''));
    out.push({
      type: 'url',
      element: a,
      url,
      filename,
      mimeHint,
      kindHint: 'file'
    });
  });
  return out;
}

function isAllowedCandidateExtension(ext: string): boolean {
  const probe = classifyAttachment(`probe.${ext}`, '');
  if (probe.reason === 'executable_not_allowed') return false;
  return probe.allowed;
}

function scanButtons(root: Element): Candidate[] {
  const out: Candidate[] = [];
  const selector = 'button, [role="button"], download-button, [data-download-url]';
  root.querySelectorAll(selector).forEach((btn) => {
    if (isInsideUserArea(btn) || isHidden(btn)) return;
    const label = [
      btn.getAttribute('aria-label'),
      btn.getAttribute('title'),
      btn.getAttribute('data-testid'),
      btn.getAttribute('class'),
      btn.textContent
    ]
      .filter(Boolean)
      .join(' ');
    const hasDownloadAttr = Boolean(readAttr(btn, ['data-download-url', 'data-href', 'data-url']));
    const extractedName = filenameFromLabel(label);
    // Only act on explicit download buttons. Generic "export" menu triggers
    // (e.g. "分享和导出") are skipped so we never click menus or open panels.
    const strongDownload =
      /(?:download|下载|另存为|save\s+as)/i.test(label) || Boolean(extractedName);
    if (!hasDownloadAttr && !strongDownload) return;
    const filename =
      readAttr(btn, ['data-filename', 'download']) || extractedName || undefined;
    const url = findRelatedUrl(btn, root);
    const mimeHint = normalizeMime(
      btn.getAttribute('data-mime') || mimeForFilename(filename ?? '')
    );
    if (filename) {
      const ext = getExtension(filename);
      if (ext && !isAllowedCandidateExtension(ext)) return;
    }
    if (url) {
      const urlExt = getExtension(urlPathBasename(url));
      if (urlExt && !isAllowedCandidateExtension(urlExt)) return;
    }
    out.push({
      type: 'url',
      element: btn,
      url,
      filename,
      mimeHint,
      kindHint: 'file',
      clickTarget: url ? undefined : btn
    });
  });
  return out;
}

function extractCanvasText(el: Element): string {
  const explicit = el.getAttribute('data-canvas-content');
  if (explicit && explicit.trim()) return explicit.trim();

  const textarea = el.matches('textarea') ? el : el.querySelector('textarea');
  if (textarea) {
    const value = (textarea as HTMLTextAreaElement).value ?? '';
    if (value.trim()) return value.trim();
  }

  const contentRoot =
    el.querySelector(
      '[data-canvas-content], .canvas-content, canvas-content, .markdown, pre, code, [contenteditable="true"]'
    ) ?? el;
  const clone = contentRoot.cloneNode(true) as Element;
  clone
    .querySelectorAll('button, [role="toolbar"], message-actions, .thought-process, [data-thought]')
    .forEach((n) => n.remove());
  if ((clone as HTMLTextAreaElement).value && !(clone.textContent ?? '').trim()) {
    return ((clone as HTMLTextAreaElement).value ?? '').trim();
  }
  const text = (clone.textContent ?? '').replace(/\r\n/g, '\n').trim();
  return text;
}

function isMarkdownContent(text: string, hint: string): boolean {
  if (/markdown|\bmd\b/i.test(hint)) return true;
  if (/plain|text\/plain|txt/i.test(hint)) return false;
  return /(?:^#{1,6}\s)|(?:^```)|(?:^[-*]\s+)|(?:\[[^\]]+\]\([^)]+\))/m.test(text);
}

function scanCanvas(root: Element): Candidate[] {
  const elements: Element[] = [];
  const add = (el: Element) => {
    if (!el || elements.includes(el)) return;
    const tag = el.tagName.toLowerCase();
    if (tag === 'canvas' || tag === 'button') return;
    if (isInsideUserArea(el) || isHidden(el)) return;
    elements.push(el);
  };

  const explicit = root.querySelectorAll(
    'canvas-panel, canvas-document, canvas-output, generated-canvas, canvas-editor, [data-canvas], [data-canvas-content], [data-canvas-type], [data-test-id*="canvas" i], [aria-label*="canvas" i], [aria-label*="画布"]'
  );
  explicit.forEach(add);
  const hasExplicit = elements.length > 0;
  if (!hasExplicit) {
    root.querySelectorAll('[class*="canvas" i]').forEach(add);
  }

  // Keep only the outermost matching container to avoid duplicating nested text.
  const outermost = elements.filter(
    (el) => !elements.some((other) => other !== el && other.contains(el))
  );

  const out: Candidate[] = [];
  outermost.forEach((el) => {
    const text = extractCanvasText(el);
    if (!text) return;
    const isExplicitAttr =
      el.hasAttribute('data-canvas-content') ||
      el.hasAttribute('data-canvas-type') ||
      el.hasAttribute('data-canvas') ||
      hasExplicit;
    if (text.length < 4 && !el.hasAttribute('data-canvas-content')) return;
    if (!isExplicitAttr && text.length < 20) return;
    if (!isExplicitAttr && !/[\n#`*-]/.test(text)) return;

    const typeHint = readAttr(el, ['data-canvas-type', 'data-type', 'data-format', 'data-mime']);
    const title = readAttr(el, ['data-filename', 'download', 'data-title', 'title']);
    const ariaLabel = readAttr(el, ['aria-label']);
    const ariaFilename = filenameFromLabel(ariaLabel);
    const headingRaw = (
      el.querySelector('h1, h2, h3, .title, [data-title]')?.textContent ?? ''
    ).trim();
    const headingFilename = filenameFromLabel(headingRaw);
    // Real Gemini Canvas panels are often plain contenteditable editors whose
    // generated filename only appears in the surrounding response text
    // ("已为你创建好 hello.md 文档").
    const responseFilename = filenameFromLabel((root.textContent ?? '').slice(-1000));
    let rawName = title || ariaFilename || headingFilename || responseFilename || '';
    if (rawName) {
      const sanitized = sanitizeFilename(rawName, '');
      if (sanitized) rawName = sanitized;
    }
    let filename = rawName || undefined;
    if (filename) {
      const ext = getExtension(filename);
      if (!ext || !isAllowedCandidateExtension(ext)) {
        const extFallback = /markdown|\bmd\b/i.test(typeHint) ? 'md' : 'txt';
        filename = `${filename}.${extFallback}`;
      }
    }
    const finalExt = filename ? getExtension(filename) : '';
    const markdown =
      finalExt === 'md' ||
      finalExt === 'markdown' ||
      (finalExt !== 'txt' && isMarkdownContent(text, typeHint));
    const mimeType = /markdown|\bmd\b/i.test(typeHint) || finalExt === 'md' || finalExt === 'markdown'
      ? 'text/markdown'
      : markdown
        ? 'text/markdown'
        : 'text/plain';
    out.push({ type: 'canvas', element: el, text, filename, mimeType });
  });
  return out;
}

function parseContentDispositionFilename(value: string): string {
  if (!value) return '';
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(value);
  if (star?.[1]) {
    const raw = star[1].trim().replace(/^"|"$/g, '');
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  const plain = /filename\s*=\s*("([^"]+)"|([^;]+))/i.exec(value);
  return (plain?.[2] ?? plain?.[3] ?? '').trim();
}

async function readResponseBytes(
  res: AttachmentFetchResponse,
  maxBytes: number
): Promise<{ bytes?: Uint8Array; tooLarge: boolean; size: number }> {
  const readerFactory = res.body?.getReader;
  if (typeof readerFactory === 'function') {
    const reader = readerFactory.call(res.body);
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const step = await reader.read();
        if (step.done) break;
        const value = step.value;
        if (value && value.byteLength > 0) {
          total += value.byteLength;
          if (total > maxBytes) {
            try {
              await reader.cancel?.();
            } catch {
              // ignore cancel failures
            }
            return { tooLarge: true, size: total };
          }
          chunks.push(value);
        }
      }
    } catch {
      return { tooLarge: false, size: total };
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { bytes: merged, tooLarge: false, size: total };
  }

  if (typeof res.arrayBuffer === 'function') {
    try {
      const ab = await res.arrayBuffer();
      const bytes = ab instanceof Uint8Array ? ab : new Uint8Array(ab);
      if (bytes.byteLength > maxBytes) {
        return { tooLarge: true, size: bytes.byteLength };
      }
      return { bytes, tooLarge: false, size: bytes.byteLength };
    } catch {
      return { tooLarge: false, size: 0 };
    }
  }

  if (typeof res.blob === 'function') {
    try {
      const blob = await res.blob();
      if (typeof blob.size === 'number' && blob.size > maxBytes) {
        return { tooLarge: true, size: blob.size };
      }
      const ab = await blob.arrayBuffer();
      const bytes = ab instanceof Uint8Array ? ab : new Uint8Array(ab);
      return { bytes, tooLarge: bytes.byteLength > maxBytes, size: bytes.byteLength };
    } catch {
      return { tooLarge: false, size: 0 };
    }
  }

  return { tooLarge: false, size: 0 };
}

async function fetchResource(
  url: string,
  fetchImpl: AttachmentFetchFn,
  maxBytes: number
): Promise<FetchedResource | null> {
  if (/^data:/i.test(url)) {
    const match = /^data:([^,]*),(.*)$/is.exec(url);
    if (!match) return null;
    const meta = match[1] ?? '';
    const payload = match[2] ?? '';
    const isBase64 = /;base64/i.test(meta);
    const mime = normalizeMime(meta.split(';')[0] ?? '');
    let bytes: Uint8Array;
    try {
      if (isBase64) {
        const binary = atob(payload.replace(/\s+/g, ''));
        bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i) & 0xff;
      } else {
        bytes = new TextEncoder().encode(decodeURIComponent(payload));
      }
    } catch {
      return null;
    }
    return {
      headerMime: mime,
      contentDisposition: '',
      contentLength: bytes.byteLength,
      bytes: bytes.byteLength > maxBytes ? undefined : bytes,
      tooLarge: bytes.byteLength > maxBytes,
      size: bytes.byteLength
    };
  }

  let res: AttachmentFetchResponse;
  try {
    res = await fetchImpl(url, { credentials: 'same-origin' });
  } catch {
    return null;
  }
  if (!res || res.ok === false) return null;

  const headerMime = normalizeMime(res.headers?.get?.('content-type'));
  const contentDisposition = res.headers?.get?.('content-disposition') ?? '';
  const parsedLength = Number.parseInt(res.headers?.get?.('content-length') ?? '', 10);
  const contentLength = Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : -1;

  if (contentLength > maxBytes) {
    return {
      headerMime,
      contentDisposition,
      contentLength,
      tooLarge: true,
      size: contentLength
    };
  }

  const read = await readResponseBytes(res, maxBytes);
  return {
    headerMime,
    contentDisposition,
    contentLength: contentLength >= 0 ? contentLength : read.size,
    bytes: read.bytes,
    tooLarge: read.tooLarge,
    size: read.size
  };
}

function hasExecutableMagic(bytes: Uint8Array): boolean {
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) return true; // MZ / PE
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x7f &&
    bytes[1] === 0x45 &&
    bytes[2] === 0x4c &&
    bytes[3] === 0x46
  ) {
    return true; // ELF
  }
  if (bytes.length >= 4) {
    const magic = ((bytes[0] ?? 0) << 24) | ((bytes[1] ?? 0) << 16) | ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0);
    if (
      magic === 0xfeedface ||
      magic === 0xfeedfacf ||
      magic === 0xcefaedfe ||
      magic === 0xcffaedfe ||
      magic === 0xcafebabe ||
      magic === 0xbebafeca
    ) {
      return true; // Mach-O / fat binary / Java class
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21) {
    const firstLine = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 128)));
    if (/(?:^|\/|\s)(?:sh|bash|zsh|dash|ksh|csh|fish|cmd|powershell|pwsh)\b/i.test(firstLine)) {
      return true; // shell shebang
    }
  }
  return false;
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createCanvasPayload(
  candidate: Extract<Candidate, { type: 'canvas' }>,
  opts: AttachmentExtractionOptions,
  order: number,
  maxFileBytes: number,
  maxCanvasChars: number
): AttachmentPayload | null {
  const text = candidate.text.slice(0, maxCanvasChars);
  if (!text) return null;
  let mimeType = normalizeMime(candidate.mimeType) || 'text/plain';
  let filename = sanitizeFilename(
    candidate.filename || `gemini-canvas-${order + 1}.${mimeType === 'text/markdown' ? 'md' : 'txt'}`,
    `gemini-canvas-${order + 1}.txt`
  );
  if (!getExtension(filename)) {
    filename = `${filename}.${extensionForMime(mimeType) || 'txt'}`;
  }
  const classification = classifyAttachment(filename, mimeType);
  if (!classification.allowed) return null;
  const bytes = new TextEncoder().encode(text);
  const base = {
    filename: classification.filename,
    mimeType: classification.mimeType || mimeType,
    kind: 'canvas' as const,
    source: opts.source ?? 'canvas',
    responseIndex: opts.responseIndex,
    order
  };
  if (bytes.byteLength > maxFileBytes) {
    return { ...base, size: bytes.byteLength, overLimit: true };
  }
  return { ...base, size: bytes.byteLength, base64: uint8ArrayToBase64(bytes) };
}

async function extractUrlCandidate(
  candidate: Extract<Candidate, { type: 'url' }>,
  opts: AttachmentExtractionOptions,
  order: number,
  maxFileBytes: number,
  fetchImpl: AttachmentFetchFn,
  prefetched?: { url: string; resource: FetchedResource }
): Promise<AttachmentPayload | null> {
  const doc = candidate.element.ownerDocument;
  let url = candidate.url ? resolveUrl(candidate.url, doc) : undefined;
  let filename = candidate.filename?.trim() || '';
  let mimeHint = normalizeMime(candidate.mimeHint);
  let resource: FetchedResource | null = null;

  if (prefetched) {
    url = prefetched.url;
    resource = prefetched.resource;
  } else if (!url && candidate.clickTarget) {
    const captured = await captureDownloadByClick(candidate.clickTarget, opts, maxFileBytes, fetchImpl);
    if (!captured) return null;
    url = captured.url;
    resource = captured.resource;
  }

  if (!url) return null;
  if (/^(?:javascript:|#|mailto:)/i.test(url)) return null;

  const preExt = getExtension(filename);
  if (preExt && !isAllowedCandidateExtension(preExt)) return null;
  const urlExt = getExtension(urlPathBasename(url));
  if (urlExt && !isAllowedCandidateExtension(urlExt)) return null;

  if (!resource) {
    resource = await fetchResource(url, fetchImpl, maxFileBytes);
  }
  if (!resource) return null;

  const rawHeaderMime = normalizeMime(resource.headerMime);
  const headerMime =
    rawHeaderMime === 'application/octet-stream' || rawHeaderMime === 'binary/octet-stream'
      ? ''
      : rawHeaderMime;
  if (headerMime) {
    const mimeProbe = classifyAttachment(`probe.${extensionForMime(headerMime) || 'bin'}`, headerMime);
    if (mimeProbe.reason === 'executable_not_allowed') return null;
    if (!mimeProbe.allowed) return null;
  }

  if (!filename) {
    filename = parseContentDispositionFilename(resource.contentDisposition);
  }
  if (!filename) {
    filename = urlPathBasename(url);
  }
  const resolvedMime = headerMime || mimeHint || mimeForFilename(filename);
  if (!filename) {
    const ext = extensionForMime(resolvedMime) || (candidate.kindHint === 'image' ? 'png' : 'bin');
    filename = `gemini-${candidate.kindHint ?? 'file'}-${order + 1}.${ext}`;
  } else if (!getExtension(filename)) {
    const ext = extensionForMime(resolvedMime);
    if (ext) filename = `${filename}.${ext}`;
  }

  const classification = classifyAttachment(filename, resolvedMime);
  if (!classification.allowed) return null;

  const base = {
    filename: classification.filename,
    mimeType: classification.mimeType || resolvedMime,
    kind: classification.kind,
    source: opts.source ?? (candidate.kindHint === 'image' ? 'image' : 'file'),
    responseIndex: opts.responseIndex,
    order
  };

  if (resource.tooLarge) {
    return {
      ...base,
      size: resource.size > 0 ? resource.size : resource.contentLength > 0 ? resource.contentLength : 0,
      overLimit: true
    };
  }

  const bytes = resource.bytes;
  if (!bytes) return null;
  if (bytes.byteLength > maxFileBytes) {
    return { ...base, size: bytes.byteLength, overLimit: true };
  }
  if (hasExecutableMagic(bytes)) return null;

  return {
    ...base,
    size: bytes.byteLength,
    base64: uint8ArrayToBase64(bytes)
  };
}

async function captureDownloadByClick(
  target: Element,
  opts: AttachmentExtractionOptions,
  maxFileBytes: number,
  fetchImpl: AttachmentFetchFn
): Promise<{ url: string; resource: FetchedResource } | null> {
  if (opts.captureDownloads === false) return null;
  const doc = target.ownerDocument;
  const view = doc.defaultView;
  const MutationObserverCtor = view?.MutationObserver ?? globalThis.MutationObserver;
  if (typeof MutationObserverCtor !== 'function') return null;

  const before = new Set<string>();
  doc.querySelectorAll('a[href]').forEach((a) => {
    const href = a.getAttribute('href');
    if (href) before.add(href);
  });

  const started = new Map<string, Promise<FetchedResource | null>>();
  const urls: string[] = [];

  const consider = (rawHref: string | null | undefined) => {
    if (!rawHref) return;
    const href = resolveUrl(rawHref, doc);
    if (!href || before.has(rawHref) || before.has(href) || started.has(href)) return;
    if (/^(?:javascript:|#|mailto:)/i.test(href)) return;
    urls.push(href);
    // Start fetching immediately inside the observer callback so revoking a
    // blob URL right after the click cannot invalidate the content.
    started.set(href, fetchResource(href, fetchImpl, maxFileBytes));
  };

  const inspectNode = (node: Node) => {
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (el.tagName.toLowerCase() === 'a') {
      consider(el.getAttribute('href'));
    }
    el.querySelectorAll?.('a[href], img[src]').forEach((child) => {
      consider(child.getAttribute('href') ?? child.getAttribute('src'));
    });
  };

  const observer = new MutationObserverCtor((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === 'attributes') {
        const el = mutation.target as Element;
        consider(el.getAttribute('href') ?? el.getAttribute('src'));
      }
      mutation.addedNodes.forEach(inspectNode);
    }
  });
  observer.observe(doc.documentElement ?? doc.body ?? target, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['href', 'src']
  });

  try {
    if (typeof (target as HTMLElement).click === 'function') {
      (target as HTMLElement).click();
    } else {
      target.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
    }
  } catch {
    // ignore click errors from non-interactive elements
  }

  const waitMs = opts.clickWaitMs ?? 300;
  const sleep = opts.sleepImpl ?? sleepDefault;
  await sleep(waitMs);
  observer.disconnect();

  for (const candidateUrl of urls) {
    const promise = started.get(candidateUrl);
    if (!promise) continue;
    const resource = await promise;
    if (resource) {
      return { url: candidateUrl, resource };
    }
  }
  return null;
}

/**
 * Extracts generated images, downloadable files and Canvas text from one
 * assistant response container. User upload/input areas are never scanned.
 */
export async function extractAttachmentsFromResponse(
  responseEl: Element,
  opts: AttachmentExtractionOptions = {}
): Promise<AttachmentPayload[]> {
  if (!responseEl || responseEl.nodeType !== 1) return [];
  if (isInsideUserArea(responseEl)) return [];

  const maxFileBytes = opts.maxFileBytes ?? ATTACHMENT_LIMITS.MAX_FILE_BYTES;
  const maxCount = opts.maxCount ?? ATTACHMENT_LIMITS.MAX_COUNT;
  const maxTotalBytes = opts.maxTotalBytes ?? ATTACHMENT_LIMITS.MAX_TOTAL_BYTES;
  const maxCanvasChars = opts.maxCanvasChars ?? ATTACHMENT_LIMITS.MAX_CANVAS_CHARS;
  const rawFetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as AttachmentFetchFn);
  if (typeof rawFetchImpl !== 'function') return [];
  const fetchTimeoutMs = opts.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const fetchImpl: AttachmentFetchFn = (url, init) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`附件抓取超时（${fetchTimeoutMs}ms）`)),
        fetchTimeoutMs
      );
      Promise.resolve()
        .then(() => rawFetchImpl(url, init))
        .then(
          (res) => {
            clearTimeout(timer);
            resolve(res);
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          }
        );
    });

  const candidates: Candidate[] = [
    ...scanCanvas(responseEl),
    ...scanImages(responseEl),
    ...scanLinks(responseEl),
    ...scanButtons(responseEl)
  ];
  sortCandidates(candidates);

  const results: AttachmentPayload[] = [];
  const seenUrls = new Set<string>();
  const seenCanvas = new Set<string>();
  let totalPayloadBytes = 0;

  for (const candidate of candidates) {
    if (results.length >= maxCount) break;

    if (candidate.type === 'canvas') {
      const dedupeKey = `${candidate.filename ?? ''}|${candidate.text}`;
      if (seenCanvas.has(dedupeKey)) continue;
      seenCanvas.add(dedupeKey);
      const payload = createCanvasPayload(candidate, opts, results.length, maxFileBytes, maxCanvasChars);
      if (!payload) continue;
      if (payload.base64 && totalPayloadBytes + payload.size > maxTotalBytes) break;
      results.push(payload);
      totalPayloadBytes += payload.base64 ? payload.size : 0;
      continue;
    }

    const doc = candidate.element.ownerDocument;
    const resolved = candidate.url ? resolveUrl(candidate.url, doc) : '';
    if (resolved) {
      if (seenUrls.has(resolved)) continue;
      seenUrls.add(resolved);
    }
    const payload = await extractUrlCandidate(
      candidate,
      opts,
      results.length,
      maxFileBytes,
      fetchImpl
    );
    if (!payload) continue;
    if (payload.base64 && totalPayloadBytes + payload.size > maxTotalBytes) break;
    results.push(payload);
    totalPayloadBytes += payload.base64 ? payload.size : 0;
  }

  return results;
}

/**
 * Finds assistant response containers in DOM order. Only `model-response`
 * (or equivalent assistant message) nodes qualify; user queries and the input
 * area are explicitly excluded.
 */
export function getAssistantResponseRoots(doc: Document): HTMLElement[] {
  const roots: HTMLElement[] = [];
  const add = (el: Element | null | undefined, useClosest: boolean) => {
    if (!el) return;
    const candidate = (useClosest ? el.closest('model-response, [data-response-id]') : el) as HTMLElement | null;
    if (!candidate) return;
    if (isInsideUserArea(candidate)) return;
    if (isHidden(candidate)) return;
    if (!roots.includes(candidate)) roots.push(candidate);
  };

  const modelResponses = Array.from(doc.querySelectorAll('model-response'));
  if (modelResponses.length > 0) {
    modelResponses.forEach((el) => add(el, false));
    return roots;
  }

  const hits = queryAllStrict<HTMLElement>(doc, GEMINI_SELECTORS.assistantMessages, {
    requireVisible: true
  });
  if (hits) {
    hits.elements.forEach((el) => add(el, true));
    return roots;
  }

  doc.querySelectorAll('[data-response-id]').forEach((el) => add(el, false));
  return roots;
}

export function resolveAssistantResponseRoot(el: Element): HTMLElement {
  const root = (el.closest('model-response, [data-response-id]') ?? el) as HTMLElement;
  return root;
}

/**
 * Collects attachment groups across all assistant responses (or from an
 * optional baseline index), tagging each item with its responseIndex.
 */
export async function collectAssistantAttachmentGroups(
  doc: Document,
  opts: AttachmentExtractionOptions & { fromIndex?: number } = {}
): Promise<AttachmentGroup[]> {
  const roots = getAssistantResponseRoots(doc);
  const groups: AttachmentGroup[] = [];
  const fromIndex = Math.max(0, opts.fromIndex ?? 0);
  for (let i = fromIndex; i < roots.length; i++) {
    const root = roots[i];
    if (!root) continue;
    const attachments = await extractAttachmentsFromResponse(root, {
      ...opts,
      responseIndex: i
    });
    if (attachments.length > 0) {
      groups.push({ responseIndex: i, attachments });
    }
  }
  return groups;
}
