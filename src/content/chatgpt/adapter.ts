import {
  detectSensitiveSecret,
  extractAutoCallPrompt,
  parseSlashCommand,
  sanitizeAndFormatReply
} from '../../shared/protocol';
import {
  CHATGPT_SELECTORS,
  queryAllStrict,
  queryStrict,
  runDomHealthCheck
} from '../../shared/selectors';
import {
  BridgeConfig,
  DEFAULT_CONFIG,
  LIMITS,
  SessionQueueState,
  SessionTask
} from '../../shared/types';
import { injectTextAndVerify, randomDelayMs, readInputText, reliableClick } from '../gemini/human-sim';

export interface ChatGPTTransport {
  submitTask(payload: {
    conversationId: string;
    prompt: string;
    trigger: 'slash' | 'review' | 'auto';
    newChat: boolean;
    accountIndex?: number | null;
    preferPopup?: boolean;
  }): Promise<{ ok: boolean; task?: SessionTask }>;
  cancelTask(taskId: string): Promise<void>;
  emergencyStop(): Promise<{ generationEpoch?: number }>;
}

export interface ChatGPTUiHooks {
  onStatus(label: string, tone: 'idle' | 'running' | 'done' | 'error'): void;
  onStreamText(text: string): void;
  onWarning(msg: string | null): void;
  onCountdownShow(msg: string): void;
  onCountdownHide(): void;
  onAutoLoopChanged(enabled: boolean): void;
  onPendingManualInject(formattedReply: string, reason: string): void;
}

export class ChatGPTController {
  private readonly doc: Document;
  private readonly getConversationId: () => string;
  private readonly transport: ChatGPTTransport;
  private readonly ui: ChatGPTUiHooks;
  private readonly rng: () => number;

  private config: BridgeConfig;
  private localEpoch = 1;
  private activeTaskId: string | null = null;
  private lastUserKeyAt = 0;
  private autoTurnCount = 0;
  private autoCallTimestamps: number[] = [];
  private processedMessageIds = new Set<string>();
  private completedTaskIds = new Set<string>();
  private pendingAutoTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    doc: Document,
    getConversationId: () => string,
    transport: ChatGPTTransport,
    ui: ChatGPTUiHooks,
    initialConfig: Partial<BridgeConfig> = {},
    rng: () => number = Math.random
  ) {
    this.doc = doc;
    this.getConversationId = getConversationId;
    this.transport = transport;
    this.ui = ui;
    this.config = { ...DEFAULT_CONFIG, ...initialConfig };
    this.rng = rng;
  }

  getConfig(): BridgeConfig {
    return { ...this.config };
  }

  setAutoLoopEnabled(enabled: boolean): void {
    this.config.autoLoopEnabled = enabled;
    if (!enabled) {
      this.revokePendingAutoCountdown();
    } else {
      this.autoTurnCount = 0;
    }
    this.ui.onAutoLoopChanged(enabled);
  }

  setNewChatEachTime(enabled: boolean): void {
    this.config.newChatEachTime = enabled;
  }

  getAutoTurnCount(): number {
    return this.autoTurnCount;
  }

  getLocalEpoch(): number {
    return this.localEpoch;
  }

  recordUserTyping(nowMs: number = Date.now()): void {
    this.lastUserKeyAt = nowMs;
  }

  isUserDraftProtected(nowMs: number = Date.now()): boolean {
    const inputHit = queryStrict(this.doc, CHATGPT_SELECTORS.input, { requireVisible: true });
    if (inputHit && readInputText(inputHit.element).length > 0) {
      return true;
    }
    if (this.lastUserKeyAt > 0 && nowMs - this.lastUserKeyAt < LIMITS.DRAFT_GUARD_WINDOW_MS) {
      return true;
    }
    return false;
  }

  /**
   * Capture-phase keydown handler. Strictly ignores IME composition events
   * (`isComposing === true`) so CJK input Enter confirmations are never hijacked.
   */
  handleKeydownCapture(e: KeyboardEvent, nowMs: number = Date.now()): boolean {
    if (e.isComposing || e.keyCode === 229) {
      return false;
    }
    if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) {
      this.recordUserTyping(nowMs);
      return false;
    }

    const inputHit = queryStrict(this.doc, CHATGPT_SELECTORS.input, { requireVisible: true });
    if (!inputHit) {
      return false;
    }

    const rawText = readInputText(inputHit.element);
    const parsed = parseSlashCommand(rawText);
    if (!parsed.matched) {
      // Normal manual submit resets auto turn counter and bumps epoch to discard stale runs
      this.autoTurnCount = 0;
      this.localEpoch += 1;
      return false;
    }

    e.preventDefault();
    e.stopImmediatePropagation();

    // Clear ChatGPT input box cleanly
    if (inputHit.element instanceof HTMLTextAreaElement) {
      inputHit.element.value = '';
    } else {
      inputHit.element.textContent = '';
    }
    inputHit.element.dispatchEvent(new Event('input', { bubbles: true }));

    void this.dispatchRequest(parsed.prompt, 'slash', this.config.newChatEachTime);
    return true;
  }

  async dispatchRequest(
    prompt: string,
    trigger: 'slash' | 'review' | 'auto',
    newChat: boolean
  ): Promise<SessionTask | null> {
    this.ui.onWarning(null);
    this.ui.onStatus('排队/发送中', 'running');
    const res = await this.transport.submitTask({
      conversationId: this.getConversationId(),
      prompt,
      trigger,
      newChat,
      accountIndex: this.config.accountIndex,
      preferPopup: this.config.preferPopup
    });
    if (res.ok && res.task) {
      this.activeTaskId = res.task.taskId;
      this.localEpoch = res.task.generationEpoch;
      return res.task;
    }
    this.ui.onStatus('发送失败', 'error');
    return null;
  }

  injectReviewButtons(): number {
    const messagesHit = queryAllStrict<HTMLElement>(this.doc, CHATGPT_SELECTORS.assistantMessages, {
      requireVisible: true
    });
    if (!messagesHit) {
      return 0;
    }
    let injected = 0;
    for (const msgEl of messagesHit.elements) {
      if (msgEl.querySelector('button[data-gemini-review-btn="true"]')) {
        continue;
      }
      const btn = this.doc.createElement('button');
      btn.type = 'button';
      btn.setAttribute('data-gemini-review-btn', 'true');
      btn.textContent = '交给 Gemini 复核';
      btn.style.marginTop = '6px';
      btn.style.padding = '3px 8px';
      btn.style.fontSize = '12px';
      btn.style.borderRadius = '6px';
      btn.style.cursor = 'pointer';
      btn.addEventListener('click', () => {
        const clone = msgEl.cloneNode(true) as HTMLElement;
        clone.querySelectorAll('button').forEach((b) => b.remove());
        const text = (clone.textContent ?? '').trim();
        if (text) {
          void this.dispatchRequest(
            `${this.config.reviewPrefix}${text}`,
            'review',
            this.config.newChatEachTime
          );
        }
      });
      msgEl.appendChild(btn);
      injected++;
    }
    return injected;
  }

  revokePendingAutoCountdown(): void {
    if (this.pendingAutoTimer) {
      clearTimeout(this.pendingAutoTimer);
      this.pendingAutoTimer = null;
    }
    this.ui.onCountdownHide();
  }

  /**
   * Evaluates a completed ChatGPT assistant message under all v1.1 auto-loop
   * guardrails: messageId dedupe, L2 degraded circuit breaker, secret sentinel,
   * MAX_AUTO_TURNS, hourly quota, non-uniform 5–8s cooldown, and 3s revoke window.
   */
  handleAssistantCompleted(
    messageId: string,
    markdown: string,
    nowMs: number = Date.now()
  ): { scheduled: boolean; reason?: string; delayMs?: number } {
    if (!this.config.autoLoopEnabled) {
      return { scheduled: false, reason: 'autoLoopDisabled' };
    }
    if (this.processedMessageIds.has(messageId)) {
      return { scheduled: false, reason: 'duplicateMessage' };
    }

    // Circuit breaker: refuse auto-loop when ChatGPT DOM selectors are degraded (L2)
    const health = runDomHealthCheck('chatgpt', this.doc);
    if (health.degraded || health.criticalMissing.length > 0) {
      this.ui.onWarning('检测到页面 DOM 降级（L2），已自动熔断自动闭环以防误操作。');
      return { scheduled: false, reason: 'degradedCircuitBreaker' };
    }

    const prompt = extractAutoCallPrompt(markdown);
    if (!prompt) {
      return { scheduled: false, reason: 'noTag' };
    }

    const secretCheck = detectSensitiveSecret(prompt);
    if (secretCheck.matched) {
      this.processedMessageIds.add(messageId);
      this.ui.onWarning(`敏感凭证哨兵已拦截自动发送（命中：${secretCheck.reason}），请人工核查。`);
      return { scheduled: false, reason: 'secretBlocked' };
    }

    if (this.autoTurnCount >= LIMITS.MAX_AUTO_TURNS) {
      this.setAutoLoopEnabled(false);
      this.ui.onWarning(`已达到单次连续自动接力上限（${LIMITS.MAX_AUTO_TURNS} 轮），自动闭环已暂停。`);
      return { scheduled: false, reason: 'maxTurnsReached' };
    }

    const oneHourAgo = nowMs - 3_600_000;
    this.autoCallTimestamps = this.autoCallTimestamps.filter((ts) => ts >= oneHourAgo);
    if (this.autoCallTimestamps.length >= LIMITS.MAX_AUTO_CALLS_PER_HOUR) {
      this.setAutoLoopEnabled(false);
      this.ui.onWarning(`已达到每小时自动调用上限（${LIMITS.MAX_AUTO_CALLS_PER_HOUR} 次），请稍后再试。`);
      return { scheduled: false, reason: 'hourlyQuotaReached' };
    }

    this.processedMessageIds.add(messageId);
    const cooldownMs = randomDelayMs(
      LIMITS.AUTO_COOLDOWN_MIN_MS,
      LIMITS.AUTO_COOLDOWN_MAX_MS,
      this.rng
    );
    const totalDelayMs = Math.max(cooldownMs, LIMITS.AUTO_REVOKE_COUNTDOWN_MS);

    this.revokePendingAutoCountdown();
    this.ui.onCountdownShow(
      `自动闭环第 ${this.autoTurnCount + 1}/${LIMITS.MAX_AUTO_TURNS} 轮：将在 ${(totalDelayMs / 1000).toFixed(1)}s 后发送至 Gemini`
    );

    const scheduledEpoch = this.localEpoch;
    const scheduledConversationId = this.getConversationId();
    this.pendingAutoTimer = setTimeout(() => {
      this.pendingAutoTimer = null;
      this.ui.onCountdownHide();
      if (
        !this.config.autoLoopEnabled ||
        scheduledEpoch !== this.localEpoch ||
        this.getConversationId() !== scheduledConversationId
      ) {
        return;
      }
      // TOCTOU re-check: abort auto-send if DOM degraded or user started typing during countdown
      const recheckHealth = runDomHealthCheck('chatgpt', this.doc);
      if (recheckHealth.degraded || recheckHealth.criticalMissing.length > 0) {
        this.ui.onWarning('倒计时结束前检测到 DOM 降级，已取消自动发送。');
        return;
      }
      if (this.isUserDraftProtected()) {
        this.ui.onWarning('倒计时期间检测到你正在输入草稿，已取消本次自动发送。');
        return;
      }
      this.autoTurnCount += 1;
      this.autoCallTimestamps.push(Date.now());
      // Auto-loop forces independent new/temporary chat on Gemini for context isolation
      void this.dispatchRequest(prompt, 'auto', true);
    }, totalDelayMs);

    return { scheduled: true, delayMs: totalDelayMs };
  }

  insertIntoChatGPT(text: string, autoSubmit: boolean): boolean {
    const inputHit = queryStrict(this.doc, CHATGPT_SELECTORS.input, { requireVisible: true });
    if (!inputHit) {
      this.ui.onWarning('未找到 ChatGPT 输入框，请手动复制粘贴。');
      return false;
    }
    const getSendBtn = () =>
      queryStrict(this.doc, CHATGPT_SELECTORS.sendButton, { requireVisible: true })?.element ?? null;

    const res = injectTextAndVerify(inputHit.element, getSendBtn, text);
    if (!res.ok) {
      this.ui.onWarning('ChatGPT 输入框状态未同步，已放弃自动提交，请手动点击发送。');
      return false;
    }
    if (autoSubmit) {
      const btn = getSendBtn();
      if (btn) {
        reliableClick(btn);
      }
    }
    return true;
  }

  /**
   * Applies persisted chrome.storage.session snapshot only if the quadruple
   * (taskId, sourceTabId, conversationId, generationEpoch) matches this tab.
   */
  applyStorageSnapshot(
    state: SessionQueueState,
    currentTabId: number,
    nowMs: number = Date.now()
  ): void {
    const currentConv = this.getConversationId();
    const candidate =
      state.activeTask && state.activeTask.sourceTabId === currentTabId
        ? state.activeTask
        : state.lastCompletedTask && state.lastCompletedTask.sourceTabId === currentTabId
          ? state.lastCompletedTask
          : null;

    if (!candidate) {
      return;
    }

    if (
      candidate.conversationId !== currentConv ||
      candidate.generationEpoch < this.localEpoch
    ) {
      return;
    }

    if (this.activeTaskId && candidate.taskId !== this.activeTaskId) {
      return;
    }

    if (candidate.windowMode === 'background' && candidate.status === 'running') {
      this.ui.onWarning('Gemini 当前运行在后台标签页，长思考任务可能触发浏览器节流。');
    }

    if (candidate.status === 'running') {
      this.ui.onStatus(candidate.modelLabel ? `生成中 (${candidate.modelLabel})` : '生成中', 'running');
      if (candidate.latestChunk) {
        this.ui.onStreamText(candidate.latestChunk);
      }
      return;
    }

    if (candidate.status === 'completed' && !this.completedTaskIds.has(candidate.taskId)) {
      this.completedTaskIds.add(candidate.taskId);
      const finalText = candidate.finalText ?? candidate.latestChunk;
      this.ui.onStatus('已完成', 'done');
      this.ui.onStreamText(finalText);

      if (candidate.trigger === 'auto' && this.config.autoLoopEnabled) {
        const sanitized = sanitizeAndFormatReply(finalText, LIMITS.MAX_INJECT_CHARS);
        if (this.isUserDraftProtected(nowMs)) {
          this.ui.onPendingManualInject(
            sanitized,
            '检测到你正在输入草稿，自动闭环已降级为待手动确认回填。'
          );
        } else {
          this.insertIntoChatGPT(sanitized, true);
        }
      }
      return;
    }

    if (candidate.status === 'failed') {
      this.ui.onStatus('执行失败', 'error');
      this.ui.onWarning(candidate.errorMessage ?? `错误码：${candidate.errorCode}`);
      return;
    }

    if (candidate.status === 'cancelled') {
      this.ui.onStatus('已取消', 'idle');
    }
  }

  async cancelCurrentTask(): Promise<void> {
    this.revokePendingAutoCountdown();
    if (this.activeTaskId) {
      const id = this.activeTaskId;
      this.activeTaskId = null;
      await this.transport.cancelTask(id);
    }
    this.ui.onStatus('已取消', 'idle');
  }

  async emergencyStop(): Promise<void> {
    this.localEpoch += 1;
    this.activeTaskId = null;
    this.autoTurnCount = 0;
    this.setAutoLoopEnabled(false);
    this.revokePendingAutoCountdown();
    const res = await this.transport.emergencyStop();
    if (typeof res.generationEpoch === 'number' && res.generationEpoch > this.localEpoch) {
      this.localEpoch = res.generationEpoch;
    }
    this.ui.onStatus('已急停', 'idle');
    this.ui.onWarning('已触发急停：清空全部队列并关闭自动闭环。');
  }
}
