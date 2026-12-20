// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  GEMINI_CONTENT_SCRIPT_FILE,
  ensureGeminiContentReady,
  isMissingReceiverError
} from '../../src/background/content-readiness';

describe('Gemini content-script readiness and controlled recovery', () => {
  it('recognizes Chrome missing-receiver errors', () => {
    expect(isMissingReceiverError(new Error('Could not establish connection. Receiving end does not exist.'))).toBe(true);
    expect(isMissingReceiverError(new Error('Extension context invalidated.'))).toBe(true);
    expect(isMissingReceiverError(new Error('GET_GEMINI_TASK timeout after 2000ms'))).toBe(false);
  });

  it('passes through when an existing content script is ready without injecting', async () => {
    const get = vi.fn(async () => ({ id: 7, url: 'https://gemini.google.com/app/existing-chat' }));
    const sendMessage = vi.fn(async () => ({ taskId: 'task_1', ready: true }));
    const executeScript = vi.fn(async () => []);
    const result = await ensureGeminiContentReady(7, {
      tabs: { get },
      sendMessage,
      scripting: { executeScript },
      retries: 2,
      retryDelayMs: 1
    });
    expect(result).toEqual({ ready: true, recovered: false, taskId: 'task_1' });
    expect(executeScript).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledWith(7);
  });

  it('injects content-gemini.js into an existing conversation after extension reload', async () => {
    let attempts = 0;
    const sendMessage = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('Could not establish connection. Receiving end does not exist.');
      }
      return { taskId: null, ready: true };
    });
    const executeScript = vi.fn(async () => []);
    const result = await ensureGeminiContentReady(8, {
      tabs: { get: async () => ({ id: 8, url: 'https://gemini.google.com/app/existing-chat' }) },
      sendMessage,
      scripting: { executeScript },
      timeoutMs: 100,
      retries: 2,
      retryDelayMs: 1,
      sleep: async () => undefined
    });
    expect(result).toEqual({ ready: true, recovered: true, taskId: null });
    expect(executeScript).toHaveBeenCalledTimes(1);
    expect(executeScript).toHaveBeenCalledWith({
      target: { tabId: 8 },
      files: [GEMINI_CONTENT_SCRIPT_FILE]
    });
    expect(sendMessage).toHaveBeenCalledWith(8, { type: 'GET_GEMINI_TASK' });
  });

  it('reports unresponsive page without injecting duplicates when ping times out', async () => {
    const sendMessage = vi.fn(() => new Promise<unknown>(() => undefined));
    const executeScript = vi.fn(async () => []);
    const result = await ensureGeminiContentReady(9, {
      tabs: { get: async () => ({ id: 9, url: 'https://gemini.google.com/app' }) },
      sendMessage,
      scripting: { executeScript },
      timeoutMs: 5,
      retries: 1,
      retryDelayMs: 1
    });
    expect(result).toMatchObject({ ready: false, recovered: false, reason: 'unresponsive' });
    expect(executeScript).not.toHaveBeenCalled();
  });

  it('reports missing receiver when injection is unavailable and injection_failed when it errors', async () => {
    const missing = vi.fn(async () => {
      throw new Error('Receiving end does not exist.');
    });
    const noScripting = await ensureGeminiContentReady(10, {
      tabs: { get: async () => ({ id: 10, url: 'https://gemini.google.com/app' }) },
      sendMessage: missing,
      retries: 1,
      retryDelayMs: 1
    });
    expect(noScripting).toMatchObject({
      ready: false,
      recovered: false,
      reason: 'missing_receiver'
    });

    const failed = await ensureGeminiContentReady(10, {
      tabs: { get: async () => ({ id: 10, url: 'https://gemini.google.com/app' }) },
      sendMessage: missing,
      scripting: {
        executeScript: vi.fn(async () => {
          throw new Error('Cannot access contents of url');
        })
      },
      retries: 1,
      retryDelayMs: 1
    });
    expect(failed).toMatchObject({
      ready: false,
      recovered: false,
      reason: 'injection_failed'
    });
  });

  it('refuses to recover non-Gemini pages and pages still missing after injection', async () => {
    const otherTab = await ensureGeminiContentReady(11, {
      tabs: { get: async () => ({ id: 11, url: 'https://accounts.google.com/ServiceLogin' }) },
      sendMessage: vi.fn(async () => ({ taskId: null })),
      scripting: { executeScript: vi.fn(async () => []) },
      retries: 1
    });
    expect(otherTab).toMatchObject({ ready: false, reason: 'not_gemini_tab' });

    const stillMissing = await ensureGeminiContentReady(12, {
      tabs: { get: async () => ({ id: 12, url: 'https://gemini.google.com/app' }) },
      sendMessage: vi.fn(async () => {
        throw new Error('Receiving end does not exist.');
      }),
      scripting: { executeScript: vi.fn(async () => []) },
      retries: 1,
      retryDelayMs: 1,
      sleep: async () => undefined
    });
    expect(stillMissing).toMatchObject({
      ready: false,
      recovered: true,
      reason: 'unresponsive'
    });
  });
});
