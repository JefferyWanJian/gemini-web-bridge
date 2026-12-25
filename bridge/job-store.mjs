import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getBridgeConfigDir } from './bridge-config.mjs';
import {
  DEFAULT_MAX_ERROR_CHARS,
  DEFAULT_MAX_PREVIEW_CHARS,
  sanitizeAttachmentMetadata,
  sanitizeConversationId,
  sanitizeDelivery,
  sanitizeRouteScope,
  sanitizeSafeText,
  sanitizeShortLabel,
  sanitizeStatus,
  truncatePreview,
  writeFileAtomic0600
} from './event-bus.mjs';

export const DEFAULT_JOB_MAX_ENTRIES = 500;
export const DEFAULT_JOB_RETENTION_DAYS = 7;
export const DEFAULT_LIST_JOBS_LIMIT = 50;
export const MAX_LIST_JOBS_LIMIT = 100;
const JOB_STORE_VERSION = 1;

const ACTIVE_JOB_STATUSES = new Set(['queued', 'started']);

function toTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function sanitizeCursor(value) {
  return Number.isInteger(value) && value >= 1 ? value : null;
}

function sanitizeIdempotencyKey(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 128);
}

function sanitizeJobRecord(raw, maxPreviewChars = DEFAULT_MAX_PREVIEW_CHARS) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const jobId = sanitizeShortLabel(raw.jobId, 80);
  const status = sanitizeStatus(raw.status);
  if (!jobId || !status) return null;
  const createdAt =
    typeof raw.createdAt === 'string' && toTimestampMs(raw.createdAt) !== null
      ? raw.createdAt
      : new Date(0).toISOString();
  const updatedAt =
    typeof raw.updatedAt === 'string' && toTimestampMs(raw.updatedAt) !== null
      ? raw.updatedAt
      : createdAt;

  const record = {
    jobId,
    requestId: sanitizeShortLabel(raw.requestId, 80),
    taskId: sanitizeShortLabel(raw.taskId, 80),
    status,
    delivery: sanitizeDelivery(raw.delivery),
    channel: sanitizeShortLabel(raw.channel, 64),
    taskName: sanitizeShortLabel(raw.taskName, 128),
    conversationId: sanitizeConversationId(raw.conversationId),
    createdAt,
    updatedAt,
    errorCode: sanitizeShortLabel(raw.errorCode, 64),
    errorMessage: sanitizeSafeText(raw.errorMessage, DEFAULT_MAX_ERROR_CHARS),
    replyPreview: truncatePreview(raw.replyPreview, maxPreviewChars),
    attachments: sanitizeAttachmentMetadata(raw.attachments),
    attachmentStatus: sanitizeShortLabel(raw.attachmentStatus, 32),
    attachmentError: sanitizeSafeText(raw.attachmentError, DEFAULT_MAX_ERROR_CHARS),
    idempotencyKey: sanitizeIdempotencyKey(raw.idempotencyKey),
    cursor: sanitizeCursor(raw.cursor),
    terminalCursor: sanitizeCursor(raw.terminalCursor)
  };
  const routeScope = sanitizeRouteScope(raw.routeScope);
  if (routeScope) {
    record.routeScope = routeScope;
  }
  if (raw.lateResult === true) {
    record.lateResult = true;
  }
  return record;
}

/**
 * Public strict-whitelist projection for GET /v1/jobs and GET /v1/jobs/:jobId.
 * Never includes prompt text, base64 payloads, tokens, or filesystem paths.
 */
export function projectJob(record) {
  if (!record) return null;
  const out = {
    jobId: record.jobId,
    taskId: record.taskId ?? null,
    status: record.status,
    delivery: record.delivery ?? null,
    channel: record.channel ?? null,
    taskName: record.taskName ?? null,
    conversationId: record.conversationId ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    errorCode: record.errorCode ?? null,
    errorMessage: record.errorMessage ?? null,
    replyPreview: record.replyPreview ?? null,
    attachments: sanitizeAttachmentMetadata(record.attachments),
    attachmentStatus: record.attachmentStatus ?? null,
    attachmentError: record.attachmentError ?? null,
    idempotencyKey: record.idempotencyKey ?? null,
    cursor: record.cursor ?? null,
    terminalCursor: record.terminalCursor ?? null
  };
  if (record.routeScope) {
    out.routeScope = record.routeScope;
  }
  if (record.lateResult === true) {
    out.lateResult = true;
  }
  return out;
}

export function resolveJobsPath(options = {}) {
  if (typeof options.jobsPath === 'string' && options.jobsPath.trim()) {
    return options.jobsPath.trim();
  }
  if (options.jobsPath === null) return null;
  if (options.ephemeral && !options.configDir && !options.authDir) return null;
  return join(getBridgeConfigDir(options), 'jobs.json');
}

export function createJobStore(options = {}) {
  const jobsPath = resolveJobsPath(options);
  const maxEntries =
    Number.isInteger(options.jobMaxEntries) && options.jobMaxEntries >= 1
      ? options.jobMaxEntries
      : Number.isInteger(options.maxEntries) && options.maxEntries >= 1
        ? options.maxEntries
        : DEFAULT_JOB_MAX_ENTRIES;
  const retentionMs =
    Number.isFinite(options.jobRetentionMs) && options.jobRetentionMs >= 0
      ? options.jobRetentionMs
      : (Number.isFinite(options.jobRetentionDays) && options.jobRetentionDays >= 0
          ? options.jobRetentionDays
          : DEFAULT_JOB_RETENTION_DAYS) *
        24 *
        60 *
        60 *
        1000;
  const maxPreviewChars =
    Number.isInteger(options.maxPreviewChars) && options.maxPreviewChars > 0
      ? options.maxPreviewChars
      : DEFAULT_MAX_PREVIEW_CHARS;
  const nowFn = typeof options.now === 'function' ? options.now : () => new Date();

  const entries = new Map();
  const idempotencyIndex = new Map();
  const requestIdIndex = new Map();
  const taskIdIndex = new Map();

  function currentNowDate() {
    const val = nowFn();
    return val instanceof Date ? val : new Date(val);
  }

  function rebuildIndexes() {
    idempotencyIndex.clear();
    requestIdIndex.clear();
    taskIdIndex.clear();
    for (const [jobId, record] of entries) {
      if (record.idempotencyKey) {
        idempotencyIndex.set(record.idempotencyKey, jobId);
      }
      if (record.requestId) {
        requestIdIndex.set(record.requestId, jobId);
      }
      if (record.taskId) {
        taskIdIndex.set(record.taskId, jobId);
      }
    }
  }

  function pruneInMemory() {
    const cutoff = currentNowDate().getTime() - retentionMs;
    let changed = false;

    for (const [jobId, record] of entries) {
      const updatedMs = toTimestampMs(record.updatedAt) ?? 0;
      const createdMs = toTimestampMs(record.createdAt) ?? 0;
      if (updatedMs < cutoff && createdMs < cutoff && !ACTIVE_JOB_STATUSES.has(record.status)) {
        entries.delete(jobId);
        changed = true;
      }
    }

    if (entries.size > maxEntries) {
      const sorted = [...entries.values()].sort((a, b) => {
        const aActive = ACTIVE_JOB_STATUSES.has(a.status) ? 1 : 0;
        const bActive = ACTIVE_JOB_STATUSES.has(b.status) ? 1 : 0;
        if (aActive !== bActive) return aActive - bActive;
        const aUp = toTimestampMs(a.updatedAt) ?? 0;
        const bUp = toTimestampMs(b.updatedAt) ?? 0;
        if (aUp !== bUp) return aUp - bUp;
        const aCr = toTimestampMs(a.createdAt) ?? 0;
        const bCr = toTimestampMs(b.createdAt) ?? 0;
        return aCr - bCr;
      });
      const dropCount = entries.size - maxEntries;
      for (let i = 0; i < dropCount; i += 1) {
        entries.delete(sorted[i].jobId);
        changed = true;
      }
    }

    if (changed) {
      rebuildIndexes();
    }
    return changed;
  }

  function persist() {
    if (!jobsPath) return;
    const payload = {
      version: JOB_STORE_VERSION,
      entries: [...entries.values()]
    };
    writeFileAtomic0600(jobsPath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  function load() {
    entries.clear();
    idempotencyIndex.clear();
    requestIdIndex.clear();
    taskIdIndex.clear();

    if (!jobsPath) return;

    let raw;
    try {
      raw = readFileSync(jobsPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      throw new Error(`Failed to read job store: ${err?.code || 'ERROR'}`);
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('Failed to parse job store JSON');
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.entries)) {
      throw new Error('Invalid job store schema');
    }

    for (const item of parsed.entries) {
      const clean = sanitizeJobRecord(item, maxPreviewChars);
      if (clean) {
        entries.set(clean.jobId, clean);
      }
    }
    rebuildIndexes();
    if (pruneInMemory()) {
      persist();
    }
  }

  if (jobsPath) {
    load();
  }

  function upsert(record) {
    const clean = sanitizeJobRecord(record, maxPreviewChars);
    if (!clean) {
      throw new Error('Invalid job record');
    }
    entries.set(clean.jobId, clean);
    rebuildIndexes();
    pruneInMemory();
    persist();
    return projectJob(entries.get(clean.jobId) || clean);
  }

  function create(record) {
    const nowIso = currentNowDate().toISOString();
    return upsert({
      ...record,
      createdAt: record.createdAt || nowIso,
      updatedAt: record.updatedAt || nowIso
    });
  }

  function update(jobId, patch = {}) {
    const existing = entries.get(jobId);
    if (!existing) return null;
    const nowIso = currentNowDate().toISOString();
    const merged = {
      ...existing,
      ...patch,
      jobId: existing.jobId,
      createdAt: existing.createdAt,
      updatedAt: patch.updatedAt || nowIso
    };
    return upsert(merged);
  }

  function getByJobId(jobId) {
    if (typeof jobId !== 'string' || !jobId) return null;
    pruneInMemory();
    const record = entries.get(jobId);
    return record ? projectJob(record) : null;
  }

  function getByIdempotencyKey(key) {
    const cleanKey = sanitizeIdempotencyKey(key);
    if (!cleanKey) return null;
    pruneInMemory();
    const jobId = idempotencyIndex.get(cleanKey);
    if (!jobId) return null;
    const record = entries.get(jobId);
    return record ? projectJob(record) : null;
  }

  function getByRequestId(requestId) {
    if (typeof requestId !== 'string' || !requestId) return null;
    pruneInMemory();
    const jobId = requestIdIndex.get(requestId);
    if (!jobId) return null;
    const record = entries.get(jobId);
    return record ? projectJob(record) : null;
  }

  function getByTaskId(taskId) {
    if (typeof taskId !== 'string' || !taskId) return null;
    pruneInMemory();
    const jobId = taskIdIndex.get(taskId);
    if (!jobId) return null;
    const record = entries.get(jobId);
    return record ? projectJob(record) : null;
  }

  function listRecent(limit = DEFAULT_LIST_JOBS_LIMIT) {
    pruneInMemory();
    const safeLimit = Number.isInteger(limit)
      ? Math.min(Math.max(limit, 1), MAX_LIST_JOBS_LIMIT)
      : DEFAULT_LIST_JOBS_LIMIT;
    const sorted = [...entries.values()].sort((a, b) => {
      const aUp = toTimestampMs(a.updatedAt) ?? 0;
      const bUp = toTimestampMs(b.updatedAt) ?? 0;
      if (bUp !== aUp) return bUp - aUp;
      const aCr = toTimestampMs(a.createdAt) ?? 0;
      const bCr = toTimestampMs(b.createdAt) ?? 0;
      if (bCr !== aCr) return bCr - aCr;
      return b.jobId > a.jobId ? 1 : b.jobId < a.jobId ? -1 : 0;
    });
    return sorted.slice(0, safeLimit).map((record) => projectJob(record));
  }

  function listUnfinished() {
    const out = [];
    for (const record of entries.values()) {
      if (ACTIVE_JOB_STATUSES.has(record.status)) {
        out.push(projectJob(record));
      }
    }
    return out;
  }

  return {
    jobsPath,
    load,
    create,
    upsert,
    update,
    getByJobId,
    getByIdempotencyKey,
    getByRequestId,
    getByTaskId,
    listRecent,
    listUnfinished
  };
}
