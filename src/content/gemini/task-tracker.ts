import type { AttachmentPayload } from '../../shared/attachments';
import type { AttachmentStatus, BridgeErrorCode, DeliveryPhase } from '../../shared/types';

export type GeminiTaskOutcome =
  | {
      ok: true;
      conversationId?: string;
      finalText: string;
      attachments: AttachmentPayload[];
      attachmentStatus?: AttachmentStatus;
      attachmentError?: string;
    }
  | {
      ok: false;
      code: BridgeErrorCode;
      message: string;
      phase?: DeliveryPhase;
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
  private activeStartedAt: number | null = null;
  private activeTtlMs: number | null = null;
  private readonly recent = new Map<string, GeminiTaskOutcome>();
  private readonly order: string[] = [];

  constructor(
    private readonly maxRecent: number = 8,
    private readonly defaultTtlMs: number = 630_000
  ) {}

  get active(): string | null {
    this.reclaimIfExpired();
    return this.activeTaskId;
  }

  reclaimIfExpired(nowMs: number = Date.now()): string | null {
    if (
      this.activeTaskId !== null &&
      this.activeStartedAt !== null &&
      this.activeTtlMs !== null &&
      nowMs >= this.activeStartedAt + this.activeTtlMs
    ) {
      const expiredId = this.activeTaskId;
      this.activeTaskId = null;
      this.activeStartedAt = null;
      this.activeTtlMs = null;
      return expiredId;
    }
    return null;
  }

  getActiveState(nowMs: number = Date.now()): {
    activeTaskId: string | null;
    activeAgeMs: number | null;
    activeTtlMs: number | null;
  } {
    this.reclaimIfExpired(nowMs);
    return {
      activeTaskId: this.activeTaskId,
      activeAgeMs: this.activeStartedAt === null ? null : Math.max(0, nowMs - this.activeStartedAt),
      activeTtlMs: this.activeTtlMs
    };
  }

  begin(
    taskId: string,
    ttlMs: number = this.defaultTtlMs,
    nowMs: number = Date.now()
  ): GeminiTaskBeginDecision {
    this.reclaimIfExpired(nowMs);
    if (this.activeTaskId === taskId) {
      return { action: 'duplicate_active' };
    }
    const cached = this.recent.get(taskId);
    if (cached) {
      return { action: 'replay', outcome: cached };
    }
    this.activeTaskId = taskId;
    this.activeStartedAt = nowMs;
    this.activeTtlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : this.defaultTtlMs;
    return { action: 'start' };
  }

  finish(taskId: string, outcome: GeminiTaskOutcome): void {
    if (this.activeTaskId === taskId) {
      this.activeTaskId = null;
      this.activeStartedAt = null;
      this.activeTtlMs = null;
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

  clearActive(taskId: string, force = false): void {
    if (force || this.activeTaskId === taskId) {
      this.activeTaskId = null;
      this.activeStartedAt = null;
      this.activeTtlMs = null;
    }
  }
}
