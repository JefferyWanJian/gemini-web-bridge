import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureAuthConfig, getAuthFilePath } from './auth.mjs';

const MCP_PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = {
  name: 'gemini-web-bridge',
  version: '1.1.0'
};

const TOOLS = [
  {
    name: 'ask_gemini_web',
    description:
      "Send a prompt to the user's signed-in Gemini Web session via the local GeminiWebBridge Chrome extension. Requests are serialized globally across local MCP clients to protect the user's account.",
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'The prompt to send to Gemini Web.'
        },
        new_chat: {
          type: 'boolean',
          description: 'Start a fresh Gemini chat to isolate context across local workspaces or sessions (default: true).',
          default: true
        },
        timeout_ms: {
          type: 'number',
          description: 'Maximum wait time in milliseconds (default: 120000, max: 600000).',
          default: 120000
        },
        allow_secrets: {
          type: 'boolean',
          description:
            'Override the built-in secret scanner if the prompt intentionally contains key-like strings (default: false).',
          default: false
        }
      },
      required: ['prompt']
    }
  },
  {
    name: 'gemini_bridge_status',
    description:
      'Check whether the local GeminiWebBridge daemon and Chrome extension are connected, view queue status, and retrieve the local OpenAI-compatible endpoint URL.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  }
];

async function fetchJson(url, opts = {}, fetchImpl = fetch) {
  const res = await fetchImpl(url, opts);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { ok: res.ok, status: res.status, data: json };
}

export async function ensureDaemonRunning(authConfig, { autoStart = true, fetchImpl = fetch } = {}) {
  const baseUrl = `http://${authConfig.host}:${authConfig.port}`;
  try {
    const health = await fetchJson(`${baseUrl}/health`, {}, fetchImpl);
    if (health.ok) return baseUrl;
  } catch {
    // Daemon not running yet
  }

  if (!autoStart) {
    throw new Error(`GeminiWebBridge daemon is not running at ${baseUrl}`);
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const daemonPath = resolve(here, 'daemon.mjs');
  const child = spawn(process.execPath, [daemonPath], {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      GEMINI_BRIDGE_PORT: String(authConfig.port),
      GEMINI_BRIDGE_TOKEN: authConfig.token
    }
  });
  child.unref();

  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    try {
      const health = await fetchJson(`${baseUrl}/health`, {}, fetchImpl);
      if (health.ok) return baseUrl;
    } catch {
      // retry
    }
  }
  throw new Error(`Timed out waiting for GeminiWebBridge daemon at ${baseUrl}`);
}

// Read on every call, including before auto-start. Never replace a rotated
// credential with a cached one or generate a new one on a transient read error.
export function readMcpAuthConfig() {
  return ensureAuthConfig({ readOnly: true });
}

export function createMcpHandler(config, options = {}) {
  const autoStart = options.autoStart !== false;
  const fetchImpl = options.fetchImpl || fetch;

  async function callTool(name, args = {}) {
    const authConfig = typeof config === 'function' ? config() : config;
    const baseUrl = await ensureDaemonRunning(authConfig, { autoStart, fetchImpl });

    if (name === 'gemini_bridge_status') {
      const health = await fetchJson(`${baseUrl}/health`, {}, fetchImpl);
      const probe = await fetchJson(`${baseUrl}/v1/models`, {
        headers: { Authorization: `Bearer ${authConfig.token}` }
      }, fetchImpl);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ...health.data,
                authenticated: probe.ok,
                authHttpStatus: probe.status,
                ready: Boolean(health.data?.extensionConnected && probe.ok),
                authFilePath: authConfig.authFilePath
              },
              null,
              2
            )
          }
        ]
      };
    }

    if (name === 'ask_gemini_web') {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      if (!prompt) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Invalid arguments: "prompt" must be a non-empty string.' }]
        };
      }

      const res = await fetchJson(
        `${baseUrl}/bridge/ask`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${authConfig.token}`
          },
          body: JSON.stringify({
            prompt,
            new_chat: args.new_chat !== false,
            timeout_ms: args.timeout_ms,
            allow_secrets: Boolean(args.allow_secrets)
          })
        },
        fetchImpl
      );

      if (!res.ok || !res.data?.ok) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `GeminiWebBridge error (${res.data?.code || res.status}): ${res.data?.error || 'Unknown error'}`
            }
          ]
        };
      }

      return {
        content: [
          {
            type: 'text',
            text: res.data.text || ''
          }
        ]
      };
    }

    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown tool: ${name}` }]
    };
  }

  return async function handleJsonRpc(message) {
    if (!message || typeof message !== 'object') {
      return null;
    }
    const { id, method, params } = message;

    if (
      method === 'notifications/initialized' ||
      (id === undefined && typeof method === 'string' && method.startsWith('notifications/'))
    ) {
      return null;
    }

    try {
      switch (method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: params?.protocolVersion || MCP_PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: SERVER_INFO
            }
          };

        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };

        case 'tools/list':
          return { jsonrpc: '2.0', id, result: { tools: TOOLS } };

        case 'tools/call': {
          const toolResult = await callTool(params?.name, params?.arguments || {});
          return { jsonrpc: '2.0', id, result: toolResult };
        }

        default:
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32601,
              message: `Method not found: ${method}`
            }
          };
      }
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32000,
          message: err instanceof Error ? err.message : String(err)
        }
      };
    }
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  if (!existsSync(getAuthFilePath())) ensureAuthConfig();
  const handleJsonRpc = createMcpHandler(readMcpAuthConfig, { autoStart: true });

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' }
        })}\n`
      );
      return;
    }

    void handleJsonRpc(parsed).then((response) => {
      if (response) {
        process.stdout.write(`${JSON.stringify(response)}\n`);
      }
    });
  });
}
