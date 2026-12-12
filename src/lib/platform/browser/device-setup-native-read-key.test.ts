import { IDBFactory, IDBObjectStore, IDBDatabase } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { toBase64, utf8 } from '../../core/bytes';
import { inProcessLocks, type KeyStore } from '../../core/ports';
import { withNativeDeviceSetupReadKey } from './device-setup-native-read-key';
import { profileKeyStore } from './keystore';
import { idbGraceSlots, KEYS_DB, VALUES_STORE, GRACE_STORE } from './keystore-storage';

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
  const run = <T>(work: (view: { keys: KeyStore; check(): void }) => Promise<T>, check = () => {}) => withNativeDeviceSetupReadKey({ factory, profile, strings, locks, check, work });
  return { factory, locks, map, strings, run, handle, value, key };
}
for (const marker of ['v1', 'removing-v1']) it('reads actual native grace with a private decrypt-only key at ' + marker, async () => {
  const h = await fixture(marker), imported = vi.spyOn(crypto.subtle, 'importKey'), put = vi.spyOn(IDBObjectStore.prototype, 'put'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete'); let borrowed!: Uint8Array;
  const value = await h.run(async scope => { borrowed = (await scope.keys.get('device'))!; expect(borrowed).toEqual(new Uint8Array([4, 5, 6])); expect(await scope.keys.get('missing')).toBeNull(); scope.check(); return 42; });
  expect(value).toBe(42); expect(borrowed).toEqual(new Uint8Array(3)); expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
  expect(imported).toHaveBeenCalledExactlyOnceWith('raw', expect.any(Uint8Array), { name: 'AES-GCM' }, false, ['decrypt']); expect(h.map.get(stamp)).toBe(marker);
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
    const output = await actual(...args); if ((args[1] as CryptoKey).usages.length === 1) { late = output; entered.resolve(); await release.promise; } return output;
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
  await expect(withNativeDeviceSetupReadKey({ factory, profile, strings, locks, check() { if (cancelled) throw false; }, async work() { throw new Error('must not enter'); } })).rejects.toBe(false);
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
for (const value of [null, {}, { wrapped: 'A'.repeat(124) }, { wrapped: 'A'.repeat(124), handle: null }, { wrapped: 'A'.repeat(124), handle: null, extra: 1 }]) it('holds corrupt native grace without touching stored values', async () => {
  const h = await fixture(); await write(h.factory, GRACE_STORE, namespace, value); const get = vi.spyOn(IDBObjectStore.prototype, 'get'), put = vi.spyOn(IDBObjectStore.prototype, 'put');
  await expect(h.run(async scope => scope.keys.get('device'))).rejects.toBeDefined();
  expect(get.mock.contexts.filter(value => (value as IDBObjectStore).name === VALUES_STORE)).toHaveLength(0); expect(put).not.toHaveBeenCalled();
});
it('rejects another profile cipher moved to an owned name', async () => {
  const h = await fixture(); await write(h.factory, VALUES_STORE, profile + '/other', h.value);
  await expect(h.run(async scope => scope.keys.get('other'))).rejects.toBeDefined();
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
it('latches malformed native values before a completion-queued second read can dispatch', async () => {
  const h = await fixture(); await write(h.factory, VALUES_STORE, profile + '/bad', 'malformed');
  const count = vi.spyOn(IDBObjectStore.prototype, 'count');
  const actual = IDBObjectStore.prototype.get; let keys!: KeyStore, queued!: Promise<Uint8Array | null>, first: unknown;
  const get = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, name) {
    if (this.name === VALUES_STORE && name === profile + '/bad') {
      const complete = this.transaction.oncomplete!;
      this.transaction.oncomplete = function (event) { complete.call(this, event); queueMicrotask(() => { queued = keys.get('device'); void queued.catch(() => {}); }); };
    }
    return actual.call(this, name);
  });
  await expect(h.run(async scope => { keys = scope.keys; try { await keys.get('bad'); } catch (error) { first = error; } await expect(queued).rejects.toBe(first); })).rejects.toMatchObject({ reason: 'corrupt' });
  expect(count.mock.calls.filter(([name]) => name === profile + '/device')).toHaveLength(0);
  expect(get.mock.calls.filter(([name]) => name === profile + '/device')).toHaveLength(0);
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
  await expect(h.run(async scope => scope.keys.get('device'))).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(decrypt).toHaveBeenCalledTimes(1);
});
it('charges cumulative native ciphertext before decrypting the next valid value', async () => {
  const h = await fixture(), plain = new Uint8Array(4 * 1024 * 1024 - 27).fill(9);
  try { for (const name of ['first', 'second']) {
    const iv = new Uint8Array(12).fill(name === 'first' ? 3 : 4), actual = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8('fathom-keystore-v1|' + profile + '|' + name) as BufferSource }, h.key, plain));
    const cipher = new Uint8Array(actual.length + 12); cipher.set(iv); cipher.set(actual, 12); await write(h.factory, VALUES_STORE, profile + '/' + name, cipher);
  } } finally { plain.fill(0); }
  const decrypt = vi.spyOn(crypto.subtle, 'decrypt'); let borrowed!: Uint8Array;
  await expect(h.run(async scope => { borrowed = (await scope.keys.get('first'))!; expect(borrowed[0]).toBe(9); await scope.keys.get('second'); })).rejects.toMatchObject({ reason: 'scope-too-large' });
  expect(decrypt).toHaveBeenCalledTimes(2); expect(borrowed[0]).toBe(0); expect(borrowed[borrowed.length - 1]).toBe(0);
});
it('rejects a ciphertext view with hidden backing bytes before value decryption', async () => {
  const h = await fixture(), backing = new Uint8Array(h.value.length + 1); backing.set(h.value); await write(h.factory, VALUES_STORE, profile + '/device', backing.subarray(0, h.value.length));
  const decrypt = vi.spyOn(crypto.subtle, 'decrypt'); await expect(h.run(async scope => scope.keys.get('device'))).rejects.toMatchObject({ reason: 'corrupt' }); expect(decrypt).toHaveBeenCalledTimes(1);
});
