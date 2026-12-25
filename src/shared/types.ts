import type { AttachmentDescriptor, AttachmentPayload } from './attachments';

export type { AttachmentDescriptor, AttachmentPayload } from './attachments';

export const LIMITS = {
  MAX_AUTO_TURNS: 3,
  AUTO_COOLDOWN_MIN_MS: 5000,
  AUTO_COOLDOWN_MAX_MS: 8000,
  MAX_AUTO_CALLS_PER_HOUR: 10,
  MAX_INJECT_CHARS: 8000,
  STANDARD_TIMEOUT_MS: 90_000,
  VIDEO_TIMEOUT_MS: 300_000,
  THINKING_TIMEOUT_MS: 600_000,
  TASK_TTL_GRACE_MS: 30_000,
  ALARM_PERIOD_MINUTES: 0.5, // Chrome 120+ supports 30s minimum period
  COMPLETION_STABLE_MS: 2500,
  PAGE_RESPONSE_TIMEOUT_MS: 20_000,
  ATTACHMENT_EXTRACTION_TIMEOUT_MS: 15_000,
  VIDEO_FETCH_TIMEOUT_MS: 60_000,
  VIDEO_EXTRACTION_TIMEOUT_MS: 75_000,
  MEDIA_READY_TIMEOUT_MS: 9_000,
  MEDIA_READY_POLL_MS: 350,
  VIDEO_READY_POLL_MS: 1000,
  OBSERVER_THROTTLE_MS: 200,
  SNAPSHOT_THROTTLE_MS: 250,
  HUMAN_DELAY_MIN_MS: 1200,
  HUMAN_DELAY_MAX_MS: 2400,
  DRAFT_GUARD_WINDOW_MS: 5000,
  AUTO_REVOKE_COUNTDOWN_MS: 3000
} as const;

export type AttachmentStatus =
  | 'ok'
  | 'partial'
  | 'pending'
  | 'extract_failed'
  | 'missing'
  | 'none';

export type MediaMatchSource =
  | 'prompt_intent'
  | 'placeholder_text'
  | 'dom_node'
  | 'video_state'
  | 'none';

export interface CompletionGateDiagnostics {
  phase: 'streaming' | 'extracting';
  stopVisible: boolean;
  actionBarPresent: boolean;
  videoState: 'none' | 'generating' | 'ready_pending' | 'ready';
  lastTextLength: number;
  mediaMatchSource: MediaMatchSource;
}

export type DeliveryPhase =
  | 'pre_submit'
  | 'submit_intent'
  | 'post_submit'
  | 'indeterminate';

export interface DraftAuditEvent {
  event: 'draft_auto_cleared';
  scope: string;
  draftLength: number;
  hashPrefix: string;
  lineCount: number;
}

export type BridgeErrorCode =
  | 'MODEL_SWITCH_UNSUPPORTED'
  | 'MODEL_SWITCH_FAILED'
  | 'TASK_MODE_REQUIRES_NEW_CHAT'
  | 'NEW_CHAT_MODE_UNSUPPORTED'
  | 'NEW_CHAT_MODE_SWITCH_FAILED'
  | 'CONVERSATION_NOT_FOUND'
  | 'CONVERSATION_MISMATCH'
  | 'CONVERSATION_HISTORY_MISSING'
  | 'CONVERSATION_NAVIGATION_FAILED'
  | 'CONVERSATION_SWITCH_TIMEOUT'
  | 'INPUT_NOT_READY'
  | 'PAGE_BUSY'
  | 'BRIDGE_BUSY'
  | 'TAB_SLEEPING'
  | 'SELECTOR_MISMATCH'
  | 'DRAFT_PRESENT'
  | 'GEMINI_ERROR_BANNER'
  | 'POST_SUBMIT_VERIFY_FAILED'
  | 'AUTH_REQUIRED'
  | 'GEMINI_BLOCKED'
  | 'GEMINI_RATE_LIMITED'
  | 'GEMINI_TAB_CLOSED'
  | 'TAB_NAVIGATED'
  | 'TIMEOUT'
  | 'SELECTOR_FAILED'
  | 'INJECT_VERIFY_FAILED'
  | 'CANCELLED'
  | 'SECRET_DETECTED'
  | 'PAGE_UNRESPONSIVE'
  | 'ATTACHMENT_FAILED'
  | 'INVALID_UPLOAD_FILE'
  | 'UPLOAD_NOT_FOUND'
  | 'UPLOAD_EXPIRED'
  | 'UPLOAD_LIMIT_EXCEEDED'
  | 'UPLOAD_NOT_SUPPORTED'
  | 'UPLOAD_FAILED'
  | 'UPLOAD_TIMEOUT'
  | 'INTERNAL_ERROR';

export type GeminiAuthState =
  | 'READY'
  | 'LOADING'
  | 'UNAUTHENTICATED'
  | 'BLOCKED'
  | 'UNKNOWN';

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type GeminiWindowMode = 'visible' | 'popup' | 'background';

export interface BridgeConfig {
  autoLoopEnabled: boolean;
  newChatEachTime: boolean;
  preferPopup: boolean;
  accountIndex: number | null;
  reviewPrefix: string;
}

export const DEFAULT_CONFIG: BridgeConfig = {
  autoLoopEnabled: false,
  newChatEachTime: true,
  preferPopup: true,
  accountIndex: null,
  reviewPrefix: '请客观核查以下回答中的事实错误、逻辑漏洞与遗漏点：\n\n'
};

export interface SessionTask {
  route?: import('./conversation').GeminiRoute;
  autoClearOrphanDraft?: boolean;
  autoClearBlockedReason?: string;
  taskId: string;
  sourceTabId: number;
  conversationId: string;
  generationEpoch: number;
  prompt: string;
  trigger: 'slash' | 'review' | 'auto' | 'local_bridge';
  newChat: boolean;
  status: TaskStatus;
  geminiTabId: number | null;
  windowMode: GeminiWindowMode | null;
  modelLabel: string | null;
  timeoutMs: number;
  createdAt: number;
  startedAt: number | null;
  deadlineAt: number | null;
  dispatchedAt?: number | null;
  latestChunk: string;
  finalText: string | null;
  attachments?: AttachmentDescriptor[];
  attachmentStatus?: AttachmentStatus;
  attachmentError?: string | null;
  errorCode: BridgeErrorCode | null;
  errorMessage: string | null;
}

export interface SessionQueueState {
  version: 1;
  generationEpoch: number;
  activeTask: SessionTask | null;
  queue: SessionTask[];
  lastCompletedTask: SessionTask | null;
}

export interface LocalBridgeConfig {
  enabled: boolean;
  wsUrl: string;
  token: string;
}

export const DEFAULT_LOCAL_BRIDGE_CONFIG: LocalBridgeConfig = {
  enabled: false,
  wsUrl: 'ws://127.0.0.1:18765/ws',
  token: ''
};

export interface LocalBridgeStatus {
  enabled: boolean;
  connected: boolean;
  stale?: boolean;
  wsUrl: string;
  lastError: string | null;
  activeTaskId: string | null;
  queueLength: number;
}

export const LOCAL_BRIDGE_SOURCE_TAB_ID = -1;
export const SESSION_STATE_KEY = 'geminiBridgeSessionState';
export const CONFIG_STORAGE_KEY = 'geminiBridgeConfig';
export const LOCAL_BRIDGE_CONFIG_KEY = 'geminiBridgeLocalConfig';
export const WATCHDOG_ALARM_NAME = 'geminiBridgeWatchdog';
export const LOCAL_BRIDGE_ALARM_NAME = 'geminiBridgeLocalReconnect';

export type BridgeCommand =
  | { type: 'GET_GEMINI_TASK' }
  | {
      type: 'SUBMIT_TASK';
      payload: {
        conversationId: string;
        prompt: string;
        trigger: 'slash' | 'review' | 'auto';
        newChat: boolean;
        accountIndex?: number | null;
        preferPopup?: boolean;
      };
    }
  | {
      type: 'CANCEL_TASK';
      payload: { taskId: string };
    }
  | {
      type: 'EMERGENCY_STOP';
      payload?: { conversationId?: string };
    }
  | {
      type: 'GEMINI_STARTED';
      payload: { taskId: string; modelLabel: string };
    }
  | {
      type: 'GEMINI_CHUNK';
      payload: {
        taskId: string;
        text: string;
        diagnostics?: CompletionGateDiagnostics;
      };
    }
  | {
      type: 'GEMINI_DONE';
      payload: {
        taskId: string;
        conversationId?: string;
        finalText: string;
        attachments?: AttachmentPayload[];
        attachmentStatus?: AttachmentStatus;
        attachmentError?: string;
      };
    }
  | {
      type: 'GEMINI_ERROR';
      payload: {
        taskId: string;
        code: BridgeErrorCode;
        message: string;
        phase?: DeliveryPhase;
        diagnostics?: Record<string, unknown>;
      };
    }
  | {
      type: 'GEMINI_DRAFT_AUDIT';
      payload: {
        taskId: string;
        audit: DraftAuditEvent;
      };
    }
  | {
      type: 'GEMINI_CONVERSATION';
      payload: { taskId: string; conversationId: string };
    }
  | {
      type: 'EXECUTE_ON_GEMINI' | 'EXECUTE_FIXED_V2';
      payload: {
        taskId: string;
        route?: import('./conversation').GeminiRoute;
        autoClearOrphanDraft?: boolean;
        autoClearBlockedReason?: string;
        prompt: string;
        newChat: boolean;
        timeoutMs?: number;
        files?: import('./attachments').UploadTransferPayload[];
      };
    }
  | {
      type: 'ABORT_ON_GEMINI';
      payload: { taskId: string; force?: boolean };
    }
  | {
      type: 'GET_MY_TAB_ID';
    }
  | {
      type: 'GET_LOCAL_BRIDGE_STATUS';
    }
  | {
      type: 'UPDATE_LOCAL_BRIDGE_CONFIG';
      payload: LocalBridgeConfig;
    };
