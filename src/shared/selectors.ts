export type SelectorLevel = 'L1' | 'L2';

export interface SelectorPair {
  readonly l1: readonly string[];
  readonly l2: readonly string[];
}

export interface SelectorHit<T extends Element = HTMLElement> {
  element: T;
  level: SelectorLevel;
  selector: string;
}

export interface SelectorAllHit<T extends Element = HTMLElement> {
  elements: T[];
  level: SelectorLevel;
  selector: string;
}

export interface PlatformSelectors {
  input: SelectorPair;
  sendButton: SelectorPair;
  stopButton: SelectorPair;
  assistantMessages: SelectorPair;
  messageActions: SelectorPair;
  modelBadge: SelectorPair;
  newChatButton: SelectorPair;
  errorBanner: SelectorPair;
}

export interface HealthCheckEntry {
  key: keyof PlatformSelectors;
  ok: boolean;
  level: SelectorLevel | null;
  selector: string | null;
  count: number;
}

export interface HealthReport {
  platform: 'chatgpt' | 'gemini';
  timestamp: string;
  degraded: boolean;
  criticalMissing: string[];
  entries: HealthCheckEntry[];
}

export const CHATGPT_SELECTORS: PlatformSelectors = {
  input: {
    l1: ['#prompt-textarea', 'div[contenteditable="true"][id="prompt-textarea"]'],
    l2: ['form div[contenteditable="true"][role="textbox"]', 'form textarea[data-id]']
  },
  sendButton: {
    l1: ['button[data-testid="send-button"]', 'button[aria-label*="Send prompt"]'],
    l2: ['form button[type="submit"]']
  },
  stopButton: {
    l1: ['button[data-testid="stop-button"]', 'button[aria-label*="Stop streaming"]'],
    l2: ['form button[aria-label*="Stop"]']
  },
  assistantMessages: {
    l1: ['[data-message-author-role="assistant"]'],
    l2: ['article[data-testid^="conversation-turn-"] .markdown']
  },
  messageActions: {
    l1: ['button[data-testid="copy-turn-action-button"]'],
    l2: ['article[data-testid^="conversation-turn-"] [role="group"]']
  },
  modelBadge: {
    l1: ['button[data-testid="model-switcher-dropdown-button"]'],
    l2: ['header button[aria-haspopup="menu"]']
  },
  newChatButton: {
    l1: ['a[data-testid="create-new-chat-button"]', 'button[aria-label*="New chat"]'],
    l2: ['nav a[href="/"]']
  },
  errorBanner: {
    l1: ['[data-testid="error-banner"]', '[role="alert"]'],
    l2: ['.text-token-text-error']
  }
};

export const GEMINI_SELECTORS: PlatformSelectors = {
  input: {
    l1: ['rich-textarea div.ql-editor[contenteditable="true"]', 'div[role="textbox"][aria-label*="Gemini"]'],
    l2: ['main div[contenteditable="true"][role="textbox"]', 'main textarea']
  },
  sendButton: {
    l1: [
      'button.send-button',
      'button[aria-label*="Send message"]',
      'button[aria-label*="发送"]'
    ],
    l2: ['main button[type="submit"]', 'input-area-v2 button[aria-label]']
  },
  stopButton: {
    l1: [
      'button[aria-label*="Stop response"]',
      'button[aria-label*="停止回答"]',
      'button.stop-button'
    ],
    l2: ['input-area-v2 button[aria-label*="Stop"]']
  },
  assistantMessages: {
    l1: ['model-response message-content', 'model-response .markdown'],
    l2: ['main [data-response-id]', 'infinite-scroller model-response']
  },
  messageActions: {
    l1: [
      'model-response message-actions',
      'model-response button[aria-label*="Copy"]',
      'model-response button[aria-label*="复制"]'
    ],
    l2: [
      'model-response [role="toolbar"]',
      'button[aria-label="答得好"], button[aria-label="Good response"]',
      'button[aria-label="复制"], button[aria-label="Copy response"]'
    ]
  },
  modelBadge: {
    l1: ['bard-mode-switcher button', 'button[data-test-id="bard-mode-menu-button"]'],
    l2: ['header button[aria-haspopup="menu"]']
  },
  newChatButton: {
    l1: [
      'button[aria-label*="New chat"]',
      'button[aria-label*="发起新对话"]',
      'a[href="/app"]'
    ],
    l2: ['side-nav-action-button button']
  },
  errorBanner: {
    l1: [
      '[role="alert"]',
      '.error-message-container',
      'snack-bar-container'
    ],
    l2: ['model-response .error-state']
  }
};

export function isElementVisible(el: Element): boolean {
  if (!(el instanceof HTMLElement)) {
    return true;
  }
  if (el.hidden) {
    return false;
  }
  if (el.getAttribute('aria-hidden') === 'true') {
    return false;
  }
  const style = el.ownerDocument?.defaultView?.getComputedStyle?.(el);
  if (style) {
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
  }
  // Inline style check for jsdom when computed style does not inherit display:none from ancestors
  let cursor: HTMLElement | null = el;
  while (cursor) {
    if (cursor.hidden || cursor.style?.display === 'none' || cursor.style?.visibility === 'hidden') {
      return false;
    }
    cursor = cursor.parentElement;
  }
  return true;
}

export function queryStrict<T extends Element = HTMLElement>(
  root: ParentNode,
  def: SelectorPair,
  opts: { requireVisible?: boolean; requireUnique?: boolean } = {}
): SelectorHit<T> | null {
  const { requireVisible = true, requireUnique = false } = opts;

  const tryTier = (selectors: readonly string[], level: SelectorLevel): SelectorHit<T> | null => {
    for (const selector of selectors) {
      let matched: T[];
      try {
        matched = Array.from(root.querySelectorAll<T>(selector));
      } catch {
        continue;
      }
      const filtered = requireVisible ? matched.filter(isElementVisible) : matched;
      if (filtered.length === 0) {
        continue;
      }
      if (requireUnique && filtered.length > 1) {
        // Fail-fast on ambiguous match to avoid silently operating on the wrong element
        return null;
      }
      const first = filtered[0];
      if (first) {
        return { element: first, level, selector };
      }
    }
    return null;
  };

  return tryTier(def.l1, 'L1') ?? tryTier(def.l2, 'L2');
}

export function queryAllStrict<T extends Element = HTMLElement>(
  root: ParentNode,
  def: SelectorPair,
  opts: { requireVisible?: boolean } = {}
): SelectorAllHit<T> | null {
  const { requireVisible = true } = opts;

  const tryTier = (
    selectors: readonly string[],
    level: SelectorLevel
  ): SelectorAllHit<T> | null => {
    for (const selector of selectors) {
      let matched: T[];
      try {
        matched = Array.from(root.querySelectorAll<T>(selector));
      } catch {
        continue;
      }
      const filtered = requireVisible ? matched.filter(isElementVisible) : matched;
      if (filtered.length > 0) {
        return { elements: filtered, level, selector };
      }
    }
    return null;
  };

  return tryTier(def.l1, 'L1') ?? tryTier(def.l2, 'L2');
}

const CRITICAL_KEYS: ReadonlyArray<keyof PlatformSelectors> = ['input', 'sendButton'];

export function runDomHealthCheck(
  platform: 'chatgpt' | 'gemini',
  root: ParentNode
): HealthReport {
  const map = platform === 'chatgpt' ? CHATGPT_SELECTORS : GEMINI_SELECTORS;
  const entries: HealthCheckEntry[] = [];
  const criticalMissing: string[] = [];
  let degraded = false;

  (Object.keys(map) as Array<keyof PlatformSelectors>).forEach((key) => {
    const hit = queryAllStrict(root, map[key], { requireVisible: true });
    if (hit) {
      if (hit.level === 'L2') {
        degraded = true;
      }
      entries.push({
        key,
        ok: true,
        level: hit.level,
        selector: hit.selector,
        count: hit.elements.length
      });
    } else {
      if (CRITICAL_KEYS.includes(key)) {
        criticalMissing.push(key);
      }
      entries.push({
        key,
        ok: false,
        level: null,
        selector: null,
        count: 0
      });
    }
  });

  return {
    platform,
    timestamp: new Date().toISOString(),
    degraded,
    criticalMissing,
    entries
  };
}
