import type { LedgerFact, Snapshot } from '../core';
import { batchCovers } from '../core/batches/batch';
import { type Confirmation, liveItems, liveOf, str } from './shared';
import type { ProofReading } from '../core/proof/ots';
import type { TimelineItem, TimelineMonth } from './timeline';

// The timeline's third state (spec 10 §1, 03 §5): a batch whose `timestamp` fact holds an OpenTimestamps proof that commits to it.
// Everything here is local and offline: the proofs are read from facts already in the ledger, and nothing is submitted, upgraded or
// checked against Bitcoin. A proof that attests a block is shown as "anchored in block N" because the proof says so, not because this
// app has seen the block (docs/m7-timestamps.md).
//
// The proof reader (core/proof/ots) is loaded on demand, only when a timestamp fact exists, so it is not in the first page.

export type Anchor = { kind: 'pending' } | { kind: 'anchored'; height: number };

/** What each batch is known to be anchored as, keyed by `anchorKey(vaultOwner, batchId)`. */
export type Anchors = ReadonlyMap<string, Anchor>;

export const NO_ANCHORS: Anchors = new Map();

export const anchorKey = (vaultOwner: string, batchId: string): string => `${vaultOwner}|${batchId}`;

/** Most proofs replayed per batch, newest first: a bound on the work a flood of timestamp edits can cause. */
export const MAX_PROOFS_PER_BATCH = 4;
/**
 * Most proofs newly replayed in one load, over the batches in view (the months the timeline renders), newest first. A proof read before (`remembered`) costs nothing against it, so
 * the cap bounds the work a load does, not how many rows can be anchored: each load reaches further down, and what the previous loads read stays read.
 */
export const MAX_PROOFS_PER_LOAD = 64;
/**
 * Readings kept between loads (oldest made dropped first), so a new snapshot does not redo the work of the last, and a history longer than one load's budget is read over several
 * loads without losing what the earlier ones read. This must stay above the most batches a timeline can hold stamped: the turn-on backfill alone stamps up to 500, and a reading is
 * small (it keeps no proof text), so the bound is only a guard against a flood of timestamp facts. Were it smaller than the batches in view, a load would evict the newest readings
 * it had just relied on and the same rows would be read again and again.
 */
export const MAX_REMEMBERED = 4096;

const HEX64 = /^[0-9a-f]{64}$/;

/** The batch (its event id) that covers a confirmed fact, or null: not confirmed, or no valid batch of that device covers it exactly. */
export function batchIdOf(snap: Snapshot, f: LedgerFact): string | null {
  if (f.batchN === null) return null;
  // Under a cut a fact's `batchN` need not be a place in this chain (ledger.chainFor), so take the batch of that n and prove it covers the fact.
  const batch = snap.ledger.chainFor(f.author, f.vaultOwner).find((b) => b.n === f.batchN);
  return batch && batchCovers(batch, f) ? batch.eventId : null;
}

/** The batches that the items of these months sit in (an entry's earlier versions each in their own), as `anchorKey`s: the only ones whose proofs are worth reading. */
export function shownBatches(snap: Snapshot, months: readonly TimelineMonth[]): ReadonlySet<string> {
  const out = new Set<string>();
  const add = (f: LedgerFact | undefined): void => {
    const id = f ? batchIdOf(snap, f) : null;
    if (f && id !== null) out.add(anchorKey(f.vaultOwner, id));
  };
  for (const m of months) {
    for (const i of m.items) {
      if (i.kind === 'entry') {
        add(liveOf(snap, i.owner, i.id, 'entry')?.last);
        for (const e of i.earlier) add(snap.ledger.facts.get(e.factId));
      } else add(snap.ledger.facts.get(i.factId));
    }
  }
  return out;
}

/** One stored proof text and the fact that holds it. */
export interface StoredProof {
  factId: string;
  ots: string;
}

/**
 * The stored proof texts of the wanted batches (`shownBatches`): every standing create or edit of each live `timestamp` item, newest first, so a later
 * bad edit cannot hide an earlier good proof. The batches come back in the order `wanted` lists them (the timeline's, newest first), which is the order they are read in.
 * A `timestamp` item for any other batch is not even looked into.
 */
export function storedProofs(snap: Snapshot, wanted: ReadonlySet<string>): ReadonlyMap<string, readonly StoredProof[]> {
  const out = new Map<string, StoredProof[]>();
  for (const item of liveItems(snap).get('timestamp') ?? []) {
    const batch = str(item.fields.batch);
    if (!HEX64.test(batch)) continue;
    const key = anchorKey(item.owner, batch);
    if (!wanted.has(key)) continue;
    const list = out.get(key) ?? [];
    for (const f of item.facts) {
      const ots = f.content.set?.ots;
      if ((f.content.op === 'create' || f.content.op === 'edit') && typeof ots === 'string') list.push({ factId: f.id, ots });
    }
    out.set(key, list);
  }
  const ordered = new Map<string, readonly StoredProof[]>();
  for (const key of wanted) {
    const list = out.get(key);
    if (!list) continue;
    const seen = new Set<string>();
    ordered.set(key, list.reverse().filter((p) => !seen.has(p.ots) && !!seen.add(p.ots)));
  }
  return ordered;
}

/** What a replayed proof was found to say, kept by the fact that holds it (a fact never changes, so neither does its reading). */
const remembered = new Map<string, { batch: string; size: number; anchor: Anchor | null }>();

/** Forget every reading made so far (for tests: the readings are kept by fact id, and a test world rebuilds the same facts). */
export const forgetReadings = (): void => remembered.clear();

function remember(p: StoredProof, batch: string, anchor: Anchor | null): void {
  remembered.delete(p.factId);
  remembered.set(p.factId, { batch, size: p.ots.length, anchor });
  if (remembered.size > MAX_REMEMBERED) remembered.delete(remembered.keys().next().value!);
}

/** What one proof says: nothing usable (null), a promise that names no block ("pending"), or the Bitcoin block it names. */
function anchorOf(r: ProofReading): Anchor | null {
  if (!r.ok || !r.commits) return null;
  let best: Anchor | null = null;
  for (const a of r.attestations) {
    // A Bitcoin attestation's message is a merkle root, so it counts only at exactly 32 bytes. An unknown notary promises nothing we can show.
    if (a.kind === 'bitcoin' && a.message.length === 32 && (best?.kind !== 'anchored' || a.height < best.height)) best = { kind: 'anchored', height: a.height };
    else if (a.kind === 'pending' && best === null) best = { kind: 'pending' };
  }
  return best;
}

/**
 * What the stored proofs of the batches in `months` (the months the timeline renders) say about each of them. A proof counts only if it commits to the batch its fact names (its starting
 * digest is that batch id); one that does not is ignored, and is found out from its first bytes, before any of its tree is replayed. At most
 * `MAX_PROOFS_PER_BATCH` proofs are read for a batch. Batches are taken newest first, and at most `MAX_PROOFS_PER_LOAD` proofs are newly replayed in one load; a proof already
 * replayed (same fact, same text) is read from memory, is not replayed again and does not count against that budget.
 * Rule when several proofs apply: the lowest Bitcoin block any of them attests; with none, a proof that only promises ("pending").
 * Never rejects: a proof that cannot be read is just not counted, and if the reader itself cannot be loaded there are no anchors.
 */
export function loadAnchors(snap: Snapshot, months: readonly TimelineMonth[]): Promise<Anchors> {
  const proofs = storedProofs(snap, shownBatches(snap, months));
  // The reader loads on demand; if that load fails (offline cache miss), the timeline simply shows no anchors rather than an error.
  return proofs.size === 0 ? Promise.resolve(NO_ANCHORS) : read(proofs).catch(() => NO_ANCHORS);
}

async function read(proofs: ReadonlyMap<string, readonly StoredProof[]>): Promise<Anchors> {
  const { readProof, startsFromBatch } = await import('../core/proof/ots');
  const out = new Map<string, Anchor>();
  let replayed = 0;
  for (const [key, list] of proofs) {
    const batch = key.slice(key.indexOf('|') + 1);
    let best: Anchor | null = null;
    let used = 0;
    for (const p of list) {
      if (used >= MAX_PROOFS_PER_BATCH) break;
      if (!startsFromBatch(p.ots, batch)) continue;
      used++;
      const had = remembered.get(p.factId);
      let anchor: Anchor | null;
      if (had && had.batch === batch && had.size === p.ots.length) anchor = had.anchor;
      else {
        // Out of budget: this proof is not read in this load (a later one of this or another batch may still be a remembered reading, which is free).
        if (replayed >= MAX_PROOFS_PER_LOAD) continue;
        replayed++;
        anchor = anchorOf(readProof(p.ots, batch));
        remember(p, batch, anchor);
      }
      if (anchor && (best === null || (anchor.kind === 'anchored' && (best.kind === 'pending' || anchor.height < best.height)))) best = anchor;
    }
    if (best) out.set(key, best);
  }
  return out.size === 0 ? NO_ANCHORS : out;
}

/** A confirmed fact's state with the anchors applied: only a confirmed fact can be pending or anchored. A fact that is not in the ledger keeps what it had. */
function lift(snap: Snapshot, anchors: Anchors, c: Confirmation, f: LedgerFact | undefined): Confirmation {
  if (c !== 'confirmed' || !f) return c;
  const id = batchIdOf(snap, f);
  const anchor = id === null ? undefined : anchors.get(anchorKey(f.vaultOwner, id));
  if (!anchor) return c;
  return anchor.kind === 'anchored' ? { kind: 'anchored', height: anchor.height } : 'timestamp-pending';
}

/**
 * The timeline with the batches' timestamp proofs laid over each item's confirmation. `timeline()` itself stays what it was (it is cached per snapshot
 * and is in the first page); the proofs arrive later, from `loadAnchors`. An entry's state is that of its latest version's batch; each earlier
 * version has its own. Items that nothing changes are returned as they were.
 */
export function withAnchors(snap: Snapshot, months: readonly TimelineMonth[], anchors: Anchors): readonly TimelineMonth[] {
  if (anchors.size === 0) return months;
  const fact = (id: string): LedgerFact | undefined => snap.ledger.facts.get(id);
  return months.map((m) => ({
    month: m.month,
    items: m.items.map((i): TimelineItem => {
      if (i.kind === 'entry') {
        const latest = lift(snap, anchors, i.confirmation, liveOf(snap, i.owner, i.id, 'entry')?.last);
        const earlier = i.earlier.map((e) => ({ ...e, confirmation: lift(snap, anchors, e.confirmation, fact(e.factId)) }));
        return latest === i.confirmation && earlier.every((e, n) => e.confirmation === i.earlier[n]!.confirmation) ? i : { ...i, confirmation: latest, earlier };
      }
      const confirmation = lift(snap, anchors, i.confirmation, fact(i.factId));
      return confirmation === i.confirmation ? i : { ...i, confirmation };
    }),
  }));
}
