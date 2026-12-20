import type { AttachmentPayload } from './attachments';
import { BridgeErrorCode } from './types';

export type DaemonToExtensionMessage =
  | {
      type: 'HELLO_ACK';
      serverVersion: string;
    }
  | {
      type: 'ASK_GEMINI';
      requestId: string;
      prompt: string;
      newChat: boolean;
      accountIndex?: number | null;
      preferPopup?: boolean;
    }
  | {
      type: 'CANCEL_REQUEST';
      requestId: string;
    }
  | {
      type: 'PING';
      ts: number;
    };

export type ExtensionToDaemonMessage =
  | {
      type: 'HELLO';
      extensionVersion: string;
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
    }
  | {
      type: 'TASK_DONE';
      requestId: string;
      taskId: string;
      finalText: string;
      modelLabel: string | null;
      attachments?: AttachmentPayload[];
    }
  | {
      type: 'TASK_ERROR';
      requestId: string;
      taskId: string | null;
      code: BridgeErrorCode;
      message: string;
    }
  | {
      type: 'STATUS_REPORT';
      activeTaskId: string | null;
      queueLength: number;
    }
  | {
      type: 'PONG';
      ts: number;
    };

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
