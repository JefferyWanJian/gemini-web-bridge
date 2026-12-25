import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { getBridgeConfigDir } from './bridge-config.mjs';

function fail(code, statusCode = 400) {
  throw Object.assign(new Error(code), { code, statusCode });
}

const idPattern = /^[a-f0-9]{16}$/;
const urlPattern = /^https:\/\/gemini\.google\.com\/(?:u\/(0|[1-9]\d{0,3})\/)?app\/([a-f0-9]{16})\/?$/;

function target(value, account) {
  if (typeof value !== 'string') fail('INVALID_CONVERSATION');
  const match = urlPattern.exec(value);
  const id = match ? match[2] : value;
  if (!idPattern.test(id)) fail('INVALID_CONVERSATION');
  const index = match?.[1] === undefined ? account : Number(match[1]);
  if (account != null && index !== account) fail('CONVERSATION_ACCOUNT_MISMATCH');
  return { id, accountIndex: index ?? 0 };
}

export const museTasks = Object.freeze({
  x: 'Muse-X选题参谋',
  radar: 'Muse-AI工具雷达',
  research: 'Muse-深度研究'
});

function parseThinkingLevelAlias(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '低' || trimmed === 'low') return 'low';
  if (trimmed === '中' || trimmed === 'medium') return 'medium';
  if (trimmed === '高' || trimmed === 'high') return 'high';
  return undefined;
}

function parseModelAlias(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return { switchModel: undefined, thinkingLevel: undefined, recognized: true };
  const singleMatch = /^(?:gemini[\s_-]*)?(氦|helium|neon)$/i.exec(trimmed);
  if (singleMatch) {
    const mode = singleMatch[1].toLowerCase();
    return {
      switchModel: mode === 'neon' ? 'neon' : 'helium',
      thinkingLevel: undefined,
      recognized: true
    };
  }
  const compoundMatch =
    /^(?:gemini[\s_-]*)?(氦|helium|neon)(?:[\s_-]+|(?<=氦)|(?=[低中高]))(低|中|高|low|medium|high)$/i.exec(trimmed);
  if (compoundMatch) {
    const mode = compoundMatch[1].toLowerCase();
    return {
      switchModel: mode === 'neon' ? 'neon' : 'helium',
      thinkingLevel: parseThinkingLevelAlias(compoundMatch[2]),
      recognized: true
    };
  }
  return { switchModel: undefined, thinkingLevel: undefined, recognized: false };
}

export function parseRoute(body, pinnedName) {
  if (pinnedName && (body.conversation !== undefined ||
      (body.task_name !== undefined && body.task_name !== pinnedName))) fail('CONVERSATION_ROUTE_CONFLICT');
  const name = pinnedName ?? body.task_name;
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  const parsedModel = parseModelAlias(model);
  const switchModel = parsedModel.switchModel;
  const rawThinking = body.thinking_level;
  let explicitThinking;
  if (rawThinking !== undefined && rawThinking !== null) {
    if (typeof rawThinking !== 'string') fail('MODEL_SWITCH_UNSUPPORTED', 422);
    if (rawThinking.trim()) {
      explicitThinking = parseThinkingLevelAlias(rawThinking);
      if (!explicitThinking) fail('MODEL_SWITCH_UNSUPPORTED', 422);
    }
  }
  const account = body.account_index;
  if (account != null && (!Number.isInteger(account) || account < 0 || account > 9999)) {
    fail('INVALID_ACCOUNT');
  }
  if (!switchModel && /氦|helium|neon|thinking_level/i.test(model)) {
    fail('MODEL_SWITCH_UNSUPPORTED', 422);
  }
  if (parsedModel.thinkingLevel && explicitThinking && parsedModel.thinkingLevel !== explicitThinking) {
    fail('MODEL_SWITCH_UNSUPPORTED', 422);
  }
  const rawNewChatMode = body.new_chat_mode;
  let newChatMode;
  if (rawNewChatMode !== undefined) {
    if (rawNewChatMode !== 'chat' && rawNewChatMode !== 'task') {
      fail('INVALID_NEW_CHAT_MODE', 400);
    }
    newChatMode = rawNewChatMode;
  }
  const thinkingLevel = explicitThinking ?? parsedModel.thinkingLevel;
  const modelFields = {
    switchModel,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(newChatMode ? { newChatMode } : {})
  };
  if (body.conversation !== undefined) {
    if (newChatMode === 'task') fail('TASK_MODE_REQUIRES_NEW_CHAT', 422);
    return { ...target(body.conversation, account), ...modelFields };
  }
  if (name !== undefined) {
    if (typeof name !== 'string' || !name.trim()) fail('INVALID_TASK_NAME');
    if (newChatMode === 'task') fail('TASK_MODE_REQUIRES_NEW_CHAT', 422);
    return { name, account, ...modelFields };
  }
  const fresh = body.new_chat === true;
  if (newChatMode === 'task' && !fresh) fail('TASK_MODE_REQUIRES_NEW_CHAT', 422);
  return { fresh, account, ...modelFields };
}

// Resolve only at dispatch, after the previous request had a chance to bind.
// Exclusive creation reserves the default even across daemon crashes.
export function conversationStore(options) {
  const dir = getBridgeConfigDir(options);
  const memory = options.ephemeral && !options.configDir;
  const file = join(dir, 'muse-default.json');
  let state;
  function read(path) {
    try {
      return JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      fail('CONVERSATION_CONFIG_ERROR', 500);
    }
  }
  function resolve(route, owner) {
    if (route.newChatMode === 'task' && !route.fresh) fail('TASK_MODE_REQUIRES_NEW_CHAT', 422);
    if (route.id) return route;
    if (route.fresh) return { id: null, accountIndex: route.account ?? 0 };
    if (route.name && route.name !== 'Muse 通用') {
      const path = join(dir, 'conversations.json');
      const map = !memory && existsSync(path) ? read(path) : {};
      if (!map || !Object.hasOwn(map, route.name)) fail('CONVERSATION_UNMAPPED', 404);
      return target(map[route.name], route.account);
    }
    if (!memory) state = existsSync(file) ? read(file) : undefined;
    if (state !== undefined) {
      if (state?.pending) fail('CONVERSATION_PENDING', 409);
      if (!Number.isInteger(state?.accountIndex) || state.accountIndex < 0 || state.accountIndex > 9999 ||
          typeof state.id !== 'string' || !idPattern.test(state.id)) fail('CONVERSATION_CONFIG_ERROR', 500);
      if (route.account != null && route.account !== state.accountIndex) fail('CONVERSATION_ACCOUNT_MISMATCH');
      return target(state.id, state.accountIndex);
    }
    if (route.switchModel || route.thinkingLevel) fail('MODEL_REQUIRES_CONVERSATION', 422);
    const accountIndex = route.account ?? 0;
    const pending = { pending: owner, accountIndex };
    if (!memory) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify(pending), { flag: 'wx', mode: 0o600, flush: true });
    }
    state = pending;
    return { id: null, accountIndex, owner };
  }
  return {
    resolve(route, owner) {
      try { return resolve(route, owner); }
      catch (err) {
        if (err.statusCode) throw err;
        fail(err.code === 'EEXIST' ? 'CONVERSATION_PENDING' : 'CONVERSATION_CONFIG_ERROR', 409);
      }
    },
    observe(binding, id) {
      if (typeof id !== 'string' || !idPattern.test(id) || (binding.id && binding.id !== id)) {
        fail('CONVERSATION_MISMATCH', 502);
      }
      if (binding.owner && !binding.id) {
        const saved = { id, accountIndex: binding.accountIndex };
        if (!memory) {
          try {
            if (read(file)?.pending !== binding.owner) fail('CONVERSATION_CONFLICT');
            const tmp = file + '.' + randomUUID();
            writeFileSync(tmp, JSON.stringify(saved), { flag: 'wx', mode: 0o600, flush: true });
            renameSync(tmp, file);
          } catch { fail('CONVERSATION_CONFIG_ERROR', 500); }
        }
        state = saved;
      }
      binding.id = id;
    }
  };
}
