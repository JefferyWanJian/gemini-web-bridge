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
