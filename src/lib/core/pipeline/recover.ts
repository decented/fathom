export { createRecoveryPort } from './recovery-port';
import { getEventHash } from 'nostr-tools/pure';
import { HEX64 } from '../bytes';
import type { Batch } from '../batches/batch';
import type { QueueItem, SignQueue } from '../batches/sign-queue';
import { readFactHeader } from '../crypto/fact-cipher';
import { verifySignedEvent } from '../events/event';
import { clampCreatedAt, readFactTags } from '../events/fact-event';
import { wireJson } from '../events/wire';
import type { TierName } from '../facts/authority';
import { deviceItemId } from '../facts/fields';
import { allowedSigners, familyViewOf, linkedGuardians } from '../family/record';
import type { EventTemplate, IdentitySigner, Rng, SignedEvent } from '../ports';
import type { Fathom } from '../session';
import type { DeletedRow, EventRow } from '../store/store';
import { countedContent, nextBatchTemplate } from './batching';
import { bindingEpochs, introductionEpoch, readableCopies, removalTemplate } from './readable-removal';
import type { Snapshot } from './rebuild';
import type { SaveFailure, SaveManyResult, SaveRequest, SealedFact } from './save';
import { addedPastACut, boundItself, hiddenPastCut, liveDevices, standingCut, wouldReturn } from './standing-cut';

// Recovery after restore (spec 02 §2 case 2, §4; 05 §9 restore; 06 §4 batch and device rows; M1c Task 13).

/**
 * `final` marks a round that made no progress and will not by itself (`stuck:<why>`, spec 02 §2 "Closing batches are chained"): the caller shows
 * the reason and retries only on request, never on a timer. Every other failure is a wait or a refusal as before. `moved` (with `waiting-for-signer`): more of an old
 * device's work came in while the signer was asked, so nothing was stored; the next call moves the cut on and asks for that (spec 02 §2). The caller bounds how often.
 * `unasked`: devices of the person that this recovery would remove and that the caller didn't name in `asked`, and children's that it named neither in `replaces` nor in `leaves`. Nothing is queued or asked
 * for before the caller has.
 */
export type RecoverResult = { ok: true; removed: string[]; willCut?: WillCut[] } | { ok: false; reason: string; final?: true; moved?: true; unasked?: string[] };

/**
 * Facts recovery leaves to be cut away, for the app to show (spec 02 §2): `count` facts of `device` after the last batch recovery covered.
 * `why` `unlinked-child`: a child's device this guardian has no 4465 link for, left out of the identity removals (02 §4 rule 7); the app removes it after the
 * person confirms. `chain-hole`: a counter of the device is held neither as a fact nor as a deleted row (a truncated or altered export), so the closing
 * batches stop there and the facts past it are cut. `removed-before`: a replaced device that another device had removed: it keeps that cut, so what it wrote afterwards stays hidden (02 §4).
 */
export interface WillCut {
  device: string;
  count: number;
  why: 'unlinked-child' | 'no-key' | 'chain-hole' | 'removed-before';
}

/**
 * What a recovery may be told (spec 02 §2 "Recovery also removes the key it replaces"). Every device of the person that counts here is removed, listed or not, in the
 * same save as the closing batches (spec 02 §2 "Another device"). `replaces` names the device key(s) of the profile being restored or re-keyed:
 * each is removed by the identity like a listed device, whether the record lists it or not. A key the identity has already removed is skipped, listed or named.
 * A key may also be a child's device (spec 02 §2 "A guardian's recovery also removes the child devices the replaced device set up", §4): one the ledger binds to a
 * child, bound by a device key also named in `replaces` that is bound to this person. When this person has a guardian link (4465) from that child, the guardian's
 * identity signs closing batches over the child device's facts and the removal, like for its own old devices. Without a link it can do neither (02 §4 rule 7), so
 * that device is left out, this recovery finishes for the person's own devices, and the ok result's `willCut` says how many of its facts a removal would cut.
 */
export interface RecoverOptions {
  label?: string;
  platform?: string;
  replaces?: readonly string[];
  /** The person agreed that what still arrives may be cut: once a removal is queued, nothing more is looked for (as `CloseChildOptions.dropLater`). */
  dropLater?: boolean;
  /** The person's devices the caller has asked about, the replaced one among them: any other that would be removed too ends the call before anything is queued (`unasked`). Absent: none is asked about. */
  asked?: readonly string[];
  /** The children's devices that a replaced key set up and that this recovery leaves alone (spec 02 §2): the child still uses them, or lives on this device. Any other that is live and not in `replaces`
   * ends the call before anything is queued (`unasked`), so that none is confirmed or left without a word. Absent: none is looked for. */
  leaves?: readonly string[];
  /** What was removed before this recovery and stays so (spec 02 §4). Of these, a child's device this person can't speak for (no 4465 link) is removed by this device itself, at the cut it has now, in
   * the save that binds it; and of one also in `replaces`, the result says what it wrote after its removal. The rest the caller has had signed (`confirmRemovals`). */
  stay?: readonly string[];
  /** The epoch of the person's widest tier that this recovery is stored under while the current root of their own vault isn't here, which the person agreed to go on without (spec 02 §2, 04 §6 "A root nobody
   * stands behind"). Left aside once that root is here. Absent: such a recovery isn't begun (`own-root-missing`). */
  under?: string;
}

export { RESTORE_MARKER } from './recovery-meta';

/** What recovery needs from the session; `openFathom` builds it. Not part of the public API. */
export interface RecoveryPort {
  device: string;
  person: string;
  rng: Rng;
  nowSeconds(): number;
  snapshot(): Snapshot | null;
  /** The session's sign queue (same store), asking `signer`. */
  queue: SignQueue;
  /** Removes these items from the queue once their work is stored. */
  forget(ids: readonly string[]): Promise<void>;
  /** Runs `fn` under the session's writer lock. */
  locked<T>(fn: () => Promise<T>): Promise<T>;
  /** Every fact row of `author` the store holds, stored or parked, with its counter. Lock held. */
  factRows(author: string): Promise<EventRow[]>;
  /** Every event and parked fact held, and the epoch this device writes a tier under now (null without a key): what a readable removal is made from (spec 02 §4, 04 §6). */
  allRows(): Promise<readonly { id: string; wire: string }[]>;
  epochNow(vaultOwner: string, tierName: TierName): string | null;
  /** Whether this device can write under that epoch of the tier. */
  epochHeld(vaultOwner: string, tierName: TierName, epoch: string): boolean;
  /** Where the tier's current epoch can't be written: the newest one of the newest named root that is here (spec 02 §2 "A child's root nobody has"). Null where it can, or where none is here. Lock held. */
  olderEpoch(vaultOwner: string, tierName: TierName): Promise<string | null>;
  deletedRows(author: string): Promise<DeletedRow[]>;
  latestRelaySec(): Promise<number | null>;
  /** Whether a restore is still under way (its resume marker is in `meta`; spec 05 §9). Lock held. */
  restoreIncomplete(): Promise<boolean>;
  /** Whether the device holds the current root of the person's own vault (spec 02 §2: recovery waits for it). */
  ownRootHeld(): boolean;
  /** Whether the write key of this vault's tier is held (a child's `own` tier, for closing a child's device). */
  writeTierHeld(vaultOwner: string, tierName: TierName): boolean;
  /** The sealed facts kept while their covering batch is pending (meta `recovery`), with their request set; null when none. Lock held. */
  pending(): Promise<PendingSet | null>;
  setPending(p: PendingSet | null): Promise<void>;
  /** `sealMany` under the held lock. */
  seal(reqs: readonly SaveRequest[]): Promise<{ ok: true; sealed: SealedFact[] } | SaveFailure>;
  /** `saveMany` with `sealed` first, then the session's rebuild, under the held lock; the pending set is cleared in the save's own commit. */
  save(sealed: readonly SealedFact[], reqs: readonly SaveRequest[]): Promise<SaveManyResult>;
}

/**
 * A pending self-binding or recovery (spec 02 §2): the sealed facts, the cover queue id, and the identity of the request
 * set they were sealed for (M1c final review M5), so a set sealed for other requests is never stored as this one.
 */
export interface PendingSet {
  key: string;
  cover: string;
  sealed: SealedFact[];
}

/** Queue ids, stable per device so every retry resends the first template (spec 03 §3). */
export const recoveryQueueIds = {
  /** The old device's closing batches in chain order: `recover:<d>:close`, then `recover:<d>:close:1`, ... (spec 02 §2 "Closing batches are chained"). */
  close: (oldDevice: string, k = 0) => (k === 0 ? `recover:${oldDevice}:close` : `recover:${oldDevice}:close:${k}`),
  remove: (oldDevice: string) => `recover:${oldDevice}:remove`,
  cover: (device: string) => `recover:${device}:cover`,
};

/** The queue id of a first device's self-binding batch (spec 02 §2 case 1), stable so every retry resends the first template. */
export const selfBindQueueId = (device: string): string => `selfbind:${device}`;

type Outcome = { ok: true } | { ok: false; reason: string; final?: true; moved?: true };
/** What `runRecovery` found with the lock held: the plan, or why there is none. */
type Planned = { old: OldDevice[]; willCut: WillCut[]; stay: Staying[]; back: string[] } | { unasked: string[] } | 'restore-incomplete' | 'own-root-missing' | 'invalid-replaces' | 'child-tier-missing';
/** An old device to remove: whose person's chain it is (a child's device: the child) and its queued closing batches, in chain order. */
type OldDevice = { device: string; person: string; closes: readonly string[]; items: readonly QueueItem[]; cut: string | undefined; rest: number };
/** A child's device this device removes itself, at the cut it has (`RecoverOptions.stay`). */
type Staying = { device: string; person: string; cut: string };

const tagOf = (t: { tags: string[][] }, name: string): string | undefined => t.tags.find((x) => x[0] === name)?.[1];

/** spec 02 §4: the cut `<n>:<batch id>` naming the batch this template becomes once `signer` signs it (the id has no signature in it). */
function cutNaming(t: EventTemplate, signer: string): string {
  return `${tagOf(t, 'n')}:${getEventHash({ ...t, pubkey: signer })}`;
}

/** spec 02 §4: the cut at the last batch of the chain, or `0` (no batch stays valid) when there is none. */
function lastCut(chain: readonly Batch[]): string {
  const last = chain[chain.length - 1];
  return last ? `${last.n}:${last.eventId}` : '0';
}

/** A sealed fact as the row it will be once stored, for building the covering batch over it. */
function rowOf(f: SealedFact, now: number): EventRow {
  const t = readFactTags(f.event);
  return { id: f.event.id, wire: wireJson(f.event), kind: f.event.kind, author: f.event.pubkey, v: t?.tierId ?? null, c: t?.counter ?? null, authored: true, storedAt: now };
}

/**
 * Whether the old device holds facts after its last valid batch that need a closing batch. Its own `batch` facts don't
 * count (as in `batchDue`): each is judged by the batch it carries, which a cut at that batch keeps (06 §4 note), so a
 * device whose only later fact is its last batch fact is cut at that batch with nothing lost. A `device.session` fact
 * doesn't either (03 §3): it holds nothing the person wrote, so it asks for no signature on its own, and a closing batch
 * asked for by anything else still covers it. A row it can't read, or one the ledger didn't accept, counts.
 */
function unbatched(snap: Snapshot, rows: readonly EventRow[], deleted: readonly DeletedRow[], device: string, person: string, from?: number): boolean {
  return countAfter(snap, rows, deleted, device, person, from) > 0;
}

/**
 * How many facts of the device (what `countedContent` keeps) sit past `from`, default the end of its valid chain, held as rows or as `deleted` rows.
 * `told`: the number a person is shown, counted as Settings counts (`heldPastChain`): a readable `batch` or `device.session` fact does not count, whatever the ledger made of it, and a row that can't be read does; the refused twin of a row at one counter does not.
 * Without it, only accepted `batch` and `device.session` facts are left out, and any other row counts: that count decides what is closed (`queueClosing`), and must not change with what is told.
 */
function countAfter(snap: Snapshot, rows: readonly EventRow[], deleted: readonly DeletedRow[], device: string, person: string, from?: number, told = false): number {
  const chain = snap.ledger.chainFor(device, person);
  const lastEnd = from ?? chain[chain.length - 1]?.range[1] ?? 0;
  const after = (c: number | null) => c !== null && c > lastEnd;
  const counts = (id: string): boolean => {
    if (!told) {
      const f = snap.ledger.facts.get(id);
      return f === undefined || countedContent(f.content);
    }
    // Of two rows at one counter the ledger keeps one: the refused twin is not a second item (as `heldPastChain` has it).
    const status = snap.ledger.status.get(id);
    if (status?.kind === 'refused' && status.reason === 'duplicate-counter') return false;
    const content = snap.ledger.openedContent.get(id);
    return content === undefined || countedContent(content);
  };
  return (
    rows.filter((r) => r.author === device && after(r.c) && counts(r.id)).length +
    deleted.filter((d) => d.type === 'event' && d.author === device && after(d.c)).length
  );
}

const fail = (reason: string): RecoverResult => ({ ok: false, reason });
/** The signed event as a fact field: its wire form, so the embedded copy is the event byte for byte (06 §4). */
const embed = (ev: SignedEvent): unknown => JSON.parse(wireJson(ev)) as unknown;

/** The batch that would follow the closing batch template `t`: its range end, next position and the id `t` has once `signer` signs it. */
const nextAfter = (t: EventTemplate, signer: IdentitySigner) => ({ lastEnd: Number(t.tags.find((x) => x[0] === 'range')?.[2]), n: Number(tagOf(t, 'n')) + 1, prev: getEventHash({ ...t, pubkey: signer.pubkey }) });

/** What the closing batches of one device are built from. */
type Closing = { snap: Snapshot; d: string; person: string; rows: readonly EventRow[]; deleted: readonly DeletedRow[]; signer: IdentitySigner; now: number; relay: number | null };

/** Whether a closing batch of the device can count (spec 02 §2): its `device` fact is held, and doesn't lie past the cut of the device that added it. */
const closable = (a: Closing): boolean => a.snap.ledger.deviceFactSeen(a.d, a.person) && !addedPastACut(a.snap, a.d);

/** The device's next closing batch after `items` (its queued ones, in chain order), or null when nothing is left that a batch can cover. */
function nextClosing(port: RecoveryPort, a: Closing, items: readonly QueueItem[]): EventTemplate | null {
  const { snap, d, person, rows, deleted } = a;
  if (!closable(a)) return null;
  const last = items[items.length - 1];
  const after = last ? nextAfter(last.template, a.signer) : undefined;
  if (!unbatched(snap, rows, deleted, d, person, after?.lastEnd)) return null;
  return nextBatchTemplate(snap, rows, d, person, port.rng, a.now, { deleted, latestRelaySec: a.relay, after });
}

/** The cut a removal of the device must name to keep all that `items` and its valid chain cover. */
function cutAfter(a: Closing, items: readonly QueueItem[]): string {
  const last = items[items.length - 1];
  return last ? cutNaming(last.template, a.signer.pubkey) : lastCut(a.snap.ledger.chainFor(a.d, a.person));
}

/** spec 02 §4: whether the queued closing batches still follow the device's last valid batch. A later batch of its own that came in since would leave them on a fork. */
function followsChain(a: Closing, items: readonly QueueItem[]): boolean {
  const first = items[0];
  if (!first) return true;
  const chain = a.snap.ledger.chainFor(a.d, a.person), last = chain[chain.length - 1];
  return Number(tagOf(first.template, 'n')) === (last?.n ?? 0) + 1 && (last === undefined || tagOf(first.template, 'prev') === last.eventId);
}

/** Whether a removal at `cut`, after the closing batches `items`, would leave out something a closing batch or the device's own later batches cover. */
function leavesOut(port: RecoveryPort, a: Closing, items: readonly QueueItem[], cut: string | undefined): boolean {
  return !followsChain(a, items) || cut !== cutAfter(a, items) || nextClosing(port, a, items) !== null;
}

/** spec 03 §3: facts of the device no closing batch can cover, for a counter before them that is held neither as a fact nor as a deleted row. */
function beyondHole(a: Closing, items: readonly QueueItem[]): number {
  if (!closable(a)) return 0;
  const last = items[items.length - 1];
  return countAfter(a.snap, a.rows, a.deleted, a.d, a.person, last ? nextAfter(last.template, a.signer).lastEnd : undefined, true);
}

/**
 * Queues the closing batches of one device (spec 02 §2 case 2, 03 §3): its next batch over its stored facts and its deleted rows, then as many more, each chained to the one before, as the
 * batch limit needs (spec 02 §2 "Closing batches are chained": a recovery never cuts away a saved fact). `items` holds the ones an earlier call queued, in chain order (a crash between two
 * closing batches left the chain short: it is carried on from the last one), and gets the new ones appended. A device whose `device` fact isn't held gets no closing batch, whatever else is held
 * from it (nothing, or facts that can't count without that binding, even parked `unknown-device`): its cut is its last valid batch, or 0. A child's device is closed by its linked
 * guardian, who signs (spec 06 §4 batch row).
 */
async function queueClosing(port: RecoveryPort, a: Closing, items: QueueItem[]): Promise<void> {
  for (let t = nextClosing(port, a, items); t !== null; t = nextClosing(port, a, items)) {
    items.push(await port.queue.enqueue(recoveryQueueIds.close(a.d, items.length), 'Keep what your old device saved', t));
  }
}

/** What of `stay` this device has to remove itself (`RecoverOptions.stay`). */
function stayingRemoved(snap: Snapshot, stay: readonly string[]): Staying[] {
  const { children } = familyViewOf(snap.ledger.record);
  return [...new Set(stay)].sort().flatMap((device) => {
    const bound = snap.ledger.devices.get(device), cut = standingCut(snap, device);
    return bound && cut !== null && bound.by !== 'identity' && children.has(bound.person) ? [{ device, person: bound.person, cut }] : [];
  });
}

/**
 * Recovery (spec 02 §2 case 2; 05 §9): this device binds itself after every device the record lists for its person has
 * been removed by the identity. For each such device it carries (a) a closing batch over the counters after its last
 * valid batch, its own facts and its `deleted` rows (none to close: the cut names its last batch; no batch at all
 * either: cut `0`, spec 02 §4; a listed device whose `device` fact isn't held, whatever else is held from it, gets no
 * closing batch, and its cut is its last valid batch or 0, spec 02 §2), and (b) a 4469 identity removal whose cut names that batch; then (d) its own `device`
 * fact with `record_version` and (e) an identity batch covering its facts. The old device's work may still be coming in from the relays: a queued plan is moved on once
 * the signer has answered it, and looked at again before the cover is asked for and before the save (`moved`), so nothing held is left past the cut (spec 02 §2). A device that is removed
 * already (`standingCut`) gets no closing batch and keeps the cut it has, whatever it wrote since and whoever had removed it (spec 02 §2, §4). Every identity signature goes through the sign
 * queue with stable ids, so retries are byte-identical and a late answer counts (03 §3). All facts are stored in ONE
 * save, so the settle loop decides the carrier, the removals and the self-binding together (02 §4 rule 6); until every
 * signature is in, nothing is stored. The `device` fact comes first: every later fact's `l` must exceed it (05 §3).
 * Call again to continue after the signer answers. spec 02 §2: refused (nothing asked or queued) only while a restore is
 * under way (`restore-incomplete`) or the current root of the person's own vault isn't held (`own-root-missing`). A
 * closing batch covers every held counter of the old device by id and `c`, read from the clear tags, so facts it can't
 * read (no key, a newer Fathom, a thief's random `v`) are batched and kept, never cut away.
 */
export async function runRecovery(port: RecoveryPort, signer: IdentitySigner, opts: RecoverOptions = {}): Promise<RecoverResult> {
  const me = port.device;
  const P = port.person;
  const snap0 = port.snapshot();
  const record0 = snap0?.records[snap0.records.length - 1];
  if (!snap0 || !record0) return fail('no-family');
  // spec 03 §1, 02 §4: batches and identity removals are signed by the person's identity (a child: a linked guardian).
  if (!allowedSigners(record0, P).has(signer.pubkey)) return fail('signer-not-allowed');
  // spec 02 §2 case 2: recovery binds this device; once it is bound there is nothing left to do (a no-op, not a failure).
  if (snap0.ledger.devices.get(me)?.person === P) return { ok: true, removed: [] };
  const ids = recoveryQueueIds;
  const replaces = opts.replaces ?? [];
  // spec 02 §2: the replaced keys are device public keys (64 lowercase hex).
  if (!replaces.every((d) => HEX64.test(d))) return fail('invalid-replaces');

  /** The queued closing batches of a device, in chain order. Lock held. */
  const queuedCloses = async (d: string): Promise<QueueItem[]> => {
    const out: QueueItem[] = [];
    for (let item = await port.queue.get(ids.close(d)); item; item = await port.queue.get(ids.close(d, out.length))) out.push(item);
    return out;
  };
  /**
   * Whether an unlisted device stops counting with what is queued: what added it, or the device that did, lies past the cut its author gets. Lock held.
   */
  const pastTheCut = async (snap: Snapshot, d: string, seen: readonly string[] = []): Promise<boolean> => {
    const added = snap.ledger.facts.get(snap.ledger.devices.get(d)?.bindingFactId ?? ''), by = added?.author;
    if (!added || !by || by === d || by === me || seen.includes(by)) return false;
    if ((await port.queue.get(ids.remove(by))) === null) return pastTheCut(snap, by, [...seen, d]);
    const last = (await queuedCloses(by)).at(-1);
    return added.batchN === null && (last === undefined || added.counter > nextAfter(last.template, signer).lastEnd);
  };
  /**
   * The person's devices this recovery has to remove (spec 02 §2): those the record lists, and any other that counts here, but this one and those the identity has removed. Where the person agreed that
   * what still arrives may be cut (`dropLater`), one that only that would bring is left to the cut. Lock held.
   */
  const leaving = async (snap: Snapshot): Promise<string[]> => {
    const listed = snap.records.at(-1)?.devices[P] ?? [], out = new Set(listed);
    for (const d of liveDevices(snap, P)) if (!out.has(d) && !(opts.dropLater === true && (await pastTheCut(snap, d)))) out.add(d);
    return [...out].filter((d) => d !== me && snap.ledger.devices.get(d)?.by !== 'identity');
  };
  /** Of those, the ones not in `known`. Lock held. */
  const unknownTo = async (snap: Snapshot, known: readonly string[]): Promise<string[]> => (await leaving(snap)).filter((d) => !known.includes(d) && snap.ledger.identityCuts(d, P).length === 0);
  /** The child a device is bound to, where one of the replaced keys, bound to this person, set it up (spec 02 §2, §4); else null. */
  const childOf = (snap: Snapshot, d: string): string | null => {
    const b = snap.ledger.devices.get(d), record = snap.records.at(-1);
    if (!b || !record || !familyViewOf(record).children.has(b.person)) return null;
    const by = snap.ledger.facts.get(b.bindingFactId)?.author;
    return by !== undefined && by !== d && replaces.includes(by) && snap.ledger.devices.get(by)?.person === P ? b.person : null;
  };
  /** The live ones of those that the caller hasn't looked at (`RecoverOptions.leaves`). Lock held. */
  const unknownKids = async (snap: Snapshot): Promise<string[]> => {
    const out: string[] = [];
    if (opts.leaves) for (const [d, b] of snap.ledger.devices) if (b.by === null && !replaces.includes(d) && !opts.leaves.includes(d) && childOf(snap, d) !== null && !(opts.dropLater === true && (await pastTheCut(snap, d)))) out.push(d);
    return out;
  };

  // 1. The closing batches and removals, one queue item each; an existing item is rebuilt only when the signer has answered and more has come in since (spec 02 §2, 03 §3).
  const planned = await port.locked(async (): Promise<Planned> => {
    const snap = port.snapshot();
    const record = snap?.records[snap.records.length - 1];
    if (!snap || !record) return { old: [], willCut: [], stay: [], back: [] };
    // spec 02 §2 "Recovery also removes the key it replaces": a replaced key the caller names must be bound to this person in the ledger (an unknown key or another adult's key is
    // refused as `invalid-replaces`, nothing asked or queued: the person's identity may remove only its own person's devices, and a key taken from an untrusted file must not become
    // a removal that applies once that key binds elsewhere). One exception, spec 02 §2 "A guardian's recovery also removes the child devices the replaced device set up", §4: a child's
    // device, when the ledger binds it to a child this person is a linked guardian of and the binding fact was written by a replaced key of this person.
    const mine = (d: string): boolean => snap.ledger.devices.get(d)?.person === P;
    if (!replaces.every((d) => mine(d) || childOf(snap, d) !== null)) return 'invalid-replaces';
    // The devices the record lists for the person, the others of theirs that count, and the replaced keys, minus this device, minus keys the identity has already removed (a removed key stays
    // listed for history, 01 §3, and is not removed again).
    const gone = (d: string): boolean => snap.ledger.devices.get(d)?.by === 'identity';
    const listed = [...new Set([...(await leaving(snap)), ...replaces])].filter((x) => x !== me && !gone(x)).sort();
    // spec 02 §2: refused only while the restore is incomplete or the person's own vault root isn't held (the old
    // device's `device` facts and batches are under it).
    if (await port.restoreIncomplete()) return 'restore-incomplete';
    if (!port.ownRootHeld() && (opts.under === undefined || !port.epochHeld(P, familyViewOf(record).children.has(P) ? 'own' : 'family', opts.under))) return 'own-root-missing';
    // spec 02 §2 "Another device": the person is asked about each before anything is queued for the signer.
    const unasked = [...(opts.asked ? await unknownTo(snap, [...opts.asked, ...replaces]) : []), ...(await unknownKids(snap))];
    if (unasked.length > 0) return { unasked };
    // spec 02 §2: every counter held of the old device, in `events`, `parked` or the barrier, readable or not.
    const held = new Map<string, { rows: EventRow[]; deleted: DeletedRow[] }>();
    for (const d of listed) held.set(d, { rows: await port.factRows(d), deleted: await port.deletedRows(d) });
    // spec 02 §2, §4 rule 7: a child's device is removed (and closed) only by a guardian with a link from that child. Without one it is left out of the identity removals,
    // and the result says how many of its facts a removal would cut.
    const willCut: WillCut[] = [];
    // spec 02 §4: what a replaced device wrote after another device had removed it stays hidden, and is told.
    for (const d of new Set(replaces)) {
      const count = (gone(d) ? opts.stay?.includes(d) : standingCut(snap, d) !== null) === true ? hiddenPastCut(snap, d) : 0;
      if (count > 0) willCut.push({ device: d, count, why: 'removed-before' });
    }
    const left = new Set<string>();
    for (const d of listed) {
      const c = childOf(snap, d);
      if (c === null || linkedGuardians(record, c).has(P)) continue;
      const { rows, deleted } = held.get(d)!;
      willCut.push({ device: d, count: countAfter(snap, rows, deleted, d, c, undefined, true), why: 'unlinked-child' });
      left.add(d);
    }
    // spec 02 §2 "A child's root nobody has": closing a child's device writes into the child's own tier, under an older epoch where the current one isn't here. With no key of it at all the seal would fail on
    // every call: the device is left out like one without a link.
    const written = async (child: string): Promise<boolean> => port.writeTierHeld(child, 'own') || (await port.olderEpoch(child, 'own')) !== null;
    for (const d of listed) {
      const c = childOf(snap, d);
      if (c === null || left.has(d) || (await written(c))) continue;
      const { rows, deleted } = held.get(d)!;
      willCut.push({ device: d, count: countAfter(snap, rows, deleted, d, c, undefined, true), why: 'no-key' });
      left.add(d);
    }
    const stay = stayingRemoved(snap, opts.stay ?? []);
    for (const d of stay) if (!(await written(d.person))) return 'child-tier-missing'; // never left out: it would count again
    const now = port.nowSeconds();
    const relay = await port.latestRelaySec();
    const out: OldDevice[] = [];
    for (const d of listed.filter((x) => !left.has(x))) {
      const child = childOf(snap, d);
      const person = child ?? P;
      // The queued closing batches of an earlier call, in chain order.
      let items = await queuedCloses(d);
      const { rows, deleted } = held.get(d)!;
      const closing: Closing = { snap, d, person, rows, deleted, signer, now, relay };
      let removal = await port.queue.get(ids.remove(d));
      // spec 02 §2, §4: what is removed already stays removed where it is cut. A plan made before that was known is dropped, signed or not.
      const standing = standingCut(snap, d);
      if (standing !== null) {
        if (items.length > 0 || (removal !== null && tagOf(removal.template, 'cut') !== standing)) await port.forget([...items.map((x) => x.id), ids.remove(d)]);
        await port.queue.enqueue(ids.remove(d), 'Remove your old device', removalTemplate(d, standing, clampCreatedAt(now, relay)));
        out.push({ device: d, person, closes: [], items: [], cut: standing, rest: 0 });
        continue;
      }
      if (removal !== null && opts.dropLater !== true && [...items, removal].every((x) => x.state === 'signed') && leavesOut(port, closing, items, tagOf(removal.template, 'cut'))) {
        // Only the removal, unless the old device's own later batch came in: then the closing batches are built again after it, never beside it (spec 02 §4).
        const forked = !followsChain(closing, items);
        await port.forget([ids.remove(d), ...(forked ? items.map((x) => x.id) : [])]);
        removal = null;
        if (forked) items = [];
      }
      if (removal === null) {
        await queueClosing(port, closing, items);
        removal = await port.queue.enqueue(ids.remove(d), 'Remove your old device', removalTemplate(d, cutAfter(closing, items), clampCreatedAt(now, relay)));
      }
      // spec 03 §3: a batch range has no holes. A counter held neither as a fact nor as a deleted row (a truncated or altered export) ends the chain there; say what is cut.
      const rest = beyondHole(closing, items);
      if (rest > 0) willCut.push({ device: d, count: rest, why: 'chain-hole' });
      out.push({ device: d, person, closes: items.map((x) => x.id), items, cut: tagOf(removal.template, 'cut'), rest });
    }
    return { old: out, willCut, stay, back: wouldReturn(snap, out.map((o) => o.device), P, me).map((d) => d.device) };
  });
  if (typeof planned === 'string') return planned === 'child-tier-missing' ? { ok: false, reason: planned, final: true } : fail(planned);
  if ('unasked' in planned) return { ok: false, reason: 'waiting-for-signer', moved: true, unasked: planned.unasked };
  const { old, willCut, stay, back } = planned;
  // spec 02 §2: with nothing to remove, a recovery that names no replaced key has nothing to do; one that names keys the identity has already removed binds this device alone.
  if (old.length === 0 && replaces.length === 0) return fail('nothing-to-recover');

  // 2. Ask the signer with no lock held; silence leaves the items waiting (spec 03 §3).
  await port.queue.drain();
  const signed = new Map<string, SignedEvent>();
  for (const id of old.flatMap((o) => [ids.remove(o.device), ...o.closes])) {
    const item = await port.queue.get(id);
    if (item?.state === 'rejected') return fail('signer-refused');
    if (!item || item.state !== 'signed' || !item.signed) return fail('waiting-for-signer');
    signed.set(id, item.signed);
  }
  for (const o of old) {
    // The removal's cut must name the last closing batch as signed (a different signer would change its id), and each closing batch must follow the one before it.
    const cut = tagOf(signed.get(ids.remove(o.device))!, 'cut');
    const closes = o.closes.map((id) => signed.get(id)!);
    const last = closes[closes.length - 1];
    if ((last && cut !== `${tagOf(last, 'n')}:${last.id}`) || closes.some((b, i) => i > 0 && tagOf(b, 'prev') !== closes[i - 1]!.id)) {
      // The signer changed what it was asked to sign: these items can never agree. Forget them so a request builds them anew; the reason is final, not retried by a timer.
      await port.locked(() => port.forget([...o.closes, ids.remove(o.device)]));
      return { ok: false, reason: 'cut-mismatch', final: true };
    }
  }

  /** Whether more of an old device's work is held now than these requests keep. Lock held. */
  const more = async (): Promise<boolean> => {
    const snap = port.snapshot();
    if (!snap) return false;
    if (JSON.stringify(stayingRemoved(snap, opts.stay ?? [])) !== JSON.stringify(stay)) return true;
    // Another device the replaced ones had removed is known only now: the caller has it signed first.
    if (wouldReturn(snap, old.map((o) => o.device), port.person, port.device).some((d) => !back.includes(d.device))) return true;
    // Nor does a device of the person that turned up since come to count by this save (spec 02 §2).
    if ((await unknownTo(snap, old.map((o) => o.device))).length > 0 || (await unknownKids(snap)).length > 0) return true;
    const now = port.nowSeconds(), relay = await port.latestRelaySec();
    for (const o of old) {
      const standing = standingCut(snap, o.device);
      if (standing !== null) {
        if (o.items.length > 0 || o.cut !== standing) return true;
        continue;
      }
      if (opts.dropLater === true) continue;
      const closing: Closing = { snap, d: o.device, person: o.person, rows: await port.factRows(o.device), deleted: await port.deletedRows(o.device), signer, now, relay };
      if (leavesOut(port, closing, o.items, o.cut) || beyondHole(closing, o.items) > o.rest) return true;
    }
    return false;
  };
  // Before the signer is asked to cover facts that name a cut already behind.
  if (await port.locked(more)) return { ok: false, reason: 'waiting-for-signer', moved: true };

  // 3-4. This device's own facts and the covering batch, then everything in one save.
  const bound = await bindSelf(port, { old, stay, signed, coverId: ids.cover(me), opts, more });
  return bound.ok ? { ok: true, removed: old.map((o) => o.device), ...(willCut.length > 0 ? { willCut } : {}) } : bound;
}

/**
 * The version of the family record that a device which binds itself names (spec 02 §2, 05 §3): the newest. One exception: that version came as a message, so its place isn't known here. It can be further on
 * than anything this device holds, and then whoever has the `family` fact that carries it would find this device's fact before it, and nobody would bind the device. So it names the newest version
 * whose place is known here and which lists no device of the person, in itself or in any later one, that the identity hasn't removed: by then, with those `leaving` in this same save. That is what every phone
 * checks (`selfBindOk` in bindings.ts); a device that only another device removed doesn't pass. Where no version fits, the newest, with room left above everything held (save.ts).
 */
function versionToName(snap: Snapshot, person: string, leaving: readonly string[]): number {
  const { records, ledger } = snap, newest = records.at(-1)!.version, listed = (at: number): string[] => records[at]!.devices[person] ?? [];
  // Up to the first version that lists a device of the person, the place is 0 for everybody.
  const first = records.findIndex((_, at) => listed(at).length > 0), placed = (at: number): boolean => first < 0 || at < first || ledger.selfBindAnchor(person, records[at]!.version) !== null;
  if (placed(records.length - 1)) return newest;
  for (let at = records.length - 1; at >= 0 && listed(at).every((d) => leaving.includes(d) || ledger.identityCuts(d, person).length > 0); at--) if (placed(at)) return records[at]!.version;
  return newest;
}

/**
 * Steps 3 and 4 of recovery, and the whole route of self-binding (`old` empty): seal this device's `device` fact (for
 * recovery also each old device's closing batch and removal carrier) once and keep them until the covering identity batch
 * is signed, then store them with that batch in ONE `saveMany` (spec 02 §2 cases 1 and 2, 05 §9). Nothing is stored
 * before the batch is signed (`waiting-for-signer`); call again to continue.
 */
async function bindSelf(
  port: RecoveryPort,
  ctx: { old: readonly OldDevice[]; stay?: readonly Staying[]; signed: ReadonlyMap<string, SignedEvent>; coverId: string; opts: Pick<RecoverOptions, 'label' | 'platform' | 'under'>; more?: () => Promise<boolean> },
): Promise<Outcome> {
  const me = port.device;
  const P = port.person;
  const ids = recoveryQueueIds;
  const { old, stay = [], signed, coverId, opts } = ctx;
  // The request set's identity: the old devices (sorted), their queue ids with the events signed for them, the cover id, and the older epochs of children's tiers that it goes under.
  let key = '';

  // This device's facts, sealed once and kept until the covering batch is signed (its template covers these ids).
  const sealed = await port.locked(async (): Promise<SealedFact[] | Outcome> => {
    const snap = port.snapshot();
    const record = snap?.records[snap.records.length - 1];
    if (!snap || !record) return fail('no-family');
    // Worked out anew at every try: the root can have come since (spec 02 §2 "A child's root nobody has").
    const kids = new Map<string, string>();
    for (const child of new Set([...old, ...stay].map((o) => o.person).filter((x) => x !== P))) { const epoch = await port.olderEpoch(child, 'own'); if (epoch !== null) kids.set(child, epoch); }
    key = JSON.stringify({ old: old.map((o) => o.device), ids: old.flatMap((o) => [ids.remove(o.device), ...o.closes]).map((id) => `${id}=${signed.get(id)!.id}`), cover: coverId, ...(stay.length > 0 ? { stay } : {}), ...(kids.size > 0 ? { kids: [...kids] } : {}) });
    let pending = await port.pending();
    if (pending && pending.key !== key) {
      // M1c final review M5: sealed for another request set (a self-binding before this recovery, another device listed
      // since, another signer): never stored as this one. Its cover can never count either; reseal below.
      await port.forget([pending.cover]);
      pending = null;
    }
    let kept = pending?.sealed ?? null;
    if (!kept) {
      // A cover item over facts that were never stored can never count: it is dropped with them.
      await port.forget([coverId]);
      // spec 06 §4 batch, device rows: the person's widest tier.
      const tierName: TierName = familyViewOf(record).children.has(P) ? 'own' : 'family';
      // spec 02 §2, 04 §6: under the key an earlier device of the person was introduced under, so that whoever could read that one reads this one.
      // Where the current root isn't here, all of it goes under the older epoch the person agreed to, the closing batches too (04 §6); where it can't be told yet which one is current, under the newest here.
      const older = port.epochNow(P, tierName) !== null ? undefined : opts.under ?? (port.ownRootHeld() ? await port.olderEpoch(P, tierName) ?? undefined : undefined);
      const inTierOf = (person: string): { epochId?: string } => { const epoch = person === P ? older : kids.get(person); return epoch === undefined ? {} : { epochId: epoch }; };
      const under = introductionEpoch(snap, await port.allRows(), P, (epoch) => port.epochHeld(P, tierName, epoch)) ?? older ?? null;
      // spec 02 §2: the self-bound fact names a record version (`versionToName`). A device that had bound itself before has that fact already: it counts again once what stood in its way is removed.
      const reqs: SaveRequest[] = old.length > 0 && boundItself(snap, me) ? [] : [
        {
          vaultOwner: P,
          tierName,
          ...(under === null ? {} : { epochId: under }),
          content: { type: 'device', item: deviceItemId(me), op: 'create', set: { device: me, label: opts.label ?? 'This device', platform: opts.platform ?? 'web', record_version: versionToName(snap, P, old.filter((o) => o.person === P).map((o) => o.device)) } },
        },
      ];
      for (const o of old) {
        for (const id of o.closes) {
          const b = signed.get(id)!;
          // spec 06 §4 batch row: a closing batch sits in its chain's person's widest tier (a child's: `own`), carried here by this guardian's device.
          reqs.push({ vaultOwner: o.person, tierName: o.person === P ? tierName : 'own', ...inTierOf(o.person), content: { type: 'batch', item: b.id.slice(0, 32), op: 'create', set: { batch: embed(b) } } });
        }
        const rm = signed.get(ids.remove(o.device))!;
        // spec 06 §4 device row: the removal is an edit of the old device's item, with the signed 4469 verbatim; a child's device item is in the child's vault, under its widest tier (spec 02 §4).
        reqs.push({
          vaultOwner: o.person,
          tierName: o.person === P ? tierName : 'own',
          ...inTierOf(o.person),
          content: { type: 'device', item: deviceItemId(o.device), op: 'edit', set: { removal: { by: 'identity', cut: tagOf(rm, 'cut')!, event: embed(rm) } } },
        });
        // spec 02 §4, 04 §6: and once more under each epoch the old device was bound under, for a phone that has missed the current one.
        const now = port.epochNow(o.person, o.person === P ? tierName : 'own') ?? inTierOf(o.person).epochId;
        reqs.push(...readableCopies(o.person, o.person === P ? tierName : 'own', verifySignedEvent(rm)!, o.device, tagOf(rm, 'cut')!, bindingEpochs(snap, await port.allRows(), o.device, o.person).filter((epoch) => epoch !== now)));
      }
      // spec 02 §4: what only a replaced device had removed, and this person can't sign for, this device removes: the same batch covers it, so it never counts in between.
      for (const d of stay) reqs.push({ vaultOwner: d.person, tierName: 'own', ...inTierOf(d.person), content: { type: 'device', item: deviceItemId(d.device), op: 'edit', set: { removal: { by: 'device', cut: d.cut } } } });
      const r = await port.seal(reqs);
      if (!r.ok) return fail(`seal:${r.reason}${r.detail ? `:${r.detail}` : ''}`);
      kept = r.sealed;
      await port.setPending({ key, cover: coverId, sealed: kept });
    }
    if ((await port.queue.get(coverId)) === null) {
      // spec 02 §2, 03 §3: the identity batch covering this device's facts, over the sealed facts as rows.
      const now = port.nowSeconds();
      const rows = [...(await port.factRows(me)), ...kept.map((f) => rowOf(f, now))];
      const t = nextBatchTemplate(snap, rows, me, P, port.rng, now, { deleted: await port.deletedRows(me), latestRelaySec: await port.latestRelaySec() });
      if (!t) return fail('nothing-to-cover');
      await port.queue.enqueue(coverId, 'Confirm this device', t);
    }
    return kept;
  });
  if (!Array.isArray(sealed)) return sealed;

  // The covering batch, then everything in one save.
  await port.queue.drain();
  return port.locked(async (): Promise<Outcome> => {
    const item = await port.queue.get(coverId);
    if (item?.state === 'rejected') return fail('signer-refused');
    if (!item || item.state !== 'signed' || !item.signed) return fail('waiting-for-signer');
    const snap = port.snapshot();
    const record = snap?.records[snap.records.length - 1];
    if (!snap || !record) return fail('no-family');
    const kept = await port.pending();
    // Resealed meanwhile (another call, another request set): this cover no longer matches; the next call goes on.
    if (!kept || kept.key !== key) return fail('waiting-for-signer');
    const tierName: TierName = familyViewOf(record).children.has(P) ? 'own' : 'family';
    // It is read where the `device` fact it confirms is read: under the same key. A device that had bound itself before has that fact and its first batch there already; this later batch goes where all else it writes goes.
    const [first] = kept.sealed, introduced = first!.req.content.type === 'device' && first!.req.content.op === 'create';
    const cover: SaveRequest = { vaultOwner: P, tierName, ...(introduced ? { epochId: readFactHeader(first!.event.content).epochId } : {}), content: { type: 'batch', item: item.signed.id.slice(0, 32), op: 'create', set: { batch: embed(item.signed) } } };
    // spec 02 §2: the last look, under the lock the save runs in.
    if (ctx.more && (await ctx.more())) return { ok: false, reason: 'waiting-for-signer', moved: true };
    // The pending set is cleared in the save's own commit (M1c final review L2): never a stored set with a pending copy.
    const saved = await port.save(kept.sealed, [cover]);
    if (!saved.ok) {
      // M1c final review M5: a save refused for any reason but waiting is not retried as is: the next call reseals
      // (new counters and `l`, a new cover template) instead of offering the same refused set for ever.
      await port.setPending(null);
      await port.forget([coverId]);
      // spec 02 §2: a save refused for its content (not a lost writer, not a stale seal) will be refused again by the next round (say a closing batch that can never count): stop with the reason, retried on request only.
      if (saved.reason === 'not-writer' || saved.reason === 'no-family' || saved.detail === 'stale-sealed') return fail(`${saved.reason}${saved.detail ? `:${saved.detail}` : ''}`);
      return { ok: false, reason: `stuck:${saved.detail ?? saved.reason}`, final: true };
    }
    await port.forget([coverId, ...old.flatMap((o) => [...o.closes, ids.remove(o.device)])]);
    return { ok: true };
  });
}

/** A child's device closed and removed by its linked guardian: the cut the removal names, and how many closing batches were stored. */
export type CloseChildResult = { ok: true; cut: string; batches: number } | { ok: false; reason: string; final?: true };

export interface CloseChildOptions {
  /** The person agreed that work may be dropped: what arrives after the removal was queued is not covered. */
  dropLater?: boolean;
  /** Asked once every signature is in, right before anything is stored: `false` stores nothing (`more-to-close`; what is signed is kept). For a caller that must first keep the child from writing. */
  beforeStore?: () => Promise<boolean>;
}

/**
 * A linked guardian closes a child's device and removes it, without touching its own device's binding (spec 02 §2 "Closing batches are chained", §4 rules 1 and 7; 06 §4 batch row): chained
 * closing batches over the facts of `device` this profile holds (stored, parked or deleted rows), signed by the guardian's identity `signer` (which needs a 4465 link from the child), and the
 * identity's removal of the device at the last of them, all carried by this device in the child's `own` tier in ONE save, as a recovery does for a child's device. The removal is part of it
 * because the ledger admits a carried closing batch only while an identity removal names it (06 §4 batch row). So a caller that cannot open the child's profile (a PIN nobody knows) still keeps
 * every fact of the child this profile holds. Nothing is stored until every signature is in (`waiting-for-signer`; call again); a repeat after a stop sends byte-identical requests (queue ids
 * as for `recover`, 03 §3).
 *
 * The child can go on writing until the removal is stored, and nothing they write may be cut without a word (15 §3). So each call first looks for more than the queued closing batches
 * cover: if there is any, only the queued removal is forgotten, signed or not, the further closing batches are chained after the last one, and the removal is queued again at the new cut.
 * It looks again under the lock right before the save, and stores nothing (`more-to-close`; call again) when something arrived while the signer was asked. The closing batches already signed
 * are kept, so every round covers more. A refused item is left as it is (03 §3: asked again only when the person asks). `dropLater`: the person agreed that work may be dropped, so what
 * arrives once the removal is queued is not looked for, and the removal ends with the signer's first answers. Once the removal is stored, what is written after it is past its cut.
 *
 * Returns the cut, `<n>:<batch id>` of the chain's last batch (`0` for none). Reasons: `not-a-child-device`, `not-linked` (no 4465 link: the device can only be removed
 * at the batch it already has, by the guardian's device, 02 §4 rule 7), `already-removed` (by a device removal), `signer-not-allowed`, `child-tier-missing` (final), `recovery-in-progress`,
 * `waiting-for-signer`, `more-to-close`, `signer-refused`, `cut-mismatch` (final), `stuck:<why>` (final), `not-writer`.
 */
export async function runCloseChildDevice(port: RecoveryPort, signer: IdentitySigner, device: string, opts: CloseChildOptions = {}): Promise<CloseChildResult> {
  const failC = (reason: string): CloseChildResult => ({ ok: false, reason });
  if (!HEX64.test(device)) return failC('not-a-child-device');
  const ids = recoveryQueueIds;
  /** What the closing batches are built from as the store is now. Lock held. */
  const closingOf = async (snap: Snapshot, person: string): Promise<Closing> =>
    ({ snap, d: device, person, rows: await port.factRows(device), deleted: await port.deletedRows(device), signer, now: port.nowSeconds(), relay: await port.latestRelaySec() });
  const planned = await port.locked(async (): Promise<{ child: string; items: QueueItem[]; cut: string | undefined; done: string | null } | string> => {
    const snap = port.snapshot();
    const record = snap?.records[snap.records.length - 1];
    if (!snap || !record) return 'no-family';
    const b = snap.ledger.devices.get(device);
    if (!b || !familyViewOf(record).children.has(b.person)) return 'not-a-child-device';
    // spec 02 §4 rule 7: only a guardian with a link from the child signs its batches; the identity that signs here is the person's.
    if (signer.pubkey !== port.person) return 'signer-not-allowed';
    if (!linkedGuardians(record, b.person).has(signer.pubkey)) return 'not-linked';
    if (b.by === 'device') return 'already-removed';
    if (b.by === null && !port.writeTierHeld(b.person, 'own') && (await port.olderEpoch(b.person, 'own')) === null) return 'child-tier-missing';
    // The save below clears the recovery's pending set in its commit; never one that is waiting for its own cover.
    if (b.by === null && (await port.pending()) !== null) return 'recovery-in-progress';
    // Already removed by the identity (an earlier call stored it and stopped before it forgot its queue items): nothing more to store.
    if (b.by === 'identity') return { child: b.person, items: [], cut: undefined, done: b.cut ?? '0' };
    const items: QueueItem[] = [];
    for (let k = 0; ; k++) {
      const item = await port.queue.get(ids.close(device, k));
      if (!item) break;
      items.push(item);
    }
    const closing = await closingOf(snap, b.person);
    let removal = await port.queue.get(ids.remove(device));
    const refused = [...items, removal].some((x) => x?.state === 'rejected');
    // Not while one of them still waits for the signer: each new plan would be another request on its screen (03 §3). The look before the save sees what came meanwhile.
    const answered = [...items, removal].every((x) => x === null || x.state === 'signed');
    if (removal !== null && !refused && answered && opts.dropLater !== true && leavesOut(port, closing, items, tagOf(removal.template, 'cut'))) {
      const forked = !followsChain(closing, items);
      await port.forget([ids.remove(device), ...(forked ? items.map((x) => x.id) : [])]);
      if (forked) items.length = 0;
      removal = null;
    }
    if (removal === null) {
      await queueClosing(port, closing, items);
      removal = await port.queue.enqueue(ids.remove(device), 'Remove your old device', removalTemplate(device, cutAfter(closing, items), clampCreatedAt(closing.now, closing.relay)));
    }
    return { child: b.person, items, cut: tagOf(removal.template, 'cut'), done: null };
  });
  if (typeof planned === 'string') return planned === 'child-tier-missing' ? { ok: false, reason: planned, final: true } : failC(planned);
  const { child, items, cut: plannedCut, done } = planned;
  const closes = items.map((x) => x.id);
  if (done !== null) {
    await port.locked(() => port.forget([...closes, ids.remove(device)]));
    return { ok: true, cut: done, batches: 0 };
  }

  // Ask the signer with no lock held; silence leaves the items waiting (spec 03 §3).
  await port.queue.drain();
  const signed: SignedEvent[] = [];
  for (const id of closes) {
    const item = await port.queue.get(id);
    if (item?.state === 'rejected') return failC('signer-refused');
    if (!item || item.state !== 'signed' || !item.signed) return failC('waiting-for-signer');
    signed.push(item.signed);
  }
  const removal = await port.queue.get(ids.remove(device));
  if (removal?.state === 'rejected') return failC('signer-refused');
  if (!removal || removal.state !== 'signed' || !removal.signed) return failC('waiting-for-signer');
  // A later call has queued the removal again at a further cut while this one waited: that one goes on with it.
  if (tagOf(removal.template, 'cut') !== plannedCut) return failC('more-to-close');
  const rm = removal.signed;
  const last = signed[signed.length - 1];
  const cut = tagOf(rm, 'cut') ?? '';
  if ((last && cut !== `${tagOf(last, 'n')}:${last.id}`) || signed.some((b, i) => i > 0 && tagOf(b, 'prev') !== signed[i - 1]!.id)) {
    // The signer changed what it was asked to sign: these items can never agree. Forget them so a request builds them anew; final, not retried by a timer.
    await port.locked(() => port.forget([...closes, ids.remove(device)]));
    return { ok: false, reason: 'cut-mismatch', final: true };
  }
  if (opts.beforeStore !== undefined && !(await opts.beforeStore())) return failC('more-to-close');
  return port.locked(async (): Promise<CloseChildResult> => {
    const snap = port.snapshot();
    if (!snap) return failC('no-family');
    if ((await port.pending()) !== null) return failC('recovery-in-progress');
    // What arrived while the signer was asked: the next call closes over it. Judged against the batches this call is about to store, whatever the queue holds by now.
    if (opts.dropLater !== true && leavesOut(port, await closingOf(snap, child), items, cut)) return failC('more-to-close');
    // spec 06 §4 batch row: the closing batches sit in the child's `own` tier, carried by this guardian's device; spec 06 §4 device row: the removal is an edit of the child's device item.
    // Where the tier's current epoch isn't here, both go under the newest one that is (spec 02 §2 "A child's root nobody has").
    const older = await port.olderEpoch(child, 'own'), named = older === null ? {} : { epochId: older };
    const reqs: SaveRequest[] = signed.map((b) => ({ vaultOwner: child, tierName: 'own', ...named, content: { type: 'batch', item: b.id.slice(0, 32), op: 'create', set: { batch: embed(b) } } }));
    reqs.push({ vaultOwner: child, tierName: 'own', ...named, content: { type: 'device', item: deviceItemId(device), op: 'edit', set: { removal: { by: 'identity', cut, event: embed(rm) } } } });
    const under = port.epochNow(child, 'own') ?? older;
    reqs.push(...readableCopies(child, 'own', verifySignedEvent(rm)!, device, cut, bindingEpochs(snap, await port.allRows(), device, child).filter((epoch) => epoch !== under)));
    const saved = await port.save([], reqs);
    if (!saved.ok) {
      await port.forget([...closes, ids.remove(device)]);
      if (saved.reason === 'not-writer' || saved.reason === 'no-family') return failC(saved.reason);
      // A save refused for its content will be refused again by the next round: stop with the reason, retried on request only.
      return { ok: false, reason: `stuck:${saved.detail ?? saved.reason}`, final: true };
    }
    await port.forget([...closes, ids.remove(device)]);
    return { ok: true, cut, batches: signed.length };
  });
}

/**
 * The person asked to try again (spec 03 §3: a refusal is retried only then, and a new template is built only then; review G1-01): forgets this signer's
 * refused recovery, close-child and self-binding items, and this device's own refused batch, so the next `recover`, `closeChildDevice`, `selfBind` or `requestBatch` builds them anew and asks again. A refused
 * closing batch takes the later closing batches of its chain and the removal with it (each names the one before); a refused removal goes alone (it is
 * rebuilt at the same cut); a refused cover or self-binding goes alone (it is rebuilt over the kept sealed facts). While this device is bound to nobody, so are the removals a recovery has signed
 * before it begins (`confirmRemovals`), and so they are while a restore or a new sign-in isn't over yet (`finishing`): it saves them once it is bound, and waits for them. Nothing else is touched or asked.
 */
export async function retryRefusedRecovery(port: RecoveryPort, finishing = false): Promise<void> {
  await port.locked(async () => {
    const items = await port.queue.list(), bound = port.snapshot()?.ledger.devices.get(port.device)?.person === port.person;
    const close = /^recover:([0-9a-f]{64}):close(?::(\d+))?$/;
    const drop = new Set<string>();
    for (const item of items) {
      if (item.state !== 'rejected' || !(bound && !finishing ? /^(?:recover|selfbind|batch):/ : /^(?:recover|selfbind|batch|readable-removal):/).test(item.id)) continue;
      drop.add(item.id);
      const m = close.exec(item.id);
      if (!m) continue;
      const k = Number(m[2] ?? 0);
      for (const other of items) {
        const o = close.exec(other.id);
        if (o && o[1] === m[1] && Number(o[2] ?? 0) > k) drop.add(other.id);
      }
      drop.add(recoveryQueueIds.remove(m[1]!));
    }
    if (drop.size > 0) await port.forget([...drop]);
  });
}

export type SelfBindResult = { ok: true } | { ok: false; reason: string; final?: true };

/**
 * Self-binding of a first device (spec 02 §2 case 1, 03 §3): a lone `device` fact is parked (`unknown-device`) because a
 * self-bound device counts only once an identity batch covers it, so the fact and that batch are stored together. It is
 * for a device that isn't bound yet; reasons: `already-bound`, `no-family`, `signer-not-allowed`,
 * `recovery-in-progress` (a recovery has facts waiting), `waiting-for-signer` (nothing stored; call again), `signer-refused`.
 */
export async function runSelfBind(port: RecoveryPort, signer: IdentitySigner, opts: { label: string; platform: string }): Promise<SelfBindResult> {
  const snap = port.snapshot();
  const record = snap?.records[snap.records.length - 1];
  if (!snap || !record) return fail('no-family');
  if (snap.ledger.devices.has(port.device)) return fail('already-bound');
  if (!allowedSigners(record, port.person).has(signer.pubkey)) return fail('signer-not-allowed');
  // A recovery's pending facts (more than this device's own) must finish through `recover`, not be covered here.
  const pending = await port.locked(() => port.pending());
  if (pending && pending.cover !== selfBindQueueId(port.device)) return fail('recovery-in-progress');
  return bindSelf(port, { old: [], signed: new Map(), coverId: selfBindQueueId(port.device), opts });
}

/**
 * Recover this device after a restore (spec 02 §2 case 2, 05 §9): close and remove every old device of the person with
 * the identity `signer`, then bind this device to itself. Returns `waiting-for-signer` until every signature is in; call
 * again (on foreground, reconnect, or every 30 s while visible) to continue. Nothing is stored before then.
 */
export function recover(f: Fathom, deps: { signer: IdentitySigner; label?: string; platform?: string; replaces?: readonly string[]; stay?: readonly string[] }): Promise<RecoverResult> {
  return f.recover(deps.signer, { label: deps.label, platform: deps.platform, replaces: deps.replaces, stay: deps.stay });
}
