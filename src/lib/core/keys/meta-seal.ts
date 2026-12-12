import { metaKeyName } from './meta-key-name';
import { gcm } from '@noble/ciphers/aes.js';
import * as nip44 from 'nostr-tools/nip44';
import { concat, equalBytes, fromBase64, fromHex, fromUtf8, HEX64, toBase64, toHex, utf8 } from '../bytes';
import type { DeviceKey } from '../events/fact-event';
import { isPlainObject } from '../facts/content';
import type { IdentitySigner, KeyStore, Rng } from '../ports';
import { META, type Store, type Write } from '../store/store';
import { SIGNER_ERRORS } from './root-lock';
import { OpeningScope } from '../opening';

/**
 * KeyStore name of the key that seals family data kept in the store's `meta` (spec 05 §4 "Decrypt into memory", 14 §3: core
 * owns this name). Value: 32 random bytes, made the first time a writer session opens a profile.
 */
export { metaKeyName } from './meta-key-name';

/**
 * Fixed `meta` keys that carry family data outside facts, and so are sealed at rest (spec 05 §4):
 *  - `anchor`: the trust anchor, a person's pubkey (the family seed);
 *  - `family`: the family id (the family seed);
 *  - `records`: the accepted record chain, raw signed 4464 events: names, pubkeys, vault ids, tier ids, root fingerprints;
 *  - `recovery`: recovery's and a self-binding's sealed-but-unstored facts with their plaintext requests (fact content);
 *  - `signq`: the sign queue's batch, close and removal templates and the signed batches: they link the identity to the device key
 *    (spec 05 §4: "The signing queue is sealed too", 04 §6: relays see no batches and no identity-to-device links).
 * The reserved dynamic `record-fanout:`, `epoch-fanout:`, `epoch-handover:`, `device-setup:` and `reroot-publication:` namespaces carry sealed local evidence; the strict classifier below
 * accepts its supported opaque intent/proof names and rejects malformed or unsupported reserved names. Other `meta` names
 * are counters, clock readings, the schema version, the restore marker (a file hash and event ids) or the meta lock
 * (ciphertext), none of it family data. (The outbox's relay URLs and a blob's `servers` stay in clear: they are
 * not in `meta`, and name no person.)
 */
export const SEALED_META: readonly string[] = [META.anchor, META.familyId, META.records, META.recovery, META.signQueue];

/** Opaque local creation evidence; never exported or a publication grant. */
export const RECORD_FANOUT_META_PREFIX = 'record-fanout:';
export const RECORD_FANOUT_INTENT_META_PREFIX = 'record-fanout:i1:';
export const RECORD_FANOUT_PROOF_META_PREFIX = 'record-fanout:p1:';
export const EPOCH_FANOUT_META_PREFIX = 'epoch-fanout:';
export const EPOCH_FANOUT_INTENT_META_PREFIX = 'epoch-fanout:i1:';
export const EPOCH_FANOUT_PROOF_META_PREFIX = 'epoch-fanout:p1:';
export const DEVICE_SETUP_META_PREFIX = 'device-setup:';
export const DEVICE_SETUP_INDEX_META_NAME = 'device-setup:index:v1';
export const DEVICE_SETUP_JOURNAL_META_PREFIX = 'device-setup:i1:';
export const DEVICE_SETUP_PROOF_META_PREFIX = 'device-setup:p1:';
/** A re-root wrap's local origin (sync/reroot-publication-evidence.ts): proof names only (`p1:`). */
export const REROOT_PUBLICATION_META_PREFIX = 'reroot-publication:';
export const REROOT_PUBLICATION_PROOF_META_PREFIX = 'reroot-publication:p1:';
/** A `devices` hello's local origin (sync/hello-publication-evidence.ts): proof names (`p1:`) and one marker per listed device (`i1:`). */
export const HELLO_PUBLICATION_META_PREFIX = 'hello-publication:';
export const HELLO_PUBLICATION_PROOF_META_PREFIX = 'hello-publication:p1:';
export const HELLO_PUBLICATION_MARKER_META_PREFIX = 'hello-publication:i1:';
/** Accepted settings-chain proof copies for the mode-1 farewell. Never ordinary record-fanout authority. */
export const RECORD_HISTORY_META_PREFIX = 'record-history:';
export const RECORD_HISTORY_PROOF_META_PREFIX = 'record-history:p1:';
export const RECORD_HISTORY_MARKER_META_PREFIX = 'record-history:i1:';
/** The managing guardian's attested devices (sync/attested-devices.ts, M4 task 11c): one sealed list under one fixed name (`i1:` and SHA-256 of "fathom-guardian-attest-v1"). */
export const GUARDIAN_ATTEST_META_PREFIX = 'guardian-attest:';
export const GUARDIAN_ATTEST_META_NAME = 'guardian-attest:i1:aa25ad760fc577a236aac9dc26f54c1835627837cf085b4163538cbe393047d9';
/** The epoch keys a child's set-up packet handed over, as this device's delivery evidence (sync/epoch-handover.ts, ruling F7): record names only (`p1:`).
 * Never publication, retry or retirement work, never exported, never deleted. */
export const EPOCH_HANDOVER_META_PREFIX = 'epoch-handover:';
export const EPOCH_HANDOVER_RECORD_META_PREFIX = 'epoch-handover:p1:';
/**
 * Private shared calendars (spec 09 B.4, B.8): sealed local values named by one 32-hex id, never exported, synced or sent.
 *  - `pcal-follow:<follow id>`: the read keys this profile holds for a followed private calendar, one per epoch (JSON `{"v":1,"keys":{"<n>":"<64 hex>"}}`);
 *  - `pcal-pub:<share item id>`: the publisher device's record of what it sent for a share (`d` to plaintext hash, `rev` and `created_at`).
 */
export const PCAL_FOLLOW_META_PREFIX = 'pcal-follow:';
export const PCAL_PUB_META_PREFIX = 'pcal-pub:';
const ID_META_PREFIXES = [PCAL_FOLLOW_META_PREFIX, PCAL_PUB_META_PREFIX];

const LOCAL_META_PREFIXES = ['local-concern:', RECORD_FANOUT_META_PREFIX, EPOCH_FANOUT_META_PREFIX, DEVICE_SETUP_META_PREFIX, REROOT_PUBLICATION_META_PREFIX, HELLO_PUBLICATION_META_PREFIX, RECORD_HISTORY_META_PREFIX, GUARDIAN_ATTEST_META_PREFIX, EPOCH_HANDOVER_META_PREFIX];

/** The entire purpose namespace is reserved, including unsupported versions. */
export function isSealedMetaName(name: string): boolean {
  if (name === DEVICE_SETUP_INDEX_META_NAME) return true;
  for (const prefix of ID_META_PREFIXES) if (name.startsWith(prefix)) {
    if (!/^[0-9a-f]{32}$/.test(name.slice(prefix.length))) throw new MetaSealError('unsupported private calendar metadata name');
    return true;
  }
  for (const prefix of LOCAL_META_PREFIXES) if (name.startsWith(prefix)) {
    const suffix = name.slice(prefix.length);
    if (suffix.length !== 67 || !/^(?:i1|p1):[0-9a-f]{64}$/.test(suffix)) throw new MetaSealError('unsupported fanout metadata name');
    // Hand-over records have record names (`p1:`) only.
    if (prefix === EPOCH_HANDOVER_META_PREFIX && !suffix.startsWith('p1:')) throw new MetaSealError('unsupported fanout metadata name');
    return true;
  }
  return SEALED_META.includes(name);
}

/** A sealed value starts with this. */
const PREFIX = 'm1:';
const NONCE_BYTES = 12;
const aadOf = (name: string): Uint8Array => utf8(`fathom-meta-v1|${name}`);

/** A sealed `meta` value that cannot be opened (wrong or lost key, tampering, a different key name), or no key to seal with. */
export class MetaSealError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MetaSealError';
  }
}

/** Holds the `meta` key in memory. After `wipe` it seals and opens nothing (a zeroed key must never encrypt). */
export interface MetaVault {
  isSealed(stored: string): boolean;
  /** AES-256-GCM under the `meta` key, AAD `fathom-meta-v1|<name>`, fresh 12-byte nonce; `m1:` + base64(nonce ‖ ciphertext ‖ tag). */
  seal(name: string, plain: string): string;
  /** The plaintext. Throws `MetaSealError` for anything that is not a value sealed under this key for this name, a plaintext value included: the seal is also the integrity check, so a planted unsealed record chain or anchor is refused, never read. */
  open(name: string, stored: string): string;
  /**
   * A vault made without a key (a read-only session that found none) looks in the KeyStore once more and keeps what it finds: a writer
   * may have made the key a moment ago. True when it now holds a key. False when it already had one, or there is still none.
   */
  reload(): Promise<boolean>;
  wipe(): void;
}

/** `reload` fetches the key again from wherever `key` came from (a fresh array); without it `reload()` finds nothing. */
export function createMetaVault(key: Uint8Array | null, rng: Rng | null, reload: (() => Promise<Uint8Array | null>) | null = null): MetaVault {
  let k = key;
  let wiped = false;
  const live = (): Uint8Array => {
    if (!k) throw new MetaSealError('the meta key is not available');
    return k;
  };
  return {
    isSealed: (stored) => stored.startsWith(PREFIX),
    seal(name, plain) {
      isSealedMetaName(name); // Validate reserved names even when called directly.
      if (!rng) throw new MetaSealError('this meta vault cannot seal');
      const nonce = rng.bytes(NONCE_BYTES);
      return PREFIX + toBase64(concat(nonce, gcm(live(), nonce, aadOf(name)).encrypt(utf8(plain))));
    },
    open(name, stored) {
      isSealedMetaName(name);
      try {
        if (!stored.startsWith(PREFIX)) throw new Error('not sealed');
        const body = fromBase64(stored.slice(PREFIX.length));
        if (body.length < NONCE_BYTES + 16) throw new Error('short');
        return fromUtf8(gcm(live(), body.subarray(0, NONCE_BYTES), aadOf(name)).decrypt(body.subarray(NONCE_BYTES)));
      } catch (e) {
        throw e instanceof MetaSealError ? e : new MetaSealError(`the sealed meta value ${name} cannot be opened`);
      }
    },
    async reload() {
      if (k || !reload) return false;
      const fresh = await reload();
      if (!fresh) return false;
      if (wiped) {
        fresh.fill(0);
        return false;
      }
      k = fresh;
      return true;
    },
    wipe() {
      wiped = true;
      k?.fill(0);
      k = null;
      reload = null;
    },
  };
}

/** The `meta` key from the KeyStore: null if absent; throws if it is there but not 32 bytes. Returns a fresh array. */
async function loadMetaKey(keyStore: KeyStore): Promise<Uint8Array | null> {
  const k = await keyStore.get(metaKeyName);
  if (k === null) return null;
  if (k.length !== 32) {
    k.fill(0);
    throw new MetaSealError('the meta key is malformed');
  }
  return k;
}

/** How the meta lock's JSON is shaped: `from` is the device key that made it, `ct` the NIP-44 v2 payload. */
interface MetaLockText {
  v: 1;
  from: string;
  ct: string;
}

/**
 * The meta lock (spec 05 §4 "Decrypt into memory", made like a root lock, 04 §3): the `meta` key NIP-44-encrypted from the device
 * key to the person's identity, so a forgotten-lock re-key can get the key back with the signer (15 §4). It is local-only and never
 * published, so it is one flat NIP-44 payload, not a three-layer gift wrap. JSON text
 * `{"v":1,"from":"<device pubkey>","ct":"<NIP-44 v2>"}`; the plaintext is `{"v":1,"type":"meta","key":"<64 hex>"}`.
 */
export function buildMetaLock(args: { device: DeviceKey; person: string; key: Uint8Array; rng: Rng }): string {
  const { device, person, key, rng } = args;
  if (!HEX64.test(person)) throw new Error('meta lock: the person must be 64 lowercase hex');
  if (key.length !== 32) throw new Error('meta lock: the key must be 32 bytes');
  const payload = JSON.stringify({ v: 1, type: 'meta', key: toHex(key) });
  // spec 15 §3-§4: the device-identity conversation key is zeroed once used (review G1-04).
  const conversation = nip44.getConversationKey(device.secretKey, person);
  try {
    const lock: MetaLockText = { v: 1, from: device.pubkey, ct: nip44.encrypt(payload, conversation, rng.bytes(32)) };
    return JSON.stringify(lock);
  } finally {
    conversation.fill(0);
  }
}

function parseMetaLock(text: string): MetaLockText | null {
  try {
    const o: unknown = JSON.parse(text);
    if (!isPlainObject(o) || o.v !== 1 || typeof o.from !== 'string' || !HEX64.test(o.from) || typeof o.ct !== 'string' || o.ct.length > 1024) return null;
    return { v: 1, from: o.from, ct: o.ct };
  } catch {
    return null;
  }
}

/** The device pubkey a meta lock says made it (`from`), or null if the text is not a well-formed meta lock. The caller compares it with the device the profile registry records. */
export function metaLockFrom(text: string): string | null {
  return parseMetaLock(text)?.from ?? null;
}

function keyOfPayload(plain: string): Uint8Array | null {
  try {
    const p: unknown = JSON.parse(plain);
    if (!isPlainObject(p) || p.v !== 1 || p.type !== 'meta' || typeof p.key !== 'string' || !HEX64.test(p.key)) return null;
    return fromHex(p.key, 32);
  } catch {
    return null;
  }
}

/**
 * Open a meta lock with the identity's signer: one `signer.nip44.decrypt` call. The key (a fresh array; the caller zeroes it),
 * `null` for a lock that is malformed, not made for this signer or does not decrypt (settled for good), or `{ signerError: true }`
 * when the signer refused or did not answer (not settled: ask again, spec 05 §9, 03 §3).
 */
export async function openMetaLock(args: { lock: string; signer: IdentitySigner }): Promise<Uint8Array | null | { signerError: true }> {
  const lock = parseMetaLock(args.lock);
  if (!lock) return null;
  let plain: unknown;
  try {
    plain = await args.signer.nip44.decrypt(lock.from, lock.ct);
  } catch (err) {
    return err instanceof Error && SIGNER_ERRORS.has(err.name) ? { signerError: true } : null;
  }
  return typeof plain === 'string' ? keyOfPayload(plain) : null;
}

/** Whether `lockText` is a meta lock this device made for `key` (the device key opens its own lock: the conversation key is the same both ways). */
function lockHolds(lockText: string | null, key: Uint8Array, device: DeviceKey, person: string): boolean {
  const lock = lockText === null ? null : parseMetaLock(lockText);
  if (!lock || lock.from !== device.pubkey) return false;
  let conversation: Uint8Array | null = null;
  try {
    // spec 15 §3-§4: the decoded key copy is zeroed once compared, and the conversation key once used (review G1-04).
    conversation = nip44.getConversationKey(device.secretKey, person);
    const inner = keyOfPayload(nip44.decrypt(lock.ct, conversation));
    try {
      return inner !== null && equalBytes(inner, key);
    } finally {
      inner?.fill(0);
    }
  } catch {
    return false;
  } finally {
    conversation?.fill(0);
  }
}

const RETRIES = 5;
const RETRY_MS = 40;
/** No timer in core: the caller's `pause` (the app's timers) waits; without one the wait is only a yield, and the lazy reload does the work. */
const yieldOnly = (): Promise<void> => Promise.resolve();

/**
 * The vault for a profile. With `create` (a writer session), a missing key is made, once, unless a sealed slot of the store already holds a
 * value, or any reserved dynamic metadata name is present: then the key was lost and a new one would leave that value unreadable for good, so it throws instead. The key goes into the
 * KeyStore before anything is sealed under it (a reader that sees sealed data then finds the key), and the meta lock (see `buildMetaLock`)
 * is written to the store whenever it is missing or does not hold the key (a crash between the two writes is mended on the next open).
 * A person that is not a valid pubkey gets no lock (nothing to address it to; only tests open one so).
 * Without `create` a missing key gives a vault that cannot seal or open, but only after a short wait when the store already holds
 * sealed data: a writer may be between making the key and sealing, and the key shows up a moment later (reading a sealed value
 * with no key throws `MetaSealError`, which the app routes to the re-key, so a transient miss must not reach it). A reader that still
 * has no key when it first reads a sealed value looks once more (`MetaVault.reload`, see `sealedMetaStore`): a writer that made the key
 * and sealed its first value between the reader's two looks is found then.
 */
export async function openMetaVault(args: {
  keyStore: KeyStore;
  store: Pick<Store, 'meta' | 'metaHasPrefix' | 'commit'>;
  rng: Rng;
  create: boolean;
  device: DeviceKey;
  person: string;
  pause?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}): Promise<MetaVault> {
  const scope = new OpeningScope(args.signal);
  const load = () => scope.acquire(() => loadMetaKey(args.keyStore), (key) => { key?.fill(0); });
  try {
  let key = await load();
  const sealedPresent = async (): Promise<boolean> => {
    for (const name of SEALED_META) if ((await scope.wait(() => args.store.meta(name))) !== null) return true;
    for (const prefix of [...LOCAL_META_PREFIXES, ...ID_META_PREFIXES]) if (await scope.wait(() => args.store.metaHasPrefix(prefix))) return true;
    return false;
  };
  if (!key && !args.create) {
    for (let i = 0; i < RETRIES && (await sealedPresent()); i++) {
      await scope.wait(() => (args.pause ?? yieldOnly)(RETRY_MS));
      key = await load();
      if (key) break;
    }
    scope.check();
    const vault = createMetaVault(key, args.rng, () => loadMetaKey(args.keyStore));
    scope.finish();
    return vault;
  }
  if (!key) {
    if (await sealedPresent()) throw new MetaSealError('the profile holds family data but its meta key is gone');
    const fresh = args.rng.bytes(32);
    scope.defer(() => { fresh.fill(0); });
    try {
      const copy = fresh.slice();
      const release = scope.defer(() => { copy.fill(0); });
      try {
        await scope.wait(() => args.keyStore.put(metaKeyName, copy));
      } finally {
        copy.fill(0);
        release();
      }
    } catch (e) {
      // spec 15 §3-§4: a key that never reached the KeyStore is not kept in memory either.
      fresh.fill(0);
      throw e;
    }
    key = fresh;
  }
  if (args.create && HEX64.test(args.person)) {
    const have = await scope.wait(() => args.store.meta(META.metaLock));
    if (!lockHolds(have, key, args.device, args.person)) {
      await scope.wait(() => args.store.commit({ meta: { [META.metaLock]: buildMetaLock({ device: args.device, person: args.person, key, rng: args.rng }) } }));
    }
  }
  scope.check();
  const vault = createMetaVault(key, args.rng);
  scope.finish();
  return vault;
  } catch (error) {
    scope.cancel();
    throw error;
  }
}

/**
 * The store as the session sees it: the sealed `meta` keys are plaintext going in and coming out; on disk they are `m1:`
 * values. Every other method and key passes straight through, so nothing else in core knows about the sealing.
 */
export function sealedMetaStore(inner: Store, vault: MetaVault): Store {
  return new Proxy(inner, {
    get(target, prop) {
      if (prop === 'meta') {
        return async (key: string): Promise<string | null> => {
          const sealed = isSealedMetaName(key);
          const raw = await target.meta(key);
          if (raw === null || !sealed) return raw;
          try {
            return vault.open(key, raw);
          } catch (e) {
            // A keyless reader: the writer may have made the key since it looked. One more look, one more try.
            if (!(e instanceof MetaSealError) || !(await vault.reload())) throw e;
            return vault.open(key, raw);
          }
        };
      }
      if (prop === 'commit') {
        return (w: Write): Promise<void> => {
          if (!w.meta) return target.commit(w);
          // Validate all names before sealing anything, including null deletes.
          const entries = Object.entries(w.meta).map(([key, value]) => ({ key, value, sealed: isSealedMetaName(key) }));
          const meta = Object.fromEntries(entries.map(({ key, value, sealed }) => [key, value !== null && sealed ? vault.seal(key, value) : value]));
          return target.commit({ ...w, meta });
        };
      }
      const v: unknown = Reflect.get(target, prop);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

/**
 * One sealed `meta` value, opened with the profile's `meta` key from `keyStore` (for restore, export and tests: the session
 * has its own vault). Null when there is no such value. Throws `MetaSealError` when it is sealed and cannot be opened (no key included).
 */
export async function readSealedMeta(store: Pick<Store, 'meta'>, keyStore: KeyStore, name: string): Promise<string | null> {
  isSealedMetaName(name);
  const raw = await store.meta(name);
  if (raw === null) return null;
  const vault = createMetaVault(await loadMetaKey(keyStore), null);
  try {
    return vault.open(name, raw);
  } finally {
    vault.wipe();
  }
}
