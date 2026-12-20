// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { GeminiTaskTracker } from '../../../src/content/gemini/task-tracker';

describe('GeminiTaskTracker idempotency', () => {
  it('treats duplicate EXECUTE for the active task as duplicate_active instead of restarting', () => {
    const tracker = new GeminiTaskTracker();
    expect(tracker.begin('task_1')).toEqual({ action: 'start' });
    expect(tracker.active).toBe('task_1');
    expect(tracker.begin('task_1')).toEqual({ action: 'duplicate_active' });
    expect(tracker.active).toBe('task_1');
  });

  it('replays cached completion/error for repeated task ids without regenerating', () => {
    const tracker = new GeminiTaskTracker();
    tracker.begin('task_2');
    tracker.finish('task_2', {
      ok: true,
      finalText: 'done',
      attachments: [{ filename: 'a.txt', mimeType: 'text/plain', size: 1, base64: 'YQ==' }]
    });
    expect(tracker.active).toBeNull();
    expect(tracker.begin('task_2')).toEqual({
      action: 'replay',
      outcome: {
        ok: true,
        finalText: 'done',
        attachments: [{ filename: 'a.txt', mimeType: 'text/plain', size: 1, base64: 'YQ==' }]
      }
    });

    tracker.begin('task_3');
    tracker.finish('task_3', { ok: false, code: 'PAGE_UNRESPONSIVE', message: 'page stuck' });
    expect(tracker.begin('task_3')).toEqual({
      action: 'replay',
      outcome: { ok: false, code: 'PAGE_UNRESPONSIVE', message: 'page stuck' }
    });
  });

  it('keeps a new active task intact when an aborted old task finishes or replays', () => {
    const tracker = new GeminiTaskTracker();
    expect(tracker.begin('old_task')).toEqual({ action: 'start' });
    expect(tracker.begin('new_task')).toEqual({ action: 'start' });
    expect(tracker.active).toBe('new_task');

    // The previous task aborts after the new task already became active.
    tracker.finish('old_task', { ok: false, code: 'CANCELLED', message: 'aborted' });
    expect(tracker.active).toBe('new_task');
    expect(tracker.begin('new_task')).toEqual({ action: 'duplicate_active' });

    // Replaying the cached old outcome must not overwrite the current active task.
    const replay = tracker.begin('old_task');
    expect(replay).toMatchObject({ action: 'replay' });
    expect(tracker.active).toBe('new_task');
    expect(tracker.begin('new_task')).toEqual({ action: 'duplicate_active' });
  });

  it('starts a new task, clears active on abort, and bounds cached results', () => {
    const tracker = new GeminiTaskTracker(2);
    expect(tracker.begin('task_a')).toEqual({ action: 'start' });
    expect(tracker.begin('task_b')).toEqual({ action: 'start' });
    expect(tracker.active).toBe('task_b');
    tracker.clearActive('task_b');
    expect(tracker.active).toBeNull();

    tracker.begin('task_b');
    tracker.finish('task_b', { ok: true, finalText: 'b', attachments: [] });
    tracker.begin('task_c');
    tracker.finish('task_c', { ok: true, finalText: 'c', attachments: [] });
    tracker.begin('task_d');
    tracker.finish('task_d', { ok: true, finalText: 'd', attachments: [] });
    // Oldest cached outcome (task_b) is evicted; task_c/task_d remain replayable.
    expect(tracker.begin('task_b')).toEqual({ action: 'start' });
    tracker.clearActive('task_b');
    expect(tracker.begin('task_c')).toMatchObject({ action: 'replay' });
    expect(tracker.begin('task_d')).toMatchObject({ action: 'replay' });
  });
});
