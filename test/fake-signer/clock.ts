import type { Clock } from '../../src/lib/core/ports';

/**
 * A hand-wound clock for the fake signer (spec 16 §1: no real timers in tests). Time moves only when a test calls
 * `advance`, and timers scheduled on it fire in order as it passes them.
 */
export interface FakeClock extends Clock {
  nowMs(): number;
  /** Schedule `fn` after `ms` of fake time; returns a cancel function. */
  schedule(ms: number, fn: () => void): () => void;
  /** Move time on by `ms`, firing every due timer in order, then let promise callbacks settle. */
  advance(ms: number): Promise<void>;
}

export function fakeClock(startMs = 1_700_000_000_000): FakeClock {
  let now = startMs;
  let nextId = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();

  /** Let queued promise callbacks run (microtasks only, no real timer). */
  async function settle(): Promise<void> {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }

  return {
    nowMs: () => now,
    nowSeconds: () => Math.floor(now / 1000),
    schedule(ms, fn) {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return () => {
        timers.delete(id);
      };
    },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        let dueId = -1;
        let dueAt = Infinity;
        for (const [id, t] of timers) {
          if (t.at <= target && t.at < dueAt) {
            dueAt = t.at;
            dueId = id;
          }
        }
        if (dueId < 0) break;
        const t = timers.get(dueId)!;
        timers.delete(dueId);
        now = Math.max(now, t.at);
        t.fn();
        await settle();
      }
      now = target;
      await settle();
    },
  };
}
