import { devicesPassedOver, type KeptRemoval } from '../bindings/kept-removals';
import { deepFreeze, utf8 } from '../bytes';
import { type VerifiedEvent, type VerifyCache, pickEvent, verifySignedEvent } from '../events/event';
import { KIND_FACT, readFactTags } from '../events/fact-event';
import { canRead, type OpenResult, openFactMemo, UnreadableMemo } from '../events/seal';
import { parseWire } from '../events/wire';
import { maxL } from '../facts/order';
import { type FamilyRecord, parseFamilyRecord, resolveFamilyRecord } from '../family/record';
import type { KeyRing } from '../keys/keyring';
import { buildLedger, type ErasedFact, type FactStatus, type Ledger } from '../model/ledger';
import { buildModel, type FamilyModel } from '../model/model';
import type { EventRow, ParkedRow, Write } from '../store/store';
import { helloKeysNow, type HelloKeys } from '../sync/hello-keys';

/** An immutable view of the family at one moment: the accepted record chain, the ledger, the model (spec 05 §6, M1c decision 6). */
export interface Snapshot {
  records: readonly FamilyRecord[];
  ledger: Ledger;
  model: FamilyModel;
  highWater: string;
  /** The devices only a version of the record that lost names (`devicesPassedOver`), as far as this snapshot was made from what the device holds. */
  passedOver?: readonly string[];
}

export interface RebuildInput {
  /** events ∪ parked fact events (4460 only). */
  events: readonly VerifiedEvent[];
  /** The record events the device was given directly (setup, kept in `meta`). */
  seedRecords: readonly VerifiedEvent[];
  /** Invocation-owned incoming records; these NEVER lower the previously held seed floor. */
  candidateRecords?: readonly VerifiedEvent[];
  /** The device's trust anchor (spec 01 §3) and the family it belongs to. */
  anchor: string;
  familyId: string;
  keys: (record: FamilyRecord, chain: readonly FamilyRecord[]) => Promise<Pick<KeyRing, 'keyFor' | 'tierIndex'> & Partial<Pick<KeyRing, 'ownKeys' | 'ownRootKeys'>>>;
  /** This device: its own facts are also tried with the keys kept for them (`LedgerInput.own`). */
  self?: string;
  /** `unreadable` is shared by the chain rounds and the ledger, so a row no key opens is decoded at most once per rebuild (and not again while it stays unreadable). */
  caches: { verify: VerifyCache; open: Map<string, OpenResult>; unreadable?: UnreadableMemo };
  /** The identity removals this device keeps (`LedgerInput.removals`). */
  removals: readonly KeptRemoval[];
  /** The devices an unfinished removal here says stay removed (`LedgerInput.heldBack`). */
  heldBack?: ReadonlySet<string>;
  /** Erased facts from the `deleted` rows that record `c` and `l`: sequence predecessors only (spec 05 §7). */
  erased?: readonly ErasedFact[];
  /** As in `LedgerOptions`. */
  onError?: (error: Error) => void;
}

const chainKey = (chain: readonly FamilyRecord[]): string => chain.map((r) => r.eventId).join(',');

/**
 * Rebuild the ledger and model wholesale from the stored set (M1c decision 6). The record chain comes first, by a fixed
 * point (decision 8): start from the records the device was given, repeatedly open the `family` facts the current chain's
 * keys can read, collect their embedded records and resolve the chain from the anchor, until it stops changing. No chain
 * means no family yet: `null`. Pure apart from the caches it fills.
 */
export async function rebuild(input: RebuildInput): Promise<Snapshot | null> {
  const { caches: given } = input;
  // One verdict memo for the whole rebuild at least: the chain rounds and the ledger never decode the same unreadable row twice.
  const caches = { ...given, unreadable: given.unreadable ?? new UnreadableMemo() };
  const all = new Map<string, FamilyRecord>();
  const add = (ev: VerifiedEvent): void => {
    const r = parseFamilyRecord(ev, caches.verify);
    if (r) all.set(r.eventId, r);
  };
  for (const ev of input.seedRecords) add(ev);
  // spec 01 §3 "The accepted chain only grows": the seed is what the device holds, and the chain never starts below it.
  const held = [...all.values()];
  for (const ev of input.candidateRecords ?? []) add(ev);

  // spec 01 §3: the first version a device accepts is signed by its trust anchor; later versions follow the managing guardian.
  let chain = resolveFamilyRecord([...all.values()], input.anchor, input.familyId, held);
  if (chain.length === 0) return null;

  const factEvents = input.events.filter((e) => e.kind === KIND_FACT);
  // spec 01 §3 with M1c decision 8: every round that goes on added at least one record from a distinct `family` fact, so
  // (number of fact events + 1) rounds always suffice.
  const maxRounds = factEvents.length + 1;
  let keys = await input.keys(chain[chain.length - 1]!, chain);
  for (let round = 0; round < maxRounds; round++) {
    // spec 05 §3: a `family` fact carries a signed 4464 in `set.record`; a fact is read with the keys the current chain gives.
    for (const ev of factEvents) {
      let r = caches.open.get(ev.id);
      // As in buildLedger: a cache hit still needs the key.
      if (r && !(r.ok && canRead(keys.keyFor, r.fact.tierId, r.fact.epochId))) r = undefined;
      if (!r) {
        r = openFactMemo(ev, keys.keyFor, caches.unreadable);
        if (r.ok) {
          deepFreeze(r.fact.content);
          caches.open.set(ev.id, r);
        }
      }
      if (!r.ok || r.fact.content.type !== 'family') continue;
      const rec = verifySignedEvent(r.fact.content.set?.record, caches.verify);
      if (rec) add(rec);
    }
    const next = resolveFamilyRecord([...all.values()], input.anchor, input.familyId, held);
    if (chainKey(next) === chainKey(chain)) break;
    chain = next;
    // The chain changed, so the keys may have too (a newer record can add vaults and tiers).
    keys = await input.keys(chain[chain.length - 1]!, chain);
  }

  // spec 05 §6 steps 2-6 over the settled chain; spec 05 §3: the ledger settles bindings, cuts and sequences together (02 §4 rule 6).
  const ledger = buildLedger(
    { events: input.events, keyFor: keys.keyFor, tierIndex: keys.tierIndex, records: chain, removals: input.removals, ...(input.heldBack ? { heldBack: input.heldBack } : {}), ...(input.erased ? { erased: input.erased } : {}),
      ...(input.self !== undefined && keys.ownKeys ? { own: { device: input.self, keys: keys.ownKeys, ...(keys.ownRootKeys ? { roots: keys.ownRootKeys } : {}) } } : {}) },
    { verifyCache: caches.verify, openCache: caches.open, unreadable: caches.unreadable, ...(input.onError ? { onError: input.onError } : {}) },
  );
  const model = buildModel(ledger);
  // spec 05 §3: the high-water mark is recomputed from the facts that are folded.
  let highWater = '0';
  for (const f of ledger.facts.values()) highWater = maxL(highWater, f.l);
  return { records: chain, ledger, model, highWater, passedOver: devicesPassedOver(all.values(), chain) };
}

export interface Reconcile {
  write: Write;
}

// spec 05 §6 (parking caps): at most 1,000 parked per key and 10,000 in all, oldest dropped first; unbound authors only, never imported rows.
const PARKED_PER_AUTHOR = 1000;
const PARKED_TOTAL = 10_000;
// spec 05 §6 step 3: an author outside the catch-up policy has at most 8 MiB in all, oldest dropped first. One fact can be 262,144 characters, so the row caps alone would let about 125 of them fill what a source can read (02 §3).
const PARKED_TOTAL_BYTES = 8 * 1024 * 1024;
// spec 05 §6 step 3: a device with a removal in the ledger has at most 8 MiB in all, whatever stopped its rows, newest by arrival dropped first: what arrived first stays, whichever side of a cut it is on. Its key is not unknown, so the row caps and the 30-day drop don't reach it, and it may stay in the catch-up policy for good.
const PARKED_CUT_BYTES = 8 * 1024 * 1024;
// spec 05 §6 step 3: events of a key that never becomes known are dropped after 30 days, whatever stopped them.
const UNBOUND_MAX_AGE_SEC = 30 * 86_400;

/** The reason string a parked row carries for a status (spec 05 §6 steps 3-6); null for an accepted fact. */
function parkReason(s: FactStatus): string | null {
  switch (s.kind) {
    case 'accepted':
      return null;
    case 'parked':
      return `parked:${s.reason}`;
    case 'refused':
      return `refused:${s.reason}`;
    case 'beyond-cut':
      return 'beyond-cut';
  }
}

const byParkedAge = (a: ParkedRow, b: ParkedRow): number => a.since - b.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Who catch-up reads on this device: the devices the accepted record lists for its members, the keys this device's own accepted `device` facts bound, and the keys it follows because of a waiting
 * hello (`hellos`, spec 02 §2). The same people as the
 * finite receive's policy (`finite-receive.ts`, which also refuses an ambiguous list), so a row of one of them that is dropped here comes back on the next comparison.
 */
export function catchUpAuthors(snapshot: Snapshot, self: string, hellos?: HelloKeys): ReadonlySet<string> {
  const { record, facts } = snapshot.ledger;
  const members = new Set([...record.guardians, ...record.children].map((member) => member.pubkey));
  const authors = new Set<string>();
  for (const [person, devices] of Object.entries(record.devices)) if (members.has(person)) for (const device of devices) authors.add(device);
  for (const fact of facts.values()) {
    if (fact.author !== self || fact.content.type !== 'device' || fact.content.op !== 'create' || !snapshot.model.acceptedFactIds.has(fact.id)) continue;
    const key = fact.content.set?.device;
    if (typeof key === 'string' && members.has(fact.vaultOwner)) authors.add(key);
  }
  if (hellos) for (const { device } of helloKeysNow(snapshot, hellos, authors)) authors.add(device);
  return authors;
}

/**
 * The store write that moves rows between `events` and `parked` to match a new snapshot (M1c decision 7, spec 05 §6
 * step 7 and the "re-fold" rule). Pure: `now` is the clock seam, in seconds. Rows the ledger has no status for (not
 * 4460 facts) stay where they are. Dropped parked rows do not join `deleted`, and nothing remembers them.
 */
export function reconcile(args: { snapshot: Snapshot; rows: { events: EventRow[]; parked: ParkedRow[] }; self: string; hellos?: HelloKeys; now: number }): Write {
  const { snapshot, rows, self, now } = args;
  const status = snapshot.ledger.status;

  const eventsDel: string[] = [];
  const parkedPut = new Map<string, ParkedRow>();
  const parkedDel = new Set<string>();
  const eventsPut: EventRow[] = [];

  // The parked table as it will be after the moves, before the drops.
  const parkedAfter = new Map<string, ParkedRow>();

  for (const row of rows.events) {
    const s = status.get(row.id);
    // spec 05 §4: what this device authored stays in `events` whatever its status; rows with no status are not facts.
    if (!s || s.kind === 'accepted' || row.author === self) continue;
    // spec 05 §6 steps 3-6: a fact the model no longer accepts (a removal cut it off) leaves `events` and waits with its reason.
    const parked: ParkedRow = { id: row.id, wire: row.wire, author: row.author, reason: parkReason(s)!, since: now, nextRetry: null, ...(row.imported ? { imported: true } : {}) };
    eventsDel.push(row.id);
    parkedPut.set(row.id, parked);
    parkedAfter.set(row.id, parked);
  }

  for (const row of rows.parked) {
    const s = status.get(row.id);
    const toEvents = s !== undefined && (s.kind === 'accepted' || row.author === self);
    if (toEvents) {
      // spec 05 §6 step 7: an event whose binding or key arrived is stored in `events` (and folded); kind, v and c come from the event.
      const ev = pickEvent(parseWire(row.wire));
      const tags = ev ? readFactTags(ev) : null;
      if (ev && tags) {
        eventsPut.push({ id: row.id, wire: row.wire, kind: ev.kind, author: row.author, v: tags.tierId, c: tags.counter, authored: row.author === self, storedAt: now, ...(row.imported ? { imported: true } : {}) });
        parkedDel.add(row.id);
        continue;
      }
    }
    // Still parked; keep when it first parked, and refresh the reason if the status moved on.
    const reason = s ? (parkReason(s) ?? row.reason) : row.reason;
    const kept = reason === row.reason ? row : { ...row, reason };
    parkedAfter.set(row.id, kept);
    if (kept !== row) parkedPut.set(row.id, kept);
  }

  // spec 05 §6 step 3: the caps and the 30-day drop apply only to rows whose author isn't bound in the settled ledger,
  // whatever stopped them; a bound device's rows, and rows imported from an export, are never capped or dropped.
  const { devices } = snapshot.ledger;
  const capped = [...parkedAfter.values()].filter((r) => !devices.has(r.author) && !r.imported);
  const drop = (r: ParkedRow) => { parkedAfter.delete(r.id); };
  // spec 05 §6 step 3: dropped after 30 days if the key never becomes known.
  const live: ParkedRow[] = [];
  for (const r of capped) {
    if (now - r.since > UNBOUND_MAX_AGE_SEC) drop(r);
    else live.push(r);
  }
  // spec 05 §6 step 3: at most 1,000 per author, then 10,000 in all; the oldest `since` goes first.
  const byAuthor = new Map<string, ParkedRow[]>();
  for (const r of live) {
    const list = byAuthor.get(r.author);
    if (list) list.push(r);
    else byAuthor.set(r.author, [r]);
  }
  const within: ParkedRow[] = [];
  for (const list of byAuthor.values()) {
    list.sort(byParkedAge);
    const over = Math.max(0, list.length - PARKED_PER_AUTHOR);
    list.slice(0, over).forEach(drop);
    within.push(...list.slice(over));
  }
  within.sort(byParkedAge);
  const over = Math.max(0, within.length - PARKED_TOTAL);
  within.slice(0, over).forEach(drop);
  // spec 05 §6 step 3: then 8 MiB in all, by the bytes of the wire, for authors outside the catch-up policy. A stranger has no relay route (only the exchange and the set-up packet),
  // and a listed device's backlog must not push out the row that binds it, which may be the only way a delivery can prove its sender: those keep the row caps alone.
  const remaining = within.slice(over), followed = remaining.length > 0 ? catchUpAuthors(snapshot, self, args.hellos) : null;
  const left = remaining.filter((r) => !followed!.has(r.author)).map((r) => ({ r, bytes: utf8(r.wire).length }));
  let bytes = left.reduce((sum, value) => sum + value.bytes, 0);
  for (const { r, bytes: size } of left) {
    if (bytes <= PARKED_TOTAL_BYTES) break;
    drop(r); bytes -= size;
  }
  // spec 05 §6 step 3: the cut devices' rows, across all of them. Not dropped outright: a row at or below a cut is a real fact waiting for a key, and rule 2 of 02 §4 can void a removal, so rows beyond it may fold again.
  // Nothing remembers a dropped row, so catch-up can fetch it again and it goes again, within the pass's budget (accepted).
  const fromCut = [...parkedAfter.values()].filter((r) => {
    const binding = r.author === self || r.imported ? undefined : devices.get(r.author);
    return binding !== undefined && (binding.cut !== null || binding.cuts.length > 0);
  }).sort(byParkedAge).map((r) => ({ r, bytes: utf8(r.wire).length }));
  let cutBytes = fromCut.reduce((sum, value) => sum + value.bytes, 0);
  for (let index = fromCut.length - 1; index >= 0 && cutBytes > PARKED_CUT_BYTES; index--) {
    drop(fromCut[index]!.r); cutBytes -= fromCut[index]!.bytes;
  }

  // Dropped rows: delete the stored ones, and never write a newly parked row that was dropped at once.
  const existing = new Set(rows.parked.map((r) => r.id));
  for (const id of existing) if (!parkedAfter.has(id) && !parkedDel.has(id)) parkedDel.add(id);
  const putRows = [...parkedPut.values()].filter((r) => parkedAfter.has(r.id)).sort(byId);

  const write: Write = {};
  if (eventsPut.length > 0 || eventsDel.length > 0) {
    write.events = {};
    if (eventsPut.length > 0) write.events.put = eventsPut.sort(byId);
    if (eventsDel.length > 0) write.events.del = eventsDel.sort();
  }
  if (putRows.length > 0 || parkedDel.size > 0) {
    write.parked = {};
    if (putRows.length > 0) write.parked.put = putRows;
    if (parkedDel.size > 0) write.parked.del = [...parkedDel].sort();
  }
  return write;
}
