import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Non-sensitive bridge configuration (separate from Token credentials in
 * Allowlisted keys:
 *   - `publicBaseUrl`: reachable base URL for attachment downloads
 *   - `defaultNewChatModel`: "helium" | "neon" | null (null disables default)
 *   - `defaultNewChatThinkingLevel`: "low" | "medium" | "high" | null (null disables default)
 *   - `defaultNewChatMode`: "chat" | "task" (default "chat")
 *   - `autoClearOrphanDraftOnDedicatedProfile`: boolean (default false)
 */
export const DEFAULT_NEW_CHAT_MODEL = 'helium';
export const DEFAULT_NEW_CHAT_TASK_MODEL = 'neon';
export const DEFAULT_NEW_CHAT_THINKING_LEVEL = 'high';
export const DEFAULT_NEW_CHAT_MODE = 'chat';
export const DEFAULT_AUTO_CLEAR_ORPHAN_DRAFT = false;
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

export function normalizeDefaultNewChatModel(raw) {
  if (raw === undefined) return { set: false, value: null };
  if (raw === null) return { set: true, value: null };
  if (typeof raw !== 'string') return { set: false, value: null };
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'null') return { set: true, value: null };
  if (trimmed === 'helium' || trimmed === '氦') return { set: true, value: 'helium' };
  if (trimmed === 'neon') return { set: true, value: 'neon' };
  return { set: false, value: null };
}

export function normalizeDefaultNewChatThinkingLevel(raw) {
  if (raw === undefined) return { set: false, value: null };
  if (raw === null) return { set: true, value: null };
  if (typeof raw !== 'string') return { set: false, value: null };
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'null') return { set: true, value: null };
  if (trimmed === 'low' || trimmed === '低') return { set: true, value: 'low' };
  if (trimmed === 'medium' || trimmed === '中') return { set: true, value: 'medium' };
  if (trimmed === 'high' || trimmed === '高') return { set: true, value: 'high' };
  return { set: false, value: null };
}

export function normalizeDefaultNewChatMode(raw) {
  if (typeof raw !== 'string') return { set: false, value: null };
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'chat') return { set: true, value: 'chat' };
  if (trimmed === 'task') return { set: true, value: 'task' };
  return { set: false, value: null };
}

export function normalizeAutoClearOrphanDraft(raw) {
  if (raw === undefined) return { set: false, value: false };
  if (typeof raw === 'boolean') return { set: true, value: raw };
  if (typeof raw !== 'string') return { set: false, value: false };
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'true' || trimmed === '1' || trimmed === 'yes' || trimmed === 'on') {
    return { set: true, value: true };
  }
  if (trimmed === 'false' || trimmed === '0' || trimmed === 'no' || trimmed === 'off') {
    return { set: true, value: false };
  }
  return { set: false, value: false };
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
    if (Object.hasOwn(parsed, 'defaultNewChatModel')) {
      const modelNorm = normalizeDefaultNewChatModel(parsed.defaultNewChatModel);
      if (modelNorm.set) config.defaultNewChatModel = modelNorm.value;
    }
    if (Object.hasOwn(parsed, 'defaultNewChatThinkingLevel')) {
      const levelNorm = normalizeDefaultNewChatThinkingLevel(parsed.defaultNewChatThinkingLevel);
      if (levelNorm.set) config.defaultNewChatThinkingLevel = levelNorm.value;
    }
    if (Object.hasOwn(parsed, 'defaultNewChatMode')) {
      const modeNorm = normalizeDefaultNewChatMode(parsed.defaultNewChatMode);
      if (modeNorm.set) config.defaultNewChatMode = modeNorm.value;
    }
    if (Object.hasOwn(parsed, 'autoClearOrphanDraftOnDedicatedProfile')) {
      const autoClearNorm = normalizeAutoClearOrphanDraft(parsed.autoClearOrphanDraftOnDedicatedProfile);
      if (autoClearNorm.set) config.autoClearOrphanDraftOnDedicatedProfile = autoClearNorm.value;
    }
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
  if (updates && typeof updates === 'object' && Object.hasOwn(updates, 'defaultNewChatModel')) {
    const modelNorm = normalizeDefaultNewChatModel(updates.defaultNewChatModel);
    if (modelNorm.set) config.defaultNewChatModel = modelNorm.value;
  }
  if (updates && typeof updates === 'object' && Object.hasOwn(updates, 'defaultNewChatThinkingLevel')) {
    const levelNorm = normalizeDefaultNewChatThinkingLevel(updates.defaultNewChatThinkingLevel);
    if (levelNorm.set) config.defaultNewChatThinkingLevel = levelNorm.value;
  }
  if (updates && typeof updates === 'object' && Object.hasOwn(updates, 'defaultNewChatMode')) {
    const modeNorm = normalizeDefaultNewChatMode(updates.defaultNewChatMode);
    if (modeNorm.set) config.defaultNewChatMode = modeNorm.value;
  }
  if (updates && typeof updates === 'object' && Object.hasOwn(updates, 'autoClearOrphanDraftOnDedicatedProfile')) {
    const autoClearNorm = normalizeAutoClearOrphanDraft(updates.autoClearOrphanDraftOnDedicatedProfile);
    if (autoClearNorm.set) config.autoClearOrphanDraftOnDedicatedProfile = autoClearNorm.value;
  }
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

function resolveSettingWithSource(optionHas, optionValue, envKey, fileHas, fileValue, normalize, fallback) {
  if (optionHas) {
    const norm = normalize(optionValue);
    if (norm.set) return { value: norm.value, source: 'option' };
  }
  if (Object.hasOwn(process.env, envKey) && process.env[envKey] !== undefined) {
    const norm = normalize(process.env[envKey]);
    if (norm.set) return { value: norm.value, source: 'env' };
  }
  if (fileHas) {
    const norm = normalize(fileValue);
    if (norm.set) return { value: norm.value, source: 'config' };
  }
  return { value: fallback, source: 'default' };
}

/**
 * Precedence: explicit option > environment variable > persisted config file > built-in default.
 * Setting null or empty string explicitly disables the default.
 */
export function resolveDefaultNewChatSettings(options = {}) {
  const fileConfig = options.skipConfigFile ? {} : loadBridgeConfig(options);
  const modelRes = resolveSettingWithSource(
    Object.hasOwn(options, 'defaultNewChatModel'),
    options.defaultNewChatModel,
    'GEMINI_BRIDGE_DEFAULT_NEW_CHAT_MODEL',
    Object.hasOwn(fileConfig, 'defaultNewChatModel'),
    fileConfig.defaultNewChatModel,
    normalizeDefaultNewChatModel,
    DEFAULT_NEW_CHAT_MODEL
  );
  const levelRes = resolveSettingWithSource(
    Object.hasOwn(options, 'defaultNewChatThinkingLevel'),
    options.defaultNewChatThinkingLevel,
    'GEMINI_BRIDGE_DEFAULT_NEW_CHAT_THINKING_LEVEL',
    Object.hasOwn(fileConfig, 'defaultNewChatThinkingLevel'),
    fileConfig.defaultNewChatThinkingLevel,
    normalizeDefaultNewChatThinkingLevel,
    DEFAULT_NEW_CHAT_THINKING_LEVEL
  );
  const modeRes = resolveSettingWithSource(
    Object.hasOwn(options, 'defaultNewChatMode'),
    options.defaultNewChatMode,
    'GEMINI_BRIDGE_DEFAULT_NEW_CHAT_MODE',
    Object.hasOwn(fileConfig, 'defaultNewChatMode'),
    fileConfig.defaultNewChatMode,
    normalizeDefaultNewChatMode,
    DEFAULT_NEW_CHAT_MODE
  );
  return {
    model: modelRes.value,
    thinkingLevel: levelRes.value,
    mode: modeRes.value,
    modelSource: modelRes.source,
    thinkingLevelSource: levelRes.source,
    modeSource: modeRes.source,
    hasExplicitThinkingLevel: levelRes.source !== 'default'
  };
}

export function resolveDefaultNewChatModel(options = {}) {
  return resolveDefaultNewChatSettings(options).model;
}

export function resolveDefaultNewChatThinkingLevel(options = {}) {
  return resolveDefaultNewChatSettings(options).thinkingLevel;
}

export function resolveDefaultNewChatMode(options = {}) {
  return resolveDefaultNewChatSettings(options).mode;
}

/**
 * Precedence: explicit option > GEMINI_BRIDGE_AUTO_CLEAR_ORPHAN_DRAFT env > config.json > false.
 */
export function resolveAutoClearOrphanDraftSettings(options = {}) {
  const fileConfig = options.skipConfigFile ? {} : loadBridgeConfig(options);
  return resolveSettingWithSource(
    Object.hasOwn(options, 'autoClearOrphanDraftOnDedicatedProfile'),
    options.autoClearOrphanDraftOnDedicatedProfile,
    'GEMINI_BRIDGE_AUTO_CLEAR_ORPHAN_DRAFT',
    Object.hasOwn(fileConfig, 'autoClearOrphanDraftOnDedicatedProfile'),
    fileConfig.autoClearOrphanDraftOnDedicatedProfile,
    normalizeAutoClearOrphanDraft,
    DEFAULT_AUTO_CLEAR_ORPHAN_DRAFT
  );
}

export function resolveAutoClearOrphanDraft(options = {}) {
  return resolveAutoClearOrphanDraftSettings(options).value === true;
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
    return saveBridgeConfig({ ...existing, publicBaseUrl: envUrl }, options);
  } catch {
    return null;
  }
}
