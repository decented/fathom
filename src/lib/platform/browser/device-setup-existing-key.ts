import type { KeyStore } from '../../core/ports';
import { OpeningScope } from '../../core/opening';
import { captureDeviceSetupTargetRoots } from '../../core/sync/device-setup-target-overlap';
import { DeviceSetupTargetRootWriteHeld, writeDeviceSetupTargetRootPrefix, type DeviceSetupTargetRootPrefixAdmission } from '../../core/sync/device-setup-target-root-write';
import type { DeviceSetupTargetRetirementAdmission } from '../../core/sync/device-setup-target-retirement';
import { GRACE_STORE, KEYS_DB, VALUES_STORE, type StringSlots } from './keystore-storage';

export class DeviceSetupExistingKeyHeld extends Error {
  constructor() { super('Existing device setup key state cannot be admitted'); this.name = 'DeviceSetupExistingKeyHeld'; }
}
function held(): never { throw new DeviceSetupExistingKeyHeld(); }
const wipe = (bytes: Uint8Array): void => { Uint8Array.prototype.fill.call(bytes, 0); };
const byteLength = (bytes: Uint8Array): number => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(bytes) as number;

/** Initial pending profiles are grace-only. Inspect raw wrapping names without probe/repair.
 * An unknown/PIN/biometric footprint is retained and held, never downgraded or erased. */
function wrapping(strings: StringSlots, profile: string, check: () => void): void {
  const slots = strings as StringSlots & { readonly length: number; key(index: number): string | null };
  check(); if (typeof slots.key !== 'function') held(); const count = slots.length; check();
  if (!Number.isSafeInteger(count) || count < 0 || count > 8192) held();
  const prefix = 'fathom-' + profile + '.', expected = new Map([[prefix + 'deviceSetupIncarnation', 'v1'], [prefix + 'method', 'grace']]);
  let units = 0; const found = new Set<string>();
  for (let index = 0; index < count; index++) {
    check(); const name = slots.key(index); check(); if (typeof name !== 'string' || name.length > 1024 || (units += name.length) > 4 * 1024 * 1024) held();
    if (!name.startsWith(prefix)) continue;
    if (found.has(name) || !expected.has(name)) held(); found.add(name);
    const value = slots.getItem(name); check(); if (value !== expected.get(name)) held();
  }
  if (slots.length !== count || found.size !== expected.size) held(); check();
}

/** Open only an existing canonical global key DB. A missing DB upgrade is aborted.
 * Retain this handle through the whole callback so deletion/upgrades cannot silently recreate it. */
async function existing(factory: IDBFactory, profile: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(KEYS_DB); let failed = false, failure: unknown, temporary: IDBDatabase | null = null;
    request.onupgradeneeded = () => { temporary = request.result; failed = true; failure = new DeviceSetupExistingKeyHeld(); try { request.transaction!.abort(); } catch (error) { failure = error; } };
    request.onerror = () => { temporary?.close(); reject(failed ? failure : request.error ?? new DeviceSetupExistingKeyHeld()); };
    request.onsuccess = () => {
      const db = request.result;
      try {
        if (failed || db.version !== 1 || db.objectStoreNames.length !== 2 || !db.objectStoreNames.contains(VALUES_STORE) || !db.objectStoreNames.contains(GRACE_STORE)) held();
        const tx = db.transaction([VALUES_STORE, GRACE_STORE], 'readonly'); let present = false;
        tx.oncomplete = () => { if (failed || !present) { db.close(); reject(failed ? failure : new DeviceSetupExistingKeyHeld()); } else resolve(db); };
        tx.onabort = () => { db.close(); reject(failed ? failure : tx.error ?? new DeviceSetupExistingKeyHeld()); };
        try {
          for (const name of [VALUES_STORE, GRACE_STORE]) { const store = tx.objectStore(name); if (store.keyPath !== null || store.autoIncrement || store.indexNames.length) held(); }
          const prefix = profile + '/', cursor = tx.objectStore(VALUES_STORE).openKeyCursor(IDBKeyRange.lowerBound(prefix));
          cursor.onsuccess = () => { present = typeof cursor.result?.key === 'string' && cursor.result.key.startsWith(prefix); };
        } catch (error) { failed = true; failure = error; tx.abort(); }
      } catch (error) { db.close(); reject(error); }
    };
  });
}
export interface ExistingKeyOwner {
  addMetadataKey(db: IDBDatabase, bytes: Uint8Array, added: () => void, check: () => void): Promise<void>;
  profileId: string; idb: IDBFactory; strings: StringSlots; readOnly?: boolean;
  check(): void; empty(): boolean; unlock(db: IDBDatabase, check: () => void): Promise<void>; values(db: IDBDatabase, check: () => void): KeyStore; drop(): void;
}

/** Called under actual native writer, instance queue, key-state and key-I/O locks.
 * This never creates, repairs or destroys a namespace. Only caller-requested scoped writes mutate
 * admitted protected values; ownership/proof of pending profile state remains the app's job. */
export function withExistingDeviceSetupKey<T>(work: (scope: KeyStore) => Promise<T>, owner: ExistingKeyOwner): Promise<T> {
  return runExistingDeviceSetupKey(scope => work(scope), owner);
}
/** Initial creation continuation only. Caller must prove exact bootstrap/registry ownership
 * and native Store absence before addition; this capability grants neither proof nor migration. */
export interface DeviceSetupInitialMetadataKeyScope extends KeyStore {
  /** Actual active key owner, failure and incarnation guard; capture before provider work. */
  check(): void;
  addMetadataKey(bytes: Uint8Array, added: () => void): Promise<void>;
}
export function withExistingDeviceSetupInitialMetadataKey<T>(work: (scope: DeviceSetupInitialMetadataKeyScope) => Promise<T>, owner: ExistingKeyOwner): Promise<T> {
  owner.check(); if (owner.readOnly !== true) held();
  return runExistingDeviceSetupKey((_private, readonlyScope, _drain, _retire, check, addMetadataKey) =>
    work(Object.freeze({ ...readonlyScope, check, addMetadataKey })), owner);
}
/** Keep actual existing state/I/O locks through readonly proof retirement, abandoned reads,
 * closing Store parity and the caller's exact native metadata transaction promise. */
export function withExistingDeviceSetupRetirement(args: DeviceSetupTargetRetirementAdmission, owner: ExistingKeyOwner): Promise<void> {
  owner.check(); const inspect = args.inspect; owner.check(); const commit = args.commit; owner.check();
  if (typeof inspect !== 'function' || typeof commit !== 'function' || owner.readOnly !== true) held();
  return runExistingDeviceSetupKey(async (_privateScope, readonlyScope, drain, retire, check) => {
    await inspect.call(args, readonlyScope); check(); retire();
    await drain(); check();
    await commit.call(args, check); check();
    await drain(); check();
  }, owner);
}
export async function withExistingDeviceSetupRootPrefix(args: DeviceSetupTargetRootPrefixAdmission, owner: ExistingKeyOwner) {
  let attemptedWrites = 0, acknowledgedWrites = 0;
  try { return await runExistingDeviceSetupKey(async (privateScope, readOnlyScope, drain) => {
    const resources = new OpeningScope();
    const current = (): void => { args.scope.check(); args.check(); args.scope.check(); };
    try {
      current(); const inspect = args.inspect; current();
      const supplied = await inspect.call(args, readOnlyScope); current();
      const roots = captureDeviceSetupTargetRoots(supplied, resources, current);
      await drain(); current();
      try {
        const progress = await writeDeviceSetupTargetRootPrefix({ frontier: roots, keyStore: privateScope, reads: args.reads, scope: args.scope, check: current });
        attemptedWrites = progress.attemptedWrites; acknowledgedWrites = progress.acknowledgedWrites; return progress;
      } catch (error) {
        if (error instanceof DeviceSetupTargetRootWriteHeld) { attemptedWrites = error.attemptedWrites; acknowledgedWrites = error.acknowledgedWrites; }
        throw error;
      }
    } finally { resources.cancel(); }
  }, owner); }
  catch (error) { throw new DeviceSetupTargetRootWriteHeld(error instanceof DeviceSetupTargetRootWriteHeld ? error.cause : error, attemptedWrites, acknowledgedWrites); }
}
async function runExistingDeviceSetupKey<T>(work: (scope: KeyStore, readOnlyScope: KeyStore, drain: () => Promise<void>, retireReadOnly: () => void, check: () => void, addMetadataKey: DeviceSetupInitialMetadataKeyScope['addMetadataKey']) => Promise<T>, owner: ExistingKeyOwner): Promise<T> {
  let active = false, failed = false, failure: unknown, opened: IDBDatabase | null = null, changed = false, adopted = false;
  const pending = new Set<Promise<unknown>>(), reads = new Set<Uint8Array>(); let value!: T; let values: KeyStore;
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const check = (): void => { owner.check(); if (failed) throw failure; if (changed) held(); };
  const current = (): void => { check(); if (!active) held(); };
  function track<R>(run: () => Promise<R>): Promise<R> {
    let resolve!: (value: R) => void, reject!: (error: unknown) => void;
    const operation = new Promise<R>((yes, no) => { resolve = yes; reject = no; }); pending.add(operation);
    void operation.then(() => pending.delete(operation), error => { latch(error); pending.delete(operation); });
    try { current(); run().then(resolve, reject); } catch (error) { reject(error); }
    return operation.then(result => { current(); return result; }).catch(error => { throw latch(error); });
  }
  function refuseReadOnly(): Promise<never> {
    let failure: unknown;
    try { current(); held(); } catch (error) { failure = latch(error); }
    const rejected = Promise.reject(failure); void rejected.catch(() => {}); return rejected;
  }
  const scope: KeyStore = Object.freeze({
    get(name: string) { return track(async () => { const bytes = await values.get(name); if (bytes !== null) reads.add(bytes); current(); return bytes; }); },
    put(name: string, bytes: Uint8Array) { if (owner.readOnly) return refuseReadOnly(); return track(async () => {
      if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected key bytes');
      const copy = new Uint8Array(byteLength(bytes)); Uint8Array.prototype.set.call(copy, bytes);
      try { await values.put(name, copy); current(); } finally { wipe(copy); }
    }); },
    delete(name: string) { if (owner.readOnly) return refuseReadOnly(); return track(async () => { await values.delete(name); current(); }); },
  });
  // This view remains read-only even after admission returns and the private writer starts.
  // Caught, abandoned and reentrant put/delete attempts synchronously poison the same owner.
  let readOnlyActive = true;
  const readOnlyScope: KeyStore = Object.freeze({ get: (name: string) => readOnlyActive ? scope.get(name) : refuseReadOnly(), put: refuseReadOnly, delete: refuseReadOnly });
  let metadataAttempted = false;
  const addMetadataKey: DeviceSetupInitialMetadataKeyScope['addMetadataKey'] = (bytes, added) => {
    let copy: Uint8Array | null = null;
    try {
      current(); if (metadataAttempted) held(); metadataAttempted = true;
      if (!owner.readOnly || typeof added !== 'function' || !(bytes instanceof Uint8Array) || byteLength(bytes) !== 32) held();
      copy = new Uint8Array(32); reads.add(copy); Uint8Array.prototype.set.call(copy, bytes); current();
    } catch (error) { if (copy) wipe(copy); const rejected = Promise.reject(latch(error)); void rejected.catch(() => {}); return rejected; }
    const owned = copy;
    return track(async () => {
      try { const add = owner.addMetadataKey; current(); await add.call(owner, opened!, owned, added, current); current(); }
      finally { wipe(owned); }
    });
  };
  const retireReadOnly = (): void => { current(); readOnlyActive = false; };
  const drain = async (): Promise<void> => { while (pending.size) await Promise.allSettled([...pending]); current(); };
  try {
    check(); if (!/^[0-9a-f]{32}$/.test(owner.profileId) || !owner.empty()) held();
    wrapping(owner.strings, owner.profileId, check); opened = await existing(owner.idb, owner.profileId); check();
    opened.onversionchange = () => { changed = true; opened?.close(); };
    wrapping(owner.strings, owner.profileId, check); adopted = true; await owner.unlock(opened, check); check(); wrapping(owner.strings, owner.profileId, check);
    values = owner.values(opened, current); check();
    active = true; try { value = await work(scope, readOnlyScope, drain, retireReadOnly, current, addMetadataKey); } finally { active = false; }
  } catch (error) { latch(error); }
  finally {
    active = false; while (pending.size) await Promise.allSettled([...pending]);
    for (const bytes of reads) wipe(bytes); reads.clear();
    if (!failed) { try { check(); wrapping(owner.strings, owner.profileId, check); } catch (error) { latch(error); } }
    if (adopted) owner.drop(); opened?.close();
  }
  if (failed) throw failure; return value;
}
