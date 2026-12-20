import { BridgeCommand } from '../shared/types';
import { isGeminiChatUrl } from './tab-manager';

export const GEMINI_CONTENT_SCRIPT_FILE = 'content-gemini.js';

export type ContentReadinessFailureReason =
  | 'not_gemini_tab'
  | 'missing_receiver'
  | 'unresponsive'
  | 'injection_failed';

export interface ReadinessTabInfo {
  id?: number;
  url?: string;
  status?: string;
}

export interface ContentReadinessApis {
  tabs?: {
    get?(tabId: number): Promise<ReadinessTabInfo>;
  };
  sendMessage(tabId: number, message: BridgeCommand): Promise<unknown>;
  scripting?: {
    executeScript(injection: { target: { tabId: number }; files: string[] }): Promise<unknown>;
  };
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ContentReadinessResult {
  ready: boolean;
  recovered: boolean;
  taskId: string | null;
  reason?: ContentReadinessFailureReason;
  error?: string;
}

export function isMissingReceiverError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /Receiving end does not exist|Could not establish connection|message port closed|Extension context invalidated/i.test(
    message
  );
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timeout after ${timeoutMs}ms`)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function parseTaskId(reply: unknown): string | null | undefined {
  if (!reply || typeof reply !== 'object' || !('taskId' in reply)) return undefined;
  const taskId = (reply as { taskId?: unknown }).taskId;
  if (taskId === null) return null;
  return typeof taskId === 'string' ? taskId : undefined;
}

async function probeContentScript(
  tabId: number,
  apis: ContentReadinessApis,
  timeoutMs: number
): Promise<
  { ok: true; taskId: string | null } | { ok: false; missing: boolean; error: string }
> {
  try {
    const reply = await withTimeout(
      Promise.resolve(apis.sendMessage(tabId, { type: 'GET_GEMINI_TASK' })),
      timeoutMs,
      'GET_GEMINI_TASK'
    );
    const taskId = parseTaskId(reply);
    if (taskId === undefined) {
      return { ok: false, missing: false, error: '内容脚本响应格式异常' };
    }
    return { ok: true, taskId };
  } catch (err) {
    return {
      ok: false,
      missing: isMissingReceiverError(err),
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

/**
 * Checks whether the Gemini content script in a tab is ready to receive tasks.
 *
 * After an extension reload, old content scripts are orphaned and Chrome
 * rejects messages with "Receiving end does not exist". Recovery injects the
 * current content-gemini.js into the existing document (preserving the open
 * conversation) instead of reloading or navigating the tab.
 */
export async function ensureGeminiContentReady(
  tabId: number,
  apis: ContentReadinessApis
): Promise<ContentReadinessResult> {
  const timeoutMs = apis.timeoutMs ?? 2_000;
  const retries = Math.max(1, apis.retries ?? 6);
  const retryDelayMs = apis.retryDelayMs ?? 200;
  const sleep = apis.sleep ?? defaultSleep;

  if (apis.tabs?.get) {
    let tab: ReadinessTabInfo;
    try {
      tab = await apis.tabs.get(tabId);
    } catch (err) {
      return {
        ready: false,
        recovered: false,
        taskId: null,
        reason: 'not_gemini_tab',
        error: err instanceof Error ? err.message : String(err)
      };
    }
    if (!isGeminiChatUrl(tab?.url ?? '')) {
      return {
        ready: false,
        recovered: false,
        taskId: null,
        reason: 'not_gemini_tab',
        error: `标签页不是 Gemini 对话页：${tab?.url ?? 'unknown'}`
      };
    }
  }

  const first = await probeContentScript(tabId, apis, timeoutMs);
  if (first.ok) {
    return { ready: true, recovered: false, taskId: first.taskId };
  }

  if (!first.missing) {
    // Content script may exist but be busy; retry briefly before giving up.
    // Never inject a duplicate listener when the receiver is reachable.
    for (let i = 0; i < Math.min(retries, 2); i++) {
      await sleep(retryDelayMs);
      const retry = await probeContentScript(tabId, apis, timeoutMs);
      if (retry.ok) return { ready: true, recovered: false, taskId: retry.taskId };
      if (retry.missing) {
        return recoverByInjection(tabId, apis, retries, retryDelayMs, sleep, timeoutMs);
      }
    }
    return {
      ready: false,
      recovered: false,
      taskId: null,
      reason: 'unresponsive',
      error: first.error
    };
  }

  return recoverByInjection(tabId, apis, retries, retryDelayMs, sleep, timeoutMs);
}

async function recoverByInjection(
  tabId: number,
  apis: ContentReadinessApis,
  retries: number,
  retryDelayMs: number,
  sleep: (ms: number) => Promise<void>,
  timeoutMs: number
): Promise<ContentReadinessResult> {
  if (!apis.scripting || typeof apis.scripting.executeScript !== 'function') {
    return {
      ready: false,
      recovered: false,
      taskId: null,
      reason: 'missing_receiver',
      error: '内容脚本未就绪且当前环境不支持受控注入恢复'
    };
  }
  try {
    await apis.scripting.executeScript({
      target: { tabId },
      files: [GEMINI_CONTENT_SCRIPT_FILE]
    });
  } catch (err) {
    return {
      ready: false,
      recovered: false,
      taskId: null,
      reason: 'injection_failed',
      error: err instanceof Error ? err.message : String(err)
    };
  }

  for (let i = 0; i < retries; i++) {
    if (i > 0) await sleep(retryDelayMs);
    const retry = await probeContentScript(tabId, apis, timeoutMs);
    if (retry.ok) return { ready: true, recovered: true, taskId: retry.taskId };
    if (!retry.missing) {
      return {
        ready: false,
        recovered: true,
        taskId: null,
        reason: 'unresponsive',
        error: retry.error
      };
    }
  }
  return {
    ready: false,
    recovered: true,
    taskId: null,
    reason: 'unresponsive',
    error: '内容脚本注入后仍未就绪（页面可能未响应）'
  };
}
