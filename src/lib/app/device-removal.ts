import {
  deviceItemId,
  type Fathom,
  type FamilyRecord,
  heldPastChain,
  HEX32,
  HEX64,
  itemKey,
  type KeyStore,
  type LedgerFact,
  newRootApart,
  readRootsIndex,
  rootFingerprint,
  rootKeyName,
  rootsIndexName,
  type SaveRequest,
  type Snapshot,
  parseWire,
  storeRoot,
  verifySignedEvent,
} from '../core';
import { waitsForBatch } from '../core/pipeline/batching';
import type { SaveManyResult } from '../core/pipeline/save';
import { fromHex, toHex, utf8 } from '../core/bytes';
import { cutPosition } from '../core/facts/fields';
import { rootsNamed } from '../core/pipeline/named-roots';
import { cutBySelf, type StandingRemoval } from '../core/pipeline/standing-cut';
import { notHeldYet, ownRemovals, removalFacts, removedOnlyBy, speaksFor, staysRemoved, unsignedRemoval } from './removal-signature';
import { listedDevice, removalNamedDevices, removedHere } from '../core/bindings/signer-only';
import type { VaultEntry } from '../core/family/record';
import { isAudienceTier, registeredAudience } from '../core/keys/ring-metadata';
import { ask, type ChildPorts, haltFlow, liveFathom, readRecordSlot, type RecordSlot, runGuarded, saved, signAndSaveVersion, Stop, trackedFlow } from './child-profile';
import { keysWaitingFor, shownKeysWaiting, worseKeysWaiting, type KeysWaiting } from './keys-waiting';
import { CorruptValue, DEVICE_REMOVAL_NAME, readSealedJson, writeSealedJson } from './key-names';
import { nextRecord } from './records';
import { lostRoot } from '../core/keys/lost-root';
import { copiedNotes, countedFields, rootNotes, rootUndecided } from '../core/keys/root-notes';
import { currentRootOf, newestEpochOf } from './tier-rotation';
import type { ReadingAsked } from './confirm';
import type { PendingOutcome } from './runtime';
import type { SessionHost } from './runtime-ports';
import { readSignerConnection } from './key-names';
import { devices, signetName } from '../views/people';

// Removing one of this person's own devices (spec 02 §4, 04 §6; M4 plan Task 9). From another of the same person's bound devices, after a confirmation in Fathom
// (01 §2): the `device` fact gets `removal: { cut, by: "device" }` at the removed device's last valid batch, signed by this device's key, and this device asks for its
// identity batch so the removal takes effect. Then every vault whose root the removed device held is re-rooted (04 §6): the person's own vault, and for a guardian every
// child's vault. Per vault: a new random root in KeyStore; the root locked to its rightful holders' identities (the recovery fallback, 04 §3, §8) and delivered as a
// confirmed device root lock to each of the person's other bound, live devices (04 §4, §5), all before anything names it; then the successor note and the new root's
// first epoch in `vault.config` (saved under the old epoch, so devices holding only the old root follow it); then the new fingerprint in the family record (signed
// here when this person is the managing guardian, otherwise a "root" hello to the managing guardian's identity). In mode 2 the new record and the new family epochs
// are staged for the remaining devices; nothing here connects to a relay. Every step is kept in sealed progress, so a crash, lock or sleeping signer resumes where it
// stopped and never makes a second root for a vault.

export const DEVICE_REMOVAL_FLOW = 'device-removal';

/** One vault the removal re-roots, and how far its steps got. `fp` is set only once the new root is in KeyStore. */
export interface RerootStep {
  vaultId: string;
  owner: string;
  fp: string | null;
  /** The new root's count (spec 01 §3 `root_n`), set with `fp`. */
  n: number;
  /** The identity root locks and device deliveries are stored (before the config names the root, so it never exists only in this device's KeyStore). */
  locked: boolean;
  configured: boolean;
  /** The "root" hello was stored (only when this person is not the managing guardian). */
  hello: boolean;
  /** With `sentFirst`: the family's devices as this root was made (`familyDevices`). With one come or gone since, a root nothing names yet is made again. */
  to?: string;
}

export interface DeviceRemovalProgress {
  v: 1;
  device: string;
  confirmed: boolean;
  vaults: RerootStep[];
  record: RecordSlot | null;
  /** Where the removal cuts (02 §4), kept from the first time it is named, so the device's removal and the identity's always name the same one. */
  cut?: string;
  /** The removal took effect before, without the identity's own (02 §4): only that is still signed, and no key changes. */
  signOnly?: true;
  /** Made again from what the ledger shows, with no way to tell which removal it was, or without every vault: that is said at the end, never that it is done (04 §6). */
  unsure?: true;
  /** The devices only the device being removed had removed, as the person was told with the question, and where each was cut then: they stay removed (`removedOnlyBy`). Kept to the end, whatever the ledger says of them meanwhile. */
  stay: StandingRemoval[];
  /** New roots nobody asked for (04 §6 "A removal without new roots"): each is named only once the servers have taken its locks. */
  sentFirst?: true;
  /** The removal that was under way when this one, of the device whose roots it waits for, was begun (`rootsToFollowOf`). It is put back as it was unless the person says yes to this one, which then finishes both. */
  beside?: DeviceRemovalProgress;
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

function readStep(x: unknown): RerootStep {
  if (!isObject(x) || typeof x['vaultId'] !== 'string' || !HEX32.test(x['vaultId']) || typeof x['owner'] !== 'string' || !HEX64.test(x['owner'])) throw new CorruptValue(DEVICE_REMOVAL_NAME);
  const fp = x['fp'] ?? null;
  if ((fp !== null && (typeof fp !== 'string' || !HEX64.test(fp))) || !Number.isSafeInteger(x['n']) || typeof x['configured'] !== 'boolean' || typeof x['locked'] !== 'boolean' || typeof x['hello'] !== 'boolean') {
    throw new CorruptValue(DEVICE_REMOVAL_NAME);
  }
  return { vaultId: x['vaultId'], owner: x['owner'], fp, n: x['n'] as number, configured: x['configured'], locked: x['locked'], hello: x['hello'], ...(typeof x['to'] === 'string' ? { to: x['to'] } : {}) };
}

export async function readDeviceRemoval(ks: KeyStore): Promise<DeviceRemovalProgress | null> {
  const raw = await readSealedJson(ks, DEVICE_REMOVAL_NAME);
  return raw === null ? null : readProgress(raw);
}
function readProgress(raw: Record<string, unknown>): DeviceRemovalProgress {
  if (raw['v'] !== 1 || typeof raw['device'] !== 'string' || !HEX64.test(raw['device']) || typeof raw['confirmed'] !== 'boolean' || !Array.isArray(raw['vaults'])) throw new CorruptValue(DEVICE_REMOVAL_NAME);
  const stay = raw['stay'] === undefined ? [] : stayOf(raw);
  if (stay === null) throw new CorruptValue(DEVICE_REMOVAL_NAME);
  return { v: 1, device: raw['device'], confirmed: raw['confirmed'], vaults: raw['vaults'].map(readStep), record: readRecordSlot(raw['record']), ...(typeof raw['cut'] === 'string' ? { cut: raw['cut'] } : {}), ...(raw['signOnly'] === true ? { signOnly: true as const } : {}), ...(raw['unsure'] === true ? { unsure: true as const } : {}), stay, ...(raw['sentFirst'] === true ? { sentFirst: true as const } : {}), ...(raw['beside'] === undefined ? {} : { beside: readProgress(whole(raw['beside'])) }) };
}
function whole(x: unknown): Record<string, unknown> {
  if (!isObject(x)) throw new CorruptValue(DEVICE_REMOVAL_NAME);
  return x;
}
/** Progress that can't be read as it is: of a removal not said yes to yet, the one that was under way before it. */
const firstOf = (raw: Record<string, unknown> | null): Record<string, unknown> | null => (raw?.['confirmed'] === false && isObject(raw['beside']) ? raw['beside'] : raw);
/** The devices the progress says stay removed, or null where that can't be read: then it isn't known that there are none. */
function stayOf(raw: Record<string, unknown> | null): StandingRemoval[] | null {
  const list = raw?.['stay'];
  if (!Array.isArray(list)) return null;
  const read = list.flatMap((d): StandingRemoval[] => isObject(d) && typeof d['device'] === 'string' && HEX64.test(d['device']) && typeof d['person'] === 'string' && HEX64.test(d['person']) && typeof d['cut'] === 'string' ? [{ device: d['device'], person: d['person'], cut: d['cut'] }] : []);
  return read.length === list.length ? read : null;
}

/** For screens that only look: progress that can't be read is there all the same, for no device named, so that the flow takes it up and makes it again (`readOrMend`). */
export async function peekDeviceRemoval(ks: KeyStore): Promise<DeviceRemovalProgress | null> {
  try {
    return await readDeviceRemoval(ks);
  } catch (e) {
    if (e instanceof CorruptValue) return { v: 1, device: '', confirmed: true, vaults: [], record: null, stay: [] };
    throw e;
  }
}

/** New roots nobody asked for of which some aren't named yet, and those that are have been told: it holds up nothing the person does, and a removal they start takes its place, whose new roots answer this one too (04 §6). */
export function waitsUnnamed(p: DeviceRemovalProgress | null, snap: Snapshot | null): boolean {
  const known = (v: RerootStep): boolean => v.hello || (snap?.records.at(-1)?.vaults.find((e) => e.vaultId === v.vaultId)?.rootN ?? 0) >= v.n;
  return p !== null && p.sentFirst === true && p.vaults.some((v) => !v.configured) && p.vaults.every((v) => !v.configured || known(v));
}
/**
 * The current roots the removal under way here has still to follow and that `device` has made. Where one of them isn't here the removal waits for it, and `device` can be removed meanwhile (04 §6): it may be lost as
 * well, and then that root never comes. One at a time, only once the first has the person's yes and its cut, and with every root it has named known, as its record version is done then.
 */
export function rootsToFollowOf(p: DeviceRemovalProgress | null, snap: Snapshot | null, device: string): { vaultId: string; fp: string }[] {
  if (p === null || !snap || !p.confirmed || p.signOnly || p.beside || p.cut === undefined || p.device === device || p.stay.some((d) => d.device === device)) return [];
  const entry = (v: RerootStep): VaultEntry | undefined => snap.records.at(-1)?.vaults.find((e) => e.vaultId === v.vaultId && e.pubkey === v.owner);
  if (p.vaults.some((v) => v.configured && !v.hello && (entry(v)?.rootN ?? 0) < v.n)) return [];
  return p.vaults.flatMap((v) => { const e = v.configured ? undefined : entry(v), fp = e && currentRootOf(snap, e); return fp !== undefined && rootNamed(snap, v.owner, v.vaultId, fp)?.author === device ? [{ vaultId: v.vaultId, fp }] : []; });
}
const writeProgress = (ks: KeyStore, p: DeviceRemovalProgress): Promise<void> => writeSealedJson(ks, DEVICE_REMOVAL_NAME, { ...p });
/** What stays removed by the removal under way here (02 §4): none without one, and where its progress can't be read, all that the ledger shows (`stayingAgain`). */
export async function staying(ks: KeyStore, snap: Snapshot | null, me: string, person: string): Promise<StandingRemoval[]> {
  try { const p = await readDeviceRemoval(ks); return [...p?.stay ?? [], ...p?.beside?.stay ?? []]; } catch { /* below */ }
  return stayOf(firstOf(await readSealedJson(ks, DEVICE_REMOVAL_NAME).catch(() => null))) ?? (snap ? stayingAgain(snap, me, person) : []);
}
/** Nothing is sent to a device that stays removed as long as the removal's progress says so, and no longer (02 §4). */
async function holdStaying(host: Pick<SessionHost, 'keyStore' | 'fathom' | 'device' | 'profile'>): Promise<void> {
  try { const f = host.fathom(); f.holdBack((await staying(host.keyStore, f.snapshot(), host.device.pubkey, host.profile.person)).map((d) => d.device)); } catch { /* closed meanwhile: the next opening names them */ }
}

/** The cut a device removal names now (spec 02 §4): the last batch of the device's valid chain, `0` when it has none. */
export function currentCut(snap: Snapshot, device: string, person: string): string {
  const chain = snap.ledger.chainFor(device, person);
  return chain.length === 0 ? '0' : `${chain.length}:${chain[chain.length - 1]!.eventId}`;
}

/** The batch position a cut names (02 §4): `0`, or the `n` of `<n>:<batch id>`. */
const cutN = (cut: string): number => (cut === '0' ? 0 : Number.parseInt(cut.split(':')[0]!, 10));

/**
 * Whether the device that made a root had written one of these removals itself before it named the root, in its own order of facts (04 §6 "A removal without new roots"): only then is it shown that the removed device
 * wasn't sent the root. `named` is the version that notes the root `fp` as current: one that says whose root it is, a copy, shows nothing of its maker. Another device's `l` and any date say nothing of what the maker knew.
 */
export function madeKnowing(named: LedgerFact, fp: string, removals: readonly LedgerFact[]): boolean {
  const roots = named.content.set?.['roots'], note = isObject(roots) ? roots[fp] : undefined;
  return isObject(note) && !Array.isArray(note['by']) && removals.some((r) => r.author === named.author && BigInt(r.l) < BigInt(named.l));
}

/**
 * Whether `device` is removed for good (02 §4, 04 §6): another device (not it) that wrote or carried a removal of it named a new current root of the person's vault after that (a re-root, which leaves removed devices
 * out). A device that only removed itself (a stolen device with the signer can batch a self-removal with a cut far past its chain, which keeps everything it wrote) is not: the owner can still write the real cut and re-root.
 */
export function removedForGood(snap: Snapshot, person: string, device: string): boolean {
  const byOthers = removalFacts(snap, person, device).filter((f) => f.author !== device);
  if (byOthers.length === 0) return false;
  const own = snap.records.at(-1)?.vaults.find((v) => v.pubkey === person);
  if (!own) return false;
  const ids = snap.model.items.get(itemKey(person, own.vaultId, 'vault.config'))?.result.state?.factIds ?? [];
  return ids.some((id) => {
    const f = snap.ledger.facts.get(id);
    if (!f || f.author === device) return false;
    const roots = isObject(f.content.set) ? f.content.set['roots'] : undefined;
    return isObject(roots) && Object.entries(roots).some(([fp, r]) => isObject(r) && r['current'] === true && typeof r['n'] === 'number' && r['n'] > 1 && madeKnowing(f, fp, byOthers) && !rootNotes(snap, own).first.get(fp)?.gone.includes(device));
  });
}

/** Whether the person's identity has still to sign a removal of theirs that is otherwise done: made by an earlier version, or on a device that stopped before its end. */
export const unsignedForGood = (snap: Snapshot, person: string, device: string): boolean => {
  const bound = snap.ledger.devices.get(device);
  return bound?.person === person && bound.cut !== null && !snap.ledger.conflicts.has(device) && snap.ledger.identityCuts(device, person).length === 0 && removedForGood(snap, person, device);
};
/** This person's other devices that can be removed from here: bound to them, not removed for good, not this device. */
export function removableDevices(snap: Snapshot | null, person: string, thisDevice: string): string[] {
  if (snap === null) return [];
  return [...snap.ledger.devices.values()]
    .filter((b) => b.person === person && b.device !== thisDevice && !snap.ledger.conflicts.has(b.device) && (b.cut === null || !removedForGood(snap, person, b.device)))
    .map((b) => b.device)
    .sort();
}

export type BeginRemoveDeviceResult =
  | { ok: true }
  | { ok: false; reason: 'read-only' | 'no-family' | 'this-device' | 'not-own-device' | 'already-removed' | 'not-bound' | 'no-root' | 'running' }
  /** This device does not hold the root of these children's vaults, so it could not re-root them (04 §4): the removal is started from a device that holds them all. */
  | { ok: false; reason: 'missing-keys'; names: string[] };

/** Bound, live and this person's (02 §2, §4): what a remover must be, checked before starting and again on every run. */
function liveRemover(snap: Snapshot, person: string, me: string): boolean {
  const b = snap.ledger.devices.get(me);
  return b !== undefined && b.person === person && b.cut === null && !snap.ledger.conflicts.has(me);
}

/**
 * Start removing `device`. Only one of this person's own devices may be removed from here (spec 02 §2: a device removal is written by another of that adult's bound
 * devices, and only the vault's owner may edit an adult's `device` fact, 06 §4); a child's device is removed by its guardian's flows, another adult's never. This
 * device must itself be bound, live and hold a root of the person's vault (02 §4: "a root holder's device"). Nothing is saved before these checks pass.
 */
export async function beginRemoveDevice(host: Pick<SessionHost, 'profile' | 'fathom' | 'keyStore' | 'device'>, device: string): Promise<BeginRemoveDeviceResult> {
  const f = host.fathom();
  if (!f.writable) return { ok: false, reason: 'read-only' };
  const snap = f.snapshot();
  const rec = snap?.records.at(-1);
  if (!snap || !rec) return { ok: false, reason: 'no-family' };
  const person = host.profile.person;
  if (device === host.device.pubkey) return { ok: false, reason: 'this-device' };
  const target = snap.ledger.devices.get(device);
  if (!target || target.person !== person) return { ok: false, reason: 'not-own-device' };
  const finished = removedForGood(snap, person, device);
  if (finished && !unsignedForGood(snap, person, device)) return { ok: false, reason: 'already-removed' };
  if (!liveRemover(snap, person, host.device.pubkey)) return { ok: false, reason: 'not-bound' };
  if (finished) {
    return begin(host.keyStore, () => f.snapshot(), { v: 1, device, confirmed: false, vaults: [], record: null, stay: [], cut: target.cut!, signOnly: true }, f);
  }
  const own = rec.vaults.find((v) => v.pubkey === person);
  if (!own || (await readRootsIndex(host.keyStore, own.vaultId)).length === 0) return { ok: false, reason: 'no-root' };
  const plan = await vaultsToReroot(host.keyStore, rec, person);
  if (plan.missing.length > 0) return { ok: false, reason: 'missing-keys', names: plan.missing };
  return begin(host.keyStore, () => f.snapshot(), { v: 1, device, confirmed: false, vaults: [], record: null, stay: [] }, f);
}
/** Drops roots nothing has ever named, from this device's keys and from the vault's roots, where one goes right before it is named: a stop or a refusal in between leaves it there. */
async function forget(ks: KeyStore, snap: Snapshot | null, steps: readonly RerootStep[]): Promise<void> {
  for (const { vaultId, owner, fp } of steps) {
    const entry = snap?.records.at(-1)?.vaults.find((v) => v.vaultId === vaultId && v.pubkey === owner);
    if (!snap || !entry || fp === null || rootNotes(snap, entry).first.has(fp) || snap.records.some((x) => x.vaults.some((v) => v.vaultId === vaultId && v.rootFp === fp))) continue;
    const index = await readRootsIndex(ks, vaultId);
    if (index.includes(fp)) await ks.put(rootsIndexName(vaultId), utf8(JSON.stringify(index.filter((x) => x !== fp))));
    await ks.delete(rootKeyName(vaultId, fp));
  }
}
/** One at a time, but for what only waits (`waitsUnnamed`), and for the device whose root the one under way waits for (`rootsToFollowOf`): that run is stopped first, so that it doesn't write its progress over this one's. */
async function begin(ks: KeyStore, at: () => Snapshot | null, p: DeviceRemovalProgress, here: Pick<Fathom, 'holdsRoot'>): Promise<BeginRemoveDeviceResult> {
  const under = await peekDeviceRemoval(ks);
  if (under === null) { await writeProgress(ks, p); return { ok: true }; }
  const joins = async (x: DeviceRemovalProgress): Promise<boolean> => {
    if (!p.signOnly) for (const r of rootsToFollowOf(x, at(), p.device)) if (!await here.holdsRoot(r.vaultId, r.fp, true)) return true;
    return false;
  };
  if (!waitsUnnamed(under, at()) && !await joins(under)) return { ok: false, reason: 'running' };
  const resume = await haltFlow(ks, DEVICE_REMOVAL_FLOW);
  try {
    const now = await peekDeviceRemoval(ks);
    if (now !== null && !waitsUnnamed(now, at())) {
      if (!await joins(now)) return { ok: false, reason: 'running' };
      await writeProgress(ks, { ...p, beside: now });
      return { ok: true };
    }
    await writeProgress(ks, p);
    if (now !== null) await forget(ks, at(), now.vaults);
    return { ok: true };
  } finally { resume(); }
}

/** A removal the person hasn't said yes to goes; the one that was under way before it is there again, as it was. True where there is one. */
async function dropUnconfirmed(ks: KeyStore, p: DeviceRemovalProgress | null): Promise<boolean> {
  if (!p?.beside) { await ks.delete(DEVICE_REMOVAL_NAME); return false; }
  await writeProgress(ks, p.beside);
  return true;
}

/** Cancel before the person has confirmed; after that the removal is under way and is finished. */
export async function cancelRemoveDevice(host: Pick<SessionHost, 'keyStore' | 'fathom'>): Promise<boolean> {
  if (!host.fathom().writable) return false;
  const resume = await haltFlow(host.keyStore, DEVICE_REMOVAL_FLOW);
  try {
    const p = await peekDeviceRemoval(host.keyStore);
    if (p !== null && p.confirmed) return false;
    await dropUnconfirmed(host.keyStore, p);
    return true;
  } finally {
    resume();
  }
}

/**
 * What stays removed, from the ledger alone, where the progress that kept it can't be read (02 §4): the devices, this person's and the children's, whose removal by this device, by one removed here or by one on
 * the list isn't confirmed by itself, each at the earliest cut one of those named. A removal past its author's cut is none, nor is one a device made of itself; and none that would leave this device bound to nobody.
 */
export function stayingAgain(snap: Snapshot, me: string, person: string): StandingRemoval[] {
  const children = new Set(snap.records.at(-1)?.children.map((c) => c.pubkey)), found = new Map<string, StandingRemoval>();
  for (let had = -1; had < found.size;) {
    had = found.size;
    for (const b of snap.ledger.devices.values()) {
      if (b.device === me || found.has(b.device) || (b.person !== person && !children.has(b.person))) continue;
      const [cut] = removalFacts(snap, b.person, b.device).flatMap((f) => {
        const at = cutBySelf(f.content);
        return typeof at === 'string' && f.author !== b.device && (f.author === me || f.batchN !== null && (found.has(f.author) || removedHere(snap.ledger, f.author))) ? [at] : [];
      }).sort((x, y) => cutPosition(x) - cutPosition(y));
      const d = cut === undefined ? null : { device: b.device, person: b.person, cut };
      if (d && !unbindsMe(snap, me, d.device, d.cut) && notHeldYet(snap, [d], me, person).length > 0) found.set(d.device, d);
    }
  }
  return [...found.values()].sort((a, b) => (a.device < b.device ? -1 : 1));
}

/**
 * The removal's progress. Where it can't be read it is made again from what the ledger shows (04 §6), with every vault's root still to come, since how far it had got isn't known: for the device it names, or, where
 * that can't be read either, for the last one that this device or the person's identity removed (`unsure`). With it comes what stays removed. 'lost' where there is no such removal: that is said, never that it is done.
 */
async function readOrMend(host: SessionHost, signal: AbortSignal): Promise<DeviceRemovalProgress | 'lost' | null> {
  const ks = host.keyStore, person = host.profile.person, me = host.device.pubkey;
  try { return await readDeviceRemoval(ks); } catch (e) { if (!(e instanceof CorruptValue)) throw e; }
  const snap = liveFathom(host, signal).snapshot(), rec = snap?.records.at(-1);
  if (!snap || !rec) throw new Stop({ status: 'refused', detail: 'no-family-record' });
  const raw = firstOf(await readSealedJson(ks, DEVICE_REMOVAL_NAME).catch(() => null)), named = typeof raw?.['device'] === 'string' && HEX64.test(raw['device']) ? raw['device'] : null;
  let last: { device: string; cut: string; l: bigint } | null = null;
  // Without the person's yes there is nothing to go on with.
  if (raw?.['confirmed'] !== false) for (const b of snap.ledger.devices.values()) {
    if (b.person !== person || b.device === me || named !== null && b.device !== named) continue;
    const mine = myRemoval(snap, person, b.device, me), own = mine && cutBySelf(mine.content), byIdentity = snap.ledger.identityCuts(b.device, person)[0], l = mine ? BigInt(mine.l) : 0n;
    const cut = typeof own === 'string' ? own : byIdentity ?? (named !== null ? b.cut : null);
    if (cut !== null && (last === null || l > last.l)) last = { device: b.device, cut, l };
  }
  if (last === null) { await ks.delete(DEVICE_REMOVAL_NAME); return 'lost'; }
  const { device, cut } = last, { steps, missing } = await vaultsToReroot(ks, rec, person);
  const p: DeviceRemovalProgress = { v: 1, device, confirmed: true, vaults: steps, record: null, stay: (stayOf(raw) ?? stayingAgain(snap, me, person)).filter((d) => d.device !== device), cut, ...(named === null || missing.length > 0 ? { unsure: true as const } : {}) };
  await writeProgress(ks, p);
  return p;
}

/**
 * The vaults the removed device held roots of (04 §4 "who holds roots"): the person's own, and each child's for a guardian, since every device of the person holds
 * them all. `missing` names the children whose root this device does not hold: it could not re-root those, so the removal does not start here (never a silent skip).
 */
async function vaultsToReroot(ks: KeyStore, rec: FamilyRecord, person: string): Promise<{ steps: RerootStep[]; missing: string[] }> {
  const guardian = rec.guardians.some((g) => g.pubkey === person);
  const children = new Map(rec.children.map((c) => [c.pubkey, c.name]));
  const steps: RerootStep[] = [];
  const missing: string[] = [];
  for (const v of rec.vaults) {
    if (v.pubkey !== person && !(guardian && children.has(v.pubkey))) continue;
    if ((await readRootsIndex(ks, v.vaultId)).length === 0) {
      missing.push(children.get(v.pubkey) ?? '');
      continue;
    }
    steps.push({ vaultId: v.vaultId, owner: v.pubkey, fp: null, n: 0, locked: false, configured: false, hello: false });
  }
  return { steps, missing };
}

/** The removal this device wrote of `device`, if any (its own fact in the device's item). */
const myRemoval = (snap: Snapshot, person: string, device: string, me: string): LedgerFact | undefined => removalFacts(snap, person, device).find((f) => f.author === me);

/**
 * Whether this device still has to write its removal of `device` (02 §4): only when it hasn't written one. Other cuts never stand in for it: a cut the device set on
 * itself (past its own chain, or at a forked batch with a low `n`) is not this device's judgement of the last valid batch, and an extra cut is harmless (rule 4: the
 * earliest wins).
 */
const removalNeeded = (snap: Snapshot, person: string, device: string, me: string): boolean => !myRemoval(snap, person, device, me);

/**
 * Asks for this person's batches until one covers the removal of `device` (`owner`'s) this device wrote (02 §4: a removal takes effect once the fact carrying it is in a batch), and says what it still
 * waits for, or null once it is covered. An answered request says nothing about this removal: a batch built before it can still be in the queue and is saved first (03 §3), so only the ledger decides.
 * Where an answer brings no batch, or batch after batch leaves it out, nothing is known of the removal yet, and it is asked for again later. With no removal of its own that counts there is nothing to cover: one request, as after any save.
 */
export async function batchOwnRemoval(host: SessionHost, owner: string, device: string, s: AbortSignal): Promise<PendingOutcome | null> {
  const me = host.device.pubkey;
  for (let round = 0; round < BATCH_ROUNDS; round++) {
    const snap = liveFathom(host, s).snapshot();
    if (!snap) return NO_BATCH;
    const mine = removalFacts(snap, owner, device).filter((f) => f.author === me);
    if (mine.some((f) => f.batchN !== null)) return null;
    const batches = snap.ledger.chainFor(me, host.profile.person).length, batch = await ask(liveFathom(host, s).requestBatch(), s);
    if (batch !== null && batch.state !== 'signed') return batch.state === 'rejected' ? { status: 'refused', detail: 'removal-batch-refused' } : { status: 'waiting', cause: batch.state === 'held' ? 'working' : 'signer' };
    if (mine.length === 0) return null;
    if ((liveFathom(host, s).snapshot()?.ledger.chainFor(me, host.profile.person).length ?? 0) <= batches) return NO_BATCH;
  }
  return NO_BATCH;
}
/** Whether the newest root of `owner`'s vault is one that `device`, cut at `cut`, named after that: it goes with the cut, and what is saved under it with it. */
function rootGoes(snap: Snapshot, owner: string, gone: { device: string; cut: string }): boolean {
  const vault = snap.records.at(-1)?.vaults.find((v) => v.pubkey === owner), namer = vault ? rootNamed(snap, owner, vault.vaultId, currentRootOf(snap, vault)) : null;
  return namer?.author === gone.device && (namer.batchN === null || namer.batchN > cutN(gone.cut));
}
/**
 * Saves this device's own removal of each of `stay` it hasn't removed where it is to stay cut, each vault by itself. It keeps the keys from them on every phone that has it, in a batch or not (02 §4).
 * Left for later: a vault where nothing can be saved now, and one whose newest root goes with the cut of `gone`. Those hold up nothing; any other failure is handed back.
 */
async function saveStaying(host: SessionHost, stay: readonly StandingRemoval[], gone: { device: string; cut: string }, s: AbortSignal): Promise<SaveManyResult & { ok: false } | null> {
  const snap = liveFathom(host, s).snapshot(), rec = snap?.records.at(-1), owed = new Map<string, SaveRequest[]>();
  if (!snap || !rec) return null;
  for (const d of stay) {
    if (!snap.ledger.devices.has(d.device) || !rec.vaults.some((v) => v.pubkey === d.person) || ownRemovals(snap, d, host.device.pubkey).length > 0 || rootGoes(snap, d.person, gone)) continue;
    owed.set(d.person, [...(owed.get(d.person) ?? []), { vaultOwner: d.person, tierName: d.person === host.profile.person ? 'family' : 'own', content: { type: 'device', item: deviceItemId(d.device), op: 'edit', set: { removal: { cut: d.cut, by: 'device' } } } }]);
  }
  let failed: SaveManyResult & { ok: false } | null = null;
  for (const requests of owed.values()) {
    const r = await liveFathom(host, s).saveMany(requests);
    if (!r.ok && r.reason === 'not-writer') saved(r);
    if (!r.ok && r.reason !== 'no-key') failed = r;
  }
  return failed;
}
/** Batches asked for in one go. A batch covers many facts, so more than this means that something else keeps the removal out: it waits, and the next run goes on from there. */
const BATCH_ROUNDS = 20;
/** What `batchOwnRemoval` says where the answers brought no batch over the removal. */
const NO_BATCH: PendingOutcome = { status: 'waiting', cause: 'working' };

/**
 * Whether `device` cut at `cut` would leave this device bound to nobody (02 §4 rule 5: it was set up by that device after the cut, or by one that was). This device's own removal is void then, and says so once
 * a batch covers it. The identity's has no such rule, so it is never asked for before this has been looked at.
 */
export function unbindsMe(snap: Snapshot, me: string, device: string, cut: string): boolean {
  for (let at = me, left = snap.ledger.devices.size; left > 0; left--) {
    const fact = snap.ledger.facts.get(snap.ledger.devices.get(at)?.bindingFactId ?? '');
    if (!fact) return true;
    if (fact.author === at) return false;
    if (fact.author === device && (fact.batchN === null || fact.batchN > cutN(cut))) return true;
    at = fact.author;
  }
  return true;
}

const configState = (snap: Snapshot, owner: string, vaultId: string) => snap.model.items.get(itemKey(owner, vaultId, 'vault.config'))?.result.state ?? null;

/** The devices whose removal the person refused to sign, or that of one that goes with it, while something else of it still waits: not asked for again until that is over, or they press. */
const refusedMeanwhile = new Set<string>();
/** "Try again" under a removal: what was refused is asked for once more. */
export const askedAgain = (device: string): void => void refusedMeanwhile.delete(device);
/** The first accepted fact that named `fp` as the vault's current root: the device that made it wrote it. */
export function rootNamed(snap: Snapshot, owner: string, vaultId: string, fp: string): LedgerFact | null {
  const entry = snap.records.at(-1)?.vaults.find((v) => v.vaultId === vaultId && v.pubkey === owner);
  return (entry && rootNotes(snap, entry).first.get(fp)?.fact) ?? null;
}
/** Whether the root made here is the vault's current one, or a later one is that a device not removed here has made (02 §4 "Removed here"); one that is bound twice says nothing. */
export function rootStands(snap: Snapshot, made: Pick<RerootStep, 'vaultId' | 'owner' | 'fp' | 'n'>): boolean {
  const entry = snap.records.at(-1)?.vaults.find((v) => v.vaultId === made.vaultId && v.pubkey === made.owner);
  if (!entry) return true; // a vault that is gone has nothing to put right
  const current = currentRootOf(snap, entry);
  if (current === made.fp) return true;
  const notes = rootNotes(snap, entry);
  return (current === entry.rootFp ? entry.rootN : notes.first.get(current)?.n ?? 0) > made.n && notes.stoodBehind(current);
}

/**
 * What a vault's next root is made on (04 §6): its current root, where it is here (null). Where it isn't, `wait` while a device that counts stands behind it, as the first that named it in an accepted
 * configuration: then its delivery is waited for. A root nobody stands behind isn't: `epochId` is where the configuration goes that names the next one, the newest epoch of the newest named root here.
 * One that is here only to be read with isn't here for this; and while it can't be told which root is current, the configuration names its epoch too, since nothing else goes there then (04 §6).
 * `restore`, for a restore alone (02 §2): the devices it replaces stand behind no root, as once they are removed, and whether another device in use wrote under the root, which then stands behind it.
 */
export async function groundOf(f: Pick<Fathom, 'holdsRoot'>, snap: Snapshot, entry: VaultEntry, restore?: { replaced: readonly string[]; wroteUnder(fp: string): Promise<boolean> }): Promise<'wait' | { epochId: string; fp: string } | null> {
  const current = currentRootOf(snap, entry), { first } = rootNotes(snap, entry), { ledger } = snap;
  const { stoodBehind } = rootNotes(restore ? { ...snap, ledger: { ...ledger, identityCuts: (d, p) => (restore.replaced.includes(d) ? ['0'] : ledger.identityCuts(d, p)) } } : snap, entry);
  const here = await f.holdsRoot(entry.vaultId, current, true);
  if (here && !rootUndecided(snap, entry)) return null;
  // A vault's first root was made with it and isn't one that anybody named.
  if (!here && ((first.has(current) ? stoodBehind(current) : entry.rootN <= 1) || await restore?.wroteUnder(current))) return 'wait';
  const tierId = entry.tiers['keepers'] ?? entry.tiers['private'];
  for (const fp of rootsNamed(snap, entry)) if (tierId !== undefined && await f.holdsRoot(entry.vaultId, fp, true)) return { epochId: newestEpochOf(snap, entry, tierId, fp), fp };
  return 'wait';
}

/** Whether only the note of the root made here is missing, left out by a later configuration: it is put back as it was (`rootBack`), and no next root is made for that. */
export function onlyNoteLost(snap: Snapshot, made: Pick<RerootStep, 'vaultId' | 'owner' | 'fp'>): boolean {
  const entry = snap.records.at(-1)?.vaults.find((v) => v.vaultId === made.vaultId && v.pubkey === made.owner);
  return entry !== undefined && made.fp !== null && lostRoot(snap, entry)?.fp === made.fp;
}

/** What a step that stopped comes to, for one vault of several. */
function outcomeOf(step: () => void): PendingOutcome | null {
  try { step(); } catch (e) { if (e instanceof Stop) return e.outcome; throw e; }
  return null;
}

/** What a save that failed comes to while a removal goes on: without a key for it now it is tried again later, and any other refusal is said at the end. */
const laterOrNot = (result: Parameters<typeof saved>[0]): PendingOutcome => (!result.ok && result.reason === 'no-key' ? null : outcomeOf(() => saved(result))) ?? NO_BATCH;

const firstEpochOf = (fp: string): string => `e1-${fp.slice(0, 8)}`;

/**
 * The `vault.config` change of a re-root (spec 04 §6, 06 §6): the successor note (`roots[fp] = { created, current: true, n }`, every earlier root kept with
 * `current: false` and whose it is, so old facts stay readable) and, for every tier of the vault, the new root's first epoch (04 §1: `e1-<first 8 hex of the new fingerprint>`)
 * after the epochs it already lists. Saved in the tier that holds the config (06 §4: `keepers` for a child, `private` for an adult), sealed under the epoch the
 * device writes with now, which is the old root's: the config is what moves the vault to the new root.
 * An audience tier is moved only when the config already holds it as that audience (`registeredAudience`, U10); any other audience label the record gives is
 * left as the config has it, never given an entry from the record's name (the managing guardian's to write), so a relabelled `private` tier is never sent.
 * A fixed tier with no entry gets one with the owner as its member, as before.
 */
export function successorConfig(snap: Snapshot, entry: VaultEntry, fp: string, n: number, createdIso: string): { req: SaveRequest; factIds: readonly string[] | null } {
  const state = configState(snap, entry.pubkey, entry.vaultId);
  const live = state !== null && !state.tombstoned ? state : null;
  let roots: Record<string, unknown> = {};
  const oldRoots = live ? countedFields(snap, entry, live.fields)['roots'] : undefined;
  if (isObject(oldRoots)) for (const [k, info] of Object.entries(oldRoots)) if (HEX64.test(k) && isObject(info)) {
    const { n: was, ...rest } = info;
    // A number no root can have isn't written on; the root stays named, so what lies under it can still be read.
    roots[k] = { ...rest, current: false, ...(Number.isSafeInteger(was) && (was as number) >= 1 ? { n: was } : {}) };
  }
  if (!Object.hasOwn(roots, entry.rootFp)) roots[entry.rootFp] = { current: false, n: entry.rootN };
  roots = copiedNotes(snap, entry, roots);
  roots[fp] = { created: createdIso, current: true, n };
  const tiers: Record<string, unknown> = isObject(live?.fields['tiers']) ? { ...(live!.fields['tiers'] as Record<string, unknown>) } : {};
  for (const [name, tierId] of Object.entries(entry.tiers)) {
    if (isAudienceTier(name) && !registeredAudience(live?.fields, tierId, name)) continue;
    const was = tiers[tierId];
    const t: Record<string, unknown> = isObject(was) ? { ...was } : { name, members: [entry.pubkey] };
    const epochs: unknown[] = Array.isArray(t['epochs']) ? [...(t['epochs'] as unknown[])] : [];
    if (epochs.length === 0) epochs.push({ id: firstEpochOf(entry.rootFp), root_fp: entry.rootFp });
    if (!epochs.some((e) => isObject(e) && e['root_fp'] === fp)) epochs.push({ id: firstEpochOf(fp), root_fp: fp });
    tiers[tierId] = { ...t, epochs };
  }
  const tierName = Object.hasOwn(entry.tiers, 'keepers') ? 'keepers' : 'private';
  const content = live
    ? { type: 'vault.config' as const, item: entry.vaultId, op: 'edit' as const, set: { roots, tiers } }
    : { type: 'vault.config' as const, item: entry.vaultId, op: 'create' as const, set: { vault: entry.vaultId, roots, tiers } };
  return { req: { vaultOwner: entry.pubkey, tierName, content }, factIds: state?.factIds ?? null };
}

/** Whether the accepted config already names `fp` as the vault's current root (the step was saved before a crash). */
function configNames(snap: Snapshot, owner: string, vaultId: string, fp: string): boolean {
  const roots = configState(snap, owner, vaultId)?.fields['roots'];
  return isObject(roots) && isObject(roots[fp]) && (roots[fp] as Record<string, unknown>)['current'] === true;
}

/** Stages, best effort, what the remaining devices get in mode 2 (spec 04 §6): the record version and the family epochs. Removed devices are left out by both.
 * Says why the keys are waiting when their fan-out was refused for a reason that doesn't pass by itself. */
async function stageDelivery(host: SessionHost, signal: AbortSignal): Promise<KeysWaiting | null> {
  let waiting: KeysWaiting | null = null;
  for (let round = 0; round < 16; round++) {
    const f = liveFathom(host, signal);
    const rec = f.snapshot()?.records.at(-1);
    if (!rec || rec.storage.mode !== 2) return waiting;
    const managing = (rec.handoverTo ?? rec.managing) === host.profile.person;
    const records = managing ? await f.ensureRecordFanout({ expectedRecord: rec.eventId, signal }) : null;
    const epochs = await f.ensureFamilyEpochFanout({ expectedRecord: rec.eventId, signal });
    const own = await f.ensureChildEpochFanout({ expectedRecord: rec.eventId, signal });
    waiting = null;
    for (const result of [epochs, own]) {
      if (result.kind === 'refused') waiting = worseKeysWaiting(waiting, keysWaitingFor(result.reason));
      // A child's or audience scope held up alone (`failed`) leaves those keys waiting just the same.
      else for (const reason of result.failed ?? []) waiting = worseKeysWaiting(waiting, keysWaitingFor(reason));
    }
    const more = (r: typeof epochs | typeof records): boolean => r !== null && r.kind === 'committed' && r.remaining > 0;
    if (!more(records) && !more(epochs) && !more(own)) return waiting;
  }
  return waiting;
}

/**
 * What a removal waits for that only this flow knows, for the page. `unread`: what the device itself wrote isn't read to its end, and the person chose to wait. `family`:
 * what the family has written is being read, and new roots are made after it. `keys`: the newest root of these people's vaults isn't here yet ('' for the person's own), so it can't be replaced.
 * `number`: the next root of these people's vaults has no number left it could have (04 §6 "Which root notes count").
 */
export type RemovalWait = { readonly kind: 'unread' | 'family' } | { readonly kind: 'keys' | 'number'; readonly names: readonly string[] };
/** What a flow that removes a device tells the page: what it waits for, or null once it goes on. */
export interface RemovalPorts { waits?(device: string, wait: RemovalWait | null): void }

/**
 * What the device wrote is read before anything is signed (spec 02 §4 "Read before the cut"): the removal names its last batch known here. The person is asked at once all the same, since a stolen
 * phone never waits: `unread` says that it isn't read to the end, and a yes ends the reading. Null once they chose to wait, until all is read, or all that could be got in the time there is: `silent`
 * names the relays that gave nothing.
 */
export async function readBeforeRemoval(host: SessionHost, ports: RemovalPorts, which: { device: string; person: string }, signal: AbortSignal): Promise<ReadingAsked & { count: number; since?: number } | null> {
  /** What lies past the device's last batch known here, and when that batch was made. */
  const past = (): { count: number; since?: number } => {
    const snap = liveFathom(host, signal).snapshot(), last = snap?.ledger.chainFor(which.device, which.person).at(-1);
    return { count: snap ? heldPastChain(snap, which.device, which.person) : 0, ...(last ? { since: last.event.created_at } : {}) };
  }, { sync } = host;
  if (liveFathom(host, signal).snapshot()?.ledger.record.storage.mode !== 2) { ports.waits?.(which.device, null); return past(); }
  if (!sync) { ports.waits?.(which.device, null); return { unread: 'short', ...past() }; }
  const { readDevice, silentRelays, watchDevice } = await import('./read-device'), look = () => readDevice({ fathom: host.fathom, sync }, which), waits = look() === 'waits';
  ports.waits?.(which.device, waits ? { kind: 'unread' } : null);
  if (waits) return null;
  const relays = await liveFathom(host, signal).outbox().read().then(({ configuration }) => configuration.relays.map(({ id }) => id), () => []), how = look();
  if (how === 'read') return past();
  return { ...(how === 'silent' ? { silent: silentRelays(sync, which.device) } : { unread: how === 'reading' ? 'reading' as const : 'short' as const }), relays, ...past(),
    watch: (heard) => watchDevice(sync, which.device, (now, silent) => { if (!signal.aborted) heard({ how: now, ...(silent.length > 0 ? { relays: silent } : {}), ...past() }); }) };
}
/** The person's answer to the question. True when a no only means "Wait": the reading goes on, and the removal with it. */
export async function readingAnswered(host: SessionHost, ports: RemovalPorts, device: string, yes: boolean, unread: boolean): Promise<boolean> {
  if (!host.sync) return false;
  const { forgetReading, waitForDevice } = await import('./read-device');
  if (yes || !unread) { forgetReading(host.sync, device); return false; }
  waitForDevice(host.sync, device); ports.waits?.(device, { kind: 'unread' });
  return true;
}
/** "Remove it now", on the page of a removal that waits: the person is asked again at once. */
export async function removeUnread(host: Pick<SessionHost, 'sync'>, device: string): Promise<void> {
  if (host.sync) (await import('./read-device')).askAgain(host.sync, device);
}

/**
 * Confirm, write the removal, re-root, put the new fingerprints in the record (or tell the managing guardian), stage delivery, and ask for the batch that makes the
 * removal take effect. Safe to run again at any point. A decline ends as `refused` / `declined` and clears the progress.
 */
export function runRemoveDevice(host: SessionHost, ports: Pick<ChildPorts, 'clock' | 'rng' | 'confirm' | 'checkpoint' | 'onError'> & RemovalPorts & { keysWaiting?(why: KeysWaiting | null): void }, signal: AbortSignal): Promise<PendingOutcome> {
  return trackedFlow(host.keyStore, DEVICE_REMOVAL_FLOW, signal, (s) => runGuarded(async () => {
    const ks = host.keyStore;
    liveFathom(host, s);
    await holdStaying(host);
    const kept = await readOrMend(host, s);
    if (kept === 'lost') return { status: 'refused', detail: 'removal-unread' };
    let p = kept;
    if (p === null) return { status: 'done' };
    const put = async (next: DeviceRemovalProgress): Promise<void> => {
      p = next;
      await writeProgress(ks, next);
    };
    const person = host.profile.person;
    let snap = liveFathom(host, s).snapshot();
    let rec = snap?.records.at(-1);
    if (!snap || !rec) return { status: 'refused', detail: 'no-family-record' };
    const target = snap.ledger.devices.get(p.device);
    // The authorization is re-checked on every run: only this person's own other device, from a bound, live device of theirs. A remover that was itself removed or
    // contested meanwhile (a thief removing it back, 02 §4) stops: whatever it has done stands, and the person finishes from another of their devices.
    if (!target || target.person !== person || p.device === host.device.pubkey) {
      if (await dropUnconfirmed(ks, p)) return { status: 'waiting', cause: 'working' };
      return { status: 'refused', detail: 'not-own-device' };
    }
    if (!liveRemover(snap, person, host.device.pubkey)) {
      await ks.delete(DEVICE_REMOVAL_NAME);
      return { status: 'refused', detail: 'remover-removed' };
    }

    if (!p.confirmed) {
      const plan = p.signOnly ? { steps: [], missing: [] } : await vaultsToReroot(ks, rec, person);
      // The confirmation says every vault's keys change, so a vault this device could not re-root stops the removal before it is asked (never a silent skip).
      if (plan.missing.length > 0) {
        if (await dropUnconfirmed(ks, p)) return { status: 'waiting', cause: 'working' };
        return { status: 'refused', detail: 'missing-keys' };
      }
      // One that took effect before cuts nothing more, so there is nothing to read first.
      const reading = p.signOnly ? { count: 0 } : await readBeforeRemoval(host, ports, { device: p.device, person }, s);
      if (reading === null) return { status: 'waiting', cause: 'working' };
      snap = liveFathom(host, s).snapshot();
      if (!snap) return { status: 'refused', detail: 'no-family-record' };
      const label = snap.model.items.get(itemKey(person, deviceItemId(p.device), 'device'))?.result.state?.fields['label'];
      const named = p.device, rows = devices(snap, person, host.device.pubkey), row = rows.find((candidate) => candidate.device === named);
      const own = await readSignerConnection(ks).then((read) => { if (read.kind !== 'connected') return null; read.client.secretKey.fill(0); return read.client.pubkey; }, () => null);
      const stay = removedOnlyBy(snap, p.device, host.device.pubkey, person);
      const ok = await ask(ports.confirm({ kind: 'remove-device', name: typeof label === 'string' ? label : '', device: p.device, npub: row ? signetName(rows, row, own) : null, ...(p.signOnly ? { signOnly: true as const } : {}), ...reading, ...staysRemoved(snap, p.device, host.device.pubkey, person) }, s), s);
      if (!ok) {
        // While another removal rests for this one, "Wait" gives this one up as a no does: what the device wrote under the root that is missing may never be read, and the other would rest for good.
        if (s.aborted || await readingAnswered(host, ports, p.device, false, !p.beside && 'unread' in reading)) return { status: 'waiting', cause: 'working' };
        if (await dropUnconfirmed(ks, p)) return { status: 'waiting', cause: 'working' };
        return { status: 'refused', detail: 'declined' };
      }
      await readingAnswered(host, ports, p.device, true, false);
      refusedMeanwhile.delete(p.device);
      // The one that was under way is finished by this one: its device stays removed where it was cut, with all that were to stay removed by it, and the roots made from here on leave every one of them out.
      const { beside, ...only } = p, kept = new Map<string, StandingRemoval>();
      for (const d of [...(beside ? [{ device: beside.device, person, cut: beside.cut! }, ...beside.stay] : []), ...stay]) {
        const had = kept.get(d.device);
        if (d.device !== p.device && (!had || cutN(d.cut) < cutN(had.cut))) kept.set(d.device, d);
      }
      await put({ ...only, confirmed: true, vaults: plan.steps, stay: [...kept.values()], ...(beside?.unsure ? { unsure: true as const } : {}) });
      if (beside) await forget(ks, snap, beside.vaults.filter((v) => !v.configured));
      await holdStaying(host);
      await ports.checkpoint?.('remove-device:confirmed');
      // 02 §4: the cut is the device's last valid batch now, not when the dialog opened (a batch that came meanwhile would be cut, and the earliest cut wins).
      snap = liveFathom(host, s).snapshot();
      if (!snap) return { status: 'refused', detail: 'no-family-record' };
    }

    // 1. The removal (spec 02 §4): at the device's last valid batch, written once. A cut the device set on itself does not stop it (see `removalNeeded`).
    const removed = p.device, wanted = myRemoval(snap, person, removed, host.device.pubkey)?.content.set?.['removal'];
    const cut = isObject(wanted) && typeof wanted['cut'] === 'string' ? wanted['cut'] : p.cut ?? currentCut(snap, removed, person);
    if (p.cut !== cut) await put({ ...p, cut });
    // The devices the person was told of stay removed (02 §4). This device removes each of them itself before anybody is asked for the first one's removal: that one counts as soon as it is signed, and
    // takes theirs away with it. They go by what was kept with the yes, never by who counts as removed now.
    const stay = p.stay, me = host.device.pubkey;
    let stayUnsaved = await saveStaying(host, stay, { device: removed, cut }, s);
    if (stay.length > 0) await ports.checkpoint?.('remove-device:stay-saved');
    snap = liveFathom(host, s).snapshot();
    if (!snap) return { status: 'refused', detail: 'no-family-record' };
    // The same removal by the person's identity, saved where every phone that could still take the device for live can read it (02 §4, 04 §6). With it go those that stay removed. Without an answer the
    // new keys are made and sent all the same, and the removal isn't finished until every signature is there.
    let mixed = false;
    const sign = async (at: Snapshot) => {
      const r = await ask(liveFathom(host, s).confirmRemovals([{ device: removed, person, cut }, ...stay.filter((d) => speaksFor(at, d.person, person))], !refusedMeanwhile.has(removed)), s);
      mixed = !r.ok && r.mixed === true;
      // What was refused isn't asked for again while the rest is asked for by itself.
      if (mixed) refusedMeanwhile.add(removed);
      return r;
    };
    /** Signs it before this device's own removal holds, and says what the removal waits for then. */
    const signAlone = async (at: Snapshot): Promise<PendingOutcome> => {
      if (unbindsMe(at, host.device.pubkey, removed, cut)) return { status: 'waiting', cause: 'working' };
      const signed = await sign(at);
      if (signed.ok || signed.reason === 'not-saved') return { status: 'waiting', cause: 'working' };
      const lacks = unsignedRemoval(signed)!;
      // The first one's is there, so the rest of it goes on by itself; a no to another is asked for again by a press.
      if (lacks.status !== 'refused' || !holdsHere(liveFathom(host, s).snapshot())) return lacks;
      refusedMeanwhile.add(removed);
      return { status: 'waiting', cause: 'working' };
    };
    // The vault's newest root can be one the removed device named after the cut. It goes with the cut, and what is saved under it with it, this device's own removal too, so no batch could ever cover that.
    // The identity's removal needs no batch and lies under the epochs from before, so there it comes first; once it holds, the root before is the current one again. (Where the cut would unbind this
    // device, its own removal is void and takes nothing away, so it goes the ordinary way and says so.)
    const holdsHere = (at: Snapshot | null): boolean => (at?.ledger.devices.get(removed)?.cuts ?? []).some((c) => cutN(c.cut) <= cutN(cut));
    const vault = rec.vaults.find((v) => v.pubkey === person), namedRoot = vault ? currentRootOf(snap, vault) : '', namer = vault ? rootNamed(snap, person, vault.vaultId, namedRoot) : null;
    if (vault && namer?.author === removed && (namer.batchN === null || namer.batchN > cutN(cut)) && !holdsHere(snap) && !unbindsMe(snap, host.device.pubkey, removed, cut)) {
      const waiting = await signAlone(snap);
      await ports.checkpoint?.('remove-device:signed-first');
      snap = liveFathom(host, s).snapshot();
      if (!snap || !holdsHere(snap)) {
        if (!(await liveFathom(host, s).holdsRoot(vault.vaultId, namedRoot, true))) ports.waits?.(removed, { kind: 'keys', names: [''] });
        return waiting;
      }
    }
    const itself: SaveRequest = { vaultOwner: person, tierName: 'family', content: { type: 'device', item: deviceItemId(removed), op: 'edit', set: { removal: { cut, by: 'device' } } } };
    /** Why this device's own removal couldn't be saved yet: it follows below, once its person's vault has a root that is here. */
    let unsaved: PendingOutcome | null = null;
    if (removalNeeded(snap, person, removed, me)) {
      const result = await liveFathom(host, s).saveMany([itself]);
      if (!result.ok && result.reason !== 'not-writer') {
        // The vault moved to a root that isn't here, so nothing can be saved in it now. The identity's removal needs no key: it is signed and handed on all the same. Once it holds, every vault goes on for
        // itself, this one too, and the fact is saved when it can be (04 §6).
        const waiting = await signAlone(snap);
        await ports.checkpoint?.('remove-device:signed-unsaved');
        snap = liveFathom(host, s).snapshot();
        if (!snap || !holdsHere(snap)) {
          if (result.reason !== 'no-key') saved(result);
          ports.waits?.(removed, { kind: 'keys', names: [''] });
          return waiting;
        }
        unsaved = laterOrNot(result);
      } else {
        saved(result);
        await ports.checkpoint?.('remove-device:removal-saved');
      }
    }

    // 2. The batch that makes the removal take effect (spec 02 §4: Fathom asks for it at once, silently for adults). Re-rooting waits for it, so every delivery of a
    // new root already sees the device as removed (04 §6).
    const unbatched = unsaved ? null : await batchOwnRemoval(host, person, removed, s);
    snap = liveFathom(host, s).snapshot();
    if (!snap) return { status: 'refused', detail: 'no-family-record' };
    if (!liveRemover(snap, person, host.device.pubkey)) {
      await ks.delete(DEVICE_REMOVAL_NAME);
      return { status: 'refused', detail: 'remover-removed' };
    }
    const holds = holdsHere(snap);
    // The identity's removal can hold already: then it is in effect, whatever this device's own still waits for.
    if (unbatched && !holds) return unbatched;
    // A removal that would unbind this device itself is void (02 §4 rule 5): it is reported, and nothing is re-rooted for a device that stays bound. Only a removal in a batch can be found void.
    if (!holds) {
      if (p.vaults.every((v) => v.fp === null)) {
        await ks.delete(DEVICE_REMOVAL_NAME);
        return { status: 'refused', detail: 'removal-void' };
      }
      // A re-root already under way (the cut applied on an earlier run) is finished: its root is stored and may already be named.
    }
    // This device's own removals of those that stay removed: what went with the cut, or couldn't be saved before, is saved again now, and each needs its batch as well.
    let loose = unbatched;
    if (holds && stay.length > 0) {
      stayUnsaved = await saveStaying(host, stay, { device: removed, cut }, s);
      for (const d of stay) {
        const own = ownRemovals(liveFathom(host, s).snapshot() ?? snap, d, me);
        if (!loose && own.length > 0 && own.every((f) => f.batchN === null)) loose = await batchOwnRemoval(host, d.person, d.device, s);
      }
      snap = liveFathom(host, s).snapshot() ?? snap;
    }
    const signed = await sign(snap), first = liveFathom(host, s).snapshot()?.ledger.identityCuts(removed, person) ?? [];
    // Signed, with a copy that has no place yet where this device's own removal has none either: saved once the vaults have their roots.
    const uncopied = !signed.ok && signed.reason === 'not-saved' && unsaved !== null;
    // The first one's is there, and only another is missing: said by that one's name.
    const unsigned: PendingOutcome | null = uncopied ? null
      : !signed.ok && signed.reason === 'signer-refused' && !mixed && first.some((c) => cutN(c) <= cutN(cut)) ? { status: 'refused', detail: 'stay-not-signed' } : unsignedRemoval(signed);
    await ports.checkpoint?.('remove-device:signed');
    /** What one that stays removed still waits for once every signature is there: this device's own removal of it, where the identity can't sign for its person. */
    const stayLeft = (at: Snapshot): PendingOutcome | null => {
      if (notHeldYet(at, stay, me, person).length === 0) return null;
      const failed = stayUnsaved;
      return (failed && outcomeOf(() => saved(failed))) ?? loose ?? NO_BATCH;
    };
    if (p.signOnly) {
      if (!mixed) refusedMeanwhile.delete(p.device);
      const left = unsigned ?? unsaved ?? stayLeft(liveFathom(host, s).snapshot() ?? snap);
      if (left) return left;
      await ks.delete(DEVICE_REMOVAL_NAME);
      return { status: 'done' };
    }

    return giveNewRoots(host, ports, s, p, {
      unsigned, mixed,
      // What had no place in a vault before, this device's own removals and those of the devices that stay removed, is tried again once the vaults have their roots.
      late: async () => {
        const result = unsaved && await liveFathom(host, s).saveMany([itself]);
        stayUnsaved = await saveStaying(host, stay, { device: removed, cut }, s);
        return !result || result.ok ? null : laterOrNot(result);
      },
      left: async (at) => (uncopied ? unsignedRemoval(await sign(at)) : null) ?? stayLeft(liveFathom(host, s).snapshot() ?? at),
    });
  }, ports, s).finally(() => holdStaying(host)));
}

/** What a removal hands on to the steps for its vaults. `unsigned`: what the identity's signatures still lack, `mixed` with a no among them while another is waited for. */
interface RemovalRest {
  unsigned: PendingOutcome | null;
  mixed: boolean;
  /** Saves what had no place in its vault before, once the vaults have their roots, and says why this device's own removal still has none. */
  late(): Promise<PendingOutcome | null>;
  /** What is still missing at the very end, of the signatures' copies and of the devices that stay removed. */
  left(at: Snapshot): Promise<PendingOutcome | null>;
}

/** Every root of a vault that has a name here, in the record, a version of a configuration or this device's own list: a new one's epochs share an id with none of them (spec 04 §6). */
const namesTaken = (snap: Snapshot, entry: VaultEntry, listed: readonly string[]): string[] => [...listed, ...snap.records.flatMap((r) => r.vaults.filter((v) => v.vaultId === entry.vaultId).map((v) => v.rootFp)),
  ...[...snap.ledger.openedContent.values()].flatMap((c) => (c.type === 'vault.config' ? Object.keys(c.set?.['roots'] ?? {}) : []))];
const isNamed = (snap: Snapshot, entry: VaultEntry, fp: string): boolean => entry.rootFp === fp || configNames(snap, entry.pubkey, entry.vaultId, fp);
/** The devices of everybody in the family but this one and the removed ones, and of each whether it is in use, or not listed yet or named by a removal: a new root's locks also reach the other guardians (04 §3). */
const familyDevices = (snap: Snapshot, host: SessionHost, p: DeviceRemovalProgress): string => {
  const { ledger } = snap, out = new Set([host.device.pubkey, p.device, ...p.stay.map((d) => d.device)]), removing = removalNamedDevices(ledger);
  return [...ledger.devices.values()].filter((b) => !out.has(b.device) && b.cut === null && !ledger.conflicts.has(b.device)).map((b) => `${b.device}${removing.has(b.device) || !listedDevice(ledger.record, b.person, b.device) ? '-' : ''}`).sort().join();
};

/** Steps 3 to 7 of a removal: the vaults' new roots, the record or the hellos, what the other devices get, and the look at whether they stand. It is done only where nothing of `rest` is left either. */
async function giveNewRoots(host: SessionHost, ports: Parameters<typeof runRemoveDevice>[1], s: AbortSignal, from: DeviceRemovalProgress, rest: RemovalRest): Promise<PendingOutcome> {
  const ks = host.keyStore, person = host.profile.person, { unsigned } = rest;
  let p = from, snap = liveFathom(host, s).snapshot(), rec = snap?.records.at(-1);
  const put = async (next: DeviceRemovalProgress): Promise<void> => { p = next; await writeProgress(ks, next); };
  // 3. Re-root every vault the removed device held a root of (spec 04 §6). Per vault the new root is stored, locked and delivered before the config names it. A new root follows the newest one, so
  // none is made before what the family has written was read, nor for a vault whose current root isn't here but can still come (`groundOf`). Each vault stands by itself: what stops one is said at the end.
  let family = false, unsent = false, stopped: PendingOutcome | null = null;
  // Roots nobody asked for are named together once the servers have the locks of all of them; those of this run have still to be sent.
  const made = p.sentFirst ? p.vaults.filter((v) => v.fp !== null && v.locked && !v.configured) : [];
  const sent = made.length > 0 && await liveFathom(host, s).rerootLocksSent(made.map((v) => ({ vaultId: v.vaultId, rootFp: v.fp! })));
  const keys: string[] = [], numbers: string[] = [], before = JSON.stringify(p.vaults);
  for (let i = 0; i < p.vaults.length; i++) {
    let step = p.vaults[i]!;
    const replace = async (next: RerootStep): Promise<void> => {
      step = next;
      await put({ ...p!, vaults: p!.vaults.map((v, j) => (j === i ? next : v)) });
    };
    snap = liveFathom(host, s).snapshot();
    rec = snap?.records.at(-1);
    const entry = rec?.vaults.find((v) => v.vaultId === step.vaultId && v.pubkey === step.owner);
    if (!snap || !rec || !entry) { stopped ??= { status: 'refused', detail: 'vault-gone' }; continue; }
    const whose = entry.pubkey === person ? '' : rec.children.find((c) => c.pubkey === entry.pubkey)?.name ?? '';
    let ground: { epochId: string } | null = null, n = 0;
    if (!step.configured) {
      if (rec.storage.mode === 2 && host.sync && !host.sync.familyRead().read) { family = true; continue; }
      const on = await groundOf(liveFathom(host, s), snap, entry), next = rootNotes(snap, entry).next;
      if (on === 'wait') { keys.push(whose); continue; }
      if (next === null) { numbers.push(whose); continue; }
      ground = on && { epochId: on.epochId }; n = next;
    }
    const again = async (): Promise<void> => { const old = step; await replace({ ...step, fp: null, n: 0, locked: false }); await forget(ks, snap, [old]); };
    // A device that is gone since may have it, one that came has none, and another root can have come in: not one that is named above that, then, but a new one.
    if (p.sentFirst && !step.configured && step.fp !== null && !isNamed(snap, entry, step.fp) && (step.to !== familyDevices(snap, host, p) || n !== step.n)) await again();
    if (step.fp === null) {
      // The root is stored before its fingerprint is kept: a crash in between leaves a root nothing names (a harmless spare), never a name with no root.
      const root = newRootApart(ports.rng, namesTaken(snap, entry, await readRootsIndex(ks, step.vaultId)));
      if (!p.sentFirst) await storeRoot(ks, step.vaultId, root);
      else await ks.put(rootKeyName(step.vaultId, rootFingerprint(root)), fromHex(root, 32)); // not among the vault's roots until it is named: a set-up holds on one there that nothing names (02 §3)
      await ports.checkpoint?.('remove-device:root-stored');
      await replace({ ...step, fp: rootFingerprint(root), n, ...(p.sentFirst ? { to: familyDevices(snap, host, p) } : {}) });
    }
    const fp = step.fp!;
    if (!step.locked) {
      // spec 04 §3, §4, §6: identity root locks to the rightful holders (the recovery fallback, also in the export) and a confirmed device root lock to each of the
      // person's other bound, live devices, the removed one left out. One commit with its own marker, so a crash here never stores them twice.
      const r = await liveFathom(host, s).storeRerootLocks({ vaultId: step.vaultId, rootFp: fp, exclude: [p.device, ...p.stay.map((d) => d.device)] });
      if (!r.ok && r.reason === 'not-writer') return { status: 'waiting', cause: 'working' };
      if (!r.ok) { stopped ??= { status: 'refused', detail: `reroot-locks: ${r.reason}` }; continue; }
      await ports.checkpoint?.('remove-device:locked');
      await replace({ ...step, locked: true });
    }
    if (!step.configured) {
      if (!isNamed(snap, entry, fp)) {
        // Nobody asked for these (04 §6 "A removal without new roots"): where the servers don't take the locks, what was goes on, as nothing that names a root would leave this device without them (05 §5).
        // A vault nothing can be written in until its next root is named doesn't wait (`ground`).
        if (p.sentFirst && !ground && rec.storage.mode === 2 && !(sent && made.some((v) => v.vaultId === step.vaultId && v.fp === fp))) { unsent = true; continue; }
        if (p.sentFirst) {
          const bytes = await ks.get(rootKeyName(step.vaultId, fp));
          if (bytes === null) { await again(); unsent = true; continue; }
          try { await storeRoot(ks, step.vaultId, toHex(bytes)); } finally { bytes.fill(0); }
        }
        // Another one can have come in since this root was made.
        if (n !== step.n) await replace({ ...step, n });
        const { req, factIds } = successorConfig(snap, entry, fp, n, new Date(ports.clock.nowSeconds() * 1000).toISOString());
        const named = await liveFathom(host, s).saveMany([{ ...req, ...ground }], { expectedItems: [{ vaultOwner: step.owner, item: step.vaultId, type: 'vault.config', factIds }] });
        // The config changed since it was read here, as it does when the other parent's removal comes in at the same time: done again by itself on what is there then.
        if (!named.ok && named.reason === 'refused' && named.detail === 'stale-item') { stopped ??= { status: 'waiting', cause: 'working' }; continue; }
        if (!named.ok && named.reason !== 'not-writer') { stopped ??= outcomeOf(() => saved(named)); continue; }
        saved(named);
        await ports.checkpoint?.('remove-device:configured');
      }
      await replace({ ...step, configured: true });
    }
  }
  const uncovered = await rest.late();

  // 4. The new fingerprints in the family record (spec 04 §6, 01 §3): signed here by the managing guardian, otherwise a "root" hello to them (06 §5 (c)).
  snap = liveFathom(host, s).snapshot();
  rec = snap?.records.at(-1);
  if (!snap || !rec) return { status: 'refused', detail: 'no-family-record' };
  const named = (v: RerootStep): boolean => v.fp !== null && (!p.sentFirst || v.configured);
  // A later root of another device's in the record is no reason for a version, or a message, of this one's.
  const behind = (v: RerootStep): boolean => { const e = rec!.vaults.find((x) => x.vaultId === v.vaultId); return e !== undefined && e.rootFp !== v.fp && e.rootN < v.n; };
  const pending = p.vaults.filter((v) => named(v) && behind(v));
  const wait: RemovalWait | null = family ? { kind: 'family' } : keys.length > 0 ? { kind: 'keys', names: keys } : numbers.length > 0 ? { kind: 'number', names: numbers } : null;
  // The record is saved in this person's own vault, so it waits while that vault's current root isn't here, whatever the children's have by then; the hello needs no key.
  const managing = (rec.handoverTo ?? rec.managing) === person, mine = rec.vaults.find((v) => v.pubkey === person);
  const recordWaits = pending.length > 0 && managing && (uncovered?.status === 'waiting' || mine !== undefined && !liveFathom(host, s).writesUnderRoot(mine.vaultId));
  ports.waits?.(p.device, wait);
  // The wait goes on by itself, also after a no in My Signet: that is asked again only once nothing else is left, and by a press.
  if (rest.mixed || (wait || unsent || uncovered?.status === 'waiting' || recordWaits) && unsigned?.status === 'refused') refusedMeanwhile.add(p.device); else refusedMeanwhile.delete(p.device);
  const goesOn: PendingOutcome = unsigned?.status === 'waiting' ? unsigned : NO_BATCH;
  // One that was named and isn't current is made again below, whatever the others wait for: of two with the same number the other can be the record's.
  const fell = p.vaults.some((v) => named(v) && !rootStands(snap!, v) && !onlyNoteLost(snap!, v));
  if (pending.length === 0 && !fell && (unsent || wait && JSON.stringify(p.vaults) === before)) return goesOn;
  if (pending.length > 0 && !recordWaits) {
    // A vault that waited gets its root in a version of its own.
    const kept = p.record?.wire ? verifySignedEvent(parseWire(p.record.wire))?.id : undefined;
    if (kept !== undefined && snap.records.some((r) => r.eventId === kept)) await put({ ...p, record: null });
    if (managing) {
      const steps = p.vaults;
      const signed = await signAndSaveVersion(host, ports, s, {
        get: () => p!.record,
        put: async (record) => put({ ...p!, record }),
      }, (_prev, record) => nextRecord(_prev, { vaults: record.vaults.map((e) => {
        const st = steps.find((v) => v.vaultId === e.vaultId && named(v));
        return st && e.rootN < st.n ? { ...e, rootFp: st.fp!, rootN: st.n } : e;
      }) }), DEVICE_REMOVAL_FLOW);
      await ports.checkpoint?.('remove-device:record');
      if (!liveFathom(host, s).snapshot()?.records.some((r) => r.eventId === signed.id)) return { status: 'waiting', cause: 'working' };
    } else {
      for (let i = 0; i < p.vaults.length; i++) {
        const step = p.vaults[i]!;
        if (step.hello || !pending.includes(step)) continue;
        const r = await liveFathom(host, s).storeRootHello({ vaultId: step.vaultId });
        if (!r.ok) {
          if (r.reason === 'not-writer') return { status: 'waiting', cause: 'working' };
          // Another device's root took this one's place since it was named: there is nothing to tell of this one, and step 7 decides what becomes of it.
          const now = liveFathom(host, s).snapshot(), entry = now?.records.at(-1)?.vaults.find((e) => e.vaultId === step.vaultId && e.pubkey === step.owner);
          if (now && entry && currentRootOf(now, entry) !== step.fp) continue;
          stopped ??= { status: 'refused', detail: `root-hello: ${r.reason}` }; continue;
        }
        await put({ ...p, vaults: p.vaults.map((v, j) => (j === i ? { ...v, hello: true } : v)) });
      }
    }
  }

  // 5. The record and the family epochs for the remaining devices, staged locally (spec 04 §6). Publication is the publish lane's.
  // A refusal here leaves the staging to the publish lane, which runs the same fan-out after every record change. The screen says so rather than finish as if the keys were on their way (04 §6).
  let waiting: KeysWaiting | null;
  try {
    waiting = await stageDelivery(host, s);
  } catch (e) {
    if (e instanceof Stop) throw e;
    waiting = 'catching-up';
  }
  ports.keysWaiting?.(shownKeysWaiting(waiting, true));
  // 6. A second batch, silent and best effort, so the successor notes and the record fact written after the removal's batch are confirmed now rather than at the
  // next regular batch (03 §3). A signer that does not answer leaves the template queued for the next request; the removal does not wait for it. A removal that waits comes by here at every look, so only for what was
  // written: a batch of the batch before it would be signed each time.
  try {
    const f = liveFathom(host, s), now = f.snapshot();
    if (now && waitsForBatch(now, host.device.pubkey, person)) await f.requestBatch();
  } catch (e) {
    if (e instanceof Stop) throw e;
  }
  // 7. Another device can have named a root meanwhile, and of two only one is current (06 §6): where this one's isn't, once it was named, and the one that is isn't a later one by a device that counts, the next is made.
  snap = liveFathom(host, s).snapshot();
  if (!snap) return { status: 'refused', detail: 'no-family-record' };
  const at = snap, noteLost = p.vaults.some((v) => onlyNoteLost(at, v)), lost = new Set(p.vaults.filter((v) => named(v) && !rootStands(at, v) && !onlyNoteLost(at, v)).map((v) => v.vaultId));
  if (lost.size > 0) {
    await put({ ...p, vaults: p.vaults.map((v) => (lost.has(v.vaultId) ? { ...v, fp: null, n: 0, locked: false, configured: false, hello: false } : v)) });
    host.sync?.recheck();
  }
  if (wait || unsent || noteLost || lost.size > 0 || uncovered?.status === 'waiting' || recordWaits) return goesOn;
  const left = stopped ?? uncovered ?? unsigned ?? await rest.left(snap);
  if (left) return left;
  await ks.delete(DEVICE_REMOVAL_NAME);
  return p.unsure ? { status: 'refused', detail: 'removal-unread' } : { status: 'done' };
}
