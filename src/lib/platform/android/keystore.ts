import type { GraceKeyRecord } from 'keystore-kit';
import type { Locks } from '../../core/ports';
import { profileKeyStore, profileNamespace, type BiometricResult, type ProfileKeyStore, type DeviceSetupExistingKeyStore } from '../browser/keystore';
import { GRACE_STORE, KEYS_DB, idbGraceSlots, openKeysDb, type ExistingGraceSlots, type GraceSlots, type StringSlots } from '../browser/keystore-storage';
import { CREDENTIAL_ID, ENCRYPTED_KEY, keyForBridge, keyFromBridge, type AndroidBiometric, type BiometricStop, type BiometricWords } from './biometric';
import { ANDROID_GRACE_MARKER, androidSlot, androidVaultImage, type AndroidVault, type AndroidGraceReference } from './vault';

function named(name: string): Error { return Object.assign(new Error('Native wrapping operation could not complete'), { name }); }

/** Retain the tested value encryption and PIN implementation. Only its wrapping
 * storage changes: one atomic Android-Keystore-sealed image per profile. The
 * additional observed lock owns hydration, JS work and actual native commits. */
export function androidProfileKeyStore(args: { profileId: string; idb: IDBFactory; locks: Locks; vault: AndroidVault; biometric?: AndroidBiometric; biometricWords?: () => BiometricWords }): ProfileKeyStore & DeviceSetupExistingKeyStore {
  const namespace = profileNamespace(args.profileId), slots = new Map<string, string>();
  const handles = idbGraceSlots(args.idb);
  let ready = false, dirty = false, revision = '0', grace: AndroidGraceReference | null = null, unopenable = false, tombstoned = false;
  let epoch = 0, poisoned = false, failure: unknown, destroyed = false, strict = false;
  const check = (): void => { if (poisoned) throw failure; if (destroyed) throw named('Destroyed'); };
  // The slots of the image loaded under the vault lock, enumerable like localStorage: the strict device set-up proofs read the whole namespace.
  const strings: StringSlots & { readonly length: number; key(index: number): string | null } = {
    getItem: name => slots.get(androidSlot(namespace, name)) ?? null,
    setItem(name, value) { androidSlot(namespace, name); if (value.length > 8192) throw new TypeError('Native wrapping value too large'); slots.set(name, value); dirty = true; },
    removeItem(name) { androidSlot(namespace, name); dirty = slots.delete(name) || dirty; },
    get length() { return slots.size; },
    key: index => Number.isSafeInteger(index) && index >= 0 && index < slots.size ? [...slots.keys()][index]! : null,
  };
  const handleSlot = (id: string) => handles.slot(`android-v1/${namespace}/${id}`);
  // Made after the first image load: the value keystore reads the device set-up stamp once, when it is made.
  let inner: ReturnType<typeof profileKeyStore> | null = null;
  async function flush(): Promise<void> {
    if (!dirty) return;
    check();
    try {
      const result = await args.vault.commit({ namespace, revision, slots: Object.fromEntries(slots), grace });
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
      const record = await handles.getExisting(`android-v1/${namespace}/${grace.id}`, db);
      if (!record || record.wrapped !== ANDROID_GRACE_MARKER) throw named('KeyLost');
      return { handle: record.handle, wrapped: grace.wrapped };
    },
    slot(own) {
    if (own !== namespace) throw new TypeError('Invalid native grace namespace');
    return {
      async get() {
        if (grace === null) return null;
        const record = await handleSlot(grace.id).get();
        if (!record || record.wrapped !== ANDROID_GRACE_MARKER) throw named('KeyLost');
        return { handle: record.handle, wrapped: grace.wrapped };
      },
      async save(record: GraceKeyRecord) {
        const id = crypto.randomUUID().replaceAll('-', ''), previous = grace;
        // Stage a new handle under a fresh name before publishing its matching
        // ciphertext. A crash leaves the old pair intact or the new pair whole.
        await handleSlot(id).save({ handle: record.handle, wrapped: ANDROID_GRACE_MARKER });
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
  const made = (): ReturnType<typeof profileKeyStore> => inner ??= profileKeyStore({ profileId: args.profileId, idb: args.idb, locks: args.locks, strings, grace: nativeGrace, rp: { rpId: 'localhost', rpName: 'Fathom' } });
  async function run<T>(body: (keys: ReturnType<typeof profileKeyStore>) => Promise<T>, capturedEpoch = epoch, destroying = false, writing = false): Promise<T> {
    check();
    return args.locks.withLock(`fathom-android-vault-${args.profileId}`, async () => {
      check();
      if (!destroying && epoch !== capturedEpoch) throw named('Locked');
      let image;
      unopenable = false; tombstoned = false;
      try { image = androidVaultImage(namespace, await args.vault.load({ namespace })); }
      catch (error) {
        inner?.lock();
        // A profile whose Keystore key is lost or whose image is corrupt can still be destroyed (the forgotten-lock re-key removes exactly such a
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
          const after = androidVaultImage(namespace, await args.vault.load({ namespace }));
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
        tx.objectStore(GRACE_STORE).delete(IDBKeyRange.bound(`android-v1/${namespace}/`, `android-v1/${namespace}0`, false, true));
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
          const counted = tx.objectStore(GRACE_STORE).count(IDBKeyRange.bound(`android-v1/${namespace}/`, `android-v1/${namespace}0`, false, true));
          tx.oncomplete = () => { db.close(); resolve(counted.result > 0); };
          tx.onabort = () => { db.close(); reject(tx.error ?? new Error('Native grace handle probe aborted')); };
        } catch (error) { db.close(); reject(error); }
      };
    });
  }
  // Biometrics (docs/m5-android-biometrics.md, spec 15 §4). A copy of the profile key under a second Keystore key, in the image's `biometric.*` slots; keystore-kit's WebAuthn
  // path is not used, and `method` stays `pin`. No lock is held across a prompt, which can sit for a minute: each step takes the vault lock for itself, over the image as it then is.
  const native = args.biometric ?? null, biometricWords = args.biometricWords ?? (() => ({ title: 'Fathom', cancel: 'Cancel' }));
  const copyId = `${namespace}.biometric.credentialId`, copyKey = `${namespace}.biometric.encryptedKey`;
  const copyHeld = () => ({ credentialId: slots.get(copyId) ?? null, encryptedKey: slots.get(copyKey) ?? null });
  const dropCopy = (): void => { strings.removeItem(copyId); strings.removeItem(copyKey); };
  const canCopy = (keys: ReturnType<typeof profileKeyStore>): boolean => keys.isProtected() && slots.has(`${namespace}.pin.encryptedKey`);
  let stop: BiometricStop | null = null, prompting = 0;
  let unlocking: { epoch: number; answer: Promise<boolean> } | null = null, enrolling: Promise<BiometricResult> | null = null;
  const endPrompt = (): void => { if (native !== null && prompting > 0) void native.cancel({ namespace }).catch(() => undefined); };
  /** Its key's copies are off the image by now, so a key left behind opens nothing: a failed removal changes no answer. */
  const forgetKeys = async (keep: string | null): Promise<void> => { await native?.forget({ namespace, keep }).catch(() => undefined); };
  /** A copy that can never open again goes for good. It speaks for the biometric key only: the PIN's wrap and the image are untouched, so the profile key has not moved. */
  async function clearDeadCopy(credentialId: string): Promise<void> {
    try {
      await writes(async () => { if (copyHeld().credentialId === credentialId) dropCopy(); });
      await forgetKeys(copyHeld().credentialId);
    } catch { /* The copy stays, and is found dead again next time. The PIN opens the profile either way. */ }
  }
  async function unlockByBiometric(captured: number): Promise<boolean> {
    const lockCheck = (): void => { check(); if (epoch !== captured) throw named('Locked'); };
    lockCheck();
    if (native === null) return false;
    // A stop left untaken says nothing about this try. A copy found dead stays to be told.
    if (stop !== 'changed') stop = null;
    const { credentialId, encryptedKey } = await run(async () => copyHeld(), captured);
    if (credentialId === null || encryptedKey === null) return false;
    let answer: { keyHex: string };
    prompting++;
    try {
      answer = await native.unwrap({ namespace, credentialId, encryptedKey, words: biometricWords() });
    } catch (error) {
      lockCheck();
      const name = error instanceof Error ? error.name : '';
      if (name === 'BiometricInvalidated') { await clearDeadCopy(credentialId); stop = 'changed'; }
      else stop = name === 'BiometricCancelled' ? 'cancelled' : name === 'BiometricLockout' ? 'lockout' : 'failed';
      return false;
    } finally { prompting--; }
    lockCheck();
    const key = keyFromBridge(answer?.keyHex);
    try {
      lockCheck();
      const opened = await run(async keys => {
        // The copy this finger opened must still be the image's: a PIN turned off or biometrics turned off during the prompt took it away.
        if (copyHeld().credentialId !== credentialId || copyHeld().encryptedKey !== encryptedKey) return false;
        return keys.unlockWithKey(key);
      }, captured);
      if (!opened) stop = 'failed';
      return opened;
    } finally { key.fill(0); }
  }
  async function enrolBiometric(current: string): Promise<BiometricResult> {
    check();
    if (native === null) return { ok: false, reason: 'unavailable' };
    const captured = epoch, lockCheck = (): void => { check(); if (epoch !== captured) throw named('Locked'); };
    const before = await run(async keys => {
      if (keys.isLocked()) throw named('Locked');
      const eligible = canCopy(keys);
      // Read, never rewritten: a wrong PIN or passphrase changes nothing and asks the phone for nothing.
      return { eligible, known: eligible && await keys.checkPin(current), credentialId: copyHeld().credentialId };
    }, captured);
    if (!before.eligible) return { ok: false, reason: 'needs-pin' };
    if (!before.known) return { ok: false, reason: 'wrong' };
    const { status } = await native.status({ namespace, credentialId: null });
    if (status === 'none-enrolled') return { ok: false, reason: 'none-enrolled' };
    if (status !== 'ready') return { ok: false, reason: 'unavailable' };
    lockCheck();
    prompting++;
    try { await native.enrolBegin({ namespace, words: biometricWords() }); }
    catch (error) {
      lockCheck();
      const name = error instanceof Error ? error.name : '';
      const reason = name === 'BiometricCancelled' ? 'cancelled' : name === 'BiometricLockout' ? 'lockout' : name === 'BiometricNoneEnrolled' ? 'none-enrolled' : name === 'BiometricNoHardware' || name === 'BiometricUnavailable' ? 'unavailable' : 'error';
      return { ok: false, reason };
    } finally { prompting--; }
    // A finger was given. Only now is a copy of the key made and sent.
    let given: { credentialId: string; encryptedKey: string };
    try {
      lockCheck();
      const key = inner!.profileKeyCopy();
      let keyHex: string;
      try { keyHex = keyForBridge(key); } finally { key.fill(0); }
      given = await native.enrolFinish({ namespace, keyHex });
      if (!CREDENTIAL_ID.test(given.credentialId) || !ENCRYPTED_KEY.test(given.encryptedKey)) throw new TypeError('Invalid biometric copy');
    } catch (error) {
      await native.cancel({ namespace }).catch(() => undefined);
      throw error;
    }
    let stored = false, held = before.credentialId;
    try {
      await run(async keys => {
        held = copyHeld().credentialId;
        // A PIN turned off during the prompt: no copy lands beside grace. The check is on this image, under this lock.
        if (!canCopy(keys)) return;
        strings.setItem(copyId, given.credentialId); strings.setItem(copyKey, given.encryptedKey);
        stored = true;
      }, captured, false, true);
    } catch (error) {
      // A commit that may have landed may name the new key, so it stays. Anything else stored nothing, so it goes.
      if (!poisoned) await forgetKeys(held);
      throw error;
    }
    await forgetKeys(stored ? given.credentialId : held);
    return stored ? { ok: true } : { ok: false, reason: 'needs-pin' };
  }
  return {
    profileId: args.profileId,
    isLocked: () => inner === null || inner.isLocked(),
    isProtected: () => { check(); return !ready || inner === null || inner.isProtected(); },
    lock() { epoch++; inner?.lock(); endPrompt(); },
    profileKeyCopy() { check(); if (inner === null) throw named('Locked'); return inner.profileKeyCopy(); },
    keyState: () => run(keys => keys.keyState()),
    unlockGrace: () => run(keys => keys.unlockGrace()),
    unlockPin: pin => run(keys => keys.unlockPin(pin)),
    unlockWithKey: key => bytes(key, copy => made().unlockWithKey(copy)),
    createWithKey: key => bytes(key, copy => made().createWithKey(copy)),
    get: name => io(() => run(keys => keys.get(name))),
    put: (name, value) => io(() => bytes(value, copy => made().put(name, copy), true)),
    delete: name => io(() => writes(keys => keys.delete(name))),
    // A new lock set over an old one is a guardian's reset (15 §3), which asks for no current PIN: whoever's finger the copy answered, it goes in the same commit. A refused secret writes nothing, so it stays.
    setPin: async (secret, kind) => {
      let forget = false;
      await writes(async keys => {
        const held = copyHeld(), wasDirty = dirty;
        if (held.credentialId === null && held.encryptedKey === null) return keys.setPin(secret, kind);
        dropCopy();
        try { await keys.setPin(secret, kind); forget = true; }
        catch (error) {
          if (!poisoned) { strings.setItem(copyId, held.credentialId!); strings.setItem(copyKey, held.encryptedKey!); dirty = wasDirty; }
          throw error;
        }
      });
      if (forget) await forgetKeys(null);
    },
    changePin: (current, next, kind) => writes(keys => keys.changePin(current, next, kind)),
    // The value keystore takes the copy out of the slots first, so the commit that stores grace never holds one.
    clearPin: async () => { await writes(keys => keys.clearPin()); await forgetKeys(null); },
    // Whether to offer it. With no copy, a phone with the hardware and nothing set up on it is offered, so the person can be told why not; with a copy, only one that can answer.
    // Looking is enough to find a dead copy: it goes now, and the lock screen says so before anyone taps.
    biometricAvailable: async () => {
      if (native === null) return false;
      const { credentialId } = await run(async () => copyHeld());
      let status;
      try { ({ status } = await native.status({ namespace, credentialId })); } catch { return false; }
      if (status === 'invalidated' && credentialId !== null) { await clearDeadCopy(credentialId); stop = 'changed'; return true; }
      return status === 'ready' || (credentialId === null && status === 'none-enrolled');
    },
    biometricEnabled: () => native !== null && !destroyed && !poisoned && copyHeld().credentialId !== null && copyHeld().encryptedKey !== null,
    enableBiometric: current => {
      if (enrolling !== null) return enrolling;
      const answer = enrolBiometric(current).finally(() => { if (enrolling === answer) enrolling = null; });
      enrolling = answer;
      return answer;
    },
    // Two calls at once share one prompt. A call after a lock doesn't join the prompt that lock ended: it waits for it to settle, then asks again.
    unlockBiometric: () => {
      const previous = unlocking, captured = epoch;
      if (previous !== null && previous.epoch === captured) return previous.answer;
      const answer = (async () => {
        if (previous !== null) await previous.answer.catch(() => undefined);
        // Any other error from this step reaches the PIN with the general words, never the failed screen. A lock, a removal, a lost key or a poisoned store still speak for themselves.
        try { return await unlockByBiometric(captured); }
        catch (error) {
          const name = error instanceof Error ? error.name : '';
          if (poisoned || destroyed || name === 'Locked' || name === 'Destroyed' || name === 'KeyLost') throw error;
          stop = 'failed';
          return false;
        }
      })();
      const entry = { epoch: captured, answer }, done = (): void => { if (unlocking === entry) unlocking = null; };
      unlocking = entry; answer.then(done, done);
      return answer;
    },
    disableBiometric: async () => {
      check();
      await writes(async () => dropCopy());
      await forgetKeys(null);
    },
    takeBiometricStop: () => { const said = stop; stop = null; return said; },
    destroy: () => { endPrompt(); return run(async keys => {
      if (unopenable) {
        // The load said this image cannot be opened, which a Keystore failing for now must not be able to say for good. So the shell looks again, and only
        // when it agrees (its tombstone is then durable) do the sealed values go: a refusal here has changed nothing, and the next open reads the profile as it was.
        if (!tombstoned) {
          // A refusal leaves the image as it was, so the value keystore made over empty slots must not outlive this call: the next call makes one over the real image.
          try { await args.vault.destroy({ namespace, revision: null }); } catch (error) { inner = null; throw error; }
        }
        // An unopenable image is never committed over: nothing of it was read, so there is nothing to keep.
        try { await keys.destroy(); } finally { dirty = false; }
      } else {
        await keys.destroy();
        await flush();
        try { await args.vault.destroy({ namespace, revision }); }
        catch (error) { poisoned = true; failure = error; throw error; }
      }
      destroyed = true;
      // Whichever handles the image no longer names (an unopenable image's, a crash's staged one). They open nothing without it, so a failure here changes no answer.
      await clearHandles().catch(() => undefined);
      if (tombstoned) throw named('Destroyed');
    }, epoch, true); },
    // Strict device set-up (spec 02 §3): the value keystore's own proofs, run while the vault lock holds the image they read. Its slots are the
    // image's (enumerable, `strings` above) and its grace pair the image's reference plus the staged handle (`getExisting` above), so "this
    // profile's scope, no other writer" is the vault lock plus the native compare-and-set on the revision at every commit.
    withFreshDeviceSetupKey: (key, work, logical) => fresh(key, work, logical),
    withExistingDeviceSetupReadKey: (work, logical) => strictly(keys => keys.withExistingDeviceSetupReadKey(work, logical)),
    withExistingDeviceSetupKey: (work, logical) => strictly(keys => keys.withExistingDeviceSetupKey(work, logical)),
    withExistingDeviceSetupRootPrefix: admission => strictly(keys => keys.withExistingDeviceSetupRootPrefix(admission)),
    withExistingDeviceSetupInitialMetadataKey: (work, logical) => strictly(keys => keys.withExistingDeviceSetupInitialMetadataKey(work, logical)),
    withExistingDeviceSetupRetirement: admission => strictly(keys => keys.withExistingDeviceSetupRetirement(admission)),
  };
}
