import { HEX32, HEX64 } from '../../core/bytes';
import { deviceSetupRemovalAbsentStoreCommitment } from '../../core/sync/device-setup-removal-receipt';
import { dbName } from '../../core/store/store';
import { captureDeviceSetupRemovalTransaction, deviceSetupRemovalImageDigest } from './device-setup-removal-image';

export const DEVICE_SETUP_REMOVAL_STORE = 'device-setup-removal';
const REMOVED_KEY = 'removed';
export interface DeviceSetupRemovalShell {
  readonly purpose: 'fathom-device-setup-removal'; readonly version: 1;
  readonly profile: string; readonly reservation: string; readonly person: string; readonly device: string;
  readonly bootstrapSha256: string; readonly keyManifestSha256: string; readonly receiptSha256: string;
  readonly imageSha256: string; readonly nativeVersion: 1 | 2 | 3;
}
export interface DeviceSetupAbsentRemovalShell extends Omit<DeviceSetupRemovalShell, 'purpose' | 'nativeVersion'> {
  readonly purpose: 'fathom-device-setup-removal-absent'; readonly nativeVersion: 0;
}
type RemovalShell = DeviceSetupRemovalShell | DeviceSetupAbsentRemovalShell;
type Origin = 'existing' | 'absent';
/** Distinct absent origin; never an invented supported Store image. The protected
 * receipt must independently bind this tag/commitment and every shell binding. */
export function deviceSetupAbsentStoreCommitment(device: string): string {
  if (typeof device !== 'string' || device.length !== 64 || !HEX64.test(device)) held('invalid-context');
  return deviceSetupRemovalAbsentStoreCommitment(device);
}
export type DeviceSetupRemovalStoreStatus = 'removed' | 'already-removed';
export class DeviceSetupRemovalStoreHeld extends Error {
  constructor(readonly reason: 'absent' | 'unsupported-schema' | 'invalid-context' | 'changed-image' | 'changed-shell' | 'retired' | 'scope-too-large') { super('Device setup Store removal: ' + reason); }
}
function held(reason: DeviceSetupRemovalStoreHeld['reason']): never { throw new DeviceSetupRemovalStoreHeld(reason); }
const fields = ['purpose', 'version', 'profile', 'reservation', 'person', 'device', 'bootstrapSha256', 'keyManifestSha256', 'receiptSha256', 'imageSha256', 'nativeVersion'] as const;
function captureShell(raw: unknown, check: () => void, origin: Origin): RemovalShell {
  check(); if (!raw || typeof raw !== 'object' || Array.isArray(raw)) held('invalid-context');
  const prototype = Object.getPrototypeOf(raw); check(); if (prototype !== Object.prototype && prototype !== null) held('invalid-context');
  // Only enumerable data fields enter native structured clone; inert hidden/symbol
  // input properties are neither consulted nor copied. Bound visible names before capture.
  let count = 0, visits = 0;
  for (const name in raw) {
    check(); if (++visits > fields.length) held('invalid-context'); if (!Object.hasOwn(raw, name)) continue;
    if (++count > fields.length || !fields.includes(name as typeof fields[number])) held('invalid-context');
  }
  if (count !== fields.length) held('invalid-context');
  const owned: Record<string, unknown> = Object.create(null);
  for (const field of fields) {
    check(); const descriptor = Object.getOwnPropertyDescriptor(raw, field); check();
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) held('invalid-context'); owned[field] = descriptor.value;
  }
  if (owned.purpose !== (origin === 'absent' ? 'fathom-device-setup-removal-absent' : 'fathom-device-setup-removal') || owned.version !== 1
    || (origin === 'absent' ? !Object.is(owned.nativeVersion, 0) : ![1, 2, 3].includes(owned.nativeVersion as number))
    || typeof owned.profile !== 'string' || owned.profile.length !== 32 || !HEX32.test(owned.profile) || typeof owned.reservation !== 'string' || owned.reservation.length !== 32 || !HEX32.test(owned.reservation)) held('invalid-context');
  for (const field of ['person', 'device', 'bootstrapSha256', 'keyManifestSha256', 'receiptSha256', 'imageSha256']) {
    if (typeof owned[field] !== 'string' || owned[field].length !== 64 || !HEX64.test(owned[field])) held('invalid-context');
  }
  if (owned.person === owned.device || origin === 'absent' && owned.imageSha256 !== deviceSetupAbsentStoreCommitment(owned.device as string)) held('invalid-context');
  check(); return Object.freeze(owned) as unknown as RemovalShell;
}

/** Private destructive native CAS, after independently authenticated whole-image and
 * protected receipt proof under retained actual profile/Store/key writers. The caller
 * retires old facades and physically drains them before invoking this capability.
 * A plaintext shell alone grants no key, wrapping or registry erasure authority. */
export async function removeDeviceSetupStore(args: {
  factory: IDBFactory; shell: DeviceSetupRemovalShell; check(): void;
  known(status: DeviceSetupRemovalStoreStatus): void;
}): Promise<DeviceSetupRemovalStoreStatus> {
  const check = args.check; check.call(args);
  const result = await removeOwned(args, () => check.call(args), 'existing'); check.call(args); return result;
}
/** Private absent-only namespace consumption under independently authenticated
 * protected receipt/bootstrap/key ownership and actual retained writers. Only the
 * actual upgrade oldVersion0 authorizes creation. Never drops or repairs an existing
 * Store; exact own4 retry is readonly. No key/stamp/wrapping/registry authority. */
export async function claimAbsentDeviceSetupStore(args: {
  factory: IDBFactory; shell: DeviceSetupAbsentRemovalShell; check(): void;
  known(status: DeviceSetupRemovalStoreStatus): void;
}): Promise<DeviceSetupRemovalStoreStatus> {
  const check = args.check; check.call(args);
  const result = await removeOwned(args, () => check.call(args), 'absent'); check.call(args); return result;
}
async function removeOwned(args: {
  factory: IDBFactory; shell: RemovalShell; check(): void;
  known(status: DeviceSetupRemovalStoreStatus): void;
}, logical: () => void, origin: Origin): Promise<DeviceSetupRemovalStoreStatus> {
  let failed = false, failure: unknown, changed = false, db: IDBDatabase | null = null;
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const current = (): void => { if (failed) throw failure; try { logical(); if (changed) held('retired'); } catch (error) { throw latch(error); } };
  let status: DeviceSetupRemovalStoreStatus | null = null, upgraded = false;
  current(); if (origin !== 'existing' && origin !== 'absent') held('invalid-context');
  const shell = captureShell(args.shell, current, origin); current(); const factory = args.factory; current(); const known = args.known; current();
  if (typeof known !== 'function') held('invalid-context');
  const credit = (value: DeviceSetupRemovalStoreStatus): void => { if (status !== null) return; status = value; try { known.call(args, value); } catch (error) { latch(error); } };
  try {
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      current(); const open = factory.open; current(); const request = open.call(factory, dbName(shell.device), 4);
      let temporary: IDBDatabase | null = null, admitted = false, upgrading = false, missing = false;
      const close = (): void => { try { temporary?.close(); } catch (error) { latch(error); } };
      const abort = (error: unknown): void => { latch(error); try { request.transaction?.abort(); } catch (caught) { latch(caught); } };
      request.onblocked = () => { try { current(); } catch (error) { latch(error); } };
      request.onupgradeneeded = event => {
        temporary = request.result; upgrading = true; const tx = request.transaction!;
        const install = (): void => {
          current(); const create = temporary!.createObjectStore; current(); const store = create.call(temporary, DEVICE_SETUP_REMOVAL_STORE);
          current(); const add = store.add; current(); const actual = add.call(store, shell, REMOVED_KEY); admitted = true;
          actual.onerror = () => abort(actual.error); actual.onsuccess = () => { try { current(); } catch (error) { abort(error); } }; current();
        };
        try {
          current();
          if (origin === 'absent') {
            if (event.oldVersion !== 0 || event.newVersion !== 4 || temporary.version !== 4 || temporary.objectStoreNames.length !== 0) held('unsupported-schema');
            install(); return;
          }
          if (event.oldVersion === 0) { missing = true; held('absent'); }
          if (event.newVersion !== 4 || temporary.version !== 4 || ![1, 2, 3].includes(event.oldVersion)) held('unsupported-schema');
          if (event.oldVersion !== shell.nativeVersion) held('changed-image');
          captureDeviceSetupRemovalTransaction(tx, shell.device, event.oldVersion as 1 | 2 | 3, current, image => {
            try {
              current(); const digest = deviceSetupRemovalImageDigest(image, current); current(); if (digest !== shell.imageSha256) held('changed-image');
              // No await/provider callback between the final compare and native destruction.
              const names = [...temporary!.objectStoreNames];
              for (const name of names) { current(); const drop = temporary!.deleteObjectStore; current(); drop.call(temporary, name); }
              install();
            } catch (error) { abort(error); }
          }, abort);
        } catch (error) { abort(error); }
      };
      request.onerror = () => { try { current(); } catch (error) { latch(error); } close(); reject(failed ? failure : missing ? new DeviceSetupRemovalStoreHeld('absent') : request.error); };
      request.onsuccess = () => {
        temporary = request.result;
        // Successful open after our admitted upgrade is actual durable knowledge.
        if (upgrading && admitted) { credit('removed'); upgraded = true; }
        try { current(); if (upgrading && !admitted) held('unsupported-schema'); resolve(temporary); }
        catch (error) { latch(error); close(); reject(failure); }
      };
    });
    db.onversionchange = () => { changed = true; try { db?.close(); } catch (error) { latch(error); } }; current();
    if (upgraded) await commitStrict(db, shell, current);
    if (status === null) {
      if (db.version !== 4 || db.objectStoreNames.length !== 1 || !db.objectStoreNames.contains(DEVICE_SETUP_REMOVAL_STORE)) held('unsupported-schema');
      await new Promise<void>((resolve, reject) => {
        current(); const transaction = db!.transaction; current(); const tx = transaction.call(db, DEVICE_SETUP_REMOVAL_STORE, 'readonly'); let matched = false, broken = false, error: unknown;
        const abort = (caught: unknown): void => { if (!broken) { broken = true; error = latch(caught); } try { tx.abort(); } catch { /* retain actual terminal */ } };
        tx.onabort = () => reject(broken ? error : latch(tx.error));
        tx.oncomplete = () => {
          if (!broken && matched) credit('already-removed');
          try { current(); if (broken) throw error; if (!matched) held('changed-shell'); resolve(); } catch (caught) { reject(latch(caught)); }
        };
        try {
          const store = tx.objectStore(DEVICE_SETUP_REMOVAL_STORE); current(); if (store.keyPath !== null || store.autoIncrement || store.indexNames.length) held('unsupported-schema');
          const count = store.count; current(); const request = count.call(store); request.onerror = () => abort(request.error);
          request.onsuccess = () => { try {
            current(); if (request.result !== 1) held('changed-shell'); const get = store.get; current(); const actual = get.call(store, REMOVED_KEY); actual.onerror = () => abort(actual.error);
            actual.onsuccess = () => { try { current(); const found = captureShell(actual.result, current, origin); if (fields.some(field => found[field] !== shell[field])) held('changed-shell'); matched = true; current(); } catch (caught) { abort(caught); } };
          } catch (caught) { abort(caught); } };
        } catch (caught) { abort(caught); }
      });
    }
    current(); if (status === null) held('changed-shell'); return status;
  } catch (error) { throw latch(error); }
  finally { try { db?.close(); } catch (error) { if (!failed) throw latch(error); } }
}

/** An upgrade transaction takes no durability option, so the shell it made is put on disk by a strict write after it: the erase that relies on the shell must not outlive it (14 §4). The
 * write puts back the row the upgrade added, byte for byte. A failure is the removal's failure; the upgrade's own success was credited before it. */
async function commitStrict(db: IDBDatabase, shell: RemovalShell, current: () => void): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    current(); const transaction = db.transaction; current(); const tx = transaction.call(db, DEVICE_SETUP_REMOVAL_STORE, 'readwrite', { durability: 'strict' }); let broken = false, error: unknown;
    const abort = (caught: unknown): void => { if (!broken) { broken = true; error = caught; } try { tx.abort(); } catch { /* retain actual terminal */ } };
    tx.onabort = () => reject(broken ? error : tx.error);
    tx.oncomplete = () => { try { current(); resolve(); } catch (caught) { reject(caught); } };
    try {
      const store = tx.objectStore(DEVICE_SETUP_REMOVAL_STORE); current(); const put = store.put; current(); const request = put.call(store, shell, REMOVED_KEY);
      request.onerror = () => abort(request.error);
    } catch (caught) { abort(caught); }
  });
}

const liveShellViews = new WeakMap<DeviceSetupRemovalShellView, { readonly shell: RemovalShell; readonly signal: AbortSignal; check(): void }>();
const nativeAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
export interface DeviceSetupRemovalShellView {
  /** Actual proof retirement synchronously revokes still-mutable child work. */
  readonly signal: AbortSignal;
  check(): void;
}
/** Names the permanent shell a removal under way left, for `withDeviceSetupRemovalShell` to prove: the one row of an existing canonical native4 Store, for exactly this
 * profile, reservation, person and device. Never creates a Store (a missing one is `absent`, its upgrade aborted). A plaintext shell alone grants nothing; the caller
 * also holds the removing stamp, the marked row and the zero-key proof. */
export async function readDeviceSetupRemovalShell(args: {
  factory: IDBFactory; expected: { readonly profile: string; readonly reservation: string; readonly person: string; readonly device: string }; check(): void;
}): Promise<RemovalShell> {
  const check = args.check; const logical = (): void => check.call(args); logical();
  const expected = args.expected; logical(); const factory = args.factory; logical();
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    logical(); const open = factory.open; logical(); const request = open.call(factory, dbName(expected.device)); let temporary: IDBDatabase | null = null, missing = false;
    request.onupgradeneeded = () => { temporary = request.result; missing = true; try { request.transaction!.abort(); } catch { /* await the open's terminal */ } };
    request.onerror = () => { try { temporary?.close(); } catch { /* the first failure is kept */ } reject(missing ? new DeviceSetupRemovalStoreHeld('absent') : request.error); };
    request.onsuccess = () => { if (missing) { try { request.result.close(); } catch { /* the first failure is kept */ } reject(new DeviceSetupRemovalStoreHeld('absent')); } else resolve(request.result); };
  });
  try {
    logical(); if (db.version !== 4 || db.objectStoreNames.length !== 1 || !db.objectStoreNames.contains(DEVICE_SETUP_REMOVAL_STORE)) held('unsupported-schema');
    let raw: unknown, read = false;
    await new Promise<void>((resolve, reject) => {
      logical(); const transaction = db.transaction; logical(); const tx = transaction.call(db, DEVICE_SETUP_REMOVAL_STORE, 'readonly'); let failed = false, failure: unknown;
      const fail = (error: unknown): void => { if (!failed) { failed = true; failure = error; } try { tx.abort(); } catch { /* await the actual terminal */ } };
      tx.onabort = () => reject(failed ? failure : tx.error);
      tx.oncomplete = () => { if (failed) reject(failure); else if (!read) reject(new DeviceSetupRemovalStoreHeld('changed-shell')); else resolve(); };
      try {
        const store = tx.objectStore(DEVICE_SETUP_REMOVAL_STORE); logical(); if (store.keyPath !== null || store.autoIncrement || store.indexNames.length) held('unsupported-schema');
        const count = store.count; logical(); const counted = count.call(store); counted.onerror = () => fail(counted.error);
        counted.onsuccess = () => { try {
          logical(); if (counted.result !== 1) held('changed-shell'); const key = store.getKey; logical(); const named = key.call(store, REMOVED_KEY); named.onerror = () => fail(named.error);
          named.onsuccess = () => { try {
            logical(); if (named.result !== REMOVED_KEY) held('changed-shell'); const get = store.get; logical(); const request = get.call(store, REMOVED_KEY); request.onerror = () => fail(request.error);
            request.onsuccess = () => { try { logical(); raw = request.result; read = true; } catch (error) { fail(error); } };
          } catch (error) { fail(error); } };
        } catch (error) { fail(error); } };
      } catch (error) { fail(error); }
    });
    if (!raw || typeof raw !== 'object') held('invalid-context');
    const purpose = Object.getOwnPropertyDescriptor(raw, 'purpose'); logical();
    const origin: Origin = purpose?.value === 'fathom-device-setup-removal' ? 'existing' : purpose?.value === 'fathom-device-setup-removal-absent' ? 'absent' : held('invalid-context');
    const shell = captureShell(raw, logical, origin);
    if (shell.profile !== expected.profile || shell.reservation !== expected.reservation || shell.person !== expected.person || shell.device !== expected.device) held('changed-shell');
    logical(); return shell;
  } finally { try { db.close(); } catch { /* a close that throws changes nothing read */ } }
}

/** Private continuous native4 proof, after independently authenticated receipt/context.
 * Caller retains actual profile/Store/key writers and returns ALL actual child work.
 * No db/tx/store escape. Retain this readonly proof through key RW erasure, subsequent
 * zero-values/grace RO, and final registry mutation. Child mutations must subscribe to
 * signal, not check only at completion. No shell/intent alone grants erasure authority. */
export async function withDeviceSetupRemovalShell<T>(args: {
  factory: IDBFactory; shell: DeviceSetupRemovalShell | DeviceSetupAbsentRemovalShell;
  check(): void; work(view: DeviceSetupRemovalShellView): Promise<T>;
}): Promise<T> {
  const check = args.check; check.call(args);
  const result = await shellOwned(args, () => check.call(args)); result.finalCheck(); check.call(args); return result.value;
}
async function shellOwned<T>(args: {
  factory: IDBFactory; shell: DeviceSetupRemovalShell | DeviceSetupAbsentRemovalShell;
  check(): void; work(view: DeviceSetupRemovalShellView): Promise<T>;
}, logical: () => void): Promise<{ value: T; finalCheck(): void }> {
  let db: IDBDatabase | null = null, tx: IDBTransaction | null = null, ended = false, changed = false, active = false, failed = false, failure: unknown;
  let workDrain: Promise<void> | null = null, result!: T;
  const controller = new AbortController();
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const base = (): void => { if (failed) throw failure; try { logical(); if (changed) held('retired'); } catch (error) { throw latch(error); } };
  const retire = (reason: unknown): void => { try { if (!nativeAborted.call(controller.signal)) controller.abort(reason); } catch (error) { latch(error); } };
  const revoke = (error: unknown): void => {
    latch(error); active = false; retire(failure);
    if (tx && !ended) { try { tx.abort(); } catch { /* retain actual native terminal and child work */ } }
  };
  const current = (): void => { try { base(); if (!active || ended) held('retired'); } catch (error) { revoke(error); throw failure; } };
  base(); const raw = args.shell; base();
  if (!raw || typeof raw !== 'object') held('invalid-context');
  const purpose = Object.getOwnPropertyDescriptor(raw, 'purpose'); base();
  if (!purpose?.enumerable || !Object.hasOwn(purpose, 'value')) held('invalid-context');
  const origin: Origin = purpose.value === 'fathom-device-setup-removal' ? 'existing' : purpose.value === 'fathom-device-setup-removal-absent' ? 'absent' : held('invalid-context');
  const shell = captureShell(raw, base, origin); base(); const factory = args.factory; base(); const work = args.work; base(); if (typeof work !== 'function') held('invalid-context');
  const view: DeviceSetupRemovalShellView = Object.freeze({ signal: controller.signal, check: current });
  liveShellViews.set(view, { shell, signal: controller.signal, check: current });
  try {
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      base(); const open = factory.open; base(); const request = open.call(factory, dbName(shell.device)); let temporary: IDBDatabase | null = null, missing = false;
      const close = (): void => { try { temporary?.close(); } catch (error) { latch(error); } };
      request.onupgradeneeded = () => { temporary = request.result; missing = true; try { base(); } catch (error) { latch(error); } try { request.transaction!.abort(); } catch (error) { latch(error); } };
      request.onerror = () => { try { base(); } catch (error) { latch(error); } close(); reject(failed ? failure : missing ? new DeviceSetupRemovalStoreHeld('absent') : request.error); };
      request.onsuccess = () => { temporary = request.result; try { base(); if (missing) held('absent'); resolve(temporary); } catch (error) { latch(error); close(); reject(failure); } };
    });
    db.onversionchange = () => { changed = true; revoke(new DeviceSetupRemovalStoreHeld('retired')); try { db?.close(); } catch (error) { latch(error); } }; base();
    if (db.version !== 4 || db.objectStoreNames.length !== 1 || !db.objectStoreNames.contains(DEVICE_SETUP_REMOVAL_STORE)) held('unsupported-schema');
    await new Promise<void>((resolve, reject) => {
      base(); const transaction = db!.transaction; base(); tx = transaction.call(db, DEVICE_SETUP_REMOVAL_STORE, 'readonly');
      let requests = 0, matched = false, started = false, workDone = false;
      const charge = (): void => { base(); if (ended || ++requests > 65536) held('scope-too-large'); };
      tx.onabort = () => { ended = true; revoke(failed ? failure : tx!.error); reject(failure); };
      tx.oncomplete = () => {
        ended = true; active = false;
        try { base(); if (!matched || !started || !workDone) held('retired'); retire(new DeviceSetupRemovalStoreHeld('retired')); base(); resolve(); }
        catch (error) { revoke(error); reject(failure); }
      };
      try {
        const store = tx.objectStore(DEVICE_SETUP_REMOVAL_STORE); base();
        if (store.keyPath !== null || store.autoIncrement || store.indexNames.length) held('unsupported-schema');
        function pump(): void {
          base(); const count = store.count; base(); charge(); const request = count.call(store, REMOVED_KEY); request.onerror = () => revoke(request.error);
          request.onsuccess = () => { try { base(); if (request.result !== 1) held('changed-shell'); if (!workDone) pump(); } catch (error) { revoke(error); } };
        }
        function start(): void {
          base(); active = true; pump();
          let finish!: () => void; workDrain = new Promise<void>(resolveDrain => { finish = resolveDrain; }); started = true;
          const fulfilled = (value: T): void => { result = value; workDone = true; active = false; retire(new DeviceSetupRemovalStoreHeld('retired')); finish(); };
          const rejected = (error: unknown): void => { workDone = true; revoke(error); finish(); };
          try { const actual = work.call(args, view); void Promise.resolve(actual).then(fulfilled, rejected); }
          catch (error) { rejected(error); }
        }
        const count = store.count; base(); charge(); const request = count.call(store); request.onerror = () => revoke(request.error);
        request.onsuccess = () => { try {
          base(); if (request.result !== 1) held('changed-shell'); const get = store.get; base(); charge(); const actual = get.call(store, REMOVED_KEY); actual.onerror = () => revoke(actual.error);
          actual.onsuccess = () => { try { base(); const found = captureShell(actual.result, base, origin); if (fields.some(field => found[field] !== shell[field])) held('changed-shell'); matched = true; start(); } catch (error) { revoke(error); } };
        } catch (error) { revoke(error); } };
      } catch (error) { revoke(error); }
    });
  } catch (error) { revoke(error); }
  finally {
    active = false; retire(failed ? failure : new DeviceSetupRemovalStoreHeld('retired'));
    if (workDrain) await workDrain;
    try { db?.close(); } catch (error) { latch(error); } db = null;
  }
  if (!failed) { try { base(); } catch (error) { latch(error); } }
  if (failed) throw failure; return { value: result, finalCheck: base };
}

/** Branded live native proof only. A copied/forged readonly view cannot authorize a child
 * mutation. Exact bindings still require independent protected receipt/image ownership. */
export function checkDeviceSetupRemovalShell(view: DeviceSetupRemovalShellView, expected: DeviceSetupRemovalShell | DeviceSetupAbsentRemovalShell, check: () => void): AbortSignal {
  check(); const retained = liveShellViews.get(view); check(); if (!retained) held('invalid-context'); retained.check();
  if (!expected || typeof expected !== 'object') held('invalid-context');
  const purpose = Object.getOwnPropertyDescriptor(expected, 'purpose'); check(); if (!purpose?.enumerable || !Object.hasOwn(purpose, 'value')) held('invalid-context');
  const origin: Origin = purpose.value === 'fathom-device-setup-removal' ? 'existing' : purpose.value === 'fathom-device-setup-removal-absent' ? 'absent' : held('invalid-context');
  const owned = captureShell(expected, check, origin); if (fields.some(field => owned[field] !== retained.shell[field])) held('changed-shell');
  retained.check(); check(); return retained.signal;
}
