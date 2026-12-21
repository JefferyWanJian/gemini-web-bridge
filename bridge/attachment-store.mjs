import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { writeFile } from 'node:fs/promises';

export const ATTACHMENT_LIMITS = {
  maxFileBytes: 20 * 1024 * 1024,
  maxVideoBytes: 60 * 1024 * 1024,
  maxCount: 10,
  maxTotalBytes: 100 * 1024 * 1024
};

export const EXECUTABLE_EXTENSIONS = new Set([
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

export const IMAGE_EXTENSIONS = new Set([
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

export const VIDEO_EXTENSIONS = new Set([
  'mp4',
  'webm',
  'mov'
]);

export const DOCUMENT_EXTENSIONS = new Set([
  'pdf',
  'docx',
  'xlsx',
  'pptx',
  'doc',
  'xls',
  'ppt',
  'zip'
]);

export const TEXT_EXTENSIONS = new Set([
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

export const EXTENSION_MIME_MAP = {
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

const ALLOWED_VIDEO_MIMES = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime'
]);

const ALLOWED_APPLICATION_MIMES = new Set([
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

export function normalizeMime(raw) {
  if (typeof raw !== 'string') return '';
  return (raw.split(';')[0] || '').trim().toLowerCase();
}

export function getExtension(filename) {
  if (typeof filename !== 'string') return '';
  const base = filename.trim();
  const idx = base.lastIndexOf('.');
  if (idx <= 0 || idx === base.length - 1) return '';
  return base.slice(idx + 1).toLowerCase();
}

export function getBaseName(filename) {
  if (typeof filename !== 'string') return '';
  const normalized = filename.replace(/\\/g, '/');
  const parts = normalized.split('/');
  return parts[parts.length - 1] || '';
}

export function sanitizeFilename(raw, fallback = 'attachment') {
  let name = typeof raw === 'string' ? raw : '';
  name = getBaseName(name);
  name = name.replace(/[\u0000-\u001f\u007f]/g, '');
  name = name.replace(/[\\/]+/g, '_');
  name = name.replace(/\.{2,}/g, '.');
  name = name.replace(/[<>:"|?*]/g, '_');
  name = name.replace(/\s+/g, ' ').trim();
  name = name.replace(/^[\s.]+/, '').replace(/[\s.]+$/, '');
  if (!name) name = fallback;
  if (name.length > 120) {
    const extIdx = name.lastIndexOf('.');
    const hasExt = extIdx > 0 && name.length - extIdx <= 16;
    const ext = hasExt ? name.slice(extIdx) : '';
    const stem = hasExt ? name.slice(0, extIdx) : name;
    name = `${stem.slice(0, Math.max(1, 120 - ext.length))}${ext}`;
  }
  return name || fallback;
}

export function isExecutableExtension(extOrFilename) {
  const raw = typeof extOrFilename === 'string' ? extOrFilename.toLowerCase().trim() : '';
  if (!raw) return false;
  const ext = raw.includes('.') ? getExtension(raw) : raw.replace(/^\./, '');
  return EXECUTABLE_EXTENSIONS.has(ext);
}

export function isExecutableMime(mime) {
  const normalized = normalizeMime(mime);
  if (!normalized) return false;
  return EXECUTABLE_MIME_RE.test(normalized);
}

export function mimeForFilename(filename) {
  const ext = getExtension(filename);
  return EXTENSION_MIME_MAP[ext] || '';
}

export function extensionForMime(mime) {
  const normalized = normalizeMime(mime);
  if (!normalized) return '';
  const exact = {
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
  if (exact[normalized]) return exact[normalized];
  if (normalized.startsWith('image/')) {
    const sub = normalized.slice('image/'.length);
    return sub === 'svg+xml' ? 'svg' : sub.replace(/[^a-z0-9]/g, '') || 'img';
  }
  if (normalized.startsWith('text/')) return 'txt';
  return '';
}

export function isAllowedExtension(extOrFilename) {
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

export function isAllowedMime(mime) {
  const normalized = normalizeMime(mime);
  if (!normalized) return false;
  if (isExecutableMime(normalized)) return false;
  if (normalized.startsWith('image/')) return true;
  if (ALLOWED_VIDEO_MIMES.has(normalized)) return true;
  if (normalized.startsWith('text/')) return true;
  return ALLOWED_APPLICATION_MIMES.has(normalized);
}

export function attachmentKindFor(filename, mime) {
  const normalized = normalizeMime(mime);
  const ext = getExtension(filename);
  if (normalized.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (ALLOWED_VIDEO_MIMES.has(normalized) || VIDEO_EXTENSIONS.has(ext)) return 'video';
  return 'file';
}

export function classifyAttachment(rawFilename, rawMime) {
  let filename = sanitizeFilename(rawFilename, 'attachment');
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

  let ext = getExtension(filename);
  if (!ext) {
    const derived = extensionForMime(mimeHint);
    if (derived) {
      filename = `${filename}.${derived}`;
      ext = derived;
    }
  }

  if (ext) {
    if (!isAllowedExtension(ext)) {
      return {
        allowed: false,
        reason: 'type_not_allowed',
        filename,
        mimeType: mimeHint || mimeForFilename(filename),
        kind: 'file'
      };
    }
    if (mimeHint && !isAllowedMime(mimeHint)) {
      return {
        allowed: false,
        reason: 'type_not_allowed',
        filename,
        mimeType: mimeHint,
        kind: 'file'
      };
    }
    const mimeType = mimeHint || mimeForFilename(filename);
    return {
      allowed: true,
      filename,
      mimeType,
      kind: attachmentKindFor(filename, mimeType)
    };
  }

  if (!isAllowedMime(mimeHint)) {
    return {
      allowed: false,
      reason: 'type_not_allowed',
      filename,
      mimeType: mimeHint,
      kind: 'file'
    };
  }
  return {
    allowed: true,
    filename,
    mimeType: mimeHint,
    kind: attachmentKindFor(filename, mimeHint)
  };
}

export function detectExecutableMagic(bytes) {
  if (!bytes || bytes.length === 0) return false;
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
    const magic = bytes.readUInt32BE(0);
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
    if (bytes.subarray(0, 4).toString('ascii') === 'xar!') return true; // macOS pkg
  }
  if (bytes.length >= 512) {
    const trailer = bytes.subarray(Math.max(0, bytes.length - 512));
    if (trailer.includes(Buffer.from('koly'))) return true; // UDIF DMG trailer
  }
  if (bytes.length >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21) {
    const firstLine = bytes.subarray(0, Math.min(bytes.length, 128)).toString('utf8');
    if (/(?:^|\/|\s)(?:sh|bash|zsh|dash|ksh|csh|fish|cmd|powershell|pwsh)\b/i.test(firstLine)) {
      return true;
    }
  }
  return false;
}

function hasZipMagic(bytes) {
  if (bytes.length < 4) return false;
  return (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06) ||
      (bytes[2] === 0x07 && bytes[3] === 0x08))
  );
}

function hasOleMagic(bytes) {
  if (bytes.length < 8) return false;
  const expected = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  return expected.every((b, i) => bytes[i] === b);
}

function detectImageMime(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6) {
    const head = bytes.subarray(0, 6).toString('ascii');
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString('ascii');
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
  }
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return 'image/x-icon';
  }
  if (bytes.length >= 4) {
    const head = bytes.subarray(0, 4).toString('binary');
    if (head === 'II*\u0000' || head === 'MM\u0000*') return 'image/tiff';
  }
  return '';
}

const NON_VIDEO_FTYP_BRANDS = new Set([
  'avif',
  'avis',
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'mif1',
  'msf1'
]);

const QUICKTIME_ATOM_TYPES = new Set(['moov', 'mdat', 'wide', 'free']);

function isPrintableFourCC(str) {
  return /^[\x20-\x7e]{4}$/.test(str);
}

function detectVideoMagic(bytes, expectedMime) {
  // WebM (EBML header: 1A 45 DF A3)
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return expectedMime === 'video/webm' ? 'video/webm' : '';
  }

  // ISO BMFF / ftyp box (MP4 & QuickTime MOV)
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString('ascii');
    const brandLower = brand.toLowerCase();
    if (!isPrintableFourCC(brand) || NON_VIDEO_FTYP_BRANDS.has(brandLower)) {
      return '';
    }
    if (expectedMime === 'video/quicktime') {
      return 'video/quicktime';
    }
    if (expectedMime === 'video/mp4') {
      return brandLower === 'qt  ' ? 'video/quicktime' : 'video/mp4';
    }
    return '';
  }

  // QuickTime MOV without ftyp box (common atoms: moov, mdat, wide, free)
  if (expectedMime === 'video/quicktime' && bytes.length >= 8) {
    const atom = bytes.subarray(4, 8).toString('ascii');
    if (QUICKTIME_ATOM_TYPES.has(atom)) {
      return 'video/quicktime';
    }
  }

  return '';
}

export function validateMagicAndType(filename, mime, bytes) {
  if (detectExecutableMagic(bytes)) {
    return { ok: false, reason: 'executable_not_allowed' };
  }
  const ext = getExtension(filename);
  const normalizedMime = normalizeMime(mime);

  const isSvg = ext === 'svg' || normalizedMime === 'image/svg+xml';
  const isImage =
    normalizedMime.startsWith('image/') || IMAGE_EXTENSIONS.has(ext);
  if (isImage) {
    if (isSvg) {
      const head = bytes.subarray(0, Math.min(bytes.length, 1024)).toString('utf8').toLowerCase();
      if (!head.includes('<svg') && !head.includes('<?xml')) {
        return { ok: false, reason: 'type_mismatch' };
      }
      return { ok: true, mimeType: 'image/svg+xml' };
    }
    const actual = detectImageMime(bytes);
    if (!actual) return { ok: false, reason: 'type_mismatch' };
    return { ok: true, mimeType: actual };
  }

  const isVideo =
    ALLOWED_VIDEO_MIMES.has(normalizedMime) || VIDEO_EXTENSIONS.has(ext);
  if (isVideo) {
    const expectedMime = ALLOWED_VIDEO_MIMES.has(normalizedMime)
      ? normalizedMime
      : mimeForFilename(filename);
    const actual = detectVideoMagic(bytes, expectedMime);
    if (!actual) return { ok: false, reason: 'type_mismatch' };
    return { ok: true, mimeType: actual };
  }

  if (ext === 'pdf' || normalizedMime === 'application/pdf') {
    const head = bytes.subarray(0, Math.min(bytes.length, 1024)).toString('latin1');
    if (!head.includes('%PDF-')) return { ok: false, reason: 'type_mismatch' };
    return { ok: true, mimeType: 'application/pdf' };
  }

  if (ext === 'docx' || ext === 'xlsx' || ext === 'pptx' || ext === 'zip') {
    if (!hasZipMagic(bytes)) return { ok: false, reason: 'type_mismatch' };
    return { ok: true, mimeType: normalizedMime || mimeForFilename(filename) };
  }
  if (ext === 'doc' || ext === 'xls' || ext === 'ppt') {
    if (!hasOleMagic(bytes)) return { ok: false, reason: 'type_mismatch' };
    return { ok: true, mimeType: normalizedMime || mimeForFilename(filename) };
  }

  // Text / code files must not silently carry binary NUL bytes.
  const probe = bytes.subarray(0, Math.min(bytes.length, 4096));
  if (probe.includes(0)) {
    return { ok: false, reason: 'type_mismatch' };
  }
  return { ok: true, mimeType: normalizedMime || mimeForFilename(filename) };
}

function decodeBase64Strict(input) {
  if (typeof input !== 'string') return null;
  let cleaned = input.replace(/\s+/g, '');
  if (!cleaned) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) return null;
  const padIdx = cleaned.indexOf('=');
  if (padIdx !== -1 && cleaned.length % 4 !== 0) return null;
  if (cleaned.length % 4 === 1) return null;
  if (cleaned.length % 4 !== 0) {
    cleaned = cleaned.padEnd(cleaned.length + (4 - (cleaned.length % 4)), '=');
  }
  try {
    return Buffer.from(cleaned, 'base64');
  } catch {
    return null;
  }
}

export function resolveOutputRoot(options = {}) {
  const raw =
    options.outputDir ||
    options.filesDir ||
    options.attachmentsDir ||
    process.env.GEMINI_BRIDGE_FILES_DIR ||
    process.env.GEMINI_BRIDGE_OUTPUT_DIR ||
    join(homedir(), 'GeminiBridgeFiles');
  return resolve(raw);
}

function parsePositiveInt(value, fallback) {
  const num = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

export function getAttachmentLimits(options = {}) {
  const hasExplicitMaxFileBytes =
    Number.isFinite(options.maxFileBytes) && options.maxFileBytes > 0;
  const maxFileBytes = hasExplicitMaxFileBytes
    ? Math.floor(options.maxFileBytes)
    : parsePositiveInt(process.env.GEMINI_BRIDGE_MAX_ATTACHMENT_BYTES, ATTACHMENT_LIMITS.maxFileBytes);
  const maxVideoBytes =
    Number.isFinite(options.maxVideoBytes) && options.maxVideoBytes > 0
      ? Math.floor(options.maxVideoBytes)
      : hasExplicitMaxFileBytes
        ? maxFileBytes
        : parsePositiveInt(process.env.GEMINI_BRIDGE_MAX_VIDEO_BYTES, ATTACHMENT_LIMITS.maxVideoBytes);
  return {
    maxFileBytes,
    maxVideoBytes,
    maxCount:
      Number.isFinite(options.maxCount) && options.maxCount > 0
        ? Math.floor(options.maxCount)
        : parsePositiveInt(process.env.GEMINI_BRIDGE_MAX_ATTACHMENTS, ATTACHMENT_LIMITS.maxCount),
    maxTotalBytes:
      Number.isFinite(options.maxTotalBytes) && options.maxTotalBytes > 0
        ? Math.floor(options.maxTotalBytes)
        : parsePositiveInt(
            process.env.GEMINI_BRIDGE_MAX_TOTAL_ATTACHMENT_BYTES,
            ATTACHMENT_LIMITS.maxTotalBytes
          )
  };
}

export function formatDateDir(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function buildContentDisposition(filename) {
  const safe = sanitizeFilename(filename, 'attachment');
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(safe).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export class AttachmentStore {
  constructor(options = {}) {
    this.rootDir = resolveOutputRoot(options);
    const limits = getAttachmentLimits(options);
    this.maxFileBytes = limits.maxFileBytes;
    this.maxVideoBytes = limits.maxVideoBytes;
    this.maxCount = limits.maxCount;
    this.maxTotalBytes = limits.maxTotalBytes;
    this.now =
      typeof options.now === 'function'
        ? options.now
        : () => new Date();
    this.registry = new Map();
    this.loadIndex();
  }

  get indexFilePath() {
    return join(this.rootDir, '.attachments-index.json');
  }

  _currentDate() {
    const value = this.now();
    return value instanceof Date ? value : new Date(value);
  }

  _generateId() {
    for (let attempt = 0; attempt < 16; attempt++) {
      const id = `att_${randomBytes(8).toString('hex')}`;
      if (!this.registry.has(id)) return id;
    }
    throw new Error('Unable to allocate attachment id');
  }

  loadIndex() {
    this.registry.clear();
    if (!existsSync(this.indexFilePath)) return;
    try {
      const raw = readFileSync(this.indexFilePath, 'utf8');
      const parsed = JSON.parse(raw);
      const entries = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : [];
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        if (typeof entry.id !== 'string' || !/^att_[a-zA-Z0-9]{6,64}$/.test(entry.id)) continue;
        if (entry.stored !== true) continue;
        const filename = sanitizeFilename(entry.filename, 'attachment');
        const storedFilename = typeof entry.storedFilename === 'string' ? entry.storedFilename : '';
        const dateDir = typeof entry.dateDir === 'string' ? entry.dateDir : '';
        if (!storedFilename || getBaseName(storedFilename) !== storedFilename) continue;
        if (!dateDir || dateDir.includes('/') || dateDir.includes('\\') || dateDir.includes('..')) continue;
        const relativePath = `${dateDir}/${storedFilename}`;
        this.registry.set(entry.id, {
          ...entry,
          filename,
          storedFilename,
          dateDir,
          relativePath,
          path: join(this.rootDir, dateDir, storedFilename),
          downloadPath: `/attachments/${entry.id}/${encodeURIComponent(filename)}`
        });
      }
    } catch {
      // Corrupt index is ignored; nothing becomes downloadable without valid entries.
      this.registry.clear();
    }
  }

  persistIndex() {
    try {
      mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
      const entries = Array.from(this.registry.values()).map((meta) => ({
        id: meta.id,
        filename: meta.filename,
        originalFilename: meta.originalFilename,
        mimeType: meta.mimeType,
        size: meta.size,
        kind: meta.kind,
        source: meta.source,
        responseIndex: meta.responseIndex,
        order: meta.order,
        stored: true,
        storedFilename: meta.storedFilename,
        dateDir: meta.dateDir,
        createdAt: meta.createdAt
      }));
      const tmp = `${this.indexFilePath}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, this.indexFilePath);
    } catch {
      // Persisting the index is best-effort; in-memory entries remain usable.
    }
  }

  _ensureSafeDateDir(dateDir) {
    mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    const rootAbs = resolve(this.rootDir);
    const rootReal = realpathSync(rootAbs);
    const dateDirAbs = resolve(rootAbs, dateDir);
    const prefix = rootAbs.endsWith(sep) ? rootAbs : rootAbs + sep;
    if (!dateDirAbs.startsWith(prefix)) {
      throw Object.assign(new Error('Attachment path escapes output directory'), { reason: 'path_escape' });
    }
    if (existsSync(dateDirAbs)) {
      const stat = lstatSync(dateDirAbs);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw Object.assign(new Error('Attachment directory is not a real directory'), {
          reason: 'path_escape'
        });
      }
    } else {
      mkdirSync(dateDirAbs, { recursive: true, mode: 0o700 });
    }
    const dateDirReal = realpathSync(dateDirAbs);
    const realPrefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
    if (dateDirReal !== rootReal && !dateDirReal.startsWith(realPrefix)) {
      throw Object.assign(new Error('Attachment directory symlink escape'), { reason: 'path_escape' });
    }
    return { dateDirAbs, dateDirReal };
  }

  _makeRejected(id, descriptor, reason, extra = {}) {
    return {
      id,
      filename: descriptor.filename,
      originalFilename: descriptor.originalFilename,
      mimeType: descriptor.mimeType,
      size: descriptor.size,
      kind: descriptor.kind,
      source: descriptor.source,
      responseIndex: descriptor.responseIndex,
      order: descriptor.order,
      stored: false,
      rejected: true,
      reason,
      ...extra
    };
  }

  normalizePayload(raw, index) {
    const rawFilename = typeof raw?.filename === 'string' ? raw.filename : '';
    let mimeRaw = normalizeMime(raw?.mimeType ?? raw?.mime ?? raw?.type ?? '');
    let base64 = '';
    if (typeof raw?.base64 === 'string') {
      base64 = raw.base64;
      if (/^data:/i.test(base64)) {
        const match = /^data:([^,]*),(.*)$/is.exec(base64);
        if (match) {
          const meta = match[1] || '';
          const dataMime = normalizeMime(meta.split(';')[0] || '');
          if (!mimeRaw && dataMime) mimeRaw = dataMime;
          if (/;base64/i.test(meta)) {
            base64 = match[2] || '';
          } else {
            try {
              base64 = Buffer.from(decodeURIComponent(match[2] || ''), 'utf8').toString('base64');
            } catch {
              base64 = '';
            }
          }
        } else {
          base64 = '';
        }
      }
    }
    const sizeNum = Number(raw?.size);
    const sizeDeclared = Number.isFinite(sizeNum) && sizeNum >= 0 ? Math.floor(sizeNum) : 0;
    const kindAllowed =
      raw?.kind === 'image' || raw?.kind === 'video' || raw?.kind === 'file' || raw?.kind === 'canvas'
        ? raw.kind
        : undefined;
    const source = typeof raw?.source === 'string' ? raw.source.slice(0, 120) : undefined;
    const responseIndex = Number.isInteger(raw?.responseIndex) ? raw.responseIndex : undefined;
    const order = Number.isInteger(raw?.order) ? raw.order : index;
    return {
      rawFilename,
      mimeRaw,
      base64,
      sizeDeclared,
      kind: kindAllowed,
      source,
      responseIndex,
      order,
      overLimit: raw?.overLimit === true
    };
  }

  async saveAll(payloads) {
    const list = Array.isArray(payloads) ? payloads : [];
    const results = [];
    let totalStoredBytes = 0;
    const nowDate = this._currentDate();
    const dateDir = formatDateDir(nowDate);
    const createdAt = nowDate.toISOString();

    for (let index = 0; index < list.length; index++) {
      if (results.length >= this.maxCount) break;
      const raw = list[index];
      if (!raw || typeof raw !== 'object') continue;
      const id = this._generateId();
      const input = this.normalizePayload(raw, index);
      const classification = classifyAttachment(input.rawFilename, input.mimeRaw);
      const safeOriginal = input.rawFilename
        ? sanitizeFilename(input.rawFilename, '') || undefined
        : undefined;
      const descriptor = {
        filename: classification.filename,
        originalFilename: safeOriginal,
        mimeType: classification.mimeType,
        size: input.sizeDeclared,
        kind: input.kind === 'canvas' ? 'canvas' : classification.kind,
        source: input.source,
        responseIndex: input.responseIndex,
        order: input.order
      };

      if (!classification.allowed) {
        results.push(
          this._makeRejected(id, descriptor, classification.reason || 'type_not_allowed')
        );
        continue;
      }

      const fileLimit = descriptor.kind === 'video' ? this.maxVideoBytes : this.maxFileBytes;
      const tooLargeReason = descriptor.kind === 'video' ? 'video_too_large' : 'file_too_large';

      if (!input.base64) {
        const reason =
          input.sizeDeclared > fileLimit || input.overLimit
            ? tooLargeReason
            : 'missing_content';
        results.push(this._makeRejected(id, descriptor, reason));
        continue;
      }

      const buffer = decodeBase64Strict(input.base64);
      if (!buffer) {
        results.push(this._makeRejected(id, descriptor, 'invalid_base64'));
        continue;
      }
      const actualSize = buffer.length;
      descriptor.size = actualSize;

      if (actualSize > fileLimit) {
        results.push(this._makeRejected(id, descriptor, tooLargeReason));
        continue;
      }

      const magicCheck = validateMagicAndType(
        classification.filename,
        classification.mimeType,
        buffer
      );
      if (!magicCheck.ok) {
        results.push(
          this._makeRejected(id, descriptor, magicCheck.reason || 'type_mismatch')
        );
        continue;
      }
      if (magicCheck.mimeType) descriptor.mimeType = magicCheck.mimeType;

      if (totalStoredBytes + actualSize > this.maxTotalBytes) {
        results.push(this._makeRejected(id, descriptor, 'total_size_exceeded'));
        continue;
      }

      try {
        const { dateDirAbs, dateDirReal } = this._ensureSafeDateDir(dateDir);
        const safeName = sanitizeFilename(classification.filename, `attachment-${id}`);
        const baseStored = `${id}__${safeName}`;
        let storedName = baseStored;
        let targetPath = resolve(dateDirAbs, storedName);
        const absPrefix = dateDirAbs.endsWith(sep) ? dateDirAbs : dateDirAbs + sep;
        if (!targetPath.startsWith(absPrefix)) {
          results.push(this._makeRejected(id, descriptor, 'path_escape'));
          continue;
        }
        let written = false;
        let lastErr = null;
        for (let attempt = 0; attempt < 50; attempt++) {
          if (attempt > 0) {
            const ext = extname(baseStored);
            const stem = baseStored.slice(0, baseStored.length - ext.length);
            storedName = `${stem}_${attempt}${ext}`;
            targetPath = resolve(dateDirAbs, storedName);
          }
          try {
            await writeFile(targetPath, buffer, { flag: 'wx', mode: 0o600 });
            written = true;
            break;
          } catch (err) {
            lastErr = err;
            if (err && err.code === 'EEXIST') continue;
            throw err;
          }
        }
        if (!written) {
          throw lastErr || new Error('Unable to allocate attachment file name');
        }
        const dateDirRealPrefix = dateDirReal.endsWith(sep) ? dateDirReal : dateDirReal + sep;
        const fileReal = realpathSync(targetPath);
        if (!fileReal.startsWith(dateDirRealPrefix)) {
          throw Object.assign(new Error('Attachment realpath escape'), { reason: 'path_escape' });
        }
        const meta = {
          id,
          filename: safeName,
          originalFilename: safeOriginal,
          mimeType: descriptor.mimeType,
          size: actualSize,
          kind: descriptor.kind,
          source: descriptor.source,
          responseIndex: descriptor.responseIndex,
          order: descriptor.order,
          stored: true,
          storedFilename: storedName,
          dateDir,
          relativePath: `${dateDir}/${storedName}`,
          path: targetPath,
          downloadPath: `/attachments/${id}/${encodeURIComponent(safeName)}`,
          createdAt
        };
        this.registry.set(id, meta);
        this.persistIndex();
        totalStoredBytes += actualSize;
        results.push(meta);
      } catch (err) {
        const reason = err && typeof err.reason === 'string' ? err.reason : 'write_failed';
        results.push(this._makeRejected(id, descriptor, reason));
      }
    }
    return results;
  }

  /**
   * Resolves an attachment download. Only registered, persisted, regular files
   * that resolve (after symlink checks) inside the configured output root are
   * returned.
   */
  resolveDownload(id, requestedFilename) {
    if (typeof id !== 'string' || !/^att_[a-zA-Z0-9]{6,64}$/.test(id)) return null;
    const meta = this.registry.get(id);
    if (!meta || meta.stored !== true) return null;
    if (requestedFilename !== undefined && requestedFilename !== null && requestedFilename !== '') {
      if (requestedFilename !== meta.filename) return null;
    }
    const dateDir = typeof meta.dateDir === 'string' ? meta.dateDir : '';
    const storedFilename = typeof meta.storedFilename === 'string' ? meta.storedFilename : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateDir)) return null;
    if (
      !storedFilename ||
      storedFilename.includes('/') ||
      storedFilename.includes('\\') ||
      storedFilename.includes('..') ||
      getBaseName(storedFilename) !== storedFilename
    ) {
      return null;
    }
    const rootAbs = resolve(this.rootDir);
    const candidate = resolve(rootAbs, dateDir, storedFilename);
    const prefix = rootAbs.endsWith(sep) ? rootAbs : rootAbs + sep;
    if (!candidate.startsWith(prefix)) return null;

    let stat;
    try {
      stat = lstatSync(candidate);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) return null;

    let rootReal;
    let fileReal;
    try {
      rootReal = realpathSync(rootAbs);
      fileReal = realpathSync(candidate);
    } catch {
      return null;
    }
    const realPrefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
    if (!fileReal.startsWith(realPrefix)) return null;

    return { meta: { ...meta, path: candidate }, filePath: candidate, stat };
  }
}
