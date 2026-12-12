import { IDBFactory, IDBDatabase, IDBObjectStore, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { getEventListeners } from 'node:events';
import { sha256 } from '@noble/hashes/sha2.js';
import { toBase64, toHex, utf8 } from '../../core/bytes';
import { dbName } from '../../core/store/store';
import { DEVICE_SETUP_REMOVAL_STORE, deviceSetupAbsentStoreCommitment, withDeviceSetupRemovalShell,
  type DeviceSetupAbsentRemovalShell, type DeviceSetupRemovalShellView } from '../idb/device-setup-removal-store';
import { eraseNativeDeviceSetupKeys } from './device-setup-native-key-erase';
import { addNativeDeviceSetupRemovalReceipt } from './device-setup-native-removal-receipt';
import { KEYS_DB, VALUES_STORE, GRACE_STORE } from './keystore-storage';

const profile = '12'.repeat(16), namespace = 'fathom-' + profile, device = 'ab'.repeat(32), person = 'cd'.repeat(32);
const handles: IDBDatabase[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); for (const db of handles.splice(0)) db.close(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function fixture() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const factory = new IDBFactory(), raw = new Uint8Array(32).fill(7);
  const handle = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']), iv = new Uint8Array(12).fill(1);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, handle, utf8('07'.repeat(32)) as BufferSource)), wrapped = new Uint8Array(encrypted.length + 12); wrapped.set(iv); wrapped.set(encrypted, 12);
  const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  const seal = async (name: string) => { const iv = new Uint8Array(12).fill(2), encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8('fathom-keystore-v1|' + profile + '|' + name) as BufferSource }, key, new Uint8Array([4]))); const value = new Uint8Array(encrypted.length + 12); value.set(iv); value.set(encrypted, 12); return value; };
  const value = await seal('device'), receipt = await seal('device-setup:removal');
  const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = factory.open(KEYS_DB, 1); request.onupgradeneeded = () => { request.result.createObjectStore(VALUES_STORE).add(value, profile + '/device'); request.result.createObjectStore(GRACE_STORE).add({ handle, wrapped: toBase64(wrapped) }, namespace); }; request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); handles.push(db);
  const shell: DeviceSetupAbsentRemovalShell = { purpose: 'fathom-device-setup-removal-absent', version: 1, profile, reservation: '34'.repeat(16), person, device,
    bootstrapSha256: '56'.repeat(32), keyManifestSha256: '78'.repeat(32), receiptSha256: toHex(sha256(receipt)), imageSha256: deviceSetupAbsentStoreCommitment(device), nativeVersion: 0 };
  const store = await new Promise<IDBDatabase>((resolve, reject) => { const request = factory.open(dbName(device), 4); request.onupgradeneeded = () => request.result.createObjectStore(DEVICE_SETUP_REMOVAL_STORE).add(shell, 'removed'); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); store.close();
  const expectedRows = [{ name: 'device', cipherSha256: toHex(sha256(value)) }];
  const snapshot = async () => await new Promise<{ values: unknown[]; grace: number }>((resolve, reject) => { const tx = db.transaction([VALUES_STORE, GRACE_STORE], 'readonly'), values = tx.objectStore(VALUES_STORE).getAll(), grace = tx.objectStore(GRACE_STORE).count(namespace); tx.oncomplete = () => resolve({ values: values.result, grace: grace.result }); tx.onabort = () => reject(tx.error); });
  return { factory, db, raw, value, receipt, shell, expectedRows, snapshot };
}
function afterSuccess(request: IDBRequest, after: () => void) {
  let handler: ((this: IDBRequest, event: Event) => unknown) | null = request.onsuccess;
  Object.defineProperty(request, 'onsuccess', { configurable: true, enumerable: true,
    get() { if (!handler) return null; return function (this: IDBRequest, event: Event) { handler!.call(this, event); after(); }; },
    set(value: typeof handler) { handler = value; },
  });
}
for (const reason of [false, 0, '']) it('refuses an already revoked genuine signal before native transaction: ' + String(reason), async () => {
  const h = await fixture(), controller = new AbortController(), transaction = vi.spyOn(h.db, 'transaction'), known = vi.fn(); controller.abort(reason);
  await expect(eraseNativeDeviceSetupKeys({ db: h.db, profile, rawKey: h.raw, expectedRows: h.expectedRows, signal: controller.signal, check() {}, known })).rejects.toBe(reason);
  expect(transaction).not.toHaveBeenCalled(); expect(known).not.toHaveBeenCalled();
});
it('brands the optional signal before native admission', async () => {
  const h = await fixture(), transaction = vi.spyOn(h.db, 'transaction'), known = vi.fn();
  await expect(eraseNativeDeviceSetupKeys({ db: h.db, profile, rawKey: h.raw, expectedRows: h.expectedRows, signal: { aborted: false } as AbortSignal, check() {}, known })).rejects.toMatchObject({ reason: 'invalid-context' }); expect(transaction).not.toHaveBeenCalled();
});
for (const operation of ['erase', 'receipt'] as const) it('aborts actual ' + operation + ' after its last ACK guard and before commit when Store proof revokes', async () => {
  const h = await fixture(), before = await h.snapshot(), known = vi.fn(); let view!: DeviceSetupRemovalShellView, cancelled = false, observed = false;
  if (operation === 'erase') { const actual = IDBObjectStore.prototype.delete; vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, ...args) { const request = actual.apply(this, args); if (this.name === GRACE_STORE) afterSuccess(request, () => { observed = true; cancelled = true; try { view.check(); } catch { /* actual proof revokes synchronously */ } }); return request; }); }
  else { const actual = IDBObjectStore.prototype.add; vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) { const request = actual.apply(this, args); if (this.name === VALUES_STORE && args[1] === profile + '/device-setup:removal') afterSuccess(request, () => { observed = true; cancelled = true; try { view.check(); } catch { /* actual proof revokes synchronously */ } }); return request; }); }
  await expect(withDeviceSetupRemovalShell({ factory: h.factory, shell: h.shell, check() { if (cancelled) throw 0; }, async work(actual) {
    view = actual; const args = { db: h.db, profile, rawKey: h.raw, expectedRows: h.expectedRows, signal: view.signal, check: () => view.check(), known };
    if (operation === 'erase') await eraseNativeDeviceSetupKeys(args); else await addNativeDeviceSetupRemovalReceipt({ ...args, receiptCipher: h.receipt });
  } })).rejects.toBe(0); expect(observed).toBe(true); expect(known).not.toHaveBeenCalled(); expect(await h.snapshot()).toEqual(before);
});
it('credits actual irreversible key complete before a late Store-proof revocation', async () => {
  const h = await fixture(), known = vi.fn(), transaction = h.db.transaction.bind(h.db); let view!: DeviceSetupRemovalShellView, cancelled = false;
  vi.spyOn(h.db, 'transaction').mockImplementation((...args) => { const tx = transaction(...args); if (args[1] === 'readwrite') tx.addEventListener('complete', () => { cancelled = true; try { view.check(); } catch { /* preserve known actual effect */ } }); return tx; });
  await expect(withDeviceSetupRemovalShell({ factory: h.factory, shell: h.shell, check() { if (cancelled) throw false; }, async work(actual) { view = actual; await eraseNativeDeviceSetupKeys({ db: h.db, profile, rawKey: h.raw, expectedRows: h.expectedRows, signal: view.signal, check: () => view.check(), known }); } })).rejects.toBe(false);
  expect(known).toHaveBeenCalledOnce(); expect(known).toHaveBeenCalledWith(); expect(await h.snapshot()).toEqual({ values: [], grace: 0 });
});
it('ignores synthetic abort events while the genuine signal remains unrevoked', async () => {
  const h = await fixture(), controller = new AbortController(), entered = deferred(), release = deferred(), actual = crypto.subtle.decrypt.bind(crypto.subtle), known = vi.fn();
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => { const result = await actual(...args); entered.resolve(); await release.promise; return result; });
  const running = eraseNativeDeviceSetupKeys({ db: h.db, profile, rawKey: h.raw, expectedRows: h.expectedRows, signal: controller.signal, check() {}, known });
  try { await entered.promise; controller.signal.dispatchEvent(new Event('abort')); expect(controller.signal.aborted).toBe(false); } finally { release.resolve(); }
  await expect(running).resolves.toBeUndefined(); expect(known).toHaveBeenCalledOnce(); expect(await h.snapshot()).toEqual({ values: [], grace: 0 }); expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
});
it('keeps signal observation and ownership through actual abort AND delayed crypto, then removes its listener', async () => {
  const h = await fixture(), controller = new AbortController(), entered = deferred(), release = deferred(), actual = crypto.subtle.decrypt.bind(crypto.subtle), known = vi.fn(); let late!: ArrayBuffer, settled = false;
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => { late = await actual(...args); entered.resolve(); await release.promise; return late; });
  const running = eraseNativeDeviceSetupKeys({ db: h.db, profile, rawKey: h.raw, expectedRows: h.expectedRows, signal: controller.signal, check() {}, known }); void running.then(() => { settled = true; }, () => { settled = true; });
  try { await entered.promise; controller.abort(false); await h.snapshot(); expect(settled).toBe(false); expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1); } finally { release.resolve(); }
  await expect(running).rejects.toBe(false); expect(new Uint8Array(late)).toEqual(new Uint8Array(64)); expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0); expect(known).not.toHaveBeenCalled();
});
it('admits a genuinely unrevoked signal and ignores a synthetic event before admission', async () => {
  const h = await fixture(), controller = new AbortController(), known = vi.fn(); controller.signal.dispatchEvent(new Event('abort'));
  await expect(eraseNativeDeviceSetupKeys({ db: h.db, profile, rawKey: h.raw, expectedRows: h.expectedRows, signal: controller.signal, check() {}, known })).resolves.toBeUndefined(); expect(known).toHaveBeenCalledOnce(); expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
});
