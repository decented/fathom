import { parseWire, verifySignedEvent, type KeyStore } from '../core';
import { OLD_RELAY_REPAIR_DAYS, peekStorageMode, peekStorageTransitions } from './storage-mode';

// The relays a storage change left (spec 05 §1: "A record version that changes `storage` is published to the old and the new relays, and the old ones stay in repair
// for 30 days"). The switch notes them, sealed, with the time of the change (`storage-mode.ts`); this reads them for the sync lanes. Loaded lazily by the Runtime.

/** One change still in repair: the record version that made it, the relays it left, and until when (seconds). */
export interface OldRelayNote { record: string; relays: string[]; until: number }

/**
 * The changes of the last 30 days that left relays behind, oldest first. A change being signed right now counts too, from its sealed progress, so its record version
 * reaches the old relays as soon as it is accepted, before the switch has written its note. Unreadable values read as none: losing an old relay's repair never stops sync.
 */
export async function readOldRelays(ks: KeyStore, nowSeconds: number): Promise<OldRelayNote[]> {
  const span = OLD_RELAY_REPAIR_DAYS * 86_400;
  // The progress first, then the notes: the switch writes its note before it deletes its progress, so a read between the two still sees one of them.
  const progress = await peekStorageMode(ks);
  const notes: OldRelayNote[] = (await peekStorageTransitions(ks, nowSeconds)).map((t) => ({ record: t.record, relays: [...t.relays], until: t.at + span }));
  if (progress?.previous?.mode === 2 && progress.previous.relays.length > 0 && progress.record?.wire) {
    let id: string | null = null;
    try { id = verifySignedEvent(parseWire(progress.record.wire))?.id ?? null; } catch { id = null; }
    if (id !== null && !notes.some((note) => note.record === id)) notes.push({ record: id, relays: [...progress.previous.relays], until: nowSeconds + span });
  }
  return notes;
}
