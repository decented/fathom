import { sha256 } from '@noble/hashes/sha2.js';
import { equalBytes, fromBase64, HEX32, toBase64, toHex, utf8 } from '../../core/bytes';
import type { KeyStore, Locks } from '../../core/ports';
import { DEVICE_SETUP_OPEN_MAX_BYTES } from '../../core/sync/device-setup-metadata';
import { GRACE_STORE, KEYS_DB, VALUES_STORE, type StringSlots } from './keystore-storage';
import { browserDeviceSetupGrace, deviceSetupGraceWrapped, withDeviceSetupWrapping, type DeviceSetupGrace } from './device-setup-wrapping';

export class DeviceSetupSourceKeyHeld extends Error {
  constructor(readonly reason: 'absent' | 'unsupported-schema' | 'unsupported-wrapping' | 'corrupt' | 'scope-too-large' | 'retired' | 'readonly' | 'changed-image') {
    super('Native source key read: ' + reason);
  }
}
function held(reason: DeviceSetupSourceKeyHeld['reason']): never { throw new DeviceSetupSourceKeyHeld(reason); }
const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const reason = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'reason')!.get!;
const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
const sizeOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!;
const wipe = (bytes: Uint8Array): void => { Uint8Array.prototype.fill.call(bytes, 0); };
const size = (bytes: Uint8Array): number => sizeOf.call(bytes) as number;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
type Image = { rows: Map<string, Uint8Array>; wrapped: string; handle: CryptoKey };
export interface DeviceSetupSourceKeyView {
  readonly keys: KeyStore;
  readonly rawIdentitySha256: string;
  check(): void;
}

/** Private source prerequisite, never a profile/binding/transport grant. The
 * caller must already own the exact selected source's actual profile and Store
 * writers, and independently authenticate registry, native Store and authority.
 * Only existing canonical GRACE state is supported. No probe, repair, unlock UI,
 * namespace creation or mutation; target helpers retain their stricter contract.
 * Actual callback and abandoned decrypts drain before borrowed bytes are wiped,
 * closing native parity is checked and either key writer is released. */
export async function withNativeDeviceSetupSourceKey<T>(args: {
  factory: IDBFactory; strings: StringSlots; locks: Locks; profile: string;
  signal?: AbortSignal; check(): void; work(view: DeviceSetupSourceKeyView): Promise<T>;
}): Promise<T> {
  let failed = false, failure: unknown, active = false, changed = false;
  let db: IDBDatabase | null = null, key: CryptoKey | null = null, signal: AbortSignal | undefined;
  let image: Image | null = null, capturedWrapping: string | null = null;
  let value!: T;
  const pending = new Set<Promise<unknown>>(), borrowed = new Set<Uint8Array>();
  let reads = 0, cipherBytes = 0, plainBytes = 0;
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const clear = (bytes: Uint8Array): void => { try { wipe(bytes); } catch (error) { latch(error); } };
  const logical = args.check;
  const base = (): void => {
    if (failed) throw failure;
    try { logical.call(args); if (signal !== undefined && aborted.call(signal)) throw reason.call(signal); if (changed) held('retired'); }
    catch (error) { throw latch(error); }
  };
  base(); const profile = args.profile; base(); if (typeof profile !== 'string' || !HEX32.test(profile)) held('corrupt');
  const factory = args.factory; base(); const suppliedStrings = args.strings; base(); const locks = args.locks; base(); const work = args.work; base();
  if (typeof work !== 'function') held('corrupt');
  const prefix = 'fathom-' + profile + '.';
  // The wrapping is held (device-setup-wrapping.ts) through the read: localStorage in the browser, the native vault image in the Android app.
  let strings = suppliedStrings, location: DeviceSetupGrace = browserDeviceSetupGrace(profile);
  const wrapping = (): string => {
    base(); const slots = strings as StringSlots & { readonly length: number; key(index: number): string | null };
    const keyAt = slots.key; base(); const count = slots.length; base();
    if (typeof keyAt !== 'function' || !Number.isSafeInteger(count) || count < 0 || count > 8192) held('unsupported-wrapping');
    const found = new Map<string, string>(); let units = 0;
    for (let index = 0; index < count; index++) {
      base(); const name = keyAt.call(slots, index); base();
      if (typeof name !== 'string' || name.length > 1024 || (units += name.length) > 4 * 1024 * 1024) held('unsupported-wrapping');
      if (!name.startsWith(prefix)) continue;
      if (found.has(name) || name !== prefix + 'method' && name !== prefix + 'deviceSetupIncarnation') held('unsupported-wrapping');
      const get = slots.getItem; base(); const item = get.call(slots, name); base();
      if (name === prefix + 'method' ? item !== 'grace' : item !== 'v1') held('unsupported-wrapping');
      found.set(name, item!);
    }
    const finalCount = slots.length; base();
    if (finalCount !== count || found.get(prefix + 'method') !== 'grace') held('unsupported-wrapping');
    return JSON.stringify([...found].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  };
  const current = (): void => { base(); if (!active || key === null) throw latch(new DeviceSetupSourceKeyHeld('retired')); };
  function track<R>(run: () => Promise<R>): Promise<R> {
    let yes!: (value: R) => void, no!: (error: unknown) => void;
    const actual = new Promise<R>((resolve, reject) => { yes = resolve; no = reject; }); pending.add(actual);
    void actual.then(() => pending.delete(actual), error => { latch(error); pending.delete(actual); });
    try { current(); run().then(yes, no); } catch (error) { no(latch(error)); }
    const exposed = actual.then(result => { current(); return result; }).catch(error => { throw latch(error); }); void exposed.catch(() => {}); return exposed;
  }
  function refuse(): Promise<never> {
    let error: unknown;
    try { current(); held('readonly'); } catch (caught) { error = latch(caught); }
    const rejected = Promise.reject(error); void rejected.catch(() => {}); return rejected;
  }
  const keys: KeyStore = Object.freeze({
    get(name: string) {
      try { current(); if (typeof name !== 'string' || !name.length || name.length > 1024 || LONE_SURROGATE.test(name)) held('corrupt'); if (++reads > 8192) held('scope-too-large'); }
      catch (error) { const rejected = Promise.reject(latch(error)); void rejected.catch(() => {}); return rejected; }
      return track(async () => {
        const row = image!.rows.get(name); current(); if (!row) return null;
        const bytes = size(row); if (bytes > DEVICE_SETUP_OPEN_MAX_BYTES - cipherBytes) held('scope-too-large'); cipherBytes += bytes;
        const cipher = new Uint8Array(bytes); Uint8Array.prototype.set.call(cipher, row);
        try {
          const subtle = crypto.subtle; current(); const decrypt = subtle.decrypt; current();
          const output = await decrypt.call(subtle, { name: 'AES-GCM', iv: cipher.subarray(0, 12) as BufferSource,
            additionalData: utf8('fathom-keystore-v1|' + profile + '|' + name) as BufferSource, tagLength: 128 }, key!, cipher.subarray(12) as BufferSource);
          if (!(output instanceof ArrayBuffer) || Object.getPrototypeOf(output) !== ArrayBuffer.prototype) held('corrupt');
          const plain = new Uint8Array(output); borrowed.add(plain); current();
          if (size(plain) > DEVICE_SETUP_OPEN_MAX_BYTES - plainBytes) held('scope-too-large'); plainBytes += size(plain); return plain;
        } finally { clear(cipher); }
      });
    }, put: refuse, delete: refuse,
  });
  const open = (): Promise<IDBDatabase> => new Promise((resolve, reject) => {
    base(); const request = factory.open(KEYS_DB); let absent = false;
    request.onupgradeneeded = () => { absent = true; db = request.result; try { request.transaction!.abort(); } catch (error) { latch(error); } };
    request.onerror = () => { reject(latch(absent ? new DeviceSetupSourceKeyHeld('absent') : request.error)); };
    request.onsuccess = () => {
      db = request.result;
      try {
        base(); if (absent || db.version !== 1 || db.objectStoreNames.length !== 2 || !db.objectStoreNames.contains(VALUES_STORE) || !db.objectStoreNames.contains(GRACE_STORE)) held('unsupported-schema');
        db.onversionchange = () => { changed = true; try { db?.close(); } catch (error) { latch(error); } }; resolve(db);
      } catch (error) { reject(latch(error)); }
    };
  });
  const capture = (): Promise<Image> => new Promise((resolve, reject) => {
    base(); const tx = db!.transaction([VALUES_STORE, GRACE_STORE], 'readonly');
    const rows = new Map<string, Uint8Array>(); let broken = false, cause: unknown, total = -1, done = false, graceDone = false, record: unknown, bytes = 0, units = 0;
    const fail = (error: unknown): void => { if (!broken) { broken = true; cause = latch(error); } try { tx.abort(); } catch { /* own native terminal */ } };
    tx.onabort = () => { for (const row of rows.values()) clear(row); reject(broken ? cause : latch(tx.error)); };
    tx.oncomplete = () => {
      try {
        base(); if (broken) throw cause; if (!done || !graceDone || rows.size !== total || !rows.size) held('absent');
        if (!record || typeof record !== 'object' || Object.getPrototypeOf(record) !== Object.prototype || Reflect.ownKeys(record).length !== 2) held('corrupt');
        const handle = Object.getOwnPropertyDescriptor(record, 'handle'), wrappedField = Object.getOwnPropertyDescriptor(record, 'wrapped');
        const wrapped = wrappedField && Object.hasOwn(wrappedField, 'value') ? deviceSetupGraceWrapped(location, wrappedField.value) : undefined;
        if (!handle || !Object.hasOwn(handle, 'value') || typeof wrapped !== 'string' || wrapped.length !== 124
          || !(handle.value instanceof CryptoKey) || handle.value.type !== 'secret' || handle.value.extractable || handle.value.algorithm.name !== 'AES-GCM'
          || (handle.value.algorithm as AesKeyAlgorithm).length !== 256 || handle.value.usages.length !== 2 || !handle.value.usages.includes('encrypt') || !handle.value.usages.includes('decrypt')) held('corrupt');
        resolve({ rows, handle: handle.value as CryptoKey, wrapped });
      } catch (error) { for (const row of rows.values()) clear(row); reject(latch(error)); }
    };
    try {
      const values = tx.objectStore(VALUES_STORE), slot = tx.objectStore(GRACE_STORE);
      for (const store of [values, slot]) if (store.keyPath !== null || store.autoIncrement || store.indexNames.length) held('unsupported-schema');
      const range = IDBKeyRange.bound(profile + '/', profile + '0', false, true), counted = values.count(range);
      counted.onsuccess = () => {
        try {
          base(); total = counted.result; if (!Number.isSafeInteger(total) || total < 1) held('absent'); if (total > 8192) held('scope-too-large');
          const scan = values.openCursor(range);
          scan.onsuccess = () => {
            try {
              base(); const cursor = scan.result; if (!cursor) { done = true; return; }
              const full = cursor.primaryKey;
              if (typeof full !== 'string' || !full.startsWith(profile + '/')) held('corrupt');
              const name = full.slice(33), value = cursor.value as unknown;
              if (!name.length || name.length > 1024 || LONE_SURROGATE.test(name) || rows.has(name) || (units += name.length) > 4 * 1024 * 1024 || !(value instanceof Uint8Array)) held('corrupt');
              const length = size(value); if (length < 28 || length > DEVICE_SETUP_OPEN_MAX_BYTES - bytes) held('scope-too-large'); bytes += length;
              const copy = new Uint8Array(length); Uint8Array.prototype.set.call(copy, value); rows.set(name, copy); cursor.continue();
            } catch (error) { fail(error); }
          }; scan.onerror = () => fail(scan.error);
        } catch (error) { fail(error); }
      }; counted.onerror = () => fail(counted.error);
      const graceKey = location.key; if (graceKey === null) held('absent');
      const count = slot.count(graceKey); count.onerror = () => fail(count.error);
      count.onsuccess = () => {
        try {
          base(); if (count.result !== 1) held('absent'); const request = slot.get(graceKey); request.onerror = () => fail(request.error);
          request.onsuccess = () => { try { base(); record = request.result; graceDone = true; } catch (error) { fail(error); } };
        } catch (error) { fail(error); }
      };
    } catch (error) { fail(error); }
  });
  const unwrap = async (snapshot: Image): Promise<Uint8Array> => {
    const cipher = fromBase64(snapshot.wrapped); let plain: Uint8Array | null = null, raw: Uint8Array | null = null;
    try {
      if (size(cipher) !== 92 || toBase64(cipher) !== snapshot.wrapped) held('corrupt');
      if (size(cipher) > DEVICE_SETUP_OPEN_MAX_BYTES - cipherBytes) held('scope-too-large'); cipherBytes += size(cipher);
      base(); const output = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: cipher.subarray(0, 12) as BufferSource }, snapshot.handle, cipher.subarray(12) as BufferSource);
      if (!(output instanceof ArrayBuffer) || Object.getPrototypeOf(output) !== ArrayBuffer.prototype) held('corrupt');
      plain = new Uint8Array(output); base(); if (size(plain) !== 64 || size(plain) > DEVICE_SETUP_OPEN_MAX_BYTES - plainBytes) held('corrupt'); plainBytes += size(plain);
      raw = new Uint8Array(32);
      const nibble = (value: number): number => value >= 48 && value <= 57 ? value - 48 : value >= 97 && value <= 102 ? value - 87 : -1;
      for (let index = 0; index < 32; index++) { const high = nibble(plain[index * 2]!), low = nibble(plain[index * 2 + 1]!); if (high < 0 || low < 0) held('corrupt'); raw[index] = (high << 4) | low; }
      const result = raw; raw = null; return result;
    } finally { clear(cipher); if (plain) clear(plain); if (raw) clear(raw); }
  };
  const identity = (snapshot: Image): string => {
    const hash = sha256.create().update(utf8(snapshot.wrapped));
    for (const [name, row] of [...snapshot.rows].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) hash.update(utf8(JSON.stringify([name, size(row)]))).update(row);
    return toHex(hash.digest());
  };
  const stop = (): void => { try { if (signal !== undefined && aborted.call(signal)) latch(reason.call(signal)); } catch (error) { latch(error); } };
  const read = async (): Promise<void> => {
  try {
    signal = args.signal; base(); if (signal !== undefined) { add.call(signal, 'abort', stop); base(); }
    capturedWrapping = wrapping();
    await locks.withLock('fathom-keystore-' + profile, async () => {
      base(); await locks.withLock('fathom-keystore-io-' + profile, async () => {
        let raw: Uint8Array | null = null;
        try {
          base(); if (wrapping() !== capturedWrapping) held('changed-image'); await open(); base(); image = await capture(); base();
          raw = await unwrap(image); base(); key = await crypto.subtle.importKey('raw', raw as BufferSource, { name: 'AES-GCM' }, false, ['decrypt']); base();
          const digest = identity(image); base(); active = true;
          try { value = await work.call(undefined, Object.freeze({ keys, rawIdentitySha256: digest, check: current })); } finally { active = false; }
        } catch (error) { latch(error); }
        finally {
          active = false; while (pending.size) await Promise.allSettled([...pending]);
          key = null; for (const plain of borrowed) clear(plain); borrowed.clear();
          try {
            if (!failed) {
              base(); if (wrapping() !== capturedWrapping) held('changed-image');
              const after = await capture(); let fresh: Uint8Array | null = null;
              try { fresh = await unwrap(after); base(); if (!raw || !equalBytes(raw, fresh) || identity(after) !== identity(image!)) held('changed-image'); }
              finally { if (fresh) clear(fresh); for (const row of after.rows.values()) clear(row); }
              base();
            }
          } catch (error) { latch(error); }
          if (raw) clear(raw); if (image) for (const row of image.rows.values()) clear(row); image = null;
          if (db) { try { db.close(); } catch (error) { latch(error); } db = null; }
        }
        if (failed) throw failure;
      }); base();
    }); base();
  } catch (error) { latch(error); }
  finally { if (signal !== undefined) { try { remove.call(signal, 'abort', stop); } catch (error) { latch(error); } } }
  };
  try { await withDeviceSetupWrapping(suppliedStrings, profile, wrapping => { strings = wrapping.strings; location = wrapping.grace; return read(); }); }
  catch (error) { latch(error); }
  if (!failed) { try { base(); if (wrapping() !== capturedWrapping) held('changed-image'); } catch (error) { latch(error); } }
  if (failed) throw failure; return value;
}
