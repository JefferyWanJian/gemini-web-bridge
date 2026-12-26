import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { AttachmentStore, buildContentDisposition } from './attachment-store.mjs';
import { DEFAULT_HOST, ensureAuthConfig } from './auth.mjs';
import {
  DEFAULT_NEW_CHAT_TASK_MODEL,
  persistPublicBaseUrlFromEnv,
  resolveAutoClearOrphanDraft,
  resolveDefaultNewChatSettings,
  resolvePublicBaseUrl
} from './bridge-config.mjs';
import { createCircuitBreaker } from './circuit-breaker.mjs';
import {
  createEventBus,
  DEFAULT_MAX_RETURN_EVENTS,
  MAX_RETURN_EVENTS,
  MAX_WAIT_SECONDS,
  sanitizeAttachmentMetadata,
  sanitizeConversationId,
  sanitizeDelivery,
  sanitizeRouteScope,
  sanitizeSafeText,
  sanitizeShortLabel
} from './event-bus.mjs';
import {
  createJobStore,
  DEFAULT_LIST_JOBS_LIMIT,
  MAX_LIST_JOBS_LIMIT
} from './job-store.mjs';
import { createJobResultStore, JOB_ID_RE } from './job-result-store.mjs';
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
const DEFAULT_WAIT_TIMEOUT_SECONDS = 25;
const DEFAULT_ATTENTION_CHECK_DEBOUNCE_MS = 15_000;
const DEFAULT_EXTENSION_DISCONNECT_GRACE_MS = 3_000;
const LATE_RESULT_TTL_MS = 30 * 60_000;
const LATE_RESULT_MAX_ENTRIES = 100;
const LATE_RESULT_ELIGIBLE_CODES = new Set([
  'TIMEOUT',
  'EXTENSION_NO_ACK',
  'CONVERSATION_SWITCH_TIMEOUT',
  'CANCELLED',
  'EXTENSION_DISCONNECTED',
  'EXTENSION_STALE'
]);
const GEMINI_ATTENTION_CODES = new Set([
  'AUTH_REQUIRED',
  'GEMINI_BLOCKED',
  'GEMINI_RATE_LIMITED'
]);
// Conservative allowlist of error codes proven to abort BEFORE Gemini Web submit.
// Ambiguous/post-submit codes (e.g. TIMEOUT, EXTENSION_NO_ACK, PAGE_UNRESPONSIVE,
// GEMINI_RATE_LIMITED, POST_SUBMIT_VERIFY_FAILED) intentionally resolve to "unknown".
const PRE_SUBMIT_ERROR_CODES = new Set([
  'INVALID_PROMPT',
  'INVALID_JSON',
  'INVALID_IDEMPOTENCY_KEY',
  'INVALID_ACCOUNT',
  'INVALID_CONVERSATION',
  'INVALID_TASK_NAME',
  'INVALID_NEW_CHAT_MODE',
  'INVALID_UPLOAD_FILE',
  'SECRET_DETECTED',
  'CIRCUIT_OPEN',
  'BRIDGE_BUSY',
  'CONVERSATION_ACCOUNT_MISMATCH',
  'CONVERSATION_ROUTE_CONFLICT',
  'CONVERSATION_UNMAPPED',
  'CONVERSATION_PENDING',
  'CONVERSATION_CONFIG_ERROR',
  'CONVERSATION_PROTOCOL_REQUIRED',
  'TASK_MODE_REQUIRES_NEW_CHAT',
  'NEW_CHAT_TASK_MODE_UNSUPPORTED',
  'NEW_CHAT_MODE_UNSUPPORTED',
  'NEW_CHAT_MODE_SWITCH_FAILED',
  'MODEL_REQUIRES_CONVERSATION',
  'MODEL_SWITCH_UNSUPPORTED',
  'MODEL_SWITCH_FAILED',
  'UPLOAD_NOT_FOUND',
  'UPLOAD_EXPIRED',
  'UPLOAD_LIMIT_EXCEEDED',
  'UPLOAD_NOT_SUPPORTED',
  'UPLOAD_FAILED',
  'UPLOAD_TIMEOUT',
  'AUTH_REQUIRED',
  'GEMINI_BLOCKED',
  'DRAFT_PRESENT',
  'PAGE_BUSY',
  'INPUT_NOT_READY',
  'TAB_SLEEPING',
  'CONVERSATION_HISTORY_MISSING',
  'CONVERSATION_MISMATCH',
  'CONVERSATION_NOT_FOUND',
  'CONVERSATION_NAVIGATION_FAILED',
  'CONVERSATION_SWITCH_TIMEOUT',
  'INJECT_VERIFY_FAILED'
]);

const VALID_DELIVERY_PHASES = new Set(['pre_submit', 'submit_intent', 'post_submit', 'indeterminate']);

function sanitizeDeliveryPhase(value) {
  return typeof value === 'string' && VALID_DELIVERY_PHASES.has(value) ? value : null;
}

function routeScopeKey(binding) {
  const acct =
    Number.isInteger(binding?.accountIndex) && binding.accountIndex >= 0
      ? binding.accountIndex
      : Number.isInteger(binding?.account) && binding.account >= 0
        ? binding.account
        : 0;
  const id =
    typeof binding?.id === 'string' && CONVERSATION_ID_RE.test(binding.id) ? binding.id : 'new';
  return `${acct}:${id}`;
}

function resolveFailureDelivery(code, { dispatched = false, explicit = null, phase = null } = {}) {
  const cleanExplicit = sanitizeDelivery(explicit);
  if (cleanExplicit) return cleanExplicit;
  if (!dispatched) return 'not_sent';
  const cleanPhase = sanitizeDeliveryPhase(phase);
  if (
    cleanPhase === 'submit_intent' ||
    cleanPhase === 'post_submit' ||
    cleanPhase === 'indeterminate'
  ) {
    return 'unknown';
  }
  if (code === 'DRAFT_PRESENT') {
    return 'not_sent';
  }
  if (typeof code === 'string' && PRE_SUBMIT_ERROR_CODES.has(code)) {
    return 'not_sent';
  }
  return 'unknown';
}

function isDefaultConversationRoute(route) {
  return Boolean(route && !route.id && !route.fresh && (!route.name || route.name === 'Muse 通用'));
}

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
  INVALID_NEW_CHAT_MODE: 400,
  TASK_MODE_REQUIRES_NEW_CHAT: 422,
  NEW_CHAT_TASK_MODE_UNSUPPORTED: 503,
  NEW_CHAT_MODE_UNSUPPORTED: 422,
  NEW_CHAT_MODE_SWITCH_FAILED: 502,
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
  DAEMON_RESTARTED: 503,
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
  'draftReappeared',
  'draftLength',
  'draftHash',
  'hashPrefix',
  'lineCount',
  'scope',
  'deliveryPhase',
  'repairAttempts',
  'repairOutcome',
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
  'targetModel',
  'parsedPrimary',
  'parsedThinkingLevel',
  'hasPickerPrimarySpan',
  'hasPickerSecondarySpan',
  'rawPrimary',
  'modelAriaLabel',
  'menuItemChecked',
  'confirmElapsedMs',
  'menuFound',
  'menuAlreadyOpen',
  'triggerRevealed',
  'triggerAriaExpanded',
  'triggerHasControls',
  'visibleMenuCount',
  'hoverSent',
  'clickFallbackSent',
  'recoveryHoverSent',
  'recoveryClickSent',
  'triggerClickCount',
  'triggerTag',
  'triggerMatchSource',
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
  'phase',
  'mediaMatchSource',
  'fileCount',
  'readyCount',
  'cleanupOk'
]);

const VALID_COMPLETION_PHASES = new Set(['streaming', 'extracting']);
const VALID_VIDEO_STATES = new Set(['none', 'generating', 'ready_pending', 'ready']);
const VALID_MEDIA_MATCH_SOURCES = new Set([
  'prompt_intent',
  'placeholder_text',
  'dom_node',
  'video_state',
  'none'
]);
const AUTH_FAIL_LOG_WINDOW_MS = 15_000;

const VALID_TRIGGER_MATCH_SOURCES = new Set(['byValue', 'byLabel']);

function sanitizeExtensionRevision(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return /^(?:[a-f0-9]{7,40}|dev)$/i.test(trimmed) ? trimmed.toLowerCase() : null;
}

function sanitizeCompletionGate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const gate = {};
  if (typeof raw.phase === 'string' && VALID_COMPLETION_PHASES.has(raw.phase)) {
    gate.phase = raw.phase;
  }
  if (typeof raw.stopVisible === 'boolean') {
    gate.stopVisible = raw.stopVisible;
  }
  if (typeof raw.actionBarPresent === 'boolean') {
    gate.actionBarPresent = raw.actionBarPresent;
  }
  if (typeof raw.videoState === 'string' && VALID_VIDEO_STATES.has(raw.videoState)) {
    gate.videoState = raw.videoState;
  }
  if (
    typeof raw.lastTextLength === 'number' &&
    Number.isFinite(raw.lastTextLength) &&
    raw.lastTextLength >= 0
  ) {
    gate.lastTextLength = Math.floor(raw.lastTextLength);
  }
  if (
    typeof raw.mediaMatchSource === 'string' &&
    VALID_MEDIA_MATCH_SOURCES.has(raw.mediaMatchSource)
  ) {
    gate.mediaMatchSource = raw.mediaMatchSource;
  }
  return Object.keys(gate).length > 0 ? gate : null;
}

function detectAuthSource(req, urlObj, { includeWsProtocol = false } = {}) {
  const sources = [];
  const hasAuthHeader =
    typeof req?.headers?.authorization === 'string' && req.headers.authorization.trim().length > 0;
  if (hasAuthHeader) {
    sources.push('bearer');
  }
  if (urlObj?.searchParams?.has('token')) {
    sources.push('query');
  }
  if (includeWsProtocol) {
    const protoHeader = req?.headers?.['sec-websocket-protocol'];
    if (typeof protoHeader === 'string') {
      const hasWsAuth = protoHeader
        .split(',')
        .map((s) => s.trim())
        .some((p) => p.startsWith('auth.'));
      if (hasWsAuth) {
        sources.push('ws_protocol');
      }
    }
  }
  if (sources.length === 0) return 'none';
  if (sources.length > 1) return 'multiple';
  return sources[0];
}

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
      if (key === 'lastTextLength') {
        if (val >= 0) out[key] = Math.floor(val);
      } else {
        out[key] = val;
      }
    } else if (typeof val === 'string') {
      if (key === 'actualOrigin') {
        out[key] = sanitizeDiagnosticOrigin(val);
      } else if (key === 'actualPath') {
        out[key] = sanitizeDiagnosticPath(val);
      } else if (key === 'phase') {
        if (VALID_COMPLETION_PHASES.has(val)) out[key] = val;
      } else if (key === 'mediaMatchSource') {
        if (VALID_MEDIA_MATCH_SOURCES.has(val)) out[key] = val;
      } else if (key === 'videoState') {
        if (VALID_VIDEO_STATES.has(val)) out[key] = val;
      } else if (key === 'triggerMatchSource') {
        if (VALID_TRIGGER_MATCH_SOURCES.has(val)) out[key] = val;
      } else if (key === 'triggerTag') {
        if (/^[a-z][a-z0-9-]{0,31}$/i.test(val)) out[key] = val.toLowerCase();
      } else if (key === 'rawPrimary' || key === 'modelAriaLabel') {
        const scrubbed = val
          .replace(/(?:https?|blob|data):[^\s)]+/gi, '[redacted_url]')
          .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
          .replace(/\b(?:token|cookie|secret|api[_-]?key|password|auth)\s*[:=]\s*[^\s,;)]+/gi, '[redacted]')
          .split(/[?#]/, 1)[0]
          .replace(/\s+/g, ' ')
          .trim();
        out[key] = scrubbed.slice(0, 64);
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
  let supportsNewChatModelSwitch = false;
  let supportsNewChatTaskMode = false;
  let supportsFileUpload = false;
  let supportsOrphanDraftAutoClear = false;
  const syncUnknownScopes = new Set();
  const skipConfigFile = Boolean(options.ephemeral && !options.configDir && !options.configPath);
  const configResolveOptions = skipConfigFile ? { ...options, skipConfigFile: true } : options;
  const authConfig = ensureAuthConfig(options);
  const authTokenFingerprint = createHash('sha256')
    .update(String(authConfig.token || ''))
    .digest('hex')
    .slice(0, 8);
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
  const eventBus = createEventBus(options);
  const jobStore = createJobStore(options);
  const jobResultStore = createJobResultStore(options);
  const activeWaitControllers = new Set();
  const lateResultCandidates = new Map();
  const lateResultByTaskId = new Map();
  const lateResultTtlMs =
    typeof options.lateResultTtlMs === 'number' && options.lateResultTtlMs >= 0
      ? options.lateResultTtlMs
      : LATE_RESULT_TTL_MS;
  const nowMsFn = () => {
    if (typeof options.now === 'function') {
      const val = options.now();
      return val instanceof Date ? val.getTime() : Number(val);
    }
    return Date.now();
  };
  const circuitBreaker = createCircuitBreaker({
    maxJobsPerHour: options.maxJobsPerHour,
    maxJobsPerSourcePerHour: options.maxJobsPerSourcePerHour,
    windowMs: options.breakerWindowMs,
    now: nowMsFn
  });
  const attentionCheckDebounceMs =
    typeof options.attentionCheckDebounceMs === 'number' &&
    Number.isFinite(options.attentionCheckDebounceMs) &&
    options.attentionCheckDebounceMs >= 0
      ? options.attentionCheckDebounceMs
      : DEFAULT_ATTENTION_CHECK_DEBOUNCE_MS;
  const extensionDisconnectGraceMs =
    typeof options.extensionDisconnectGraceMs === 'number' &&
    Number.isFinite(options.extensionDisconnectGraceMs) &&
    options.extensionDisconnectGraceMs >= 0
      ? options.extensionDisconnectGraceMs
      : DEFAULT_EXTENSION_DISCONNECT_GRACE_MS;

  let stopping = false;
  let extensionUnhealthySinceMs = nowMsFn();
  let lastExtensionAttentionCheckAt = null;
  let extensionDisconnectGraceTimer = null;

  function clearExtensionDisconnectGraceTimer() {
    if (extensionDisconnectGraceTimer !== null) {
      clearTimeout(extensionDisconnectGraceTimer);
      extensionDisconnectGraceTimer = null;
    }
  }

  function emitAttentionSafe(params) {
    try {
      return eventBus.publishAttention(params);
    } catch {
      return null;
    }
  }

  function resolveAttentionSafe(params) {
    try {
      return eventBus.resolveAttention(params);
    } catch {
      return [];
    }
  }

  // Startup recovery: never auto-resubmit unfinished jobs to Gemini.
  for (const pending of jobStore.listUnfinished()) {
    const delivery = pending.status === 'started' ? 'unknown' : 'not_sent';
    const restartMsg = '守护进程已重启，未决任务已安全收敛且未自动重发，请人工核对网页后再决定';
    const evt = eventBus.publish({
      eventType: 'job.failed',
      jobId: pending.jobId,
      taskId: pending.taskId,
      conversationId: pending.conversationId,
      taskName: pending.taskName,
      channel: pending.channel,
      status: 'failed',
      delivery,
      errorCode: 'DAEMON_RESTARTED',
      errorMessage: restartMsg,
      terminal: true
    });
    jobStore.update(pending.jobId, {
      status: 'failed',
      delivery,
      errorCode: 'DAEMON_RESTARTED',
      errorMessage: restartMsg,
      terminalCursor: evt?.cursor ?? pending.terminalCursor ?? null
    });
  }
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
  const authFailLogState = new Map();
  function logAuthFailed(transport, req, urlObj, includeWsProtocol = false) {
    const safeTransport = transport === 'ws' ? 'ws' : 'http';
    const safePathname = sanitizeDiagnosticPath(urlObj?.pathname || '/') || '/';
    const authSource = detectAuthSource(req, urlObj, { includeWsProtocol });
    const key = `${safeTransport}|${safePathname}|${authSource}`;
    const now = Date.now();
    const prev = authFailLogState.get(key);
    if (prev && now - prev.lastLoggedAt < AUTH_FAIL_LOG_WINDOW_MS) {
      prev.suppressed += 1;
      return;
    }
    const suppressedCount = prev ? prev.suppressed : 0;
    authFailLogState.set(key, { lastLoggedAt: now, suppressed: 0 });
    if (authFailLogState.size > 256) {
      for (const [k, entry] of authFailLogState) {
        if (now - entry.lastLoggedAt >= AUTH_FAIL_LOG_WINDOW_MS) {
          authFailLogState.delete(k);
        }
        if (authFailLogState.size <= 128) break;
      }
    }
    const record = {
      ts: new Date(now).toISOString(),
      event: 'auth_failed',
      transport: safeTransport,
      method: typeof req?.method === 'string' ? req.method.slice(0, 16) : 'UNKNOWN',
      pathname: safePathname,
      authSource,
      suppressedCount
    };
    try {
      logger(`[GeminiWebBridge] auth_failed ${JSON.stringify(record)}`);
    } catch {
      // Logging failures must not break HTTP/WS error responses.
    }
  }
  const startedAt = Date.now();

  let extensionWs = null;
  let extensionVersion = null;
  let extensionRevision = null;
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

  function resolveAttachmentOutcome(metas, extensionAttachmentStatus, extensionAttachmentError, saveError) {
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
    return { attachmentStatus, attachmentError };
  }

  function deterministicLateJobId(requestId) {
    return `job_${createHash('sha256').update(String(requestId)).digest('hex').slice(0, 16)}`;
  }

  function pruneLateResultCandidates(nowMs = nowMsFn()) {
    for (const [reqId, candidate] of lateResultCandidates) {
      if (nowMs - candidate.createdAtMs > lateResultTtlMs || candidate.done) {
        if (candidate.taskId && lateResultByTaskId.get(candidate.taskId) === reqId) {
          lateResultByTaskId.delete(candidate.taskId);
        }
        lateResultCandidates.delete(reqId);
      }
    }
    if (lateResultCandidates.size > LATE_RESULT_MAX_ENTRIES) {
      const dropCount = lateResultCandidates.size - LATE_RESULT_MAX_ENTRIES;
      const keys = [...lateResultCandidates.keys()];
      for (let i = 0; i < dropCount; i += 1) {
        const reqId = keys[i];
        const candidate = lateResultCandidates.get(reqId);
        if (candidate?.taskId && lateResultByTaskId.get(candidate.taskId) === reqId) {
          lateResultByTaskId.delete(candidate.taskId);
        }
        lateResultCandidates.delete(reqId);
      }
    }
  }

  function registerLateTaskId(candidate, taskId) {
    if (!candidate || typeof taskId !== 'string' || !taskId) return;
    if (candidate.taskId && lateResultByTaskId.get(candidate.taskId) === candidate.requestId) {
      lateResultByTaskId.delete(candidate.taskId);
    }
    candidate.taskId = taskId;
    lateResultByTaskId.set(taskId, candidate.requestId);
  }

  function registerLateResultCandidate(entry, settledCode) {
    if (!entry || !entry.dispatchedAt || !LATE_RESULT_ELIGIBLE_CODES.has(settledCode)) return;
    pruneLateResultCandidates();
    const candidate = {
      requestId: entry.requestId,
      taskId: typeof entry.taskId === 'string' && entry.taskId ? entry.taskId : null,
      jobId: entry.jobId || deterministicLateJobId(entry.requestId),
      hasExistingJob: Boolean(entry.jobId),
      binding: entry.binding || null,
      route: entry.route || null,
      routeScope: sanitizeRouteScope(
        entry.routeScope ?? (entry.binding ? routeScopeKey(entry.binding) : null)
      ),
      channel: sanitizeShortLabel(entry.channel, 64),
      taskName: sanitizeShortLabel(entry.taskName ?? entry.route?.name, 128),
      conversationId: sanitizeConversationId(entry.binding?.id ?? entry.route?.id),
      fileIds: Array.isArray(entry.fileIds) ? entry.fileIds : [],
      cleanupUploadsOnSuccess: entry.cleanupUploadsOnSuccess !== false,
      settledCode,
      createdAtMs: nowMsFn(),
      settling: false,
      done: false
    };
    lateResultCandidates.set(candidate.requestId, candidate);
    if (candidate.taskId) {
      lateResultByTaskId.set(candidate.taskId, candidate.requestId);
    }
  }

  function findLateResultCandidate(msg) {
    if (!msg || typeof msg !== 'object') return null;
    pruneLateResultCandidates();
    if (typeof msg.requestId === 'string' && lateResultCandidates.has(msg.requestId)) {
      return lateResultCandidates.get(msg.requestId);
    }
    if (typeof msg.taskId === 'string' && lateResultByTaskId.has(msg.taskId)) {
      const reqId = lateResultByTaskId.get(msg.taskId);
      return lateResultCandidates.get(reqId) || null;
    }
    return null;
  }

  function removeLateResultCandidate(candidate) {
    if (!candidate) return;
    candidate.done = true;
    if (candidate.taskId && lateResultByTaskId.get(candidate.taskId) === candidate.requestId) {
      lateResultByTaskId.delete(candidate.taskId);
    }
    lateResultCandidates.delete(candidate.requestId);
  }

  function saveJobResult(job, finalText) {
    try {
      jobResultStore.save(job, finalText);
    } catch {
      // Result storage is independent of terminal event and job settlement.
      try {
        logger(`[GeminiWebBridge] job_result_persist_failed jobId=${job?.jobId}`);
      } catch {
        // Logging failures must not break settlement either.
      }
    }
  }

  function publishAndUpdateJobTerminal(entry, outcome) {
    if (!entry?.jobId) return;
    const taskId =
      typeof outcome.taskId === 'string'
        ? outcome.taskId
        : typeof entry.taskId === 'string'
          ? entry.taskId
          : null;
    const taskName = sanitizeShortLabel(entry.taskName ?? entry.route?.name, 128);
    const channel = sanitizeShortLabel(entry.channel, 64);

    if (outcome.ok) {
      const conversationId = sanitizeConversationId(outcome.conversationId ?? entry.binding?.id ?? entry.route?.id);
      const attachmentMetas = sanitizeAttachmentMetadata(outcome.attachments);
      const finalText = typeof outcome.finalText === 'string' ? outcome.finalText : '';
      const attachmentStatus = outcome.attachmentStatus || null;
      const attachmentError = sanitizeSafeText(outcome.attachmentError) || null;
      const evt = eventBus.publish({
        eventType: 'job.done',
        jobId: entry.jobId,
        taskId,
        conversationId,
        taskName,
        channel,
        status: 'done',
        delivery: 'sent',
        errorCode: null,
        errorMessage: null,
        textPreview: finalText,
        attachments: attachmentMetas,
        attachmentStatus,
        attachmentError,
        terminal: true
      });
      const job = jobStore.update(entry.jobId, {
        status: 'done',
        delivery: 'sent',
        taskId,
        conversationId,
        replyPreview: finalText,
        attachments: attachmentMetas,
        attachmentStatus,
        attachmentError,
        errorCode: null,
        errorMessage: null,
        terminalCursor: evt?.cursor ?? null
      });
      saveJobResult(job, finalText);
      return;
    }

    const err = outcome.error;
    const code = typeof err?.code === 'string' && err.code ? err.code : 'INTERNAL_ERROR';
    const delivery = resolveFailureDelivery(code, {
      dispatched: Boolean(entry.dispatchedAt),
      explicit: err?.delivery ?? null,
      phase: err?.phase ?? null
    });
    if (err && typeof err === 'object' && !err.delivery) {
      err.delivery = delivery;
    }
    const isTimeout =
      code === 'TIMEOUT' ||
      code === 'EXTENSION_NO_ACK' ||
      code === 'CONVERSATION_SWITCH_TIMEOUT';
    const terminalStatus = isTimeout ? 'timed_out' : 'failed';
    const conversationId = sanitizeConversationId(entry.binding?.id ?? entry.route?.id);
    const routeScope = sanitizeRouteScope(entry.routeScope ?? (entry.binding ? routeScopeKey(entry.binding) : null));
    const errorMessage = sanitizeSafeText(err?.message || code);
    const evt = eventBus.publish({
      eventType: `job.${terminalStatus}`,
      jobId: entry.jobId,
      taskId,
      conversationId,
      taskName,
      channel,
      status: terminalStatus,
      delivery,
      errorCode: code,
      errorMessage,
      terminal: true
    });
    jobStore.update(entry.jobId, {
      status: terminalStatus,
      delivery,
      taskId,
      conversationId,
      ...(routeScope ? { routeScope } : {}),
      errorCode: code,
      errorMessage,
      terminalCursor: evt?.cursor ?? null
    });
  }

  function failQueuedEntry(item, err) {
    if (err && typeof err === 'object' && !err.delivery) {
      err.delivery = 'not_sent';
    }
    if (item?.jobId) {
      try {
        publishAndUpdateJobTerminal(item, { ok: false, error: err });
      } catch {
        // Keep queue cleanup resilient.
      }
    }
    item.reject(err);
  }

  function handleLateTaskDone(candidate, msg) {
    candidate.settling = true;
    if (typeof msg.taskId === 'string' && msg.taskId && !candidate.taskId) {
      registerLateTaskId(candidate, msg.taskId);
    }
    const rawConversationId = sanitizeConversationId(msg.conversationId);
    if (rawConversationId) {
      candidate.conversationId = rawConversationId;
      if (candidate.binding) {
        try {
          conversations.observe(candidate.binding, rawConversationId);
        } catch {
          // Never discard a late generated result because of a binding mismatch.
        }
      }
    }
    const finalText = typeof msg.finalText === 'string' ? msg.finalText : '';
    const taskId = typeof msg.taskId === 'string' && msg.taskId ? msg.taskId : candidate.taskId;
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
        if (candidate.done) return;
        if (candidate.fileIds?.length > 0 && candidate.cleanupUploadsOnSuccess !== false) {
          try {
            uploadStore.removeMany(candidate.fileIds);
          } catch {
            // Best-effort cleanup
          }
        }
        const { attachmentStatus, attachmentError } = resolveAttachmentOutcome(
          metas,
          extensionAttachmentStatus,
          extensionAttachmentError,
          saveError
        );
        const safeAttachmentError = sanitizeSafeText(attachmentError) || null;
        const attachmentMetas = sanitizeAttachmentMetadata(metas);
        const resolvedConversationId = sanitizeConversationId(
          msg.conversationId ?? candidate.conversationId ?? candidate.binding?.id
        );
        try {
          // Terminal-first durability: persist event BEFORE updating job store.
          const evt = eventBus.publish({
            eventType: 'job.done',
            jobId: candidate.jobId,
            taskId: taskId || null,
            conversationId: resolvedConversationId,
            taskName: candidate.taskName,
            channel: candidate.channel,
            status: 'done',
            delivery: 'sent',
            errorCode: null,
            errorMessage: null,
            textPreview: finalText,
            attachments: attachmentMetas,
            attachmentStatus: attachmentStatus || null,
            attachmentError: safeAttachmentError,
            lateResult: true,
            terminal: true
          });
          const existing = jobStore.getByJobId(candidate.jobId);
          const nowIso = new Date(nowMsFn()).toISOString();
          const job = jobStore.upsert({
            ...(existing || {
              jobId: candidate.jobId,
              requestId: candidate.requestId,
              channel: candidate.channel,
              taskName: candidate.taskName,
              createdAt: new Date(candidate.createdAtMs).toISOString(),
              idempotencyKey: null,
              cursor: evt?.cursor ?? null
            }),
            requestId: candidate.requestId,
            taskId: taskId || existing?.taskId || null,
            conversationId: resolvedConversationId || existing?.conversationId || null,
            status: 'done',
            delivery: 'sent',
            errorCode: null,
            errorMessage: null,
            replyPreview: finalText,
            attachments: attachmentMetas,
            attachmentStatus: attachmentStatus || null,
            attachmentError: safeAttachmentError,
            lateResult: true,
            terminalCursor: evt?.cursor ?? existing?.terminalCursor ?? null,
            updatedAt: nowIso
          });
          saveJobResult(job, finalText);
          removeLateResultCandidate(candidate);
          resolveAttentionSafe({
            source: 'gemini',
            severity: 'info',
            scope: candidate.routeScope ?? (candidate.binding ? routeScopeKey(candidate.binding) : null),
            jobId: candidate.jobId,
            channel: candidate.channel,
            taskName: candidate.taskName
          });
          try {
            logger(
              `[GeminiWebBridge] late_result_captured ${JSON.stringify({
                ts: nowIso,
                event: 'late_result_captured',
                jobId: candidate.jobId,
                requestId: candidate.requestId,
                taskId: taskId || null,
                conversationId: resolvedConversationId,
                attachmentCount: attachmentMetas.length,
                lateResult: true
              })}`
            );
          } catch {
            // ignore logging failures
          }
        } catch (err) {
          candidate.settling = false;
          try {
            logger(
              `[GeminiWebBridge] late_result_persist_failed ${JSON.stringify({
                jobId: candidate.jobId,
                requestId: candidate.requestId,
                error: err instanceof Error ? err.message : String(err)
              })}`
            );
          } catch {
            // ignore logging failures
          }
        }
      });
  }

  function handleLateTaskError(candidate, msg) {
    const code = typeof msg.code === 'string' && msg.code ? msg.code : 'INTERNAL_ERROR';
    // Ignore late CANCELLED ack triggered by our own timeout cancel.
    if (code === 'CANCELLED') return;
    if (typeof msg.taskId === 'string' && msg.taskId && !candidate.taskId) {
      registerLateTaskId(candidate, msg.taskId);
    }
    const taskId = typeof msg.taskId === 'string' && msg.taskId ? msg.taskId : candidate.taskId;
    const errorMessage = sanitizeSafeText(msg.message || code);
    const phase = sanitizeDeliveryPhase(msg.phase);
    const delivery = resolveFailureDelivery(code, { dispatched: true, phase });
    const nowIso = new Date(nowMsFn()).toISOString();
    try {
      const evt = eventBus.publish({
        eventType: 'job.failed',
        jobId: candidate.jobId,
        taskId: taskId || null,
        conversationId: candidate.conversationId,
        taskName: candidate.taskName,
        channel: candidate.channel,
        status: 'failed',
        delivery,
        errorCode: code,
        errorMessage,
        lateResult: true,
        terminal: true
      });
      const existing = jobStore.getByJobId(candidate.jobId);
      jobStore.upsert({
        ...(existing || {
          jobId: candidate.jobId,
          requestId: candidate.requestId,
          channel: candidate.channel,
          taskName: candidate.taskName,
          createdAt: new Date(candidate.createdAtMs).toISOString(),
          idempotencyKey: null,
          cursor: evt?.cursor ?? null
        }),
        requestId: candidate.requestId,
        taskId: taskId || existing?.taskId || null,
        conversationId: candidate.conversationId || existing?.conversationId || null,
        ...(candidate.routeScope ? { routeScope: candidate.routeScope } : {}),
        status: 'failed',
        delivery,
        errorCode: code,
        errorMessage,
        lateResult: true,
        terminalCursor: evt?.cursor ?? existing?.terminalCursor ?? null,
        updatedAt: nowIso
      });
      removeLateResultCandidate(candidate);
      if (GEMINI_ATTENTION_CODES.has(code)) {
        emitAttentionSafe({
          reasonCode: code,
          severity: code === 'GEMINI_RATE_LIMITED' ? 'warning' : 'error',
          source: 'gemini',
          jobId: candidate.jobId,
          channel: candidate.channel,
          taskName: candidate.taskName
        });
      } else if (code === 'DRAFT_PRESENT') {
        emitAttentionSafe({
          reasonCode: 'DRAFT_PRESENT',
          severity: 'warning',
          source: 'gemini',
          scope: candidate.routeScope ?? (candidate.binding ? routeScopeKey(candidate.binding) : null),
          jobId: candidate.jobId,
          channel: candidate.channel,
          taskName: candidate.taskName
        });
      }
    } catch {
      // Leave candidate un-finalized if persistence fails.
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
      if (current.jobId) {
        publishAndUpdateJobTerminal(current, outcome);
      }
      resolveAttentionSafe({
        source: 'gemini',
        severity: 'info',
        scope: current.routeScope ?? (current.binding ? routeScopeKey(current.binding) : null),
        jobId: current.jobId ?? null,
        channel: sanitizeShortLabel(current.channel, 64),
        taskName: sanitizeShortLabel(current.taskName ?? current.route?.name, 128)
      });
      if (isDefaultConversationRoute(current.route)) {
        resolveAttentionSafe({
          source: 'conversation',
          reasonCode: 'CONVERSATION_PENDING',
          severity: 'info',
          jobId: current.jobId ?? null,
          channel: sanitizeShortLabel(current.channel, 64),
          taskName: sanitizeShortLabel(current.taskName ?? current.route?.name, 128)
        });
      }
      current.resolve(outcome);
    } else {
      const err = outcome.error;
      const code = typeof err?.code === 'string' && err.code ? err.code : 'INTERNAL_ERROR';
      const delivery = resolveFailureDelivery(code, {
        dispatched: Boolean(current.dispatchedAt),
        explicit: err?.delivery ?? null,
        phase: err?.phase ?? null
      });
      if (err && typeof err === 'object' && !err.delivery) {
        err.delivery = delivery;
      }
      const routeScope = sanitizeRouteScope(
        current.routeScope ?? (current.binding ? routeScopeKey(current.binding) : null)
      );
      if (delivery === 'unknown' && !current.jobId && routeScope) {
        syncUnknownScopes.add(routeScope);
      }
      const httpStatus = Number.isInteger(err?.statusCode) ? err.statusCode : mapTaskErrorStatus(code);
      const diagnostics = sanitizeDiagnosticsForLog(err?.diagnostics);
      const phase = sanitizeDeliveryPhase(err?.phase);
      const record = {
        ts: new Date().toISOString(),
        event: 'request_failed',
        requestId: current.requestId,
        taskId: typeof current.taskId === 'string' ? current.taskId : null,
        route: sanitizeRouteForLog(current),
        code,
        delivery,
        ...(phase ? { phase } : {}),
        httpStatus,
        ...(diagnostics ? { diagnostics } : {})
      };
      try {
        logger(`[GeminiWebBridge] request_failed ${JSON.stringify(record)}`);
      } catch {
        // Logging failures must not break request settlement.
      }
      if (current.jobId) {
        publishAndUpdateJobTerminal(current, outcome);
      }
      if (GEMINI_ATTENTION_CODES.has(code)) {
        emitAttentionSafe({
          reasonCode: code,
          severity: code === 'GEMINI_RATE_LIMITED' ? 'warning' : 'error',
          source: 'gemini',
          jobId: current.jobId ?? null,
          channel: sanitizeShortLabel(current.channel, 64),
          taskName: sanitizeShortLabel(current.taskName ?? current.route?.name, 128)
        });
      } else if (code === 'DRAFT_PRESENT') {
        emitAttentionSafe({
          reasonCode: 'DRAFT_PRESENT',
          severity: 'warning',
          source: 'gemini',
          scope: routeScope,
          jobId: current.jobId ?? null,
          channel: sanitizeShortLabel(current.channel, 64),
          taskName: sanitizeShortLabel(current.taskName ?? current.route?.name, 128)
        });
      } else if (code === 'CONVERSATION_PENDING') {
        emitAttentionSafe({
          reasonCode: 'CONVERSATION_PENDING',
          severity: 'warning',
          source: 'conversation',
          jobId: current.jobId ?? null,
          channel: sanitizeShortLabel(current.channel, 64),
          taskName: sanitizeShortLabel(current.taskName ?? current.route?.name, 128)
        });
      }
      registerLateResultCandidate(current, code);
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

  function handleExtensionAttentionCheck({ reasonOverride = null, bypassDebounce = false } = {}) {
    if (stopping) return;
    const now = nowMsFn();
    const availability = getExtensionAvailabilityError(Date.now());
    if (!availability) {
      clearExtensionDisconnectGraceTimer();
      extensionUnhealthySinceMs = null;
      resolveAttentionSafe({ source: 'extension', severity: 'info' });
      return;
    }
    if (extensionUnhealthySinceMs === null) {
      extensionUnhealthySinceMs = now;
    }
    if (!bypassDebounce && extensionDisconnectGraceTimer !== null) {
      return;
    }
    if (!bypassDebounce && now - extensionUnhealthySinceMs < extensionDisconnectGraceMs) {
      return;
    }
    if (
      !bypassDebounce &&
      lastExtensionAttentionCheckAt !== null &&
      now - lastExtensionAttentionCheckAt < attentionCheckDebounceMs
    ) {
      return;
    }
    lastExtensionAttentionCheckAt = now;
    const reasonCode =
      reasonOverride === 'EXTENSION_STALE' || reasonOverride === 'EXTENSION_DISCONNECTED'
        ? reasonOverride
        : availability.code;
    emitAttentionSafe({
      reasonCode,
      severity: 'warning',
      source: 'extension'
    });
  }

  function handleExtensionSocketClose(ws, closeCode, reasonText) {
    if (extensionWs !== ws) return;
    const override = socketCloseReasons.get(ws);
    socketCloseReasons.delete(ws);
    extensionWs = null;
    extensionStale = false;
    extensionRevision = null;
    supportsNewChatTaskMode = false;
    supportsOrphanDraftAutoClear = false;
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
    if (!stopping && info.code !== 'SHUTDOWN' && !info.replaced) {
      extensionUnhealthySinceMs = nowMsFn();
      clearExtensionDisconnectGraceTimer();
      if (extensionDisconnectGraceMs === 0) {
        handleExtensionAttentionCheck({ reasonOverride: info.code, bypassDebounce: true });
      } else {
        extensionDisconnectGraceTimer = setTimeout(() => {
          extensionDisconnectGraceTimer = null;
          handleExtensionAttentionCheck({ reasonOverride: info.code, bypassDebounce: true });
        }, extensionDisconnectGraceMs);
        extensionDisconnectGraceTimer.unref?.();
      }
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
        failQueuedEntry(
          item,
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

  function hasUnresolvedUnknownForScope(scope) {
    if (!scope) return true;
    if (syncUnknownScopes.has(scope)) return true;
    try {
      const recent = jobStore.listRecent(MAX_LIST_JOBS_LIMIT);
      for (const job of recent) {
        if (job.delivery !== 'unknown') continue;
        const jobScope =
          sanitizeRouteScope(job.routeScope) ??
          (job.conversationId ? `0:${job.conversationId}` : '0:new');
        if (jobScope === scope) return true;
      }
    } catch {
      // Fail closed if job store cannot be inspected.
      return true;
    }
    return false;
  }

  function resolveEffectiveNewChatMode(route, defaults = null) {
    if (route?.fresh !== true) return 'chat';
    if (route.newChatMode === 'chat' || route.newChatMode === 'task') return route.newChatMode;
    const resolved = defaults ?? resolveDefaultNewChatSettings(configResolveOptions);
    return resolved.mode === 'task' ? 'task' : 'chat';
  }

  function assertNewChatTaskModeSupported(route) {
    const effectiveMode = resolveEffectiveNewChatMode(route);
    if (effectiveMode === 'task' && !supportsNewChatTaskMode) {
      throw Object.assign(
        new Error('Connected Chrome extension does not declare fixedNewChatTaskMode: true'),
        { code: 'NEW_CHAT_TASK_MODE_UNSUPPORTED', statusCode: 503 }
      );
    }
    return effectiveMode;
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
      if (next.route.fresh && (next.route.switchModel || next.route.thinkingLevel) && !supportsNewChatModelSwitch) {
        throw Object.assign(new Error('Upgrade extension for new_chat model and thinking_level switching'), {
          code: 'MODEL_SWITCH_UNSUPPORTED', statusCode: 422
        });
      }
      if (next.route.thinkingLevel && !supportsNewChatModelSwitch) {
        throw Object.assign(new Error('Upgrade extension for thinking_level switching'), {
          code: 'MODEL_SWITCH_UNSUPPORTED', statusCode: 422
        });
      }
      if (next.route.switchModel && !supportsModelSwitch) {
        throw Object.assign(new Error('Upgrade extension for model switching'), {
          code: 'MODEL_SWITCH_UNSUPPORTED', statusCode: 422
        });
      }
      assertNewChatTaskModeSupported(next.route);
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
    const defaults = next.route.fresh === true ? resolveDefaultNewChatSettings(configResolveOptions) : null;
    const effectiveNewChatMode = resolveEffectiveNewChatMode(next.route, defaults);
    const callerThinkingExplicit = next.route.thinkingLevel !== undefined;
    let effectiveSwitchModel = next.route.switchModel;
    let effectiveThinkingLevel = next.route.thinkingLevel;
    if (next.route.fresh === true && !next.modelExplicit && defaults) {
      const defaultModel =
        effectiveSwitchModel === undefined
          ? effectiveNewChatMode === 'task'
            ? defaults.modelSource === 'default'
              ? DEFAULT_NEW_CHAT_TASK_MODEL
              : defaults.model
            : defaults.model
          : null;
      const shouldApplyDefaultThinking =
        effectiveNewChatMode !== 'task' &&
        effectiveThinkingLevel === undefined &&
        (defaults.model !== null || defaults.hasExplicitThinkingLevel);
      const defaultThinkingLevel = shouldApplyDefaultThinking ? defaults.thinkingLevel : null;
      if (defaultModel || defaultThinkingLevel) {
        if (supportsNewChatModelSwitch) {
          if (defaultModel) effectiveSwitchModel = defaultModel;
          if (defaultThinkingLevel) effectiveThinkingLevel = defaultThinkingLevel;
        } else {
          logger(
            `[GeminiWebBridge] Skipping new_chat default model switching (${defaultModel ?? 'none'}/${defaultThinkingLevel ?? 'none'}) because connected extension lacks fixedNewChatModelSwitch`
          );
        }
      }
    }
    lastDispatchAt = Date.now();
    next.dispatchedAt = lastDispatchAt;
    next.routeScope = routeScopeKey(next.binding);
    next.accepted = false;
    next.chunksReceived = 0;
    next.lastChunkAt = null;
    if (next.jobId) {
      const boundConversationId = sanitizeConversationId(next.binding?.id ?? next.route?.id);
      eventBus.publish({
        eventType: 'job.started',
        jobId: next.jobId,
        taskId: next.taskId ?? null,
        conversationId: boundConversationId,
        taskName: sanitizeShortLabel(next.taskName ?? next.route?.name, 128),
        channel: sanitizeShortLabel(next.channel, 64),
        status: 'started',
        delivery: 'unknown',
        terminal: false
      });
      jobStore.update(next.jobId, {
        status: 'started',
        delivery: 'unknown',
        conversationId: boundConversationId,
        routeScope: next.routeScope
      });
    }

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
                extensionHealthy: isExtensionHealthy(),
                ...(next.lastGate ? next.lastGate : {})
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
                extensionHealthy: isExtensionHealthy(),
                ...(next.lastGate ? next.lastGate : {})
              }
            }
          )
        });
      }
    }, next.timeoutMs + requestTtlGraceMs);
    next.ttlTimer.unref?.();

    const autoClearEnabled = resolveAutoClearOrphanDraft(configResolveOptions);
    const autoClearBlockedReason =
      autoClearEnabled && supportsOrphanDraftAutoClear && hasUnresolvedUnknownForScope(next.routeScope)
        ? 'unresolved_unknown_guard'
        : null;
    extensionWs.sendJson({
      type: 'ASK_GEMINI',
      requestId: next.requestId,
      prompt: next.prompt,
      newChat: !next.binding.id,
      targetId: next.binding.id,
      switchModel: effectiveSwitchModel,
      ...(effectiveThinkingLevel
        ? { thinkingLevel: effectiveThinkingLevel, thinkingLevelExplicit: callerThinkingExplicit }
        : {}),
      ...(next.route.fresh === true && supportsNewChatTaskMode
        ? { newChatMode: effectiveNewChatMode }
        : {}),
      accountIndex: next.binding.accountIndex,
      preferPopup: next.preferPopup ?? true,
      ...(supportsOrphanDraftAutoClear && autoClearEnabled
        ? autoClearBlockedReason
          ? { autoClearOrphanDraft: false, autoClearBlockedReason }
          : { autoClearOrphanDraft: true }
        : {}),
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
    modelExplicit = false,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    onChunk,
    onQueued,
    preferPopup,
    failIfBusy = false,
    fileIds = [],
    uploadFiles = [],
    cleanupUploadsOnSuccess = true,
    jobId = null,
    requestId: customRequestId = null,
    channel = null,
    taskName = null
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
    const requestId =
      typeof customRequestId === 'string' && customRequestId
        ? customRequestId
        : `req_${randomBytes(6).toString('hex')}`;

    return new Promise((resolve, reject) => {
      const entry = {
        requestId,
        jobId,
        channel,
        taskName,
        prompt,
        route,
        modelExplicit: Boolean(modelExplicit),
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
      failQueuedEntry(
        removed,
        Object.assign(new Error('Request cancelled by client'), { statusCode: 499, code: 'CANCELLED' })
      );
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
        supportsNewChatModelSwitch = msg.fixedNewChatModelSwitch === true;
        supportsNewChatTaskMode = msg.fixedNewChatTaskMode === true;
        supportsFileUpload = msg.supportsFileUpload === true;
        supportsOrphanDraftAutoClear = msg.orphanDraftAutoClear === true;
        extensionVersion = typeof msg.extensionVersion === 'string' ? msg.extensionVersion : 'unknown';
        extensionRevision = sanitizeExtensionRevision(msg.extensionRevision);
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
            if (activeRequest.jobId) {
              try {
                jobStore.update(activeRequest.jobId, { taskId: msg.taskId, status: 'started' });
              } catch {
                // Best-effort metadata update.
              }
            }
          }
          if (activeRequest.acceptTimer) {
            clearTimeout(activeRequest.acceptTimer);
            activeRequest.acceptTimer = null;
          }
          return;
        }
        {
          const candidate = findLateResultCandidate(msg);
          if (candidate && typeof msg.taskId === 'string' && !candidate.taskId) {
            registerLateTaskId(candidate, msg.taskId);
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
          const gate = sanitizeCompletionGate(msg.diagnostics);
          if (gate) {
            activeRequest.lastGate = { ...(activeRequest.lastGate ?? {}), ...gate };
          }
          const chunkText = typeof msg.text === 'string' ? msg.text : '';
          const isGateOnlyUpdate =
            gate !== null &&
            (chunkText.length === 0 ||
              (activeRequest.chunksReceived > 0 && chunkText === activeRequest.lastChunkText));
          if (!isGateOnlyUpdate) {
            activeRequest.chunksReceived = (activeRequest.chunksReceived ?? 0) + 1;
            activeRequest.lastChunkAt = Date.now();
            activeRequest.lastChunkText = chunkText;
            if (activeRequest.onChunk) {
              activeRequest.onChunk(chunkText);
            }
          }
        }
        return;

      case 'TASK_CONVERSATION':
      case 'TASK_DONE':
        if (!activeRequest || activeRequest.requestId !== msg.requestId) {
          const candidate = findLateResultCandidate(msg);
          if (candidate) {
            if (msg.type === 'TASK_CONVERSATION') {
              const cid = sanitizeConversationId(msg.conversationId);
              if (cid) {
                candidate.conversationId = cid;
                if (candidate.binding) {
                  try {
                    conversations.observe(candidate.binding, cid);
                  } catch {
                    // Do not abort late-result capture on binding mismatch.
                  }
                }
              }
            } else if (!candidate.settling && !candidate.done) {
              handleLateTaskDone(candidate, msg);
            }
          }
          return;
        }
        if (activeRequest.settlingAttachments) return;
        try {
          conversations.observe(activeRequest.binding, msg.conversationId);
        } catch (error) {
          if (error && typeof error === 'object' && activeRequest.dispatchedAt && !error.delivery) {
            error.delivery = 'unknown';
          }
          finishActiveRequest({ ok: false, error });
          return;
        }
        if (msg.type === 'TASK_CONVERSATION') {
          if (activeRequest.jobId) {
            const cid = sanitizeConversationId(msg.conversationId);
            if (cid) {
              try {
                jobStore.update(activeRequest.jobId, { conversationId: cid });
              } catch {
                // Best-effort metadata update.
              }
            }
          }
          return;
        }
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
              const { attachmentStatus, attachmentError } = resolveAttachmentOutcome(
                metas,
                extensionAttachmentStatus,
                extensionAttachmentError,
                saveError
              );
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

      case 'TASK_DRAFT_AUDIT': {
        if (!activeRequest || activeRequest.requestId !== msg.requestId) return;
        const audit = msg.audit;
        if (!audit || typeof audit !== 'object' || audit.event !== 'draft_auto_cleared') return;
        const scope = sanitizeRouteScope(audit.scope);
        const draftLength =
          Number.isInteger(audit.draftLength) && audit.draftLength >= 0 ? audit.draftLength : null;
        const hashPrefix =
          typeof audit.hashPrefix === 'string' && /^[a-f0-9]{1,16}$/i.test(audit.hashPrefix)
            ? audit.hashPrefix.toLowerCase().slice(0, 8)
            : null;
        const lineCount =
          Number.isInteger(audit.lineCount) && audit.lineCount >= 0 ? audit.lineCount : null;
        const auditRecord = {
          ts: new Date().toISOString(),
          event: 'draft_auto_cleared',
          requestId: activeRequest.requestId,
          taskId: typeof msg.taskId === 'string' ? msg.taskId : activeRequest.taskId ?? null,
          scope,
          draftLength,
          hashPrefix,
          lineCount
        };
        try {
          logger(`[GeminiWebBridge] draft_auto_cleared ${JSON.stringify(auditRecord)}`);
        } catch {
          // ignore logging failures
        }
        if (scope) {
          resolveAttentionSafe({
            source: 'gemini',
            reasonCode: 'DRAFT_PRESENT',
            scope,
            severity: 'info',
            jobId: activeRequest.jobId ?? null,
            channel: sanitizeShortLabel(activeRequest.channel, 64),
            taskName: sanitizeShortLabel(activeRequest.taskName ?? activeRequest.route?.name, 128)
          });
        }
        return;
      }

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
          const phase = sanitizeDeliveryPhase(msg.phase);
          const diagnostics = sanitizeDiagnosticsForLog({
            ...(msg.diagnostics && typeof msg.diagnostics === 'object' ? msg.diagnostics : {}),
            ...(phase ? { deliveryPhase: phase } : {})
          });
          const err = Object.assign(new Error(msg.message || 'Gemini Web execution failed'), {
            statusCode,
            code,
            ...(phase ? { phase } : {}),
            ...(diagnostics ? { diagnostics } : {})
          });
          finishActiveRequest({ ok: false, error: err });
          return;
        }
        {
          const candidate = findLateResultCandidate(msg);
          if (candidate && !candidate.settling && !candidate.done) {
            handleLateTaskError(candidate, msg);
          }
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
        failQueuedEntry(
          removed,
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
      const resetId = `rst_${randomBytes(5).toString('hex')}`;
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
      extensionRevision,
      fixedConversations: routingReady && isExtensionHealthy(),
      fixedModelSwitch: supportsModelSwitch && isExtensionHealthy(),
      fixedNewChatModelSwitch: supportsNewChatModelSwitch && isExtensionHealthy(),
      fixedNewChatTaskMode: supportsNewChatTaskMode && isExtensionHealthy(),
      supportsFileUpload: supportsFileUpload && isExtensionHealthy(),
      orphanDraftAutoClear: supportsOrphanDraftAutoClear && isExtensionHealthy(),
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
      logAuthFailed('http', req, urlObj, false);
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
        authTokenFingerprint,
        extensionConnected: isExtensionHealthy(now),
        extensionHealthy: isExtensionHealthy(now),
        extensionStale: isExtensionTransportOpen() && !isExtensionHealthy(now),
        extensionVersion,
        extensionRevision,
        fixedNewChatTaskMode: supportsNewChatTaskMode && isExtensionHealthy(now),
        extensionLastError: extensionLastError?.code ?? null,
        activeAttention: eventBus.getActiveAttention(),
        circuitBreaker: circuitBreaker.getStatus(),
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

    function enforceCircuitBreaker({ source, channel = null, taskName = null } = {}) {
      const decision = circuitBreaker.checkAndRecord({ source });
      if (!decision.allowed) {
        emitAttentionSafe({
          reasonCode: 'CIRCUIT_OPEN',
          severity: 'warning',
          source: 'breaker',
          channel,
          taskName
        });
        return decision;
      }
      if (decision.recovered) {
        resolveAttentionSafe({
          source: 'breaker',
          reasonCode: 'CIRCUIT_OPEN',
          severity: 'info',
          channel,
          taskName
        });
      }
      return decision;
    }

    if (req.method === 'POST' && pathname === '/v1/jobs') {
      try {
        const body = await readJsonBody(req);
        const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        if (!prompt) {
          return sendJson(res, 400, {
            ok: false,
            code: 'INVALID_PROMPT',
            delivery: 'not_sent',
            error: 'prompt is required'
          });
        }
        if (!body.allow_secrets) {
          const scan = detectSensitiveSecret(prompt);
          if (scan.matched) {
            return sendJson(res, 400, {
              ok: false,
              code: 'SECRET_DETECTED',
              delivery: 'not_sent',
              error: `检测到疑似敏感凭据（${scan.reason}），已拦截发送。如确认安全可传 allow_secrets: true。`
            });
          }
        }

        const rawIdemKey = body.idempotency_key !== undefined ? body.idempotency_key : body.idempotencyKey;
        let idempotencyKey = null;
        if (rawIdemKey !== undefined && rawIdemKey !== null) {
          if (typeof rawIdemKey !== 'string') {
            return sendJson(res, 400, {
              ok: false,
              code: 'INVALID_IDEMPOTENCY_KEY',
              delivery: 'not_sent',
              error: 'idempotency_key must be a string'
            });
          }
          const trimmedKey = rawIdemKey.trim();
          if (trimmedKey.length > 128 || /[\u0000-\u001f\u007f]/.test(trimmedKey)) {
            return sendJson(res, 400, {
              ok: false,
              code: 'INVALID_IDEMPOTENCY_KEY',
              delivery: 'not_sent',
              error: 'idempotency_key is invalid or too long'
            });
          }
          idempotencyKey = trimmedKey || null;
        }

        if (idempotencyKey) {
          const existing = jobStore.getByIdempotencyKey(idempotencyKey);
          if (existing) {
            return sendJson(res, 202, {
              jobId: existing.jobId,
              status: existing.status,
              delivery: existing.delivery ?? null,
              cursor: existing.terminalCursor ?? existing.cursor ?? eventBus.getLatestCursor(),
              next_cursor: eventBus.getLatestCursor(),
              deduplicated: true
            });
          }
        }

        if (body.task_name !== undefined && body.task !== undefined && body.task_name !== body.task) {
          return sendJson(res, 400, {
            ok: false,
            code: 'CONVERSATION_ROUTE_CONFLICT',
            delivery: 'not_sent',
            error: 'task_name and task conflict'
          });
        }
        if (
          body.account_index !== undefined &&
          body.account !== undefined &&
          body.account_index !== body.account
        ) {
          return sendJson(res, 400, {
            ok: false,
            code: 'INVALID_ACCOUNT',
            delivery: 'not_sent',
            error: 'account_index and account conflict'
          });
        }
        if (body.file_ids !== undefined && body.upload_ids !== undefined) {
          return sendJson(res, 400, {
            ok: false,
            code: 'INVALID_UPLOAD_FILE',
            delivery: 'not_sent',
            error: 'Provide either upload_ids or file_ids, not both'
          });
        }

        const effectiveTaskName = body.task_name !== undefined ? body.task_name : body.task;
        const effectiveAccount = body.account_index !== undefined ? body.account_index : body.account;
        const routeBody = {
          ...body,
          ...(effectiveTaskName !== undefined ? { task_name: effectiveTaskName } : {}),
          ...(effectiveAccount !== undefined ? { account_index: effectiveAccount } : {})
        };
        const route = parseRoute(routeBody);
        const modelExplicit = typeof body.model === 'string' && body.model.trim().length > 0;
        const channel = sanitizeShortLabel(body.channel, 64);
        const taskName = sanitizeShortLabel(route.name, 128);
        const timeoutMs = resolveRequestTimeoutMs({
          explicitTimeoutMs: body.timeout_ms,
          model: body.model,
          prompt
        });
        const { fileIds, uploadFiles } = prepareUploadFiles(
          body.file_ids !== undefined ? body.file_ids : body.upload_ids
        );
        const preferPopup = body.no_popup === true ? false : (body.prefer_popup ?? true);

        const availability = getExtensionAvailabilityError();
        if (availability) {
          if (isExtensionTransportOpen() && availability.code === 'EXTENSION_STALE') {
            closeStaleExtension(availability.message);
          }
          const message =
            availability.code === 'EXTENSION_DISCONNECTED'
              ? 'Chrome 扩展尚未连接到本地桥接服务。请在 Chrome 扩展弹窗中填写 Token 并开启连接。'
              : availability.message;
          return sendJson(res, availability.statusCode, {
            ok: false,
            code: availability.code,
            delivery: 'not_sent',
            error: message
          });
        }

        assertNewChatTaskModeSupported(route);

        const breakerDecision = enforceCircuitBreaker({
          source: channel,
          channel,
          taskName
        });
        if (!breakerDecision.allowed) {
          return sendJson(
            res,
            429,
            {
              ok: false,
              code: 'CIRCUIT_OPEN',
              delivery: 'not_sent',
              error: `Submission circuit breaker is open (${breakerDecision.scope} limit reached)`,
              scope: breakerDecision.scope,
              limit: breakerDecision.limit,
              count: breakerDecision.count,
              windowMs: breakerDecision.windowMs,
              retryAfterMs: breakerDecision.retryAfterMs,
              retryAfterSec: breakerDecision.retryAfterSec
            },
            { 'Retry-After': String(breakerDecision.retryAfterSec) }
          );
        }

        const jobId = `job_${randomBytes(8).toString('hex')}`;
        const requestId = `req_${randomBytes(6).toString('hex')}`;
        const routeConversationId = sanitizeConversationId(route.id);

        const queuedEvt = eventBus.publish({
          eventType: 'job.queued',
          jobId,
          taskId: null,
          conversationId: routeConversationId,
          taskName,
          channel,
          status: 'queued',
          delivery: 'not_sent',
          terminal: false
        });
        jobStore.create({
          jobId,
          requestId,
          taskId: null,
          status: 'queued',
          delivery: 'not_sent',
          channel,
          taskName,
          conversationId: routeConversationId,
          idempotencyKey,
          cursor: queuedEvt?.cursor ?? null,
          terminalCursor: null
        });

        enqueueGeminiRequest({
          jobId,
          requestId,
          channel,
          taskName,
          prompt,
          route,
          modelExplicit,
          timeoutMs,
          preferPopup,
          fileIds,
          uploadFiles,
          cleanupUploadsOnSuccess: body.delete_uploads_after_submit !== false
        }).catch(() => {});

        return sendJson(res, 202, {
          jobId,
          status: 'queued',
          delivery: 'not_sent',
          cursor: queuedEvt?.cursor ?? eventBus.getLatestCursor(),
          next_cursor: eventBus.getLatestCursor(),
          deduplicated: false
        });
      } catch (err) {
        return sendJson(res, err.statusCode || 500, {
          ok: false,
          code: err.code || 'INTERNAL_ERROR',
          delivery: resolveFailureDelivery(err.code, {
            dispatched: false,
            explicit: err.delivery ?? null
          }),
          error: err.message || String(err),
          ...(err.diagnostics ? { diagnostics: err.diagnostics } : {})
        });
      }
    }

    if (req.method === 'GET' && pathname === '/v1/events/wait') {
      const rawSince = urlObj.searchParams.get('since');
      let since = 0;
      if (rawSince !== null && rawSince !== '') {
        if (!/^\d+$/.test(rawSince)) {
          return sendJson(res, 400, {
            ok: false,
            code: 'INVALID_CURSOR',
            error: 'since must be a non-negative integer'
          });
        }
        since = Number.parseInt(rawSince, 10);
      }

      const rawTimeout =
        urlObj.searchParams.get('timeout') ?? urlObj.searchParams.get('timeoutSeconds');
      let timeoutSec = DEFAULT_WAIT_TIMEOUT_SECONDS;
      if (rawTimeout !== null && rawTimeout !== '') {
        const parsedTimeout = Number(rawTimeout);
        if (!Number.isFinite(parsedTimeout) || parsedTimeout < 0) {
          return sendJson(res, 400, {
            ok: false,
            code: 'INVALID_TIMEOUT',
            error: 'timeout must be a non-negative number of seconds'
          });
        }
        timeoutSec = Math.min(parsedTimeout, MAX_WAIT_SECONDS);
      }

      const rawLimit = urlObj.searchParams.get('limit');
      let limit = DEFAULT_MAX_RETURN_EVENTS;
      if (rawLimit !== null && rawLimit !== '') {
        if (!/^\d+$/.test(rawLimit)) {
          return sendJson(res, 400, {
            ok: false,
            code: 'INVALID_LIMIT',
            error: 'limit must be a positive integer'
          });
        }
        limit = Math.min(Math.max(Number.parseInt(rawLimit, 10), 1), MAX_RETURN_EVENTS);
      }

      const ac = new AbortController();
      activeWaitControllers.add(ac);
      const onClose = () => {
        if (!res.writableEnded) ac.abort();
      };
      res.on?.('close', onClose);
      try {
        const result = await eventBus.waitForEvents({
          since,
          timeoutMs: Math.round(timeoutSec * 1000),
          limit,
          signal: ac.signal,
          onWaitStart: timeoutSec > 0 ? () => handleExtensionAttentionCheck() : undefined
        });
        if (res.writableEnded) return;
        return sendJson(res, 200, result);
      } catch (err) {
        if (res.writableEnded) return;
        if (err?.code === 'CURSOR_EXPIRED') {
          return sendJson(res, 410, {
            ok: false,
            code: 'CURSOR_EXPIRED',
            error: err.message || 'Requested event cursor has expired',
            min_cursor: err.min_cursor,
            latest_cursor: err.latest_cursor
          });
        }
        return sendJson(res, err?.statusCode || 500, {
          ok: false,
          code: err?.code || 'INTERNAL_ERROR',
          error: err?.message || String(err)
        });
      } finally {
        activeWaitControllers.delete(ac);
        res.off?.('close', onClose);
        res.removeListener?.('close', onClose);
      }
    }

    if (req.method === 'GET' && pathname === '/v1/jobs') {
      const rawLimit = urlObj.searchParams.get('limit');
      let limit = DEFAULT_LIST_JOBS_LIMIT;
      if (rawLimit !== null && rawLimit !== '') {
        if (!/^\d+$/.test(rawLimit)) {
          return sendJson(res, 400, {
            ok: false,
            code: 'INVALID_LIMIT',
            error: 'limit must be a positive integer'
          });
        }
        limit = Math.min(Math.max(Number.parseInt(rawLimit, 10), 1), MAX_LIST_JOBS_LIMIT);
      }
      return sendJson(res, 200, {
        ok: true,
        jobs: jobStore.listRecent(limit),
        min_cursor: eventBus.getMinCursor(),
        latest_cursor: eventBus.getLatestCursor()
      });
    }

    const jobIdMatch = /^\/v1\/jobs\/([^/]+)(\/result)?$/.exec(pathname);
    if (req.method === 'GET' && jobIdMatch) {
      let jobId;
      try {
        jobId = decodeURIComponent(jobIdMatch[1] || '');
      } catch {
        return sendJson(res, 400, { ok: false, code: 'INVALID_JOB_ID', error: 'Malformed job id' });
      }
      if (jobIdMatch[2]) {
        const result = jobResultStore.getByJobId(jobId);
        if (result) return sendJson(res, 200, { ok: true, ...result });
        const job = JOB_ID_RE.test(jobId) ? jobStore.getByJobId(jobId) : null;
        return sendJson(res, 404, {
          ok: false,
          code: 'JOB_RESULT_NOT_FOUND',
          error: 'Job result not found',
          ...(job ? { status: job.status, delivery: job.delivery ?? null } : {})
        });
      }
      if (!JOB_ID_RE.test(jobId)) {
        return sendJson(res, 404, { ok: false, code: 'JOB_NOT_FOUND', error: 'Job not found' });
      }
      const job = jobStore.getByJobId(jobId);
      if (!job) {
        return sendJson(res, 404, { ok: false, code: 'JOB_NOT_FOUND', error: 'Job not found' });
      }
      return sendJson(res, 200, { ok: true, job });
    }

    if (req.method === 'POST' && pathname === '/bridge/ask') {
      try {
        const body = await readJsonBody(req);
        const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        if (!prompt) {
          return sendJson(res, 400, { ok: false, delivery: 'not_sent', error: 'prompt is required' });
        }
        if (!body.allow_secrets) {
          const scan = detectSensitiveSecret(prompt);
          if (scan.matched) {
            return sendJson(res, 400, {
              ok: false,
              code: 'SECRET_DETECTED',
              delivery: 'not_sent',
              error: `检测到疑似敏感凭据（${scan.reason}），已拦截发送。如确认安全可传 allow_secrets: true。`
            });
          }
        }
        const route = parseRoute(body);
        const modelExplicit = typeof body.model === 'string' && body.model.trim().length > 0;
        const channel = sanitizeShortLabel(body.channel, 64);
        const taskName = sanitizeShortLabel(route.name, 128);
        const timeoutMs = resolveRequestTimeoutMs({
          explicitTimeoutMs: body.timeout_ms,
          model: body.model,
          prompt
        });
        const { fileIds, uploadFiles } = prepareUploadFiles(body.file_ids);
        const availability = getExtensionAvailabilityError();
        if (availability) {
          if (isExtensionTransportOpen() && availability.code === 'EXTENSION_STALE') {
            closeStaleExtension(availability.message);
          }
          const message =
            availability.code === 'EXTENSION_DISCONNECTED'
              ? 'Chrome 扩展尚未连接到本地桥接服务。请在 Chrome 扩展弹窗中填写 Token 并开启连接。'
              : availability.message;
          return sendJson(res, availability.statusCode, {
            ok: false,
            code: availability.code,
            delivery: 'not_sent',
            error: message
          });
        }
        const failIfBusy =
          body.fail_if_busy === true || req.headers?.['x-bridge-no-queue'] === '1';
        if (failIfBusy && (activeRequest || pendingQueue.length > 0)) {
          const status = getLockState();
          return sendJson(res, 503, {
            ok: false,
            code: 'BRIDGE_BUSY',
            delivery: 'not_sent',
            error: 'GeminiWebBridge 当前忙，已拒绝排队',
            diagnostics: {
              stage: 'enqueue',
              reason: 'bridge_busy',
              activeRequestId: status.activeRequestId,
              extensionActiveTaskId: status.extensionQueueState?.activeTaskId ?? null
            }
          });
        }
        assertNewChatTaskModeSupported(route);
        const breakerDecision = enforceCircuitBreaker({
          source: channel,
          channel,
          taskName
        });
        if (!breakerDecision.allowed) {
          return sendJson(
            res,
            429,
            {
              ok: false,
              code: 'CIRCUIT_OPEN',
              delivery: 'not_sent',
              error: `Submission circuit breaker is open (${breakerDecision.scope} limit reached)`,
              scope: breakerDecision.scope,
              limit: breakerDecision.limit,
              count: breakerDecision.count,
              windowMs: breakerDecision.windowMs,
              retryAfterMs: breakerDecision.retryAfterMs,
              retryAfterSec: breakerDecision.retryAfterSec
            },
            { 'Retry-After': String(breakerDecision.retryAfterSec) }
          );
        }
        const result = await enqueueGeminiRequest({
          prompt,
          route,
          modelExplicit,
          channel,
          taskName,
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
          delivery: resolveFailureDelivery(err.code, {
            dispatched: false,
            explicit: err.delivery ?? null
          }),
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
        const completionId = `chatcmpl-${randomBytes(10).toString('hex')}`;
        const created = Math.floor(Date.now() / 1000);
        const stream = Boolean(body.stream);
        const route = parseRoute(body, scoped ? museTasks[scoped[1]] : undefined);
        const modelExplicit = typeof body.model === 'string' && body.model.trim().length > 0;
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
            modelExplicit,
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
              delivery: 'not_sent',
              code:
                streamAvailability.code === 'EXTENSION_STALE'
                  ? 'extension_stale'
                  : 'extension_disconnected'
            }
          });
        }

        assertNewChatTaskModeSupported(route);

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
          modelExplicit,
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
                delivery: resolveFailureDelivery(err.code, {
                  dispatched: false,
                  explicit: err.delivery ?? null
                }),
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
            delivery: resolveFailureDelivery(err.code, {
              dispatched: false,
              explicit: err.delivery ?? null
            }),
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
        message: 'replaced by newer extension connection',
        replaced: true
      });
      extensionWs.close(1000, 'replaced by newer extension connection');
    }
    routingReady = false;
    supportsModelSwitch = false;
    supportsNewChatModelSwitch = false;
    supportsNewChatTaskMode = false;
    extensionRevision = null;
    supportsFileUpload = false;
    supportsOrphanDraftAutoClear = false;
    extensionWs = ws;
    extensionStale = false;
    extensionLastError = null;
    extensionLastSeenAt = Date.now();
    extensionLastPongAt = null;
    extensionQueueState = { activeTaskId: null, queueLength: 0 };
    clearExtensionDisconnectGraceTimer();
    extensionUnhealthySinceMs = null;
    resolveAttentionSafe({ source: 'extension', severity: 'info' });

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
      logAuthFailed('ws', req, urlObj, true);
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
    eventBus,
    jobStore,
    jobResultStore,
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
      stopping = true;
      clearExtensionDisconnectGraceTimer();
      clearInterval(heartbeat);
      clearInterval(uploadSweepTimer);
      clearCooldownTimer();
      for (const ac of activeWaitControllers) {
        ac.abort();
      }
      activeWaitControllers.clear();
      eventBus.abortAllWaiters();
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
