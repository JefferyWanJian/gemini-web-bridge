import {
  ATTACHMENT_LIMITS,
  AttachmentPayload,
  VIDEO_EXTENSIONS,
  classifyAttachment,
  extensionForMime,
  getExtension,
  isVideoMime,
  mimeForFilename,
  normalizeMime,
  sanitizeFilename,
  uint8ArrayToBase64
} from '../../shared/attachments';
import {
  GEMINI_SELECTORS,
  findOpenModalOverlay,
  isElementVisible,
  isHiddenByAriaOnly,
  queryAllStrict
} from '../../shared/selectors';
import type { MediaMatchSource } from '../../shared/types';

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

export type AttachmentFailureReason =
  | 'hidden_aria'
  | 'no_src'
  | 'img_incomplete'
  | 'zero_dimensions'
  | 'invalid_data_url'
  | 'fetch_timeout'
  | 'cors_or_network'
  | 'fetch_error'
  | `http_status_${number}`
  | 'zero_bytes'
  | 'disallowed_mime'
  | 'disallowed_extension'
  | 'executable_magic'
  | 'click_capture_failed'
  | 'over_total_limit'
  | 'over_count_limit'
  | 'video_fetch_failed'
  | `video_http_status_${number}`
  | 'video_cors_or_network'
  | 'video_disallowed_mime'
  | 'video_too_large'
  | 'video_empty'
  | 'video_no_src'
  | 'video_fetch_timeout';

export interface AttachmentCandidateFailure {
  source: 'image' | 'video' | 'link' | 'button' | 'canvas';
  reason: AttachmentFailureReason;
  status?: number;
}

export interface AttachmentExtractionResult {
  attachments: AttachmentPayload[];
  failures: AttachmentCandidateFailure[];
  attachmentError?: string;
}

export interface AssistantRootDiagnostics {
  visibleRoots: HTMLElement[];
  rawCount: number;
  ariaHiddenCount: number;
  hasOpenOverlay: boolean;
}

export interface AttachmentExtractionOptions {
  maxFileBytes?: number;
  maxVideoBytes?: number;
  maxCount?: number;
  maxTotalBytes?: number;
  maxCanvasChars?: number;
  responseIndex?: number;
  source?: string;
  fetchImpl?: AttachmentFetchFn;
  fetchTimeoutMs?: number;
  videoFetchTimeoutMs?: number;
  signal?: AbortSignal;
  captureDownloads?: boolean;
  clickWaitMs?: number;
  sleepImpl?: (ms: number) => Promise<void>;
  onFailure?: (failure: AttachmentCandidateFailure) => void;
  onError?: (message: string) => void;
}

const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_VIDEO_FETCH_TIMEOUT_MS = 60_000;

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

type FetchResourceResult =
  | { ok: true; resource: FetchedResource }
  | { ok: false; reason: AttachmentFailureReason; status?: number };

type Candidate =
  | {
      type: 'url';
      element: Element;
      url?: string;
      filename?: string;
      mimeHint?: string;
      kindHint?: 'image' | 'video' | 'file';
      sourceType: 'image' | 'video' | 'link' | 'button';
      domState?: 'img_incomplete' | 'zero_dimensions';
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
const GENERATED_IMAGE_CONTAINER_SELECTOR =
  'generated-image, [data-test-id*="generated-image" i], .image-generation-placeholder, .generated-image-container';
export const MEDIA_PLACEHOLDER_TEXT_RE =
  /(?:(?:图片|图像|插画|海报|视频|动画|短片)(?:已)?准备就绪|正在生成(?:您的|你的|一张|一段|一条)?(?:图片|图像|插画|海报|视频|动画|短片)|(?:图片|图像|视频)(?:正在)?(?:生成中|加载中)|已生成(?:您的|你的|一张|一段|一条)?(?:图片|图像|插画|海报|视频|动画|短片)|\b(?:generating|creating|rendering)\s+(?:(?:your|an?|the)\s+)?(?:image|picture|photo|illustration|poster|video|clip|animation)\b|\b(?:your\s+)?(?:image|picture|photo|video|clip|animation)\s+(?:has\s+been\s+)?generated\b|\b(?:your\s+)?(?:image|picture|photo|video|clip|animation)\s+(?:is\s+)?(?:ready|loading|generating)\b)/i;
export const VIDEO_GENERATING_TEXT_RE =
  /(?:正在生成(?:您的|你的|一段|一条)?视频|视频(?:正在生成|生成中|仍在生成|可能需要几分钟)|\b(?:generating|creating|rendering)\s+(?:(?:a|your|the)\s+)?video\b|\byour\s+video\s+may\s+take\s+a\s+few\s+minutes\b|\bvideo\s+(?:generation\s+)?may\s+take\s+a\s+few\s+minutes\b)/i;
export const VIDEO_READY_TEXT_RE =
  /(?:你的视频已准备就绪|视频已准备就绪|视频准备就绪|\byour\s+video\s+is\s+ready\b|\bvideo\s+is\s+ready\b)/i;
const VIDEO_DOWNLOAD_BUTTON_RE = /(?:下载视频|download\s+video)/i;
const DOWNLOAD_FILENAME_RE =
  /([^\s"'<>|/\\]+\.(?:pdf|docx?|xlsx?|pptx?|zip|txt|text|md|markdown|json|csv|tsv|xml|ya?ml|html?|css|js|mjs|cjs|tsx?|jsx|py|java|c|cc|cpp|h|hpp|cs|go|rs|rb|php|sql|log|ini|toml|conf|png|jpe?g|gif|webp|bmp|avif|ico|tiff?|svg|mp4|webm|mov))/i;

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

function readVideoElementSource(video: Element): { url: string; mimeHint: string } | null {
  const doc = video.ownerDocument;
  const htmlVideo = video as HTMLVideoElement;
  const currentSrc = typeof htmlVideo.currentSrc === 'string' ? htmlVideo.currentSrc.trim() : '';
  const attrSrc = (video.getAttribute('src') ?? '').trim();
  const dataMime = normalizeMime(video.getAttribute('data-mime'));

  const directRaw = currentSrc || attrSrc;
  if (directRaw && !/^(?:javascript:|#|mailto:)/i.test(directRaw)) {
    const url = resolveUrl(directRaw, doc);
    if (url && !/^(?:javascript:|#|mailto:)/i.test(url)) {
      const dm = /^data:([^;,]+)/i.exec(directRaw)?.[1];
      return { url, mimeHint: normalizeMime(dataMime || dm || '') };
    }
  }

  const sources = Array.from(video.querySelectorAll('source[src]'));
  const preferred =
    sources.find((s) => isVideoMime(s.getAttribute('type'))) ?? sources[0];
  if (preferred) {
    const srcRaw = (preferred.getAttribute('src') ?? '').trim();
    if (srcRaw && !/^(?:javascript:|#|mailto:)/i.test(srcRaw)) {
      const url = resolveUrl(srcRaw, doc);
      if (url && !/^(?:javascript:|#|mailto:)/i.test(url)) {
        const sourceMime = normalizeMime(preferred.getAttribute('type'));
        const dm = /^data:([^;,]+)/i.exec(srcRaw)?.[1];
        return { url, mimeHint: normalizeMime(sourceMime || dataMime || dm || '') };
      }
    }
  }
  return null;
}

function isVideoDownloadButtonElement(btn: Element): boolean {
  const label = [
    btn.getAttribute('aria-label'),
    btn.getAttribute('title'),
    btn.getAttribute('data-testid'),
    btn.getAttribute('class'),
    btn.textContent
  ]
    .filter(Boolean)
    .join(' ');
  if (VIDEO_DOWNLOAD_BUTTON_RE.test(label)) return true;
  const explicitName =
    readAttr(btn, ['data-filename', 'download']) || filenameFromLabel(label) || '';
  const ext = getExtension(explicitName);
  return Boolean(ext && VIDEO_EXTENSIONS.has(ext));
}

function findRelatedUrl(
  element: Element,
  root: Element,
  opts: { preferVideo?: boolean } = {}
): string | undefined {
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
    if (opts.preferVideo) {
      const videos = Array.from(cursor.querySelectorAll('video'));
      for (const video of videos) {
        if (isInsideUserArea(video) || isInsideChrome(video)) continue;
        const found = readVideoElementSource(video);
        if (found?.url) return found.url;
      }
    }
    const links = Array.from(cursor.querySelectorAll('a[href], [data-download-url], [data-url]'));
    for (const link of links) {
      if (isInsideUserArea(link)) continue;
      if (link === element) continue;
      const href = readAttr(link, ['data-download-url', 'data-href', 'data-url', 'href']);
      if (!href) continue;
      const url = resolveUrl(href, element.ownerDocument);
      if (url && !/^(?:javascript:|#)/i.test(url)) return url;
    }
    if (!opts.preferVideo) {
      const images = Array.from(cursor.querySelectorAll('img[src]'));
      for (const img of images) {
        if (isInsideChrome(img)) continue;
        const src = img.getAttribute('src') ?? '';
        if (!src) continue;
        const url = resolveUrl(src, element.ownerDocument);
        if (/^(?:blob:|data:image\/|https?:)/i.test(url)) return url;
      }
    }
    if (cursor === root) break;
    cursor = cursor.parentElement;
    depth++;
  }
  return undefined;
}

function isDecorativeImage(img: Element): boolean {
  const src = img.getAttribute('src') ?? '';
  if (/^data:image\/svg\+xml/i.test(src)) return true;
  const hintText = `${img.getAttribute('alt') ?? ''} ${img.getAttribute('class') ?? ''} ${img.id ?? ''}`;
  if (ICON_RE.test(hintText) && !img.getAttribute('data-filename') && !img.closest('generated-image')) {
    return true;
  }
  const width = Number.parseInt(img.getAttribute('width') ?? '', 10);
  const height = Number.parseInt(img.getAttribute('height') ?? '', 10);
  if (Number.isFinite(width) && width > 0 && width <= 24) return true;
  if (Number.isFinite(height) && height > 0 && height <= 24) return true;
  return false;
}

function getImageDomState(img: Element): 'ready' | 'img_incomplete' | 'zero_dimensions' {
  const htmlImg = img as HTMLImageElement;
  if (!htmlImg.complete) return 'img_incomplete';
  if (!(typeof htmlImg.naturalWidth === 'number' && htmlImg.naturalWidth > 0)) {
    return 'zero_dimensions';
  }
  return 'ready';
}

export type VideoWaitState = 'none' | 'generating' | 'ready_pending' | 'ready';

export function getVideoWaitState(responseRoot: Element): VideoWaitState {
  if (!responseRoot || responseRoot.nodeType !== 1) return 'none';
  if (isInsideUserArea(responseRoot)) return 'none';

  let hasReadyVideo = false;
  let hasEmptyVideo = false;
  responseRoot.querySelectorAll('video').forEach((video) => {
    if (isInsideUserArea(video) || isInsideChrome(video) || isHidden(video)) return;
    const found = readVideoElementSource(video);
    if (found?.url) {
      hasReadyVideo = true;
    } else {
      hasEmptyVideo = true;
    }
  });
  if (hasReadyVideo) return 'ready';

  let hasVideoDownloadBtn = false;
  let hasVideoDownloadBtnWithUrl = false;
  responseRoot
    .querySelectorAll('button, [role="button"], download-button, [data-download-url]')
    .forEach((btn) => {
      if (isInsideUserArea(btn) || isHidden(btn)) return;
      if (!isVideoDownloadButtonElement(btn)) return;
      hasVideoDownloadBtn = true;
      if (findRelatedUrl(btn, responseRoot, { preferVideo: true })) {
        hasVideoDownloadBtnWithUrl = true;
      }
    });
  if (hasVideoDownloadBtnWithUrl) return 'ready';

  const text = (responseRoot.textContent ?? '').trim();
  const isGeneratingText = Boolean(text && VIDEO_GENERATING_TEXT_RE.test(text));
  const isReadyText = Boolean(text && VIDEO_READY_TEXT_RE.test(text));

  if (hasEmptyVideo) return isGeneratingText ? 'generating' : 'ready_pending';
  if (isGeneratingText) return 'generating';
  if (isReadyText) {
    return hasVideoDownloadBtn ? 'ready' : 'ready_pending';
  }
  return 'none';
}

export function hasPendingVideoInResponse(responseRoot: Element): boolean {
  const state = getVideoWaitState(responseRoot);
  return state === 'generating' || state === 'ready_pending';
}

export function hasVideoDomInResponse(responseRoot: Element): boolean {
  if (!responseRoot || responseRoot.nodeType !== 1) return false;
  if (isInsideUserArea(responseRoot)) return false;

  let found = false;
  responseRoot.querySelectorAll('video, generated-video').forEach((node) => {
    if (found || isInsideUserArea(node) || isInsideChrome(node) || isHidden(node)) return;
    found = true;
  });
  if (found) return true;

  responseRoot
    .querySelectorAll('button, [role="button"], download-button, [data-download-url]')
    .forEach((btn) => {
      if (found || isInsideUserArea(btn) || isHidden(btn)) return;
      if (isVideoDownloadButtonElement(btn)) {
        found = true;
      }
    });
  return found;
}

export function classifyPendingMediaSource(responseRoot: Element): MediaMatchSource {
  if (!responseRoot || responseRoot.nodeType !== 1) return 'none';
  if (isInsideUserArea(responseRoot)) return 'none';

  let readyImageCount = 0;
  let pendingImageCount = 0;

  responseRoot.querySelectorAll('img').forEach((img) => {
    if (isInsideUserArea(img) || isInsideChrome(img)) return;
    if (isDecorativeImage(img)) return;
    if (isHidden(img)) return;
    const src = (img.getAttribute('src') ?? '').trim();
    if (!src) {
      pendingImageCount++;
      return;
    }
    const state = getImageDomState(img);
    if (state === 'ready') {
      readyImageCount++;
    } else {
      pendingImageCount++;
    }
  });

  if (pendingImageCount > 0) return 'dom_node';

  const videoState = getVideoWaitState(responseRoot);
  if (videoState === 'generating' || videoState === 'ready_pending') {
    return hasVideoDomInResponse(responseRoot) ? 'dom_node' : 'video_state';
  }
  if (videoState === 'ready') return 'none';

  if (readyImageCount > 0) return 'none';

  if (responseRoot.querySelector(GENERATED_IMAGE_CONTAINER_SELECTOR)) {
    return 'dom_node';
  }

  const text = (responseRoot.textContent ?? '').trim();
  if (text && MEDIA_PLACEHOLDER_TEXT_RE.test(text)) {
    return 'placeholder_text';
  }
  return 'none';
}

export function hasPendingMediaInResponse(responseRoot: Element): boolean {
  return classifyPendingMediaSource(responseRoot) !== 'none';
}

function scanVideos(root: Element, failures: AttachmentCandidateFailure[]): Candidate[] {
  const out: Candidate[] = [];
  root.querySelectorAll('video').forEach((video) => {
    if (isInsideUserArea(video) || isInsideChrome(video)) return;
    if (isHidden(video)) {
      if (isHiddenByAriaOnly(video)) {
        failures.push({ source: 'video', reason: 'hidden_aria' });
      }
      return;
    }
    const found = readVideoElementSource(video);
    if (!found?.url) {
      failures.push({ source: 'video', reason: 'video_no_src' });
      return;
    }
    const explicitName = readAttr(video, ['data-filename', 'download', 'title']);
    const titleName = explicitName && getExtension(explicitName) ? explicitName : '';
    const filename =
      readAttr(video, ['data-filename', 'download']) ||
      titleName ||
      urlPathBasename(found.url) ||
      undefined;
    const mimeHint = normalizeMime(found.mimeHint || mimeForFilename(filename ?? ''));
    out.push({
      type: 'url',
      element: video,
      url: found.url,
      filename,
      mimeHint,
      kindHint: 'video',
      sourceType: 'video'
    });
  });
  return out;
}

function scanImages(root: Element, failures: AttachmentCandidateFailure[]): Candidate[] {
  const out: Candidate[] = [];
  root.querySelectorAll('img').forEach((img) => {
    if (isInsideUserArea(img) || isInsideChrome(img)) return;
    if (isDecorativeImage(img)) return;
    if (isHidden(img)) {
      if (isHiddenByAriaOnly(img)) {
        failures.push({ source: 'image', reason: 'hidden_aria' });
      }
      return;
    }
    const src = (img.getAttribute('src') ?? '').trim();
    if (!src) {
      failures.push({ source: 'image', reason: 'no_src' });
      return;
    }

    const url = resolveUrl(src, img.ownerDocument);
    if (!url) {
      failures.push({ source: 'image', reason: 'no_src' });
      return;
    }
    const dataMime = /^data:([^;,]+)/i.exec(src)?.[1];
    const mimeHint = normalizeMime(img.getAttribute('data-mime') || dataMime || '');
    const explicitName = readAttr(img, ['data-filename', 'download']);
    const alt = (img.getAttribute('alt') ?? '').trim();
    const altName = getExtension(alt) ? alt : '';
    const domState = getImageDomState(img);
    out.push({
      type: 'url',
      element: img,
      url,
      filename: explicitName || altName || urlPathBasename(url) || undefined,
      mimeHint,
      kindHint: 'image',
      sourceType: 'image',
      domState: domState === 'ready' ? undefined : domState
    });
  });
  return out;
}

function scanLinks(root: Element, failures: AttachmentCandidateFailure[]): Candidate[] {
  const out: Candidate[] = [];
  root.querySelectorAll('a[href]').forEach((a) => {
    if (isInsideUserArea(a)) return;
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

    if (isHidden(a)) {
      if (isHiddenByAriaOnly(a)) {
        failures.push({ source: 'link', reason: 'hidden_aria' });
      }
      return;
    }

    // A plain blob/image link without download semantics is still only treated
    // as a file if it carries an allowed extension or an explicit download cue.
    const mimeHint = normalizeMime(a.getAttribute('data-mime') || mimeForFilename(filename ?? ''));
    const isVideo = isVideoMime(mimeHint) || Boolean(ext && VIDEO_EXTENSIONS.has(ext));
    out.push({
      type: 'url',
      element: a,
      url,
      filename,
      mimeHint,
      kindHint: isVideo ? 'video' : 'file',
      sourceType: isVideo ? 'video' : 'link'
    });
  });
  return out;
}

function isAllowedCandidateExtension(ext: string): boolean {
  const probe = classifyAttachment(`probe.${ext}`, '');
  if (probe.reason === 'executable_not_allowed') return false;
  return probe.allowed;
}

function scanButtons(root: Element, failures: AttachmentCandidateFailure[]): Candidate[] {
  const out: Candidate[] = [];
  const selector = 'button, [role="button"], download-button, [data-download-url]';
  root.querySelectorAll(selector).forEach((btn) => {
    if (isInsideUserArea(btn)) return;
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
    const isVideoBtn = isVideoDownloadButtonElement(btn);
    if (isHidden(btn)) {
      if (isHiddenByAriaOnly(btn)) {
        failures.push({ source: isVideoBtn ? 'video' : 'button', reason: 'hidden_aria' });
      }
      return;
    }
    const filename =
      readAttr(btn, ['data-filename', 'download']) || extractedName || undefined;
    const url = findRelatedUrl(btn, root, { preferVideo: isVideoBtn });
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
      kindHint: isVideoBtn ? 'video' : 'file',
      sourceType: isVideoBtn ? 'video' : 'button',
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

function classifyFetchError(err: unknown): AttachmentFailureReason {
  if (err && typeof err === 'object') {
    const tagged = err as { name?: unknown; isBridgeFetchTimeout?: unknown };
    if (tagged.isBridgeFetchTimeout === true || tagged.name === 'TimeoutError') {
      return 'fetch_timeout';
    }
    if (err instanceof TypeError || tagged.name === 'TypeError') {
      return 'cors_or_network';
    }
  }
  return 'fetch_error';
}

async function fetchResource(
  url: string,
  fetchImpl: AttachmentFetchFn,
  maxBytes: number
): Promise<FetchResourceResult> {
  if (/^data:/i.test(url)) {
    const match = /^data:([^,]*),(.*)$/is.exec(url);
    if (!match) return { ok: false, reason: 'invalid_data_url' };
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
      return { ok: false, reason: 'invalid_data_url' };
    }
    return {
      ok: true,
      resource: {
        headerMime: mime,
        contentDisposition: '',
        contentLength: bytes.byteLength,
        bytes: bytes.byteLength > maxBytes ? undefined : bytes,
        tooLarge: bytes.byteLength > maxBytes,
        size: bytes.byteLength
      }
    };
  }

  let res: AttachmentFetchResponse;
  try {
    res = await fetchImpl(url, { credentials: 'same-origin' });
  } catch (err) {
    return { ok: false, reason: classifyFetchError(err) };
  }
  if (!res) {
    return { ok: false, reason: 'fetch_error' };
  }
  if (res.ok === false) {
    const status = typeof res.status === 'number' && Number.isInteger(res.status) && res.status >= 100 && res.status <= 599
      ? res.status
      : undefined;
    return {
      ok: false,
      reason: status !== undefined ? `http_status_${status}` : 'fetch_error',
      ...(status !== undefined ? { status } : {})
    };
  }

  const headerMime = normalizeMime(res.headers?.get?.('content-type'));
  const contentDisposition = res.headers?.get?.('content-disposition') ?? '';
  const parsedLength = Number.parseInt(res.headers?.get?.('content-length') ?? '', 10);
  const contentLength = Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : -1;

  if (contentLength > maxBytes) {
    return {
      ok: true,
      resource: {
        headerMime,
        contentDisposition,
        contentLength,
        tooLarge: true,
        size: contentLength
      }
    };
  }

  const read = await readResponseBytes(res, maxBytes);
  return {
    ok: true,
    resource: {
      headerMime,
      contentDisposition,
      contentLength: contentLength >= 0 ? contentLength : read.size,
      bytes: read.bytes,
      tooLarge: read.tooLarge,
      size: read.size
    }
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

type ExtractUrlCandidateResult =
  | { ok: true; payload: AttachmentPayload }
  | { ok: false; failures: AttachmentCandidateFailure[] };

function formatSanitizedAttachmentError(
  failures: AttachmentCandidateFailure[],
  succeededCount: number
): string | undefined {
  if (failures.length === 0) return undefined;
  const reasons: string[] = [];
  for (const failure of failures) {
    if (!reasons.includes(failure.reason)) {
      reasons.push(failure.reason);
    }
    if (reasons.length >= 6) break;
  }
  const prefix = succeededCount === 0 ? '附件提取失败' : '附件提取不完整';
  return `${prefix}（${failures.length} 项失败：${reasons.join(', ')}）`;
}

function mapVideoFailureReason(reason: AttachmentFailureReason): AttachmentFailureReason {
  if (reason.startsWith('video_')) return reason;
  if (reason === 'hidden_aria') return 'hidden_aria';
  if (reason === 'no_src') return 'video_no_src';
  if (reason === 'zero_bytes') return 'video_empty';
  if (reason === 'cors_or_network') return 'video_cors_or_network';
  if (reason === 'fetch_timeout') return 'video_fetch_timeout';
  if (reason === 'fetch_error' || reason === 'invalid_data_url' || reason === 'click_capture_failed') {
    return 'video_fetch_failed';
  }
  if (reason.startsWith('http_status_')) {
    const code = reason.slice('http_status_'.length);
    return `video_http_status_${Number(code)}` as AttachmentFailureReason;
  }
  if (
    reason === 'disallowed_mime' ||
    reason === 'disallowed_extension' ||
    reason === 'executable_magic'
  ) {
    return 'video_disallowed_mime';
  }
  return reason;
}

async function extractUrlCandidate(
  candidate: Extract<Candidate, { type: 'url' }>,
  opts: AttachmentExtractionOptions,
  order: number,
  maxFileBytes: number,
  fetchImpl: AttachmentFetchFn,
  prefetched?: { url: string; resource: FetchedResource }
): Promise<ExtractUrlCandidateResult> {
  const source = candidate.sourceType;
  const isVideoCandidate = candidate.kindHint === 'video' || source === 'video';
  const fail = (
    reason: AttachmentFailureReason,
    status?: number,
    includeDomState = true
  ): ExtractUrlCandidateResult => {
    const mappedReason = isVideoCandidate ? mapVideoFailureReason(reason) : reason;
    const list: AttachmentCandidateFailure[] = [
      { source, reason: mappedReason, ...(status !== undefined ? { status } : {}) }
    ];
    if (includeDomState && candidate.domState && candidate.domState !== mappedReason) {
      list.push({ source, reason: candidate.domState });
    }
    return { ok: false, failures: list };
  };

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
    if (!captured) return fail('click_capture_failed', undefined, false);
    url = captured.url;
    resource = captured.resource;
  }

  if (!url) return fail('no_src', undefined, false);
  if (/^(?:javascript:|#|mailto:)/i.test(url)) return fail('no_src', undefined, false);

  const preExt = getExtension(filename);
  if (preExt && !isAllowedCandidateExtension(preExt)) return fail('disallowed_extension', undefined, false);
  const urlExt = getExtension(urlPathBasename(url));
  if (urlExt && !isAllowedCandidateExtension(urlExt)) return fail('disallowed_extension', undefined, false);

  if (!resource) {
    const fetched = await fetchResource(url, fetchImpl, maxFileBytes);
    if (!fetched.ok) {
      return fail(fetched.reason, fetched.status, true);
    }
    resource = fetched.resource;
  }

  const rawHeaderMime = normalizeMime(resource.headerMime);
  const headerMime =
    rawHeaderMime === 'application/octet-stream' || rawHeaderMime === 'binary/octet-stream'
      ? ''
      : rawHeaderMime;
  if (headerMime) {
    const mimeProbe = classifyAttachment(`probe.${extensionForMime(headerMime) || 'bin'}`, headerMime);
    if (mimeProbe.reason === 'executable_not_allowed' || !mimeProbe.allowed) {
      return fail('disallowed_mime', undefined, false);
    }
  }

  if (!filename) {
    filename = parseContentDispositionFilename(resource.contentDisposition);
  }
  if (!filename) {
    filename = urlPathBasename(url);
  }
  const resolvedMime = headerMime || mimeHint || mimeForFilename(filename);
  if (!filename) {
    const ext =
      extensionForMime(resolvedMime) ||
      (candidate.kindHint === 'image' ? 'png' : candidate.kindHint === 'video' ? 'mp4' : 'bin');
    filename = `gemini-${candidate.kindHint ?? 'file'}-${order + 1}.${ext}`;
  } else if (!getExtension(filename)) {
    const ext = extensionForMime(resolvedMime);
    if (ext) filename = `${filename}.${ext}`;
  }

  const classification = classifyAttachment(filename, resolvedMime);
  if (!classification.allowed) {
    return fail(
      classification.reason === 'executable_not_allowed' ? 'disallowed_extension' : 'disallowed_mime',
      undefined,
      false
    );
  }

  const base = {
    filename: classification.filename,
    mimeType: classification.mimeType || resolvedMime,
    kind: classification.kind,
    source:
      opts.source ??
      (candidate.kindHint === 'image'
        ? 'image'
        : candidate.kindHint === 'video' || classification.kind === 'video'
          ? 'video'
          : 'file'),
    responseIndex: opts.responseIndex,
    order
  };

  if (resource.tooLarge) {
    if (isVideoCandidate || classification.kind === 'video') {
      return fail('video_too_large', undefined, false);
    }
    return {
      ok: true,
      payload: {
        ...base,
        size: resource.size > 0 ? resource.size : resource.contentLength > 0 ? resource.contentLength : 0,
        overLimit: true
      }
    };
  }

  const bytes = resource.bytes;
  if (!bytes || bytes.byteLength === 0) return fail('zero_bytes', undefined, true);
  if (bytes.byteLength > maxFileBytes) {
    if (isVideoCandidate || classification.kind === 'video') {
      return fail('video_too_large', undefined, false);
    }
    return { ok: true, payload: { ...base, size: bytes.byteLength, overLimit: true } };
  }
  if (hasExecutableMagic(bytes)) return fail('executable_magic', undefined, false);

  return {
    ok: true,
    payload: {
      ...base,
      size: bytes.byteLength,
      base64: uint8ArrayToBase64(bytes)
    }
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

  const started = new Map<string, Promise<FetchResourceResult>>();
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
    const result = await promise;
    if (result.ok) {
      return { url: candidateUrl, resource: result.resource };
    }
  }
  return null;
}

/**
 * Extracts generated images, downloadable files and Canvas text from one
 * assistant response container and returns sanitized candidate failure details.
 */
export async function extractAttachmentsDetailed(
  responseEl: Element,
  opts: AttachmentExtractionOptions = {}
): Promise<AttachmentExtractionResult> {
  if (!responseEl || responseEl.nodeType !== 1) return { attachments: [], failures: [] };
  if (isInsideUserArea(responseEl)) return { attachments: [], failures: [] };

  const maxFileBytes = opts.maxFileBytes ?? ATTACHMENT_LIMITS.MAX_FILE_BYTES;
  const maxVideoBytes =
    opts.maxVideoBytes ?? opts.maxFileBytes ?? ATTACHMENT_LIMITS.MAX_VIDEO_BYTES;
  const maxCount = opts.maxCount ?? ATTACHMENT_LIMITS.MAX_COUNT;
  const maxTotalBytes = opts.maxTotalBytes ?? ATTACHMENT_LIMITS.MAX_TOTAL_BYTES;
  const maxCanvasChars = opts.maxCanvasChars ?? ATTACHMENT_LIMITS.MAX_CANVAS_CHARS;
  const rawFetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as AttachmentFetchFn);
  if (typeof rawFetchImpl !== 'function') return { attachments: [], failures: [] };
  const fetchTimeoutMs = opts.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const videoFetchTimeoutMs = opts.videoFetchTimeoutMs ?? opts.fetchTimeoutMs ?? DEFAULT_VIDEO_FETCH_TIMEOUT_MS;
  const makeFetchWithTimeout = (timeoutMs: number): AttachmentFetchFn => (url, init) =>
    new Promise((resolve, reject) => {
      if (opts.signal?.aborted) {
        reject(Object.assign(new Error('附件抓取已取消'), { name: 'AbortError' }));
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(Object.assign(new Error('附件抓取已取消'), { name: 'AbortError' }));
      };
      const timer = setTimeout(() => {
        opts.signal?.removeEventListener('abort', onAbort);
        const timeoutErr = Object.assign(new Error(`附件抓取超时（${timeoutMs}ms）`), {
          name: 'TimeoutError',
          isBridgeFetchTimeout: true
        });
        reject(timeoutErr);
      }, timeoutMs);
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      Promise.resolve()
        .then(() => rawFetchImpl(url, init))
        .then(
          (res) => {
            clearTimeout(timer);
            opts.signal?.removeEventListener('abort', onAbort);
            resolve(res);
          },
          (err) => {
            clearTimeout(timer);
            opts.signal?.removeEventListener('abort', onAbort);
            reject(err);
          }
        );
    });
  const fetchImpl = makeFetchWithTimeout(fetchTimeoutMs);
  const videoFetchImpl = makeFetchWithTimeout(videoFetchTimeoutMs);

  const failures: AttachmentCandidateFailure[] = [];
  const recordFailure = (failure: AttachmentCandidateFailure) => {
    failures.push(failure);
    try {
      opts.onFailure?.(failure);
    } catch {
      // ignore callback failures
    }
  };

  const scanFailures: AttachmentCandidateFailure[] = [];
  const candidates: Candidate[] = [
    ...scanCanvas(responseEl),
    ...scanImages(responseEl, scanFailures),
    ...scanVideos(responseEl, scanFailures),
    ...scanLinks(responseEl, scanFailures),
    ...scanButtons(responseEl, scanFailures)
  ];
  for (const failure of scanFailures) {
    recordFailure(failure);
  }
  sortCandidates(candidates);

  const results: AttachmentPayload[] = [];
  const seenUrls = new Set<string>();
  const seenCanvas = new Set<string>();
  let totalPayloadBytes = 0;

  for (const candidate of candidates) {
    if (opts.signal?.aborted) {
      break;
    }
    if (results.length >= maxCount) {
      recordFailure({
        source: candidate.type === 'canvas' ? 'canvas' : candidate.sourceType,
        reason: 'over_count_limit'
      });
      break;
    }

    if (candidate.type === 'canvas') {
      const dedupeKey = `${candidate.filename ?? ''}|${candidate.text}`;
      if (seenCanvas.has(dedupeKey)) continue;
      seenCanvas.add(dedupeKey);
      const payload = createCanvasPayload(candidate, opts, results.length, maxFileBytes, maxCanvasChars);
      if (!payload) {
        recordFailure({ source: 'canvas', reason: 'disallowed_mime' });
        continue;
      }
      if (payload.base64 && totalPayloadBytes + payload.size > maxTotalBytes) {
        recordFailure({ source: 'canvas', reason: 'over_total_limit' });
        break;
      }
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
    const extracted = await extractUrlCandidate(
      candidate,
      opts,
      results.length,
      candidate.kindHint === 'video' ? maxVideoBytes : maxFileBytes,
      candidate.kindHint === 'video' ? videoFetchImpl : fetchImpl
    );
    if (!extracted.ok) {
      for (const failure of extracted.failures) {
        recordFailure(failure);
      }
      continue;
    }
    const payload = extracted.payload;
    if (payload.base64 && totalPayloadBytes + payload.size > maxTotalBytes) {
      recordFailure({ source: candidate.sourceType, reason: 'over_total_limit' });
      break;
    }
    results.push(payload);
    totalPayloadBytes += payload.base64 ? payload.size : 0;
  }

  const attachmentError = formatSanitizedAttachmentError(failures, results.length);
  if (attachmentError) {
    try {
      opts.onError?.(attachmentError);
    } catch {
      // ignore callback failures
    }
  }
  return {
    attachments: results,
    failures,
    ...(attachmentError ? { attachmentError } : {})
  };
}

/**
 * Extracts generated images, downloadable files and Canvas text from one
 * assistant response container. User upload/input areas are never scanned.
 */
export async function extractAttachmentsFromResponse(
  responseEl: Element,
  opts: AttachmentExtractionOptions = {}
): Promise<AttachmentPayload[]> {
  const result = await extractAttachmentsDetailed(responseEl, opts);
  return result.attachments;
}

/**
 * Inspects assistant response containers while distinguishing genuinely missing
 * history from existing `<model-response>` nodes hidden by an open modal/lightbox
 * using ancestor `aria-hidden="true"`.
 */
export function inspectAssistantResponseRoots(doc: Document): AssistantRootDiagnostics {
  const modelResponses = Array.from(doc.querySelectorAll<HTMLElement>('model-response')).filter(
    (el) => !isInsideUserArea(el)
  );
  const rawCandidates =
    modelResponses.length > 0
      ? modelResponses
      : Array.from(doc.querySelectorAll<HTMLElement>('[data-response-id]')).filter(
          (el) => !isInsideUserArea(el)
        );
  const ariaHiddenCount = rawCandidates.filter((el) => isHiddenByAriaOnly(el)).length;
  const visibleRoots = getAssistantResponseRoots(doc);
  const hasOpenOverlay = findOpenModalOverlay(doc) !== null;
  return {
    visibleRoots,
    rawCount: rawCandidates.length,
    ariaHiddenCount,
    hasOpenOverlay
  };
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
