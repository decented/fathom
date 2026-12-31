import { HEX64 } from '../bytes';
import { type Batch, batchCovers, cutAncestry, type FactRef, positionOf } from '../batches/batch';
import { type VerifiedEvent, type VerifyCache, verifySignedEvent } from '../events/event';
import { authorityFor, type TierName } from '../facts/authority';
import { type FactContent, isPlainObject } from '../facts/content';
import { CUT_RE, cutPosition, deviceItemId } from '../facts/fields';
import type { FoldInput } from '../facts/fold';
import { byKey, compareFacts, isCanonicalL } from '../facts/order';
import { allowedSigners, type FamilyRecord, familyViewOf } from '../family/record';

export const KIND_DEVICE_REMOVAL = 4469;

/** A `device` fact version that already passed `validateFactFields`. */
export interface DeviceFactVersion {
  factId: string;
  author: string;
  counter: number;
  vaultOwner: string;
  tierName: TierName;
  content: FactContent;
  /**
   * The fact opened but the ledger refused it (duplicate counter, per-device sequence). It still counts as a carrier of
   * an identity removal (spec 02 §4 rule 1) and for nothing else: never a binding create, self-binding or device removal.
   */
  carrierOnly?: boolean;
}

export interface BindingInput {
  /** The accepted chain of family record versions, oldest first. */
  records: readonly FamilyRecord[];
  deviceFacts: readonly DeviceFactVersion[];
  /** The identity removals kept apart from the facts that carried them (spec 02 §4 "Kept removals"). They count as those the facts carry do. */
  removals: readonly { readonly device: string; readonly signer: string; readonly cut: string }[];
  /** The device's valid batch chain when checked against that person's allowed signers. */
  chainFor(device: string, person: string): readonly Batch[];
  /**
   * The chain a contest reads: only batch facts the contested device itself wrote (spec 02 §2). A closing batch another
   * device carries for it counts everywhere else but never towards a contest. When absent, a contest reads `chainFor`.
   */
  contestChainFor?(device: string, person: string): readonly Batch[];
  /** Every batch held for the device's chain in that person's vault; a cut's ancestry is found among them (spec 02 §4). */
  batchesFor(device: string, person: string): readonly Batch[];
}

export interface DeviceBinding {
  device: string;
  person: string;
  selfBound: boolean;
  bindingFactId: string;
  bindingL: string;
  /** The earliest applying cut (spec 02 §4 rule 4), the one shown. */
  cut: string | null;
  by: 'identity' | 'device' | null;
  /** Every applying cut, earliest first. A fact of this device counts only if it is within all of them (spec 02 §4). */
  cuts: readonly { cut: string; by: 'identity' | 'device' }[];
}

/** The cuts that apply to one device: a set in `mergeCuts` order. */
type Cuts = Map<string, readonly KeptCut[]>;

interface Bound {
  person: string;
  selfBound: boolean;
  bindingFactId: string;
  bindingL: string;
}

export interface BindingResult {
  bindings: Map<string, DeviceBinding>;
  /** Devices bound to no one because of a contest between vaults or because settling failed (spec 02 §2, §4 rule 6). */
  conflicts: ReadonlySet<string>;
}

interface IdentityClaim {
  signer: string;
  cut: string;
}

interface Version {
  device: string;
  v: DeviceFactVersion;
}

// spec 02 §4 rule 6.
const MAX_ROUNDS = 16;

/** Parsed identity-removal events keyed by device and event content, shared by the resolves of one ledger build (M9). */
export type RemovalCache = Map<string, ParsedRemoval | null>;
/** What a signed removal says, with the event itself. */
export interface ParsedRemoval { signer: string; cut: string; eventId: string; event: VerifiedEvent }

// spec 02 §4: kind 4469, content "", tags exactly p, cut, app (that order, decided here).
export function parseRemovalEvent(raw: unknown, device: string, cache?: VerifyCache): ParsedRemoval | null {
  const ev = verifySignedEvent(raw, cache);
  if (!ev || ev.kind !== KIND_DEVICE_REMOVAL || ev.content !== '' || ev.tags.length !== 3) return null;
  const [p, cut, app] = ev.tags;
  if (!p || p.length !== 2 || p[0] !== 'p' || p[1] !== device) return null;
  if (!cut || cut.length !== 2 || cut[0] !== 'cut' || !CUT_RE.test(cut[1]!)) return null;
  if (!app || app.length !== 2 || app[0] !== 'app' || app[1] !== 'fathom') return null;
  return { signer: ev.pubkey, cut: cut[1]!, eventId: ev.id, event: ev };
}

/** `parseRemovalEvent` through a build's cache, keyed by the device and the whole event as received (M9). */
export function cachedRemoval(cache: RemovalCache | undefined, raw: unknown, device: string, verifyCache?: VerifyCache): ParsedRemoval | null {
  if (!cache) return parseRemovalEvent(raw, device, verifyCache);
  let k: string;
  try {
    k = `${device}|${JSON.stringify(raw)}`;
  } catch {
    return parseRemovalEvent(raw, device, verifyCache);
  }
  let hit = cache.get(k);
  if (hit === undefined) {
    hit = parseRemovalEvent(raw, device, verifyCache);
    cache.set(k, hit);
  }
  return hit;
}

/**
 * spec 02 §4 rule 1, 06 §4 device row: the identity removal a `device` fact carries, or null. The device is the event's
 * `p` tag, the carrying fact's item must be that device's item, and the fact's `cut` must be the event's. Whose identity
 * may sign it is judged where it is used.
 */
export function carriedIdentityRemoval(
  content: FactContent,
  parse: (raw: unknown, device: string) => ParsedRemoval | null,
): (ParsedRemoval & { device: string }) | null {
  if (content.type !== 'device') return null;
  const r = content.set?.removal;
  if (!isPlainObject(r) || r.by !== 'identity' || typeof r.cut !== 'string') return null;
  const tags = (r.event as { tags?: unknown } | null | undefined)?.tags;
  const p: unknown = Array.isArray(tags) && Array.isArray(tags[0]) ? tags[0][1] : undefined;
  if (typeof p !== 'string' || !HEX64.test(p) || deviceItemId(p) !== content.item) return null;
  const ev = parse(r.event, p);
  if (!ev || ev.cut !== r.cut) return null;
  return { ...ev, device: p };
}

const asInput = (v: DeviceFactVersion): FoldInput => ({ id: v.factId, author: v.author, content: v.content });
const order = (a: DeviceFactVersion, b: DeviceFactVersion) => compareFacts({ l: a.content.l, id: a.factId }, { l: b.content.l, id: b.factId });

const cutOrder = (a: KeptCut, b: KeptCut) => cutPosition(a.cut) - cutPosition(b.cut) || (a.cut < b.cut ? -1 : a.cut > b.cut ? 1 : 0);

/**
 * spec 02 §4: the cuts that apply to one device, as a set. Every cut in it applies (a fact must be within all of them).
 * One entry per cut string, attributed to the identity when both kinds set it, earliest first (lowest position, then
 * lowest string): the first is rule 4's cut, the one shown, and the order is deterministic.
 */
export function mergeCuts(a: readonly KeptCut[], b: readonly KeptCut[]): KeptCut[] {
  const byCut = new Map<string, KeptCut['by']>();
  for (const c of [...a, ...b]) if (byCut.get(c.cut) !== 'identity') byCut.set(c.cut, c.by);
  return [...byCut].map(([cut, by]) => ({ cut, by })).sort(cutOrder);
}

/** Facts placed under cuts (spec 02 §4). */
export interface CutJudge {
  /** The n of the batch placing `fact` within every cut in `cuts` (earliest first), or null if it is beyond one. With no cuts, its chain position. */
  place(device: string, person: string, cuts: readonly string[], fact: FactRef): number | null;
  /** For a batch fact: the n of the batch `b` it carries if `b` is within every cut (with no cuts, if `b` is in the chain), else null. */
  placeBatch(device: string, person: string, cuts: readonly string[], b: Batch): number | null;
  /** Whether `fact` lies beyond these cuts only for want of a batch that one of them names: where that lies can't be told before it is here. */
  open(device: string, person: string, cuts: readonly string[], fact: FactRef): boolean;
}

/**
 * spec 02 §4: a cut names its batch and that batch's ancestry. A fact is within the cut only if a batch on the `prev`
 * path from the named batch back to the start covers it, each batch checked against the person's allowed signers, so a
 * longer fork never brings facts back. While the named batch isn't held (or its path is broken), positions n and later
 * in the device's chain are beyond the cut. Cut `0` keeps nothing. Paths are cached per device, person and cut.
 */
export function cutJudge(
  src: { chainFor(device: string, person: string): readonly Batch[]; batchesFor(device: string, person: string): readonly Batch[] },
  signersFor: (person: string) => ReadonlySet<string>,
): CutJudge {
  const paths = new Map<string, readonly Batch[] | null>();
  const pathOf = (device: string, person: string, cut: string): readonly Batch[] | null => {
    const k = `${device}|${person}|${cut}`;
    let p = paths.get(k);
    if (p === undefined) {
      const n = cutPosition(cut);
      p = n === 0 ? [] : cutAncestry(device, src.batchesFor(device, person), signersFor(person), n, cut.slice(cut.indexOf(':') + 1));
      paths.set(k, p);
    }
    return p;
  };
  const placeOne = (device: string, person: string, cut: string, fact: FactRef): number | null => {
    const path = pathOf(device, person, cut);
    if (path) {
      for (const b of path) if (batchCovers(b, fact)) return b.n;
      return null;
    }
    const pos = positionOf(src.chainFor(device, person), fact);
    return pos !== null && pos < cutPosition(cut) ? pos : null;
  };
  const batchWithin = (device: string, person: string, cut: string, b: Batch): boolean => {
    const path = pathOf(device, person, cut);
    if (path) return path.some((x) => x.eventId === b.eventId);
    return b.n < cutPosition(cut) && src.chainFor(device, person).some((x) => x.eventId === b.eventId);
  };
  return {
    place(device, person, cuts, fact) {
      if (cuts.length === 0) return positionOf(src.chainFor(device, person), fact);
      let first: number | null = null;
      for (const cut of cuts) {
        const at = placeOne(device, person, cut, fact);
        if (at === null) return null;
        first ??= at;
      }
      return first;
    },
    placeBatch(device, person, cuts, b) {
      if (cuts.length === 0) return src.chainFor(device, person).some((x) => x.eventId === b.eventId) ? b.n : null;
      return cuts.every((cut) => batchWithin(device, person, cut, b)) ? b.n : null;
    },
    open(device, person, cuts, fact) {
      const beyond = cuts.filter((cut) => placeOne(device, person, cut, fact) === null);
      return beyond.length > 0 && beyond.every((cut) => pathOf(device, person, cut) === null);
    },
  };
}

type Removal = { by?: unknown; cut?: unknown; event?: unknown };
const removalOf = (v: DeviceFactVersion): Removal | undefined => {
  const r = v.content.set?.removal;
  return isPlainObject(r) ? (r as Removal) : undefined;
};

/** The union of two cut maps, device by device (spec 02 §4: every cut applies; rule 6: kept cuts only grow). */
function merge(a: Cuts, b: Cuts): Cuts {
  const out = new Map(a);
  for (const [d, c] of b) out.set(d, mergeCuts(out.get(d) ?? [], c));
  return out;
}

/** Device bindings and removal precedence (spec 02 §2, §4). Pure and independent of input order. */
export function resolveBindings(input: BindingInput): Map<string, DeviceBinding> {
  return resolveBindingsWithConflicts(input).bindings;
}

const laterL = (a: string, b: string) => compareFacts({ l: a, id: '' }, { l: b, id: '' }) > 0;

/** A cut and who set it; also a cut kept from an earlier resolve (spec 02 §4 rule 6: every cut seen in the last two rounds is kept). */
export interface KeptCut {
  cut: string;
  by: 'identity' | 'device';
}

/** One round's trust as the rule-6 meet sees it: who is bound, by which fact, and who is in conflict. */
export interface TrustView {
  bound: ReadonlyMap<string, { person: string; bindingFactId: string }>;
  conflicts: ReadonlySet<string>;
}

/**
 * spec 02 §4 rule 6: blocking can only take trust away. `before` are the rounds seen before the cap, `after` the result
 * once devices are blocked. `drop` names every device bound after that was not bound to the same person, by the same
 * fact, in every round before (so a device in conflict in any of them is never bound after); the caller blocks them and
 * recomputes until `drop` is empty, so nothing still bound rests on a binder that was dropped. `conflicts` is what the
 * result reports: the conflicts after and before, every device bound before but not after, and `drop`.
 */
export function trustMeet(before: readonly TrustView[], after: TrustView): { drop: Set<string>; conflicts: Set<string> } {
  const drop = new Set<string>();
  for (const [d, b] of after.bound) {
    const stable = before.every((r) => {
      const x = r.bound.get(d);
      return x !== undefined && x.person === b.person && x.bindingFactId === b.bindingFactId;
    });
    if (!stable) drop.add(d);
  }
  const conflicts = new Set([...after.conflicts, ...drop]);
  for (const r of before) {
    for (const d of r.conflicts) conflicts.add(d);
    for (const d of r.bound.keys()) if (!after.bound.has(d)) conflicts.add(d);
  }
  return { drop, conflicts };
}

/**
 * As `resolveBindings`, also naming the devices left unbound by a contest or by failing to settle.
 * `keepCuts` are added to the cuts the resolver finds itself (every cut applies), so cuts only grow.
 */
export function resolveBindingsWithConflicts(
  input: BindingInput,
  opts: { maxRounds?: number; keepCuts?: ReadonlyMap<string, readonly KeptCut[]>; removalCache?: RemovalCache; verifyCache?: VerifyCache } = {},
): BindingResult {
  const maxRounds = Math.max(1, Math.floor(opts.maxRounds ?? MAX_ROUNDS));
  const kept: Cuts = new Map();
  for (const [d, list] of opts.keepCuts ?? []) {
    // A kept cut with a malformed cut or an unknown `by` is ignored.
    const ok = [...list].filter((k) => typeof k.cut === 'string' && CUT_RE.test(k.cut) && (k.by === 'identity' || k.by === 'device'));
    if (ok.length > 0) kept.set(d, mergeCuts([], ok));
  }
  const withKept = (m: Cuts): Cuts => merge(m, kept);
  const current = input.records[input.records.length - 1];
  if (!current) return { bindings: new Map(), conflicts: new Set() };
  const view = familyViewOf(current);
  // spec 02 §4 rule 7: an identity removal is signed by the person's identity, for a child by a guardian linked from
  // the child in the latest accepted record.
  const identitySigners = (p: string): ReadonlySet<string> => allowedSigners(current, p);

  const chains = new Map<string, readonly Batch[]>();
  const chainFor = (device: string, person: string): readonly Batch[] => {
    const k = `${device}|${person}`;
    let c = chains.get(k);
    if (!c) {
      c = input.chainFor(device, person);
      chains.set(k, c);
    }
    return c;
  };
  const contestChains = new Map<string, readonly Batch[]>();
  const contestChainFor = (device: string, person: string): readonly Batch[] => {
    if (!input.contestChainFor) return chainFor(device, person);
    const k = `${device}|${person}`;
    let c = contestChains.get(k);
    if (!c) {
      c = input.contestChainFor(device, person);
      contestChains.set(k, c);
    }
    return c;
  };
  const judge = cutJudge({ chainFor, batchesFor: (d, p) => input.batchesFor(d, p) }, identitySigners);

  // Device facts with a canonical l, each fact id once, grouped by vault and item. The item's device comes from a
  // create whose item is the hash of its `device` (spec 06 §4), so an item can only ever mean one device.
  const seen = new Set<string>();
  const facts = input.deviceFacts.filter((f) => {
    if (f.content.type !== 'device' || !isCanonicalL(f.content.l) || seen.has(f.factId)) return false;
    seen.add(f.factId);
    return true;
  });
  const deviceOf = new Map<string, string>();
  for (const f of facts) {
    if (f.carrierOnly) continue;
    const dev = f.content.set?.device;
    if (f.content.op !== 'create' || typeof dev !== 'string' || !HEX64.test(dev) || deviceItemId(dev) !== f.content.item) continue;
    deviceOf.set(`${f.vaultOwner}|${f.content.item}`, dev);
  }
  const versions: Version[] = facts
    .flatMap((v) => {
      if (v.carrierOnly) return [];
      const device = deviceOf.get(`${v.vaultOwner}|${v.content.item}`);
      return device === undefined ? [] : [{ device, v }];
    })
    .sort((a, b) => order(a.v, b.v));
  const deviceCount = new Set(versions.map((x) => x.device)).size;

  // spec 02 §4 rule 1: every valid identity removal applies wherever it is carried, so these claims depend on neither
  // bindings nor batches, and need no create for the device in the carrying vault. The device is the event's `p` tag;
  // the carrying fact's item must be that device's item (spec 06 §4). Whose identity may sign it is judged at use.
  const claims = new Map<string, IdentityClaim[]>();
  for (const { device, signer, cut } of input.removals) claims.set(device, [...(claims.get(device) ?? []), { signer, cut }]);
  // The cache key is the whole event as received, so two events that differ anywhere are verified apart.
  for (const v of facts) {
    const c = carriedIdentityRemoval(v.content, (raw, device) => cachedRemoval(opts.removalCache, raw, device, opts.verifyCache));
    if (!c) continue;
    const held = claims.get(c.device);
    if (held) held.push({ signer: c.signer, cut: c.cut });
    else claims.set(c.device, [{ signer: c.signer, cut: c.cut }]);
  }
  /** Every identity removal of `device` signed by an identity entitled to act for `person` (all apply, spec 02 §4). */
  function identityCuts(device: string, person: string): KeptCut[] {
    const signers = identitySigners(person);
    const found = (claims.get(device) ?? []).filter((c) => signers.has(c.signer)).map((c) => ({ cut: c.cut, by: 'identity' as const }));
    return mergeCuts([], found);
  }

  // spec 02 §4: a fact of a cut device counts only if it is within every cut on that device (its named batch's ancestry).
  function within(cuts: Cuts, author: string, person: string, fact: FactRef): boolean {
    const c = cuts.get(author);
    if (!c || c.length === 0) return true;
    return judge.place(author, person, c.map((x) => x.cut), fact) !== null;
  }

  // spec 02 §2: a device binds itself only as a guardian's first device or in recovery, in the widest tier, and only
  // once a batch signed by that identity covers the fact. Both conditions are judged against the named record version
  // and every later version up to, not including, the first that lists the device.
  function selfBindOk(device: string, v: DeviceFactVersion): boolean {
    const P = v.vaultOwner;
    if (!view.guardians.has(P) || v.tierName !== 'family') return false;
    const rv = v.content.set?.record_version;
    if (typeof rv !== 'number') return false;
    const start = input.records.findIndex((r) => r.version === rv);
    if (start < 0) return false;
    for (let j = start; j < input.records.length; j++) {
      const rec = input.records[j]!;
      if (j > start && Object.values(rec.devices).some((l) => l.includes(device))) break;
      const listed = rec.devices[P] ?? [];
      if (listed.length > 0 && !listed.every((d) => identityCuts(d, P).length > 0)) return false;
    }
    return positionOf(chainFor(device, P), { id: v.factId, author: v.author, counter: v.counter }) !== null;
  }

  // spec 02 §2: one binding step, judged against the bindings `prev` and the cuts. A create counts if its author is
  // bound, the fact is within the author's cut and later in l than the fact that bound the author (no backdating,
  // spec 02 §4), and the vault's `device` create rule allows the author's person. The first such create in (l, id)
  // order wins within one person's vault; qualifying creates in several vaults are a contest, decided only by whose
  // identity signed a batch in the device's chain.
  function bindStep(prev: Map<string, Bound>, cuts: Cuts, blocked: ReadonlySet<string>, strictSelf: boolean) {
    const personOf = (d: string) => prev.get(d)?.person ?? null;
    const found = new Map<string, Map<string, DeviceFactVersion>>();
    for (const { device, v } of versions) {
      if (v.content.op !== 'create' || blocked.has(device)) continue;
      if (v.author === device) {
        if (!selfBindOk(device, v)) continue;
        // spec 02 §4 rule 5 (hypothetical cuts only): a cut below the device's own binding fact leaves it unbound.
        if (strictSelf && !within(cuts, device, v.vaultOwner, { id: v.factId, author: v.author, counter: v.counter })) continue;
      } else {
        const a = prev.get(v.author);
        if (!a || !laterL(v.content.l, a.bindingL)) continue;
        if (!within(cuts, v.author, a.person, { id: v.factId, author: v.author, counter: v.counter })) continue;
        // spec 06 §4 device row: the vault's `device` create rule, judged against the author's person.
        const auth = authorityFor({ family: view, vaultOwner: v.vaultOwner, tierName: v.tierName, personOfDevice: personOf });
        if (!auth(asInput(v), 'create', null).ok) continue;
      }
      const byPerson = found.get(device) ?? new Map<string, DeviceFactVersion>();
      if (!byPerson.has(v.vaultOwner)) byPerson.set(v.vaultOwner, v);
      found.set(device, byPerson);
    }
    const bound = new Map<string, Bound>();
    const conflicts = new Set<string>();
    for (const [device, byPerson] of found) {
      let chosen: DeviceFactVersion | undefined;
      if (byPerson.size === 1) chosen = [...byPerson.values()][0];
      else {
        // spec 02 §2: a contest binds the device to the one person whose identity signed a batch in its own chain, else to
        // no one. A closing batch another device carries never counts here, so one person cannot force a conflict by
        // carrying a batch for a device that belongs to someone else.
        const signed = [...byPerson.entries()].filter(([person]) => contestChainFor(device, person).length > 0);
        if (signed.length === 1) chosen = signed[0]![1];
        else conflicts.add(device);
      }
      if (!chosen) continue;
      bound.set(device, {
        person: chosen.vaultOwner,
        selfBound: chosen.author === device,
        bindingFactId: chosen.factId,
        bindingL: chosen.content.l,
      });
    }
    return { bound, conflicts };
  }
  const sameBound = (a: Map<string, Bound>, b: Map<string, Bound>) =>
    a.size === b.size && [...a].every(([d, x]) => b.get(d)?.person === x.person && b.get(d)?.bindingFactId === x.bindingFactId);

  // Repeat the binding step until it stops changing. Contests are not monotone, so this need not settle by itself:
  // anything that still changes after one step per device is blocked (bound to no one, spec 02 §4 rule 6) and the
  // closure is run again, so the result is always closed under the cuts it was computed for. `blocked` only grows.
  function bindClosure(
    cuts: Cuts,
    blocked: ReadonlySet<string>,
    strictSelf = false,
  ): { bound: Map<string, Bound>; conflicts: Set<string>; blocked: ReadonlySet<string> } {
    let prev = new Map<string, Bound>();
    for (let i = 0; i <= deviceCount + 1; i++) {
      const r = bindStep(prev, cuts, blocked, strictSelf);
      if (sameBound(r.bound, prev)) return { bound: r.bound, conflicts: r.conflicts, blocked };
      prev = r.bound;
    }
    const r = bindStep(prev, cuts, blocked, strictSelf);
    const unstable = [...new Set([...prev.keys(), ...r.bound.keys()])].filter((d) => prev.get(d)?.bindingFactId !== r.bound.get(d)?.bindingFactId);
    const again = bindClosure(cuts, new Set([...blocked, ...unstable]), strictSelf);
    for (const d of unstable) again.conflicts.add(d);
    return again;
  }

  // spec 02 §4 rules 1-5 (rule 4 is the order of `mergeCuts`). `prevCuts` are the cuts the bindings were computed
  // under (the previous round's, kept cuts included); rule 3 places a cut author's removal by their ancestry.
  function removalPass(bound: Map<string, Bound>, blocked: ReadonlySet<string>, prevCuts: Cuts): Cuts {
    const personOf = (d: string) => bound.get(d)?.person ?? null;
    // spec 02 §4 rule 1.
    const cuts: Cuts = new Map();
    for (const [device, b] of bound) {
      const c = identityCuts(device, b.person);
      if (c.length > 0) cuts.set(device, c);
    }
    const byIdentity = new Map(cuts);
    const stays = new Map<string, boolean>();
    /** Spec 02 §4 rule 5: with the target's facts beyond `cut` dropped, is `author` still bound to the same person? */
    const authorStaysBound = (author: string, target: string, cut: KeptCut): boolean => {
      const k = `${author}|${target}|${cut.cut}`;
      let ok = stays.get(k);
      if (ok === undefined) {
        const trial = new Map(byIdentity);
        trial.set(target, mergeCuts(trial.get(target) ?? [], [cut]));
        ok = bindClosure(trial, blocked, true).bound.get(author)?.person === bound.get(author)?.person;
        stays.set(k, ok);
      }
      return ok;
    };
    const candidates: { author: string; authorPerson: string; target: string; cut: string; fact: FactRef }[] = [];
    for (const { device, v } of versions) {
      const r = removalOf(v);
      if (!r || r.by !== 'device' || typeof r.cut !== 'string' || !CUT_RE.test(r.cut)) continue;
      // spec 02 §4: the fact sits in the vault of the person the target is bound to.
      if (bound.get(device)?.person !== v.vaultOwner) continue;
      const a = bound.get(v.author);
      // spec 02 §4: no backdating, so a removal's l is later than the l of the fact that bound its author.
      if (!a || !laterL(v.content.l, a.bindingL)) continue;
      // spec 02 §4 rule 2: a device hit by an identity removal loses all its device removals.
      if (identityCuts(v.author, a.person).length > 0) continue;
      // spec 02 §2, 06 §4: the author's person passes the `device` edit rule in that vault.
      const auth = authorityFor({ family: view, vaultOwner: v.vaultOwner, tierName: v.tierName, personOfDevice: personOf });
      if (!auth(asInput(v), 'edit', null).ok) continue;
      // spec 02 §4: a device removal takes effect once the fact carrying it is in a batch of its author's chain. For a
      // cut author it is also batched if a batch in the ancestry of its applying cuts covers it (placed as the ledger
      // places it), so a longer fork that leaves the removal out cannot hide it. The chain route stays, so a cut only adds
      // candidates here and rule 3's mutual-void case keeps both; voiding is `beyond`'s job. The loop settles or falls to
      // rule 6 (fail closed), like the other cut-dependent checks.
      const fact: FactRef = { id: v.factId, author: v.author, counter: v.counter };
      const authorCuts = (prevCuts.get(v.author) ?? []).map((c) => c.cut);
      const batched =
        positionOf(chainFor(v.author, a.person), fact) !== null ||
        (authorCuts.length > 0 && judge.place(v.author, a.person, authorCuts, fact) !== null);
      if (!batched) continue;
      const cut: KeptCut = { cut: r.cut, by: 'device' };
      // spec 02 §4 rule 5: a device cannot saw off the branch it sits on, judged by rebinding without the dropped facts.
      if (!authorStaysBound(v.author, device, cut)) continue;
      candidates.push({ author: v.author, authorPerson: a.person, target: device, cut: r.cut, fact });
    }
    // spec 02 §4 rule 3: one pass over all candidates; a removal is void if another candidate cut its author before
    // this removal's batch position (its carrying fact is beyond that cut), unless the two void each other, in which
    // case both apply.
    const beyond = (o: (typeof candidates)[number], r: (typeof candidates)[number]) => judge.place(r.author, r.authorPerson, [o.cut], r.fact) === null;
    const valid = candidates.filter((r) => !candidates.some((o) => o.target === r.author && beyond(o, r) && !(r.target === o.author && beyond(r, o))));
    for (const r of valid) cuts.set(r.target, mergeCuts(cuts.get(r.target) ?? [], [{ cut: r.cut, by: 'device' }]));
    return cuts;
  }

  const key = (m: Cuts) => JSON.stringify([...m.entries()].sort(byKey));
  const finish = (bound: Map<string, Bound>, cuts: Cuts, conflicts: ReadonlySet<string>): BindingResult => {
    const out = new Map<string, DeviceBinding>();
    for (const [device, b] of [...bound.entries()].sort(byKey)) {
      const c = cuts.get(device) ?? [];
      out.set(device, {
        device,
        person: b.person,
        selfBound: b.selfBound,
        bindingFactId: b.bindingFactId,
        bindingL: b.bindingL,
        cut: c[0]?.cut ?? null,
        by: c[0]?.by ?? null,
        cuts: c.map((x) => ({ cut: x.cut, by: x.by })),
      });
    }
    return { bindings: out, conflicts };
  };

  // spec 02 §4 rule 6: repeat bindings, removals and cuts together until nothing changes (at most maxRounds rounds).
  let cuts = withKept(new Map());
  let last: { bound: Map<string, Bound>; cuts: Cuts; conflicts: ReadonlySet<string> } | null = null;
  for (let round = 1; ; round++) {
    const { bound, conflicts } = bindClosure(cuts, new Set());
    const next = withKept(removalPass(bound, new Set(), cuts));
    if (key(next) === key(cuts)) return finish(bound, cuts, conflicts);
    last = { bound, cuts, conflicts };
    cuts = next;
    if (round >= maxRounds) break;
  }
  // Not settled: every device whose binding or cut changed in the last round is bound to no one.
  const now = bindClosure(cuts, new Set());
  const devices = new Set([...last.bound.keys(), ...now.bound.keys(), ...last.cuts.keys(), ...cuts.keys()]);
  const changed = [...devices].filter(
    (d) => last!.bound.get(d)?.bindingFactId !== now.bound.get(d)?.bindingFactId || JSON.stringify(last!.cuts.get(d)) !== JSON.stringify(cuts.get(d)),
  );
  // Keep every cut seen in the last two rounds (all of them apply), block the changing devices and those in
  // conflict in either round, and repeat rebind, recompute (never dropping a kept cut) until the bindings are closed
  // under the cuts. Then blocking may only have taken trust away (spec 02 §4 rule 6, `trustMeet`): any device it newly
  // bound is blocked too and the loop goes on. Kept cuts and the blocked set only grow, so this
  // ends; the guard is a last resort and fails closed. (A blocked device's own creates drop out because it is unbound.)
  let keep = withKept(merge(last.cuts, cuts));
  const before: TrustView[] = [
    { bound: last.bound, conflicts: last.conflicts },
    { bound: now.bound, conflicts: now.conflicts },
  ];
  let blocked: ReadonlySet<string> = new Set([...changed, ...last.conflicts, ...now.conflicts]);
  for (let guard = 0; guard < 1000; guard++) {
    const cl = bindClosure(keep, blocked);
    const next = merge(keep, removalPass(cl.bound, cl.blocked, keep));
    if (key(next) === key(keep) && cl.blocked.size === blocked.size) {
      const meet = trustMeet(before, { bound: cl.bound, conflicts: new Set([...cl.conflicts, ...cl.blocked]) });
      if (meet.drop.size === 0) return finish(cl.bound, keep, meet.conflicts);
      blocked = new Set([...cl.blocked, ...meet.drop]);
      continue;
    }
    keep = next;
    blocked = cl.blocked;
  }
  return finish(new Map(), keep, new Set(devices));
}
