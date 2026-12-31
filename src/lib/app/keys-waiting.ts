import type { Snapshot } from '../core';
import { removedHere, removedUnbound } from '../core/bindings/signer-only';

/** A rotation's keys (04 §6) that may not have reached the family's devices. 'catching-up': this device can't prove it yet, and it clears when the device catches up. 'cannot-send': its
 * store is too large or can't be used, and that won't change by waiting, so another device has to send them. 'too-large': its store is past the size a delivery's proof can take in, which stops
 * every delivery and not only a rotation's, so it is told whether or not a device was removed; after a removal it reads as 'cannot-send', which also says what the removed device can do. */
export type KeysWaiting = 'catching-up' | 'cannot-send' | 'too-large';
/** This device refused keys sent to it because its own store is past that size. '-removed': a device has been removed, so what is written without the new keys may still be read there. */
export type KeysRefused = 'too-large' | 'too-large-removed';

/** What a fan-out's or a publication's refusal means for those keys. Null for a refusal that passes by itself (busy, a stale record, a closed session) or says nothing about them (this device holds no root). */
export function keysWaitingFor(reason: string): KeysWaiting | null {
  if (reason === 'state-not-ready' || reason === 'missing-keys') return 'catching-up';
  if (reason === 'scope-too-large') return 'too-large';
  if (reason === 'invalid-local-state') return 'cannot-send';
  return null;
}
export const worseKeysWaiting = (a: KeysWaiting | null, b: KeysWaiting | null): KeysWaiting | null =>
  a === 'too-large' || b === 'too-large' ? 'too-large' : a === 'cannot-send' || b === 'cannot-send' ? 'cannot-send' : a ?? b;
/** What is shown of it. Only a removal rotates keys, so without a removed device only a store that is too large is told: it stops the keys of a new device or member too. */
export const shownKeysWaiting = (why: KeysWaiting | null, removed: boolean): KeysWaiting | null => why === 'too-large' ? removed ? 'cannot-send' : why : removed ? why : null;

export const hasRemovedDevice = (snapshot: Pick<Snapshot, 'ledger'>): boolean => {
  return [...snapshot.ledger.devices.keys()].some((device) => removedHere(snapshot.ledger, device)) || removedUnbound(snapshot.ledger).length > 0;
};
