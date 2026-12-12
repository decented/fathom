import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore, IDBTransaction } from 'fake-indexeddb';
import { sha256 } from '@noble/hashes/sha2.js';
import { afterEach, expect, it, vi } from 'vitest';
import { fromBase64, toBase64, toHex, utf8 } from '../../core/bytes';
import { inProcessLocks } from '../../core/ports';
import { eraseNativeDeviceSetupKeys, DeviceSetupNativeKeyEraseHeld, type DeviceSetupNativeKeyExpectation } from './device-setup-native-key-erase';
import { addNativeDeviceSetupRemovalReceipt, DEVICE_SETUP_REMOVAL_RECEIPT_KEY, DeviceSetupNativeRemovalReceiptHeld, type DeviceSetupNativeRemovalReceiptStatus } from './device-setup-native-removal-receipt';
import { mutateNativeDeviceSetupKeys } from './device-setup-native-key-proof';
import { GRACE_STORE, KEYS_DB, VALUES_STORE } from './keystore-storage';

const profile = 'ab'.repeat(16), namespace = 'fathom-' + profile, other = 'cd'.repeat(16);
const connections: IDBDatabase[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); for (const db of connections.splice(0)) db.close(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function transaction(db: IDBDatabase, stores: string | string[], run: (tx: IDBTransaction) => void) {
  await new Promise<void>((resolve, reject) => { const tx = db.transaction(stores, 'readwrite'); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); run(tx); });
}
async function dump(db: IDBDatabase) {
  return new Promise<Record<string, unknown[]>>((resolve, reject) => {
    const rows: Record<string, unknown[]> = {}, tx = db.transaction([VALUES_STORE, GRACE_STORE]); tx.oncomplete = () => resolve(rows); tx.onabort = () => reject(tx.error);
    for (const name of [VALUES_STORE, GRACE_STORE]) { const cells: unknown[] = []; rows[name] = cells; const request = tx.objectStore(name).openCursor(); request.onsuccess = () => { const cursor = request.result; if (cursor) { cells.push([cursor.key, cursor.value]); cursor.continue(); } }; }
  });
}
async function grace(raw: Uint8Array, ivByte = 1) {
  const handle = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = new Uint8Array(12).fill(ivByte), cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, handle, utf8(toHex(raw)) as BufferSource));
  const wrapped = new Uint8Array(12 + cipher.length); wrapped.set(iv); wrapped.set(cipher, 12); return { handle, wrapped: toBase64(wrapped) };
}
async function fixture(extraIndex = false) {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const factory = new IDBFactory(), raw = new Uint8Array(32).fill(7);
  const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  const expected: DeviceSetupNativeKeyExpectation[] = [], values = new Map<string, Uint8Array>();
  for (const name of ['device', 'device-setup:bootstrap', 'meta']) {
    const iv = new Uint8Array(12).fill(expected.length + 2), cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8('fathom-keystore-v1|' + profile + '|' + name) as BufferSource }, key, utf8('protected ' + name) as BufferSource));
    const value = new Uint8Array(12 + cipher.length); value.set(iv); value.set(cipher, 12); values.set(name, value); expected.push({ name, cipherSha256: toHex(sha256(value)) });
  }
  const record = await grace(raw), db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = factory.open(KEYS_DB, 1); open.onupgradeneeded = () => { const store = open.result.createObjectStore(VALUES_STORE); if (extraIndex) store.createIndex('unknown', 'x'); open.result.createObjectStore(GRACE_STORE); };
    open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
  }); connections.push(db);
  await transaction(db, [VALUES_STORE, GRACE_STORE], tx => {
    for (const [name, value] of values) tx.objectStore(VALUES_STORE).add(value, profile + '/' + name);
    tx.objectStore(VALUES_STORE).add(new Uint8Array([9]), other + '/untouched');
    tx.objectStore(GRACE_STORE).add(record, namespace); tx.objectStore(GRACE_STORE).add('foreign', 'fathom-' + other);
  });
  const iv = new Uint8Array(12).fill(42), sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8('fathom-keystore-v1|' + profile + '|' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY) as BufferSource }, key, utf8('test protected receipt') as BufferSource));
  const receiptCipher = new Uint8Array(12 + sealed.length); receiptCipher.set(iv); receiptCipher.set(sealed, 12);
  const known = vi.fn();
  const run = (check = () => {}, rows: readonly DeviceSetupNativeKeyExpectation[] = expected, cipher = receiptCipher) => addNativeDeviceSetupRemovalReceipt({ db, profile, rawKey: raw, expectedRows: rows, receiptCipher: cipher, check, known });
  return { db, factory, raw, expected, values, record, known, run, key, receiptCipher };

}
it('adds only the original protected receipt after full native proof and permits independent actual readback', async () => {
  const h = await fixture(), before = await dump(h.db), add = vi.spyOn(IDBObjectStore.prototype, 'add'), put = vi.spyOn(IDBObjectStore.prototype, 'put'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
  await expect(h.run()).resolves.toBe('receipt-added'); expect(h.known.mock.calls).toEqual([['receipt-added']]); expect(add).toHaveBeenCalledTimes(1);
  expect(add.mock.calls[0]![1]).toBe(profile + '/' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY); expect(add.mock.calls[0]![0]).not.toBe(h.receiptCipher); expect(add.mock.calls[0]![0]).toEqual(new Uint8Array(h.receiptCipher.length)); expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
  const after = await dump(h.db); expect(after.grace).toEqual(before.grace); expect(after.values).toHaveLength(before.values!.length + 1);
  const cell = after.values!.find(row => (row as unknown[])[0] === profile + '/' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY) as [string, Uint8Array], cipher = cell[1];
  expect(cipher).toEqual(h.receiptCipher); expect(cipher).not.toBe(h.receiptCipher);
  const plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: cipher.subarray(0, 12) as BufferSource, additionalData: utf8('fathom-keystore-v1|' + profile + '|' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY) as BufferSource }, h.key, cipher.subarray(12) as BufferSource));
  expect(plaintext).toEqual(utf8('test protected receipt')); plaintext.fill(0); expect(h.raw).toEqual(new Uint8Array(32).fill(7));
});
it('retries only the exact original ciphertext with no native mutation and fresh actual grace proof', async () => {
  const h = await fixture(); await h.run(); h.known.mockClear(); const before = await dump(h.db);
  const add = vi.spyOn(IDBObjectStore.prototype, 'add'), put = vi.spyOn(IDBObjectStore.prototype, 'put'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete'), decrypt = vi.spyOn(crypto.subtle, 'decrypt');
  await expect(h.run()).resolves.toBe('receipt-present'); expect(h.known.mock.calls).toEqual([['receipt-present']]); expect(add).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(decrypt).toHaveBeenCalledTimes(1); expect(await dump(h.db)).toEqual(before);
});
for (const changed of [undefined, new Uint8Array(29).fill(9), 'foreign']) it('holds a present malformed/different receipt without overwriting it', async () => {
  const h = await fixture(); await transaction(h.db, VALUES_STORE, tx => tx.objectStore(VALUES_STORE).add(changed, profile + '/' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY)); const before = await dump(h.db), put = vi.spyOn(IDBObjectStore.prototype, 'put'), add = vi.spyOn(IDBObjectStore.prototype, 'add'), decrypt = vi.spyOn(crypto.subtle, 'decrypt');
  await expect(h.run()).rejects.toMatchObject({ reason: 'changed-values' }); expect(put).not.toHaveBeenCalled(); expect(add).not.toHaveBeenCalled(); expect(decrypt).not.toHaveBeenCalled(); expect(h.known).not.toHaveBeenCalled(); expect(await dump(h.db)).toEqual(before);
});
for (const present of [false, true]) for (const changed of ['row', 'extra', 'missing', 'grace']) it('holds changed complete ' + changed + ' with receipt present=' + present, async () => {
  const h = await fixture(); if (present) await h.run(); h.known.mockClear();
  const replacement = changed === 'grace' ? await grace(new Uint8Array(32).fill(9)) : null;
  await transaction(h.db, [VALUES_STORE, GRACE_STORE], tx => {
    if (changed === 'grace') tx.objectStore(GRACE_STORE).put(replacement, namespace);
    else if (changed === 'extra') tx.objectStore(VALUES_STORE).put(new Uint8Array(28), profile + '/unknown');
    else if (changed === 'missing') tx.objectStore(VALUES_STORE).delete(profile + '/meta');
    else tx.objectStore(VALUES_STORE).put(new Uint8Array(28), profile + '/device');
  }); const before = await dump(h.db), add = vi.spyOn(IDBObjectStore.prototype, 'add'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
  await expect(h.run()).rejects.toBeDefined(); expect(add).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(h.known).not.toHaveBeenCalled(); expect(await dump(h.db)).toEqual(before);
});
it('retains zero-argument erase callbacks, the original receiver and the legacy error constructor', async () => {
  const h = await fixture(); await h.run(); const expectedRows = [...h.expected, { name: DEVICE_SETUP_REMOVAL_RECEIPT_KEY, cipherSha256: toHex(sha256(h.receiptCipher)) }].sort((a, b) => a.name < b.name ? -1 : 1); let receiver: unknown, calls = 0;
  const known = function (this: unknown) { calls++; expect(this).toBe(receiver); expect(arguments.length).toBe(0); };
  const args = { db: h.db, profile, rawKey: h.raw, expectedRows, check() {}, known }; receiver = args;
  const getter = vi.fn(() => { throw new Error('erase read receipt input'); }); Object.defineProperty(args, 'receiptCipher', { get: getter });
  await eraseNativeDeviceSetupKeys(args); expect(calls).toBe(1); expect(getter).not.toHaveBeenCalled(); expect(DeviceSetupNativeRemovalReceiptHeld).toBe(DeviceSetupNativeKeyEraseHeld);
});
it('passes exactly one receipt status argument with the original caller receiver', async () => {
  const h = await fixture(); let receiver: unknown; const statuses: DeviceSetupNativeRemovalReceiptStatus[] = [];
  const known = function (this: unknown, status: DeviceSetupNativeRemovalReceiptStatus) { expect(this).toBe(receiver); expect(arguments.length).toBe(1); statuses.push(status); };
  const args = { db: h.db, profile, rawKey: h.raw, expectedRows: h.expected, receiptCipher: h.receiptCipher, check() {}, known }; receiver = args;
  await expect(addNativeDeviceSetupRemovalReceipt(args)).resolves.toBe('receipt-added'); await expect(addNativeDeviceSetupRemovalReceipt(args)).resolves.toBe('receipt-present'); expect(statuses).toEqual(['receipt-added', 'receipt-present']);
});
for (const excess of [0, 1]) it('charges a post-receipt image at 8MiB plus ' + excess + ' bytes exactly once', async () => {
  const h = await fixture(), otherBytes = [...h.values].filter(([name]) => name !== 'device').reduce((sum, [, value]) => sum + value.length, 0), large = new Uint8Array(8 * 1024 * 1024 - otherBytes - h.receiptCipher.length + excess);
  await transaction(h.db, VALUES_STORE, tx => tx.objectStore(VALUES_STORE).put(large, profile + '/device')); h.expected[0] = { name: 'device', cipherSha256: toHex(sha256(large)) };
  const decrypt = vi.spyOn(crypto.subtle, 'decrypt'), add = vi.spyOn(IDBObjectStore.prototype, 'add');
  if (excess) { await expect(h.run()).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(decrypt).not.toHaveBeenCalled(); expect(add).not.toHaveBeenCalled(); expect(h.known).not.toHaveBeenCalled(); }
  else { await expect(h.run()).resolves.toBe('receipt-added'); add.mockClear(); await expect(h.run()).resolves.toBe('receipt-present'); expect(add).not.toHaveBeenCalled(); expect(decrypt).toHaveBeenCalledTimes(2); }
});
it('rejects the reserved receipt name in the caller preimage before native transaction', async () => {
  const h = await fixture(), rows = [...h.expected, { name: DEVICE_SETUP_REMOVAL_RECEIPT_KEY, cipherSha256: toHex(sha256(h.receiptCipher)) }].sort((a, b) => a.name < b.name ? -1 : 1), tx = vi.spyOn(h.db, 'transaction');
  await expect(h.run(() => {}, rows)).rejects.toMatchObject({ reason: 'invalid-context' }); expect(tx).not.toHaveBeenCalled();
});
it('reserves one of 8192 total rows for the receipt before native transaction', async () => {
  const h = await fixture(), rows = Array.from({ length: 8192 }, (_, index) => ({ name: 'a' + String(index).padStart(5, '0'), cipherSha256: 'f'.repeat(64) })), tx = vi.spyOn(h.db, 'transaction');
  await expect(h.run(() => {}, rows)).rejects.toMatchObject({ reason: 'invalid-context' }); expect(tx).not.toHaveBeenCalled();
});
it('holds caller writers and receipt bytes until both actual abort and late crypto settle', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(), aborted = deferred(), actual = crypto.subtle.decrypt.bind(crypto.subtle), transaction = h.db.transaction.bind(h.db), fill = Uint8Array.prototype.fill, locks = inProcessLocks();
  let cancelled = false, settled = false, late!: ArrayBuffer, terminalAborts = -1; const wiped: Uint8Array[] = [];
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => { late = await actual(...args); entered.resolve(); await release.promise; return late; });
  vi.spyOn(h.db, 'transaction').mockImplementation(((...args: Parameters<typeof h.db.transaction>) => { const tx = transaction(...args); if (tx.mode === 'readwrite') tx.addEventListener('abort', () => aborted.resolve()); return tx; }) as typeof h.db.transaction);
  vi.spyOn(Uint8Array.prototype, 'fill').mockImplementation(function (this: Uint8Array, value: number, start?: number, end?: number) { if (this.length === h.receiptCipher.length && this !== h.receiptCipher && this[0] === 42) wiped.push(this); return fill.call(this, value, start, end); });
  const add = vi.spyOn(IDBObjectStore.prototype, 'add'), abort = vi.spyOn(IDBTransaction.prototype, 'abort');
  const running = locks.withLock('retained-owner', () => h.run(() => { if (cancelled) throw false; })); void running.then(() => { settled = true; }, () => { settled = true; });
  try { await entered.promise; cancelled = true; await aborted.promise; await dump(h.db); terminalAborts = abort.mock.calls.length; expect(settled).toBe(false); expect(await locks.tryHold('retained-owner')).toBeNull(); expect(wiped).toHaveLength(0); expect(add).not.toHaveBeenCalled(); }
  finally { release.resolve(); }
  await expect(running).rejects.toBe(false); expect(abort.mock.calls).toHaveLength(terminalAborts); expect(new Uint8Array(late)).toEqual(new Uint8Array(64)); expect(wiped).toHaveLength(1); expect(wiped[0]).toEqual(new Uint8Array(h.receiptCipher.length)); expect(h.known).not.toHaveBeenCalled();
  const held = await locks.tryHold('retained-owner'); expect(held).not.toBeNull(); held!.release();
});
it('rolls back a receipt when native add throws after actual dispatch', async () => {
  const h = await fixture(), before = await dump(h.db), original = IDBObjectStore.prototype.add;
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, value: unknown, name?: IDBValidKey) { original.call(this, value, name); throw 0; });
  await expect(h.run()).rejects.toBe(0); expect(h.known).not.toHaveBeenCalled(); expect(await dump(h.db)).toEqual(before);
});
it('explicitly aborts a prevented native receipt-add error and preserves the preimage', async () => {
  const h = await fixture(), before = await dump(h.db), original = IDBObjectStore.prototype.add; let prevented = 0;
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, value: unknown) { const actual = original.call(this, value, profile + '/device'); actual.addEventListener('error', event => { prevented++; event.preventDefault(); }); return actual; });
  await expect(h.run()).rejects.toMatchObject({ name: 'ConstraintError' }); expect(prevented).toBe(1); expect(h.known).not.toHaveBeenCalled(); expect(await dump(h.db)).toEqual(before);
});
it('does not credit a failed add even when native error abort and explicit abort are prevented', async () => {
  const h = await fixture(), original = IDBObjectStore.prototype.add;
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, value: unknown) { const actual = original.call(this, value, profile + '/device'); actual.addEventListener('error', event => event.preventDefault()); return actual; });
  vi.spyOn(IDBTransaction.prototype, 'abort').mockImplementation(() => { throw new Error('injected abort failure'); });
  await expect(h.run()).rejects.toMatchObject({ name: 'ConstraintError' }); expect(h.known).not.toHaveBeenCalled();
});
it('records actual add success before a late falsy guard when abort throws', async () => {
  const h = await fixture(), original = IDBObjectStore.prototype.add; let cancelled = false;
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, value: unknown, name?: IDBValidKey) { const actual = original.call(this, value, name); actual.addEventListener('success', () => { cancelled = true; }); return actual; });
  vi.spyOn(IDBTransaction.prototype, 'abort').mockImplementation(() => { throw new Error('injected abort failure'); });
  await expect(h.run(() => { if (cancelled) throw 0; })).rejects.toBe(0); expect(h.known.mock.calls).toEqual([['receipt-added']]); expect((await dump(h.db)).values).toContainEqual([profile + '/' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY, h.receiptCipher]);
});
for (const present of [false, true]) it('credits actual receipt terminal before late cancellation with present=' + present, async () => {
  const h = await fixture(); if (present) await h.run(); h.known.mockClear(); const original = h.db.transaction.bind(h.db); let cancelled = false;
  vi.spyOn(h.db, 'transaction').mockImplementation(((...args: Parameters<typeof h.db.transaction>) => { const tx = original(...args); if (tx.mode === 'readwrite') tx.addEventListener('complete', () => { cancelled = true; }); return tx; }) as typeof h.db.transaction);
  await expect(h.run(() => { if (cancelled) throw false; })).rejects.toBe(false); expect(h.known.mock.calls).toEqual([[present ? 'receipt-present' : 'receipt-added']]);
});
it('preserves the first falsy receipt callback failure through later cleanup errors', async () => {
  const h = await fixture(), fill = Uint8Array.prototype.fill; h.known.mockImplementation(() => { throw 0; });
  vi.spyOn(Uint8Array.prototype, 'fill').mockImplementation(function (this: Uint8Array, value: number, start?: number, end?: number) { const output = fill.call(this, value, start, end); if (this.length === 32 && this !== h.raw) throw new Error('later cleanup'); return output; });
  await expect(h.run()).rejects.toBe(0); expect(h.known).toHaveBeenCalledTimes(1); expect((await dump(h.db)).values).toContainEqual([profile + '/' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY, h.receiptCipher]);
});
it('checks the public receipt handoff after cancellation queued by actual receipt-copy wiping', async () => {
  const h = await fixture(), fill = Uint8Array.prototype.fill; let cancelled = false;
  vi.spyOn(Uint8Array.prototype, 'fill').mockImplementation(function (this: Uint8Array, value: number, start?: number, end?: number) { const output = fill.call(this, value, start, end); if (this.length === h.receiptCipher.length && this !== h.receiptCipher) queueMicrotask(() => { cancelled = true; }); return output; });
  await expect(h.run(() => { if (cancelled) throw false; })).rejects.toBe(false); expect(h.known.mock.calls).toEqual([['receipt-added']]);
});
it('checks cancellation after the actual receipt-add getter before dispatch', async () => {
  const h = await fixture(), before = await dump(h.db), descriptor = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, 'add')!, original = descriptor.value as typeof IDBObjectStore.prototype.add; let cancelled = false, dispatches = 0;
  try {
    Object.defineProperty(IDBObjectStore.prototype, 'add', { configurable: true, get() { cancelled = true; return function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) { dispatches++; return original.call(this, value, key); }; } });
    await expect(h.run(() => { if (cancelled) throw 0; })).rejects.toBe(0);
  } finally { Object.defineProperty(IDBObjectStore.prototype, 'add', descriptor); }
  expect(dispatches).toBe(0); expect(h.known).not.toHaveBeenCalled(); expect(await dump(h.db)).toEqual(before);
});
for (const shape of ['small', 'large', 'hidden-backing']) it('rejects intrinsic receipt-cipher shape ' + shape + ' before native work', async () => {
  const h = await fixture(), storage = new Uint8Array(h.receiptCipher.length + 8); storage.set(h.receiptCipher, 4);
  const cipher = shape === 'small' ? new Uint8Array(28) : shape === 'large' ? new Uint8Array(65565) : storage.subarray(4, 4 + h.receiptCipher.length), tx = vi.spyOn(h.db, 'transaction');
  await expect(h.run(() => {}, h.expected, cipher)).rejects.toMatchObject({ reason: 'invalid-context' }); expect(tx).not.toHaveBeenCalled();
});
it('rejects a receipt-input getter cancellation before any native transaction', async () => {
  const h = await fixture(); let cancelled = false;
  const args = { db: h.db, profile, rawKey: h.raw, expectedRows: h.expected, get receiptCipher() { cancelled = true; return h.receiptCipher; }, check() { if (cancelled) throw false; }, known: h.known };
  const tx = vi.spyOn(h.db, 'transaction'); await expect(addNativeDeviceSetupRemovalReceipt(args)).rejects.toBe(false); expect(tx).not.toHaveBeenCalled();
});
it('owns the original proposed bytes before an older native writer releases the queued mutation', async () => {
  const h = await fixture(), saved = new Uint8Array(h.receiptCipher), foreign = new Uint8Array(saved).fill(9); let running!: Promise<unknown>;
  await transaction(h.db, VALUES_STORE, tx => { const request = tx.objectStore(VALUES_STORE).get(profile + '/device'); request.onsuccess = () => { running = h.run(); void running.catch(() => {}); h.receiptCipher.set(foreign); }; });
  expect(await running).toBe('receipt-added'); expect((await dump(h.db)).values).toContainEqual([profile + '/' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY, saved]); expect(h.receiptCipher).toEqual(foreign);
});
it('copies receipt bytes intrinsically without caller length, buffer, iterator or methods', async () => {
  const h = await fixture(), saved = new Uint8Array(h.receiptCipher), hostile = vi.fn(() => { throw new Error('caller property consulted'); });
  Object.defineProperties(h.receiptCipher, { length: { get: hostile }, buffer: { get: hostile }, byteLength: { get: hostile }, byteOffset: { get: hostile }, slice: { value: hostile }, fill: { value: hostile }, [Symbol.iterator]: { value: hostile } });
  await expect(h.run()).resolves.toBe('receipt-added'); expect(hostile).not.toHaveBeenCalled(); expect(Uint8Array.prototype.every.call(h.receiptCipher, (byte: number, index: number) => byte === saved[index])).toBe(true); expect((await dump(h.db)).values).toContainEqual([profile + '/' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY, saved]);
});
it('refuses a resealed receipt nonce even when plaintext, key and authenticated AAD match', async () => {
  const h = await fixture(); await h.run(); h.known.mockClear(); const iv = new Uint8Array(12).fill(44), sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8('fathom-keystore-v1|' + profile + '|' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY) as BufferSource }, h.key, utf8('test protected receipt') as BufferSource)), different = new Uint8Array(12 + sealed.length); different.set(iv); different.set(sealed, 12);
  const before = await dump(h.db), add = vi.spyOn(IDBObjectStore.prototype, 'add'), put = vi.spyOn(IDBObjectStore.prototype, 'put'), decrypt = vi.spyOn(crypto.subtle, 'decrypt');
  await expect(h.run(() => {}, h.expected, different)).rejects.toMatchObject({ reason: 'changed-values' }); expect(add).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled(); expect(decrypt).not.toHaveBeenCalled(); expect(h.known).not.toHaveBeenCalled(); expect(await dump(h.db)).toEqual(before);
});
it('rejects unsupported mutation modes without fallback and retains the legacy error constructor/message', async () => {
  const h = await fixture(), tx = vi.spyOn(h.db, 'transaction');
  const caught = await mutateNativeDeviceSetupKeys({ db: h.db, profile, rawKey: h.raw, expectedRows: h.expected, receiptCipher: h.receiptCipher, known: h.known }, () => {}, 'unsupported' as 'erase').then(() => null, error => error);
  expect(caught).toBeInstanceOf(DeviceSetupNativeKeyEraseHeld); expect(caught.message).toBe('Native device setup key erasure: invalid-context'); expect(tx).not.toHaveBeenCalled();
});
it('refuses a present exact receipt when the complete current ciphertext image exceeds8MiB', async () => {
  const h = await fixture(); await h.run(); h.known.mockClear();
  const otherBytes = [...h.values].filter(([name]) => name !== 'device').reduce((sum, [, value]) => sum + value.length, 0), large = new Uint8Array(8 * 1024 * 1024 + 1 - otherBytes - h.receiptCipher.length);
  await transaction(h.db, VALUES_STORE, tx => tx.objectStore(VALUES_STORE).put(large, profile + '/device')); h.expected[0] = { name: 'device', cipherSha256: toHex(sha256(large)) };
  const decrypt = vi.spyOn(crypto.subtle, 'decrypt'), add = vi.spyOn(IDBObjectStore.prototype, 'add'), put = vi.spyOn(IDBObjectStore.prototype, 'put'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
  await expect(h.run()).rejects.toMatchObject({ reason: 'changed-values' }); expect(decrypt).not.toHaveBeenCalled(); expect(add).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(h.known).not.toHaveBeenCalled();
});
it('reserves the receipt name within the full4MiB UTF16-unit name budget before native admission', async () => {
  const h = await fixture(), rows = Array.from({ length: 4096 }, (_, index) => ({ name: 'a' + String(index).padStart(4, '0') + 'x'.repeat(1019), cipherSha256: 'f'.repeat(64) }));
  expect(rows.reduce((sum, row) => sum + row.name.length, 0)).toBe(4 * 1024 * 1024); const tx = vi.spyOn(h.db, 'transaction');
  await expect(h.run(() => {}, rows)).rejects.toMatchObject({ reason: 'invalid-context' }); expect(tx).not.toHaveBeenCalled();
});
for (const size of [1, 65536]) it('accepts and independently decrypts a real sealed receipt with ' + size + ' plaintext bytes', async () => {
  const h = await fixture(), plain = new Uint8Array(size).fill(7), iv = new Uint8Array(12).fill(55), aad = utf8('fathom-keystore-v1|' + profile + '|' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY), sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad as BufferSource }, h.key, plain)), cipher = new Uint8Array(12 + sealed.length); cipher.set(iv); cipher.set(sealed, 12);
  expect(cipher.length).toBe(size + 28); await expect(h.run(() => {}, h.expected, cipher)).resolves.toBe('receipt-added');
  const cell = (await dump(h.db)).values!.find(row => (row as unknown[])[0] === profile + '/' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY) as [string, Uint8Array];
  expect(cell[1]).toEqual(cipher); const opened = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: cell[1].subarray(0, 12) as BufferSource, additionalData: aad as BufferSource }, h.key, cell[1].subarray(12) as BufferSource)); expect(opened).toEqual(plain); opened.fill(0); plain.fill(0);
});
