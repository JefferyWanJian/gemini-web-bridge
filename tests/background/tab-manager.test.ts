import { expect, it, vi } from 'vitest';
import { ensureGeminiTab, isGeminiChatUrl, type TabManagerApis } from '../../src/background/tab-manager';

it('excludes shares, unrelated pages and existing conversations for new chat', async () => {
  const urls = ['/share/id', '/library', '/app/old', '/u/2/app', '/app?hl=zh'];
  const apis = {
    tabs: {
      query: async () => urls.map((path, id) => ({
        id, url: 'https://gemini.google.com' + path, active: true, windowId: 1
      })),
      update: vi.fn(async () => ({}))
    },
    windows: { get: async () => ({ state: 'normal' }) }
  } as unknown as TabManagerApis;
  expect((await ensureGeminiTab(apis, { newChat: true, accountIndex: 0 })).tabId).toBe(4);
  expect((await ensureGeminiTab(apis, { newChat: true, accountIndex: 2 })).tabId).toBe(3);
  expect((await ensureGeminiTab(apis, { newChat: false })).tabId).toBe(2);
  expect(isGeminiChatUrl('https://other.example/app')).toBe(false);
});

it('creates a focused popup only when requested and leaves the old chat alone', async () => {
  const create = vi.fn(async () => ({ tabs: [{ id: 8 }] }));
  const apis = {
    tabs: {
      query: async () => [{ id: 1, url: 'https://gemini.google.com/app/history', active: true }],
      update: vi.fn(async () => ({}))
    },
    windows: { create }
  } as unknown as TabManagerApis;
  for (const focusPopup of [false, true]) {
    expect((await ensureGeminiTab(apis, { newChat: true, focusPopup })).tabId).toBe(8);
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({
      url: 'https://gemini.google.com/app', focused: focusPopup
    }));
  }
});

it('opens only the requested URL if the matching ID is in a different account', async () => {
  const id = '0123456789abcdef';
  const create = vi.fn(async () => ({ tabs: [{ id: 7 }] }));
  const apis = {
    tabs: {
      query: async () => [{ id: 3, url: 'https://gemini.google.com/app/' + id }],
      update: vi.fn(async () => ({}))
    }, windows: { create }
  } as unknown as TabManagerApis;
  await ensureGeminiTab(apis, { route: { id, accountIndex: 2 } });
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://gemini.google.com/u/2/app/' + id }));
});

it('activates and unminimizes an existing fixed-route tab when focusPopup is true', async () => {
  const id = '0123456789abcdef';
  const tabsUpdate = vi.fn(async () => ({}));
  const windowsUpdate = vi.fn(async () => ({}));
  const apis = {
    tabs: {
      query: async () => [{
        id: 12,
        windowId: 34,
        url: 'https://gemini.google.com/app/' + id,
        active: false
      }],
      update: tabsUpdate
    },
    windows: {
      get: async () => ({ state: 'minimized', type: 'popup' }),
      update: windowsUpdate,
      create: vi.fn()
    }
  } as unknown as TabManagerApis;

  const res = await ensureGeminiTab(apis, {
    route: { id, accountIndex: 0 },
    focusPopup: true
  });
  expect(res.tabId).toBe(12);
  expect(tabsUpdate).toHaveBeenCalledWith(12, { active: true });
  expect(windowsUpdate).toHaveBeenCalledWith(34, { focused: true, state: 'normal' });
});

it('reuses an existing popup window instead of creating a duplicate when fixed route is missing', async () => {
  const oldId = '1111111111111111';
  const newId = '2222222222222222';
  const tabsUpdate = vi.fn(async () => ({}));
  const windowsUpdate = vi.fn(async () => ({}));
  const windowsCreate = vi.fn();
  const apis = {
    tabs: {
      query: async () => [{
        id: 21,
        windowId: 42,
        url: 'https://gemini.google.com/app/' + oldId,
        active: true
      }],
      update: tabsUpdate
    },
    windows: {
      get: async () => ({ state: 'minimized', type: 'popup' }),
      update: windowsUpdate,
      create: windowsCreate
    }
  } as unknown as TabManagerApis;

  const res = await ensureGeminiTab(apis, {
    route: { id: newId, accountIndex: 0 },
    preferPopup: true,
    focusPopup: true
  });
  expect(res).toEqual({
    tabId: 21,
    mode: 'popup',
    url: 'https://gemini.google.com/u/0/app/' + newId
  });
  expect(tabsUpdate).toHaveBeenCalledWith(21, {
    url: 'https://gemini.google.com/u/0/app/' + newId,
    active: true
  });
  expect(windowsUpdate).toHaveBeenCalledWith(42, { focused: true, state: 'normal' });
  expect(windowsCreate).not.toHaveBeenCalled();
});
