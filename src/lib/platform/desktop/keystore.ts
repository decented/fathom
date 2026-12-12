import type { GraceKeyRecord } from 'keystore-kit';
import type { Locks } from '../../core/ports';
import { profileKeyStore, profileNamespace, type ProfileKeyStore, type DeviceSetupExistingKeyStore } from '../browser/keystore';
import { GRACE_STORE, KEYS_DB, idbGraceSlots, openKeysDb, type ExistingGraceSlots, type GraceSlots, type StringSlots } from '../browser/keystore-storage';
import { desktopDeviceSetupStrings, type DesktopDeviceSetupStrings } from './device-setup-wrapping';
import { DESKTOP_GRACE_MARKER, WRAPPING_SUFFIXES, desktopSlot, desktopVaultImage, type DesktopVault, type DesktopGraceReference, type DesktopVaultStatus } from './vault';

function named(name: string): Error { return Object.assign(new Error('Native wrapping operation could not complete'), { name }); }

export type DesktopKeyStore = ProfileKeyStore & DeviceSetupExistingKeyStore;

/** The Android pattern (platform/android/keystore.ts) on the desktop shell: the tested value encryption and PIN implementation stay; only the wrapping storage
 * changes, to one keychain-sealed image per profile in the shell's vault. The additional observed lock owns hydration, JS work and actual native commits. */
export function desktopProfileKeyStore(args: { profileId: string; idb: IDBFactory; locks: Locks; vault: DesktopVault }): DesktopKeyStore {
  const namespace = profileNamespace(args.profileId), slots = new Map<string, string>();
  const handles = idbGraceSlots(args.idb);
  let ready = false, dirty = false, revision = '0', grace: DesktopGraceReference | null = null, unopenable = false, tombstoned = false;
  let epoch = 0, poisoned = false, failure: unknown, destroyed = false, strict = false;
  const check = (): void => { if (poisoned) throw failure; if (destroyed) throw named('Destroyed'); };
  // The slots of the image loaded under the vault lock, enumerable like localStorage: the strict device set-up proofs read the whole namespace.
  const strings: StringSlots & { readonly length: number; key(index: number): string | null } = {
    getItem: name => slots.get(desktopSlot(namespace, name)) ?? null,
    setItem(name, value) { desktopSlot(namespace, name); if (value.length > 8192) throw new TypeError('Native wrapping value too large'); slots.set(name, value); dirty = true; },
    removeItem(name) { desktopSlot(namespace, name); dirty = slots.delete(name) || dirty; },
    get length() { return slots.size; },
    key: index => Number.isSafeInteger(index) && index >= 0 && index < slots.size ? [...slots.keys()][index]! : null,
  };
  const handleSlot = (id: string) => handles.slot(`desktop-v1/${namespace}/${id}`);
  // Made after the first image load: the value keystore reads the device set-up stamp once, when it is made.
  let inner: ReturnType<typeof profileKeyStore> | null = null;
  async function flush(): Promise<void> {
    if (!dirty) return;
    check();
    try {
      const result = await args.vault.commit({ profile: args.profileId, revision, slots: Object.fromEntries(slots), grace });
      if (!result || !/^[a-f0-9]{32}$/.test(result.revision) || result.revision === revision) throw new TypeError('Invalid native commit receipt');
      revision = result.revision; dirty = false;
    } catch (error) {
      // The native write may already be durable. Neither retry it nor erase its
      // staged handle; the next process reads the actual committed image.
      poisoned = true; failure = error; inner?.lock(); throw error;
    }
  }
  const nativeGrace: GraceSlots & ExistingGraceSlots = {
    // The strict device set-up read (device-setup-existing-key-io.ts): the handle through the caller's own open `fathom-keys` handle, never a new one.
    async getExisting(own, db) {
      if (own !== namespace) throw new TypeError('Invalid native grace namespace');
      if (grace === null) return null;
      const record = await handles.getExisting(`desktop-v1/${namespace}/${grace.id}`, db);
      if (!record || record.wrapped !== DESKTOP_GRACE_MARKER) throw named('KeyLost');
      return { handle: record.handle, wrapped: grace.wrapped };
    },
    slot(own) {
    if (own !== namespace) throw new TypeError('Invalid native grace namespace');
    return {
      async get() {
        if (grace === null) return null;
        const record = await handleSlot(grace.id).get();
        if (!record || record.wrapped !== DESKTOP_GRACE_MARKER) throw named('KeyLost');
        return { handle: record.handle, wrapped: grace.wrapped };
      },
      async save(record: GraceKeyRecord) {
        const id = crypto.randomUUID().replaceAll('-', ''), previous = grace;
        // Stage a new handle under a fresh name before publishing its matching
        // ciphertext. A crash leaves the old pair intact or the new pair whole.
        await handleSlot(id).save({ handle: record.handle, wrapped: DESKTOP_GRACE_MARKER });
        grace = { id, wrapped: record.wrapped }; dirty = true;
        await flush();
        // The image no longer names the old handle, so one left behind opens nothing: a failed removal must not turn a PIN that landed into a failure.
        if (previous) await handleSlot(previous.id).clear().catch(() => undefined);
      },
      async clear() {
        // PIN metadata must reach disk before its previous grace pair is lost.
        const previous = grace;
        grace = null; dirty = previous !== null || dirty;
        await flush();
        // The image no longer names the old handle, so one left behind opens nothing: a failed removal must not turn a PIN that landed into a failure.
        if (previous) await handleSlot(previous.id).clear().catch(() => undefined);
      },
    };
  } };
  // WebAuthn PRF is browser-only (spec 14 §5): the shell's custom scheme is no web domain. The rp is never used with the provider absent.
  const made = (): ReturnType<typeof profileKeyStore> => inner ??= profileKeyStore({ profileId: args.profileId, idb: args.idb, locks: args.locks, strings, grace: nativeGrace, rp: { rpId: 'localhost', rpName: 'Fathom' } });
  async function run<T>(body: (keys: ReturnType<typeof profileKeyStore>) => Promise<T>, capturedEpoch = epoch, destroying = false, writing = false): Promise<T> {
    check();
    return args.locks.withLock(`fathom-desktop-vault-${args.profileId}`, async () => {
      check();
      if (!destroying && epoch !== capturedEpoch) throw named('Locked');
      let image;
      unopenable = false; tombstoned = false;
      try { image = desktopVaultImage(namespace, await args.vault.load({ profile: args.profileId })); }
      catch (error) {
        inner?.lock();
        // A profile whose key is lost or whose image is corrupt can still be destroyed (the forgotten-lock re-key removes exactly such a
        // profile): its wrapping is unknown, so the destroy runs over empty slots and asks the shell to destroy the image as unopenable. A destroy repeated
        // after a crash finds the shell's tombstone: it finishes what is left here, then says Destroyed.
        // For anything but a destroy, an image with bad bytes reads as a lost key (15 §4): both are put right the same way, by signing in again, and the screens offer that route
        // only for a lost key. It grants nothing: a destroy reads the real cause above, and the shell looks again before it acts.
        if (!destroying && error instanceof Error && error.name === 'Corrupt') throw named('KeyLost');
        if (!destroying || !(error instanceof Error) || (error.name !== 'KeyLost' && error.name !== 'Corrupt' && error.name !== 'Destroyed')) throw error;
        unopenable = true; tombstoned = error.name === 'Destroyed'; image = { revision: '0', slots: {}, grace: null };
        // A value keystore made over the image while it opened read its stamp; nothing of the image is known now, so a new one is made over empty slots.
        inner = null;
      }
      check();
      if (!destroying && epoch !== capturedEpoch) throw named('Locked');
      slots.clear(); for (const [name, value] of Object.entries(image.slots)) slots.set(name, value);
      revision = image.revision; grace = image.grace; dirty = false; ready = true;
      const keys = made();
      let result!: T, failed = false, first: unknown;
      try { result = await body(keys); } catch (error) { failed = true; first = error; }
      // Persist known intermediate effects even when an ordinary operation
      // failed. Native commit uncertainty poisons this instance permanently.
      try { await flush(); } catch (error) { if (!failed) { failed = true; first = error; } }
      if (failed) throw first;
      // What a lock can overtake here. A read or an unlock hands out a key or says the store is open, so one a lock overtook ends Locked: no value and no "unlocked" leaves after a lock, and a value it had already opened is zeroed, as the browser store does.
      // A write is told as it went (`writing`): nothing after its body touches a key, the checks that stop a write sit before its transaction in the value keystore, and a transaction
      // under way lands whatever a lock does. So a `put` or `delete` that settles after a lock has landed, and one refused `Locked` stored nothing, as in the browser store (15 §3). A PIN call is checked at its start only: once under way it lands. `createWithKey` and a first unlock keep the check, so they can end `Locked` with the image stored.
      if (!destroying && !writing) { try { check(); if (epoch !== capturedEpoch) throw named('Locked'); } catch (e) { if (result instanceof Uint8Array) result.fill(0); throw e; } }
      return result;
    });
  }
  const writes = <T>(body: (keys: ReturnType<typeof profileKeyStore>) => Promise<T>): Promise<T> => run(body, epoch, false, true);
  function bytes<T>(input: Uint8Array, body: (copy: Uint8Array) => Promise<T>, writing = false): Promise<T> {
    if (!(input instanceof Uint8Array)) return Promise.reject(new TypeError('Expected key bytes'));
    const size = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(input) as number;
    const copy = new Uint8Array(size); Uint8Array.prototype.set.call(copy, input);
    return run(() => body(copy), epoch, false, writing).finally(() => copy.fill(0));
  }
  function io<T>(body: () => Promise<T>): Promise<T> {
    try {
      check(); if (inner === null || inner.isLocked()) throw named('Locked');
      // A strict device set-up scope holds the vault lock through its callback: ordinary I/O meanwhile is Busy, as in the browser, never a deadlock.
      if (strict) throw named('Busy');
      return body();
    } catch (error) { return Promise.reject(error); }
  }
  /** A strict device set-up method of the value keystore, run under the vault lock over the image just loaded (see `deviceSetup` below). */
  function strictly<T>(body: (keys: ReturnType<typeof profileKeyStore>) => Promise<T>): Promise<T> {
    // One strict scope at a time per KeyStore, refused before the vault lock (a nested one would wait for its own holder).
    if (strict) return Promise.reject(named('Busy'));
    return run(async keys => {
      if (strict) throw named('Busy');
      strict = true;
      try {
        const result = await body(keys);
        // No other writer, for a scope that wrote nothing too (no commit would have compared the revision): a commit an earlier page left queued could land under this lock.
        if (!dirty) {
          const after = desktopVaultImage(namespace, await args.vault.load({ profile: args.profileId }));
          if (after.revision !== revision) throw named('Busy');
        }
        return result;
      } finally { strict = false; }
    });
  }
  // A key bytes argument of a strict method is copied before the vault lock is awaited, as `bytes` does.
  function fresh<T>(input: Uint8Array, work: Parameters<ProfileKeyStore['withFreshDeviceSetupKey']>[1], logical: () => void): Promise<T> {
    if (!(input instanceof Uint8Array)) return Promise.reject(new TypeError('Expected key bytes'));
    const size = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(input) as number;
    const copy = new Uint8Array(size); Uint8Array.prototype.set.call(copy, input);
    return strictly(async keys => {
      // A fresh key is fresh: the namespace has never been written natively (revision "0", which also excludes a destroyed one, refused at load),
      // and no grace handle of it is staged in `fathom-keys`. The value keystore then probes its rows and slots under its own locks as in a browser.
      if (revision !== '0' || slots.size !== 0 || grace !== null || await stagedHandles()) throw Object.assign(new Error('Device setup key namespace already exists'), { name: 'DeviceSetupKeyCollision' });
      // Durable before anything relies on it (02 §3): `setupGrace` commits the stamp and the grace reference, then stages `method`, and `work` reserves the registry row
      // and preserves the profile. A kill in `work` must find a whole image, or the reservation it left could never be opened or removed.
      const durably = async (scope: Parameters<typeof work>[0]): Promise<T> => { await flush(); return await work(scope) as T; };
      return keys.withFreshDeviceSetupKey(copy, durably as never, logical) as Promise<T>;
    }).finally(() => copy.fill(0));
  }
  async function clearHandles(): Promise<void> {
    const db = await openKeysDb(args.idb);
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(GRACE_STORE, 'readwrite', { durability: 'strict' });
        tx.objectStore(GRACE_STORE).delete(IDBKeyRange.bound(`desktop-v1/${namespace}/`, `desktop-v1/${namespace}0`, false, true));
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error('Native grace handle removal aborted'));
      });
    } finally { db.close(); }
  }
  /** Whether `fathom-keys` holds any grace handle of this namespace. A missing database is created by nothing here: its upgrade is aborted. */
  function stagedHandles(): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      const request = args.idb.open(KEYS_DB); let missing = false;
      request.onupgradeneeded = () => { missing = true; request.transaction!.abort(); };
      request.onerror = () => { if (missing) resolve(false); else reject(request.error ?? new Error('Native grace handle probe failed')); };
      request.onsuccess = () => {
        const db = request.result;
        try {
          const tx = db.transaction(GRACE_STORE, 'readonly');
          const counted = tx.objectStore(GRACE_STORE).count(IDBKeyRange.bound(`desktop-v1/${namespace}/`, `desktop-v1/${namespace}0`, false, true));
          tx.oncomplete = () => { db.close(); resolve(counted.result > 0); };
          tx.onabort = () => { db.close(); reject(tx.error ?? new Error('Native grace handle probe aborted')); };
        } catch (error) { db.close(); reject(error); }
      };
    });
  }
  return {
    profileId: args.profileId,
    isLocked: () => inner === null || inner.isLocked(),
    isProtected: () => { check(); return !ready || inner === null || inner.isProtected(); },
    lock() { epoch++; inner?.lock(); },
    profileKeyCopy() { check(); if (inner === null) throw named('Locked'); return inner.profileKeyCopy(); },
    keyState: () => run(keys => keys.keyState()),
    unlockGrace: () => run(keys => keys.unlockGrace()),
    unlockPin: pin => run(keys => keys.unlockPin(pin)),
    unlockWithKey: key => bytes(key, copy => made().unlockWithKey(copy)),
    createWithKey: key => bytes(key, copy => made().createWithKey(copy)),
    get: name => io(() => run(keys => keys.get(name))),
    put: (name, value) => io(() => bytes(value, copy => made().put(name, copy), true)),
    delete: name => io(() => writes(keys => keys.delete(name))),
    setPin: (secret, kind) => writes(keys => keys.setPin(secret, kind)),
    changePin: (current, next, kind) => writes(keys => keys.changePin(current, next, kind)),
    clearPin: () => writes(keys => keys.clearPin()),
    // The operating system's own prompt comes with a later task (spec 14 §5); none on Linux.
    biometricAvailable: async () => false,
    biometricEnabled: () => false,
    enableBiometric: async () => ({ ok: false, reason: 'unavailable' }),
    unlockBiometric: async () => false, disableBiometric: async () => undefined, takeBiometricStop: () => null,
    destroy: () => run(async keys => {
      if (unopenable) {
        // The load said this image cannot be opened, which a keychain failing for now must not be able to say for good. So the shell looks again, and only
        // when it agrees (its tombstone is then durable) do the sealed values go: a refusal here has changed nothing, and the next open reads the profile as it was.
        if (!tombstoned) {
          // A refusal leaves the image as it was, so the value keystore made over empty slots must not outlive this call: the next call makes one over the real image.
          try { await args.vault.destroy({ profile: args.profileId, revision: null }); } catch (error) { inner = null; throw error; }
        }
        // An unopenable image is never committed over: nothing of it was read, so there is nothing to keep.
        try { await keys.destroy(); } finally { dirty = false; }
      } else {
        await keys.destroy();
        await flush();
        try { await args.vault.destroy({ profile: args.profileId, revision }); }
        catch (error) { poisoned = true; failure = error; throw error; }
      }
      destroyed = true;
      // Whichever handles the image no longer names (an unopenable image's, a crash's staged one). They open nothing without it, so a failure here changes no answer.
      await clearHandles().catch(() => undefined);
      if (tombstoned) throw named('Destroyed');
    }, epoch, true),
    // Strict device set-up (spec 02 §3): the value keystore's own proofs, run while the vault lock holds the image they read. Its slots are the
    // image's (enumerable, `strings` above) and its grace pair the image's reference plus the staged handle (`getExisting` above), so "this
    // profile's scope, no other writer" is the vault lock plus the shell's compare-and-set on the revision at every commit.
    withFreshDeviceSetupKey: (key, work, logical) => fresh(key, work, logical),
    withExistingDeviceSetupReadKey: (work, logical) => strictly(keys => keys.withExistingDeviceSetupReadKey(work, logical)),
    withExistingDeviceSetupKey: (work, logical) => strictly(keys => keys.withExistingDeviceSetupKey(work, logical)),
    withExistingDeviceSetupRootPrefix: admission => strictly(keys => keys.withExistingDeviceSetupRootPrefix(admission)),
    withExistingDeviceSetupInitialMetadataKey: (work, logical) => strictly(keys => keys.withExistingDeviceSetupInitialMetadataKey(work, logical)),
    withExistingDeviceSetupRetirement: admission => strictly(keys => keys.withExistingDeviceSetupRetirement(admission)),
  };
}

/** Where a profile's key wrapping lives on the desktop. */
export type DesktopWrapping = 'keychain' | 'browser';

/** A store that refuses everything with `name`: a profile this app must not open now (see `desktopKeyStores`). Nothing is read or written. */
function refusing(profileId: string, name: string): DesktopKeyStore {
  const no = (): Promise<never> => Promise.reject(named(name));
  return {
    profileId, isLocked: () => true, isProtected: () => true, lock() {}, profileKeyCopy: () => { throw named('Locked'); },
    keyState: no, unlockGrace: no, unlockPin: no, unlockWithKey: no, createWithKey: no, get: no, put: no, delete: no, setPin: no, changePin: no, clearPin: no,
    biometricAvailable: async () => false, biometricEnabled: () => false, enableBiometric: async () => ({ ok: false, reason: 'unavailable' }), unlockBiometric: async () => false, disableBiometric: async () => undefined, takeBiometricStop: () => null,
    destroy: no,
    withFreshDeviceSetupKey: no, withExistingDeviceSetupReadKey: no, withExistingDeviceSetupKey: no, withExistingDeviceSetupRootPrefix: no,
    withExistingDeviceSetupInitialMetadataKey: no, withExistingDeviceSetupRetirement: no,
  };
}

/** Whether the webview's localStorage holds keystore-kit wrapping slots of the profile (a profile made with the browser keystore). */
export function hasBrowserWrapping(strings: Pick<Storage, 'getItem'>, profileId: string): boolean {
  const namespace = profileNamespace(profileId);
  for (const suffix of WRAPPING_SUFFIXES) if (strings.getItem(`${namespace}.${suffix}`) !== null) return true;
  return false;
}

/**
 * The desktop's per-profile choice (spec 14 §5, plan M5 task 3). A profile's wrapping stays where it was made, and the two are never mixed without a migration:
 *  - a vault file in the shell's data directory means the keychain: the profile opens only through the vault, and while no keychain answers it refuses with
 *    `KeychainUnavailable` (nothing falls back to the browser for it);
 *  - keystore-kit slots in the webview's localStorage mean the browser keystore (PIN only, as on the web), even after a keychain appears later;
 *  - a profile with neither is new: the keychain when one answered at start, else the browser keystore;
 *  - both at once is refused with `KeychainMismatch`;
 *  - when the shell's vault could not be asked at all (`status` null), every profile is refused with `KeychainUnavailable`, so a missing answer never reads as
 *    "no wrapping" (which would offer the re-key of a profile whose keys are fine).
 * The choice is made once per profile, until `refresh` (Try again on a keychain refusal) drops the status and that profile's choice and asks `ask` again. A set-up step asks again by
 * `askUnanswered`, which only ever leaves `unknown`, so it can't change a choice a proof is running under.
 */
export function desktopKeyStores(args: {
  status: DesktopVaultStatus | null;
  /** Asks the shell for the status again (with the start-up wait). Without it `refresh` keeps the status it has. */
  ask?: () => Promise<DesktopVaultStatus | null>;
  strings: Pick<Storage, 'getItem'>;
  vault: DesktopVault;
  browser: (profileId: string) => DesktopKeyStore;
}): { store(args: { profileId: string; idb: IDBFactory; locks: Locks }): DesktopKeyStore; wrapping(profileId: string): DesktopWrapping | null; refresh(profileId: string): Promise<void>;
  /** A set-up step is starting (02 §3, 14 §5): asks `ask` again if the shell's last word on this profile was no answer; with no profile, if it has given none (a new device's id isn't made yet). Anything chosen, a mismatch too, stays as it is, and asks nothing. */
  askUnanswered(profileId?: string): Promise<void>;
  /** The strict device set-up proofs' `strings` port (device-setup-wrapping.ts), which asks this same choice per profile. `browser` is the webview's localStorage. */
  deviceSetupStrings(locks: Locks, browser: DesktopDeviceSetupStrings): DesktopDeviceSetupStrings } {
  const chosen = new Map<string, DesktopWrapping | 'mismatch' | 'unknown'>();
  let status = args.status, native = new Set(status?.profiles ?? []);
  const choose = (profileId: string): DesktopWrapping | 'mismatch' | 'unknown' => {
    let choice = chosen.get(profileId);
    if (choice) return choice;
    profileNamespace(profileId);
    const inVault = native.has(profileId), inBrowser = hasBrowserWrapping(args.strings, profileId);
    choice = status === null ? 'unknown' : inVault && inBrowser ? 'mismatch' : inVault ? 'keychain' : inBrowser ? 'browser' : status.keychain ? 'keychain' : 'browser';
    chosen.set(profileId, choice);
    return choice;
  };
  return {
    store({ profileId, idb, locks }) {
      const choice = choose(profileId);
      if (choice === 'keychain') return desktopProfileKeyStore({ profileId, idb, locks, vault: args.vault });
      if (choice === 'browser') return args.browser(profileId);
      return refusing(profileId, choice === 'mismatch' ? 'KeychainMismatch' : 'KeychainUnavailable');
    },
    wrapping(profileId) { const choice = choose(profileId); return choice === 'keychain' || choice === 'browser' ? choice : null; },
    deviceSetupStrings: (locks, browser) => desktopDeviceSetupStrings({ vault: args.vault, locks, browser, choice: choose }),
    async refresh(profileId) {
      if (args.ask) { status = await args.ask(); native = new Set(status?.profiles ?? []); }
      chosen.delete(profileId);
    },
    async askUnanswered(profileId) {
      if (profileId === undefined ? status !== null : choose(profileId) !== 'unknown') return;
      if (args.ask) { status = await args.ask(); native = new Set(status?.profiles ?? []); }
      // Looked at again after the wait: an answer that came in the meantime may have chosen, and a proof may be running under it.
      if (profileId !== undefined && chosen.get(profileId) === 'unknown') chosen.delete(profileId);
    },
  };
}
