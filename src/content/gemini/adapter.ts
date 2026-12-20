import { GEMINI_SELECTORS, queryAllStrict, queryStrict } from '../../shared/selectors';
import { BridgeErrorCode, LIMITS } from '../../shared/types';
import { AttachmentPayload } from '../../shared/attachments';
import {
  AttachmentExtractionOptions,
  extractAttachmentsFromResponse,
  resolveAssistantResponseRoot
} from './attachments';
import { detectAuthAndErrorState, detectErrorBannerText, extractCleanMarkdown } from './extractor';
import { injectTextAndVerify, randomDelayMs, reliableClick } from './human-sim';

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
  onModelDetected?: (modelLabel: string) => void;
  onDelta: (cleanMarkdown: string) => void;
  onAttachments?: (attachments: AttachmentPayload[]) => void;
  onAttachmentError?: (message: string) => void;
  attachmentExtraction?: AttachmentExtractionOptions;
  attachmentTimeoutMs?: number;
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

  private getResponseMediaSignature(messageEl: HTMLElement): string {
    const parts: string[] = [];
    const root = resolveAssistantResponseRoot(messageEl);
    root.querySelectorAll('img[src]').forEach((img) => {
      parts.push(`img:${img.getAttribute('src') ?? ''}`);
    });
    root
      .querySelectorAll(
        'generated-image, canvas-panel, canvas-document, canvas-output, generated-canvas, canvas-editor, [data-canvas-content], a[download]'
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

    if (opts.newChat) {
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
    reliableClick(sendBtn);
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
        observer.observe(observeRoot, { childList: true, subtree: true, characterData: true });
      }

      const evaluate = () => {
        if (settled) return;
        const now = Date.now();

        const errorText = detectErrorBannerText(this.doc);
        if (errorText) {
          cleanup();
          reject(new GeminiAdapterError('GEMINI_RATE_LIMITED', `Gemini 返回错误：${errorText}`));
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
          cleanup();
          const msgs = this.getAssistantMessages();
          const latest = msgs[msgs.length - 1];
          let attachmentSettled = false;
          const finish = (attachments: AttachmentPayload[]) => {
            try {
              opts.onAttachments?.(attachments);
            } catch {
              // Listener errors must not lose the text response.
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
          const attachmentTimer = setTimeout(() => {
            if (attachmentSettled) return;
            attachmentSettled = true;
            reportAttachmentError(`附件提取超时（${attachmentTimeoutMs}ms），已保留文本回复`);
            finish([]);
          }, attachmentTimeoutMs);
          void extractAttachmentsFromResponse(responseRoot, {
            ...opts.attachmentExtraction,
            responseIndex: msgs.length - 1
          })
            .then((attachments) => {
              if (attachmentSettled) return;
              attachmentSettled = true;
              clearTimeout(attachmentTimer);
              finish(attachments);
            })
            .catch((err) => {
              if (attachmentSettled) return;
              attachmentSettled = true;
              clearTimeout(attachmentTimer);
              reportAttachmentError(
                `附件提取失败：${err instanceof Error ? err.message : String(err)}`
              );
              finish([]);
            });
        }
      };

      const ticker = setInterval(evaluate, throttleMs);
    });
  }
}
