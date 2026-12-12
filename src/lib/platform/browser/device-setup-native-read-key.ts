import { fromBase64, HEX32, toBase64, utf8 } from '../../core/bytes';
import type { KeyStore, Locks } from '../../core/ports';
import { DEVICE_SETUP_OPEN_MAX_BYTES } from '../../core/sync/device-setup-metadata';
import { GRACE_STORE, KEYS_DB, VALUES_STORE, type StringSlots } from './keystore-storage';

export class DeviceSetupNativeReadKeyHeld extends Error {
  constructor(readonly reason: 'absent' | 'unsupported-schema' | 'unsupported-wrapping' | 'corrupt' | 'scope-too-large' | 'retired' | 'readonly') { super('Native device setup key read: ' + reason); }
}
function held(reason: DeviceSetupNativeReadKeyHeld['reason']): never { throw new DeviceSetupNativeReadKeyHeld(reason); }
const fill = Uint8Array.prototype.fill;
const lengthOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!;
const offsetOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteOffset')!.get!;
const bufferOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'buffer')!.get!;
const bufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const wipe = (bytes: Uint8Array): void => { fill.call(bytes, 0); };
const byteLength = (bytes: Uint8Array): number => lengthOf.call(bytes) as number;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
export interface DeviceSetupNativeReadView { readonly keys: KeyStore; check(): void }

/** No injected GraceSlots, ordinary adoption, repair or mutation. Caller owns the actual
 * profile/native Store writers and independently authenticates bootstrap/namespace ownership.
 * Supporting an existing removing-v1 stamp grants only private read access for recovery. */
export async function withNativeDeviceSetupReadKey<T>(args: {
  factory: IDBFactory; profile: string; strings: StringSlots; locks: Locks; check(): void;
  work(view: DeviceSetupNativeReadView): Promise<T>;
}): Promise<T> {
  const check = args.check; check.call(args);
  const result = await readOwned(args, () => check.call(args)); result.finalCheck(); check.call(args); return result.value;
}
async function readOwned<T>(args: {
  factory: IDBFactory; profile: string; strings: StringSlots; locks: Locks; check(): void;
  work(view: DeviceSetupNativeReadView): Promise<T>;
}, logical: () => void): Promise<{ value: T; finalCheck(): void }> {
  let db: IDBDatabase | null = null, changed = false, failed = false, failure: unknown, active = false;
  let key: CryptoKey | null = null, stamp = ''; let result!: T;
  const pending = new Set<Promise<unknown>>(), borrowed = new Set<Uint8Array>();
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  logical(); const profile = args.profile; logical(); if (typeof profile !== 'string' || !HEX32.test(profile)) held('corrupt');
  const strings = args.strings; logical(); const locks = args.locks; logical(); const factory = args.factory; logical(); const work = args.work; logical(); if (typeof work !== 'function') held('corrupt');
  const namespace = 'fathom-' + profile, prefix = namespace + '.', incarnation = prefix + 'deviceSetupIncarnation';
  const base = (): void => {
    if (failed) throw failure;
    try { logical(); if (changed) held('retired'); if (stamp) { const get = strings.getItem; logical(); const actual = get.call(strings, incarnation); logical(); if (actual !== stamp) held('retired'); } }
    catch (error) { throw latch(error); }
  };
  function wrapping(): void { try { inspectWrapping(); } catch (error) { throw latch(error); } }
  function inspectWrapping(): void {
    base(); const slots = strings as StringSlots & { readonly length: number; key(index: number): string | null };
    const keyAt = slots.key; base(); const count = slots.length; base();
    if (typeof keyAt !== 'function' || !Number.isSafeInteger(count) || count < 0 || count > 8192) held('unsupported-wrapping');
    const expected = new Map([[incarnation, stamp], [prefix + 'method', 'grace']]), found = new Set<string>(); let units = 0;
    for (let index = 0; index < count; index++) {
      base(); const name = keyAt.call(slots, index); base();
      if (typeof name !== 'string' || name.length > 1024 || (units += name.length) > 4 * 1024 * 1024) held('unsupported-wrapping');
      if (!name.startsWith(prefix)) continue;
      if (!expected.has(name) || found.has(name)) held('unsupported-wrapping'); found.add(name);
      const get = slots.getItem; base(); const value = get.call(slots, name); base(); if (value !== expected.get(name)) held('unsupported-wrapping');
    }
    if (slots.length !== count || found.size !== expected.size) held('unsupported-wrapping'); base();
  }
  const current = (): void => { try { base(); if (!active || key === null) held('retired'); } catch (error) { throw latch(error); } };
  function track<R>(run: () => Promise<R>): Promise<R> {
    let resolve!: (value: R) => void, reject!: (error: unknown) => void;
    const operation = new Promise<R>((yes, no) => { resolve = yes; reject = no; }); pending.add(operation);
    void operation.then(() => pending.delete(operation), error => { latch(error); pending.delete(operation); });
    try { current(); run().then(resolve, reject); } catch (error) { reject(latch(error)); }
    const exposed = operation.then(value => { current(); return value; }).catch(error => { throw latch(error); }); void exposed.catch(() => {}); return exposed;
  }
  function refuse(): Promise<never> {
    let error: unknown; try { current(); held('readonly'); } catch (caught) { error = latch(caught); }
    const rejected = Promise.reject(error); void rejected.catch(() => {}); return rejected;
  }
  let reads = 0, cipherBytes = 0, plainBytes = 0;
  const keys: KeyStore = Object.freeze({
    get(name: string) {
      try { current(); if (typeof name !== 'string' || !name.length || name.length > 1024 || LONE_SURROGATE.test(name)) held('corrupt'); if (++reads > 8192) held('scope-too-large'); }
      catch (error) { const rejected = Promise.reject(latch(error)); void rejected.catch(() => {}); return rejected; }
      return track(async () => {
      try {
      const row = await nativeGet(VALUES_STORE, profile + '/' + name); current(); if (!row.present) return null;
      if (!(row.value instanceof Uint8Array) || Object.getPrototypeOf(row.value) !== Uint8Array.prototype) held('corrupt'); const size = byteLength(row.value), backing = bufferOf.call(row.value) as ArrayBuffer;
      if (!(backing instanceof ArrayBuffer) || offsetOf.call(row.value) !== 0 || bufferLength.call(backing) !== size) held('corrupt');
      if (size < 28 || size > DEVICE_SETUP_OPEN_MAX_BYTES - cipherBytes) held('scope-too-large'); cipherBytes += size;
      const cipher = new Uint8Array(size); Uint8Array.prototype.set.call(cipher, row.value); let plain: Uint8Array | null = null;
      try {
        const subtle = crypto.subtle; current(); const decrypt = subtle.decrypt; current();
        const actual = await decrypt.call(subtle, { name: 'AES-GCM', iv: cipher.subarray(0, 12) as BufferSource, additionalData: utf8('fathom-keystore-v1|' + profile + '|' + name) as BufferSource, tagLength: 128 }, key!, cipher.subarray(12) as BufferSource);
        plain = new Uint8Array(actual); borrowed.add(plain); current();
        if (byteLength(plain) > DEVICE_SETUP_OPEN_MAX_BYTES - plainBytes) held('scope-too-large'); plainBytes += byteLength(plain); return plain;
      } catch (error) { if (plain) wipe(plain); throw latch(error); }
      finally { wipe(cipher); }
      } catch (error) { throw latch(error); }
    }); }, put: refuse, delete: refuse,
  });
  function nativeGet(storeName: string, rowKey: string): Promise<{ present: boolean; value?: unknown }> {
    base(); const transaction = db!.transaction; base();
    return new Promise((resolve, reject) => {
      base(); const tx = transaction.call(db, storeName, 'readonly'); let broken = false, error: unknown, present = false, value: unknown;
      const fail = (caught: unknown): void => { if (!broken) { broken = true; error = latch(caught); } try { tx.abort(); } catch { /* own actual terminal */ } };
      tx.onabort = () => reject(broken ? error : latch(tx.error));
      tx.oncomplete = () => { if (broken) reject(error); else { try { base(); resolve({ present, value }); } catch (caught) { reject(latch(caught)); } } };
      try {
        const store = tx.objectStore(storeName), count = store.count; base(); const request = count.call(store, rowKey);
        request.onerror = () => fail(request.error);
        request.onsuccess = () => { try {
          base(); if (request.result === 0) return; if (request.result !== 1) held('corrupt'); present = true;
          const get = store.get; base(); const actual = get.call(store, rowKey); actual.onerror = () => fail(actual.error);
          actual.onsuccess = () => { try { base(); value = actual.result; } catch (caught) { fail(caught); } };
        } catch (caught) { fail(caught); } };
      } catch (caught) { fail(caught); }
    });
  }
  try {
    base(); const withLock = locks.withLock; base();
    await withLock.call(locks, 'fathom-keystore-' + profile, async () => {
      try {
        base(); const get = strings.getItem; base(); const actual = get.call(strings, incarnation); base();
        if (actual !== 'v1' && actual !== 'removing-v1') held('unsupported-wrapping'); stamp = actual; wrapping();
        await withLock.call(locks, 'fathom-keystore-io-' + profile, async () => {
          try {
            wrapping();
            db = await new Promise<IDBDatabase>((resolve, reject) => {
              base(); const open = factory.open; base(); const request = open.call(factory, KEYS_DB); let temporary: IDBDatabase | null = null, missing = false;
              const close = (): void => { try { temporary?.close(); } catch (error) { latch(error); } };
              request.onupgradeneeded = () => {
                temporary = request.result; missing = true;
                try { base(); } catch (error) { latch(error); }
                try { request.transaction!.abort(); } catch (error) { latch(error); try { request.transaction?.abort(); } catch { /* retain native terminal */ } }
              };
              request.onerror = () => { try { base(); } catch (error) { latch(error); } close(); reject(failed ? failure : missing ? new DeviceSetupNativeReadKeyHeld('absent') : request.error); };
              request.onsuccess = () => { try { base(); } catch (error) { latch(error); } if (failed || missing) { temporary = request.result; close(); reject(failed ? failure : new DeviceSetupNativeReadKeyHeld('absent')); } else resolve(request.result); };
            });
            db.onversionchange = () => { changed = true; try { db?.close(); } catch (error) { latch(error); } }; base();
            if (db.version !== 1 || db.objectStoreNames.length !== 2 || !db.objectStoreNames.contains(VALUES_STORE) || !db.objectStoreNames.contains(GRACE_STORE)) held('unsupported-schema');
            await new Promise<void>((resolve, reject) => {
              base(); const transaction = db!.transaction; base(); const tx = transaction.call(db, [VALUES_STORE, GRACE_STORE], 'readonly'); let broken = false, error: unknown;
              tx.onabort = () => reject(broken ? error : latch(tx.error)); tx.oncomplete = () => broken ? reject(error) : resolve();
              try { for (const name of [VALUES_STORE, GRACE_STORE]) { base(); const store = tx.objectStore(name); if (store.keyPath !== null || store.autoIncrement || store.indexNames.length) held('unsupported-schema'); } }
              catch (caught) { broken = true; error = latch(caught); try { tx.abort(); } catch { /* actual terminal retained */ } }
            }); base();
            const stored = await nativeGet(GRACE_STORE, namespace); base(); if (!stored.present) held('absent');
            const record = stored.value;
            if (!record || typeof record !== 'object' || Object.getPrototypeOf(record) !== Object.prototype || Object.keys(record).length !== 2 || Object.getOwnPropertySymbols(record).length) held('corrupt');
            const wrappedField = Object.getOwnPropertyDescriptor(record, 'wrapped'), handleField = Object.getOwnPropertyDescriptor(record, 'handle'); base();
            if (!wrappedField?.enumerable || !Object.hasOwn(wrappedField, 'value') || !handleField?.enumerable || !Object.hasOwn(handleField, 'value')
              || typeof wrappedField.value !== 'string' || wrappedField.value.length !== 124) held('corrupt');
            const wrapped = fromBase64(wrappedField.value), handle = handleField.value as CryptoKey; let plain: Uint8Array | null = null, raw: Uint8Array | null = null;
            try {
              if (wrapped.length !== 92 || toBase64(wrapped) !== wrappedField.value) held('corrupt');
              const subtle = crypto.subtle; base(); const decrypt = subtle.decrypt; base();
              const actual = await decrypt.call(subtle, { name: 'AES-GCM', iv: wrapped.subarray(0, 12) as BufferSource, tagLength: 128 }, handle, wrapped.subarray(12) as BufferSource);
              plain = new Uint8Array(actual); base(); if (byteLength(plain) !== 64) held('corrupt');
              if (handle.type !== 'secret' || handle.extractable || handle.algorithm.name !== 'AES-GCM' || (handle.algorithm as AesKeyAlgorithm).length !== 256
                || handle.usages.length !== 2 || !handle.usages.includes('encrypt') || !handle.usages.includes('decrypt')) held('corrupt'); base();
              raw = new Uint8Array(32);
              const nibble = (value: number): number => { if (value >= 48 && value <= 57) return value - 48; if (value >= 97 && value <= 102) return value - 87; return held('corrupt'); };
              for (let index = 0; index < 32; index++) raw[index] = nibble(plain[index * 2]!) * 16 + nibble(plain[index * 2 + 1]!);
              const importKey = subtle.importKey; base(); key = await importKey.call(subtle, 'raw', raw as BufferSource, { name: 'AES-GCM' }, false, ['decrypt']); base();
            } finally { wipe(wrapped); if (plain) wipe(plain); if (raw) wipe(raw); }
            wrapping(); active = true;
            try { result = await work.call(args, Object.freeze({ keys, check() { current(); wrapping(); } })); }
            catch (error) { latch(error); }
            finally { active = false; }
          } catch (error) { latch(error); }
          finally {
            active = false;
            while (pending.size) await Promise.allSettled([...pending]);
            for (const bytes of borrowed) { try { wipe(bytes); } catch (error) { latch(error); } } borrowed.clear(); key = null;
            if (!failed) { try { wrapping(); } catch (error) { latch(error); } }
            try { db?.close(); } catch (error) { latch(error); } db = null;
          }
        });
      } catch (error) { latch(error); }
    });
  } catch (error) { latch(error); }
  if (!failed) { try { wrapping(); } catch (error) { latch(error); } }
  if (failed) throw failure;
  return { value: result, finalCheck: wrapping };
}
