import { GEMINI_SELECTORS, queryStrict } from '../../shared/selectors';
import { GeminiAuthState } from '../../shared/types';

const BLOCKED_RE = /(?:captcha|recaptcha|unusual traffic|verify you are human|人机验证|异常流量)/i;
const RATE_LIMIT_RE = /(?:rate limit|too many requests|something went wrong|try again later|请求过于频繁|出错了|达到上限)/i;

export function detectErrorBannerText(doc: Document): string | null {
  const hit = queryStrict(doc, GEMINI_SELECTORS.errorBanner, { requireVisible: true });
  if (!hit) {
    return null;
  }
  const text = (hit.element.textContent ?? '').trim();
  if (!text) {
    return null;
  }
  if (RATE_LIMIT_RE.test(text) || BLOCKED_RE.test(text)) {
    return text;
  }
  return null;
}

export function detectAuthAndErrorState(doc: Document, url: string): GeminiAuthState {
  if (/accounts\.google\.com/i.test(url)) {
    return 'UNAUTHENTICATED';
  }

  const bodyText = (doc.body?.textContent ?? '').slice(0, 4000);
  if (BLOCKED_RE.test(bodyText)) {
    return 'BLOCKED';
  }

  const signInBtn = doc.querySelector('a[href*="accounts.google.com"], button[aria-label*="Sign in"], button[aria-label*="登录"]');
  const inputHit = queryStrict(doc, GEMINI_SELECTORS.input, { requireVisible: true });
  if (inputHit) {
    return 'READY';
  }

  if (signInBtn) {
    return 'UNAUTHENTICATED';
  }

  const spinner = doc.querySelector('[role="progressbar"], .loading-skeleton, mat-progress-spinner');
  if (spinner) {
    return 'LOADING';
  }

  return 'UNKNOWN';
}

/**
 * Clones the response DOM node and strips Thinking blocks, duplicate KaTeX
 * visual layers, and code-block toolbar buttons so extracted Markdown is clean.
 */
export function extractCleanMarkdown(messageEl: HTMLElement): string {
  const clone = messageEl.cloneNode(true) as HTMLElement;

  // 1. Strip Gemini Thinking / Chain-of-Thought collapsible blocks
  const thoughtSelectors = [
    '[data-thought]',
    '.thought-process',
    'model-thoughts',
    '.thinking-container'
  ];
  for (const sel of thoughtSelectors) {
    clone.querySelectorAll(sel).forEach((n) => n.remove());
  }

  // 2. Clean KaTeX / MathJax duplicate visual layers and keep TeX annotation
  clone.querySelectorAll('.katex').forEach((katexEl) => {
    const tex = katexEl.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
    katexEl.querySelectorAll('.katex-html').forEach((n) => n.remove());
    if (tex) {
      const replacement = clone.ownerDocument.createTextNode(`$${tex}$`);
      katexEl.replaceWith(replacement);
    }
  });

  // 3. Clean fenced code blocks & strip Copy code buttons
  clone.querySelectorAll('pre').forEach((preEl) => {
    const langSpan = preEl.querySelector('.code-header span, .code-block-decoration span');
    const lang = (langSpan?.textContent ?? '').trim();
    preEl.querySelectorAll('button, .code-header, .code-block-decoration').forEach((n) => n.remove());
    const codeText = (preEl.querySelector('code')?.textContent ?? preEl.textContent ?? '').trimEnd();
    const fenced = clone.ownerDocument.createTextNode(`\n\`\`\`${lang}\n${codeText}\n\`\`\`\n`);
    preEl.replaceWith(fenced);
  });

  // 4. Strip remaining buttons / toolbars / hidden nodes
  clone.querySelectorAll('button, [role="toolbar"], [aria-hidden="true"]').forEach((n) => n.remove());

  const raw = (clone.textContent ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return raw;
}
