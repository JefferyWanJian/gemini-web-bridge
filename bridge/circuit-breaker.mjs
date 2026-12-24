import { sanitizeShortLabel } from './event-bus.mjs';

export const DEFAULT_BREAKER_WINDOW_MS = 60 * 60 * 1000;

function parseOptionalPositiveInt(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isInteger(parsed) && parsed >= 1 ? parsed : null;
  }
  return null;
}

export function normalizeBreakerSource(source) {
  return sanitizeShortLabel(source, 64) || 'default';
}

export function createCircuitBreaker(options = {}) {
  const maxJobsPerHour = parseOptionalPositiveInt(
    options.maxJobsPerHour !== undefined
      ? options.maxJobsPerHour
      : process.env.GEMINI_BRIDGE_MAX_JOBS_PER_HOUR
  );
  const maxJobsPerSourcePerHour = parseOptionalPositiveInt(
    options.maxJobsPerSourcePerHour !== undefined
      ? options.maxJobsPerSourcePerHour
      : process.env.GEMINI_BRIDGE_MAX_JOBS_PER_SOURCE_PER_HOUR
  );
  const windowMs =
    parseOptionalPositiveInt(
      options.windowMs !== undefined
        ? options.windowMs
        : process.env.GEMINI_BRIDGE_BREAKER_WINDOW_MS
    ) ?? DEFAULT_BREAKER_WINDOW_MS;
  const nowFn =
    typeof options.now === 'function'
      ? () => {
          const val = options.now();
          return val instanceof Date ? val.getTime() : Number(val);
        }
      : () => Date.now();

  const enabled = maxJobsPerHour !== null || maxJobsPerSourcePerHour !== null;
  const globalTimestamps = [];
  const sourceTimestamps = new Map();
  let wasOpen = false;

  function pruneArray(list, cutoff) {
    let drop = 0;
    while (drop < list.length && list[drop] <= cutoff) {
      drop += 1;
    }
    if (drop > 0) {
      list.splice(0, drop);
    }
  }

  function prune(nowMs) {
    const cutoff = nowMs - windowMs;
    pruneArray(globalTimestamps, cutoff);
    for (const [key, list] of sourceTimestamps) {
      pruneArray(list, cutoff);
      if (list.length === 0) {
        sourceTimestamps.delete(key);
      }
    }
  }

  function computeRetry(list, nowMs) {
    const oldest = list[0] ?? nowMs;
    const retryAfterMs = Math.max(0, oldest + windowMs - nowMs);
    const retryAfterSec = Math.max(1, Math.ceil(retryAfterMs / 1000));
    return { retryAfterMs, retryAfterSec };
  }

  function checkAndRecord({ source } = {}) {
    const nowMs = nowFn();
    if (!enabled) {
      return { allowed: true, recovered: false, scope: null };
    }
    prune(nowMs);
    const sourceKey = normalizeBreakerSource(source);

    if (maxJobsPerHour !== null && globalTimestamps.length >= maxJobsPerHour) {
      wasOpen = true;
      const retry = computeRetry(globalTimestamps, nowMs);
      return {
        allowed: false,
        scope: 'global',
        source: sourceKey,
        limit: maxJobsPerHour,
        count: globalTimestamps.length,
        windowMs,
        ...retry
      };
    }

    if (maxJobsPerSourcePerHour !== null) {
      const bucket = sourceTimestamps.get(sourceKey) || [];
      if (bucket.length >= maxJobsPerSourcePerHour) {
        wasOpen = true;
        const retry = computeRetry(bucket, nowMs);
        return {
          allowed: false,
          scope: 'source',
          source: sourceKey,
          limit: maxJobsPerSourcePerHour,
          count: bucket.length,
          windowMs,
          ...retry
        };
      }
      bucket.push(nowMs);
      sourceTimestamps.set(sourceKey, bucket);
    }

    if (maxJobsPerHour !== null) {
      globalTimestamps.push(nowMs);
    }

    let recovered = false;
    if (wasOpen) {
      const stillGlobalOpen = maxJobsPerHour !== null && globalTimestamps.length >= maxJobsPerHour;
      const stillAnySourceOpen =
        maxJobsPerSourcePerHour !== null &&
        [...sourceTimestamps.values()].some((b) => b.length >= maxJobsPerSourcePerHour);
      if (!stillGlobalOpen && !stillAnySourceOpen) {
        wasOpen = false;
        recovered = true;
      }
    }

    return { allowed: true, recovered, scope: null };
  }

  function getStatus() {
    const nowMs = nowFn();
    prune(nowMs);
    const globalOpen = maxJobsPerHour !== null && globalTimestamps.length >= maxJobsPerHour;
    const openSources = [];
    if (maxJobsPerSourcePerHour !== null) {
      for (const [source, list] of sourceTimestamps) {
        if (list.length >= maxJobsPerSourcePerHour) {
          const retry = computeRetry(list, nowMs);
          openSources.push({
            source,
            count: list.length,
            limit: maxJobsPerSourcePerHour,
            retryAfterSec: retry.retryAfterSec
          });
        }
      }
    }
    return {
      enabled,
      open: enabled && (globalOpen || openSources.length > 0),
      windowMs,
      maxJobsPerHour,
      maxJobsPerSourcePerHour,
      globalCount: maxJobsPerHour !== null ? globalTimestamps.length : 0,
      ...(globalOpen ? { globalRetryAfterSec: computeRetry(globalTimestamps, nowMs).retryAfterSec } : {}),
      openSources
    };
  }

  return {
    enabled,
    windowMs,
    maxJobsPerHour,
    maxJobsPerSourcePerHour,
    checkAndRecord,
    getStatus
  };
}
