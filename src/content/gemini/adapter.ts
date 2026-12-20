import {
  GEMINI_SELECTORS,
  canSafelyDismissOverlay,
  findModalCloseButton,
  findOpenModalOverlay,
  isElementVisible,
  isHiddenByAriaOnly,
  queryAllStrict,
  queryStrict
} from '../../shared/selectors';
import { BridgeErrorCode, LIMITS } from '../../shared/types';
import { AttachmentPayload } from '../../shared/attachments';
import {
  AttachmentExtractionOptions,
  extractAttachmentsDetailed,
  getAssistantResponseRoots,
  getVideoWaitState,
  hasPendingMediaInResponse,
  inspectAssistantResponseRoots,
  resolveAssistantResponseRoot
} from './attachments';
import { detectAuthAndErrorState, detectErrorBannerText, extractCleanMarkdown } from './extractor';
import { GeminiRoute, pageId, sanitizeUrl } from '../../shared/conversation';
import {
  classifyTextDiff,
  clearInputElement,
  countTextLines,
  InjectResult,
  injectTextAndVerifyAsync,
  isButtonEnabled,
  normalizeComparableText,
  randomDelayMs,
  readInputText,
  reliableClick
} from './human-sim';

export class GeminiAdapterError extends Error {
  readonly code: BridgeErrorCode;
  readonly diagnostics?: Record<string, unknown>;

  constructor(
    code: BridgeErrorCode,
    message: string,
    diagnostics?: Record<string, unknown>
  ) {
    super(message);
    this.code = code;
    if (diagnostics) this.diagnostics = diagnostics;
  }
}

export interface SendAndStreamOptions {
  newChat: boolean;
  route?: GeminiRoute;
  onConversation?: (id: string) => void;
  onModelDetected?: (modelLabel: string) => void;
  onDelta: (cleanMarkdown: string) => void;
  onAttachments?: (attachments: AttachmentPayload[]) => void;
  onAttachmentError?: (message: string) => void;
  attachmentExtraction?: AttachmentExtractionOptions;
  attachmentTimeoutMs?: number;
  mediaReadyTimeoutMs?: number;
  mediaReadyPollMs?: number;
  taskTimeoutMs?: number;
  signal: AbortSignal;
  completionStableMs?: number;
  throttleMs?: number;
  pageResponseTimeoutMs?: number;
  humanDelayRange?: [number, number];
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new GeminiAdapterError('CANCELLED', 'Aborted before sleep'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new GeminiAdapterError('CANCELLED', 'Aborted during sleep'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function sanitizeRuntimeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/(?:https?|blob|data):[^\s)]+/gi, '[redacted_url]')
    .replace(/[?#][^\s]*/g, '')
    .replace(/[^\s/:]+:[^\s/@]+@/g, '')
    .slice(0, 200);
}

export class GeminiAdapter {
  private readonly doc: Document;
  private readonly getUrl: () => string;
  // Tracks ONLY a bridge-injected prompt whose pre-submit cleanup failed before click.
  // Cleared immediately upon successful clear or right before reliableClick(sendBtn).
  private lastUnsubmittedInject: {
    routeKey: string;
    normalizedPrompt: string;
    element: HTMLElement;
  } | null = null;

  constructor(doc: Document = document, getUrl: () => string = () => window.location.href) {
    this.doc = doc;
    this.getUrl = getUrl;
  }

  private routeKey(route: GeminiRoute | undefined): string {
    return route ? `${route.accountIndex}:${route.id ?? 'new'}` : 'unrouted';
  }

  private buildTextDiagnostics(
    prompt: string,
    rawDraft: string | null,
    extra?: {
      injectReturnedOk?: boolean;
      injectMethod?: InjectResult['method'];
      sendButtonFound?: boolean;
      sendButtonDisabled?: boolean | null;
      draftCleared?: boolean;
    }
  ): Record<string, unknown> {
    const actual = rawDraft ?? '';
    return {
      promptLength: prompt.length,
      inputLength: actual.length,
      promptLineCount: countTextLines(prompt),
      inputLineCount: countTextLines(actual),
      diffKind: classifyTextDiff(prompt, actual),
      ...(extra?.injectReturnedOk !== undefined ? { injectReturnedOk: extra.injectReturnedOk } : {}),
      ...(extra?.injectMethod !== undefined ? { injectMethod: extra.injectMethod } : {}),
      ...(extra?.sendButtonFound !== undefined ? { sendButtonFound: extra.sendButtonFound } : {}),
      ...(extra?.sendButtonDisabled !== undefined ? { sendButtonDisabled: extra.sendButtonDisabled } : {}),
      ...(extra?.draftCleared !== undefined ? { draftCleared: extra.draftCleared } : {})
    };
  }

  private buildDraftError(
    route: GeminiRoute,
    stage: string,
    prompt: string,
    rawDraft: string
  ): GeminiAdapterError {
    const snap = this.inspectRouteState(route, stage, prompt);
    const matches = snap.draftMatches === true;
    return new GeminiAdapterError('DRAFT_PRESENT', 'Gemini 输入框存在残留草稿，已阻止发送', {
      ...snap.diagnostics,
      ...this.buildTextDiagnostics(prompt, rawDraft),
      reason: matches ? 'draft_matches_prompt' : 'draft_present'
    });
  }

  private tryClearOwnedLeftover(route: GeminiRoute, input: HTMLElement, prompt: string): boolean {
    const owned = this.lastUnsubmittedInject;
    if (!owned) return false;
    const current = readInputText(input);
    if (!current) {
      this.lastUnsubmittedInject = null;
      return true;
    }
    const sameRoute = owned.routeKey === this.routeKey(route);
    const sameElement = owned.element === input && input.isConnected;
    const samePrompt = normalizeComparableText(current) === owned.normalizedPrompt;
    const matchesRequest = normalizeComparableText(prompt) === owned.normalizedPrompt;
    if (!sameRoute || !sameElement || !samePrompt || !matchesRequest) {
      return false;
    }
    const cleared = clearInputElement(input);
    if (cleared) {
      this.lastUnsubmittedInject = null;
    }
    return cleared;
  }

  detectModelLabel(): string {
    const hit = queryStrict(this.doc, GEMINI_SELECTORS.modelBadge, { requireVisible: true });
    return (hit?.element.textContent ?? '').trim() || 'Gemini Web';
  }

  private modelButton(): HTMLElement | undefined {
    const buttons = Array.from(this.doc.querySelectorAll<HTMLElement>(
      'bard-mode-switcher button, button[data-test-id="bard-mode-menu-button"]'
    )).filter(isElementVisible);
    return buttons.length === 1 ? buttons[0] : undefined;
  }

  private matchesModelText(text: string, model: 'helium' | 'neon'): boolean {
    const label = text.trim();
    return model === 'helium'
      ? /^(?:gemini\s*)?(?:氦|helium)$/i.test(label)
      : /^(?:gemini\s*)?neon$/i.test(label);
  }

  private matchesModel(
    element: HTMLElement | undefined,
    model: 'helium' | 'neon',
    isMenuItem = false
  ): boolean {
    if (!element) return false;
    const text = (element.textContent ?? '').trim();
    if (text && this.matchesModelText(text, model)) return true;
    const ariaLabel = (element.getAttribute('aria-label') ?? '').trim();
    if (ariaLabel) {
      if (this.matchesModelText(ariaLabel, model)) return true;
      if (!isMenuItem) {
        const quoted = /[“"]([^“”"]+)[”"]\s*$/.exec(ariaLabel)?.[1];
        if (quoted && this.matchesModelText(quoted, model)) return true;
      }
    }
    if (!isMenuItem) return false;
    const clone = element.cloneNode(true) as HTMLElement;
    clone
      .querySelectorAll('.trailing-badge, .badge, .leading-container')
      .forEach(node => node.remove());
    if (this.matchesModelText(clone.textContent ?? '', model)) return true;
    return Array.from(clone.querySelectorAll('.sublabel, .label')).some(part =>
      this.matchesModelText(part.textContent ?? '', model)
    );
  }

  private extractUserQueryText(turn: Element | undefined): string {
    if (!turn) return '';
    const query = turn.querySelector('.query-text') ?? turn;
    const lines = Array.from(query.querySelectorAll('.query-text-line'));
    if (lines.length > 0) {
      return lines.map(line => line.textContent ?? '').join('\n');
    }
    const clone = query.cloneNode(true) as Element;
    clone
      .querySelectorAll('.cdk-visually-hidden, .screen-reader-user-query-label')
      .forEach(node => node.remove());
    return clone.textContent ?? '';
  }

  private inspectRouteState(
    route: GeminiRoute | undefined,
    stage: string,
    prompt?: string
  ): {
    input: HTMLElement | null;
    actualId: string | null | undefined;
    urlMatched: boolean;
    inputCount: number;
    inputDisabled: boolean | null;
    hasStopButton: boolean;
    authState: string;
    hasVisibleErrorBanner: boolean;
    assistantMessageCount: number;
    rawAssistantMessageCount: number;
    ariaHiddenAssistantCount: number;
    hasOpenOverlay: boolean;
    userQueryCount: number;
    hasDraft: boolean | null;
    draftMatches: boolean | null;
    diagnostics: Record<string, unknown>;
  } {
    const rawUrl = this.getUrl();
    const safeUrl = sanitizeUrl(rawUrl);
    const actualId = route ? pageId(rawUrl, route.accountIndex) : undefined;
    const urlMatched = Boolean(route && actualId === route.id);
    const inputAll = queryAllStrict(this.doc, GEMINI_SELECTORS.input, { requireVisible: true });
    const inputCount = inputAll ? inputAll.elements.length : 0;
    const input = inputCount === 1 ? inputAll!.elements[0] ?? null : null;
    const inputDisabled = input
      ? input.matches(':disabled,[readonly],[aria-disabled=true],[contenteditable=false]')
      : null;
    const hasStopButton = this.isStopButtonVisible();
    const authState = detectAuthAndErrorState(this.doc, rawUrl);
    const hasVisibleErrorBanner =
      queryStrict(this.doc, GEMINI_SELECTORS.errorBanner, { requireVisible: true }) !== null;
    const rootDiag = inspectAssistantResponseRoots(this.doc);
    const assistantMessageCount = rootDiag.visibleRoots.length;
    const rawAssistantMessageCount = rootDiag.rawCount;
    const ariaHiddenAssistantCount = rootDiag.ariaHiddenCount;
    const hasOpenOverlay = rootDiag.hasOpenOverlay;
    const userQueryCount = this.doc.querySelectorAll('user-query').length;
    const rawDraft = input ? readInputText(input) : null;
    const hasDraft = rawDraft === null ? null : rawDraft.length > 0;
    const draftMatches =
      rawDraft === null || prompt === undefined
        ? null
        : normalizeComparableText(rawDraft) === normalizeComparableText(prompt);
    const diagnostics: Record<string, unknown> = {
      stage,
      expectedId: route?.id ?? null,
      expectedAccountIndex: route?.accountIndex ?? null,
      ...safeUrl,
      urlMatched,
      inputCount,
      inputDisabled,
      hasStopButton,
      authState,
      hasVisibleErrorBanner,
      assistantMessageCount,
      rawAssistantMessageCount,
      ariaHiddenAssistantCount,
      hasOpenOverlay,
      userQueryCount,
      ...(hasDraft !== null ? { hasDraft } : {}),
      ...(draftMatches !== null ? { draftMatches } : {})
    };
    return {
      input,
      actualId,
      urlMatched,
      inputCount,
      inputDisabled,
      hasStopButton,
      authState,
      hasVisibleErrorBanner,
      assistantMessageCount,
      rawAssistantMessageCount,
      ariaHiddenAssistantCount,
      hasOpenOverlay,
      userQueryCount,
      hasDraft,
      draftMatches,
      diagnostics
    };
  }

  private tryDismissBlockingOverlay(preferEscape = false): boolean {
    const authState = detectAuthAndErrorState(this.doc, this.getUrl());
    if (authState === 'BLOCKED' || authState === 'UNAUTHENTICATED') {
      return false;
    }
    const overlay = findOpenModalOverlay(this.doc);
    if (!overlay || !canSafelyDismissOverlay(overlay)) {
      return false;
    }
    if (!preferEscape) {
      const closeBtn = findModalCloseButton(overlay);
      if (closeBtn) {
        reliableClick(closeBtn);
        return true;
      }
    }
    const view = this.doc.defaultView;
    const KeyEventCtor = view?.KeyboardEvent ?? KeyboardEvent;
    const escEvent = new KeyEventCtor('keydown', {
      key: 'Escape',
      code: 'Escape',
      keyCode: 27,
      which: 27,
      bubbles: true,
      cancelable: true
    });
    overlay.dispatchEvent(escEvent);
    if (findOpenModalOverlay(this.doc) === overlay) {
      this.doc.dispatchEvent(
        new KeyEventCtor('keydown', {
          key: 'Escape',
          code: 'Escape',
          keyCode: 27,
          which: 27,
          bubbles: true,
          cancelable: true
        })
      );
    }
    return true;
  }

  private async ensureOverlayClearedForNode(target: Element, signal: AbortSignal): Promise<void> {
    if (!isHiddenByAriaOnly(target) || !findOpenModalOverlay(this.doc)) {
      return;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const dismissed = this.tryDismissBlockingOverlay(attempt > 0);
      if (!dismissed) return;
      await sleep(150, signal);
      if (!isHiddenByAriaOnly(target) || !findOpenModalOverlay(this.doc)) {
        return;
      }
    }
  }

  private async waitForMediaReadyIfNeeded(
    initialRoot: HTMLElement,
    opts: SendAndStreamOptions
  ): Promise<HTMLElement> {
    let currentRoot = initialRoot;
    await this.ensureOverlayClearedForNode(currentRoot, opts.signal);
    if (!hasPendingMediaInResponse(currentRoot)) {
      return currentRoot;
    }
    const timeoutMs = opts.mediaReadyTimeoutMs ?? LIMITS.MEDIA_READY_TIMEOUT_MS;
    if (timeoutMs <= 0) {
      return currentRoot;
    }
    const pollMs = Math.max(50, opts.mediaReadyPollMs ?? LIMITS.MEDIA_READY_POLL_MS);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (opts.signal.aborted) {
        throw new GeminiAdapterError('CANCELLED', '任务已取消');
      }
      const remaining = deadline - Date.now();
      await sleep(Math.min(pollMs, Math.max(1, remaining)), opts.signal);
      if (!currentRoot.isConnected) {
        const msgs = this.getAssistantMessages();
        const latest = msgs[msgs.length - 1];
        if (latest) {
          currentRoot = resolveAssistantResponseRoot(latest);
        }
      }
      await this.ensureOverlayClearedForNode(currentRoot, opts.signal);
      if (!hasPendingMediaInResponse(currentRoot)) {
        return currentRoot;
      }
    }
    return currentRoot;
  }

  private createRouteReadinessError(
    route: GeminiRoute | undefined,
    stage: string,
    expectedInput?: HTMLElement,
    prompt?: string,
    extra?: Record<string, unknown>
  ): GeminiAdapterError {
    const snap = this.inspectRouteState(route, stage, prompt);
    const make = (code: BridgeErrorCode, reason: string, message: string) =>
      new GeminiAdapterError(code, message, {
        ...snap.diagnostics,
        reason,
        ...extra
      });
    if (!route || !snap.urlMatched) {
      return make(
        'CONVERSATION_MISMATCH',
        !route ? 'missing_route' : snap.actualId === undefined ? 'unexpected_url' : 'conversation_id_mismatch',
        '当前页面对话 ID 或账号与目标不匹配'
      );
    }
    if (snap.authState === 'UNAUTHENTICATED') {
      return make('AUTH_REQUIRED', 'auth_unauthenticated', 'Gemini 未登录，请先在 Gemini 标签页完成登录');
    }
    if (snap.authState === 'BLOCKED') {
      return make('GEMINI_BLOCKED', 'auth_blocked', 'Gemini 触发验证码或风控拦截，请手动处理');
    }
    if (snap.hasVisibleErrorBanner) {
      return make('GEMINI_ERROR_BANNER', 'visible_error_banner', 'Gemini 页面显示可见错误提示，已阻止继续发送');
    }
    if (snap.hasStopButton) {
      return make('PAGE_BUSY', 'stop_button_visible', 'Gemini 页面仍在生成中（Stop 按钮可见），已阻止发送');
    }
    if (
      snap.rawAssistantMessageCount > 0 &&
      (snap.assistantMessageCount === 0 || snap.inputCount === 0) &&
      (snap.hasOpenOverlay || snap.ariaHiddenAssistantCount > 0)
    ) {
      return make(
        'INPUT_NOT_READY',
        snap.hasOpenOverlay ? 'overlay_blocking_history' : 'history_aria_hidden',
        snap.hasOpenOverlay
          ? 'Gemini 页面存在未关闭的弹窗或灯箱遮挡了历史消息，请关闭后重试'
          : 'Gemini 历史消息容器被 aria-hidden 遮挡，无法确认对话状态'
      );
    }
    if (snap.inputCount === 0) {
      return make('INPUT_NOT_READY', 'input_missing', 'Gemini 输入框未出现或不可见');
    }
    if (snap.inputCount > 1) {
      return make('INPUT_NOT_READY', 'input_not_unique', 'Gemini 页面存在多个可见输入框，无法唯一确认');
    }
    if (snap.inputDisabled) {
      return make('INPUT_NOT_READY', 'input_disabled', 'Gemini 输入框当前处于禁用或只读状态');
    }
    if (snap.authState !== 'READY') {
      return make(
        'INPUT_NOT_READY',
        snap.authState === 'LOADING' ? 'auth_loading' : 'auth_unknown',
        `Gemini 页面尚未就绪（${snap.authState}）`
      );
    }
    if (!route.id && snap.userQueryCount > 0) {
      return make('CONVERSATION_MISMATCH', 'unexpected_user_query', '新建对话页面已存在历史提问，已阻止发送');
    }
    if (route.id && snap.assistantMessageCount === 0) {
      return make(
        'CONVERSATION_HISTORY_MISSING',
        'conversation_history_empty',
        '目标既有对话未加载出历史消息（可能已删除、无权限或尚未加载完成）'
      );
    }
    if (!route.id && snap.assistantMessageCount > 0) {
      return make('CONVERSATION_MISMATCH', 'unexpected_history_on_new_chat', '新建对话页面已存在历史回复，已阻止发送');
    }
    if (expectedInput && snap.input !== expectedInput) {
      return make('INPUT_NOT_READY', 'input_replaced', 'Gemini 输入框节点在发送前发生变化，已阻止发送');
    }
    return make('INPUT_NOT_READY', 'not_ready', 'Gemini 输入框或目标对话未就绪');
  }

  private async selectModel(route: GeminiRoute, signal: AbortSignal): Promise<void> {
    const model = route.switchModel;
    if (!model) return;
    const unsupported = (reason: string, extra?: Record<string, unknown>) =>
      new GeminiAdapterError('MODEL_SWITCH_UNSUPPORTED', '无法唯一确认模型菜单或目标选项', {
        ...this.inspectRouteState(route, 'model_switch').diagnostics,
        reason,
        ...extra
      });
    const verify = () => {
      if (signal.aborted) throw new GeminiAdapterError('CANCELLED', '任务已取消');
      if (!route.id || pageId(this.getUrl(), route.accountIndex) !== route.id ||
          !this.getAssistantMessages().length || this.isStopButtonVisible()) {
        const snap = this.inspectRouteState(route, 'model_switch');
        const reason = !route.id || !snap.urlMatched
          ? 'url_changed'
          : snap.hasStopButton
            ? 'stop_button_visible'
            : 'conversation_history_empty';
        throw new GeminiAdapterError('CONVERSATION_NAVIGATION_FAILED', '切换模型时对话发生变化', {
          ...snap.diagnostics,
          reason
        });
      }
    };
    verify();
    const button = this.modelButton();
    if (!button || !isButtonEnabled(button)) {
      throw unsupported(!button ? 'model_button_missing' : 'model_button_disabled', {
        modelButtonDisabled: button ? !isButtonEnabled(button) : null
      });
    }
    if (this.matchesModel(button, model)) return;
    if (button.getAttribute('aria-expanded') !== 'true') reliableClick(button);
    const deadline = Date.now() + 3000;
    let selected = false;
    while (Date.now() < deadline) {
      await sleep(100, signal);
      verify();
      if (selected) {
        if (this.matchesModel(this.modelButton(), model)) return;
        continue;
      }
      const controls = button.getAttribute('aria-controls') || button.getAttribute('aria-owns');
      let menu: HTMLElement | null = null;
      if (controls) {
        const linked = this.doc.getElementById(controls);
        if (linked && isElementVisible(linked)) menu = linked;
      } else {
        const menus = Array.from(
          this.doc.querySelectorAll<HTMLElement>('gem-menu[role="menu"], [role="menu"]')
        ).filter(candidate =>
          isElementVisible(candidate) &&
          candidate.querySelector('[role="menuitemradio"]') !== null
        );
        if (menus.length > 1) throw unsupported('model_menu_ambiguous', { menuFound: true });
        menu = menus[0] ?? null;
      }
      if (!menu) continue;
      const items = Array.from(menu.querySelectorAll<HTMLElement>(
        '[role="menuitem"], [role="menuitemradio"], [role="option"]'
      )).filter(item => isElementVisible(item) && this.matchesModel(item, model, true));
      if (!items.length) continue;
      const item = items[0];
      if (items.length !== 1 || !item || !isButtonEnabled(item) || item.closest('a')) {
        throw unsupported(
          items.length !== 1 ? 'model_item_ambiguous' : 'model_item_disabled',
          { menuFound: true, menuItemCount: items.length, menuItemDisabled: item ? !isButtonEnabled(item) : null }
        );
      }
      reliableClick(item);
      selected = true;
    }
    if (!selected) throw unsupported('model_menu_timeout', { selected: false });
    throw new GeminiAdapterError('MODEL_SWITCH_FAILED', '模型选择后未能确认当前模型', {
      ...this.inspectRouteState(route, 'model_switch').diagnostics,
      reason: 'model_confirm_timeout',
      selected: true
    });
  }

  private getAssistantMessages(): HTMLElement[] {
    // A previous text turn must not hide a later image-only turn without message-content.
    return getAssistantResponseRoots(this.doc).map(root =>
      root.querySelector<HTMLElement>('message-content, .markdown') ?? root
    );
  }

  private getResponseMediaSignature(messageEl: HTMLElement): string {
    const parts: string[] = [];
    const root = resolveAssistantResponseRoot(messageEl);
    root.querySelectorAll('img[src]').forEach((img) => {
      parts.push(`img:${img.getAttribute('src') ?? ''}`);
    });
    root.querySelectorAll('video').forEach((video) => {
      const currentSrc =
        typeof (video as HTMLVideoElement).currentSrc === 'string'
          ? (video as HTMLVideoElement).currentSrc
          : '';
      const src = currentSrc || video.getAttribute('src') || '';
      const sources = Array.from(video.querySelectorAll('source[src]'))
        .map((s) => `${s.getAttribute('type') ?? ''}:${s.getAttribute('src') ?? ''}`)
        .join(',');
      parts.push(`video:${src}:${sources}`);
    });
    const videoState = getVideoWaitState(root);
    if (videoState !== 'none') {
      parts.push(`videoState:${videoState}`);
    }
    root
      .querySelectorAll(
        'generated-image, generated-video, canvas-panel, canvas-document, canvas-output, generated-canvas, canvas-editor, [data-canvas-content], a[download]'
      )
      .forEach((node) => {
        const tag = node.tagName.toLowerCase();
        const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
        const href = node.getAttribute('href') ?? '';
        parts.push(`${tag}:${href}:${text}`);
      });
    return parts.join('|');
  }

  private isStopButtonVisible(): boolean {
    return queryStrict(this.doc, GEMINI_SELECTORS.stopButton, { requireVisible: true }) !== null;
  }

  private hasEndActionBar(baselineActionCount: number): boolean {
    const hit = queryAllStrict(this.doc, GEMINI_SELECTORS.messageActions, { requireVisible: true });
    const count = hit ? hit.elements.length : 0;
    return count > baselineActionCount;
  }

  private async waitForNewChatReady(hadMessages: boolean, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + 5000;
    let stableHits = 0;
    while (Date.now() < deadline) {
      const inputHit = queryStrict(this.doc, GEMINI_SELECTORS.input, {
        requireVisible: true,
        requireUnique: true
      });
      const cleared = !hadMessages || this.getAssistantMessages().length === 0;
      if (inputHit && inputHit.element.isConnected && cleared) {
        stableHits++;
        if (stableHits >= 2) {
          return;
        }
      } else {
        stableHits = 0;
      }
      await sleep(100, signal);
    }
  }

  async sendAndStream(prompt: string, opts: SendAndStreamOptions): Promise<string> {
    const route = opts.route;
    const readyInput = (stage: string) => {
      if (!route || pageId(this.getUrl(), route.accountIndex) !== route.id) {
        throw this.createRouteReadinessError(route, stage, undefined, prompt);
      }
      const input = queryStrict(this.doc, GEMINI_SELECTORS.input, {
        requireVisible: true, requireUnique: true
      })?.element;
      if (!input || input.matches(':disabled,[readonly],[aria-disabled=true],[contenteditable=false]') ||
          this.isStopButtonVisible() || detectAuthAndErrorState(this.doc, this.getUrl()) !== 'READY' ||
          (!route.id && this.doc.querySelector('user-query')) ||
          queryStrict(this.doc, GEMINI_SELECTORS.errorBanner, { requireVisible: true }) ||
          (this.getAssistantMessages().length > 0) !== !!route.id) return null;
      return input;
    };
    if (route) {
      const waitStartedAt = Date.now();
      const deadline = waitStartedAt + 10000;
      let overlayDismissAttempts = 0;
      while (!readyInput('wait_ready')) {
        if (overlayDismissAttempts < 2) {
          const rootDiag = inspectAssistantResponseRoots(this.doc);
          if (
            rootDiag.hasOpenOverlay &&
            rootDiag.rawCount > 0 &&
            (rootDiag.visibleRoots.length === 0 || rootDiag.ariaHiddenCount > 0)
          ) {
            if (this.tryDismissBlockingOverlay(overlayDismissAttempts > 0)) {
              overlayDismissAttempts++;
            }
          }
        }
        if (Date.now() >= deadline) {
          throw this.createRouteReadinessError(route, 'wait_ready', undefined, prompt, {
            elapsedMs: Date.now() - waitStartedAt
          });
        }
        await sleep(150, opts.signal);
      }
    }
    const authState = detectAuthAndErrorState(this.doc, this.getUrl());
    if (authState === 'UNAUTHENTICATED') {
      throw new GeminiAdapterError('AUTH_REQUIRED', 'Gemini 未登录，请先在 Gemini 标签页完成登录');
    }
    if (authState === 'BLOCKED') {
      throw new GeminiAdapterError('GEMINI_BLOCKED', 'Gemini 触发验证码或风控拦截，请手动处理');
    }
    if (authState !== 'READY') {
      throw new GeminiAdapterError('SELECTOR_FAILED', `Gemini 页面尚未就绪 (${authState})`);
    }

    if (!route && opts.newChat) {
      const prevMessages = this.getAssistantMessages();
      const newChatBtn = queryStrict(this.doc, GEMINI_SELECTORS.newChatButton, {
        requireVisible: true
      });
      if (newChatBtn) {
        reliableClick(newChatBtn.element);
        await this.waitForNewChatReady(prevMessages.length > 0, opts.signal);
      }
    }

    if (route?.switchModel) {
      const input = readyInput('pre_model_switch');
      if (!input) {
        throw this.createRouteReadinessError(route, 'pre_model_switch', undefined, prompt);
      }
      const preSwitchDraft = readInputText(input);
      if (preSwitchDraft && !this.tryClearOwnedLeftover(route, input, prompt)) {
        throw this.buildDraftError(route, 'pre_model_switch', prompt, preSwitchDraft);
      }
      await this.selectModel(route, opts.signal);
    }
    const modelLabel = this.detectModelLabel();
    opts.onModelDetected?.(modelLabel);

    const inputHit = queryStrict(this.doc, GEMINI_SELECTORS.input, {
      requireVisible: true,
      requireUnique: true
    });
    if (!inputHit) {
      throw new GeminiAdapterError('SELECTOR_FAILED', '未找到唯一的 Gemini 输入框');
    }

    const getSendBtn = () =>
      queryStrict(this.doc, GEMINI_SELECTORS.sendButton, { requireVisible: true })?.element ?? null;

    const baselineMsgCount = this.getAssistantMessages().length;
    const baselineActionHit = queryAllStrict(this.doc, GEMINI_SELECTORS.messageActions, {
      requireVisible: true
    });
    const baselineActionCount = baselineActionHit ? baselineActionHit.elements.length : 0;

    if (route) {
      const ready = readyInput('pre_inject');
      if (ready !== inputHit.element) {
        throw this.createRouteReadinessError(route, 'pre_inject', inputHit.element, prompt);
      }
      const existingDraft = readInputText(inputHit.element);
      if (existingDraft && !this.tryClearOwnedLeftover(route, inputHit.element, prompt)) {
        throw this.buildDraftError(route, 'pre_inject', prompt, existingDraft);
      }
    }

    const wasEmptyBeforeInject = readInputText(inputHit.element).length === 0;
    let bridgeInjected = false;
    let submitted = false;
    let injectResult: InjectResult | null = null;
    const cleanupUnsubmitted = (): boolean => {
      if (submitted || !bridgeInjected || !wasEmptyBeforeInject) {
        return false;
      }
      if (!inputHit.element.isConnected) {
        return false;
      }
      if (route && pageId(this.getUrl(), route.accountIndex) !== route.id) {
        return false;
      }
      if (this.isStopButtonVisible()) {
        return false;
      }
      const cleared = clearInputElement(inputHit.element);
      if (cleared) {
        if (this.lastUnsubmittedInject?.element === inputHit.element) {
          this.lastUnsubmittedInject = null;
        }
        bridgeInjected = false;
      } else {
        this.lastUnsubmittedInject = {
          routeKey: this.routeKey(route),
          normalizedPrompt: normalizeComparableText(prompt),
          element: inputHit.element
        };
      }
      return cleared;
    };

    if (wasEmptyBeforeInject) {
      bridgeInjected = true;
    }

    let sendBtn: HTMLElement | null = null;
    try {
      injectResult = await injectTextAndVerifyAsync(inputHit.element, getSendBtn, prompt, {
        signal: opts.signal
      });
      if (opts.signal.aborted) {
        const snap = this.inspectRouteState(route, 'inject', prompt);
        const rawDraft = inputHit.element.isConnected ? readInputText(inputHit.element) : null;
        const draftCleared = cleanupUnsubmitted();
        throw new GeminiAdapterError('CANCELLED', '任务已取消', {
          ...snap.diagnostics,
          ...this.buildTextDiagnostics(prompt, rawDraft, {
            injectReturnedOk: injectResult.ok,
            injectMethod: injectResult.method,
            sendButtonFound: injectResult.sendButtonFound,
            sendButtonDisabled: injectResult.sendButtonDisabled,
            draftCleared
          }),
          reason: 'signal_aborted'
        });
      }
      if (!injectResult.ok) {
        const snap = this.inspectRouteState(route, 'inject', prompt);
        const rawDraft = inputHit.element.isConnected ? readInputText(inputHit.element) : null;
        const draftCleared = cleanupUnsubmitted();
        throw new GeminiAdapterError('INJECT_VERIFY_FAILED', injectResult.reason ?? 'Gemini 输入框状态未同步', {
          ...snap.diagnostics,
          ...this.buildTextDiagnostics(prompt, rawDraft, {
            injectReturnedOk: false,
            injectMethod: injectResult.method,
            sendButtonFound: injectResult.sendButtonFound,
            sendButtonDisabled: injectResult.sendButtonDisabled,
            draftCleared
          }),
          ...(injectResult.sendButtonFound !== undefined
            ? { sendButtonPresent: injectResult.sendButtonFound }
            : {}),
          reason: 'inject_verify_failed'
        });
      }

      const [minDelay, maxDelay] = opts.humanDelayRange ?? [
        LIMITS.HUMAN_DELAY_MIN_MS,
        LIMITS.HUMAN_DELAY_MAX_MS
      ];
      await sleep(randomDelayMs(minDelay, maxDelay), opts.signal);

      sendBtn = getSendBtn();
      if (!sendBtn) {
        const snap = this.inspectRouteState(route, 'pre_submit', prompt);
        const rawDraft = inputHit.element.isConnected ? readInputText(inputHit.element) : null;
        const draftCleared = cleanupUnsubmitted();
        throw new GeminiAdapterError('SELECTOR_FAILED', '发送按钮不可用', {
          ...snap.diagnostics,
          ...this.buildTextDiagnostics(prompt, rawDraft, {
            injectReturnedOk: true,
            injectMethod: injectResult.method,
            sendButtonFound: false,
            sendButtonDisabled: null,
            draftCleared
          }),
          sendButtonPresent: false,
          reason: 'send_button_missing'
        });
      }
      if (route) {
        if (opts.signal.aborted) {
          const snap = this.inspectRouteState(route, 'pre_submit', prompt);
          const rawDraft = inputHit.element.isConnected ? readInputText(inputHit.element) : null;
          const draftCleared = cleanupUnsubmitted();
          throw new GeminiAdapterError('CANCELLED', '任务已取消', {
            ...snap.diagnostics,
            ...this.buildTextDiagnostics(prompt, rawDraft, {
              injectReturnedOk: true,
              injectMethod: injectResult.method,
              sendButtonFound: true,
              sendButtonDisabled: !isButtonEnabled(sendBtn),
              draftCleared
            }),
            reason: 'signal_aborted'
          });
        }
        const ready = readyInput('pre_submit');
        if (ready !== inputHit.element) {
          const err = this.createRouteReadinessError(route, 'pre_submit', inputHit.element, prompt);
          cleanupUnsubmitted();
          throw err;
        }
        if (!isButtonEnabled(sendBtn)) {
          const snap = this.inspectRouteState(route, 'pre_submit', prompt);
          const rawDraft = inputHit.element.isConnected ? readInputText(inputHit.element) : null;
          const draftCleared = cleanupUnsubmitted();
          throw new GeminiAdapterError('INPUT_NOT_READY', '发送按钮当前不可点击', {
            ...snap.diagnostics,
            ...this.buildTextDiagnostics(prompt, rawDraft, {
              injectReturnedOk: true,
              injectMethod: injectResult.method,
              sendButtonFound: true,
              sendButtonDisabled: true,
              draftCleared
            }),
            reason: 'send_button_disabled',
            sendButtonPresent: true,
            sendButtonDisabled: true
          });
        }
        const preSubmitDraft = readInputText(inputHit.element);
        if (normalizeComparableText(preSubmitDraft) !== normalizeComparableText(prompt)) {
          const snap = this.inspectRouteState(route, 'pre_submit', prompt);
          const draftCleared = cleanupUnsubmitted();
          throw new GeminiAdapterError('INJECT_VERIFY_FAILED', '发送前输入框文本校验未通过，已阻止发送', {
            ...snap.diagnostics,
            ...this.buildTextDiagnostics(prompt, preSubmitDraft, {
              injectReturnedOk: true,
              injectMethod: injectResult.method,
              sendButtonFound: true,
              sendButtonDisabled: false,
              draftCleared
            }),
            sendButtonPresent: true,
            reason: 'prompt_text_mismatch',
            draftMatches: false
          });
        }
      }
      if (route?.switchModel && !this.matchesModel(this.modelButton(), route.switchModel)) {
        const snap = this.inspectRouteState(route, 'pre_submit', prompt);
        const rawDraft = inputHit.element.isConnected ? readInputText(inputHit.element) : null;
        const draftCleared = cleanupUnsubmitted();
        throw new GeminiAdapterError('MODEL_SWITCH_FAILED', '发送前模型已变化', {
          ...snap.diagnostics,
          ...this.buildTextDiagnostics(prompt, rawDraft, {
            injectReturnedOk: true,
            injectMethod: injectResult.method,
            sendButtonFound: Boolean(sendBtn),
            sendButtonDisabled: sendBtn ? !isButtonEnabled(sendBtn) : null,
            draftCleared
          }),
          reason: 'model_changed_before_submit'
        });
      }
    } catch (err) {
      // Covers abort during sleep or any unexpected throw strictly before submit.
      cleanupUnsubmitted();
      throw err;
    }

    // Point of no return: never auto-clear or auto-retry past this line.
    submitted = true;
    this.lastUnsubmittedInject = null;
    reliableClick(sendBtn);
    let candidate: string | undefined;
    let actual: string | undefined;
    type PageCheckResult =
      | { ok: true }
      | { ok: false; code: BridgeErrorCode; reason: string; message: string; extra?: Record<string, unknown> };
    const checkPage = (): PageCheckResult => {
      if (!route) return { ok: true };
      const id = pageId(this.getUrl(), route.accountIndex);
      if (id === undefined || ((candidate || route.id) && id !== (candidate || route.id))) {
        return {
          ok: false,
          code: 'CONVERSATION_MISMATCH',
          reason: id === undefined ? 'unexpected_url' : 'conversation_id_mismatch',
          message: '提交后页面对话 ID 或账号与目标不匹配'
        };
      }
      if (id && !actual) {
        candidate = id;
        if (!route.id) {
          // Only bind a fresh URL when the submitted turn is visible in this document.
          const turns = this.doc.querySelectorAll('user-query');
          if (!turns.length && Date.now() - submittedAt < 5000) return { ok: true };
          if (turns.length !== 1) {
            return {
              ok: false,
              code: 'POST_SUBMIT_VERIFY_FAILED',
              reason: turns.length === 0 ? 'user_query_missing' : 'user_query_not_unique',
              message: '提交后页面未能唯一确认本轮提问节点',
              extra: { userQueryCount: turns.length }
            };
          }
          if (normalizeComparableText(this.extractUserQueryText(turns[0])) !== normalizeComparableText(prompt)) {
            return {
              ok: false,
              code: 'POST_SUBMIT_VERIFY_FAILED',
              reason: 'user_query_mismatch',
              message: '提交后页面提问内容与本次发送内容不一致',
              extra: { userQueryCount: 1, promptMatches: false }
            };
          }
        }
        actual = id;
        opts.onConversation?.(id);
      }
      return { ok: true };
    };
    const submittedAt = Date.now();

    const stableMs = opts.completionStableMs ?? LIMITS.COMPLETION_STABLE_MS;
    const throttleMs = opts.throttleMs ?? LIMITS.OBSERVER_THROTTLE_MS;
    const pageResponseTimeoutMs = opts.pageResponseTimeoutMs ?? LIMITS.PAGE_RESPONSE_TIMEOUT_MS;
    const attachmentTimeoutMs =
      opts.attachmentTimeoutMs ?? LIMITS.ATTACHMENT_EXTRACTION_TIMEOUT_MS;

    return new Promise<string>((resolve, reject) => {
      let lastText = '';
      let lastChangeAt = Date.now();
      let stopAbsentSince: number | null = null;
      let dirty = true;
      let settled = false;
      let responseStarted = false;
      let mediaSignature = '';

      const cleanup = () => {
        settled = true;
        observer.disconnect();
        clearInterval(ticker);
        opts.signal.removeEventListener('abort', onAbort);
      };

      const onAbort = () => {
        if (settled) return;
        const stopHit = queryStrict(this.doc, GEMINI_SELECTORS.stopButton, { requireVisible: true });
        if (stopHit) {
          reliableClick(stopHit.element);
        }
        cleanup();
        reject(new GeminiAdapterError('CANCELLED', '任务已取消'));
      };
      opts.signal.addEventListener('abort', onAbort, { once: true });

      const observer = new MutationObserver(() => {
        // Only set dirty flag inside MutationObserver callback (never reflow synchronously)
        dirty = true;
      });
      const observeRoot = this.doc.querySelector('main') ?? this.doc.body;
      if (observeRoot) {
        observer.observe(observeRoot, {
          childList: true, subtree: true, characterData: true, attributeFilter: ['src', 'href']
        });
      }

      const evaluate = () => {
        if (settled) return;
        const now = Date.now();

        const pageCheck = checkPage();
        if (!pageCheck.ok) {
          cleanup();
          reject(
            new GeminiAdapterError(pageCheck.code, pageCheck.message, {
              ...this.inspectRouteState(route, 'post_submit').diagnostics,
              reason: pageCheck.reason,
              elapsedMs: now - submittedAt,
              ...pageCheck.extra
            })
          );
          return;
        }
        const errorText = detectErrorBannerText(this.doc);
        if (errorText) {
          cleanup();
          reject(
            new GeminiAdapterError('GEMINI_RATE_LIMITED', `Gemini 返回错误：${errorText}`, {
              ...this.inspectRouteState(route, 'streaming').diagnostics,
              reason: 'rate_limit_or_error_banner',
              elapsedMs: now - submittedAt
            })
          );
          return;
        }

        if (route && !actual && now - submittedAt < pageResponseTimeoutMs) return;
        if (route && !actual) {
          cleanup();
          reject(
            new GeminiAdapterError('POST_SUBMIT_VERIFY_FAILED', '提交后未能在限定时间内确认对话 ID', {
              ...this.inspectRouteState(route, 'post_submit').diagnostics,
              reason: 'conversation_id_timeout',
              elapsedMs: now - submittedAt
            })
          );
          return;
        }
        if (dirty) {
          dirty = false;
          const msgs = this.getAssistantMessages();
          if (msgs.length > baselineMsgCount) {
            const latest = msgs[msgs.length - 1];
            if (latest) {
              const cleaned = extractCleanMarkdown(latest);
              const nextMediaSignature = this.getResponseMediaSignature(latest);
              const textChanged = cleaned !== lastText;
              const mediaChanged = nextMediaSignature !== mediaSignature;
              if (textChanged) {
                lastText = cleaned;
              }
              if (mediaChanged) {
                mediaSignature = nextMediaSignature;
              }
              if ((textChanged && cleaned.length > 0) || mediaChanged) {
                lastChangeAt = now;
              }
              if (cleaned && textChanged) {
                opts.onDelta(cleaned);
              }
            }
          }
        }

        const stopVisible = this.isStopButtonVisible();
        if (
          !responseStarted &&
          (stopVisible || lastText.length > 0 || this.getAssistantMessages().length > baselineMsgCount)
        ) {
          responseStarted = true;
        }
        if (!responseStarted && now - submittedAt >= pageResponseTimeoutMs) {
          cleanup();
          reject(
            new GeminiAdapterError(
              'PAGE_UNRESPONSIVE',
              `Gemini 页面在发送后 ${Math.round(pageResponseTimeoutMs / 1000)}s 内未响应（页面未响应）`,
              {
                elapsedMs: now - submittedAt,
                responseStarted,
                assistantDelta: this.getAssistantMessages().length - baselineMsgCount,
                lastTextLength: lastText.length,
                hasMedia: mediaSignature.length > 0,
                stopVisible,
                actionBarPresent: this.hasEndActionBar(baselineActionCount)
              }
            )
          );
          return;
        }
        if (stopVisible) {
          stopAbsentSince = null;
          return;
        }

        if (stopAbsentSince === null) {
          stopAbsentSince = now;
        }

        const stopGoneLongEnough = now - stopAbsentSince >= stableMs;
        const hasResponseContent = lastText.length > 0 || mediaSignature.length > 0;
        const contentStableLongEnough = hasResponseContent && now - lastChangeAt >= stableMs;
        const actionBarPresent = this.hasEndActionBar(baselineActionCount);

        if (stopGoneLongEnough && contentStableLongEnough && actionBarPresent) {
          const msgs = this.getAssistantMessages();
          const latest = msgs[msgs.length - 1];
          const videoState = latest ? getVideoWaitState(resolveAssistantResponseRoot(latest)) : 'none';
          const videoBudgetMs =
            typeof opts.taskTimeoutMs === 'number' &&
            Number.isFinite(opts.taskTimeoutMs) &&
            opts.taskTimeoutMs > 0
              ? opts.taskTimeoutMs
              : LIMITS.STANDARD_TIMEOUT_MS;
          const videoWaitPending = videoState === 'generating' || videoState === 'ready_pending';
          if (videoWaitPending && now - submittedAt < videoBudgetMs) {
            // Keep waiting within the task timeout budget for async Veo video
            // rendering instead of exiting after the 2.5s text-stability window.
            return;
          }
          const skipMediaReadyWait = videoWaitPending;
          cleanup();
          let attachmentSettled = false;
          const finish = (attachments: AttachmentPayload[]) => {
            try {
              opts.onAttachments?.(attachments);
            } catch {
              // Listener errors must not lose the text response.
            }
            if (route) {
              const postFinishCheck = checkPage();
              if (!postFinishCheck.ok) {
                reject(
                  new GeminiAdapterError(postFinishCheck.code, postFinishCheck.message, {
                    ...this.inspectRouteState(route, 'post_finish').diagnostics,
                    reason: postFinishCheck.reason,
                    elapsedMs: Date.now() - submittedAt,
                    ...postFinishCheck.extra
                  })
                );
                return;
              }
              if (!actual) {
                reject(
                  new GeminiAdapterError('POST_SUBMIT_VERIFY_FAILED', '回复完成时未能确认目标对话 ID', {
                    ...this.inspectRouteState(route, 'post_finish').diagnostics,
                    reason: 'conversation_id_missing',
                    elapsedMs: Date.now() - submittedAt
                  })
                );
                return;
              }
            }
            resolve(lastText);
          };
          const reportAttachmentError = (message: string) => {
            try {
              opts.onAttachmentError?.(message);
            } catch {
              // ignore callback failures
            }
          };
          if (!latest) {
            finish([]);
            return;
          }
          const responseRoot = resolveAssistantResponseRoot(latest);
          const responseIndex = msgs.length - 1;
          void (async () => {
            let targetRoot = responseRoot;
            try {
              if (skipMediaReadyWait) {
                await this.ensureOverlayClearedForNode(targetRoot, opts.signal);
              } else {
                targetRoot = await this.waitForMediaReadyIfNeeded(responseRoot, opts);
              }
            } catch (err) {
              if (err instanceof GeminiAdapterError && err.code === 'CANCELLED') {
                reject(err);
                return;
              }
            }
            if (opts.signal.aborted) {
              reject(new GeminiAdapterError('CANCELLED', '任务已取消'));
              return;
            }
            const attachmentTimer = setTimeout(() => {
              if (attachmentSettled) return;
              attachmentSettled = true;
              reportAttachmentError(`附件提取超时（${attachmentTimeoutMs}ms），已保留文本回复`);
              finish([]);
            }, attachmentTimeoutMs);
            try {
              const extracted = await extractAttachmentsDetailed(targetRoot, {
                ...opts.attachmentExtraction,
                responseIndex
              });
              if (attachmentSettled) return;
              attachmentSettled = true;
              clearTimeout(attachmentTimer);
              if (extracted.attachmentError) {
                reportAttachmentError(extracted.attachmentError);
              }
              finish(extracted.attachments);
            } catch (err) {
              if (attachmentSettled) return;
              attachmentSettled = true;
              clearTimeout(attachmentTimer);
              reportAttachmentError(`附件提取失败：${sanitizeRuntimeErrorMessage(err)}`);
              finish([]);
            }
          })();
        }
      };

      const ticker = setInterval(evaluate, throttleMs);
    });
  }
}
