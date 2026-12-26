import type { AttachmentPayload, UploadTransferPayload } from './attachments';
import type { GeminiModelMode, GeminiNewChatMode, GeminiThinkingLevel } from './conversation';
import {
  AttachmentStatus,
  BridgeErrorCode,
  CompletionGateDiagnostics,
  DeliveryPhase,
  DraftAuditEvent
} from './types';

export type DaemonToExtensionMessage =
  | {
      type: 'HELLO_ACK';
      serverVersion: string;
    }
  | {
      type: 'ASK_GEMINI';
      requestId: string;
      prompt: string;
      targetId: string | null;
      switchModel?: GeminiModelMode;
      thinkingLevel?: GeminiThinkingLevel;
      thinkingLevelExplicit?: boolean;
      newChatMode?: GeminiNewChatMode;
      newChat: boolean;
      accountIndex?: number | null;
      preferPopup?: boolean;
      autoClearOrphanDraft?: boolean;
      autoClearBlockedReason?: string;
      timeoutMs?: number;
      files?: UploadTransferPayload[];
    }
  | {
      type: 'CANCEL_REQUEST';
      requestId: string;
      taskId?: string;
      reason?: string;
    }
  | {
      type: 'RESET_BRIDGE';
      resetId: string;
      clearQueue?: boolean;
      reason?: string;
    }
  | {
      type: 'GET_STATUS';
    }
  | {
      type: 'PING';
      ts: number;
    };

export type ExtensionToDaemonMessage =
  | {
      type: 'HELLO';
      fixedConversations: true;
      fixedModelSwitch: true;
      fixedNewChatModelSwitch?: boolean;
      fixedNewChatTaskMode?: boolean;
      supportsFileUpload?: boolean;
      orphanDraftAutoClear?: boolean;
      extensionVersion: string;
      extensionRevision?: string;
    }
  | {
      type: 'TASK_ACCEPTED';
      requestId: string;
      taskId: string;
    }
  | {
      type: 'TASK_CHUNK';
      requestId: string;
      taskId: string;
      text: string;
      diagnostics?: CompletionGateDiagnostics;
    }
  | {
      type: 'TASK_CONVERSATION';
      requestId: string;
      conversationId: string;
    }
  | {
      type: 'TASK_DONE';
      conversationId?: string;
      requestId: string;
      taskId: string;
      finalText: string;
      modelLabel: string | null;
      attachments?: AttachmentPayload[];
      attachmentStatus?: AttachmentStatus;
      attachmentError?: string;
    }
  | {
      type: 'TASK_ERROR';
      requestId: string;
      taskId: string | null;
      code: BridgeErrorCode;
      message: string;
      phase?: DeliveryPhase;
      diagnostics?: Record<string, unknown>;
    }
  | {
      type: 'TASK_DRAFT_AUDIT';
      requestId: string;
      taskId: string;
      audit: DraftAuditEvent;
    }
  | {
      type: 'STATUS_REPORT';
      activeTaskId: string | null;
      queueLength: number;
    }
  | {
      type: 'RESET_ACK';
      resetId: string;
      clearedTaskId: string | null;
      clearedQueueCount: number;
      activeTaskId: string | null;
      queueLength: number;
    }
  | {
      type: 'PONG';
      ts: number;
      activeTaskId?: string | null;
      queueLength?: number;
    };

/**
 * Removes any embedded credentials (userinfo, token-like query parameters,
 * fragments) from a WebSocket URL before storing, displaying, or using it.
 */
export const LOCAL_BRIDGE_HEARTBEAT_STALE_MS = 60_000;

export function isHeartbeatStale(
  lastSeenAt: number,
  now: number = Date.now(),
  timeoutMs: number = LOCAL_BRIDGE_HEARTBEAT_STALE_MS
): boolean {
  return lastSeenAt > 0 && now - lastSeenAt > timeoutMs;
}

export function sanitizeLocalBridgeWsUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return '';
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (/token|auth|key|secret|credential|session/i.test(key)) {
        parsed.searchParams.delete(key);
      }
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

export function isLoopbackWsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'ws:') {
      return false;
    }
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
  } catch {
    return false;
  }
}
