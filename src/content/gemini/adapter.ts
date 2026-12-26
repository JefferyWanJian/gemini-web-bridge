import {
  GEMINI_SELECTORS,
  SelectorPair,
  canSafelyDismissOverlay,
  findModalCloseButton,
  findOpenModalOverlay,
  isElementVisible,
  isHiddenByAriaOnly,
  queryAllStrict,
  queryStrict
} from '../../shared/selectors';
import {
  AttachmentStatus,
  BridgeErrorCode,
  CompletionGateDiagnostics,
  DeliveryPhase,
  DraftAuditEvent,
  LIMITS,
  MediaMatchSource
} from '../../shared/types';
import { AttachmentPayload, UploadTransferPayload } from '../../shared/attachments';
import {
  AttachmentExtractionOptions,
  classifyPendingMediaSource,
  extractAttachmentsDetailed,
  getAssistantResponseRoots,
  getVideoWaitState,
  hasVideoDomInResponse,
  inspectAssistantResponseRoots,
  resolveAssistantResponseRoot
} from './attachments';
import { detectAuthAndErrorState, detectErrorBannerText, extractCleanMarkdown } from './extractor';
import { GeminiNewChatMode, GeminiRoute, GeminiThinkingLevel, pageId, sanitizeUrl } from '../../shared/conversation';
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
import {
  findComposerRoot,
  getComposerAttachmentChips,
  injectFilesIntoComposer,
  UploadFailureInfo,
  UploadInjectionSession,
  verifyAndBuildFiles,
  waitForUploadsReady
} from './uploads';

const NEW_CHAT_MODE_ROW_SELECTOR = '.gem-segmented-button-row-channel';
const NEW_CHAT_MODE_DATA_VALUE: Record<GeminiNewChatMode, string> = {
  chat: '0',
  task: '40'
};
const NEW_CHAT_MODE_TEXT_RE: Record<GeminiNewChatMode, RegExp> = {
  chat: /^(?:对话|chat)$/i,
  task: /^(?:任务|tasks?)$/i
};

function effectiveThinkingLevelForRoute(route: GeminiRoute): GeminiThinkingLevel | undefined {
  if (route.newChatMode === 'task' && route.thinkingLevelExplicit === false) {
    return undefined;
  }
  return route.thinkingLevel;
}

function sanitizeModelDiagText(raw: string): string {
  return (raw
    .replace(/(?:https?|blob|data):[^\s)]+/gi, '[redacted_url]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(?:token|cookie|secret|api[_-]?key|password|auth)\s*[:=]\s*[^\s,;)]+/gi, '[redacted]')
    .split(/[?#]/, 1)[0] ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
}

export class GeminiAdapterError extends Error {
  readonly code: BridgeErrorCode;
  readonly diagnostics?: Record<string, unknown>;
  readonly phase?: DeliveryPhase;

  constructor(
    code: BridgeErrorCode,
    message: string,
    diagnostics?: Record<string, unknown>,
    phase?: DeliveryPhase
  ) {
    super(message);
    this.code = code;
    if (diagnostics) this.diagnostics = diagnostics;
    if (phase) this.phase = phase;
  }
}

interface ComposerLease {
  attemptId: string;
  routeKey: string;
  accountIndex: number | null;
  routeId: string | null;
  composerRoot: HTMLElement | null;
  editor: HTMLElement;
  initialEmpty: boolean;
  normalizedPrompt: string;
  writtenTextSnapshot: string | null;
  writtenNormalized: string | null;
  ownedStarted: boolean;
  invalidated: boolean;
  invalidationReason: string | null;
  repairAttempts: number;
  phase: DeliveryPhase;
  activityGeneration: number;
  baselineChips: Set<Element>;
}

export interface SendAndStreamOptions {
  newChat: boolean;
  route?: GeminiRoute;
  autoClearOrphanDraft?: boolean;
  autoClearBlockedReason?: string;
  draftClearVerifyMs?: number;
  onDraftAudit?: (audit: DraftAuditEvent) => void;
  onConversation?: (id: string) => void;
  onModelDetected?: (modelLabel: string) => void;
  onDelta: (cleanMarkdown: string, gate?: CompletionGateDiagnostics) => void;
  onGateUpdate?: (gate: CompletionGateDiagnostics) => void;
  onAttachments?: (attachments: AttachmentPayload[]) => void;
  onAttachmentStatus?: (status: AttachmentStatus) => void;
  onAttachmentError?: (message: string) => void;
  attachmentExtraction?: AttachmentExtractionOptions;
  attachmentTimeoutMs?: number;
  mediaReadyTimeoutMs?: number;
  mediaReadyPollMs?: number;
  taskTimeoutMs?: number;
  files?: UploadTransferPayload[];
  uploadReadyTimeoutMs?: number;
  uploadReadyPollMs?: number;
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

const RESPONSE_MESSAGE_ACTIONS_SELECTORS: SelectorPair = {
  l1: [
    'message-actions',
    'button[aria-label*="Copy"]',
    'button[aria-label*="复制"]'
  ],
  l2: [
    '[role="toolbar"]',
    'button[aria-label="答得好"], button[aria-label="Good response"]',
    'button[aria-label="复制"], button[aria-label="Copy response"]'
  ]
};

const SIBLING_ACTION_BAR_SELECTOR =
  'message-actions, [role="toolbar"], button[aria-label="答得好"], button[aria-label="Good response"], button[aria-label="复制"], button[aria-label="Copy response"]';

const MEDIA_PROSE_FOLLOW_ZH =
  '(?!(?:行业|市场|模型|工具|技术|进展|动态|资讯|新闻|趋势|报告|分析|摘要|总结|简报|雷达|选题|列表|清单|对比|评测|教程|攻略|方案|脚本|文案|大纲|标题|评论|讨论|领域|赛道|平台|产品|功能|能力|生态|发展|前景|应用|案例|研究|论文|的(?:文字|文案|脚本|大纲|标题|总结|摘要|报告|分析|说明|指南|教程|方案|列表|清单)))';

export const VIDEO_INTENT_RE = new RegExp(
  `(?:(?:生成|制作|创作)(?:\\s*(?:[一二三四五六七八九十两几]|\\d+)\\s*[段条部个](?:\\s*\\d+(?:\\.\\d+)?\\s*(?:秒钟?|分钟|s|min)(?:\\s*的)?)?(?:\\s*[^\\s，,。！？；;、：:]{0,12}的|\\s*[^\\s，,。！？；;、：:]{0,6})?|\\s*\\d+(?:\\.\\d+)?\\s*(?:秒钟?|分钟|s|min)(?:\\s*的)?)?\\s*(?:短视频|视频|动画|短片|影片|动图)${MEDIA_PROSE_FOLLOW_ZH}|\\b(?:generate|create|make|render)\\s+(?:(?:an?|the|\\d+)\\s+)?(?:(?:\\w+\\s+){0,2})?(?:video|clip|animation)\\b(?!\\s+(?:industry|market|model|models|tool|tools|news|trend|trends|report|analysis|summary|radar|topic|topics|script|tutorial|review|comparison|platform|generator|generators|generation\\s+(?:news|trend|model|tool|report|landscape))))`,
  'i'
);

export const IMAGE_INTENT_RE = new RegExp(
  `(?:(?:生成|绘制|制作|创作|画)(?:\\s*(?:[一二三四五六七八九十两几]|\\d+)\\s*[张幅个套组][^\\n，,。！？；;、：:]{0,10})?\\s*(?:图片|图像|图标|插画|海报|照片|封面|头像|壁纸|画作|草图|配图)${MEDIA_PROSE_FOLLOW_ZH}|(?:生成|绘制|画)\\s*(?:[一二三四五六七八九十两几]|\\d+)\\s*[张幅][^\\n，,。！？；;、：:]{0,6}图(?![表文库书])|\\b(?:generate|create|make|render|draw)\\s+(?:(?:an?|the|\\d+)\\s+)?(?:(?:\\w+\\s+){0,2})?(?:image|picture|photo|illustration|poster|icon|diagram|wallpaper|avatar)\\b(?!\\s+(?:industry|market|model|models|tool|tools|news|trend|trends|report|analysis|summary|radar|topic|topics|tutorial|review|comparison|platform|generator|generators)))`,
  'i'
);

export const MEDIA_INTENT_RE = new RegExp(
  `(?:${VIDEO_INTENT_RE.source}|${IMAGE_INTENT_RE.source})`,
  'i'
);

export function classifyPromptMediaIntent(prompt: string): 'video' | 'image' | 'none' {
  if (!prompt) return 'none';
  if (VIDEO_INTENT_RE.test(prompt)) return 'video';
  if (IMAGE_INTENT_RE.test(prompt)) return 'image';
  return 'none';
}

function computeDraftFingerprint(text: string): string {
  const normalized = normalizeComparableText(text);
  // Dual FNV-1a 32-bit digest -> 16-hex irreversible fingerprint (safe for 409 diagnostics/logs).
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export class GeminiAdapter {
  private readonly doc: Document;
  private readonly getUrl: () => string;
  // Tracks ONLY a bridge-injected prompt whose pre-submit cleanup failed before click.
  // Cleared immediately upon successful clear or right before reliableClick(sendBtn).
  private lastUnsubmittedInject: {
    routeKey: string;
    normalizedPrompt: string;
    hash: string;
    length: number;
    injectedAt: string;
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

  private getDraftMetadata(
    route: GeminiRoute,
    rawDraft: string
  ): Record<string, unknown> {
    const draftHash = computeDraftFingerprint(rawDraft);
    const owned = this.lastUnsubmittedInject;
    const sameRoute = Boolean(owned && owned.routeKey === this.routeKey(route));
    const isBridgeOwned = Boolean(
      owned &&
      sameRoute &&
      owned.element.isConnected &&
      owned.hash === draftHash &&
      normalizeComparableText(rawDraft) === owned.normalizedPrompt
    );
    return {
      draftLength: rawDraft.length,
      draftHash,
      isBridgeOwned,
      ...(sameRoute && owned
        ? {
            bridgeDraftHash: owned.hash,
            bridgeDraftTimestamp: owned.injectedAt
          }
        : {})
    };
  }

  private buildDraftError(
    route: GeminiRoute,
    stage: string,
    prompt: string,
    rawDraft: string,
    overrideReason?: string,
    extra?: Record<string, unknown>
  ): GeminiAdapterError {
    const snap = this.inspectRouteState(route, stage, prompt);
    const matches = snap.draftMatches === true;
    const draftMeta = this.getDraftMetadata(route, rawDraft);
    return new GeminiAdapterError(
      'DRAFT_PRESENT',
      'Gemini 输入框存在残留草稿，已阻止发送',
      {
        ...snap.diagnostics,
        ...this.buildTextDiagnostics(prompt, rawDraft),
        ...draftMeta,
        reason: overrideReason ?? (matches ? 'draft_matches_prompt' : 'draft_present'),
        ...extra
      },
      'pre_submit'
    );
  }

  private async ensureNoBlockingDraft(
    route: GeminiRoute,
    input: HTMLElement,
    prompt: string,
    opts: SendAndStreamOptions,
    stage: string
  ): Promise<void> {
    const rawDraft = readInputText(input);
    if (!rawDraft) return;
    if (this.tryClearOwnedLeftover(route, input, prompt)) return;
    if (this.isStopButtonVisible()) {
      throw this.buildDraftError(route, stage, prompt, rawDraft, 'generation_active');
    }
    if (opts.autoClearBlockedReason) {
      throw this.buildDraftError(route, stage, prompt, rawDraft, opts.autoClearBlockedReason);
    }
    if (!opts.autoClearOrphanDraft) {
      throw this.buildDraftError(route, stage, prompt, rawDraft);
    }
    if (pageId(this.getUrl(), route.accountIndex) !== route.id) {
      throw this.createRouteReadinessError(route, stage, input, prompt);
    }
    const draftHash = computeDraftFingerprint(rawDraft);
    const draftLength = rawDraft.length;
    const lineCount = countTextLines(rawDraft);
    const cleared = clearInputElement(input, {
      guard: (el) =>
        el.isConnected &&
        !this.isStopButtonVisible() &&
        pageId(this.getUrl(), route.accountIndex) === route.id
    });
    if (!cleared) {
      throw this.buildDraftError(route, stage, prompt, rawDraft, 'clear_failed');
    }
    const verifyMs =
      typeof opts.draftClearVerifyMs === 'number' && Number.isFinite(opts.draftClearVerifyMs) && opts.draftClearVerifyMs >= 0
        ? opts.draftClearVerifyMs
        : 250;
    if (verifyMs > 0) {
      await sleep(verifyMs, opts.signal);
    }
    if (opts.signal.aborted) {
      throw new GeminiAdapterError('CANCELLED', '任务已取消', { stage, reason: 'signal_aborted' }, 'pre_submit');
    }
    if (pageId(this.getUrl(), route.accountIndex) !== route.id) {
      throw this.createRouteReadinessError(route, stage, undefined, prompt);
    }
    if (this.isStopButtonVisible()) {
      throw this.buildDraftError(route, stage, prompt, rawDraft, 'generation_active');
    }
    const currentInput = queryStrict(this.doc, GEMINI_SELECTORS.input, {
      requireVisible: true,
      requireUnique: true
    })?.element;
    if (!currentInput || !currentInput.isConnected) {
      throw this.buildDraftError(route, stage, prompt, rawDraft, 'clear_failed');
    }
    const afterText = readInputText(currentInput);
    if (afterText.length > 0) {
      throw this.buildDraftError(route, stage, prompt, afterText, 'clear_failed', {
        draftReappeared: true
      });
    }
    if (this.lastUnsubmittedInject?.routeKey === this.routeKey(route)) {
      this.lastUnsubmittedInject = null;
    }
    const audit: DraftAuditEvent = {
      event: 'draft_auto_cleared',
      scope: this.routeKey(route),
      draftLength,
      hashPrefix: draftHash.slice(0, 8),
      lineCount
    };
    try {
      opts.onDraftAudit?.(audit);
    } catch {
      // ignore audit callback errors
    }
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
    const cleared = clearInputElement(input, {
      guard: (el) =>
        el.isConnected &&
        el === owned.element &&
        !this.isStopButtonVisible() &&
        this.routeKey(route) === owned.routeKey &&
        pageId(this.getUrl(), route.accountIndex) === route.id &&
        normalizeComparableText(readInputText(el)) === owned.normalizedPrompt
    });
    if (cleared) {
      this.lastUnsubmittedInject = null;
    }
    return cleared;
  }

  detectModelLabel(): string {
    const el =
      this.modelButton() ??
      queryStrict(this.doc, GEMINI_SELECTORS.modelBadge, { requireVisible: true })?.element;
    if (!el) return 'Gemini Web';
    const primary = el.querySelector('.picker-primary-text')?.textContent?.trim() ?? '';
    const secondary = el.querySelector('.picker-secondary-text')?.textContent?.trim() ?? '';
    if (primary || secondary) {
      return [primary, secondary].filter(Boolean).join(' ');
    }
    const clone = el.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('gem-icon, mat-icon').forEach(node => node.remove());
    return (clone.textContent ?? '').trim() || 'Gemini Web';
  }

  private getVisibleModelButtons(): HTMLElement[] {
    const byTestId = Array.from(
      this.doc.querySelectorAll<HTMLElement>('button[data-test-id="bard-mode-menu-button"]')
    ).filter(isElementVisible);
    if (byTestId.length > 0) return byTestId;
    return Array.from(
      this.doc.querySelectorAll<HTMLElement>('bard-mode-switcher button')
    ).filter(isElementVisible);
  }

  private modelButton(): HTMLElement | undefined {
    const buttons = this.getVisibleModelButtons();
    return buttons.length === 1 ? buttons[0] : undefined;
  }

  private buildModelButtonDiagnostics(
    targetModel: 'helium' | 'neon' | undefined
  ): Record<string, unknown> {
    const buttons = this.getVisibleModelButtons();
    const button = buttons.length === 1 ? buttons[0] : undefined;
    const primaryEl = button?.querySelector('.picker-primary-text') ?? null;
    const secondaryEl = button?.querySelector('.picker-secondary-text') ?? null;
    const rawPrimary = primaryEl?.textContent?.trim() ?? '';
    const ariaLabel = (button?.getAttribute('aria-label') ?? '').trim();
    const state = this.parseModelButtonState(button);
    return {
      modelButtonCount: buttons.length,
      modelButtonDisabled: button ? !isButtonEnabled(button) : null,
      targetModel: targetModel ?? null,
      parsedPrimary: state.primary,
      parsedThinkingLevel: state.thinkingLevel,
      hasPickerPrimarySpan: Boolean(primaryEl),
      hasPickerSecondarySpan: Boolean(secondaryEl),
      ...(rawPrimary ? { rawPrimary: sanitizeModelDiagText(rawPrimary) } : {}),
      ...(ariaLabel ? { modelAriaLabel: sanitizeModelDiagText(ariaLabel) } : {})
    };
  }

  private parseModelModeText(text: string): 'helium' | 'neon' | null {
    const label = text.trim();
    if (!label) return null;
    if (/^(?:gemini[\s_-]*)?(?:氦|helium)$/i.test(label)) return 'helium';
    if (/^(?:gemini[\s_-]*)?neon$/i.test(label)) return 'neon';
    return null;
  }

  private parseThinkingLevelText(text: string): 'low' | 'medium' | 'high' | null {
    const label = text.trim().toLowerCase();
    if (label === '低' || label === 'low') return 'low';
    if (label === '中' || label === 'medium') return 'medium';
    if (label === '高' || label === 'high') return 'high';
    return null;
  }

  private parseCombinedModelLabel(text: string): {
    primary: 'helium' | 'neon' | null;
    thinkingLevel: 'low' | 'medium' | 'high' | null;
  } {
    const label = text.trim();
    if (!label) return { primary: null, thinkingLevel: null };
    const singleMode = this.parseModelModeText(label);
    if (singleMode) return { primary: singleMode, thinkingLevel: null };
    const compound =
      /^(?:gemini[\s_-]*)?(氦|helium|neon)(?:[\s_-]+|(?<=氦)|(?=[低中高]))(低|中|高|low|medium|high)$/i.exec(label);
    if (compound) {
      const modeToken = compound[1]!.toLowerCase();
      return {
        primary: modeToken === 'neon' ? 'neon' : 'helium',
        thinkingLevel: this.parseThinkingLevelText(compound[2]!)
      };
    }
    return { primary: null, thinkingLevel: null };
  }

  private readCleanElementText(element: HTMLElement): string {
    const clone = element.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('gem-icon, mat-icon').forEach(node => node.remove());
    return (clone.textContent ?? '').trim();
  }

  private parseModelButtonState(button: HTMLElement | undefined): {
    primary: 'helium' | 'neon' | null;
    thinkingLevel: 'low' | 'medium' | 'high' | null;
  } {
    if (!button) return { primary: null, thinkingLevel: null };
    const rawPrimary = button.querySelector('.picker-primary-text')?.textContent?.trim() ?? '';
    const rawSecondary = button.querySelector('.picker-secondary-text')?.textContent?.trim() ?? '';
    let primary: 'helium' | 'neon' | null = rawPrimary ? this.parseModelModeText(rawPrimary) : null;
    let thinkingLevel: 'low' | 'medium' | 'high' | null = rawSecondary
      ? this.parseThinkingLevelText(rawSecondary)
      : null;

    if (!primary || !thinkingLevel) {
      const textParsed = this.parseCombinedModelLabel(this.readCleanElementText(button));
      if (!primary && textParsed.primary) primary = textParsed.primary;
      if (!thinkingLevel && textParsed.thinkingLevel) thinkingLevel = textParsed.thinkingLevel;

      const ariaLabel = (button.getAttribute('aria-label') ?? '').trim();
      if (ariaLabel && (!primary || !thinkingLevel)) {
        const quoted = /[“"]([^“”"]+)[”"]\s*$/.exec(ariaLabel)?.[1] ?? ariaLabel;
        const ariaParsed = this.parseCombinedModelLabel(quoted);
        if (!primary && ariaParsed.primary) primary = ariaParsed.primary;
        if (!thinkingLevel && ariaParsed.thinkingLevel) {
          thinkingLevel = ariaParsed.thinkingLevel;
        }
      }
    }
    return { primary, thinkingLevel };
  }

  private findNewChatModeButton(mode: GeminiNewChatMode): {
    containerFound: boolean;
    button: HTMLElement | null;
    ambiguous: boolean;
  } {
    const containers = Array.from(
      this.doc.querySelectorAll<HTMLElement>(NEW_CHAT_MODE_ROW_SELECTOR)
    ).filter(isElementVisible);
    if (containers.length === 0) {
      return { containerFound: false, button: null, ambiguous: false };
    }
    if (containers.length > 1) {
      return { containerFound: true, button: null, ambiguous: true };
    }
    const container = containers[0]!;
    const dataValue = NEW_CHAT_MODE_DATA_VALUE[mode];
    const byValue = Array.from(
      container.querySelectorAll<HTMLElement>(`gem-segmented-button[data-value="${dataValue}"] button`)
    ).filter(isElementVisible);
    if (byValue.length === 1) {
      return { containerFound: true, button: byValue[0]!, ambiguous: false };
    }
    if (byValue.length > 1) {
      return { containerFound: true, button: null, ambiguous: true };
    }
    const pattern = NEW_CHAT_MODE_TEXT_RE[mode];
    const byText = Array.from(
      container.querySelectorAll<HTMLElement>('gem-segmented-button button, button')
    ).filter(btn => isElementVisible(btn) && pattern.test(this.readCleanElementText(btn)));
    if (byText.length === 1) {
      return { containerFound: true, button: byText[0]!, ambiguous: false };
    }
    if (byText.length > 1) {
      return { containerFound: true, button: null, ambiguous: true };
    }
    return { containerFound: true, button: null, ambiguous: false };
  }

  private async selectNewChatMode(
    route: GeminiRoute,
    mode: GeminiNewChatMode,
    signal: AbortSignal
  ): Promise<void> {
    if (mode === 'task' && route.id !== null) {
      throw new GeminiAdapterError(
        'TASK_MODE_REQUIRES_NEW_CHAT',
        '任务模式仅支持空白新建对话页面',
        this.inspectRouteState(route, 'new_chat_mode').diagnostics,
        'pre_submit'
      );
    }
    const verify = () => {
      if (signal.aborted) throw new GeminiAdapterError('CANCELLED', '任务已取消');
      const urlMatched = pageId(this.getUrl(), route.accountIndex) === route.id;
      const stopVisible = this.isStopButtonVisible();
      const assistantCount = this.getAssistantMessages().length;
      const userQueryCount = this.doc.querySelectorAll('user-query').length;
      if (!urlMatched || stopVisible || assistantCount > 0 || userQueryCount > 0) {
        const snap = this.inspectRouteState(route, 'new_chat_mode');
        const reason = !urlMatched
          ? 'url_changed'
          : stopVisible
            ? 'stop_button_visible'
            : userQueryCount > 0
              ? 'unexpected_user_query'
              : 'unexpected_history_on_new_chat';
        throw new GeminiAdapterError(
          'CONVERSATION_NAVIGATION_FAILED',
          '切换对话/任务模式时页面发生变化',
          { ...snap.diagnostics, reason },
          'pre_submit'
        );
      }
    };
    const unsupported = (reason: string) =>
      new GeminiAdapterError(
        'NEW_CHAT_MODE_UNSUPPORTED',
        '无法唯一确认对话/任务模式切换按钮',
        {
          ...this.inspectRouteState(route, 'new_chat_mode').diagnostics,
          reason
        },
        'pre_submit'
      );

    verify();
    let initial = this.findNewChatModeButton(mode);
    if (mode === 'task') {
      const toggleDeadline = Date.now() + 3000;
      while (
        (!initial.containerFound || (!initial.ambiguous && !initial.button)) &&
        Date.now() < toggleDeadline
      ) {
        await sleep(100, signal);
        verify();
        initial = this.findNewChatModeButton(mode);
      }
    } else if (!initial.containerFound && !this.modelButton()) {
      // Wait for modelButton to hydrate first so toggle-free layouts do not stall 3s on chat mode.
      const modelBtnDeadline = Date.now() + 3000;
      while (!this.modelButton() && Date.now() < modelBtnDeadline) {
        await sleep(100, signal);
        verify();
        initial = this.findNewChatModeButton(mode);
        if (initial.containerFound) break;
      }
      if (!initial.containerFound) {
        initial = this.findNewChatModeButton(mode);
      }
    }
    if (!initial.containerFound) {
      if (mode === 'chat') return;
      throw unsupported('new_chat_mode_toggle_missing');
    }
    if (initial.ambiguous) {
      throw unsupported('new_chat_mode_toggle_ambiguous');
    }
    if (!initial.button) {
      if (mode === 'chat') return;
      throw unsupported('new_chat_mode_button_missing');
    }
    if (initial.button.getAttribute('aria-pressed') === 'true') {
      return;
    }
    if (!isButtonEnabled(initial.button)) {
      throw unsupported('new_chat_mode_button_disabled');
    }

    reliableClick(initial.button);
    const otherMode: GeminiNewChatMode = mode === 'task' ? 'chat' : 'task';
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      await sleep(100, signal);
      verify();
      const target = this.findNewChatModeButton(mode);
      const other = this.findNewChatModeButton(otherMode);
      if (
        target.button?.getAttribute('aria-pressed') === 'true' &&
        (!other.button || other.button.getAttribute('aria-pressed') !== 'true')
      ) {
        return;
      }
    }
    throw new GeminiAdapterError(
      'NEW_CHAT_MODE_SWITCH_FAILED',
      '切换对话/任务模式后未能确认状态生效',
      {
        ...this.inspectRouteState(route, 'new_chat_mode').diagnostics,
        reason: 'new_chat_mode_confirm_timeout'
      },
      'pre_submit'
    );
  }

  private matchesRouteModel(button: HTMLElement | undefined, route: GeminiRoute): boolean {
    if (!button) return false;
    const state = this.parseModelButtonState(button);
    const targetLevel = effectiveThinkingLevelForRoute(route);
    if (route.switchModel && state.primary !== route.switchModel) return false;
    if (targetLevel && state.thinkingLevel !== targetLevel) return false;
    return true;
  }

  private matchesModelText(text: string, model: 'helium' | 'neon'): boolean {
    return this.parseCombinedModelLabel(text).primary === model;
  }

  private matchesModel(
    element: HTMLElement | undefined,
    model: 'helium' | 'neon',
    isMenuItem = false
  ): boolean {
    if (!element) return false;
    if (!isMenuItem) {
      return this.parseModelButtonState(element).primary === model;
    }
    const text = this.readCleanElementText(element);
    if (text && this.matchesModelText(text, model)) return true;
    const ariaLabel = (element.getAttribute('aria-label') ?? '').trim();
    if (ariaLabel && this.matchesModelText(ariaLabel, model)) return true;
    const clone = element.cloneNode(true) as HTMLElement;
    clone
      .querySelectorAll('.trailing-badge, .badge, .leading-container, gem-icon, mat-icon')
      .forEach(node => node.remove());
    if (this.matchesModelText(clone.textContent ?? '', model)) return true;
    return Array.from(clone.querySelectorAll('.sublabel, .label')).some(part =>
      this.matchesModelText(part.textContent ?? '', model)
    );
  }

  private matchesThinkingLevelItem(
    item: HTMLElement | undefined,
    level: 'low' | 'medium' | 'high'
  ): boolean {
    if (!item) return false;
    const clone = item.cloneNode(true) as HTMLElement;
    clone
      .querySelectorAll('.trailing-badge, .badge, .leading-container, gem-icon, mat-icon')
      .forEach(node => node.remove());
    const labels = Array.from(clone.querySelectorAll('.label'));
    if (labels.length > 0) {
      return labels.some(node => this.parseThinkingLevelText(node.textContent ?? '') === level);
    }
    const ariaLabel = (item.getAttribute('aria-label') ?? '').trim();
    if (ariaLabel) {
      const exactAria = this.parseThinkingLevelText(ariaLabel);
      if (exactAria) return exactAria === level;
      const quotedAria = /[“"]([^“”"]+)[”"]\s*$/.exec(ariaLabel)?.[1];
      if (quotedAria && this.parseThinkingLevelText(quotedAria)) {
        return this.parseThinkingLevelText(quotedAria) === level;
      }
    }
    const rawText = (clone.textContent ?? '').trim();
    if (this.parseThinkingLevelText(rawText) === level) return true;
    const directCandidates = Array.from(clone.children)
      .filter(child => !child.classList.contains('sublabel'))
      .map(child => (child.textContent ?? '').trim())
      .filter(Boolean);
    if (directCandidates.some(text => this.parseThinkingLevelText(text) === level)) return true;
    const firstToken = /^([^\s/·,:：—-]+)(?:[\s/·,:：—-]|$)/.exec(rawText)?.[1] ?? '';
    return this.parseThinkingLevelText(firstToken) === level;
  }

  private isThinkingLevelMenu(menu: HTMLElement): boolean {
    if (menu.parentElement?.closest('gem-menu, [role="menu"]')) return true;
    if (menu.id) {
      const linkedTriggers = Array.from(
        this.doc.querySelectorAll<HTMLElement>('gem-menu-item[value="thinking_level"], [role="menuitem"][value="thinking_level"]')
      );
      if (linkedTriggers.some(trigger => {
        const ref = trigger.getAttribute('aria-controls') || trigger.getAttribute('aria-owns');
        return ref === menu.id;
      })) {
        return true;
      }
    }
    const radios = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]'));
    if (radios.length > 0) {
      const hasAnyModelItem = radios.some(
        item => this.matchesModel(item, 'helium', true) || this.matchesModel(item, 'neon', true)
      );
      const allThinkingItems = radios.every(
        item =>
          this.matchesThinkingLevelItem(item, 'low') ||
          this.matchesThinkingLevelItem(item, 'medium') ||
          this.matchesThinkingLevelItem(item, 'high')
      );
      if (!hasAnyModelItem && allThinkingItems) return true;
    }
    return false;
  }

  private findMainModelMenu(button: HTMLElement): { menu: HTMLElement | null; ambiguous: boolean } {
    const controls = button.getAttribute('aria-controls') || button.getAttribute('aria-owns');
    if (controls) {
      const linked = this.doc.getElementById(controls);
      if (linked && isElementVisible(linked)) {
        return { menu: linked, ambiguous: false };
      }
    }
    const explicitMenus = Array.from(
      this.doc.querySelectorAll<HTMLElement>('gem-menu[data-test-id="gem-mode-menu"]')
    ).filter(candidate => isElementVisible(candidate) && !candidate.parentElement?.closest('gem-menu, [role="menu"]'));
    if (explicitMenus.length > 1) return { menu: null, ambiguous: true };
    if (explicitMenus.length === 1) return { menu: explicitMenus[0]!, ambiguous: false };

    const menus = Array.from(
      this.doc.querySelectorAll<HTMLElement>('gem-menu[role="menu"], [role="menu"]')
    ).filter(candidate =>
      isElementVisible(candidate) &&
      candidate.querySelector('[role="menuitemradio"]') !== null &&
      !this.isThinkingLevelMenu(candidate)
    );
    if (menus.length > 1) return { menu: null, ambiguous: true };
    return { menu: menus[0] ?? null, ambiguous: false };
  }

  private belongsDirectlyToMenu(item: HTMLElement, menu: HTMLElement): boolean {
    if (!menu.contains(item)) return false;
    let node: HTMLElement | null = item.parentElement;
    while (node && node !== menu) {
      if (node.matches('gem-menu, [role="menu"]')) return false;
      node = node.parentElement;
    }
    return true;
  }

  private findThinkingLevelTrigger(mainMenu: HTMLElement): {
    trigger: HTMLElement | null;
    ambiguous: boolean;
    matchSource: 'byValue' | 'byLabel' | null;
  } {
    const scoped = (el: HTMLElement) =>
      isElementVisible(el) && this.belongsDirectlyToMenu(el, mainMenu);
    const byValue = Array.from(
      mainMenu.querySelectorAll<HTMLElement>('gem-menu-item[value="thinking_level"], [role="menuitem"][value="thinking_level"]')
    ).filter(scoped);
    if (byValue.length > 1) return { trigger: null, ambiguous: true, matchSource: 'byValue' };
    if (byValue.length === 1) return { trigger: byValue[0]!, ambiguous: false, matchSource: 'byValue' };

    const byLabel = Array.from(
      mainMenu.querySelectorAll<HTMLElement>('gem-menu-item, [role="menuitem"]')
    ).filter(el => {
      if (!scoped(el)) return false;
      const aria = (el.getAttribute('aria-label') ?? '').trim();
      const labelEl = el.querySelector('.label');
      const text = (labelEl?.textContent ?? this.readCleanElementText(el)).trim();
      return /^(?:思考等级|thinking\s*level)$/i.test(text) || /^(?:思考等级|thinking\s*level)$/i.test(aria);
    });
    if (byLabel.length > 1) return { trigger: null, ambiguous: true, matchSource: 'byLabel' };
    return {
      trigger: byLabel[0] ?? null,
      ambiguous: false,
      matchSource: byLabel[0] ? 'byLabel' : null
    };
  }

  private findThinkingLevelSubmenu(trigger: HTMLElement, mainMenu: HTMLElement): HTMLElement | null {
    const controls = trigger.getAttribute('aria-controls') || trigger.getAttribute('aria-owns');
    if (controls) {
      const linked = this.doc.getElementById(controls);
      if (linked && isElementVisible(linked)) return linked;
    }
    const nestedMenus = Array.from(
      mainMenu.querySelectorAll<HTMLElement>('gem-menu[role="menu"], [role="menu"]')
    ).filter(candidate => candidate !== mainMenu && isElementVisible(candidate));
    if (nestedMenus.length === 1) return nestedMenus[0]!;
    const externalMenus = Array.from(
      this.doc.querySelectorAll<HTMLElement>('gem-menu[role="menu"], [role="menu"]')
    ).filter(candidate =>
      candidate !== mainMenu &&
      isElementVisible(candidate) &&
      this.isThinkingLevelMenu(candidate)
    );
    if (externalMenus.length === 1) return externalMenus[0]!;
    // Path 4: compact/mobile inline expandable accordion inside trigger (e.g., 520x760 popup).
    if (
      trigger.getAttribute('aria-expanded') === 'true' ||
      trigger.classList.contains('expandable')
    ) {
      const inlineRadios = Array.from(
        trigger.querySelectorAll<HTMLElement>('[role="menuitemradio"]')
      ).filter(
        item =>
          item !== trigger &&
          isElementVisible(item) &&
          this.belongsDirectlyToMenu(item, trigger)
      );
      if (inlineRadios.length > 0) {
        const hasModelItem = inlineRadios.some(
          item =>
            Boolean(item.getAttribute('data-mode-id')) ||
            this.matchesModel(item, 'helium', true) ||
            this.matchesModel(item, 'neon', true)
        );
        const hasThinkingItem = inlineRadios.some(
          item =>
            this.matchesThinkingLevelItem(item, 'low') ||
            this.matchesThinkingLevelItem(item, 'medium') ||
            this.matchesThinkingLevelItem(item, 'high')
        );
        if (!hasModelItem && hasThinkingItem) {
          return trigger;
        }
      }
    }
    return null;
  }

  private getVisibleModeMenus(): HTMLElement[] {
    return Array.from(
      this.doc.querySelectorAll<HTMLElement>('gem-menu[data-test-id="gem-mode-menu"], gem-menu[role="menu"], [role="menu"]')
    ).filter(menu =>
      isElementVisible(menu) &&
      (menu.getAttribute('data-test-id') === 'gem-mode-menu' ||
        menu.tagName.toLowerCase() === 'gem-menu' ||
        menu.querySelector('[role="menuitemradio"]') !== null)
    );
  }

  private hasOpenModeMenus(button: HTMLElement | undefined): boolean {
    if (button?.getAttribute('aria-expanded') === 'true') return true;
    const controls = button?.getAttribute('aria-controls') || button?.getAttribute('aria-owns');
    if (controls) {
      const linked = this.doc.getElementById(controls);
      if (linked && isElementVisible(linked)) return true;
    }
    const expandedTriggers = Array.from(
      this.doc.querySelectorAll<HTMLElement>('gem-menu-item[value="thinking_level"][aria-expanded="true"], [role="menuitem"][value="thinking_level"][aria-expanded="true"]')
    ).filter(isElementVisible);
    if (expandedTriggers.length > 0) return true;
    return this.getVisibleModeMenus().length > 0;
  }

  private dispatchEscapeOnMenus(button: HTMLElement | undefined): void {
    const view = this.doc.defaultView;
    const KeyEventCtor = view?.KeyboardEvent ?? KeyboardEvent;
    const makeEsc = () =>
      new KeyEventCtor('keydown', {
        key: 'Escape',
        code: 'Escape',
        keyCode: 27,
        which: 27,
        bubbles: true,
        cancelable: true
      });
    const visibleMenus = this.getVisibleModeMenus();
    // Close nested submenu first when present.
    const nested = visibleMenus.find(menu => menu.parentElement?.closest('gem-menu, [role="menu"]'));
    if (nested) {
      nested.dispatchEvent(makeEsc());
    } else if (visibleMenus[0]) {
      visibleMenus[0].dispatchEvent(makeEsc());
    } else if (button) {
      button.dispatchEvent(makeEsc());
    }
    if (this.hasOpenModeMenus(button)) {
      this.doc.dispatchEvent(makeEsc());
    }
  }

  private async ensureMenusClosed(
    button: HTMLElement | undefined,
    signal: AbortSignal
  ): Promise<boolean> {
    if (!this.hasOpenModeMenus(button)) return true;
    for (let attempt = 0; attempt < 3; attempt++) {
      this.dispatchEscapeOnMenus(button);
      if (!this.hasOpenModeMenus(button)) return true;
      await sleep(50, signal);
      if (!this.hasOpenModeMenus(button)) return true;
    }
    return !this.hasOpenModeMenus(button);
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
    const rawModelResponseCount = this.doc.querySelectorAll('model-response').length;
    const rawDataResponseIdCount = this.doc.querySelectorAll('[data-response-id]').length;
    const documentVisibilityState = this.doc.visibilityState || 'unknown';
    const documentHasFocus =
      typeof this.doc.hasFocus === 'function' ? Boolean(this.doc.hasFocus()) : null;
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
      rawModelResponseCount,
      rawDataResponseIdCount,
      documentVisibilityState,
      ...(documentHasFocus !== null ? { documentHasFocus } : {}),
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

  private isPendingMediaForWait(root: HTMLElement, allowTextVideoWait: boolean): boolean {
    const source = classifyPendingMediaSource(root);
    if (source === 'none') return false;
    if (source === 'video_state' && !allowTextVideoWait && !hasVideoDomInResponse(root)) {
      return false;
    }
    return true;
  }

  private async waitForMediaReadyIfNeeded(
    initialRoot: HTMLElement,
    opts: SendAndStreamOptions,
    allowTextVideoWait = false
  ): Promise<HTMLElement> {
    let currentRoot = initialRoot;
    await this.ensureOverlayClearedForNode(currentRoot, opts.signal);
    if (!this.isPendingMediaForWait(currentRoot, allowTextVideoWait)) {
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
      if (!this.isPendingMediaForWait(currentRoot, allowTextVideoWait)) {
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
      new GeminiAdapterError(
        code,
        message,
        {
          ...snap.diagnostics,
          reason,
          ...extra
        },
        'pre_submit'
      );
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
      if (snap.diagnostics.documentVisibilityState === 'hidden') {
        return make(
          'TAB_SLEEPING',
          'tab_hidden_or_throttled',
          'Gemini 标签页处于隐藏或节流状态，历史消息尚未加载完成'
        );
      }
      if (snap.userQueryCount > 0 && snap.rawAssistantMessageCount === 0) {
        return make(
          'SELECTOR_MISMATCH',
          'selector_mismatch_with_user_queries',
          '目标对话已加载提问节点，但未匹配到任何回复节点（可能存在 DOM 选择器失配或回复未渲染）'
        );
      }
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
    const targetModel = route.switchModel;
    const targetLevel = effectiveThinkingLevelForRoute(route);
    if (!targetModel && !targetLevel) return;
    const unsupported = (reason: string, extra?: Record<string, unknown>) =>
      new GeminiAdapterError('MODEL_SWITCH_UNSUPPORTED', '无法唯一确认模型菜单或目标选项', {
        ...this.inspectRouteState(route, 'model_switch').diagnostics,
        reason,
        ...extra
      });
    const verify = () => {
      if (signal.aborted) throw new GeminiAdapterError('CANCELLED', '任务已取消');
      const urlMatched = pageId(this.getUrl(), route.accountIndex) === route.id;
      const stopVisible = this.isStopButtonVisible();
      const assistantCount = this.getAssistantMessages().length;
      const userQueryCount = this.doc.querySelectorAll('user-query').length;
      const historyInvalid = route.id
        ? assistantCount === 0
        : assistantCount > 0 || userQueryCount > 0;
      if (!urlMatched || stopVisible || historyInvalid) {
        const snap = this.inspectRouteState(route, 'model_switch');
        const reason = !urlMatched
          ? 'url_changed'
          : stopVisible
            ? 'stop_button_visible'
            : route.id
              ? 'conversation_history_empty'
              : userQueryCount > 0
                ? 'unexpected_user_query'
                : 'unexpected_history_on_new_chat';
        throw new GeminiAdapterError('CONVERSATION_NAVIGATION_FAILED', '切换模型时对话发生变化', {
          ...snap.diagnostics,
          reason
        });
      }
    };
    const matchesTargetModel = (btn: HTMLElement | undefined) =>
      !targetModel || (Boolean(btn) && this.parseModelButtonState(btn).primary === targetModel);
    const matchesTargetLevel = (btn: HTMLElement | undefined) =>
      !targetLevel || (Boolean(btn) && this.parseModelButtonState(btn).thinkingLevel === targetLevel);

    verify();
    let initialButton = this.modelButton();
    if (!initialButton || !isButtonEnabled(initialButton)) {
      const buttonDeadline = Date.now() + 3000;
      while ((!initialButton || !isButtonEnabled(initialButton)) && Date.now() < buttonDeadline) {
        await sleep(100, signal);
        verify();
        initialButton = this.modelButton();
      }
    }
    if (!initialButton || !isButtonEnabled(initialButton)) {
      throw unsupported(!initialButton ? 'model_button_missing' : 'model_button_disabled', {
        ...this.buildModelButtonDiagnostics(targetModel),
        modelButtonDisabled: initialButton ? !isButtonEnabled(initialButton) : null
      });
    }
    if (matchesTargetModel(initialButton) && matchesTargetLevel(initialButton)) return;

    try {
      // Step (a): switch primary mode if requested and not yet matched.
      if (targetModel && !matchesTargetModel(this.modelButton())) {
        const btn = this.modelButton();
        if (!btn || !isButtonEnabled(btn)) {
          throw unsupported(!btn ? 'model_button_missing' : 'model_button_disabled', {
            ...this.buildModelButtonDiagnostics(targetModel),
            modelButtonDisabled: btn ? !isButtonEnabled(btn) : null
          });
        }
        if (btn.getAttribute('aria-expanded') !== 'true') reliableClick(btn);
        const menuDeadline = Date.now() + 3000;
        let selected = false;
        let selectedItemChecked: boolean | null = null;
        let selectedAt = 0;
        let confirmDeadline = 0;
        while (Date.now() < (selected ? confirmDeadline : menuDeadline)) {
          await sleep(100, signal);
          verify();
          if (selected) {
            if (matchesTargetModel(this.modelButton())) break;
            continue;
          }
          const currentBtn = this.modelButton();
          if (!currentBtn) continue;
          const menuHit = this.findMainModelMenu(currentBtn);
          if (menuHit.ambiguous) throw unsupported('model_menu_ambiguous', { menuFound: true });
          const menu = menuHit.menu;
          if (!menu) continue;
          const items = Array.from(menu.querySelectorAll<HTMLElement>(
            '[role="menuitem"], [role="menuitemradio"], [role="option"]'
          )).filter(item =>
            isElementVisible(item) &&
            this.belongsDirectlyToMenu(item, menu) &&
            this.matchesModel(item, targetModel, true)
          );
          if (!items.length) continue;
          const item = items[0];
          if (items.length !== 1 || !item || !isButtonEnabled(item) || item.closest('a')) {
            throw unsupported(
              items.length !== 1 ? 'model_item_ambiguous' : 'model_item_disabled',
              { menuFound: true, menuItemCount: items.length, menuItemDisabled: item ? !isButtonEnabled(item) : null }
            );
          }
          selectedItemChecked =
            item.getAttribute('aria-checked') === 'true' ||
            item.classList.contains('selected') ||
            Boolean(item.querySelector('.selected'));
          reliableClick(item);
          selected = true;
          selectedAt = Date.now();
          confirmDeadline = selectedAt + 3000;
        }
        if (!selected) throw unsupported('model_menu_timeout', { selected: false });
        if (!matchesTargetModel(this.modelButton())) {
          throw new GeminiAdapterError('MODEL_SWITCH_FAILED', '模型选择后未能确认当前模型', {
            ...this.inspectRouteState(route, 'model_switch').diagnostics,
            ...this.buildModelButtonDiagnostics(targetModel),
            reason: 'model_confirm_timeout',
            selected: true,
            menuItemChecked: selectedItemChecked,
            confirmElapsedMs: selectedAt > 0 ? Date.now() - selectedAt : 0
          });
        }
      }

      // Step (b): switch thinking level if requested and not yet matched.
      if (targetLevel && !matchesTargetLevel(this.modelButton())) {
        const btn = this.modelButton();
        if (!btn || !isButtonEnabled(btn)) {
          throw unsupported(!btn ? 'model_button_missing' : 'model_button_disabled', {
            ...this.buildModelButtonDiagnostics(targetModel),
            modelButtonDisabled: btn ? !isButtonEnabled(btn) : null
          });
        }
        const alreadyOpen = this.findMainModelMenu(btn).menu !== null;
        if (!alreadyOpen && btn.getAttribute('aria-expanded') !== 'true') {
          reliableClick(btn);
        }
        const menuDeadline = Date.now() + 3000;
        let submenuDeadline = 0;
        let levelConfirmDeadline = 0;
        const hoverWaitMs = 600;
        const dispatchHoverReveal = (el: HTMLElement) => {
          if (typeof PointerEvent === 'function') {
            el.dispatchEvent(
              new PointerEvent('pointerenter', { bubbles: false, pointerType: 'mouse' })
            );
          }
          el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
          el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
        };
        let mainMenuSeen = alreadyOpen;
        let triggerSeen = false;
        let hoverSent = false;
        let hoverSentAt = 0;
        let clickFallbackSent = false;
        let expandedMissingAt = 0;
        let recoveryHoverSent = false;
        let recoveryHoverSentAt = 0;
        let recoveryClickSent = false;
        let triggerClickCount = 0;
        let lastTriggerExpanded: boolean | null = null;
        let lastTriggerHasControls: boolean | null = null;
        let lastTriggerTag: string | null = null;
        let lastTriggerMatchSource: 'byValue' | 'byLabel' | null = null;
        let submenuSeen = false;
        let levelSelected = false;
        while (
          Date.now() <
          (levelSelected
            ? levelConfirmDeadline
            : triggerSeen
              ? submenuDeadline
              : menuDeadline)
        ) {
          await sleep(100, signal);
          verify();
          if (levelSelected) {
            if (matchesTargetLevel(this.modelButton())) break;
            continue;
          }
          const currentBtn = this.modelButton();
          if (!currentBtn) continue;
          const menuHit = this.findMainModelMenu(currentBtn);
          if (menuHit.ambiguous) throw unsupported('model_menu_ambiguous', { menuFound: true });
          const mainMenu = menuHit.menu;
          if (!mainMenu) continue;
          mainMenuSeen = true;

          const triggerHit = this.findThinkingLevelTrigger(mainMenu);
          if (triggerHit.ambiguous) {
            throw unsupported('thinking_level_trigger_ambiguous', { menuFound: true });
          }
          const trigger = triggerHit.trigger;
          if (!trigger) continue;
          if (!triggerSeen) {
            triggerSeen = true;
            submenuDeadline = Date.now() + 3000;
          }
          lastTriggerExpanded = trigger.getAttribute('aria-expanded') === 'true';
          lastTriggerHasControls = Boolean(
            trigger.getAttribute('aria-controls') || trigger.getAttribute('aria-owns')
          );
          lastTriggerTag = trigger.tagName.toLowerCase();
          lastTriggerMatchSource = triggerHit.matchSource;
          if (!isButtonEnabled(trigger)) {
            throw unsupported('thinking_level_trigger_disabled', { menuFound: true });
          }

          const submenu = this.findThinkingLevelSubmenu(trigger, mainMenu);
          if (!submenu) {
            const isAccordion =
              trigger.getAttribute('aria-haspopup') === 'false' ||
              trigger.classList.contains('expandable');
            if (isAccordion) {
              if (!lastTriggerExpanded) {
                if (!clickFallbackSent && triggerClickCount === 0) {
                  reliableClick(trigger);
                  clickFallbackSent = true;
                  triggerClickCount += 1;
                }
              } else {
                // Accordion reports aria-expanded="true" without inline items yet:
                // wait hoverWaitMs first and allow at most one click if never clicked before.
                if (expandedMissingAt === 0) {
                  expandedMissingAt = Date.now();
                } else if (
                  !recoveryClickSent &&
                  triggerClickCount === 0 &&
                  Date.now() - expandedMissingAt >= hoverWaitMs
                ) {
                  reliableClick(trigger);
                  recoveryClickSent = true;
                  triggerClickCount += 1;
                }
              }
            } else if (!lastTriggerExpanded) {
              if (!hoverSent) {
                dispatchHoverReveal(trigger);
                hoverSent = true;
                hoverSentAt = Date.now();
              } else if (
                !clickFallbackSent &&
                triggerClickCount === 0 &&
                Date.now() - hoverSentAt >= hoverWaitMs
              ) {
                reliableClick(trigger);
                clickFallbackSent = true;
                triggerClickCount += 1;
              }
            } else {
              // Recovery for aria-expanded="true" without a mounted submenu:
              // wait hoverWaitMs first, run at most one hover sequence, and only click if never clicked before.
              if (expandedMissingAt === 0) {
                expandedMissingAt = Date.now();
              } else if (!recoveryHoverSent && Date.now() - expandedMissingAt >= hoverWaitMs) {
                dispatchHoverReveal(trigger);
                recoveryHoverSent = true;
                recoveryHoverSentAt = Date.now();
              } else if (
                recoveryHoverSent &&
                !recoveryClickSent &&
                triggerClickCount === 0 &&
                Date.now() - recoveryHoverSentAt >= hoverWaitMs
              ) {
                reliableClick(trigger);
                recoveryClickSent = true;
                triggerClickCount += 1;
              }
            }
            continue;
          }
          submenuSeen = true;

          const items = Array.from(submenu.querySelectorAll<HTMLElement>(
            '[role="menuitemradio"], [role="menuitem"], [role="option"]'
          )).filter(item =>
            isElementVisible(item) &&
            this.belongsDirectlyToMenu(item, submenu) &&
            this.matchesThinkingLevelItem(item, targetLevel)
          );
          if (!items.length) continue;
          const item = items[0];
          if (items.length !== 1 || !item || !isButtonEnabled(item) || item.closest('a')) {
            throw unsupported(
              items.length !== 1 ? 'thinking_level_item_ambiguous' : 'thinking_level_item_disabled',
              { menuFound: true, menuItemCount: items.length, menuItemDisabled: item ? !isButtonEnabled(item) : null }
            );
          }
          reliableClick(item);
          levelSelected = true;
          levelConfirmDeadline = Date.now() + 3000;
        }
        if (!levelSelected) {
          const timeoutReason = !mainMenuSeen
            ? 'model_menu_timeout'
            : !triggerSeen
              ? 'thinking_level_trigger_missing'
              : !submenuSeen
                ? 'thinking_level_menu_timeout'
                : 'thinking_level_item_missing';
          throw unsupported(timeoutReason, {
            selected: false,
            menuFound: mainMenuSeen,
            menuAlreadyOpen: alreadyOpen,
            triggerRevealed: hoverSent || clickFallbackSent || recoveryHoverSent || recoveryClickSent,
            hoverSent,
            clickFallbackSent,
            recoveryHoverSent,
            recoveryClickSent,
            triggerClickCount,
            triggerAriaExpanded: lastTriggerExpanded,
            triggerHasControls: lastTriggerHasControls,
            ...(lastTriggerTag ? { triggerTag: lastTriggerTag } : {}),
            ...(lastTriggerMatchSource ? { triggerMatchSource: lastTriggerMatchSource } : {}),
            visibleMenuCount: this.getVisibleModeMenus().length
          });
        }
        if (!matchesTargetLevel(this.modelButton())) {
          throw new GeminiAdapterError('MODEL_SWITCH_FAILED', '思考等级选择后未能确认当前等级', {
            ...this.inspectRouteState(route, 'model_switch').diagnostics,
            reason: 'thinking_level_confirm_timeout',
            selected: true
          });
        }
      }

      // Step (c): ensure menus are closed before prompt injection.
      const closed = await this.ensureMenusClosed(this.modelButton(), signal);
      if (!closed) {
        throw new GeminiAdapterError('MODEL_SWITCH_FAILED', '切换完成后无法关闭模式选择菜单', {
          ...this.inspectRouteState(route, 'model_switch').diagnostics,
          reason: 'menu_close_timeout'
        });
      }
    } catch (err) {
      // Best-effort synchronous Escape cleanup on any failure/timeout/cancel.
      try {
        this.dispatchEscapeOnMenus(this.modelButton());
      } catch {
        // Never mask the original switching error.
      }
      throw err;
    }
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

  private hasRealDomMediaNodes(root: Element): boolean {
    if (!root || root.nodeType !== 1) return false;
    return Boolean(
      root.querySelector(
        'img[src], video, generated-image, generated-video, canvas-panel, canvas-document, canvas-output, generated-canvas, canvas-editor, [data-canvas-content], a[download]'
      )
    );
  }

  private isNewAssistantTurn(
    msgs: HTMLElement[],
    baselineMsgCount: number,
    baselineLatestRoot: HTMLElement | null
  ): boolean {
    if (msgs.length > baselineMsgCount) return true;
    const latest = msgs[msgs.length - 1];
    if (!latest) return false;
    const latestRoot = resolveAssistantResponseRoot(latest);
    if (!baselineLatestRoot) return true;
    if (latestRoot === baselineLatestRoot) return false;
    if (!baselineLatestRoot.isConnected) return true;
    return (
      (baselineLatestRoot.compareDocumentPosition(latestRoot) &
        Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    );
  }

  private hasEndActionBar(
    baselineActionCount: number,
    baselineLatestRoot: HTMLElement | null = null,
    baselineMsgCount = 0
  ): boolean {
    const msgs = this.getAssistantMessages();
    const latest = msgs[msgs.length - 1];
    if (!latest) {
      return false;
    }
    const latestRoot = resolveAssistantResponseRoot(latest);
    if (
      baselineLatestRoot &&
      !this.isNewAssistantTurn(msgs, baselineMsgCount, baselineLatestRoot)
    ) {
      return false;
    }
    const scopedHit = queryAllStrict(latestRoot, RESPONSE_MESSAGE_ACTIONS_SELECTORS, {
      requireVisible: true
    });
    if (scopedHit && scopedHit.elements.length > 0) {
      return true;
    }
    // Check following siblings up to the next turn boundary (sibling action-bar layout).
    let sibling = latestRoot.nextElementSibling;
    while (sibling) {
      if (
        sibling.matches('model-response, user-query, [data-response-id], [data-message-author-role]')
      ) {
        break;
      }
      if (
        isElementVisible(sibling) &&
        (sibling.matches(SIBLING_ACTION_BAR_SELECTOR) ||
          queryAllStrict(sibling, RESPONSE_MESSAGE_ACTIONS_SELECTORS, { requireVisible: true }) !==
            null)
      ) {
        return true;
      }
      sibling = sibling.nextElementSibling;
    }
    // Safe fallback only when no baseline root existed and no scoped/sibling action bar matched.
    if (!baselineLatestRoot && baselineActionCount === 0) {
      const hit = queryAllStrict(this.doc, GEMINI_SELECTORS.messageActions, {
        requireVisible: true
      });
      return (hit ? hit.elements.length : 0) > baselineActionCount;
    }
    return false;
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

    const wantsNewChatMode = Boolean(route && !route.id && route.newChatMode);
    const wantsModelSwitch = Boolean(route && (route.switchModel || effectiveThinkingLevelForRoute(route)));
    if (route && (wantsNewChatMode || wantsModelSwitch)) {
      const input = readyInput('pre_model_switch');
      if (!input) {
        throw this.createRouteReadinessError(route, 'pre_model_switch', undefined, prompt);
      }
      await this.ensureNoBlockingDraft(route, input, prompt, opts, 'pre_model_switch');
      // Switch chat/task mode FIRST, then run model + thinking_level switching.
      if (wantsNewChatMode && route.newChatMode) {
        await this.selectNewChatMode(route, route.newChatMode, opts.signal);
      }
      if (wantsModelSwitch) {
        await this.selectModel(route, opts.signal);
      }
    }
    const modelLabel = this.detectModelLabel();
    opts.onModelDetected?.(modelLabel);

    const preInjectHit = queryStrict(this.doc, GEMINI_SELECTORS.input, {
      requireVisible: true,
      requireUnique: true
    });
    if (!preInjectHit) {
      throw new GeminiAdapterError('SELECTOR_FAILED', '未找到唯一的 Gemini 输入框', undefined, 'pre_submit');
    }

    const getSendBtn = () =>
      queryStrict(this.doc, GEMINI_SELECTORS.sendButton, { requireVisible: true })?.element ?? null;

    const baselineMsgs = this.getAssistantMessages();
    const baselineMsgCount = baselineMsgs.length;
    const baselineLatestEl = baselineMsgs[baselineMsgs.length - 1] ?? null;
    const baselineLatestRoot = baselineLatestEl
      ? resolveAssistantResponseRoot(baselineLatestEl)
      : null;
    const baselineActionHit = queryAllStrict(this.doc, GEMINI_SELECTORS.messageActions, {
      requireVisible: true
    });
    const baselineActionCount = baselineActionHit ? baselineActionHit.elements.length : 0;

    if (route) {
      const ready = readyInput('pre_inject');
      if (ready !== preInjectHit.element) {
        throw this.createRouteReadinessError(route, 'pre_inject', preInjectHit.element, prompt);
      }
      await this.ensureNoBlockingDraft(route, preInjectHit.element, prompt, opts, 'pre_inject');
    }

    // Re-resolve editor right before creating the lease in case draft-clear verify waited.
    const inputHit = queryStrict(this.doc, GEMINI_SELECTORS.input, {
      requireVisible: true,
      requireUnique: true
    });
    if (!inputHit) {
      throw new GeminiAdapterError('SELECTOR_FAILED', '未找到唯一的 Gemini 输入框', undefined, 'pre_submit');
    }

    const wasEmptyBeforeInject = readInputText(inputHit.element).length === 0;
    const composerRoot = findComposerRoot(this.doc, inputHit.element);
    const lease: ComposerLease = {
      attemptId: `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      routeKey: this.routeKey(route),
      accountIndex: route?.accountIndex ?? null,
      routeId: route?.id ?? null,
      composerRoot,
      editor: inputHit.element,
      initialEmpty: wasEmptyBeforeInject,
      normalizedPrompt: normalizeComparableText(prompt),
      writtenTextSnapshot: null,
      writtenNormalized: null,
      ownedStarted: false,
      invalidated: false,
      invalidationReason: null,
      repairAttempts: 0,
      phase: 'pre_submit',
      activityGeneration: 0,
      baselineChips: new Set<Element>(getComposerAttachmentChips(composerRoot))
    };

    let inOwnedWrite = false;
    let submitted = false;
    let injectResult: InjectResult | null = null;
    let uploadSession: UploadInjectionSession | null = null;

    const activityEvents = ['input', 'beforeinput', 'compositionstart', 'paste', 'drop'] as const;
    const onTrustedComposerActivity = (evt: Event) => {
      if (inOwnedWrite || !evt.isTrusted || lease.phase !== 'pre_submit') return;
      lease.activityGeneration += 1;
      lease.invalidated = true;
      lease.invalidationReason = 'user_activity';
    };
    const attachLeaseListeners = () => {
      if (!lease.composerRoot) return;
      for (const name of activityEvents) {
        lease.composerRoot.addEventListener(name, onTrustedComposerActivity, true);
      }
    };
    const detachLeaseListeners = () => {
      if (!lease.composerRoot) return;
      for (const name of activityEvents) {
        lease.composerRoot.removeEventListener(name, onTrustedComposerActivity, true);
      }
    };
    attachLeaseListeners();

    const routeMatchesLease = (): boolean =>
      !route || pageId(this.getUrl(), route.accountIndex) === route.id;

    const hasForeignChipsAdded = (): boolean => {
      if (!lease.composerRoot) return false;
      const ownedChips = uploadSession?.ownedChips;
      const currentChips = getComposerAttachmentChips(lease.composerRoot);
      return currentChips.some(
        (chip) => !lease.baselineChips.has(chip) && (!ownedChips || !ownedChips.has(chip))
      );
    };

    const resolveLiveEditorInSameShell = (): HTMLElement | null => {
      if (lease.editor.isConnected) return lease.editor;
      if (!route || !lease.composerRoot || !lease.composerRoot.isConnected) return null;
      const found = queryStrict(this.doc, GEMINI_SELECTORS.input, {
        requireVisible: true,
        requireUnique: true
      })?.element;
      if (!found || !found.isConnected) return null;
      if (found.matches(':disabled,[readonly],[aria-disabled=true],[contenteditable=false]')) {
        return null;
      }
      if (findComposerRoot(this.doc, found) !== lease.composerRoot) return null;
      return found;
    };

    const matchesOwnedEditorText = (el: HTMLElement): boolean => {
      const current = readInputText(el);
      if (!current) return true;
      if (!lease.ownedStarted || !lease.initialEmpty || lease.invalidated) return false;
      const norm = normalizeComparableText(current);
      if (norm === lease.normalizedPrompt) return true;
      if (lease.writtenTextSnapshot !== null && current === lease.writtenTextSnapshot) return true;
      // Allow abort-cleanup of exact self-doubled bridge text when no trusted user activity occurred.
      if (
        lease.activityGeneration === 0 &&
        lease.normalizedPrompt.length > 0 &&
        norm === lease.normalizedPrompt + lease.normalizedPrompt
      ) {
        return true;
      }
      return false;
    };

    const canMutateOwnedEditor = (el: HTMLElement): boolean => {
      if (submitted || lease.phase !== 'pre_submit' || lease.invalidated) return false;
      if (!el.isConnected || el !== lease.editor) return false;
      if (route && (!routeMatchesLease() || this.isStopButtonVisible())) return false;
      if (!matchesOwnedEditorText(el)) {
        lease.invalidated = true;
        lease.invalidationReason = 'foreign_edit';
        return false;
      }
      return true;
    };

    const recordWrittenSnapshot = (el: HTMLElement) => {
      if (!el.isConnected) return;
      const snap = readInputText(el);
      if (snap.length > 0 && normalizeComparableText(snap) === lease.normalizedPrompt) {
        lease.writtenTextSnapshot = snap;
        lease.writtenNormalized = normalizeComparableText(snap);
      }
    };

    const cleanupUnsubmitted = (): boolean => {
      // Never clear anything at or past submit_intent.
      if (submitted || lease.phase !== 'pre_submit') {
        return false;
      }
      let filesCleaned = true;
      if (uploadSession) {
        filesCleaned = uploadSession.cleanup();
        uploadSession = null;
      }
      if (!lease.ownedStarted || !lease.initialEmpty || lease.invalidated) {
        return filesCleaned;
      }
      if (!routeMatchesLease() || this.isStopButtonVisible()) {
        return false;
      }
      const liveEditor = resolveLiveEditorInSameShell();
      if (!liveEditor) {
        return false;
      }
      const currentText = readInputText(liveEditor);
      if (!currentText) {
        if (this.lastUnsubmittedInject?.routeKey === lease.routeKey) {
          this.lastUnsubmittedInject = null;
        }
        lease.ownedStarted = false;
        return filesCleaned;
      }
      if (!matchesOwnedEditorText(liveEditor)) {
        lease.invalidated = true;
        lease.invalidationReason = 'foreign_edit';
        return false;
      }
      inOwnedWrite = true;
      let cleared = false;
      try {
        cleared = clearInputElement(liveEditor, {
          guard: (el) =>
            !submitted &&
            lease.phase === 'pre_submit' &&
            !lease.invalidated &&
            !this.isStopButtonVisible() &&
            routeMatchesLease() &&
            el.isConnected &&
            matchesOwnedEditorText(el)
        });
      } finally {
        inOwnedWrite = false;
      }
      if (cleared) {
        if (this.lastUnsubmittedInject?.routeKey === lease.routeKey) {
          this.lastUnsubmittedInject = null;
        }
        lease.ownedStarted = false;
      } else {
        this.lastUnsubmittedInject = {
          routeKey: lease.routeKey,
          normalizedPrompt: lease.normalizedPrompt,
          hash: computeDraftFingerprint(prompt),
          length: prompt.length,
          injectedAt: new Date().toISOString(),
          element: liveEditor
        };
      }
      return cleared && filesCleaned;
    };

    const runGuardedInject = async (el: HTMLElement): Promise<InjectResult> => {
      const res = await injectTextAndVerifyAsync(el, getSendBtn, prompt, {
        signal: opts.signal,
        canMutate: (target) => canMutateOwnedEditor(target),
        onBeforeMutate: () => {
          inOwnedWrite = true;
        },
        onAfterMutate: (target) => {
          inOwnedWrite = false;
          if (lease.ownedStarted && target.isConnected) {
            const after = readInputText(target);
            if (after.length > 0 && normalizeComparableText(after) === lease.normalizedPrompt) {
              lease.writtenTextSnapshot = after;
              lease.writtenNormalized = normalizeComparableText(after);
            }
          }
        }
      });
      if (el.isConnected) {
        recordWrittenSnapshot(el);
      }
      return res;
    };

    const tryRepairReplacedEditor = async (
      stage: string,
      priorResult: InjectResult | null
    ): Promise<
      | { repaired: true; result: InjectResult; button: HTMLElement | null }
      | { repaired: false; reason: string; liveEditor: HTMLElement | null }
    > => {
      if (!route || lease.phase !== 'pre_submit' || lease.invalidated) {
        return { repaired: false, reason: 'repair_ineligible', liveEditor: null };
      }
      if (lease.repairAttempts >= 1) {
        return { repaired: false, reason: 'repair_exhausted', liveEditor: resolveLiveEditorInSameShell() };
      }
      if (!routeMatchesLease() || this.isStopButtonVisible()) {
        return { repaired: false, reason: 'route_or_stop_invalid', liveEditor: null };
      }
      const liveReady = readyInput(stage);
      if (!liveReady || liveReady === lease.editor) {
        return { repaired: false, reason: 'replacement_not_ready', liveEditor: null };
      }
      if (!lease.composerRoot || !lease.composerRoot.isConnected || findComposerRoot(this.doc, liveReady) !== lease.composerRoot) {
        return { repaired: false, reason: 'composer_shell_changed', liveEditor: null };
      }
      if (hasForeignChipsAdded()) {
        return { repaired: false, reason: 'foreign_chips_present', liveEditor: liveReady };
      }
      const repText = readInputText(liveReady);
      if (repText.length > 0 && normalizeComparableText(repText) === lease.normalizedPrompt) {
        lease.repairAttempts += 1;
        lease.editor = liveReady;
        lease.writtenTextSnapshot = repText;
        lease.writtenNormalized = normalizeComparableText(repText);
        if ((route.switchModel || effectiveThinkingLevelForRoute(route)) && !this.matchesRouteModel(this.modelButton(), route)) {
          return { repaired: false, reason: 'model_changed_before_submit', liveEditor: liveReady };
        }
        const btn = getSendBtn();
        return {
          repaired: true,
          result: {
            ok: Boolean(btn && isButtonEnabled(btn)),
            method: priorResult?.method ?? 'none',
            textMatches: true,
            sendButtonFound: Boolean(btn),
            sendButtonDisabled: btn ? !isButtonEnabled(btn) : null,
            diffKind: classifyTextDiff(prompt, repText)
          },
          button: btn
        };
      }
      if (
        repText.length === 0 &&
        !uploadSession &&
        getComposerAttachmentChips(lease.composerRoot).length === lease.baselineChips.size
      ) {
        lease.repairAttempts += 1;
        lease.editor = liveReady;
        lease.writtenTextSnapshot = null;
        lease.writtenNormalized = null;
        if ((route.switchModel || effectiveThinkingLevelForRoute(route)) && !this.matchesRouteModel(this.modelButton(), route)) {
          return { repaired: false, reason: 'model_changed_before_submit', liveEditor: liveReady };
        }
        const reinject = await runGuardedInject(lease.editor);
        return {
          repaired: reinject.ok,
          result: reinject,
          button: getSendBtn(),
          ...(reinject.ok ? {} : { reason: 'reinject_failed', liveEditor: lease.editor })
        } as
          | { repaired: true; result: InjectResult; button: HTMLElement | null }
          | { repaired: false; reason: string; liveEditor: HTMLElement | null };
      }
      return { repaired: false, reason: 'replacement_unverified', liveEditor: liveReady };
    };

    if (wasEmptyBeforeInject) {
      lease.ownedStarted = true;
    }

    let sendBtn: HTMLElement | null = null;
    try {
      injectResult = await runGuardedInject(lease.editor);
      if (!injectResult.ok && !opts.signal.aborted && route && !lease.editor.isConnected) {
        const repair = await tryRepairReplacedEditor('inject_repair', injectResult);
        if (repair.repaired) {
          injectResult = repair.result;
          sendBtn = repair.button;
        }
      }
      if (opts.signal.aborted) {
        const snap = this.inspectRouteState(route, 'inject', prompt);
        const live = resolveLiveEditorInSameShell();
        const rawDraft = live ? readInputText(live) : null;
        const draftCleared = cleanupUnsubmitted();
        throw new GeminiAdapterError(
          'CANCELLED',
          '任务已取消',
          {
            ...snap.diagnostics,
            ...this.buildTextDiagnostics(prompt, rawDraft, {
              injectReturnedOk: injectResult.ok,
              injectMethod: injectResult.method,
              sendButtonFound: injectResult.sendButtonFound,
              sendButtonDisabled: injectResult.sendButtonDisabled,
              draftCleared
            }),
            reason: 'signal_aborted'
          },
          'pre_submit'
        );
      }
      if (!injectResult.ok) {
        if (route && !routeMatchesLease()) {
          const err = this.createRouteReadinessError(route, 'pre_submit', lease.editor, prompt);
          cleanupUnsubmitted();
          throw err;
        }
        const snap = this.inspectRouteState(route, 'inject', prompt);
        const live = resolveLiveEditorInSameShell();
        const rawDraft = live ? readInputText(live) : null;
        const draftCleared = cleanupUnsubmitted();
        throw new GeminiAdapterError(
          'INJECT_VERIFY_FAILED',
          injectResult.reason ?? 'Gemini 输入框状态未同步',
          {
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
          },
          'pre_submit'
        );
      }

      if (Array.isArray(opts.files) && opts.files.length > 0) {
        try {
          const builtFiles = await verifyAndBuildFiles(opts.files);
          const rootForUpload = findComposerRoot(this.doc, lease.editor);
          uploadSession = injectFilesIntoComposer(this.doc, rootForUpload, builtFiles, {
            cleanupGuard: () =>
              !submitted &&
              lease.phase === 'pre_submit' &&
              !lease.invalidated &&
              routeMatchesLease() &&
              !this.isStopButtonVisible()
          });
          await waitForUploadsReady(uploadSession, getSendBtn, {
            signal: opts.signal,
            timeoutMs: opts.uploadReadyTimeoutMs,
            pollMs: opts.uploadReadyPollMs
          });
        } catch (uploadErr) {
          const info =
            uploadErr && typeof uploadErr === 'object' && 'code' in uploadErr && 'message' in uploadErr
              ? (uploadErr as UploadFailureInfo)
              : null;
          const cleanupOk = cleanupUnsubmitted();
          if (info) {
            throw new GeminiAdapterError(
              info.code,
              info.message,
              {
                ...info.diagnostics,
                cleanupOk: info.diagnostics.cleanupOk === false ? false : cleanupOk
              },
              'pre_submit'
            );
          }
          throw new GeminiAdapterError(
            'UPLOAD_FAILED',
            '附件注入或等待上传就绪失败',
            {
              fileCount: opts.files.length,
              readyCount: 0,
              cleanupOk
            },
            'pre_submit'
          );
        }
      }

      const [minDelay, maxDelay] = opts.humanDelayRange ?? [
        LIMITS.HUMAN_DELAY_MIN_MS,
        LIMITS.HUMAN_DELAY_MAX_MS
      ];
      await sleep(randomDelayMs(minDelay, maxDelay), opts.signal);

      if (route) {
        if (opts.signal.aborted) {
          const snap = this.inspectRouteState(route, 'pre_submit', prompt);
          const live = resolveLiveEditorInSameShell();
          const rawDraft = live ? readInputText(live) : null;
          const draftCleared = cleanupUnsubmitted();
          throw new GeminiAdapterError(
            'CANCELLED',
            '任务已取消',
            {
              ...snap.diagnostics,
              ...this.buildTextDiagnostics(prompt, rawDraft, {
                injectReturnedOk: true,
                injectMethod: injectResult.method,
                sendButtonFound: Boolean(getSendBtn()),
                sendButtonDisabled: getSendBtn() ? !isButtonEnabled(getSendBtn()) : null,
                draftCleared
              }),
              reason: 'signal_aborted'
            },
            'pre_submit'
          );
        }
        let ready = readyInput('pre_submit');
        if (ready && ready !== lease.editor) {
          const repair = await tryRepairReplacedEditor('pre_submit', injectResult);
          if (!repair.repaired) {
            const err = this.createRouteReadinessError(route, 'pre_submit', lease.editor, prompt, {
              repairAttempts: lease.repairAttempts,
              repairOutcome: repair.reason
            });
            cleanupUnsubmitted();
            throw err;
          }
          injectResult = repair.result;
          sendBtn = repair.button;
          ready = readyInput('pre_submit');
        }
        if (ready !== lease.editor) {
          const err = this.createRouteReadinessError(route, 'pre_submit', lease.editor, prompt, {
            repairAttempts: lease.repairAttempts
          });
          cleanupUnsubmitted();
          throw err;
        }
      }

      sendBtn = getSendBtn();
      if (!sendBtn) {
        const snap = this.inspectRouteState(route, 'pre_submit', prompt);
        const live = resolveLiveEditorInSameShell();
        const rawDraft = live ? readInputText(live) : null;
        const draftCleared = cleanupUnsubmitted();
        throw new GeminiAdapterError(
          'SELECTOR_FAILED',
          '发送按钮不可用',
          {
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
          },
          'pre_submit'
        );
      }
      if (route) {
        if (!isButtonEnabled(sendBtn)) {
          const snap = this.inspectRouteState(route, 'pre_submit', prompt);
          const rawDraft = lease.editor.isConnected ? readInputText(lease.editor) : null;
          const draftCleared = cleanupUnsubmitted();
          throw new GeminiAdapterError(
            'INPUT_NOT_READY',
            '发送按钮当前不可点击',
            {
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
            },
            'pre_submit'
          );
        }
        const preSubmitDraft = readInputText(lease.editor);
        if (normalizeComparableText(preSubmitDraft) !== normalizeComparableText(prompt)) {
          const snap = this.inspectRouteState(route, 'pre_submit', prompt);
          const draftCleared = cleanupUnsubmitted();
          throw new GeminiAdapterError(
            'INJECT_VERIFY_FAILED',
            '发送前输入框文本校验未通过，已阻止发送',
            {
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
            },
            'pre_submit'
          );
        }
      }
      if (route && !route.id && route.newChatMode === 'task') {
        const modeHit = this.findNewChatModeButton('task');
        if (
          !modeHit.containerFound ||
          modeHit.ambiguous ||
          !modeHit.button ||
          modeHit.button.getAttribute('aria-pressed') !== 'true'
        ) {
          const snap = this.inspectRouteState(route, 'pre_submit', prompt);
          const live = resolveLiveEditorInSameShell();
          const rawDraft = live ? readInputText(live) : null;
          const draftCleared = cleanupUnsubmitted();
          throw new GeminiAdapterError(
            'NEW_CHAT_MODE_SWITCH_FAILED',
            '发送前任务模式已变化或不可确认',
            {
              ...snap.diagnostics,
              ...this.buildTextDiagnostics(prompt, rawDraft, {
                injectReturnedOk: true,
                injectMethod: injectResult.method,
                sendButtonFound: Boolean(sendBtn),
                sendButtonDisabled: sendBtn ? !isButtonEnabled(sendBtn) : null,
                draftCleared
              }),
              reason: 'new_chat_mode_changed_before_submit'
            },
            'pre_submit'
          );
        }
      }
      if (route && (route.switchModel || effectiveThinkingLevelForRoute(route)) && !this.matchesRouteModel(this.modelButton(), route)) {
        const snap = this.inspectRouteState(route, 'pre_submit', prompt);
        const live = resolveLiveEditorInSameShell();
        const rawDraft = live ? readInputText(live) : null;
        const draftCleared = cleanupUnsubmitted();
        throw new GeminiAdapterError(
          'MODEL_SWITCH_FAILED',
          '发送前模型已变化',
          {
            ...snap.diagnostics,
            ...this.buildTextDiagnostics(prompt, rawDraft, {
              injectReturnedOk: true,
              injectMethod: injectResult.method,
              sendButtonFound: Boolean(sendBtn),
              sendButtonDisabled: sendBtn ? !isButtonEnabled(sendBtn) : null,
              draftCleared
            }),
            reason: 'model_changed_before_submit'
          },
          'pre_submit'
        );
      }
    } catch (err) {
      detachLeaseListeners();
      // Covers abort during sleep or any unexpected throw strictly before submit.
      const draftCleared = cleanupUnsubmitted();
      if (err instanceof GeminiAdapterError && !err.phase) {
        const nextDiagnostics =
          err.code === 'CANCELLED' && err.diagnostics?.draftCleared === undefined
            ? { ...(err.diagnostics ?? {}), draftCleared }
            : err.diagnostics;
        throw new GeminiAdapterError(err.code, err.message, nextDiagnostics, 'pre_submit');
      }
      throw err;
    }

    // Point of no return: never auto-clear or auto-retry past this line.
    detachLeaseListeners();
    lease.phase = 'submit_intent';
    submitted = true;
    this.lastUnsubmittedInject = null;
    try {
      reliableClick(sendBtn);
    } catch (clickErr) {
      throw new GeminiAdapterError(
        'INTERNAL_ERROR',
        `提交点击执行异常：${sanitizeRuntimeErrorMessage(clickErr)}`,
        {
          ...this.inspectRouteState(route, 'submit_intent').diagnostics,
          reason: 'submit_click_error'
        },
        'submit_intent'
      );
    }
    lease.phase = 'post_submit';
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
    const hasExplicitTaskTimeout =
      typeof opts.taskTimeoutMs === 'number' &&
      Number.isFinite(opts.taskTimeoutMs) &&
      opts.taskTimeoutMs > 0;
    const effectiveTaskTimeoutMs = hasExplicitTaskTimeout
      ? opts.taskTimeoutMs!
      : LIMITS.STANDARD_TIMEOUT_MS;
    const conversationIdExtendedCapMs =
      opts.pageResponseTimeoutMs !== undefined && !hasExplicitTaskTimeout
        ? pageResponseTimeoutMs
        : Math.min(
            60_000,
            Math.max(pageResponseTimeoutMs, effectiveTaskTimeoutMs - 10_000)
          );
    const attachmentTimeoutMs =
      opts.attachmentTimeoutMs ?? LIMITS.ATTACHMENT_EXTRACTION_TIMEOUT_MS;

    const promptMediaIntent = classifyPromptMediaIntent(prompt);
    const promptIntendsMedia = promptMediaIntent !== 'none';
    const promptIntendsVideo = promptMediaIntent === 'video';
    return new Promise<string>((resolve, reject) => {
      let lastText = '';
      let lastChangeAt = Date.now();
      let stopAbsentSince: number | null = null;
      let dirty = true;
      let settled = false;
      let responseStarted = false;
      let mediaSignature = '';
      let sawPendingVideo = false;
      let sawPendingMedia = false;
      let sawPendingMediaSource: MediaMatchSource = 'none';
      let lastGateSignature = '';

      const resolveMediaMatchSource = (
        root: HTMLElement | null,
        videoState: CompletionGateDiagnostics['videoState'],
        hasVideoDomNode: boolean
      ): MediaMatchSource => {
        if (root && (this.hasRealDomMediaNodes(root) || hasVideoDomNode)) {
          return 'dom_node';
        }
        const pendingSource = root ? classifyPendingMediaSource(root) : 'none';
        if (pendingSource === 'dom_node') {
          return 'dom_node';
        }
        if (
          sawPendingVideo ||
          ((videoState === 'generating' || videoState === 'ready_pending') &&
            (hasVideoDomNode || promptIntendsVideo))
        ) {
          return hasVideoDomNode ? 'dom_node' : 'video_state';
        }
        if (pendingSource === 'placeholder_text') {
          return 'placeholder_text';
        }
        if (sawPendingMedia && sawPendingMediaSource !== 'none') {
          return sawPendingMediaSource;
        }
        if (promptIntendsMedia) {
          return 'prompt_intent';
        }
        return 'none';
      };

      const buildGate = (
        phase: CompletionGateDiagnostics['phase'],
        stopVisible: boolean,
        actionBarPresent: boolean,
        videoState: CompletionGateDiagnostics['videoState'],
        mediaMatchSource: MediaMatchSource
      ): CompletionGateDiagnostics => ({
        phase,
        stopVisible,
        actionBarPresent,
        videoState,
        lastTextLength: lastText.length,
        mediaMatchSource
      });

      const emitGateIfChanged = (gate: CompletionGateDiagnostics) => {
        const sig = `${gate.phase}|${gate.stopVisible}|${gate.actionBarPresent}|${gate.videoState}|${gate.lastTextLength}|${gate.mediaMatchSource}`;
        if (sig === lastGateSignature) return;
        lastGateSignature = sig;
        try {
          opts.onGateUpdate?.(gate);
        } catch {
          // ignore callback failures
        }
      };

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
        reject(new GeminiAdapterError('CANCELLED', '任务已取消', undefined, 'post_submit'));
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
            new GeminiAdapterError(
              pageCheck.code,
              pageCheck.message,
              {
                ...this.inspectRouteState(route, 'post_submit').diagnostics,
                reason: pageCheck.reason,
                elapsedMs: now - submittedAt,
                ...pageCheck.extra
              },
              'post_submit'
            )
          );
          return;
        }
        const errorText = detectErrorBannerText(this.doc);
        if (errorText) {
          cleanup();
          reject(
            new GeminiAdapterError(
              'GEMINI_RATE_LIMITED',
              `Gemini 返回错误：${errorText}`,
              {
                ...this.inspectRouteState(route, 'streaming').diagnostics,
                reason: 'rate_limit_or_error_banner',
                elapsedMs: now - submittedAt
              },
              'post_submit'
            )
          );
          return;
        }

        if (route && !actual) {
          const authState = detectAuthAndErrorState(this.doc, this.getUrl());
          const hasStopButton = this.isStopButtonVisible();
          const userQueryCount = this.doc.querySelectorAll('user-query').length;
          const isAlivePendingId =
            !route.id &&
            authState !== 'UNAUTHENTICATED' &&
            authState !== 'BLOCKED' &&
            (hasStopButton || userQueryCount >= 1);
          const conversationIdTimeoutMs = isAlivePendingId
            ? conversationIdExtendedCapMs
            : pageResponseTimeoutMs;
          if (now - submittedAt < conversationIdTimeoutMs) return;
          cleanup();
          reject(
            new GeminiAdapterError(
              'POST_SUBMIT_VERIFY_FAILED',
              '提交后未能在限定时间内确认对话 ID',
              {
                ...this.inspectRouteState(route, 'post_submit').diagnostics,
                reason: 'conversation_id_timeout',
                elapsedMs: now - submittedAt,
                conversationIdTimeoutMs,
                conversationIdExtended: isAlivePendingId
              },
              'post_submit'
            )
          );
          return;
        }
        let pendingCleanedDelta: string | null = null;
        if (dirty) {
          dirty = false;
          const msgs = this.getAssistantMessages();
          if (this.isNewAssistantTurn(msgs, baselineMsgCount, baselineLatestRoot)) {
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
                pendingCleanedDelta = cleaned;
              }
            }
          }
        }

        const currentMsgs = this.getAssistantMessages();
        const hasNewTurn = this.isNewAssistantTurn(currentMsgs, baselineMsgCount, baselineLatestRoot);
        const currentLatest = hasNewTurn ? (currentMsgs[currentMsgs.length - 1] ?? null) : null;
        const currentLatestRoot = currentLatest ? resolveAssistantResponseRoot(currentLatest) : null;
        const currentVideoState = currentLatestRoot ? getVideoWaitState(currentLatestRoot) : 'none';
        const currentHasVideoDom = currentLatestRoot ? hasVideoDomInResponse(currentLatestRoot) : false;
        const currentActionBarPresent = this.hasEndActionBar(
          baselineActionCount,
          baselineLatestRoot,
          baselineMsgCount
        );
        const stopVisible = this.isStopButtonVisible();
        const currentMediaSource = resolveMediaMatchSource(
          currentLatestRoot,
          currentVideoState,
          currentHasVideoDom
        );
        const currentGate = buildGate(
          'streaming',
          stopVisible,
          currentActionBarPresent,
          currentVideoState,
          currentMediaSource
        );

        if (pendingCleanedDelta !== null) {
          lastGateSignature = `${currentGate.phase}|${currentGate.stopVisible}|${currentGate.actionBarPresent}|${currentGate.videoState}|${currentGate.lastTextLength}|${currentGate.mediaMatchSource}`;
          opts.onDelta(pendingCleanedDelta, currentGate);
        } else {
          emitGateIfChanged(currentGate);
        }

        if (!responseStarted && (stopVisible || lastText.length > 0 || hasNewTurn)) {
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
                assistantDelta: currentMsgs.length - baselineMsgCount,
                lastTextLength: lastText.length,
                hasMedia: currentLatestRoot ? this.hasRealDomMediaNodes(currentLatestRoot) : false,
                stopVisible,
                actionBarPresent: currentActionBarPresent,
                videoState: currentVideoState,
                phase: 'streaming',
                mediaMatchSource: currentMediaSource
              },
              'post_submit'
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
        const actionBarPresent = currentActionBarPresent;

        if (stopGoneLongEnough && contentStableLongEnough && actionBarPresent) {
          const msgs = currentMsgs;
          const latest = currentLatest;
          const videoState = currentVideoState;
          const hasVideoDomNode = currentHasVideoDom;
          const videoBudgetMs =
            typeof opts.taskTimeoutMs === 'number' &&
            Number.isFinite(opts.taskTimeoutMs) &&
            opts.taskTimeoutMs > 0
              ? opts.taskTimeoutMs
              : LIMITS.STANDARD_TIMEOUT_MS;
          const videoWaitPending =
            (videoState === 'generating' || videoState === 'ready_pending') &&
            (hasVideoDomNode || promptIntendsVideo);
          if (videoWaitPending) {
            sawPendingVideo = true;
            sawPendingMedia = true;
            sawPendingMediaSource = hasVideoDomNode ? 'dom_node' : 'video_state';
          }
          if (videoWaitPending && now - submittedAt < videoBudgetMs) {
            // Keep waiting within the task timeout budget for async Veo video
            // rendering instead of exiting after the 2.5s text-stability window.
            emitGateIfChanged(
              buildGate(
                'streaming',
                stopVisible,
                actionBarPresent,
                videoState,
                hasVideoDomNode ? 'dom_node' : 'video_state'
              )
            );
            return;
          }
          const skipMediaReadyWait = videoWaitPending;
          emitGateIfChanged(
            buildGate('extracting', stopVisible, actionBarPresent, videoState, currentMediaSource)
          );
          cleanup();
          let attachmentSettled = false;
          const finish = (
            attachments: AttachmentPayload[],
            attachmentStatus: AttachmentStatus = attachments.length > 0 ? 'ok' : 'none'
          ) => {
            try {
              opts.onAttachmentStatus?.(attachmentStatus);
            } catch {
              // ignore callback failures
            }
            try {
              opts.onAttachments?.(attachments);
            } catch {
              // Listener errors must not lose the text response.
            }
            if (route) {
              const postFinishCheck = checkPage();
              if (!postFinishCheck.ok) {
                reject(
                  new GeminiAdapterError(
                    postFinishCheck.code,
                    postFinishCheck.message,
                    {
                      ...this.inspectRouteState(route, 'post_finish').diagnostics,
                      reason: postFinishCheck.reason,
                      elapsedMs: Date.now() - submittedAt,
                      ...postFinishCheck.extra
                    },
                    'post_submit'
                  )
                );
                return;
              }
              if (!actual) {
                reject(
                  new GeminiAdapterError(
                    'POST_SUBMIT_VERIFY_FAILED',
                    '回复完成时未能确认目标对话 ID',
                    {
                      ...this.inspectRouteState(route, 'post_finish').diagnostics,
                      reason: 'conversation_id_missing',
                      elapsedMs: Date.now() - submittedAt
                    },
                    'post_submit'
                  )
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
            finish([], promptIntendsMedia ? 'missing' : 'none');
            return;
          }
          const responseRoot = resolveAssistantResponseRoot(latest);
          const responseIndex = msgs.length - 1;
          const initialPendingSource = classifyPendingMediaSource(responseRoot);
          if (
            initialPendingSource === 'dom_node' ||
            initialPendingSource === 'placeholder_text' ||
            (initialPendingSource === 'video_state' && (hasVideoDomNode || promptIntendsVideo))
          ) {
            sawPendingMedia = true;
            if (sawPendingMediaSource === 'none') {
              sawPendingMediaSource = initialPendingSource;
            }
          }
          void (async () => {
            let targetRoot = responseRoot;
            try {
              if (skipMediaReadyWait) {
                await this.ensureOverlayClearedForNode(targetRoot, opts.signal);
              } else {
                targetRoot = await this.waitForMediaReadyIfNeeded(
                  responseRoot,
                  opts,
                  promptIntendsVideo
                );
              }
            } catch (err) {
              if (err instanceof GeminiAdapterError && err.code === 'CANCELLED') {
                reject(new GeminiAdapterError(err.code, err.message, err.diagnostics, 'post_submit'));
                return;
              }
            }
            if (opts.signal.aborted) {
              reject(new GeminiAdapterError('CANCELLED', '任务已取消', undefined, 'post_submit'));
              return;
            }
            const effectiveAttachmentTimeoutMs =
              opts.attachmentTimeoutMs ??
              (sawPendingVideo ||
              hasVideoDomInResponse(targetRoot) ||
              (videoState !== 'none' && promptIntendsVideo)
                ? LIMITS.VIDEO_EXTRACTION_TIMEOUT_MS
                : attachmentTimeoutMs);
            const onAttachmentAbort = () => {
              if (attachmentSettled) return;
              attachmentSettled = true;
              clearTimeout(attachmentTimer);
              reject(new GeminiAdapterError('CANCELLED', '任务已取消', undefined, 'post_submit'));
            };
            const attachmentTimer = setTimeout(() => {
              if (attachmentSettled) return;
              attachmentSettled = true;
              opts.signal.removeEventListener('abort', onAttachmentAbort);
              reportAttachmentError(`附件提取超时（${effectiveAttachmentTimeoutMs}ms），已保留文本回复`);
              finish([], 'extract_failed');
            }, effectiveAttachmentTimeoutMs);
            opts.signal.addEventListener('abort', onAttachmentAbort, { once: true });
            try {
              const extracted = await extractAttachmentsDetailed(targetRoot, {
                ...opts.attachmentExtraction,
                signal: opts.signal,
                responseIndex
              });
              if (attachmentSettled) return;
              attachmentSettled = true;
              clearTimeout(attachmentTimer);
              opts.signal.removeEventListener('abort', onAttachmentAbort);
              if (opts.signal.aborted) {
                reject(new GeminiAdapterError('CANCELLED', '任务已取消'));
                return;
              }
              const targetHasVideoDom = hasVideoDomInResponse(targetRoot);
              const finalMediaMatchSource = resolveMediaMatchSource(
                targetRoot,
                getVideoWaitState(targetRoot),
                targetHasVideoDom
              );
              const mediaDetected = finalMediaMatchSource !== 'none';
              let status: AttachmentStatus;
              if (extracted.attachments.length > 0) {
                status = extracted.failures.length > 0 || extracted.attachmentError ? 'partial' : 'ok';
              } else if (videoWaitPending) {
                status = 'pending';
              } else if (extracted.failures.length > 0 || extracted.attachmentError) {
                status = 'extract_failed';
              } else if (mediaDetected) {
                status = 'missing';
              } else {
                status = 'none';
              }
              if (extracted.attachmentError) {
                reportAttachmentError(extracted.attachmentError);
              } else if (status === 'pending') {
                reportAttachmentError(
                  `媒体仍在生成或未就绪（等待超时，mediaMatchSource=${finalMediaMatchSource}），已保留文本回复`
                );
              } else if (status === 'missing') {
                reportAttachmentError(
                  `检测到媒体生成语境或节点但未提取到附件（mediaMatchSource=${finalMediaMatchSource}）`
                );
              }
              finish(extracted.attachments, status);
            } catch (err) {
              if (attachmentSettled) return;
              attachmentSettled = true;
              clearTimeout(attachmentTimer);
              opts.signal.removeEventListener('abort', onAttachmentAbort);
              if (opts.signal.aborted) {
                reject(new GeminiAdapterError('CANCELLED', '任务已取消'));
                return;
              }
              reportAttachmentError(`附件提取失败：${sanitizeRuntimeErrorMessage(err)}`);
              finish([], 'extract_failed');
            }
          })();
        }
      };

      const ticker = setInterval(evaluate, throttleMs);
    });
  }
}
