import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Non-sensitive bridge configuration (separate from Token credentials in
 * auth.json). Currently stores only `publicBaseUrl`, used to build attachment
 * download URLs that are reachable by remote callers such as Muse through the
 * existing Tailscale Serve port.
 */
export function getBridgeConfigDir(options = {}) {
  return (
    options.configDir ||
    options.authDir ||
    process.env.GEMINI_BRIDGE_CONFIG_DIR ||
    process.env.GEMINI_BRIDGE_HOME ||
    join(homedir(), '.gemini-web-bridge')
  );
}

export function getBridgeConfigPath(options = {}) {
  if (typeof options.configPath === 'string' && options.configPath.trim()) {
    return options.configPath.trim();
  }
  if (typeof process.env.GEMINI_BRIDGE_CONFIG_PATH === 'string' && process.env.GEMINI_BRIDGE_CONFIG_PATH.trim()) {
    return process.env.GEMINI_BRIDGE_CONFIG_PATH.trim();
  }
  return join(getBridgeConfigDir(options), 'config.json');
}

export function normalizePublicBaseUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    if (parsed.username || parsed.password) return '';
    return trimmed.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function loadBridgeConfig(options = {}) {
  const filePath = getBridgeConfigPath(options);
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const config = {};
    const publicBaseUrl = normalizePublicBaseUrl(parsed.publicBaseUrl);
    if (publicBaseUrl) config.publicBaseUrl = publicBaseUrl;
    return config;
  } catch {
    return {};
  }
}

export function saveBridgeConfig(updates = {}, options = {}) {
  const filePath = getBridgeConfigPath(options);
  const publicBaseUrl = normalizePublicBaseUrl(updates?.publicBaseUrl);
  const config = {};
  if (publicBaseUrl) config.publicBaseUrl = publicBaseUrl;
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // ignore chmod failures on non-POSIX filesystems
  }
  return config;
}

/**
 * Precedence: explicit option > environment variable > persisted config file.
 */
export function resolvePublicBaseUrl(options = {}) {
  const fromOption = normalizePublicBaseUrl(options.publicBaseUrl);
  if (fromOption) return fromOption;
  const fromEnv = normalizePublicBaseUrl(process.env.GEMINI_BRIDGE_PUBLIC_BASE_URL);
  if (fromEnv) return fromEnv;
  return normalizePublicBaseUrl(loadBridgeConfig(options).publicBaseUrl);
}

/**
 * When a caller explicitly starts the daemon with GEMINI_BRIDGE_PUBLIC_BASE_URL,
 * persist that non-sensitive value so later MCP auto-starts without the
 * environment variable keep producing reachable attachment URLs.
 */
export function persistPublicBaseUrlFromEnv(options = {}) {
  const envUrl = normalizePublicBaseUrl(process.env.GEMINI_BRIDGE_PUBLIC_BASE_URL);
  if (!envUrl) return null;
  try {
    const existing = loadBridgeConfig(options);
    if (existing.publicBaseUrl === envUrl) return existing;
    return saveBridgeConfig({ publicBaseUrl: envUrl }, options);
  } catch {
    return null;
  }
}
