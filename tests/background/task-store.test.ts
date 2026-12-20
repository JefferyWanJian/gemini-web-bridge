import { describe, it, expect, vi } from 'vitest';
import { SessionTaskStore, SessionStorageAdapter } from '../../src/background/task-store';
import {
  buildGeminiUrl,
  ensureGeminiTab,
  extractAccountIndexFromUrl,
  resolveTimeoutMs
} from '../../src/background/tab-manager';
import { LIMITS } from '../../src/shared/types';

function createMemoryStorage(): SessionStorageAdapter {
  const map = new Map<string, unknown>();
  return {
    async get(key: string) {
      return map.has(key) ? { [key]: structuredClone(map.get(key)) } : {};
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) {
        map.set(k, structuredClone(v));
      }
    }
  };
}

describe('SessionTaskStore & tab-manager', () => {
  it('maps standard and thinking model timeouts correctly', () => {
    expect(resolveTimeoutMs('Gemini Pro Thinking')).toBe(LIMITS.THINKING_TIMEOUT_MS);
    expect(resolveTimeoutMs('深度思考')).toBe(LIMITS.THINKING_TIMEOUT_MS);
    expect(resolveTimeoutMs('Gemini Flash')).toBe(LIMITS.STANDARD_TIMEOUT_MS);
    expect(buildGeminiUrl(2)).toBe('https://gemini.google.com/u/2/app');
    expect(extractAccountIndexFromUrl('https://gemini.google.com/u/1/app')).toBe(1);
  });

  it('enforces strict serial execution across two ChatGPT tabs and isolates cancelTask vs emergencyStop', async () => {
    const storage = createMemoryStorage();
    const store = new SessionTaskStore(storage);

    const first = await store.enqueue({
      sourceTabId: 10,
      conversationId: 'conv-A',
      prompt: 'Q1',
      trigger: 'slash',
      newChat: true,
      nowMs: 1000
    });
    const second = await store.enqueue({
      sourceTabId: 20,
      conversationId: 'conv-B',
      prompt: 'Q2',
      trigger: 'review',
      newChat: true,
      nowMs: 1100
    });

    expect(first.shouldDispatchImmediately).toBe(true);
    expect(second.shouldDispatchImmediately).toBe(false);
    expect(store.getSnapshot().queue).toHaveLength(1);

    // Cancelling first promotes second without clearing Tab B's task
    const cancelled = await store.cancelTask(first.task.taskId, 1200);
    expect(cancelled.nextToRun?.taskId).toBe(second.task.taskId);
    expect(cancelled.nextToRun?.sourceTabId).toBe(20);

    // Emergency stop increments generationEpoch and clears everything
    const stopped = await store.emergencyStop();
    expect(stopped.state.generationEpoch).toBe(2);
    expect(stopped.state.activeTask).toBeNull();
    expect(stopped.state.queue).toEqual([]);
  });

  it('recovers persisted state after Service Worker restart and reconciles timeout / dead tab', async () => {
    const storage = createMemoryStorage();
    const storeBeforeRestart = new SessionTaskStore(storage);

    const { task } = await storeBeforeRestart.enqueue({
      sourceTabId: 10,
      conversationId: 'conv-A',
      prompt: 'Long thinking task',
      trigger: 'slash',
      newChat: true,
      nowMs: 1000
    });
    await storeBeforeRestart.bindGeminiTab(task.taskId, 99, 'popup', 1000);
    await storeBeforeRestart.updateModelAndTimeout(task.taskId, 'Gemini Pro Thinking', 1000);

    // Simulate Service Worker termination & fresh cold start
    const storeAfterRestart = new SessionTaskStore(storage);
    await storeAfterRestart.load();
    expect(storeAfterRestart.getSnapshot().activeTask?.taskId).toBe(task.taskId);
    expect(storeAfterRestart.getSnapshot().activeTask?.timeoutMs).toBe(600_000);

    // Still alive at +5 minutes -> remains running
    const midCheck = await storeAfterRestart.reconcileState(1000 + 300_000, async () => true);
    expect(midCheck.state.activeTask?.status).toBe('running');

    // Gemini tab killed -> immediately unlocks queue with GEMINI_TAB_CLOSED
    const deadCheck = await storeAfterRestart.reconcileState(1000 + 310_000, async () => false);
    expect(deadCheck.state.activeTask).toBeNull();
    expect(deadCheck.state.lastCompletedTask?.errorCode).toBe('GEMINI_TAB_CLOSED');
  });

  it('persists dispatchedAt marker so recovery can avoid duplicate generation', async () => {
    const storage = createMemoryStorage();
    const store = new SessionTaskStore(storage);
    const { task } = await store.enqueue({
      sourceTabId: 10,
      conversationId: 'conv-A',
      prompt: 'Q1',
      trigger: 'local_bridge',
      newChat: true,
      nowMs: 1000
    });
    expect(task.dispatchedAt).toBeUndefined();
    const marked = await store.markTaskDispatched(task.taskId, 1500);
    expect(marked?.dispatchedAt).toBe(1500);

    const restarted = new SessionTaskStore(storage);
    await restarted.load();
    expect(restarted.getSnapshot().activeTask?.dispatchedAt).toBe(1500);
  });

  it('handles mid-stream tab close or navigation immediately', async () => {
    const storage = createMemoryStorage();
    const store = new SessionTaskStore(storage);

    const { task } = await store.enqueue({
      sourceTabId: 10,
      conversationId: 'conv-A',
      prompt: 'Q1',
      trigger: 'slash',
      newChat: true,
      nowMs: 1000
    });
    await store.bindGeminiTab(task.taskId, 88, 'visible', 1000);

    const res = await store.handleTabClosedOrNavigated(88, 'TAB_NAVIGATED', 2000);
    expect(res.state.activeTask).toBeNull();
    expect(res.state.lastCompletedTask?.errorCode).toBe('TAB_NAVIGATED');
  });

  it('prefers visible Gemini window and falls back to unfocused popup window', async () => {
    const updateMock = vi.fn().mockResolvedValue({});
    const createPopupMock = vi.fn().mockResolvedValue({ tabs: [{ id: 501 }] });

    const resPopup = await ensureGeminiTab(
      {
        tabs: {
          query: vi.fn().mockResolvedValue([]),
          create: vi.fn(),
          update: updateMock
        },
        windows: {
          get: vi.fn(),
          create: createPopupMock
        }
      },
      { accountIndex: 1, preferPopup: true }
    );

    expect(resPopup.tabId).toBe(501);
    expect(resPopup.mode).toBe('popup');
    expect(resPopup.url).toBe('https://gemini.google.com/u/1/app');
    expect(createPopupMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'popup', focused: false })
    );
  });
});

it('persists fixed route across model updates and fences off a lost execution acknowledgement', async () => {
  const storage = createMemoryStorage();
  const store = new SessionTaskStore(storage);
  const route = { id: '0123456789abcdef', accountIndex: 2 };
  const { task } = await store.enqueue({
    sourceTabId: -1, conversationId: 'local:test', trigger: 'local_bridge',
    prompt: 'Q', newChat: false, route
  });
  await store.bindGeminiTab(task.taskId, 5, 'background');
  expect(await store.markTaskDispatched(task.taskId)).toBeTruthy();
  await store.updateModelAndTimeout(task.taskId, 'Thinking');
  const after = new SessionTaskStore(storage);
  await after.load();
  expect(after.getSnapshot().activeTask).toMatchObject({ route, geminiTabId: 5 });
  expect(await after.markTaskDispatched(task.taskId)).toBeNull();
});
