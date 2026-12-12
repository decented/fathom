import {
  deviceItemId,
  type FamilyRecord,
  HEX32,
  HEX64,
  itemKey,
  type KeyStore,
  type LedgerFact,
  newRoot,
  readRootsIndex,
  rootFingerprint,
  type SaveRequest,
  type Snapshot,
  storeRoot,
} from '../core';
import type { VaultEntry } from '../core/family/record';
import { isAudienceTier, registeredAudience } from '../core/keys/ring-metadata';
import { ask, type ChildPorts, haltFlow, liveFathom, readRecordSlot, type RecordSlot, runGuarded, saved, signAndSaveVersion, Stop, trackedFlow } from './child-profile';
import { keysWaitingFor, worseKeysWaiting, type KeysWaiting } from './keys-waiting';
import { CorruptValue, DEVICE_REMOVAL_NAME, readSealedJson, writeSealedJson } from './key-names';
import { nextRecord } from './records';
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
}

export interface DeviceRemovalProgress {
  v: 1;
  device: string;
  confirmed: boolean;
  vaults: RerootStep[];
  record: RecordSlot | null;
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

function readStep(x: unknown): RerootStep {
  if (!isObject(x) || typeof x['vaultId'] !== 'string' || !HEX32.test(x['vaultId']) || typeof x['owner'] !== 'string' || !HEX64.test(x['owner'])) throw new CorruptValue(DEVICE_REMOVAL_NAME);
  const fp = x['fp'] ?? null;
  if ((fp !== null && (typeof fp !== 'string' || !HEX64.test(fp))) || !Number.isSafeInteger(x['n']) || typeof x['configured'] !== 'boolean' || typeof x['locked'] !== 'boolean' || typeof x['hello'] !== 'boolean') {
    throw new CorruptValue(DEVICE_REMOVAL_NAME);
  }
  return { vaultId: x['vaultId'], owner: x['owner'], fp, n: x['n'] as number, configured: x['configured'], locked: x['locked'], hello: x['hello'] };
}

export async function readDeviceRemoval(ks: KeyStore): Promise<DeviceRemovalProgress | null> {
  const raw = await readSealedJson(ks, DEVICE_REMOVAL_NAME);
  if (raw === null) return null;
  if (raw['v'] !== 1 || typeof raw['device'] !== 'string' || !HEX64.test(raw['device']) || typeof raw['confirmed'] !== 'boolean' || !Array.isArray(raw['vaults'])) throw new CorruptValue(DEVICE_REMOVAL_NAME);
  return { v: 1, device: raw['device'], confirmed: raw['confirmed'], vaults: raw['vaults'].map(readStep), record: readRecordSlot(raw['record']) };
}

/** For screens that only look: unreadable progress reads as none. */
export async function peekDeviceRemoval(ks: KeyStore): Promise<DeviceRemovalProgress | null> {
  try {
    return await readDeviceRemoval(ks);
  } catch (e) {
    if (e instanceof CorruptValue) return null;
    throw e;
  }
}

const writeProgress = (ks: KeyStore, p: DeviceRemovalProgress): Promise<void> => writeSealedJson(ks, DEVICE_REMOVAL_NAME, { ...p });

/** The cut a device removal names now (spec 02 §4): the last batch of the device's valid chain, `0` when it has none. */
export function currentCut(snap: Snapshot, device: string, person: string): string {
  const chain = snap.ledger.chainFor(device, person);
  return chain.length === 0 ? '0' : `${chain.length}:${chain[chain.length - 1]!.eventId}`;
}

/** The batch position a cut names (02 §4): `0`, or the `n` of `<n>:<batch id>`. */
const cutN = (cut: string): number => (cut === '0' ? 0 : Number.parseInt(cut.split(':')[0]!, 10));

/** The accepted facts of a device's `device` item that set a removal of it (02 §4), whoever wrote them. */
function removalFacts(snap: Snapshot, person: string, device: string): LedgerFact[] {
  const ids = snap.model.items.get(itemKey(person, deviceItemId(device), 'device'))?.result.state?.factIds ?? [];
  return ids.flatMap((id) => {
    const f = snap.ledger.facts.get(id);
    return f && isObject(f.content.set) && f.content.set['removal'] !== undefined ? [f] : [];
  });
}

/**
 * Whether `device` is removed for good (02 §4, 04 §6): another device (not it) wrote or carried a removal of it, and after that a device other than it named a new
 * current root of the person's vault (a re-root, which leaves removed devices out). A device that only removed itself (a stolen device with the signer can batch a
 * self-removal with a cut far past its chain, which keeps everything it wrote) is not: the owner can still write the real cut and re-root.
 */
export function removedForGood(snap: Snapshot, person: string, device: string): boolean {
  const byOthers = removalFacts(snap, person, device).filter((f) => f.author !== device);
  if (byOthers.length === 0) return false;
  const first = byOthers.reduce((a, b) => (BigInt(a.l) <= BigInt(b.l) ? a : b));
  const own = snap.records.at(-1)?.vaults.find((v) => v.pubkey === person);
  if (!own) return false;
  const ids = snap.model.items.get(itemKey(person, own.vaultId, 'vault.config'))?.result.state?.factIds ?? [];
  return ids.some((id) => {
    const f = snap.ledger.facts.get(id);
    if (!f || f.author === device || BigInt(f.l) <= BigInt(first.l)) return false;
    const roots = isObject(f.content.set) ? f.content.set['roots'] : undefined;
    return isObject(roots) && Object.values(roots).some((r) => isObject(r) && r['current'] === true && typeof r['n'] === 'number' && r['n'] > 1);
  });
}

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
  if (removedForGood(snap, person, device)) return { ok: false, reason: 'already-removed' };
  if (!liveRemover(snap, person, host.device.pubkey)) return { ok: false, reason: 'not-bound' };
  const own = rec.vaults.find((v) => v.pubkey === person);
  if (!own || (await readRootsIndex(host.keyStore, own.vaultId)).length === 0) return { ok: false, reason: 'no-root' };
  const plan = await vaultsToReroot(host.keyStore, rec, person);
  if (plan.missing.length > 0) return { ok: false, reason: 'missing-keys', names: plan.missing };
  if ((await readOrDrop(host.keyStore)) !== null) return { ok: false, reason: 'running' };
  await writeProgress(host.keyStore, { v: 1, device, confirmed: false, vaults: [], record: null });
  return { ok: true };
}

/** Cancel before the person has confirmed; after that the removal is under way and is finished. */
export async function cancelRemoveDevice(host: Pick<SessionHost, 'keyStore' | 'fathom'>): Promise<boolean> {
  if (!host.fathom().writable) return false;
  const resume = await haltFlow(host.keyStore, DEVICE_REMOVAL_FLOW);
  try {
    const p = await readOrDrop(host.keyStore);
    if (p !== null && p.confirmed) return false;
    await host.keyStore.delete(DEVICE_REMOVAL_NAME);
    return true;
  } finally {
    resume();
  }
}

async function readOrDrop(ks: KeyStore): Promise<DeviceRemovalProgress | null> {
  try {
    return await readDeviceRemoval(ks);
  } catch (e) {
    if (!(e instanceof CorruptValue)) throw e;
    await ks.delete(DEVICE_REMOVAL_NAME);
    return null;
  }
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

const configState = (snap: Snapshot, owner: string, vaultId: string) => snap.model.items.get(itemKey(owner, vaultId, 'vault.config'))?.result.state ?? null;

/** The next root count of a vault: one more than the record's and every count its config names (a vault re-rooted twice before the record caught up still counts up). */
function nextRootN(snap: Snapshot, entry: VaultEntry): number {
  let n = entry.rootN;
  const roots = configState(snap, entry.pubkey, entry.vaultId)?.fields['roots'];
  if (isObject(roots)) for (const info of Object.values(roots)) if (isObject(info) && Number.isSafeInteger(info['n'])) n = Math.max(n, info['n'] as number);
  return n + 1;
}

const firstEpochOf = (fp: string): string => `e1-${fp.slice(0, 8)}`;

/**
 * The `vault.config` change of a re-root (spec 04 §6, 06 §6): the successor note (`roots[fp] = { created, current: true, n }`, every earlier root kept with
 * `current: false`, so old facts stay readable) and, for every tier of the vault, the new root's first epoch (04 §1: `e1-<first 8 hex of the new fingerprint>`)
 * after the epochs it already lists. Saved in the tier that holds the config (06 §4: `keepers` for a child, `private` for an adult), sealed under the epoch the
 * device writes with now, which is the old root's: the config is what moves the vault to the new root.
 * An audience tier is moved only when the config already holds it as that audience (`registeredAudience`, U10); any other audience label the record gives is
 * left as the config has it, never given an entry from the record's name (the managing guardian's to write), so a relabelled `private` tier is never sent.
 * A fixed tier with no entry gets one with the owner as its member, as before.
 */
export function successorConfig(snap: Snapshot, entry: VaultEntry, fp: string, n: number, createdIso: string): { req: SaveRequest; factIds: readonly string[] | null } {
  const state = configState(snap, entry.pubkey, entry.vaultId);
  const live = state !== null && !state.tombstoned ? state : null;
  const roots: Record<string, unknown> = {};
  const oldRoots = live?.fields['roots'];
  if (isObject(oldRoots)) for (const [k, info] of Object.entries(oldRoots)) roots[k] = isObject(info) ? { ...info, current: false } : info;
  if (!Object.hasOwn(roots, entry.rootFp)) roots[entry.rootFp] = { current: false, n: entry.rootN };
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
 * Confirm, write the removal, re-root, put the new fingerprints in the record (or tell the managing guardian), stage delivery, and ask for the batch that makes the
 * removal take effect. Safe to run again at any point. A decline ends as `refused` / `declined` and clears the progress.
 */
export function runRemoveDevice(host: SessionHost, ports: Pick<ChildPorts, 'clock' | 'rng' | 'confirm' | 'checkpoint' | 'onError'> & { keysWaiting?(why: KeysWaiting | null): void }, signal: AbortSignal): Promise<PendingOutcome> {
  return trackedFlow(host.keyStore, DEVICE_REMOVAL_FLOW, signal, (s) => runGuarded(async () => {
    const ks = host.keyStore;
    liveFathom(host, s);
    let p = await readOrDrop(ks);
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
      await ks.delete(DEVICE_REMOVAL_NAME);
      return { status: 'refused', detail: 'not-own-device' };
    }
    if (!liveRemover(snap, person, host.device.pubkey)) {
      await ks.delete(DEVICE_REMOVAL_NAME);
      return { status: 'refused', detail: 'remover-removed' };
    }

    if (!p.confirmed) {
      const plan = await vaultsToReroot(ks, rec, person);
      // The confirmation says every vault's keys change, so a vault this device could not re-root stops the removal before it is asked (never a silent skip).
      if (plan.missing.length > 0) {
        await ks.delete(DEVICE_REMOVAL_NAME);
        return { status: 'refused', detail: 'missing-keys' };
      }
      const label = snap.model.items.get(itemKey(person, deviceItemId(p.device), 'device'))?.result.state?.fields['label'];
      const named = p.device, rows = devices(snap, person, host.device.pubkey), row = rows.find((candidate) => candidate.device === named);
      const own = await readSignerConnection(ks).then((read) => { if (read.kind !== 'connected') return null; read.client.secretKey.fill(0); return read.client.pubkey; }, () => null);
      const ok = await ask(ports.confirm({ kind: 'remove-device', name: typeof label === 'string' ? label : '', device: p.device, npub: row ? signetName(rows, row, own) : null }, s), s);
      if (!ok) {
        if (s.aborted) return { status: 'waiting', cause: 'working' };
        await ks.delete(DEVICE_REMOVAL_NAME);
        return { status: 'refused', detail: 'declined' };
      }
      await put({ ...p, confirmed: true, vaults: plan.steps });
      await ports.checkpoint?.('remove-device:confirmed');
      // 02 §4: the cut is the device's last valid batch now, not when the dialog opened (a batch that came meanwhile would be cut, and the earliest cut wins).
      snap = liveFathom(host, s).snapshot();
      if (!snap) return { status: 'refused', detail: 'no-family-record' };
    }

    // 1. The removal (spec 02 §4): at the device's last valid batch, written once. A cut the device set on itself does not stop it (see `removalNeeded`).
    if (removalNeeded(snap, person, p.device, host.device.pubkey)) {
      saved(await liveFathom(host, s).saveMany([{ vaultOwner: person, tierName: 'family', content: { type: 'device', item: deviceItemId(p.device), op: 'edit', set: { removal: { cut: currentCut(snap, p.device, person), by: 'device' } } } }]));
      await ports.checkpoint?.('remove-device:removal-saved');
    }

    // 2. The batch that makes the removal take effect (spec 02 §4: Fathom asks for it at once, silently for adults). Re-rooting waits for it, so every delivery of a
    // new root already sees the device as removed (04 §6).
    const batch = await ask(liveFathom(host, s).requestBatch(), s);
    if (batch !== null && batch.state !== 'signed') return batch.state === 'rejected' ? { status: 'refused', detail: 'removal-batch-refused' } : { status: 'waiting', cause: batch.state === 'held' ? 'working' : 'signer' };
    snap = liveFathom(host, s).snapshot();
    if (!snap) return { status: 'refused', detail: 'no-family-record' };
    if (!liveRemover(snap, person, host.device.pubkey)) {
      await ks.delete(DEVICE_REMOVAL_NAME);
      return { status: 'refused', detail: 'remover-removed' };
    }
    // A removal that would unbind this device itself is void (02 §4 rule 5): it is reported, and nothing is re-rooted for a device that stays bound.
    const wanted = myRemoval(snap, person, p.device, host.device.pubkey)?.content.set?.['removal'];
    const cut = isObject(wanted) && typeof wanted['cut'] === 'string' ? wanted['cut'] : currentCut(snap, p.device, person);
    if (!(snap.ledger.devices.get(p.device)?.cuts ?? []).some((c) => cutN(c.cut) <= cutN(cut))) {
      if (p.vaults.every((v) => v.fp === null)) {
        await ks.delete(DEVICE_REMOVAL_NAME);
        return { status: 'refused', detail: 'removal-void' };
      }
      // A re-root already under way (the cut applied on an earlier run) is finished: its root is stored and may already be named.
    }

    // 3. Re-root every vault the removed device held a root of (spec 04 §6). Per vault the new root is stored, locked and delivered before the config names it.
    for (let i = 0; i < p.vaults.length; i++) {
      let step = p.vaults[i]!;
      const replace = async (next: RerootStep): Promise<void> => {
        step = next;
        await put({ ...p!, vaults: p!.vaults.map((v, j) => (j === i ? next : v)) });
      };
      snap = liveFathom(host, s).snapshot();
      rec = snap?.records.at(-1);
      const entry = rec?.vaults.find((v) => v.vaultId === step.vaultId && v.pubkey === step.owner);
      if (!snap || !rec || !entry) return { status: 'refused', detail: 'vault-gone' };
      if (step.fp === null) {
        // The root is stored before its fingerprint is kept: a crash in between leaves a root nothing names (a harmless spare), never a name with no root.
        const root = newRoot(ports.rng);
        await storeRoot(ks, step.vaultId, root);
        await ports.checkpoint?.('remove-device:root-stored');
        await replace({ ...step, fp: rootFingerprint(root), n: nextRootN(snap, entry) });
      }
      const fp = step.fp!;
      if (!step.locked) {
        // spec 04 §3, §4, §6: identity root locks to the rightful holders (the recovery fallback, also in the export) and a confirmed device root lock to each of the
        // person's other bound, live devices, the removed one left out. One commit with its own marker, so a crash here never stores them twice.
        const r = await liveFathom(host, s).storeRerootLocks({ vaultId: step.vaultId, rootFp: fp, exclude: [p.device] });
        if (!r.ok) return r.reason === 'not-writer' ? { status: 'waiting', cause: 'working' } : { status: 'refused', detail: `reroot-locks: ${r.reason}` };
        await ports.checkpoint?.('remove-device:locked');
        await replace({ ...step, locked: true });
      }
      if (!step.configured) {
        if (!configNames(snap, step.owner, step.vaultId, fp) && entry.rootFp !== fp) {
          const { req, factIds } = successorConfig(snap, entry, fp, step.n, new Date(ports.clock.nowSeconds() * 1000).toISOString());
          saved(await liveFathom(host, s).saveMany([req], { expectedItems: [{ vaultOwner: step.owner, item: step.vaultId, type: 'vault.config', factIds }] }));
          await ports.checkpoint?.('remove-device:configured');
        }
        await replace({ ...step, configured: true });
      }
    }

    // 4. The new fingerprints in the family record (spec 04 §6, 01 §3): signed here by the managing guardian, otherwise a "root" hello to them (06 §5 (c)).
    snap = liveFathom(host, s).snapshot();
    rec = snap?.records.at(-1);
    if (!snap || !rec) return { status: 'refused', detail: 'no-family-record' };
    const pending = p.vaults.filter((v) => v.fp !== null && rec!.vaults.find((e) => e.vaultId === v.vaultId)?.rootFp !== v.fp);
    if (pending.length > 0) {
      if ((rec.handoverTo ?? rec.managing) === person) {
        const steps = p.vaults;
        const signed = await signAndSaveVersion(host, ports, s, {
          get: () => p!.record,
          put: async (record) => put({ ...p!, record }),
        }, (_prev, record) => nextRecord(_prev, { vaults: record.vaults.map((e) => {
          const st = steps.find((v) => v.vaultId === e.vaultId && v.fp !== null);
          return st && e.rootN < st.n ? { ...e, rootFp: st.fp!, rootN: st.n } : e;
        }) }), DEVICE_REMOVAL_FLOW);
        await ports.checkpoint?.('remove-device:record');
        if (!liveFathom(host, s).snapshot()?.records.some((r) => r.eventId === signed.id)) return { status: 'waiting', cause: 'working' };
      } else {
        for (let i = 0; i < p.vaults.length; i++) {
          const step = p.vaults[i]!;
          if (step.hello || !pending.includes(step)) continue;
          const r = await liveFathom(host, s).storeRootHello({ vaultId: step.vaultId });
          if (!r.ok) return r.reason === 'not-writer' ? { status: 'waiting', cause: 'working' } : { status: 'refused', detail: `root-hello: ${r.reason}` };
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
    ports.keysWaiting?.(waiting);
    // 6. A second batch, silent and best effort, so the successor notes and the record fact written after the removal's batch are confirmed now rather than at the
    // next regular batch (03 §3). A signer that does not answer leaves the template queued for the next request; the removal does not wait for it.
    try {
      await liveFathom(host, s).requestBatch();
    } catch (e) {
      if (e instanceof Stop) throw e;
    }
    await ks.delete(DEVICE_REMOVAL_NAME);
    return { status: 'done' };
  }, ports, s));
}
