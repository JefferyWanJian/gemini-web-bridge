import type { AttachmentPayload } from '../../shared/attachments';
import type { BridgeErrorCode } from '../../shared/types';

export type GeminiTaskOutcome =
  | {
      ok: true;
      conversationId?: string;
      finalText: string;
      attachments: AttachmentPayload[];
      attachmentError?: string;
    }
  | {
      ok: false;
      code: BridgeErrorCode;
      message: string;
      diagnostics?: Record<string, unknown>;
    };

export type GeminiTaskBeginDecision =
  | { action: 'start' }
  | { action: 'duplicate_active' }
  | { action: 'replay'; outcome: GeminiTaskOutcome };

/**
 * Prevents duplicate generation when the same EXECUTE_ON_GEMINI task is
 * delivered twice (e.g. extension reconnect, retry after a lost response, or
 * service-worker recovery). Recent outcomes are cached so a replayed task is
 * answered from the cached result instead of re-running Gemini.
 */
export class GeminiTaskTracker {
  private activeTaskId: string | null = null;
  private readonly recent = new Map<string, GeminiTaskOutcome>();
  private readonly order: string[] = [];

  constructor(private readonly maxRecent: number = 8) {}

  get active(): string | null {
    return this.activeTaskId;
  }

  begin(taskId: string): GeminiTaskBeginDecision {
    if (this.activeTaskId === taskId) {
      return { action: 'duplicate_active' };
    }
    const cached = this.recent.get(taskId);
    if (cached) {
      return { action: 'replay', outcome: cached };
    }
    this.activeTaskId = taskId;
    return { action: 'start' };
  }

  finish(taskId: string, outcome: GeminiTaskOutcome): void {
    if (this.activeTaskId === taskId) {
      this.activeTaskId = null;
    }
    if (this.recent.has(taskId)) {
      this.recent.delete(taskId);
      const idx = this.order.indexOf(taskId);
      if (idx !== -1) this.order.splice(idx, 1);
    }
    this.recent.set(taskId, outcome);
    this.order.push(taskId);
    while (this.order.length > this.maxRecent) {
      const oldest = this.order.shift();
      if (oldest) this.recent.delete(oldest);
    }
  }

  clearActive(taskId: string): void {
    if (this.activeTaskId === taskId) {
      this.activeTaskId = null;
    }
  }
}
