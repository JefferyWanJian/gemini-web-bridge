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
