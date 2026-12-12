import type { FiniteFactReceive, FiniteFactResumeResult, OpenFiniteFactReceiveOptions } from '../core/sync/finite-receive-types';
import type { FiniteReceiveCoreOperation } from './finite-receive';
import type { Timers } from './runtime-ports';

/** Spec 05 §6: the Core admits one finite receive at a time and refuses another opener as busy at once. Page-side openers
 * (the live lane per batch, and every ingress operation) wait for it to be free instead, polling every 250 ms, bounded. */
export const RECEIVE_POLL_MS = 250;
export const RECEIVE_WAIT_MS = 60_000;

/** Ingress openers currently waiting on a Core; the live lane gives them the next turn (its holds are per batch and short). */
const waiting = new WeakMap<object, number>();
export const receiveWaiters = (core: object): number => waiting.get(core) ?? 0;

/** Open the Core's finite receive, waiting while it is busy (until `signal` aborts or the bound passes; the last refusal is returned).
 * `yieldTo` (the live lane) also waits while an ingress opener is waiting, so catch-up and repair are never starved by live batches. */
export async function openWhenFree<R extends { kind: string; reason?: string }>(core: object, open: (options: OpenFiniteFactReceiveOptions) => Promise<R>,
  options: OpenFiniteFactReceiveOptions, timers: Timers, settings: { yieldTo?: boolean; waitMs?: number } = {}): Promise<R | null> {
  const signal = options.signal, attempts = Math.max(1, Math.ceil((settings.waitMs ?? RECEIVE_WAIT_MS) / RECEIVE_POLL_MS));
  let counted = false;
  try {
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) return null;
      const yielding = settings.yieldTo === true && receiveWaiters(core) > 0;
      if (!yielding) {
        const opened = await open(options);
        if (opened.kind !== 'refused' || opened.reason !== 'busy') return opened;
        if (attempt + 1 >= attempts) return opened;
        if (!settings.yieldTo && !counted) { counted = true; waiting.set(core, receiveWaiters(core) + 1); }
      } else if (attempt + 1 >= attempts) return null;
      await new Promise<void>(resolve => {
        let off = (): void => {};
        const done = (): void => { signal?.removeEventListener('abort', done); off(); resolve(); };
        off = timers.schedule(RECEIVE_POLL_MS, done);
        signal?.addEventListener('abort', done, { once: true });
      });
    }
  } finally {
    if (counted) { const left = receiveWaiters(core) - 1; if (left > 0) waiting.set(core, left); else waiting.delete(core); }
  }
}

/** Spec 05 §6 (M4 task 12c): an ingress operation holds the Core's one finite receive only while it ingests. Having parked it (while it waits on
 * the network), it takes it back before its next ingest, waiting as an opener does (and counted as a waiter, so the live lane lets it go first). */
export function resumeWhenFree(core: object, operation: Pick<FiniteFactReceive, 'resume'>, signal: AbortSignal | undefined, timers: Timers): Promise<FiniteFactResumeResult> {
  return openWhenFree(core, () => operation.resume(), signal ? { signal } : {}, timers).then(resumed => resumed ?? { kind: 'refused', reason: 'cancelled' });
}
/** A finite receive as the receive facility sees it: no inventory or reconciliation, and a resume that waits for the Core's admission to be free. */
export function parkingReceive(core: object, operation: FiniteFactReceive, signal: AbortSignal | undefined, timers: Timers): FiniteReceiveCoreOperation {
  return Object.freeze({ query: operation.query, signal: operation.signal, ingest: (wire: string) => operation.ingest(wire), cancel: () => operation.cancel(),
    park: () => operation.park(), resume: () => resumeWhenFree(core, operation, signal, timers) });
}
