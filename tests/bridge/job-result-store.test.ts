// @vitest-environment node
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { createJobResultStore, MAX_RESULT_TEXT_BYTES }: any = await import('../../bridge/job-result-store.mjs');
const job = { jobId: 'job_abcdef0123456789', status: 'done', delivery: 'sent' };
let dir: string;
let results: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gwb-results-'));
  results = join(dir, 'job-results');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('independent full-text result store', () => {
  it('persists only completed nonempty replies with private permissions and whitelisted metadata', () => {
    const store = createJobResultStore({ configDir: dir });
    store.save({ ...job, status: 'failed' }, 'failed');
    store.save({ ...job, delivery: 'unknown' }, 'unknown');
    store.save(job, '');
    expect(store.getByJobId(job.jobId)).toBeNull();
    store.save({
      ...job, prompt: 'private input', token: 'private value', cookie: 'private cookie',
      conversationId: 'invalid', attachmentStatus: 'ok', lateResult: false,
      attachmentError: 'cannot read /tmp/private',
      attachments: [{
        id: 'att_abcdef', filename: 'picture.png', stored: true, downloadPath: '/attachments/att_abcdef',
        base64: 'SGVsbG8=', path: '/tmp/private', token: 'private value', cookie: 'private cookie'
      }]
    }, '你好🌎');
    const file = join(results, job.jobId + '.json');
    expect(statSync(results).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const raw = readFileSync(file, 'utf8');
    expect(JSON.parse(raw)).toEqual({
      ...job, text: '你好🌎', textLength: 4, textBytes: 10, truncated: false,
      conversationId: null, attachmentStatus: 'ok', attachmentError: null, savedAt: expect.any(String),
      attachments: [{
        id: 'att_abcdef', filename: 'picture.png', stored: true, downloadPath: '/attachments/att_abcdef'
      }]
    });
    store.save({ ...job, lateResult: true }, 'replacement');
    expect(readdirSync(results)).toEqual([job.jobId + '.json']);
    expect(createJobResultStore({ configDir: dir }).getByJobId(job.jobId)).toMatchObject({
      lateResult: true, text: 'replacement'
    });
  });

  it('keeps ephemeral results out of the bridge home unless a directory is explicit', () => {
    vi.stubEnv('GEMINI_BRIDGE_HOME', dir);
    vi.stubEnv('GEMINI_BRIDGE_CONFIG_DIR', dir);
    const store = createJobResultStore({ ephemeral: true });
    store.save(job, 'memory');
    expect(store.dir).toBeNull();
    expect(store.getByJobId(job.jobId)?.text).toBe('memory');
    expect(readdirSync(dir)).toEqual([]);
    for (const key of ['jobResultsDir', 'resultsDir']) {
      const target = join(dir, key);
      createJobResultStore({ ephemeral: true, [key]: target }).save(job, 'explicit');
      expect(existsSync(join(target, job.jobId + '.json'))).toBe(true);
    }
  });

  it('caps at 2 MiB without splitting an emoji or counting its surrogate halves as UTF-8 bytes', () => {
    const store = createJobResultStore({ authDir: dir });
    const limit = 2 * 1024 * 1024;
    expect(MAX_RESULT_TEXT_BYTES).toBe(limit);
    const prefix = 'x'.repeat(limit - 5) + '汉';
    const text = prefix + '🙂尾';
    store.save(job, text);
    const saved = store.getByJobId(job.jobId);
    expect(saved.text === prefix).toBe(true);
    expect(saved.text).not.toContain('\uFFFD');
    expect(Buffer.byteLength(saved.text)).toBe(limit - 2);
    expect(saved.textLength).toBe(text.length);
    expect(saved.textBytes).toBe(Buffer.byteLength(text));
    expect(saved.truncated).toBe(true);
    store.save(job, prefix + 'ab');
    expect(store.getByJobId(job.jobId)).toMatchObject({ textBytes: limit, truncated: false });
  });

  it('prunes the oldest entries and expired files on save, reload and lookup', () => {
    let time = Date.parse('2026-12-01T00:00:00Z');
    const opts = { configDir: dir, now: () => time, jobMaxEntries: 2 };
    const store = createJobResultStore(opts);
    for (const jobId of ['req_AAAAAA', 'req_BBBBBB', 'req_CCCCCC']) {
      time += 1;
      store.save({ ...job, jobId }, 'text');
    }
    expect(readdirSync(results).sort()).toEqual(['req_BBBBBB.json', 'req_CCCCCC.json']);
    const reloaded = createJobResultStore({ ...opts, jobMaxEntries: 1 });
    expect(readdirSync(results)).toEqual(['req_CCCCCC.json']);
    const week = 7 * 86_400_000;
    time += week + 1;
    reloaded.load();
    expect(readdirSync(results)).toEqual([]);
    store.save(job, 'old');
    time += week + 1;
    store.save({ ...job, jobId: 'req_DDDDDD' }, 'new');
    expect(readdirSync(results)).toEqual(['req_DDDDDD.json']);
    time += week + 1;
    expect(store.getByJobId('req_DDDDDD')).toBeNull();
    expect(readdirSync(results)).toEqual([]);
  });

  it('rejects traversal and symlinks, isolates corrupt or missing files and reprojects disk metadata', () => {
    mkdirSync(results);
    const outside = join(dir, 'outside.json');
    writeFileSync(outside, 'untouched');
    const store = createJobResultStore({ configDir: dir });
    for (const jobId of ['../outside', 'req_/../outside', 'req_abcdef\0', 'req_a', 'job_ABCDEF0123456789']) {
      store.save({ ...job, jobId }, 'bad');
      expect(store.getByJobId(jobId)).toBeNull();
    }
    expect(readFileSync(outside, 'utf8')).toBe('untouched');
    expect(readdirSync(results)).toEqual([]);
    store.save(job, 'valid');
    const file = join(results, job.jobId + '.json');
    const record = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...record, prompt: 'unexpected' }));
    writeFileSync(join(results, 'req_broken.json'), '{broken');
    writeFileSync(join(results, 'req_wrongid.json'), JSON.stringify(record));
    writeFileSync(outside, JSON.stringify({ ...record, jobId: 'req_linked' }));
    symlinkSync(outside, join(results, 'req_linked.json'));
    store.load();
    for (const id of ['req_broken', 'req_wrongid', 'req_linked']) expect(store.getByJobId(id)).toBeNull();
    expect(store.getByJobId(job.jobId)).toEqual(record);
    rmSync(file);
    expect(store.getByJobId(job.jobId)).toBeNull();
    symlinkSync(outside, file);
    expect(store.getByJobId(job.jobId)).toBeNull();
  });
});
