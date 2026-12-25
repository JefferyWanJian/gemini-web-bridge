// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

class MiniEmitter {
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  on(event: string, fn: (...args: unknown[]) => void): this {
    const arr = this.listeners.get(event) ?? [];
    arr.push(fn);
    this.listeners.set(event, arr);
    return this;
  }

  emit(event: string, ...args: unknown[]): boolean {
    const arr = this.listeners.get(event) ?? [];
    for (const fn of arr) {
      fn(...args);
    }
    return arr.length > 0;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const configMod: any = await import('../../bridge/bridge-config.mjs');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const daemonMod: any = await import('../../bridge/daemon.mjs');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const eventBusMod: any = await import('../../bridge/event-bus.mjs');

const ENV_KEYS = [
  'GEMINI_BRIDGE_HOME',
  'GEMINI_BRIDGE_CONFIG_DIR',
  'GEMINI_BRIDGE_CONFIG_PATH',
  'GEMINI_BRIDGE_AUTO_CLEAR_ORPHAN_DRAFT',
  'GEMINI_BRIDGE_PUBLIC_BASE_URL',
  'GEMINI_BRIDGE_DEFAULT_NEW_CHAT_MODEL',
  'GEMINI_BRIDGE_DEFAULT_NEW_CHAT_THINKING_LEVEL'
] as const;

const savedEnv = new Map<string, string | undefined>();
const tempDirs: string[] = [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const activeDaemons: any[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gwb-selfheal-'));
  tempDirs.push(dir);
  return dir;
}

function createInMemoryHttpCall(daemon: {
  handleHttpRequest: (req: unknown, res: unknown) => Promise<void>;
}) {
  return async (urlPath: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const req = new MiniEmitter() as MiniEmitter & {
      method: string;
      url: string;
      headers: Record<string, string>;
      destroy: () => void;
    };
    req.method = init.method || 'GET';
    req.url = urlPath;
    req.headers = { host: '127.0.0.1:18765' };
    if (init.headers) {
      for (const [k, v] of Object.entries(init.headers)) req.headers[k.toLowerCase()] = v;
    }
    req.destroy = () => {};

    let statusCode = 200;
    const parts: string[] = [];
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const res = {
      headersSent: false,
      writableEnded: false,
      writeHead(code: number) {
        statusCode = code;
        this.headersSent = true;
        return this;
      },
      write(chunk: unknown) {
        parts.push(typeof chunk === 'string' ? chunk : String(chunk));
        return true;
      },
      end(chunk?: unknown) {
        if (chunk !== undefined) this.write(chunk);
        this.writableEnded = true;
        this.headersSent = true;
        finish();
      }
    };

    const handlePromise = daemon.handleHttpRequest(req, res);
    queueMicrotask(() => {
      if (init.body !== undefined) {
        req.emit('data', Buffer.from(init.body, 'utf8'));
      }
      req.emit('end');
    });
    await Promise.all([handlePromise, done]);
    const text = parts.join('');
    return {
      status: statusCode,
      text,
      json: () => JSON.parse(text)
    };
  };
}

function createMockWs(
  onAsk: (send: (m: Record<string, unknown>) => void, msg: Record<string, unknown>) => void
) {
  const ws = new MiniEmitter() as MiniEmitter & {
    isOpen: boolean;
    sent: Array<Record<string, unknown>>;
    sendJson: (m: Record<string, unknown>) => void;
    close: () => void;
  };
  ws.isOpen = true;
  ws.sent = [];
  const sendToDaemon = (m: Record<string, unknown>) => ws.emit('message', JSON.stringify(m));
  ws.sendJson = (m: Record<string, unknown>) => {
    ws.sent.push(m);
    if (m.type === 'ASK_GEMINI') {
      queueMicrotask(() => onAsk(sendToDaemon, m));
    }
  };
  ws.close = () => {
    ws.isOpen = false;
  };
  return ws;
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop();
    try {
      await d.stop?.();
    } catch {
      // ignore
    }
  }
  for (const key of ENV_KEYS) {
    const v = savedEnv.get(key);
    if (v === undefined) delete process.env[key];
    else process.env[key] = v;
  }
  savedEnv.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Muse draft self-healing (bridge config, daemon fencing, auto-clear, alert dedupe)', () => {
  it('(e) defaults autoClearOrphanDraftOnDedicatedProfile to false, enforces env > config > false, and preserves existing keys', () => {
    const dir = makeTempDir();
    expect(configMod.resolveAutoClearOrphanDraft({ configDir: dir })).toBe(false);

    const saved = configMod.saveBridgeConfig(
      {
        publicBaseUrl: 'https://mac.tailnet.ts.net:8443',
        defaultNewChatModel: 'neon',
        defaultNewChatThinkingLevel: 'medium',
        autoClearOrphanDraftOnDedicatedProfile: true
      },
      { configDir: dir }
    );
    expect(saved).toEqual({
      publicBaseUrl: 'https://mac.tailnet.ts.net:8443',
      defaultNewChatModel: 'neon',
      defaultNewChatThinkingLevel: 'medium',
      autoClearOrphanDraftOnDedicatedProfile: true
    });
    expect(configMod.loadBridgeConfig({ configDir: dir })).toEqual(saved);
    expect(configMod.resolveAutoClearOrphanDraft({ configDir: dir })).toBe(true);

    // Env overrides config.json
    process.env.GEMINI_BRIDGE_AUTO_CLEAR_ORPHAN_DRAFT = 'false';
    expect(configMod.resolveAutoClearOrphanDraft({ configDir: dir })).toBe(false);

    process.env.GEMINI_BRIDGE_AUTO_CLEAR_ORPHAN_DRAFT = 'true';
    expect(configMod.resolveAutoClearOrphanDraft({ configDir: dir })).toBe(true);

    // Explicit option overrides env
    expect(
      configMod.resolveAutoClearOrphanDraft({
        configDir: dir,
        autoClearOrphanDraftOnDedicatedProfile: false
      })
    ).toBe(false);
  });

  it('(d) classifies post-click CONVERSATION_MISMATCH and indeterminate IPC errors as unknown, keeping DRAFT_PRESENT strictly not_sent', async () => {
    const dir = makeTempDir();
    const token = 'test-phase-token';
    const daemon = daemonMod.createBridgeDaemon({
      configDir: dir,
      authDir: dir,
      ephemeral: true,
      token,
      minIntervalMs: 0,
      minRequestTimeoutMs: 10,
      acceptTimeoutMs: 500
    });
    activeDaemons.push(daemon);
    const invoke = createInMemoryHttpCall(daemon);
    const headers = { Authorization: `Bearer ${token}` };

    let nextMode = 'post_submit_mismatch';
    const ws = createMockWs((send, msg) => {
      if (nextMode === 'post_submit_mismatch') {
        send({
          type: 'TASK_ERROR',
          requestId: msg.requestId,
          taskId: 't1',
          code: 'CONVERSATION_MISMATCH',
          phase: 'post_submit',
          message: 'mismatch after click'
        });
      } else if (nextMode === 'indeterminate_ipc') {
        send({
          type: 'TASK_ERROR',
          requestId: msg.requestId,
          taskId: 't2',
          code: 'CONVERSATION_NAVIGATION_FAILED',
          phase: 'indeterminate',
          message: 'lost ack after dispatch'
        });
      } else if (nextMode === 'draft_present') {
        send({
          type: 'TASK_ERROR',
          requestId: msg.requestId,
          taskId: 't3',
          code: 'DRAFT_PRESENT',
          phase: 'pre_submit',
          message: 'draft blocked'
        });
      } else if (nextMode === 'late_mismatch') {
        send({ type: 'TASK_ACCEPTED', requestId: msg.requestId, taskId: 't4' });
        setTimeout(() => {
          send({
            type: 'TASK_ERROR',
            requestId: msg.requestId,
            taskId: 't4',
            code: 'CONVERSATION_MISMATCH',
            phase: 'post_submit',
            message: 'late mismatch after click'
          });
        }, 40);
      }
    });
    daemon.attachExtensionSocket(ws);
    ws.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, orphanDraftAutoClear: true }));

    const r1 = await invoke('/v1/jobs', {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'p1', new_chat: true })
    });
    expect(r1.status).toBe(202);
    const j1Id = r1.json().jobId;
    await new Promise((r) => setTimeout(r, 30));
    const j1 = (await invoke(`/v1/jobs/${j1Id}`, { headers })).json().job;
    expect(j1.errorCode).toBe('CONVERSATION_MISMATCH');
    expect(j1.delivery).toBe('unknown');

    nextMode = 'indeterminate_ipc';
    const r2 = await invoke('/v1/jobs', {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'p2', new_chat: true })
    });
    const j2Id = r2.json().jobId;
    await new Promise((r) => setTimeout(r, 30));
    const j2 = (await invoke(`/v1/jobs/${j2Id}`, { headers })).json().job;
    expect(j2.delivery).toBe('unknown');

    nextMode = 'draft_present';
    const r3 = await invoke('/v1/jobs', {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'p3', new_chat: true })
    });
    const j3Id = r3.json().jobId;
    await new Promise((r) => setTimeout(r, 30));
    const j3 = (await invoke(`/v1/jobs/${j3Id}`, { headers })).json().job;
    expect(j3.errorCode).toBe('DRAFT_PRESENT');
    expect(j3.delivery).toBe('not_sent');

    // Late CONVERSATION_MISMATCH with phase=post_submit must also stay unknown.
    nextMode = 'late_mismatch';
    const r4 = await invoke('/v1/jobs', {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'p4', new_chat: true, timeout_ms: 20 })
    });
    const j4Id = r4.json().jobId;
    await new Promise((r) => setTimeout(r, 120));
    const j4 = (await invoke(`/v1/jobs/${j4Id}`, { headers })).json().job;
    expect(j4.delivery).toBe('unknown');
    expect(j4.lateResult).toBe(true);
  });

  it('(f + g) gates auto-clear on capability + unresolved unknown guard across restart and logs sanitized audit metadata', async () => {
    const dir = makeTempDir();
    const token = 'test-autoclear-token';
    configMod.saveBridgeConfig(
      { autoClearOrphanDraftOnDedicatedProfile: true },
      { configDir: dir }
    );
    const logs: string[] = [];
    const receivedAsks: Array<Record<string, unknown>> = [];

    const d1 = daemonMod.createBridgeDaemon({
      configDir: dir,
      authDir: dir,
      ephemeral: false,
      token,
      minIntervalMs: 0,
      logger: (line: string) => logs.push(line)
    });
    activeDaemons.push(d1);
    const invoke1 = createInMemoryHttpCall(d1);
    const headers = { Authorization: `Bearer ${token}` };

    // (g) Older extension without orphanDraftAutoClear receives NO auto-clear directive.
    const oldWs = createMockWs((send, msg) => {
      receivedAsks.push(msg);
      send({ type: 'TASK_DONE', requestId: msg.requestId, conversationId: '1111111111111111', finalText: 'ok' });
    });
    d1.attachExtensionSocket(oldWs);
    oldWs.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true }));
    expect((await invoke1('/bridge/ask', { method: 'POST', headers, body: JSON.stringify({ prompt: 'old', new_chat: true }) })).status).toBe(200);
    expect(receivedAsks[0]).not.toHaveProperty('autoClearOrphanDraft');

    // (f) Upgraded extension receives autoClearOrphanDraft: true and emits sanitized audit event.
    receivedAsks.length = 0;
    const newWs = createMockWs((send, msg) => {
      receivedAsks.push(msg);
      send({
        type: 'TASK_DRAFT_AUDIT',
        requestId: msg.requestId,
        taskId: 't_audit',
        audit: {
          event: 'draft_auto_cleared',
          scope: '0:new',
          draftLength: 42,
          hashPrefix: 'deadbeef',
          lineCount: 3,
          prompt: 'MUST_NEVER_APPEAR_IN_LOGS'
        }
      });
      send({ type: 'TASK_DONE', requestId: msg.requestId, conversationId: '2222222222222222', finalText: 'ok' });
    });
    d1.attachExtensionSocket(newWs);
    newWs.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, orphanDraftAutoClear: true }));
    expect((await invoke1('/bridge/ask', { method: 'POST', headers, body: JSON.stringify({ prompt: 'clean', new_chat: true }) })).status).toBe(200);
    expect(receivedAsks[0]!.autoClearOrphanDraft).toBe(true);
    const auditLog = logs.find((l) => l.includes('draft_auto_cleared'));
    expect(auditLog).toBeDefined();
    expect(auditLog).toContain('"hashPrefix":"deadbeef"');
    expect(auditLog).not.toContain('MUST_NEVER_APPEAR_IN_LOGS');

    // Record an unresolved delivery=unknown job for 0:new, then restart daemon and verify fail-closed guard persists!
    const badWs = createMockWs((send, msg) => {
      send({
        type: 'TASK_ERROR',
        requestId: msg.requestId,
        taskId: 't_unk',
        code: 'CONVERSATION_MISMATCH',
        phase: 'post_submit',
        message: 'ambiguous'
      });
    });
    d1.attachExtensionSocket(badWs);
    badWs.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, orphanDraftAutoClear: true }));
    await invoke1('/v1/jobs', { method: 'POST', headers, body: JSON.stringify({ prompt: 'unk', new_chat: true }) });
    await new Promise((r) => setTimeout(r, 40));
    await d1.stop?.();
    activeDaemons.pop();

    const d2 = daemonMod.createBridgeDaemon({
      configDir: dir,
      authDir: dir,
      ephemeral: false,
      token,
      minIntervalMs: 0
    });
    activeDaemons.push(d2);
    const invoke2 = createInMemoryHttpCall(d2);
    const restartAsks: Array<Record<string, unknown>> = [];
    const ws2 = createMockWs((send, msg) => {
      restartAsks.push(msg);
      send({ type: 'TASK_DONE', requestId: msg.requestId, conversationId: '3333333333333333', finalText: 'ok' });
    });
    d2.attachExtensionSocket(ws2);
    ws2.emit('message', JSON.stringify({ type: 'HELLO', fixedConversations: true, orphanDraftAutoClear: true }));
    await invoke2('/bridge/ask', { method: 'POST', headers, body: JSON.stringify({ prompt: 'after-restart', new_chat: true }) });
    expect(restartAsks[0]!.autoClearOrphanDraft).toBe(false);
    expect(restartAsks[0]!.autoClearBlockedReason).toBe('unresolved_unknown_guard');
  });

  it('(h) dedupes DRAFT_PRESENT alerts per route scope and clears only the verified clean scope', () => {
    const dir = makeTempDir();
    const eventsPath = join(dir, 'events.json');
    const bus = eventBusMod.createEventBus({ eventsPath });

    const scopeA = '0:1111111111111111';
    const scopeB = '0:2222222222222222';

    const a1 = bus.publishAttention({ reasonCode: 'DRAFT_PRESENT', severity: 'warning', source: 'gemini', scope: scopeA });
    const a2 = bus.publishAttention({ reasonCode: 'DRAFT_PRESENT', severity: 'warning', source: 'gemini', scope: scopeA });
    const b1 = bus.publishAttention({ reasonCode: 'DRAFT_PRESENT', severity: 'warning', source: 'gemini', scope: scopeB });
    expect(a1).not.toBeNull();
    expect(a2).toBeNull(); // deduped for same scope
    expect(b1).not.toBeNull(); // distinct alert for different scope
    expect(bus.getActiveAttention()).toHaveLength(2);

    // Unrelated scope success must NOT clear scopeA or scopeB.
    expect(bus.resolveAttention({ source: 'gemini', severity: 'info', scope: '0:3333333333333333' })).toEqual([]);
    expect(bus.getActiveAttention()).toHaveLength(2);

    // Matching scope success clears only scopeA.
    const clearedA = bus.resolveAttention({ source: 'gemini', severity: 'info', scope: scopeA });
    expect(clearedA).toHaveLength(1);
    expect(clearedA[0].scope).toBe(scopeA);
    expect(bus.getActiveAttention()).toHaveLength(1);
    expect(bus.getActiveAttention()[0].scope).toBe(scopeB);

    // Reloading persisted event store preserves scoped activeAttention.
    const reloaded = eventBusMod.createEventBus({ eventsPath });
    expect(reloaded.getActiveAttention()).toHaveLength(1);
    expect(reloaded.getActiveAttention()[0].scope).toBe(scopeB);
  });
});
