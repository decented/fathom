import { IDBFactory, IDBObjectStore, IDBDatabase, IDBKeyRange, IDBTransaction } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { toBase64, toHex, utf8 } from '../../core/bytes';
import { inProcessLocks, type KeyStore } from '../../core/ports';
import { withNativeDeviceSetupRemovalImageKey, type DeviceSetupNativeRemovalImageKeyView } from './device-setup-native-removal-image-key';
import { profileKeyStore } from './keystore';
import { idbGraceSlots, openKeysDb, KEYS_DB, VALUES_STORE, GRACE_STORE } from './keystore-storage';
import { withNativeDeviceSetupZeroKeys, type DeviceSetupNativeZeroKeyView } from './device-setup-native-zero-key-proof';
import { DEVICE_DB_NAME, openDeviceDb } from './device-db';
import { markDeviceSetupRemovalIntent } from './device-setup-removal-intent';
import type { ProfileRow } from '../../app/profiles';

const profile = 'ab'.repeat(16), namespace = 'fathom-' + profile, stamp = namespace + '.deviceSetupIncarnation';
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function deferred<T = void>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
async function open(factory: IDBFactory, version?: number, extraIndex = false) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = version === undefined ? factory.open(KEYS_DB) : factory.open(KEYS_DB, version);
    request.onupgradeneeded = () => { const values = request.result.createObjectStore(VALUES_STORE); if (extraIndex) values.createIndex('extra', 'x'); request.result.createObjectStore(GRACE_STORE); };
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
}
async function write(factory: IDBFactory, store: string, name: string, value: unknown) {
  const db = await open(factory);
  try { await new Promise<void>((resolve, reject) => { const tx = db.transaction(store, 'readwrite'); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); tx.objectStore(store).put(value, name); }); }
  finally { db.close(); }
}
async function fixture(marker = 'v1', extraIndex = false) {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  const factory = new IDBFactory(), locks = inProcessLocks(), map = new Map([[stamp, marker], [namespace + '.method', 'grace']]);
  const strings = { get length() { return map.size; }, key(index: number) { return [...map.keys()][index] ?? null; }, getItem(name: string) { return map.get(name) ?? null; },
    setItem(name: string, value: string) { map.set(name, value); }, removeItem(name: string) { map.delete(name); } };
  const raw = new Uint8Array(32).fill(7), handle = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const graceIV = new Uint8Array(12).fill(1), sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: graceIV }, handle, utf8('07'.repeat(32)) as BufferSource));
  const wrapped = new Uint8Array(12 + sealed.length); wrapped.set(graceIV); wrapped.set(sealed, 12);
  const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']); raw.fill(0);
  const iv = new Uint8Array(12).fill(2), cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8('fathom-keystore-v1|' + profile + '|device') as BufferSource }, key, new Uint8Array([4, 5, 6])));
  const value = new Uint8Array(12 + cipher.length); value.set(iv); value.set(cipher, 12);
  const db = await open(factory, 1, extraIndex); db.close(); await write(factory, GRACE_STORE, namespace, { handle, wrapped: toBase64(wrapped) }); await write(factory, VALUES_STORE, profile + '/device', value);
  const run = <T>(work: (view: DeviceSetupNativeRemovalImageKeyView) => Promise<T>, check = () => {}) => withNativeDeviceSetupRemovalImageKey({ factory, profile, strings, locks, check, work });
  return { factory, locks, map, strings, run, handle, value, key };
}
for (const marker of ['v1', 'removing-v1']) it('reads actual native grace with a private encrypt/decrypt preparation key at ' + marker, async () => {
  const h = await fixture(marker), imported = vi.spyOn(crypto.subtle, 'importKey'), put = vi.spyOn(IDBObjectStore.prototype, 'put'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete'); let borrowed!: Uint8Array;
  const value = await h.run(async scope => { borrowed = (await scope.keys.get('device'))!; expect(borrowed).toEqual(new Uint8Array([4, 5, 6])); expect(await scope.keys.get('missing')).toBeNull(); scope.check(); return 42; });
  expect(value).toBe(42); expect(borrowed).toEqual(new Uint8Array(3)); expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
  expect(imported).toHaveBeenCalledExactlyOnceWith('raw', expect.any(Uint8Array), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']); expect(h.map.get(stamp)).toBe(marker);
});
for (const marker of ['', 'v2', 'removed-v1']) it('rejects unsupported incarnation before native open: ' + JSON.stringify(marker), async () => {
  const h = await fixture(marker), opened = vi.spyOn(h.factory, 'open'); await expect(h.run(async () => {})).rejects.toMatchObject({ reason: 'unsupported-wrapping' }); expect(opened).not.toHaveBeenCalled();
});
for (const suffix of ['pinSalt', 'bioCredential', 'unknown']) it('holds unknown wrapping field ' + suffix + ' untouched', async () => {
  const h = await fixture(); h.map.set(namespace + '.' + suffix, 'opaque'); const before = [...h.map], opened = vi.spyOn(h.factory, 'open');
  await expect(h.run(async () => {})).rejects.toMatchObject({ reason: 'unsupported-wrapping' }); expect(opened).not.toHaveBeenCalled(); expect([...h.map]).toEqual(before);
});
for (const operation of ['put', 'delete'] as const) it('poisons caught read-only ' + operation + ' before another native read', async () => {
  const h = await fixture(), get = vi.spyOn(IDBObjectStore.prototype, 'get'); let caught: unknown;
  await expect(h.run(async scope => { try { if (operation === 'put') await scope.keys.put('new', new Uint8Array([9])); else await scope.keys.delete('device'); } catch (error) { caught = error; }
    const reads = get.mock.calls.length; await expect(scope.keys.get('device')).rejects.toBe(caught); expect(get.mock.calls).toHaveLength(reads);
  })).rejects.toMatchObject({ reason: 'readonly' });
});
for (const name of ['', '\ud800', 'x'.repeat(1025)]) it('poisons a caught invalid name before another native read', async () => {
  const h = await fixture(), get = vi.spyOn(IDBObjectStore.prototype, 'get'); let caught: unknown;
  await expect(h.run(async scope => { try { await scope.keys.get(name); } catch (error) { caught = error; } const reads = get.mock.calls.length;
    await expect(scope.keys.get('device')).rejects.toBe(caught); expect(get.mock.calls).toHaveLength(reads);
  })).rejects.toMatchObject({ reason: 'corrupt' });
});
it('distinguishes present undefined ciphertext from native absence', async () => {
  const h = await fixture(); await write(h.factory, VALUES_STORE, profile + '/device', undefined);
  await expect(h.run(async scope => scope.keys.get('device'))).rejects.toMatchObject({ reason: 'corrupt' });
});
it('rejects present undefined grace without creating a replacement', async () => {
  const h = await fixture(); await write(h.factory, GRACE_STORE, namespace, undefined); const put = vi.spyOn(IDBObjectStore.prototype, 'put');
  await expect(h.run(async () => {})).rejects.toMatchObject({ reason: 'corrupt' }); expect(put).not.toHaveBeenCalled();
});
it('retires retained facades and wipes borrowed buffers after a callback failure', async () => {
  const h = await fixture(); let retained!: KeyStore, bytes!: Uint8Array;
  await expect(h.run(async scope => { retained = scope.keys; bytes = (await retained.get('device'))!; throw false; })).rejects.toBe(false);
  expect(bytes).toEqual(new Uint8Array(3)); const get = vi.spyOn(IDBObjectStore.prototype, 'get'); await expect(retained.get('device')).rejects.toBe(false); expect(get).not.toHaveBeenCalled();
});
it('physically drains abandoned decrypts before wiping late plaintext and releasing either writer', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(); const actual = crypto.subtle.decrypt.bind(crypto.subtle); let late!: ArrayBuffer, settled = false;
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => {
    const output = await actual(...args); if ((args[0] as AesGcmParams).additionalData !== undefined) { late = output; entered.resolve(); await release.promise; } return output;
  });
  const running = h.run(async scope => { void scope.keys.get('device'); await entered.promise; }); void running.then(() => { settled = true; }, () => { settled = true; });
  try { await entered.promise; await Promise.resolve(); await Promise.resolve(); expect(settled).toBe(false); expect(await h.locks.tryHold('fathom-keystore-' + profile)).toBeNull(); expect(await h.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull(); }
  finally { release.resolve(); }
  await expect(running).rejects.toMatchObject({ reason: 'retired' }); expect(new Uint8Array(late)).toEqual(new Uint8Array(3));
  for (const name of ['fathom-keystore-', 'fathom-keystore-io-']) { const held = await h.locks.tryHold(name + profile); expect(held).not.toBeNull(); held!.release(); }
});
it('owns and wipes grace plaintext delivered after logical cancellation', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(); const actual = crypto.subtle.decrypt.bind(crypto.subtle); let late!: ArrayBuffer, cancelled = false, settled = false;
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => { const output = await actual(...args); late = output; entered.resolve(); await release.promise; return output; });
  const running = h.run(async () => { throw new Error('must not enter'); }, () => { if (cancelled) throw false; }); void running.then(() => { settled = true; }, () => { settled = true; });
  try { await entered.promise; cancelled = true; await Promise.resolve(); expect(settled).toBe(false); expect(await h.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull(); }
  finally { release.resolve(); }
  await expect(running).rejects.toBe(false); expect(new Uint8Array(late)).toEqual(new Uint8Array(64));
});
it('keeps the first falsy callback failure through native close failure', async () => {
  const h = await fixture(), close = IDBDatabase.prototype.close;
  vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) { close.call(this); throw new Error('close failed'); });
  await expect(h.run(async () => { throw 0; })).rejects.toBe(0);
});
it('checks actual wrapping again after the callback even when no value was read', async () => {
  const h = await fixture(); await expect(h.run(async () => { h.map.set(namespace + '.unexpected', 'opaque'); })).rejects.toMatchObject({ reason: 'unsupported-wrapping' });
});
it('aborts missing native creation and preserves cancellation observed at the upgrade event', async () => {
  const factory = new IDBFactory(), locks = inProcessLocks(), map = new Map([[stamp, 'v1'], [namespace + '.method', 'grace']]); let cancelled = false;
  const strings = { get length() { return map.size; }, key(index: number) { return [...map.keys()][index] ?? null; }, getItem(name: string) { return map.get(name) ?? null; }, setItem() { throw new Error('write'); }, removeItem() { throw new Error('write'); } };
  const actual = factory.open.bind(factory); vi.spyOn(factory, 'open').mockImplementation((...args) => { const request = actual(...args); request.addEventListener('upgradeneeded', () => { cancelled = true; }); return request; });
  await expect(withNativeDeviceSetupRemovalImageKey({ factory, profile, strings, locks, check() { if (cancelled) throw false; }, async work() { throw new Error('must not enter'); } })).rejects.toBe(false);
  expect(await factory.databases()).toEqual([]);
});
it('rejects an unsupported native version without migrations', async () => {
  const h = await fixture(), db = await open(h.factory); db.close();
  const upgrade = h.factory.open(KEYS_DB, 2); await new Promise<void>((resolve, reject) => { upgrade.onsuccess = () => { upgrade.result.close(); resolve(); }; upgrade.onerror = () => reject(upgrade.error); });
  const put = vi.spyOn(IDBObjectStore.prototype, 'put'); await expect(h.run(async () => {})).rejects.toMatchObject({ reason: 'unsupported-schema' }); expect(put).not.toHaveBeenCalled();
});
it('serializes ordinary native I/O behind the retained actual I/O writer', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(); let enteredIO = false;
  const reading = h.run(async scope => { expect(await scope.keys.get('device')).toEqual(new Uint8Array([4, 5, 6])); entered.resolve(); await release.promise; });
  await entered.promise;
  const waiting = h.locks.withLock('fathom-keystore-io-' + profile, async () => { enteredIO = true; });
  try { await Promise.resolve(); await Promise.resolve(); expect(enteredIO).toBe(false); }
  finally { release.resolve(); }
  await reading; await waiting; expect(enteredIO).toBe(true);
});
for (const hops of [1, 2]) it('detects queued cancellation after actual lock release with ' + hops + ' handoff hops', async () => {
  const h = await fixture(), withLock = h.locks.withLock.bind(h.locks); let cancelled = false;
  h.locks.withLock = async (name, work) => { const result = await withLock(name, work); if (name === 'fathom-keystore-' + profile) { if (hops === 1) queueMicrotask(() => { cancelled = true; }); else queueMicrotask(() => queueMicrotask(() => { cancelled = true; })); } return result; };
  await expect(h.run(async () => 42, () => { if (cancelled) throw false; })).rejects.toBe(false);
});
it('retains first falsy failure when an actual lock release also rejects', async () => {
  const h = await fixture(), withLock = h.locks.withLock.bind(h.locks);
  h.locks.withLock = async (name, work) => { const result = await withLock(name, work); if (name === 'fathom-keystore-io-' + profile) throw new Error('release failed'); return result; };
  await expect(h.run(async () => { throw ''; })).rejects.toBe('');
});
for (const value of [null, {}, { wrapped: 'A'.repeat(124) }, { wrapped: 'A'.repeat(124), handle: null }, { wrapped: 'A'.repeat(124), handle: null, extra: 1 }]) it('holds corrupt actual grace before the callback or any mutation', async () => {
  const h = await fixture(); await write(h.factory, GRACE_STORE, namespace, value); const put = vi.spyOn(IDBObjectStore.prototype, 'put'), work = vi.fn(async () => {});
  await expect(h.run(work)).rejects.toBeDefined(); expect(work).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled();
});
it('rejects captured ciphertext moved to another allowed-name AAD', async () => {
  const h = await fixture(); await write(h.factory, VALUES_STORE, profile + '/signer', h.value);
  await expect(h.run(async scope => scope.keys.get('signer'))).rejects.toBeDefined();
});
it('holds extra native indexes before invoking the callback', async () => {
  const h = await fixture('v1', true);
  const work = vi.fn(async () => {}); await expect(h.run(work)).rejects.toMatchObject({ reason: 'unsupported-schema' }); expect(work).not.toHaveBeenCalled();
});
it('detects actual stamp changes during the callback before further native reads', async () => {
  const h = await fixture(), get = vi.spyOn(IDBObjectStore.prototype, 'get');
  await expect(h.run(async scope => { h.map.set(stamp, 'removing-v1'); const before = get.mock.calls.length;
    await expect(scope.keys.get('device')).rejects.toMatchObject({ reason: 'retired' }); expect(get.mock.calls).toHaveLength(before);
  })).rejects.toMatchObject({ reason: 'retired' });
});
it('rejects a malformed allowed-name native cell before entering the callback', async () => {
  const h = await fixture(); await write(h.factory, VALUES_STORE, profile + '/signer', 'malformed'); const work = vi.fn(async () => {});
  await expect(h.run(work)).rejects.toMatchObject({ reason: 'corrupt' }); expect(work).not.toHaveBeenCalled();
});

it('interoperates with ordinary native grace and ciphertext while retaining its I/O writer', async () => {
  const h = await fixture(), ordinary = profileKeyStore({ idb: h.factory, locks: h.locks, strings: h.strings, grace: idbGraceSlots(h.factory), profileId: profile, rp: { rpId: 'fathom.test', rpName: 'Fathom' } });
  const entered = deferred(), release = deferred(); let ordinarySettled = false;
  try {
    expect(await ordinary.unlockGrace()).toBe(true); await ordinary.put('device', new Uint8Array([8, 9]));
    const reading = h.run(async scope => { expect(await scope.keys.get('device')).toEqual(new Uint8Array([8, 9])); entered.resolve(); await release.promise; });
    await entered.promise; const queued = ordinary.get('device'); void queued.then(() => { ordinarySettled = true; }, () => { ordinarySettled = true; });
    try { await Promise.resolve(); await Promise.resolve(); expect(ordinarySettled).toBe(false); }
    finally { release.resolve(); }
    await reading; expect(await queued).toEqual(new Uint8Array([8, 9]));
  } finally { ordinary.lock(); release.resolve(); }
});

it('rejects a single ciphertext beyond the8MiB cap before value decryption', async () => {
  const h = await fixture(); await write(h.factory, VALUES_STORE, profile + '/device', new Uint8Array(8 * 1024 * 1024 + 1)); const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
  await expect(h.run(async scope => scope.keys.get('device'))).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(decrypt).not.toHaveBeenCalled();
});
it('charges repeated captured ciphertext before decrypting a second copy', async () => {
  const h = await fixture(), plain = new Uint8Array(4 * 1024 * 1024 - 27).fill(9);
  try { await write(h.factory, VALUES_STORE, profile + '/signer', await seal(h, 'signer', plain)); } finally { plain.fill(0); }
  const decrypt = vi.spyOn(crypto.subtle, 'decrypt'); let borrowed!: Uint8Array;
  await expect(h.run(async scope => { borrowed = (await scope.keys.get('signer'))!; expect(borrowed[0]).toBe(9); await scope.keys.get('signer'); })).rejects.toMatchObject({ reason: 'scope-too-large' });
  expect(decrypt).toHaveBeenCalledTimes(2); expect(borrowed[0]).toBe(0); expect(borrowed[borrowed.length - 1]).toBe(0);
});
it('rejects a ciphertext view with hidden backing bytes before value decryption', async () => {
  const h = await fixture(), backing = new Uint8Array(h.value.length + 1); backing.set(h.value); await write(h.factory, VALUES_STORE, profile + '/device', backing.subarray(0, h.value.length));
  const decrypt = vi.spyOn(crypto.subtle, 'decrypt'); await expect(h.run(async scope => scope.keys.get('device'))).rejects.toMatchObject({ reason: 'corrupt' }); expect(decrypt).not.toHaveBeenCalled();
});

async function seal(h: Awaited<ReturnType<typeof fixture>>, name: string, plain: Uint8Array) {
  const iv = new Uint8Array(12).fill(8), output = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8('fathom-keystore-v1|' + profile + '|' + name) as BufferSource }, h.key, plain as BufferSource));
  const cipher = new Uint8Array(output.length + 12); cipher.set(iv); cipher.set(output, 12); return cipher;
}
it('exposes a frozen complete primitive manifest and semantic raw commitment without native/raw authority', async () => {
  const h = await fixture();
  await h.run(async view => {
    expect(view.manifest).toEqual([{ name: 'device', cipherSha256: toHex(sha256(h.value)) }]); expect(Object.isFrozen(view.manifest)).toBe(true); expect(Object.isFrozen(view.manifest[0])).toBe(true);
    expect(Object.keys(view).sort()).toEqual(['beginRemoving', 'check', 'eraseKeys', 'keys', 'manifest', 'persistReceipt', 'rawIdentitySha256', 'readBackReceipt', 'removeWrapping', 'retireRegistry', 'sealReceipt', 'withErasedKeys']);
    expect(view.rawIdentitySha256).toBe(toHex(sha256.create().update(utf8('fathom-device-setup-removal-raw-identity-v1\u0000')).update(new Uint8Array(32).fill(7)).digest()));
  });
});
it('decrypts the exact captured bytes even after an actual native writer changes the same cell', async () => {
  const h = await fixture();
  await h.run(async view => {
    const changed = await seal(h, 'device', new Uint8Array([9, 9])); await write(h.factory, VALUES_STORE, profile + '/device', changed);
    const get = vi.spyOn(IDBObjectStore.prototype, 'get'); expect(await view.keys.get('device')).toEqual(new Uint8Array([4, 5, 6])); expect(get).not.toHaveBeenCalled();
    expect(view.manifest).toEqual([{ name: 'device', cipherSha256: toHex(sha256(h.value)) }]);
  });
});
it('does not adopt a newly appeared native key through captured reads', async () => {
  const h = await fixture();
  await h.run(async view => {
    expect(await view.keys.get('signer')).toBeNull(); await write(h.factory, VALUES_STORE, profile + '/signer', await seal(h, 'signer', new Uint8Array([7])));
    const get = vi.spyOn(IDBObjectStore.prototype, 'get'); expect(await view.keys.get('signer')).toBeNull(); expect(get).not.toHaveBeenCalled(); expect(view.manifest.map(row => row.name)).toEqual(['device']);
  });
});
for (const name of ['!unknown', 'drafts', 'epoch:' + '12'.repeat(16) + ':opaque', 'epochs:' + '12'.repeat(16), 'root:bad', 'roots:' + '12'.repeat(16) + '\n']) it('refuses unknown captured key before fetching its value: ' + name, async () => {
  const h = await fixture(); await write(h.factory, VALUES_STORE, profile + '/' + name, undefined); const get = vi.spyOn(IDBObjectStore.prototype, 'get'), work = vi.fn(async () => {});
  await expect(h.run(work)).rejects.toMatchObject({ reason: 'unknown-key' }); expect(work).not.toHaveBeenCalled(); expect(get.mock.calls.filter(([key]) => key === profile + '/' + name)).toHaveLength(0);
});
it('captures known root/index classes without granting semantic frontier ownership', async () => {
  const h = await fixture(), vault = '12'.repeat(16), fp = '34'.repeat(32), root = 'root:' + vault + ':' + fp, index = 'roots:' + vault;
  await write(h.factory, VALUES_STORE, profile + '/' + root, await seal(h, root, new Uint8Array(32).fill(4)));
  await write(h.factory, VALUES_STORE, profile + '/' + index, await seal(h, index, utf8(JSON.stringify([fp]))));
  await h.run(async view => { expect(view.manifest.map(row => row.name)).toEqual(['device', root, index]); expect(await view.keys.get(root)).toEqual(new Uint8Array(32).fill(4)); });
});
it('refuses hidden ciphertext backing before callback or grace crypto', async () => {
  const h = await fixture(), bytes = new Uint8Array(h.value.length + 2); bytes.set(h.value, 1); await write(h.factory, VALUES_STORE, profile + '/device', bytes.subarray(1, -1));
  const decrypt = vi.spyOn(crypto.subtle, 'decrypt'), work = vi.fn(async () => {}); await expect(h.run(work)).rejects.toMatchObject({ reason: 'corrupt' }); expect(decrypt).not.toHaveBeenCalled(); expect(work).not.toHaveBeenCalled();
});
for (const overflow of [0, 1]) it('bounds the entire captured image at 8MiB with overflow=' + overflow, async () => {
  const h = await fixture(), work = vi.fn(async () => {}); await write(h.factory, VALUES_STORE, profile + '/signer', new Uint8Array(8 * 1024 * 1024 - h.value.length + overflow));
  const decrypt = vi.spyOn(crypto.subtle, 'decrypt'); if (overflow) { await expect(h.run(work)).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(decrypt).not.toHaveBeenCalled(); expect(work).not.toHaveBeenCalled(); }
  else { await h.run(work); expect(work).toHaveBeenCalledOnce(); }
});
it('refuses the 8193rd structurally known key before fetching that cell', async () => {
  const h = await fixture(), db = await open(h.factory); try {
    await new Promise<void>((resolve, reject) => { const tx = db.transaction(VALUES_STORE, 'readwrite'); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
      for (let index = 0; index < 8192; index++) tx.objectStore(VALUES_STORE).add(h.value, profile + '/roots:' + index.toString(16).padStart(32, '0'));
    });
  } finally { db.close(); }
  const get = vi.spyOn(IDBObjectStore.prototype, 'get'), work = vi.fn(async () => {}); await expect(h.run(work)).rejects.toMatchObject({ reason: 'scope-too-large' });
  expect(work).not.toHaveBeenCalled(); expect(get.mock.calls.filter(([name]) => name === profile + '/roots:' + (8191).toString(16).padStart(32, '0'))).toHaveLength(0);
  expect(get.mock.calls.filter(([name]) => typeof name === 'string' && name.startsWith(profile + '/')).length).toBe(0);
});
it('rechecks cancellation after the prefix-count getter before actual native dispatch', async () => {
  const h = await fixture(), controller = new AbortController(), descriptor = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, 'count')!, actual = descriptor.value as IDBObjectStore['count']; let dispatched = 0;
  Object.defineProperty(IDBObjectStore.prototype, 'count', { configurable: true, get(this: IDBObjectStore) {
    if (this.name === VALUES_STORE) controller.abort(false);
    return function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['count']>) { if (this.name === VALUES_STORE) dispatched++; return actual.apply(this, args); };
  } });
  try { await expect(withNativeDeviceSetupRemovalImageKey({ factory: h.factory, profile, strings: h.strings, locks: h.locks, signal: controller.signal, check() {}, async work() { throw new Error('must not enter'); } })).rejects.toBe(false); }
  finally { Object.defineProperty(IDBObjectStore.prototype, 'count', descriptor); }
  expect(dispatched).toBe(0);
});
for (const total of [-1, 1.5, NaN, Infinity]) it('refuses a malformed native prefix count before cursor dispatch: ' + String(total), async () => {
  const h = await fixture(), count = IDBObjectStore.prototype.count, cursor = vi.spyOn(IDBObjectStore.prototype, 'openKeyCursor'), work = vi.fn(async () => {});
  vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(function (this: IDBObjectStore, ...args) {
    const request = count.apply(this, args); if (this.name === VALUES_STORE) request.addEventListener('success', () => Object.defineProperty(request, 'result', { configurable: true, value: total })); return request;
  });
  await expect(h.run(work)).rejects.toMatchObject({ reason: 'corrupt' }); expect(work).not.toHaveBeenCalled(); expect(cursor).not.toHaveBeenCalled();
});
for (const total of [0, 8192]) it('admits bounded count ' + total + ' to key-first verification and refuses an inconsistent actual exhausted image', async () => {
  const h = await fixture(), count = IDBObjectStore.prototype.count, cursor = vi.spyOn(IDBObjectStore.prototype, 'openKeyCursor'), work = vi.fn(async () => {});
  vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(function (this: IDBObjectStore, ...args) {
    const request = count.apply(this, args); if (this.name === VALUES_STORE) request.addEventListener('success', () => Object.defineProperty(request, 'result', { configurable: true, value: total })); return request;
  });
  await expect(h.run(work)).rejects.toMatchObject({ reason: 'corrupt' }); expect(work).not.toHaveBeenCalled(); expect(cursor).toHaveBeenCalledOnce();
});
for (const failure of [false, 0, '', undefined]) it('preserves a falsy native prefix-count dispatch failure: ' + String(failure), async () => {
  const h = await fixture(), count = IDBObjectStore.prototype.count, work = vi.fn(async () => {});
  vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(function (this: IDBObjectStore, ...args) { if (this.name === VALUES_STORE) throw failure; return count.apply(this, args); });
  await expect(h.run(work)).rejects.toBe(failure); expect(work).not.toHaveBeenCalled();
});
it('counts only the owned prefix while preserving malformed foreign rows', async () => {
  const h = await fixture(); await write(h.factory, VALUES_STORE, 'ff'.repeat(16) + '/unknown', undefined);
  await expect(h.run(async view => { expect(view.manifest).toHaveLength(1); expect(await view.keys.get('device')).toEqual(new Uint8Array([4, 5, 6])); })).resolves.toBeUndefined();
  const db = await open(h.factory); try { await new Promise<void>((resolve, reject) => { const tx = db.transaction(VALUES_STORE, 'readonly'), request = tx.objectStore(VALUES_STORE).count('ff'.repeat(16) + '/unknown'); tx.oncomplete = () => { expect(request.result).toBe(1); resolve(); }; tx.onabort = () => reject(tx.error); }); } finally { db.close(); }
});
it('prepares an ordinary-AAD receipt with actual crypto and wipes its borrowed output at scope close', async () => {
  const h = await fixture(), input = new Uint8Array([1, 2, 3]); let cipher!: Uint8Array;
  const put = vi.spyOn(IDBObjectStore.prototype, 'put'), add = vi.spyOn(IDBObjectStore.prototype, 'add');
  await h.run(async view => {
    cipher = await view.sealReceipt(input); expect(cipher.length).toBe(31);
    expect(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: cipher.subarray(0, 12) as BufferSource, additionalData: utf8('fathom-keystore-v1|' + profile + '|device-setup:removal') as BufferSource }, h.key, cipher.subarray(12) as BufferSource))).toEqual(input);
    await expect(crypto.subtle.decrypt({ name: 'AES-GCM', iv: cipher.subarray(0, 12) as BufferSource, additionalData: utf8('wrong') as BufferSource }, h.key, cipher.subarray(12) as BufferSource)).rejects.toBeDefined();
  });
  expect(cipher).toEqual(new Uint8Array(31)); expect(input).toEqual(new Uint8Array([1, 2, 3])); expect(put).not.toHaveBeenCalled(); expect(add).not.toHaveBeenCalled();
});
for (const size of [1, 65536]) it('prepares actual receipt size boundary ' + size, async () => {
  const h = await fixture(), input = new Uint8Array(size).fill(6);
  await h.run(async view => { const cipher = await view.sealReceipt(input); expect(cipher.length).toBe(size + 28);
    expect(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: cipher.subarray(0, 12) as BufferSource, additionalData: utf8('fathom-keystore-v1|' + profile + '|device-setup:removal') as BufferSource }, h.key, cipher.subarray(12) as BufferSource))).toEqual(input);
  }); expect(input).toEqual(new Uint8Array(size).fill(6));
});
for (const size of [0, 65537]) it('refuses invalid receipt plain size before RNG/encryption ' + size, async () => {
  const h = await fixture(), random = vi.spyOn(crypto, 'getRandomValues'), encrypt = vi.spyOn(crypto.subtle, 'encrypt');
  await expect(h.run(async view => view.sealReceipt(new Uint8Array(size)))).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(random).not.toHaveBeenCalled(); expect(encrypt).not.toHaveBeenCalled();
});
it('refuses a receipt plain view with hidden backing before RNG/encryption', async () => {
  const h = await fixture(), random = vi.spyOn(crypto, 'getRandomValues'), encrypt = vi.spyOn(crypto.subtle, 'encrypt');
  await expect(h.run(async view => view.sealReceipt(new Uint8Array(5).subarray(1, 4)))).rejects.toBeDefined(); expect(random).not.toHaveBeenCalled(); expect(encrypt).not.toHaveBeenCalled();
});
it('reserves proposed receipt bytes before RNG when the captured image already fills 8MiB', async () => {
  const h = await fixture(); await write(h.factory, VALUES_STORE, profile + '/signer', new Uint8Array(8 * 1024 * 1024 - h.value.length));
  const random = vi.spyOn(crypto, 'getRandomValues'), encrypt = vi.spyOn(crypto.subtle, 'encrypt');
  await expect(h.run(async view => view.sealReceipt(new Uint8Array([1])))).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(random).not.toHaveBeenCalled(); expect(encrypt).not.toHaveBeenCalled();
});
it('captures receipt plaintext before provider delay and leaves caller memory unchanged by cleanup', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(), input = new Uint8Array([3, 4]), actual = crypto.subtle.encrypt.bind(crypto.subtle); let captured!: Uint8Array;
  vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args) => { captured = args[2] as Uint8Array; entered.resolve(); await release.promise; return await actual(...args); });
  await h.run(async view => { const pending = view.sealReceipt(input); await entered.promise; input.fill(9); release.resolve(); const cipher = await pending;
    expect(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: cipher.subarray(0, 12) as BufferSource, additionalData: utf8('fathom-keystore-v1|' + profile + '|device-setup:removal') as BufferSource }, h.key, cipher.subarray(12) as BufferSource))).toEqual(new Uint8Array([3, 4]));
    expect(captured).toEqual(new Uint8Array(2));
  }); expect(input).toEqual(new Uint8Array([9, 9]));
});
it('retains private raw authority through actual encryption drain and wipes every late provider output', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(), actualImport = crypto.subtle.importKey.bind(crypto.subtle), actualEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  let raw!: Uint8Array, plain!: Uint8Array, output!: ArrayBuffer, settled = false;
  vi.spyOn(crypto.subtle, 'importKey').mockImplementation((...args) => { raw = args[1] as Uint8Array; return actualImport(...args); });
  vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args) => { plain = args[2] as Uint8Array; output = await actualEncrypt(...args); entered.resolve(); await release.promise; return output; });
  const running = h.run(async view => { void view.sealReceipt(new Uint8Array([3, 4])); await entered.promise; }); void running.then(() => { settled = true; }, () => { settled = true; });
  try { await entered.promise; await new Promise(resolve => setTimeout(resolve, 0)); expect(settled).toBe(false); expect(raw).toEqual(new Uint8Array(32).fill(7)); expect(await h.locks.tryHold('fathom-keystore-' + profile)).toBeNull(); expect(await h.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull(); }
  finally { release.resolve(); }
  await expect(running).rejects.toMatchObject({ reason: 'retired' }); expect(raw).toEqual(new Uint8Array(32)); expect(plain).toEqual(new Uint8Array(2)); expect(new Uint8Array(output)).toEqual(new Uint8Array(18));
});
it('never reseals a captured present receipt and still permits reading its original ciphertext image', async () => {
  const h = await fixture(), plain = new Uint8Array([5, 6]), cipher = await seal(h, 'device-setup:removal', plain); await write(h.factory, VALUES_STORE, profile + '/device-setup:removal', cipher);
  const random = vi.spyOn(crypto, 'getRandomValues'), encrypt = vi.spyOn(crypto.subtle, 'encrypt');
  await expect(h.run(async view => { expect(await view.keys.get('device-setup:removal')).toEqual(plain); await expect(view.sealReceipt(plain)).rejects.toMatchObject({ reason: 'receipt-present' }); })).rejects.toMatchObject({ reason: 'receipt-present' });
  expect(random).not.toHaveBeenCalled(); expect(encrypt).not.toHaveBeenCalled();
});
it('prepares at most one receipt nonce and poisons a caught repeated preparation', async () => {
  const h = await fixture(), random = vi.spyOn(crypto, 'getRandomValues'), encrypt = vi.spyOn(crypto.subtle, 'encrypt'); let cipher!: Uint8Array;
  await expect(h.run(async view => { cipher = await view.sealReceipt(new Uint8Array([1])); await expect(view.sealReceipt(new Uint8Array([1]))).rejects.toMatchObject({ reason: 'receipt-present' }); })).rejects.toMatchObject({ reason: 'receipt-present' });
  expect(random).toHaveBeenCalledOnce(); expect(encrypt).toHaveBeenCalledOnce(); expect(cipher).toEqual(new Uint8Array(29));
});
it('preserves semantic raw identity across genuine same-raw native grace rewrapping', async () => {
  const h = await fixture(); const first = await h.run(async view => view.rawIdentitySha256), iv = new Uint8Array(12).fill(9);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, h.handle, utf8('07'.repeat(32)) as BufferSource)), wrapped = new Uint8Array(cipher.length + 12); wrapped.set(iv); wrapped.set(cipher, 12);
  await write(h.factory, GRACE_STORE, namespace, { handle: h.handle, wrapped: toBase64(wrapped) }); expect(await h.run(async view => view.rawIdentitySha256)).toBe(first);
});
it('rejects an actual invalid authentication tag on a captured allowed-name cipher', async () => {
  const h = await fixture(), changed = new Uint8Array(h.value); changed[changed.length - 1] = changed[changed.length - 1]! ^ 1; await write(h.factory, VALUES_STORE, profile + '/device', changed);
  const decrypt = vi.spyOn(crypto.subtle, 'decrypt'); await expect(h.run(async view => view.keys.get('device'))).rejects.toBeDefined(); expect(decrypt.mock.calls.some(([algorithm]) => (algorithm as AesGcmParams).additionalData !== undefined)).toBe(true);
});
for (const operation of ['random', 'encrypt', 'decrypt'] as const) it('checks cancellation after actual ' + operation + ' provider getter before dispatch', async () => {
  const h = await fixture(), object = operation === 'random' ? crypto : crypto.subtle, name = operation === 'random' ? 'getRandomValues' : operation, descriptor = Object.getOwnPropertyDescriptor(object, name);
  const actual = (object[name as keyof typeof object] as (...args: unknown[]) => unknown).bind(object); let cancelled = false, calls = 0;
  await expect(h.run(async view => {
    try { Object.defineProperty(object, name, { configurable: true, get() { cancelled = true; return (...args: unknown[]) => { calls++; return actual(...args); }; } });
      if (operation === 'decrypt') await view.keys.get('device'); else await view.sealReceipt(new Uint8Array([1]));
    } finally { if (descriptor) Object.defineProperty(object, name, descriptor); else Reflect.deleteProperty(object, name); }
  }, () => { if (cancelled) throw false; })).rejects.toBe(false); expect(calls).toBe(0);
});
it('rejects malformed encryption output while retaining first error and retiring later reads', async () => {
  const h = await fixture(); vi.spyOn(crypto.subtle, 'encrypt').mockResolvedValue(new ArrayBuffer(0));
  await expect(h.run(async view => { let first: unknown; try { await view.sealReceipt(new Uint8Array([1])); } catch (error) { first = error; } await expect(view.keys.get('device')).rejects.toBe(first); })).rejects.toMatchObject({ reason: 'corrupt' });
});
it('prepares canonical receipt bytes under the retained actual key without persisting or granting ownership', async () => {
  const { captureDeviceSetupRemovalManifest, encodeDeviceSetupRemovalReceipt, decodeDeviceSetupRemovalReceipt, assertDeviceSetupRemovalReceipt, deviceSetupRemovalAbsentStoreCommitment } = await import('../../core/sync/device-setup-removal-receipt');
  const h = await fixture(), put = vi.spyOn(IDBObjectStore.prototype, 'put'), add = vi.spyOn(IDBObjectStore.prototype, 'add');
  await h.run(async view => {
    const device = 'ef'.repeat(32), body = { v: 1, purpose: 'same-person-adult-device-setup-removal', profile, reservation: '12'.repeat(16), person: 'cd'.repeat(32), device, ceremony: '34'.repeat(16), bootstrapSha256: '56'.repeat(32),
      keyManifestSha256: captureDeviceSetupRemovalManifest(view.manifest, view.check).sha256, rawIdentitySha256: view.rawIdentitySha256, store: { origin: 'absent', commitment: deviceSetupRemovalAbsentStoreCommitment(device) } };
    const encoded = encodeDeviceSetupRemovalReceipt(body, view.check), before = new Uint8Array(encoded); let plain: Uint8Array | null = null;
    try { const cipher = await view.sealReceipt(encoded); plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: cipher.subarray(0, 12) as BufferSource, additionalData: utf8('fathom-keystore-v1|' + profile + '|device-setup:removal') as BufferSource }, h.key, cipher.subarray(12) as BufferSource));
      assertDeviceSetupRemovalReceipt(decodeDeviceSetupRemovalReceipt(plain, view.check), body, view.check); expect(encoded).toEqual(before);
    } finally { encoded.fill(0); plain?.fill(0); }
  }); expect(put).not.toHaveBeenCalled(); expect(add).not.toHaveBeenCalled();
});


import { captureDeviceSetupRemovalManifest, deviceSetupRemovalAbsentStoreCommitment, encodeDeviceSetupRemovalReceipt, type DeviceSetupRemovalReceipt } from '../../core/sync/device-setup-removal-receipt';
import { claimAbsentDeviceSetupStore, withDeviceSetupRemovalShell, type DeviceSetupAbsentRemovalShell } from '../idb/device-setup-removal-store';
function removalBindings(view: DeviceSetupNativeRemovalImageKeyView): DeviceSetupRemovalReceipt {
  return { v: 1, purpose: 'same-person-adult-device-setup-removal', profile, reservation: '12'.repeat(16), person: '34'.repeat(32), device: '56'.repeat(32), ceremony: '78'.repeat(16),
    bootstrapSha256: '9a'.repeat(32), keyManifestSha256: captureDeviceSetupRemovalManifest(view.manifest.filter(row => row.name !== 'device-setup:removal'), view.check).sha256,
    rawIdentitySha256: view.rawIdentitySha256, store: { origin: 'absent', commitment: deviceSetupRemovalAbsentStoreCommitment('56'.repeat(32)) } };
}
async function receiptRows(factory: IDBFactory, store = VALUES_STORE): Promise<number> {
  const db = await open(factory); try { return await new Promise((resolve, reject) => { const tx = db.transaction(store, 'readonly'), req = tx.objectStore(store).count(); tx.oncomplete = () => resolve(req.result); tx.onabort = () => reject(tx.error); }); } finally { db.close(); }
}
async function prepareRemoval(view: DeviceSetupNativeRemovalImageKeyView) {
  const body = removalBindings(view), encoded = encodeDeviceSetupRemovalReceipt(body, view.check);
  try { const cipher = await view.sealReceipt(encoded); view.beginRemoving({ known() {} }); return { body, cipher }; } finally { encoded.fill(0); }
}
it('retains original prepared cipher despite borrowed mutation and reads the committed canonical body', async () => {
  const h = await fixture(), added: string[] = []; let returned!: Uint8Array;
  await expect(h.run(async view => { const { body, cipher } = await prepareRemoval(view); returned = cipher; cipher.fill(0);
    expect(await view.persistReceipt({ known(status) { added.push(status); } })).toBe('receipt-added');
    expect(await view.keys.get('device-setup:removal')).toBeNull();
    expect(await view.readBackReceipt(body)).toEqual(body); expect(await view.keys.get('device')).toEqual(new Uint8Array([4, 5, 6]));
    expect(await view.persistReceipt({ known(status) { added.push(status); } })).toBe('receipt-present'); view.check();
  })).resolves.toBeUndefined();
  expect(added).toEqual(['receipt-added', 'receipt-present']); expect(h.map.get(stamp)).toBe('removing-v1'); expect(await receiptRows(h.factory)).toBe(2); expect(returned.every(byte => byte === 0)).toBe(true);
});
it('reads an original stored receipt on a new exact retry without resealing', async () => {
  const h = await fixture(); let body!: DeviceSetupRemovalReceipt;
  await h.run(async view => { const made = await prepareRemoval(view); body = made.body; await view.persistReceipt({ known() {} }); });
  const random = vi.spyOn(crypto, 'getRandomValues'), add = vi.spyOn(IDBObjectStore.prototype, 'add');
  await h.run(async view => { expect(view.beginRemoving({ known() {} })).toBe('already-removing'); expect(await view.persistReceipt({ known() {} })).toBe('receipt-present'); expect(await view.readBackReceipt(body)).toEqual(body); });
  expect(random).not.toHaveBeenCalled(); expect(add).not.toHaveBeenCalled();
});
for (const action of ['persist', 'readback', 'erase'] as const) it('refuses ' + action + ' without prepared or present receipt before native mutation', async () => {
  const h = await fixture('removing-v1'), tx = vi.spyOn(IDBDatabase.prototype, 'transaction');
  await expect(h.run(async view => { const before = tx.mock.calls.length;
    const pending = action === 'persist' ? view.persistReceipt({ known() {} }) : action === 'readback' ? view.readBackReceipt(removalBindings(view)) : view.eraseKeys({ store: {} as never, known() {} });
    await expect(pending).rejects.toMatchObject({ reason: 'receipt-required' }); expect(tx.mock.calls).toHaveLength(before);
  })).rejects.toMatchObject({ reason: 'receipt-required' });
});
for (const mode of ['before', 'after'] as const) for (const error of [false, 0, '', undefined]) it('preserves ' + mode + '-effect stamp failure ' + String(error) + ' and reports only observed positive effect', async () => {
  const h = await fixture(), known = vi.fn(); vi.spyOn(h.strings, 'setItem').mockImplementation((name, value) => { if (mode === 'after') h.map.set(name, value); throw error; });
  await expect(h.run(async view => { view.beginRemoving({ known }); })).rejects.toBe(error);
  expect(known.mock.calls).toEqual(mode === 'after' ? [['marked-removing']] : []); expect(h.map.get(stamp)).toBe(mode === 'after' ? 'removing-v1' : 'v1'); expect(await receiptRows(h.factory)).toBe(1);
});
it('refuses receipt persistence before the permanent stamp even after preparing it', async () => {
  const h = await fixture(), add = vi.spyOn(IDBObjectStore.prototype, 'add');
  await expect(h.run(async view => { const bytes = encodeDeviceSetupRemovalReceipt(removalBindings(view), view.check); try { await view.sealReceipt(bytes); } finally { bytes.fill(0); } await view.persistReceipt({ known() {} }); })).rejects.toMatchObject({ reason: 'removing-required' });
  expect(add).not.toHaveBeenCalled(); expect(h.map.get(stamp)).toBe('v1');
});
it('requires an actual persisted receipt before committed readback', async () => {
  const h = await fixture(), transaction = vi.spyOn(IDBDatabase.prototype, 'transaction'); let before = -1;
  await expect(h.run(async view => { const { body } = await prepareRemoval(view); before = transaction.mock.calls.length; await view.readBackReceipt(body); })).rejects.toMatchObject({ reason: 'receipt-required' });
  expect(transaction.mock.calls).toHaveLength(before); expect(await receiptRows(h.factory)).toBe(1);
});
for (const field of ['profile', 'rawIdentitySha256', 'keyManifestSha256'] as const) it('rejects independently expected ' + field + ' mismatch before actual receipt read', async () => {
  const h = await fixture(), get = vi.spyOn(IDBObjectStore.prototype, 'get');
  await expect(h.run(async view => { const { body } = await prepareRemoval(view); await view.persistReceipt({ known() {} }); const before = get.mock.calls.length;
    await expect(view.readBackReceipt({ ...body, [field]: 'cd'.repeat(field === 'profile' ? 16 : 32) })).rejects.toMatchObject({ reason: 'changed-receipt' }); expect(get.mock.calls).toHaveLength(before);
  })).rejects.toMatchObject({ reason: 'changed-receipt' });
});
it('reads actual native bytes and refuses a changed committed cipher before decrypting', async () => {
  const h = await fixture(); await expect(h.run(async view => { const { body } = await prepareRemoval(view); await view.persistReceipt({ known() {} }); await write(h.factory, VALUES_STORE, profile + '/device-setup:removal', new Uint8Array(29));
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt'); await expect(view.readBackReceipt(body)).rejects.toMatchObject({ reason: 'changed-receipt' }); expect(decrypt).not.toHaveBeenCalled();
  })).rejects.toMatchObject({ reason: 'changed-receipt' }); expect(await receiptRows(h.factory)).toBe(2);
});
it('erases exact post-receipt keys and grace only under an actual bound live Store shell', async () => {
  const h = await fixture(), known = vi.fn(), releases: string[] = []; const withLock = h.locks.withLock.bind(h.locks);
  vi.spyOn(h.locks, 'withLock').mockImplementation(async (name, work) => withLock(name, async () => { try { return await work(); } finally { releases.push(name); } }));
  await expect(h.run(async view => { const { body, cipher } = await prepareRemoval(view); await view.persistReceipt({ known() {} }); await view.readBackReceipt(body);
    const shell: DeviceSetupAbsentRemovalShell = { purpose: 'fathom-device-setup-removal-absent', version: 1, nativeVersion: 0, profile, reservation: body.reservation, person: body.person, device: body.device,
      bootstrapSha256: body.bootstrapSha256, keyManifestSha256: body.keyManifestSha256, receiptSha256: toHex(sha256(cipher)), imageSha256: body.store.origin === 'absent' ? body.store.commitment : '' };
    await claimAbsentDeviceSetupStore({ factory: h.factory, shell, check: view.check, known() {} });
    await withDeviceSetupRemovalShell({ factory: h.factory, shell, check: view.check, async work(store) { expect(releases).toEqual([]); await view.eraseKeys({ store, known }); store.check(); view.check(); expect(releases).toEqual([]); } }); view.check();
  })).resolves.toBeUndefined();
  expect(known).toHaveBeenCalledExactlyOnceWith(); expect(await receiptRows(h.factory)).toBe(0); expect(await receiptRows(h.factory, GRACE_STORE)).toBe(0); expect(h.map.get(stamp)).toBe('removing-v1');
  expect(releases).toEqual(['fathom-keystore-io-' + profile, 'fathom-keystore-' + profile]);
});
it('rejects a forged Store proof before dispatching key erasure', async () => {
  const h = await fixture(), remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
  await expect(h.run(async view => { const { body } = await prepareRemoval(view); await view.persistReceipt({ known() {} }); await view.readBackReceipt(body); await view.eraseKeys({ store: { check() {}, signal: new AbortController().signal }, known() {} }); })).rejects.toMatchObject({ reason: 'invalid-context' });
  expect(remove).not.toHaveBeenCalled(); expect(await receiptRows(h.factory)).toBe(2); expect(await receiptRows(h.factory, GRACE_STORE)).toBe(1);
});
for (const failure of [false, 0, '', undefined]) it('preserves genuine pre-abort before acquiring native removal locks: ' + String(failure), async () => {
  const h = await fixture(), controller = new AbortController(), locked = vi.spyOn(h.locks, 'withLock'), opened = vi.spyOn(h.factory, 'open'); controller.abort(failure);
  const reason = controller.signal.reason;
  await expect(withNativeDeviceSetupRemovalImageKey({ factory: h.factory, profile, strings: h.strings, locks: h.locks, signal: controller.signal, check() {}, async work() { throw new Error('must not enter'); } })).rejects.toBe(reason);
  expect(locked).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled();
});
it('ignores synthetic root abort events but retires on genuine cancellation', async () => {
  const h = await fixture(), controller = new AbortController();
  await expect(withNativeDeviceSetupRemovalImageKey({ factory: h.factory, profile, strings: h.strings, locks: h.locks, signal: controller.signal, check() {}, async work(view) {
    controller.signal.dispatchEvent(new Event('abort')); expect(await view.keys.get('device')).toEqual(new Uint8Array([4, 5, 6])); controller.abort(false); await expect(view.keys.get('device')).rejects.toBe(false);
  } })).rejects.toBe(false); expect(await receiptRows(h.factory)).toBe(1);
});
for (const mode of ['copied', 'foreign', 'expired'] as const) it('refuses ' + mode + ' actual Store proof before key erase', async () => {
  const h = await fixture(), remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
  await expect(h.run(async view => { const { body, cipher } = await prepareRemoval(view); await view.persistReceipt({ known() {} }); await view.readBackReceipt(body);
    const shell: DeviceSetupAbsentRemovalShell = { purpose: 'fathom-device-setup-removal-absent', version: 1, nativeVersion: 0, profile, reservation: mode === 'foreign' ? 'bc'.repeat(16) : body.reservation, person: body.person, device: body.device,
      bootstrapSha256: body.bootstrapSha256, keyManifestSha256: body.keyManifestSha256, receiptSha256: toHex(sha256(cipher)), imageSha256: body.store.origin === 'absent' ? body.store.commitment : '' };
    await claimAbsentDeviceSetupStore({ factory: h.factory, shell, check: view.check, known() {} });
    let expired!: import('../idb/device-setup-removal-store').DeviceSetupRemovalShellView;
    await withDeviceSetupRemovalShell({ factory: h.factory, shell, check: view.check, async work(store) {
      if (mode === 'expired') { expired = store; return; } await view.eraseKeys({ store: mode === 'copied' ? { ...store } : store, known() {} });
    } }); if (mode === 'expired') await view.eraseKeys({ store: expired, known() {} });
  })).rejects.toMatchObject({ reason: mode === 'copied' ? 'invalid-context' : mode === 'foreign' ? 'changed-shell' : 'retired' });
  expect(remove).not.toHaveBeenCalled(); expect(await receiptRows(h.factory)).toBe(2); expect(await receiptRows(h.factory, GRACE_STORE)).toBe(1);
});
import { getEventListeners } from 'node:events';
function afterRemovalSuccess(request: IDBRequest, after: () => void) {
  let handler: ((this: IDBRequest, event: Event) => unknown) | null = request.onsuccess;
  Object.defineProperty(request, 'onsuccess', { configurable: true, enumerable: true,
    get() { if (!handler) return null; return function (this: IDBRequest, event: Event) { handler!.call(this, event); after(); }; }, set(value: typeof handler) { handler = value; } });
}
function removalShell(body: DeviceSetupRemovalReceipt, cipher: Uint8Array): DeviceSetupAbsentRemovalShell {
  if (body.store.origin !== 'absent') throw new Error('absent fixture required');
  return { purpose: 'fathom-device-setup-removal-absent', version: 1, nativeVersion: 0, profile, reservation: body.reservation, person: body.person, device: body.device,
    bootstrapSha256: body.bootstrapSha256, keyManifestSha256: body.keyManifestSha256, receiptSha256: toHex(sha256(cipher)), imageSha256: body.store.commitment };
}
it('rolls back native receipt after its last ACK when the root owner cancels', async () => {
  const h = await fixture(), controller = new AbortController(), known = vi.fn(), actual = IDBObjectStore.prototype.add; let observed = false;
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) { const request = actual.apply(this, args); if (this.name === VALUES_STORE && args[1] === profile + '/device-setup:removal') afterRemovalSuccess(request, () => { observed = true; controller.abort(false); }); return request; });
  await expect(withNativeDeviceSetupRemovalImageKey({ factory: h.factory, profile, strings: h.strings, locks: h.locks, signal: controller.signal, check() {}, async work(view) { await prepareRemoval(view); await view.persistReceipt({ known }); } })).rejects.toBe(false);
  expect(observed).toBe(true); expect(known).not.toHaveBeenCalled(); expect(await receiptRows(h.factory)).toBe(1); expect(await receiptRows(h.factory, GRACE_STORE)).toBe(1); expect(h.map.get(stamp)).toBe('removing-v1'); expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
});
for (const operation of ['receipt', 'erase'] as const) it('credits actual irreversible ' + operation + ' before late root cancellation', async () => {
  const h = await fixture(), controller = new AbortController(), known = vi.fn(), transaction = IDBDatabase.prototype.transaction; let armed = false, observed = false;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) { const tx = transaction.apply(this, args); if (armed && this.name === KEYS_DB && args[1] === 'readwrite') tx.addEventListener('complete', () => { observed = true; controller.abort(0); }); return tx; });
  await expect(withNativeDeviceSetupRemovalImageKey({ factory: h.factory, profile, strings: h.strings, locks: h.locks, signal: controller.signal, check() {}, async work(view) {
    const { body, cipher } = await prepareRemoval(view);
    if (operation === 'receipt') { armed = true; await view.persistReceipt({ known }); }
    else { await view.persistReceipt({ known() {} }); await view.readBackReceipt(body); const shell = removalShell(body, cipher); await claimAbsentDeviceSetupStore({ factory: h.factory, shell, check: view.check, known() {} });
      await withDeviceSetupRemovalShell({ factory: h.factory, shell, check: view.check, async work(store) { armed = true; await view.eraseKeys({ store, known }); } }); }
  } })).rejects.toBe(0);
  expect(observed).toBe(true); expect(known.mock.calls).toEqual(operation === 'receipt' ? [['receipt-added']] : [[]]); expect(await receiptRows(h.factory)).toBe(operation === 'receipt' ? 2 : 0); expect(await receiptRows(h.factory, GRACE_STORE)).toBe(operation === 'receipt' ? 1 : 0);
});
it('bridges live Store proof loss after the final erasure ACK to native rollback', async () => {
  const h = await fixture(), known = vi.fn(), actual = IDBObjectStore.prototype.delete; let store!: import('../idb/device-setup-removal-store').DeviceSetupRemovalShellView, cancelled = false, observed = false;
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, ...args) { const request = actual.apply(this, args); if (this.name === GRACE_STORE) afterRemovalSuccess(request, () => { observed = true; cancelled = true; try { store.check(); } catch { /* actual proof revokes */ } }); return request; });
  await expect(h.run(async view => { const { body, cipher } = await prepareRemoval(view); await view.persistReceipt({ known() {} }); await view.readBackReceipt(body); const shell = removalShell(body, cipher); await claimAbsentDeviceSetupStore({ factory: h.factory, shell, check: view.check, known() {} });
    await withDeviceSetupRemovalShell({ factory: h.factory, shell, check() { view.check(); if (cancelled) throw ''; }, async work(actual) { store = actual; await view.eraseKeys({ store, known }); } });
  })).rejects.toBe(''); expect(observed).toBe(true); expect(known).not.toHaveBeenCalled(); expect(await receiptRows(h.factory)).toBe(2); expect(await receiptRows(h.factory, GRACE_STORE)).toBe(1);
});
for (const mode of ['root', 'abandoned'] as const) it('retains locks and borrowed state through ' + mode + ' receipt abort AND late native crypto', async () => {
  const h = await fixture(), controller = new AbortController(), entered = deferred(), release = deferred(), known = vi.fn(), actual = crypto.subtle.decrypt.bind(crypto.subtle), releases: string[] = [];
  const withLock = h.locks.withLock.bind(h.locks); vi.spyOn(h.locks, 'withLock').mockImplementation(async (name, work) => withLock(name, async () => { try { return await work(); } finally { releases.push(name); } }));
  let late!: ArrayBuffer, settled = false;
  const running = withNativeDeviceSetupRemovalImageKey({ factory: h.factory, profile, strings: h.strings, locks: h.locks, signal: controller.signal, check() {}, async work(view) {
    await prepareRemoval(view); vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => { late = await actual(...args); entered.resolve(); await release.promise; return late; });
    const operation = view.persistReceipt({ known }); if (mode === 'root') await operation; else { void operation; await entered.promise; }
  } }); void running.then(() => { settled = true; }, () => { settled = true; });
  try { await entered.promise; if (mode === 'root') controller.abort(false); await receiptRows(h.factory); expect(settled).toBe(false); expect(releases).toEqual([]); expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1); }
  finally { release.resolve(); }
  if (mode === 'root') await expect(running).rejects.toBe(false); else await expect(running).rejects.toMatchObject({ reason: 'retired' });
  expect(new Uint8Array(late)).toEqual(new Uint8Array(64)); expect(known).not.toHaveBeenCalled(); expect(await receiptRows(h.factory)).toBe(1); expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0); expect(releases).toEqual(['fathom-keystore-io-' + profile, 'fathom-keystore-' + profile]);
});
for (const method of ['get', 'seal', 'persist', 'readback', 'erase'] as const) it('keeps only checking authority after known erasure and refuses ' + method, async () => {
  const h = await fixture(), known = vi.fn(); await expect(h.run(async view => { const { body, cipher } = await prepareRemoval(view); await view.persistReceipt({ known() {} }); await view.readBackReceipt(body); const shell = removalShell(body, cipher); await claimAbsentDeviceSetupStore({ factory: h.factory, shell, check: view.check, known() {} });
    await withDeviceSetupRemovalShell({ factory: h.factory, shell, check: view.check, async work(store) { await view.eraseKeys({ store, known }); view.check();
      const pending = method === 'get' ? view.keys.get('device') : method === 'seal' ? view.sealReceipt(new Uint8Array([1])) : method === 'persist' ? view.persistReceipt({ known() {} }) : method === 'readback' ? view.readBackReceipt(body) : view.eraseKeys({ store, known() {} });
      await expect(pending).rejects.toMatchObject({ reason: 'keys-erased' });
    } });
  })).rejects.toMatchObject({ reason: 'keys-erased' }); expect(known.mock.calls).toEqual([[]]); expect(await receiptRows(h.factory)).toBe(0); expect(await receiptRows(h.factory, GRACE_STORE)).toBe(0);
});
for (const field of ['reservation', 'person', 'device', 'ceremony', 'bootstrapSha256', 'store'] as const) it('compares actual authenticated receipt binding ' + field + ' after native committed readback', async () => {
  const h = await fixture(); await expect(h.run(async view => { const { body } = await prepareRemoval(view); await view.persistReceipt({ known() {} });
    const value = field === 'store' ? { origin: 'present', nativeVersion: 1, imageSha256: 'bc'.repeat(32) } : 'bc'.repeat(field === 'reservation' || field === 'ceremony' ? 16 : 32);
    const expected = { ...body, [field]: value }; if (field === 'device') expected.store = { origin: 'absent', commitment: deviceSetupRemovalAbsentStoreCommitment(value as string) };
    const read = vi.spyOn(IDBObjectStore.prototype, 'get'); await expect(view.readBackReceipt(expected)).rejects.toMatchObject({ reason: 'mismatch' }); expect(read).toHaveBeenCalledWith(profile + '/device-setup:removal');
  })).rejects.toMatchObject({ reason: 'mismatch' }); expect(await receiptRows(h.factory)).toBe(2);
});
it('does not admit erasure after persistence without actual canonical readback', async () => {
  const h = await fixture(), remove = vi.spyOn(IDBObjectStore.prototype, 'delete'); await expect(h.run(async view => { await prepareRemoval(view); await view.persistReceipt({ known() {} }); await view.eraseKeys({ store: {} as never, known() {} }); })).rejects.toMatchObject({ reason: 'receipt-required' }); expect(remove).not.toHaveBeenCalled();
});
for (const operation of ['stamp', 'receipt', 'erase'] as const) for (const failure of [false, 0, '', undefined]) it('preserves first falsy ' + operation + ' known callback with its exact receiver/arguments: ' + String(failure), async () => {
  const h = await fixture(); let receiver: unknown, count = -1, status: unknown;
  const options = { known(this: unknown, ...args: unknown[]) { receiver = this; count = args.length; status = args[0]; throw failure; } };
  await expect(h.run(async view => {
    if (operation === 'stamp') { view.beginRemoving(options); return; }
    const { body, cipher } = await prepareRemoval(view);
    if (operation === 'receipt') { await view.persistReceipt(options); return; }
    await view.persistReceipt({ known() {} }); await view.readBackReceipt(body); const shell = removalShell(body, cipher); await claimAbsentDeviceSetupStore({ factory: h.factory, shell, check: view.check, known() {} });
    const eraseOptions = Object.assign(options, { store: null as unknown as import('../idb/device-setup-removal-store').DeviceSetupRemovalShellView });
    await withDeviceSetupRemovalShell({ factory: h.factory, shell, check: view.check, async work(store) { eraseOptions.store = store; await view.eraseKeys(eraseOptions); } });
  })).rejects.toBe(failure);
  expect(receiver).toBe(options); expect(count).toBe(operation === 'erase' ? 0 : 1); expect(status).toBe(operation === 'stamp' ? 'marked-removing' : operation === 'receipt' ? 'receipt-added' : undefined);
  expect(h.map.get(stamp)).toBe('removing-v1'); expect(await receiptRows(h.factory)).toBe(operation === 'erase' ? 0 : operation === 'receipt' ? 2 : 1); expect(await receiptRows(h.factory, GRACE_STORE)).toBe(operation === 'erase' ? 0 : 1);
});
for (const hops of [1, 2]) it('detects genuine root cancellation queued by lock release after ' + hops + ' public handoff hops', async () => {
  const h = await fixture(), controller = new AbortController(), actual = h.locks.withLock.bind(h.locks);
  vi.spyOn(h.locks, 'withLock').mockImplementation(async (name, work) => { const result = await actual(name, work); if (name === 'fathom-keystore-' + profile) { let queue = () => controller.abort(false); for (let i = 1; i < hops; i++) { const previous = queue; queue = () => { queueMicrotask(previous); }; } queueMicrotask(queue); } return result; });
  await expect(withNativeDeviceSetupRemovalImageKey({ factory: h.factory, profile, strings: h.strings, locks: h.locks, signal: controller.signal, check() {}, async work(view) { view.check(); } })).rejects.toBe(false); expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
});
async function withErasedFixture<R>(h: Awaited<ReturnType<typeof fixture>>, work: (view: DeviceSetupNativeRemovalImageKeyView, store: import('../idb/device-setup-removal-store').DeviceSetupRemovalShellView) => Promise<R>, check = () => {}): Promise<R> {
  return h.run(async view => { const { body, cipher } = await prepareRemoval(view); await view.persistReceipt({ known() {} }); await view.readBackReceipt(body); const shell = removalShell(body, cipher);
    await claimAbsentDeviceSetupStore({ factory: h.factory, shell, check: view.check, known() {} });
    return withDeviceSetupRemovalShell({ factory: h.factory, shell, check: view.check, async work(store) { await view.eraseKeys({ store, known() {} }); return work(view, store); } });
  }, check);
}
it('holds the same native owner and permanent Store while proving zero keys through complete cleanup work', async () => {
  const h = await fixture(), releases: string[] = [], withLock = h.locks.withLock.bind(h.locks); let zero!: import('./device-setup-native-zero-key-proof').DeviceSetupNativeZeroKeyView;
  vi.spyOn(h.locks, 'withLock').mockImplementation(async (name, work) => withLock(name, async () => { try { return await work(); } finally { releases.push(name); } }));
  await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(proof) { zero = proof; proof.check(); store.check(); view.check(); expect(releases).toEqual([]); await Promise.resolve(); proof.check(); return 42; } }))).resolves.toBe(42);
  expect(zero.signal.aborted).toBe(true); expect(releases).toEqual(['fathom-keystore-io-' + profile, 'fathom-keystore-' + profile]); expect(await receiptRows(h.factory)).toBe(0); expect(await receiptRows(h.factory, GRACE_STORE)).toBe(0); expect(h.map.get(stamp)).toBe('removing-v1');
});
it('refuses zero proof before known erasure without native dispatch or child callback', async () => {
  const h = await fixture(), tx = vi.spyOn(IDBDatabase.prototype, 'transaction'), work = vi.fn(async () => {}); let before = -1;
  await expect(h.run(async view => { before = tx.mock.calls.length; await view.withErasedKeys({ store: {} as never, work }); })).rejects.toMatchObject({ reason: 'keys-not-erased' }); expect(tx.mock.calls).toHaveLength(before); expect(work).not.toHaveBeenCalled(); expect(await receiptRows(h.factory)).toBe(1);
});
for (const mode of ['value', 'grace'] as const) it('refuses zero proof when a raw native writer restored ' + mode + ' after known erasure', async () => {
  const h = await fixture(), work = vi.fn(async () => {});
  await expect(withErasedFixture(h, async (view, store) => { await write(h.factory, mode === 'value' ? VALUES_STORE : GRACE_STORE, mode === 'value' ? profile + '/device' : namespace, undefined); await view.withErasedKeys({ store, work }); })).rejects.toMatchObject({ reason: 'not-empty' }); expect(work).not.toHaveBeenCalled(); expect(await receiptRows(h.factory, mode === 'value' ? VALUES_STORE : GRACE_STORE)).toBe(1);
});
it('requires the same branded Store proof after known erasure before zero-key transaction', async () => {
  const h = await fixture(), work = vi.fn(async () => {}), tx = vi.spyOn(IDBDatabase.prototype, 'transaction'); let before = -1;
  await expect(withErasedFixture(h, async (view, store) => { before = tx.mock.calls.length; await view.withErasedKeys({ store: { ...store }, work }); })).rejects.toMatchObject({ reason: 'invalid-context' }); expect(tx.mock.calls).toHaveLength(before); expect(work).not.toHaveBeenCalled();
});
for (const failure of [false, 0, '', undefined]) it('preserves first falsy zero-proof cleanup callback after irreversible erasure: ' + String(failure), async () => {
  const h = await fixture(); let receiver: unknown;
  const options = { store: null as unknown as import('../idb/device-setup-removal-store').DeviceSetupRemovalShellView, async work(this: unknown) { receiver = this; throw failure; } };
  await expect(withErasedFixture(h, async (view, store) => { options.store = store; return view.withErasedKeys(options); })).rejects.toBe(failure); expect(receiver).toBe(options); expect(await receiptRows(h.factory)).toBe(0); expect(await receiptRows(h.factory, GRACE_STORE)).toBe(0);
});
for (const mode of ['cancelled', 'abandoned'] as const) it('retains private key ownership through ' + mode + ' zero-proof callback physical drain', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(), withLock = h.locks.withLock.bind(h.locks), releases: string[] = []; let proof!: import('./device-setup-native-zero-key-proof').DeviceSetupNativeZeroKeyView, settled = false, cancelled = false;
  vi.spyOn(h.locks, 'withLock').mockImplementation(async (name, work) => withLock(name, async () => { try { return await work(); } finally { releases.push(name); } }));
  const running = h.run(async view => { const { body, cipher } = await prepareRemoval(view); await view.persistReceipt({ known() {} }); await view.readBackReceipt(body); const shell = removalShell(body, cipher); await claimAbsentDeviceSetupStore({ factory: h.factory, shell, check: view.check, known() {} });
    await withDeviceSetupRemovalShell({ factory: h.factory, shell, check: view.check, async work(store) { await view.eraseKeys({ store, known() {} }); const operation = view.withErasedKeys({ store, async work(actual) { proof = actual; entered.resolve(); await release.promise; } }); if (mode === 'cancelled') await operation; else { void operation; await entered.promise; } } });
  }, () => { if (cancelled) throw false; }); void running.then(() => { settled = true; }, () => { settled = true; });
  try { await entered.promise; if (mode === 'cancelled') { cancelled = true; try { proof.check(); } catch { /* revoke actual private owner */ } }
    // After the proof revokes, a raw key writer can complete while private locks still
    // belong to the old callback. No cleanup authority remains in the revoked child.
    await write(h.factory, VALUES_STORE, profile + '/after-zero', undefined); expect(proof.signal.aborted).toBe(true); expect(settled).toBe(false); expect(releases).toEqual([]);
  } finally { release.resolve(); }
  if (mode === 'cancelled') await expect(running).rejects.toBe(false); else await expect(running).rejects.toMatchObject({ reason: 'retired' }); expect(releases).toEqual(['fathom-keystore-io-' + profile, 'fathom-keystore-' + profile]);
});
it('revokes zero proof on actual key DB versionchange and retains locks through its late cleanup callback', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(), withLock = h.locks.withLock.bind(h.locks), releases: string[] = []; let proof!: import('./device-setup-native-zero-key-proof').DeviceSetupNativeZeroKeyView, settled = false;
  vi.spyOn(h.locks, 'withLock').mockImplementation(async (name, work) => withLock(name, async () => { try { return await work(); } finally { releases.push(name); } }));
  const running = withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(actual) { proof = actual; entered.resolve(); await release.promise; } })); void running.then(() => { settled = true; }, () => { settled = true; });
  try { await entered.promise; const upgraded = await new Promise<IDBDatabase>((resolve, reject) => { const request = h.factory.open(KEYS_DB, 2); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); upgraded.close(); expect(proof.signal.aborted).toBe(true); expect(settled).toBe(false); expect(releases).toEqual([]); }
  finally { release.resolve(); }
  await expect(running).rejects.toMatchObject({ reason: 'retired' }); expect(releases).toEqual(['fathom-keystore-io-' + profile, 'fathom-keystore-' + profile]);
});
it('bridges independent Store-proof revocation synchronously into the live zero proof', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(); let zero!: import('./device-setup-native-zero-key-proof').DeviceSetupNativeZeroKeyView, store!: import('../idb/device-setup-removal-store').DeviceSetupRemovalShellView, lost = false, settled = false;
  const running = h.run(async view => { const { body, cipher } = await prepareRemoval(view); await view.persistReceipt({ known() {} }); await view.readBackReceipt(body); const shell = removalShell(body, cipher); await claimAbsentDeviceSetupStore({ factory: h.factory, shell, check: view.check, known() {} });
    await withDeviceSetupRemovalShell({ factory: h.factory, shell, check() { view.check(); if (lost) throw false; }, async work(actual) { store = actual; await view.eraseKeys({ store, known() {} }); await view.withErasedKeys({ store, async work(proof) { zero = proof; entered.resolve(); await release.promise; } }); } });
  }); void running.then(() => { settled = true; }, () => { settled = true; });
  try { await entered.promise; lost = true; try { store.check(); } catch { /* independently revoke actual Store owner */ } expect(zero.signal.aborted).toBe(true); expect(settled).toBe(false); }
  finally { release.resolve(); }
  await expect(running).rejects.toBe(false);
});

it('removes only the known grace method under its own continuous zero and Store proofs and adopts exact no-write retries', async () => {
  const h = await fixture(), foreign = 'fathom-' + 'ef'.repeat(16) + '.method'; h.map.set(foreign, 'pin'); h.map.set('unrelated', 'keep');
  const remove = vi.spyOn(h.strings, 'removeItem'), statuses: string[] = []; let receiver: unknown;
  await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) {
    const storeListeners = getEventListeners(store.signal, 'abort').length, zeroListeners = getEventListeners(zero.signal, 'abort').length;
    const options = { store, zero, known(this: unknown, status: 'removed' | 'already-removed') { receiver = this; statuses.push(status); } };
    await expect(view.removeWrapping(options)).resolves.toBe('removed'); expect(receiver).toBe(options);
    expect(getEventListeners(store.signal, 'abort')).toHaveLength(storeListeners); expect(getEventListeners(zero.signal, 'abort')).toHaveLength(zeroListeners);
    zero.check(); store.check(); view.check();
    await expect(view.removeWrapping(options)).resolves.toBe('already-removed'); expect(receiver).toBe(options);
    zero.check(); store.check(); view.check();
  } }))).resolves.toBeUndefined();
  expect(statuses).toEqual(['removed', 'already-removed']); expect(remove).toHaveBeenCalledExactlyOnceWith(namespace + '.method');
  expect([...h.map]).toEqual([[stamp, 'removing-v1'], [foreign, 'pin'], ['unrelated', 'keep']]);
  expect(await receiptRows(h.factory)).toBe(0); expect(await receiptRows(h.factory, GRACE_STORE)).toBe(0);
});
it('removes wrapping under genuinely live proofs without consulting their shadowed signal properties', async () => {
  const h = await fixture(), getter = vi.fn(() => { throw false; }), known = vi.fn();
  await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) {
    for (const signal of [zero.signal, store.signal]) Object.defineProperty(signal, 'aborted', { configurable: true, get: getter });
    await view.removeWrapping({ store, zero, known }); zero.check(); store.check(); view.check();
  } }))).resolves.toBeUndefined();
  expect(getter).not.toHaveBeenCalled(); expect(known).toHaveBeenCalledExactlyOnceWith('removed'); expect(h.map.get(stamp)).toBe('removing-v1');
});
it('refuses wrapping cleanup before its own known erasure and makes no local deletion', async () => {
  const h = await fixture(), remove = vi.spyOn(h.strings, 'removeItem'), known = vi.fn();
  await expect(h.run(async view => view.removeWrapping({ store: {} as never, zero: {} as never, known }))).rejects.toMatchObject({ reason: 'keys-not-erased' });
  expect(remove).not.toHaveBeenCalled(); expect(known).not.toHaveBeenCalled(); expect(h.map.get(namespace + '.method')).toBe('grace');
});
for (const mode of ['forged-zero', 'copied-zero', 'copied-store'] as const) it('refuses wrapping cleanup with ' + mode + ' before local deletion', async () => {
  const h = await fixture(), remove = vi.spyOn(h.strings, 'removeItem'), known = vi.fn();
  await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) {
    await view.removeWrapping({ store: mode === 'copied-store' ? { ...store } : store,
      zero: mode === 'forged-zero' ? { signal: new AbortController().signal, check() {} } : mode === 'copied-zero' ? { ...zero } : zero, known });
  } }))).rejects.toMatchObject({ reason: 'corrupt' });
  expect(remove).not.toHaveBeenCalled(); expect(known).not.toHaveBeenCalled(); expect(h.map.get(namespace + '.method')).toBe('grace');
});
it('refuses a genuine independently minted same-profile zero proof for wrapping cleanup', async () => {
  const h = await fixture(), remove = vi.spyOn(h.strings, 'removeItem'), known = vi.fn();
  await expect(withErasedFixture(h, async (view, store) => {
    const db = await open(h.factory);
    try { await withNativeDeviceSetupZeroKeys({ db, profile, signal: new AbortController().signal, check() {}, async work(zero) { await view.removeWrapping({ store, zero, known }); } }); }
    finally { db.close(); }
  })).rejects.toMatchObject({ reason: 'corrupt' });
  expect(remove).not.toHaveBeenCalled(); expect(known).not.toHaveBeenCalled(); expect(h.map.get(namespace + '.method')).toBe('grace');
});
it('refuses its own expired zero proof before local wrapping deletion', async () => {
  const h = await fixture(), remove = vi.spyOn(h.strings, 'removeItem'), known = vi.fn(); let retired!: DeviceSetupNativeZeroKeyView;
  await expect(withErasedFixture(h, async (view, store) => {
    await view.withErasedKeys({ store, async work(zero) { retired = zero; } }); await view.removeWrapping({ store, zero: retired, known });
  })).rejects.toMatchObject({ reason: 'retired' });
  expect(remove).not.toHaveBeenCalled(); expect(known).not.toHaveBeenCalled();
});
for (const slot of ['pinSalt', 'bioCredential', 'unknown', 'method'] as const) it('holds newly changed wrapping ' + slot + ' before deletion', async () => {
  const h = await fixture(), remove = vi.spyOn(h.strings, 'removeItem'), known = vi.fn();
  await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) {
    h.map.set(namespace + '.' + slot, slot === 'method' ? 'pin' : 'opaque'); await view.removeWrapping({ store, zero, known });
  } }))).rejects.toMatchObject({ reason: 'unsupported-wrapping' });
  expect(remove).not.toHaveBeenCalled(); expect(known).not.toHaveBeenCalled(); expect(h.map.get(namespace + '.' + slot)).toBe(slot === 'method' ? 'pin' : 'opaque');
});
for (const failure of [false, 0, '', undefined]) it('credits observed wrapping deletion before a falsy provider failure: ' + String(failure), async () => {
  const h = await fixture(), known = vi.fn(), actual = h.strings.removeItem.bind(h.strings);
  vi.spyOn(h.strings, 'removeItem').mockImplementation(name => { actual(name); throw failure; });
  await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) { await view.removeWrapping({ store, zero, known }); } }))).rejects.toBe(failure);
  expect(known).toHaveBeenCalledExactlyOnceWith('removed'); expect(h.map.has(namespace + '.method')).toBe(false); expect(h.map.get(stamp)).toBe('removing-v1');
});
for (const failure of [false, 0, '', undefined]) it('preserves falsy wrapping known callback failure after positive effect: ' + String(failure), async () => {
  const h = await fixture(); let receiver: unknown, status: unknown;
  const options = { store: {} as import('../idb/device-setup-removal-store').DeviceSetupRemovalShellView, zero: {} as DeviceSetupNativeZeroKeyView,
    known(this: unknown, value: 'removed' | 'already-removed') { receiver = this; status = value; throw failure; } };
  await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) { options.store = store; options.zero = zero; await view.removeWrapping(options); } }))).rejects.toBe(failure);
  expect(receiver).toBe(options); expect(status).toBe('removed'); expect(h.map.has(namespace + '.method')).toBe(false); expect(h.map.get(stamp)).toBe('removing-v1');
});
it('does not credit a provider that refuses wrapping deletion', async () => {
  const h = await fixture(), known = vi.fn(); vi.spyOn(h.strings, 'removeItem').mockImplementation(() => {});
  await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) { await view.removeWrapping({ store, zero, known }); } }))).rejects.toMatchObject({ reason: 'unsupported-wrapping' });
  expect(known).not.toHaveBeenCalled(); expect(h.map.get(namespace + '.method')).toBe('grace'); expect(h.map.get(stamp)).toBe('removing-v1');
});
it('rechecks cancellation after the actual removeItem getter before dispatch', async () => {
  const h = await fixture(), known = vi.fn(), controller = new AbortController(), actual = h.strings.removeItem.bind(h.strings), remove = vi.fn(actual);
  const descriptor = Object.getOwnPropertyDescriptor(h.strings, 'removeItem')!;
  try { await expect(withNativeDeviceSetupRemovalImageKey({ factory: h.factory, profile, strings: h.strings, locks: h.locks, signal: controller.signal, check() {}, async work(view) {
    const { body, cipher } = await prepareRemoval(view); await view.persistReceipt({ known() {} }); await view.readBackReceipt(body); const shell = removalShell(body, cipher);
    await claimAbsentDeviceSetupStore({ factory: h.factory, shell, check: view.check, known() {} });
    await withDeviceSetupRemovalShell({ factory: h.factory, shell, check: view.check, async work(store) { await view.eraseKeys({ store, known() {} });
      await view.withErasedKeys({ store, async work(zero) {
        Object.defineProperty(h.strings, 'removeItem', { configurable: true, get() { controller.abort(false); return remove; } }); await view.removeWrapping({ store, zero, known });
      } });
    } });
  } })).rejects.toBe(false); } finally { Object.defineProperty(h.strings, 'removeItem', descriptor); }
  expect(remove).not.toHaveBeenCalled(); expect(known).not.toHaveBeenCalled(); expect(h.map.get(namespace + '.method')).toBe('grace');
});
it('credits actual wrapping removal before late root cancellation and keeps the permanent stamp', async () => {
  const h = await fixture(), known = vi.fn(), controller = new AbortController(), actual = h.strings.removeItem.bind(h.strings);
  vi.spyOn(h.strings, 'removeItem').mockImplementation(name => { actual(name); controller.abort(0); });
  await expect(withNativeDeviceSetupRemovalImageKey({ factory: h.factory, profile, strings: h.strings, locks: h.locks, signal: controller.signal, check() {}, async work(view) {
    const { body, cipher } = await prepareRemoval(view); await view.persistReceipt({ known() {} }); await view.readBackReceipt(body); const shell = removalShell(body, cipher);
    await claimAbsentDeviceSetupStore({ factory: h.factory, shell, check: view.check, known() {} });
    await withDeviceSetupRemovalShell({ factory: h.factory, shell, check: view.check, async work(store) { await view.eraseKeys({ store, known() {} });
      await view.withErasedKeys({ store, async work(zero) { await view.removeWrapping({ store, zero, known }); } });
    } });
  } })).rejects.toBe(0);
  expect(known).toHaveBeenCalledExactlyOnceWith('removed'); expect(h.map.has(namespace + '.method')).toBe(false); expect(h.map.get(stamp)).toBe('removing-v1');
});
it('retains the original independent Store failure when it occurs inside an effective wrapping deletion', async () => {
  const h = await fixture(), known = vi.fn(), actual = h.strings.removeItem.bind(h.strings); let lost = false, retainedStore!: import('../idb/device-setup-removal-store').DeviceSetupRemovalShellView;
  vi.spyOn(h.strings, 'removeItem').mockImplementation(name => { actual(name); lost = true; try { retainedStore.check(); } catch { /* the actual proof owns first falsy failure */ } });
  await expect(h.run(async view => {
    const { body, cipher } = await prepareRemoval(view); await view.persistReceipt({ known() {} }); await view.readBackReceipt(body); const shell = removalShell(body, cipher);
    await claimAbsentDeviceSetupStore({ factory: h.factory, shell, check: view.check, known() {} });
    await withDeviceSetupRemovalShell({ factory: h.factory, shell, check() { view.check(); if (lost) throw false; }, async work(store) { retainedStore = store; await view.eraseKeys({ store, known() {} });
      await view.withErasedKeys({ store, async work(zero) { await view.removeWrapping({ store, zero, known }); } });
    } });
  })).rejects.toBe(false);
  expect(known).toHaveBeenCalledExactlyOnceWith('removed'); expect(h.map.has(namespace + '.method')).toBe(false); expect(h.map.get(stamp)).toBe('removing-v1');
});
it('keeps all ownership checks valid during the synchronous known-method removal effect', async () => {
  const h = await fixture(), known = vi.fn(), actual = h.strings.removeItem.bind(h.strings); let check = () => {}, checked = false;
  vi.spyOn(h.strings, 'removeItem').mockImplementation(name => { actual(name); check(); checked = true; });
  await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) {
    check = () => { view.check(); store.check(); zero.check(); }; await view.removeWrapping({ store, zero, known });
  } }))).resolves.toBeUndefined();
  expect(checked).toBe(true); expect(known).toHaveBeenCalledExactlyOnceWith('removed'); expect(h.map.get(stamp)).toBe('removing-v1');
});
for (const failure of [false, 0, '', undefined]) it('credits observed method absence after a falsy removeItem getter failure: ' + String(failure), async () => {
  const h = await fixture(), known = vi.fn(), descriptor = Object.getOwnPropertyDescriptor(h.strings, 'removeItem')!, actual = h.strings.removeItem.bind(h.strings);
  try { await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) {
    Object.defineProperty(h.strings, 'removeItem', { configurable: true, get() { actual(namespace + '.method'); throw failure; } }); await view.removeWrapping({ store, zero, known });
  } }))).rejects.toBe(failure); } finally { Object.defineProperty(h.strings, 'removeItem', descriptor); }
  expect(known).toHaveBeenCalledExactlyOnceWith('removed'); expect(h.map.has(namespace + '.method')).toBe(false); expect(h.map.get(stamp)).toBe('removing-v1');
});
for (const failure of [false, 0, '', undefined]) it('never credits a falsy removeItem getter failure before any effect: ' + String(failure), async () => {
  const h = await fixture(), known = vi.fn(), descriptor = Object.getOwnPropertyDescriptor(h.strings, 'removeItem')!;
  try { await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) {
    Object.defineProperty(h.strings, 'removeItem', { configurable: true, get() { throw failure; } }); await view.removeWrapping({ store, zero, known });
  } }))).rejects.toBe(failure); } finally { Object.defineProperty(h.strings, 'removeItem', descriptor); }
  expect(known).not.toHaveBeenCalled(); expect(h.map.get(namespace + '.method')).toBe('grace'); expect(h.map.get(stamp)).toBe('removing-v1');
});
it('refuses reentrant wrapping removal from its provider getter before native dispatch', async () => {
  const h = await fixture(), known = vi.fn(), childKnown = vi.fn(), descriptor = Object.getOwnPropertyDescriptor(h.strings, 'removeItem')!, actual = vi.fn(h.strings.removeItem.bind(h.strings)); let child!: Promise<'removed' | 'already-removed'>;
  try { await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) {
    let entered = false;
    Object.defineProperty(h.strings, 'removeItem', { configurable: true, get() {
      if (!entered) { entered = true; child = view.removeWrapping({ store, zero, known: childKnown }); } return actual;
    } }); await view.removeWrapping({ store, zero, known });
  } }))).rejects.toMatchObject({ reason: 'retired' }); } finally { Object.defineProperty(h.strings, 'removeItem', descriptor); }
  await expect(child).rejects.toMatchObject({ reason: 'retired' }); expect(actual).not.toHaveBeenCalled(); expect(known).not.toHaveBeenCalled(); expect(childKnown).not.toHaveBeenCalled(); expect(h.map.get(namespace + '.method')).toBe('grace');
});
it('clears the method transition before a known callback starts an exact no-write retry', async () => {
  const h = await fixture(), remove = vi.spyOn(h.strings, 'removeItem'), retried = vi.fn(); let child!: Promise<'removed' | 'already-removed'>;
  await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) {
    await view.removeWrapping({ store, zero, known() { child = view.removeWrapping({ store, zero, known: retried }); } }); await expect(child).resolves.toBe('already-removed');
  } }))).resolves.toBeUndefined();
  expect(retried).toHaveBeenCalledExactlyOnceWith('already-removed'); expect(remove).toHaveBeenCalledExactlyOnceWith(namespace + '.method');
});
for (const change of ['unknown', 'stamp'] as const) it('keeps ' + change + ' guards strict during the synchronous method transition', async () => {
  const h = await fixture(), actual = h.strings.removeItem.bind(h.strings), known = vi.fn(); let check = () => {}, observed: unknown;
  vi.spyOn(h.strings, 'removeItem').mockImplementation(name => {
    actual(name); h.map.set(change === 'unknown' ? namespace + '.unknown' : stamp, change === 'unknown' ? 'keep' : 'foreign'); try { check(); } catch (error) { observed = error; }
  });
  await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) {
    check = view.check; await view.removeWrapping({ store, zero, known });
  } }))).rejects.toMatchObject({ reason: change === 'unknown' ? 'unsupported-wrapping' : 'retired' });
  expect(observed).toMatchObject({ reason: change === 'unknown' ? 'unsupported-wrapping' : 'retired' }); expect(known).toHaveBeenCalledExactlyOnceWith('removed'); expect(h.map.get(change === 'unknown' ? namespace + '.unknown' : stamp)).toBe(change === 'unknown' ? 'keep' : 'foreign');
});
it('preserves a reappearing method after adopted cleanup and makes no second deletion', async () => {
  const h = await fixture(), known = vi.fn(), remove = vi.spyOn(h.strings, 'removeItem');
  await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) {
    await view.removeWrapping({ store, zero, known }); h.map.set(namespace + '.method', 'grace'); await view.removeWrapping({ store, zero, known });
  } }))).rejects.toMatchObject({ reason: 'unsupported-wrapping' });
  expect(known).toHaveBeenCalledExactlyOnceWith('removed'); expect(remove).toHaveBeenCalledExactlyOnceWith(namespace + '.method'); expect(h.map.get(namespace + '.method')).toBe('grace'); expect(h.map.get(stamp)).toBe('removing-v1');
});
it('credits known wrapping deletion before holding a newly introduced unknown string slot', async () => {
  const h = await fixture(), known = vi.fn(), actual = h.strings.removeItem.bind(h.strings);
  vi.spyOn(h.strings, 'removeItem').mockImplementation(name => { actual(name); h.map.set(namespace + '.unknown', 'keep'); });
  await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) { await view.removeWrapping({ store, zero, known }); } }))).rejects.toMatchObject({ reason: 'unsupported-wrapping' });
  expect(known).toHaveBeenCalledExactlyOnceWith('removed'); expect(h.map.get(namespace + '.unknown')).toBe('keep'); expect(h.map.get(stamp)).toBe('removing-v1');
});
it('retains both key writers through the complete cleanup callback after wrapping removal', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(); let settled = false;
  const running = withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) {
    await view.removeWrapping({ store, zero, known() {} }); entered.resolve(); await release.promise; zero.check(); store.check(); view.check();
  } })); void running.then(() => { settled = true; }, () => { settled = true; });
  try { await entered.promise; expect(h.map.has(namespace + '.method')).toBe(false); expect(settled).toBe(false);
    expect(await h.locks.tryHold('fathom-keystore-' + profile)).toBeNull(); expect(await h.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull();
  } finally { release.resolve(); }
  await expect(running).resolves.toBeUndefined();
  for (const name of ['fathom-keystore-', 'fathom-keystore-io-']) { const hold = await h.locks.tryHold(name + profile); expect(hold).not.toBeNull(); hold!.release(); }
});

async function registryFixture(h: Awaited<ReturnType<typeof fixture>>) {
  const db = await openDeviceDb({ factory: h.factory, keyRange: IDBKeyRange });
  try {
    await db.append([{ kind: 'event', id: 'shared', wire: '{}', tier: 't', by: 'other' }]);
    const row = await db.reserveDeviceSetupProfile({ id: profile, person: '34'.repeat(32), device: '56'.repeat(32), role: 'adult', name: 'Ada', colour: 'teal', lock: 'none', lockRequired: false, setup: null, createdAt: 7 }, '12'.repeat(16));
    await db.advance(profile, { hold: [1] }); await markDeviceSetupRemovalIntent({ factory: h.factory, expected: row, check() {}, marked() {} });
    return { db, expected: { ...row, deviceSetup: 'rm1:' + '12'.repeat(16) } as ProfileRow };
  } catch (error) { db.close(); throw error; }
}
it('retains the SAME native owner through original receipt, Store, zero, wrapping and final registry CAS', async () => {
  const h = await fixture(), registry = await registryFixture(h), known = vi.fn();
  try {
    await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) {
      await view.removeWrapping({ store, zero, known() {} });
      expect(await h.locks.tryHold('fathom-keystore-' + profile)).toBeNull(); expect(await h.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull();
      const options = { expected: registry.expected, store, zero, known }; await view.retireRegistry(options); expect(known.mock.contexts[0]).toBe(options);
      view.check(); store.check(); zero.check(); expect(await registry.db.profile(profile)).toBeNull(); expect(await registry.db.held(profile)).toEqual([]); expect(await registry.db.head()).toBe(1);
    } }))).resolves.toBeUndefined();
    expect(known).toHaveBeenCalledExactlyOnceWith(); expect(await receiptRows(h.factory)).toBe(0); expect(await receiptRows(h.factory, GRACE_STORE)).toBe(0); expect([...h.map]).toEqual([[stamp, 'removing-v1']]);
    for (const name of ['fathom-keystore-', 'fathom-keystore-io-']) { const hold = await h.locks.tryHold(name + profile); expect(hold).not.toBeNull(); hold!.release(); }
  } finally { registry.db.close(); }
});
it('refuses final registry retirement before its own observed wrapping cleanup without native dispatch', async () => {
  const h = await fixture(), registry = await registryFixture(h), opened = vi.spyOn(h.factory, 'open'), known = vi.fn(); let before = -1;
  try {
    await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) { before = opened.mock.calls.length; await view.retireRegistry({ expected: registry.expected, store, zero, known }); } }))).rejects.toMatchObject({ reason: 'wrapping-required' });
    expect(opened.mock.calls).toHaveLength(before); expect(known).not.toHaveBeenCalled(); expect(await registry.db.profile(profile)).toEqual(registry.expected); expect(h.map.get(namespace + '.method')).toBe('grace');
  } finally { registry.db.close(); }
});
it('refuses a copied own zero proof at the final registry bridge before I/O', async () => {
  const h = await fixture(), registry = await registryFixture(h), opened = vi.spyOn(h.factory, 'open'), known = vi.fn(); let before = -1;
  try {
    await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) { await view.removeWrapping({ store, zero, known() {} }); before = opened.mock.calls.length; await view.retireRegistry({ expected: registry.expected, store, zero: { ...zero }, known }); } }))).rejects.toMatchObject({ reason: 'corrupt' });
    expect(opened.mock.calls).toHaveLength(before); expect(known).not.toHaveBeenCalled(); expect(await registry.db.profile(profile)).toEqual(registry.expected);
  } finally { registry.db.close(); }
});
it('refuses a genuine independently minted same-profile zero proof at the final registry bridge before I/O', async () => {
  const h = await fixture(), registry = await registryFixture(h), opened = vi.spyOn(h.factory, 'open'), known = vi.fn(); let before = -1;
  try {
    await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) {
      await view.removeWrapping({ store, zero, known() {} }); const db = await openKeysDb(h.factory);
      try { await withNativeDeviceSetupZeroKeys({ db, profile, signal: store.signal, check: store.check, async work(other) {
        before = opened.mock.calls.length; await view.retireRegistry({ expected: registry.expected, store, zero: other, known });
      } }); } finally { db.close(); }
    } }))).rejects.toMatchObject({ reason: 'corrupt' });
    expect(opened.mock.calls).toHaveLength(before); expect(known).not.toHaveBeenCalled(); expect(await registry.db.profile(profile)).toEqual(registry.expected);
  } finally { registry.db.close(); }
});
for (const failure of [false, 0, '', undefined]) it('preserves first falsy final registry known callback after SAME-owner erasure and wrapping: ' + String(failure), async () => {
  const h = await fixture(), registry = await registryFixture(h); let receiver: unknown, count = -1, options!: Parameters<DeviceSetupNativeRemovalImageKeyView['retireRegistry']>[0];
  try {
    await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) {
      await view.removeWrapping({ store, zero, known() {} }); options = { expected: registry.expected, store, zero, known(this: unknown, ...args: unknown[]) { receiver = this; count = args.length; throw failure; } }; await view.retireRegistry(options);
    } }))).rejects.toBe(failure);
    expect(receiver).toBe(options); expect(count).toBe(0); expect(await registry.db.profile(profile)).toBeNull(); expect(h.map.get(stamp)).toBe('removing-v1');
  } finally { registry.db.close(); }
});
for (const operation of ['registry', 'wrapping', 'new-zero'] as const) it('keeps checking but refuses another ' + operation + ' operation after known registry retirement', async () => {
  const h = await fixture(), registry = await registryFixture(h), known = vi.fn(), opened = vi.spyOn(h.factory, 'open'); let before = -1;
  try {
    await expect(withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) {
      await view.removeWrapping({ store, zero, known() {} }); await view.retireRegistry({ expected: registry.expected, store, zero, known }); view.check(); store.check(); zero.check(); before = opened.mock.calls.length;
      if (operation === 'registry') await view.retireRegistry({ expected: registry.expected, store, zero, known });
      else if (operation === 'wrapping') await view.removeWrapping({ store, zero, known() {} });
      else await view.withErasedKeys({ store, async work() {} });
    } }))).rejects.toMatchObject({ reason: 'registry-retired' });
    expect(opened.mock.calls).toHaveLength(before); expect(known).toHaveBeenCalledExactlyOnceWith(); expect(await registry.db.profile(profile)).toBeNull();
  } finally { registry.db.close(); }
});
for (const mode of ['cancelled', 'abandoned'] as const) it('drains a delayed actual registry terminal before releasing SAME-owner writers when ' + mode, async () => {
  const h = await fixture(), registry = await registryFixture(h), entered = deferred(), release = deferred(), actual = IDBDatabase.prototype.transaction, known = vi.fn(); let cancelled = false, settled = false, retained!: DeviceSetupNativeRemovalImageKeyView;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
    const tx = actual.apply(this, args);
    if (this.name === DEVICE_DB_NAME && args[1] === 'readwrite') Object.defineProperty(tx, 'oncomplete', { configurable: true, set(handler: IDBTransaction['oncomplete']) {
      tx.addEventListener('complete', event => { entered.resolve(); void release.promise.then(() => handler?.call(tx, event)); });
    } });
    return tx;
  });
  const running = withErasedFixture(h, async (view, store) => view.withErasedKeys({ store, async work(zero) {
    retained = view; await view.removeWrapping({ store, zero, known() {} }); const pending = view.retireRegistry({ expected: registry.expected, store, zero, known });
    if (mode === 'cancelled') await pending; else { void pending; await entered.promise; }
  } }), () => { if (cancelled) throw false; }); void running.then(() => { settled = true; }, () => { settled = true; });
  try {
    await entered.promise; if (mode === 'cancelled') { cancelled = true; try { retained.check(); } catch { /* genuine retained owner revocation */ } }
    // A later actual metadata read proves native commit and provides a task barrier;
    // the captured terminal handler and owned operation still have to drain.
    expect(await registry.db.profile(profile)).toBeNull(); expect(settled).toBe(false); expect(known).not.toHaveBeenCalled();
    expect(await h.locks.tryHold('fathom-keystore-' + profile)).toBeNull(); expect(await h.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull();
  } finally { release.resolve(); }
  try {
    if (mode === 'cancelled') await expect(running).rejects.toBe(false); else await expect(running).rejects.toMatchObject({ reason: 'retired' });
    expect(known).toHaveBeenCalledExactlyOnceWith();
    for (const name of ['fathom-keystore-', 'fathom-keystore-io-']) { const hold = await h.locks.tryHold(name + profile); expect(hold).not.toBeNull(); hold!.release(); }
  } finally { registry.db.close(); }
});
