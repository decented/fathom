import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore, IDBTransaction } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import type { ProfileRow } from '../../app/profiles';
import { inProcessLocks } from '../../core/ports';
import { heldJudgedKey, replayKey } from '../../app/device-db';
import { DEVICE_DB_NAME, openDeviceDb } from './device-db';
import { clearDeviceSetupReservation } from './device-setup-clear-reservation';
import { markDeviceSetupRemovalIntent } from './device-setup-removal-intent';
const profile = '11'.repeat(16), reservation = '22'.repeat(16), person = '33'.repeat(32), device = '44'.repeat(32);
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function harness(head = false) {
  const factory = new IDBFactory(), db = await openDeviceDb({ factory, keyRange: IDBKeyRange }); cleanup.push(() => db.close());
  if (head) await db.append([{ kind: 'event', id: 'existing', wire: '{}', tier: 't', by: 'other' }]);
  const expected = await db.reserveDeviceSetupProfile({ id: profile, person, device, role: 'adult', name: 'Ada', colour: 'teal', lock: 'none', lockRequired: false, setup: null, createdAt: 7 }, reservation);
  const run = (marked = () => {}, check = () => {}) => markDeviceSetupRemovalIntent({ factory, expected, marked, check });
  return { factory, db, expected, run };
}
async function rawPut(factory: IDBFactory, row: Record<string, unknown>) {
  await new Promise<void>((resolve, reject) => { const open = factory.open(DEVICE_DB_NAME); open.onerror = () => reject(open.error); open.onsuccess = () => {
    const db = open.result, tx = db.transaction('profiles', 'readwrite'); tx.oncomplete = () => { db.close(); resolve(); }; tx.onabort = () => { db.close(); reject(tx.error); }; tx.objectStore('profiles').put(row);
  }; });
}
it('compare-marks an exact target with its actual positive exchange cursor, preserving every field and supporting a no-write retry', async () => {
  const h = await harness(true), marked = vi.fn(), put = vi.spyOn(IDBObjectStore.prototype, 'put');
  expect(h.expected.cursor).toBe(1);
  expect(await h.run(marked)).toBe('marked');
  expect(await h.db.profile(profile)).toEqual({ ...h.expected, deviceSetup: 'rm1:' + reservation });
  const calls = put.mock.calls.length;
  expect(await h.run(marked)).toBe('already-marked'); expect(put.mock.calls).toHaveLength(calls); expect(marked).toHaveBeenCalledTimes(2);
});
it.each([
  ['id', '55'.repeat(16)], ['person', '55'.repeat(32)], ['device', '55'.repeat(32)], ['deviceSetup', '55'.repeat(16)],
  ['name', 'Renamed'], ['colour', 'blue'], ['createdAt', 8], ['cursor', 1], ['published', 1], ['role', 'guardian'],
  ['lock', 'pin'], ['lockRequired', true], ['setup', { seq: 0 }], ['familyId', 'aa'.repeat(16)], ['anchor', 'bb'.repeat(32)], ['future', true],
] as const)('holds a changed actual %s, without mutation or durable credit', async (name, value) => {
  const h = await harness(), marked = vi.fn();
  if (name === 'id') await h.db.removeProfile(profile);
  await rawPut(h.factory, { ...h.expected, [name]: value }); const before = await h.db.profiles();
  await expect(h.run(marked)).rejects.toMatchObject({ reason: name === 'id' ? 'alias' : 'mismatch' }); expect(await h.db.profiles()).toEqual(before); expect(marked).not.toHaveBeenCalled();
});
it.each([undefined, null, '', 'rm1:', 'rm1:' + '55'.repeat(16), 'removed-v1'])('preserves malformed/foreign own marker %s', async marker => {
  const h = await harness(), marked = vi.fn(); await rawPut(h.factory, { ...h.expected, deviceSetup: marker });
  await expect(h.run(marked)).rejects.toMatchObject({ reason: 'mismatch' }); expect((await h.db.profile(profile))!.deviceSetup).toBe(marker); expect(marked).not.toHaveBeenCalled();
});
it('holds an absent marker and never recreates an absent row or registry', async () => {
  const h = await harness(), { deviceSetup: _marker, ...ordinary } = h.expected; await rawPut(h.factory, ordinary);
  await expect(h.run()).rejects.toMatchObject({ reason: 'mismatch' }); await h.db.removeProfile(profile);
  await expect(h.run()).rejects.toMatchObject({ reason: 'mismatch' }); expect(await h.db.profiles()).toEqual([]);
  const factory = new IDBFactory(); await expect(markDeviceSetupRemovalIntent({ factory, expected: h.expected, check() {}, marked() {} })).rejects.toMatchObject({ reason: 'absent' }); expect(await factory.databases()).toEqual([]);
});
it.each(['person', 'device', 'prefix'] as const)('holds actual %s aliases added after cryptographic proof', async alias => {
  const h = await harness(), other = { ...h.expected, id: 'aa'.repeat(16), person: 'bb'.repeat(32), device: 'cc'.repeat(32) };
  if (alias === 'person') other.person = person;
  if (alias === 'device') other.device = device;
  if (alias === 'prefix') other.device = device.slice(0, 16) + 'dd'.repeat(24);
  await rawPut(h.factory, other); const before = await h.db.profiles();
  await expect(h.run()).rejects.toMatchObject({ reason: 'alias' }); expect(await h.db.profiles()).toEqual(before);
});
it.each(['id', 'person', 'device'] as const)('holds malformed other-profile %s instead of granting namespace ownership', async name => {
  const h = await harness(); await rawPut(h.factory, { ...h.expected, id: 'aa'.repeat(16), person: 'bb'.repeat(32), device: 'cc'.repeat(32), [name]: 'malformed' });
  const before = await h.db.profiles(); await expect(h.run()).rejects.toMatchObject({ reason: 'mismatch' }); expect(await h.db.profiles()).toEqual(before);
});
it('captures the exact supported snapshot before native open and refuses accessor input without invoking it', async () => {
  const h = await harness(), expected = { ...h.expected }, open = h.factory.open;
  vi.spyOn(h.factory, 'open').mockImplementation(function(this: IDBFactory, ...args) { expected.name = 'changed'; return open.apply(this, args); });
  await expect(markDeviceSetupRemovalIntent({ factory: h.factory, expected, check() {}, marked() {} })).resolves.toBe('marked');
  const get = vi.fn(() => person), poisoned = { ...h.expected }; Object.defineProperty(poisoned, 'person', { enumerable: true, get });
  await expect(markDeviceSetupRemovalIntent({ factory: h.factory, expected: poisoned, check() {}, marked() {} })).rejects.toThrow(); expect(get).not.toHaveBeenCalled();
});
it.each(['patch', 'setup', 'advance', 'remove', 'append', 'uncheckpointed'] as const)('refuses ordinary %s after marking, preserving profile, held rows, settings and exchange', async method => {
  const h = await harness(); await h.db.advance(profile, { hold: [1] }); await h.db.putSetting(heldJudgedKey(profile), '1'); await h.db.putSetting(replayKey(profile), 'r');
  await h.run(); const before = await h.db.profile(profile), head = await h.db.head();
  const calls = {
    patch: () => h.db.updateProfile(profile, { name: 'changed' }), setup: () => h.db.updateSetup(profile, null, { setup: { seq: 0 } }),
    advance: () => h.db.advance(profile, { cursor: 8, published: 3, release: [1] }), remove: () => h.db.removeProfile(profile),
    uncheckpointed: () => h.db.append([{ kind: 'event', id: 'new', wire: '{}', tier: 't', by: profile }]),
    append: () => h.db.append([{ kind: 'event', id: 'new', wire: '{}', tier: 't', by: profile }], { profile, from: 0, to: 1 }),
  };
  await expect(calls[method]()).rejects.toMatchObject({ reason: 'target-removing' });
  expect(await h.db.profile(profile)).toEqual(before); expect(await h.db.held(profile)).toEqual([1]); expect(await h.db.setting(heldJudgedKey(profile))).toBe('1'); expect(await h.db.setting(replayKey(profile))).toBe('r'); expect(await h.db.head()).toBe(head);
});
it('keeps completion marker-clear and ordinary creation held by the removal intent', async () => {
  const h = await harness(); await h.run();
  await expect(clearDeviceSetupReservation({ factory: h.factory, expected: { profile, reservation, person, device }, check() {}, cleared() {} })).rejects.toMatchObject({ reason: 'mismatch' });
  const { cursor: _c, published: _p, deviceSetup: _m, ...input } = h.expected;
  await expect(h.db.addProfile({ ...input, id: 'aa'.repeat(16) })).rejects.toMatchObject({ reason: 'target-reserved' });
  expect((await h.db.profile(profile))!.deviceSetup).toBe('rm1:' + reservation);
});
it('preserves actual positive knowledge before a queued cancellation after native success', async () => {
  const h = await harness(), marked = vi.fn(), put = IDBObjectStore.prototype.put; let live = true;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) { const request = put.apply(this, args); if (this.name === 'profiles') request.addEventListener('success', () => { live = false; }); return request; });
  await expect(h.run(marked, () => { if (!live) throw 0; })).rejects.toBe(0); expect(marked).toHaveBeenCalledTimes(1); expect((await h.db.profile(profile))!.deviceSetup).toBe('rm1:' + reservation);
});
it('retains an actual caller writer through delayed native terminal and preserves a falsy marked callback before cleanup failure', async () => {
  const h = await harness(), terminal = deferred(), release = deferred(), locks = inProcessLocks(), transaction = IDBDatabase.prototype.transaction; let settled = false;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function(this: IDBDatabase, ...args) {
    const tx = transaction.apply(this, args); if (args[1] === 'readwrite' && tx.objectStoreNames.length === 6) {
      let callback: ((event: Event) => void) | null = null; Object.defineProperty(tx, 'oncomplete', { configurable: true, get: () => null, set(value) { callback = value; } });
      tx.addEventListener('complete', event => { terminal.resolve(); void release.promise.then(() => callback?.call(tx, event)); });
    } return tx;
  });
  const running = locks.withLock('writer', () => h.run(() => { throw false; })); void running.then(() => { settled = true; }, () => { settled = true; }); await terminal.promise;
  expect(settled).toBe(false); expect(await locks.tryHold('writer')).toBeNull(); const close = IDBDatabase.prototype.close; vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function(this: IDBDatabase) { close.call(this); throw undefined; });
  release.resolve(); await expect(running).rejects.toBe(false); vi.restoreAllMocks(); expect((await h.db.profile(profile))!.deviceSetup).toBe('rm1:' + reservation);
});
it('aborts a synchronous throw after native put dispatch, without credit or a surviving intent', async () => {
  const h = await harness(), marked = vi.fn(), put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) { const request = put.apply(this, args); if (this.name === 'profiles') throw undefined; return request; });
  await expect(h.run(marked)).rejects.toBeUndefined(); expect(marked).not.toHaveBeenCalled(); expect(await h.db.profile(profile)).toEqual(h.expected);
});
it('holds an old native registry unchanged without migration', async () => {
  const h = await harness(), factory = new IDBFactory(); await new Promise<void>((resolve, reject) => { const request = factory.open(DEVICE_DB_NAME, 1); request.onupgradeneeded = () => request.result.createObjectStore('profiles', { keyPath: 'id' }); request.onsuccess = () => { request.result.close(); resolve(); }; request.onerror = () => reject(request.error); });
  await expect(markDeviceSetupRemovalIntent({ factory, expected: h.expected, check() {}, marked() {} })).rejects.toMatchObject({ reason: 'unsupported-schema' }); expect(await factory.databases()).toEqual([{ name: DEVICE_DB_NAME, version: 1 }]);
});

it.each([false, undefined])('owns an absent-registry abort terminal after native abort throws %s, without unhandled errors', async cause => {
  const h = await harness(), factory = new IDBFactory(), marked = vi.fn(), abort = IDBTransaction.prototype.abort;
  vi.spyOn(IDBTransaction.prototype, 'abort').mockImplementation(function(this: IDBTransaction) { abort.call(this); throw cause; });
  await expect(markDeviceSetupRemovalIntent({ factory, expected: h.expected, check() {}, marked })).rejects.toBe(cause);
  expect(await factory.databases()).toEqual([]); expect(marked).not.toHaveBeenCalled();
});
it('settles an absent-registry open even when actual temporary close throws a falsy cause', async () => {
  const h = await harness(), factory = new IDBFactory(), close = IDBDatabase.prototype.close;
  vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function(this: IDBDatabase) { close.call(this); throw false; });
  await expect(markDeviceSetupRemovalIntent({ factory, expected: h.expected, check() {}, marked() {} })).rejects.toBe(false);
  expect(await factory.databases()).toEqual([]);
});
it('checks cancellation queued by actual final close before public handoff', async () => {
  const h = await harness(), marked = vi.fn(), close = IDBDatabase.prototype.close; let live = true;
  vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function(this: IDBDatabase) { close.call(this); queueMicrotask(() => { live = false; }); });
  await expect(h.run(marked, () => { if (!live) throw null; })).rejects.toBeNull();
  expect(marked).toHaveBeenCalledTimes(1); expect((await h.db.profile(profile))!.deviceSetup).toBe('rm1:' + reservation);
});
it('rejects malformed native keys before cloning their stored profile values', async () => {
  const h = await harness(); await rawPut(h.factory, { ...h.expected, id: 'malformed' });
  const get = vi.spyOn(IDBObjectStore.prototype, 'get'); await expect(h.run()).rejects.toMatchObject({ reason: 'mismatch' });
  expect(get.mock.calls.some(args => args[0] === 'malformed')).toBe(false);
});
it('explicitly aborts a real request error despite preventDefault, rolling back all same-transaction effects', async () => {
  const h = await harness(), marked = vi.fn(), put = IDBObjectStore.prototype.put, add = IDBObjectStore.prototype.add;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) {
    if (this.name !== 'profiles') return put.apply(this, args);
    put.call(this.transaction.objectStore('meta'), 123, 'head');
    const request = add.apply(this, args); request.addEventListener('error', event => event.preventDefault()); return request;
  });
  await expect(h.run(marked)).rejects.toMatchObject({ name: 'ConstraintError' }); expect(marked).not.toHaveBeenCalled();
  expect(await h.db.profile(profile)).toEqual(h.expected); expect(await h.db.head()).toBe(0);
});
it('checks cancellation from the actual put method getter before dispatch', async () => {
  const h = await harness(), marked = vi.fn(), descriptor = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, 'put')!, put = IDBObjectStore.prototype.put, actual = vi.fn(); let live = true;
  cleanup.push(() => { Object.defineProperty(IDBObjectStore.prototype, 'put', descriptor); });
  Object.defineProperty(IDBObjectStore.prototype, 'put', { configurable: true, get(this: IDBObjectStore) {
    if (this.name === 'profiles') live = false;
    return function(this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) { actual(); return put.apply(this, args); };
  } });
  await expect(h.run(marked, () => { if (!live) throw 0; })).rejects.toBe(0);
  expect(actual).not.toHaveBeenCalled(); expect(marked).not.toHaveBeenCalled(); expect(await h.db.profile(profile)).toEqual(h.expected);
});
it.each(['extra-store', 'wrong-index'] as const)('refuses an exact-version2 %s lookalike without modifying its rows or schema', async mode => {
  const h = await harness(), factory = new IDBFactory();
  await new Promise<void>((resolve, reject) => {
    const request = factory.open(DEVICE_DB_NAME, 2);
    request.onupgradeneeded = () => {
      const db = request.result, profiles = db.createObjectStore('profiles', { keyPath: 'id' }); profiles.add(h.expected);
      db.createObjectStore('settings'); const exchange = db.createObjectStore('exchange', { keyPath: 'seq', autoIncrement: true });
      exchange.createIndex('kindId', mode === 'wrong-index' ? ['id', 'kind'] : ['kind', 'id']);
      db.createObjectStore('meta'); db.createObjectStore('blobBytes'); db.createObjectStore('held', { keyPath: ['profile', 'seq'] }).createIndex('seq', 'seq');
      if (mode === 'extra-store') db.createObjectStore('unknown');
    };
    request.onsuccess = () => { request.result.close(); resolve(); }; request.onerror = () => reject(request.error);
  });
  const marked = vi.fn(); await expect(markDeviceSetupRemovalIntent({ factory, expected: h.expected, check() {}, marked })).rejects.toMatchObject({ reason: 'unsupported-schema' }); expect(marked).not.toHaveBeenCalled();
  await new Promise<void>((resolve, reject) => { const request = factory.open(DEVICE_DB_NAME); request.onsuccess = () => {
    const db = request.result, tx = db.transaction('profiles'); const row = tx.objectStore('profiles').get(profile); tx.oncomplete = () => { expect(row.result).toEqual(h.expected); expect(db.version).toBe(2); expect(db.objectStoreNames.contains('unknown')).toBe(mode === 'extra-store'); db.close(); resolve(); }; tx.onabort = () => { db.close(); reject(tx.error); };
  }; request.onerror = () => reject(request.error); });
});
it('keeps unrelated outgoing and shared incoming exchange available without modifying the removal row', async () => {
  const h = await harness(); await h.run(); const before = await h.db.profile(profile);
  expect(await h.db.append([{ kind: 'event', id: 'other', wire: '{}', tier: 't', by: 'another', to: profile }])).toHaveLength(1);
  expect(await h.db.profile(profile)).toEqual(before); expect(await h.db.after(0, 10)).toMatchObject([{ by: 'another', to: profile }]);
});
it('owns an actual open blocked behind an upgrade until its request settles after cancellation', async () => {
  const h = await harness(), locks = inProcessLocks(), blocked = deferred(); let raw!: IDBDatabase, upgrade!: IDBOpenDBRequest, live = true, settled = false;
  await new Promise<void>((resolve, reject) => { const request = h.factory.open(DEVICE_DB_NAME); request.onsuccess = () => { raw = request.result; raw.onversionchange = () => {}; resolve(); }; request.onerror = () => reject(request.error); });
  cleanup.push(() => raw.close());
  upgrade = h.factory.open(DEVICE_DB_NAME, 3); upgrade.onblocked = () => blocked.resolve(); upgrade.onsuccess = () => upgrade.result.close();
  const upgraded = new Promise<void>((resolve, reject) => { upgrade.addEventListener('success', () => resolve()); upgrade.addEventListener('error', () => reject(upgrade.error)); });
  await blocked.promise;
  const marked = vi.fn(), running = locks.withLock('writer', () => h.run(marked, () => { if (!live) throw false; })); void running.then(() => { settled = true; }, () => { settled = true; });
  await new Promise<void>(resolve => setTimeout(resolve, 0)); live = false;
  expect(settled).toBe(false); expect(await locks.tryHold('writer')).toBeNull(); raw.close(); await upgraded;
  await expect(running).rejects.toBe(false); expect(marked).not.toHaveBeenCalled(); expect(await h.factory.databases()).toEqual([{ name: DEVICE_DB_NAME, version: 3 }]);
});
it.each([
  ['id', 'bad'], ['device', person], ['deviceSetup', 'rm1:' + reservation], ['role', 'guardian'], ['lock', 'pin'],
  ['lockRequired', true], ['setup', { seq: 0 }], ['cursor', -1], ['published', 1], ['createdAt', -1],
  ['name', ''], ['colour', 0], ['future', true], ['deviceSetup', undefined],
] as const)('holds matching unsupported %s before native opening, preserving even a matching malformed stored row', async (name, value) => {
  const h = await harness(), expected = { ...h.expected, [name]: value }; await rawPut(h.factory, expected);
  const before = await h.db.profiles(), open = vi.spyOn(h.factory, 'open'), marked = vi.fn();
  await expect(markDeviceSetupRemovalIntent({ factory: h.factory, expected: expected as unknown as ProfileRow, check() {}, marked })).rejects.toThrow();
  expect(open).not.toHaveBeenCalled(); expect(marked).not.toHaveBeenCalled(); expect(await h.db.profiles()).toEqual(before);
});

it('requires an already marked actual row without repairing a plain reservation in receipt retry mode', async () => {
  const h = await harness(), before = await h.db.profiles(), marked = vi.fn(), put = vi.spyOn(IDBObjectStore.prototype, 'put');
  await expect(markDeviceSetupRemovalIntent({ factory: h.factory, expected: h.expected, requireMarked: true, check() {}, marked })).rejects.toMatchObject({ reason: 'mismatch' });
  expect(put).not.toHaveBeenCalled(); expect(marked).not.toHaveBeenCalled(); expect(await h.db.profiles()).toEqual(before);
});
it('verifies an exact already marked receipt retry with no profile write and actual terminal credit', async () => {
  const h = await harness(); await h.run(); const put = vi.spyOn(IDBObjectStore.prototype, 'put'), marked = vi.fn();
  await expect(markDeviceSetupRemovalIntent({ factory: h.factory, expected: h.expected, requireMarked: true, check() {}, marked })).resolves.toBe('already-marked');
  expect(put).not.toHaveBeenCalled(); expect(marked).toHaveBeenCalledOnce(); expect((await h.db.profile(profile))!.deviceSetup).toBe('rm1:' + reservation);
});
it('keeps native alias exclusion in marked-only receipt retry mode', async () => {
  const h = await harness(); await h.run(); await rawPut(h.factory, { ...h.expected, id: 'aa'.repeat(16), person: 'bb'.repeat(32), device: device.slice(0, 16) + 'dd'.repeat(24) });
  const before = await h.db.profiles(), marked = vi.fn(), put = vi.spyOn(IDBObjectStore.prototype, 'put');
  await expect(markDeviceSetupRemovalIntent({ factory: h.factory, expected: h.expected, requireMarked: true, check() {}, marked })).rejects.toMatchObject({ reason: 'alias' });
  expect(put).not.toHaveBeenCalled(); expect(marked).not.toHaveBeenCalled(); expect(await h.db.profiles()).toEqual(before);
});
for (const failure of [false, 0, '', undefined]) it('observes first falsy retry-mode getter cancellation before native open ' + String(failure), async () => {
  const h = await harness(), marked = vi.fn(), open = vi.spyOn(h.factory, 'open'); let live = true;
  const options = { factory: h.factory, expected: h.expected, marked, check() { if (!live) throw failure; } };
  Object.defineProperty(options, 'requireMarked', { get() { live = false; return true; } });
  await expect(markDeviceSetupRemovalIntent(options)).rejects.toBe(failure); expect(open).not.toHaveBeenCalled(); expect(marked).not.toHaveBeenCalled();
});
it('rejects an unsupported retry mode rather than silently selecting a writable fresh transition', async () => {
  const h = await harness(), marked = vi.fn(), open = vi.spyOn(h.factory, 'open'), options = { factory: h.factory, expected: h.expected, marked, check() {} };
  Object.defineProperty(options, 'requireMarked', { value: false });
  await expect(markDeviceSetupRemovalIntent(options)).rejects.toMatchObject({ reason: 'mismatch' }); expect(open).not.toHaveBeenCalled(); expect(marked).not.toHaveBeenCalled();
});
