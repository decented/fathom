import { sha256 } from '@noble/hashes/sha2.js';
import { fromBase64, HEX32, HEX64, toBase64, toHex } from '../../core/bytes';
import { DEVICE_SETUP_OPEN_MAX_BYTES } from '../../core/sync/device-setup-metadata';
import { DEVICE_SETUP_REMOVAL_RECEIPT_KEY, DEVICE_SETUP_REMOVAL_RECEIPT_MAX_BYTES } from '../../core/sync/device-setup-removal-receipt';
export { DEVICE_SETUP_REMOVAL_RECEIPT_KEY } from '../../core/sync/device-setup-removal-receipt';
import { GRACE_STORE, KEYS_DB, VALUES_STORE } from './keystore-storage';
import { browserDeviceSetupGrace, deviceSetupGraceKeys, deviceSetupGraceWrapped, type DeviceSetupGrace } from './device-setup-wrapping';

export interface DeviceSetupNativeKeyExpectation { readonly name: string; readonly cipherSha256: string }
export class DeviceSetupNativeKeyEraseHeld extends Error {
  constructor(readonly reason: 'invalid-context' | 'unsupported-schema' | 'changed-values' | 'changed-grace' | 'scope-too-large') { super('Native device setup key erasure: ' + reason); }
}
function held(reason: DeviceSetupNativeKeyEraseHeld['reason']): never { throw new DeviceSetupNativeKeyEraseHeld(reason); }
const lengthOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!;
const offsetOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteOffset')!.get!;
const bufferOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'buffer')!.get!;
const bufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const wipe = (bytes: Uint8Array): void => { Uint8Array.prototype.fill.call(bytes, 0); };
const abortedOf = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const reasonOf = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'reason')!.get!;
const addAbort = EventTarget.prototype.addEventListener, removeAbort = EventTarget.prototype.removeEventListener;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
function ownedBytes(value: unknown, maximum: number, reason: DeviceSetupNativeKeyEraseHeld['reason']): Uint8Array {
  if (!(value instanceof Uint8Array) || Object.getPrototypeOf(value) !== Uint8Array.prototype) held(reason);
  const size = lengthOf.call(value) as number, buffer = bufferOf.call(value) as ArrayBuffer;
  if (!(buffer instanceof ArrayBuffer) || offsetOf.call(value) !== 0 || bufferLength.call(buffer) !== size || size > maximum) held(reason);
  const copy = new Uint8Array(size); Uint8Array.prototype.set.call(copy, value); return copy;
}
function expectations(raw: unknown, check: () => void): readonly DeviceSetupNativeKeyExpectation[] {
  check(); if (!Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype) held('invalid-context');
  const count = Object.getOwnPropertyDescriptor(raw, 'length')?.value as unknown; check();
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > 8192) held('invalid-context');
  const result: DeviceSetupNativeKeyExpectation[] = []; let units = 0, previous = '';
  for (let index = 0; index < count; index++) {
    check(); const item = Object.getOwnPropertyDescriptor(raw, String(index)); check();
    if (!item?.enumerable || !Object.hasOwn(item, 'value')) held('invalid-context');
    const pair: unknown = item.value;
    if (!pair || typeof pair !== 'object') held('invalid-context');
    const prototype = Object.getPrototypeOf(pair); check(); if (prototype !== null && prototype !== Object.prototype) held('invalid-context');
    let visits = 0, fields = 0;
    for (const field in pair) {
      check(); if (++visits > 2) held('invalid-context'); if (!Object.hasOwn(pair, field)) continue;
      if (++fields > 2 || (field !== 'name' && field !== 'cipherSha256')) held('invalid-context');
    }
    if (fields !== 2) held('invalid-context');
    const nameField = Object.getOwnPropertyDescriptor(pair, 'name'), hashField = Object.getOwnPropertyDescriptor(pair, 'cipherSha256'); check();
    if (!nameField?.enumerable || !Object.hasOwn(nameField, 'value') || !hashField?.enumerable || !Object.hasOwn(hashField, 'value')) held('invalid-context');
    const name: unknown = nameField.value, digest: unknown = hashField.value;
    if (typeof name !== 'string' || !name.length || name.length > 1024 || LONE_SURROGATE.test(name) || (index > 0 && name <= previous)
      || (units += name.length) > 4 * 1024 * 1024 || typeof digest !== 'string' || digest.length !== 64 || !HEX64.test(digest)) held('invalid-context');
    result.push(Object.freeze({ name, cipherSha256: digest })); previous = name;
  }
  check(); return Object.freeze(result);
}

export const DEVICE_SETUP_REMOVAL_RECEIPT_MAX_CIPHER = DEVICE_SETUP_REMOVAL_RECEIPT_MAX_BYTES + 28;
export type NativeDeviceSetupKeyMutationStatus = 'erased' | 'receipt-added' | 'receipt-present';
interface NativeMutationArgs {
  db: IDBDatabase; profile: string; rawKey: Uint8Array;
  expectedRows: readonly DeviceSetupNativeKeyExpectation[]; receiptCipher?: Uint8Array; signal?: AbortSignal;
  /** Where the grace pair lives (device-setup-wrapping.ts); the browser's namespace key when absent. */
  grace?: DeviceSetupGrace;
  known(status?: NativeDeviceSetupKeyMutationStatus): void;
}
/** Internal closed mutation family. Caller retains authenticated removal ownership and
 * actual writers/handle until both native transaction and crypto settle. No tx/raw escape.
 * The legacy error constructor/message remains shared for erase API compatibility. */
export function mutateNativeDeviceSetupKeys(args: NativeMutationArgs, logical: () => void, kind: 'erase'): Promise<'erased'>;
export function mutateNativeDeviceSetupKeys(args: NativeMutationArgs, logical: () => void, kind: 'receipt'): Promise<'receipt-added' | 'receipt-present'>;
export async function mutateNativeDeviceSetupKeys(args: NativeMutationArgs, logical: () => void, kind: 'erase' | 'receipt'): Promise<NativeDeviceSetupKeyMutationStatus> {
  let failed = false, failure: unknown, raw: Uint8Array | null = null, wrapped: Uint8Array | null = null, plain: Uint8Array | null = null;
  let cryptoDrain: Promise<void> | null = null, receipt: Uint8Array | null = null, status: NativeDeviceSetupKeyMutationStatus | null = null;
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  let signal: AbortSignal | null = null;
  const signalCleanup: { run: (() => void) | null } = { run: null };
  const current = (): void => { if (failed) throw failure; try { logical(); if (signal && abortedOf.call(signal)) throw reasonOf.call(signal); } catch (error) { throw latch(error); } };
  try {
    current(); if (kind !== 'erase' && kind !== 'receipt') held('invalid-context');
    const profile = args.profile; current(); if (typeof profile !== 'string' || profile.length !== 32 || !HEX32.test(profile)) held('invalid-context');
    const suppliedRaw = args.rawKey; current(); raw = ownedBytes(suppliedRaw, 32, 'invalid-context'); current(); if (raw.length !== 32) held('invalid-context');
    const expected = expectations(args.expectedRows, current); current();
    if (kind === 'receipt') {
      if (expected.length > 8191 || expected.some(row => row.name === DEVICE_SETUP_REMOVAL_RECEIPT_KEY)
        || expected.reduce((sum, row) => sum + row.name.length, DEVICE_SETUP_REMOVAL_RECEIPT_KEY.length) > 4 * 1024 * 1024) held('invalid-context');
      const supplied = args.receiptCipher; current(); receipt = ownedBytes(supplied, DEVICE_SETUP_REMOVAL_RECEIPT_MAX_CIPHER, 'invalid-context'); current();
      if (receipt.length < 29) held('invalid-context');
    }
    const receiptSha256 = receipt ? toHex(sha256(receipt)) : null; current(); const db = args.db; current(); const known = args.known; current();
    if (typeof known !== 'function') held('invalid-context');
    const suppliedSignal = args.signal; current();
    if (suppliedSignal !== undefined) { try { abortedOf.call(suppliedSignal); } catch { held('invalid-context'); } signal = suppliedSignal; current(); }
    if (db.name !== KEYS_DB || db.version !== 1 || db.objectStoreNames.length !== 2 || !db.objectStoreNames.contains(VALUES_STORE) || !db.objectStoreNames.contains(GRACE_STORE)) held('unsupported-schema');
    const prefix = profile + '/', suppliedGrace = args.grace; current();
    const location = suppliedGrace ?? browserDeviceSetupGrace(profile), locatedKey = location.key; current(); if (locatedKey === null) held('changed-grace');
    const graceKey: string = locatedKey;
    await new Promise<void>((resolve, reject) => {
      current(); const transaction = db.transaction; current(); // Strict: the erase is on disk before the removal that relies on it goes on, as the other strict writes are (14 §4). A relaxed one could be lost under a wrapping removal that was not.
      const tx = transaction.call(db, [VALUES_STORE, GRACE_STORE], 'readwrite', { durability: 'strict' });
      let ended = false, revoked = false, admitted = false, valuesDone = false, graceDone = false, proofStarted = false, proofDone = false;
      let count = 0, bytes = 0, requests = 0, successfulWrites = 0, grace: unknown, receiptSeen = false;
      let desired: NativeDeviceSetupKeyMutationStatus | null = null, needed = 0;
      const abort = (error: unknown): void => { revoked = true; latch(error); if (ended) return; try { tx.abort(); } catch { /* await actual terminal and crypto */ } };
      tx.onabort = () => { ended = true; reject(failed ? failure : latch(tx.error)); };
      tx.oncomplete = () => {
        ended = true;
        // Actual complete supplies durable knowledge before any late cancellation.
        if (admitted && desired !== null && successfulWrites === needed) { status = desired; try { if (kind === 'erase') known.call(args); else known.call(args, status); } catch (error) { latch(error); } }
        try { current(); if (!admitted || desired === null || successfulWrites !== needed) held('changed-values'); resolve(); } catch (error) { reject(latch(error)); }
      };
      function charge(): void { current(); if (ended || ++requests > 65536) held('scope-too-large'); }
      function request<T>(dispatch: () => IDBRequest<T>, success: (value: T) => void): void {
        charge(); const actual = dispatch(); actual.onerror = () => abort(actual.error);
        actual.onsuccess = () => { try { current(); success(actual.result); } catch (error) { abort(error); } };
      }
      let values!: IDBObjectStore, graceStore!: IDBObjectStore;
      function acknowledge(actual: IDBRequest): void {
        actual.onerror = () => abort(actual.error);
        actual.onsuccess = () => {
          // Actual native success precedes every logical guard, including late failure.
          successfulWrites++;
          try { current(); } catch (error) { abort(error); }
        };
      }
      function remove(store: IDBObjectStore, name: string): void {
        current(); const method = store.delete; current(); charge(); const actual = method.call(store, name); acknowledge(actual);
      }
      function commit(): void {
        current(); if (!proofDone || !valuesDone || !graceDone || revoked || ended) held('changed-grace');
        if (kind === 'receipt') {
          if (receiptSeen) { desired = 'receipt-present'; needed = 0; admitted = true; current(); return; }
          if (receipt!.length > DEVICE_SETUP_OPEN_MAX_BYTES - bytes) held('scope-too-large');
          desired = 'receipt-added'; needed = 1;
          const add = values.add; current(); charge(); const actual = add.call(values, receipt!, prefix + DEVICE_SETUP_REMOVAL_RECEIPT_KEY); acknowledge(actual); admitted = true; current(); return;
        }
        desired = 'erased'; needed = expected.length + 1;
        for (const row of expected) remove(values, prefix + row.name);
        // The handle and any staged handle of the namespace (a range in the Android app) go with the values.
        current(); const method = graceStore.delete; current(); charge(); acknowledge(method.call(graceStore, deviceSetupGraceKeys(location))); admitted = true; current();
      }
      function pump(): void {
        current(); const method = graceStore.count; current();
        request(() => method.call(graceStore, graceKey), found => {
          if (found !== 1) held('changed-grace');
          if (proofDone) commit(); else pump();
        });
      }
      function startProof(): void {
        if (!valuesDone || !graceDone || proofStarted) return; proofStarted = true; current();
        if (!grace || typeof grace !== 'object' || Object.getPrototypeOf(grace) !== Object.prototype) held('changed-grace');
        let visits = 0, fields = 0;
        for (const name in grace) { current(); if (++visits > 2) held('changed-grace'); if (!Object.hasOwn(grace, name)) continue; if (++fields > 2 || (name !== 'wrapped' && name !== 'handle')) held('changed-grace'); }
        if (fields !== 2) held('changed-grace');
        const wrappedField = Object.getOwnPropertyDescriptor(grace, 'wrapped'), handleField = Object.getOwnPropertyDescriptor(grace, 'handle'); current();
        if (!wrappedField?.enumerable || !Object.hasOwn(wrappedField, 'value') || !handleField?.enumerable || !Object.hasOwn(handleField, 'value')
          ) held('changed-grace');
        const wrappedValue = deviceSetupGraceWrapped(location, wrappedField.value); current();
        if (typeof wrappedValue !== 'string' || wrappedValue.length !== 124) held('changed-grace');
        wrapped = fromBase64(wrappedValue); current(); if (wrapped.length !== 92 || toBase64(wrapped) !== wrappedValue) held('changed-grace');
        const handle = handleField.value as CryptoKey;
        if (!handle || typeof handle !== 'object') held('changed-grace');
        current(); const type = handle.type; current(); const extractable = handle.extractable; current(); const algorithm = handle.algorithm; current(); const usages = handle.usages; current();
        if (!algorithm || typeof algorithm !== 'object' || !Array.isArray(usages)) held('changed-grace');
        const algorithmName = algorithm.name; current(); const algorithmLength = (algorithm as AesKeyAlgorithm).length; current();
        if (type !== 'secret' || extractable !== false || algorithmName !== 'AES-GCM' || algorithmLength !== 256
          || usages.length !== 2 || !Array.prototype.includes.call(usages, 'encrypt') || !Array.prototype.includes.call(usages, 'decrypt')) held('changed-grace');
        let finish!: () => void;
        // Register physical ownership before actual provider getters or synchronous reentry.
        cryptoDrain = new Promise<void>(resolveDrain => { finish = resolveDrain; });
        try {
          const subtle = crypto.subtle; current(); const decrypt = subtle.decrypt; current();
          const actual = decrypt.call(subtle, { name: 'AES-GCM', iv: wrapped.subarray(0, 12) as BufferSource, tagLength: 128 }, handle, wrapped.subarray(12) as BufferSource);
          void actual.then(output => {
            try {
              if (!(output instanceof ArrayBuffer) || Object.getPrototypeOf(output) !== ArrayBuffer.prototype) held('changed-grace');
              plain = new Uint8Array(output); current();
              if (lengthOf.call(plain) !== 64) held('changed-grace');
              current(); let difference = 0;
              for (let index = 0; index < 32; index++) {
                const value = raw![index]!, high = value >> 4, low = value & 15;
                difference |= plain[index * 2]! ^ (high < 10 ? 48 + high : 87 + high);
                difference |= plain[index * 2 + 1]! ^ (low < 10 ? 48 + low : 87 + low);
              }
              if (difference) held('changed-grace'); current(); if (!ended && !revoked) proofDone = true;
            } catch (error) { abort(error); }
            finally { try { if (plain) wipe(plain); } catch (error) { abort(error); } finally { finish(); } }
          }, error => { abort(error); finish(); });
        } catch (error) { abort(error); finish(); }
        current(); pump();
      }
      try {
        if (signal) {
          const onAbort = (): void => { try { if (abortedOf.call(signal)) current(); } catch (error) { abort(error); } };
          addAbort.call(signal, 'abort', onAbort); signalCleanup.run = () => { removeAbort.call(signal!, 'abort', onAbort); }; onAbort(); current();
        }
        current(); values = tx.objectStore(VALUES_STORE); current(); graceStore = tx.objectStore(GRACE_STORE); current();
        for (const store of [values, graceStore]) if (store.keyPath !== null || store.autoIncrement || store.indexNames.length) held('unsupported-schema');
        const openCursor = values.openKeyCursor; current(); const bound = IDBKeyRange.bound; current(); const range = bound.call(IDBKeyRange, prefix, profile + '0', false, true); current();
        charge(); const cursor = openCursor.call(values, range); cursor.onerror = () => abort(cursor.error);
        cursor.onsuccess = () => { try {
          current(); const item = cursor.result;
          if (!item) {
            if (count !== expected.length) held('changed-values');
            if (kind === 'receipt' && !receiptSeen && receipt!.length > DEVICE_SETUP_OPEN_MAX_BYTES - bytes) held('scope-too-large');
            valuesDone = true; startProof(); return;
          }
          const isReceipt = kind === 'receipt' && item.primaryKey === prefix + DEVICE_SETUP_REMOVAL_RECEIPT_KEY;
          if (!isReceipt && (count >= expected.length || item.primaryKey !== prefix + expected[count]!.name)) held('changed-values');
          if (isReceipt && receiptSeen) held('changed-values');
          const row = isReceipt ? null : expected[count]!, name = isReceipt ? DEVICE_SETUP_REMOVAL_RECEIPT_KEY : row!.name, get = values.get; current();
          request(() => get.call(values, prefix + name), value => {
            const maximum = Math.min(DEVICE_SETUP_OPEN_MAX_BYTES - bytes, isReceipt ? DEVICE_SETUP_REMOVAL_RECEIPT_MAX_CIPHER : DEVICE_SETUP_OPEN_MAX_BYTES);
            const cipher = ownedBytes(value, maximum, 'changed-values');
            try { if (cipher.length < (isReceipt ? 29 : 28)) held('changed-values'); bytes += cipher.length; current(); const digest = toHex(sha256(cipher)); current(); if (digest !== (isReceipt ? receiptSha256 : row!.cipherSha256)) held('changed-values'); }
            finally { wipe(cipher); }
            if (isReceipt) receiptSeen = true; else count++;
            current(); const next = item.continue; current(); charge(); next.call(item);
          });
        } catch (error) { abort(error); } };
        const countGrace = graceStore.count; current(); request(() => countGrace.call(graceStore, graceKey), found => {
          if (found !== 1) held('changed-grace'); const get = graceStore.get; current(); request(() => get.call(graceStore, graceKey), record => { grace = record; graceDone = true; startProof(); });
        });
      } catch (error) { abort(error); }
    });
    current();
  } catch (error) { latch(error); }
  finally {
    if (cryptoDrain) await cryptoDrain;
    if (signalCleanup.run) { try { signalCleanup.run(); } catch (error) { latch(error); } }
    for (const bytes of [plain, wrapped, raw, receipt]) if (bytes) { try { wipe(bytes); } catch (error) { latch(error); } }
  }
  current(); if (status === null) held('changed-values'); return status;
}
