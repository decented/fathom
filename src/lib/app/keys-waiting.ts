import type { Snapshot } from '../core';

/** A rotation's keys (04 §6) that may not have reached the family's devices. 'catching-up': this device can't prove it yet, and it clears when the device catches up. 'cannot-send': its
 * store is too large or can't be used, and that won't change by waiting, so another device has to send them. */
export type KeysWaiting = 'catching-up' | 'cannot-send';

/** What a fan-out's or a publication's refusal means for those keys. Null for a refusal that passes by itself (busy, a stale record, a closed session) or says nothing about them (this device holds no root). */
export function keysWaitingFor(reason: string): KeysWaiting | null {
  if (reason === 'state-not-ready' || reason === 'missing-keys') return 'catching-up';
  if (reason === 'scope-too-large' || reason === 'invalid-local-state') return 'cannot-send';
  return null;
}
export const worseKeysWaiting = (a: KeysWaiting | null, b: KeysWaiting | null): KeysWaiting | null => a === 'cannot-send' || b === 'cannot-send' ? 'cannot-send' : a ?? b;

/** Only a removal rotates keys, so without a removed device there is nothing to tell. */
export const hasRemovedDevice = (snapshot: Pick<Snapshot, 'ledger'>): boolean => {
  for (const binding of snapshot.ledger.devices.values()) if (binding.cut !== null || binding.cuts.length > 0) return true;
  return false;
};
