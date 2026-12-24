import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 18765;

export function getAuthDir(customDir) {
  return customDir || process.env.GEMINI_BRIDGE_HOME || join(homedir(), '.gemini-web-bridge');
}

export function getAuthFilePath(customDir) {
  return join(getAuthDir(customDir), 'auth.json');
}

export function ensureAuthConfig(options = {}) {
  const host = DEFAULT_HOST;
  const envPort = Number.parseInt(process.env.GEMINI_BRIDGE_PORT || '', 10);
  const envToken = (process.env.GEMINI_BRIDGE_TOKEN || '').trim();
  const dir = getAuthDir(options.authDir);
  const filePath = getAuthFilePath(options.authDir);

  let rawSaved = null;
  let saved = null;
  let savedMode = null;
  if (existsSync(filePath)) {
    try {
      rawSaved = readFileSync(filePath, 'utf8');
      saved = JSON.parse(rawSaved);
    } catch {
      saved = null;
    }
    try {
      savedMode = statSync(filePath).mode & 0o777;
    } catch {
      savedMode = null;
    }
  }

  if (options.readOnly && !envToken && !(typeof saved?.token === 'string' && saved.token.trim())) {
    throw new Error('Bridge credential unavailable. Check auth.json and retry.');
  }

  const port =
    Number.isInteger(options.port) && options.port >= 0
      ? options.port
      : Number.isInteger(envPort) && envPort > 0
        ? envPort
        : Number.isInteger(saved?.port) && saved.port > 0
          ? saved.port
          : DEFAULT_PORT;

  const token =
    (typeof options.token === 'string' && options.token.trim()) ||
    envToken ||
    (typeof saved?.token === 'string' && saved.token.trim()) ||
    randomBytes(24).toString('hex');

  const config = { host, port, token };

  if (!options.ephemeral && !options.readOnly) {
    const serialized = `${JSON.stringify(config, null, 2)}\n`;
    if (rawSaved === serialized) {
      if (savedMode !== 0o600) {
        try {
          chmodSync(filePath, 0o600);
        } catch {
          // ignore chmod failures on non-POSIX filesystems
        }
      }
    } else {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
      try {
        writeFileSync(tmpPath, serialized, { mode: 0o600 });
        try {
          chmodSync(tmpPath, 0o600);
        } catch {
          // ignore chmod failures on non-POSIX filesystems
        }
        renameSync(tmpPath, filePath);
      } catch (err) {
        try {
          if (existsSync(tmpPath)) unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failures
        }
        throw err;
      }
    }
  }

  return { ...config, authFilePath: filePath };
}
