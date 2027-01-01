import { sha256 } from '@noble/hashes/sha2.js';
import { carriedIdentityRemoval, parseRemovalEvent } from '../bindings/bindings';
import { deviceItemId } from '../facts/fields';
import { toHex } from '../bytes';
import { pickEvent, type VerifiedEvent } from '../events/event';
import { clampCreatedAt, type DeviceKey, readFactTags } from '../events/fact-event';
import { sealFact } from '../events/seal';
import { parseWire, wireJson } from '../events/wire';
import type { TierName } from '../facts/authority';
import { type FactContent, MAX_CONTENT_CHARS } from '../facts/content';
import { mediaRefs } from '../facts/media';
import { isCanonicalL, MAX_JUMP, maxL } from '../facts/order';
import type { Clock, Rng } from '../ports';
import { blobMetadataReceipts, type BlobRow, type EventRow, META, outboxKeyOf, type OutboxRow, type Store, type Write } from '../store/store';
import { type KeyWait, keyWait } from '../keys/epoch-standing';
import { itemKey } from '../model/model';
import { shownFacts } from '../model/dropped';
import { pendingFactAuthority } from '../sync/pending-fact-authority';
import type { Snapshot } from './rebuild';
import type { FactTooLarge } from './save-errors';
import { keepsWords, writtenOn } from './written-on';
export { isFactTooLarge, type FactTooLarge } from './save-errors';

export interface SaveRequest {
  vaultOwner: string;
  tierName: TierName;
  /** Explicit opaque tier id, for example one of several audience tiers. Must belong to this owner and class;
   * an invalid selection never falls back to a name. Omit to retain literal name-only selection. */
  tierId?: string;
  /** The five exceptions to writing under the current epoch (spec 04 §6): a `device` edit that carries the identity's removal and nothing else, saved under an epoch that binds the device; a `vault.config` that
   * names a new current root while the present one isn't here; what a device introduces itself with, its own `device` fact and its first batch; and, while the present root isn't here, the closing batch of a device
   * whose removal by the identity is in the same save, and this device's own removal of a device that only one such had removed. Refused for anything else. */
  epochId?: string;
  content: Omit<FactContent, 'v' | 'l'>;
  /** Media ciphertext this fact refers to, each with its SHA-256 (hex); stored with the fact (spec 05 §5). */
  blobs?: { sha256: string; bytes: Uint8Array }[];
}

export type SaveFailure =
  | { ok: false; reason: 'no-family' | 'lamport-ceiling' | 'refused' | 'blob-hash' | 'not-writer'; detail?: string }
  /** `waits`: whose keys are waited for, where that is known (spec 04 §6). */
  | { ok: false; reason: 'no-key'; detail?: string; waits?: KeyWait }
  | FactTooLarge;

export type SaveResult = { ok: true; event: VerifiedEvent; snapshot: Snapshot } | SaveFailure;
export type SaveManyResult = { ok: true; events: VerifiedEvent[]; snapshot: Snapshot } | SaveFailure;

/** A fact this device sealed and signed but has not stored (spec 03 §2: it holds no counter until it is committed). */
export interface SealedFact {
  event: VerifiedEvent;
  req: SaveRequest;
  l: string;
}

/**
 * What `save` needs from a session, and nothing more (implemented by the session facade, M1c Task 9). The caller holds
 * the writer lock for the whole call: `save` reads the counter, signs and commits without anything else writing between.
 */
export interface SessionInternals {
  store: Store;
  device: DeviceKey;
  clock: Clock;
  rng: Rng;
  /** Storage mode of the family record (spec 01 §3): the outbox is used in modes 2 and 3 only. */
  mode(): 1 | 2 | 3;
  /** The current snapshot; null while there is no family. */
  snapshot(): Snapshot | null;
  /** KeyRing.writeTier: the tier id, current write epoch and key, or null when this device holds no key for it. */
  writeTier(vaultOwner: string, tierName: TierName, tierId?: string): { tierId: string; epochId: string; key: Uint8Array } | null;
  /** A copy of the key of a named epoch this device can open, for the exceptions above; null (or absent) when it has none. */
  epochKey?(tierId: string, epochId: string): Uint8Array | null;
  /** Rebuild from the stored events plus `extra`, without storing them. */
  candidate(extra: readonly VerifiedEvent[]): Promise<Snapshot | null>;
  /**
   * The `c` of this device's own facts in the store's `deleted` rows (spec 05 §3: a deleted fact keeps its counter).
   * The Store port has no way to list `deleted` rows yet, so the session supplies them.
   */
  ownDeletedCounters(): Promise<readonly number[]>;
  /** False when another tab holds the writer lock (spec 05 §4). */
  writable: boolean;
}

const DECIMAL = /^\d{1,16}$/;

/** A meta value this device wrote itself; anything else is corruption, never silently treated as zero. */
async function metaNumber(store: Store, key: string): Promise<number> {
  const raw = await store.meta(key);
  if (raw === null) return 0;
  if (!DECIMAL.test(raw)) throw new Error(`save: corrupt meta ${key}`);
  return Number(raw);
}

/** Relay time is only a clamp for `created_at`; a missing or unreadable value means no clamp (spec 05 §3). */
async function relayTime(store: Store): Promise<number | null> {
  const raw = await store.meta(META.latestRelaySec);
  return raw !== null && DECIMAL.test(raw) ? Number(raw) : null;
}

/**
 * Why the candidate model does not apply the new fact, or null when it does. Two layers judge a fact: the ledger (device
 * binding, key, cut, sequence; spec 05 §6 steps 3-5) and the fold, where the authority rules and item state live
 * (spec 06 §3-4). `accepted` in the ledger alone does not mean the fold applied it.
 */
function refusalFor(candidate: Snapshot, id: string, req: SaveRequest, keeps: boolean): string | null {
  const ledgerStatus = candidate.ledger.status.get(id);
  if (ledgerStatus?.kind !== 'accepted') return statusDetail(ledgerStatus);
  // A purge is judged on its own (a refused purge shows up in the model's status).
  const modelStatus = candidate.model.status.get(id);
  if (modelStatus?.kind !== 'accepted') return statusDetail(modelStatus);
  if (candidate.model.deleted.has(id)) return 'deleted';
  if (req.content.type === 'purge') return null;
  const result = candidate.model.items.get(itemKey(req.vaultOwner, req.content.item, req.content.type))?.result;
  if (!result) return 'not-folded';
  if (result.state?.factIds.includes(id)) return null;
  const refused = result.refused.find((r) => r.id === id);
  if (refused) return `fold:${refused.reason}`;
  // What a take-back keeps of a share it ends is meant to be shown on no page: it is in the list of what the item left out. The save's own purge leaves it without a `create`, unless an older one is still held.
  if (keeps && pendingFactAuthority(candidate, id)) return null;
  const held = result.held.find((h) => h.id === id);
  if (held) return held.reason === 'no-create' && countedRemoval(candidate, req) ? null : `held:${held.reason}`;
  // It counts, but its tier isn't the item's present one (06 §3): no page would show it, and the item's readers would never get it. A deletion is for whoever holds the item, in any tier it had.
  if (candidate.model.acceptedFactIds.has(id)) return keeps ? null : 'not-present-tier';
  return result.ignored.includes(id) ? 'ignored:after-tombstone' : 'not-folded';
}

/**
 * spec 05 §3: a save whose only effect is to carry an identity removal (02 §4) is valid even if the removed device's
 * `device` create isn't held. True when `req` is exactly such an edit (its `set` is the removal alone) and the candidate
 * ledger counts it: the removed device ends up removed by the identity with that cut.
 */
function countedRemoval(candidate: Snapshot, req: SaveRequest): boolean {
  const c = req.content;
  if (c.type !== 'device' || c.op !== 'edit' || !c.set || Object.keys(c.set).join() !== 'removal') return false;
  const r = carriedIdentityRemoval(c as FactContent, (raw, device) => parseRemovalEvent(raw, device));
  if (!r) return false;
  const binding = candidate.ledger.devices.get(r.device);
  // A bound device: removed by the identity with that cut, in its own person's vault. One whose create isn't held has no
  // binding; then the ledger's count of identity removals for the vault's person decides (02 §4 rules 1, 7).
  if (binding) return binding.person === req.vaultOwner && binding.cuts.some((x) => x.by === 'identity' && x.cut === r.cut);
  return candidate.ledger.identityCuts(r.device, req.vaultOwner).includes(r.cut);
}

const statusDetail = (s: { kind: string; reason?: string } | undefined): string => (s ? (s.reason ? `${s.kind}:${s.reason}` : s.kind) : 'not-folded');

/** The `c` tag of a stored wire text; null if it no longer parses. */
function wireCounter(wire: string): number | null {
  try {
    const ev = pickEvent(parseWire(wire));
    return ev ? (readFactTags(ev)?.counter ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * The counter for the device's next fact (spec 05 §3): one more than the highest of the stored counter, every `c` among
 * its own stored facts (`events` and `parked`) and the `c` of its own deleted facts. So a cleared store that gets its own
 * events back from relays never reuses a counter.
 */
async function nextCounter(s: SessionInternals): Promise<number> {
  let top = await metaNumber(s.store, META.counter);
  const me = s.device.pubkey;
  const { events, parked } = await s.store.readAll();
  for (const r of events) if (r.author === me) top = Math.max(top, r.c ?? wireCounter(r.wire) ?? 0);
  for (const r of parked) if (r.author === me) top = Math.max(top, wireCounter(r.wire) ?? 0);
  for (const c of await s.ownDeletedCounters()) top = Math.max(top, c);
  return top + 1;
}

/**
 * The `l` the device's next fact is measured against (spec 05 §3): its own previous fact (the highest-counter one that
 * passed the sequence check, an erased one included, spec 05 §7), else the `l` of the `device` fact that bound it, else
 * (a self-bound device's own first `device` fact, `first`) the anchor of the record version that fact names, '0' when
 * there is none.
 */
function lamportBase(snapshot: Snapshot, device: string, first: SaveRequest | undefined): string {
  const prev = snapshot.ledger.sequenceTail(device);
  if (prev !== null) return prev;
  const bound = snapshot.ledger.devices.get(device)?.bindingL;
  if (bound !== undefined) return bound;
  // spec 05 §3: a self-bound first fact must exceed the anchor of the version it names by at most 2^32.
  const rv = first?.content.set?.record_version;
  const version = typeof rv === 'number' ? rv : snapshot.records[snapshot.records.length - 1]!.version;
  return snapshot.ledger.selfBindAnchor(first?.vaultOwner ?? '', version) ?? '0';
}

/** The room a self-bound device leaves above everything it holds where `placeUnknown`; far below MAX_JUMP. */
const UNPLACED_ROOM = 2n ** 20n;

/**
 * Whether these saves begin with a self-bound device's own first `device` fact, and the place of the record version it names (spec 05 §3) isn't known here: that version came as a message, and the `family` fact that
 * carries it isn't held or doesn't open yet. Where no version up to it lists a device for the person, its place is 0 for everybody.
 */
function placeUnknown(snapshot: Snapshot, device: string, first: SaveRequest | undefined): boolean {
  const named = first?.content.set?.record_version, person = first?.vaultOwner ?? '', { ledger, records } = snapshot;
  return typeof named === 'number' && ledger.sequenceTail(device) === null && !ledger.devices.has(device)
    && records.some((r) => r.version <= named && (r.devices[person] ?? []).length > 0) && ledger.selfBindAnchor(person, named) === null;
}

/**
 * The next `l` after `floor` (spec 05 §3 "Choosing `l` when saving"), never more than MAX_JUMP above `base`. That bound comes first, so no floor, however high, stops a save.
 * Null only where this device's own previous fact leaves no room below the 78-digit ceiling.
 */
function chooseL(floor: string, base: string): string | null {
  const cap = BigInt(base) + MAX_JUMP, after = BigInt(floor) + 1n, l = (after > cap ? cap : after).toString();
  return isCanonicalL(l) ? l : null;
}

/**
 * The highest `l` a save goes after (spec 05 §3 "Choosing `l` when saving"): the highest accepted one, or that of a parked or refused fact, or the stored `mark`, where that is higher by at most MAX_JUMP. What
 * lies further on counts for nothing, and so does a fact refused for its own `l`: following them would take this device's facts away from everybody else's. `mark`: what of the stored one still counts.
 */
function highestToFollow({ highWater, ledger }: Snapshot, stored: string): { held: string; mark: string } {
  const bound = BigInt(highWater) + MAX_JUMP, follow = (at: string, l: string): string => (BigInt(l) <= bound ? maxL(at, l) : at);
  const mark = follow(highWater, stored);
  if (BigInt(ledger.openedHighWater) <= BigInt(mark)) return { held: mark, mark };
  let top = mark;
  for (const [id, { l }] of ledger.openedContent) {
    const status = ledger.status.get(id);
    if (!(status?.kind === 'refused' && status.reason.startsWith('sequence:'))) top = follow(top, l);
  }
  return { held: top, mark };
}

/** The items these requests delete: the ones whose tombstone the candidate accepted, so by someone who may delete them (06 §4). */
function itemsDeletedBy(reqs: readonly SaveRequest[], after: Snapshot): ReadonlySet<string> {
  const keys = reqs.filter((r) => r.content.op === 'tombstone').map((r) => itemKey(r.vaultOwner, r.content.item, r.content.type));
  return new Set(keys.filter((key) => after.model.items.get(key)?.result.state?.tombstoned === true));
}

/**
 * Two things a person may ask for leave a move's purge refused, and undo nothing (05 §7). A purge is in its item's tier, so moving the item back out of that tier within the days before the old facts are
 * erased refuses it; and a deleted item has nothing to purge, so deleting it does too (`deleting`: the items this very save deletes, and no other reason a purge could meet a deleted item). Either way every fact
 * the purge dropped must still be dropped in the candidate: the move back names them again, a deletion drops all of its item's. If one would come back, the save is refused as for any other fact.
 */
function purgeTakenOver(id: string, before: Snapshot, after: Snapshot, deleting: ReadonlySet<string>): boolean {
  const purge = before.ledger.facts.get(id), status = after.model.status.get(id), ids = purge?.content.set?.ids;
  if (!purge || purge.content.type !== 'purge' || status?.kind !== 'refused' || !Array.isArray(ids)) return false;
  const dropped = ids.flatMap((old) => {
    const f = typeof old === 'string' && before.model.deleted.has(old) ? before.ledger.facts.get(old) : undefined;
    return f && f.vaultOwner === purge.vaultOwner && f.content.item === purge.content.set?.item ? [f] : [];
  });
  if (dropped.some((f) => !after.model.deleted.has(f.id))) return false;
  if (status.reason === 'purge-wrong-tier') return true;
  return status.reason === 'purge-target-tombstoned' && dropped.length > 0 && dropped.every((f) => deleting.has(itemKey(f.vaultOwner, f.content.item, f.content.type)));
}

/** A fact of this device that was accepted before and is not in the candidate, or null (spec 05 §3: saves can't un-accept own facts). */
function unacceptedOwn(before: Snapshot, after: Snapshot, device: string, deleting: ReadonlySet<string>): string | null {
  for (const f of before.ledger.facts.values()) {
    if (f.author !== device) continue;
    // spec 05 §7: a deleted fact the device has since erased takes no status in the candidate (it stands only as a predecessor); that is the
    // erasure, not this save. A deleted fact still held that the candidate refuses, parks or puts beyond a cut keeps a status and refuses the save.
    // (The session rebuilds after an erasing settle, so this is a defence against a snapshot adopted before an erase.)
    if (before.model.deleted.has(f.id) && !after.ledger.status.has(f.id)) continue;
    if (after.ledger.status.get(f.id)?.kind !== 'accepted') return f.id;
    if (before.model.status.get(f.id)?.kind === 'accepted' && after.model.status.get(f.id)?.kind !== 'accepted' && !purgeTakenOver(f.id, before, after, deleting)) return f.id;
  }
  return null;
}

/** Save one fact: `saveMany` of one request, with the single fact in the result. */
export async function save(req: SaveRequest, s: SessionInternals): Promise<SaveResult> {
  const r = await saveMany([req], s);
  return r.ok ? { ok: true, event: r.events[0]!, snapshot: r.snapshot } : r;
}

/** The counter, Lamport floor and base for the device's next fact, read under the writer lock (spec 03 §2, 05 §3). */
async function nextPosition(s: SessionInternals, snapshot: Snapshot, first: SaveRequest | undefined): Promise<{ counter: number; mark: string; floor: string; base: string }> {
  // spec 03 §2, 05 §3: the next counter, from every own fact the store holds.
  const counter = await nextCounter(s);
  const storedHighWater = (await s.store.meta(META.highWater)) ?? '0';
  if (!isCanonicalL(storedHighWater)) throw new Error('save: corrupt meta lamport');
  // spec 05 §3: `l` is one more than the highest that counts (`highestToFollow`) and than this device's own previous fact
  // (its binding for a first fact), but at most MAX_JUMP above that one, so a bad device far ahead can't make our next
  // fact break the step rule.
  const { held, mark } = highestToFollow(snapshot, storedHighWater), base = lamportBase(snapshot, s.device.pubkey, first);
  const floor = placeUnknown(snapshot, s.device.pubkey, first) ? (BigInt(held) + UNPLACED_ROOM).toString() : maxL(held, base);
  return { counter, mark, floor, base };
}

/**
 * spec 06 §3: a tick's `at` is no later than the event's `created_at`, so the sealer clamps it to `created_at`. A moved
 * tick from a device whose clock ran ahead then still saves, with `at` equal to the new `created_at`. The same holds for the
 * times a re-issued project `create` carries (`started_at`, `status_at[].at`, spec 06 §4 project row).
 */
function clampAt(content: SaveRequest['content'], createdAt: number): SaveRequest['content'] {
  if (typeof content.at === 'number' && content.at > createdAt) return { ...content, at: createdAt };
  const set = content.set;
  if (content.type !== 'project' || content.op !== 'create' || set === undefined) return content;
  const late = (x: unknown): boolean => typeof x === 'number' && x > createdAt;
  const statusAt = set.status_at;
  const lateStatus = Array.isArray(statusAt) && statusAt.some((e) => typeof e === 'object' && e !== null && late((e as { at?: unknown }).at));
  if (!late(set.started_at) && !lateStatus) return content;
  const next: Record<string, unknown> = { ...set };
  if (late(set.started_at)) next.started_at = createdAt;
  if (lateStatus) next.status_at = (statusAt as unknown[]).map((e) => (typeof e === 'object' && e !== null && late((e as { at?: unknown }).at) ? { ...(e as object), at: createdAt } : e));
  return { ...content, set: next };
}

/** Where `req` is written: the tier's current epoch, or the epoch it names (`oldEpochAllowed`, `newRootAllowed`, `introduces`, `closesLost`, `repeatsLost`; spec 04 §6), also where the current one can't be written. Null without a key for it. */
function tierFor(req: SaveRequest, s: SessionInternals): ReturnType<SessionInternals['writeTier']> {
  const tier = s.writeTier(req.vaultOwner, req.tierName, req.tierId);
  // Where roots are alike the current epoch can have the id of an older one (04 §6). What every reader of the tier needs to place what is written there, the facts about devices and the batches, goes under the key
  // they have; without the batches they would find a gap in the device's chain for good.
  const epochId = req.epochId ?? (tier && (req.content.type === 'device' || req.content.type === 'batch') ? tier.epochId : undefined);
  if (epochId === undefined) return tier;
  const tierId = tier?.tierId ?? (req.tierId === undefined ? s.snapshot()?.ledger.record.vaults.find((v) => v.pubkey === req.vaultOwner)?.tiers[req.tierName] : undefined);
  const key = tierId === undefined ? null : s.epochKey?.(tierId, epochId) ?? null;
  if (key === null && epochId === tier?.epochId) return tier;
  tier?.key.fill(0);
  return key && { tierId: tierId!, epochId, key };
}
/** A save that has no key to be written under says whose keys it waits for. */
function noKey(req: SaveRequest, s: SessionInternals, snapshot: Snapshot): SaveFailure {
  const { ledger } = snapshot, waits = keyWait(ledger, { owner: req.vaultOwner, tierName: req.tierName, ...(req.tierId === undefined ? {} : { tierId: req.tierId }) }, ledger.devices.get(s.device.pubkey)?.person ?? null);
  return { ok: false, reason: 'no-key', ...(waits ? { waits } : {}) };
}
const oldEpochAllowed = (c: SaveRequest['content']): boolean => c.type === 'device' && c.op === 'edit' && Object.keys(c.set ?? {}).join() === 'removal'
  && carriedIdentityRemoval(c as FactContent, (raw, device) => parseRemovalEvent(raw, device)) !== null;
/** Whether this is what `me` introduces itself with (spec 02 §2): its own `device` fact, or its first batch, which confirms that. */
function introduces({ op, type, set }: SaveRequest['content'], me: string): boolean {
  const [device, n] = type === 'batch' ? ((set?.['batch'] as { tags?: string[][] } | undefined)?.tags ?? []).map((tag) => tag[1]) : [type === 'device' ? set?.['device'] : null, '1'];
  return op === 'create' && device === me && n === '1';
}

/** A configuration that names a new current root goes under an older root's epoch only where the current root isn't here, so that nothing could be written there otherwise (spec 04 §6 "A root nobody stands behind"). */
function newRootAllowed(req: SaveRequest, s: SessionInternals): boolean {
  const roots = req.content.type === 'vault.config' ? req.content.set?.['roots'] : undefined;
  if (typeof roots !== 'object' || roots === null || !Object.values(roots).some((r) => (r as { current?: unknown } | null)?.current === true)) return false;
  const now = s.writeTier(req.vaultOwner, req.tierName, req.tierId); now?.key.fill(0);
  return now === null;
}

/** The closing batch of a device that a restore removes goes under an older root's epoch only where the current root isn't here, and only beside the identity's removal of that device (spec 04 §6 "The closing batches of a lost phone"). */
function closesLost({ content: { op, type, set }, vaultOwner, tierName, tierId }: SaveRequest, reqs: readonly SaveRequest[], s: SessionInternals): boolean {
  const device = type === 'batch' && op === 'create' ? (set?.['batch'] as { tags?: string[][] } | undefined)?.tags?.find((t) => t[0] === 'device')?.[1] : undefined;
  if (device === undefined || device === s.device.pubkey || !reqs.some((r) => r.vaultOwner === vaultOwner && r.content.item === deviceItemId(device) && oldEpochAllowed(r.content))) return false;
  const now = s.writeTier(vaultOwner, tierName, tierId); now?.key.fill(0);
  return now === null;
}

/** This device's own removal of a device goes under an older root's epoch only where the current root isn't here, and only where it repeats one by a device whose removal by the identity is in the same save (spec 04 §6). */
function repeatsLost({ content: { op, type, set, item }, vaultOwner, tierName, tierId }: SaveRequest, reqs: readonly SaveRequest[], s: SessionInternals): boolean {
  const ledger = s.snapshot()?.ledger, removes = (c: { type: string; op: string; item: string; set?: Readonly<Record<string, unknown>> } | null): boolean => c?.type === 'device' && c.op === 'edit' && c.item === item && (c.set?.['removal'] as { by?: unknown } | undefined)?.by === 'device';
  if (!ledger || Object.keys(set ?? {}).join() !== 'removal' || !removes({ type, op, item, set })) return false;
  const going = new Set(reqs.filter((r) => oldEpochAllowed(r.content)).map((r) => r.content.item));
  if (![...ledger.devices.keys()].some((d) => going.has(deviceItemId(d)) && ledger.heldFacts(d).some((f) => removes(f.content)))) return false;
  const now = s.writeTier(vaultOwner, tierName, tierId); now?.key.fill(0);
  return now === null;
}

/**
 * Seal and sign `reqs` in memory with consecutive counters from `counter` and increasing `l` (spec 03 §2, 05 §3). Every fact this device writes comes through here, so here a private change gets its mark
 * (06 §3): the item's latest `create` in `snapshot`, or the one an earlier request of this very save made. What a take-back keeps of a share it ends brings its own.
 * Of many facts made in one go only the last FACTS_A_SECOND get `at.createdAt`, those before them the second before, and so on: a relay's page has room for all of any one second (05 §3, §6).
 */
const FACTS_A_SECOND = 16;
function sealFrom(
  reqs: readonly SaveRequest[],
  s: SessionInternals,
  snapshot: Snapshot,
  at: { counter: number; floor: string; base: string; createdAt: number },
): { ok: true; sealed: SealedFact[] } | SaveFailure {
  const sealed: SealedFact[] = [];
  const created = new Map<string, string>();
  let { floor, base } = at;
  for (const [i, req] of reqs.entries()) {
    if (req.epochId !== undefined && !oldEpochAllowed(req.content) && !newRootAllowed(req, s) && !introduces(req.content, s.device.pubkey) && !closesLost(req, reqs, s) && !repeatsLost(req, reqs, s)) return { ok: false, reason: 'refused', detail: 'named-epoch' };
    const createdAt = Math.max(0, at.createdAt - Math.floor((reqs.length - 1 - i) / FACTS_A_SECOND));
    const { type, item, op } = req.content, key = itemKey(req.vaultOwner, item, type);
    const tier = tierFor(req, s);
    if (!tier) return noKey(req, s, snapshot);
    const l = chooseL(floor, base);
    if (l === null) {
      tier.key.fill(0);
      return { ok: false, reason: 'lamport-ceiling' };
    }
    try {
      const event = sealFact({
        key: s.device,
        tierId: tier.tierId,
        epochId: tier.epochId,
        tierKey: tier.key,
        content: { ...(keepsWords(req, reqs, snapshot) ? clampAt(req.content, createdAt) : writtenOn(clampAt(req.content, createdAt), req.tierName, created.get(key) ?? shownFacts(snapshot, req.vaultOwner, item, type)[0]?.id ?? null)), v: 1, l },
        counter: at.counter + i,
        createdAt,
        rng: s.rng,
      });
      // spec 06 §4 size cap: receivers drop a fact event whose content is over MAX_CONTENT_CHARS (05 §6 step 5), so a fact
      // that would exceed it is refused here, before anything is committed or counted, and the author never keeps it.
      if (event.content.length > MAX_CONTENT_CHARS) {
        return { ok: false, reason: 'fact-too-large', size: event.content.length, cap: MAX_CONTENT_CHARS };
      }
      sealed.push({ event, req, l });
      if (op === 'create') created.set(key, event.id);
    } catch (e) {
      return { ok: false, reason: 'refused', detail: e instanceof Error ? e.message : 'seal failed' };
    } finally {
      tier.key.fill(0); // spec 15 §3-§4: `writeTier` gave a copy; it is zeroed once the fact is sealed (or refused)
    }
    // The next fact follows this one: its `l` is above this one's and within MAX_JUMP of it.
    floor = maxL(floor, l);
    base = l;
  }
  return { ok: true, sealed };
}

/**
 * Seal and sign facts in memory, exactly as `saveMany` would, without storing anything (spec 03 §2: nothing is taken
 * until a commit). For recovery (02 §2 case 2), where an identity batch must cover the facts before they can be judged:
 * the result goes back to `saveMany` as `sealed`. The caller holds the writer lock.
 */
export async function sealMany(reqs: readonly SaveRequest[], s: SessionInternals): Promise<{ ok: true; sealed: SealedFact[] } | SaveFailure> {
  if (!s.writable) return { ok: false, reason: 'not-writer' };
  const snapshot = s.snapshot();
  if (!snapshot) return { ok: false, reason: 'no-family' };
  if (reqs.length === 0) return { ok: false, reason: 'refused', detail: 'empty' };
  const at = await nextPosition(s, snapshot, reqs[0]);
  // spec 05 §3: created_at is a display hint, never later than the latest relay time plus 5 minutes.
  return sealFrom(reqs, s, snapshot, { ...at, createdAt: clampCreatedAt(s.clock.nowSeconds(), await relayTime(s.store)) });
}

/**
 * Save facts together (spec 03 §2, 05 §3-5; M1c decision 3). Under the writer lock: read the counter and high-water mark,
 * seal and sign every request in memory with consecutive counters and increasing `l`, check each new fact against ONE
 * candidate model of the device's own, then commit all events, the counter, high-water mark, blobs and (modes 2-3)
 * outbox rows in ONE transaction. Nothing is written before the commit, so a failure at any earlier step, or in the
 * commit itself, leaves the store as it was and the counters are reused. A counter is taken only by a stored fact.
 * A later request may depend on an earlier one (an edit after its create): the candidate holds them all.
 * `sealed` (from `sealMany`) come first, unchanged: they must still start at the device's next counter, else the save
 * is refused `stale-sealed` and nothing is written.
 */
export async function saveMany(reqs: readonly SaveRequest[], s: SessionInternals, opts: { sealed?: readonly SealedFact[] } = {}): Promise<SaveManyResult> {
  const prepared = await prepareSaveMany(reqs, s, opts);
  if (!prepared.ok) return prepared;
  await s.store.commit(prepared.write);
  return { ok: true, events: prepared.events, snapshot: prepared.snapshot };
}

/**
 * The canonical save candidate and complete atomic write, without dispatching a commit. Internal composition may
 * add sealed local journal metadata to this very transaction. It must hold the same native writer through prepare,
 * final authority checks and actual commit settlement; this value is neither a reservation nor a public capability.
 */
export type PreparedSaveMany = { ok: true; events: VerifiedEvent[]; snapshot: Snapshot; write: Write };
export async function prepareSaveMany(reqs: readonly SaveRequest[], s: SessionInternals, opts: { sealed?: readonly SealedFact[] } = {}): Promise<PreparedSaveMany | SaveFailure> {
  if (!s.writable) return { ok: false, reason: 'not-writer' };
  const snapshot = s.snapshot();
  if (!snapshot) return { ok: false, reason: 'no-family' };
  const prior = opts.sealed ?? [];
  if (reqs.length + prior.length === 0) return { ok: false, reason: 'refused', detail: 'empty' };
  for (const req of reqs) {
    const tier = tierFor(req, s);
    if (!tier) return noKey(req, s, snapshot);
    tier.key.fill(0); // only checked for here; sealing asks again (spec 15 §3-§4)
  }

  const at = await nextPosition(s, snapshot, prior[0]?.req ?? reqs[0]);
  const firstCounter = at.counter;
  // spec 03 §2: facts sealed earlier keep their counters, so they must still be the device's next ones.
  for (const [i, p] of prior.entries()) {
    if (p.event.pubkey !== s.device.pubkey || readFactTags(p.event)?.counter !== firstCounter + i) return { ok: false, reason: 'refused', detail: 'stale-sealed' };
  }
  const lastPrior = prior[prior.length - 1];
  // spec 05 §3: created_at is a display hint, never later than the latest relay time plus 5 minutes.
  const now = s.clock.nowSeconds();
  const createdAt = clampCreatedAt(now, await relayTime(s.store));
  const fresh = sealFrom(reqs, s, snapshot, {
    counter: firstCounter + prior.length,
    floor: lastPrior ? maxL(at.floor, lastPrior.l) : at.floor,
    base: lastPrior ? lastPrior.l : at.base,
    createdAt,
  });
  if (!fresh.ok) return fresh;
  const all = [...prior, ...fresh.sealed];
  const events = all.map((x) => x.event);
  const ls = all.map((x) => x.l);
  const allReqs = all.map((x) => x.req);

  // spec 05 §6 steps 3-6 against this device's own model: a fact the model would not accept is never stored or sent.
  const candidate = await s.candidate(events);
  if (!candidate) return { ok: false, reason: 'no-family' };
  for (const [i, ev] of events.entries()) {
    const refusal = refusalFor(candidate, ev.id, allReqs[i]!, keepsWords(allReqs[i]!, allReqs, snapshot));
    if (refusal !== null) return { ok: false, reason: 'refused', detail: refusal };
  }
  // spec 05 §3: a save that would make one of the device's own accepted facts stop being accepted is refused.
  const lost = unacceptedOwn(snapshot, candidate, s.device.pubkey, itemsDeletedBy(allReqs, candidate));
  if (lost !== null) return { ok: false, reason: 'refused', detail: `would-unaccept-own:${lost}` };

  // Blobs: re-check each supplied hash. A held blob keeps its bytes and any existing queue row.
  const blobRows: BlobRow[] = [];
  const seen = new Set<string>();
  for (const req of allReqs) {
    for (const b of req.blobs ?? []) {
      if (toHex(sha256(b.bytes)) !== b.sha256) return { ok: false, reason: 'blob-hash', detail: b.sha256 };
      if (seen.has(b.sha256)) continue;
      seen.add(b.sha256);
      if ((await s.store.blob(b.sha256)) === null) blobRows.push({ sha256: b.sha256, bytes: b.bytes.slice(), servers: {} });
    }
  }

  const rows: EventRow[] = [];
  const eventOut: OutboxRow[] = [];
  for (const [i, event] of events.entries()) {
    const tags = readFactTags(event);
    if (!tags) throw new Error('save: sealed event has unreadable tags');
    rows.push({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: tags.tierId, c: tags.counter, authored: true, storedAt: now });
    // The blobs this fact refers to: the ones its content names and the ones the caller attached.
    const needs = [...new Set([...mediaRefs(allReqs[i]!.content as FactContent), ...(allReqs[i]!.blobs ?? []).map((b) => b.sha256)])].sort();
    eventOut.push({ id: outboxKeyOf({ type: 'event', ref: event.id }), type: 'event', ref: event.id, relays: {}, createdAt: now, ...(needs.length > 0 ? { needs } : {}) });
  }
  const write: Write = {
    events: { put: rows },
    // The stored high-water mark goes down only from what counts for nothing (`highestToFollow`), and never because the clamp kept our `l` below it.
    meta: { [META.counter]: String(firstCounter + events.length - 1), [META.highWater]: maxL(at.mark, ls[ls.length - 1]!) },
  };
  if (blobRows.length > 0) write.blobs = { put: blobRows };
  if (s.mode() >= 2) {
    // spec 05 §5: M4 sends an event only once every blob it `needs` is uploaded or marked device-only, so the queue's
    // order no longer matters and every row carries its real time.
    const blobOut: OutboxRow[] = blobRows.map((b) => ({ id: outboxKeyOf({ type: 'blob', ref: b.sha256 }), type: 'blob', ref: b.sha256, relays: {}, createdAt: now }));
    // Reissuing an entry can refer to held media without supplying its bytes again.
    // A restored, fetched or previously device-only blob may have no outbox row.
    const newHashes = new Set(blobRows.map((row) => row.sha256));
    const reused = [...new Set(eventOut.flatMap((row) => row.needs ?? []))].filter((hash) => !newHashes.has(hash));
    if (reused.length > 0) {
      const alreadyQueued = new Set((await s.store.outbox()).filter((row) => row.type === 'blob').map((row) => row.ref));
      const missing = reused.filter((hash) => !alreadyQueued.has(hash));
      if (missing.length > 0) {
        const barred = await s.store.deletedBlobHashes(missing);
        const requested = missing.filter((hash) => !barred.has(hash));
        for (const [ref, relays] of blobMetadataReceipts(await s.store.blobMetadata(requested), requested)) {
          blobOut.push({ id: outboxKeyOf({ type: 'blob', ref }), type: 'blob', ref, relays, createdAt: now });
        }
      }
    }
    write.outbox = { put: [...blobOut, ...eventOut] };
  }
  return { ok: true, events, snapshot: candidate, write };
}
