import { GeminiRoute, pageId } from '../shared/conversation';
import { GeminiWindowMode, LIMITS } from '../shared/types';

export interface TabManagerApis {
  tabs: Pick<typeof chrome.tabs, 'query' | 'create' | 'update'>;
  windows: Pick<typeof chrome.windows, 'get' | 'create'> & Partial<Pick<typeof chrome.windows, 'update'>>;
}

export interface EnsureGeminiTabOptions {
  route?: GeminiRoute;
  accountIndex?: number | null;
  newChat?: boolean;
  focusPopup?: boolean;
  preferPopup?: boolean;
}

export interface EnsureGeminiTabResult {
  tabId: number;
  mode: GeminiWindowMode;
  url: string;
}

const THINKING_MODEL_RE = /(?:thinking|deep|pro|思考|推理|reasoning)/i;

export function resolveTimeoutMs(modelLabel: string | null | undefined): number {
  if (modelLabel && THINKING_MODEL_RE.test(modelLabel)) {
    return LIMITS.THINKING_TIMEOUT_MS;
  }
  return LIMITS.STANDARD_TIMEOUT_MS;
}

export function extractAccountIndexFromUrl(url: string): number | null {
  const match = /\/u\/(\d+)(?:\/|$)/.exec(url);
  if (!match || !match[1]) {
    return null;
  }
  const parsed = Number.parseInt(match[1], 10);
  return Number.isNaN(parsed) ? null : parsed;
}

export function buildGeminiUrl(accountIndex?: number | null): string {
  if (typeof accountIndex === 'number' && Number.isInteger(accountIndex) && accountIndex >= 0) {
    return `https://gemini.google.com/u/${accountIndex}/app`;
  }
  return 'https://gemini.google.com/app';
}

export function isGeminiChatUrl(url: string, blankOnly = false): boolean {
  try {
    const { origin, pathname } = new URL(url);
    if (origin !== 'https://gemini.google.com') return false;
    return blankOnly
      ? /^\/(?:u\/\d+\/)?app\/?$/.test(pathname)
      : /^\/(?:u\/\d+\/)?app(?:\/[^/]+)?\/?$/.test(pathname);
  } catch {
    return false;
  }
}

export async function ensureGeminiTab(
  apis: TabManagerApis,
  opts: EnsureGeminiTabOptions = {}
): Promise<EnsureGeminiTabResult> {
  const { accountIndex = null, preferPopup = true } = opts;

  const existingTabs = await apis.tabs.query({ url: 'https://gemini.google.com/*' });
  const candidates = existingTabs.filter((tab): tab is chrome.tabs.Tab & { id: number } => {
    if (typeof tab.id !== 'number' || !isGeminiChatUrl(tab.url ?? '', opts.newChat)) {
      return false;
    }
    if (opts.route) {
      // Fresh sessions always start in a dedicated document, never a user's draft.
      return !!opts.route.id && !tab.pendingUrl && pageId(tab.url ?? '', opts.route.accountIndex) === opts.route.id;
    }
    if (accountIndex === null) {
      return true;
    }
    const tabIdx = extractAccountIndexFromUrl(tab.url ?? '');
    return tabIdx === accountIndex || (accountIndex === 0 && tabIdx === null);
  });

  const focusExistingTab = async (tab: chrome.tabs.Tab & { id: number }): Promise<void> => {
    await apis.tabs.update(tab.id, { autoDiscardable: false }).catch(() => undefined);
    if (!opts.focusPopup) return;
    try {
      await apis.tabs.update(tab.id, { active: true });
    } catch {
      // Ignore tab activation failure if the window was closed concurrently
    }
    if (tab.windowId !== undefined && typeof apis.windows?.update === 'function') {
      try {
        await apis.windows.update(tab.windowId, { focused: true, state: 'normal' });
      } catch {
        // Ignore window focus failure if the window was closed or rejects state transitions
      }
    }
  };

  // Priority 1: Already visible (active tab in a non-minimized window / PWA)
  for (const tab of candidates) {
    try {
      const win = await apis.windows.get(tab.windowId);
      if (tab.active && win.state !== 'minimized') {
        await focusExistingTab(tab);
        return {
          tabId: tab.id,
          mode: win.type === 'popup' || win.type === 'app' ? 'popup' : 'visible',
          url: tab.url ?? buildGeminiUrl(accountIndex)
        };
      }
    } catch {
      // Window lookup failed; continue checking remaining tabs
    }
  }

  // Priority 2: Reuse existing background Gemini tab (mark autoDiscardable: false)
  const fallbackExisting = candidates[0];
  if (fallbackExisting) {
    await focusExistingTab(fallbackExisting);
    return {
      tabId: fallbackExisting.id,
      mode: 'background',
      url: fallbackExisting.url ?? buildGeminiUrl(accountIndex)
    };
  }

  // Priority 3: Create a popup window to stay visible & unthrottled, or fallback to background tab
  const targetUrl = buildGeminiUrl(opts.route?.accountIndex ?? accountIndex) +
    (opts.route?.id ? '/' + opts.route.id : '');
  if (preferPopup && opts.route?.id && typeof apis.windows?.get === 'function') {
    for (const tab of existingTabs) {
      if (typeof tab.id !== 'number' || tab.pendingUrl || !isGeminiChatUrl(tab.url ?? '')) {
        continue;
      }
      const targetAccount = opts.route.accountIndex ?? accountIndex ?? 0;
      const tabIdx = extractAccountIndexFromUrl(tab.url ?? '');
      if (tabIdx !== targetAccount && !(targetAccount === 0 && tabIdx === null)) {
        continue;
      }
      try {
        const win = await apis.windows.get(tab.windowId);
        if (win.type !== 'popup') continue;
        await apis.tabs.update(tab.id, { autoDiscardable: false }).catch(() => undefined);
        await apis.tabs.update(tab.id, { url: targetUrl, active: true });
        if (tab.windowId !== undefined && typeof apis.windows?.update === 'function') {
          try {
            await apis.windows.update(tab.windowId, { focused: true, state: 'normal' });
          } catch {
            // Ignore window focus failure if the window rejects state transitions
          }
        }
        return { tabId: tab.id, mode: 'popup', url: targetUrl };
      } catch {
        // Window lookup or navigation failed; try next candidate or create a new popup
      }
    }
  }
  if (preferPopup) {
    try {
      const createdWin = await apis.windows.create({
        url: targetUrl,
        type: 'popup',
        focused: opts.focusPopup ?? false,
        width: 520,
        height: 760
      });
      const tabId = createdWin?.tabs?.[0]?.id;
      if (typeof tabId === 'number') {
        await apis.tabs.update(tabId, { autoDiscardable: false }).catch(() => undefined);
        return { tabId, mode: 'popup', url: targetUrl };
      }
    } catch {
      // Fall through to background tab creation
    }
  }

  const createdTab = await apis.tabs.create({ url: targetUrl, active: false });
  if (typeof createdTab.id !== 'number') {
    throw new Error('Failed to create Gemini tab');
  }
  await apis.tabs.update(createdTab.id, { autoDiscardable: false }).catch(() => undefined);
  return { tabId: createdTab.id, mode: 'background', url: targetUrl };
}
