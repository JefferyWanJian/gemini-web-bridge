import { pageId, type GeminiRoute } from '../shared/conversation';

export interface TabWaitApis {
  get: typeof chrome.tabs.get;
  onUpdated: Pick<typeof chrome.tabs.onUpdated, 'addListener' | 'removeListener'>;
  onRemoved?: Pick<typeof chrome.tabs.onRemoved, 'addListener' | 'removeListener'>;
  onReplaced?: Pick<typeof chrome.tabs.onReplaced, 'addListener' | 'removeListener'>;
}

export interface NavigationDiagnostics {
  stage: 'wait_complete_timeout' | 'tab_removed' | 'tab_replaced' | 'post_ready_check';
  expectedId: string | null;
  expectedAccountIndex: number;
  actualOrigin: string | null;
  actualPath: string | null;
  hasQuery: boolean;
  hasHash: boolean;
  hasPendingUrl: boolean;
  tabStatus: string | null;
}

export type NavigationError = Error & {
  code: 'CONVERSATION_NAVIGATION_FAILED' | 'PAGE_UNRESPONSIVE' | 'GEMINI_TAB_CLOSED' | 'TAB_NAVIGATED';
  diagnostics: NavigationDiagnostics;
};

export function sanitizeTabUrl(url: string | undefined | null): {
  actualOrigin: string | null;
  actualPath: string | null;
  hasQuery: boolean;
  hasHash: boolean;
} {
  if (typeof url !== 'string' || !url) {
    return { actualOrigin: null, actualPath: null, hasQuery: false, hasHash: false };
  }
  const hashIdx = url.indexOf('#');
  const beforeHash = hashIdx === -1 ? url : url.slice(0, hashIdx);
  try {
    const parsed = new URL(url);
    const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    return {
      actualOrigin: isHttp ? parsed.origin : parsed.protocol,
      actualPath: isHttp ? parsed.pathname || null : null,
      hasQuery: parsed.search.length > 0 || beforeHash.includes('?'),
      hasHash: parsed.hash.length > 0 || hashIdx !== -1
    };
  } catch {
    return {
      actualOrigin: null,
      actualPath: null,
      hasQuery: beforeHash.includes('?'),
      hasHash: hashIdx !== -1
    };
  }
}

export function buildNavigationDiagnostics(
  expectedRoute: GeminiRoute,
  tab: chrome.tabs.Tab | null | undefined,
  stage: NavigationDiagnostics['stage']
): NavigationDiagnostics {
  return {
    stage,
    expectedId: expectedRoute.id,
    expectedAccountIndex: expectedRoute.accountIndex,
    ...sanitizeTabUrl(tab?.url),
    hasPendingUrl: Boolean(tab?.pendingUrl),
    tabStatus: typeof tab?.status === 'string' ? tab.status : null
  };
}

function createNavigationError(
  message: string,
  code: NavigationError['code'],
  expectedRoute: GeminiRoute,
  tab: chrome.tabs.Tab | null | undefined,
  stage: NavigationDiagnostics['stage']
): NavigationError {
  const diagnostics = buildNavigationDiagnostics(expectedRoute, tab, stage);
  return Object.assign(new Error(`${message} (${JSON.stringify(diagnostics)})`), {
    code,
    diagnostics
  });
}

export function createNavigationMismatchError(
  expectedRoute: GeminiRoute,
  tab: chrome.tabs.Tab | null | undefined,
  stage: NavigationDiagnostics['stage'] = 'post_ready_check'
): NavigationError {
  return createNavigationError(
    'Gemini navigation did not reach the requested conversation',
    'CONVERSATION_NAVIGATION_FAILED',
    expectedRoute,
    tab,
    stage
  );
}

export function isTabRouteReady(
  tab: chrome.tabs.Tab | null | undefined,
  expectedRoute?: GeminiRoute
): boolean {
  if (!tab || tab.status !== 'complete' || tab.pendingUrl) {
    return false;
  }
  return !expectedRoute || pageId(tab.url ?? '', expectedRoute.accountIndex) === expectedRoute.id;
}

export async function waitForTabComplete(
  tabId: number,
  expectedRoute?: GeminiRoute,
  timeoutMs = 15_000,
  tabs: TabWaitApis = chrome.tabs
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let sawUpdate = false;
    let lastTab: chrome.tabs.Tab | null = null;

    const cleanup = () => {
      clearTimeout(timer);
      tabs.onUpdated.removeListener(onUpdated);
      tabs.onRemoved?.removeListener(onRemoved);
      tabs.onReplaced?.removeListener(onReplaced);
    };

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };

    const timer = setTimeout(() => {
      if (expectedRoute) {
        const mismatch = Boolean(
          lastTab &&
            lastTab.status === 'complete' &&
            !lastTab.pendingUrl &&
            pageId(lastTab.url ?? '', expectedRoute.accountIndex) !== expectedRoute.id
        );
        const err = mismatch
          ? createNavigationMismatchError(expectedRoute, lastTab, 'wait_complete_timeout')
          : createNavigationError(
              'Gemini 标签页加载超时（页面未响应）',
              'PAGE_UNRESPONSIVE',
              expectedRoute,
              lastTab,
              'wait_complete_timeout'
            );
        finish(() => reject(err));
        return;
      }
      finish(() =>
        reject(
          Object.assign(new Error('Gemini 标签页加载超时（页面未响应）'), {
            code: 'PAGE_UNRESPONSIVE'
          })
        )
      );
    }, timeoutMs);

    const onUpdated = (
      updatedId: number,
      info: chrome.tabs.TabChangeInfo,
      tab?: chrome.tabs.Tab
    ) => {
      if (updatedId !== tabId) return;
      if (tab) {
        sawUpdate = true;
        lastTab = tab;
      }
      if (expectedRoute) {
        if (isTabRouteReady(tab, expectedRoute)) {
          finish(() => resolve());
        }
        return;
      }
      if (info.status === 'complete' && !tab?.pendingUrl) {
        finish(() => resolve());
      }
    };

    const onRemoved = (removedTabId: number) => {
      if (removedTabId !== tabId) return;
      const err = expectedRoute
        ? createNavigationError(
            'Gemini 标签页在导航完成前已关闭',
            'GEMINI_TAB_CLOSED',
            expectedRoute,
            lastTab,
            'tab_removed'
          )
        : Object.assign(new Error('Gemini 标签页已关闭'), { code: 'GEMINI_TAB_CLOSED' });
      finish(() => reject(err));
    };

    const onReplaced = (_addedTabId: number, removedTabId: number) => {
      if (removedTabId !== tabId) return;
      const err = expectedRoute
        ? createNavigationError(
            'Gemini 标签页在导航完成前已被替换',
            'TAB_NAVIGATED',
            expectedRoute,
            lastTab,
            'tab_replaced'
          )
        : Object.assign(new Error('Gemini 标签页已被替换'), { code: 'TAB_NAVIGATED' });
      finish(() => reject(err));
    };

    tabs.onUpdated.addListener(onUpdated);
    tabs.onRemoved?.addListener(onRemoved);
    tabs.onReplaced?.addListener(onReplaced);

    try {
      Promise.resolve(tabs.get(tabId))
        .then((current) => {
          if (settled || sawUpdate) return;
          if (current) {
            lastTab = current;
            if (isTabRouteReady(current, expectedRoute)) {
              finish(() => resolve());
            }
          }
        })
        .catch(() => {
          // Ignore transient tabs.get failures; onRemoved/onReplaced/timeout will settle.
        });
    } catch {
      // Ignore synchronous tabs.get failures; onRemoved/onReplaced/timeout will settle.
    }
  });
}
