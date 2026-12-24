import {
  chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, readSync, unlinkSync
} from 'node:fs';
import { join } from 'node:path';
import { getBridgeConfigDir } from './bridge-config.mjs';
import {
  DEFAULT_MAX_ERROR_CHARS,
  sanitizeAttachmentMetadata,
  sanitizeAttentionLabel,
  sanitizeConversationId,
  sanitizeSafeText,
  writeFileAtomic0600
} from './event-bus.mjs';
import { DEFAULT_JOB_MAX_ENTRIES, DEFAULT_JOB_RETENTION_DAYS } from './job-store.mjs';

export const JOB_ID_RE = /^job_[a-f0-9]{16}$|^req_[a-zA-Z0-9_-]{6,64}$/;
export const MAX_RESULT_TEXT_BYTES = 2 * 1024 * 1024;

export function resolveJobResultsDir(options = {}) {
  for (const dir of [options.jobResultsDir, options.resultsDir]) {
    if (typeof dir === 'string' && dir.trim()) return dir.trim();
  }
  if (options.ephemeral && !options.configDir && !options.authDir) return null;
  return join(getBridgeConfigDir(options), 'job-results');
}

function metadata(job) {
  return {
    jobId: job.jobId,
    status: 'done',
    delivery: 'sent',
    conversationId: sanitizeConversationId(job.conversationId),
    attachments: sanitizeAttachmentMetadata(job.attachments),
    attachmentStatus: sanitizeAttentionLabel(job.attachmentStatus, 32),
    attachmentError: sanitizeAttentionLabel(sanitizeSafeText(job.attachmentError), DEFAULT_MAX_ERROR_CHARS),
    ...(job.lateResult === true ? { lateResult: true } : {})
  };
}

// Buffer.write stops before an incomplete UTF-8 sequence, even for astral characters.
function cappedText(text) {
  const bytes = Buffer.allocUnsafe(MAX_RESULT_TEXT_BYTES);
  const written = bytes.write(text, 'utf8');
  return bytes.toString('utf8', 0, written);
}

export function createJobResultStore(options = {}) {
  const dir = resolveJobResultsDir(options);
  const maxEntries = [options.jobMaxEntries, options.maxEntries]
    .find((n) => Number.isInteger(n) && n > 0) ?? DEFAULT_JOB_MAX_ENTRIES;
  const retentionMs = Number.isFinite(options.jobRetentionMs) && options.jobRetentionMs >= 0
    ? options.jobRetentionMs
    : (Number.isFinite(options.jobRetentionDays) && options.jobRetentionDays >= 0
        ? options.jobRetentionDays : DEFAULT_JOB_RETENTION_DAYS) * 86_400_000;
  const now = () => typeof options.now === 'function' ? new Date(options.now()).getTime() : Date.now();
  // Disk-backed daemons keep only timestamps in memory, never the entire result corpus.
  const timestamps = new Map();
  const memory = new Map();
  const pathFor = (jobId) => join(dir, `${jobId}.json`);

  function checkDirectory(create = false) {
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory()) throw new Error('Invalid job results directory');
    if ((stat.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
  }

  function read(jobId, headerOnly = false) {
    if (!dir) return memory.get(jobId) ?? null;
    let fd;
    try {
      fd = openSync(pathFor(jobId), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      // Reject symlinks, special files and implausibly large/corrupt JSON.
      if (!stat.isFile() || stat.size > 6 * MAX_RESULT_TEXT_BYTES + 1024 * 1024) return null;
      if (headerOnly) {
        // savedAt is written first so restart needn't parse up to 500 × 2 MiB of replies.
        const header = Buffer.alloc(64);
        readSync(fd, header, 0, header.length, 0);
        const savedAt = /^\{"savedAt":"([^"]+)",/.exec(header.toString('utf8'))?.[1];
        if (savedAt && Number.isFinite(Date.parse(savedAt))) return { savedAt };
      }
      const raw = JSON.parse(readFileSync(fd, 'utf8'));
      if (raw?.jobId !== jobId || raw.status !== 'done' || raw.delivery !== 'sent' ||
          typeof raw.text !== 'string' || !raw.text || typeof raw.savedAt !== 'string' ||
          !Number.isFinite(Date.parse(raw.savedAt)) || !Number.isSafeInteger(raw.textLength) ||
          !Number.isSafeInteger(raw.textBytes) || raw.truncated !== (raw.textBytes > MAX_RESULT_TEXT_BYTES)) {
        return null;
      }
      const bytes = Buffer.byteLength(raw.text);
      if (bytes > MAX_RESULT_TEXT_BYTES || (raw.truncated
        ? raw.textLength <= raw.text.length || bytes < MAX_RESULT_TEXT_BYTES - 3
        : raw.textLength !== raw.text.length || raw.textBytes !== bytes)) return null;
      return {
        ...metadata(raw),
        text: raw.text,
        textLength: raw.textLength,
        textBytes: raw.textBytes,
        truncated: raw.truncated,
        savedAt: raw.savedAt
      };
    } catch {
      // A missing or corrupt result must not affect other jobs or prevent startup.
      return null;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  function prune() {
    const cutoff = now() - retentionMs;
    const sorted = [...timestamps].sort((a, b) => a[1] - b[1]);
    for (const [jobId, time] of sorted) {
      if (time >= cutoff && timestamps.size <= maxEntries) break;
      if (dir) {
        try {
          unlinkSync(pathFor(jobId));
        } catch {
          // Never serve expired data even if cleanup must wait for the next load.
        }
      }
      timestamps.delete(jobId);
      memory.delete(jobId);
    }
  }

  function load() {
    if (!dir) return;
    timestamps.clear();
    try {
      checkDirectory(true);
      for (const file of readdirSync(dir, { withFileTypes: true })) {
        if (!file.isFile() || !file.name.endsWith('.json')) continue;
        const jobId = file.name.slice(0, -5);
        if (!JOB_ID_RE.test(jobId)) continue;
        const result = read(jobId, true);
        if (result) timestamps.set(jobId, Date.parse(result.savedAt));
      }
      prune();
    } catch {
      // A directory failure must not prevent daemon startup. Retry on the next save.
    }
  }

  function save(job, finalText) {
    if (typeof job?.jobId !== 'string' || !JOB_ID_RE.test(job.jobId) ||
        job.status !== 'done' || job.delivery !== 'sent' ||
        typeof finalText !== 'string' || !finalText) return;
    const time = now();
    const textBytes = Buffer.byteLength(finalText);
    const truncated = textBytes > MAX_RESULT_TEXT_BYTES;
    const result = {
      savedAt: new Date(time).toISOString(),
      ...metadata(job),
      text: truncated ? cappedText(finalText) : finalText,
      textLength: finalText.length,
      textBytes,
      truncated
    };
    if (dir) {
      checkDirectory(true);
      writeFileAtomic0600(pathFor(job.jobId), `${JSON.stringify(result)}\n`);
    } else {
      memory.set(job.jobId, result);
    }
    timestamps.delete(job.jobId);
    timestamps.set(job.jobId, time);
    prune();
  }

  function getByJobId(jobId) {
    if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId) || !timestamps.has(jobId)) return null;
    if (dir) {
      try {
        checkDirectory();
      } catch {
        return null;
      }
    }
    prune();
    return timestamps.has(jobId) ? read(jobId) : null;
  }

  load();
  return { dir, load, save, getByJobId };
}
