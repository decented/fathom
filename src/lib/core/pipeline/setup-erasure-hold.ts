import { clampCreatedAt } from '../events/fact-event';
import type { Snapshot } from './rebuild';

/**
 * Local, unsealed and never exported (spec 02 §3, decided 2026-11-10): the source of a confirmed device set-up has not yet delivered its packet, so deletion settling
 * writes no new erasure barrier (05 §7) here. The set-up packet holds on any barrier, so one written between the binding and the packet would leave the new device
 * bound and never sent its data. Same pattern as the restore marker: `settle` skips `applyDeletions` while any marker stands, and the tombstone's own hold (judged from
 * `storedAt`) keeps counting, so the erasure comes with the first settle after the last marker has gone.
 *
 * The name carries the new device's key and the value the time of confirmation, committed in the one transaction that binds the device. `settle` drops the marker, in its
 * own commit, as soon as the device has what was sent (it has written an accepted fact of its own), has been cut, or has no binding (the test that retires its set-up
 * journal), and in any case `SETUP_ERASURE_HOLD_SECONDS` after confirmation: a deletion the person asked for never waits indefinitely on a silent device. If that ends the hold
 * before the packet is read, the packet then refuses `unsupported-history` and the screen says to remove the device and add it again.
 *
 * Both times go through `clampCreatedAt`, so they would follow the latest relay time if the caller passed one. As built (10 November) nothing outside the tests records a
 * latest relay time, so the hold runs on the device's wall clock, the same trust the tombstones' own 7-day hold places on it: a clock set forward can end it early, and one
 * set back can stretch it (review V-setup-clock F-01, accepted).
 */
export const SETUP_ERASURE_HOLD_PREFIX = 'setup-erasure-hold:';
export const SETUP_ERASURE_HOLD_SECONDS = 86_400;
export const SETUP_ERASURE_HOLD_LIMIT = 1024;
export const setupErasureHoldName = (device: string): string => SETUP_ERASURE_HOLD_PREFIX + device;
/** The marker's value: confirmation's time on the relay-clamped clock. */
export const setupErasureHoldValue = (nowSec: number, latestRelaySec: number | null): string => String(clampCreatedAt(nowSec, latestRelaySec));

/** Whether erasure is held on this snapshot, and which stored markers it releases. More markers than the page holds are never released; a value that isn't a time counts as run out. */
export function setupErasureHolds(markers: Readonly<{ names: readonly string[]; values: readonly (string | null)[]; more: boolean }>, snapshot: Snapshot,
  nowSec: number, latestRelaySec: number | null): { holding: boolean; release: string[] } {
  const release: string[] = [], clock = clampCreatedAt(nowSec, latestRelaySec); let holding = markers.more, writers: Set<string> | null = null;
  markers.names.forEach((name, index) => {
    const device = name.slice(SETUP_ERASURE_HOLD_PREFIX.length), binding = snapshot.ledger.devices.get(device), raw = markers.values[index] ?? null;
    const since = raw !== null && /^\d{1,16}$/.test(raw) ? Number(raw) : null;
    writers ??= new Set([...snapshot.ledger.facts.values()].filter(fact => snapshot.model.acceptedFactIds.has(fact.id)).map(fact => fact.author));
    if (!binding || binding.cut !== null || binding.cuts.length > 0 || writers.has(device) || since === null || clock >= since + SETUP_ERASURE_HOLD_SECONDS) release.push(name); else holding = true;
  });
  return { holding, release };
}
