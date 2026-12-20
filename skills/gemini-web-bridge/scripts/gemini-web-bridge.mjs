#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 18765;
const DEFAULT_TIMEOUT_MS = 120_000;
const THINKING_TIMEOUT_MS = 600_000;
const MIN_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 600_000;
const FETCH_GRACE_MS = 20_000;
const STATUS_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const VALID_CHANNELS = new Set(['x', 'radar', 'research']);

class CliError extends Error {
  constructor(code, message, exitCode = 1, diagnostics = undefined) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
    this.diagnostics = diagnostics;
  }
}

function usage() {
  return `GeminiWebBridge 薄 CLI（面向本机 v1.2.3 守护进程，零第三方依赖）

用法:
  gemini-web-bridge.mjs status [--json]
  gemini-web-bridge.mjs models [--json]
  gemini-web-bridge.mjs ask [prompt|-] [选项]
  gemini-web-bridge.mjs download <downloadPath-or-localUrl> --out <filePath>
  gemini-web-bridge.mjs --help | -h

ask 选项:
  --prompt <text>              提示词文本（也可作为位置参数传入）
  --prompt-file <path>         从文件读取提示词
  --stdin                      从标准输入读取提示词（或传位置参数 -）
  --conversation <id-or-url>   指定 16 位小写 hex ID 或官方对话 URL（与 --channel 互斥）
  --task <task_name>           conversations.json 中的精确任务名或 "Muse 通用"（与 --channel 互斥）
  --channel <x|radar|research> 走 /muse/<channel>/v1/chat/completions 固定通道
  --account <0..9999>          Gemini 账号序号 account_index（与 --channel 互斥）
  --model <name>               模型名（如 gemini-web、gemini-web-thinking、helium、氦、neon）
  --new-chat                   仅显式传入时新建隔离对话；省略则默认复用 Muse 通用（与 --channel 互斥）
  --no-popup                   发送 prefer_popup: false（与 --channel 互斥）
  --timeout-ms <5000..600000>  超时毫秒数（默认 120000；--channel 下 thinking 默认 600000）
  --allow-secrets              显式跳过服务端敏感凭据扫描（默认 false）
  --download-dir <dir>         自动下载响应中 stored: true 的附件到该目录
  --json                       输出不含 Token 的结构化 JSON

环境变量:
  GEMINI_BRIDGE_HOME           auth.json 所在目录（默认 ~/.gemini-web-bridge）
  GEMINI_BRIDGE_HOST           覆盖监听主机（默认来自 auth.json 或 127.0.0.1）
  GEMINI_BRIDGE_PORT           覆盖端口（默认来自 auth.json 或 18765）
  GEMINI_BRIDGE_TOKEN          覆盖 Bearer Token（优先级高于 auth.json）
  GEMINI_BRIDGE_URL            显式覆盖完整 base URL（http/https，不含凭据）

安全约定:
  - 永不在 stdout/stderr 输出 Token 或 auth.json 内容。
  - 禁止自动重试；失败直接返回错误码并以非 0 退出。
  - download 与 --download-dir 仅允许请求同源 /attachments/ 路径且禁用重定向。
`;
}

function redactSecret(text, token) {
  let out = String(text ?? '');
  if (typeof token === 'string' && token.length >= 4) {
    out = out.split(token).join('[REDACTED]');
  }
  return out;
}

function getAuthFilePath() {
  const home = (process.env.GEMINI_BRIDGE_HOME || '').trim() || path.join(os.homedir(), '.gemini-web-bridge');
  return path.join(home, 'auth.json');
}

function readSavedAuth(filePath) {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parsePort(raw, sourceLabel) {
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new CliError('INVALID_PORT', `无效端口 (${sourceLabel})`, 2);
  }
  const num = Number.parseInt(text, 10);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new CliError('INVALID_PORT', `端口超出范围 1..65535 (${sourceLabel})`, 2);
  }
  return num;
}

function validateHost(raw, sourceLabel) {
  const host = String(raw).trim();
  if (!host || /[\s/\\?#]/.test(host) || host.includes('://')) {
    throw new CliError('INVALID_HOST', `无效主机名 (${sourceLabel})`, 2);
  }
  return host;
}

function parseBaseUrl(rawUrl) {
  const trimmed = String(rawUrl).trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CliError('INVALID_BASE_URL', 'GEMINI_BRIDGE_URL 不是合法的 URL', 2);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliError('INVALID_BASE_URL', 'GEMINI_BRIDGE_URL 仅支持 http 或 https 协议', 2);
  }
  if (parsed.username || parsed.password) {
    throw new CliError('INVALID_BASE_URL', 'GEMINI_BRIDGE_URL 不得包含用户名或密码', 2);
  }
  if (parsed.search || parsed.hash) {
    throw new CliError('INVALID_BASE_URL', 'GEMINI_BRIDGE_URL 不得包含查询参数或 fragment', 2);
  }
  return trimmed.replace(/\/+$/, '');
}

function resolveBridgeConfig({ requireToken }) {
  const authFilePath = getAuthFilePath();
  const saved = readSavedAuth(authFilePath);

  const envUrl = (process.env.GEMINI_BRIDGE_URL || '').trim();
  let baseUrl;
  if (envUrl) {
    baseUrl = parseBaseUrl(envUrl);
  } else {
    const envHost = (process.env.GEMINI_BRIDGE_HOST || '').trim();
    const host = envHost
      ? validateHost(envHost, 'GEMINI_BRIDGE_HOST')
      : typeof saved.host === 'string' && saved.host.trim()
        ? validateHost(saved.host, 'auth.json')
        : DEFAULT_HOST;

    const envPort = (process.env.GEMINI_BRIDGE_PORT || '').trim();
    const port = envPort
      ? parsePort(envPort, 'GEMINI_BRIDGE_PORT')
      : Number.isInteger(saved.port) && saved.port >= 1 && saved.port <= 65535
        ? saved.port
        : DEFAULT_PORT;

    const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    baseUrl = `http://${formattedHost}:${port}`;
  }

  const baseOrigin = new URL(baseUrl).origin;
  const envToken = (process.env.GEMINI_BRIDGE_TOKEN || '').trim();
  const savedToken = typeof saved.token === 'string' ? saved.token.trim() : '';
  const token = envToken || savedToken;

  if (requireToken && !token) {
    throw new CliError(
      'AUTH_TOKEN_MISSING',
      `缺少鉴权 Token，请检查 ${authFilePath} 或环境变量 GEMINI_BRIDGE_TOKEN`,
      2
    );
  }

  return { baseUrl, baseOrigin, token };
}

function parseStrictInt(raw, min, max, code, label) {
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new CliError(code, `${label} 必须是 ${min}..${max} 的整数`, 2);
  }
  const value = Number.parseInt(text, 10);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new CliError(code, `${label} 必须在 ${min}..${max} 范围内`, 2);
  }
  return value;
}

function parseArgs(argv, valueFlags, boolFlags) {
  const flags = {};
  const positionals = [];
  let endOfFlags = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (endOfFlags) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      endOfFlags = true;
      continue;
    }
    if (arg === '-' || !arg.startsWith('-')) {
      positionals.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf('=');
    const name = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    const inlineVal = eqIdx === -1 ? undefined : arg.slice(eqIdx + 1);

    if (boolFlags.has(name)) {
      if (inlineVal !== undefined) {
        throw new CliError('INVALID_ARG', `开关 ${name} 不接受参数值`, 2);
      }
      flags[name] = true;
      continue;
    }
    if (valueFlags.has(name)) {
      let value = inlineVal;
      if (value === undefined) {
        if (i + 1 >= argv.length) {
          throw new CliError('INVALID_ARG', `选项 ${name} 缺少参数值`, 2);
        }
        value = argv[++i];
      }
      flags[name] = value;
      continue;
    }
    throw new CliError('UNKNOWN_OPTION', `未知选项: ${name}`, 2);
  }

  return { flags, positionals };
}

function readStdinUtf8() {
  return readFileSync(0, 'utf8');
}

async function fetchWithTimeout(url, options, timeoutMs, token) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new CliError('CLIENT_TIMEOUT', `请求本地桥接服务超时（等待 ${timeoutMs}ms）`, 1);
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new CliError('NETWORK_ERROR', redactSecret(`无法连接本地桥接服务: ${msg}`, token), 1);
  } finally {
    clearTimeout(timer);
  }
}

async function readJsonResponse(res, token) {
  const raw = await res.text();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return { raw: redactSecret(raw.slice(0, 500), token) };
  }
}

function extractHttpError(status, data, token) {
  const errObj = data && typeof data.error === 'object' && data.error !== null ? data.error : null;
  const code =
    (typeof data?.code === 'string' && data.code) ||
    (typeof errObj?.code === 'string' && errObj.code) ||
    `HTTP_${status}`;
  const rawMessage =
    (typeof data?.error === 'string' && data.error) ||
    (typeof errObj?.message === 'string' && errObj.message) ||
    (typeof data?.raw === 'string' && data.raw) ||
    `HTTP ${status}`;
  const diagnostics =
    data?.diagnostics && typeof data.diagnostics === 'object'
      ? data.diagnostics
      : errObj?.diagnostics && typeof errObj.diagnostics === 'object'
        ? errObj.diagnostics
        : undefined;
  return new CliError(
    redactSecret(code, token),
    redactSecret(`HTTP ${status}: ${rawMessage}`, token),
    1,
    diagnostics
  );
}

function validateAttachmentTarget(rawTarget, config) {
  const target = String(rawTarget ?? '').trim();
  if (!target) {
    throw new CliError('INVALID_DOWNLOAD_URL', '下载地址不能为空', 2);
  }
  if (target.includes('\\')) {
    throw new CliError('INVALID_DOWNLOAD_URL', '下载地址不得包含反斜杠', 2);
  }

  let resolved;
  if (target.startsWith('/')) {
    if (target.startsWith('//')) {
      throw new CliError('INVALID_DOWNLOAD_URL', '禁止使用协议相对 URL 下载附件', 2);
    }
    try {
      resolved = new URL(target, config.baseUrl);
    } catch {
      throw new CliError('INVALID_DOWNLOAD_URL', '附件相对路径格式非法', 2);
    }
  } else {
    try {
      resolved = new URL(target);
    } catch {
      throw new CliError('INVALID_DOWNLOAD_URL', '附件地址必须是 /attachments/ 路径或同源完整 URL', 2);
    }
  }

  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    throw new CliError('INVALID_DOWNLOAD_URL', '仅允许 http/https 同源附件地址', 2);
  }
  if (resolved.username || resolved.password) {
    throw new CliError('INVALID_DOWNLOAD_URL', '附件地址不得包含用户名或密码', 2);
  }
  if (resolved.origin !== config.baseOrigin) {
    throw new CliError(
      'DOWNLOAD_ORIGIN_REJECTED',
      `拒绝向外部源 (${resolved.origin}) 发送鉴权 Token，仅允许 ${config.baseOrigin}`,
      2
    );
  }
  if (!resolved.pathname.startsWith('/attachments/')) {
    throw new CliError('INVALID_DOWNLOAD_URL', '附件下载路径必须以 /attachments/ 开头', 2);
  }
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(resolved.pathname);
  } catch {
    throw new CliError('INVALID_DOWNLOAD_URL', '附件下载路径编码非法', 2);
  }
  if (decodedPath.includes('..') || decodedPath.includes('\u0000') || decodedPath.includes('\\')) {
    throw new CliError('INVALID_DOWNLOAD_URL', '附件下载路径包含非法穿越字符', 2);
  }

  return resolved;
}

function sanitizeSaveName(rawName) {
  const base = path.basename(String(rawName || 'attachment').replace(/\\/g, '/'));
  let safe = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').trim();
  if (!safe || safe === '.' || safe === '..') safe = 'attachment';
  return safe;
}

function allocateUniquePath(dirPath, rawFilename) {
  const absDir = path.resolve(dirPath);
  const safeName = sanitizeSaveName(rawFilename);
  const ext = path.extname(safeName);
  const stem = safeName.slice(0, safeName.length - ext.length) || 'attachment';

  for (let i = 0; i < 1000; i++) {
    const candidateName = i === 0 ? safeName : `${stem}_${i}${ext}`;
    const target = path.resolve(absDir, candidateName);
    const prefix = absDir.endsWith(path.sep) ? absDir : absDir + path.sep;
    if (!target.startsWith(prefix)) {
      throw new CliError('PATH_ESCAPE', '目标保存路径越出下载目录', 2);
    }
    if (!existsSync(target)) return target;
  }
  throw new CliError('DOWNLOAD_WRITE_FAILED', '无法在下载目录分配不冲突的文件名', 1);
}

async function downloadAttachmentToFile(rawTarget, outPath, config) {
  const resolved = validateAttachmentTarget(rawTarget, config);
  const res = await fetchWithTimeout(
    resolved.toString(),
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${config.token}` },
      redirect: 'error'
    },
    DOWNLOAD_TIMEOUT_MS,
    config.token
  );

  if (!res.ok) {
    const data = await readJsonResponse(res, config.token);
    throw extractHttpError(res.status, data, config.token);
  }

  const absOut = path.resolve(outPath);
  const buf = Buffer.from(await res.arrayBuffer());
  mkdirSync(path.dirname(absOut), { recursive: true });
  writeFileSync(absOut, buf);
  return { ok: true, path: absOut, bytes: buf.length };
}

function summarizeAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];
  return attachments.map((item) => {
    if (!item || typeof item !== 'object') return item;
    if (item.stored === true) {
      return {
        id: item.id ?? null,
        filename: item.filename ?? null,
        kind: item.kind ?? null,
        mimeType: item.mimeType ?? null,
        size: item.size ?? null,
        stored: true,
        path: item.path ?? null,
        downloadPath: item.downloadPath ?? null,
        downloadUrl: item.downloadUrl ?? null
      };
    }
    return {
      id: item.id ?? null,
      filename: item.filename ?? null,
      stored: false,
      rejected: Boolean(item.rejected),
      reason: item.reason ?? 'unknown'
    };
  });
}

async function cmdStatus(argv) {
  const { flags, positionals } = parseArgs(argv, new Set(), new Set(['--json', '--help', '-h']));
  if (flags['--help'] || flags['-h']) {
    process.stdout.write(usage());
    return;
  }
  if (positionals.length > 0) {
    throw new CliError('INVALID_ARG', `status 不接受位置参数: ${positionals.join(' ')}`, 2);
  }

  const config = resolveBridgeConfig({ requireToken: false });
  const res = await fetchWithTimeout(`${config.baseUrl}/health`, { method: 'GET' }, STATUS_TIMEOUT_MS, config.token);
  const data = await readJsonResponse(res, config.token);
  if (!res.ok) {
    throw extractHttpError(res.status, data, config.token);
  }

  if (flags['--json']) {
    process.stdout.write(`${redactSecret(JSON.stringify(data, null, 2), config.token)}\n`);
    return;
  }

  const extQ = data?.extensionQueueState ?? {};
  const lines = [
    `ok: ${Boolean(data?.ok)}`,
    `serverVersion: ${data?.serverVersion ?? 'unknown'}`,
    `extensionVersion: ${data?.extensionVersion ?? 'unknown'}`,
    `extensionHealthy: ${Boolean(data?.extensionHealthy)}${data?.extensionStale ? ' (stale)' : ''}`,
    `fixedConversations: ${Boolean(data?.fixedConversations)}`,
    `queue: active=${data?.activeRequestId ?? 'none'} daemon=${data?.daemonQueueLength ?? 0} extActive=${extQ.activeTaskId ?? 'none'} extQueue=${extQ.queueLength ?? 0}`,
    `openaiBaseUrl: ${data?.openaiBaseUrl ?? 'unknown'}`,
    `attachmentsPublicBaseUrl: ${data?.attachmentsPublicBaseUrl ?? 'none'}`
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

async function cmdModels(argv) {
  const { flags, positionals } = parseArgs(argv, new Set(), new Set(['--json', '--help', '-h']));
  if (flags['--help'] || flags['-h']) {
    process.stdout.write(usage());
    return;
  }
  if (positionals.length > 0) {
    throw new CliError('INVALID_ARG', `models 不接受位置参数: ${positionals.join(' ')}`, 2);
  }

  const config = resolveBridgeConfig({ requireToken: true });
  const res = await fetchWithTimeout(
    `${config.baseUrl}/v1/models`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${config.token}` },
      redirect: 'error'
    },
    STATUS_TIMEOUT_MS,
    config.token
  );
  const data = await readJsonResponse(res, config.token);
  if (!res.ok) {
    throw extractHttpError(res.status, data, config.token);
  }

  if (flags['--json']) {
    process.stdout.write(`${redactSecret(JSON.stringify(data, null, 2), config.token)}\n`);
    return;
  }

  const ids = Array.isArray(data?.data) ? data.data.map((m) => m?.id).filter(Boolean) : [];
  process.stdout.write(`${ids.join('\n')}\n`);
}

function resolvePrompt(flags, positionals) {
  const sources = [];
  if (positionals.length > 1) {
    throw new CliError('INVALID_ARG', 'ask 最多接受一个位置参数 [prompt]', 2);
  }
  if (positionals.length === 1) {
    sources.push(positionals[0] === '-' ? 'stdin' : 'positional');
  }
  if (flags['--prompt'] !== undefined) sources.push('flag');
  if (flags['--prompt-file'] !== undefined) sources.push('file');
  if (flags['--stdin']) sources.push('stdin');

  const uniqueSources = [...new Set(sources)];
  if (uniqueSources.length > 1) {
    throw new CliError('INVALID_ARG', 'prompt 来源互斥，请仅选一种（位置参数 / --prompt / --prompt-file / --stdin）', 2);
  }
  if (uniqueSources.length === 0) {
    throw new CliError('EMPTY_PROMPT', 'prompt 不能为空', 2);
  }

  let prompt = '';
  const source = uniqueSources[0];
  if (source === 'positional') {
    prompt = positionals[0];
  } else if (source === 'flag') {
    prompt = flags['--prompt'];
  } else if (source === 'file') {
    try {
      prompt = readFileSync(flags['--prompt-file'], 'utf8');
    } catch (err) {
      throw new CliError('PROMPT_FILE_ERROR', `读取 prompt 文件失败: ${err instanceof Error ? err.message : String(err)}`, 2);
    }
  } else {
    prompt = readStdinUtf8();
  }

  if (!String(prompt).trim()) {
    throw new CliError('EMPTY_PROMPT', 'prompt 不能为空', 2);
  }
  return String(prompt).trim();
}

function formatAskTextOutput(output) {
  const parts = [];
  if (output.text) {
    parts.push(output.text);
  }
  const meta = [];
  if (output.channel) meta.push(`channel: ${output.channel}`);
  if (output.model) meta.push(`model: ${output.model}`);
  if (output.conversationId) meta.push(`conversationId: ${output.conversationId}`);
  if (Array.isArray(output.attachments) && output.attachments.length > 0) {
    meta.push('attachments:');
    for (const att of output.attachments) {
      if (att.stored) {
        meta.push(
          `  - ${att.filename} (${att.kind || 'file'}, ${att.mimeType || 'unknown'}, ${att.size ?? 0}B) path=${att.path ?? 'n/a'} downloadPath=${att.downloadPath ?? 'n/a'} downloadUrl=${att.downloadUrl ?? 'n/a'}`
        );
      } else {
        meta.push(`  - ${att.filename || 'unknown'} [rejected: ${att.reason || 'unknown'}]`);
      }
    }
  }
  if (Array.isArray(output.downloaded) && output.downloaded.length > 0) {
    meta.push('downloaded:');
    for (const d of output.downloaded) {
      meta.push(`  - ${d.path} (${d.bytes}B)`);
    }
  }
  if (output.attachmentError) {
    meta.push(`attachmentError: ${output.attachmentError}`);
  }
  if (meta.length > 0) {
    parts.push(`---\n${meta.join('\n')}`);
  }
  return `${parts.join('\n\n')}\n`;
}

async function cmdAsk(argv) {
  const valueFlags = new Set([
    '--prompt',
    '--prompt-file',
    '--conversation',
    '--task',
    '--channel',
    '--account',
    '--model',
    '--timeout-ms',
    '--download-dir'
  ]);
  const boolFlags = new Set(['--stdin', '--new-chat', '--no-popup', '--allow-secrets', '--json', '--help', '-h']);
  const { flags, positionals } = parseArgs(argv, valueFlags, boolFlags);

  if (flags['--help'] || flags['-h']) {
    process.stdout.write(usage());
    return;
  }

  const prompt = resolvePrompt(flags, positionals);
  const channel = flags['--channel'] !== undefined ? String(flags['--channel']).trim() : undefined;

  if (channel !== undefined) {
    if (!VALID_CHANNELS.has(channel)) {
      throw new CliError('INVALID_CHANNEL', `--channel 仅支持 x | radar | research，收到: ${channel}`, 2);
    }
    const conflicts = [];
    if (flags['--conversation'] !== undefined) conflicts.push('--conversation');
    if (flags['--task'] !== undefined) conflicts.push('--task');
    if (flags['--new-chat']) conflicts.push('--new-chat');
    if (flags['--account'] !== undefined) conflicts.push('--account');
    if (flags['--no-popup']) conflicts.push('--no-popup');
    if (conflicts.length > 0) {
      throw new CliError(
        'CONVERSATION_ROUTE_CONFLICT',
        `--channel ${channel} 与 ${conflicts.join(', ')} 互斥`,
        2
      );
    }
  }

  const account =
    flags['--account'] !== undefined
      ? parseStrictInt(flags['--account'], 0, 9999, 'INVALID_ACCOUNT', '--account')
      : undefined;

  const model = flags['--model'] !== undefined ? String(flags['--model']).trim() : undefined;
  if (flags['--model'] !== undefined && !model) {
    throw new CliError('INVALID_MODEL', '--model 不能为空', 2);
  }
  const effectiveModel = channel !== undefined ? model || 'gemini-web' : model;

  const defaultTimeout =
    channel !== undefined && effectiveModel.toLowerCase().includes('thinking')
      ? THINKING_TIMEOUT_MS
      : DEFAULT_TIMEOUT_MS;
  const timeoutMs =
    flags['--timeout-ms'] !== undefined
      ? parseStrictInt(flags['--timeout-ms'], MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, 'INVALID_TIMEOUT', '--timeout-ms')
      : defaultTimeout;

  const config = resolveBridgeConfig({ requireToken: true });

  let url;
  let body;
  if (channel !== undefined) {
    url = `${config.baseUrl}/muse/${channel}/v1/chat/completions`;
    body = {
      model: effectiveModel,
      messages: [{ role: 'user', content: prompt }],
      stream: false,
      timeout_ms: timeoutMs,
      allow_secrets: Boolean(flags['--allow-secrets'])
    };
  } else {
    url = `${config.baseUrl}/bridge/ask`;
    body = {
      prompt,
      timeout_ms: timeoutMs
    };
    if (model !== undefined) body.model = model;
    if (flags['--conversation'] !== undefined) body.conversation = String(flags['--conversation']).trim();
    if (flags['--task'] !== undefined) body.task_name = String(flags['--task']).trim();
    if (account !== undefined) body.account_index = account;
    if (flags['--new-chat']) body.new_chat = true;
    if (flags['--no-popup']) body.prefer_popup = false;
    if (flags['--allow-secrets']) body.allow_secrets = true;
  }

  const res = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.token}`
      },
      body: JSON.stringify(body),
      redirect: 'error'
    },
    timeoutMs + FETCH_GRACE_MS,
    config.token
  );
  const data = await readJsonResponse(res, config.token);

  if (channel !== undefined) {
    if (!res.ok) {
      throw extractHttpError(res.status, data, config.token);
    }
    const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
    const msg = choice && typeof choice.message === 'object' ? choice.message : null;
    const attachmentsRaw = Array.isArray(data?.attachments)
      ? data.attachments
      : Array.isArray(msg?.attachments)
        ? msg.attachments
        : [];
    const attachmentError =
      (typeof data?.attachmentError === 'string' && data.attachmentError.trim()) ||
      (typeof msg?.attachmentError === 'string' && msg.attachmentError.trim()) ||
      undefined;

    const output = {
      ok: true,
      mode: 'channel',
      channel,
      text: typeof msg?.content === 'string' ? msg.content : '',
      model: data?.model ?? effectiveModel,
      conversationId: data?.conversationId ?? null
    };
    if (attachmentsRaw.length > 0) output.attachments = summarizeAttachments(attachmentsRaw);
    if (attachmentError) output.attachmentError = attachmentError;
    await maybeDownloadAttachments(output, attachmentsRaw, flags['--download-dir'], config);
    emitAskResult(output, Boolean(flags['--json']), config.token);
    return;
  }

  if (!res.ok || !data?.ok) {
    throw extractHttpError(res.status, data, config.token);
  }
  const attachmentsRaw = Array.isArray(data.attachments) ? data.attachments : [];
  const attachmentError =
    typeof data.attachmentError === 'string' && data.attachmentError.trim() ? data.attachmentError.trim() : undefined;

  const output = {
    ok: true,
    mode: 'bridge',
    text: typeof data.text === 'string' ? data.text : '',
    model: data.model ?? null,
    conversationId: data.conversationId ?? null,
    taskId: data.taskId ?? null
  };
  if (attachmentsRaw.length > 0) output.attachments = summarizeAttachments(attachmentsRaw);
  if (attachmentError) output.attachmentError = attachmentError;
  await maybeDownloadAttachments(output, attachmentsRaw, flags['--download-dir'], config);
  emitAskResult(output, Boolean(flags['--json']), config.token);
}

async function maybeDownloadAttachments(output, attachmentsRaw, downloadDir, config) {
  if (!downloadDir || !Array.isArray(attachmentsRaw) || attachmentsRaw.length === 0) return;
  const absDir = path.resolve(downloadDir);
  mkdirSync(absDir, { recursive: true });
  const downloaded = [];
  for (const item of attachmentsRaw) {
    if (!item || typeof item !== 'object') continue;
    if (item.stored !== true || typeof item.downloadPath !== 'string') continue;
    if (!item.downloadPath.startsWith('/attachments/')) {
      throw new CliError('INVALID_DOWNLOAD_URL', `拒绝下载非 /attachments/ 前缀的附件路径: ${item.downloadPath}`, 2);
    }
    const targetFile = allocateUniquePath(absDir, item.filename || item.storedFilename || item.id || 'attachment');
    const saved = await downloadAttachmentToFile(item.downloadPath, targetFile, config);
    downloaded.push({ id: item.id ?? null, filename: path.basename(saved.path), path: saved.path, bytes: saved.bytes });
  }
  if (downloaded.length > 0) output.downloaded = downloaded;
}

function emitAskResult(output, asJson, token) {
  if (asJson) {
    process.stdout.write(`${redactSecret(JSON.stringify(output, null, 2), token)}\n`);
  } else {
    process.stdout.write(redactSecret(formatAskTextOutput(output), token));
  }
}

async function cmdDownload(argv) {
  const { flags, positionals } = parseArgs(argv, new Set(['--out']), new Set(['--help', '-h']));
  if (flags['--help'] || flags['-h']) {
    process.stdout.write(usage());
    return;
  }
  if (positionals.length !== 1) {
    throw new CliError('INVALID_ARG', 'download 需要且仅需要一个 <downloadPath-or-localUrl> 参数', 2);
  }
  const outPath = flags['--out'] !== undefined ? String(flags['--out']).trim() : '';
  if (!outPath) {
    throw new CliError('INVALID_ARG', 'download 必须提供 --out <filePath>', 2);
  }

  const config = resolveBridgeConfig({ requireToken: true });
  const result = await downloadAttachmentToFile(positionals[0], outPath, config);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h' || args[0] === 'help') {
    process.stdout.write(usage());
    return;
  }

  const [cmd, ...rest] = args;
  switch (cmd) {
    case 'status':
      await cmdStatus(rest);
      return;
    case 'models':
      await cmdModels(rest);
      return;
    case 'ask':
      await cmdAsk(rest);
      return;
    case 'download':
      await cmdDownload(rest);
      return;
    default:
      throw new CliError('UNKNOWN_COMMAND', `未知子命令: ${cmd}（使用 --help 查看用法）`, 2);
  }
}

main().catch((err) => {
  const asJson = process.argv.includes('--json');
  const code = err instanceof CliError ? err.code : 'INTERNAL_ERROR';
  const exitCode = err instanceof CliError ? err.exitCode : 1;
  const rawMessage = err instanceof Error ? err.message : String(err);
  const envToken = (process.env.GEMINI_BRIDGE_TOKEN || '').trim();
  const safeMsg = redactSecret(rawMessage, envToken);

  if (asJson) {
    const payload = { ok: false, code, error: safeMsg };
    if (err instanceof CliError && err.diagnostics) payload.diagnostics = err.diagnostics;
    process.stderr.write(`${JSON.stringify(payload)}\n`);
  } else {
    process.stderr.write(`[${code}] ${safeMsg}\n`);
    if (err instanceof CliError && err.diagnostics) {
      process.stderr.write(`diagnostics: ${JSON.stringify(err.diagnostics)}\n`);
    }
  }
  process.exitCode = exitCode;
});
