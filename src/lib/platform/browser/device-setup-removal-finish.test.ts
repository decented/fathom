import { IDBFactory, IDBDatabase, IDBTransaction, IDBObjectStore, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../../test/fixtures/device-setup-pair';
import { OpeningScope } from '../../core/opening';
import { dbName } from '../../core/store/store';
import { initializeDeviceSetupTarget } from '../../app/device-setup-target';
import { removeDeviceSetupTarget, removeInitialDeviceSetupTarget } from '../../app/device-setup-removal-initial';
import { writerLockName } from '../../app/key-names';
import { DEVICE_DB_NAME, openDeviceDb } from './device-db';
import { profileKeyStore } from './keystore';
import { idbGraceSlots, KEYS_DB, VALUES_STORE, GRACE_STORE } from './keystore-storage';
import * as eraseModule from './device-setup-native-key-erase';
import * as retireModule from './device-setup-removal-retire';
import * as intentModule from './device-setup-removal-intent';
import { withNativeDeviceSetupRemovalImageKey } from './device-setup-native-removal-image-key';
import { readDeviceSetupRemovalImage } from '../idb/device-setup-removal-image';
import { DEVICE_SETUP_REMOVAL_STORE } from '../idb/device-setup-removal-store';
import * as shellModule from '../idb/device-setup-removal-store';
import * as zeroModule from './device-setup-native-zero-key-proof';
// 02 §3: a removal that stopped part-way finishes when asked again, here over a browser wrapping (localStorage, and a no-keychain desktop profile is the same path).
// The vault images' side is in device-setup-vault.contract.ts.
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function harness() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const base = await deviceSetupPairFixture(); cleanup.push(() => base.close());
  const db = await openDeviceDb({ factory: base.factory, keyRange: IDBKeyRange }); cleanup.push(() => db.close());
  const slots = new Map<string, string>(), strings = { get length() { return slots.size; }, key(index: number) { return [...slots.keys()][index] ?? null; }, getItem(name: string) { return slots.get(name) ?? null; }, setItem(name: string, value: string) { slots.set(name, value); }, removeItem(name: string) { slots.delete(name); } };
  const keys = new Map<string, ReturnType<typeof profileKeyStore>>(), grace = idbGraceSlots(base.factory);
  const keyStoreFor = (profile: string) => { let key = keys.get(profile); if (!key) { key = profileKeyStore({ idb: base.factory, profileId: profile, strings, grace, locks: base.locks, rp: { rpId: 'fathom.test', rpName: 'Fathom' } }); keys.set(profile, key); } return key; };
  cleanup.push(() => { for (const key of keys.values()) key.lock(); });
  const issued = await base.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture source issue');
  const target = await initializeDeviceSetupTarget({ ...base.ports, db, keyStoreFor }, issued.qr, { scope: base.targetScope, check() {}, onUri() {} });
  if (target.kind !== 'pending' || target.store !== 'claimed' || target.hello !== 'staged' || target.held !== null) throw Error('native target fixture initialization: ' + JSON.stringify(target));
  const row = (await db.profile(target.profile))!, key = keyStoreFor(row.id), scopes: OpeningScope[] = []; cleanup.push(() => { for (const scope of scopes) scope.cancel(); });
  const ports = { db, factory: base.factory, strings, locks: base.locks };
  const run = (check = () => {}) => { const scope = new OpeningScope(); scopes.push(scope); return removeInitialDeviceSetupTarget(ports, row.id, target.reservation, { scope, check }); };
  const image = () => readDeviceSetupRemovalImage({ factory: base.factory, device: row.device, check() {} });
  return { base, db, row, key, ports, slots, strings, scopes, run, image };
}
async function open(factory: IDBFactory, name: string): Promise<IDBDatabase> { return new Promise((resolve, reject) => { const request = factory.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); }
async function change(h: Awaited<ReturnType<typeof harness>>, name: string, stores: string[], edit: (tx: IDBTransaction) => void) {
  const db = await open(h.ports.factory, name);
  try { await new Promise<void>((resolve, reject) => { const tx = db.transaction(stores, 'readwrite'); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); edit(tx); }); } finally { db.close(); }
}
async function keyRows(h: Awaited<ReturnType<typeof harness>>) {
  const db = await open(h.ports.factory, KEYS_DB);
  try { return await new Promise<{ values: unknown[]; grace: unknown[] }>((resolve, reject) => {
    const tx = db.transaction([VALUES_STORE, GRACE_STORE]), values: unknown[] = [], grace: unknown[] = [];
    tx.oncomplete = () => resolve({ values, grace }); tx.onabort = () => reject(tx.error);
    for (const [name, rows] of [[VALUES_STORE, values], [GRACE_STORE, grace]] as const) { const request = tx.objectStore(name).openCursor(); request.onsuccess = () => { if (request.result) { rows.push([request.result.key, request.result.value]); request.result.continue(); } }; }
  }); } finally { db.close(); }
}
async function removed(h: Awaited<ReturnType<typeof harness>>) {
  expect(await h.db.profile(h.row.id)).toBeNull(); expect(await keyRows(h)).toEqual({ values: [], grace: [] });
  expect([...h.slots]).toEqual([['fathom-' + h.row.id + '.deviceSetupIncarnation', 'removing-v1']]);
  const db = await open(h.ports.factory, dbName(h.row.device)); try { expect(db.version).toBe(4); expect([...db.objectStoreNames]).toEqual(['device-setup-removal']); } finally { db.close(); }
}

async function fixture(after: 'keys' | 'wrapping' = 'keys', origin: 'present' | 'absent' = 'present') {
  const h = await harness();
  if (origin === 'absent') await new Promise<void>((resolve, reject) => { const request = h.ports.factory.deleteDatabase(dbName(h.row.device)); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); });
  if (after === 'keys') {
    const actual = eraseModule.eraseNativeDeviceSetupKeys, stop = vi.spyOn(eraseModule, 'eraseNativeDeviceSetupKeys').mockImplementation(async args => { await actual(args); throw false; });
    await expect(h.run()).rejects.toMatchObject({ cause: false, known: { keys: true, registry: false } }); stop.mockRestore();
  } else {
    const actual = h.strings.removeItem, stop = vi.spyOn(h.strings, 'removeItem').mockImplementation(name => { actual.call(h.strings, name); if (name.endsWith('.method')) throw false; });
    await expect(h.run()).rejects.toMatchObject({ cause: false, known: { keys: true, wrapping: 'removed', registry: false } }); stop.mockRestore();
  }
  const expected = (await h.db.profile(h.row.id))!; expect(expected.deviceSetup).toBe('rm1:' + h.row.deviceSetup); expect(await keyRows(h)).toEqual({ values: [], grace: [] });
  const cold = (over: { locks?: typeof h.ports.locks; scope?: OpeningScope; check?: () => void } = {}) => {
    const scope = over.scope ?? new OpeningScope(); h.scopes.push(scope);
    return removeDeviceSetupTarget({ ...h.ports, locks: over.locks ?? h.ports.locks }, h.row.id, h.row.deviceSetup!, { scope, check: over.check ?? (() => {}) });
  };
  return { ...h, expected, cold };
}
async function shell(h: Awaited<ReturnType<typeof fixture>>) {
  const db = await open(h.ports.factory, dbName(h.row.device));
  try { return await new Promise<Record<string, unknown>>((resolve, reject) => { const request = db.transaction(DEVICE_SETUP_REMOVAL_STORE).objectStore(DEVICE_SETUP_REMOVAL_STORE).get('removed'); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); } finally { db.close(); }
}
for (const after of ['keys', 'wrapping'] as const) it('finishes after actual ' + after + ' completion without touching secret values or crypto', async () => {
  const h = await fixture(after), get = IDBObjectStore.prototype.get, all = IDBObjectStore.prototype.getAll, cursor = IDBObjectStore.prototype.openCursor, forbidden: string[] = [];
  const getSpy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, ...args) { if (this.transaction.db.name === KEYS_DB) forbidden.push('get:' + this.name); return get.apply(this, args); });
  const allSpy = vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(function (this: IDBObjectStore, ...args) { if (this.transaction.db.name === KEYS_DB) forbidden.push('getAll:' + this.name); return all.apply(this, args); });
  const cursorSpy = vi.spyOn(IDBObjectStore.prototype, 'openCursor').mockImplementation(function (this: IDBObjectStore, ...args) { if (this.transaction.db.name === KEYS_DB) forbidden.push('cursor:' + this.name); return cursor.apply(this, args); });
  const encrypt = vi.spyOn(crypto.subtle, 'encrypt'), decrypt = vi.spyOn(crypto.subtle, 'decrypt'), imported = vi.spyOn(crypto.subtle, 'importKey'), generated = vi.spyOn(crypto.subtle, 'generateKey'), unlock = vi.spyOn(h.key, 'unlockGrace'), deletes = vi.spyOn(h.ports.factory, 'deleteDatabase'), create = vi.spyOn(IDBDatabase.prototype, 'createObjectStore'), drop = vi.spyOn(IDBDatabase.prototype, 'deleteObjectStore');
  const result = await h.cold(); expect(result).toEqual({ intent: true, stamp: true, receipt: null, store: 'already-removed', keys: true, wrapping: after === 'keys' ? 'removed' : 'already-removed', registry: true }); expect(Object.isFrozen(result)).toBe(true);
  expect(forbidden).toEqual([]); expect(encrypt).not.toHaveBeenCalled(); expect(decrypt).not.toHaveBeenCalled(); expect(imported).not.toHaveBeenCalled(); expect(generated).not.toHaveBeenCalled(); expect(unlock).not.toHaveBeenCalled(); expect(deletes).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled(); expect(drop).not.toHaveBeenCalled();
  getSpy.mockRestore(); allSpy.mockRestore(); cursorSpy.mockRestore(); await removed(h);
});
it('finishes a genuine absent-origin native4 target without inventing an old Store image', async () => {
  const h = await fixture('keys', 'absent'), before = await shell(h); expect(before.purpose).toBe('fathom-device-setup-removal-absent'); expect(before.nativeVersion).toBe(0);
  await expect(h.cold()).resolves.toMatchObject({ wrapping: 'removed', registry: true }); expect(await shell(h)).toEqual(before); await removed(h);
});
it('preserves every foreign key/grace value and wrapping slot while retiring only the target registry', async () => {
  const h = await fixture(), other = 'aa'.repeat(16);
  await change(h, KEYS_DB, [VALUES_STORE, GRACE_STORE], tx => { tx.objectStore(VALUES_STORE).put(new Uint8Array([7, 8, 9]), other + '/device'); tx.objectStore(GRACE_STORE).put({ opaque: 'foreign' }, 'fathom-' + other); });
  h.slots.set('fathom-' + other + '.method', 'pin'); const before = await keyRows(h);
  await expect(h.cold()).resolves.toMatchObject({ registry: true }); expect(await keyRows(h)).toEqual(before); expect(h.slots.get('fathom-' + other + '.method')).toBe('pin'); expect(await h.db.profile(h.row.id)).toBeNull();
});
for (const present of ['value', 'grace'] as const) it('holds reappearing own ' + present + ' state without repairing it', async () => {
  const h = await fixture(); await change(h, KEYS_DB, [present === 'value' ? VALUES_STORE : GRACE_STORE], tx => tx.objectStore(present === 'value' ? VALUES_STORE : GRACE_STORE).put(new Uint8Array(32).fill(9), present === 'value' ? h.row.id + '/device' : 'fathom-' + h.row.id));
  const before = await keyRows(h), remove = vi.spyOn(h.strings, 'removeItem');
  await expect(h.cold()).rejects.toMatchObject({ cause: { reason: present === 'value' ? 'absent' : 'corrupt' }, known: { wrapping: null, registry: false } });
  expect(remove).not.toHaveBeenCalled(); expect(await keyRows(h)).toEqual(before); expect((await h.db.profile(h.row.id))!.deviceSetup).toBe(h.expected.deviceSetup);
});
// The deleted cold-removal owner's test of a reappearing grace handle used a genuine pair; the entry's `work` path, not `finish`, meets it (a handle present means no finish).
it('holds a genuine grace handle and its wrapped value reappearing under the row, and removes nothing', async () => {
  const h = await fixture(), handle = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = new Uint8Array(12).fill(1), cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, handle, new TextEncoder().encode('00'.repeat(32))));
  const wrapped = new Uint8Array(12 + cipher.length); wrapped.set(iv); wrapped.set(cipher, 12);
  await change(h, KEYS_DB, [GRACE_STORE], tx => tx.objectStore(GRACE_STORE).put({ handle, wrapped: btoa(String.fromCharCode(...wrapped)) }, 'fathom-' + h.row.id));
  const before = await keyRows(h), remove = vi.spyOn(h.strings, 'removeItem'), retire = vi.spyOn(retireModule, 'retireDeviceSetupRemovalProfile'), slots = [...h.slots];
  await expect(h.cold()).rejects.toMatchObject({ cause: { reason: 'invalid-manifest' }, known: { wrapping: null, registry: false } });
  expect(remove).not.toHaveBeenCalled(); expect(retire).not.toHaveBeenCalled(); expect(await keyRows(h)).toEqual(before);
  expect(await h.db.profile(h.row.id)).toEqual(h.expected); expect([...h.slots]).toEqual(slots);
});
it('holds a handle back under the namespace once its method has gone', async () => {
  const h = await fixture('wrapping'); await change(h, KEYS_DB, [GRACE_STORE], tx => tx.objectStore(GRACE_STORE).put({ opaque: 'kept' }, 'fathom-' + h.row.id));
  const before = await keyRows(h); await expect(h.cold()).rejects.toMatchObject({ cause: { reason: 'unsupported-wrapping' }, known: { wrapping: null, registry: false } });
  expect(await keyRows(h)).toEqual(before); expect(await h.db.profile(h.row.id)).toEqual(h.expected);
});
it('stays refused for every caller but the removal: a proof that passes no finish sees what it always saw', async () => {
  for (const [after, reason] of [['keys', 'absent'], ['wrapping', 'unsupported-wrapping']] as const) {
    const h = await fixture(after), work = vi.fn(async () => undefined);
    await expect(withNativeDeviceSetupRemovalImageKey({ factory: h.ports.factory, profile: h.row.id, strings: h.strings, locks: h.base.locks, check() {}, work })).rejects.toMatchObject({ reason });
    expect(work).not.toHaveBeenCalled(); expect(await h.db.profile(h.row.id)).toEqual(h.expected);
  }
});
it('treats a missing global keys database as corruption and aborts creation rather than proving zero', async () => {
  const h = await fixture(); await new Promise<void>((resolve, reject) => { const request = h.ports.factory.deleteDatabase(KEYS_DB); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); });
  const before = await h.ports.factory.databases(), remove = vi.spyOn(h.strings, 'removeItem');
  await expect(h.cold()).rejects.toMatchObject({ cause: { reason: 'absent' }, known: { wrapping: null, registry: false } }); expect(await h.ports.factory.databases()).toEqual(before); expect(remove).not.toHaveBeenCalled(); expect(await h.db.profile(h.row.id)).toEqual(h.expected);
});
it('never recreates a missing permanent Store4 as cold ownership evidence', async () => {
  const h = await fixture(); await new Promise<void>((resolve, reject) => { const request = h.ports.factory.deleteDatabase(dbName(h.row.device)); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); });
  const before = await h.ports.factory.databases(), remove = vi.spyOn(h.strings, 'removeItem'); await expect(h.cold()).rejects.toMatchObject({ cause: { reason: 'absent' }, known: { wrapping: null, registry: false } });
  expect(await h.ports.factory.databases()).toEqual(before); expect(remove).not.toHaveBeenCalled(); expect(await h.db.profile(h.row.id)).toEqual(h.expected);
});
for (const variant of ['new-version', 'extra-store', 'values-index', 'grace-path'] as const) it('holds unsupported existing keys schema ' + variant + ' without repair or secret reads', async () => {
  const h = await fixture(); await new Promise<void>((resolve, reject) => { const request = h.ports.factory.deleteDatabase(KEYS_DB); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); });
  await new Promise<void>((resolve, reject) => {
    const request = h.ports.factory.open(KEYS_DB, variant === 'new-version' ? 2 : 1); request.onupgradeneeded = () => {
      const db = request.result, values = db.createObjectStore(VALUES_STORE); if (variant === 'values-index') values.createIndex('extra', 'opaque'); db.createObjectStore(GRACE_STORE, variant === 'grace-path' ? { keyPath: 'id' } : undefined); if (variant === 'extra-store') db.createObjectStore('foreign');
    };
    request.onsuccess = () => { request.result.close(); resolve(); }; request.onerror = () => reject(request.error);
  });
  const remove = vi.spyOn(h.strings, 'removeItem'), get = vi.spyOn(IDBObjectStore.prototype, 'get'); await expect(h.cold()).rejects.toMatchObject({ cause: { reason: 'unsupported-schema' }, known: { wrapping: null, registry: false } });
  expect(remove).not.toHaveBeenCalled(); expect(get.mock.instances.some(store => (store as IDBObjectStore).transaction.db.name === KEYS_DB)).toBe(false); expect(await h.db.profile(h.row.id)).toEqual(h.expected);
});
for (const suffix of ['pinSalt', 'bioCredential', 'unknown']) it('holds unknown cold wrapping ' + suffix + ' without removing or repairing any slot', async () => {
  const h = await fixture(); h.slots.set('fathom-' + h.row.id + '.' + suffix, 'kept'); const before = [...h.slots], remove = vi.spyOn(h.strings, 'removeItem');
  await expect(h.cold()).rejects.toMatchObject({ cause: { reason: 'unsupported-wrapping' }, known: { wrapping: null, registry: false } }); expect(remove).not.toHaveBeenCalled(); expect([...h.slots]).toEqual(before); expect(await h.db.profile(h.row.id)).toEqual(h.expected);
});
for (const stamp of [null, 'v1', 'unknown']) it('requires the actual permanent removing stamp ' + String(stamp), async () => {
  const h = await fixture(), name = 'fathom-' + h.row.id + '.deviceSetupIncarnation'; if (stamp === null) h.slots.delete(name); else h.slots.set(name, stamp);
  const before = [...h.slots]; await expect(h.cold()).rejects.toMatchObject({ cause: { reason: stamp === 'v1' ? 'absent' : 'unsupported-wrapping' }, known: { wrapping: null, registry: false } }); expect([...h.slots]).toEqual(before); expect(await h.db.profile(h.row.id)).toEqual(h.expected);
});
for (const field of ['profile', 'reservation', 'person', 'device', 'purpose', 'version', 'nativeVersion', 'bootstrapSha256'] as const) it('holds noncanonical or foreign cold Store4 ' + field + ' without touching its contents', async () => {
  const h = await fixture(), before = await shell(h);
  const value = field === 'profile' || field === 'reservation' ? 'aa'.repeat(16) : field === 'person' ? 'bb'.repeat(32) : field === 'device' ? h.row.device.slice(0, 16) + 'cc'.repeat(24) : field === 'version' || field === 'nativeVersion' ? 99 : 'foreign';
  const bad = { ...before, [field]: value };
  await change(h, dbName(h.row.device), [DEVICE_SETUP_REMOVAL_STORE], tx => tx.objectStore(DEVICE_SETUP_REMOVAL_STORE).put(bad, 'removed')); const remove = vi.spyOn(h.strings, 'removeItem');
  await expect(h.cold()).rejects.toMatchObject({ known: { wrapping: null, registry: false } }); expect(remove).not.toHaveBeenCalled(); expect(await shell(h)).toEqual(bad); expect(await h.db.profile(h.row.id)).toEqual(h.expected);
});
for (const variant of ['extra', 'wrong-key'] as const) it('rejects ' + variant + ' Store4 keys before fetching any row value', async () => {
  const h = await fixture(); await change(h, dbName(h.row.device), [DEVICE_SETUP_REMOVAL_STORE], tx => { const store = tx.objectStore(DEVICE_SETUP_REMOVAL_STORE); if (variant === 'wrong-key') store.delete('removed'); store.put({ opaque: 'kept' }, 'foreign'); });
  const get = vi.spyOn(IDBObjectStore.prototype, 'get'); await expect(h.cold()).rejects.toMatchObject({ known: { wrapping: null, registry: false } });
  expect(get.mock.instances.some(store => (store as IDBObjectStore).name === DEVICE_SETUP_REMOVAL_STORE)).toBe(false); expect(await h.db.profile(h.row.id)).toEqual(h.expected);
});
it('holds a native prefix alias before wrapping mutation or final registry cleanup', async () => {
  const h = await fixture(); await change(h, DEVICE_DB_NAME, ['profiles'], tx => tx.objectStore('profiles').put({ ...h.expected, id: 'aa'.repeat(16), person: 'bb'.repeat(32), device: h.row.device.slice(0, 16) + 'dd'.repeat(24) }));
  const before = await h.db.profiles(), remove = vi.spyOn(h.strings, 'removeItem'); await expect(h.cold()).rejects.toMatchObject({ cause: { reason: 'alias' }, known: { wrapping: null, registry: false } }); expect(remove).not.toHaveBeenCalled(); expect(await h.db.profiles()).toEqual(before);
});
it('does not repair a native plain-row reset at the cold intent boundary', async () => {
  const h = await fixture(), actual = intentModule.markDeviceSetupRemovalIntent;
  vi.spyOn(intentModule, 'markDeviceSetupRemovalIntent').mockImplementation(async args => { await change(h, DEVICE_DB_NAME, ['profiles'], tx => tx.objectStore('profiles').put(h.row)); return actual(args); });
  const remove = vi.spyOn(h.strings, 'removeItem'); await expect(h.cold()).rejects.toMatchObject({ cause: { reason: 'mismatch' }, known: { wrapping: null, registry: false } });
  expect(remove).not.toHaveBeenCalled(); expect(await h.db.profile(h.row.id)).toEqual(h.row);
});
it('refuses a copied actual Store proof before any wrapping effect', async () => {
  const h = await fixture(), actual = shellModule.withDeviceSetupRemovalShell, remove = vi.spyOn(h.strings, 'removeItem');
  vi.spyOn(shellModule, 'withDeviceSetupRemovalShell').mockImplementation((async options => actual({ ...options, work: view => options.work({ ...view }) })) as typeof actual);
  await expect(h.cold()).rejects.toMatchObject({ known: { wrapping: null, registry: false } }); expect(remove).not.toHaveBeenCalled(); expect(await h.db.profile(h.row.id)).toEqual(h.expected);
});
it('refuses a copied actual zero proof before any wrapping effect', async () => {
  const h = await fixture(), actual = zeroModule.withNativeDeviceSetupZeroKeys, remove = vi.spyOn(h.strings, 'removeItem');
  vi.spyOn(zeroModule, 'withNativeDeviceSetupZeroKeys').mockImplementation((async options => actual({ ...options, work: view => options.work({ ...view }) })) as typeof actual);
  await expect(h.cold()).rejects.toMatchObject({ known: { wrapping: null, registry: false } }); expect(remove).not.toHaveBeenCalled(); expect(await h.db.profile(h.row.id)).toEqual(h.expected);
});
for (const failure of [false, 0, '', undefined]) it('adopts actual wrapping removal before first falsy provider failure ' + String(failure), async () => {
  const h = await fixture(), actual = h.strings.removeItem; vi.spyOn(h.strings, 'removeItem').mockImplementation(name => { actual.call(h.strings, name); throw failure; });
  await expect(h.cold()).rejects.toMatchObject({ cause: failure, known: { wrapping: 'removed', registry: false } }); expect(h.slots.has('fathom-' + h.row.id + '.method')).toBe(false); expect(await h.db.profile(h.row.id)).toEqual(h.expected);
  vi.restoreAllMocks(); await expect(h.cold()).resolves.toMatchObject({ wrapping: 'already-removed', registry: true }); await removed(h);
});
for (const failure of [false, 0, '', undefined]) it('preserves first falsy wrapping failure through later existing-keys handle close failure ' + String(failure), async () => {
  const h = await fixture(), actual = h.strings.removeItem, close = IDBDatabase.prototype.close;
  vi.spyOn(h.strings, 'removeItem').mockImplementation(name => { actual.call(h.strings, name); throw failure; });
  const closing = vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) { close.call(this); if (this.name === KEYS_DB) throw Error('late existing-keys close'); });
  try { await expect(h.cold()).rejects.toMatchObject({ cause: failure, known: { wrapping: 'removed', registry: false } }); } finally { closing.mockRestore(); }
  expect(h.slots.has('fathom-' + h.row.id + '.method')).toBe(false); expect(await h.db.profile(h.row.id)).toEqual(h.expected);
});
for (const failure of [false, 0, '', undefined]) it('preserves first falsy wrapping failure through final actual profile release failure ' + String(failure), async () => {
  const h = await fixture(), actual = h.strings.removeItem, native = h.base.locks;
  vi.spyOn(h.strings, 'removeItem').mockImplementation(name => { actual.call(h.strings, name); throw failure; });
  const locks = { withLock: native.withLock.bind(native), async tryHold(name: string) { const hold = await native.tryHold(name); if (!hold) return null; return { release() { hold.release(); throw Error('late actual profile release'); } }; } };
  await expect(h.cold({ locks })).rejects.toMatchObject({ cause: failure, known: { wrapping: 'removed', registry: false } });
  const next = await native.tryHold(writerLockName(h.row.device)); expect(next).not.toBeNull(); next!.release(); expect(await h.db.profile(h.row.id)).toEqual(h.expected);
});
for (const failure of [false, 0, '', undefined]) it('credits irreversible cold registry completion before a later falsy native failure ' + String(failure), async () => {
  const h = await fixture(), actual = retireModule.retireDeviceSetupRemovalProfile; vi.spyOn(retireModule, 'retireDeviceSetupRemovalProfile').mockImplementation(async args => { await actual(args); throw failure; });
  await expect(h.cold()).rejects.toMatchObject({ cause: failure, known: { wrapping: 'removed', registry: true } }); await removed(h);
});
it('ignores a synthetic abort event while the native parent signal remains live', async () => {
  const h = await fixture(), scope = new OpeningScope(), actual = h.strings.removeItem;
  vi.spyOn(h.strings, 'removeItem').mockImplementation(name => { scope.signal.dispatchEvent(new Event('abort')); actual.call(h.strings, name); });
  await expect(h.cold({ scope })).resolves.toMatchObject({ registry: true }); await removed(h);
});
it('synchronously revokes final mutable metadata after native abort queued beyond the last delete ACK guard', async () => {
  const h = await fixture(), scope = new OpeningScope(), actual = IDBObjectStore.prototype.delete;
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, ...args) {
    const request = actual.apply(this, args); if (this.transaction.db.name === DEVICE_DB_NAME && this.name === 'profiles' && args[0] === h.row.id) request.addEventListener('success', () => queueMicrotask(() => scope.cancel())); return request;
  });
  await expect(h.cold({ scope })).rejects.toMatchObject({ cause: { name: 'AbortError' }, known: { wrapping: 'removed', registry: false } }); expect(await h.db.profile(h.row.id)).toEqual(h.expected); expect(await keyRows(h)).toEqual({ values: [], grace: [] });
});
it('revokes cold authority on an actual existing-keys database versionchange before registry cleanup', async () => {
  const h = await fixture(), actual = h.strings.removeItem; let upgrade: Promise<void> | null = null;
  vi.spyOn(h.strings, 'removeItem').mockImplementation(name => {
    actual.call(h.strings, name);
    upgrade = new Promise<void>((resolve, reject) => { const request = h.ports.factory.open(KEYS_DB, 2); request.onsuccess = () => { request.result.close(); resolve(); }; request.onerror = () => reject(request.error); });
    void upgrade.catch(() => {});
  });
  try { await expect(h.cold()).rejects.toMatchObject({ cause: { reason: 'retired' }, known: { wrapping: 'removed', registry: false } }); } finally { await upgrade; }
  expect(await h.db.profile(h.row.id)).toEqual(h.expected);
});
it('checks cancellation queued by actual profile release in the public cold handoff', async () => {
  const h = await fixture(), actual = h.base.locks; let lost = false;
  const locks = { withLock: actual.withLock.bind(actual), async tryHold(name: string) { const hold = await actual.tryHold(name); if (!hold) return null; return { release() { hold.release(); queueMicrotask(() => queueMicrotask(() => { lost = true; })); } }; } };
  await expect(h.cold({ locks, check() { if (lost) throw ''; } })).rejects.toMatchObject({ cause: '', known: { registry: true } }); await removed(h);
});
it('keeps the actual profile writer until an asynchronous release settles', async () => {
  const h = await fixture(), actual = h.base.locks, entered = deferred(), release = deferred(); let settled = false;
  const locks = { withLock: actual.withLock.bind(actual), async tryHold(name: string) { const hold = await actual.tryHold(name); if (!hold) return null; return { async release() { entered.resolve(); await release.promise; hold.release(); } }; } };
  const running = h.cold({ locks }); void running.then(() => { settled = true; }, () => { settled = true; });
  try { expect(await Promise.race([entered.promise.then(() => 'release'), running.then(() => 'returned', () => 'rejected')])).toBe('release'); await new Promise(resolve => setTimeout(resolve, 0)); expect(settled).toBe(false); expect(await actual.tryHold(writerLockName(h.row.device))).toBeNull(); } finally { release.resolve(); }
  await expect(running).resolves.toMatchObject({ registry: true }); await removed(h);
});
it('retains native zero and actual writer capacity through returned registry work after irreversible completion', async () => {
  const h = await fixture(), actual = retireModule.retireDeviceSetupRemovalProfile, entered = deferred(), release = deferred(); let settled = false, writerSettled = false;
  vi.spyOn(retireModule, 'retireDeviceSetupRemovalProfile').mockImplementation(async args => { await actual(args); entered.resolve(); await release.promise; });
  const running = h.cold(); void running.then(() => { settled = true; }, () => { settled = true; });
  let external: IDBDatabase | null = null, writer: Promise<void> | null = null;
  try {
    expect(await Promise.race([entered.promise.then(() => 'callback'), running.then(() => 'returned', () => 'rejected')])).toBe('callback');
    external = await open(h.ports.factory, KEYS_DB);
    writer = new Promise<void>((resolve, reject) => { const tx = external!.transaction(VALUES_STORE, 'readwrite'); tx.oncomplete = () => { writerSettled = true; resolve(); }; tx.onabort = () => reject(tx.error); tx.objectStore(VALUES_STORE).count(); });
    void writer.catch(() => {}); await new Promise(resolve => setTimeout(resolve, 0));
    expect(settled).toBe(false); expect(writerSettled).toBe(false); expect(await h.base.locks.tryHold(writerLockName(h.row.device))).toBeNull(); expect(await h.db.profile(h.row.id)).toBeNull();
  } finally { release.resolve(); }
  try { await expect(running).resolves.toMatchObject({ registry: true }); await writer; } finally { external?.close(); }
  expect(writerSettled).toBe(true); await removed(h);
});
it('finishes through the initial entry too, after a second stop in the retry', async () => {
  const h = await fixture(), actual = h.strings.removeItem;
  vi.spyOn(h.strings, 'removeItem').mockImplementation(name => { actual.call(h.strings, name); throw false; });
  await expect(h.run()).rejects.toMatchObject({ cause: false, known: { wrapping: 'removed', registry: false } }); vi.restoreAllMocks();
  await expect(h.run()).resolves.toMatchObject({ wrapping: 'already-removed', registry: true }); await removed(h);
});
it('holds a busy native profile writer before any key database access or wrapping mutation', async () => {
  const h = await fixture(), hold = await h.base.locks.tryHold(writerLockName(h.row.device)), open = vi.spyOn(h.ports.factory, 'open'), remove = vi.spyOn(h.strings, 'removeItem'); expect(hold).not.toBeNull();
  try { await expect(h.cold()).rejects.toMatchObject({ cause: { reason: 'busy' }, known: { wrapping: null, registry: false } }); expect(open.mock.calls.some(args => args[0] === KEYS_DB)).toBe(false); expect(remove).not.toHaveBeenCalled(); } finally { hold!.release(); }
});
