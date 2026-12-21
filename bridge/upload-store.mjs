import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import {
  classifyAttachment,
  getExtension,
  isExecutableExtension,
  isExecutableMime,
  mimeForFilename,
  normalizeMime,
  sanitizeFilename,
  TEXT_EXTENSIONS,
  validateMagicAndType
} from './attachment-store.mjs';
import { getAuthDir } from './auth.mjs';

export const UPLOAD_LIMITS = Object.freeze({
  maxFilesPerRequest: 4,
  maxImageBytes: 10 * 1024 * 1024,
  maxFileBytes: 20 * 1024 * 1024,
  maxTotalBytes: 30 * 1024 * 1024,
  ttlMs: 30 * 60 * 1000,
  maxMultipartOverheadBytes: 128 * 1024,
  maxHeaderBytes: 16 * 1024,
  maxSha256FieldBytes: 256
});

const UPLOAD_ID_RE = /^upl_[a-f0-9]{16,48}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const MAX_EXPIRED_HISTORY = 512;

export function makeUploadError(statusCode, code, message, extra = {}) {
  return Object.assign(new Error(message), {
    statusCode,
    code,
    ...(extra.reason ? { reason: extra.reason } : {}),
    ...(extra.diagnostics ? { diagnostics: extra.diagnostics } : {})
  });
}

function canonicalMimeAlias(raw) {
  const m = normalizeMime(raw);
  if (m === 'image/jpg') return 'image/jpeg';
  if (m === 'image/tif') return 'image/tiff';
  if (m === 'application/x-zip-compressed') return 'application/zip';
  if (m === 'application/x-yaml' || m === 'text/yaml') return 'application/yaml';
  if (m === 'application/x-javascript' || m === 'text/javascript') return 'application/javascript';
  if (m === 'text/xml') return 'application/xml';
  return m;
}

function areMimesCompatible(a, b, filename) {
  const ca = canonicalMimeAlias(a);
  const cb = canonicalMimeAlias(b);
  if (!ca || !cb) return true;
  if (ca === cb) return true;
  // Binary image/video types must match strictly (e.g. reject .png with JPEG bytes).
  if (ca.startsWith('image/') || cb.startsWith('image/')) return false;
  if (ca.startsWith('video/') || cb.startsWith('video/')) return false;
  // Text-like files served/uploaded as text/plain by generic HTTP clients are allowed
  // only when the extension is a known text extension.
  const ext = getExtension(filename);
  if (TEXT_EXTENSIONS.has(ext) && (ca === 'text/plain' || cb === 'text/plain')) {
    return true;
  }
  return false;
}

function hasPathTraversal(rawFilename) {
  if (typeof rawFilename !== 'string') return false;
  if (rawFilename.includes('\u0000')) return true;
  const normalized = rawFilename.replace(/\\/g, '/');
  if (normalized.startsWith('/')) return true;
  const parts = normalized.split('/');
  if (parts.some((p) => p === '..')) return true;
  if (/^[a-zA-Z]:/.test(normalized)) return true;
  return false;
}

function safeHexEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function computeSha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function decodeHeaderFilename(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.includes('%')) {
    try {
      return decodeURIComponent(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function parseContentDisposition(headerValue) {
  if (typeof headerValue !== 'string') return { name: '', filename: '' };
  let name = '';
  let filename = '';
  const nameMatch = /(?:^|;)\s*name\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(headerValue);
  if (nameMatch) {
    name = (nameMatch[1] ?? nameMatch[2] ?? '').trim();
  }
  const extFileMatch = /(?:^|;)\s*filename\*\s*=\s*(?:UTF-8''|utf-8'')?([^;\s]+)/i.exec(headerValue);
  if (extFileMatch && extFileMatch[1]) {
    const rawVal = extFileMatch[1].replace(/^"|"$/g, '');
    try {
      filename = decodeURIComponent(rawVal);
    } catch {
      filename = rawVal;
    }
  }
  if (!filename) {
    const fileMatch = /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\s]+))/i.exec(headerValue);
    if (fileMatch) {
      filename = (fileMatch[1] !== undefined
        ? fileMatch[1].replace(/\\(.)/g, '$1')
        : fileMatch[2] ?? ''
      );
    }
  }
  return { name, filename };
}

function extractMultipartBoundary(contentType) {
  if (typeof contentType !== 'string') return '';
  const match = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = (match?.[1] ?? match?.[2] ?? '').trim();
  if (!boundary || boundary.length > 200 || /[\r\n]/.test(boundary)) return '';
  return boundary;
}

/**
 * Streaming multipart/form-data parser with zero external dependencies.
 * Preserves exact binary bytes and aborts early on oversized payloads.
 */
export function parseMultipartUpload(
  req,
  contentType,
  {
    maxFileBytes = UPLOAD_LIMITS.maxFileBytes,
    maxTotalRequestBytes = UPLOAD_LIMITS.maxFileBytes + UPLOAD_LIMITS.maxMultipartOverheadBytes
  } = {}
) {
  const boundary = extractMultipartBoundary(contentType);
  if (!boundary) {
    return Promise.reject(
      makeUploadError(400, 'INVALID_UPLOAD_FILE', 'Missing or invalid multipart boundary', {
        reason: 'invalid_boundary'
      })
    );
  }

  const firstDelim = Buffer.from(`--${boundary}`, 'latin1');
  const nextDelim = Buffer.from(`\r\n--${boundary}`, 'latin1');
  const headerSep = Buffer.from('\r\n\r\n', 'latin1');

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let totalReceived = 0;
    let state = 'PREAMBLE';
    let buf = Buffer.alloc(0);
    let currentHeaders = null;
    let currentChunks = [];
    let currentBytes = 0;
    let filePart = null;
    let sha256Field = '';

    const fail = (err) => {
      if (settled) return;
      settled = true;
      currentChunks = [];
      buf = Buffer.alloc(0);
      try {
        req.destroy?.();
      } catch {
        // ignore destroy failures
      }
      rejectPromise(err);
    };

    const finalizePart = () => {
      if (!currentHeaders) return;
      const body = Buffer.concat(currentChunks, currentBytes);
      currentChunks = [];
      currentBytes = 0;
      const { disp, partContentType } = currentHeaders;
      currentHeaders = null;

      if (disp.filename) {
        if (filePart) {
          fail(
            makeUploadError(
              400,
              'INVALID_UPLOAD_FILE',
              'Only one file part is accepted per POST /v1/uploads request',
              { reason: 'multiple_files_not_supported' }
            )
          );
          return;
        }
        filePart = {
          filename: disp.filename,
          mimeType: partContentType,
          bytes: body
        };
        return;
      }

      if (disp.name === 'sha256' || disp.name === 'x-sha256') {
        sha256Field = body.toString('utf8').trim();
      }
    };

    const pushBodySlice = (slice) => {
      if (slice.length === 0) return true;
      const isFile = Boolean(currentHeaders?.disp?.filename);
      const limit = isFile ? maxFileBytes : UPLOAD_LIMITS.maxSha256FieldBytes;
      if (currentBytes + slice.length > limit) {
        fail(
          isFile
            ? makeUploadError(
                413,
                'UPLOAD_LIMIT_EXCEEDED',
                `Uploaded file exceeds maximum allowed size (${maxFileBytes} bytes)`,
                { reason: 'file_too_large' }
              )
            : makeUploadError(400, 'INVALID_UPLOAD_FILE', 'Form field exceeds size limit', {
                reason: 'field_too_large'
              })
        );
        return false;
      }
      currentChunks.push(Buffer.from(slice));
      currentBytes += slice.length;
      return true;
    };

    const pump = () => {
      while (!settled && state !== 'DONE') {
        if (state === 'PREAMBLE') {
          const idx = buf.indexOf(firstDelim);
          if (idx === -1) {
            const keep = firstDelim.length + 2;
            if (buf.length > keep) {
              buf = buf.subarray(buf.length - keep);
            }
            return;
          }
          const after = idx + firstDelim.length;
          if (buf.length < after + 2) return;
          const marker = buf.subarray(after, after + 2).toString('latin1');
          if (marker === '--') {
            state = 'DONE';
            buf = Buffer.alloc(0);
            return;
          }
          if (marker === '\r\n') {
            buf = buf.subarray(after + 2);
            state = 'HEADERS';
            continue;
          }
          fail(
            makeUploadError(400, 'INVALID_UPLOAD_FILE', 'Malformed multipart opening boundary', {
              reason: 'invalid_multipart'
            })
          );
          return;
        }

        if (state === 'HEADERS') {
          const idx = buf.indexOf(headerSep);
          if (idx === -1) {
            if (buf.length > UPLOAD_LIMITS.maxHeaderBytes) {
              fail(
                makeUploadError(400, 'INVALID_UPLOAD_FILE', 'Multipart part headers too large', {
                  reason: 'header_too_large'
                })
              );
            }
            return;
          }
          const rawHeaders = buf.subarray(0, idx).toString('utf8');
          buf = buf.subarray(idx + headerSep.length);
          let dispRaw = '';
          let partContentType = '';
          for (const line of rawHeaders.split('\r\n')) {
            const colon = line.indexOf(':');
            if (colon <= 0) continue;
            const key = line.slice(0, colon).trim().toLowerCase();
            const val = line.slice(colon + 1).trim();
            if (key === 'content-disposition') dispRaw = val;
            else if (key === 'content-type') partContentType = val;
          }
          currentHeaders = {
            disp: parseContentDisposition(dispRaw),
            partContentType
          };
          currentChunks = [];
          currentBytes = 0;
          state = 'BODY';
          continue;
        }

        if (state === 'BODY') {
          const idx = buf.indexOf(nextDelim);
          if (idx === -1) {
            const keep = nextDelim.length + 2;
            if (buf.length > keep) {
              const safe = buf.subarray(0, buf.length - keep);
              if (!pushBodySlice(safe)) return;
              buf = buf.subarray(buf.length - keep);
            }
            return;
          }
          const after = idx + nextDelim.length;
          if (buf.length < after + 2) return;
          const marker = buf.subarray(after, after + 2).toString('latin1');
          if (marker !== '--' && marker !== '\r\n') {
            // False match inside body content; consume up through the delimiter start byte.
            const safe = buf.subarray(0, idx + 1);
            if (!pushBodySlice(safe)) return;
            buf = buf.subarray(idx + 1);
            continue;
          }
          if (!pushBodySlice(buf.subarray(0, idx))) return;
          finalizePart();
          if (settled) return;
          buf = buf.subarray(after + 2);
          state = marker === '--' ? 'DONE' : 'HEADERS';
        }
      }
    };

    req.on('data', (chunk) => {
      if (settled) return;
      const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalReceived += piece.length;
      if (totalReceived > maxTotalRequestBytes) {
        fail(
          makeUploadError(
            413,
            'UPLOAD_LIMIT_EXCEEDED',
            `Upload request exceeds maximum allowed size (${maxTotalRequestBytes} bytes)`,
            { reason: 'request_too_large' }
          )
        );
        return;
      }
      buf = buf.length === 0 ? piece : Buffer.concat([buf, piece]);
      pump();
    });

    req.on('end', () => {
      if (settled) return;
      pump();
      if (settled) return;
      if (state !== 'DONE') {
        fail(
          makeUploadError(400, 'INVALID_UPLOAD_FILE', 'Truncated multipart/form-data payload', {
            reason: 'invalid_multipart'
          })
        );
        return;
      }
      if (!filePart) {
        fail(
          makeUploadError(400, 'INVALID_UPLOAD_FILE', 'No file part found in multipart upload', {
            reason: 'missing_file'
          })
        );
        return;
      }
      settled = true;
      resolvePromise({
        filename: filePart.filename,
        mimeType: filePart.mimeType,
        bytes: filePart.bytes,
        sha256: sha256Field
      });
    });

    req.on('error', (err) => {
      fail(
        makeUploadError(400, 'INVALID_UPLOAD_FILE', `Upload stream error: ${err?.message || 'unknown'}`, {
          reason: 'stream_error'
        })
      );
    });
  });
}

export function readOctetStreamUpload(
  req,
  { maxFileBytes = UPLOAD_LIMITS.maxFileBytes } = {}
) {
  const rawFilename = req.headers?.['x-filename'];
  const filename = decodeHeaderFilename(Array.isArray(rawFilename) ? rawFilename[0] : rawFilename);
  const rawSha = req.headers?.['x-sha256'];
  const sha256 = (Array.isArray(rawSha) ? rawSha[0] : rawSha || '').trim();
  const rawMime = req.headers?.['x-mime-type'];
  const mimeType = (Array.isArray(rawMime) ? rawMime[0] : rawMime || '').trim();

  if (!filename) {
    return Promise.reject(
      makeUploadError(400, 'INVALID_UPLOAD_FILE', 'X-Filename header is required for binary upload', {
        reason: 'missing_filename'
      })
    );
  }

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const chunks = [];
    let total = 0;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      try {
        req.destroy?.();
      } catch {
        // ignore
      }
      rejectPromise(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += piece.length;
      if (total > maxFileBytes) {
        fail(
          makeUploadError(
            413,
            'UPLOAD_LIMIT_EXCEEDED',
            `Uploaded file exceeds maximum allowed size (${maxFileBytes} bytes)`,
            { reason: 'file_too_large' }
          )
        );
        return;
      }
      chunks.push(piece);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolvePromise({
        filename,
        mimeType,
        bytes: Buffer.concat(chunks, total),
        sha256
      });
    });

    req.on('error', (err) => {
      fail(
        makeUploadError(400, 'INVALID_UPLOAD_FILE', `Upload stream error: ${err?.message || 'unknown'}`, {
          reason: 'stream_error'
        })
      );
    });
  });
}

export function resolveUploadStagingDir(options = {}) {
  if (typeof options.uploadDir === 'string' && options.uploadDir.trim()) {
    return resolve(options.uploadDir.trim());
  }
  if (typeof process.env.GEMINI_BRIDGE_UPLOAD_DIR === 'string' && process.env.GEMINI_BRIDGE_UPLOAD_DIR.trim()) {
    return resolve(process.env.GEMINI_BRIDGE_UPLOAD_DIR.trim());
  }
  if (typeof options.authDir === 'string' && options.authDir.trim()) {
    return resolve(join(options.authDir.trim(), 'upload-staging'));
  }
  if (options.ephemeral) {
    return resolve(join(tmpdir(), `gwb-upload-staging-${process.pid}-${randomBytes(4).toString('hex')}`));
  }
  return resolve(join(getAuthDir(options.authDir), 'upload-staging'));
}

export class UploadStore {
  constructor(options = {}) {
    this.rootDir = resolveUploadStagingDir(options);
    this.maxFilesPerRequest =
      Number.isFinite(options.maxFilesPerRequest) && options.maxFilesPerRequest > 0
        ? Math.floor(options.maxFilesPerRequest)
        : UPLOAD_LIMITS.maxFilesPerRequest;
    this.maxImageBytes =
      Number.isFinite(options.maxImageBytes) && options.maxImageBytes > 0
        ? Math.floor(options.maxImageBytes)
        : UPLOAD_LIMITS.maxImageBytes;
    this.maxFileBytes =
      Number.isFinite(options.maxFileBytes) && options.maxFileBytes > 0
        ? Math.floor(options.maxFileBytes)
        : UPLOAD_LIMITS.maxFileBytes;
    this.maxTotalBytes =
      Number.isFinite(options.maxTotalBytes) && options.maxTotalBytes > 0
        ? Math.floor(options.maxTotalBytes)
        : UPLOAD_LIMITS.maxTotalBytes;
    this.ttlMs =
      Number.isFinite(options.ttlMs) && options.ttlMs > 0
        ? Math.floor(options.ttlMs)
        : UPLOAD_LIMITS.ttlMs;
    this.now = typeof options.now === 'function' ? options.now : () => new Date();
    this.ephemeralDir = Boolean(options.ephemeral && !options.uploadDir && !options.authDir);
    this.registry = new Map();
    this.expiredIds = new Set();
    this._ensureIndexLoaded();
  }

  get indexFilePath() {
    return join(this.rootDir, '.uploads-index.json');
  }

  _nowMs() {
    const val = this.now();
    return val instanceof Date ? val.getTime() : Number(val);
  }

  _recordExpired(uploadId) {
    if (!UPLOAD_ID_RE.test(uploadId)) return;
    if (this.expiredIds.size >= MAX_EXPIRED_HISTORY) {
      const oldest = this.expiredIds.values().next().value;
      if (oldest) this.expiredIds.delete(oldest);
    }
    this.expiredIds.add(uploadId);
  }

  _ensureSafeRootDir() {
    if (existsSync(this.rootDir)) {
      const st = lstatSync(this.rootDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw makeUploadError(400, 'INVALID_UPLOAD_FILE', 'Upload staging path is not a safe directory', {
          reason: 'symlink_rejected'
        });
      }
    } else {
      mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    }
    try {
      chmodSync(this.rootDir, 0o700);
    } catch {
      // ignore chmod failures on non-POSIX filesystems
    }
    return realpathSync(this.rootDir);
  }

  _ensureIndexLoaded() {
    this.registry.clear();
    if (!existsSync(this.indexFilePath)) return;
    try {
      const st = lstatSync(this.indexFilePath);
      if (st.isSymbolicLink() || !st.isFile()) return;
      const parsed = JSON.parse(readFileSync(this.indexFilePath, 'utf8'));
      const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        if (typeof entry.uploadId !== 'string' || !UPLOAD_ID_RE.test(entry.uploadId)) continue;
        if (typeof entry.sha256 !== 'string' || !SHA256_HEX_RE.test(entry.sha256)) continue;
        if (!Number.isFinite(entry.expiresAtMs) || !Number.isFinite(entry.size)) continue;
        this.registry.set(entry.uploadId, {
          uploadId: entry.uploadId,
          filename: sanitizeFilename(entry.filename, 'upload'),
          mimeType: normalizeMime(entry.mimeType),
          size: Math.floor(entry.size),
          sha256: entry.sha256,
          kind: entry.kind === 'image' || entry.kind === 'video' ? entry.kind : 'file',
          createdAt: String(entry.createdAt || ''),
          expiresAt: String(entry.expiresAt || ''),
          expiresAtMs: Math.floor(entry.expiresAtMs)
        });
      }
      this.sweepExpired();
    } catch {
      this.registry.clear();
    }
  }

  _persistIndex() {
    if (this.ephemeralDir && this.registry.size === 0 && !existsSync(this.indexFilePath)) return;
    try {
      this._ensureSafeRootDir();
      const entries = Array.from(this.registry.values());
      const tmp = `${this.indexFilePath}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, { mode: 0o600 });
      try {
        chmodSync(tmp, 0o600);
      } catch {
        // ignore
      }
      renameSync(tmp, this.indexFilePath);
    } catch {
      // Best-effort persistence
    }
  }

  _safeUnlink(uploadId) {
    if (!UPLOAD_ID_RE.test(uploadId)) return false;
    try {
      const target = resolve(this.rootDir, uploadId);
      const prefix = resolve(this.rootDir).endsWith(sep) ? resolve(this.rootDir) : resolve(this.rootDir) + sep;
      if (!target.startsWith(prefix)) return false;
      if (existsSync(target)) {
        unlinkSync(target);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  _generateId() {
    for (let i = 0; i < 16; i++) {
      const id = `upl_${randomBytes(12).toString('hex')}`;
      if (!this.registry.has(id)) return id;
    }
    throw makeUploadError(500, 'INTERNAL_ERROR', 'Unable to allocate upload id');
  }

  toPublicMeta(entry) {
    return {
      upload_id: entry.uploadId,
      filename: entry.filename,
      mime_type: entry.mimeType,
      size: entry.size,
      sha256: entry.sha256,
      expires_at: entry.expiresAt
    };
  }

  sweepExpired(nowMs = this._nowMs()) {
    let removedCount = 0;
    for (const [uploadId, entry] of this.registry.entries()) {
      if (nowMs >= entry.expiresAtMs) {
        this._safeUnlink(uploadId);
        this.registry.delete(uploadId);
        this._recordExpired(uploadId);
        removedCount++;
      }
    }
    if (removedCount > 0) {
      this._persistIndex();
    }
    return removedCount;
  }

  saveFile({ filename, mimeType = '', bytes, expectedSha256 = '' }) {
    this.sweepExpired();

    if (typeof filename !== 'string' || !filename.trim()) {
      throw makeUploadError(400, 'INVALID_UPLOAD_FILE', 'Filename is required', {
        reason: 'missing_filename'
      });
    }
    if (hasPathTraversal(filename)) {
      throw makeUploadError(400, 'INVALID_UPLOAD_FILE', 'Filename must not contain path traversal', {
        reason: 'path_traversal'
      });
    }

    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
    if (buf.length === 0) {
      throw makeUploadError(400, 'INVALID_UPLOAD_FILE', 'Uploaded file is empty', {
        reason: 'empty_file'
      });
    }

    const normalizedDeclaredMime = normalizeMime(mimeType);
    const effectiveDeclaredMime =
      normalizedDeclaredMime === 'application/octet-stream' ? '' : normalizedDeclaredMime;

    if (isExecutableExtension(filename) || isExecutableMime(effectiveDeclaredMime)) {
      throw makeUploadError(400, 'INVALID_UPLOAD_FILE', 'Executable files are not allowed', {
        reason: 'executable_not_allowed'
      });
    }

    const classification = classifyAttachment(filename, effectiveDeclaredMime);
    if (!classification.allowed) {
      throw makeUploadError(
        400,
        'INVALID_UPLOAD_FILE',
        classification.reason === 'executable_not_allowed'
          ? 'Executable files are not allowed'
          : 'File extension or MIME type is not allowed',
        { reason: classification.reason || 'type_not_allowed' }
      );
    }

    const magicCheck = validateMagicAndType(classification.filename, classification.mimeType, buf);
    if (!magicCheck.ok) {
      throw makeUploadError(
        400,
        'INVALID_UPLOAD_FILE',
        magicCheck.reason === 'executable_not_allowed'
          ? 'Executable file signature rejected'
          : 'File content does not match declared type or extension',
        { reason: magicCheck.reason || 'type_mismatch' }
      );
    }

    const detectedMime = normalizeMime(magicCheck.mimeType || classification.mimeType);
    const extMime = mimeForFilename(classification.filename);

    if (extMime && detectedMime && !areMimesCompatible(extMime, detectedMime, classification.filename)) {
      throw makeUploadError(
        400,
        'INVALID_UPLOAD_FILE',
        'File extension does not match detected content signature',
        { reason: 'type_mismatch' }
      );
    }
    if (
      effectiveDeclaredMime &&
      detectedMime &&
      !areMimesCompatible(effectiveDeclaredMime, detectedMime, classification.filename)
    ) {
      throw makeUploadError(
        400,
        'INVALID_UPLOAD_FILE',
        'Declared MIME type does not match detected content signature',
        { reason: 'type_mismatch' }
      );
    }
    if (
      effectiveDeclaredMime &&
      extMime &&
      !areMimesCompatible(effectiveDeclaredMime, extMime, classification.filename)
    ) {
      throw makeUploadError(
        400,
        'INVALID_UPLOAD_FILE',
        'Declared MIME type does not match file extension',
        { reason: 'type_mismatch' }
      );
    }

    const finalMime = detectedMime || extMime || classification.mimeType;
    const isImage = classification.kind === 'image' || finalMime.startsWith('image/');
    const sizeLimit = isImage ? this.maxImageBytes : this.maxFileBytes;
    if (buf.length > sizeLimit) {
      throw makeUploadError(
        413,
        'UPLOAD_LIMIT_EXCEEDED',
        isImage
          ? `Image exceeds maximum allowed size (${this.maxImageBytes} bytes)`
          : `File exceeds maximum allowed size (${this.maxFileBytes} bytes)`,
        { reason: isImage ? 'image_too_large' : 'file_too_large' }
      );
    }

    const actualSha256 = computeSha256Hex(buf);
    const declaredSha = typeof expectedSha256 === 'string' ? expectedSha256.trim().toLowerCase() : '';
    if (declaredSha) {
      if (!SHA256_HEX_RE.test(declaredSha) || !safeHexEquals(declaredSha, actualSha256)) {
        throw makeUploadError(400, 'INVALID_UPLOAD_FILE', 'SHA-256 checksum mismatch', {
          reason: 'sha256_mismatch'
        });
      }
    }

    const rootReal = this._ensureSafeRootDir();
    const uploadId = this._generateId();
    const targetPath = resolve(this.rootDir, uploadId);
    const rootPrefix = resolve(this.rootDir).endsWith(sep)
      ? resolve(this.rootDir)
      : resolve(this.rootDir) + sep;
    if (!targetPath.startsWith(rootPrefix)) {
      throw makeUploadError(400, 'INVALID_UPLOAD_FILE', 'Upload path escape rejected', {
        reason: 'path_traversal'
      });
    }

    writeFileSync(targetPath, buf, { flag: 'wx', mode: 0o600 });
    try {
      chmodSync(targetPath, 0o600);
    } catch {
      // ignore on non-POSIX
    }
    const realPrefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
    const writtenReal = realpathSync(targetPath);
    if (!writtenReal.startsWith(realPrefix)) {
      this._safeUnlink(uploadId);
      throw makeUploadError(400, 'INVALID_UPLOAD_FILE', 'Symlink escape rejected', {
        reason: 'symlink_rejected'
      });
    }

    const nowMs = this._nowMs();
    const entry = {
      uploadId,
      filename: classification.filename,
      mimeType: finalMime,
      size: buf.length,
      sha256: actualSha256,
      kind: isImage ? 'image' : classification.kind,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + this.ttlMs).toISOString(),
      expiresAtMs: nowMs + this.ttlMs
    };
    this.registry.set(uploadId, entry);
    this._persistIndex();
    return this.toPublicMeta(entry);
  }

  _requireEntry(uploadId, nowMs = this._nowMs()) {
    this.sweepExpired(nowMs);
    if (typeof uploadId !== 'string' || !UPLOAD_ID_RE.test(uploadId)) {
      throw makeUploadError(404, 'UPLOAD_NOT_FOUND', 'Upload not found', {
        reason: 'invalid_upload_id'
      });
    }
    const entry = this.registry.get(uploadId);
    if (!entry) {
      if (this.expiredIds.has(uploadId)) {
        throw makeUploadError(410, 'UPLOAD_EXPIRED', 'Upload has expired', {
          reason: 'upload_expired'
        });
      }
      throw makeUploadError(404, 'UPLOAD_NOT_FOUND', 'Upload not found', {
        reason: 'upload_not_found'
      });
    }
    if (nowMs >= entry.expiresAtMs) {
      this._safeUnlink(uploadId);
      this.registry.delete(uploadId);
      this._recordExpired(uploadId);
      this._persistIndex();
      throw makeUploadError(410, 'UPLOAD_EXPIRED', 'Upload has expired', {
        reason: 'upload_expired'
      });
    }
    return entry;
  }

  getMetadata(uploadId) {
    const entry = this._requireEntry(uploadId);
    return this.toPublicMeta(entry);
  }

  remove(uploadId) {
    this.sweepExpired();
    if (typeof uploadId !== 'string' || !UPLOAD_ID_RE.test(uploadId)) {
      throw makeUploadError(404, 'UPLOAD_NOT_FOUND', 'Upload not found', {
        reason: 'invalid_upload_id'
      });
    }
    const entry = this.registry.get(uploadId);
    if (!entry) {
      if (this.expiredIds.has(uploadId)) {
        throw makeUploadError(410, 'UPLOAD_EXPIRED', 'Upload has expired', {
          reason: 'upload_expired'
        });
      }
      throw makeUploadError(404, 'UPLOAD_NOT_FOUND', 'Upload not found', {
        reason: 'upload_not_found'
      });
    }
    this._safeUnlink(uploadId);
    this.registry.delete(uploadId);
    this._persistIndex();
    return { ok: true, upload_id: uploadId, deleted: true };
  }

  removeMany(uploadIds) {
    if (!Array.isArray(uploadIds) || uploadIds.length === 0) return 0;
    let deleted = 0;
    for (const id of uploadIds) {
      if (typeof id !== 'string' || !UPLOAD_ID_RE.test(id)) continue;
      if (this.registry.has(id)) {
        this._safeUnlink(id);
        this.registry.delete(id);
        deleted++;
      } else {
        if (this._safeUnlink(id)) deleted++;
      }
    }
    if (deleted > 0) {
      this._persistIndex();
    }
    return deleted;
  }

  resolveForSubmit(fileIds) {
    this.sweepExpired();
    if (!Array.isArray(fileIds)) {
      throw makeUploadError(400, 'INVALID_UPLOAD_FILE', 'file_ids must be an array of upload_id strings', {
        reason: 'invalid_file_ids'
      });
    }
    if (fileIds.length === 0) return [];
    if (fileIds.length > this.maxFilesPerRequest) {
      throw makeUploadError(
        413,
        'UPLOAD_LIMIT_EXCEEDED',
        `At most ${this.maxFilesPerRequest} files are allowed per request`,
        {
          reason: 'too_many_files',
          diagnostics: { fileCount: fileIds.length, readyCount: 0 }
        }
      );
    }

    const rootReal = this._ensureSafeRootDir();
    const realPrefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
    const nowMs = this._nowMs();
    const payloads = [];
    let totalBytes = 0;

    for (const rawId of fileIds) {
      if (typeof rawId !== 'string' || !rawId.trim()) {
        throw makeUploadError(400, 'INVALID_UPLOAD_FILE', 'Each file_id must be a non-empty string', {
          reason: 'invalid_upload_id'
        });
      }
      const uploadId = rawId.trim();
      const entry = this._requireEntry(uploadId, nowMs);
      const targetPath = resolve(this.rootDir, uploadId);
      const rootPrefix = resolve(this.rootDir).endsWith(sep)
        ? resolve(this.rootDir)
        : resolve(this.rootDir) + sep;
      if (!targetPath.startsWith(rootPrefix)) {
        throw makeUploadError(400, 'INVALID_UPLOAD_FILE', 'Upload path escape rejected', {
          reason: 'path_traversal'
        });
      }

      let st;
      try {
        st = lstatSync(targetPath);
      } catch {
        this.registry.delete(uploadId);
        this._persistIndex();
        throw makeUploadError(404, 'UPLOAD_NOT_FOUND', 'Staged upload file is missing', {
          reason: 'upload_missing'
        });
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        throw makeUploadError(400, 'INVALID_UPLOAD_FILE', 'Staged upload must be a regular non-symlink file', {
          reason: 'symlink_rejected'
        });
      }
      const fileReal = realpathSync(targetPath);
      if (!fileReal.startsWith(realPrefix)) {
        throw makeUploadError(400, 'INVALID_UPLOAD_FILE', 'Staged upload realpath escape rejected', {
          reason: 'symlink_rejected'
        });
      }

      const bytes = readFileSync(targetPath);
      const actualSha = computeSha256Hex(bytes);
      if (bytes.length !== entry.size || !safeHexEquals(actualSha, entry.sha256)) {
        throw makeUploadError(400, 'INVALID_UPLOAD_FILE', 'Staged upload integrity check failed', {
          reason: 'sha256_mismatch'
        });
      }

      const sizeLimit = entry.kind === 'image' ? this.maxImageBytes : this.maxFileBytes;
      if (bytes.length > sizeLimit) {
        throw makeUploadError(
          413,
          'UPLOAD_LIMIT_EXCEEDED',
          entry.kind === 'image'
            ? `Image exceeds maximum allowed size (${this.maxImageBytes} bytes)`
            : `File exceeds maximum allowed size (${this.maxFileBytes} bytes)`,
          { reason: entry.kind === 'image' ? 'image_too_large' : 'file_too_large' }
        );
      }

      totalBytes += bytes.length;
      if (totalBytes > this.maxTotalBytes) {
        throw makeUploadError(
          413,
          'UPLOAD_LIMIT_EXCEEDED',
          `Total uploaded file size exceeds maximum (${this.maxTotalBytes} bytes)`,
          {
            reason: 'total_size_exceeded',
            diagnostics: { fileCount: fileIds.length, readyCount: payloads.length }
          }
        );
      }

      payloads.push({
        uploadId: entry.uploadId,
        filename: entry.filename,
        mimeType: entry.mimeType,
        size: entry.size,
        sha256: entry.sha256,
        base64: bytes.toString('base64')
      });
    }

    return payloads;
  }

  cleanupAll() {
    this.registry.clear();
    if (!existsSync(this.rootDir)) return;
    try {
      for (const name of readdirSync(this.rootDir)) {
        if (UPLOAD_ID_RE.test(name) || name === '.uploads-index.json' || name.endsWith('.tmp')) {
          try {
            unlinkSync(join(this.rootDir, name));
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }
}
