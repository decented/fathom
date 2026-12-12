import { sha256 } from '@noble/hashes/sha2.js';
import { equalBytes, fromBase64, HEX32, toBase64, toHex, utf8 } from '../../core/bytes';
import type { KeyStore, Locks } from '../../core/ports';
import { DEVICE_SETUP_OPEN_MAX_BYTES } from '../../core/sync/device-setup-metadata';
import { assertDeviceSetupRemovalReceipt, captureDeviceSetupRemovalManifest, captureDeviceSetupRemovalReceipt, decodeDeviceSetupRemovalReceipt, type DeviceSetupRemovalReceipt } from '../../core/sync/device-setup-removal-receipt';
import { checkDeviceSetupRemovalShell, type DeviceSetupRemovalShellView, type DeviceSetupRemovalShell, type DeviceSetupAbsentRemovalShell } from '../idb/device-setup-removal-store';
import { addNativeDeviceSetupRemovalReceipt, type DeviceSetupNativeRemovalReceiptStatus } from './device-setup-native-removal-receipt';
import { eraseNativeDeviceSetupKeys } from './device-setup-native-key-erase';
import { checkNativeDeviceSetupZeroKeys, withNativeDeviceSetupZeroKeys, type DeviceSetupNativeZeroKeyView } from './device-setup-native-zero-key-proof';
import { retireDeviceSetupRemovalProfile } from './device-setup-removal-retire';
import type { ProfileRow } from '../../app/profiles';
import { GRACE_STORE, KEYS_DB, VALUES_STORE, type StringSlots } from './keystore-storage';
import { DEVICE_SETUP_REMOVAL_RECEIPT_KEY, DEVICE_SETUP_REMOVAL_RECEIPT_MAX_CIPHER, type DeviceSetupNativeKeyExpectation } from './device-setup-native-key-proof';
import { browserDeviceSetupGrace, deviceSetupGraceWrapped, withDeviceSetupWrapping, type DeviceSetupWrapping } from './device-setup-wrapping';

export class DeviceSetupNativeRemovalImageKeyHeld extends Error {
  constructor(readonly reason: 'absent' | 'unsupported-schema' | 'unsupported-wrapping' | 'corrupt' | 'scope-too-large' | 'retired' | 'readonly' | 'unknown-key' | 'receipt-present' | 'receipt-required' | 'changed-receipt' | 'removing-required' | 'keys-erased' | 'keys-not-erased' | 'wrapping-required' | 'registry-retired') { super('Native device setup removal image key: ' + reason); }
}
function held(reason: DeviceSetupNativeRemovalImageKeyHeld['reason']): never { throw new DeviceSetupNativeRemovalImageKeyHeld(reason); }
const fill = Uint8Array.prototype.fill;
const lengthOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!;
const offsetOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteOffset')!.get!;
const bufferOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'buffer')!.get!;
const bufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const wipe = (bytes: Uint8Array): void => { fill.call(bytes, 0); };
const byteLength = (bytes: Uint8Array): number => lengthOf.call(bytes) as number;
const abortedOf = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const reasonOf = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'reason')!.get!;
const addAbort = EventTarget.prototype.addEventListener, removeAbort = EventTarget.prototype.removeEventListener;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
export interface DeviceSetupNativeRemovalImageKeyView {
  readonly keys: KeyStore; readonly manifest: readonly DeviceSetupNativeKeyExpectation[];
  readonly rawIdentitySha256: string;
  /** Borrowed prepared cipher; a private original is retained for immutable persistence. */
  sealReceipt(plaintext: Uint8Array): Promise<Uint8Array>;
  beginRemoving(args: { known(status: 'marked-removing' | 'already-removing'): void }): 'marked-removing' | 'already-removing';
  persistReceipt(args: { known(status: DeviceSetupNativeRemovalReceiptStatus): void }): Promise<DeviceSetupNativeRemovalReceiptStatus>;
  readBackReceipt(expected: unknown): Promise<DeviceSetupRemovalReceipt>;
  eraseKeys(args: { store: DeviceSetupRemovalShellView; known(): void }): Promise<void>;
  withErasedKeys<T>(args: { store: DeviceSetupRemovalShellView; work(view: DeviceSetupNativeZeroKeyView): Promise<T> }): Promise<T>;
  removeWrapping(args: { store: DeviceSetupRemovalShellView; zero: DeviceSetupNativeZeroKeyView; known(status: 'removed' | 'already-removed'): void }): Promise<'removed' | 'already-removed'>;
  retireRegistry(args: { expected: ProfileRow; store: DeviceSetupRemovalShellView; zero: DeviceSetupNativeZeroKeyView; known(): void }): Promise<void>;
  check(): void;
}
/** What is left to a retry that found a removal already past its keys: no key, no receipt and no raw identity exist any more. */
export interface DeviceSetupNativeRemovalFinishView {
  /** `shell` is the removal's permanent Store shell, the one `store` proves. The zero-key proof holds before and all through `work`. */
  withErasedKeys<T>(args: { shell: DeviceSetupRemovalShell | DeviceSetupAbsentRemovalShell; store: DeviceSetupRemovalShellView; work(view: DeviceSetupNativeZeroKeyView): Promise<T> }): Promise<T>;
  removeWrapping: DeviceSetupNativeRemovalImageKeyView['removeWrapping'];
  retireRegistry: DeviceSetupNativeRemovalImageKeyView['retireRegistry'];
  check(): void;
}

/** Private removal preparation only. Caller retains actual profile/Store writers and
 * independently authenticates original bootstrap/context, complete key namespace and Store.
 * Capture the whole bounded actual ciphertext prefix once; keys.get decrypts ONLY those
 * captured bytes. Privately retain raw/sealing authority through actual callback and crypto
 * drains. Closed removal mutations require the permanent stamp, actual authenticated receipt and branded live Store proof. Final registry CAS additionally requires own zero proof and observed wrapping cleanup. No ready authority. The
 * ordinary read-key scope stays separate and decrypt-only. Borrowed buffers expire at close.
 *
 * A removal that stopped part-way finishes when asked again (spec 02 §3). Only the removal itself passes `finish`, which runs in place of `work` when the wrapping read under the
 * hold says the removal is committed and already past its keys: the stamp is `removing-v1`, and the handle, or the handle and `method`, are gone with no value row left. Without
 * that stamp, or with any value row, the refusals stand exactly as they were; every other caller stays refused in this state. `finish` holds no authority beyond the zero-key
 * proof and the permanent Store shell it must supply: tying that to the row and reservation is its caller's (app/device-setup-removal-initial.ts). */
export async function withNativeDeviceSetupRemovalImageKey<T>(args: {
  factory: IDBFactory; profile: string; strings: StringSlots; locks: Locks; signal?: AbortSignal; check(): void;
  work(view: DeviceSetupNativeRemovalImageKeyView): Promise<T>;
  finish?(view: DeviceSetupNativeRemovalFinishView): Promise<T>;
}): Promise<T> {
  const check = args.check; check.call(args);
  const result = await readOwned(args, () => check.call(args)); result.finalCheck(); check.call(args); return result.value;
}
async function readOwned<T>(args: {
  factory: IDBFactory; profile: string; strings: StringSlots; locks: Locks; signal?: AbortSignal; check(): void;
  work(view: DeviceSetupNativeRemovalImageKeyView): Promise<T>;
  finish?(view: DeviceSetupNativeRemovalFinishView): Promise<T>;
}, logical: () => void): Promise<{ value: T; finalCheck(): void }> {
  let db: IDBDatabase | null = null, changed = false, failed = false, failure: unknown, active = false;
  let key: CryptoKey | null = null, raw: Uint8Array | null = null, stamp = '', rawIdentitySha256 = ''; let result!: T;
  const image = new Map<string, Uint8Array>(); let manifest: readonly DeviceSetupNativeKeyExpectation[] = Object.freeze([]), prepared = false;
  const pending = new Set<Promise<unknown>>(), borrowed = new Set<Uint8Array>();
  const zeroViews = new WeakMap<DeviceSetupNativeZeroKeyView, DeviceSetupRemovalShellView>();
  let wrappingRemoved = false, wrappingChanging = false, registryGone = false;
  const controller = new AbortController(); let rootSignal: AbortSignal | null = null; const rootCleanup: { run: (() => void) | null } = { run: null };
  let preparedCipher: Uint8Array | null = null, receiptKnown = false, verifiedReceipt: DeviceSetupRemovalReceipt | null = null, keysGone = false;
  // Set only when `finish` runs: the keys went in an earlier attempt, and its shell stands in for the receipt that went with them.
  let handleGone = false, finishing = false, finishShell: DeviceSetupRemovalShell | DeviceSetupAbsentRemovalShell | null = null;
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; try { controller.abort(error); } catch { /* preserve first failure */ } } return failure; };
  logical(); const profile = args.profile; logical(); if (typeof profile !== 'string' || profile.length !== 32 || !HEX32.test(profile)) held('corrupt');
  const suppliedStrings = args.strings; logical(); const locks = args.locks; logical(); const factory = args.factory; logical(); const work = args.work; logical(); if (typeof work !== 'function') held('corrupt');
  const finish = args.finish; logical(); if (finish !== undefined && typeof finish !== 'function') held('corrupt');
  const namespace = 'fathom-' + profile, prefix = namespace + '.', incarnation = prefix + 'deviceSetupIncarnation';
  // The wrapping is held (device-setup-wrapping.ts) for the whole proof: localStorage in the browser, the native vault image in the Android app.
  let strings = suppliedStrings, held_: DeviceSetupWrapping = { strings: suppliedStrings as DeviceSetupWrapping['strings'], grace: browserDeviceSetupGrace(profile), durable: () => null };
  const base = (): void => {
    if (failed) throw failure;
    try { logical(); if (rootSignal && abortedOf.call(rootSignal)) throw reasonOf.call(rootSignal); if (changed) held('retired'); if (stamp) { const get = strings.getItem; logical(); const actual = get.call(strings, incarnation); logical(); if (actual !== stamp) held('retired'); } }
    catch (error) { throw latch(error); }
  };
  function wrapping(): void { try { inspectWrapping(); } catch (error) { throw latch(error); } }
  function inspectWrapping(): void {
    base(); const slots = strings as StringSlots & { readonly length: number; key(index: number): string | null };
    const keyAt = slots.key; base(); const count = slots.length; base();
    if (typeof keyAt !== 'function' || !Number.isSafeInteger(count) || count < 0 || count > 8192) held('unsupported-wrapping');
    const expected = new Map([[incarnation, stamp]]), found = new Set<string>(); let units = 0;
    if (!wrappingRemoved) expected.set(prefix + 'method', 'grace');
    for (let index = 0; index < count; index++) {
      base(); const name = keyAt.call(slots, index); base();
      if (typeof name !== 'string' || name.length > 1024 || (units += name.length) > 4 * 1024 * 1024) held('unsupported-wrapping');
      if (!name.startsWith(prefix)) continue;
      if (!expected.has(name) || found.has(name)) held('unsupported-wrapping'); found.add(name);
      const get = slots.getItem; base(); const value = get.call(slots, name); base(); if (value !== expected.get(name)) held('unsupported-wrapping');
    }
    const finalCount = slots.length; base();
    const missingMethod = wrappingChanging && !wrappingRemoved && !found.has(prefix + 'method')
      && found.has(incarnation) && found.size === expected.size - 1;
    if (finalCount !== count || found.size !== expected.size && !missingMethod) held('unsupported-wrapping'); base();
  }
  const current = (): void => { try { base(); if (!active) held('retired'); } catch (error) { throw latch(error); } };
  const keyCurrent = (): void => { try { current(); if (keysGone || key === null) held('keys-erased'); } catch (error) { throw latch(error); } };
  function observeSignal(signal: AbortSignal, guard: () => void): () => void {
    base(); try { abortedOf.call(signal); } catch { held('corrupt'); }
    const onAbort = (): void => { try { if (!abortedOf.call(signal)) return; guard(); throw reasonOf.call(signal); } catch (error) { latch(error); } };
    addAbort.call(signal, 'abort', onAbort); onAbort(); return () => { removeAbort.call(signal, 'abort', onAbort); };
  }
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
      try { keyCurrent(); if (typeof name !== 'string' || !name.length || name.length > 1024 || LONE_SURROGATE.test(name)) held('corrupt'); if (++reads > 8192) held('scope-too-large'); }
      catch (error) { const rejected = Promise.reject(latch(error)); void rejected.catch(() => {}); return rejected; }
      return track(async () => {
      try {
      const row = image.get(name); keyCurrent(); if (!row) return null;
      const size = byteLength(row); if (size > DEVICE_SETUP_OPEN_MAX_BYTES - cipherBytes) held('scope-too-large'); cipherBytes += size;
      const cipher = new Uint8Array(size); Uint8Array.prototype.set.call(cipher, row); let plain: Uint8Array | null = null;
      try {
        const subtle = crypto.subtle; keyCurrent(); const decrypt = subtle.decrypt; keyCurrent();
        const actual = await decrypt.call(subtle, { name: 'AES-GCM', iv: cipher.subarray(0, 12) as BufferSource, additionalData: utf8('fathom-keystore-v1|' + profile + '|' + name) as BufferSource, tagLength: 128 }, key!, cipher.subarray(12) as BufferSource);
        if (!(actual instanceof ArrayBuffer) || Object.getPrototypeOf(actual) !== ArrayBuffer.prototype) held('corrupt');
        plain = new Uint8Array(actual); borrowed.add(plain); keyCurrent();
        if (byteLength(plain) > DEVICE_SETUP_OPEN_MAX_BYTES - plainBytes) held('scope-too-large'); plainBytes += byteLength(plain); return plain;
      } catch (error) { latch(error); if (plain) { try { wipe(plain); } catch (caught) { latch(caught); } } throw failure; }
      finally { wipe(cipher); }
      } catch (error) { throw latch(error); }
    }); }, put: refuse, delete: refuse,
  });
  function captureImage(): Promise<unknown> {
    base(); const transaction = db!.transaction; base();
    return new Promise((resolve, reject) => {
      base(); const tx = transaction.call(db, [VALUES_STORE, GRACE_STORE], 'readonly');
      let ended = false, broken = false, error: unknown, complete = false, graceDone = false, grace: unknown, requests = 0, bytes = 0, units = 0;
      const fail = (caught: unknown): void => { if (!broken) { broken = true; error = latch(caught); } if (!ended) { try { tx.abort(); } catch { /* await actual terminal */ } } };
      const charge = (): void => { base(); if (ended || ++requests > 65536) held('scope-too-large'); };
      tx.onabort = () => { ended = true; reject(broken ? error : latch(tx.error)); };
      tx.oncomplete = () => { ended = true; try { base(); if (broken) throw error; if (!complete || !graceDone) held('corrupt'); resolve(grace); } catch (caught) { reject(latch(caught)); } };
      try {
        const values = tx.objectStore(VALUES_STORE), graceStore = tx.objectStore(GRACE_STORE); base();
        for (const store of [values, graceStore]) if (store.keyPath !== null || store.autoIncrement || store.indexNames.length) held('unsupported-schema');
        const graceKey = held_.grace.key;
        // A committed removal's retry may find the handle gone; that alone proves nothing (the caller's zero-key proof does). With any other stamp, a missing handle is `absent`.
        const committed = finish !== undefined && stamp === 'removing-v1';
        if (graceKey === null) { if (!committed || !wrappingRemoved) held('absent'); handleGone = true; graceDone = true; }
        else {
          // Native: `method` and the wrapping's reference go in one commit, so `method` gone with a reference left is no stopping point of a removal.
          if (wrappingRemoved && held_.grace.marker !== null) held('unsupported-wrapping');
          const count = graceStore.count; base(); charge(); const counted = count.call(graceStore, graceKey); counted.onerror = () => fail(counted.error);
          counted.onsuccess = () => { try {
            base();
            if (counted.result !== 1) { if (!committed || counted.result !== 0) held('absent'); handleGone = true; graceDone = true; return; }
            if (wrappingRemoved) held('unsupported-wrapping');
            const get = graceStore.get; base(); charge(); const actual = get.call(graceStore, graceKey); actual.onerror = () => fail(actual.error);
            actual.onsuccess = () => { try { base(); grace = actual.result; graceDone = true; } catch (caught) { fail(caught); } };
          } catch (caught) { fail(caught); } };
        }
        const bound = IDBKeyRange.bound; base(); const range = bound.call(IDBKeyRange, profile + '/', profile + '0', false, true); base();
        const scan = (total: number): void => {
          const openCursor = values.openKeyCursor; base();
          charge(); const request = openCursor.call(values, range); request.onerror = () => fail(request.error);
          request.onsuccess = () => { try {
            base(); const cursor = request.result; if (!cursor) { if (image.size !== total) held('corrupt'); complete = true; return; }
            const full = cursor.primaryKey; base();
            if (typeof full !== 'string' || !full.startsWith(profile + '/')) held('corrupt');
            const name = full.slice(33);
            if (!name.length || name.length > 1024 || LONE_SURROGATE.test(name) || image.has(name)) held('corrupt');
            if (!['device', 'signer', 'session', 'device-setup:bootstrap', 'meta', DEVICE_SETUP_REMOVAL_RECEIPT_KEY].includes(name)
              && !(name.length === 38 && /^roots:[0-9a-f]{32}$/.test(name))
              && !(name.length === 102 && /^root:[0-9a-f]{32}:[0-9a-f]{64}$/.test(name))) held('unknown-key');
            if (image.size >= 8192 || (units += name.length) > 4 * 1024 * 1024) held('scope-too-large');
            const get = values.get; base(); charge(); const actual = get.call(values, full); actual.onerror = () => fail(actual.error);
            actual.onsuccess = () => { try {
              base(); const value: unknown = actual.result;
              if (!(value instanceof Uint8Array) || Object.getPrototypeOf(value) !== Uint8Array.prototype) held('corrupt');
              const size = byteLength(value), buffer = bufferOf.call(value) as ArrayBuffer;
              if (!(buffer instanceof ArrayBuffer) || offsetOf.call(value) !== 0 || bufferLength.call(buffer) !== size) held('corrupt');
              const receipt = name === DEVICE_SETUP_REMOVAL_RECEIPT_KEY;
              if (size < (receipt ? 29 : 28) || size > DEVICE_SETUP_OPEN_MAX_BYTES - bytes || receipt && size > DEVICE_SETUP_REMOVAL_RECEIPT_MAX_CIPHER) held('scope-too-large');
              bytes += size; const owned = new Uint8Array(size); Uint8Array.prototype.set.call(owned, value); image.set(name, owned); base();
              const next = cursor.continue; base(); charge(); next.call(cursor);
            } catch (caught) { fail(caught); } };
          } catch (caught) { fail(caught); } };
        };
        const countValues = values.count; base(); charge(); const countedValues = countValues.call(values, range); countedValues.onerror = () => fail(countedValues.error);
        countedValues.onsuccess = () => { try {
          base(); const total = countedValues.result; base(); if (!Number.isSafeInteger(total) || total < 0) held('corrupt');
          if (total > 8192) held('scope-too-large'); scan(total);
        } catch (caught) { fail(caught); } };
      } catch (caught) { fail(caught); }
    });
  }
  function sealReceipt(plaintext: Uint8Array): Promise<Uint8Array> {
    return track(async () => {
      let owned: Uint8Array | null = null, iv: Uint8Array<ArrayBuffer> | null = null, encrypted: Uint8Array | null = null;
      try {
        keyCurrent(); if (prepared || image.has(DEVICE_SETUP_REMOVAL_RECEIPT_KEY)) held('receipt-present');
        if (!(plaintext instanceof Uint8Array) || Object.getPrototypeOf(plaintext) !== Uint8Array.prototype) held('corrupt');
        const size = byteLength(plaintext), buffer = bufferOf.call(plaintext) as ArrayBuffer;
        if (!(buffer instanceof ArrayBuffer) || offsetOf.call(plaintext) !== 0 || bufferLength.call(buffer) !== size || size < 1 || size > 65536) held('scope-too-large');
        if (manifest.length < 1 || manifest.length > 8191 || manifest.reduce((sum, row) => sum + row.name.length, DEVICE_SETUP_REMOVAL_RECEIPT_KEY.length) > 4 * 1024 * 1024
          || [...image.values()].reduce((sum, cipher) => sum + byteLength(cipher), size + 28) > DEVICE_SETUP_OPEN_MAX_BYTES) held('scope-too-large');
        owned = new Uint8Array(size); Uint8Array.prototype.set.call(owned, plaintext); prepared = true; keyCurrent();
        const provider = crypto; keyCurrent(); const random = provider.getRandomValues; keyCurrent(); iv = new Uint8Array(12); random.call(provider, iv); keyCurrent();
        const subtle = provider.subtle; keyCurrent(); const encrypt = subtle.encrypt; keyCurrent();
        const output = await encrypt.call(subtle, { name: 'AES-GCM', iv: iv as BufferSource, additionalData: utf8('fathom-keystore-v1|' + profile + '|' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY) as BufferSource, tagLength: 128 }, key!, owned as BufferSource);
        if (!(output instanceof ArrayBuffer) || Object.getPrototypeOf(output) !== ArrayBuffer.prototype) held('corrupt');
        encrypted = new Uint8Array(output); keyCurrent(); if (byteLength(encrypted) !== size + 16) held('corrupt');
        const cipher = new Uint8Array(size + 28); Uint8Array.prototype.set.call(cipher, iv); Uint8Array.prototype.set.call(cipher, encrypted, 12); borrowed.add(cipher); preparedCipher = new Uint8Array(cipher.length); Uint8Array.prototype.set.call(preparedCipher, cipher); keyCurrent(); return cipher;
      } catch (caught) { throw latch(caught); }
      finally { for (const bytes of [owned, iv, encrypted]) if (bytes) { try { wipe(bytes); } catch (caught) { latch(caught); } } }
    });
  }
  function beginRemoving(options: { known(status: 'marked-removing' | 'already-removing'): void }): 'marked-removing' | 'already-removing' {
    try {
      keyCurrent(); const known = options.known; keyCurrent(); if (typeof known !== 'function') held('corrupt'); wrapping();
      if (stamp === 'removing-v1') { known.call(options, 'already-removing'); keyCurrent(); return 'already-removing'; }
      const set = strings.setItem; keyCurrent();
      // A synchronous provider can throw after its irreversible effect. Observe that effect
      // without running the old-stamp guard; report positive knowledge before late failure.
      let writeFailed = false, writeFailure: unknown;
      try { set.call(strings, incarnation, 'removing-v1'); } catch (error) { writeFailed = true; writeFailure = error; latch(error); }
      let marked = false;
      try { const get = strings.getItem; marked = get.call(strings, incarnation) === 'removing-v1'; if (marked) stamp = 'removing-v1'; }
      catch (error) { latch(error); }
      if (marked) { try { known.call(options, 'marked-removing'); } catch (error) { latch(error); } }
      if (writeFailed) throw writeFailure; if (failed) throw failure;
      if (!marked) held('retired'); wrapping(); return 'marked-removing';
    } catch (error) { throw latch(error); }
  }
  function receiptCipher(): Uint8Array {
    keyCurrent(); if (stamp !== 'removing-v1') held('removing-required');
    const cipher = image.get(DEVICE_SETUP_REMOVAL_RECEIPT_KEY) ?? preparedCipher;
    if (!cipher) held('receipt-required'); return cipher;
  }
  function preRows(): readonly DeviceSetupNativeKeyExpectation[] { return manifest.filter(row => row.name !== DEVICE_SETUP_REMOVAL_RECEIPT_KEY); }
  function persistReceipt(options: { known(status: DeviceSetupNativeRemovalReceiptStatus): void }): Promise<DeviceSetupNativeRemovalReceiptStatus> {
    return track(async () => {
      const cipher = receiptCipher(), known = options.known; keyCurrent(); if (typeof known !== 'function') held('corrupt'); wrapping();
      // The removing stamp is durable before the first removal write depends on it.
      const stamping = held_.durable(); if (stamping) { await stamping; keyCurrent(); wrapping(); }
      return addNativeDeviceSetupRemovalReceipt({ db: db!, profile, rawKey: raw!, expectedRows: preRows(), receiptCipher: cipher, grace: held_.grace,
        signal: controller.signal, check() { keyCurrent(); wrapping(); },
        known(status) { receiptKnown = true; known.call(options, status); } });
    });
  }
  function actualReceipt(): Promise<Uint8Array> {
    keyCurrent(); const transaction = db!.transaction; keyCurrent();
    return new Promise((resolve, reject) => {
      keyCurrent(); const tx = transaction.call(db, VALUES_STORE, 'readonly'); let ended = false, owned: Uint8Array | null = null;
      const fail = (error: unknown): void => { latch(error); if (!ended) { try { tx.abort(); } catch { /* await native terminal */ } } };
      const clear = (): void => { if (owned) { try { wipe(owned); } catch (error) { latch(error); } owned = null; } };
      tx.onabort = () => { ended = true; clear(); reject(latch(tx.error)); };
      tx.oncomplete = () => { ended = true; try { keyCurrent(); if (!owned) held('receipt-required'); resolve(owned); } catch (error) { latch(error); clear(); reject(failure); } };
      try {
        const store = tx.objectStore(VALUES_STORE); keyCurrent(); const count = store.count; keyCurrent();
        const counted = count.call(store, profile + '/' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY); counted.onerror = () => fail(counted.error);
        counted.onsuccess = () => { try {
          keyCurrent(); if (counted.result !== 1) held('receipt-required'); const get = store.get; keyCurrent();
          const request = get.call(store, profile + '/' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY); request.onerror = () => fail(request.error);
          request.onsuccess = () => { try {
            keyCurrent(); const value: unknown = request.result;
            if (!(value instanceof Uint8Array) || Object.getPrototypeOf(value) !== Uint8Array.prototype) held('corrupt');
            const size = byteLength(value), buffer = bufferOf.call(value) as ArrayBuffer;
            if (!(buffer instanceof ArrayBuffer) || offsetOf.call(value) !== 0 || bufferLength.call(buffer) !== size || size < 29 || size > DEVICE_SETUP_REMOVAL_RECEIPT_MAX_CIPHER) held('corrupt');
            owned = new Uint8Array(size); Uint8Array.prototype.set.call(owned, value); keyCurrent();
          } catch (error) { fail(error); } };
        } catch (error) { fail(error); } };
      } catch (error) { fail(error); }
    });
  }
  function readBackReceipt(expected: unknown): Promise<DeviceSetupRemovalReceipt> {
    return track(async () => {
      let cipher: Uint8Array | null = null, plain: Uint8Array | null = null;
      try {
        const original = receiptCipher(); if (!receiptKnown) held('receipt-required');
        const bindings = captureDeviceSetupRemovalReceipt(expected, keyCurrent), commitment = captureDeviceSetupRemovalManifest(preRows(), keyCurrent);
        if (bindings.profile !== profile || bindings.rawIdentitySha256 !== rawIdentitySha256 || bindings.keyManifestSha256 !== commitment.sha256) held('changed-receipt');
        wrapping(); cipher = await actualReceipt(); keyCurrent(); if (!equalBytes(cipher, original)) held('changed-receipt');
        const subtle = crypto.subtle; keyCurrent(); const decrypt = subtle.decrypt; keyCurrent();
        const actual = await decrypt.call(subtle, { name: 'AES-GCM', iv: cipher.subarray(0, 12) as BufferSource,
          additionalData: utf8('fathom-keystore-v1|' + profile + '|' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY) as BufferSource, tagLength: 128 }, key!, cipher.subarray(12) as BufferSource);
        if (!(actual instanceof ArrayBuffer) || Object.getPrototypeOf(actual) !== ArrayBuffer.prototype) held('corrupt');
        plain = new Uint8Array(actual); keyCurrent(); const receipt = decodeDeviceSetupRemovalReceipt(plain, keyCurrent);
        assertDeviceSetupRemovalReceipt(receipt, bindings, keyCurrent); wrapping(); verifiedReceipt = receipt; return receipt;
      } catch (error) { throw latch(error); }
      finally { for (const bytes of [cipher, plain]) if (bytes) { try { wipe(bytes); } catch (error) { latch(error); } } }
    });
  }
  function boundShell(receipt: DeviceSetupRemovalReceipt, receiptSha256: string): DeviceSetupRemovalShell | DeviceSetupAbsentRemovalShell {
    const common = { version: 1 as const, profile, reservation: receipt.reservation, person: receipt.person, device: receipt.device,
        bootstrapSha256: receipt.bootstrapSha256, keyManifestSha256: receipt.keyManifestSha256, receiptSha256 };
    return receipt.store.origin === 'absent'
        ? { ...common, purpose: 'fathom-device-setup-removal-absent', nativeVersion: 0, imageSha256: receipt.store.commitment }
        : { ...common, purpose: 'fathom-device-setup-removal', nativeVersion: receipt.store.nativeVersion, imageSha256: receipt.store.imageSha256 };
  }
  /** The shell the erased state answers to: the verified receipt's or, finishing an earlier attempt, the one `withErasedKeys` was given. */
  function erasedShell(): DeviceSetupRemovalShell | DeviceSetupAbsentRemovalShell {
    if (finishing) { if (!finishShell) held('keys-not-erased'); return finishShell; }
    const cipher = image.get(DEVICE_SETUP_REMOVAL_RECEIPT_KEY) ?? preparedCipher; if (!cipher) held('receipt-required');
    return boundShell(verifiedReceipt!, toHex(sha256(cipher)));
  }
  const erased = (): boolean => finishing || keysGone && receiptKnown && verifiedReceipt !== null;
  function withErasedKeys<R>(options: { shell?: DeviceSetupRemovalShell | DeviceSetupAbsentRemovalShell; store: DeviceSetupRemovalShellView; work(view: DeviceSetupNativeZeroKeyView): Promise<R> }): Promise<R> {
    return track(async () => {
      current(); if (registryGone) throw latch(new DeviceSetupNativeRemovalImageKeyHeld('registry-retired'));
      current(); if (!erased()) held('keys-not-erased');
      const store = options.store; current(); const work = options.work; current(); if (typeof work !== 'function') held('corrupt');
      if (finishing) { const supplied = options.shell; current(); if (!supplied || supplied.profile !== profile) held('corrupt'); finishShell = supplied; }
      const shell = erasedShell(); current();
      const check = (): void => { current(); checkDeviceSetupRemovalShell(store, shell, current); wrapping(); };
      const signal = checkDeviceSetupRemovalShell(store, shell, current), stop = observeSignal(signal, check);
      try { check(); return await withNativeDeviceSetupZeroKeys({ db: db!, profile, signal: controller.signal, grace: held_.grace, check, work(view) { zeroViews.set(view, store); return work.call(options, view); } }); }
      finally { stop(); }
    });
  }
  function removeWrapping(options: { store: DeviceSetupRemovalShellView; zero: DeviceSetupNativeZeroKeyView; known(status: 'removed' | 'already-removed'): void }): Promise<'removed' | 'already-removed'> {
    return track(async () => {
      current(); if (registryGone) throw latch(new DeviceSetupNativeRemovalImageKeyHeld('registry-retired'));
      current(); if (wrappingChanging) throw latch(new DeviceSetupNativeRemovalImageKeyHeld('retired'));
      current(); if (!erased()) held('keys-not-erased');
      if (stamp !== 'removing-v1') held('removing-required');
      const store = options.store; current(); const zero = options.zero; current();
      const known = options.known; current(); if (typeof known !== 'function') held('corrupt');
      if (zeroViews.get(zero) !== store) held('corrupt');
      const shell = erasedShell(); current();
      const check = (): void => { current(); checkDeviceSetupRemovalShell(store, shell, current); checkNativeDeviceSetupZeroKeys(zero, profile, current); wrapping(); };
      check(); const storeSignal = checkDeviceSetupRemovalShell(store, shell, current), zeroSignal = checkNativeDeviceSetupZeroKeys(zero, profile, current);
      const stopStore = observeSignal(storeSignal, check); let stopZero: (() => void) | null = null;
      try {
        stopZero = observeSignal(zeroSignal, check); check();
        if (wrappingRemoved) { known.call(options, 'already-removed'); check(); return 'already-removed'; }
        let removed = false;
        wrappingChanging = true;
        try {
          // Only this known method may disappear during synchronous provider reentry.
          // Stamp/unknown-slot guards stay strict; reentrant removal itself is refused.
          try { const remove = strings.removeItem; check(); remove.call(strings, prefix + 'method'); } catch (error) { latch(error); }
          // A getter or method may throw after its actual effect. Observe/adopt that
          // effect before late failure, and end the transition before notifying known.
          try { const get = strings.getItem; removed = get.call(strings, prefix + 'method') === null; if (removed) wrappingRemoved = true; }
          catch (error) { latch(error); }
        } finally { wrappingChanging = false; }
        // The removal is durable (a native commit in the Android app) before it is reported or the registry depends on it.
        let committed = removed;
        if (removed) { const removing = held_.durable(); if (removing) { try { await removing; } catch (error) { committed = false; latch(error); } } }
        if (committed) { try { known.call(options, 'removed'); } catch (error) { latch(error); } }
        if (failed) throw failure;
        if (!removed) held('unsupported-wrapping'); check(); return 'removed';
      } finally { try { stopZero?.(); } finally { stopStore(); } }
    });
  }
  function retireRegistry(options: { expected: ProfileRow; store: DeviceSetupRemovalShellView; zero: DeviceSetupNativeZeroKeyView; known(): void }): Promise<void> {
    return track(async () => {
      current(); if (registryGone) throw latch(new DeviceSetupNativeRemovalImageKeyHeld('registry-retired'));
      if (!erased()) held('keys-not-erased');
      if (!wrappingRemoved || wrappingChanging) held('wrapping-required');
      const expected = options.expected; current(); const store = options.store; current(); const zero = options.zero; current();
      const known = options.known; current(); if (typeof known !== 'function' || zeroViews.get(zero) !== store) held('corrupt');
      const shell = erasedShell(); current();
      const check = (): void => { current(); if (!wrappingRemoved || wrappingChanging) held('wrapping-required'); wrapping(); };
      check(); checkDeviceSetupRemovalShell(store, shell, current); checkNativeDeviceSetupZeroKeys(zero, profile, current);
      const removing = held_.durable(); if (removing) { await removing; check(); }
      await retireDeviceSetupRemovalProfile({ factory, expected, shell, store, zero, strings, check, known() {
        registryGone = true;
        try { known.call(options); } catch (error) { latch(error); }
        if (failed) throw failure;
      } });
    });
  }
  function eraseKeys(options: { store: DeviceSetupRemovalShellView; known(): void }): Promise<void> {
    return track(async () => {
      const cipher = receiptCipher(), receipt = verifiedReceipt; if (!receiptKnown || !receipt) held('receipt-required');
      const store = options.store; keyCurrent(); const known = options.known; keyCurrent(); if (typeof known !== 'function') held('corrupt');
      const receiptSha256 = toHex(sha256(cipher)); keyCurrent();
      const shell = boundShell(receipt, receiptSha256);
      const check = (): void => { keyCurrent(); wrapping(); checkDeviceSetupRemovalShell(store, shell, keyCurrent); };
      const signal = checkDeviceSetupRemovalShell(store, shell, keyCurrent); const stop = observeSignal(signal, check);
      try {
        check(); const expectedRows = [...preRows(), { name: DEVICE_SETUP_REMOVAL_RECEIPT_KEY, cipherSha256: receiptSha256 }].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        await eraseNativeDeviceSetupKeys({ db: db!, profile, rawKey: raw!, expectedRows, signal: controller.signal, grace: held_.grace,
          check() { if (keysGone) { current(); wrapping(); checkDeviceSetupRemovalShell(store, shell, current); } else check(); },
          known() {
            keysGone = true; key = null;
            try { known.call(options); } catch (error) { latch(error); }
            finally { if (raw) { try { wipe(raw); } catch (error) { latch(error); } } }
            if (failed) throw failure;
          } });
      } finally { stop(); }
    });
  }
  const body = async (): Promise<{ value: T; finalCheck(): void }> => {
  try {
    const suppliedSignal = args.signal; base(); if (suppliedSignal !== undefined) { rootSignal = suppliedSignal; rootCleanup.run = observeSignal(rootSignal, base); base(); }
    base(); const withLock = locks.withLock; base();
    await withLock.call(locks, 'fathom-keystore-' + profile, async () => {
      try {
        base(); const get = strings.getItem; base(); const actual = get.call(strings, incarnation); base();
        if (actual !== 'v1' && actual !== 'removing-v1') held('unsupported-wrapping'); stamp = actual;
        // A committed removal's retry may find `method` already gone; under any other stamp, or for any other caller, the check below refuses that as ever.
        if (finish !== undefined && stamp === 'removing-v1') { const method = get.call(strings, prefix + 'method'); base(); if (method === null) wrappingRemoved = true; }
        wrapping();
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
              request.onerror = () => { try { base(); } catch (error) { latch(error); } close(); reject(failed ? failure : missing ? new DeviceSetupNativeRemovalImageKeyHeld('absent') : request.error); };
              request.onsuccess = () => { try { base(); } catch (error) { latch(error); } if (failed || missing) { temporary = request.result; close(); reject(failed ? failure : new DeviceSetupNativeRemovalImageKeyHeld('absent')); } else resolve(request.result); };
            });
            db.onversionchange = () => { changed = true; latch(new DeviceSetupNativeRemovalImageKeyHeld('retired')); try { db?.close(); } catch (error) { latch(error); } }; base();
            if (db.version !== 1 || db.objectStoreNames.length !== 2 || !db.objectStoreNames.contains(VALUES_STORE) || !db.objectStoreNames.contains(GRACE_STORE)) held('unsupported-schema');
            const record = await captureImage(); base();
            const run = async (call: () => Promise<T>): Promise<void> => {
              wrapping(); active = true;
              try { result = await call(); }
              catch (error) { latch(error); }
              finally { active = false; try { if (!controller.signal.aborted) controller.abort(new DeviceSetupNativeRemovalImageKeyHeld('retired')); } catch (error) { latch(error); } }
            };
            if (handleGone) {
              // A value row with no handle is what it always was: refused, and never taken for a committed removal.
              if (image.size !== 0) held('absent');
              finishing = true; keysGone = true;
              await run(() => finish!.call(args, Object.freeze({ withErasedKeys, removeWrapping, retireRegistry, check() { current(); wrapping(); } })));
              return;
            }
            manifest = Object.freeze([...image].map(([name, cipher]) => { base(); return Object.freeze({ name, cipherSha256: toHex(sha256(cipher)) }); })); base();
            if (!record || typeof record !== 'object' || Object.getPrototypeOf(record) !== Object.prototype) held('corrupt');
            let visits = 0, fields = 0;
            for (const field in record) { base(); if (++visits > 2) held('corrupt'); if (!Object.hasOwn(record, field)) continue; if (++fields > 2 || field !== 'wrapped' && field !== 'handle') held('corrupt'); }
            if (fields !== 2) held('corrupt');
            const wrappedField = Object.getOwnPropertyDescriptor(record, 'wrapped'), handleField = Object.getOwnPropertyDescriptor(record, 'handle'); base();
            if (!wrappedField?.enumerable || !Object.hasOwn(wrappedField, 'value') || !handleField?.enumerable || !Object.hasOwn(handleField, 'value')) held('corrupt');
            const wrappedValue = deviceSetupGraceWrapped(held_.grace, wrappedField.value); base();
            if (typeof wrappedValue !== 'string' || wrappedValue.length !== 124) held('corrupt');
            const wrapped = fromBase64(wrappedValue), handle = handleField.value as CryptoKey; let plain: Uint8Array | null = null;
            try {
              if (wrapped.length !== 92 || toBase64(wrapped) !== wrappedValue) held('corrupt');
              const subtle = crypto.subtle; base(); const decrypt = subtle.decrypt; base();
              const actual = await decrypt.call(subtle, { name: 'AES-GCM', iv: wrapped.subarray(0, 12) as BufferSource, tagLength: 128 }, handle, wrapped.subarray(12) as BufferSource);
              if (!(actual instanceof ArrayBuffer) || Object.getPrototypeOf(actual) !== ArrayBuffer.prototype) held('corrupt');
              plain = new Uint8Array(actual); base(); if (byteLength(plain) !== 64) held('corrupt');
              if (handle.type !== 'secret' || handle.extractable || handle.algorithm.name !== 'AES-GCM' || (handle.algorithm as AesKeyAlgorithm).length !== 256
                || handle.usages.length !== 2 || !handle.usages.includes('encrypt') || !handle.usages.includes('decrypt')) held('corrupt'); base();
              raw = new Uint8Array(32);
              const nibble = (value: number): number => { if (value >= 48 && value <= 57) return value - 48; if (value >= 97 && value <= 102) return value - 87; return held('corrupt'); };
              for (let index = 0; index < 32; index++) raw[index] = nibble(plain[index * 2]!) * 16 + nibble(plain[index * 2 + 1]!);
              const importKey = subtle.importKey; base(); key = await importKey.call(subtle, 'raw', raw as BufferSource, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']); base();
              const digest = sha256.create().update(utf8('fathom-device-setup-removal-raw-identity-v1\u0000')).update(raw).digest();
              try { rawIdentitySha256 = toHex(digest); } finally { wipe(digest); } base();
            } finally { for (const bytes of [wrapped, plain]) if (bytes) { try { wipe(bytes); } catch (error) { latch(error); } } }
            await run(() => work.call(args, Object.freeze({ keys, manifest, rawIdentitySha256, sealReceipt, beginRemoving, persistReceipt, readBackReceipt, eraseKeys, withErasedKeys, removeWrapping, retireRegistry, check() { current(); wrapping(); } })));
          } catch (error) { latch(error); }
          finally {
            active = false;
            while (pending.size) await Promise.allSettled([...pending]);
            for (const bytes of borrowed) { try { wipe(bytes); } catch (error) { latch(error); } } borrowed.clear();
            if (preparedCipher) { try { wipe(preparedCipher); } catch (error) { latch(error); } } preparedCipher = null;
            for (const cipher of image.values()) { try { wipe(cipher); } catch (error) { latch(error); } } image.clear();
            if (raw) { try { wipe(raw); } catch (error) { latch(error); } } raw = null; key = null;
            if (!failed) { try { wrapping(); } catch (error) { latch(error); } }
            try { db?.close(); } catch (error) { latch(error); } db = null;
          }
        });
      } catch (error) { latch(error); }
    });
  } catch (error) { latch(error); }
  if (rootCleanup.run) { try { rootCleanup.run(); } catch (error) { latch(error); } }
  if (!failed) { try { wrapping(); } catch (error) { latch(error); } }
  if (failed) throw failure;
  // The final check after release reads what the wrapping's holder kept (the Android holder: the image it last verified).
  return { value: result, finalCheck: wrapping };
  };
  if (failed) throw failure;
  return withDeviceSetupWrapping(suppliedStrings, profile, wrapping => { held_ = wrapping; strings = wrapping.strings; return body(); });
}
