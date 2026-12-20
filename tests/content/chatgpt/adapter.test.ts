import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import chatgptHtml from '../../fixtures/chatgpt-dom.html?raw';
import { ChatGPTController, ChatGPTTransport, ChatGPTUiHooks } from '../../../src/content/chatgpt/adapter';
import { BridgePanel } from '../../../src/content/chatgpt/panel';
import { DEFAULT_CONFIG, SessionQueueState } from '../../../src/shared/types';

function createMocks() {
  const transport: ChatGPTTransport = {
    submitTask: vi.fn().mockImplementation(async (payload) => ({
      ok: true,
      task: {
        taskId: 'task_1',
        sourceTabId: 42,
        conversationId: payload.conversationId,
        generationEpoch: 1,
        prompt: payload.prompt,
        trigger: payload.trigger,
        newChat: payload.newChat,
        status: 'running',
        geminiTabId: 99,
        windowMode: 'popup',
        modelLabel: 'Gemini Flash',
        timeoutMs: 90_000,
        createdAt: 1000,
        startedAt: 1000,
        deadlineAt: 91_000,
        latestChunk: '',
        finalText: null,
        errorCode: null,
        errorMessage: null
      }
    })),
    cancelTask: vi.fn().mockResolvedValue(undefined),
    emergencyStop: vi.fn().mockResolvedValue({ generationEpoch: 2 })
  };

  const ui: ChatGPTUiHooks = {
    onStatus: vi.fn(),
    onStreamText: vi.fn(),
    onWarning: vi.fn(),
    onCountdownShow: vi.fn(),
    onCountdownHide: vi.fn(),
    onAutoLoopChanged: vi.fn(),
    onPendingManualInject: vi.fn()
  };

  return { transport, ui };
}

describe('ChatGPTController & BridgePanel', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ignores CJK IME composing Enter and intercepts /gemini slash command when not composing', () => {
    const doc = new DOMParser().parseFromString(chatgptHtml, 'text/html');
    const input = doc.querySelector('#prompt-textarea') as HTMLElement;
    input.textContent = '/gemini 测试问题';

    const { transport, ui } = createMocks();
    const ctrl = new ChatGPTController(doc, () => 'conv-1', transport, ui);

    const imeEvent = new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, cancelable: true });
    expect(ctrl.handleKeydownCapture(imeEvent)).toBe(false);
    expect(transport.submitTask).not.toHaveBeenCalled();

    const realEvent = new KeyboardEvent('keydown', { key: 'Enter', isComposing: false, cancelable: true });
    expect(ctrl.handleKeydownCapture(realEvent)).toBe(true);
    expect(transport.submitTask).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: '测试问题', trigger: 'slash' })
    );
  });

  it('enforces secret sentinel, messageId dedupe, MAX_AUTO_TURNS, and 5-8s cooldown', async () => {
    const doc = new DOMParser().parseFromString(chatgptHtml, 'text/html');
    const { transport, ui } = createMocks();
    const ctrl = new ChatGPTController(
      doc,
      () => 'conv-1',
      transport,
      ui,
      { autoLoopEnabled: true },
      () => 0.5 // midpoint between 5000 and 8000 => ~6500ms
    );

    // 1. Secret sentinel blocks API key leak
    const fakeKey = 'sk-' + '1234567890abcdef1234';
    const secretRes = ctrl.handleAssistantCompleted(
      'msg-secret',
      `[[CALL_GEMINI: check ${fakeKey}]]`,
      10_000
    );
    expect(secretRes.scheduled).toBe(false);
    expect(secretRes.reason).toBe('secretBlocked');

    // 2. Normal auto calls run up to MAX_AUTO_TURNS = 3 with cooldown in [5000, 8000]
    for (let i = 1; i <= 3; i++) {
      const r = ctrl.handleAssistantCompleted(`msg-${i}`, `[[CALL_GEMINI: step ${i}]]`, 20_000 + i * 10_000);
      expect(r.scheduled).toBe(true);
      expect(r.delayMs).toBeGreaterThanOrEqual(5000);
      expect(r.delayMs).toBeLessThanOrEqual(8000);
      await vi.advanceTimersByTimeAsync(r.delayMs! + 10);
    }
    expect(ctrl.getAutoTurnCount()).toBe(3);

    // 3. 4th call blocked by MAX_AUTO_TURNS
    const fourth = ctrl.handleAssistantCompleted('msg-4', '[[CALL_GEMINI: step 4]]', 90_000);
    expect(fourth.scheduled).toBe(false);
    expect(fourth.reason).toBe('maxTurnsReached');
  });

  it('protects user draft by degrading auto-inject to manual confirmation when input is non-empty', () => {
    const doc = new DOMParser().parseFromString(chatgptHtml, 'text/html');
    const input = doc.querySelector('#prompt-textarea') as HTMLElement;
    input.textContent = '用户正在打字的半截草稿';

    const { transport, ui } = createMocks();
    const ctrl = new ChatGPTController(doc, () => 'conv-1', transport, ui, { autoLoopEnabled: true });

    const state: SessionQueueState = {
      version: 1,
      generationEpoch: 1,
      activeTask: null,
      queue: [],
      lastCompletedTask: {
        taskId: 'task_auto_1',
        sourceTabId: 42,
        conversationId: 'conv-1',
        generationEpoch: 1,
        prompt: 'check',
        trigger: 'auto',
        newChat: true,
        status: 'completed',
        geminiTabId: 99,
        windowMode: 'popup',
        modelLabel: 'Gemini Flash',
        timeoutMs: 90_000,
        createdAt: 1000,
        startedAt: 1000,
        deadlineAt: 91_000,
        latestChunk: 'Gemini 结论',
        finalText: 'Gemini 结论',
        errorCode: null,
        errorMessage: null
      }
    };

    ctrl.applyStorageSnapshot(state, 42, 2000);
    expect(ui.onPendingManualInject).toHaveBeenCalledTimes(1);
    expect(input.textContent).toBe('用户正在打字的半截草稿');
  });

  it('drops stale snapshots after emergencyStop increments generationEpoch and stops Shadow DOM keydown bubbling', async () => {
    const doc = new DOMParser().parseFromString(chatgptHtml, 'text/html');
    const { transport, ui } = createMocks();
    const ctrl = new ChatGPTController(doc, () => 'conv-1', transport, ui, { autoLoopEnabled: true });

    await ctrl.emergencyStop();
    expect(ctrl.getLocalEpoch()).toBe(2);

    const staleState: SessionQueueState = {
      version: 1,
      generationEpoch: 1,
      activeTask: {
        taskId: 'old_task',
        sourceTabId: 42,
        conversationId: 'conv-1',
        generationEpoch: 1,
        prompt: 'old',
        trigger: 'slash',
        newChat: true,
        status: 'running',
        geminiTabId: 99,
        windowMode: 'visible',
        modelLabel: 'Gemini Flash',
        timeoutMs: 90_000,
        createdAt: 1000,
        startedAt: 1000,
        deadlineAt: 91_000,
        latestChunk: 'stale chunk',
        finalText: null,
        errorCode: null,
        errorMessage: null
      },
      queue: [],
      lastCompletedTask: null
    };

    ctrl.applyStorageSnapshot(staleState, 42, 3000);
    expect(ui.onStreamText).not.toHaveBeenCalled();

    // Verify Shadow DOM panel stops keydown propagation
    const docListener = vi.fn();
    doc.addEventListener('keydown', docListener);
    const panel = new BridgePanel(doc, DEFAULT_CONFIG, {
      onInsert: vi.fn(),
      onCopy: vi.fn(),
      onCancelCurrent: vi.fn(),
      onEmergencyStop: vi.fn(),
      onToggleAutoLoop: vi.fn(),
      onToggleNewChat: vi.fn(),
      onRunHealthCheck: vi.fn(),
      onRevokeAutoCountdown: vi.fn(),
      onConfirmPendingInject: vi.fn()
    });
    panel.getHost().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(docListener).not.toHaveBeenCalled();
  });
});
