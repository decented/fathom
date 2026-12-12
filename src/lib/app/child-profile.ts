import {
  type Clock,
  type DeviceKey,
  deviceItemId,
  epochId,
  type FamilyRecord,
  type Fathom,
  HEX32,
  HEX64,
  type IdentitySigner,
  itemKey,
  KIND_FACT,
  type KeyStore,
  type Locks,
  MetaSealError,
  newDeviceKey,
  newId,
  parseWire,
  readRootsIndex,
  type Rng,
  rootKeyName,
  rootFingerprint,
  type SaveManyResult,
  type SaveRequest,
  type Snapshot,
  storeEpochKey,
  type Store,
  tierKey,
  toHex,
  unconfirmedCount,
  type VerifiedEvent,
  verifySignedEvent,
  wireJson,
  heldPastChain,
  epochIndexName,
  parseEpochId,
} from '../core';
import { removalNamedDevices, signerOnlyDevices } from '../core/bindings/signer-only';
import type { EpochHandoverCarried } from '../core/sync/epoch-handover';
import { loadFathom } from './fathom-loader';
import { type Confirm } from './confirm';
import { audiencePolicy, audienceSourceUnchanged } from './audience-access';
import { type DeviceDb } from './device-db';
import { abortable } from './first-run';
import { prune, publishOwn, replayTo, takeFor } from './exchange';
import { clearFlow, noteFlow, readFamilyMaking } from './family-making';
import { childProfileKeyName, childProfileProgressName, CorruptValue, readDeviceKey, readSealedJson, removeChildName, writeDeviceKey, writerLockName, writeSealedJson } from './key-names';
import { createProfile, type ProfileRow, recordRole, removeProfile, updateProfile } from './profiles';
import { acceptedRecordChain, familyFact, latestRecordEvent, nextRecord, signRecord } from './records';
import { CHILD_BUDGET_MS, type PendingOutcome, type WaitCause } from './runtime';
import type { Environment, SessionHost, SessionKeyStore, Timers } from './runtime-ports';
import { OpeningScope } from '../core/opening';

// A child's profile on this device (spec 02 §3, 15 §3 "Keys for a child's profile in mode 1" and "The child pass in detail"; M2 plan decision 6, Task 9):
// created by the managing guardian's full profile, which writes the child's `device` fact, puts the epoch keys of the child's `own` tier and of each
// guardian's `family` tier into the child profile's KeyStore (never a root, never `keepers`, 04 §4), keeps the child's profile key in its own KeyStore
// (`profile:<id>`, so a guardian can always open, reset or remove the profile) and seeds the new profile by a replay (05 §4). Every flow here is a
// resumable state machine like first run (01 §4 "Resuming, in detail"): progress is sealed in the guardian's KeyStore, written before each side effect that
// cannot be repeated, and entering a state again checks what exists. Each wait on a port goes through `abortable(…, signal)` (Task 7 hand-off).

export { type Confirm, type Confirmation } from './confirm';
export { type SessionHost } from './runtime-ports';

/** The ports the family flows need besides the session's own parts (src/lib/app is pure: the browser adapters are wired in the composition root). */
export interface ChildPorts {
  db: DeviceDb;
  locks: Locks;
  clock: Clock;
  rng: Rng;
  /** A profile's KeyStore, locked (spec 14 §3). */
  keyStoreFor(profileId: string): SessionKeyStore;
  /** Opens an existing child's KeyStore with the guardian's escrowed profile key (`ProfileKeyStore.unlockWithKey` in the browser). Never creates: a namespace that does not exist rejects as `WrongKey`. */
  openChildKeyStore(args: { child: Pick<ProfileRow, 'id'>; profileKey: Uint8Array }): Promise<SessionKeyStore>;
  /**
   * Makes a NEW child's KeyStore with the guardian's escrowed profile key as its first (`ProfileKeyStore.createWithKey` in the browser). Only in `prepareChildKeys`;
   * rejects as `WrongKey` unless the namespace is new.
   */
  createChildKeyStore(args: { child: Pick<ProfileRow, 'id'>; profileKey: Uint8Array }): Promise<SessionKeyStore>;
  /** Timers and the page's visibility, for the child session limits of spec 15 §3 (the 15 s budget; ends at once when the page is hidden). */
  timers: Timers;
  env: Pick<Environment, 'visible' | 'subscribe'>;
  /** Opens a profile's database (`fathom-<first 16 hex of the device pubkey>`, spec 05 §4). */
  openStore(devicePubkey: string): Promise<Store>;
  /** Deletes a profile's database (`deleteIdbStore` in the browser). */
  deleteStore(devicePubkey: string): Promise<void>;
  /** The confirmation port (spec 01 §2): the person is asked before a record version, a guardian link or a removal. */
  confirm: Confirm;
  /** A test seam: called after each state is written (`after-persist:<state>`), after each effect (`after-effect:<state>`) and after a signature (`after-sign:<what>`). A throw simulates a crash there. */
  checkpoint?: (point: string) => void | Promise<void>;
  /** Told once about an error the flow cannot classify, before the outcome `setup-problem` is returned (never a silent loop, spec 01 §4). */
  onError?: (error: unknown) => void;
}

// ---- control flow -----------------------------------------------------------------------------------------------------------------------

/** Control flow: end the run with this outcome. */
export class Stop extends Error {
  constructor(readonly outcome: PendingOutcome) {
    super('family work stopped');
  }
}

export const stop = (outcome: PendingOutcome): never => {
  throw new Stop(outcome);
};

const nameOf = (e: unknown): string => (e instanceof Error ? e.name : '');

/**
 * Runs a flow body and turns its ending into a `PendingOutcome` (the same classification as first run, spec 14 §3): an asleep, unreachable or timed-out
 * signer, an aborted wait or a closed session is `waiting` (nothing counted); a refusal is shown once; anything else is reported through `onError`
 * and ends in `refused` with detail `setup-problem`.
 */
export async function runGuarded(body: () => Promise<PendingOutcome>, ports: Pick<ChildPorts, 'onError'>, signal: AbortSignal): Promise<PendingOutcome> {
  try {
    return await body();
  } catch (e) {
    if (e instanceof Stop) return e.outcome;
    const name = nameOf(e);
    // Aborted first: a flow cut short, or an IndexedDB abort, waits on nothing outside. Then the signer: a timeout, or one that was unavailable (the lane's abandoned request too).
    if (signal.aborted || name === 'AbortError') return { status: 'waiting', cause: 'working' };
    if (name === 'TimeoutError' || name === 'SignerUnavailable') return { status: 'waiting', cause: 'signer' };
    if (name === 'SignerRejected') return { status: 'refused', detail: 'signer-refused' };
    if (name === 'BadSignature') return { status: 'refused', detail: 'bad-signature' };
    // Spec 15 §4: a wrapping image with bad bytes reads as a lost key.
    if (name === 'Corrupt' || name === 'KeyLost') return { status: 'refused', detail: 'corrupt-setup' };
    try {
      ports.onError?.(e);
    } catch {
      // reporting must not turn a stop into a loop
    }
    return { status: 'refused', detail: 'setup-problem' };
  }
}

/** The host's current session, never past a closed session or a read-only tab (spec 05 §4 one writer): waiting in both cases. */
export function liveFathom(host: Pick<SessionHost, 'fathom'>, signal: AbortSignal): Fathom {
  if (signal.aborted) return stop({ status: 'waiting', cause: 'working' });
  let f: Fathom;
  try {
    f = host.fathom();
  } catch {
    return stop({ status: 'waiting', cause: 'working' }); // the session closed under the flow
  }
  if (!f.writable) return stop({ status: 'waiting', cause: 'working' });
  return f;
}

/** A save that did not go through: waiting when only the writer lock is missing, otherwise a refusal with core's reason. */
export function saved(r: SaveManyResult): void {
  if (r.ok) return;
  if (r.reason === 'not-writer') return stop({ status: 'waiting', cause: 'working' });
  return stop({ status: 'refused', detail: 'detail' in r && r.detail ? `${r.reason}: ${r.detail}` : r.reason });
}

/** Waits for a port (a UI dialog, a signer), but ends the wait at once when the session closes. */
export const ask = <T>(p: Promise<T>, signal: AbortSignal): Promise<T> => abortable(p, signal);

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

// ---- flows that can be stopped ---------------------------------------------------------------------------------------------------------------

interface RunningFlow {
  abort(): void;
  done: Promise<unknown>;
}
interface FlowRegistry {
  running: Map<string, Set<RunningFlow>>;
  halting: Set<string>;
}
const registries = new WeakMap<object, FlowRegistry>();
const registryOf = (ks: object): FlowRegistry => {
  let r = registries.get(ks);
  if (r === undefined) {
    r = { running: new Map(), halting: new Set() };
    registries.set(ks, r);
  }
  return r;
};

/**
 * Runs a flow body so that `haltFlow` can stop it (M2 Task 9 review M2): the body gets its own signal, which follows `parent` (the session closing) and
 * fires when the flow is halted. While a halt is under way a new run of the same flow waits (`waiting`) instead of starting. Keyed by the session's KeyStore,
 * the one thing the runner and the operations that cancel or restart it (`withHost`) share.
 */
export function trackedFlow(ks: object, id: string, parent: AbortSignal, body: (signal: AbortSignal) => Promise<PendingOutcome>): Promise<PendingOutcome> {
  const reg = registryOf(ks);
  if (reg.halting.has(id)) return Promise.resolve({ status: 'waiting', cause: 'working' });
  const ctl = new AbortController();
  const end = (): void => ctl.abort();
  if (parent.aborted) ctl.abort();
  else parent.addEventListener('abort', end, { once: true });
  const run = body(ctl.signal);
  const entry: RunningFlow = { abort: end, done: run.then(() => undefined, () => undefined) };
  let set = reg.running.get(id);
  if (set === undefined) reg.running.set(id, (set = new Set()));
  set.add(entry);
  return run.finally(() => {
    parent.removeEventListener('abort', end);
    set.delete(entry);
  });
}

/**
 * Stops the flow `id` that this session is running, if any, and waits until it has ended and can write nothing more; new runs wait until the returned
 * function is called. A cancel or a restart of the flow's progress is made between the two, so a flow that was waiting on a signer can never write its
 * progress back, or make keys, after the progress was cleared or replaced.
 */
export async function haltFlow(ks: object, id: string): Promise<() => void> {
  const reg = registryOf(ks);
  reg.halting.add(id);
  const running = [...(reg.running.get(id) ?? [])];
  for (const r of running) r.abort();
  await Promise.all(running.map((r) => r.done));
  return () => void reg.halting.delete(id);
}

/**
 * spec 15 §3 "Making a child profile": the guardian's own app lock is set before any child key is made or escrowed. Stops the flow as `needs-guardian-lock`
 * when it is not, and marks the lock mandatory (`lockRequired`) when it is, right before the first key is made.
 */
export async function requireGuardianLock(db: DeviceDb, guardianProfileId: string): Promise<void> {
  const row = await db.profile(guardianProfileId);
  if (row === null || row.lock === 'none') return stop({ status: 'refused', detail: 'needs-guardian-lock' });
  if (!row.lockRequired) await updateProfile(db, guardianProfileId, { lockRequired: true });
}

/**
 * spec 15 §3: the guardian's lock is mandatory while a child profile is held on this device. An add that is given up made none, so the mark it set is taken off (and a profile that opens holding a mark with none behind it, as an earlier build left it, is healed the same way),
 * unless a child profile is on the device or a family flow is still under way (`giving: 'this-add'`: any but the add-a-child being given up), or the noted flows cannot be
 * read (then it stays: a lock is never lowered on a guess). Only the mark goes: the person's own PIN or passphrase, and the wrap of the profile key under it, are untouched.
 */
export async function releaseGuardianLock(db: DeviceDb, guardianProfileId: string, giving: 'this-add' | 'none' = 'none'): Promise<void> {
  if ((await db.profiles()).some((x) => x.role === 'child')) return;
  const flows = await readFamilyMaking(db, guardianProfileId);
  if (flows === null || flows.some((f) => giving === 'none' || f.kind !== 'add-child')) return;
  if ((await db.profile(guardianProfileId))?.lockRequired) await updateProfile(db, guardianProfileId, { lockRequired: false });
}

/** Whether the guardian's profile has an app lock (spec 15 §3: a child profile cannot be made without one). */
export async function guardianHasLock(db: DeviceDb, guardianProfileId: string): Promise<boolean> {
  const row = await db.profile(guardianProfileId);
  return row !== null && row.lock !== 'none';
}


// ---- the child's keys: escrow first, then the device key ----------------------------------------------------------------------------------

/**
 * Makes the child profile's KeyStore ready (spec 15 §3 "the child's profile key is also kept in the guardian's KeyStore"): the guardian picks the child's
 * profile key and escrows it under `profile:<id>` FIRST (persist before side effects), then opens the child's KeyStore with it through the port, or, when the
 * namespace is new, makes it with that key as its first (`createChildKeyStore`; the only place a child's KeyStore is made), and makes the child's device key if
 * the KeyStore has none. Idempotent: a repeat finds the escrow and the device key and returns the same public key. The secret never leaves the KeyStores; the
 * returned value is the device PUBLIC key.
 */
export async function prepareChildKeys(guardianKs: KeyStore, ports: Pick<ChildPorts, 'rng' | 'openChildKeyStore' | 'createChildKeyStore'>, profileId: string): Promise<string> {
  const name = childProfileKeyName(profileId);
  let profileKey = await guardianKs.get(name);
  if (profileKey === null) {
    profileKey = ports.rng.bytes(32);
    await guardianKs.put(name, profileKey);
  }
  try {
    let cks: SessionKeyStore;
    try {
      cks = await ports.openChildKeyStore({ child: { id: profileId }, profileKey });
    } catch (e) {
      if (nameOf(e) !== 'WrongKey') throw e;
      cks = await ports.createChildKeyStore({ child: { id: profileId }, profileKey }); // a new namespace takes the escrowed key; an existing one with another key is still `WrongKey`
    }
    try {
      let dk = await readDeviceKey(cks);
      if (dk === null) {
        dk = newDeviceKey(ports.rng);
        await writeDeviceKey(cks, dk);
      }
      const pubkey = dk.pubkey;
      dk.secretKey.fill(0);
      return pubkey;
    } finally {
      cks.lock();
    }
  } finally {
    profileKey.fill(0);
  }
}

// ---- the child session limits ---------------------------------------------------------------------------------------------------------------

/**
 * The limits of a child's session (spec 15 §3 "The child pass in detail", which the removal's child session follows too): it ends after the 15-second budget,
 * and at once when the page is hidden (or already is). `signal` also follows `parent` (the flow's own signal, aborted when the session closes). `budgetHit`
 * says the budget (not the session closing) was the reason. `release` stops the timer and the listener; call it when the session is over.
 */
export function childSessionLimits(
  ports: Pick<ChildPorts, 'timers' | 'env'>,
  parent: AbortSignal,
): { signal: AbortSignal; release(): void; budgetHit(): boolean } {
  const ctl = new AbortController();
  let hit = false;
  const end = (): void => ctl.abort();
  if (parent.aborted || !ports.env.visible()) ctl.abort();
  parent.addEventListener('abort', end, { once: true });
  const cancelBudget = ports.timers.schedule(CHILD_BUDGET_MS, () => {
    hit = true;
    ctl.abort();
  });
  const off = ports.env.subscribe((e) => {
    if (e === 'hidden') ctl.abort();
  });
  return {
    signal: ctl.signal,
    budgetHit: () => hit,
    release() {
      cancelBudget();
      off();
      parent.removeEventListener('abort', end);
    },
  };
}

// ---- a short session on a child's database ----------------------------------------------------------------------------------------------

export interface ChildSession {
  fathom: Fathom;
  store: Store;
  keyStore: SessionKeyStore;
  device: DeviceKey;
}

export type ChildSessionResult<T> = { ok: true; value: T } | { ok: false; reason: 'busy' | 'no-device-key' | 'key-lost' };

/** Owns a local child's cached KeyStore for a whole brief session, including core writer-lock handoff and cleanup. */
export const childSessionLockName = (profileId: string): string => 'fathom-child-session-' + profileId;

/**
 * Opens a child's session briefly with the escrowed key (spec 15 §3 child pass: the keys are opened, used and closed again): the child's KeyStore through
 * the port, its device key, its database, `openFathom` as the child's person with `signer` (a guardian's, for a batch; null otherwise). `busy` when another
 * brief session owns its KeyStore or another tab holds the child's writer lock (spec 05 §4). Everything is closed, locked and zeroed on every path, including a throw.
 */
export async function withChildSession<T>(
  ports: Pick<ChildPorts, 'openChildKeyStore' | 'openStore' | 'locks' | 'clock' | 'rng'>,
  row: Pick<ProfileRow, 'id' | 'person' | 'device'>,
  profileKey: Uint8Array,
  signer: IdentitySigner | null,
  fn: (c: ChildSession) => Promise<T>,
  signal?: AbortSignal,
): Promise<ChildSessionResult<T>> {
  let cks: SessionKeyStore | null = null;
  let store: Store | null = null;
  let f: Fathom | null = null;
  let dk: DeviceKey | null = null;
  let lease: Awaited<ReturnType<ChildPorts['locks']['tryHold']>> = null;
  const check = () => { if (signal?.aborted) stop({ status: 'waiting', cause: 'working' }); };
  try {
    check();
    // The core writer lease is acquired only after opening the KeyStore. Keep a
    // separate lease so a losing brief session cannot lock another session's
    // cached KeyStore while it hands the writer probe over to core.
    lease = await ports.locks.tryHold(childSessionLockName(row.id));
    check();
    if (lease === null) return { ok: false, reason: 'busy' };
    cks = await ports.openChildKeyStore({ child: { id: row.id }, profileKey });
    check();
    dk = await readDeviceKey(cks);
    check();
    if (dk === null || dk.pubkey !== row.device) return { ok: false, reason: 'no-device-key' };
    store = await ports.openStore(row.device);
    check();
    try {
      const sessionCore = await loadFathom(check);
      f = await sessionCore.openFathom({ store, keyStore: cks, locks: ports.locks, clock: ports.clock, rng: ports.rng, device: dk, person: row.person, signer });
    } catch (e) {
      // spec 15 §4: sealed family data that will not open is only mended by the re-key.
      if (e instanceof MetaSealError || nameOf(e) === 'MetaSealError') return { ok: false, reason: 'key-lost' };
      throw e;
    }
    check();
    if (!f.writable) return { ok: false, reason: 'busy' };
    return { ok: true, value: await fn({ fathom: f, store, keyStore: cks, device: dk }) };
  } finally {
    try {
      await f?.close();
    } finally {
      try {
        await store?.close();
      } finally {
        try {
          cks?.lock();
        } finally {
          dk?.secretKey.fill(0);
          lease?.release();
        }
      }
    }
  }
}

// ---- keys for the child's profile ---------------------------------------------------------------------------------------------------------

/** The root(s) this KeyStore holds for a vault, each checked against its fingerprint. The caller zeroes the bytes. */
async function heldRoots(ks: KeyStore, vaultId: string, scope: OpeningScope): Promise<{ fp: string; root: Uint8Array }[]> {
  const out: { fp: string; root: Uint8Array }[] = [];
  for (const fp of await scope.wait(() => readRootsIndex(ks, vaultId))) {
    // Register each returned root before another get can block or fail. The
    // delivery scope retains this ownership through later epoch/index writes.
    const root = await scope.acquire(() => ks.get(rootKeyName(vaultId, fp)), (value) => { value?.fill(0); });
    if (root !== null && root.length === 32 && rootFingerprint(toHex(root)) === fp) out.push({ fp, root });
    else root?.fill(0);
  }
  return out;
}

/** The epoch ids of a tier that come from the root with fingerprint `rootFp`: the vault config's list for the tier, and always the first epoch (spec 04 §1, 06 §6). */
function epochsOf(snap: Snapshot, owner: string, vaultId: string, tierId: string, rootFp: string, root: Uint8Array): string[] {
  const ids = new Set<string>([epochId(1, toHex(root))]);
  const fields = snap.model.items.get(itemKey(owner, vaultId, 'vault.config'))?.result.state?.fields;
  const tiers = isObject(fields?.['tiers']) ? (fields!['tiers'] as Record<string, unknown>) : {};
  const tier = tiers[tierId];
  const list = isObject(tier) && Array.isArray(tier['epochs']) ? (tier['epochs'] as unknown[]) : [];
  for (const e of list) if (isObject(e) && typeof e['id'] === 'string' && e['root_fp'] === rootFp) ids.add(e['id']);
  return [...ids];
}

/** The tiers a child profile is given (spec 15 §3, 04 §5): the child's `own` tier, each guardian's `family` tier, and `audienceOwner`'s audience tiers whose
 * accepted private config lists the child. */
function wantedTiers(snap: Snapshot, record: FamilyRecord, child: string, audienceOwner: string | undefined): { owner: string; tier: string }[] {
  const wanted: { owner: string; tier: string }[] = [{ owner: child, tier: 'own' }, ...record.guardians.map((g) => ({ owner: g.pubkey, tier: 'family' }))];
  // A selected audience is authenticated by the owner's accepted private config,
  // not an event's participants, a free tier name or an unsigned UI member list.
  for (const entry of record.vaults) for (const [name, tierId] of Object.entries(entry.tiers)) {
    const policy = audiencePolicy(snap, tierId);
    if (policy && policy.owner === audienceOwner && policy.members.includes(child)) wanted.push({ owner: entry.pubkey, tier: name });
  }
  return wanted;
}

/**
 * Puts into the child's KeyStore the epoch keys of every tier the child reads in mode 1 (spec 15 §3, 04 §5): the child's own `own` tier and each
 * guardian's `family` tier whose root this device holds. Never a root, never the `keepers` tier (04 §4). Every epoch the vault config lists for the
 * tier (past ones too, so what was written before can be read), derived from the held root. Returns the tier ids given.
 * The derivation alone: it neither withholds from a device a removal names nor records what it gives. No production path calls it; every give to a child
 * profile hosted on this device goes through `giveHostedEpochKeys` (ruling F8), which does both.
 */
export async function giveEpochKeys(guardianKs: KeyStore, childKs: KeyStore, snap: Snapshot, record: FamilyRecord, child: string, audienceOwner?: string, requireChildRoot = true, signal?: AbortSignal, sourceCurrent?: () => boolean): Promise<string[]> {
  const scope = new OpeningScope(signal);
  const check = () => {
    if (signal?.aborted) stop({ status: 'waiting', cause: 'working' });
    scope.check();
    if (sourceCurrent && !sourceCurrent()) throw Object.assign(new Error('audience source changed'), { name: 'AbortError' });
  };
  // These helpers can outlive logical cancellation. Guard every dispatch and
  // keep provider write inputs intact until their actual operations settle.
  const checked = (store: KeyStore): KeyStore => ({
    get: (name) => scope.acquire(() => { const get = store.get; check(); return get.call(store, name); }, (value) => { value?.fill(0); }),
    async put(name, value) {
      try { const put = store.put; check(); await put.call(store, name, value); }
      finally { value.fill(0); }
    },
    delete: (name) => scope.wait(() => { check(); return store.delete(name); }),
  });
  guardianKs = checked(guardianKs);
  childKs = checked(childKs);
  try {
  check();
  if (snap.records.at(-1)?.eventId !== record.eventId || !record.children.some((c) => c.pubkey === child)) throw new Error('child keys: stale record or unknown child');
  const given: string[] = [];
  for (const { owner, tier } of wantedTiers(snap, record, child, audienceOwner)) {
    check();
    const entry = record.vaults.find((v) => v.pubkey === owner && Object.hasOwn(v.tiers, tier));
    if (!entry) continue;
    const tierId = entry.tiers[tier]!;
    const roots = await heldRoots(guardianKs, entry.vaultId, scope);
    try {
      check();
      // Another guardian's `family` tier needs their root, which this device does not hold in mode 1: their devices deliver it (04 §5, M4).
      if (requireChildRoot && roots.length === 0 && owner === child) throw new Error('child profile: the guardian holds no root for the child\'s vault');
      for (const { fp, root } of roots) {
        for (const ep of epochsOf(snap, owner, entry.vaultId, tierId, fp, root)) {
          const key = tierKey(toHex(root), ep, tierId);
          const release = scope.defer(() => { key.fill(0); });
          try {
            check();
            await scope.wait(() => storeEpochKey(childKs, tierId, ep, key));
            check();
          } finally {
            key.fill(0);
            release();
          }
        }
      }
      if (roots.length > 0) given.push(tierId);
    } finally {
      for (const r of roots) r.root.fill(0);
    }
  }
  return given;
  } catch (error) {
    if (signal?.aborted) stop({ status: 'waiting', cause: 'working' });
    throw error;
  } finally {
    scope.cancel();
  }
}

// ---- a guarded give to a child profile hosted on this device (ruling F8) ---------------------------------------------------------------------------------

/** What `giveHostedEpochKeys` did. `given`: the tiers given (`withheldTiers` were left out by G1b). `withheld`: nothing given, the profile's device is named by
 * a removal or signer-only (G1). `skipped`: nothing more given in this pass, and the next tries again: the records were not committed (`closed`, `moved`,
 * `failed`), or a re-check before a put found the device or the tier withheld (`stopped`). */
export type HostedGive =
  | { kind: 'given'; given: string[]; withheldTiers: string[] }
  | { kind: 'withheld'; withheldTiers: string[] }
  | { kind: 'skipped'; reason: 'closed' | 'moved' | 'failed' | 'stopped' };

/** The hosted profile's device key D, and the guardian's session: its current snapshot (the re-check before each put) and its record commit. */
export interface HostedGiveTarget {
  device: string;
  guardian: Pick<Fathom, 'snapshot' | 'recordEpochHandover'>;
}

/** At most this many epoch ids in one hand-over record (`EPOCH_HANDOVER_MAX_EPOCHS`, sync/epoch-handover.ts). */
const HANDOVER_CHUNK = 256;
const CANONICAL_EPOCH = /^e[1-9][0-9]{0,8}-[0-9a-f]{8}$/;
/** The hand-over records' order (sync/epoch-handover.ts `epochOrder`): by `n`, then by id. */
const epochOrder = (a: string, b: string): number => parseEpochId(a)!.n - parseEpochId(b)!.n || (a < b ? -1 : a > b ? 1 : 0);
/** An epoch id a hand-over record can hold: canonical (`e<n>-<fp8>`). */
const recordable = (id: string): boolean => CANONICAL_EPOCH.test(id) && parseEpochId(id) !== null;

/** G1 (read27 change 1): the device is named by a pending or in-effect removal, or is signer-only (a mirror of the fan-out; a child's device never is). */
const deviceWithheld = (snap: Snapshot, device: string): boolean => removalNamedDevices(snap.ledger).has(device) || signerOnlyDevices(snap.ledger).has(device);

/** G1b (read27 change 2): any epoch of the tier in the accepted `vault.config` lists the device in `removed`, by the predicate of `answered()` in
 * `tier-rotation.ts` and of the fan-out's `metadata.removed`. No ordering by epoch: numbers restart at a re-root. */
function tierListsDevice(snap: Snapshot, owner: string, vaultId: string, tierId: string, device: string): boolean {
  const state = snap.model.items.get(itemKey(owner, vaultId, 'vault.config'))?.result.state;
  const tier = state && !state.tombstoned && isObject(state.fields['tiers']) ? (state.fields['tiers'] as Record<string, unknown>)[tierId] : undefined;
  return isObject(tier) && Array.isArray(tier['epochs'])
    && (tier['epochs'] as unknown[]).some((e) => isObject(e) && Array.isArray(e['removed']) && (e['removed'] as unknown[]).includes(device));
}

/** The epoch ids a key store's `epochs:<tierId>` index lists (ids only, never key bytes). A malformed index throws, as installing into it would. */
async function heldEpochIndex(ks: KeyStore, tierId: string): Promise<string[]> {
  const raw = await ks.get(epochIndexName(tierId));
  if (raw === null) return [];
  try {
    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); } catch { throw new Error('child keys: the epoch index is malformed'); }
    if (!Array.isArray(parsed) || !parsed.every((id): id is string => typeof id === 'string' && parseEpochId(id) !== null)) throw new Error('child keys: the epoch index is malformed');
    return [...new Set(parsed)];
  } finally { raw.fill(0); }
}

/**
 * Gives a child profile hosted on this device (device key D) its epoch keys, as `giveEpochKeys` derives them, under ruling F8 (f8-ruling.md section 6,
 * read27-f8-ruling.md changes 1 to 5; 04 §6):
 *  - G1: nothing is given if `built` (the guardian snapshot the caller decided from) names D in a pending or in-effect removal, or marks it signer-only;
 *  - G1b: no epoch of a tier is given if any epoch of that tier in the accepted config lists D in `removed`;
 *  - G2: before anything is written, the guardian's session commits hand-over records naming, per tier given from a root this device holds, the epoch ids D's
 *    key store holds after this pass: those its index already lists (kept only where the config lists them from a held root) and those given now (never one
 *    withheld). In epoch order, in chunks of at most 256, so an unchanged holding gives unchanged names and commits nothing. For a D already named the records
 *    come from the index alone;
 *  - the give follows outside the guardian's lock, and only after `committed` or `unchanged`. Before each put into D's key store, G1 and G1b are evaluated again
 *    against the guardian's current snapshot, besides `sourceCurrent`, and the give stops if either fails.
 * A withheld give is a result, never a throw. Records are committed even for a withheld D (from its index), so a profile given keys before its removal, or
 * before this change, is recorded on its first pass.
 */
export async function giveHostedEpochKeys(
  guardianKs: KeyStore, childKs: KeyStore, built: Snapshot, record: FamilyRecord, child: string, target: HostedGiveTarget,
  opts: { audienceOwner?: string; requireChildRoot: boolean; signal?: AbortSignal; sourceCurrent?: () => boolean },
): Promise<HostedGive> {
  const { signal, sourceCurrent } = opts;
  const scope = new OpeningScope(signal);
  /** The tier being given: before each put, D and that tier must still be givable on the guardian's current snapshot. */
  let giving: { owner: string; vaultId: string; tierId: string } | null = null;
  class Withdrawn extends Error {}
  const givable = (owner: string, vaultId: string, tierId: string): boolean => {
    const now = target.guardian.snapshot();
    return now !== null && !deviceWithheld(now, target.device) && !tierListsDevice(now, owner, vaultId, tierId, target.device);
  };
  const check = () => {
    if (signal?.aborted) stop({ status: 'waiting', cause: 'working' });
    scope.check();
    if (sourceCurrent && !sourceCurrent()) throw Object.assign(new Error('audience source changed'), { name: 'AbortError' });
  };
  const roots: Uint8Array[] = [];
  const release = scope.defer(() => { for (const r of roots) r.fill(0); });
  const guardian: KeyStore = {
    get: (name) => scope.acquire(() => { const get = guardianKs.get; check(); return get.call(guardianKs, name); }, (value) => { value?.fill(0); }),
    // Never written here: only roots are read from the guardian's KeyStore.
    put: (name, value) => scope.wait(() => { check(); return guardianKs.put(name, value); }),
    delete: (name) => scope.wait(() => { check(); return guardianKs.delete(name); }),
  };
  const childKeys: KeyStore = {
    get: (name) => scope.acquire(() => { const get = childKs.get; check(); return get.call(childKs, name); }, (value) => { value?.fill(0); }),
    async put(name, value) {
      try {
        const put = childKs.put;
        check();
        if (giving !== null && !givable(giving.owner, giving.vaultId, giving.tierId)) throw new Withdrawn();
        await put.call(childKs, name, value);
      } finally { value.fill(0); }
    },
    delete: (name) => scope.wait(() => { check(); return childKs.delete(name); }),
  };
  try {
    check();
    if (built.records.at(-1)?.eventId !== record.eventId || !record.children.some((c) => c.pubkey === child)) throw new Error('child keys: stale record or unknown child');
    const named = deviceWithheld(built, target.device);
    type Plan = { owner: string; vaultId: string; tierId: string; give: { epoch: string; root: Uint8Array }[]; hold: string[]; withheld: boolean };
    const plans: Plan[] = [];
    for (const { owner, tier } of wantedTiers(built, record, child, opts.audienceOwner)) {
      check();
      const entry = record.vaults.find((v) => v.pubkey === owner && Object.hasOwn(v.tiers, tier));
      if (!entry) continue;
      const tierId = entry.tiers[tier]!;
      const held = await heldRoots(guardian, entry.vaultId, scope);
      for (const r of held) roots.push(r.root);
      check();
      // Another guardian's `family` tier needs their root, which this device does not hold in mode 1: their devices deliver it (04 §5, M4).
      if (opts.requireChildRoot && held.length === 0 && owner === child) throw new Error('child profile: the guardian holds no root for the child\'s vault');
      if (held.length === 0) continue;
      // Every epoch the config lists from a held root (and each root's first), as `giveEpochKeys` gives them; an id a record cannot hold is never given.
      const listed: { epoch: string; root: Uint8Array }[] = [];
      for (const { fp, root } of held) for (const epoch of epochsOf(built, owner, entry.vaultId, tierId, fp, root)) if (recordable(epoch)) listed.push({ epoch, root });
      const withheld = tierListsDevice(built, owner, entry.vaultId, tierId, target.device);
      const give = named || withheld ? [] : listed;
      const ids = new Set(listed.map((l) => l.epoch));
      const index = await scope.wait(() => heldEpochIndex(childKeys, tierId));
      check();
      const hold = [...new Set([...index.filter((epoch) => ids.has(epoch)), ...give.map((g) => g.epoch)])].sort(epochOrder);
      plans.push({ owner, vaultId: entry.vaultId, tierId, give, hold, withheld });
    }
    const carried: EpochHandoverCarried[] = [];
    for (const plan of plans) for (let i = 0; i < plan.hold.length; i += HANDOVER_CHUNK) carried.push({ tierId: plan.tierId, epochs: plan.hold.slice(i, i + HANDOVER_CHUNK) });
    if (carried.length > 0) {
      const recorded = await scope.wait(() => target.guardian.recordEpochHandover(built, target.device, carried));
      check();
      if (recorded !== 'committed' && recorded !== 'unchanged') return { kind: 'skipped', reason: recorded };
    }
    const withheldTiers = plans.filter((plan) => named || plan.withheld).map((plan) => plan.tierId);
    if (named) return { kind: 'withheld', withheldTiers };
    const given: string[] = [];
    for (const plan of plans) {
      if (plan.withheld) continue;
      for (const { epoch, root } of plan.give) {
        // G1 and G1b are evaluated again against the guardian's current snapshot before each put (the key's and the index's), in `childKeys.put`.
        giving = plan;
        const key = tierKey(toHex(root), epoch, plan.tierId);
        const releaseKey = scope.defer(() => { key.fill(0); });
        try {
          check();
          await scope.wait(() => storeEpochKey(childKeys, plan.tierId, epoch, key));
          check();
        } finally {
          key.fill(0);
          releaseKey();
        }
      }
      giving = null;
      given.push(plan.tierId);
    }
    return { kind: 'given', given, withheldTiers };
  } catch (error) {
    if (signal?.aborted) stop({ status: 'waiting', cause: 'working' });
    if (error instanceof Withdrawn) return { kind: 'skipped', reason: 'stopped' };
    throw error;
  } finally {
    for (const r of roots) r.fill(0);
    release();
    scope.cancel();
  }
}

/** Refresh current local child profiles after an owner audience grant. No caller-supplied member claims. */
export async function refreshLocalChildAudienceKeys(
  host: SessionHost,
  ports: Pick<ChildPorts, 'db' | 'locks' | 'clock' | 'rng' | 'openChildKeyStore' | 'openStore' | 'timers' | 'env'>,
  signal: AbortSignal,
): Promise<{ updated: string[]; unavailable: string[]; withheld: string[] }> {
  const f = liveFathom(host, signal);
  const snap = f.snapshot();
  const rec = snap?.records.at(-1);
  const updated: string[] = [];
  const unavailable: string[] = [];
  /** Ruling F8 (read27 change 1): a profile whose device a removal names (G1), or that is withheld a tier the readiness check would check (G1b). */
  const withheld: string[] = [];
  if (!snap || !rec || !rec.guardians.some((g) => g.pubkey === host.profile.person)) return { updated, unavailable, withheld };
  const chain = await acceptedRecordChain(host.store, host.keyStore, snap);
  liveFathom(host, signal);
  if (chain.length !== snap.records.length) throw new Error('audience grant: missing signed record chain');
  for (const row of await ports.db.profiles()) {
    liveFathom(host, signal);
    if (row.role !== 'child' || (row.familyId !== null && row.familyId !== rec.familyId) || !rec.children.some((child) => child.pubkey === row.person)) continue;
    const profileKey = await host.keyStore.get(childProfileKeyName(row.id));
    if (!profileKey) { liveFathom(host, signal); unavailable.push(row.id); continue; }
    const limits = childSessionLimits(ports, signal);
    const check = () => {
      const current = liveFathom(host, limits.signal).snapshot();
      if (!audienceSourceUnchanged(snap, current, host.profile.person)) stop({ status: 'waiting', cause: 'working' });
    };
    try {
      check();
      const result = await withChildSession(ports, row, profileKey, null, async (child): Promise<boolean | 'withheld'> => {
        check();
        const current = child.fathom.snapshot();
        if (current && (current.records.at(-1)?.familyId !== rec.familyId || !snap.records.some((record) => record.eventId === current.records.at(-1)?.eventId))) return false;
        // Ruling F8: withheld from a profile whose device a removal names, and recorded before it is written. A skipped give (the records not committed, or
        // a re-check before a put stopped it) leaves the profile unavailable for this pass, as a give that failed does.
        const gave = await giveHostedEpochKeys(host.keyStore, child.keyStore, snap, rec, row.person, { device: row.device, guardian: f }, {
          audienceOwner: host.profile.person, requireChildRoot: false, signal: limits.signal,
          sourceCurrent: () => audienceSourceUnchanged(snap, liveFathom(host, limits.signal).snapshot(), host.profile.person),
        });
        if (gave.kind === 'skipped') return false;
        check();
        await child.fathom.setFamily({ anchor: snap.records[0]!.author, familyId: rec.familyId, records: chain });
        check();
        await child.fathom.refreshKeys();
        check();
        const whole = gave.kind === 'withheld'; let held = whole;
        const skip = new Set(gave.withheldTiers);
        for (const entry of rec.vaults.filter((vault) => vault.pubkey === host.profile.person)) for (const tierId of Object.values(entry.tiers)) {
          const policy = audiencePolicy(snap, tierId);
          if (!policy?.members.includes(row.person)) continue;
          // A tier withheld from this profile is not waited for: it never comes (G1b lasts after a removal turns void, 04 §6).
          if (whole || skip.has(tierId)) { held = true; continue; }
          const required = policy.epochs.length > 0 ? policy.epochs.map((epoch) => epoch.id) : [`e1-${entry.rootFp.slice(0, 8)}`];
          if (required.some((epoch) => !child.fathom.canReadEpoch(tierId, epoch))) return false;
        }
        const replay = await replayTo(ports.db, { target: row, source: host.profile, sourceFathom: f, sourceStore: host.store, targetAccess: child.fathom, force: true, signal: limits.signal });
        check();
        if (!replay.ok) return false;
        await takeFor(ports.db, row, child.fathom, limits.signal);
        check();
        return held ? 'withheld' : true;
      }, limits.signal);
      check();
      (result.ok && result.value === 'withheld' ? withheld : result.ok && result.value ? updated : unavailable).push(row.id);
    } finally { limits.release(); profileKey.fill(0); }
  }
  return { updated, unavailable, withheld };
}

// ---- the child's device fact ------------------------------------------------------------------------------------------------------------------

/** The `device` fact that binds a child's device in mode 1 (spec 02 §2, §3 "the guardian's full profile writes children's device facts directly", 06 §4): in the child's `own` tier. */
export function childDeviceFact(child: string, device: string, label: string, platform: string): SaveRequest {
  return { vaultOwner: child, tierName: 'own', content: { type: 'device', item: deviceItemId(device), op: 'create', set: { device, label, platform } } };
}

export const hasDeviceFact = (snap: Snapshot | null, child: string, device: string): boolean => snap?.model.items.has(itemKey(child, deviceItemId(device), 'device')) === true;

// ---- a record version: template, signature, fact -------------------------------------------------------------------------------------------

/** A record version asked for once (spec 01 §4: a repeated request is the same event) and its signature, kept in a flow's sealed progress. */
export interface RecordSlot {
  createdAt: number;
  content: string;
  version: number;
  /** The signed event as the signer returned it, once it did. */
  wire: string | null;
}

/**
 * Signs the next record version and saves its `family` fact (spec 01 §3, 06 §4): asks `build` for the content from the signed record being changed, keeps the
 * template in the slot before the signer is asked (a late or repeated request is the same event), keeps the signature before saving, and saves only if the
 * accepted chain does not hold the event yet. A slot whose version the chain has passed without holding its event is stale (the record moved on) and is
 * built again. Returns the event. The caller has confirmed the change (spec 01 §2).
 */
export async function signAndSaveVersion(
  host: SessionHost,
  ports: Pick<ChildPorts, 'clock' | 'checkpoint'>,
  signal: AbortSignal,
  slot: { get(): RecordSlot | null; put(s: RecordSlot): Promise<void> },
  build: (prev: VerifiedEvent, record: FamilyRecord) => string,
  label: string,
  expectedRecord?: string,
): Promise<VerifiedEvent> {
  const f = liveFathom(host, signal);
  const snap = f.snapshot();
  const prev = snap ? latestRecordEvent(snap) : null;
  const record = snap?.records.at(-1);
  if (!snap || !prev || !record) return stop({ status: 'refused', detail: 'no-family-record' });
  // spec 01 §3 (M2 final review L1): while a handover is pending only the guardian it is handed to may sign the next version (core refuses any other), so a version signed here would be saved and never accepted.
  if ((record.handoverTo ?? record.managing) !== host.profile.person) return stop({ status: 'refused', detail: 'not-managing-guardian' });
  let s = slot.get();
  // The chain already holds this slot's signed event: only the bookkeeping is left.
  if (s?.wire) {
    const done = verifySignedEvent(parseWire(s.wire));
    if (done && snap.records.some((r) => r.eventId === done.id)) return done;
  }
  if (s !== null && s.version !== record.version + 1) s = null; // the record moved on: this version is stale
  if (s === null) {
    s = { createdAt: ports.clock.nowSeconds(), content: build(prev, record), version: record.version + 1, wire: null };
    await slot.put(s);
    await ports.checkpoint?.(`after-persist:${label}-template`);
  }
  let ev: VerifiedEvent;
  if (s.wire) {
    const kept = verifySignedEvent(parseWire(s.wire));
    if (!kept) throw Object.assign(new Error('the kept signed record does not verify'), { name: 'Corrupt' });
    ev = kept;
  } else {
    ev = await ask(signRecord(host.signer, s.content, s.createdAt), signal);
    await ports.checkpoint?.(`after-sign:${label}`);
    s = { ...s, wire: wireJson(ev) };
    await slot.put(s);
  }
  const result = await liveFathom(host, signal).saveMany([familyFact(ev)], expectedRecord === undefined ? undefined : { expectedRecord });
  if (!result.ok && result.reason === 'refused' && result.detail === 'stale-family-record') return stop({ status: 'waiting', cause: 'working' });
  saved(result);
  return ev;
}

// ---- creating a child profile ---------------------------------------------------------------------------------------------------------------

/**
 * `begun`: nothing is done yet. `keyed`: the child's profile key is escrowed and its device key exists. `listed`: the accepted record lists the device.
 * `deviceFact`: the child's `device` fact is saved and published. `rowed`: the registry row exists. `done` is never stored (the progress is cleared).
 */
export type ChildProfileState = 'begun' | 'keyed' | 'listed' | 'deviceFact' | 'rowed';
const CP_STATES: readonly string[] = ['begun', 'keyed', 'listed', 'deviceFact', 'rowed'];
const cpAt = (s: ChildProfileState): number => CP_STATES.indexOf(s);

/** The sealed progress of creating a child profile (guardian's KeyStore, `childprofile:<id>`). */
export interface ChildProfileProgress {
  v: 1;
  state: ChildProfileState;
  profileId: string;
  /** The child's identity key (the person). */
  child: string;
  /** The device `label` and `platform` of the child's `device` fact (spec 06 §4: up to 64 and 32 characters). */
  label: string;
  platform: string;
  /** The child's device public key, from `keyed`. */
  device: string | null;
  /** A change of the record that lists the device was confirmed. */
  confirmed: boolean;
  record: RecordSlot | null;
}

export function readRecordSlot(x: unknown): RecordSlot | null {
  if (x === null || x === undefined) return null;
  if (!isObject(x) || !Number.isSafeInteger(x['createdAt']) || typeof x['content'] !== 'string' || !Number.isSafeInteger(x['version']) || !(x['wire'] === null || typeof x['wire'] === 'string')) {
    throw new CorruptValue('record slot');
  }
  return { createdAt: x['createdAt'] as number, content: x['content'], version: x['version'] as number, wire: x['wire'] as string | null };
}

export async function readChildProfileProgress(ks: KeyStore, profileId: string): Promise<ChildProfileProgress | null> {
  const name = childProfileProgressName(profileId);
  const o = await readSealedJson(ks, name);
  if (o === null) return null;
  if (o['v'] !== 1 || typeof o['state'] !== 'string' || !CP_STATES.includes(o['state']) || o['profileId'] !== profileId) throw new CorruptValue(name);
  if (typeof o['child'] !== 'string' || !HEX64.test(o['child']) || typeof o['label'] !== 'string' || typeof o['platform'] !== 'string') throw new CorruptValue(name);
  if (!(o['device'] === null || (typeof o['device'] === 'string' && HEX64.test(o['device']))) || typeof o['confirmed'] !== 'boolean') throw new CorruptValue(name);
  return {
    v: 1,
    state: o['state'] as ChildProfileState,
    profileId,
    child: o['child'],
    label: o['label'],
    platform: o['platform'],
    device: o['device'],
    confirmed: o['confirmed'],
    record: readRecordSlot(o['record']),
  };
}

export const writeChildProfileProgress = (ks: KeyStore, p: ChildProfileProgress): Promise<void> => writeSealedJson(ks, childProfileProgressName(p.profileId), { ...p });

export type BeginChildProfileResult =
  | { ok: true; profileId: string }
  | { ok: false; reason: 'no-family' | 'not-managing-guardian' | 'not-a-child' | 'no-vault' | 'already-on-device' | 'invalid' | 'running' | 'needs-guardian-lock' };

/**
 * Starts making a child profile for a child who is already in the family (spec 15 §2 "Add a child to this device"): checks that the managing guardian's
 * session can (the family record names the child and its vault, no profile for the child is on this device yet) and saves the progress. Then register
 * `runChildProfile` with `session.addHostPending`. The child's device is listed by a new record version the guardian confirms (spec 01 §2).
 */
export async function beginChildProfile(
  host: Pick<SessionHost, 'profile' | 'fathom' | 'keyStore'>,
  ports: Pick<ChildPorts, 'db' | 'rng'>,
  args: { child: string; label: string; platform: string; /** A profile id chosen before (a removal that sets the profile up again keeps it, so a repeat makes no second one). */ profileId?: string; /** The caller runs `runChildProfile` itself (a removal that sets the profile up again): the screens must not register it a second time. */ inline?: boolean },
): Promise<BeginChildProfileResult> {
  const snap = host.fathom().snapshot();
  const rec = snap?.records.at(-1);
  if (!rec) return { ok: false, reason: 'no-family' };
  if (args.label.length < 1 || args.label.length > 64 || args.platform.length < 1 || args.platform.length > 32) return { ok: false, reason: 'invalid' };
  if (rec.managing !== host.profile.person) return { ok: false, reason: 'not-managing-guardian' };
  if (!rec.children.some((c) => c.pubkey === args.child)) return { ok: false, reason: 'not-a-child' };
  if (!rec.vaults.some((v) => v.pubkey === args.child && Object.hasOwn(v.tiers, 'own'))) return { ok: false, reason: 'no-vault' };
  if ((await ports.db.profiles()).some((p) => p.person === args.child)) return { ok: false, reason: 'already-on-device' };
  // spec 15 §3 "Making a child profile": the guardian's app lock comes first; nothing is saved, and no key made, until it is set. The UI asks for one and begins again.
  if (!(await guardianHasLock(ports.db, host.profile.id))) return { ok: false, reason: 'needs-guardian-lock' };
  const profileId = args.profileId ?? newId(ports.rng);
  // spec 15 §3 "Family flows under way": the plain setting first, then the sealed progress.
  await noteFlow(ports.db, host.profile.id, { kind: 'child-profile', step: 'begun', vault: null, child: args.child, profile: profileId, device: null, alone: args.inline !== true });
  await writeChildProfileProgress(host.keyStore, { v: 1, state: 'begun', profileId, child: args.child, label: args.label, platform: args.platform, device: null, confirmed: false, record: null });
  return { ok: true, profileId };
}

/**
 * Runs the creation of a child profile from its saved progress (spec 02 §3, 15 §3), or until it must wait; `signal` aborts when the session closes. In order:
 * the escrow and the child's device key; a record version that lists the device (confirmed first, spec 01 §2); the child's `device` fact in the child's `own`
 * tier, published to the exchange together with the carrier `family` fact BEFORE any profile is handed the record (Task 6 ruling); the registry row; then in a
 * short session on the child's database the epoch keys, the trust anchor (the managing guardian) and the record, a replay from the guardian's profile (05 §4) and
 * the child's first take. The guardian's own lock comes first (15 §3): before any key is made it must be set (`needs-guardian-lock` otherwise) and is then marked mandatory. A repeat after a crash at any point makes no second profile.
 */
export function runChildProfile(host: SessionHost, ports: ChildPorts, profileId: string, signal: AbortSignal): Promise<PendingOutcome> {
  return runGuarded(() => driveChildProfile(host, ports, profileId, signal), ports, signal);
}

async function driveChildProfile(host: SessionHost, ports: ChildPorts, profileId: string, signal: AbortSignal): Promise<PendingOutcome> {
  const { db, rng } = ports;
  const ks = host.keyStore;
  const first = await readChildProfileProgress(ks, profileId);
  if (first === null) {
    await clearFlow(db, host.profile.id, { kind: 'child-profile', profile: profileId }); // finished: a crash between the progress and the setting left it behind
    return { status: 'done' };
  }
  let p: ChildProfileProgress = first;
  /** Writes the progress, with the state that comes next, BEFORE its effect (spec 01 §4). */
  const enter = async (patch: Partial<ChildProfileProgress>): Promise<void> => {
    if (signal.aborted) return stop({ status: 'waiting', cause: 'working' });
    p = { ...p, ...patch };
    await noteFlow(db, host.profile.id, { kind: 'child-profile', step: p.state, vault: null, child: p.child, profile: p.profileId, device: p.device });
    await writeChildProfileProgress(ks, p);
    await ports.checkpoint?.(`after-persist:child-profile:${p.state}`);
  };
  const slot = {
    get: (): RecordSlot | null => p.record,
    async put(s: RecordSlot): Promise<void> {
      p = { ...p, record: s };
      await writeChildProfileProgress(ks, p);
    },
  };
  const effect = (name: string): Promise<void> | void => ports.checkpoint?.(`after-effect:child-profile:${name}`);

  if (cpAt(p.state) < cpAt('keyed')) {
    // spec 15 §3 "Making a child profile": the guardian's lock first, before any child key is made or escrowed.
    await requireGuardianLock(db, host.profile.id);
    // spec 15 §3: escrow first, then the child's KeyStore and device key; the public key is kept so the record can list it.
    const device = await prepareChildKeys(ks, ports, profileId);
    await effect('keyed');
    await enter({ state: 'keyed', device });
  }

  if (cpAt(p.state) < cpAt('listed')) {
    const f = liveFathom(host, signal);
    const rec = f.snapshot()?.records.at(-1);
    if (!rec) return stop({ status: 'refused', detail: 'no-family-record' });
    const device = p.device!;
    if (!(rec.devices[p.child] ?? []).includes(device)) {
      // spec 01 §2: a record version after first run is confirmed in Fathom first, naming the change.
      if (!p.confirmed) {
        const name = rec.children.find((c) => c.pubkey === p.child)?.name ?? '';
        if (!(await ask(ports.confirm({ kind: 'child-device', name, person: p.child }, signal), signal))) {
          if (signal.aborted) return stop({ status: 'waiting', cause: 'working' }); // a dialog dismissed because the session closed is not the person declining
          await ks.delete(childProfileProgressName(profileId));
          await clearFlow(db, host.profile.id, { kind: 'child-profile', profile: profileId });
          return stop({ status: 'refused', detail: 'declined' });
        }
        await enter({ confirmed: true });
      }
      await signAndSaveVersion(host, ports, signal, slot, (prev, record) => nextRecord(prev, { devices: { ...record.devices, [p.child]: [...(record.devices[p.child] ?? []), device] } }), 'child-device');
    }
    await effect('listed');
    await enter({ state: 'listed', record: null });
  }

  if (cpAt(p.state) < cpAt('deviceFact')) {
    const f = liveFathom(host, signal);
    if (!hasDeviceFact(f.snapshot(), p.child, p.device!)) saved(await f.saveMany([childDeviceFact(p.child, p.device!, p.label, p.platform)]));
    // Task 6 ruling: the carrier `family` fact (and the device fact) reach the exchange before any profile is handed the record directly.
    await publishOwn(db, host.profile, f, host.store);
    await effect('deviceFact');
    await enter({ state: 'deviceFact' });
  }

  if (cpAt(p.state) < cpAt('rowed')) {
    const f = liveFathom(host, signal);
    const rec = f.snapshot()?.records.at(-1);
    const member = rec?.children.find((c) => c.pubkey === p.child);
    if (!rec || !member) return stop({ status: 'refused', detail: 'not-a-child' });
    if ((await db.profile(profileId)) === null) {
      // spec 05 §4: the registry keeps the family id and the trust anchor's public key (the managing guardian) for the picker and a re-key.
      await createProfile(db, { rng, clock: ports.clock }, { id: profileId, person: p.child, device: p.device!, role: 'child', name: member.name, colour: member.colour, lock: 'none', setup: null, familyId: rec.familyId, anchor: rec.managing });
    }
    await effect('rowed');
    await enter({ state: 'rowed' });
  }

  // The child's session: keys, anchor and record, the replay, the first take. All of it can be repeated.
  const f = liveFathom(host, signal);
  const snap = f.snapshot();
  const rec = snap?.records.at(-1);
  const chain = snap ? await acceptedRecordChain(host.store, ks, snap) : [];
  if (!snap || !rec || chain.length !== snap.records.length) return stop({ status: 'refused', detail: 'no-family-record' });
  const row = await db.profile(profileId);
  if (!row) return stop({ status: 'refused', detail: 'no-profile' });
  const profileKey = await ks.get(childProfileKeyName(profileId));
  if (profileKey === null) return stop({ status: 'refused', detail: 'no-escrow' });
  let replay: Awaited<ReturnType<typeof replayTo>> | null = null;
  let skipped = false;
  try {
    const r = await withChildSession(ports, row, profileKey, null, async (c) => {
      // Ruling F8: nothing to a profile whose device a removal names (the re-key resume, or a run that waited after `listed`, can find it named); the flow
      // then finishes as before with no keys given. A skipped give (the records not committed, or a re-check before a put stopped it) waits for the next run.
      const gave = await giveHostedEpochKeys(ks, c.keyStore, snap, rec, row.person, { device: row.device, guardian: f }, {
        audienceOwner: host.profile.person, requireChildRoot: true, signal,
        sourceCurrent: () => audienceSourceUnchanged(snap, liveFathom(host, signal).snapshot(), host.profile.person),
      });
      if (gave.kind === 'skipped') { skipped = true; return; }
      // spec 01 §3: for the first record a device sees, the trust anchor is the managing guardian's key (the invite stand-in in mode 1).
      const cur = c.fathom.snapshot();
      if (cur === null) await c.fathom.setFamily({ anchor: rec.managing, familyId: rec.familyId, records: chain });
      else if (cur.records[0] === undefined || cur.records[0].familyId !== rec.familyId) throw new Error('child profile: the profile already holds another family');
      await c.fathom.refreshKeys();
      await effect('seeded');
      // spec 05 §4: a new profile starts by taking a replay from a guardian's full profile; the guardian is brought up to the exchange head first.
      replay = await replayTo(db, { target: row, source: host.profile, sourceFathom: f, sourceStore: host.store, targetAccess: c.fathom });
      if (replay.ok) await takeFor(db, row, c.fathom);
    });
    if (!r.ok) return stop(r.reason === 'busy' ? { status: 'waiting', cause: 'child-busy' } : { status: 'refused', detail: `child-${r.reason}` });
    if (skipped) return stop({ status: 'waiting', cause: 'working' });
  } finally {
    profileKey.fill(0);
  }
  const rp = replay as Awaited<ReturnType<typeof replayTo>> | null;
  if (rp !== null && !rp.ok) return stop(rp.reason === 'read-only' || rp.reason === 'source-behind' ? { status: 'waiting', cause: 'working' } : { status: 'refused', detail: `replay-${rp.reason}` });
  await effect('replayed');

  await ks.delete(childProfileProgressName(profileId));
  await clearFlow(db, host.profile.id, { kind: 'child-profile', profile: profileId });
  return { status: 'done' };
}

// ---- removing a child profile -----------------------------------------------------------------------------------------------------------------

/** `begun`: not confirmed. `confirmed`: the closing batch is next. `closed`: the cut is known and kept. `removed`: the removal is saved; the profile is destroyed next. */
export type RemoveChildState = 'begun' | 'confirmed' | 'closed' | 'removed';
const RM_STATES: readonly string[] = ['begun', 'confirmed', 'closed', 'removed'];
const rmAt = (s: RemoveChildState): number => RM_STATES.indexOf(s);

export interface RemoveChildProgress {
  v: 1;
  state: RemoveChildState;
  profileId: string;
  child: string;
  device: string;
  name: string;
  /** Remove even if the child's work after its last batch cannot be covered by a closing batch (it is then dropped, spec 02 §4). */
  dropUnconfirmed: boolean;
  /** From `closed`: the cut, `<n>:<batch id>` or `0` (spec 02 §4). */
  cut: string | null;
  /**
   * "Set up {name}'s profile again" (spec 15 §3 "A child profile whose key the guardian doesn't hold"): the removal is followed by a new profile for the same child, with this id,
   * device label and platform, rebuilt by the replay from this guardian's profile. The guardian holds no key for the old profile, so no closing batch is asked of it (its work
   * after its last batch the guardian holds can be lost, which the person was warned of) and the cut is that batch. Null for a plain removal.
   */
  again: { profileId: string; label: string; platform: string } | null;
}

export async function readRemoveChildProgress(ks: KeyStore, profileId: string): Promise<RemoveChildProgress | null> {
  const name = removeChildName(profileId);
  const o = await readSealedJson(ks, name);
  if (o === null) return null;
  if (o['v'] !== 1 || typeof o['state'] !== 'string' || !RM_STATES.includes(o['state']) || o['profileId'] !== profileId) throw new CorruptValue(name);
  if (typeof o['child'] !== 'string' || !HEX64.test(o['child']) || typeof o['device'] !== 'string' || !HEX64.test(o['device']) || typeof o['name'] !== 'string') throw new CorruptValue(name);
  if (typeof o['dropUnconfirmed'] !== 'boolean' || !(o['cut'] === null || typeof o['cut'] === 'string')) throw new CorruptValue(name);
  const a = o['again'];
  if (!(a === undefined || a === null || (isObject(a) && typeof a['profileId'] === 'string' && HEX32.test(a['profileId']) && typeof a['label'] === 'string' && typeof a['platform'] === 'string'))) throw new CorruptValue(name);
  const again = isObject(a) ? { profileId: a['profileId'] as string, label: a['label'] as string, platform: a['platform'] as string } : null;
  return { v: 1, state: o['state'] as RemoveChildState, profileId, child: o['child'], device: o['device'], name: o['name'], dropUnconfirmed: o['dropUnconfirmed'], cut: o['cut'], again };
}

const writeRemoveProgress = (ks: KeyStore, p: RemoveChildProgress): Promise<void> => writeSealedJson(ks, removeChildName(p.profileId), { ...p });

export type BeginRemoveResult = { ok: true } | { ok: false; reason: 'no-profile' | 'not-a-child-profile' | 'no-escrow' | 'not-a-guardian' | 'running' | 'not-managing-guardian' };

/**
 * Starts removing a child's profile from this device (spec 02 §4, 15 §3 "a guardian can always open, reset or remove a child's profile"): checks that the
 * session is a guardian's, that the profile is a child's and that the guardian holds its key, and saves the progress. Register `runRemoveChildProfile`
 * with `session.addHostPending` next.
 */
export async function beginRemoveChildProfile(
  host: Pick<SessionHost, 'profile' | 'fathom' | 'keyStore'>,
  ports: Pick<ChildPorts, 'db'>,
  args: { profileId: string; dropUnconfirmed?: boolean },
): Promise<BeginRemoveResult> {
  return beginRemove(host, ports, args, null);
}

/**
 * "Set up {name}'s profile again" (spec 15 §3 "A child profile whose key the guardian doesn't hold"): for a child profile this guardian cannot open, the removal below with no
 * closing batch asked of the child (the guardian cannot open the profile to ask; what the child wrote after the last batch this profile holds can be lost, which the screen
 * warns of first) and then a new profile for the same child, rebuilt by the replay from what this guardian's profile holds (05 §4), with a new device key the record lists. Register
 * `runRemoveChildProfile` with `session.addHostPending` next, as for a removal; the new profile is made by that run.
 */
export async function beginSetUpAgain(
  host: Pick<SessionHost, 'profile' | 'fathom' | 'keyStore'>,
  ports: Pick<ChildPorts, 'db' | 'rng'>,
  args: { profileId: string; label: string; platform: string },
): Promise<BeginRemoveResult> {
  if (args.label.length < 1 || args.label.length > 64 || args.platform.length < 1 || args.platform.length > 32) return { ok: false, reason: 'not-a-child-profile' };
  const rec = host.fathom().snapshot()?.records.at(-1);
  if (rec && rec.managing !== host.profile.person) return { ok: false, reason: 'not-managing-guardian' };
  return beginRemove(host, ports, { profileId: args.profileId, dropUnconfirmed: true }, { profileId: newId(ports.rng), label: args.label, platform: args.platform });
}

/** What "Set up {name}'s profile again" will lose (spec 15 §3 "A child profile whose key the guardian doesn't hold"), told in the first warning. */
export type SetUpAgainLoss = { ok: true; lost: number; linked: boolean } | { ok: false; reason: 'no-profile' | 'not-a-child-profile' | 'no-family-record' };

/**
 * How many of the child's items the set-up-again will lose, for the first warning. The guardian first takes what the exchange holds for it. With a guardian link from the child the guardian
 * signs closing batches over every fact of the child device it holds, so only the child's facts that never reached this profile are lost: those the child's own database (readable without its key,
 * 05 §4) holds as authored by the device and this profile does not (a fact that is a batch is counted too: its content is sealed). Without a link, the facts this profile holds after the
 * device's last batch are lost as well (the removal is at that batch, 02 §4).
 */
export async function setUpAgainLoss(host: Pick<SessionHost, 'profile' | 'fathom'>, ports: Pick<ChildPorts, 'db' | 'openStore'>, profileId: string): Promise<SetUpAgainLoss> {
  const row = await ports.db.profile(profileId);
  if (!row) return { ok: false, reason: 'no-profile' };
  if (row.role !== 'child') return { ok: false, reason: 'not-a-child-profile' };
  const f = host.fathom();
  if (f.writable) await takeFor(ports.db, host.profile, f);
  const snap = f.snapshot();
  if (snap === null) return { ok: false, reason: 'no-family-record' };
  const linked = linkedTo(snap, row.person, host.profile.person);
  const store = await ports.openStore(row.device);
  let neverReached = 0;
  try {
    for (const e of await store.events()) if (e.authored && e.author === row.device && e.kind === KIND_FACT && !snap.ledger.facts.has(e.id) && !snap.ledger.status.has(e.id)) neverReached++;
  } finally {
    await store.close().catch(() => undefined);
  }
  return { ok: true, lost: neverReached + (linked ? 0 : heldPastChain(snap, row.device, row.person)), linked };
}

async function beginRemove(
  host: Pick<SessionHost, 'profile' | 'fathom' | 'keyStore'>,
  ports: Pick<ChildPorts, 'db'>,
  args: { profileId: string; dropUnconfirmed?: boolean },
  again: RemoveChildProgress['again'],
): Promise<BeginRemoveResult> {
  // The record decides who is a guardian (spec 01 §3), not the registry row: a solo adult who has just added a child is one before the profile is reopened.
  const rec = host.fathom().snapshot()?.records.at(-1);
  if (!rec || recordRole(rec, host.profile.person) !== 'guardian') return { ok: false, reason: 'not-a-guardian' };
  const row = await ports.db.profile(args.profileId);
  if (!row) return { ok: false, reason: 'no-profile' };
  if (row.role !== 'child') return { ok: false, reason: 'not-a-child-profile' };
  const key = await host.keyStore.get(childProfileKeyName(row.id));
  if (key === null && again === null) return { ok: false, reason: 'no-escrow' };
  key?.fill(0);
  // A request that has not yet asked the child's signer for anything can be asked again with another choice (the person is asked again, naming it);
  // from the cut on the removal is under way and only finishes.
  const running = async (): Promise<boolean> => {
    const had = await readRemoveChildProgress(host.keyStore, row.id);
    return had !== null && rmAt(had.state) > rmAt('confirmed');
  };
  if (await running()) return { ok: false, reason: 'running' };
  // A removal of this profile that is running right now (waiting on the confirmation or the child's signer) is stopped and has ended before the progress is
  // replaced, so it can never write the old choice back over the new one (M2 Task 9 review M2); it starts again from the new progress.
  const resume = await haltFlow(host.keyStore, removeFlowId(row.id));
  try {
    if (await running()) return { ok: false, reason: 'running' }; // it got past the cut while it was being stopped
    // spec 15 §3 "Family flows under way": the plain setting first, then the sealed progress.
    await noteFlow(ports.db, host.profile.id, { kind: 'remove-child', step: 'begun', vault: null, child: row.person, profile: row.id, device: row.device, alone: false });
    await writeRemoveProgress(host.keyStore, { v: 1, state: 'begun', profileId: row.id, child: row.person, device: row.device, name: row.name, dropUnconfirmed: args.dropUnconfirmed === true, cut: null, again });
  } finally {
    resume();
  }
  return { ok: true };
}

/**
 * Removes a child's profile (spec 02 §4, 15 §3): after the person confirms (spec 01 §2), a closing batch of the child's work is asked for first (opening
 * the child's session briefly with the guardian's signer, as the child pass does), so the cut keeps everything the child has done; then the guardian's
 * device writes the device removal at the child device's last batch (an edit of the child's `device` fact, `by: device`, the cut `<n>:<batch id>`), it is
 * published and the guardian's own batch is asked for at once (the removal takes effect once batched); then the profile is destroyed: its KeyStore, its
 * database, its registry row, the escrowed key. With no closing batch possible the flow waits (a signer asleep) or refuses (`unconfirmed-work`: no
 * guardian link, or the batch was refused) unless the guardian chose to drop that work.
 */
export function runRemoveChildProfile(host: SessionHost, ports: ChildPorts, profileId: string, signal: AbortSignal): Promise<PendingOutcome> {
  return trackedFlow(host.keyStore, removeFlowId(profileId), signal, (s) => runGuarded(() => driveRemove(host, ports, profileId, s), ports, s));
}

/** The id a running removal is tracked under, so beginning it again with another choice stops it first (`haltFlow`). */
const removeFlowId = (profileId: string): string => `remove-child:${profileId}`;

async function driveRemove(host: SessionHost, ports: ChildPorts, profileId: string, signal: AbortSignal): Promise<PendingOutcome> {
  const { db } = ports;
  const ks = host.keyStore;
  const first = await readRemoveChildProgress(ks, profileId);
  if (first === null) {
    await clearFlow(db, host.profile.id, { kind: 'remove-child', profile: profileId }); // finished: a crash between the progress and the setting left it behind
    return { status: 'done' };
  }
  let p: RemoveChildProgress = first;
  const enter = async (patch: Partial<RemoveChildProgress>): Promise<void> => {
    if (signal.aborted) return stop({ status: 'waiting', cause: 'working' });
    p = { ...p, ...patch };
    await noteFlow(db, host.profile.id, { kind: 'remove-child', step: p.state, vault: null, child: p.child, profile: p.profileId, device: p.device, alone: false });
    await writeRemoveProgress(ks, p);
    await ports.checkpoint?.(`after-persist:remove-child:${p.state}`);
  };
  const effect = (name: string): Promise<void> | void => ports.checkpoint?.(`after-effect:remove-child:${name}`);

  if (p.state === 'begun') {
    // spec 01 §2: removals are confirmed in Fathom first, naming the change.
    // A set-up-again with a guardian link confirms everything this profile holds of the child's work first (the first warning gave what is lost), so nothing held is dropped.
    const drops = p.dropUnconfirmed && !(p.again !== null && linkedTo(liveFathom(host, signal).snapshot(), p.child, host.profile.person));
    const ok = await ask(ports.confirm({ kind: 'remove-child-profile', name: p.name, person: p.child, device: p.device, dropsUnconfirmedWork: drops }, signal), signal);
    if (!ok) {
      if (signal.aborted) return stop({ status: 'waiting', cause: 'working' }); // a dialog dismissed because the session closed is not the person declining
      await ks.delete(removeChildName(profileId));
      await clearFlow(db, host.profile.id, { kind: 'remove-child', profile: profileId });
      return stop({ status: 'refused', detail: 'declined' });
    }
    await enter({ state: 'confirmed' });
  }

  // spec 15 §3: the closing batch first, then the removal at the child device's last batch, then the profile is destroyed. If a later batch of the child's arrives
  // between the cut and the removal, the cut is made again: a removal at an earlier batch would drop the work that batch covers (02 §4).
  while (rmAt(p.state) < rmAt('removed')) {
    if (rmAt(p.state) < rmAt('closed')) {
      const row = await db.profile(profileId);
      if (!row) return stop({ status: 'refused', detail: 'no-profile' });
      const key = await ks.get(childProfileKeyName(profileId));
      if (key === null && p.again !== null) {
        // spec 15 §3 "Set up {name}'s profile again": no key, so no child session. With a guardian link from the child, the guardian first signs closing batches over the child's facts it holds and
        // removes the child device with the identity's removal at the last of them (`closeChildDevice`): only what never reached the exchange is lost. Without a link it cannot sign a batch (02 §4
        // rule 7), so the cut is the last batch of the child device's chain this profile holds (`0` for none) and the device removal follows below.
        const f = liveFathom(host, signal);
        await takeFor(db, host.profile, f);
        let cut: string;
        if (linkedTo(f.snapshot(), row.person, host.profile.person)) {
          const closed = await ask(f.closeChildDevice(host.signer, row.device), signal);
          if (!closed.ok) {
            if (closed.reason === 'waiting-for-signer') return stop({ status: 'waiting', cause: 'signer' });
            if (closed.reason === 'not-writer') return stop({ status: 'waiting', cause: 'working' });
            // A reason core marks `final` is worded by its own message (settings/errors.ts `finalRecoveryProblem`); the others are shown as a refusal that is asked again on request.
            return stop({ status: 'refused', detail: closed.reason === 'signer-refused' ? 'closing-batch-refused' : closed.final === true ? closed.reason : `close-child: ${closed.reason}` });
          }
          await ports.checkpoint?.('after-effect:closed-held');
          cut = closed.cut;
        } else {
          const chain = f.snapshot()?.ledger.chainFor(row.device, row.person) ?? [];
          cut = chain.length === 0 ? '0' : `${chain.length}:${chain[chain.length - 1]!.eventId}`;
        }
        await publishOwn(db, host.profile, f, host.store);
        await effect('closed');
        await enter({ state: 'closed', cut });
        continue;
      }
      if (key === null) return stop({ status: 'refused', detail: 'no-escrow' });
      let cut: string | null = null;
      // spec 15 §3: this child session follows the child pass's limits: the 15-second budget, and it ends at once when the page is hidden.
      const limits = childSessionLimits(ports, signal);
      const ended = (cause: WaitCause): never => stop({ status: 'waiting', cause }); // the budget ran out, the page was hidden or the session closed: nothing is counted, the next round asks again
      try {
        // spec 02 §4 "Ask for the batch first": the child's session is opened briefly with the guardian's signer (as the child pass does, 15 §3).
        const r = await withChildSession(ports, row, key, host.signer, async (c) => {
          // No 4465 link from the child to this guardian: a batch of the child's cannot be signed here (02 §3 Heartwood families). A guardian who chose to
          // drop the unconfirmed work asks for no closing batch at all: the cut is the child device's last batch it already has.
          const guardianLinked = linkedTo(c.fathom.snapshot(), row.person, host.profile.person) && !p.dropUnconfirmed;
          for (let i = 0; i < 20; i++) {
            if (limits.signal.aborted) return ended('working');
            if (!guardianLinked || unbatchedCount(c.fathom.snapshot(), row) === 0) break;
            // The budget (or a hidden page) cut a request the signer still holds, and the lane keeps it out: the signer, as in the child pass. The session closing is nothing outside.
            const item = await ask(c.fathom.requestBatch(), limits.signal).catch((e: unknown) => (limits.signal.aborted ? ended(signal.aborted ? 'working' : 'signer') : Promise.reject(e)));
            if (item === null) break; // nothing left to batch
            if (item.state === 'signed') continue; // saved by requestBatch; a long run takes more than one batch
            return stop(item.state === 'rejected' ? { status: 'refused', detail: 'closing-batch-refused' } : { status: 'waiting', cause: item.state === 'held' ? 'working' : 'signer' });
          }
          if (limits.signal.aborted) return ended('working');
          const snap = c.fathom.snapshot();
          if (snap === null) return stop({ status: 'refused', detail: 'no-family-record' });
          const chain = snap.ledger.chainFor(row.device, row.person);
          if (unbatchedCount(snap, row) > 0 && !p.dropUnconfirmed) return stop({ status: 'refused', detail: 'unconfirmed-work' });
          // The batch facts must be in the exchange for the guardian's profile to hold the batch the cut names (02 §4: while it is not held, everything from n on is beyond the cut).
          await publishOwn(db, row, c.fathom, c.store);
          return chain.length === 0 ? '0' : `${chain.length}:${chain[chain.length - 1]!.eventId}`;
        });
        if (!r.ok) return stop(r.reason === 'busy' ? { status: 'waiting', cause: 'child-busy' } : { status: 'refused', detail: `child-${r.reason}` });
        cut = r.value;
      } finally {
        limits.release();
        key.fill(0);
      }
      await effect('closed');
      await enter({ state: 'closed', cut });
    }

    const f = liveFathom(host, signal);
    await takeFor(db, host.profile, f);
    const snap = f.snapshot();
    if (snap === null) return stop({ status: 'refused', detail: 'no-family-record' });
    const cut = p.cut!;
    const chain = snap.ledger.chainFor(p.device, p.child);
    const n = cut === '0' ? 0 : Number(cut.split(':')[0]);
    if (cut !== '0' && (chain.length < n || chain[n - 1]!.eventId !== cut.split(':')[1])) return stop({ status: 'waiting', cause: 'working' }); // the batch the cut names has not reached this profile yet
    if (chain.length > n) {
      // A later batch of the child's reached this profile: the cut is made again over everything the child has done.
      await enter({ state: 'confirmed', cut: null });
      continue;
    }
    const already = snap.model.items.get(itemKey(p.child, deviceItemId(p.device), 'device'))?.result.state?.fields['removal'];
    if (already === undefined) {
      // spec 02 §4: a root holder's device adds `removal: { cut, by: "device" }` to the `device` fact, silently.
      saved(await f.saveMany([{ vaultOwner: p.child, tierName: 'own', content: { type: 'device', item: deviceItemId(p.device), op: 'edit', set: { removal: { cut, by: 'device' } } } }]));
    }
    await publishOwn(db, host.profile, f, host.store);
    await effect('removalSaved');
    await enter({ state: 'removed' });
  }

  // The child's profile goes: the KeyStore (its device key and epoch keys with it), the database, the registry row (so its cursor stops holding the exchange), the escrow.
  const row = await db.profile(profileId);
  if (row) {
    const held = await ports.locks.tryHold(writerLockName(row.device));
    // The child's writer lock is held by this device's own child pass, or by another tab, only briefly (15 s at most): the destroy waits and the next round tries again.
    if (held === null) return stop({ status: 'waiting', cause: 'child-busy' });
    try {
      try {
        await ports.keyStoreFor(profileId).destroy();
      } catch (e) {
        if (nameOf(e) !== 'Destroyed') throw e; // a repeat after a crash: already gone
      }
      await ports.deleteStore(row.device);
      await removeProfile(db, profileId);
    } finally {
      held.release();
    }
  }
  await effect('destroyed');
  await ks.delete(childProfileKeyName(profileId));
  await prune(db);
  // spec 15 §3: when the last child profile on the device is gone, the guardian's lock stops being required (their own choice again). Done here, with the
  // removal, so no screen has to work it out; it is safe to repeat after a crash.
  const left = await db.profiles();
  if (!left.some((x) => x.role === 'child')) for (const g of left) if (g.lockRequired) await updateProfile(db, g.id, { lockRequired: false });
  // spec 02 §4: a device removal "takes effect once the fact carrying it is in a batch; Fathom requests that batch at once". Asked for last, so a signer that does
  // not answer never keeps a profile that is already gone; the progress stays until the guardian's batch covers the removal, and a repeat asks again (03 §3 never stacks).
  const item = await ask(liveFathom(host, signal).requestBatch(), signal);
  if (item !== null && item.state !== 'signed') return stop(item.state === 'rejected' ? { status: 'refused', detail: 'removal-batch-refused' } : { status: 'waiting', cause: item.state === 'held' ? 'working' : 'signer' });
  // spec 15 §3 "Set up {name}'s profile again": the old profile and its device are gone; the child's new profile is made now (its progress is written once, a repeat finds it) and replays
  // from this guardian's profile. A wait or a refusal in it leaves this removal's progress, so the next round comes back here.
  if (p.again !== null) {
    const a = p.again;
    // While the removal waited (for the guardian's batch, say) the person may have made a profile for the child by "Add a child to this device": one profile per child is enough, so
    // that one stands and this removal ends (a second would be refused as `already-on-device` and leave this removal refused for good).
    const elsewhere = (await db.profiles()).some((x) => x.person === p.child && x.id !== a.profileId);
    if (!elsewhere) {
      if ((await readChildProfileProgress(ks, a.profileId)) === null && (await db.profile(a.profileId)) === null) {
        const began = await beginChildProfile(host, ports, { child: p.child, label: a.label, platform: a.platform, profileId: a.profileId, inline: true });
        if (!began.ok) return stop({ status: 'refused', detail: `set-up-again: ${began.reason}` });
      }
      const made = await runChildProfile(host, ports, a.profileId, signal);
      if (made.status !== 'done') return made;
    }
  }
  await ks.delete(removeChildName(profileId));
  await clearFlow(db, host.profile.id, { kind: 'remove-child', profile: profileId });
  return { status: 'done' };
}

/** How many of the device's facts no batch of its valid chain covers yet (spec 03 §3), as `countedContent` counts them: what a removal would drop that the person wrote. */
function unbatchedCount(snap: Snapshot | null, row: Pick<ProfileRow, 'device' | 'person'>): number {
  return snap === null ? 0 : unconfirmedCount(snap, row.device, row.person);
}

/** Whether the accepted record holds the child's 4465 link to this guardian (spec 01 §3). */
function linkedTo(snap: Snapshot | null, child: string, guardian: string): boolean {
  const rec = snap?.records.at(-1);
  const c = rec?.children.find((x) => x.pubkey === child);
  return c !== undefined && c.links.some((l) => l.guardian === guardian);
}

// ---- resetting a child's PIN ---------------------------------------------------------------------------------------------------------------

export type ResetPinResult = { ok: true } | { ok: false; reason: 'no-profile' | 'not-a-child-profile' | 'no-escrow' | 'wrong-key' | 'weak' | 'unsupported' };

/**
 * A guardian resets a child's lock (spec 15 §3 "A forgotten child PIN is reset by the guardian", 15 §4): the child's KeyStore is opened with the escrowed
 * profile key, whatever the lock, and the profile key is wrapped under the new PIN (6 or more digits; test PINs are 123456) or passphrase, or put back to
 * grace mode (`next: null`). The profile key itself does not change, so nothing sealed under it is touched. The registry row's lock follows.
 */
export async function resetChildPin(
  ports: Pick<ChildPorts, 'db' | 'openChildKeyStore'>,
  guardianKs: KeyStore,
  profileId: string,
  next: { secret: string; kind: 'pin' | 'passphrase' } | null,
): Promise<ResetPinResult> {
  const row = await ports.db.profile(profileId);
  if (!row) return { ok: false, reason: 'no-profile' };
  if (row.role !== 'child') return { ok: false, reason: 'not-a-child-profile' };
  const profileKey = await guardianKs.get(childProfileKeyName(profileId));
  if (profileKey === null) return { ok: false, reason: 'no-escrow' };
  let cks: SessionKeyStore | null = null;
  try {
    try {
      cks = await ports.openChildKeyStore({ child: { id: profileId }, profileKey });
    } catch (e) {
      if (nameOf(e) === 'WrongKey') return { ok: false, reason: 'wrong-key' };
      throw e;
    }
    try {
      if (next === null) {
        if (cks.clearPin === undefined) return { ok: false, reason: 'unsupported' };
        await cks.clearPin();
      } else {
        if (cks.setPin === undefined) return { ok: false, reason: 'unsupported' };
        await cks.setPin(next.secret, next.kind);
      }
    } catch (e) {
      if (nameOf(e) === 'WeakPin') return { ok: false, reason: 'weak' };
      throw e;
    }
    await updateProfile(ports.db, profileId, { lock: next === null ? 'none' : next.kind });
    return { ok: true };
  } finally {
    cks?.lock();
    profileKey.fill(0);
  }
}
