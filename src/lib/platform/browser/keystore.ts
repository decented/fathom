import type { Keystore, KeystoreConfig, WebAuthnProvider } from 'keystore-kit';
import { sha256 } from '@noble/hashes/sha2.js';
import { HEX64, fromBase64, fromHex, toHex, utf8 } from '../../core/bytes';
import type { KeyStore, Locks } from '../../core/ports';
import { MIN_PIN_DIGITS, MIN_PASSPHRASE_CHARS } from '../lock-policy';
import type { DeviceSetupInitialMetadataKeyScope, ExistingKeyOwner } from './device-setup-existing-key';
import type { DeviceSetupTargetRootPrefixAdmission, writeDeviceSetupTargetRootPrefix } from '../../core/sync/device-setup-target-root-write';
import type { DeviceSetupTargetRetirementAdmission } from '../../core/sync/device-setup-target-retirement';

import { KEYS_DB, VALUES_STORE, fathomKeystoreStorage, openKeysDb, type GraceSlots, type StringSlots } from './keystore-storage';

// One cold module for optional repair and biometric provider work.
const lazyKeystore = () => import('./keystore-lazy');

// Browser KeyStore (spec 14 §3, 15 §4; M2 plan decisions 2 and 3). Each profile has a random 32-byte profile key held by keystore-kit
// under the namespace `fathom-<profile id>`; every KeyStore value is sealed under that key in the IndexedDB database `fathom-keys`.

export { KEYS_DB };

/** AES-GCM nonce length in bytes (14 §3: a fresh 12-byte nonce per value). */
export const NONCE_BYTES = 12;
const TAG_BYTES = 16;

const byteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!;
function ownBytes(bytes: Uint8Array, size?: number): Uint8Array {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected key bytes');
  const length = byteLength.call(bytes) as number;
  if (size !== undefined && length !== size) throw new TypeError('Expected a 32-byte profile key');
  const copy = new Uint8Array(length); Uint8Array.prototype.set.call(copy, bytes); return copy;
}

/** A profile id is used in a row key (`<id>/<name>`) and in the AAD (`…|<id>|<name>`); neither delimiter may occur in it (14 §3). */
const PROFILE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** 15 §4: a PIN is at least 6 digits; a passphrase is at least 10 characters (code points). */
export { MIN_PIN_DIGITS, MIN_PASSPHRASE_CHARS } from '../lock-policy';

/** Which kind of secret wraps the profile key; the setter says which, and a secret that isn't that kind is refused with `WeakPin` (15 §4). */
export type LockKind = 'pin' | 'passphrase';

function checkedSecret(secret: string, kind: LockKind): string {
  const ok = typeof secret === 'string' && (kind === 'pin' ? new RegExp(`^[0-9]{${MIN_PIN_DIGITS},}$`).test(secret) : [...secret].length >= MIN_PASSPHRASE_CHARS);
  if (!ok) throw named('WeakPin', kind === 'pin' ? `a PIN is at least ${MIN_PIN_DIGITS} digits` : `a passphrase is at least ${MIN_PASSPHRASE_CHARS} characters`);
  return secret;
}

/** The keystore-kit namespace of a profile (14 §3). */
export function profileNamespace(profileId: string): string {
  return `fathom-${checkedProfileId(profileId)}`;
}

/**
 * The keystore-kit config for a profile: its namespace, and a PRF salt that differs per profile (derived, 32 bytes) so one credential
 * never yields the same wrapping key for two profiles (15 §4 optional WebAuthn PRF).
 */
export function profileKeystoreConfig(profileId: string, rp: { rpId: string; rpName: string }): KeystoreConfig {
  return { rpId: rp.rpId, rpName: rp.rpName, prfSalt: sha256(utf8(`fathom-keystore-prf-v1|${checkedProfileId(profileId)}`)), namespace: profileNamespace(profileId) };
}

function checkedProfileId(profileId: string): string {
  if (!PROFILE_ID.test(profileId)) throw new TypeError('profile id: expected 1-64 characters from A-Z, a-z, 0-9, _ and -');
  return profileId;
}

function named(name: string, message: string): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}

/** A name or id with a lone surrogate would be encoded to U+FFFD in the AAD, so two different names could share one AAD (14 §3). */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** The additional authenticated data of a sealed value: it binds the value to its profile and name (14 §3). */
export function keystoreAad(profileId: string, name: string): Uint8Array {
  return utf8(`fathom-keystore-v1|${profileId}|${name}`);
}

/** The row key of a value in `fathom-keys` (14 §3). A `/` in `name` stays inside the profile's prefix because the id has none. */
export function keystoreRowKey(profileId: string, name: string): string {
  return `${profileId}/${name}`;
}

/** 14 §3: AES-256-GCM, a fresh random 12-byte nonce, the AAD above. Row bytes: nonce[12] ‖ ciphertext ‖ tag[16]. */
export async function sealValue(key: CryptoKey, profileId: string, name: string, value: Uint8Array): Promise<Uint8Array> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: keystoreAad(profileId, name) as BufferSource, tagLength: 128 }, key, value as BufferSource));
  const row = new Uint8Array(NONCE_BYTES + sealed.length);
  row.set(nonce);
  row.set(sealed, NONCE_BYTES);
  return row;
}

/** Opens a row; a wrong key, a changed byte, or a different profile or name (AAD) all throw an error named `Corrupt` (14 §3). WebCrypto says `OperationError` for those; any other error is a passing failure and is thrown as it is. */
export async function openValue(key: CryptoKey, profileId: string, name: string, row: Uint8Array): Promise<Uint8Array> {
  if (row.length < NONCE_BYTES + TAG_BYTES) throw named('Corrupt', 'sealed value is too short');
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: row.slice(0, NONCE_BYTES), additionalData: keystoreAad(profileId, name) as BufferSource, tagLength: 128 },
      key,
      row.slice(NONCE_BYTES),
    );
    return new Uint8Array(plain);
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name !== 'OperationError') throw error;
    throw named('Corrupt', 'sealed value does not open under this profile key, profile and name');
  }
}

/** See `ProfileKeyStore.keyState`. */
export type KeyState = 'new' | 'grace' | 'protected' | 'lost';

/** The outcome of enabling biometric unlock: PRF only, never keystore-kit's weaker credential-id fallback (15 §4). */
export type BiometricResult = { ok: true } | { ok: false; reason: 'unavailable' | 'needs-pin' | 'wrong' | 'cancelled' | 'none-enrolled' | 'lockout' | 'error' };

/** A private target-creation view. Read buffers belong to this scope and are wiped when its callback settles.
 * preserve() must run synchronously on the exact registry reservation promise's success, before any
 * logical cancellation/current check. The callback must physically await all other work it starts. */
export interface FreshDeviceSetupKeyScope extends KeyStore { preserve(): void }

/** The core KeyStore port for one profile, plus the app lock (15 §4). While locked, `get`, `put` and `delete` throw an error named `Locked`. */
export interface DeviceSetupExistingKeyStore {
  /** Read-only for the complete actual scope, including reentrant/abandoned callbacks. */
  withExistingDeviceSetupReadKey<T>(work: (scope: KeyStore) => Promise<T>, check: () => void): Promise<T>;
  /** Initial pending grace profile only. No repair/create/burn; actual native writer must be held first. */
  withExistingDeviceSetupKey<T>(work: (scope: KeyStore) => Promise<T>, check: () => void): Promise<T>;
  /** Read-only admission; only the private exact root/index writer receives mutation access. */
  withExistingDeviceSetupRootPrefix(args: DeviceSetupTargetRootPrefixAdmission): ReturnType<typeof writeDeviceSetupTargetRootPrefix>;
  /** Existing initial-pending namespace; readonly except an atomic absent-only metadata-key add. */
  withExistingDeviceSetupInitialMetadataKey<T>(work: (scope: DeviceSetupInitialMetadataKeyScope) => Promise<T>, check: () => void): Promise<T>;
  /** Final readonly admission and native Store retirement share the actual protected owner. */
  withExistingDeviceSetupRetirement(args: DeviceSetupTargetRetirementAdmission): Promise<void>;
}

export interface ProfileKeyStore extends KeyStore {
  readonly profileId: string;
  isLocked(): boolean;
  /** True when a PIN or passphrase wraps the profile key (so grace mode would not open it). */
  isProtected(): boolean;
  /**
   * What keystore-kit still holds for this profile, without unlocking it: `new` (nothing sealed yet), `grace`, `protected` (a PIN or
   * passphrase), or `lost` (sealed values exist but the profile key is gone, so the app offers the re-key of 15 §4).
   */
  keyState(): Promise<KeyState>;
  /** Opens the profile in grace mode, making the profile key first if this profile has none. False when a PIN is set. */
  unlockGrace(): Promise<boolean>;
  /**
   * False for a wrong PIN or passphrase; there is no attempt limit in a browser (15 §4). Rejects with an error named `Busy` (retry in a
   * moment) when it would answer false but another tab is changing this profile's key state right now, so a right PIN is never called wrong.
   */
  unlockPin(pin: string): Promise<boolean>;
  /**
   * Opens an EXISTING profile with a 32-byte profile key the caller already holds: a guardian's escrowed copy of a child's key (15 §3; M2 plan
   * Task 9). Meant for the runtime's `openChildKeyStore` only (the composition root wires it there and nowhere else). It never creates anything:
   * a profile that is entirely new (no key, no row, no PIN) is false, so a crashed removal that destroyed a child's namespace is never quietly
   * re-made empty (M2 Task 9 review). It
   *  - copies the bytes (the caller keeps and zeroes its own array) and never keeps the caller's array;
   *  - checks the key against the profile's sealed rows before using it: one that opens under it (AES-GCM, bound to the profile and name) is enough, so
   *    a damaged value does not condemn a right key; when the cipher refuses it for every row it is false. A profile with no sealed row long enough to test
   *    has nothing to check against: in grace mode the key must equal the grace key; a PIN-protected or lost profile is false with no row at all, and
   *    throws `KeyLost` when it has rows and every one is cut short. A passing failure of the cipher or the database is thrown, never a false;
   *  - changes nothing else: an existing grace key, PIN wrap or biometric wrap is left exactly as it is (it never rewraps), so a right key opens
   *    a PIN-locked child without the PIN and `lock()` closes it again;
   *  - keeps the lock-epoch check: a `lock()` at any point since the call fails it with `Locked` (a zeroed copy, nothing held).
   * False for a wrong key (or one that is not 32 bytes); there is no attempt limit to enforce, the key is 256 bits.
   */
  unlockWithKey(profileKey: Uint8Array): Promise<boolean>;
  /**
   * Makes a NEW profile with the 32-byte profile key the caller chose, in grace mode: how a guardian's escrowed key becomes a child's first key
   * (decided here, M2 Task 9: a key the guardian made cannot otherwise be given to a new profile). Only in state `new` (no key, no sealed row, no
   * PIN); any other state is false and nothing is touched. A stale keystore-kit flag left by a half-finished `setupGrace` is burned first. The
   * caller's array is copied and never kept, and the lock-epoch check applies as in `unlockWithKey`. Used by child-profile creation only.
   */
  createWithKey(profileKey: Uint8Array): Promise<boolean>;
  /** Strict no-repair creation under the actual key-store lock. Only preserve retains the namespace;
   * every other exit cleans up positively admitted state before releasing the lock. */
  withFreshDeviceSetupKey<T>(profileKey: Uint8Array, work: (scope: FreshDeviceSetupKeyScope) => Promise<T>, check: () => void): Promise<T>;
  /**
   * A copy of the unlocked profile key, which the caller zeroes (spec 15 §4 re-key: a guardian whose own KeyStore was lost opens each child's profile
   * with its PIN, or in grace mode, and keeps that key again as the escrow, 15 §3). Throws `Locked` while locked; it changes nothing. Used by the
   * re-key's escrow step only (rekey.ts), like `unlockWithKey` by the runtime's `openChildKeyStore`.
   */
  profileKeyCopy(): Uint8Array;
  /** Drops the profile key and its raw bytes from memory. */
  lock(): void;
  /** Wraps the unchanged profile key under a PIN (6+ digits) or passphrase (10+ characters), else `WeakPin`; needs the profile unlocked. */
  setPin(secret: string, kind: LockKind): Promise<void>;
  /** Rewraps the unchanged profile key under a new PIN or passphrase of `kind`. False when `current` is wrong. Works while locked. */
  changePin(current: string, next: string, kind: LockKind): Promise<boolean>;
  /** Falls back to grace mode (and drops any biometric wrap); needs the profile unlocked. */
  clearPin(): Promise<void>;
  biometricAvailable(): Promise<boolean>;
  /** Whether a biometric wrap is stored for this profile, so the lock screen offers it (15 §4). Reads storage only; it prompts for nothing. */
  biometricEnabled(): boolean;
  /** Needs the current PIN or passphrase before anything is asked of the device (`wrong` if it isn't), for the reason turning the lock off does: an open app left on a table must not gain a lasting way in (15 §4). */
  enableBiometric(current: string): Promise<BiometricResult>;
  unlockBiometric(): Promise<boolean>;
  /** Takes the biometric wrap away and leaves the PIN or passphrase as it is. */
  disableBiometric(): Promise<void>;
  /** Why the last biometric unlock said false, or what looking at the copy found: told once, then null. Only the Android app has anything to say. */
  takeBiometricStop(): 'cancelled' | 'lockout' | 'changed' | 'failed' | null;
  /** Burns wrapping state and every `<profile id>/…` row; retains a strict-setup consumed-ID stamp. Works while locked; dead afterwards. */
  destroy(): Promise<void>;
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB request failed'));
  });
}

/** Resolves when the transaction has committed (durable), not merely when its requests have run. */
function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

/** Whether a row key belongs to the profile: it starts with `<profileId>/` (14 §3). The `IDBKeyRange` global is not used: only the factory is injected. */
function inProfile(profileId: string, rowKey: IDBValidKey): boolean {
  return typeof rowKey === 'string' && rowKey.startsWith(`${profileId}/`);
}

/**
 * `strings` is `localStorage` and `grace` the grace slots of `fathom-keys`; both are bound to this profile's namespace here. `locks` is
 * `webLocks(navigator.locks)` in the browser: every change of key state runs under the Web Lock `fathom-keystore-<profile id>`, so
 * two tabs (or two objects) never change one profile's key state at once.
 */
export function profileKeyStore(args: {
  idb: IDBFactory;
  profileId: string;
  strings: StringSlots;
  grace: GraceSlots;
  locks: Locks;
  rp: { rpId: string; rpName: string };
  webauthn?: WebAuthnProvider | 'browser';
}): ProfileKeyStore & DeviceSetupExistingKeyStore & { checkPin(secret: string): Promise<boolean> } {
  const { idb, locks, strings, grace } = args;
  const profileId = checkedProfileId(args.profileId);
  const storage = fathomKeystoreStorage({ namespace: profileNamespace(profileId), strings, grace });
  const config = profileKeystoreConfig(profileId, args.rp), webauthn = args.webauthn;
  let keystore!: Keystore, kit!: typeof import('keystore-kit');
  let loading: Promise<void> | null = null;
  function loadKit(): Promise<void> {
    return loading ??= import('keystore-kit').then(module => { kit = module; keystore = new module.Keystore(storage, config, webauthn === 'browser' ? module.browserWebAuthn() : webauthn); });
  }
  function isProtected(): boolean {
    sameIncarnation();
    const setUp = ['method', 'pin.encryptedKey', 'biometric.encryptedKey', 'encryptedKey'].some(name => storage.getItem(slot(name)) !== null);
    return setUp && storage.getItem(slot('method')) !== 'grace';
  }
  const graceSlot = grace.slot(profileNamespace(profileId));
  const lockName = `fathom-keystore-${profileId}`;
  const ioLockName = `fathom-keystore-io-${profileId}`;
  // keystore-kit 0.2.1's own localStorage slot names (`<namespace>.…`), read or removed here where its API has no call for it.
  const slot = (suffix: string): string => `${profileNamespace(profileId)}.${suffix}`;
  // Strict attempts consume an ID permanently. keystore-kit burn never removes this slot.
  const incarnationSlot = slot('deviceSetupIncarnation');
  let incarnation = strings.getItem(incarnationSlot);
  function sameIncarnation(): void {
    if (incarnation !== null && incarnation !== 'v1' || strings.getItem(incarnationSlot) !== incarnation) throw named('Locked', 'the profile key incarnation changed');
  }

  // In memory while unlocked: the raw profile key (zeroed by lock(), needed to re-wrap it under a new PIN) and a non-extractable
  // CryptoKey for sealing. `epoch` changes on every lock, so a get or put that was in flight across a lock() fails instead of finishing.
  let raw: Uint8Array | null = null;
  let key: CryptoKey | null = null;
  let epoch = 0;
  let destroyed = false;
  let freshActive = false;
  const io = new Set<Promise<unknown>>();
  function ordinaryIo<T>(fn: () => Promise<T>): Promise<T> {
    if (freshActive) return Promise.reject(named('Busy', 'device setup owns this key store'));
    const startEpoch = epoch;
    let resolve!: (value: T) => void, reject!: (error: unknown) => void;
    const operation = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); io.add(operation);
    void operation.then(() => io.delete(operation), () => io.delete(operation));
    try { locks.withLock(ioLockName, async () => { sameIncarnation(); if (epoch !== startEpoch) throw named('Locked', 'the profile was locked'); return fn(); }).then(resolve, reject); } catch (error) { reject(error); }
    return operation;
  }
  let db: Promise<IDBDatabase> | null = null;
  // keystore-kit has no cross-call safety: two overlapping unlocks of a fresh profile would each make a key.
  let queue: Promise<unknown> = Promise.resolve();

  // Within this object, state changes run one at a time.
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(() => {
      if (destroyed) throw named('Destroyed', 'this profile key store was destroyed');
      sameIncarnation(); return fn();
    });
    queue = run.catch(() => undefined);
    return run;
  }

  // Across tabs too: a change of key state (a first unlock, a PIN change, destroy) holds the profile's Web Lock (15 §4).
  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return serial(() => locks.withLock(lockName, async () => { sameIncarnation(); await loadKit(); sameIncarnation(); return fn(); }));
  }

  function openDb(): Promise<IDBDatabase> {
    db ??= openKeysDb(idb).then(
      (d) => {
        // Another connection wants to upgrade or delete the database: step aside and reopen on the next call.
        d.onversionchange = () => {
          d.close();
          db = null;
        };
        return d;
      },
      (e: unknown) => {
        db = null;
        throw e;
      },
    );
    return db;
  }

  function guard(): { key: CryptoKey; epoch: number } {
    sameIncarnation();
    if (destroyed) throw named('Destroyed', 'this profile key store was destroyed');
    // 14 §3, 15 §4: while locked there is no profile key, so nothing can be sealed or opened.
    if (key === null) throw named('Locked', 'the profile is locked');
    return { key, epoch };
  }

  function stillUnlocked(e: number): void {
    sameIncarnation();
    if (key === null || epoch !== e) throw named('Locked', 'the profile was locked');
  }

  function checkedName(name: string): string {
    if (typeof name !== 'string' || name.length === 0 || LONE_SURROGATE.test(name)) throw new TypeError('KeyStore name: expected a non-empty, well-formed string');
    return name;
  }

  // `startEpoch` is the epoch when the unlock was asked for: a lock() since then wins, and the unlock fails with Locked (not false, which
  // a caller would read as a wrong PIN) after zeroing what it read (15 §3, 15 §4).
  async function hold(hex: string, startEpoch: number): Promise<void> {
    if (!HEX64.test(hex)) throw named('Corrupt', 'the stored profile key is not 32 bytes of hex');
    const bytes = fromHex(hex, 32);
    try {
      // Non-extractable: the sealing key cannot be read back out of WebCrypto (14 §3).
      const sealing = await crypto.subtle.importKey('raw', bytes as BufferSource, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
      sameIncarnation();
      if (epoch !== startEpoch || destroyed) throw named('Locked', 'the profile was locked while it was being unlocked');
      key = sealing;
    } catch (e) {
      bytes.fill(0);
      throw e;
    }
    raw?.fill(0);
    raw = bytes;
  }

  function drop(): void {
    raw?.fill(0);
    raw = null;
    key = null;
    epoch++;
  }

  async function anyRow(): Promise<boolean> {
    const d = await openDb();
    const tx = d.transaction(VALUES_STORE, 'readonly');
    const keys = await req(tx.objectStore(VALUES_STORE).getAllKeys());
    return keys.some((k) => inProfile(profileId, k));
  }

  // keystore-kit's grace wrap is base64(iv[12] || ciphertext). Read here, not through keystore.unlockGrace, which turns every error into
  // null: a failed read must stay an error. Only a record that is positively absent, has bad bytes or won't decrypt counts as a missing key; WebCrypto
  // says OperationError for bytes that won't decrypt, and any other error is a passing failure that a Try again can cure.
  async function readGrace(): Promise<string | null> {
    const record = await graceSlot.get();
    if (record === null) return null;
    let wrapped: Uint8Array;
    try { wrapped = fromBase64(record.wrapped); } catch { return null; }
    if (wrapped.length < kit.IV_LENGTH + TAG_BYTES) return null;
    try {
      return await kit.aesDecrypt(wrapped.slice(0, kit.IV_LENGTH), wrapped.slice(kit.IV_LENGTH), record.handle);
    } catch (error) {
      if ((error as { name?: unknown } | null)?.name === 'OperationError') return null;
      throw error;
    }
  }

  // Works the state out from the slots themselves, not from keystore.isSetUp() alone (a cleared localStorage leaves the grace key), and
  // holds nothing. `hex` is set only in grace mode, where reading it needs no one.
  async function probe(): Promise<{ state: KeyState; hex: string | null }> {
    if (keystore.isSetUp() && keystore.method() !== 'grace') {
      // A PIN wraps the key. A grace key left beside it (a setPin that stopped early) would open it without the PIN: remove it (15 §4).
      await graceSlot.clear().catch(() => undefined);
      return { state: 'protected', hex: null };
    }
    const hex = await readGrace();
    if (hex !== null) return { state: 'grace', hex };
    // No usable grace key: lost if values were sealed under it, else as good as new.
    return { state: (await anyRow()) ? 'lost' : 'new', hex: null };
  }

  // After a PIN or biometric unlock: remove a grace key left beside the PIN, unless the profile is in fact in grace mode. Best effort: the
  // unlock stands. It never waits for the Web Lock, which another tab can hold across a WebAuthn prompt (enableBiometric): while the lock
  // is busy the repair is skipped and the next unlock (or keyState, setPin) does it.
  async function repairGrace(): Promise<void> {
    sameIncarnation(); let repair: typeof import('./keystore-lazy').repairKeystoreGrace;
    try { repair = (await lazyKeystore()).repairKeystoreGrace; } catch { sameIncarnation(); return; }
    await repair(sameIncarnation, () => locks.tryHold(lockName), () => !destroyed && keystore.isSetUp() && keystore.method() !== 'grace', () => graceSlot.clear());
  }

  // What a PIN unlock reads, to tell whether another tab changed it meanwhile.
  const pinState = (): string => JSON.stringify([strings.getItem(slot('pin.encryptedKey')), strings.getItem(slot('method')), strings.getItem(slot('encryptedKey'))]);

  // A false from unlockPIN is trusted only if no other tab was changing the key state: the Web Lock is free now (tryHold, never waited
  // for) and the slots read are the ones there are now. Otherwise the answer could be a burn caught half-way (15 §4), so say Busy.
  async function settledFalse(before: string): Promise<boolean> {
    const held = await locks.tryHold(lockName);
    if (held === null) throw named('Busy', 'another tab is changing this profile\'s key; try again');
    held.release();
    sameIncarnation();
    if (pinState() !== before) throw named('Busy', 'this profile\'s key was changed while the PIN was checked; try again');
    return false;
  }

  /** Takes the biometric wrap away, credential id first, since without it the wrap can't be used. The PIN's wrap is not touched. */
  function dropBiometricWrap(): void {
    storage.removeItem(slot('biometric.credentialId'));
    storage.removeItem(slot('credentialId'));
    storage.removeItem(slot('biometric.encryptedKey'));
    // The flag says which was set up last. With the wrap gone that is the PIN, if there is one.
    if (storage.getItem(slot('pin.encryptedKey')) !== null) storage.setItem(slot('method'), 'pin');
  }

  function need(): Uint8Array {
    guard();
    return raw as Uint8Array;
  }

  async function givenKey(profileKey: Uint8Array, create: boolean): Promise<boolean> {
    sameIncarnation();
    const startEpoch = epoch, copy = profileKey.length === 32 ? profileKey.slice() : null;
    if (copy === null) return false;
    let kept = false;
    try {
      return await exclusive(async () => {
        const { givenKey } = await import('./keystore-given-key');
        const accepted = await givenKey(copy, create, {
          profileId, openDb, probe, keystore, openValue, testable: row => row.length >= NONCE_BYTES + TAG_BYTES,
          check() { sameIncarnation(); if (epoch !== startEpoch || destroyed) throw named('Locked', 'the profile was locked while it was being unlocked'); },
          fresh: () => incarnation === null,
          adopt(sealing, bytes) { key = sealing; raw?.fill(0); raw = bytes; kept = true; },
        });
        return accepted;
      });
    } finally { if (!kept) copy.fill(0); }
  }

  async function getValue(name: string): Promise<Uint8Array | null> {
      const g = guard();
      const rowKey = keystoreRowKey(profileId, checkedName(name));
      const d = await openDb();
      const row = await req(d.transaction(VALUES_STORE, 'readonly').objectStore(VALUES_STORE).get(rowKey) as IDBRequest<Uint8Array | undefined>);
      stillUnlocked(g.epoch);
      if (row === undefined) return null;
      const value = await openValue(g.key, profileId, name, row);
      try { stillUnlocked(g.epoch); return value; } catch (error) { value.fill(0); throw error; }
  }

  async function putValue(name: string, value: Uint8Array): Promise<void> {
      const g = guard();
      const rowKey = keystoreRowKey(profileId, checkedName(name));
      const row = await sealValue(g.key, profileId, name, value);
      const d = await openDb();
      // Checked after the last await before the write, so a lock() at any point since the call stops it (15 §3).
      stillUnlocked(g.epoch);
      const tx = d.transaction(VALUES_STORE, 'readwrite');
      tx.objectStore(VALUES_STORE).put(row, rowKey);
      await committed(tx);
  }

  async function deleteValue(name: string): Promise<void> {
      const g = guard();
      const rowKey = keystoreRowKey(profileId, checkedName(name));
      const d = await openDb();
      stillUnlocked(g.epoch);
      const tx = d.transaction(VALUES_STORE, 'readwrite');
      tx.objectStore(VALUES_STORE).delete(rowKey);
      await committed(tx);
  }


  async function destroyOwned(): Promise<void> {
        drop();
        // Rows first: a crash between the two steps leaves a key without rows (harmless), never rows without a key (KeyLost).
        const d = await openDb();
        const tx = d.transaction(VALUES_STORE, 'readwrite');
        const store = tx.objectStore(VALUES_STORE);
        // The deletes are issued from the key listing's own callback, so the transaction is still active.
        store.getAllKeys().onsuccess = (ev) => {
          for (const k of (ev.target as IDBRequest<IDBValidKey[]>).result) if (inProfile(profileId, k)) store.delete(k);
        };
        await committed(tx);
        await keystore.burn();
        destroyed = true;
        const open = db;
        db = null;
        if (open !== null) (await open).close();

  }

  async function existingKeyOwner<T>(check: () => void, readOnly: boolean,
    run: (module: typeof import('./device-setup-existing-key'), owner: ExistingKeyOwner) => Promise<T>): Promise<T> {
    const startEpoch = epoch;
    if (freshActive) throw named('Busy', 'device setup owns this key store');
    freshActive = true;
    try {
      await Promise.allSettled([...io]);
      return await exclusive(() => locks.withLock(ioLockName, async () => {
        const current = (): void => { check(); sameIncarnation(); if (destroyed || epoch !== startEpoch) throw named('Locked', 'the profile was locked'); };
        current(); const module = await import('./device-setup-existing-key'); current();
        const { createExistingKeyIo } = await import('./device-setup-existing-key-io'); current();
        const owner = { profileId, idb, strings, readOnly, check: current, empty: () => key === null,
          ...createExistingKeyIo({ profileId, grace, kit, hold: hex => hold(hex, startEpoch), guard, stillUnlocked,
            keyName: name => keystoreRowKey(profileId, checkedName(name)),
            open: (sealing, name, row) => openValue(sealing, profileId, name, row),
            seal: (sealing, name, bytes) => sealValue(sealing, profileId, name, bytes) }), drop };
        return await run(module, owner);
      }));
    } finally { freshActive = false; }
  }


  return {
    profileId,

    get: name => ordinaryIo(() => getValue(name)),
    async put(name, value) {
      if (freshActive) throw named('Busy', 'device setup owns this key store');
      guard(); const copy = ownBytes(value);
      try { await ordinaryIo(() => putValue(name, copy)); } finally { copy.fill(0); }
    },
    delete: name => ordinaryIo(() => deleteValue(name)),

    isLocked: () => key === null,

    isProtected,

    keyState: () => exclusive(async () => (await probe()).state),

    unlockGrace() {
      const startEpoch = epoch;
      return exclusive(async () => {
        if (epoch !== startEpoch || destroyed) throw named('Locked', 'the profile was locked');
        if (key !== null) return true;
        const { state, hex } = await probe();
        // 15 §4: values sealed under a key that is gone cannot be opened, and a new key would orphan them; the app offers the re-key.
        if (state === 'lost') throw named('KeyLost', 'sealed values exist but the profile key is gone');
        if (state === 'protected') return false;
        if (state === 'new') {
          if (incarnation !== null) throw named('KeyLost', 'a consumed setup namespace cannot be recreated');
          // A stale grace flag with no key and no values is cleared before a fresh key is made.
          if (keystore.isSetUp()) await keystore.burn();
          const fresh = keystore.generateSecret();
          await keystore.setupGrace(fresh);
          await hold(fresh, startEpoch);
          return true;
        }
        await hold(hex as string, startEpoch);
        return true;
      });
    },

    unlockPin(pin) {
      const startEpoch = epoch;
      return serial(async () => {
        await loadKit(); sameIncarnation();
        if (epoch !== startEpoch || destroyed) throw named('Locked', 'the profile was locked');
        const before = pinState();
        const hex = await keystore.unlockPIN(pin);
        sameIncarnation();
        if (hex === null) return settledFalse(before);
        await hold(hex, startEpoch);
        return true;
      }).then(async (ok) => {
        if (ok) await repairGrace();
        sameIncarnation(); return ok;
      });
    },

    unlockWithKey: profileKey => givenKey(profileKey, false),
    createWithKey: profileKey => givenKey(profileKey, true),

    withExistingDeviceSetupKey: (work, check) => existingKeyOwner(check, false, (module, owner) => module.withExistingDeviceSetupKey(work, owner)),
    withExistingDeviceSetupReadKey: (work, check) => existingKeyOwner(check, true, (module, owner) => module.withExistingDeviceSetupKey(work, owner)),
    withExistingDeviceSetupRootPrefix: args => existingKeyOwner(args.check, false, (module, owner) => module.withExistingDeviceSetupRootPrefix(args, owner)),
    withExistingDeviceSetupInitialMetadataKey: (work, check) => existingKeyOwner(check, true, (module, owner) => module.withExistingDeviceSetupInitialMetadataKey(work, owner)),
    withExistingDeviceSetupRetirement: args => existingKeyOwner(args.check, true, (module, owner) => module.withExistingDeviceSetupRetirement(args, owner)),

    async withFreshDeviceSetupKey(profileKey, work, check) {
      const startEpoch = epoch;
      if (freshActive) throw named('Busy', 'device setup owns this key store');
      const copy = ownBytes(profileKey, 32);
      freshActive = true;
      try {
        await Promise.allSettled([...io]);
        return await exclusive(() => locks.withLock(ioLockName, async () => {
            const { withFreshDeviceSetupKey } = await import('./device-setup-fresh-key');
            return await withFreshDeviceSetupKey(work, {
              profileId, idb, strings, graceSlot,
              check() { check(); sameIncarnation(); if (destroyed || epoch !== startEpoch) throw named('Locked', 'the profile was locked'); },
              empty: () => key === null,
              claim() { strings.setItem(incarnationSlot, 'v1'); incarnation = 'v1'; },
              async setup() {
                const sealing = await crypto.subtle.importKey('raw', copy as BufferSource, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
                check(); sameIncarnation(); if (destroyed || epoch !== startEpoch) throw named('Locked', 'the profile was locked');
                await keystore.setupGrace(toHex(copy));
                check(); sameIncarnation(); if (destroyed || epoch !== startEpoch) throw named('Locked', 'the profile was locked');
                key = sealing; raw = copy;
              },
              get: getValue, put: putValue, delete: deleteValue,
              drop, async destroy() {
                try { await destroyOwned(); }
                finally {
                  destroyed = true;
                  const open = db; db = null;
                  if (open !== null) (await open).close();
                }
              },
            });
        }));
      } finally { freshActive = false; copy.fill(0); }
    },

    lock() {
      drop();
    },

    profileKeyCopy() {
      if (freshActive) throw named('Busy', 'device setup owns this key store');
      return need().slice();
    },

    setPin: (secret, kind) =>
      exclusive(async () => {
        checkedSecret(secret, kind);
        const hex = toHex(need());
        // A new lock set over an old one is a guardian's reset (15 §3), which asks for no current PIN: whoever the wrap answered, it goes, as on Android. A refused secret has already thrown, so
        // it stays. It goes first: a stop before the new PIN lands leaves the old PIN opening the key and no wrap beside it, and the reset can be done again.
        dropBiometricWrap();
        await keystore.setupPIN(secret, hex);
        // The grace key is removed whatever the method was, and by us rather than endGraceWithPin: if this fails the call rejects, and a
        // retry (or the next keyState) removes it, so a grace key never keeps opening the key beside the PIN (15 §4).
        await graceSlot.clear();
      }),

    changePin: (current, next, kind) =>
      exclusive(async () => {
        checkedSecret(next, kind);
        return keystore.changePIN(current, next);
      }),

    clearPin: () =>
      exclusive(async () => {
        const hex = toHex(need());
        // First the biometric wrap goes, so a stop at any later step cannot leave one beside grace for a later setPin to keep (the PIN wrap
        // is overwritten by setPin; this one is not). Credential id first: without it the wrap cannot be used. The PIN still opens the key.
        storage.removeItem(slot('biometric.credentialId'));
        storage.removeItem(slot('credentialId'));
        storage.removeItem(slot('biometric.encryptedKey'));
        // 15 §4: the grace key is stored next and burn() runs with the grace key protected, so the profile key has a home at every step.
        // A stop after this step leaves grace beside the old PIN wrap; after the next, grace alone: both open the same key.
        await keystore.setupGrace(hex);
        await storage.keepingGrace(() => keystore.burn());
        await keystore.setupGrace(hex);
      }),

    biometricAvailable: async () => {
      sameIncarnation(); const { probeKeystoreBiometric } = await lazyKeystore();
      return probeKeystoreBiometric(sameIncarnation, loadKit, () => keystore.isBiometricAvailable());
    },

    biometricEnabled: () => { sameIncarnation(); return !destroyed && storage.getItem(slot('biometric.credentialId')) !== null && storage.getItem(slot('biometric.encryptedKey')) !== null; },

    enableBiometric: current => exclusive(async (): Promise<BiometricResult> => {
      const { enableProfileBiometric } = await lazyKeystore();
      return enableProfileBiometric(sameIncarnation, keystore, need, current);
    }),

    // For the native stores, which hold their wrapping under a lock of their own. It reads the PIN's wrap and writes nothing.
    checkPin: secret => serial(async () => { await loadKit(); sameIncarnation(); const known = (await keystore.unlockPIN(secret)) !== null; sameIncarnation(); return known; }),

    unlockBiometric() {
      const startEpoch = epoch;
      return serial(async () => {
        await loadKit(); sameIncarnation();
        if (epoch !== startEpoch || destroyed) throw named('Locked', 'the profile was locked');
        const hex = await keystore.unlockBiometric();
        sameIncarnation();
        if (hex === null) return false;
        await hold(hex, startEpoch);
        return true;
      }).then(async (ok) => {
        if (ok) await repairGrace();
        sameIncarnation(); return ok;
      });
    },

    disableBiometric: () => exclusive(async () => dropBiometricWrap()),

    takeBiometricStop: () => null,

    destroy: () => exclusive(destroyOwned),
  };
}
