export type AttachmentKind = 'image' | 'video' | 'file' | 'canvas';

export interface AttachmentDescriptor {
  filename: string;
  mimeType: string;
  size: number;
  kind?: AttachmentKind;
  source?: string;
  responseIndex?: number;
  order?: number;
}

export interface AttachmentPayload extends AttachmentDescriptor {
  /**
   * Base64-encoded content. Omitted only when the file exceeds the configured
   * per-file limit (metadata-only) or when the extractor did not fetch content.
   */
  base64?: string;
  /** True when the extractor observed the file but intentionally skipped the body. */
  overLimit?: boolean;
}

export interface AttachmentMeta extends AttachmentDescriptor {
  id: string;
  stored: boolean;
  rejected?: boolean;
  reason?: string;
  originalFilename?: string;
  path?: string;
  storedFilename?: string;
  dateDir?: string;
  downloadPath?: string;
  downloadUrl?: string;
  localUrl?: string;
  createdAt?: string;
}

export const ATTACHMENT_LIMITS = {
  MAX_FILE_BYTES: 20 * 1024 * 1024,
  MAX_VIDEO_BYTES: 60 * 1024 * 1024,
  MAX_COUNT: 10,
  MAX_TOTAL_BYTES: 100 * 1024 * 1024,
  MAX_CANVAS_CHARS: 2 * 1024 * 1024
} as const;

export const UPLOAD_LIMITS = {
  MAX_FILES_PER_REQUEST: 4,
  MAX_IMAGE_BYTES: 10 * 1024 * 1024,
  MAX_FILE_BYTES: 20 * 1024 * 1024,
  MAX_TOTAL_BYTES: 30 * 1024 * 1024,
  TTL_MS: 30 * 60 * 1000,
  READY_TIMEOUT_MS: 30_000,
  READY_POLL_MS: 250
} as const;

export interface UploadFileDescriptor {
  uploadId: string;
  filename: string;
  mimeType: string;
  size: number;
  sha256: string;
}

export interface UploadTransferPayload extends UploadFileDescriptor {
  base64: string;
}

export const EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  'exe',
  'msi',
  'dmg',
  'pkg',
  'app',
  'com',
  'scr',
  'bat',
  'cmd',
  'sh',
  'bash',
  'zsh',
  'csh',
  'ksh',
  'fish',
  'ps1',
  'psm1',
  'vbs',
  'vbe',
  'jar',
  'apk',
  'ipa',
  'dll',
  'so',
  'dylib',
  'bin',
  'run',
  'deb',
  'rpm',
  'msc',
  'cpl',
  'hta',
  'jse',
  'wsf',
  'wsh',
  'lnk',
  'reg',
  'elf',
  'out'
]);

export const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'avif',
  'ico',
  'tif',
  'tiff',
  'svg'
]);

export const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set([
  'mp4',
  'webm',
  'mov'
]);

export const DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  'pdf',
  'docx',
  'xlsx',
  'pptx',
  'doc',
  'xls',
  'ppt',
  'zip'
]);

export const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  'txt',
  'text',
  'md',
  'markdown',
  'json',
  'csv',
  'tsv',
  'xml',
  'yaml',
  'yml',
  'html',
  'htm',
  'css',
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'py',
  'java',
  'c',
  'cc',
  'cpp',
  'h',
  'hpp',
  'cs',
  'go',
  'rs',
  'rb',
  'php',
  'sql',
  'log',
  'ini',
  'toml',
  'conf'
]);

export const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  doc: 'application/msword',
  xls: 'application/vnd.ms-excel',
  ppt: 'application/vnd.ms-powerpoint',
  zip: 'application/zip',
  txt: 'text/plain',
  text: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  json: 'application/json',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  xml: 'application/xml',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'application/javascript',
  mjs: 'application/javascript',
  cjs: 'application/javascript',
  ts: 'text/plain',
  tsx: 'text/plain',
  jsx: 'text/plain',
  py: 'text/plain',
  java: 'text/plain',
  c: 'text/plain',
  cc: 'text/plain',
  cpp: 'text/plain',
  h: 'text/plain',
  hpp: 'text/plain',
  cs: 'text/plain',
  go: 'text/plain',
  rs: 'text/plain',
  rb: 'text/plain',
  php: 'text/plain',
  sql: 'text/plain',
  log: 'text/plain',
  ini: 'text/plain',
  toml: 'text/plain',
  conf: 'text/plain'
};

const ALLOWED_VIDEO_MIMES: ReadonlySet<string> = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime'
]);

const ALLOWED_APPLICATION_MIMES: ReadonlySet<string> = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/zip',
  'application/x-zip-compressed',
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/yaml',
  'application/x-yaml',
  'application/typescript'
]);

const EXECUTABLE_MIME_RE =
  /(?:x-msdownload|x-msdos|x-dosexec|x-ms-installer|x-msi|x-elf|x-executable|x-mach-binary|portable-executable|x-sh\b|x-shellscript|x-bat|x-csh|x-msdos-program|java-archive|x-java-archive|android\.package-archive|x-apple-diskimage|x-apple-pkg|vnd\.microsoft\.portable-executable|x-httpd-php|x-perl)/i;

export function normalizeMime(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw.split(';')[0]?.trim().toLowerCase() ?? '';
}

export function getExtension(filename: string): string {
  if (typeof filename !== 'string') return '';
  const base = filename.trim();
  const idx = base.lastIndexOf('.');
  if (idx <= 0 || idx === base.length - 1) return '';
  return base.slice(idx + 1).toLowerCase();
}

export function getBaseName(filename: string): string {
  if (typeof filename !== 'string') return '';
  const normalized = filename.replace(/\\/g, '/');
  const parts = normalized.split('/');
  return parts[parts.length - 1] ?? '';
}

/**
 * Sanitizes an untrusted filename: takes the basename, strips control
 * characters/path separators, removes `..` runs, removes characters illegal in
 * filenames, trims leading/trailing dots and enforces a length cap.
 */
export function sanitizeFilename(raw: unknown, fallback = 'attachment'): string {
  let name = typeof raw === 'string' ? raw : '';
  name = getBaseName(name);
  // Remove control chars (C0 + DEL) and null bytes.
  name = name.replace(/[\u0000-\u001f\u007f]/g, '');
  // Collapse any remaining path separators.
  name = name.replace(/[\\/]+/g, '_');
  // Remove traversal runs and repeated dots.
  name = name.replace(/\.{2,}/g, '.');
  // Windows/POSIX unsafe filename characters.
  name = name.replace(/[<>:"|?*]/g, '_');
  // Collapse whitespace.
  name = name.replace(/\s+/g, ' ').trim();
  // Strip leading/trailing dots and spaces.
  name = name.replace(/^[\s.]+/, '').replace(/[\s.]+$/, '');
  if (!name) {
    name = fallback;
  }
  if (name.length > 120) {
    const extIdx = name.lastIndexOf('.');
    const hasExt = extIdx > 0 && name.length - extIdx <= 16;
    const ext = hasExt ? name.slice(extIdx) : '';
    const stem = hasExt ? name.slice(0, extIdx) : name;
    name = `${stem.slice(0, Math.max(1, 120 - ext.length))}${ext}`;
  }
  return name || fallback;
}

export function isExecutableExtension(extOrFilename: string): boolean {
  const raw = typeof extOrFilename === 'string' ? extOrFilename.toLowerCase().trim() : '';
  if (!raw) return false;
  const ext = raw.includes('.') ? getExtension(raw) : raw.replace(/^\./, '');
  return EXECUTABLE_EXTENSIONS.has(ext);
}

export function isExecutableMime(mime: string | null | undefined): boolean {
  const normalized = normalizeMime(mime);
  if (!normalized) return false;
  return EXECUTABLE_MIME_RE.test(normalized);
}

export function mimeForFilename(filename: string): string {
  const ext = getExtension(filename);
  return EXTENSION_MIME_MAP[ext] ?? '';
}

export function extensionForMime(mime: string | null | undefined): string {
  const normalized = normalizeMime(mime);
  if (!normalized) return '';
  const exact: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/bmp': 'bmp',
    'image/avif': 'avif',
    'image/x-icon': 'ico',
    'image/tiff': 'tif',
    'image/svg+xml': 'svg',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'application/pdf': 'pdf',
    'application/msword': 'doc',
    'application/vnd.ms-excel': 'xls',
    'application/vnd.ms-powerpoint': 'ppt',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'application/zip': 'zip',
    'application/x-zip-compressed': 'zip',
    'application/json': 'json',
    'application/xml': 'xml',
    'application/javascript': 'js',
    'application/x-javascript': 'js',
    'text/plain': 'txt',
    'text/markdown': 'md',
    'text/csv': 'csv',
    'text/tab-separated-values': 'tsv',
    'text/html': 'html',
    'text/css': 'css',
    'text/xml': 'xml',
    'application/yaml': 'yaml',
    'application/x-yaml': 'yaml',
    'text/yaml': 'yaml'
  };
  if (exact[normalized]) return exact[normalized] ?? '';
  if (normalized.startsWith('image/')) {
    const sub = normalized.slice('image/'.length);
    return sub === 'svg+xml' ? 'svg' : sub.replace(/[^a-z0-9]/g, '') || 'img';
  }
  if (normalized.startsWith('text/')) return 'txt';
  return '';
}

export function isAllowedExtension(extOrFilename: string): boolean {
  const raw = typeof extOrFilename === 'string' ? extOrFilename.toLowerCase().trim() : '';
  if (!raw) return false;
  const ext = raw.includes('.') ? getExtension(raw) : raw.replace(/^\./, '');
  if (!ext) return false;
  if (EXECUTABLE_EXTENSIONS.has(ext)) return false;
  return (
    IMAGE_EXTENSIONS.has(ext) ||
    VIDEO_EXTENSIONS.has(ext) ||
    DOCUMENT_EXTENSIONS.has(ext) ||
    TEXT_EXTENSIONS.has(ext)
  );
}

export function isAllowedMime(mime: string | null | undefined): boolean {
  const normalized = normalizeMime(mime);
  if (!normalized) return false;
  if (isExecutableMime(normalized)) return false;
  if (normalized.startsWith('image/')) return true;
  if (ALLOWED_VIDEO_MIMES.has(normalized)) return true;
  if (normalized.startsWith('text/')) return true;
  return ALLOWED_APPLICATION_MIMES.has(normalized);
}

export function isVideoMime(mime: string | null | undefined): boolean {
  return ALLOWED_VIDEO_MIMES.has(normalizeMime(mime));
}

export function attachmentKindFor(filename: string, mime: string | null | undefined): AttachmentKind {
  const normalized = normalizeMime(mime);
  const ext = getExtension(filename);
  if (normalized.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (ALLOWED_VIDEO_MIMES.has(normalized) || VIDEO_EXTENSIONS.has(ext)) return 'video';
  return 'file';
}

export interface AttachmentClassification {
  allowed: boolean;
  reason?: 'executable_not_allowed' | 'type_not_allowed';
  filename: string;
  mimeType: string;
  kind: AttachmentKind;
}

export function classifyAttachment(
  rawFilename: unknown,
  rawMime: string | null | undefined
): AttachmentClassification {
  const filename = sanitizeFilename(rawFilename, 'attachment');
  let ext = getExtension(filename);
  const mimeHint = normalizeMime(rawMime);

  if (isExecutableExtension(filename) || isExecutableMime(mimeHint)) {
    return {
      allowed: false,
      reason: 'executable_not_allowed',
      filename,
      mimeType: mimeHint || mimeForFilename(filename),
      kind: 'file'
    };
  }

  if (!ext) {
    const derivedExt = extensionForMime(mimeHint);
    if (derivedExt) {
      return finalize(`${filename}.${derivedExt}`, mimeHint);
    }
  }

  const extAllowed = ext ? isAllowedExtension(ext) : false;
  const mimeAllowed = mimeHint ? isAllowedMime(mimeHint) : false;

  if (ext) {
    if (!extAllowed) {
      return {
        allowed: false,
        reason: 'type_not_allowed',
        filename,
        mimeType: mimeHint || mimeForFilename(filename),
        kind: 'file'
      };
    }
    if (mimeHint && !mimeAllowed) {
      // Both extension and MIME must pass the whitelist; a mismatched header
      // (e.g. .exe served as text/plain, or .pdf served as an executable type)
      // is rejected rather than guessed.
      return {
        allowed: false,
        reason: 'type_not_allowed',
        filename,
        mimeType: mimeHint,
        kind: 'file'
      };
    }
    return finalize(filename, mimeHint || mimeForFilename(filename));
  }

  if (!mimeAllowed) {
    return {
      allowed: false,
      reason: 'type_not_allowed',
      filename,
      mimeType: mimeHint,
      kind: 'file'
    };
  }
  return finalize(filename, mimeHint);
}

function finalize(filename: string, mimeType: string): AttachmentClassification {
  const normalizedMime = normalizeMime(mimeType);
  if (isExecutableExtension(filename) || isExecutableMime(normalizedMime)) {
    return {
      allowed: false,
      reason: 'executable_not_allowed',
      filename,
      mimeType: normalizedMime,
      kind: 'file'
    };
  }
  return {
    allowed: true,
    filename,
    mimeType: normalizedMime,
    kind: attachmentKindFor(filename, normalizedMime)
  };
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function utf8ToBase64(text: string): string {
  return uint8ArrayToBase64(new TextEncoder().encode(text));
}
