import { GEMINI_SELECTORS, queryAllStrict, queryStrict } from '../../shared/selectors';
import { BridgeErrorCode, LIMITS } from '../../shared/types';
import { AttachmentPayload } from '../../shared/attachments';
import {
  AttachmentExtractionOptions,
  extractAttachmentsFromResponse,
  resolveAssistantResponseRoot
} from './attachments';
import { detectAuthAndErrorState, detectErrorBannerText, extractCleanMarkdown } from './extractor';
import { GeminiRoute, pageId } from '../../shared/conversation';
import { isButtonEnabled, readInputText, injectTextAndVerify, randomDelayMs, reliableClick } from './human-sim';

export class GeminiAdapterError extends Error {
  readonly code: BridgeErrorCode;

  constructor(code: BridgeErrorCode, message: string) {
    super(message);
    this.code = code;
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

export class GeminiAdapter {
  private readonly doc: Document;
  private readonly getUrl: () => string;

  constructor(doc: Document = document, getUrl: () => string = () => window.location.href) {
    this.doc = doc;
    this.getUrl = getUrl;
  }

  detectModelLabel(): string {
    const hit = queryStrict(this.doc, GEMINI_SELECTORS.modelBadge, { requireVisible: true });
    return (hit?.element.textContent ?? '').trim() || 'Gemini Web';
  }

  private getAssistantMessages(): HTMLElement[] {
    const hit = queryAllStrict<HTMLElement>(this.doc, GEMINI_SELECTORS.assistantMessages, {
      requireVisible: true
    });
    return hit ? hit.elements : [];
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
    const notFound = () => new GeminiAdapterError('CONVERSATION_NOT_FOUND', '目标对话或输入框未就绪');
    const readyInput = () => {
      if (!route || pageId(this.getUrl(), route.accountIndex) !== route.id) throw notFound();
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
      const deadline = Date.now() + 10000;
      while (!readyInput()) {
        if (Date.now() >= deadline) throw notFound();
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

    if (route && (readyInput() !== inputHit.element || readInputText(inputHit.element))) throw notFound();
    const injected = injectTextAndVerify(inputHit.element, getSendBtn, prompt);
    if (!injected.ok) {
      throw new GeminiAdapterError('INJECT_VERIFY_FAILED', injected.reason ?? 'Gemini 输入框状态未同步');
    }

    const [minDelay, maxDelay] = opts.humanDelayRange ?? [
      LIMITS.HUMAN_DELAY_MIN_MS,
      LIMITS.HUMAN_DELAY_MAX_MS
    ];
    await sleep(randomDelayMs(minDelay, maxDelay), opts.signal);

    const sendBtn = getSendBtn();
    if (!sendBtn) {
      throw new GeminiAdapterError('SELECTOR_FAILED', '发送按钮不可用');
    }
    const normalize = (s: string) => s.replace(/\s+/g, '');
    if (route && (readyInput() !== inputHit.element || !isButtonEnabled(sendBtn) ||
        normalize(readInputText(inputHit.element)) !== normalize(prompt) || opts.signal.aborted)) throw notFound();
    reliableClick(sendBtn);
    let candidate: string | undefined;
    let actual: string | undefined;
    const checkPage = () => {
      if (!route) return true;
      const id = pageId(this.getUrl(), route.accountIndex);
      if (id === undefined || ((candidate || route.id) && id !== (candidate || route.id))) return false;
      if (id && !actual) {
        candidate = id;
        if (!route.id) {
          // Only bind a fresh URL when the submitted turn is visible in this document.
          const turns = this.doc.querySelectorAll('user-query');
          if (!turns.length && Date.now() - submittedAt < 5000) return true;
          const query = turns[0]?.querySelector('.query-text') ?? turns[0];
          if (turns.length !== 1 || normalize(query?.textContent ?? '') !== normalize(prompt)) return false;
        }
        actual = id;
        opts.onConversation?.(id);
      }
      return true;
    };
    const submittedAt = Date.now();

    const stableMs = opts.completionStableMs ?? LIMITS.COMPLETION_STABLE_MS;
    const throttleMs = opts.throttleMs ?? LIMITS.OBSERVER_THROTTLE_MS;
    const pageResponseTimeoutMs = opts.pageResponseTimeoutMs ?? LIMITS.PAGE_RESPONSE_TIMEOUT_MS;

    return new Promise<string>((resolve, reject) => {
      let lastText = '';
      let lastChangeAt = Date.now();
      let stopAbsentSince: number | null = null;
      let dirty = true;
      let settled = false;
      let responseStarted = false;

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
        observer.observe(observeRoot, { childList: true, subtree: true, characterData: true });
      }

      const evaluate = () => {
        if (settled) return;
        const now = Date.now();

        if (!checkPage()) {
          cleanup();
          reject(notFound());
          return;
        }
        const errorText = detectErrorBannerText(this.doc);
        if (errorText) {
          cleanup();
          reject(new GeminiAdapterError('GEMINI_RATE_LIMITED', `Gemini 返回错误：${errorText}`));
          return;
        }

        if (route && !actual && now - submittedAt < pageResponseTimeoutMs) return;
        if (route && !actual) {
          cleanup();
          reject(notFound());
          return;
        }
        if (dirty) {
          dirty = false;
          const msgs = this.getAssistantMessages();
          if (msgs.length > baselineMsgCount) {
            const latest = msgs[msgs.length - 1];
            if (latest) {
              const cleaned = extractCleanMarkdown(latest);
              if (cleaned && cleaned !== lastText) {
                lastText = cleaned;
                lastChangeAt = now;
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
              `Gemini 页面在发送后 ${Math.round(pageResponseTimeoutMs / 1000)}s 内未响应（页面未响应）`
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
        const textStableLongEnough = lastText.length > 0 && now - lastChangeAt >= stableMs;
        const actionBarPresent = this.hasEndActionBar(baselineActionCount);

        if (stopGoneLongEnough && textStableLongEnough && actionBarPresent) {
          cleanup();
          const msgs = this.getAssistantMessages();
          const latest = msgs[msgs.length - 1];
          const finish = (attachments: AttachmentPayload[]) => {
            try {
              opts.onAttachments?.(attachments);
            } catch {
              // Listener errors must not lose the text response.
            }
            if (route && (!checkPage() || !actual)) reject(notFound());
            else resolve(lastText);
          };
          if (!latest) {
            finish([]);
            return;
          }
          const responseRoot = resolveAssistantResponseRoot(latest);
          void extractAttachmentsFromResponse(responseRoot, {
            ...opts.attachmentExtraction,
            responseIndex: msgs.length - 1
          })
            .then((attachments) => finish(attachments))
            .catch((err) => {
              try {
                opts.onAttachmentError?.(
                  `附件提取失败：${err instanceof Error ? err.message : String(err)}`
                );
              } catch {
                // ignore callback failures
              }
              finish([]);
            });
        }
      };

      const ticker = setInterval(evaluate, throttleMs);
    });
  }
}
