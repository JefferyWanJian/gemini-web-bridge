import { AttachmentPayload } from '../../shared/attachments';
import { BridgeCommand, LIMITS } from '../../shared/types';
import { GeminiAdapter, GeminiAdapterError } from './adapter';

const adapter = new GeminiAdapter(document, () => window.location.href);
let activeAbort: AbortController | null = null;
let activeTaskId: string | null = null;

chrome.runtime.onMessage.addListener((message: BridgeCommand, _sender, sendResponse) => {
  if (message.type === 'GET_GEMINI_TASK') {
    sendResponse({ taskId: activeTaskId });
    return false;
  }

  if (message.type === 'ABORT_ON_GEMINI') {
    if (!activeTaskId || message.payload.taskId === activeTaskId) {
      activeAbort?.abort();
      activeAbort = null;
      activeTaskId = null;
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type !== 'EXECUTE_ON_GEMINI') {
    return false;
  }

  const { taskId, prompt, newChat } = message.payload;
  activeAbort?.abort();
  const controller = new AbortController();
  activeAbort = controller;
  activeTaskId = taskId;

  let lastSentAt = 0;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let latestBuffered = '';
  let latestAttachments: AttachmentPayload[] = [];

  const flushChunk = () => {
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    if (!latestBuffered || controller.signal.aborted) {
      return;
    }
    lastSentAt = Date.now();
    const cmd: BridgeCommand = {
      type: 'GEMINI_CHUNK',
      payload: { taskId, text: latestBuffered }
    };
    void chrome.runtime.sendMessage(cmd).catch(() => undefined);
  };

  void adapter
    .sendAndStream(prompt, {
      newChat,
      signal: controller.signal,
      onModelDetected: (modelLabel) => {
        const cmd: BridgeCommand = {
          type: 'GEMINI_STARTED',
          payload: { taskId, modelLabel }
        };
        void chrome.runtime.sendMessage(cmd).catch(() => undefined);
      },
      onAttachments: (attachments) => {
        latestAttachments = Array.isArray(attachments) ? attachments : [];
      },
      onDelta: (text) => {
        latestBuffered = text;
        const elapsed = Date.now() - lastSentAt;
        if (elapsed >= LIMITS.SNAPSHOT_THROTTLE_MS) {
          flushChunk();
        } else if (!pendingTimer) {
          pendingTimer = setTimeout(flushChunk, LIMITS.SNAPSHOT_THROTTLE_MS - elapsed);
        }
      }
    })
    .then((finalText) => {
      if (pendingTimer) {
        clearTimeout(pendingTimer);
      }
      const cmd: BridgeCommand = {
        type: 'GEMINI_DONE',
        payload:
          latestAttachments.length > 0
            ? { taskId, finalText, attachments: latestAttachments }
            : { taskId, finalText }
      };
      void chrome.runtime.sendMessage(cmd).catch(() => undefined);
    })
    .catch((err: unknown) => {
      if (pendingTimer) {
        clearTimeout(pendingTimer);
      }
      const code = err instanceof GeminiAdapterError ? err.code : 'INTERNAL_ERROR';
      const msg = err instanceof Error ? err.message : String(err);
      const cmd: BridgeCommand = {
        type: 'GEMINI_ERROR',
        payload: { taskId, code, message: msg }
      };
      void chrome.runtime.sendMessage(cmd).catch(() => undefined);
    })
    .finally(() => {
      if (activeTaskId === taskId) {
        activeAbort = null;
        activeTaskId = null;
      }
    });

  sendResponse({ ok: true });
  return false;
});
