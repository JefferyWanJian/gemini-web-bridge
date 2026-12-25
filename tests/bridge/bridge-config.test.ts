// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn as nodeSpawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const configMod: any = await import('../../bridge/bridge-config.mjs');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mcpMod: any = await import('../../bridge/mcp-server.mjs');

const PUBLIC_BASE_URL = 'https://your-mac.tailnet.ts.net:8443';
const ENV_KEYS = [
  'GEMINI_BRIDGE_HOME',
  'GEMINI_BRIDGE_CONFIG_DIR',
  'GEMINI_BRIDGE_CONFIG_PATH',
  'GEMINI_BRIDGE_PUBLIC_BASE_URL',
  'GEMINI_BRIDGE_DEFAULT_NEW_CHAT_MODEL',
  'GEMINI_BRIDGE_DEFAULT_NEW_CHAT_THINKING_LEVEL',
  'GEMINI_BRIDGE_DEFAULT_NEW_CHAT_MODE',
  'GEMINI_BRIDGE_FILES_DIR'
] as const;

const tempDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gwb-config-'));
  tempDirs.push(dir);
  return dir;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      if (!port) {
        server.close();
        reject(new Error('Unable to allocate free port'));
        return;
      }
      server.close(() => resolve(port));
    });
  });
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('persistent non-sensitive bridge config', () => {
  it('persists only publicBaseUrl and resolves option > env > config precedence', () => {
    const dir = makeTempDir();
    const saved = configMod.saveBridgeConfig(
      {
        publicBaseUrl: `${PUBLIC_BASE_URL}/`,
        token: 'must-never-be-saved',
        host: '127.0.0.1'
      },
      { configDir: dir }
    );
    expect(saved).toEqual({ publicBaseUrl: PUBLIC_BASE_URL });
    const raw = readFileSync(join(dir, 'config.json'), 'utf8');
    expect(JSON.parse(raw)).toEqual({ publicBaseUrl: PUBLIC_BASE_URL });
    expect(raw).not.toContain('must-never-be-saved');
    expect(raw).not.toContain('token');

    delete process.env.GEMINI_BRIDGE_PUBLIC_BASE_URL;
    expect(configMod.resolvePublicBaseUrl({ configDir: dir })).toBe(PUBLIC_BASE_URL);

    process.env.GEMINI_BRIDGE_PUBLIC_BASE_URL = 'https://env.example.test:8443/';
    expect(configMod.resolvePublicBaseUrl({ configDir: dir })).toBe(
      'https://env.example.test:8443'
    );

    expect(
      configMod.resolvePublicBaseUrl({
        configDir: dir,
        publicBaseUrl: 'https://option.example.test:8443/'
      })
    ).toBe('https://option.example.test:8443');
  });

  it('ignores malformed or non-http(s) config values and supports configFile override', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ publicBaseUrl: 'javascript:alert(1)' }));
    expect(configMod.loadBridgeConfig({ configDir: dir })).toEqual({});
    expect(configMod.resolvePublicBaseUrl({ configDir: dir })).toBe('');

    const explicitPath = join(dir, 'custom-config.json');
    configMod.saveBridgeConfig({ publicBaseUrl: PUBLIC_BASE_URL }, { configPath: explicitPath });
    expect(existsSync(explicitPath)).toBe(true);
    expect(configMod.loadBridgeConfig({ configPath: explicitPath })).toEqual({
      publicBaseUrl: PUBLIC_BASE_URL
    });
  });

  it('spawns daemon via MCP auto-start without env var and keeps Tailscale attachment download URL', async () => {
    const homeDir = makeTempDir();
    const filesDir = makeTempDir();
    process.env.GEMINI_BRIDGE_HOME = homeDir;
    process.env.GEMINI_BRIDGE_FILES_DIR = filesDir;
    delete process.env.GEMINI_BRIDGE_PUBLIC_BASE_URL;
    configMod.saveBridgeConfig({ publicBaseUrl: PUBLIC_BASE_URL }, { configDir: homeDir });

    const port = await getFreePort();
    const token = 'mcp-auto-token';
    let child: any = null;
    let capturedEnv: Record<string, string | undefined> | null = null;
    const spawnImpl = (command: string, args: string[], options: { env?: Record<string, string> }) => {
      capturedEnv = options?.env ?? null;
      child = nodeSpawn(command, args, options);
      return child;
    };

    const rpc = mcpMod.createMcpHandler(
      { host: '127.0.0.1', port, token, authFilePath: join(homeDir, 'auth.json') },
      { autoStart: true, spawnImpl }
    );

    let ws: WebSocket | null = null;
    try {
      const statusRes = await rpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'gemini_bridge_status', arguments: {} }
      });
      expect(statusRes.result.isError).toBeUndefined();
      const status = JSON.parse(statusRes.result.content[0].text) as {
        attachmentsPublicBaseUrl: string;
        authenticated: boolean;
        extensionConnected: boolean;
      };
      expect(status.attachmentsPublicBaseUrl).toBe(PUBLIC_BASE_URL);
      expect(status.authenticated).toBe(true);
      expect(status.extensionConnected).toBe(false);

      const spawnEnv = (capturedEnv ?? {}) as Record<string, string | undefined>;
      expect(spawnEnv.GEMINI_BRIDGE_PUBLIC_BASE_URL).toBeUndefined();
      expect(spawnEnv.GEMINI_BRIDGE_TOKEN).toBe(token);
      expect(spawnEnv.GEMINI_BRIDGE_HOME).toBe(homeDir);

      const credential = Buffer.from(token, 'utf8').toString('hex');
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [
        'gemini-bridge',
        `auth.${credential}`
      ]);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WebSocket open timeout')), 5000);
        ws!.addEventListener('open', () => {
          clearTimeout(timer);
          resolve();
        });
        ws!.addEventListener('error', () => {
          clearTimeout(timer);
          reject(new Error('WebSocket connection error'));
        });
      });
      ws.addEventListener('message', (event) => {
        const msg = JSON.parse(String(event.data)) as { type?: string; requestId?: string };
        if (msg.type === 'ASK_GEMINI' && msg.requestId) {
          ws!.send(
            JSON.stringify({
              type: 'TASK_DONE', conversationId: '0123456789abcdef',
              requestId: msg.requestId,
              taskId: 't_auto',
              finalText: 'Auto-started reply',
              modelLabel: 'Gemini',
              attachments: [
                {
                  filename: 'auto.txt',
                  mimeType: 'text/plain',
                  size: 4,
                  base64: Buffer.from('auto', 'utf8').toString('base64'),
                  kind: 'file',
                  order: 0
                }
              ]
            })
          );
        }
      });
      ws.send(JSON.stringify({ type: 'HELLO', fixedConversations: true, extensionVersion: '1.2.0-test' }));

      for (let i = 0; i < 30; i++) {
        const health = (await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json())) as {
          extensionConnected: boolean;
        };
        if (health.extensionConnected) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      const askRes = await rpc({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'ask_gemini_web',
          arguments: { prompt: 'MCP auto-start attachment test', new_chat: true }
        }
      });
      expect(askRes.result.isError).toBeUndefined();
      expect(askRes.result.content[0].text).toBe('Auto-started reply');
      expect(askRes.result.content).toHaveLength(2);
      const payload = JSON.parse(askRes.result.content[1].text) as {
        attachments: Array<{
          filename: string;
          mimeType: string;
          size: number;
          stored: boolean;
          path: string;
          downloadPath: string;
          downloadUrl: string;
          localUrl: string;
        }>;
      };
      expect(payload.attachments).toHaveLength(1);
      const att = payload.attachments[0]!;
      expect(att).toMatchObject({
        filename: 'auto.txt',
        mimeType: 'text/plain',
        size: 4,
        stored: true
      });
      expect(att.downloadUrl).toBe(`${PUBLIC_BASE_URL}${att.downloadPath}`);
      expect(att.localUrl.startsWith(`http://127.0.0.1:${port}/attachments/`)).toBe(true);
      expect(att.path.startsWith(filesDir)).toBe(true);
      expect(existsSync(att.path)).toBe(true);
      expect(readFileSync(att.path, 'utf8')).toBe('auto');

      const localDownload = await fetch(att.localUrl, {
        headers: { Authorization: `Bearer ${token}` }
      });
      expect(localDownload.status).toBe(200);
      expect(await localDownload.text()).toBe('auto');
      const unauth = await fetch(att.localUrl);
      expect(unauth.status).toBe(401);
    } finally {
      try {
        ws?.close();
      } catch {
        // ignore
      }
      if (child) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          if (child.exitCode !== null && child.exitCode !== undefined) {
            finish();
            return;
          }
          child.once('exit', finish);
          try {
            child.kill('SIGTERM');
          } catch {
            finish();
          }
          setTimeout(finish, 1500);
        });
      }
    }
  });

  it('supports defaultNewChatModel and defaultNewChatThinkingLevel allowlist, precedence, null/empty disable, and env persistence', () => {
    const dir = makeTempDir();
    // Unset everywhere falls back to built-in defaults helium + high.
    expect(configMod.resolveDefaultNewChatModel({ configDir: dir })).toBe('helium');
    expect(configMod.resolveDefaultNewChatThinkingLevel({ configDir: dir })).toBe('high');
    expect(configMod.resolveDefaultNewChatSettings({ configDir: dir })).toMatchObject({
      model: 'helium',
      thinkingLevel: 'high',
      modelSource: 'default',
      thinkingLevelSource: 'default',
      hasExplicitThinkingLevel: false
    });

    // Save allowlisted keys; unknown keys are stripped.
    const saved = configMod.saveBridgeConfig(
      {
        publicBaseUrl: `${PUBLIC_BASE_URL}/`,
        defaultNewChatModel: 'Neon',
        defaultNewChatThinkingLevel: '中',
        token: 'must-never-persist'
      },
      { configDir: dir }
    );
    expect(saved).toEqual({
      publicBaseUrl: PUBLIC_BASE_URL,
      defaultNewChatModel: 'neon',
      defaultNewChatThinkingLevel: 'medium'
    });
    expect(configMod.resolveDefaultNewChatModel({ configDir: dir })).toBe('neon');
    expect(configMod.resolveDefaultNewChatThinkingLevel({ configDir: dir })).toBe('medium');

    // env overrides config.json
    process.env.GEMINI_BRIDGE_DEFAULT_NEW_CHAT_MODEL = '氦';
    process.env.GEMINI_BRIDGE_DEFAULT_NEW_CHAT_THINKING_LEVEL = 'low';
    expect(configMod.resolveDefaultNewChatModel({ configDir: dir })).toBe('helium');
    expect(configMod.resolveDefaultNewChatThinkingLevel({ configDir: dir })).toBe('low');

    // option overrides env
    expect(
      configMod.resolveDefaultNewChatModel({ configDir: dir, defaultNewChatModel: 'neon' })
    ).toBe('neon');
    expect(
      configMod.resolveDefaultNewChatThinkingLevel({ configDir: dir, defaultNewChatThinkingLevel: 'high' })
    ).toBe('high');

    // null and empty string explicitly disable defaults at every layer
    expect(
      configMod.resolveDefaultNewChatModel({ configDir: dir, defaultNewChatModel: null })
    ).toBeNull();
    expect(
      configMod.resolveDefaultNewChatThinkingLevel({ configDir: dir, defaultNewChatThinkingLevel: '' })
    ).toBeNull();

    process.env.GEMINI_BRIDGE_DEFAULT_NEW_CHAT_MODEL = '';
    process.env.GEMINI_BRIDGE_DEFAULT_NEW_CHAT_THINKING_LEVEL = '   ';
    expect(configMod.resolveDefaultNewChatModel({ configDir: dir })).toBeNull();
    expect(configMod.resolveDefaultNewChatThinkingLevel({ configDir: dir })).toBeNull();

    delete process.env.GEMINI_BRIDGE_DEFAULT_NEW_CHAT_MODEL;
    delete process.env.GEMINI_BRIDGE_DEFAULT_NEW_CHAT_THINKING_LEVEL;

    configMod.saveBridgeConfig(
      { publicBaseUrl: PUBLIC_BASE_URL, defaultNewChatModel: null, defaultNewChatThinkingLevel: '' },
      { configDir: dir }
    );
    expect(configMod.loadBridgeConfig({ configDir: dir })).toEqual({
      publicBaseUrl: PUBLIC_BASE_URL,
      defaultNewChatModel: null,
      defaultNewChatThinkingLevel: null
    });
    expect(configMod.resolveDefaultNewChatModel({ configDir: dir })).toBeNull();
    expect(configMod.resolveDefaultNewChatThinkingLevel({ configDir: dir })).toBeNull();

    // persistPublicBaseUrlFromEnv preserves defaultNewChatModel/ThinkingLevel
    process.env.GEMINI_BRIDGE_PUBLIC_BASE_URL = 'https://new-url.example.test:8443/';
    configMod.persistPublicBaseUrlFromEnv({ configDir: dir });
    expect(configMod.loadBridgeConfig({ configDir: dir })).toEqual({
      publicBaseUrl: 'https://new-url.example.test:8443',
      defaultNewChatModel: null,
      defaultNewChatThinkingLevel: null
    });

    // Malformed values are ignored rather than crashing
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        publicBaseUrl: 'javascript:alert(1)',
        defaultNewChatModel: 'carbon',
        defaultNewChatThinkingLevel: 'extreme'
      })
    );
    expect(configMod.loadBridgeConfig({ configDir: dir })).toEqual({});
    expect(configMod.resolveDefaultNewChatModel({ configDir: dir })).toBe('helium');
    expect(configMod.resolveDefaultNewChatThinkingLevel({ configDir: dir })).toBe('high');
  });

  it('supports defaultNewChatMode default, allowlist, precedence, and invalid value handling', () => {
    const dir = makeTempDir();
    expect(configMod.resolveDefaultNewChatMode({ configDir: dir })).toBe('chat');
    expect(configMod.resolveDefaultNewChatSettings({ configDir: dir })).toMatchObject({
      mode: 'chat',
      modeSource: 'default'
    });

    const saved = configMod.saveBridgeConfig(
      {
        publicBaseUrl: `${PUBLIC_BASE_URL}/`,
        defaultNewChatMode: 'TASK',
        defaultNewChatModel: 'helium'
      },
      { configDir: dir }
    );
    expect(saved).toEqual({
      publicBaseUrl: PUBLIC_BASE_URL,
      defaultNewChatModel: 'helium',
      defaultNewChatMode: 'task'
    });
    expect(configMod.resolveDefaultNewChatMode({ configDir: dir })).toBe('task');
    expect(configMod.resolveDefaultNewChatSettings({ configDir: dir })).toMatchObject({
      mode: 'task',
      modeSource: 'config'
    });

    // env overrides config.json
    process.env.GEMINI_BRIDGE_DEFAULT_NEW_CHAT_MODE = 'chat';
    expect(configMod.resolveDefaultNewChatMode({ configDir: dir })).toBe('chat');
    expect(configMod.resolveDefaultNewChatSettings({ configDir: dir })).toMatchObject({
      mode: 'chat',
      modeSource: 'env'
    });

    // option overrides env
    expect(configMod.resolveDefaultNewChatMode({ configDir: dir, defaultNewChatMode: 'task' })).toBe('task');
    expect(configMod.resolveDefaultNewChatSettings({ configDir: dir, defaultNewChatMode: 'task' })).toMatchObject({
      mode: 'task',
      modeSource: 'option'
    });

    // Invalid env values are ignored and fall back to config.json
    process.env.GEMINI_BRIDGE_DEFAULT_NEW_CHAT_MODE = 'tasks';
    expect(configMod.resolveDefaultNewChatMode({ configDir: dir })).toBe('task');
    delete process.env.GEMINI_BRIDGE_DEFAULT_NEW_CHAT_MODE;

    // Invalid config values are ignored and fall back to default "chat"
    for (const bad of ['tasks', '', null, 123, true]) {
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ defaultNewChatMode: bad }));
      expect(configMod.loadBridgeConfig({ configDir: dir })).toEqual({});
      expect(configMod.resolveDefaultNewChatMode({ configDir: dir })).toBe('chat');
    }
  });
});
