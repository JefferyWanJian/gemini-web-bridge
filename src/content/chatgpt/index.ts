import { CHATGPT_SELECTORS, queryAllStrict, queryStrict, runDomHealthCheck } from '../../shared/selectors';
import {
  BridgeCommand,
  BridgeConfig,
  CONFIG_STORAGE_KEY,
  DEFAULT_CONFIG,
  SESSION_STATE_KEY,
  SessionQueueState
} from '../../shared/types';
import { ChatGPTController } from './adapter';
import { BridgePanel } from './panel';

function getConversationIdFromLocation(): string {
  const match = /\/c\/([^/?#]+)/.exec(window.location.pathname);
  return match?.[1] ?? 'root';
}

async function bootstrap(): Promise<void> {
  const saved = await chrome.storage.local.get(CONFIG_STORAGE_KEY);
  const config: BridgeConfig = {
    ...DEFAULT_CONFIG,
    ...((saved[CONFIG_STORAGE_KEY] as Partial<BridgeConfig> | undefined) ?? {})
  };

  let currentTabId: number | null = null;

  const persistConfig = (next: BridgeConfig) => {
    void chrome.storage.local.set({ [CONFIG_STORAGE_KEY]: next });
  };

  let controller!: ChatGPTController;

  const panel = new BridgePanel(document, config, {
    onInsert: (text) => controller.insertIntoChatGPT(text, false),
    onCopy: (text) => {
      void navigator.clipboard?.writeText(text).catch(() => undefined);
    },
    onCancelCurrent: () => {
      void controller.cancelCurrentTask();
    },
    onEmergencyStop: () => {
      void controller.emergencyStop();
    },
    onToggleAutoLoop: (enabled) => {
      controller.setAutoLoopEnabled(enabled);
      persistConfig(controller.getConfig());
    },
    onToggleNewChat: (enabled) => {
      controller.setNewChatEachTime(enabled);
      persistConfig(controller.getConfig());
    },
    onRunHealthCheck: () => runDomHealthCheck('chatgpt', document),
    onRevokeAutoCountdown: () => controller.revokePendingAutoCountdown(),
    onConfirmPendingInject: (text) => {
      controller.insertIntoChatGPT(text, true);
    }
  });

  controller = new ChatGPTController(
    document,
    getConversationIdFromLocation,
    {
      async submitTask(payload) {
        const cmd: BridgeCommand = { type: 'SUBMIT_TASK', payload };
        const res = (await chrome.runtime.sendMessage(cmd)) as {
          ok: boolean;
          task?: { sourceTabId: number } & import('../../shared/types').SessionTask;
        };
        if (res?.task?.sourceTabId) {
          currentTabId = res.task.sourceTabId;
        }
        return res;
      },
      async cancelTask(taskId) {
        const cmd: BridgeCommand = { type: 'CANCEL_TASK', payload: { taskId } };
        await chrome.runtime.sendMessage(cmd);
      },
      async emergencyStop() {
        const cmd: BridgeCommand = {
          type: 'EMERGENCY_STOP',
          payload: { conversationId: getConversationIdFromLocation() }
        };
        return (await chrome.runtime.sendMessage(cmd)) as { generationEpoch?: number };
      }
    },
    {
      onStatus: (label, tone) => panel.setStatus(label, tone),
      onStreamText: (text) => panel.setText(text),
      onWarning: (msg) => panel.setWarning(msg),
      onCountdownShow: (msg) => panel.showCountdown(msg),
      onCountdownHide: () => panel.hideCountdown(),
      onAutoLoopChanged: (enabled) => panel.setAutoLoopChecked(enabled),
      onPendingManualInject: (reply, reason) => panel.offerPendingAutoInject(reply, reason)
    },
    config
  );

  // Capture-phase Enter interception with IME protection
  document.addEventListener(
    'keydown',
    (e) => {
      controller.handleKeydownCapture(e);
    },
    { capture: true }
  );

  // Resolve currentTabId immediately on load so mid-task reloads still receive snapshots
  const tabIdResp = (await chrome.runtime
    .sendMessage({ type: 'GET_MY_TAB_ID' } satisfies BridgeCommand)
    .catch(() => null)) as { ok?: boolean; tabId?: number | null } | null;
  if (typeof tabIdResp?.tabId === 'number') {
    currentTabId = tabIdResp.tabId;
  }

  // Subscribe to chrome.storage.session snapshots pushed by Background SW
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'session' || !changes[SESSION_STATE_KEY]?.newValue) {
      return;
    }
    if (currentTabId === null) {
      return;
    }
    const nextState = changes[SESSION_STATE_KEY].newValue as SessionQueueState;
    controller.applyStorageSnapshot(nextState, currentTabId);
  });

  // Throttled DOM observer for injecting review buttons and detecting completed assistant turns
  let scanScheduled = false;
  let lastSeenStopVisible = false;
  const checkAutoLoopTrigger = () => {
    const stopVisible =
      queryStrict(document, CHATGPT_SELECTORS.stopButton, { requireVisible: true }) !== null;
    const justFinished = lastSeenStopVisible && !stopVisible;
    lastSeenStopVisible = stopVisible;
    if (!justFinished || !controller.getConfig().autoLoopEnabled) {
      return;
    }
    const msgsHit = queryAllStrict<HTMLElement>(document, CHATGPT_SELECTORS.assistantMessages, {
      requireVisible: true
    });
    const latest = msgsHit?.elements[msgsHit.elements.length - 1];
    if (!latest) {
      return;
    }
    const messageId =
      latest.getAttribute('data-message-id') ??
      `msg_${msgsHit.elements.length}_${(latest.textContent ?? '').length}`;
    const clone = latest.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('button').forEach((b) => b.remove());
    const text = (clone.textContent ?? '').trim();
    if (text) {
      controller.handleAssistantCompleted(messageId, text);
    }
  };

  const observer = new MutationObserver(() => {
    if (scanScheduled) return;
    scanScheduled = true;
    setTimeout(() => {
      scanScheduled = false;
      controller.injectReviewButtons();
      checkAutoLoopTrigger();
    }, 300);
  });
  observer.observe(document.body, { childList: true, subtree: true });
  controller.injectReviewButtons();
}

void bootstrap();
