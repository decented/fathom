import { HEX32 } from '../bytes';
import { isPlainObject } from '../facts/content';
import { liveBinding } from '../keys/device-root';
import { itemKey } from '../model/context';
import type { Snapshot } from '../pipeline/rebuild';
import type { SaveRequest } from '../pipeline/save';

/** A device-signed message, opened only through the addressed guardian's identity signer. */
export interface ConcernNote {
  entry: string;
  note: string;
}
export function isConcernNote(value: unknown): value is ConcernNote {
  return (
    isPlainObject(value) &&
    Object.keys(value).length === 2 &&
    typeof value.entry === 'string' &&
    HEX32.test(value.entry) &&
    typeof value.note === 'string' &&
    value.note.trim().length > 0 &&
    value.note.length <= 500
  );
}

export type ConcernDecision =
  | { kind: 'discard' | 'already-filed' }
  | { kind: 'await-binding'; device: string }
  | { kind: 'await-entry'; child: string; entry: string }
  | { kind: 'file'; request: SaveRequest };

/** Called under the writer lock. Use the sender's live binding to select the vault. */
export function judgeConcern(
  snap: Snapshot,
  guardian: string,
  readerDevice: string,
  sender: string,
  value: ConcernNote,
): ConcernDecision {
  const record = snap.ledger.record;
  if (!isConcernNote(value) || !record.guardians.some((g) => g.pubkey === guardian)) return { kind: 'discard' };
  if (!snap.ledger.devices.has(readerDevice) && !snap.ledger.conflicts.has(readerDevice))
    return { kind: 'await-binding', device: readerDevice };
  if (!liveBinding(snap, readerDevice, guardian)) return { kind: 'discard' };
  const binding = snap.ledger.devices.get(sender);
  if (snap.ledger.conflicts.has(sender) || (binding && binding.cut !== null)) return { kind: 'discard' };
  if (!binding) return { kind: 'await-binding', device: sender };
  const child = binding.person;
  if (!record.children.some((c) => c.pubkey === child)) return { kind: 'discard' };
  const entry = snap.model.items.get(itemKey(child, value.entry, 'entry'))?.result.state;
  if (!entry) return { kind: 'await-entry', child, entry: value.entry };
  if (
    entry.tombstoned ||
    entry.fields.mode !== 'guided_ai' ||
    snap.ledger.facts.get(entry.creatorFactId)?.author !== sender
  )
    return { kind: 'discard' };
  // One marker per child entry across devices. A tombstone also settles repeats.
  if (snap.model.items.has(itemKey(child, value.entry, 'entry.concern'))) return { kind: 'already-filed' };
  return {
    kind: 'file',
    request: {
      vaultOwner: child,
      tierName: 'keepers',
      content: {
        type: 'entry.concern',
        op: 'create',
        item: value.entry,
        set: { entry: value.entry, note: value.note },
      },
    },
  };
}
