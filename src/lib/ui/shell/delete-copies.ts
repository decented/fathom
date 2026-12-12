import type { Snapshot } from '../../core';
import { t, type MessageId } from '../t';

/**
 * The sentence a delete confirmation adds about copies that may stay behind (spec 05 §7: removal in mode 2 is best effort, a relay or media server may ignore it or keep a copy). It is said while this family sends to relays
 * (mode 2) and during the 30 days after it left mode 2, when this device still holds the relays it left (`leftRelays`, known only on the device and profile that made the switch). In plain mode 1 nothing was ever sent, so
 * nothing is said. With no media server named no photo or recording was sent, so only relays are named. With no snapshot nothing is claimed.
 */
export function deleteCopiesKey(snapshot: Pick<Snapshot, 'ledger'> | null, leftRelays: number, solo = false): MessageId | null {
  if (!snapshot) return null;
  const storage = snapshot.ledger.record.storage;
  if (storage.mode === 1 && leftRelays === 0) return null;
  const relaysOnly = storage.mode === 2 && storage.media.length === 0;
  // A solo adult has no "family" in their words (spec 13): the same sentence, in the solo catalogue.
  if (solo) return relaysOnly ? 'solo.delete.copiesRelays' : 'solo.delete.copies';
  return relaysOnly ? 'delete.copiesRelays' : 'delete.copies';
}

/** The note to show under a delete confirmation, or undefined. Read from the open profile's session when the dialog opens: what a switch left is not a reactive value, and the dialog is short-lived. */
export function deleteCopiesNote(session: { snapshot(): Pick<Snapshot, 'ledger'> | null; leftRelays(): readonly unknown[] } | null, solo = false): string | undefined {
  const key = deleteCopiesKey(session?.snapshot() ?? null, session?.leftRelays().length ?? 0, solo);
  return key ? t(key) : undefined;
}
