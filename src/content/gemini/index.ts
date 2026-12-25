import { AttachmentPayload } from '../../shared/attachments';
import {
  AttachmentStatus,
  BridgeCommand,
  CompletionGateDiagnostics,
  LIMITS
} from '../../shared/types';
import { GeminiAdapter, GeminiAdapterError } from './adapter';
import { GeminiTaskOutcome, GeminiTaskTracker } from './task-tracker';

const adapter = new GeminiAdapter(document, () => window.location.href);
// Re-injection into the same isolated world must not create another executor.
const scope = globalThis as typeof globalThis & { geminiFixedTracker?: GeminiTaskTracker };
const tracker = scope.geminiFixedTracker ??= new GeminiTaskTracker();
let activeAbort: AbortController | null = null;

function sendOutcome(taskId: string, outcome: GeminiTaskOutcome): void {
  if (outcome.ok) {
    const cmd: BridgeCommand = {
      type: 'GEMINI_DONE',
      payload: {
        taskId,
        conversationId: outcome.conversationId,
        finalText: outcome.finalText,
        ...(outcome.attachments.length > 0 ? { attachments: outcome.attachments } : {}),
        ...(outcome.attachmentStatus ? { attachmentStatus: outcome.attachmentStatus } : {}),
        ...(outcome.attachmentError ? { attachmentError: outcome.attachmentError } : {})
      }
    };
    void chrome.runtime.sendMessage(cmd).catch(() => undefined);
    return;
  }
  const cmd: BridgeCommand = {
    type: 'GEMINI_ERROR',
    payload: {
      taskId,
      code: outcome.code,
      message: outcome.message,
      ...(outcome.phase ? { phase: outcome.phase } : {}),
      ...(outcome.diagnostics ? { diagnostics: outcome.diagnostics } : {})
    }
  };
  void chrome.runtime.sendMessage(cmd).catch(() => undefined);
}

chrome.runtime.onMessage.addListener((message: BridgeCommand, _sender, sendResponse) => {
  if (message.type === 'GET_GEMINI_TASK') {
    const lockState = tracker.getActiveState();
    sendResponse({ taskId: lockState.activeTaskId, ready: true, url: window.location.href, lockState });
    return false;
  }

  if (message.type === 'ABORT_ON_GEMINI') {
    const force = message.payload.force === true;
    if (force || !tracker.active || message.payload.taskId === tracker.active) {
      activeAbort?.abort();
      activeAbort = null;
      tracker.clearActive(message.payload.taskId, force);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type !== 'EXECUTE_ON_GEMINI' && message.type !== 'EXECUTE_FIXED_V2') {
    return false;
  }

  const {
    taskId,
    prompt,
    newChat,
    route,
    autoClearOrphanDraft,
    autoClearBlockedReason,
    timeoutMs,
    files
  } = message.payload;
  if (message.type === 'EXECUTE_FIXED_V2' && !route) {
    sendResponse({ ok: false });
    return false;
  }
  let conversationId: string | undefined;
  const effectiveTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : LIMITS.STANDARD_TIMEOUT_MS;
  const taskTtlMs = effectiveTimeoutMs + LIMITS.TASK_TTL_GRACE_MS;
  const decision = tracker.begin(taskId, taskTtlMs);
  if (decision.action === 'duplicate_active') {
    // The same task is already executing: never abort/restart it.
    sendResponse({ ok: true, duplicate: true, state: 'active' });
    return false;
  }
  if (decision.action === 'replay') {
    // Replayed result after reconnect/retry: resend cached outcome instead of
    // generating the same prompt again.
    sendOutcome(taskId, decision.outcome);
    sendResponse({
      ok: true,
      duplicate: true,
      state: decision.outcome.ok ? 'completed' : 'failed'
    });
    return false;
  }

  // Starting a different task cancels the previous one.
  activeAbort?.abort();
  const controller = new AbortController();
  activeAbort = controller;

  let lastSentAt = 0;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let latestBuffered = '';
  let latestGate: CompletionGateDiagnostics | undefined;
  let latestAttachments: AttachmentPayload[] = [];
  let latestAttachmentStatus: AttachmentStatus | undefined;
  let latestAttachmentError = '';
  let ttlTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  }, taskTtlMs);

  const flushChunk = () => {
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    if ((!latestBuffered && !latestGate) || controller.signal.aborted) {
      return;
    }
    lastSentAt = Date.now();
    const cmd: BridgeCommand = {
      type: 'GEMINI_CHUNK',
      payload: {
        taskId,
        text: latestBuffered,
        ...(latestGate ? { diagnostics: latestGate } : {})
      }
    };
    void chrome.runtime.sendMessage(cmd).catch(() => undefined);
  };

  void adapter
    .sendAndStream(prompt, {
      newChat,
      route,
      ...(autoClearOrphanDraft === true ? { autoClearOrphanDraft: true } : {}),
      ...(autoClearBlockedReason ? { autoClearBlockedReason } : {}),
      taskTimeoutMs: timeoutMs,
      ...(Array.isArray(files) && files.length > 0 ? { files } : {}),
      onDraftAudit: (audit) => {
        const cmd: BridgeCommand = {
          type: 'GEMINI_DRAFT_AUDIT',
          payload: { taskId, audit }
        };
        void chrome.runtime.sendMessage(cmd).catch(() => undefined);
      },
      onConversation: (id) => {
        conversationId = id;
        const cmd: BridgeCommand = { type: 'GEMINI_CONVERSATION', payload: { taskId, conversationId: id } };
        void chrome.runtime.sendMessage(cmd).catch(() => undefined);
      },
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
      onAttachmentStatus: (status) => {
        latestAttachmentStatus = status;
      },
      onAttachmentError: (message) => {
        latestAttachmentError = message;
      },
      onDelta: (text, gate) => {
        latestBuffered = text;
        if (gate) {
          latestGate = gate;
        }
        const elapsed = Date.now() - lastSentAt;
        if (elapsed >= LIMITS.SNAPSHOT_THROTTLE_MS) {
          flushChunk();
        } else if (!pendingTimer) {
          pendingTimer = setTimeout(flushChunk, LIMITS.SNAPSHOT_THROTTLE_MS - elapsed);
        }
      },
      onGateUpdate: (gate) => {
        latestGate = gate;
        if (gate.phase === 'extracting') {
          flushChunk();
          return;
        }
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
      const outcome: GeminiTaskOutcome = {
        ok: true,
        conversationId,
        finalText,
        attachments: latestAttachments,
        ...(latestAttachmentStatus ? { attachmentStatus: latestAttachmentStatus } : {}),
        ...(latestAttachmentError ? { attachmentError: latestAttachmentError } : {})
      };
      tracker.finish(taskId, outcome);
      sendOutcome(taskId, outcome);
    })
    .catch((err: unknown) => {
      if (pendingTimer) {
        clearTimeout(pendingTimer);
      }
      const code = err instanceof GeminiAdapterError ? err.code : 'INTERNAL_ERROR';
      const msg = err instanceof Error ? err.message : String(err);
      const diagnostics =
        err instanceof GeminiAdapterError ? err.diagnostics : undefined;
      const phase =
        err instanceof GeminiAdapterError ? err.phase : undefined;
      const outcome: GeminiTaskOutcome = {
        ok: false,
        code,
        message: msg,
        ...(phase ? { phase } : {}),
        ...(diagnostics ? { diagnostics } : {})
      };
      tracker.finish(taskId, outcome);
      sendOutcome(taskId, outcome);
    })
    .finally(() => {
      if (ttlTimer) {
        clearTimeout(ttlTimer);
        ttlTimer = null;
      }
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
      tracker.clearActive(taskId);
      if (activeAbort === controller) {
        activeAbort = null;
      }
    });

  sendResponse({ ok: true });
  return false;
});
