import { type Batch, parseBatch, verifyChain } from '../batches/batch';
import { readFactHeader } from '../crypto/fact-cipher';
import {
  cutJudge,
  cachedRemoval,
  carriedIdentityRemoval,
  type CutJudge,
  type DeviceBinding,
  type DeviceFactVersion,
  type KeptCut,
  mergeCuts,
  type RemovalCache,
  resolveBindingsWithConflicts,
  type TrustView,
  trustMeet,
} from '../bindings/bindings';
import type { KeptRemoval } from '../bindings/kept-removals';
import { deepFreeze } from '../bytes';
import { type VerifiedEvent, type VerifyCache, verifySignedEvent } from '../events/event';
import { KIND_FACT, readFactTags } from '../events/fact-event';
import { type KeyLookup, openFactMemo, openOwnFact, type OpenResult, stillOpens, type UnreadableMemo } from '../events/seal';
import { authorityFor, type TierName } from '../facts/authority';
import type { FactContent } from '../facts/content';
import type { FactType } from '../facts/types';
import { deviceItemId, validateFactFields } from '../facts/fields';
import { byKey, checkDeviceSequence, compareFacts, isCanonicalL, maxL } from '../facts/order';
import { allowedSigners, type FamilyRecord, familyViewOf, linkedGuardians, parseFamilyRecord } from '../family/record';

export interface LedgerInput {
  events: readonly VerifiedEvent[];
  keyFor: KeyLookup;
  tierIndex(tierId: string): { vaultOwner: string; tierName: TierName } | null;
  /** The accepted chain of family records, oldest first; at least one. */
  records: readonly FamilyRecord[];
  /** The identity removals this device keeps (spec 02 §4 "Kept removals"): they count whether or not a fact that carries them is here and opens. Required, so that no reader forgets them. */
  removals: readonly KeptRemoval[];
  /** The devices an unfinished removal on this device says stay removed (spec 02 §4): handed on as they are, and looked at only where something would be sent to one. They change no verdict here. */
  heldBack?: ReadonlySet<string>;
  /**
   * Facts this device erased (its `deleted` rows that record `l`): predecessors in the per-device sequence and
   * duplicate-counter checks only, never folded or accepted (spec 05 §7 "The barrier follows its cause"). The caller
   * passes only rows whose cause is accepted (spec 05 §9 Restore), so a forged barrier row changes no verdict.
   */
  erased?: readonly ErasedFact[];
  /** This device, and the keys it keeps for its own facts alone (spec 04 §5): tried for those no other key here opens. `roots`: the keys of kept roots nothing names, for its own words only. */
  own?: { device: string; keys(tierId: string, epochId: string): Uint8Array[]; roots?(tierId: string, epochId: string): Uint8Array[] };
}

/** An erased fact as its barrier row records it (spec 05 §7). */
export interface ErasedFact {
  id: string;
  author: string;
  c: number;
  l: string;
}

export type FactStatus =
  | { kind: 'accepted' }
  | { kind: 'parked'; reason: 'no-key' | 'newer-version' | 'unknown-tier' | 'unknown-device' | 'binding-conflict' }
  | { kind: 'refused'; reason: string }
  | { kind: 'beyond-cut' };

export interface LedgerFact {
  id: string;
  author: string;
  vaultOwner: string;
  tierName: TierName;
  tierId: string;
  /** Authenticated fact header epoch; projection access checks the exact contributing ciphertext. */
  epochId: string;
  counter: number;
  l: string;
  /** The event's `created_at` as signed: a display hint only (spec 03 §6); never used for order, which is `l` (spec 05 §3). */
  createdAt: number;
  content: FactContent;
  /** The n of the batch that covers this fact; non-null means confirmed (spec 03 §4). Always null for batch facts. */
  batchN: number | null;
  /** The root it opened with, where its epoch id can stand for several (`OpenedFact.root`). */
  root?: string;
}

/** The root under which what is accepted of an epoch was first written, where its id can stand for several; else null (spec 04 §6). No device writes below the `l` of its own `device` fact, so a root that came
 * later isn't the first, whoever names it and whenever. */
export function firstRoot(ledger: Pick<Ledger, 'facts'>, tierId: string, epochId: string): string | null {
  let first: LedgerFact | null = null;
  for (const f of ledger.facts.values()) if (f.root !== undefined && f.tierId === tierId && f.epochId === epochId && (first === null || compareFacts(f, first) < 0)) first = f;
  return first?.root ?? null;
}

/** A fact event held of a device, whatever became of it: what can be counted of what a removal cuts (spec 02 §2). */
export interface HeldFact {
  id: string;
  counter: number;
  /** Null: it did not open (no key, a newer Fathom, bad bytes). Author and counter are readable without decrypting (spec 02 §2). */
  content: FactContent | null;
  status: FactStatus;
  /** Whether a cut of its author leaves it out. A fact that did not open gets no `beyond-cut` status, and is placed against the cuts by its id and counter here. A fact refused for its counter or sequence is not: of two at one counter, the one kept is the one told. */
  beyondCut: boolean;
  /** Beyond a cut only because the batch it names isn't here, so that it can still turn out to count. */
  open?: true;
}

export interface Ledger {
  record: FamilyRecord;
  /** Accepted facts only. */
  facts: ReadonlyMap<string, LedgerFact>;
  status: ReadonlyMap<string, FactStatus>;
  devices: ReadonlyMap<string, DeviceBinding>;
  /** Devices bound to no one: contested between people, or their binding failed to settle (spec 02 §2, §4 rule 6). */
  conflicts: ReadonlySet<string>;
  /**
   * The device's valid batch chain in that person's vault, checked against the person's allowed signers: the longest
   * valid branch, which can be a fork (say a thief's, signed by a live signer) rather than the batches a cut names. So
   * it is not where a cut device's facts sit: under a cut, a fact's `batchN` is the n of the batch covering it in the
   * earliest cut's ancestry (within every applying cut), not its position here (spec 02 §4).
   */
  chainFor(device: string, person: string): readonly Batch[];
  /**
   * The highest `l` among every fact that opened, whatever its status (accepted, parked or refused), '0' when none:
   * where a save picks its next `l` from (spec 05 §3 "Choosing `l` when saving").
   */
  openedHighWater: string;
  /**
   * The cuts of every valid identity removal of `device` signed by an identity allowed to act for `person`, from any
   * opened carrier (spec 02 §4 rule 1: no create for the device is needed), sorted. Applies to a device with no binding too.
   */
  identityCuts(device: string, person: string): readonly string[];
  /** Every identity removal this ledger was judged with: those kept, and those an opened fact carries, whoever signed them. */
  removals: readonly KeptRemoval[];
  /** `LedgerInput.heldBack`: these are sent no root and no key, whatever the ledger says of them. */
  heldBack?: ReadonlySet<string>;
  /**
   * Whether the `device` fact that creates `device` (item `deviceItemId(device)`, op `create`) opened in `person`'s vault,
   * whatever its status (accepted, parked or refused by a later rule). False only when that fact never arrived or never
   * opened; it says nothing about whether the device is bound (spec 02 §2 recovery: a listed device gets no closing batch
   * only when this is false).
   */
  deviceFactSeen(device: string, person: string): boolean;
  /**
   * The `l` a self-bound device's own first `device` fact naming `recordVersion` is measured against, null meaning 0:
   * that of the record version that last listed `person`'s devices (spec 05 §3).
   */
  selfBindAnchor(person: string, recordVersion: number): string | null;
  /**
   * The `l` the device's next fact must follow (spec 05 §3): that of its highest-counter fact that passed the sequence
   * check, erased facts included (spec 05 §7); null when there is none.
   */
  sequenceTail(device: string): string | null;
  /** The content of every fact that opened, whatever its status (spec 05 §7: what can still reference a blob). */
  openedContent: ReadonlyMap<string, FactContent>;
  /**
   * Every fact event held of `device`, whatever its status (`facts` has the accepted ones only, so nothing beyond a cut is ever there). A row whose tags don't read has no counter,
   * can't be placed, and isn't listed. Erased facts aren't held, so they aren't listed either (spec 05 §7).
   */
  heldFacts(device: string): readonly HeldFact[];
  /** The authors of the facts held under this tier that didn't open, whatever the reason: no key, a key that doesn't fit, a newer Fathom, bad bytes. Anything may be in them, a removal too. */
  unopened(tierId: string): ReadonlySet<string>;
  /** The epochs under which facts held under this tier lie that have no key here. */
  unopenedEpochs(tierId: string): ReadonlySet<string>;
  /** This device's own facts that lie under a key which gave way (spec 04 §5): opened here with the one kept for them, or not at all. Nobody else can read them. Not its batches and configs, which aren't read that way. */
  ownApart: ReadonlySet<string>;
}

interface Evaluated {
  facts: Map<string, LedgerFact>;
  status: Map<string, FactStatus>;
  /** Opened device facts the ledger itself refused (duplicate counter, per-device sequence): carriers of identity removals only. */
  carriers: Set<string>;
  /** Per bound device, the `l` of its last fact in counter order that passed the sequence check, phantoms included. */
  tails: Map<string, string>;
}

export interface LedgerOptions {
  /** Rounds of the facts and bindings loop before unsettled devices are blocked (spec 02 §4 rule 6). Default 16. */
  maxRounds?: number;
  /** Signature checks already passed, shared across builds; ids are still recomputed every time (spec 05 §4). */
  verifyCache?: VerifyCache;
  /** Successful `openFact` results by event id, shared across builds; failures are not kept here (they go to `unreadable`, spec 05 §4). */
  openCache?: Map<string, OpenResult>;
  /**
   * Verdicts of facts that could not be opened, by verified event id, shared across builds (spec 05 §4). A remembered `no-key`
   * still goes through the key lookup each time, so a key that has arrived opens the fact; only the decoding is skipped.
   */
  unreadable?: UnreadableMemo;
  /** Told when a fact's shape check throws, which is a fault in Fathom: the fact's id and the kind of error, never the error itself, whose message can quote the fact. */
  onError?: (error: Error) => void;
}

// spec 02 §4 rule 6.
const MAX_ROUNDS = 16;

interface BindState {
  bindings: ReadonlyMap<string, DeviceBinding>;
  conflicts: ReadonlySet<string>;
}

/** An erased fact standing in its device's sequence (spec 05 §7). */
interface Phantom {
  id: string;
  author: string;
  counter: number;
  l: string;
  phantom: true;
}
const isPhantom = (f: LedgerFact | Phantom): f is Phantom => 'phantom' in f;

/** What a person writes: all that is read with a root nothing names any more (spec 04 §5). Never what says who counts, which keys there are or what a batch covers. */
const WORDS: ReadonlySet<FactType> = new Set<FactType>(['entry', 'project', 'todo', 'habit', 'habit.check', 'plan.block', 'cal.event', 'cal.override', 'cal.calendar']);
/** What is never read with a key kept for this device's own facts (spec 04 §5): nobody else can read it, so for them its chain ends before such a batch. The next batch covers the same facts again, where all can read it. */
const NOT_KEPT: ReadonlySet<FactType> = new Set<FactType>(['batch', 'vault.config']);
const ownWords = (r: Extract<OpenResult, { ok: true }> | null): Extract<OpenResult, { ok: true }> | null => (r && WORDS.has(r.fact.content.type) ? r : null);

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const stateKey = (s: BindState) => JSON.stringify([[...s.bindings.entries()].sort(byKey), [...s.conflicts].sort()]);

/** Verify, open, bind, confirm and sequence-check a set of fact events (spec 05 §6, 05 §3, 02 §4, 03 §3-4). Pure. */
export function buildLedger(input: LedgerInput, opts: LedgerOptions = {}): Ledger {
  const record = input.records[input.records.length - 1];
  if (!record) throw new Error('ledger: no family record');
  const view = familyViewOf(record);
  const opened = new Map<string, LedgerFact>();
  const openedStatus = new Map<string, FactStatus>();

  // spec 05 §6 steps 2, 4, 5: one event once, opened with its tier key, parsed totally, placed in a known tier.
  const seen = new Set<string>();
  // spec 05 §3: a save's `l` comes from every opened fact held, whatever its status (`l` is checked when content parses).
  let openedHighWater = '0';
  const openedContent = new Map<string, FactContent>();
  const heldBy = new Map<string, { id: string; counter: number }[]>();
  const unopenedBy = new Map<string, Set<string>>(), keyless = new Map<string, Set<string>>();
  const ownApart = new Set<string>();
  for (const ev of [...input.events].sort(byId)) {
    if (seen.has(ev.id)) continue;
    seen.add(ev.id);
    const tags = ev.kind === KIND_FACT ? readFactTags(ev) : null;
    if (tags) {
      const list = heldBy.get(ev.pubkey);
      if (list) list.push({ id: ev.id, counter: tags.counter });
      else heldBy.set(ev.pubkey, [{ id: ev.id, counter: tags.counter }]);
    }
    // spec 05 §4: only ok results are cached, by event id (a failure may turn into a success once its key arrives); an unreadable
    // fact leaves a verdict in `opts.unreadable` that is checked against the keys again before it is believed.
    // A hit counts only while this build can still read the fact's tier and epoch (a key lookup that returns a 32-byte
    // key), so the result doesn't depend on what earlier builds cached. Cached content is frozen: it is shared between builds.
    let r = opts.openCache?.get(ev.id);
    if (r && !stillOpens(r, input.keyFor)) r = undefined;
    if (!r) {
      r = openFactMemo(ev, input.keyFor, opts.unreadable);
      if (r.ok) {
        deepFreeze(r.fact.content);
        opts.openCache?.set(ev.id, r);
      } else if (tags && ev.pubkey === input.own?.device && (r.reason === 'no-key' || r.reason === 'decrypt-failed')) {
        // Never cached: a cached result stands for a key that anybody's facts are read with.
        const misses = r.reason === 'decrypt-failed', own = openOwnFact(ev, input.own.keys), kept = (own && !NOT_KEPT.has(own.fact.content.type) ? own : null) ?? (input.own.roots ? ownWords(openOwnFact(ev, input.own.roots)) : null);
        if (kept) { deepFreeze(kept.fact.content); r = kept; }
        // One left unread on purpose isn't lost.
        if (kept || misses && !own) ownApart.add(ev.id);
      }
    }
    if (!r.ok) {
      if (r.reason === 'not-a-fact') continue;
      if (tags) {
        const by = unopenedBy.get(tags.tierId);
        if (by) by.add(ev.pubkey);
        else unopenedBy.set(tags.tierId, new Set([ev.pubkey]));
        // The verdict remembers the epoch, so the row isn't decoded again (spec 05 §4).
        if (r.reason === 'no-key') { const seen = opts.unreadable?.get(ev.id), { epochId } = seen?.reason === 'no-key' ? seen : readFactHeader(ev.content), under = keyless.get(tags.tierId); if (under) under.add(epochId); else keyless.set(tags.tierId, new Set([epochId])); }
      }
      openedStatus.set(
        ev.id,
        r.reason === 'no-key' || r.reason === 'newer-version' ? { kind: 'parked', reason: r.reason } : { kind: 'refused', reason: `open:${r.reason}` },
      );
      continue;
    }
    openedHighWater = maxL(openedHighWater, r.fact.content.l);
    openedContent.set(ev.id, r.fact.content);
    const place = input.tierIndex(r.fact.tierId);
    if (!place) {
      openedStatus.set(ev.id, { kind: 'parked', reason: 'unknown-tier' });
      continue;
    }
    // spec 06 §4 feature field shapes: `owner` is the vault owner and `shared` is refused in a child's vault.
    // spec 05 §3: one signed fact never stops a rebuild, so a shape check that throws refuses that fact alone. Nothing else is caught here.
    let shaped = false;
    try {
      shaped = validateFactFields(r.fact.content, { owner: place.vaultOwner, child: view.children.has(place.vaultOwner) }, r.fact.createdAt);
    } catch (cause) {
      const error = Object.assign(new Error(`the shape check of fact ${ev.id} threw ${cause instanceof Error ? cause.name : typeof cause}`), { name: 'FactShapeFault' });
      try { opts.onError?.(error); } catch { /* a reporter's own failure changes no verdict */ }
    }
    if (!shaped) {
      openedStatus.set(ev.id, { kind: 'refused', reason: 'bad-fields' });
      continue;
    }
    opened.set(ev.id, {
      id: ev.id,
      author: r.fact.author,
      vaultOwner: place.vaultOwner,
      tierName: place.tierName,
      tierId: r.fact.tierId,
      epochId: r.fact.epochId,
      counter: r.fact.counter,
      l: r.fact.content.l,
      createdAt: r.fact.createdAt,
      content: r.fact.content,
      batchN: null,
      ...(r.fact.root === undefined ? {} : { root: r.fact.root }),
    });
  }

  // spec 03 §3: a batch fact carries the signed 4461 verbatim and normally its device is the fact's author, so a device
  // supplies its own chain. spec 06 §4 note: batch facts are judged by what they carry, not by being batched, so they
  // count toward chains even before their author is bound (that is how a self-binding gets confirmed). The one
  // exception, a closing batch carried for another device in recovery (06 §4 batch row), is decided below.
  const allowed = (person: string): ReadonlySet<string> => allowedSigners(record, person);
  const widest = (person: string): TierName => (view.children.has(person) ? 'own' : 'family');
  const batchesBy = new Map<string, Batch[]>();
  // Each embedded batch is verified and parsed once per build (M1b final review, I5).
  const carried = new Map<string, Batch>();
  // Batch facts that reach the chains, and those that don't (other tiers), for the per-device bound below.
  const batchFacts: { f: LedgerFact; b: Batch }[] = [];
  // Batch facts carried by a device other than the chain's: closing-batch candidates (spec 06 §4 batch row).
  const foreign: { f: LedgerFact; b: Batch }[] = [];
  for (const f of [...opened.values()]) {
    if (f.content.type !== 'batch') continue;
    // spec 05 §4: embedded events go through the shared verification cache.
    const ev = verifySignedEvent(f.content.set?.batch, opts.verifyCache);
    const b = ev ? parseBatch(ev) : null;
    if (b) carried.set(f.id, b);
    if (!b) {
      opened.delete(f.id);
      openedStatus.set(f.id, { kind: 'refused', reason: 'bad-batch' });
      continue;
    }
    if (b.device !== f.author) {
      foreign.push({ f, b });
      continue;
    }
    batchFacts.push({ f, b });
    // spec 06 §4 batch row: a batch fact sits in its owner's widest tier; one elsewhere (say an adult's private tier,
    // which not every device can read) feeds no chain, so every device sees the same chains.
    if (f.tierName !== widest(f.vaultOwner)) continue;
    // Chains are keyed by (device, vault owner): no one can supply a chain for someone else's device (spec 02 §2 contest rule).
    const key = `${b.device}|${f.vaultOwner}`;
    const chain = batchesBy.get(key);
    if (chain) chain.push(b);
    else batchesBy.set(key, [b]);
  }
  // spec 03 §4: only batches signed by one of the person's allowed signers can sit in a chain, so the others are
  // dropped before chains are built (I5: junk batches cost nothing more after their one verification). The chains are
  // built from a set of held batches; the closing batches admitted in a round of the settle loop add to that set.
  interface Sources {
    chainFor(device: string, person: string): readonly Batch[];
    batchesFor(device: string, person: string): readonly Batch[];
    judge: CutJudge;
  }
  const makeSources = (held: ReadonlyMap<string, readonly Batch[]>): Sources => {
    const signedCache = new Map<string, readonly Batch[]>();
    const batchesFor = (device: string, person: string): readonly Batch[] => {
      const key = `${device}|${person}`;
      let c = signedCache.get(key);
      if (!c) {
        const ok = allowed(person);
        c = (held.get(key) ?? []).filter((b) => ok.has(b.signer));
        signedCache.set(key, c);
      }
      return c;
    };
    const chainCache = new Map<string, readonly Batch[]>();
    const chainFor = (device: string, person: string): readonly Batch[] => {
      const key = `${device}|${person}`;
      let c = chainCache.get(key);
      if (!c) {
        c = verifyChain(device, batchesFor(device, person), allowed(person)).valid;
        chainCache.set(key, c);
      }
      return c;
    };
    return { chainFor, batchesFor, judge: cutJudge({ chainFor, batchesFor }, allowed) };
  };
  let base = makeSources(batchesBy);
  // spec 03 §4: a batch can only extend its device's valid chain by one (or fork inside it), so a batch fact whose n is
  // more than the chain length + 1 cannot sit in any chain: refused `batch-too-far` (M1b obligation: bound batch facts).
  // Such a batch is in no valid branch, so removing it leaves every chain as computed; the sources are rebuilt anyway.
  const tooFar = batchFacts.filter(({ f, b }) => b.n > base.chainFor(b.device, f.vaultOwner).length + 1);
  if (tooFar.length > 0) {
    for (const { f, b } of tooFar) {
      opened.delete(f.id);
      carried.delete(f.id);
      openedStatus.set(f.id, { kind: 'refused', reason: 'batch-too-far' });
      const key = `${b.device}|${f.vaultOwner}`;
      batchesBy.set(key, (batchesBy.get(key) ?? []).filter((x) => x !== b));
    }
    base = makeSources(batchesBy);
  }

  // spec 06 §4 batch row (Decision 10): a closing batch in recovery (02 §2 case 2) may be carried by a device bound or
  // self-binding to the same person, when an identity removal of that chain's device has a cut naming that batch.
  // Validity still comes only from the identity signature and the chain. The parts that need no binding are judged
  // here: the person's widest tier, an allowed signer, a valid identity removal (02 §4 rule 1: wherever it is carried)
  // whose cut is exactly `<n>:<batch id>` (or a batch on the `prev` path to one, chained closing batches, spec 02 §2), and the
  // same bound as above against the chain of the device's own batches plus the closing batches carried for it (so a carried
  // batch never gets past it). The carrier's binding is judged inside the settle loop (rule 6).
  const removalCache: RemovalCache = new Map();
  const namedCuts = new Set<string>();
  const removalsOf = new Map<string, { signer: string; cut: string }[]>();
  const judged = new Map(input.removals.map((r) => [r.event.id, r] as const));
  const count = (r: { device: string; signer: string; cut: string }): void => {
    namedCuts.add(`${r.device}|${r.signer}|${r.cut}`);
    const removals = removalsOf.get(r.device);
    if (removals) removals.push({ signer: r.signer, cut: r.cut });
    else removalsOf.set(r.device, [{ signer: r.signer, cut: r.cut }]);
  };
  input.removals.forEach(count);
  for (const f of opened.values()) {
    if (f.content.type !== 'device') continue;
    const r = carriedIdentityRemoval(f.content, (raw, device) => cachedRemoval(removalCache, raw, device, opts.verifyCache));
    if (!r) continue;
    count(r);
    const had = judged.get(r.eventId);
    if (had && (had.from.length === 0 || had.from.includes(f.author))) continue;
    judged.set(r.eventId, had ? { ...had, from: [...had.from, f.author] } : { event: r.event, device: r.device, signer: r.signer, cut: r.cut, from: [f.author] });
  }
  const removals = [...judged.values()];
  // spec 02 §4 rules 1, 7: the identity removals of a device that apply for `person`, wherever they are carried.
  const identityCuts = (device: string, person: string): readonly string[] => {
    const ok = allowed(person);
    return [...new Set((removalsOf.get(device) ?? []).filter((r) => ok.has(r.signer)).map((r) => r.cut))].sort();
  };
  const deviceFactSeen = (device: string, person: string): boolean => {
    const item = deviceItemId(device);
    for (const f of opened.values()) if (f.content.type === 'device' && f.content.op === 'create' && f.content.item === item && f.vaultOwner === person) return true;
    return false;
  };
  const namedByIdentity = (b: Batch, person: string): boolean => [...allowed(person)].some((s) => namedCuts.has(`${b.device}|${s}|${b.n}:${b.eventId}`));
  const closing = new Map<string, { f: LedgerFact; b: Batch }>();
  foreign.sort((x, y) => byId(x.f, y.f));
  // spec 02 §2 "Closing batches are chained", 02 §4 (a cut names that batch and its ancestry): a recovery may carry several closing
  // batches for one device, and the removal's cut names only the last. The ones before it are admitted as its ancestors: the
  // batches reached from a named one along `prev`, each the same device's, in the same vault, one `n` lower.
  const namedForeign = new Set<string>();
  const peers = new Map<string, number>();
  for (const { f, b } of foreign) {
    peers.set(`${b.device}|${f.vaultOwner}`, (peers.get(`${b.device}|${f.vaultOwner}`) ?? 0) + 1);
    if (namedByIdentity(b, f.vaultOwner)) namedForeign.add(f.id);
  }
  const ancestorOf = new Set<string>();
  {
    const byBatch = new Map<string, { f: LedgerFact; b: Batch }[]>();
    for (const x of foreign) {
      const key = `${x.b.device}|${x.f.vaultOwner}|${x.b.eventId}`, group = byBatch.get(key);
      if (group) group.push(x);
      else byBatch.set(key, [x]);
    }
    const heads = foreign.filter(({ f }) => namedForeign.has(f.id));
    while (heads.length > 0) {
      const { f, b } = heads.pop()!;
      if (b.prev === null) continue;
      for (const x of byBatch.get(`${b.device}|${f.vaultOwner}|${b.prev}`) ?? []) {
        if (x.b.n !== b.n - 1 || ancestorOf.has(x.f.id)) continue;
        ancestorOf.add(x.f.id);
        heads.push(x);
      }
    }
  }
  for (const { f, b } of foreign) {
    const reason =
      f.tierName !== widest(f.vaultOwner) || !allowed(f.vaultOwner).has(b.signer) || !(namedForeign.has(f.id) || ancestorOf.has(f.id))
        ? 'batch-not-own-chain'
        : b.n > base.chainFor(b.device, f.vaultOwner).length + (peers.get(`${b.device}|${f.vaultOwner}`) ?? 1)
          ? 'batch-too-far'
          : null;
    if (reason !== null) {
      opened.delete(f.id);
      carried.delete(f.id);
      openedStatus.set(f.id, { kind: 'refused', reason });
      continue;
    }
    closing.set(f.id, { f, b });
  }
  // spec 06 §4 batch row: the closing batches whose carrier is bound to the person whose vault (and chain) it is.
  // spec 06 §4 batch row: for a child's device the carrier may instead be a device bound to a guardian with a 4465 link from that child, when that guardian signed the batch.
  const admittedBy = (bindings: ReadonlyMap<string, DeviceBinding>): string[] =>
    [...closing.values()]
      .filter(({ f, b }) => {
        const carrier = bindings.get(f.author)?.person;
        if (carrier === undefined) return false;
        return carrier === f.vaultOwner || (b.signer === carrier && linkedGuardians(record, f.vaultOwner).has(carrier));
      })
      .map(({ f }) => f.id);
  const sourcesCache = new Map<string, Sources>();
  const sourcesFor = (admitted: readonly string[]): Sources => {
    if (admitted.length === 0) return base;
    const key = admitted.join(',');
    let src = sourcesCache.get(key);
    if (!src) {
      const held = new Map<string, readonly Batch[]>(batchesBy);
      for (const id of admitted) {
        const { f, b } = closing.get(id)!;
        const k = `${b.device}|${f.vaultOwner}`;
        held.set(k, [...(held.get(k) ?? []), b]);
      }
      src = makeSources(held);
      sourcesCache.set(key, src);
    }
    return src;
  };

  // spec 02 §4 rule 1: the resolver gets every device fact that opened and passed field validation. Binding, cut and
  // backdating are its job; the ledger marks only what it alone refuses as carrier-only (identity removals still count).
  // A blocked device binds nothing and removes nothing by device: all its facts are carrier-only, so a device bound
  // only through it falls away (spec 02 §4 rule 6). Its identity removals still apply (rule 1).
  const deviceVersions = (carriers: ReadonlySet<string>, blocked: ReadonlySet<string>): DeviceFactVersion[] =>
    [...opened.values()]
      .filter((f) => f.content.type === 'device')
      .map((f) => ({
        factId: f.id,
        author: f.author,
        counter: f.counter,
        vaultOwner: f.vaultOwner,
        tierName: f.tierName,
        content: f.content,
        ...(carriers.has(f.id) || blocked.has(f.author) ? { carrierOnly: true } : {}),
      }));
  // Cuts seen in the last two rounds of an unsettled attempt are kept (all of them, spec 02 §4 and rule 6), and
  // devices bound then but unbound once others are blocked count as conflicts. Both only grow.
  const keptCuts = new Map<string, readonly KeptCut[]>();
  const everBound = new Set<string>();
  // Identity removal events are verified once per build, however many times the resolver runs (M9): `removalCache` above.
  // Bindings from a set of device-fact versions, with `blocked` devices (bound to no one) taken out (spec 02 §2, §4),
  // over the chains of `src` (the batches held plus the closing batches admitted in this round).
  const bind = (deviceFacts: DeviceFactVersion[], blocked: ReadonlySet<string>, src: Sources): BindState => {
    const r = resolveBindingsWithConflicts(
      { records: input.records, deviceFacts, removals: input.removals, chainFor: src.chainFor, contestChainFor: base.chainFor, batchesFor: src.batchesFor },
      { keepCuts: keptCuts, removalCache, verifyCache: opts.verifyCache },
    );
    const bindings = new Map([...r.bindings].filter(([d]) => !blocked.has(d)));
    const lost = [...everBound].filter((d) => !bindings.has(d));
    return { bindings, conflicts: new Set([...r.conflicts, ...blocked, ...lost]) };
  };

  // spec 05 §3: the record version a self-bound fact names, or the latest earlier one that lists any device for the person.
  // A `family` fact carries a version when its embedded record is the chain's record of that version.
  const carriedVersion = new Map<string, number>();
  for (const f of opened.values()) {
    if (f.content.type !== 'family') continue;
    const ev = verifySignedEvent(f.content.set?.record, opts.verifyCache);
    const rec = ev ? parseFamilyRecord(ev, opts.verifyCache) : null;
    if (rec && input.records.some((r) => r.eventId === rec.eventId)) carriedVersion.set(f.id, rec.version);
  }
  // spec 05 §3, 06 §4 family row: a carrier counts only if the `family` rule allows it with this round's bindings: the
  // managing guardian's device, in the managing guardian's `family` tier.
  const authorisedCarrier = (f: LedgerFact, bindings: ReadonlyMap<string, DeviceBinding>): boolean =>
    authorityFor({ family: view, vaultOwner: f.vaultOwner, tierName: f.tierName, personOfDevice: (d) => bindings.get(d)?.person ?? null })(
      { id: f.id, author: f.author, content: f.content },
      f.content.op === 'create' ? 'create' : 'edit',
      null,
    ).ok;
  // spec 05 §3: the anchor is the lowest l of the accepted, authorised `family` facts carrying that version, else 0 (null).
  const anchorFor = (version: unknown, person: string, accepted: ReadonlyMap<string, LedgerFact>, bindings: ReadonlyMap<string, DeviceBinding>): string | null => {
    if (typeof version !== 'number') return null;
    let at = input.records.findIndex((r) => r.version === version);
    while (at >= 0 && (input.records[at]!.devices[person] ?? []).length === 0) at--;
    if (at < 0) return null;
    const named = input.records[at]!.version;
    const ls = [...accepted.values()]
      .filter((f) => carriedVersion.get(f.id) === named && authorisedCarrier(f, bindings))
      .map((f) => ({ l: f.l, id: f.id }))
      .sort(compareFacts);
    return ls[0]?.l ?? null;
  };

  // spec 03 §3: the batch a batch fact carries counts for placing only if it sits in the device's valid chain, and,
  // when the device is cut, in every cut's ancestry (spec 02 §4).
  const placedBatchN = (src: Sources, f: LedgerFact, device: string, person: string, cuts: readonly string[]): number | null => {
    const b = carried.get(f.id);
    return b ? src.judge.placeBatch(device, person, cuts, b) : null;
  };

  // spec 05 §7: erased facts stay predecessors in their device's sequence and counter checks; one still held counts as held.
  // Grouped per author, then each group sorted once: O(n log n) however many rows the barrier holds.
  const phantoms = new Map<string, Phantom[]>();
  for (const e of input.erased ?? []) {
    if (seen.has(e.id) || !Number.isSafeInteger(e.c) || !isCanonicalL(e.l)) continue;
    const p: Phantom = { id: e.id, author: e.author, counter: e.c, l: e.l, phantom: true };
    const list = phantoms.get(e.author);
    if (list) list.push(p);
    else phantoms.set(e.author, [p]);
  }
  for (const list of phantoms.values()) list.sort((a, b) => a.counter - b.counter || byId(a, b));

  // Per device: binding, cut, counter uniqueness, Lamport sequence, confirmation (spec 05 §6 steps 3 and 6).
  // `anchors` are the family facts that count as accepted when anchoring self-bound devices (spec 05 §3).
  const evaluate = ({ bindings, conflicts }: BindState, anchors: ReadonlyMap<string, LedgerFact>): Evaluated => {
    const facts = new Map(opened);
    const status = new Map(openedStatus);
    const carriers = new Set<string>();
    const tails = new Map<string, string>();
    // spec 06 §4 batch row: a closing batch whose carrier is not bound to the vault's person this round is refused as the
    // old rule refused it, and like it takes no part in its carrier's counters or sequence.
    const admitted = admittedBy(bindings);
    const src = sourcesFor(admitted);
    for (const id of closing.keys()) {
      if (admitted.includes(id)) continue;
      facts.delete(id);
      status.set(id, { kind: 'refused', reason: 'batch-not-own-chain' });
    }
    const refuse = (f: LedgerFact, reason: string) => {
      status.set(f.id, { kind: 'refused', reason });
      if (f.content.type === 'device') carriers.add(f.id);
    };
    const byDevice = new Map<string, LedgerFact[]>();
    for (const f of facts.values()) {
      const list = byDevice.get(f.author);
      if (list) list.push(f);
      else byDevice.set(f.author, [f]);
    }
    // A bound device whose held facts were all erased still has a sequence tail (spec 05 §7).
    for (const d of phantoms.keys()) if (!byDevice.has(d) && bindings.has(d)) byDevice.set(d, []);
    for (const [device, held] of [...byDevice.entries()].sort(byKey)) {
      const binding = bindings.get(device);
      if (!binding) {
        // spec 02 §2: a device contested between people (or unsettled) is bound to no one; its facts wait with that reason.
        const reason = conflicts.has(device) ? 'binding-conflict' : 'unknown-device';
        for (const f of held) status.set(f.id, { kind: 'parked', reason });
        continue;
      }
      // spec 05 §7: erased facts are judged in the sequence like held ones, but take no status.
      const list: (LedgerFact | Phantom)[] = [...held, ...(phantoms.get(device) ?? [])];
      list.sort((a, b) => a.counter - b.counter || byId(a, b));
      // spec 02 §4: with cuts, a fact's place is the batch of every cut's ancestry that covers it (null: beyond a cut).
      const cuts = binding.cuts.map((c) => c.cut);
      const pos = new Map(list.map((f) => [f.id, src.judge.place(device, binding.person, cuts, { id: f.id, author: f.author, counter: f.counter })] as const));
      // spec 05 §3: of two facts with one counter, the one a batch of the device's valid chain covers is kept, else the
      // lower event id; the other is refused. With cuts, only a batch within every cut counts (spec 02 §4), so a
      // substitute beyond a cut never wins.
      const kept = new Map<number, LedgerFact | Phantom>();
      for (const f of list) {
        const k = kept.get(f.counter);
        if (!k || (pos.get(f.id) !== null && pos.get(k.id) === null)) kept.set(f.counter, f);
      }
      let prevL: string | null = null;
      for (const f of list) {
        if (kept.get(f.counter) !== f) {
          if (!isPhantom(f)) refuse(f, 'duplicate-counter');
          continue;
        }
        if (isPhantom(f)) {
          // spec 05 §7: an erased fact counts as a predecessor exactly when, held, it would have been accepted.
          if (cuts.length > 0 && (pos.get(f.id) ?? null) === null) continue;
          if (checkDeviceSequence({ l: f.l, prevL, bindingL: binding.bindingL, anchorL: null }) === 'ok') prevL = f.l;
          continue;
        }
        const close = closing.get(f.id);
        if (close) {
          // spec 06 §4 batch row: a closing batch is judged by the chain it belongs to, so by every applying cut on that
          // chain's device (spec 02 §4: a batch beyond a removal's cut is dropped), never by its carrier's cuts.
          const owner = bindings.get(close.b.device);
          if (!owner) {
            status.set(f.id, { kind: 'parked', reason: conflicts.has(close.b.device) ? 'binding-conflict' : 'unknown-device' });
            continue;
          }
          if (owner.person !== f.vaultOwner) {
            status.set(f.id, { kind: 'refused', reason: 'batch-not-own-chain' });
            continue;
          }
          if (src.judge.placeBatch(close.b.device, owner.person, owner.cuts.map((c) => c.cut), close.b) === null) {
            status.set(f.id, { kind: 'beyond-cut' });
            continue;
          }
        } else {
          // spec 06 §4 note: a batch fact is placed by the n of the batch it carries, not by being batched.
          const placedAt = f.content.type === 'batch' ? placedBatchN(src, f, device, binding.person, cuts) : (pos.get(f.id) ?? null);
          // spec 02 §4: facts of a cut device count only within every cut (the named batch and its ancestry).
          if (cuts.length > 0 && placedAt === null) {
            status.set(f.id, { kind: 'beyond-cut' });
            continue;
          }
        }
        // spec 05 §3: a self-bound device's own binding fact is measured against the anchor, every other fact against its binding.
        const isSelfBindingFact = binding.selfBound && f.id === binding.bindingFactId;
        const verdict = checkDeviceSequence({
          l: f.l,
          prevL,
          bindingL: isSelfBindingFact ? null : binding.bindingL,
          anchorL: isSelfBindingFact ? anchorFor(f.content.set?.record_version, binding.person, anchors, bindings) : null,
        });
        if (verdict !== 'ok') {
          refuse(f, `sequence:${verdict}`);
          continue;
        }
        prevL = f.l;
        facts.set(f.id, { ...f, batchN: f.content.type === 'batch' ? null : (pos.get(f.id) ?? null) });
        status.set(f.id, { kind: 'accepted' });
      }
      if (prevL !== null) tails.set(device, prevL);
    }
    for (const id of [...facts.keys()]) if (status.get(id)?.kind !== 'accepted') facts.delete(id);
    return { facts, status, carriers, tails };
  };
  const statusKey = (e: Evaluated) => JSON.stringify([...e.status.entries()].sort(byKey));

  // spec 05 §6 step 6, 05 §3: bindings decide which facts are accepted (and the anchors), and the facts the ledger
  // refuses decide which device facts may only carry removals, so repeat until nothing changes. If that does not
  // settle within the cap, every device whose binding or facts are still changing, or that is in conflict in either of
  // the last two rounds, is bound to no one (spec 02 §4 rule 6) and the loop starts again. Once settled after a cap,
  // blocking may only have taken trust away (`trustMeet` against every round seen before a cap): a device it newly
  // bound is blocked too and the loop starts again. The blocked set only grows, so it ends.
  const maxRounds = Math.max(1, Math.floor(opts.maxRounds ?? MAX_ROUNDS));
  const authors = new Set([...opened.values()].map((f) => f.author));
  const authorOf = (id: string) => opened.get(id)?.author;
  const trustOf = (s: BindState): TrustView => ({ bound: s.bindings, conflicts: s.conflicts });
  const preCap: TrustView[] = [];
  let blocked: ReadonlySet<string> = new Set();
  attempt: for (;;) {
    // spec 06 §4 batch row, 02 §4 rule 6: the closing batches a round admits come from that round's bindings, and the
    // next round's bindings are computed over the chains they make; at the fixed point both agree.
    let state = bind(deviceVersions(new Set(), blocked), blocked, base);
    // The first round trusts every opened family fact as an anchor; later rounds only the accepted ones.
    let ev = evaluate(state, opened);
    let previous = { state, ev };
    for (let round = 0; round < maxRounds; round++) {
      const next = bind(deviceVersions(ev.carriers, blocked), blocked, sourcesFor(admittedBy(state.bindings)));
      const ev2 = evaluate(next, ev.facts);
      if (stateKey(next) === stateKey(state) && statusKey(ev2) === statusKey(ev)) {
        if (preCap.length > 0) {
          // spec 02 §4 rule 6: blocking can only take trust away.
          const { drop } = trustMeet(preCap, trustOf(next));
          if (drop.size > 0) {
            blocked = new Set([...blocked, ...drop]);
            continue attempt;
          }
        }
        const selfBindAnchor = (person: string, recordVersion: number): string | null => anchorFor(recordVersion, person, ev2.facts, next.bindings);
        const settled = sourcesFor(admittedBy(next.bindings));
        const heldFacts = (device: string): HeldFact[] => {
          const binding = next.bindings.get(device);
          const cuts = binding?.cuts.map((c) => c.cut) ?? [];
          const out: HeldFact[] = [];
          for (const { id, counter } of heldBy.get(device) ?? []) {
            const status = ev2.status.get(id);
            if (!status) continue;
            const unplaced = !opened.has(id) && binding !== undefined && cuts.length > 0 && settled.judge.place(device, binding.person, cuts, { id, author: device, counter }) === null;
            const beyondCut = status.kind === 'beyond-cut' || unplaced, open = beyondCut && binding !== undefined && settled.judge.open(device, binding.person, cuts, { id, author: device, counter });
            out.push({ id, counter, content: openedContent.get(id) ?? null, status, beyondCut, ...(open ? { open } : {}) });
          }
          return out;
        };
        return {
          record,
          facts: ev2.facts,
          status: ev2.status,
          devices: next.bindings,
          conflicts: next.conflicts,
          chainFor: settled.chainFor,
          openedHighWater,
          identityCuts,
          removals,
          ...(input.heldBack ? { heldBack: input.heldBack } : {}),
          deviceFactSeen,
          selfBindAnchor,
          sequenceTail: (device: string) => ev2.tails.get(device) ?? null,
          openedContent,
          heldFacts,
          unopened: (tierId: string) => unopenedBy.get(tierId) ?? new Set<string>(),
          unopenedEpochs: (tierId: string) => keyless.get(tierId) ?? new Set<string>(),
          ownApart,
        };
      }
      previous = { state, ev };
      state = next;
      ev = ev2;
    }
    preCap.push(trustOf(previous.state), trustOf(state));
    const devices = new Set([...previous.state.bindings.keys(), ...state.bindings.keys(), ...previous.state.conflicts, ...state.conflicts]);
    const changing = new Set(
      [...devices].filter(
        (d) =>
          JSON.stringify(previous.state.bindings.get(d)) !== JSON.stringify(state.bindings.get(d)) ||
          previous.state.conflicts.has(d) !== state.conflicts.has(d),
      ),
    );
    // spec 02 §4 rule 6: a device in conflict in either round stays in conflict.
    for (const d of [...previous.state.conflicts, ...state.conflicts]) changing.add(d);
    for (const [id, s] of ev.status) {
      const was = previous.ev.status.get(id);
      const a = authorOf(id);
      if (a !== undefined && JSON.stringify(was) !== JSON.stringify(s)) changing.add(a);
    }
    for (const b of [...previous.state.bindings.values(), ...state.bindings.values()]) {
      everBound.add(b.device);
      if (b.cuts.length > 0) keptCuts.set(b.device, mergeCuts(keptCuts.get(b.device) ?? [], b.cuts));
    }
    const grown = new Set([...blocked, ...changing]);
    // Fail closed: if nothing new can be blocked, no author is trusted (every fact then waits as a binding conflict).
    blocked = grown.size > blocked.size ? grown : new Set([...grown, ...authors]);
  }
}
