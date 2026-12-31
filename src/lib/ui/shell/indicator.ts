import type { SchedulerState } from '../../app/scheduler';

// The header's sync indicator (spec 15 §1): synced, syncing, offline with the count waiting, or a problem. Derived from the scheduler's
// waiting state. The success label describes local work. An unavailable backend is known from the
// accepted record without observing or contacting any relay.

export type SyncIndicator = { kind: 'unknown' } | { kind: 'unavailable' } | { kind: 'synced' } | { kind: 'syncing' } | { kind: 'offline'; count: number } | { kind: 'problem' };

export function syncIndicator(s: SchedulerState | null, signerNeedsTap = false, mode?: 1 | 2 | 3, keysPending = false): SyncIndicator {
  // Work waits for a tap (01 §2): only the person can move it on, so it opens the sync panel too, under the frame's button.
  if (signerNeedsTap) return { kind: 'problem' };
  if (mode === 3) return { kind: 'unavailable' };
  if (s === null) return { kind: 'unknown' };
  // A refusal, a signer that cannot be reached or one that needs pairing again needs the person: it opens the sync panel (15 §6).
  if (s.waiting.some((w) => w.reason === 'signer-refused' || w.reason === 'cant-reach-signer' || w.reason === 'needs-signer' || w.reason === 'no-guardian-link')) return { kind: 'problem' };
  if (s.offline) return { kind: 'offline', count: s.waiting.length };
  // A sleeping signer answers on its own time (spec 03 §3): work is in flight, not a fault.
  // Nor are keys that are still to come or to go (04 §5): the sync panel says whose.
  if (s.busy || s.waiting.length > 0 || keysPending) return { kind: 'syncing' };
  return { kind: 'synced' };
}
