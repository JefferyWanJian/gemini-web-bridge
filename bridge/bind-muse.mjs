import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { getBridgeConfigDir } from './bridge-config.mjs';
import { museTasks, parseRoute } from './conversations.mjs';

// Run with dispatch paused. Never read authentication or print conversation IDs.
export function mergeMuseBindings(values, options = {}) {
  const names = Object.values(museTasks);
  if (!values || Object.keys(values).length !== names.length ||
      !names.every(name => typeof values[name] === 'string')) throw new Error('EXPECTED_THREE_TASKS');
  const ids = names.map(name => parseRoute({ conversation: values[name] }).id);
  if (new Set(ids).size !== names.length) throw new Error('DUPLICATE_TARGET');
  const dir = getBridgeConfigDir(options);
  const path = join(dir, 'conversations.json');
  const old = existsSync(path) ? readFileSync(path, 'utf8') : null;
  const map = old === null ? {} : JSON.parse(old);
  if (!map || Array.isArray(map) || typeof map !== 'object') throw new Error('INVALID_MAP');
  const merged = { ...map, ...values };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const suffix = randomUUID();
  const write = (file, data) => writeFileSync(file, data, { mode: 0o600, flag: 'wx', flush: true });
  if (old !== null) write(path + '.backup-' + suffix, old);
  const tmp = path + '.tmp-' + suffix;
  write(tmp, JSON.stringify(merged, null, 2) + '\n');
  if ((existsSync(path) ? readFileSync(path, 'utf8') : null) !== old) throw new Error('MAP_CHANGED');
  renameSync(tmp, path);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    mergeMuseBindings(JSON.parse(readFileSync(0, 'utf8')));
    console.log('Three Muse mappings saved.');
  } catch {
    console.error('Mapping update failed. Check all three names, distinct targets and configuration directory.');
    process.exitCode = 1;
  }
}
