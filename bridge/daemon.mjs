import { randomUUID, timingSafeEqual } from 'node:crypto';
import { rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { AttachmentStore, buildContentDisposition } from './attachment-store.mjs';
import { DEFAULT_HOST, ensureAuthConfig } from './auth.mjs';
import { persistPublicBaseUrlFromEnv, resolvePublicBaseUrl } from './bridge-config.mjs';
import {
  buildChatCompletionChunk,
  buildChatCompletionResponse,
  computeIncrementalDelta,
  detectSensitiveSecret,
  formatOpenAIMessagesToPrompt
} from './openai-format.mjs';
import { conversationStore, museTasks, parseRoute } from './conversations.mjs';
import {
  makeUploadError,
  parseMultipartUpload,
  readOctetStreamUpload,
  UPLOAD_LIMITS,
  UploadStore
} from './upload-store.mjs';
import { upgradeToWebSocket } from './ws-server.mjs';

const SERVER_VERSION = '1.2.3';
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const VIDEO_TIMEOUT_MS = 300_000;
const MAX_TIMEOUT_MS = 600_000;
const REQUEST_TTL_GRACE_MS = 30_000;
const LOCK_STALE_WARN_MS = 5_000;
const DEFAULT_MIN_INTERVAL_MS = 2_500;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45_000;
const DEFAULT_ACCEPT_TIMEOUT_MS = 15_000;

const VIDEO_PROMPT_RE =
  /(?:生成.*(?:视频|动画|短片)|(?:generate|create|make|render)\s+(?:an?\s+|the\s+)?(?:video|clip|animation)|\bveo\b)/i;

export function resolveRequestTimeoutMs({ explicitTimeoutMs, model, prompt } = {}) {
  if (typeof explicitTimeoutMs === 'number' && Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0) {
    return explicitTimeoutMs;
  }
  if (typeof model === 'string' && model.toLowerCase().includes('thinking')) {
    return MAX_TIMEOUT_MS;
  }
  if (
    (typeof model === 'string' && /veo|video/i.test(model)) ||
    (typeof prompt === 'string' && VIDEO_PROMPT_RE.test(prompt))
  ) {
    return VIDEO_TIMEOUT_MS;
  }
  return DEFAULT_TIMEOUT_MS;
}

export const TASK_ERROR_STATUS_MAP = Object.freeze({
  TIMEOUT: 504,
  PAGE_UNRESPONSIVE: 504,
  EXTENSION_NO_ACK: 504,
  CONVERSATION_SWITCH_TIMEOUT: 504,
  CANCELLED: 499,
  SECRET_DETECTED: 400,
  MODEL_SWITCH_UNSUPPORTED: 422,
  MODEL_SWITCH_FAILED: 502,
  PAGE_BUSY: 409,
  BRIDGE_BUSY: 503,
  DRAFT_PRESENT: 409,
  AUTH_REQUIRED: 503,
  GEMINI_BLOCKED: 503,
  INPUT_NOT_READY: 503,
  TAB_SLEEPING: 503,
  EXTENSION_DISCONNECTED: 503,
  EXTENSION_STALE: 503,
  GEMINI_ERROR_BANNER: 502,
  GEMINI_RATE_LIMITED: 502,
  CONVERSATION_HISTORY_MISSING: 502,
  CONVERSATION_MISMATCH: 502,
  CONVERSATION_NOT_FOUND: 502,
  CONVERSATION_NAVIGATION_FAILED: 502,
  POST_SUBMIT_VERIFY_FAILED: 502,
  INJECT_VERIFY_FAILED: 502,
  SELECTOR_FAILED: 502,
  SELECTOR_MISMATCH: 502,
  GEMINI_TAB_CLOSED: 502,
  TAB_NAVIGATED: 502,
  ATTACHMENT_FAILED: 502,
  INVALID_UPLOAD_FILE: 400,
  UPLOAD_NOT_FOUND: 404,
  UPLOAD_EXPIRED: 410,
  UPLOAD_LIMIT_EXCEEDED: 413,
  UPLOAD_NOT_SUPPORTED: 501,
  UPLOAD_FAILED: 502,
  UPLOAD_TIMEOUT: 504,
  INTERNAL_ERROR: 502
});

export function mapTaskErrorStatus(code) {
  if (typeof code === 'string' && Object.hasOwn(TASK_ERROR_STATUS_MAP, code)) {
    return TASK_ERROR_STATUS_MAP[code];
  }
  return 502;
}

const SAFE_DIAGNOSTIC_KEYS = new Set([
  'stage',
  'reason',
  'expectedId',
  'expectedAccountIndex',
  'actualOrigin',
  'actualPath',
  'hasQuery',
  'hasHash',
  'hasPendingUrl',
  'tabStatus',
  'urlMatched',
  'actualIdMatched',
  'inputCount',
  'inputDisabled',
  'hasStopButton',
  'authState',
  'hasVisibleErrorBanner',
  'assistantMessageCount',
  'rawAssistantMessageCount',
  'ariaHiddenAssistantCount',
  'hasOpenOverlay',
  'userQueryCount',
  'hasDraft',
  'draftMatches',
  'draftCleared',
  'draftLength',
  'draftHash',
  'isBridgeOwned',
  'bridgeDraftHash',
  'bridgeDraftTimestamp',
  'documentVisibilityState',
  'documentHasFocus',
  'rawModelResponseCount',
  'rawDataResponseIdCount',
  'tabDiscarded',
  'videoState',
  'attachmentStatus',
  'promptMatches',
  'promptLength',
  'inputLength',
  'promptLineCount',
  'inputLineCount',
  'injectReturnedOk',
  'injectMethod',
  'diffKind',
  'sendButtonFound',
  'sendButtonPresent',
  'sendButtonDisabled',
  'modelButtonCount',
  'modelButtonDisabled',
  'menuFound',
  'menuItemCount',
  'menuItemDisabled',
  'selected',
  'accepted',
  'chunksReceived',
  'elapsedMs',
  'lastChunkAgeMs',
  'extensionHealthy',
  'responseStarted',
  'assistantDelta',
  'lastTextLength',
  'hasMedia',
  'stopVisible',
  'actionBarPresent',
  'fileCount',
  'readyCount',
  'cleanupOk'
]);

function sanitizeDiagnosticOrigin(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
    return parsed.protocol;
  } catch {
    return /^[a-z][a-z0-9+.-]*:$/i.test(value) ? value : null;
  }
}

function sanitizeDiagnosticPath(value) {
  if (typeof value !== 'string' || !value) return null;
  const cut = value.split(/[?#]/, 1)[0];
  if (!cut || cut.includes('@')) return null;
  return cut.slice(0, 128);
}

export function sanitizeDiagnosticsForLog(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out = {};
  for (const key of Object.keys(raw)) {
    if (!SAFE_DIAGNOSTIC_KEYS.has(key)) continue;
    const val = raw[key];
    if (val === null || typeof val === 'boolean') {
      out[key] = val;
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      out[key] = val;
    } else if (typeof val === 'string') {
      if (key === 'actualOrigin') {
        out[key] = sanitizeDiagnosticOrigin(val);
      } else if (key === 'actualPath') {
        out[key] = sanitizeDiagnosticPath(val);
      } else {
        const stripped = val.split(/[?#]/, 1)[0];
        out[key] = stripped.slice(0, 128);
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const CONVERSATION_ID_RE = /^[a-f0-9]{16}$/;

function sanitizeRouteForLog(entry) {
  const rawId = entry?.binding?.id ?? entry?.route?.id ?? null;
  const id = typeof rawId === 'string' && CONVERSATION_ID_RE.test(rawId) ? rawId : null;
  const rawAccount = entry?.binding?.accountIndex ?? entry?.route?.account ?? entry?.route?.accountIndex ?? 0;
  const accountIndex = Number.isInteger(rawAccount) && rawAccount >= 0 ? rawAccount : 0;
  const taskName =
    typeof entry?.route?.name === 'string' && entry.route.name.trim()
      ? entry.route.name.trim().slice(0, 128)
      : null;
  return { id, accountIndex, taskName };
}

const SAFE_ATTACHMENT_REASON_RE = /^[a-z0-9_:-]{1,64}$/i;

export function sanitizeAttachmentErrorForLog(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const scrubbed = trimmed
    .replace(/(?:https?|blob|data):[^\s)]+/gi, '[redacted_url]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(?:token|cookie|secret|api[_-]?key|password|auth)\s*[:=]\s*[^\s,;)]+/gi, '[redacted]')
    .replace(/[?#][^\s,;)]*/g, '')
    .replace(/[^\s/:]+:[^\s/@]+@/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return scrubbed ? scrubbed.slice(0, 200) : null;
}

function summarizeAttachmentIssues(metas) {
  const list = Array.isArray(metas) ? metas : [];
  let storedCount = 0;
  let rejectedCount = 0;
  const rejectedReasons = [];
  for (const meta of list) {
    if (!meta || typeof meta !== 'object') continue;
    if (meta.stored === true) {
      storedCount++;
    } else if (meta.stored === false || meta.rejected === true) {
      rejectedCount++;
      const reason =
        typeof meta.reason === 'string' && SAFE_ATTACHMENT_REASON_RE.test(meta.reason)
          ? meta.reason
          : 'unknown';
      if (!rejectedReasons.includes(reason) && rejectedReasons.length < 20) {
        rejectedReasons.push(reason);
      }
    }
  }
  return { totalCount: list.length, storedCount, rejectedCount, rejectedReasons };
}

function positiveNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function safeTokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function extractBearerToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m && m[1]) return m[1].trim();
  }
  return '';
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data, extraHeaders = undefined) {
  if (res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...(statusCode === 413 ? { Connection: 'close' } : {}),
    ...(extraHeaders || {})
  });
  res.end(body);
}

export function createBridgeDaemon(options = {}) {
  const conversations = conversationStore(options);
  let routingReady = false;
  let supportsModelSwitch = false;
  let supportsFileUpload = false;
  const authConfig = ensureAuthConfig(options);
  const attachmentStore = new AttachmentStore({
    outputDir: options.outputDir,
    maxFileBytes: options.maxAttachmentBytes,
    maxVideoBytes: options.maxVideoBytes,
    maxCount: options.maxAttachments,
    maxTotalBytes: options.maxTotalAttachmentBytes,
    now: options.now
  });
  const uploadStore = new UploadStore({
    uploadDir: options.uploadDir,
    authDir: options.authDir,
    ephemeral: options.ephemeral,
    maxFilesPerRequest: options.maxUploadFiles,
    maxImageBytes: options.maxUploadImageBytes,
    maxFileBytes: options.maxUploadFileBytes,
    maxTotalBytes: options.maxUploadTotalBytes,
    ttlMs: options.uploadTtlMs,
    now: options.now
  });
  if (!options.ephemeral && options.persistConfig !== false) {
    persistPublicBaseUrlFromEnv(options);
  }
  const publicBaseUrl = resolvePublicBaseUrl(options);
  const minIntervalMs =
    typeof options.minIntervalMs === 'number' && options.minIntervalMs >= 0
      ? options.minIntervalMs
      : DEFAULT_MIN_INTERVAL_MS;
  const heartbeatIntervalMs = positiveNumber(
    options.heartbeatIntervalMs,
    DEFAULT_HEARTBEAT_INTERVAL_MS
  );
  const heartbeatTimeoutMs = positiveNumber(options.heartbeatTimeoutMs, DEFAULT_HEARTBEAT_TIMEOUT_MS);
  const acceptTimeoutMs = positiveNumber(options.acceptTimeoutMs, DEFAULT_ACCEPT_TIMEOUT_MS);
  const minRequestTimeoutMs = positiveNumber(options.minRequestTimeoutMs, 5_000);
  const logger = typeof options.logger === 'function' ? options.logger : (line) => console.error(line);
  const startedAt = Date.now();

  let extensionWs = null;
  let extensionVersion = null;
  let extensionQueueState = { activeTaskId: null, queueLength: 0 };
  let extensionLastSeenAt = null;
  let extensionLastPongAt = null;
  let extensionStale = false;
  let extensionLastError = null;
  const socketCloseReasons = new WeakMap();

  let activeRequest = null;
  const pendingQueue = [];
  let lastDispatchAt = 0;
  let lastSettledAt = null;
  let lastSettledTaskId = null;
  let cooldownTimer = null;
  const pendingResetWaiters = new Map();
  const requestTtlGraceMs =
    typeof options.requestTtlGraceMs === 'number' && options.requestTtlGraceMs >= 0
      ? options.requestTtlGraceMs
      : REQUEST_TTL_GRACE_MS;

  function clearCooldownTimer() {
    if (cooldownTimer !== null) {
      clearTimeout(cooldownTimer);
      cooldownTimer = null;
    }
  }

  function finishActiveRequest(outcome) {
    const current = activeRequest;
    if (!current) return;
    activeRequest = null;
    lastSettledAt = Date.now();
    lastSettledTaskId = typeof current.taskId === 'string' ? current.taskId : null;
    clearTimeout(current.timer);
    if (current.ttlTimer) {
      clearTimeout(current.ttlTimer);
      current.ttlTimer = null;
    }
    if (current.acceptTimer) {
      clearTimeout(current.acceptTimer);
      current.acceptTimer = null;
    }
    if (outcome.ok) {
      if (current.fileIds?.length > 0 && current.cleanupUploadsOnSuccess !== false) {
        try {
          uploadStore.removeMany(current.fileIds);
        } catch {
          // Best-effort post-submit cleanup; TTL sweep handles leftovers.
        }
      }
      const attachmentSummary = summarizeAttachmentIssues(outcome.attachments);
      const attachmentError = sanitizeAttachmentErrorForLog(outcome.attachmentError);
      if (attachmentError || attachmentSummary.rejectedCount > 0) {
        const record = {
          ts: new Date().toISOString(),
          event: 'attachment_warning',
          requestId: current.requestId,
          taskId:
            typeof outcome.taskId === 'string'
              ? outcome.taskId
              : typeof current.taskId === 'string'
                ? current.taskId
                : null,
          route: sanitizeRouteForLog(current),
          attachmentError,
          attachmentCount: attachmentSummary.totalCount,
          storedCount: attachmentSummary.storedCount,
          rejectedCount: attachmentSummary.rejectedCount,
          ...(attachmentSummary.rejectedReasons.length > 0
            ? { rejectedReasons: attachmentSummary.rejectedReasons }
            : {})
        };
        try {
          logger(`[GeminiWebBridge] attachment_warning ${JSON.stringify(record)}`);
        } catch {
          // Logging failures must not break request settlement.
        }
      }
      current.resolve(outcome);
    } else {
      const err = outcome.error;
      const code = typeof err?.code === 'string' && err.code ? err.code : 'INTERNAL_ERROR';
      const httpStatus = Number.isInteger(err?.statusCode) ? err.statusCode : mapTaskErrorStatus(code);
      const diagnostics = sanitizeDiagnosticsForLog(err?.diagnostics);
      const record = {
        ts: new Date().toISOString(),
        event: 'request_failed',
        requestId: current.requestId,
        taskId: typeof current.taskId === 'string' ? current.taskId : null,
        route: sanitizeRouteForLog(current),
        code,
        httpStatus,
        ...(diagnostics ? { diagnostics } : {})
      };
      try {
        logger(`[GeminiWebBridge] request_failed ${JSON.stringify(record)}`);
      } catch {
        // Logging failures must not break request settlement.
      }
      current.reject(err);
    }
    scheduleNextDispatch();
  }

  function touchExtension(now = Date.now(), pong = false) {
    if (!extensionWs || !extensionWs.isOpen) return;
    extensionLastSeenAt = now;
    if (pong) extensionLastPongAt = now;
  }

  function isExtensionTransportOpen() {
    return Boolean(extensionWs && extensionWs.isOpen);
  }

  function isExtensionHealthy(now = Date.now()) {
    if (!isExtensionTransportOpen() || extensionStale || extensionLastSeenAt === null) {
      return false;
    }
    return now - extensionLastSeenAt <= heartbeatTimeoutMs;
  }

  function getExtensionAvailabilityError(now = Date.now()) {
    if (!isExtensionTransportOpen()) {
      if (extensionLastError?.code === 'EXTENSION_STALE') {
        return {
          statusCode: 503,
          code: 'EXTENSION_STALE',
          message: 'Chrome 扩展心跳超时，WebSocket 连接已过期，等待扩展自动重连'
        };
      }
      return {
        statusCode: 503,
        code: 'EXTENSION_DISCONNECTED',
        message: 'Chrome extension is not connected to GeminiWebBridge daemon'
      };
    }
    if (!isExtensionHealthy(now)) {
      return {
        statusCode: 503,
        code: 'EXTENSION_STALE',
        message: 'Chrome 扩展心跳超时，WebSocket 连接已过期，请等待扩展自动重连'
      };
    }
    return null;
  }

  function handleExtensionSocketClose(ws, closeCode, reasonText) {
    if (extensionWs !== ws) return;
    const override = socketCloseReasons.get(ws);
    socketCloseReasons.delete(ws);
    extensionWs = null;
    extensionStale = false;
    const info =
      override ||
      {
        code: 'EXTENSION_DISCONNECTED',
        message: `Chrome extension disconnected (code ${closeCode}${reasonText ? `: ${reasonText}` : ''})`
      };
    extensionLastError = { code: info.code, message: info.message };
    if (activeRequest) {
      finishActiveRequest({
        ok: false,
        error: Object.assign(new Error(info.message), {
          statusCode: 503,
          code: info.code
        })
      });
    }
  }

  function closeStaleExtension(message) {
    const ws = extensionWs;
    if (!ws) return;
    extensionStale = true;
    extensionLastError = { code: 'EXTENSION_STALE', message };
    socketCloseReasons.set(ws, { code: 'EXTENSION_STALE', message });
    try {
      if (ws.isOpen) ws.close(1001, 'heartbeat timeout');
    } catch {
      // ignore close failures
    }
    if (extensionWs === ws) {
      handleExtensionSocketClose(ws, 1001, 'heartbeat timeout');
    }
  }

  function decorateAttachments(metas) {
    if (!Array.isArray(metas)) return [];
    const localBase = `http://${authConfig.host}:${getActualPort()}`;
    const base = publicBaseUrl || localBase;
    return metas.map((meta) => {
      if (!meta || typeof meta !== 'object') return meta;
      if (!meta.stored || typeof meta.downloadPath !== 'string') return meta;
      return {
        ...meta,
        localUrl: `${localBase}${meta.downloadPath}`,
        downloadUrl: `${base}${meta.downloadPath}`,
        ...(publicBaseUrl ? { publicBaseUrl } : {})
      };
    });
  }

  function scheduleNextDispatch() {
    if (activeRequest || pendingQueue.length === 0) return;
    const availability = getExtensionAvailabilityError();
    if (availability) {
      if (isExtensionTransportOpen() && availability.code === 'EXTENSION_STALE') {
        closeStaleExtension(availability.message);
      }
      while (pendingQueue.length > 0) {
        const item = pendingQueue.shift();
        item.reject(
          Object.assign(new Error(availability.message), {
            statusCode: availability.statusCode,
            code: availability.code
          })
        );
      }
      return;
    }

    const elapsed = Date.now() - lastDispatchAt;
    const waitMs = Math.max(0, minIntervalMs - elapsed);
    if (waitMs > 0 && lastDispatchAt > 0) {
      clearCooldownTimer();
      cooldownTimer = setTimeout(() => {
        cooldownTimer = null;
        dispatchNextNow();
      }, waitMs);
      return;
    }
    dispatchNextNow();
  }

  function dispatchNextNow() {
    if (activeRequest || pendingQueue.length === 0) return;
    if (getExtensionAvailabilityError()) {
      scheduleNextDispatch();
      return;
    }

    const next = pendingQueue.shift();
    activeRequest = next;
    try {
      if (!routingReady) throw Object.assign(new Error('Upgrade Gemini extension'), {
        code: 'CONVERSATION_PROTOCOL_REQUIRED', statusCode: 503
      });
      if (next.route.switchModel && !supportsModelSwitch) {
        throw Object.assign(new Error('Upgrade extension for model switching'), {
          code: 'MODEL_SWITCH_UNSUPPORTED', statusCode: 422
        });
      }
      if (next.fileIds?.length > 0 && !supportsFileUpload) {
        throw makeUploadError(
          501,
          'UPLOAD_NOT_SUPPORTED',
          'Connected Chrome extension does not declare supportsFileUpload: true'
        );
      }
      next.binding = conversations.resolve(next.route, next.requestId);
    } catch (error) {
      finishActiveRequest({ ok: false, error });
      return;
    }
    lastDispatchAt = Date.now();
    next.dispatchedAt = lastDispatchAt;
    next.accepted = false;
    next.chunksReceived = 0;
    next.lastChunkAt = null;

    next.acceptTimer = setTimeout(() => {
      if (activeRequest?.requestId === next.requestId && !next.accepted) {
        if (isExtensionHealthy()) {
          extensionWs?.sendJson({
            type: 'CANCEL_REQUEST',
            requestId: next.requestId,
            ...(typeof next.taskId === 'string' ? { taskId: next.taskId } : {}),
            reason: 'accept_timeout'
          });
        }
        finishActiveRequest({
          ok: false,
          error: Object.assign(
            new Error('Chrome 扩展未在限定时间内接单（扩展 Service Worker 可能失联或未响应）'),
            {
              statusCode: 504,
              code: 'EXTENSION_NO_ACK',
              diagnostics: {
                stage: 'accepting',
                accepted: false,
                elapsedMs: Date.now() - next.dispatchedAt,
                extensionHealthy: isExtensionHealthy()
              }
            }
          )
        });
      }
    }, acceptTimeoutMs);

    next.timer = setTimeout(() => {
      if (activeRequest?.requestId === next.requestId) {
        if (isExtensionHealthy()) {
          extensionWs?.sendJson({
            type: 'CANCEL_REQUEST',
            requestId: next.requestId,
            ...(typeof next.taskId === 'string' ? { taskId: next.taskId } : {}),
            reason: 'timeout'
          });
        }
        const now = Date.now();
        finishActiveRequest({
          ok: false,
          error: Object.assign(
            new Error(`Gemini 生成超时（等待 ${next.timeoutMs}ms 未完成）`),
            {
              statusCode: 504,
              code: 'TIMEOUT',
              diagnostics: {
                stage: 'gemini',
                accepted: Boolean(next.accepted),
                chunksReceived: next.chunksReceived ?? 0,
                elapsedMs: now - next.dispatchedAt,
                lastChunkAgeMs: next.lastChunkAt === null ? null : now - next.lastChunkAt,
                extensionHealthy: isExtensionHealthy()
              }
            }
          )
        });
      }
    }, next.timeoutMs);

    next.expiresAt = lastDispatchAt + next.timeoutMs + requestTtlGraceMs;
    next.ttlTimer = setTimeout(() => {
      if (activeRequest?.requestId === next.requestId) {
        if (extensionWs?.isOpen) {
          extensionWs.sendJson({
            type: 'CANCEL_REQUEST',
            requestId: next.requestId,
            ...(typeof next.taskId === 'string' ? { taskId: next.taskId } : {}),
            reason: 'ttl_expired'
          });
        }
        finishActiveRequest({
          ok: false,
          error: Object.assign(
            new Error(`任务锁超过 TTL 自动回收（${next.timeoutMs + requestTtlGraceMs}ms）`),
            {
              statusCode: 504,
              code: 'TIMEOUT',
              diagnostics: {
                stage: 'ttl_reclaim',
                accepted: Boolean(next.accepted),
                elapsedMs: Date.now() - next.dispatchedAt,
                extensionHealthy: isExtensionHealthy()
              }
            }
          )
        });
      }
    }, next.timeoutMs + requestTtlGraceMs);
    next.ttlTimer.unref?.();

    extensionWs.sendJson({
      type: 'ASK_GEMINI',
      requestId: next.requestId,
      prompt: next.prompt,
      newChat: !next.binding.id,
      targetId: next.binding.id,
      switchModel: next.route.switchModel,
      accountIndex: next.binding.accountIndex,
      preferPopup: next.preferPopup ?? true,
      timeoutMs: next.timeoutMs,
      ...(next.uploadFiles?.length > 0 ? { files: next.uploadFiles } : {})
    });
  }

  function parseFileIds(raw) {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) {
      throw makeUploadError(400, 'INVALID_UPLOAD_FILE', 'file_ids must be an array of upload_id strings', {
        reason: 'invalid_file_ids'
      });
    }
    if (raw.length === 0) return [];
    if (raw.length > uploadStore.maxFilesPerRequest) {
      throw makeUploadError(
        413,
        'UPLOAD_LIMIT_EXCEEDED',
        `At most ${uploadStore.maxFilesPerRequest} files are allowed per request`,
        {
          reason: 'too_many_files',
          diagnostics: { fileCount: raw.length, readyCount: 0 }
        }
      );
    }
    return raw;
  }

  function prepareUploadFiles(rawFileIds) {
    const fileIds = parseFileIds(rawFileIds);
    if (fileIds.length === 0) {
      return { fileIds: [], uploadFiles: [] };
    }
    if (isExtensionTransportOpen() && isExtensionHealthy() && !supportsFileUpload) {
      throw makeUploadError(
        501,
        'UPLOAD_NOT_SUPPORTED',
        'Connected Chrome extension does not declare supportsFileUpload: true'
      );
    }
    const uploadFiles = uploadStore.resolveForSubmit(fileIds);
    return { fileIds, uploadFiles };
  }

  function enqueueGeminiRequest({
    prompt,
    route,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    onChunk,
    onQueued,
    preferPopup,
    failIfBusy = false,
    fileIds = [],
    uploadFiles = [],
    cleanupUploadsOnSuccess = true
  }) {
    const availability = getExtensionAvailabilityError();
    if (availability) {
      if (isExtensionTransportOpen() && availability.code === 'EXTENSION_STALE') {
        closeStaleExtension(availability.message);
      }
      const message =
        availability.code === 'EXTENSION_DISCONNECTED'
          ? 'Chrome 扩展尚未连接到本地桥接服务。请在 Chrome 扩展弹窗中填写 Token 并开启连接。'
          : availability.message;
      return Promise.reject(
        Object.assign(new Error(message), {
          statusCode: availability.statusCode,
          code: availability.code
        })
      );
    }

    if (failIfBusy && (activeRequest || pendingQueue.length > 0)) {
      const status = getLockState();
      return Promise.reject(
        Object.assign(new Error('GeminiWebBridge 当前忙，已拒绝排队'), {
          statusCode: 503,
          code: 'BRIDGE_BUSY',
          diagnostics: {
            stage: 'enqueue',
            reason: 'bridge_busy',
            activeRequestId: status.activeRequestId,
            extensionActiveTaskId: status.extensionQueueState?.activeTaskId ?? null
          }
        })
      );
    }

    const requestedTimeout = Number(timeoutMs) || DEFAULT_TIMEOUT_MS;
    const clampedTimeout = Math.min(Math.max(minRequestTimeoutMs, requestedTimeout), MAX_TIMEOUT_MS);
    const requestId = `req_${randomUUID().slice(0, 12)}`;

    return new Promise((resolve, reject) => {
      const entry = {
        requestId,
        prompt,
        route,
        timeoutMs: clampedTimeout,
        preferPopup,
        fileIds,
        uploadFiles,
        cleanupUploadsOnSuccess,
        onChunk: typeof onChunk === 'function' ? onChunk : null,
        timer: null,
        resolve,
        reject
      };
      onQueued?.(requestId);
      pendingQueue.push(entry);
      scheduleNextDispatch();
    });
  }

  function cancelRequestById(requestId) {
    const idx = pendingQueue.findIndex((item) => item.requestId === requestId);
    if (idx !== -1) {
      const [removed] = pendingQueue.splice(idx, 1);
      removed.reject(Object.assign(new Error('Request cancelled by client'), { statusCode: 499, code: 'CANCELLED' }));
      return;
    }
    if (activeRequest?.requestId === requestId) {
      if (extensionWs?.isOpen) {
        extensionWs.sendJson({
          type: 'CANCEL_REQUEST',
          requestId,
          ...(typeof activeRequest.taskId === 'string' ? { taskId: activeRequest.taskId } : {}),
          reason: 'client_cancelled'
        });
      }
      finishActiveRequest({
        ok: false,
        error: Object.assign(new Error('Request cancelled by client'), { statusCode: 499, code: 'CANCELLED' })
      });
    }
  }

  function handleExtensionMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    switch (msg.type) {
      case 'HELLO':
        routingReady = msg.fixedConversations === true;
        supportsModelSwitch = msg.fixedModelSwitch === true;
        supportsFileUpload = msg.supportsFileUpload === true;
        extensionVersion = typeof msg.extensionVersion === 'string' ? msg.extensionVersion : 'unknown';
        extensionWs?.sendJson({ type: 'HELLO_ACK', serverVersion: SERVER_VERSION });
        return;

      case 'STATUS_REPORT':
        extensionQueueState = {
          activeTaskId: msg.activeTaskId ?? null,
          queueLength: typeof msg.queueLength === 'number' ? msg.queueLength : 0
        };
        return;

      case 'PONG':
        if (extensionWs) extensionLastPongAt = Date.now();
        if (msg.activeTaskId !== undefined || msg.queueLength !== undefined) {
          extensionQueueState = {
            activeTaskId: msg.activeTaskId ?? null,
            queueLength: typeof msg.queueLength === 'number' ? msg.queueLength : 0
          };
        }
        return;

      case 'RESET_ACK': {
        extensionQueueState = {
          activeTaskId: msg.activeTaskId ?? null,
          queueLength: typeof msg.queueLength === 'number' ? msg.queueLength : 0
        };
        const waiter = pendingResetWaiters.get(msg.resetId);
        if (waiter) {
          pendingResetWaiters.delete(msg.resetId);
          waiter(msg);
        }
        return;
      }

      case 'TASK_ACCEPTED':
        if (activeRequest && activeRequest.requestId === msg.requestId) {
          activeRequest.accepted = true;
          if (typeof msg.taskId === 'string') {
            activeRequest.taskId = msg.taskId;
          }
          if (activeRequest.acceptTimer) {
            clearTimeout(activeRequest.acceptTimer);
            activeRequest.acceptTimer = null;
          }
        }
        return;

      case 'TASK_CHUNK':
        if (activeRequest && activeRequest.requestId === msg.requestId) {
          activeRequest.accepted = true;
          if (activeRequest.acceptTimer) {
            clearTimeout(activeRequest.acceptTimer);
            activeRequest.acceptTimer = null;
          }
          activeRequest.chunksReceived = (activeRequest.chunksReceived ?? 0) + 1;
          activeRequest.lastChunkAt = Date.now();
          if (activeRequest.onChunk) {
            activeRequest.onChunk(typeof msg.text === 'string' ? msg.text : '');
          }
        }
        return;

      case 'TASK_CONVERSATION':
      case 'TASK_DONE':
        if (!activeRequest || activeRequest.requestId !== msg.requestId || activeRequest.settlingAttachments) return;
        try {
          conversations.observe(activeRequest.binding, msg.conversationId);
        } catch (error) {
          finishActiveRequest({ ok: false, error });
          return;
        }
        if (msg.type === 'TASK_CONVERSATION') return;
        {
          activeRequest.settlingAttachments = true;
          activeRequest.accepted = true;
          clearTimeout(activeRequest.timer);
          if (activeRequest.acceptTimer) {
            clearTimeout(activeRequest.acceptTimer);
            activeRequest.acceptTimer = null;
          }
          const finalText = typeof msg.finalText === 'string' ? msg.finalText : '';
          const modelLabel = msg.modelLabel ?? 'gemini-web';
          const taskId = msg.taskId ?? null;
          const rawAttachments = Array.isArray(msg.attachments) ? msg.attachments : [];
          const extensionAttachmentStatus =
            typeof msg.attachmentStatus === 'string' && msg.attachmentStatus.trim()
              ? msg.attachmentStatus.trim()
              : undefined;
          const extensionAttachmentError =
            typeof msg.attachmentError === 'string' && msg.attachmentError.trim()
              ? msg.attachmentError.trim()
              : '';
          void attachmentStore
            .saveAll(rawAttachments)
            .then((metas) => ({ metas, saveError: '' }))
            .catch((err) => ({
              metas: [],
              saveError: `附件回传落盘失败：${err instanceof Error ? err.message : String(err)}`
            }))
            .then(({ metas, saveError }) => {
              if (activeRequest?.requestId !== msg.requestId) return;
              const attachmentError = extensionAttachmentError || saveError || undefined;
              const summary = summarizeAttachmentIssues(metas);
              let attachmentStatus = extensionAttachmentStatus;
              if (saveError && summary.storedCount === 0) {
                attachmentStatus = 'extract_failed';
              } else if (saveError && summary.storedCount > 0) {
                attachmentStatus = 'partial';
              } else if (!attachmentStatus) {
                if (summary.storedCount > 0) {
                  attachmentStatus = summary.rejectedCount > 0 || attachmentError ? 'partial' : 'ok';
                } else if (summary.rejectedCount > 0 || attachmentError) {
                  attachmentStatus = 'extract_failed';
                }
              }
              finishActiveRequest({
                ok: true,
                conversationId: msg.conversationId,
                finalText,
                modelLabel,
                taskId,
                attachments: decorateAttachments(metas),
                ...(attachmentStatus ? { attachmentStatus } : {}),
                ...(attachmentError ? { attachmentError } : {})
              });
            });
        }
        return;

      case 'TASK_ERROR':
        if (activeRequest && activeRequest.requestId === msg.requestId) {
          if (typeof msg.taskId === 'string') {
            activeRequest.taskId = msg.taskId;
          }
          if (activeRequest.acceptTimer) {
            clearTimeout(activeRequest.acceptTimer);
            activeRequest.acceptTimer = null;
          }
          const code = typeof msg.code === 'string' && msg.code ? msg.code : 'INTERNAL_ERROR';
          const statusCode = mapTaskErrorStatus(code);
          const diagnostics = sanitizeDiagnosticsForLog(msg.diagnostics);
          const err = Object.assign(new Error(msg.message || 'Gemini Web execution failed'), {
            statusCode,
            code,
            ...(diagnostics ? { diagnostics } : {})
          });
          finishActiveRequest({ ok: false, error: err });
        }
        return;
    }
  }

  function getLockState(now = Date.now()) {
    const extensionLockStale = Boolean(
      activeRequest === null &&
      pendingQueue.length === 0 &&
      extensionQueueState?.activeTaskId !== null &&
      extensionQueueState?.activeTaskId !== undefined &&
      (lastSettledAt === null || now - lastSettledAt > LOCK_STALE_WARN_MS)
    );
    return {
      activeRequestId: activeRequest?.requestId ?? null,
      activeRequestTaskId: typeof activeRequest?.taskId === 'string' ? activeRequest.taskId : null,
      activeRequestAgeMs:
        activeRequest?.dispatchedAt ? Math.max(0, now - activeRequest.dispatchedAt) : null,
      activeRequestExpiresInMs:
        activeRequest?.expiresAt ? Math.max(0, activeRequest.expiresAt - now) : null,
      daemonQueueLength: pendingQueue.length,
      extensionQueueState: { ...extensionQueueState },
      extensionLockStale,
      lastSettledTaskId,
      lastSettledAgeMs: lastSettledAt === null ? null : Math.max(0, now - lastSettledAt)
    };
  }

  async function resetBridgeState({ clearQueue = true, reason = 'manual_reset', ackTimeoutMs = 2000 } = {}) {
    const before = getLockState();
    const clearedRequestId = activeRequest?.requestId ?? null;
    const clearedTaskId = typeof activeRequest?.taskId === 'string' ? activeRequest.taskId : null;
    let clearedQueueCount = 0;

    if (clearQueue && pendingQueue.length > 0) {
      clearedQueueCount = pendingQueue.length;
      while (pendingQueue.length > 0) {
        const removed = pendingQueue.shift();
        removed.reject(
          Object.assign(new Error('Request cleared by bridge reset'), {
            statusCode: 499,
            code: 'CANCELLED'
          })
        );
      }
    }

    if (activeRequest) {
      finishActiveRequest({
        ok: false,
        error: Object.assign(new Error('Active request aborted by bridge reset'), {
          statusCode: 499,
          code: 'CANCELLED'
        })
      });
    }

    let extensionAcked = false;
    let extensionReset = null;
    if (isExtensionTransportOpen()) {
      const resetId = `rst_${randomUUID().slice(0, 10)}`;
      const waitPromise = new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingResetWaiters.delete(resetId);
          resolve(null);
        }, ackTimeoutMs);
        timer.unref?.();
        pendingResetWaiters.set(resetId, (ack) => {
          clearTimeout(timer);
          resolve(ack);
        });
      });
      extensionWs.sendJson({
        type: 'RESET_BRIDGE',
        resetId,
        clearQueue,
        reason
      });
      const ack = await waitPromise;
      if (ack) {
        extensionAcked = true;
        extensionReset = {
          clearedTaskId: ack.clearedTaskId ?? null,
          clearedQueueCount: typeof ack.clearedQueueCount === 'number' ? ack.clearedQueueCount : 0
        };
      }
    }

    return {
      ok: true,
      clearedRequestId,
      clearedTaskId,
      clearedQueueCount,
      extensionConnected: isExtensionHealthy(),
      extensionAcked,
      extensionReset,
      before,
      after: getLockState()
    };
  }

  function getStatusPayload() {
    const now = Date.now();
    const transportOpen = isExtensionTransportOpen();
    const healthy = isExtensionHealthy(now);
    const lockState = getLockState(now);
    return {
      ok: true,
      serverVersion: SERVER_VERSION,
      extensionConnected: healthy,
      extensionSocketOpen: transportOpen,
      extensionHealthy: healthy,
      extensionStale: transportOpen && !healthy,
      extensionVersion,
      fixedConversations: routingReady && isExtensionHealthy(),
      supportsFileUpload: supportsFileUpload && isExtensionHealthy(),
      extensionLastSeenAgeMs:
        extensionLastSeenAt === null ? null : Math.max(0, now - extensionLastSeenAt),
      extensionLastPongAgeMs:
        extensionLastPongAt === null ? null : Math.max(0, now - extensionLastPongAt),
      extensionLastError: extensionLastError?.code ?? null,
      heartbeatIntervalMs,
      heartbeatTimeoutMs,
      activeRequestId: lockState.activeRequestId,
      daemonQueueLength: lockState.daemonQueueLength,
      extensionQueueState: lockState.extensionQueueState,
      extensionLockStale: lockState.extensionLockStale,
      lockState,
      openaiBaseUrl: `http://${authConfig.host}:${getActualPort()}/v1`,
      wsUrl: `ws://${authConfig.host}:${getActualPort()}/ws`,
      attachmentsDir: attachmentStore.rootDir,
      attachmentsPublicBaseUrl: publicBaseUrl || null,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000)
    };
  }

  function isAuthorized(req, urlObj) {
    const bearer = extractBearerToken(req);
    const queryToken = urlObj.searchParams.get('token') || '';
    return safeTokenEquals(bearer, authConfig.token) || safeTokenEquals(queryToken, authConfig.token);
  }

  async function handleAttachmentDownload(req, res, pathname) {
    const match = /^\/attachments\/([^/]+)(?:\/([^/]*))?$/.exec(pathname);
    if (!match) {
      return sendJson(res, 404, { error: { message: 'Attachment not found', type: 'not_found' } });
    }
    let id;
    try {
      id = decodeURIComponent(match[1] || '');
    } catch {
      return sendJson(res, 400, { error: { message: 'Malformed attachment id', type: 'invalid_request_error' } });
    }
    if (!/^att_[a-zA-Z0-9]{6,64}$/.test(id)) {
      return sendJson(res, 404, { error: { message: 'Attachment not found', type: 'not_found' } });
    }
    let filename;
    if (match[2] !== undefined && match[2] !== '') {
      try {
        filename = decodeURIComponent(match[2]);
      } catch {
        return sendJson(res, 400, { error: { message: 'Malformed attachment filename', type: 'invalid_request_error' } });
      }
      if (
        filename.includes('/') ||
        filename.includes('\\') ||
        filename.includes('\u0000') ||
        filename.includes('..') ||
        filename.length > 255
      ) {
        return sendJson(res, 404, { error: { message: 'Attachment not found', type: 'not_found' } });
      }
    }
    const resolved = attachmentStore.resolveDownload(id, filename);
    if (!resolved) {
      return sendJson(res, 404, { error: { message: 'Attachment not found', type: 'not_found' } });
    }
    let data;
    try {
      data = await readFile(resolved.filePath);
    } catch {
      return sendJson(res, 404, { error: { message: 'Attachment not found', type: 'not_found' } });
    }
    const meta = decorateAttachments([resolved.meta])[0] || resolved.meta;
    if (res.writableEnded) return;
    const totalLength = data.length;
    const contentType = meta.mimeType || 'application/octet-stream';
    const baseHeaders = {
      'Content-Type': contentType,
      'Content-Disposition': buildContentDisposition(meta.filename),
      'Accept-Ranges': 'bytes',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store'
    };
    const rangeHeader = typeof req.headers?.range === 'string' ? req.headers.range.trim() : '';
    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
      if (!m || (!m[1] && !m[2]) || totalLength === 0) {
        res.writeHead(416, {
          ...baseHeaders,
          'Content-Range': `bytes */${totalLength}`
        });
        res.end();
        return;
      }
      let start;
      let end;
      if (m[1] === '') {
        const suffix = Number.parseInt(m[2], 10);
        if (!Number.isFinite(suffix) || suffix <= 0) {
          res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${totalLength}` });
          res.end();
          return;
        }
        start = Math.max(0, totalLength - suffix);
        end = totalLength - 1;
      } else {
        start = Number.parseInt(m[1], 10);
        end = m[2] === '' ? totalLength - 1 : Number.parseInt(m[2], 10);
      }
      if (
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start < 0 ||
        start >= totalLength ||
        end < start
      ) {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${totalLength}` });
        res.end();
        return;
      }
      end = Math.min(end, totalLength - 1);
      const slice = data.subarray(start, end + 1);
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${totalLength}`,
        'Content-Length': slice.length
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': totalLength
    });
    res.end(data);
  }

  async function handleHttpRequest(req, res) {
    const urlObj = new URL(req.url || '/', `http://${authConfig.host}`);
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, getStatusPayload());
    }

    if (!isAuthorized(req, urlObj)) {
      return sendJson(res, 401, {
        error: {
          message: 'Unauthorized: provide Authorization: Bearer <token> from ~/.gemini-web-bridge/auth.json',
          type: 'authentication_error',
          code: 'invalid_api_key'
        }
      });
    }

    if (req.method === 'GET' && pathname === '/v1/bridge/status') {
      const now = Date.now();
      return sendJson(res, 200, {
        ok: true,
        serverVersion: SERVER_VERSION,
        extensionConnected: isExtensionHealthy(now),
        extensionHealthy: isExtensionHealthy(now),
        extensionStale: isExtensionTransportOpen() && !isExtensionHealthy(now),
        extensionVersion,
        extensionLastError: extensionLastError?.code ?? null,
        lockState: getLockState(now)
      });
    }

    if (req.method === 'POST' && pathname === '/v1/bridge/reset') {
      try {
        const body = await readJsonBody(req);
        const clearQueue = body.clear_queue !== false;
        const reason =
          typeof body.reason === 'string' && body.reason.trim()
            ? body.reason.trim().slice(0, 64)
            : 'manual_reset';
        const ackTimeoutMs =
          typeof body.ack_timeout_ms === 'number' && body.ack_timeout_ms >= 50 && body.ack_timeout_ms <= 5000
            ? body.ack_timeout_ms
            : 2000;
        const result = await resetBridgeState({ clearQueue, reason, ackTimeoutMs });
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, err.statusCode || 500, {
          ok: false,
          code: err.code || 'INTERNAL_ERROR',
          error: err.message || String(err)
        });
      }
    }

    if (req.method === 'GET' && pathname.startsWith('/attachments/')) {
      return handleAttachmentDownload(req, res, pathname);
    }

    if (req.method === 'POST' && pathname === '/v1/uploads') {
      try {
        const contentType = String(req.headers?.['content-type'] || '').toLowerCase();
        let parsed;
        if (contentType.startsWith('multipart/form-data')) {
          parsed = await parseMultipartUpload(req, String(req.headers?.['content-type'] || ''), {
            maxFileBytes: uploadStore.maxFileBytes,
            maxTotalRequestBytes: uploadStore.maxTotalBytes + UPLOAD_LIMITS.maxMultipartOverheadBytes
          });
        } else if (contentType.startsWith('application/octet-stream')) {
          parsed = await readOctetStreamUpload(req, {
            maxFileBytes: uploadStore.maxFileBytes
          });
        } else {
          return sendJson(res, 415, {
            error: {
              message: 'Unsupported Content-Type: use multipart/form-data or application/octet-stream (inline base64 is not supported)',
              type: 'invalid_request_error',
              code: 'INVALID_UPLOAD_FILE'
            }
          });
        }
        const meta = uploadStore.saveFile({
          filename: parsed.filename,
          mimeType: parsed.mimeType,
          bytes: parsed.bytes,
          expectedSha256: parsed.sha256
        });
        return sendJson(res, 201, meta);
      } catch (err) {
        const statusCode = err.statusCode || 400;
        if (statusCode === 413 && typeof res.once === 'function') {
          res.once('finish', () => {
            try {
              req.destroy?.();
            } catch {
              // ignore
            }
          });
        }
        return sendJson(res, statusCode, {
          error: {
            message: err.message || String(err),
            type: 'invalid_request_error',
            code: err.code || 'INVALID_UPLOAD_FILE',
            ...(err.reason ? { reason: err.reason } : {})
          }
        });
      }
    }

    const uploadIdMatch = /^\/v1\/uploads\/([^/]+)$/.exec(pathname);
    if (uploadIdMatch && (req.method === 'GET' || req.method === 'DELETE')) {
      let uploadId;
      try {
        uploadId = decodeURIComponent(uploadIdMatch[1] || '');
      } catch {
        return sendJson(res, 404, {
          error: {
            message: 'Upload not found',
            type: 'invalid_request_error',
            code: 'UPLOAD_NOT_FOUND'
          }
        });
      }
      try {
        if (req.method === 'GET') {
          return sendJson(res, 200, uploadStore.getMetadata(uploadId));
        }
        return sendJson(res, 200, uploadStore.remove(uploadId));
      } catch (err) {
        return sendJson(res, err.statusCode || 404, {
          error: {
            message: err.message || String(err),
            type: 'invalid_request_error',
            code: err.code || 'UPLOAD_NOT_FOUND'
          }
        });
      }
    }

    // Pin by connector base path even when the client strips custom body fields.
    const scoped = /^\/muse\/(x|radar|research)(\/v1\/(?:models|chat\/completions))$/.exec(pathname);
    const apiPath = scoped?.[2] ?? pathname;
    if (req.method === 'GET' && apiPath === '/v1/models') {
      const now = Math.floor(Date.now() / 1000);
      return sendJson(res, 200, {
        object: 'list',
        data: [
          { id: 'gemini-web', object: 'model', created: now, owned_by: 'gemini-web-bridge' },
          { id: 'gemini-web-thinking', object: 'model', created: now, owned_by: 'gemini-web-bridge' }
        ]
      });
    }

    if (req.method === 'POST' && pathname === '/bridge/ask') {
      try {
        const body = await readJsonBody(req);
        const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        if (!prompt) {
          return sendJson(res, 400, { ok: false, error: 'prompt is required' });
        }
        if (!body.allow_secrets) {
          const scan = detectSensitiveSecret(prompt);
          if (scan.matched) {
            return sendJson(res, 400, {
              ok: false,
              code: 'SECRET_DETECTED',
              error: `检测到疑似敏感凭据（${scan.reason}），已拦截发送。如确认安全可传 allow_secrets: true。`
            });
          }
        }
        const timeoutMs = resolveRequestTimeoutMs({
          explicitTimeoutMs: body.timeout_ms,
          model: body.model,
          prompt
        });
        const { fileIds, uploadFiles } = prepareUploadFiles(body.file_ids);
        const failIfBusy =
          body.fail_if_busy === true || req.headers?.['x-bridge-no-queue'] === '1';
        const result = await enqueueGeminiRequest({
          prompt,
          route: parseRoute(body),
          timeoutMs,
          preferPopup: body.prefer_popup ?? true,
          failIfBusy,
          fileIds,
          uploadFiles,
          cleanupUploadsOnSuccess: body.delete_uploads_after_submit !== false
        });
        const responseBody = {
          ok: true,
          text: result.finalText,
          model: result.modelLabel,
          conversationId: result.conversationId,
          taskId: result.taskId
        };
        if (Array.isArray(result.attachments) && result.attachments.length > 0) {
          responseBody.attachments = result.attachments;
        }
        if (result.attachmentStatus) {
          responseBody.attachmentStatus = result.attachmentStatus;
        }
        if (result.attachmentError) {
          responseBody.attachmentError = result.attachmentError;
        }
        return sendJson(res, 200, responseBody);
      } catch (err) {
        return sendJson(res, err.statusCode || 500, {
          ok: false,
          code: err.code || 'INTERNAL_ERROR',
          error: err.message || String(err),
          ...(err.diagnostics ? { diagnostics: err.diagnostics } : {})
        });
      }
    }

    if (req.method === 'POST' && apiPath === '/v1/chat/completions') {
      try {
        const body = await readJsonBody(req);
        const prompt = formatOpenAIMessagesToPrompt(body.messages);
        if (!prompt) {
          return sendJson(res, 400, {
            error: { message: 'messages must contain at least one non-empty text message', type: 'invalid_request_error' }
          });
        }

        const allowSecrets = Boolean(body.allow_secrets);
        if (!allowSecrets) {
          const scan = detectSensitiveSecret(prompt);
          if (scan.matched) {
            return sendJson(res, 400, {
              error: {
                message: `Blocked potential secret (${scan.reason}) before forwarding to Gemini Web.`,
                type: 'invalid_request_error',
                code: 'secret_detected'
              }
            });
          }
        }

        const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'gemini-web';
        const completionId = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 20)}`;
        const created = Math.floor(Date.now() / 1000);
        const stream = Boolean(body.stream);
        const route = parseRoute(body, scoped ? museTasks[scoped[1]] : undefined);
        const timeoutMs = resolveRequestTimeoutMs({
          explicitTimeoutMs: body.timeout_ms,
          model,
          prompt
        });
        const { fileIds, uploadFiles } = prepareUploadFiles(body.file_ids);
        const cleanupUploadsOnSuccess = body.delete_uploads_after_submit !== false;
        const failIfBusy =
          body.fail_if_busy === true || req.headers?.['x-bridge-no-queue'] === '1';

        if (!stream) {
          const result = await enqueueGeminiRequest({
            prompt,
            route,
            timeoutMs,
            failIfBusy,
            fileIds,
            uploadFiles,
            cleanupUploadsOnSuccess
          });
          return sendJson(res, 200, {
            conversationId: result.conversationId,
            ...buildChatCompletionResponse({
              id: completionId,
              model,
              content: result.finalText,
              created,
              attachments: result.attachments,
              attachmentStatus: result.attachmentStatus,
              attachmentError: result.attachmentError
            })
          });
        }

        const streamAvailability = getExtensionAvailabilityError();
        if (streamAvailability) {
          if (isExtensionTransportOpen() && streamAvailability.code === 'EXTENSION_STALE') {
            closeStaleExtension(streamAvailability.message);
          }
          return sendJson(res, 503, {
            error: {
              message: streamAvailability.message,
              type: 'service_unavailable_error',
              code:
                streamAvailability.code === 'EXTENSION_STALE'
                  ? 'extension_stale'
                  : 'extension_disconnected'
            }
          });
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive'
        });

        const writeSse = (payload) => {
          if (!res.writableEnded) {
            res.write(`data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`);
          }
        };

        writeSse(
          buildChatCompletionChunk({
            id: completionId,
            model,
            delta: { role: 'assistant' },
            created
          })
        );

        let sentText = '';
        let clientClosed = false;
        let boundReqId = null;

        res.on?.('close', () => {
          if (!res.writableEnded) {
            clientClosed = true;
            if (boundReqId) {
              cancelRequestById(boundReqId);
            }
          }
        });

        const promise = enqueueGeminiRequest({
          prompt,
          route,
          timeoutMs,
          failIfBusy,
          fileIds,
          uploadFiles,
          cleanupUploadsOnSuccess,
          onQueued: (id) => { boundReqId = id; },
          onChunk: (fullChunkText) => {
            if (clientClosed) return;
            const deltaText = computeIncrementalDelta(sentText, fullChunkText);
            if (deltaText) {
              sentText = fullChunkText;
              writeSse(
                buildChatCompletionChunk({
                  id: completionId,
                  model,
                  delta: { content: deltaText },
                  created
                })
              );
            }
          }
        });

        try {
          const result = await promise;
          if (!clientClosed) {
            const tail = computeIncrementalDelta(sentText, result.finalText);
            if (tail) {
              writeSse(
                buildChatCompletionChunk({
                  id: completionId,
                  model,
                  delta: { content: tail },
                  created
                })
              );
            }
            const finalChunk = buildChatCompletionChunk({
              id: completionId,
              model,
              delta: {},
              finishReason: 'stop',
              created
            });
            if (Array.isArray(result.attachments) && result.attachments.length > 0) {
              finalChunk.attachments = result.attachments;
            }
            if (result.attachmentStatus) {
              finalChunk.attachmentStatus = result.attachmentStatus;
            }
            if (result.attachmentError) {
              finalChunk.attachmentError = result.attachmentError;
            }
            finalChunk.conversationId = result.conversationId;
            writeSse(finalChunk);
            writeSse('[DONE]');
            res.end();
          }
        } catch (err) {
          if (!clientClosed && !res.writableEnded) {
            writeSse({
              error: {
                message: err.message || String(err),
                type: 'server_error',
                code: err.code || 'internal_error',
                ...(err.diagnostics ? { diagnostics: err.diagnostics } : {})
              }
            });
            writeSse('[DONE]');
            res.end();
          }
        }
        return;
      } catch (err) {
        return sendJson(res, err.statusCode || 500, {
          error: {
            message: err.message || String(err),
            type: 'server_error',
            code: err.code || 'internal_error',
            ...(err.diagnostics ? { diagnostics: err.diagnostics } : {})
          }
        });
      }
    }

    return sendJson(res, 404, { error: { message: 'Not Found', type: 'invalid_request_error' } });
  }

  function attachExtensionSocket(ws) {
    if (extensionWs && extensionWs !== ws) {
      socketCloseReasons.set(extensionWs, {
        code: 'EXTENSION_DISCONNECTED',
        message: 'replaced by newer extension connection'
      });
      extensionWs.close(1000, 'replaced by newer extension connection');
    }
    routingReady = false;
    supportsModelSwitch = false;
    supportsFileUpload = false;
    extensionWs = ws;
    extensionStale = false;
    extensionLastError = null;
    extensionLastSeenAt = Date.now();
    extensionLastPongAt = null;
    extensionQueueState = { activeTaskId: null, queueLength: 0 };

    // SimpleWebSocket emits close after error. Keep the daemon alive on reset.
    ws.on('error', () => {});
    if (typeof ws.on === 'function') {
      ws.on('pong', () => {
        if (extensionWs === ws) touchExtension(Date.now(), true);
      });
    }
    ws.on('message', (text) => {
      if (extensionWs !== ws) return;
      touchExtension();
      handleExtensionMessage(text);
    });
    ws.on('close', (closeCode, reasonText) => {
      handleExtensionSocketClose(ws, closeCode, reasonText);
    });
  }

  const server = http.createServer((req, res) => {
    void handleHttpRequest(req, res);
  });
  // Ensure Node's default 300s requestTimeout never silently cuts off video/thinking requests.
  server.requestTimeout = MAX_TIMEOUT_MS + 60_000;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  server.on('upgrade', (req, socket, head) => {
    const urlObj = new URL(req.url || '/', `http://${authConfig.host}`);
    if (urlObj.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const protocols = (req.headers['sec-websocket-protocol'] || '').split(',').map(s => s.trim());
    const bridgeProtocol = protocols.includes('gemini-bridge');
    const authenticated = bridgeProtocol && safeTokenEquals(
      protocols.find(p => p.startsWith('auth.')), 'auth.' + Buffer.from(authConfig.token).toString('hex')
    );
    if (!authenticated && !isAuthorized(req, urlObj)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const ws = upgradeToWebSocket(req, socket, head, bridgeProtocol ? 'gemini-bridge' : null);
    if (!ws) return;
    attachExtensionSocket(ws);
  });

  const heartbeat = setInterval(() => {
    if (!extensionWs || !extensionWs.isOpen) return;
    const now = Date.now();
    if (!isExtensionHealthy(now)) {
      closeStaleExtension('Chrome 扩展心跳超时，连接已过期');
      return;
    }
    extensionWs.ping(String(now));
    extensionWs.sendJson({ type: 'PING', ts: now });
  }, heartbeatIntervalMs);
  heartbeat.unref?.();

  const uploadSweepIntervalMs = Math.min(uploadStore.ttlMs, 5 * 60_000);
  const uploadSweepTimer = setInterval(() => {
    try {
      uploadStore.sweepExpired();
    } catch {
      // Best-effort sweep
    }
  }, uploadSweepIntervalMs);
  uploadSweepTimer.unref?.();

  function getActualPort() {
    const addr = server.address();
    return typeof addr === 'object' && addr ? addr.port : authConfig.port;
  }

  return {
    authConfig,
    attachmentStore,
    uploadStore,
    server,
    handleHttpRequest,
    attachExtensionSocket,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(authConfig.port, DEFAULT_HOST, () => {
          server.removeListener('error', reject);
          resolve({
            host: DEFAULT_HOST,
            port: getActualPort(),
            token: authConfig.token,
            authFilePath: authConfig.authFilePath
          });
        });
      });
    },
    stop() {
      clearInterval(heartbeat);
      clearInterval(uploadSweepTimer);
      clearCooldownTimer();
      if (uploadStore.ephemeralDir) {
        try {
          rmSync(uploadStore.rootDir, { recursive: true, force: true });
        } catch {
          // ignore temp cleanup errors
        }
      }
      if (extensionWs) {
        socketCloseReasons.set(extensionWs, {
          code: 'SHUTDOWN',
          message: 'Daemon shutting down'
        });
        extensionWs.close(1001, 'server shutting down');
        extensionWs = null;
      }
      if (activeRequest) {
        finishActiveRequest({
          ok: false,
          error: Object.assign(new Error('Daemon shutting down'), { statusCode: 503, code: 'SHUTDOWN' })
        });
      }
      return new Promise((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
    }
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const daemon = createBridgeDaemon();
  daemon
    .start()
    .then((info) => {
      console.error(`[GeminiWebBridge] Local daemon listening on http://${info.host}:${info.port}`);
      console.error(`[GeminiWebBridge] Extension WS URL : ws://${info.host}:${info.port}/ws`);
      console.error(`[GeminiWebBridge] OpenAI Base URL  : http://${info.host}:${info.port}/v1`);
      console.error(`[GeminiWebBridge] Auth config file : ${info.authFilePath}`);
      console.error(`[GeminiWebBridge] Attachments dir  : ${daemon.attachmentStore.rootDir}`);
    })
    .catch((err) => {
      console.error('[GeminiWebBridge] Failed to start daemon:', err.message);
      process.exit(1);
    });

  const shutdown = () => {
    void daemon.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
