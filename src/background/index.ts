import type { AttachmentDescriptor } from '../shared/attachments';
import {
  BridgeCommand,
  LIMITS,
  LOCAL_BRIDGE_ALARM_NAME,
  LOCAL_BRIDGE_SOURCE_TAB_ID,
  SessionTask,
  WATCHDOG_ALARM_NAME
} from '../shared/types';
import { LocalBridgeClient } from './local-bridge';
import { ensureGeminiTab, isGeminiChatUrl } from './tab-manager';
import { SessionTaskStore } from './task-store';

const GEMINI_ORIGIN = 'https://gemini.google.com';

const store = new SessionTaskStore({
  get: (key) => chrome.storage.session.get(key),
  set: (items) => chrome.storage.session.set(items)
});

// Tracks tabs currently undergoing initial dispatch loading so tabs.onUpdated
// does not falsely abort a newly created Gemini tab before EXECUTE_ON_GEMINI.
const dispatchingGeminiTabs = new Set<number>();

const localBridge = new LocalBridgeClient({
  onAskGemini: async (req) => {
    const { task, shouldDispatchImmediately } = await store.enqueue({
      sourceTabId: LOCAL_BRIDGE_SOURCE_TAB_ID,
      conversationId: `local:${req.requestId}`,
      prompt: req.prompt,
      trigger: 'local_bridge',
      newChat: req.newChat
    });
    if (shouldDispatchImmediately) {
      void dispatchToGemini(task, {
        accountIndex: req.accountIndex,
        preferPopup: req.preferPopup ?? true
      });
    }
    return { taskId: task.taskId };
  },
  onCancelTask: async (taskId) => {
    const res = await store.cancelTask(taskId);
    await sendAbortToGemini(res.abortedGeminiTabId, res.abortedTaskId);
    if (res.nextToRun) {
      void dispatchToGemini(res.nextToRun);
    }
  },
  getQueueState: () => store.getSnapshot()
});

function isGeminiOriginUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    return new URL(url).origin === GEMINI_ORIGIN;
  } catch {
    return false;
  }
}

async function isTabAlive(tabId: number): Promise<boolean> {
  try {
    const tab = await chrome.tabs.get(tabId);
    return isGeminiOriginUrl(tab?.url);
  } catch {
    return false;
  }
}

async function waitForTabComplete(tabId: number, timeoutMs = 15_000): Promise<void> {
  const current = await chrome.tabs.get(tabId).catch(() => null);
  if (current?.status === 'complete') {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error('Gemini tab load timeout'));
    }, timeoutMs);

    const listener = (updatedId: number, info: chrome.tabs.TabChangeInfo) => {
      if (updatedId === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function sendWithRetry(tabId: number, command: BridgeCommand, attempts = 4): Promise<void> {
  let lastErr: unknown = null;
  for (let i = 0; i < attempts; i++) {
    try {
      await chrome.tabs.sendMessage(tabId, command);
      return;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (!/Receiving end does not exist/i.test(msg) || i === attempts - 1) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 300 * (i + 1)));
    }
  }
  throw lastErr;
}

async function dispatchToGemini(
  task: SessionTask,
  opts: { accountIndex?: number | null; preferPopup?: boolean } = {}
): Promise<void> {
  let boundTabId: number | null = null;
  try {
    await chrome.alarms.create(WATCHDOG_ALARM_NAME, {
      periodInMinutes: LIMITS.ALARM_PERIOD_MINUTES
    });

    const target = await ensureGeminiTab(
      { tabs: chrome.tabs, windows: chrome.windows },
      {
        ...opts,
        newChat: task.newChat,
        // Occluded popups can stall after the first response chunk on macOS.
        focusPopup: task.trigger === 'local_bridge' && task.newChat
      }
    );
    boundTabId = target.tabId;
    dispatchingGeminiTabs.add(target.tabId);

    await store.bindGeminiTab(task.taskId, target.tabId, target.mode);
    await waitForTabComplete(target.tabId);

    const command: BridgeCommand = {
      type: 'EXECUTE_ON_GEMINI',
      payload: {
        taskId: task.taskId,
        prompt: task.prompt,
        newChat: task.newChat
      }
    };
    await sendWithRetry(target.tabId, command);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errMsg = `无法连接 Gemini 标签页：${message}`;
    const res = await store.failTask(task.taskId, 'INTERNAL_ERROR', errMsg);
    localBridge.notifyError(task.taskId, 'INTERNAL_ERROR', errMsg);
    if (res.nextToRun) {
      await dispatchToGemini(res.nextToRun);
    }
  } finally {
    if (boundTabId !== null) {
      dispatchingGeminiTabs.delete(boundTabId);
    }
  }
}

async function sendAbortToGemini(
  tabId: number | null | undefined,
  taskId: string | null | undefined
): Promise<void> {
  if (typeof tabId !== 'number' || !taskId) {
    return;
  }
  const cmd: BridgeCommand = { type: 'ABORT_ON_GEMINI', payload: { taskId } };
  await chrome.tabs.sendMessage(tabId, cmd).catch(() => undefined);
}

function notifyLocalBridgeIfTaskFailed(prevActive: SessionTask | null, nextLastCompleted: SessionTask | null): void {
  if (!prevActive || !nextLastCompleted || prevActive.taskId !== nextLastCompleted.taskId) {
    return;
  }
  if (nextLastCompleted.status === 'failed' || nextLastCompleted.status === 'cancelled') {
    localBridge.notifyError(
      nextLastCompleted.taskId,
      nextLastCompleted.errorCode ?? 'INTERNAL_ERROR',
      nextLastCompleted.errorMessage ?? 'Task aborted'
    );
  }
}

// Reconcile state synchronously enqueued on SW cold start; all handlers await bootPromise first
const bootPromise = store
  .reconcileState(Date.now(), isTabAlive)
  .then(async (res) => {
    await localBridge.init();
    if (res.nextToRun) {
      await dispatchToGemini(res.nextToRun);
    }
  });

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === LOCAL_BRIDGE_ALARM_NAME) {
    void bootPromise.then(() => localBridge.ensureConnected());
    return;
  }
  if (alarm.name !== WATCHDOG_ALARM_NAME) {
    return;
  }
  void bootPromise
    .then(async () => {
      const prevActive = store.getSnapshot().activeTask;
      const res = await store.reconcileState(Date.now(), isTabAlive);
      notifyLocalBridgeIfTaskFailed(prevActive, res.state.lastCompletedTask);
      if (res.nextToRun) {
        await dispatchToGemini(res.nextToRun);
      }
      if (!res.state.activeTask && res.state.queue.length === 0) {
        await chrome.alarms.clear(WATCHDOG_ALARM_NAME);
      }
      localBridge.ensureConnected();
    });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  dispatchingGeminiTabs.delete(tabId);
  void bootPromise
    .then(async () => {
      const prevActive = store.getSnapshot().activeTask;
      const res = await store.handleTabClosedOrNavigated(tabId, 'GEMINI_TAB_CLOSED');
      notifyLocalBridgeIfTaskFailed(prevActive, res.state.lastCompletedTask);
      if (res.nextToRun) {
        await dispatchToGemini(res.nextToRun);
      }
    });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  const leftGeminiOrigin = typeof changeInfo.url === 'string' && !isGeminiChatUrl(changeInfo.url);
  const checkDocument = changeInfo.status === 'complete' && !dispatchingGeminiTabs.has(tabId);
  if (!leftGeminiOrigin && !checkDocument) {
    return;
  }
  void bootPromise.then(async () => {
    const snapshot = store.getSnapshot();
    if (snapshot.activeTask?.geminiTabId === tabId) {
      const prevActive = snapshot.activeTask;
      // Gemini assigns a conversation URL via history.pushState on the first reply.
      // Only a replaced document loses its running content-script task.
      if (!leftGeminiOrigin) {
        const reply = await chrome.tabs.sendMessage(tabId, { type: 'GET_GEMINI_TASK' }).catch(() => null);
        if (reply?.taskId === prevActive.taskId || store.getSnapshot().activeTask?.taskId !== prevActive.taskId) return;
      }
      const res = await store.handleTabClosedOrNavigated(tabId, 'TAB_NAVIGATED');
      notifyLocalBridgeIfTaskFailed(prevActive, res.state.lastCompletedTask);
      if (res.nextToRun) {
        await dispatchToGemini(res.nextToRun);
      }
    }
  });
});

chrome.runtime.onMessage.addListener((message: BridgeCommand, sender, sendResponse) => {
  const handle = async (): Promise<unknown> => {
    await bootPromise;
    switch (message.type) {
      case 'GET_MY_TAB_ID': {
        return { ok: true, tabId: sender.tab?.id ?? null };
      }

      case 'GET_LOCAL_BRIDGE_STATUS': {
        return {
          ok: true,
          status: localBridge.getStatus(),
          config: localBridge.getConfig()
        };
      }

      case 'UPDATE_LOCAL_BRIDGE_CONFIG': {
        const status = await localBridge.updateConfig(message.payload);
        return { ok: true, status, config: localBridge.getConfig() };
      }

      case 'SUBMIT_TASK': {
        const sourceTabId = sender.tab?.id;
        if (typeof sourceTabId !== 'number') {
          return { ok: false, error: 'Missing source tab id' };
        }
        const { task, shouldDispatchImmediately } = await store.enqueue({
          sourceTabId,
          conversationId: message.payload.conversationId,
          prompt: message.payload.prompt,
          trigger: message.payload.trigger,
          newChat: message.payload.newChat
        });
        if (shouldDispatchImmediately) {
          void dispatchToGemini(task, {
            accountIndex: message.payload.accountIndex,
            preferPopup: message.payload.preferPopup
          });
        }
        return { ok: true, task };
      }

      case 'CANCEL_TASK': {
        const res = await store.cancelTask(message.payload.taskId);
        localBridge.notifyError(message.payload.taskId, 'CANCELLED', 'Task cancelled by user');
        await sendAbortToGemini(res.abortedGeminiTabId, res.abortedTaskId);
        if (res.nextToRun) {
          void dispatchToGemini(res.nextToRun);
        }
        return { ok: true };
      }

      case 'EMERGENCY_STOP': {
        const res = await store.emergencyStop();
        localBridge.notifyEmergencyStop();
        await sendAbortToGemini(res.abortedGeminiTabId, res.abortedTaskId);
        await chrome.alarms.clear(WATCHDOG_ALARM_NAME);
        return { ok: true, generationEpoch: res.state.generationEpoch };
      }

      case 'GEMINI_STARTED': {
        const active = store.getSnapshot().activeTask;
        if (!active || sender.tab?.id !== active.geminiTabId) {
          return { ok: false, error: 'Untrusted Gemini sender tab' };
        }
        await store.updateModelAndTimeout(message.payload.taskId, message.payload.modelLabel);
        return { ok: true };
      }

      case 'GEMINI_CHUNK': {
        const active = store.getSnapshot().activeTask;
        if (!active || sender.tab?.id !== active.geminiTabId) {
          return { ok: false, error: 'Untrusted Gemini sender tab' };
        }
        await store.publishChunk(message.payload.taskId, message.payload.text);
        localBridge.notifyChunk(message.payload.taskId, message.payload.text);
        return { ok: true };
      }

      case 'GEMINI_DONE': {
        const active = store.getSnapshot().activeTask;
        if (!active || sender.tab?.id !== active.geminiTabId) {
          return { ok: false, error: 'Untrusted Gemini sender tab' };
        }
        const modelLabel = active.modelLabel;
        const attachments = Array.isArray(message.payload.attachments)
          ? message.payload.attachments
          : [];
        const attachmentDescriptors: AttachmentDescriptor[] = attachments.map((item) => ({
          filename: item.filename,
          mimeType: item.mimeType,
          size: item.size,
          ...(item.kind ? { kind: item.kind } : {}),
          ...(item.source ? { source: item.source } : {}),
          ...(typeof item.responseIndex === 'number' ? { responseIndex: item.responseIndex } : {}),
          ...(typeof item.order === 'number' ? { order: item.order } : {})
        }));
        const res = await store.completeTask(
          message.payload.taskId,
          message.payload.finalText,
          attachmentDescriptors
        );
        localBridge.notifyDone(message.payload.taskId, message.payload.finalText, modelLabel, attachments);
        if (res.nextToRun) {
          void dispatchToGemini(res.nextToRun);
        }
        return { ok: true };
      }

      case 'GEMINI_ERROR': {
        const active = store.getSnapshot().activeTask;
        if (!active || sender.tab?.id !== active.geminiTabId) {
          return { ok: false, error: 'Untrusted Gemini sender tab' };
        }
        const res = await store.failTask(
          message.payload.taskId,
          message.payload.code,
          message.payload.message
        );
        localBridge.notifyError(message.payload.taskId, message.payload.code, message.payload.message);
        if (res.nextToRun) {
          void dispatchToGemini(res.nextToRun);
        }
        return { ok: true };
      }

      default:
        return { ok: false };
    }
  };

  void handle().then(sendResponse);
  return true;
});
