import type { SchedulerState } from '../../app/scheduler';
import type { SyncStatusState } from '../../app/sync-status';

// The header's sync indicator (spec 15 §1): synced, syncing, offline with the count waiting, or a problem. Derived from the scheduler's
// waiting state and, with relays, from what Settings, Sync is told of the queue: "Up to date" only once a relay was read and nothing is left to send. An unavailable
// backend is known from the accepted record without observing or contacting any relay.

export type SyncIndicator = { kind: 'unknown' } | { kind: 'unavailable' } | { kind: 'synced' } | { kind: 'syncing' } | { kind: 'offline'; count: number } | { kind: 'problem' } | { kind: 'unchecked' } | { kind: 'unsent' };
/** What is known of sending: nothing (not read yet, or a tab that only reads), no relay read yet since the app opened, something that can't be sent as it is, something still to send, or all sent. */
export interface Sending { readonly state: 'unknown' | 'unchecked' | 'refused' | 'unsent' | 'sent'; readonly count: number }

export function sendingOf(status: SyncStatusState): Sending {
  if (status.kind !== 'ready' || status.readOnly) return { state: 'unknown', count: 0 };
  const { queue, transport } = status, count = queue.unsent;
  if (queue.refused > 0 || transport.wrapBlocker || transport.keysWaiting === 'cannot-send' || transport.keysWaiting === 'too-large') return { state: 'refused', count };
  if (count > 0 || transport.wrapsUnsent || transport.keysWaiting) return { state: 'unsent', count };
  return { state: transport.checks.some((check) => check.checkedAtSec !== null) ? 'sent' : 'unchecked', count };
}

export function syncIndicator(s: SchedulerState | null, signerNeedsTap = false, mode?: 1 | 2 | 3, keysPending = false, sending: Sending = { state: 'unknown', count: 0 }): SyncIndicator {
  // Work waits for a tap (01 §2): only the person can move it on, so it opens the sync panel too, under the frame's button.
  if (signerNeedsTap) return { kind: 'problem' };
  if (mode === 3) return { kind: 'unavailable' };
  if (s === null) return { kind: 'unknown' };
  // A refusal, a signer that cannot be reached or one that needs pairing again needs the person: it opens the sync panel (15 §6).
  if (s.waiting.some((w) => w.reason === 'signer-refused' || w.reason === 'cant-reach-signer' || w.reason === 'needs-signer' || w.reason === 'no-guardian-link')) return { kind: 'problem' };
  if (mode === 2 && sending.state === 'refused') return { kind: 'problem' };
  if (s.offline) return { kind: 'offline', count: mode === 2 ? Math.max(s.waiting.length, sending.count) : s.waiting.length };
  // A sleeping signer answers on its own time (spec 03 §3): work is in flight, not a fault.
  // Nor are keys that are still to come or to go (04 §5): the sync panel says whose.
  if (s.busy || s.waiting.length > 0 || keysPending) return { kind: 'syncing' };
  if (mode === 2 && sending.state !== 'sent' && sending.state !== 'refused') return { kind: sending.state };
  return { kind: 'synced' };
}
