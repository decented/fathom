import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { getEventListeners } from 'node:events';
import { retireDeviceSetupRemovalProfile, retiredSettingKeys } from './device-setup-removal-retire';
import { DEVICE_DB_NAME, openDeviceDb } from './device-db';
import { markDeviceSetupRemovalIntent } from './device-setup-removal-intent';
import { openKeysDb } from './keystore-storage';
import { withNativeDeviceSetupZeroKeys } from './device-setup-native-zero-key-proof';
import { claimAbsentDeviceSetupStore, deviceSetupAbsentStoreCommitment, withDeviceSetupRemovalShell, type DeviceSetupAbsentRemovalShell } from '../idb/device-setup-removal-store';
import { exportSettingKeys, holesDoneKey, removedWithProfileKeys, timestampsKey } from '../../app/device-db';
const profile = '11'.repeat(16), reservation = '22'.repeat(16), person = '33'.repeat(32), device = '44'.repeat(32), foreign = 'aa'.repeat(16);
const stamp = 'fathom-' + profile + '.deviceSetupIncarnation';
const settingKeys = retiredSettingKeys;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); for (const close of cleanup.splice(0).reverse()) await close(); });
type Args = Parameters<typeof retireDeviceSetupRemovalProfile>[0];
async function open(factory: IDBFactory, name = DEVICE_DB_NAME): Promise<IDBDatabase> {
  return await new Promise((resolve, reject) => { const request = factory.open(name); request.onerror = () => reject(request.error); request.onsuccess = () => resolve(request.result); });
}
async function raw(factory: IDBFactory, store: string, work: (store: IDBObjectStore) => void): Promise<void> {
  const db = await open(factory); try { await new Promise<void>((resolve, reject) => { const tx = db.transaction(store, 'readwrite'); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); work(tx.objectStore(store)); }); } finally { db.close(); }
}
async function snapshot(factory: IDBFactory): Promise<Record<string, { keys: unknown[]; rows: unknown[] }>> {
  const db = await open(factory); try { return await new Promise((resolve, reject) => {
    const result: Record<string, { keys: unknown[]; rows: unknown[] }> = {}, tx = db.transaction([...db.objectStoreNames], 'readonly');
    for (const name of db.objectStoreNames) {
      result[name] = { keys: [], rows: [] }; const store = tx.objectStore(name), keys = store.getAllKeys(), rows = store.getAll();
      keys.onsuccess = () => { result[name]!.keys = keys.result; }; rows.onsuccess = () => { result[name]!.rows = rows.result; };
    }
    tx.oncomplete = () => resolve(result); tx.onabort = () => reject(tx.error);
  }); } finally { db.close(); }
}
async function fixture() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const factory = new IDBFactory(), db = await openDeviceDb({ factory, keyRange: IDBKeyRange }); cleanup.push(() => db.close());
  await db.append([{ kind: 'event', id: 'shared', wire: '{}', tier: 't', by: 'other' }]);
  const original = await db.reserveDeviceSetupProfile({ id: profile, person, device, role: 'adult', name: 'Ada', colour: 'teal', lock: 'none', lockRequired: false, setup: null, createdAt: 7 }, reservation);
  await db.advance(profile, { hold: [1] });
  for (const key of settingKeys) await db.putSetting(key(profile), 'own');
  await db.putSetting('inactivity-minutes', '20'); await db.putSetting('unknown:' + profile, 'preserve');
  await markDeviceSetupRemovalIntent({ factory, expected: original, check() {}, marked() {} });
  const expected = { ...original, deviceSetup: 'rm1:' + reservation }, map = new Map([[stamp, 'removing-v1']]);
  const strings = { get length() { return map.size; }, key(index: number) { return [...map.keys()][index] ?? null; }, getItem(name: string) { return map.get(name) ?? null; }, setItem(name: string, value: string) { map.set(name, value); }, removeItem(name: string) { map.delete(name); } };
  const shell: DeviceSetupAbsentRemovalShell = { purpose: 'fathom-device-setup-removal-absent', version: 1, nativeVersion: 0, profile, reservation, person, device, bootstrapSha256: '55'.repeat(32), keyManifestSha256: '66'.repeat(32), receiptSha256: '77'.repeat(32), imageSha256: deviceSetupAbsentStoreCommitment(device) };
  await claimAbsentDeviceSetupStore({ factory, shell, check() {}, known() {} });
  const keys = await openKeysDb(factory); cleanup.push(() => keys.close());
  const run = <T>(work: (args: Args) => Promise<T>, check = () => {}) => withDeviceSetupRemovalShell({ factory, shell, check, async work(store) {
    return withNativeDeviceSetupZeroKeys({ db: keys, profile, signal: store.signal, check: store.check, async work(zero) { return await work({ factory, expected, shell, strings, store, zero, check, known() {} }); } });
  } });
  return { factory, db, original, expected, shell, map, strings, keys, run };
}
it('erases every per-profile setting removeProfile deletes (so the timestamp queue and the retired-holes mark too) and the export settings', () => {
  const names = (keys: readonly ((id: string) => string)[]) => new Set(keys.map(key => key(profile)));
  const retired = names(retiredSettingKeys);
  for (const key of [...names(removedWithProfileKeys), ...names(exportSettingKeys)]) expect(retired, key).toContain(key);
  expect(retired).toContain(timestampsKey(profile)); expect(retired).toContain(holesDoneKey(profile));
  expect(retired.size).toBe(retiredSettingKeys.length);
});
it('retires only the exact marked target, its held cells and every known per-profile setting, preserving every shared and foreign row', async () => {
  const h = await fixture();
  await raw(h.factory, 'profiles', store => store.add({ ...h.original, id: foreign, person: 'bb'.repeat(32), device: 'cc'.repeat(32) }));
  await raw(h.factory, 'held', store => store.add({ profile: foreign, seq: 1 }));
  for (const key of settingKeys) await h.db.putSetting(key(foreign), 'foreign');
  await raw(h.factory, 'blobBytes', store => store.put(new Uint8Array([1, 2, 3]), 'shared'));
  const before = await snapshot(h.factory), known = vi.fn(); let options!: Args;
  await h.run(async args => { options = { ...args, known }; const storeListeners = getEventListeners(args.store.signal, 'abort').length, zeroListeners = getEventListeners(args.zero.signal, 'abort').length;
    await retireDeviceSetupRemovalProfile(options); args.store.check(); args.zero.check(); expect(getEventListeners(args.store.signal, 'abort')).toHaveLength(storeListeners); expect(getEventListeners(args.zero.signal, 'abort')).toHaveLength(zeroListeners);
  });
  expect(known).toHaveBeenCalledExactlyOnceWith(); expect(known.mock.contexts[0]).toBe(options); expect(h.map.get(stamp)).toBe('removing-v1');
  const after = await snapshot(h.factory);
  for (const name of ['exchange', 'meta', 'blobBytes']) expect(after[name]).toEqual(before[name]);
  expect(after.profiles!.rows).toEqual(before.profiles!.rows.filter(row => (row as { id: string }).id !== profile));
  expect(after.held!.rows).toEqual([{ profile: foreign, seq: 1 }]);
  for (const key of settingKeys) { expect(await h.db.setting(key(profile))).toBeNull(); expect(await h.db.setting(key(foreign))).toBe('foreign'); }
  expect(await h.db.setting('inactivity-minutes')).toBe('20'); expect(await h.db.setting('unknown:' + profile)).toBe('preserve');
});
for (const [field, value] of [['name', 'Changed'], ['colour', 'blue'], ['cursor', 3], ['published', 1], ['createdAt', 8], ['setup', { seq: 0 }], ['deviceSetup', reservation], ['familyId', 'aa'.repeat(16)], ['future', true]] as const) it('holds changed actual final-registry field ' + field + ' before any deletion', async () => {
  const h = await fixture(), known = vi.fn(); await raw(h.factory, 'profiles', store => store.put({ ...h.expected, [field]: value })); const before = await snapshot(h.factory);
  const remove = vi.spyOn(IDBObjectStore.prototype, 'delete'); await expect(h.run(args => retireDeviceSetupRemovalProfile({ ...args, known }))).rejects.toMatchObject({ reason: 'mismatch' });
  expect(remove).not.toHaveBeenCalled(); expect(known).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
for (const alias of ['person', 'device', 'prefix'] as const) it('holds a competing actual final-registry ' + alias + ' alias before deletion', async () => {
  const h = await fixture(), known = vi.fn(), other = { ...h.original, id: foreign, person: 'bb'.repeat(32), device: 'cc'.repeat(32) };
  if (alias === 'person') other.person = person; if (alias === 'device') other.device = device; if (alias === 'prefix') other.device = device.slice(0, 16) + 'dd'.repeat(24);
  await raw(h.factory, 'profiles', store => store.add(other)); const before = await snapshot(h.factory), remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
  await expect(h.run(args => retireDeviceSetupRemovalProfile({ ...args, known }))).rejects.toMatchObject({ reason: 'alias' }); expect(known).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
for (const slot of ['method', 'pinSalt', 'bioCredential', 'unknown'] as const) it('holds reappearing own wrapping ' + slot + ' before final registry I/O', async () => {
  const h = await fixture(), known = vi.fn(); h.map.set('fathom-' + profile + '.' + slot, slot === 'method' ? 'grace' : 'opaque'); const opened = vi.spyOn(h.factory, 'open'); let count = -1;
  await expect(h.run(args => { count = opened.mock.calls.length; return retireDeviceSetupRemovalProfile({ ...args, known }); })).rejects.toMatchObject({ reason: 'unsupported-wrapping' }); expect(opened.mock.calls).toHaveLength(count); expect(known).not.toHaveBeenCalled();
});
for (const proof of ['forged-store', 'copied-store', 'forged-zero', 'copied-zero'] as const) it('rejects ' + proof + ' before final registry I/O', async () => {
  const h = await fixture(), known = vi.fn(), opened = vi.spyOn(h.factory, 'open'); let before = -1;
  await expect(h.run(args => { before = opened.mock.calls.length; return retireDeviceSetupRemovalProfile({ ...args, known,
    store: proof === 'forged-store' ? { signal: new AbortController().signal, check() {} } : proof === 'copied-store' ? { ...args.store } : args.store,
    zero: proof === 'forged-zero' ? { signal: new AbortController().signal, check() {} } : proof === 'copied-zero' ? { ...args.zero } : args.zero });
  })).rejects.toMatchObject({ reason: 'invalid-context' }); expect(opened.mock.calls).toHaveLength(before); expect(known).not.toHaveBeenCalled();
});
for (const failure of [false, 0, '', undefined]) it('credits actual final registry completion before a falsy known callback: ' + String(failure), async () => {
  const h = await fixture(); let receiver: unknown, count = -1, options!: Args;
  await expect(h.run(args => { options = { ...args, known(this: unknown, ...received: unknown[]) { receiver = this; count = received.length; throw failure; } }; return retireDeviceSetupRemovalProfile(options); })).rejects.toBe(failure);
  expect(receiver).toBe(options); expect(count).toBe(0); expect(await h.db.profile(profile)).toBeNull(); expect(h.map.get(stamp)).toBe('removing-v1');
});
it('aborts the whole mutable registry transaction on genuine proof loss after the final delete ACK', async () => {
  const h = await fixture(), before = await snapshot(h.factory), known = vi.fn(), actual = IDBObjectStore.prototype.delete; let lost = false, proof!: Args['store'];
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, ...args) {
    const request = actual.apply(this, args); if (this.name === 'profiles' && args[0] === profile) request.addEventListener('success', () => { lost = true; try { proof.check(); } catch { /* genuine native proof revocation */ } }); return request;
  });
  await expect(h.run(args => { proof = args.store; return retireDeviceSetupRemovalProfile({ ...args, known }); }, () => { if (lost) throw false; })).rejects.toBe(false);
  expect(known).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
it('credits irreversible registry complete before a late genuine proof failure', async () => {
  const h = await fixture(), known = vi.fn(), actual = IDBDatabase.prototype.transaction; let lost = false, proof!: Args['store'];
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
    const tx = actual.apply(this, args); if (this.name === DEVICE_DB_NAME && args[1] === 'readwrite') tx.addEventListener('complete', () => { lost = true; try { proof.check(); } catch { /* actual complete is already irreversible */ } }); return tx;
  });
  await expect(h.run(args => { proof = args.store; return retireDeviceSetupRemovalProfile({ ...args, known }); }, () => { if (lost) throw 0; })).rejects.toBe(0);
  expect(known).toHaveBeenCalledExactlyOnceWith(); expect(await h.db.profile(profile)).toBeNull(); expect(h.map.get(stamp)).toBe('removing-v1');
});
it('synchronously aborts mutable registry after cancellation queued beyond its final ACK guard', async () => {
  const h = await fixture(), before = await snapshot(h.factory), known = vi.fn(), actual = IDBObjectStore.prototype.delete; let lost = false, proof!: Args['store'];
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, ...args) {
    const request = actual.apply(this, args);
    if (this.name === 'profiles' && args[0] === profile) request.addEventListener('success', () => queueMicrotask(() => { lost = true; try { proof.check(); } catch { /* revoke after the final request handler returns */ } }));
    return request;
  });
  await expect(h.run(args => { proof = args.store; return retireDeviceSetupRemovalProfile({ ...args, known }); }, () => { if (lost) throw false; })).rejects.toBe(false);
  expect(known).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
it('checks proof cancellation after the native delete getter before actual dispatch', async () => {
  const h = await fixture(), known = vi.fn(), before = await snapshot(h.factory), descriptor = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, 'delete')!, actual = descriptor.value as IDBObjectStore['delete']; let lost = false, calls = 0, proof!: Args['store'];
  Object.defineProperty(IDBObjectStore.prototype, 'delete', { configurable: true, get(this: IDBObjectStore) {
    if (this.transaction.db.name === DEVICE_DB_NAME) { lost = true; try { proof.check(); } catch { /* preserve first proof failure */ } }
    return function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['delete']>) { calls++; return actual.apply(this, args); };
  } });
  try { await expect(h.run(args => { proof = args.store; return retireDeviceSetupRemovalProfile({ ...args, known }); }, () => { if (lost) throw ''; })).rejects.toBe(''); }
  finally { Object.defineProperty(IDBObjectStore.prototype, 'delete', descriptor); }
  expect(calls).toBe(0); expect(known).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
it('explicitly aborts all registry deletion after a prevented native request error', async () => {
  const h = await fixture(), known = vi.fn(), before = await snapshot(h.factory), actual = IDBObjectStore.prototype.delete;
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, ...args) {
    if (this.name === 'profiles' && args[0] === profile) {
      const failed = this.add(h.expected); failed.addEventListener('error', event => { event.preventDefault(); event.stopPropagation(); }); return failed as unknown as ReturnType<IDBObjectStore['delete']>;
    }
    return actual.apply(this, args);
  });
  await expect(h.run(args => retireDeviceSetupRemovalProfile({ ...args, known }))).rejects.toMatchObject({ name: 'ConstraintError' }); expect(known).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
it('captures the exact marked row before opening the registry and never invokes caller accessors', async () => {
  const h = await fixture(), actual = h.factory.open.bind(h.factory);
  await h.run(async args => {
    const expected = { ...args.expected };
    vi.spyOn(h.factory, 'open').mockImplementation((...params) => { expected.name = 'Changed'; return actual(...params); });
    await retireDeviceSetupRemovalProfile({ ...args, expected });
  });
  expect(await h.db.profile(profile)).toBeNull();
  const other = await fixture(), getter = vi.fn(() => person), opened = vi.spyOn(other.factory, 'open'); let before = -1;
  await expect(other.run(args => {
    const expected = { ...args.expected }; Object.defineProperty(expected, 'person', { enumerable: true, get: getter }); before = opened.mock.calls.length;
    return retireDeviceSetupRemovalProfile({ ...args, expected });
  })).rejects.toBeDefined(); expect(getter).not.toHaveBeenCalled(); expect(opened.mock.calls).toHaveLength(before);
});
for (const binding of ['profile', 'reservation', 'person', 'device', 'receiptSha256'] as const) it('holds a changed final shell binding ' + binding + ' before registry I/O', async () => {
  const h = await fixture(), known = vi.fn(), opened = vi.spyOn(h.factory, 'open'); let before = -1;
  await expect(h.run(args => { before = opened.mock.calls.length; return retireDeviceSetupRemovalProfile({ ...args, known, shell: { ...args.shell, [binding]: binding === 'profile' || binding === 'reservation' ? 'ef'.repeat(16) : 'ef'.repeat(32) } }); })).rejects.toMatchObject({ reason: binding === 'receiptSha256' ? 'changed-shell' : 'mismatch' });
  expect(opened.mock.calls).toHaveLength(before); expect(known).not.toHaveBeenCalled();
});
it('refuses a genuine zero proof for a different profile before registry I/O', async () => {
  const h = await fixture(), known = vi.fn(), opened = vi.spyOn(h.factory, 'open'); let before = -1;
  await expect(h.run(args => withNativeDeviceSetupZeroKeys({ db: h.keys, profile: foreign, signal: args.store.signal, check: args.store.check, async work(zero) {
    before = opened.mock.calls.length; await retireDeviceSetupRemovalProfile({ ...args, zero, known });
  } }))).rejects.toMatchObject({ reason: 'invalid-context' }); expect(opened.mock.calls).toHaveLength(before); expect(known).not.toHaveBeenCalled();
});
for (const alteration of ['negative-seq', 'unknown-held-field'] as const) it('preserves malformed own held metadata ' + alteration + ' and refuses all deletions', async () => {
  const h = await fixture(), known = vi.fn(); await raw(h.factory, 'held', store => store.put(alteration === 'negative-seq' ? { profile, seq: -1 } : { profile, seq: 1, future: 'keep' }));
  const before = await snapshot(h.factory), remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
  await expect(h.run(args => retireDeviceSetupRemovalProfile({ ...args, known }))).rejects.toMatchObject({ reason: 'mismatch' }); expect(remove).not.toHaveBeenCalled(); expect(known).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
it('aborts missing registry creation instead of treating absence as final cleanup authority', async () => {
  const h = await fixture(), known = vi.fn(); h.db.close();
  await new Promise<void>((resolve, reject) => { const request = h.factory.deleteDatabase(DEVICE_DB_NAME); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); });
  await expect(h.run(args => retireDeviceSetupRemovalProfile({ ...args, known }))).rejects.toMatchObject({ reason: 'absent' }); expect(known).not.toHaveBeenCalled(); expect((await h.factory.databases()).some(db => db.name === DEVICE_DB_NAME)).toBe(false);
});
it('never upgrades an unsupported existing registry', async () => {
  const h = await fixture(), known = vi.fn(); h.db.close();
  await new Promise<void>((resolve, reject) => { const request = h.factory.open(DEVICE_DB_NAME, 3); request.onsuccess = () => { request.result.close(); resolve(); }; request.onerror = () => reject(request.error); });
  const before = await snapshot(h.factory); await expect(h.run(args => retireDeviceSetupRemovalProfile({ ...args, known }))).rejects.toMatchObject({ reason: 'unsupported-schema' }); expect(known).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
it('keeps final registry proofs valid when their public aborted properties are shadowed', async () => {
  const h = await fixture(), getter = vi.fn(() => { throw false; }), known = vi.fn();
  await h.run(async args => { for (const signal of [args.store.signal, args.zero.signal]) Object.defineProperty(signal, 'aborted', { configurable: true, get: getter }); await retireDeviceSetupRemovalProfile({ ...args, known }); });
  expect(getter).not.toHaveBeenCalled(); expect(known).toHaveBeenCalledExactlyOnceWith(); expect(await h.db.profile(profile)).toBeNull();
});
it('rechecks proof cancellation queued by native registry close after known completion', async () => {
  const h = await fixture(), known = vi.fn(), actual = IDBDatabase.prototype.close; let lost = false;
  vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) { actual.call(this); if (this.name === DEVICE_DB_NAME) queueMicrotask(() => { lost = true; }); });
  await expect(h.run(args => retireDeviceSetupRemovalProfile({ ...args, known }), () => { if (lost) throw false; })).rejects.toBe(false);
  expect(known).toHaveBeenCalledExactlyOnceWith(); expect(await h.db.profile(profile)).toBeNull();
});
for (const name of ['profiles', 'held'] as const) it('refuses an oversized native ' + name + ' inventory before fetching any of its cells', async () => {
  const h = await fixture(), known = vi.fn();
  await raw(h.factory, name, store => {
    for (let index = 0; index < 8192; index++) {
      if (name === 'profiles') store.add({ ...h.original, id: index.toString(16).padStart(32, '0'), person: '99'.repeat(32), device: 'bb'.repeat(32) });
      else store.add({ profile: foreign, seq: index + 1 });
    }
  });
  const get = IDBObjectStore.prototype.get; let fetched = 0;
  vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, ...args) { if (this.name === name) fetched++; return get.apply(this, args); });
  await expect(h.run(args => retireDeviceSetupRemovalProfile({ ...args, known }))).rejects.toMatchObject({ reason: 'scope-too-large' });
  expect(known).not.toHaveBeenCalled(); expect(fetched).toBe(0);
});
for (const name of ['profiles', 'held'] as const) {
  for (const total of [-1, 1.5, NaN, Infinity]) it('refuses malformed native ' + name + ' count ' + String(total) + ' before opening its cursor', async () => {
    const h = await fixture(), known = vi.fn(), actual = IDBObjectStore.prototype.count, cursor = IDBObjectStore.prototype.openKeyCursor; let opened = 0;
    vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(function (this: IDBObjectStore, ...args) {
      const request = actual.apply(this, args);
      if (this.transaction.db.name === DEVICE_DB_NAME && this.name === name) request.addEventListener('success', () => Object.defineProperty(request, 'result', { value: total }));
      return request;
    });
    vi.spyOn(IDBObjectStore.prototype, 'openKeyCursor').mockImplementation(function (this: IDBObjectStore, ...args) { if (this.transaction.db.name === DEVICE_DB_NAME && this.name === name) opened++; return cursor.apply(this, args); });
    const remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
    await expect(h.run(args => retireDeviceSetupRemovalProfile({ ...args, known }))).rejects.toMatchObject({ reason: 'mismatch' });
    expect(opened).toBe(0); expect(remove).not.toHaveBeenCalled(); expect(known).not.toHaveBeenCalled(); expect(await h.db.profile(profile)).toEqual(h.expected);
  });
  for (const total of [0, 8192]) it('admits bounded native ' + name + ' count ' + total + ' but refuses an inconsistent exhausted cursor', async () => {
    const h = await fixture(), known = vi.fn(), actual = IDBObjectStore.prototype.count, get = IDBObjectStore.prototype.get; let fetched = 0;
    vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(function (this: IDBObjectStore, ...args) {
      const request = actual.apply(this, args);
      if (this.transaction.db.name === DEVICE_DB_NAME && this.name === name) request.addEventListener('success', () => Object.defineProperty(request, 'result', { value: total }));
      return request;
    });
    vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, ...args) { if (this.transaction.db.name === DEVICE_DB_NAME && this.name === name) fetched++; return get.apply(this, args); });
    const remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
    await expect(h.run(args => retireDeviceSetupRemovalProfile({ ...args, known }))).rejects.toMatchObject({ reason: 'mismatch' });
    expect(fetched).toBe(1); expect(remove).not.toHaveBeenCalled(); expect(known).not.toHaveBeenCalled();
  });
  it('checks cancellation after the native ' + name + ' count getter before dispatch', async () => {
    const h = await fixture(), known = vi.fn(), descriptor = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, 'count')!, actual = descriptor.value as IDBObjectStore['count']; let lost = false, called = 0, proof!: Args['store'];
    Object.defineProperty(IDBObjectStore.prototype, 'count', { configurable: true, get(this: IDBObjectStore) {
      if (this.transaction.db.name === DEVICE_DB_NAME && this.name === name) { lost = true; try { proof.check(); } catch { /* retain genuine proof revocation */ } }
      return function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['count']>) { if (this.transaction.db.name === DEVICE_DB_NAME && this.name === name) called++; return actual.apply(this, args); };
    } });
    try { await expect(h.run(args => { proof = args.store; return retireDeviceSetupRemovalProfile({ ...args, known }); }, () => { if (lost) throw 0; })).rejects.toBe(0); }
    finally { Object.defineProperty(IDBObjectStore.prototype, 'count', descriptor); }
    expect(called).toBe(0); expect(known).not.toHaveBeenCalled(); expect(await h.db.profile(profile)).toEqual(h.expected);
  });
  for (const failure of [false, 0, '', undefined]) it('retains a falsy native ' + name + ' count dispatch failure: ' + String(failure), async () => {
    const h = await fixture(), known = vi.fn(), actual = IDBObjectStore.prototype.count;
    vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(function (this: IDBObjectStore, ...args) { if (this.transaction.db.name === DEVICE_DB_NAME && this.name === name) throw failure; return actual.apply(this, args); });
    await expect(h.run(args => retireDeviceSetupRemovalProfile({ ...args, known }))).rejects.toBe(failure);
    expect(known).not.toHaveBeenCalled(); expect(await h.db.profile(profile)).toEqual(h.expected);
  });
  it('explicitly aborts on a prevented native ' + name + ' count request error', async () => {
    const h = await fixture(), known = vi.fn(), actual = IDBObjectStore.prototype.count, before = await snapshot(h.factory), transaction = IDBDatabase.prototype.transaction; let aborted = 0, completed = 0;
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
      const tx = transaction.apply(this, args);
      if (this.name === DEVICE_DB_NAME && args[1] === 'readwrite') { tx.addEventListener('abort', () => { aborted++; }); tx.addEventListener('complete', () => { completed++; }); }
      return tx;
    });
    vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.transaction.db.name === DEVICE_DB_NAME && this.name === name) {
        const failed = this.add(name === 'profiles' ? h.expected : { profile, seq: 1 }); failed.addEventListener('error', event => { event.preventDefault(); event.stopPropagation(); });
        return failed as unknown as ReturnType<IDBObjectStore['count']>;
      }
      return actual.apply(this, args);
    });
    await expect(h.run(args => retireDeviceSetupRemovalProfile({ ...args, known }))).rejects.toMatchObject({ name: 'ConstraintError' });
    expect(aborted).toBe(1); expect(completed).toBe(0); expect(known).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
  });
}
it('refuses a missing marked target without deleting any of its remaining metadata', async () => {
  const h = await fixture(), known = vi.fn(); await raw(h.factory, 'profiles', store => store.delete(profile)); const before = await snapshot(h.factory), remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
  await expect(h.run(args => retireDeviceSetupRemovalProfile({ ...args, known }))).rejects.toMatchObject({ reason: 'mismatch' });
  expect(remove).not.toHaveBeenCalled(); expect(known).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
for (const shape of ['missing-store', 'extra-store', 'profile-path', 'settings-index', 'exchange-auto', 'held-path', 'index-unique', 'index-multi', 'index-path'] as const) it('refuses a physically noncanonical native2 registry: ' + shape, async () => {
  const h = await fixture(), known = vi.fn(); h.db.close();
  await new Promise<void>((resolve, reject) => { const request = h.factory.deleteDatabase(DEVICE_DB_NAME); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); });
  const replacement = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = h.factory.open(DEVICE_DB_NAME, 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('profiles', { keyPath: shape === 'profile-path' ? 'person' : 'id' }).add(h.expected);
      const settings = db.createObjectStore('settings'); if (shape === 'settings-index') settings.createIndex('future', 'future');
      const exchange = db.createObjectStore('exchange', { keyPath: 'seq', autoIncrement: shape !== 'exchange-auto' });
      exchange.createIndex('kindId', shape === 'index-path' || shape === 'index-multi' ? 'kind' : ['kind', 'id'], { unique: shape === 'index-unique', multiEntry: shape === 'index-multi' });
      db.createObjectStore('meta'); if (shape !== 'missing-store') db.createObjectStore('blobBytes'); if (shape === 'extra-store') db.createObjectStore('future');
      const rows = db.createObjectStore('held', { keyPath: shape === 'held-path' ? 'seq' : ['profile', 'seq'] }); rows.createIndex('seq', 'seq'); rows.add({ profile, seq: 1 });
      for (const key of settingKeys) settings.put('own', key(profile));
    };
    request.onerror = () => reject(request.error); request.onsuccess = () => resolve(request.result);
  }); replacement.close();
  const before = await snapshot(h.factory), remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
  await expect(h.run(args => retireDeviceSetupRemovalProfile({ ...args, known }))).rejects.toMatchObject({ reason: 'unsupported-schema' });
  expect(remove).not.toHaveBeenCalled(); expect(known).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
