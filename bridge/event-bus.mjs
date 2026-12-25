import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { getBridgeConfigDir } from './bridge-config.mjs';

export const DEFAULT_EVENT_MAX_ENTRIES = 1000;
export const DEFAULT_EVENT_RETENTION_DAYS = 7;
export const DEFAULT_MAX_PREVIEW_CHARS = 500;
export const DEFAULT_MAX_ERROR_CHARS = 240;
export const DEFAULT_MAX_RETURN_EVENTS = 50;
export const MAX_RETURN_EVENTS = 100;
export const MAX_WAIT_SECONDS = 55;
const DEFAULT_MAX_DEDUP_KEYS = 1000;
const MAX_ACTIVE_ATTENTION_ENTRIES = 32;
const EVENT_STORE_VERSION = 1;

const CONVERSATION_ID_RE = /^[a-f0-9]{16}$/;
const ROUTE_SCOPE_RE = /^\d+:(?:new|[a-f0-9]{16})$/;
const SAFE_REASON_RE = /^[a-z0-9_:-]{1,64}$/i;
const SAFE_DOWNLOAD_PATH_RE = /^\/attachments\/att_[a-zA-Z0-9]{6,64}(?:\/[^?#\s]*)?$/;
const ALLOWED_KINDS = new Set(['image', 'video', 'file', 'canvas']);
const ALLOWED_STATUSES = new Set(['queued', 'started', 'done', 'failed', 'timed_out']);
export const ALLOWED_DELIVERIES = new Set(['not_sent', 'unknown', 'sent']);
export const ATTENTION_EVENT_TYPES = new Set(['bridge.needs_attention', 'bridge.recovered']);
export const ATTENTION_REASON_CODES = new Set([
  'EXTENSION_DISCONNECTED',
  'EXTENSION_STALE',
  'AUTH_REQUIRED',
  'GEMINI_BLOCKED',
  'GEMINI_RATE_LIMITED',
  'CONVERSATION_PENDING',
  'DRAFT_PRESENT',
  'CIRCUIT_OPEN'
]);
export const ATTENTION_SEVERITIES = new Set(['warning', 'error', 'info']);
export const ATTENTION_SOURCES = new Set(['extension', 'gemini', 'conversation', 'breaker']);
const ATTENTION_FORBIDDEN_RE =
  /(?:https?|blob|data|file):|[?#]|\\|^\s*\/|\bBearer\s|\b(?:token|cookie|secret|api[_-]?key|password|auth)\s*[:=]|\bsk-[A-Za-z0-9_-]{8,}|\bAIza[0-9A-Za-z_-]{10,}|\/(?:Users|home|tmp|var|etc)\//i;

export function writeFileAtomic0600(filePath, content) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(
    dir,
    `.${filePath.split(/[/\\]/).pop()}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  );
  let fd;
  try {
    fd = openSync(tmpPath, 'wx', 0o600);
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, filePath);
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // ignore chmod failures on non-POSIX filesystems
    }
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close cleanup errors
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup errors
    }
    throw err;
  }
}

export function truncatePreview(value, maxChars = DEFAULT_MAX_PREVIEW_CHARS) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_PREVIEW_CHARS;
  return value.length > limit ? value.slice(0, limit) : value;
}

export function sanitizeSafeText(value, maxChars = DEFAULT_MAX_ERROR_CHARS) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const scrubbed = trimmed
    .replace(/(?:https?|blob|data):[^\s)]+/gi, '[redacted_url]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(?:token|cookie|secret|api[_-]?key|password|auth)\s*[:=]\s*[^\s,;)]+/gi, '[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[redacted]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[redacted]')
    .replace(/[?#][^\s,;)]*/g, '')
    .replace(/[^\s/:]+:[^\s/@]+@/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!scrubbed) return null;
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_ERROR_CHARS;
  return scrubbed.length > limit ? scrubbed.slice(0, limit) : scrubbed;
}

export function sanitizeConversationId(value) {
  return typeof value === 'string' && CONVERSATION_ID_RE.test(value) ? value : null;
}

export function sanitizeRouteScope(value) {
  return typeof value === 'string' && ROUTE_SCOPE_RE.test(value) ? value : null;
}

export function sanitizeShortLabel(value, maxChars = 128) {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!trimmed) return null;
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed;
}

export function sanitizeStatus(value) {
  return typeof value === 'string' && ALLOWED_STATUSES.has(value) ? value : null;
}

export function sanitizeDelivery(value) {
  return typeof value === 'string' && ALLOWED_DELIVERIES.has(value) ? value : null;
}

export function sanitizeAttentionLabel(value, maxChars = 128) {
  const label = sanitizeShortLabel(value, maxChars);
  if (!label) return null;
  if (label.includes('/') || ATTENTION_FORBIDDEN_RE.test(label) || /^[A-Za-z]:/.test(label)) {
    return null;
  }
  return label;
}

function isAttentionEventType(eventType) {
  return typeof eventType === 'string' && ATTENTION_EVENT_TYPES.has(eventType);
}

function sanitizeAttentionEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Number.isInteger(raw.cursor) || raw.cursor < 1) return null;
  if (typeof raw.eventId !== 'string' || !raw.eventId) return null;
  if (!isAttentionEventType(raw.eventType)) return null;
  if (typeof raw.timestamp !== 'string' || !raw.timestamp) return null;
  if (typeof raw.reasonCode !== 'string' || !ATTENTION_REASON_CODES.has(raw.reasonCode)) return null;
  if (typeof raw.severity !== 'string' || !ATTENTION_SEVERITIES.has(raw.severity)) return null;
  if (typeof raw.source !== 'string' || !ATTENTION_SOURCES.has(raw.source)) return null;
  const scope = sanitizeRouteScope(raw.scope);

  return Object.freeze({
    cursor: raw.cursor,
    eventId: raw.eventId,
    eventType: raw.eventType,
    reasonCode: raw.reasonCode,
    severity: raw.severity,
    source: raw.source,
    ...(scope ? { scope } : {}),
    jobId: sanitizeAttentionLabel(raw.jobId, 80),
    channel: sanitizeAttentionLabel(raw.channel, 64),
    taskName: sanitizeAttentionLabel(raw.taskName, 128),
    timestamp: raw.timestamp
  });
}

function attentionDedupKey(source, reasonCode, scope = null) {
  const cleanScope = sanitizeRouteScope(scope);
  return cleanScope ? `${source}:${reasonCode}:${cleanScope}` : `${source}:${reasonCode}`;
}

function sanitizeActiveAttentionEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.source !== 'string' || !ATTENTION_SOURCES.has(raw.source)) return null;
  if (typeof raw.reasonCode !== 'string' || !ATTENTION_REASON_CODES.has(raw.reasonCode)) return null;
  if (typeof raw.severity !== 'string' || !ATTENTION_SEVERITIES.has(raw.severity)) return null;
  if (typeof raw.since !== 'string' || toTimestampMs(raw.since) === null) return null;
  const scope = sanitizeRouteScope(raw.scope);
  return Object.freeze({
    source: raw.source,
    reasonCode: raw.reasonCode,
    severity: raw.severity,
    ...(scope ? { scope } : {}),
    jobId: sanitizeAttentionLabel(raw.jobId, 80),
    channel: sanitizeAttentionLabel(raw.channel, 64),
    taskName: sanitizeAttentionLabel(raw.taskName, 128),
    since: raw.since
  });
}

/**
 * Strict whitelist projection for attachment metadata stored in events.json /
 * jobs.json and returned by async APIs. Never retains base64, raw bytes,
 * absolute filesystem paths, or tokenized URLs.
 */
export function sanitizeAttachmentMetadata(metas) {
  if (!Array.isArray(metas)) return [];
  const out = [];
  for (const meta of metas) {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) continue;
    const item = {};
    if (typeof meta.id === 'string' && meta.id.trim()) {
      item.id = meta.id.trim().slice(0, 80);
    }
    if (typeof meta.filename === 'string' && meta.filename.trim()) {
      item.filename = sanitizeShortLabel(meta.filename, 128);
    }
    if (typeof meta.mimeType === 'string' && meta.mimeType.trim()) {
      item.mimeType = meta.mimeType.trim().slice(0, 100);
    }
    if (typeof meta.size === 'number' && Number.isFinite(meta.size) && meta.size >= 0) {
      item.size = Math.floor(meta.size);
    }
    if (typeof meta.kind === 'string' && ALLOWED_KINDS.has(meta.kind)) {
      item.kind = meta.kind;
    }
    item.stored = meta.stored === true;
    if (
      item.stored &&
      typeof meta.downloadPath === 'string' &&
      SAFE_DOWNLOAD_PATH_RE.test(meta.downloadPath)
    ) {
      item.downloadPath = meta.downloadPath;
    }
    if (meta.rejected === true) {
      item.rejected = true;
    }
    if (typeof meta.reason === 'string' && SAFE_REASON_RE.test(meta.reason)) {
      item.reason = meta.reason;
    }
    out.push(Object.freeze(item));
  }
  return out;
}

function toTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function terminalDedupKey(jobId, status) {
  return `${jobId}\0${status}`;
}

function sanitizeEvent(raw, maxPreviewChars) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (isAttentionEventType(raw.eventType)) {
    return sanitizeAttentionEvent(raw);
  }
  if (!Number.isInteger(raw.cursor) || raw.cursor < 1) return null;
  if (typeof raw.eventId !== 'string' || !raw.eventId) return null;
  if (typeof raw.timestamp !== 'string' || !raw.timestamp) return null;

  const attachments = sanitizeAttachmentMetadata(raw.attachments);
  const delivery = sanitizeDelivery(raw.delivery);
  const event = {
    cursor: raw.cursor,
    eventId: raw.eventId,
    eventType: sanitizeShortLabel(raw.eventType, 64) || 'job.updated',
    jobId: sanitizeShortLabel(raw.jobId, 80),
    taskId: sanitizeShortLabel(raw.taskId, 80),
    conversationId: sanitizeConversationId(raw.conversationId),
    taskName: sanitizeShortLabel(raw.taskName, 128),
    channel: sanitizeShortLabel(raw.channel, 64),
    status: sanitizeStatus(raw.status),
    delivery,
    errorCode: sanitizeShortLabel(raw.errorCode, 64),
    errorMessage: sanitizeSafeText(raw.errorMessage, DEFAULT_MAX_ERROR_CHARS),
    textPreview: truncatePreview(raw.textPreview, maxPreviewChars),
    attachments,
    attachmentStatus: sanitizeShortLabel(raw.attachmentStatus, 32),
    attachmentError: sanitizeSafeText(raw.attachmentError, DEFAULT_MAX_ERROR_CHARS),
    terminal: raw.terminal === true,
    timestamp: raw.timestamp
  };
  if (raw.lateResult === true) {
    event.lateResult = true;
  }
  return Object.freeze(event);
}

export function resolveEventsPath(options = {}) {
  if (typeof options.eventsPath === 'string' && options.eventsPath.trim()) {
    return options.eventsPath.trim();
  }
  if (options.eventsPath === null) return null;
  if (options.ephemeral && !options.configDir && !options.authDir) return null;
  return join(getBridgeConfigDir(options), 'events.json');
}

export function createCursorExpiredError(minCursor, latestCursor) {
  return Object.assign(new Error('Requested event cursor has expired'), {
    statusCode: 410,
    code: 'CURSOR_EXPIRED',
    minCursor,
    min_cursor: minCursor,
    latestCursor,
    latest_cursor: latestCursor
  });
}

export function createEventBus(options = {}) {
  const eventsPath = resolveEventsPath(options);
  const maxEvents =
    Number.isInteger(options.eventMaxEntries) && options.eventMaxEntries >= 1
      ? options.eventMaxEntries
      : Number.isInteger(options.maxEvents) && options.maxEvents >= 1
        ? options.maxEvents
        : DEFAULT_EVENT_MAX_ENTRIES;
  const retentionMs =
    Number.isFinite(options.retentionMs) && options.retentionMs >= 0
      ? options.retentionMs
      : (Number.isFinite(options.eventRetentionDays) && options.eventRetentionDays >= 0
          ? options.eventRetentionDays
          : DEFAULT_EVENT_RETENTION_DAYS) *
        24 *
        60 *
        60 *
        1000;
  const maxPreviewChars =
    Number.isInteger(options.maxPreviewChars) && options.maxPreviewChars > 0
      ? options.maxPreviewChars
      : DEFAULT_MAX_PREVIEW_CHARS;
  const maxDedupKeys =
    Number.isInteger(options.maxDedupKeys) && options.maxDedupKeys >= 1
      ? options.maxDedupKeys
      : DEFAULT_MAX_DEDUP_KEYS;
  const nowFn = typeof options.now === 'function' ? options.now : () => new Date();

  let latestCursor = 0;
  let minCursor = 1;
  let events = [];
  let activeAttention = new Map();
  const waiters = new Set();
  const terminalByJob = new Map();
  const terminalKeys = new Set();

  function currentNowDate() {
    const val = nowFn();
    return val instanceof Date ? val : new Date(val);
  }

  function rememberTerminal(event) {
    if (!event.terminal || !event.jobId) return;
    terminalByJob.set(event.jobId, event);
    if (terminalByJob.size > maxDedupKeys) {
      const oldest = terminalByJob.keys().next().value;
      if (oldest !== undefined) terminalByJob.delete(oldest);
    }
    if (event.status) {
      terminalKeys.add(terminalDedupKey(event.jobId, event.status));
      if (terminalKeys.size > maxDedupKeys * 2) {
        const oldestKey = terminalKeys.values().next().value;
        if (oldestKey !== undefined) terminalKeys.delete(oldestKey);
      }
    }
  }

  function rebuildIndexes() {
    terminalByJob.clear();
    terminalKeys.clear();
    for (const event of events) {
      if (event.terminal && event.jobId) {
        rememberTerminal(event);
      }
    }
  }

  function computePrunedState(inputEvents, inputLatestCursor, inputMinCursor, nowMs) {
    const cutoff = nowMs - retentionMs;
    const retained = [];
    let droppedAny = false;

    for (const event of inputEvents) {
      const ts = toTimestampMs(event.timestamp);
      if (ts !== null && ts < cutoff) {
        droppedAny = true;
        continue;
      }
      retained.push(event);
    }

    if (retained.length > maxEvents) {
      droppedAny = true;
      retained.splice(0, retained.length - maxEvents);
    }

    let nextMinCursor = inputMinCursor;
    if (retained.length > 0) {
      nextMinCursor = Math.max(nextMinCursor, retained[0].cursor);
    } else if (inputLatestCursor > 0) {
      nextMinCursor = Math.max(nextMinCursor, inputLatestCursor + 1);
    } else {
      nextMinCursor = 1;
    }

    const changed = droppedAny || nextMinCursor !== inputMinCursor;
    return {
      events: retained,
      latestCursor: inputLatestCursor,
      minCursor: nextMinCursor,
      changed
    };
  }

  function persistState(state) {
    if (!eventsPath) return;
    const attentionMap = state.activeAttention instanceof Map ? state.activeAttention : activeAttention;
    const payload = {
      version: EVENT_STORE_VERSION,
      latestCursor: state.latestCursor,
      minCursor: state.minCursor,
      activeAttention: Object.fromEntries(attentionMap),
      events: state.events
    };
    writeFileAtomic0600(eventsPath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  function isCursorExpiredFor(safeSince, currentMinCursor) {
    return currentMinCursor > 1 && safeSince < currentMinCursor - 1;
  }

  function applyPrune({ persistIfChanged = false } = {}) {
    const pruned = computePrunedState(
      events,
      latestCursor,
      minCursor,
      currentNowDate().getTime()
    );
    if (pruned.changed) {
      if (persistIfChanged) {
        persistState(pruned);
      }
      events = pruned.events;
      minCursor = pruned.minCursor;
      rebuildIndexes();
    }
    return pruned.changed;
  }

  function load() {
    latestCursor = 0;
    minCursor = 1;
    events = [];
    activeAttention = new Map();
    terminalByJob.clear();
    terminalKeys.clear();

    if (!eventsPath) return;

    let raw;
    try {
      raw = readFileSync(eventsPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      throw new Error(`Failed to read event store: ${err?.code || 'ERROR'}`);
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('Failed to parse event store JSON');
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.events)) {
      throw new Error('Invalid event store schema');
    }

    const loadedAttention = new Map();
    if (parsed.activeAttention && typeof parsed.activeAttention === 'object' && !Array.isArray(parsed.activeAttention)) {
      for (const value of Object.values(parsed.activeAttention)) {
        const cleanEntry = sanitizeActiveAttentionEntry(value);
        if (!cleanEntry) continue;
        loadedAttention.set(
          attentionDedupKey(cleanEntry.source, cleanEntry.reasonCode, cleanEntry.scope),
          cleanEntry
        );
        if (loadedAttention.size >= MAX_ACTIVE_ATTENTION_ENTRIES) break;
      }
    }

    const loadedEvents = [];
    let maxLoadedCursor = 0;
    for (const item of parsed.events) {
      const clean = sanitizeEvent(item, maxPreviewChars);
      if (clean) {
        loadedEvents.push(clean);
        if (clean.cursor > maxLoadedCursor) maxLoadedCursor = clean.cursor;
      }
    }
    loadedEvents.sort((a, b) => a.cursor - b.cursor);

    const parsedLatest =
      Number.isInteger(parsed.latestCursor) && parsed.latestCursor >= 0 ? parsed.latestCursor : 0;
    const loadedLatestCursor = Math.max(parsedLatest, maxLoadedCursor);
    const parsedMin =
      Number.isInteger(parsed.minCursor) && parsed.minCursor >= 1 ? parsed.minCursor : 1;

    const pruned = computePrunedState(
      loadedEvents,
      loadedLatestCursor,
      parsedMin,
      currentNowDate().getTime()
    );
    events = pruned.events;
    latestCursor = pruned.latestCursor;
    minCursor = pruned.minCursor;
    activeAttention = loadedAttention;
    rebuildIndexes();

    if (pruned.changed) {
      persistState({ events, latestCursor, minCursor, activeAttention });
    }
  }

  if (eventsPath) {
    load();
  }

  function readEventsSinceUnchecked(safeSince, limit) {
    const safeLimit = Number.isInteger(limit)
      ? Math.min(Math.max(limit, 1), MAX_RETURN_EVENTS)
      : DEFAULT_MAX_RETURN_EVENTS;
    const matched = [];
    for (const event of events) {
      if (event.cursor > safeSince) {
        matched.push(event);
        if (matched.length >= safeLimit) break;
      }
    }
    return matched;
  }

  function formatWaitResponse({ matched, timedOut }) {
    const nextCursor = matched.length > 0 ? matched[matched.length - 1].cursor : latestCursor;
    return {
      cursor: nextCursor,
      next_cursor: nextCursor,
      min_cursor: minCursor,
      latest_cursor: latestCursor,
      events: matched,
      timedOut
    };
  }

  function notifyWaiters(event) {
    const activeWaiters = [...waiters];
    for (const waiter of activeWaiters) {
      waiter.onEvent(event);
    }
  }

  function publish({
    eventType,
    jobId = null,
    taskId = null,
    conversationId = null,
    taskName = null,
    channel = null,
    status = null,
    delivery = null,
    errorCode = null,
    errorMessage = null,
    textPreview = null,
    attachments = [],
    attachmentStatus = null,
    attachmentError = null,
    lateResult = false,
    terminal = false
  } = {}) {
    const cleanJobId = sanitizeShortLabel(jobId, 80);
    const cleanStatus = sanitizeStatus(status);
    const isTerminal = terminal === true;

    if (isTerminal && cleanJobId && cleanStatus) {
      if (terminalKeys.has(terminalDedupKey(cleanJobId, cleanStatus))) {
        return null;
      }
    }

    const nowDate = currentNowDate();
    const nextCursor = latestCursor + 1;
    const rawEvent = {
      cursor: nextCursor,
      eventId: `evt_${randomBytes(8).toString('hex')}`,
      eventType: eventType || (cleanStatus ? `job.${cleanStatus}` : 'job.updated'),
      jobId: cleanJobId,
      taskId,
      conversationId,
      taskName,
      channel,
      status: cleanStatus,
      delivery: sanitizeDelivery(delivery),
      errorCode,
      errorMessage,
      textPreview,
      attachments,
      attachmentStatus,
      attachmentError,
      terminal: isTerminal,
      timestamp: nowDate.toISOString(),
      ...(lateResult === true ? { lateResult: true } : {})
    };
    const event = sanitizeEvent(rawEvent, maxPreviewChars);

    const nextState = computePrunedState([...events, event], nextCursor, minCursor, nowDate.getTime());

    // Terminal-first durability: persist atomically BEFORE updating memory or waking waiters.
    persistState({ ...nextState, activeAttention });

    latestCursor = nextState.latestCursor;
    minCursor = nextState.minCursor;
    events = nextState.events;
    rebuildIndexes();

    notifyWaiters(event);

    return event;
  }

  function publishAttention({
    reasonCode,
    severity = 'warning',
    source,
    scope = null,
    jobId = null,
    channel = null,
    taskName = null
  } = {}) {
    if (!ATTENTION_REASON_CODES.has(reasonCode)) return null;
    if (!ATTENTION_SEVERITIES.has(severity)) return null;
    if (!ATTENTION_SOURCES.has(source)) return null;

    const cleanScope = sanitizeRouteScope(scope);
    const key = attentionDedupKey(source, reasonCode, cleanScope);
    if (activeAttention.has(key)) return null;

    const nowDate = currentNowDate();
    const timestamp = nowDate.toISOString();
    const nextCursor = latestCursor + 1;
    const event = sanitizeAttentionEvent({
      cursor: nextCursor,
      eventId: `evt_${randomBytes(8).toString('hex')}`,
      eventType: 'bridge.needs_attention',
      reasonCode,
      severity,
      source,
      ...(cleanScope ? { scope: cleanScope } : {}),
      jobId,
      channel,
      taskName,
      timestamp
    });
    if (!event) return null;

    const nextActive = new Map(activeAttention);
    if (nextActive.size >= MAX_ACTIVE_ATTENTION_ENTRIES) {
      const oldestKey = nextActive.keys().next().value;
      if (oldestKey !== undefined) nextActive.delete(oldestKey);
    }
    nextActive.set(
      key,
      Object.freeze({
        source: event.source,
        reasonCode: event.reasonCode,
        severity: event.severity,
        ...(cleanScope ? { scope: cleanScope } : {}),
        jobId: event.jobId,
        channel: event.channel,
        taskName: event.taskName,
        since: timestamp
      })
    );

    const nextState = computePrunedState([...events, event], nextCursor, minCursor, nowDate.getTime());
    persistState({ ...nextState, activeAttention: nextActive });

    latestCursor = nextState.latestCursor;
    minCursor = nextState.minCursor;
    events = nextState.events;
    activeAttention = nextActive;
    rebuildIndexes();

    notifyWaiters(event);
    return event;
  }

  function resolveAttention({
    source,
    reasonCode = null,
    scope = null,
    severity = 'info',
    jobId = null,
    channel = null,
    taskName = null
  } = {}) {
    if (!ATTENTION_SOURCES.has(source)) return [];
    if (reasonCode !== null && !ATTENTION_REASON_CODES.has(reasonCode)) return [];
    if (!ATTENTION_SEVERITIES.has(severity)) return [];

    const cleanScope = sanitizeRouteScope(scope);
    const matchedKeys = [];
    if (reasonCode !== null) {
      const key = attentionDedupKey(source, reasonCode, cleanScope);
      if (activeAttention.has(key)) matchedKeys.push(key);
    } else {
      for (const [key, entry] of activeAttention) {
        if (entry.source !== source) continue;
        // Scoped entries only clear when the exact same scope is verified clean.
        if (entry.scope) {
          if (cleanScope && entry.scope === cleanScope) matchedKeys.push(key);
        } else {
          matchedKeys.push(key);
        }
      }
    }
    if (matchedKeys.length === 0) return [];

    const nowDate = currentNowDate();
    const timestamp = nowDate.toISOString();
    const nextActive = new Map(activeAttention);
    const appended = [];
    let nextCursor = latestCursor;

    for (const key of matchedKeys) {
      const entry = nextActive.get(key);
      if (!entry) continue;
      nextActive.delete(key);
      nextCursor += 1;
      const evt = sanitizeAttentionEvent({
        cursor: nextCursor,
        eventId: `evt_${randomBytes(8).toString('hex')}`,
        eventType: 'bridge.recovered',
        reasonCode: entry.reasonCode,
        severity,
        source: entry.source,
        ...(entry.scope ? { scope: entry.scope } : {}),
        jobId: jobId ?? null,
        channel: channel ?? entry.channel ?? null,
        taskName: taskName ?? entry.taskName ?? null,
        timestamp
      });
      if (evt) appended.push(evt);
    }

    if (appended.length === 0) return [];

    const nextState = computePrunedState([...events, ...appended], nextCursor, minCursor, nowDate.getTime());
    persistState({ ...nextState, activeAttention: nextActive });

    latestCursor = nextState.latestCursor;
    minCursor = nextState.minCursor;
    events = nextState.events;
    activeAttention = nextActive;
    rebuildIndexes();

    notifyWaiters(appended[appended.length - 1]);
    return appended;
  }

  function getActiveAttention() {
    return [...activeAttention.values()];
  }

  function getEventsSince(since = 0, limit = DEFAULT_MAX_RETURN_EVENTS) {
    applyPrune();
    const safeSince = Number.isInteger(since) && since >= 0 ? since : 0;
    if (isCursorExpiredFor(safeSince, minCursor)) {
      throw createCursorExpiredError(minCursor, latestCursor);
    }
    return readEventsSinceUnchecked(safeSince, limit);
  }

  function waitForEvents({
    since = 0,
    timeoutMs = 25_000,
    limit = DEFAULT_MAX_RETURN_EVENTS,
    signal,
    onWaitStart
  } = {}) {
    applyPrune();
    const safeSince = Number.isInteger(since) && since >= 0 ? since : 0;
    if (isCursorExpiredFor(safeSince, minCursor)) {
      return Promise.reject(createCursorExpiredError(minCursor, latestCursor));
    }
    const immediate = readEventsSinceUnchecked(safeSince, limit);
    if (immediate.length > 0) {
      return Promise.resolve(formatWaitResponse({ matched: immediate, timedOut: false }));
    }
    if (signal?.aborted || timeoutMs <= 0) {
      return Promise.resolve(formatWaitResponse({ matched: [], timedOut: false }));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let timer;

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        waiters.delete(waiter);
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const finish = (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onAbort = () => {
        finish(formatWaitResponse({ matched: [], timedOut: false }));
      };

      const waiter = {
        onEvent() {
          if (isCursorExpiredFor(safeSince, minCursor)) {
            fail(createCursorExpiredError(minCursor, latestCursor));
            return;
          }
          const matched = readEventsSinceUnchecked(safeSince, limit);
          if (matched.length > 0) {
            finish(formatWaitResponse({ matched, timedOut: false }));
          }
        },
        abort() {
          finish(formatWaitResponse({ matched: [], timedOut: false }));
        }
      };

      waiters.add(waiter);
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (typeof onWaitStart === 'function') {
        try {
          onWaitStart();
        } catch {
          // Fail-open: never break long-poll waits because of background health checks.
        }
      }
      if (!settled) {
        timer = setTimeout(() => {
          finish(formatWaitResponse({ matched: [], timedOut: true }));
        }, timeoutMs);
      }
    });
  }

  function abortAllWaiters() {
    const activeWaiters = [...waiters];
    for (const waiter of activeWaiters) {
      waiter.abort();
    }
  }

  return {
    eventsPath,
    load,
    publish,
    publishAttention,
    resolveAttention,
    getActiveAttention,
    getLatestCursor: () => latestCursor,
    getMinCursor: () => minCursor,
    getEventsSince,
    waitForEvents,
    abortAllWaiters
  };
}
