import type { Fathom, KeyStore } from '../core';
import { readSealedJson, SYNC_AGAIN_NAME, writeSealedJson } from './key-names';

// Spec 05 §1: what was written while sync was off is in no queue. Once this device has taken a version that turned sync on again, everything it holds is put in the outbox, whoever's profile it is,
// a child's too. The sealed note names the version it was done for, and is written when it is done: a stop in between only means that it is done over, and a row that is there already is left as it is.

/** Whether it is done for the version `on`; false when it couldn't be finished now. */
export async function queueInBetween(core: Fathom, ks: KeyStore, on: string, live: () => boolean): Promise<boolean> {
  if ((await readSealedJson(ks, SYNC_AGAIN_NAME))?.['record'] === on) return true;
  for (;;) {
    const record = core.snapshot()?.ledger.record;
    if (!live() || !record || record.storage.mode !== 2) return false;
    const step = await core.seedOutboxHistory({ expectedRecord: record.eventId, maxRows: 1024 });
    // The record moved on meanwhile: carried on under the newer one.
    if (step.kind === 'refused' && step.reason === 'stale-record') continue;
    if (step.kind === 'refused') { if (step.reason !== 'closed' && step.reason !== 'not-writer' && step.reason !== 'not-mode2') throw new Error(`what was written while sync was off could not be queued: ${step.reason}`); return false; }
    if (!step.more) break;
    if (step.inserted.events + step.inserted.blobs === 0) throw new Error('what was written while sync was off could not be queued: no progress');
  }
  if (!live()) return false;
  await writeSealedJson(ks, SYNC_AGAIN_NAME, { v: 1, record: on });
  return true;
}
