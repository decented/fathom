import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import type { KeyStore } from '../../core/ports';
import { inProcessLocks } from '../../core/ports';
import { profileKeyStore } from './keystore';
import { GRACE_STORE, idbGraceSlots, KEYS_DB, VALUES_STORE } from './keystore-storage';
import { withNativeDeviceSetupSourceKey, type DeviceSetupSourceKeyView } from './device-setup-source-key';

const cleanup: (() => void | Promise<void>)[] = [], unblock: (() => void)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const release of unblock.splice(0)) release(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
const profile = 'a1'.repeat(16), namespace = 'fathom-' + profile;
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), error => ({ error }));
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function open(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => { const request = factory.open(KEYS_DB); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
}
async function native<T>(factory: IDBFactory, store: string, run: (rows: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open(factory);
  try { return await new Promise<T>((resolve, reject) => { const tx = db.transaction(store, 'readwrite'), request = run(tx.objectStore(store)); tx.oncomplete = () => resolve(request.result); tx.onabort = () => reject(tx.error); }); }
  finally { db.close(); }
}
async function fixture() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  const factory = new IDBFactory(), locks = inProcessLocks(), map = new Map<string, string>();
  const strings = { get length() { return map.size; }, key(index: number) { return [...map.keys()][index] ?? null; }, getItem(name: string) { return map.get(name) ?? null; },
    setItem(name: string, value: string) { map.set(name, value); }, removeItem(name: string) { map.delete(name); } };
  const ordinary = profileKeyStore({ idb: factory, locks, strings, grace: idbGraceSlots(factory), profileId: profile, rp: { rpId: 'fathom.test', rpName: 'Fathom' } });
  cleanup.push(() => ordinary.lock());
  if (!(await ordinary.unlockGrace())) throw Error('fixture grace');
  await ordinary.put('meta', new Uint8Array(32).fill(7)); await ordinary.put('root:source', new Uint8Array(32).fill(8)); ordinary.lock();
  const run = <T>(work: (view: DeviceSetupSourceKeyView) => Promise<T>, check = () => {}, signal?: AbortSignal) =>
    withNativeDeviceSetupSourceKey({ factory, locks, strings, profile, check, work, signal });
  return { factory, locks, map, strings, ordinary, run };
}

it('native source key reads actual ordinary grace without a target stamp or writes, using a decrypt-only key and wiped borrowed bytes', async () => {
  const h = await fixture(), before = [...h.map], put = vi.spyOn(IDBObjectStore.prototype, 'put'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete'), encrypt = vi.spyOn(crypto.subtle, 'encrypt'), imported = vi.spyOn(crypto.subtle, 'importKey');
  let borrowed!: Uint8Array, retained!: KeyStore, receiver: unknown, frozen = false, fields: PropertyKey[] = [], during!: Uint8Array, absent: unknown;
  const result = await outcome(h.run(async function (this: void, view) {
    receiver = this; frozen = Object.isFrozen(view) && Object.isFrozen(view.keys); fields = Reflect.ownKeys(view); retained = view.keys;
    borrowed = (await view.keys.get('meta'))!; during = borrowed.slice();
    absent = await view.keys.get('absent'); view.check(); return view.rawIdentitySha256;
  }));
  expect('value' in result).toBe(true); if (!('value' in result)) return; const value = result.value; expect(absent).toBeNull();
  expect(receiver).toBeUndefined(); expect(frozen).toBe(true); expect(fields).toEqual(['keys', 'rawIdentitySha256', 'check']); expect(during).toEqual(new Uint8Array(32).fill(7)); expect(borrowed).toEqual(new Uint8Array(32));
  expect(value).toMatch(/^[0-9a-f]{64}$/); expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(encrypt).not.toHaveBeenCalled(); expect([...h.map]).toEqual(before);
  expect(imported).toHaveBeenCalledExactlyOnceWith('raw', expect.any(Uint8Array), { name: 'AES-GCM' }, false, ['decrypt']);
  expect(await outcome(retained.get('meta'))).toMatchObject({ error: { reason: 'retired' } });
});

it('native source key admits an existing completed-target incarnation without creating or changing its stamp', async () => {
  const h = await fixture(); h.map.set(namespace + '.deviceSetupIncarnation', 'v1'); const before = [...h.map];
  const observed = await h.run(async view => (await view.keys.get('root:source'))!.slice());
  expect(observed).toEqual(new Uint8Array(32).fill(8)); expect([...h.map]).toEqual(before);
});

it.each(['pin', 'passphrase', 'removing', 'unknown'])('native source key holds %s wrapping untouched before native opening', async mode => {
  const h = await fixture();
  if (mode === 'pin') h.map.set(namespace + '.method', 'pin');
  if (mode === 'passphrase') h.map.set(namespace + '.pin.encryptedKey', 'opaque');
  if (mode === 'removing') h.map.set(namespace + '.deviceSetupIncarnation', 'removing-v1');
  if (mode === 'unknown') h.map.set(namespace + '.future', 'opaque');
  const before = [...h.map], opened = vi.spyOn(h.factory, 'open'), work = vi.fn(async () => {});
  expect(await outcome(h.run(work))).toMatchObject({ error: { reason: 'unsupported-wrapping' } });
  expect(work).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled(); expect([...h.map]).toEqual(before);
});

it.each(['put', 'delete'] as const)('native source key poisons caught readonly %s before another protected read', async method => {
  const h = await fixture(); let error: unknown, after: unknown, reads = -1, laterReads = -1;
  const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
  const result = await outcome(h.run(async view => {
    try { if (method === 'put') await view.keys.put('meta', new Uint8Array(32)); else await view.keys.delete('meta'); } catch (caught) { error = caught; }
    reads = decrypt.mock.calls.length; after = await outcome(view.keys.get('meta')); laterReads = decrypt.mock.calls.length;
  }));
  expect(error).toMatchObject({ reason: 'readonly' }); expect(result).toEqual({ error }); expect(after).toEqual({ error }); expect(laterReads).toBe(reads);
});

it.each(['', '\ud800', 'x'.repeat(1025)])('native source key latches an invalid name before dispatching a protected read', async name => {
  const h = await fixture(); let error: unknown, later: unknown, reads = -1, after = -1; const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
  const result = await outcome(h.run(async view => {
    try { await view.keys.get(name); } catch (caught) { error = caught; }
    reads = decrypt.mock.calls.length; later = await outcome(view.keys.get('meta')); after = decrypt.mock.calls.length;
  }));
  expect(error).toMatchObject({ reason: 'corrupt' }); expect(result).toEqual({ error }); expect(later).toEqual({ error }); expect(after).toBe(reads);
});

it('native source key owns and wipes a decrypt that returns after genuine cancellation before releasing either writer', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(), abort = new AbortController(); unblock.push(release.resolve);
  const actual = crypto.subtle.decrypt.bind(crypto.subtle); let late!: ArrayBuffer, settled = false;
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => {
    const output = await actual(...args); if ((args[0] as AesGcmParams).additionalData !== undefined) { late = output; entered.resolve(); await release.promise; } return output;
  });
  const running = outcome(h.run(async view => { await view.keys.get('meta'); }, () => {}, abort.signal)); void running.then(() => { settled = true; });
  await entered.promise; abort.abort(false);
  try { await tick(); expect(settled).toBe(false); for (const prefix of ['fathom-keystore-', 'fathom-keystore-io-']) expect(await h.locks.tryHold(prefix + profile)).toBeNull(); }
  finally { release.resolve(); }
  expect(await running).toEqual({ error: false }); expect(new Uint8Array(late)).toEqual(new Uint8Array(32));
  for (const prefix of ['fathom-keystore-', 'fathom-keystore-io-']) { const lease = await h.locks.tryHold(prefix + profile); expect(lease).not.toBeNull(); await lease!.release(); }
});

it('native source key drains an abandoned actual decrypt before wiping its late bytes and completing physical cleanup', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(); unblock.push(release.resolve);
  const actual = crypto.subtle.decrypt.bind(crypto.subtle); let late!: ArrayBuffer, done = false;
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => { const result = await actual(...args); if ((args[0] as AesGcmParams).additionalData !== undefined) { late = result; entered.resolve(); await release.promise; } return result; });
  const running = outcome(h.run(async view => { void view.keys.get('meta'); await entered.promise; })); void running.then(() => { done = true; });
  await entered.promise;
  try { await tick(); expect(done).toBe(false); expect(await h.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull(); }
  finally { release.resolve(); }
  expect(await running).toMatchObject({ error: { reason: 'retired' } }); expect(new Uint8Array(late)).toEqual(new Uint8Array(32));
});

it.each([false, null, 0, undefined])('native source key preserves first falsy callback failure %s through native close failure', async cause => {
  const h = await fixture(), close = IDBDatabase.prototype.close;
  vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) { close.call(this); throw 'later-close'; });
  expect(await outcome(h.run(async () => { throw cause; }))).toEqual({ error: cause });
});

it('native source key closing parity rejects changed actual ciphertext even when no key value was read', async () => {
  const h = await fixture();
  const result = await outcome(h.run(async () => {
    await native(h.factory, VALUES_STORE, rows => rows.put(new Uint8Array(60).fill(5), profile + '/meta'));
  }));
  expect(result).toMatchObject({ error: { reason: 'changed-image' } });
});

it('native source key closing parity reopens actual grace rather than trusting its earlier wrapping string', async () => {
  const h = await fixture();
  const result = await outcome(h.run(async () => {
    const original = await native(h.factory, GRACE_STORE, rows => rows.get(namespace)) as { handle: CryptoKey; wrapped: string };
    const handle = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await native(h.factory, GRACE_STORE, rows => rows.put({ ...original, handle }, namespace));
  }));
  expect('error' in result).toBe(true);
});

it('native source key rejects changed wrapping and stamp after its callback without repairing native state', async () => {
  const h = await fixture();
  expect(await outcome(h.run(async () => { h.map.set(namespace + '.deviceSetupIncarnation', 'v1'); }))).toMatchObject({ error: { reason: 'changed-image' } });
  expect(h.map.get(namespace + '.deviceSetupIncarnation')).toBe('v1');
});

it('native source key ignores synthetic abort and caller signal shadow methods', async () => {
  const h = await fixture(), abort = new AbortController(), getter = vi.fn(() => { throw false; });
  Object.defineProperties(abort.signal, { aborted: { get: getter }, addEventListener: { get: getter }, removeEventListener: { get: getter } });
  expect(await outcome(h.run(async view => { abort.signal.dispatchEvent(new Event('abort')); return (await view.keys.get('meta'))!.length; }, () => {}, abort.signal))).toEqual({ value: 32 });
  expect(getter).not.toHaveBeenCalled();
});

it('native source key rechecks genuine cancellation after actual native writer release', async () => {
  const h = await fixture(), abort = new AbortController(), locked = h.locks.withLock.bind(h.locks);
  h.locks.withLock = async (name, run) => { const result = await locked(name, run); if (name === 'fathom-keystore-' + profile) abort.abort(0); return result; };
  expect(await outcome(h.run(async () => 42, () => {}, abort.signal))).toEqual({ error: 0 });
});

it('native source key retains first falsy callback failure through a later actual writer release failure', async () => {
  const h = await fixture(), locked = h.locks.withLock.bind(h.locks);
  h.locks.withLock = async (name, run) => { try { return await locked(name, run); } finally { if (name === 'fathom-keystore-io-' + profile) throw 'later-release'; } };
  expect(await outcome(h.run(async () => { throw false; }))).toEqual({ error: false });
});

it('native source key aborts an absent key database rather than creating it', async () => {
  const h = await fixture(), factory = new IDBFactory(), work = vi.fn(async () => {});
  expect(await outcome(withNativeDeviceSetupSourceKey({ ...h, factory, profile, check() {}, work }))).toMatchObject({ error: { reason: 'absent' } });
  expect(work).not.toHaveBeenCalled(); expect(await factory.databases()).toEqual([]);
});

it('native source key rejects present undefined native ciphertext instead of treating it as absence', async () => {
  const h = await fixture(); await native(h.factory, VALUES_STORE, rows => rows.put(undefined, profile + '/meta'));
  const work = vi.fn(async () => {}); expect(await outcome(h.run(work))).toMatchObject({ error: { reason: 'corrupt' } }); expect(work).not.toHaveBeenCalled();
});

it.each(['count', 'bytes'])('native source key bounds the complete actual namespace by %s before callback or decrypt', async bound => {
  const h = await fixture(), db = await open(h.factory);
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(VALUES_STORE, 'readwrite'), values = tx.objectStore(VALUES_STORE);
      tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
      if (bound === 'count') for (let index = 0; index < 8193; index++) values.put(new Uint8Array(28), profile + '/extra:' + index);
      else values.put(new Uint8Array(9 * 1024 * 1024), profile + '/oversized');
    });
  } finally { db.close(); }
  const work = vi.fn(async () => {}), decrypt = vi.spyOn(crypto.subtle, 'decrypt'), abort = new AbortController();
  const cursor = IDBObjectStore.prototype.openCursor; let unboundedCursor = false;
  vi.spyOn(IDBObjectStore.prototype, 'openCursor').mockImplementation(function (this: IDBObjectStore, ...args) {
    // Observe a real forbidden dispatch, then genuinely cancel before a faulty
    // unbounded cursor can consume the test deadline. No count/image is faked.
    if (bound === 'count' && this.name === VALUES_STORE) { unboundedCursor = true; abort.abort('observed-over-budget-source-cursor'); }
    return cursor.apply(this, args);
  });
  const result = await outcome(h.run(work, () => {}, abort.signal));
  expect(unboundedCursor).toBe(false); expect(result).toMatchObject({ error: { reason: 'scope-too-large' } }); expect(work).not.toHaveBeenCalled(); expect(decrypt).not.toHaveBeenCalled();
});

it.each(['version', 'index'])('native source key holds an unsupported existing native %s without writes', async change => {
  const h = await fixture(), factory = new IDBFactory();
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(KEYS_DB, change === 'version' ? 2 : 1);
    request.onupgradeneeded = () => { const values = request.result.createObjectStore(VALUES_STORE); request.result.createObjectStore(GRACE_STORE); if (change === 'index') values.createIndex('unexpected', 'future'); };
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  }); db.close();
  const work = vi.fn(async () => {}), put = vi.spyOn(IDBObjectStore.prototype, 'put');
  expect(await outcome(withNativeDeviceSetupSourceKey({ ...h, factory, profile, check() {}, work }))).toMatchObject({ error: { reason: 'unsupported-schema' } });
  expect(work).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled();
});

it('native source key distinguishes an actual present undefined grace cell from absence', async () => {
  const h = await fixture(); await native(h.factory, GRACE_STORE, rows => rows.put(undefined, namespace)); const work = vi.fn(async () => {});
  expect(await outcome(h.run(work))).toMatchObject({ error: { reason: 'corrupt' } }); expect(work).not.toHaveBeenCalled();
});

it('native source key authenticates the actual selected profile and value name as AAD', async () => {
  const h = await fixture(), cipher = await native(h.factory, VALUES_STORE, rows => rows.get(profile + '/meta'));
  await native(h.factory, VALUES_STORE, rows => rows.put(cipher, profile + '/root:source'));
  const result = await outcome(h.run(async view => { await view.keys.get('root:source'); })); expect('error' in result).toBe(true);
});

it('native source key reads its owned original ciphertext image and rejects a changed native image at closing', async () => {
  const h = await fixture(); const observations: Uint8Array[] = [];
  const result = await outcome(h.run(async view => {
    observations.push((await view.keys.get('meta'))!.slice());
    await native(h.factory, VALUES_STORE, rows => rows.put(new Uint8Array(60).fill(5), profile + '/meta'));
    observations.push((await view.keys.get('meta'))!.slice());
  }));
  expect(observations).toEqual([new Uint8Array(32).fill(7), new Uint8Array(32).fill(7)]);
  expect(result).toMatchObject({ error: { reason: 'changed-image' } });
});

it('native source key retires an actual native handle after its version-change event without returning callback data', async () => {
  const h = await fixture(), opened = h.factory.open.bind(h.factory); let owned!: IDBDatabase;
  vi.spyOn(h.factory, 'open').mockImplementation((...args) => {
    const request = opened(...args); request.addEventListener('success', () => { owned = request.result; }); return request;
  });
  expect(await outcome(h.run(async () => { owned.onversionchange!.call(owned, new Event('versionchange') as IDBVersionChangeEvent); return 42; }))).toMatchObject({ error: { reason: 'retired' } });
});

it('native source key owns a late actual grace unwrap after cancellation and wipes its complete plaintext before handoff', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(), abort = new AbortController(); unblock.push(release.resolve);
  const actual = crypto.subtle.decrypt.bind(crypto.subtle); let late!: ArrayBuffer, done = false;
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => { const result = await actual(...args); late = result; entered.resolve(); await release.promise; return result; });
  const work = vi.fn(async () => {}), running = outcome(h.run(work, () => {}, abort.signal)); void running.then(() => { done = true; });
  await entered.promise; abort.abort(null);
  try { await tick(); expect(done).toBe(false); expect(await h.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull(); }
  finally { release.resolve(); }
  expect(await running).toEqual({ error: null }); expect(new Uint8Array(late)).toEqual(new Uint8Array(64)); expect(work).not.toHaveBeenCalled();
});

it('native source key charges every absent protected read occurrence to its original read limit', async () => {
  const h = await fixture();
  expect(await outcome(h.run(async view => { for (let index = 0; index < 8193; index++) await view.keys.get('absent'); }))).toMatchObject({ error: { reason: 'scope-too-large' } });
});

it('native source key retains an actual native close failure as a cleanup hold before returning data', async () => {
  const h = await fixture(), close = IDBDatabase.prototype.close;
  vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) { close.call(this); throw 0; });
  expect(await outcome(h.run(async () => 42))).toEqual({ error: 0 });
});

it('native source key repeats wrapping admission after actual writer release before returning callback data', async () => {
  const h = await fixture(), locked = h.locks.withLock.bind(h.locks);
  h.locks.withLock = async (name, run) => { const result = await locked(name, run); if (name === 'fathom-keystore-' + profile) h.map.set(namespace + '.future', 'opaque'); return result; };
  expect(await outcome(h.run(async () => 42))).toMatchObject({ error: { reason: 'unsupported-wrapping' } });
  expect(h.map.get(namespace + '.future')).toBe('opaque');
});
