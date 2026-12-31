import { batchCadence, countedContent, notWaiting, type FactStatus, type Snapshot } from '../core';
import { npubShort } from './people';
import { perSnapshotArgs } from './shared';

// The sync panel's local half (spec 15 §6, as it reads in storage mode 1): what is waiting, what is unconfirmed, when the
// next batch is due, and bindings in conflict. Relay and outbox state join in M4. Pure.

/** What a parked fact is waiting for, in the spec 15 §6 words. `beyond-cut` is hidden and not tried again, though it stays stored; the rest wait or were refused. */
export type ParkedGroup = 'binding' | 'keys' | 'newer-version' | 'unknown-tier' | 'beyond-cut' | 'refused' | 'waiting-item';

/** Display order of the groups. */
export const PARKED_GROUPS: readonly ParkedGroup[] = ['binding', 'keys', 'newer-version', 'unknown-tier', 'waiting-item', 'beyond-cut', 'refused'];

export interface SyncPanel {
  /** Spec 01 §3: the family's storage mode. */
  storageMode: 1 | 2 | 3;
  /** Facts that cannot count yet or at all, by what they wait for; groups with a count of zero are left out. A `device.session` fact isn't here, unless it was refused: a refusal is a signal, whatever the fact. */
  parked: { group: ParkedGroup; count: number; /** True for a fact past a removal's cut (spec 02 §4): it stays stored, hidden, and will not be retried. */ final: boolean }[];
  /** The refused facts by reason (spec 05 §6): a subset of the `refused` group, including facts the item fold refused (spec 06 §4). */
  refused: { reason: string; count: number }[];
  /** This device's facts not yet in a valid batch (`batchN` is null, spec 03 §4); what `countedContent` leaves out isn't counted. The batch cadence below is `batchCadence`, the rule `batchDue` uses (spec 03 §3 "unbatched"). */
  unconfirmed: number;
  /** Null when the device is bound to no one in this ledger. */
  nextBatch: { due: boolean; /** Seconds: when it falls due on the 24-hour cadence, now if due, null if nothing waits. */ dueAtSec: number | null } | null;
  /** Devices bound to no one: contested or unsettled bindings (spec 02 §2, §4 rule 6). */
  conflicts: { device: string; npub: string }[];
}

const GROUP_OF: Record<string, ParkedGroup | undefined> = {
  'unknown-device': 'binding',
  'binding-conflict': 'binding',
  'no-key': 'keys',
  'newer-version': 'newer-version',
  'unknown-tier': 'unknown-tier',
};

function groupOf(s: FactStatus): ParkedGroup | null {
  switch (s.kind) {
    case 'accepted':
      return null;
    case 'parked':
      return GROUP_OF[s.reason] ?? 'keys';
    case 'refused':
      return 'refused';
    case 'beyond-cut':
      return 'beyond-cut';
  }
}

/**
 * The sync panel for one device. `lastBatchAtSec` is when this device last got a batch signed (null if never), kept by the
 * app; `nowSec` is the clock. Everything else comes from the snapshot.
 */
export const syncPanel = perSnapshotArgs(function syncPanel(snap: Snapshot, device: string, nowSec: number, lastBatchAtSec: number | null): SyncPanel {
  const counts = new Map<ParkedGroup, number>();
  const refused = new Map<string, number>();
  const bump = <K>(m: Map<K, number>, k: K): void => void m.set(k, (m.get(k) ?? 0) + 1);

  // `openedContent`, not `facts`, which holds only what was accepted. A row that never opened can't be read, so it counts. Only `device.session` leaves these groups: a parked or dropped `batch` fact can be the one sign of a newer build or a cut, so it stays.
  const countsHere = (id: string): boolean => snap.ledger.openedContent.get(id)?.type !== 'device.session';

  const seen = new Set<string>();
  for (const [id, s] of snap.model.status) {
    const g = groupOf(s);
    if (!g) continue;
    seen.add(id);
    if (g !== 'refused' && !countsHere(id)) continue;
    bump(counts, g);
    if (s.kind === 'refused') bump(refused, s.reason);
  }
  // Facts the ledger accepted but the item fold would not apply: refused by the authority rules, a type that does not match
  // the item (also a refusal), or held for a missing create (waiting for the item they change).
  for (const item of snap.model.items.values()) {
    for (const r of item.result.refused) if (!seen.has(r.id)) (seen.add(r.id), bump(counts, 'refused'), bump(refused, r.reason));
    for (const h of item.result.held) {
      if (seen.has(h.id)) continue;
      seen.add(h.id);
      if (h.reason === 'type-mismatch') (bump(counts, 'refused'), bump(refused, h.reason));
      else if (countsHere(h.id)) bump(counts, 'waiting-item');
    }
  }

  const waiting = { facts: 0, counted: 0 };
  for (const f of snap.ledger.facts.values()) {
    if (f.author !== device || f.batchN !== null || notWaiting(f.content)) continue;
    waiting.facts++;
    if (countedContent(f.content)) waiting.counted++;
  }

  const person = snap.model.devices.get(device)?.person ?? null;
  // Spec 03 §3 cadence, over the facts it counts: a `device.session` fact is never in `unconfirmed`, and it can still fall due on a device that has batched.
  const nextBatch: SyncPanel['nextBatch'] = person === null ? null : batchCadence(waiting, nowSec, lastBatchAtSec);

  return {
    storageMode: snap.ledger.record.storage.mode,
    parked: PARKED_GROUPS.flatMap((group) => (counts.has(group) ? [{ group, count: counts.get(group)!, final: group === 'beyond-cut' }] : [])),
    refused: [...refused.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => (a.reason < b.reason ? -1 : 1)),
    unconfirmed: waiting.counted,
    nextBatch,
    conflicts: [...snap.model.conflicts].sort().map((d) => ({ device: d, npub: npubShort(d) })),
  };
});
