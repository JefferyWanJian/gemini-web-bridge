// @vitest-environment node
import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { conversationStore, parseRoute }: any = await import('../../bridge/conversations.mjs');

it('reserves across crashes, binds before DONE and resolves three mappings without rewriting legacy config', () => {
  const configDir = mkdtempSync(join(tmpdir(), 'fixed-'));
  try {
    const config = join(configDir, 'config.json');
    writeFileSync(config, '{}');
    const store = conversationStore({ configDir });
    const first = store.resolve(parseRoute({}), 'owner');
    expect(first.id).toBeNull();
    expect(() => conversationStore({ configDir }).resolve({}, 'second')).toThrow('CONVERSATION_PENDING');
    const id = '0123456789abcdef';
    store.observe(first, id);
    expect(() => store.observe(first, 'aaaaaaaaaaaaaaaa')).toThrow('CONVERSATION_MISMATCH');
    const result = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { conversationStore } from './bridge/conversations.mjs';
      console.log(conversationStore({ configDir: process.argv[1] }).resolve({}, 'restart').id)
    `, configDir], { encoding: 'utf8' });
    expect(result.trim()).toBe(id);
    const map = {
      'Muse-X选题参谋': 'aaaaaaaaaaaaaaaa',
      'Muse-AI工具雷达': 'bbbbbbbbbbbbbbbb',
      'Muse-深度研究': 'cccccccccccccccc'
    };
    writeFileSync(join(configDir, 'conversations.json'), JSON.stringify(map));
    for (const [task_name, expected] of Object.entries(map)) {
      expect(store.resolve(parseRoute({ task_name, new_chat: true }), 'test').id).toBe(expected);
    }
    expect(readFileSync(config, 'utf8')).toBe('{}');
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

it('clears cached default state when muse-default.json is deleted and preserves memory/pending/corrupt guards', () => {
  const configDir = mkdtempSync(join(tmpdir(), 'fixed-cache-'));
  try {
    const defaultFile = join(configDir, 'muse-default.json');
    const store = conversationStore({ configDir });

    const first = store.resolve(parseRoute({}), 'owner-1');
    expect(first.id).toBeNull();
    expect(first.owner).toBe('owner-1');
    const firstId = '0123456789abcdef';
    store.observe(first, firstId);
    expect(store.resolve(parseRoute({}), 'hit').id).toBe(firstId);

    // Delete file externally without recreating store: cache must clear and re-enter cold start.
    rmSync(defaultFile);
    expect(() => store.resolve(parseRoute({ model: 'helium' }), 'model-after-delete')).toThrow(
      'MODEL_REQUIRES_CONVERSATION'
    );
    const second = store.resolve(parseRoute({}), 'owner-2');
    expect(second.id).toBeNull();
    expect(second.owner).toBe('owner-2');
    expect(() => store.resolve(parseRoute({}), 'concurrent')).toThrow('CONVERSATION_PENDING');

    // Deleting the pending file makes observe fail instead of re-creating or overwriting state.
    rmSync(defaultFile);
    expect(() => store.observe(second, 'fedcba9876543210')).toThrow('CONVERSATION_CONFIG_ERROR');

    // Re-cold-start and bind a fresh conversation ID.
    const third = store.resolve(parseRoute({}), 'owner-3');
    expect(third.id).toBeNull();
    const thirdId = 'fedcba9876543210';
    store.observe(third, thirdId);
    expect(store.resolve(parseRoute({}), 'hit-new').id).toBe(thirdId);

    // Corrupted file still fails with CONVERSATION_CONFIG_ERROR.
    writeFileSync(defaultFile, '{bad-json');
    expect(() => store.resolve(parseRoute({}), 'corrupt')).toThrow('CONVERSATION_CONFIG_ERROR');

    // Memory mode ignores disk and retains bound state.
    const memStore = conversationStore({ ephemeral: true });
    const memFirst = memStore.resolve(parseRoute({}), 'mem-1');
    expect(memFirst.id).toBeNull();
    expect(() => memStore.resolve(parseRoute({}), 'mem-2')).toThrow('CONVERSATION_PENDING');
    memStore.observe(memFirst, 'aaaaaaaaaaaaaaaa');
    expect(memStore.resolve(parseRoute({}), 'mem-hit').id).toBe('aaaaaaaaaaaaaaaa');
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

it('parses compound model and thinking_level aliases, allows new_chat switching, and keeps cold-start default blocked', () => {
  expect(parseRoute({ model: 'helium' })).toMatchObject({ switchModel: 'helium' });
  expect(parseRoute({ model: '氦' })).toMatchObject({ switchModel: 'helium' });
  expect(parseRoute({ model: 'helium high' })).toMatchObject({ switchModel: 'helium', thinkingLevel: 'high' });
  expect(parseRoute({ model: 'helium-high' })).toMatchObject({ switchModel: 'helium', thinkingLevel: 'high' });
  expect(parseRoute({ model: 'helium_medium' })).toMatchObject({ switchModel: 'helium', thinkingLevel: 'medium' });
  expect(parseRoute({ model: '氦高' })).toMatchObject({ switchModel: 'helium', thinkingLevel: 'high' });
  expect(parseRoute({ model: '氦 高' })).toMatchObject({ switchModel: 'helium', thinkingLevel: 'high' });
  expect(parseRoute({ model: 'Gemini 氦 低' })).toMatchObject({ switchModel: 'helium', thinkingLevel: 'low' });
  expect(parseRoute({ model: 'neon high' })).toMatchObject({ switchModel: 'neon', thinkingLevel: 'high' });
  expect(parseRoute({ model: 'neon', thinking_level: '中' })).toMatchObject({ switchModel: 'neon', thinkingLevel: 'medium' });
  expect(parseRoute({ model: '氦高', thinking_level: 'high' })).toMatchObject({ switchModel: 'helium', thinkingLevel: 'high' });
  expect(parseRoute({ thinking_level: '低' })).toMatchObject({ thinkingLevel: 'low' });

  for (const bad of [
    { model: 'helium-turbo' },
    { model: '氦pro' },
    { model: 'neon2' },
    { model: 'thinking_level:high' },
    { model: 'helium high', thinking_level: 'low' },
    { thinking_level: 'ultra' },
    { thinking_level: 123 }
  ]) {
    expect(() => parseRoute(bad)).toThrow('MODEL_SWITCH_UNSUPPORTED');
  }

  const configDir = mkdtempSync(join(tmpdir(), 'fresh-switch-'));
  try {
    const store = conversationStore({ configDir });
    // Explicit new_chat with model/thinking_level is now allowed.
    const freshBinding = store.resolve(parseRoute({ new_chat: true, model: '氦高' }), 'fresh-1');
    expect(freshBinding).toEqual({ id: null, accountIndex: 0 });
    // Cold-start default (no muse-default.json, not fresh) remains blocked.
    expect(() => store.resolve(parseRoute({ model: 'helium' }), 'cold-1')).toThrow('MODEL_REQUIRES_CONVERSATION');
    expect(() => store.resolve(parseRoute({ thinking_level: 'high' }), 'cold-2')).toThrow('MODEL_REQUIRES_CONVERSATION');
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

it('validates new_chat_mode strictly and rejects task mode on non-new-chat routes', () => {
  expect(parseRoute({ new_chat: true, new_chat_mode: 'chat' })).toMatchObject({ fresh: true, newChatMode: 'chat' });
  expect(parseRoute({ new_chat: true, new_chat_mode: 'task' })).toMatchObject({ fresh: true, newChatMode: 'task' });
  expect(parseRoute({ conversation: '0123456789abcdef', new_chat_mode: 'chat' })).toMatchObject({
    id: '0123456789abcdef',
    newChatMode: 'chat'
  });
  expect(parseRoute({ task_name: 'Muse-深度研究', new_chat_mode: 'chat' })).toMatchObject({
    name: 'Muse-深度研究',
    newChatMode: 'chat'
  });
  expect(parseRoute({ new_chat: true }).newChatMode).toBeUndefined();

  for (const bad of ['tasks', 'TASK', 'CHAT', '任务', '对话', '', null, 1, true]) {
    let err: any;
    try {
      parseRoute({ new_chat: true, new_chat_mode: bad });
    } catch (e) {
      err = e;
    }
    expect(err?.code).toBe('INVALID_NEW_CHAT_MODE');
    expect(err?.statusCode).toBe(400);
  }

  for (const nonFresh of [
    { conversation: '0123456789abcdef', new_chat_mode: 'task' },
    { conversation: '0123456789abcdef', new_chat: true, new_chat_mode: 'task' },
    { task_name: 'Muse-深度研究', new_chat_mode: 'task' },
    { task_name: 'Muse 通用', new_chat_mode: 'task' },
    { new_chat_mode: 'task' },
    { new_chat: false, new_chat_mode: 'task' }
  ]) {
    let err: any;
    try {
      parseRoute(nonFresh);
    } catch (e) {
      err = e;
    }
    expect(err?.code).toBe('TASK_MODE_REQUIRES_NEW_CHAT');
    expect(err?.statusCode).toBe(422);
  }

  let pinnedErr: any;
  try {
    parseRoute({ new_chat: true, new_chat_mode: 'task' }, 'Muse-X选题参谋');
  } catch (e) {
    pinnedErr = e;
  }
  expect(pinnedErr?.code).toBe('TASK_MODE_REQUIRES_NEW_CHAT');
  expect(pinnedErr?.statusCode).toBe(422);
});
