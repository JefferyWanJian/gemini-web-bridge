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
