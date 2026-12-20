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

export function parseRoute(body) {
  const account = body.account_index;
  if (account != null && (!Number.isInteger(account) || account < 0 || account > 9999)) {
    fail('INVALID_ACCOUNT');
  }
  if (typeof body.model === 'string' && /氦|helium|neon/i.test(body.model)) {
    fail('MODEL_SWITCH_UNSUPPORTED', 422);
  }
  if (body.conversation !== undefined) return target(body.conversation, account);
  if (body.task_name !== undefined) {
    if (typeof body.task_name !== 'string' || !body.task_name.trim()) fail('INVALID_TASK_NAME');
    return { name: body.task_name, account };
  }
  return { fresh: body.new_chat === true, account };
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
    if (route.id) return route;
    if (route.fresh) return { id: null, accountIndex: route.account ?? 0 };
    if (route.name && route.name !== 'Muse 通用') {
      const path = join(dir, 'conversations.json');
      const map = !memory && existsSync(path) ? read(path) : {};
      if (!map || !Object.hasOwn(map, route.name)) fail('CONVERSATION_UNMAPPED', 404);
      return target(map[route.name], route.account);
    }
    if (!memory && existsSync(file)) state = read(file);
    if (state !== undefined) {
      if (state?.pending) fail('CONVERSATION_PENDING', 409);
      if (!Number.isInteger(state?.accountIndex) || state.accountIndex < 0 || state.accountIndex > 9999 ||
          typeof state.id !== 'string' || !idPattern.test(state.id)) fail('CONVERSATION_CONFIG_ERROR', 500);
      if (route.account != null && route.account !== state.accountIndex) fail('CONVERSATION_ACCOUNT_MISMATCH');
      return target(state.id, state.accountIndex);
    }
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
