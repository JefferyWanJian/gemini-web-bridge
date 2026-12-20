import { afterEach, expect, it, vi } from 'vitest';
import {
  createNavigationMismatchError,
  sanitizeTabUrl,
  waitForTabComplete,
  type TabWaitApis
} from '../../src/background/navigation';

function createMockTabs(initialTab: chrome.tabs.Tab | null | Promise<chrome.tabs.Tab | null>) {
  const updated = new Set<(id: number, info: chrome.tabs.TabChangeInfo, tab?: chrome.tabs.Tab) => void>();
  const removed = new Set<(id: number) => void>();
  const replaced = new Set<(addedId: number, removedId: number) => void>();

  const apis: TabWaitApis = {
    get: vi.fn(() => Promise.resolve(initialTab as chrome.tabs.Tab)),
    onUpdated: {
      addListener: vi.fn((fn) => updated.add(fn)),
      removeListener: vi.fn((fn) => updated.delete(fn))
    },
    onRemoved: {
      addListener: vi.fn((fn) => removed.add(fn)),
      removeListener: vi.fn((fn) => removed.delete(fn))
    },
    onReplaced: {
      addListener: vi.fn((fn) => replaced.add(fn)),
      removeListener: vi.fn((fn) => replaced.delete(fn))
    }
  };

  return {
    apis,
    listenerCounts: () => ({
      updated: updated.size,
      removed: removed.size,
      replaced: replaced.size
    }),
    emitUpdated: (id: number, info: chrome.tabs.TabChangeInfo, tab?: chrome.tabs.Tab) => {
      for (const fn of [...updated]) fn(id, info, tab);
    },
    emitRemoved: (id: number) => {
      for (const fn of [...removed]) fn(id);
    },
    emitReplaced: (addedId: number, removedId: number) => {
      for (const fn of [...replaced]) fn(addedId, removedId);
    }
  };
}

afterEach(() => {
  vi.useRealTimers();
});

it('does not resolve early on stale popup complete event and waits until target route matches', async () => {
  const oldId = '1111111111111111';
  const targetId = '2222222222222222';
  const mock = createMockTabs({
    id: 21,
    status: 'complete',
    url: `https://gemini.google.com/u/0/app/${oldId}`
  } as chrome.tabs.Tab);

  let resolved = false;
  const waiting = waitForTabComplete(21, { id: targetId, accountIndex: 0 }, 5_000, mock.apis).then(() => {
    resolved = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(resolved).toBe(false);

  // Premature complete still on old ID
  mock.emitUpdated(21, { status: 'complete' }, {
    id: 21,
    status: 'complete',
    url: `https://gemini.google.com/u/0/app/${oldId}`
  } as chrome.tabs.Tab);
  await Promise.resolve();
  expect(resolved).toBe(false);

  // Target URL present but still has pendingUrl
  mock.emitUpdated(21, { status: 'complete' }, {
    id: 21,
    status: 'complete',
    url: `https://gemini.google.com/u/0/app/${targetId}`,
    pendingUrl: `https://gemini.google.com/u/0/app/${targetId}`
  } as chrome.tabs.Tab);
  await Promise.resolve();
  expect(resolved).toBe(false);

  // Target URL reached via URL update while tab.status is already complete (info.status omitted)
  mock.emitUpdated(21, { url: `https://gemini.google.com/u/0/app/${targetId}` }, {
    id: 21,
    status: 'complete',
    url: `https://gemini.google.com/u/0/app/${targetId}`
  } as chrome.tabs.Tab);

  await waiting;
  expect(resolved).toBe(true);
  expect(mock.listenerCounts()).toEqual({ updated: 0, removed: 0, replaced: 0 });
});

it('handles new chat (id: null) strictly: accepts clean /u/0/app and times out on wrong account or query', async () => {
  vi.useFakeTimers();

  // Succeeds on clean /u/0/app
  const okMock = createMockTabs({
    id: 30,
    status: 'loading',
    url: 'https://gemini.google.com/u/0/app'
  } as chrome.tabs.Tab);
  const okPromise = waitForTabComplete(30, { id: null, accountIndex: 0 }, 5_000, okMock.apis);
  okMock.emitUpdated(30, { status: 'complete' }, {
    id: 30,
    status: 'complete',
    url: 'https://gemini.google.com/u/0/app'
  } as chrome.tabs.Tab);
  await okPromise;
  expect(okMock.listenerCounts()).toEqual({ updated: 0, removed: 0, replaced: 0 });

  // Wrong account /u/1/app must not resolve and must fail on timeout with sanitized diagnostics
  const wrongAccountMock = createMockTabs({
    id: 31,
    status: 'complete',
    url: 'https://gemini.google.com/u/1/app'
  } as chrome.tabs.Tab);
  const wrongAccountPromise = waitForTabComplete(31, { id: null, accountIndex: 0 }, 1_000, wrongAccountMock.apis);
  wrongAccountMock.emitUpdated(31, { status: 'complete' }, {
    id: 31,
    status: 'complete',
    url: 'https://gemini.google.com/u/1/app'
  } as chrome.tabs.Tab);
  const wrongAccountErr = wrongAccountPromise.catch((e) => e);
  await vi.advanceTimersByTimeAsync(1_000);
  const err1 = await wrongAccountErr;
  expect(err1.message).toContain('Gemini navigation did not reach the requested conversation');
  expect(err1.code).toBe('CONVERSATION_NAVIGATION_FAILED');
  expect(err1.diagnostics).toMatchObject({
    expectedId: null,
    expectedAccountIndex: 0,
    actualOrigin: 'https://gemini.google.com',
    actualPath: '/u/1/app',
    hasQuery: false,
    hasHash: false,
    hasPendingUrl: false,
    tabStatus: 'complete'
  });
  expect(wrongAccountMock.listenerCounts()).toEqual({ updated: 0, removed: 0, replaced: 0 });

  // Query & hash secrets must reject and be redacted from both message and diagnostics
  const queryMock = createMockTabs({
    id: 32,
    status: 'complete',
    url: 'https://gemini.google.com/u/0/app?token=SECRET_TEST_VALUE#frag_secret'
  } as chrome.tabs.Tab);
  const queryPromise = waitForTabComplete(32, { id: null, accountIndex: 0 }, 1_000, queryMock.apis);
  const queryErr = queryPromise.catch((e) => e);
  await vi.advanceTimersByTimeAsync(1_000);
  const err2 = await queryErr;
  expect(err2.message).toContain('Gemini navigation did not reach the requested conversation');
  expect(err2.message).not.toContain('SECRET_TEST_VALUE');
  expect(err2.message).not.toContain('frag_secret');
  const serialized = JSON.stringify(err2.diagnostics);
  expect(serialized).not.toContain('SECRET_TEST_VALUE');
  expect(serialized).not.toContain('frag_secret');
  expect(err2.diagnostics).toMatchObject({
    expectedId: null,
    expectedAccountIndex: 0,
    actualOrigin: 'https://gemini.google.com',
    actualPath: '/u/0/app',
    hasQuery: true,
    hasHash: true,
    hasPendingUrl: false,
    tabStatus: 'complete'
  });
  expect(queryMock.listenerCounts()).toEqual({ updated: 0, removed: 0, replaced: 0 });
});

it('rejects cleanly and removes all listeners when tab is removed or replaced', async () => {
  const removedMock = createMockTabs({
    id: 40,
    status: 'loading',
    url: 'https://gemini.google.com/u/0/app'
  } as chrome.tabs.Tab);
  const removedPromise = waitForTabComplete(40, { id: 'aaaaaaaaaaaaaaaa', accountIndex: 0 }, 5_000, removedMock.apis);
  removedMock.emitRemoved(40);
  await expect(removedPromise).rejects.toMatchObject({ code: 'GEMINI_TAB_CLOSED' });
  expect(removedMock.listenerCounts()).toEqual({ updated: 0, removed: 0, replaced: 0 });

  const replacedMock = createMockTabs({
    id: 41,
    status: 'loading',
    url: 'https://gemini.google.com/u/0/app'
  } as chrome.tabs.Tab);
  const replacedPromise = waitForTabComplete(41, { id: 'bbbbbbbbbbbbbbbb', accountIndex: 0 }, 5_000, replacedMock.apis);
  replacedMock.emitReplaced(99, 41);
  await expect(replacedPromise).rejects.toMatchObject({ code: 'TAB_NAVIGATED' });
  expect(replacedMock.listenerCounts()).toEqual({ updated: 0, removed: 0, replaced: 0 });
});

it('ignores stale initial tabs.get snapshot once a newer onUpdated event has arrived', async () => {
  const targetId = 'cccccccccccccccc';
  let resolveInitialGet!: (tab: chrome.tabs.Tab) => void;
  const initialGetPromise = new Promise<chrome.tabs.Tab>((resolve) => {
    resolveInitialGet = resolve;
  });
  const mock = createMockTabs(initialGetPromise);

  let resolved = false;
  const waiting = waitForTabComplete(50, { id: targetId, accountIndex: 0 }, 5_000, mock.apis).then(() => {
    resolved = true;
  });

  // Newer event says tab is still loading
  mock.emitUpdated(50, { status: 'loading' }, {
    id: 50,
    status: 'loading',
    url: `https://gemini.google.com/u/0/app/${targetId}`
  } as chrome.tabs.Tab);

  // Stale initial get resolves with an old complete snapshot
  resolveInitialGet({
    id: 50,
    status: 'complete',
    url: `https://gemini.google.com/u/0/app/${targetId}`
  } as chrome.tabs.Tab);
  await Promise.resolve();
  await Promise.resolve();
  expect(resolved).toBe(false);

  // Real complete arrives
  mock.emitUpdated(50, { status: 'complete' }, {
    id: 50,
    status: 'complete',
    url: `https://gemini.google.com/u/0/app/${targetId}`
  } as chrome.tabs.Tab);
  await waiting;
  expect(resolved).toBe(true);
  expect(mock.listenerCounts()).toEqual({ updated: 0, removed: 0, replaced: 0 });
});

it('sanitizes non-http schemes, userinfo, query values, and hash fragments in diagnostics', () => {
  expect(sanitizeTabUrl('https://user:pass@gemini.google.com/u/0/app?token=SECRET_TEST_VALUE#frag_secret')).toEqual({
    actualOrigin: 'https://gemini.google.com',
    actualPath: '/u/0/app',
    hasQuery: true,
    hasHash: true
  });
  expect(sanitizeTabUrl('data:text/html,SECRET_PAYLOAD')).toEqual({
    actualOrigin: 'data:',
    actualPath: null,
    hasQuery: false,
    hasHash: false
  });
  const err = createNavigationMismatchError(
    { id: '0123456789abcdef', accountIndex: 0 },
    {
      id: 1,
      status: 'complete',
      url: 'https://gemini.google.com/u/0/app/0123456789abcdef?token=SECRET_TEST_VALUE#frag_secret',
      pendingUrl: 'https://gemini.google.com/u/0/app?next=OTHER_SECRET'
    } as chrome.tabs.Tab
  );
  expect(err.message).not.toContain('SECRET_TEST_VALUE');
  expect(err.message).not.toContain('frag_secret');
  expect(err.message).not.toContain('OTHER_SECRET');
  expect(err.diagnostics).toMatchObject({
    stage: 'post_ready_check',
    expectedId: '0123456789abcdef',
    expectedAccountIndex: 0,
    actualOrigin: 'https://gemini.google.com',
    actualPath: '/u/0/app/0123456789abcdef',
    hasQuery: true,
    hasHash: true,
    hasPendingUrl: true,
    tabStatus: 'complete'
  });
});
