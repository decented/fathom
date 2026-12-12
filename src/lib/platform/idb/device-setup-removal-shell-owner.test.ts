import { IDBFactory, IDBDatabase, IDBObjectStore, type IDBTransaction } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { dbName } from '../../core/store/store';
import { DEVICE_SETUP_REMOVAL_STORE, deviceSetupAbsentStoreCommitment, withDeviceSetupRemovalShell,
  type DeviceSetupAbsentRemovalShell, type DeviceSetupRemovalShell, type DeviceSetupRemovalShellView } from './device-setup-removal-store';

const device = 'ab'.repeat(32), person = 'cd'.repeat(32);
afterEach(() => { vi.restoreAllMocks(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function open(factory: IDBFactory, version?: number, upgrade?: (db: IDBDatabase) => void) {
  return await new Promise<IDBDatabase>((resolve, reject) => { const request = factory.open(dbName(device), version); request.onupgradeneeded = () => upgrade?.(request.result); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
}
async function write(db: IDBDatabase, run: (store: IDBObjectStore) => void) {
  await new Promise<void>((resolve, reject) => { const tx = db.transaction(DEVICE_SETUP_REMOVAL_STORE, 'readwrite'); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); run(tx.objectStore(DEVICE_SETUP_REMOVAL_STORE)); });
}
async function probe(factory: IDBFactory) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = factory.open('shell-owner-probe', 1); request.onupgradeneeded = () => request.result.createObjectStore('probe'); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  try { await new Promise<void>((resolve, reject) => { const tx = db.transaction('probe', 'readonly'); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); tx.objectStore('probe').count(); }); } finally { db.close(); }
}
async function fixture(origin: 'existing' | 'absent' = 'absent') {
  const factory = new IDBFactory();
  const common = { version: 1 as const, profile: '12'.repeat(16), reservation: '34'.repeat(16), person, device, bootstrapSha256: '56'.repeat(32), keyManifestSha256: '78'.repeat(32), receiptSha256: '9a'.repeat(32) };
  const shell: DeviceSetupAbsentRemovalShell | DeviceSetupRemovalShell = origin === 'absent'
    ? { ...common, purpose: 'fathom-device-setup-removal-absent', nativeVersion: 0, imageSha256: deviceSetupAbsentStoreCommitment(device) }
    : { ...common, purpose: 'fathom-device-setup-removal', nativeVersion: 3, imageSha256: 'bc'.repeat(32) };
  const db = await open(factory, 4, db => db.createObjectStore(DEVICE_SETUP_REMOVAL_STORE).add(shell, 'removed')); db.close();
  const run = <T>(work: (view: DeviceSetupRemovalShellView) => Promise<T>, check = () => {}, expected = shell) => withDeviceSetupRemovalShell({ factory, shell: expected, check, work });
  return { factory, shell, run };
}
for (const origin of ['existing', 'absent'] as const) it('retains exact ' + origin + ' native4 proof without exposing native authority', async () => {
  const h = await fixture(origin), put = vi.spyOn(IDBObjectStore.prototype, 'put'), add = vi.spyOn(IDBObjectStore.prototype, 'add'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete'); let retained!: DeviceSetupRemovalShellView;
  expect(await h.run(async view => { retained = view; expect(Object.keys(view).sort()).toEqual(['check', 'signal']); expect(Object.isFrozen(view)).toBe(true); expect(view.signal.aborted).toBe(false); view.check(); return 42; })).toBe(42);
  expect(retained.signal.aborted).toBe(true); expect(() => retained.check()).toThrow(); expect(put).not.toHaveBeenCalled(); expect(add).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
});
it('blocks an actual raw Store writer until the entire child work settles', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(); let wrote = false;
  const running = h.run(async () => { entered.resolve(); await release.promise; return 42; }); void running.catch(() => {}); await entered.promise;
  const other = await open(h.factory), writing = write(other, store => { const request = store.put('late unknown', 'foreign'); request.onsuccess = () => { wrote = true; }; });
  try { await probe(h.factory); await new Promise(resolve => setTimeout(resolve, 0)); expect(wrote).toBe(false); } finally { release.resolve(); }
  await expect(running).resolves.toBe(42); await writing; expect(wrote).toBe(true); other.close();
});
for (const field of ['profile', 'reservation', 'person', 'device', 'bootstrapSha256', 'keyManifestSha256', 'receiptSha256', 'imageSha256'] as const) it('refuses actual changed shell binding ' + field + ' before child work', async () => {
  const h = await fixture(), db = await open(h.factory); try { await write(db, store => store.put({ ...h.shell, [field]: field === 'profile' || field === 'reservation' ? 'ef'.repeat(16) : 'ef'.repeat(32) }, 'removed')); } finally { db.close(); }
  const work = vi.fn(async () => {}); await expect(h.run(work)).rejects.toBeDefined(); expect(work).not.toHaveBeenCalled();
});
for (const alteration of ['extra-row', 'wrong-key', 'extra-field', 'wrong-purpose', 'negative-zero'] as const) it('refuses native4 shell lookalike ' + alteration, async () => {
  const h = await fixture(), db = await open(h.factory); try { await write(db, store => {
    if (alteration === 'extra-row') store.add(h.shell, 'foreign');
    else if (alteration === 'wrong-key') { store.delete('removed'); store.add(h.shell, 'foreign'); }
    else store.put(alteration === 'extra-field' ? { ...h.shell, extra: true } : alteration === 'wrong-purpose' ? { ...h.shell, purpose: 'foreign' } : { ...h.shell, nativeVersion: -0 }, 'removed');
  }); } finally { db.close(); }
  const work = vi.fn(async () => {}); await expect(h.run(work)).rejects.toBeDefined(); expect(work).not.toHaveBeenCalled();
});
for (const version of [1, 2, 3, 5]) it('holds existing native' + version + ' without migration', async () => {
  const h = await fixture(), factory = new IDBFactory(), db = await open(factory, version, db => db.createObjectStore('foreign').add('keep', 'row')); db.close(); const work = vi.fn(async () => {});
  await expect(withDeviceSetupRemovalShell({ factory, shell: h.shell, check() {}, work })).rejects.toMatchObject({ reason: 'unsupported-schema' }); expect(work).not.toHaveBeenCalled();
  const after = await open(factory); try { expect(after.version).toBe(version); expect([...after.objectStoreNames]).toEqual(['foreign']); } finally { after.close(); }
});
it('aborts actual missing creation and never invokes child work', async () => {
  const h = await fixture(), factory = new IDBFactory(), work = vi.fn(async () => {});
  await expect(withDeviceSetupRemovalShell({ factory, shell: h.shell, check() {}, work })).rejects.toMatchObject({ reason: 'absent' }); expect(work).not.toHaveBeenCalled(); expect(await factory.databases()).toEqual([]);
});
it('captures primitive shell bindings before native open and ignores later caller mutation', async () => {
  const h = await fixture(), expected = { ...h.shell }, actual = h.factory.open.bind(h.factory);
  vi.spyOn(h.factory, 'open').mockImplementation((...args) => { expected.receiptSha256 = 'ef'.repeat(32); return actual(...args); }); expect(await h.run(async () => 42, () => {}, expected)).toBe(42);
});
it('never invokes purpose getters or opens native storage for invalid descriptors', async () => {
  const h = await fixture(), expected = { ...h.shell }, getter = vi.fn(() => h.shell.purpose), opened = vi.spyOn(h.factory, 'open'); Object.defineProperty(expected, 'purpose', { enumerable: true, get: getter });
  await expect(h.run(async () => {}, () => {}, expected)).rejects.toMatchObject({ reason: 'invalid-context' }); expect(getter).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled();
});
it('retains actual child work after native versionchange and revokes its real signal first', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(); let signal!: AbortSignal, settled = false;
  const running = h.run(async view => { signal = view.signal; entered.resolve(); await release.promise; return 42; }); void running.then(() => { settled = true; }, () => { settled = true; }); await entered.promise;
  const upgrading = open(h.factory, 5); const upgraded = await upgrading;
  try { await probe(h.factory); expect(signal.aborted).toBe(true); expect(settled).toBe(false); } finally { release.resolve(); upgraded.close(); }
  await expect(running).rejects.toMatchObject({ reason: 'retired' });
});
for (const reason of [false, 0, '', undefined]) it('retains first falsy callback failure through native close: ' + String(reason), async () => {
  const h = await fixture(), actual = IDBDatabase.prototype.close;
  vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) { actual.call(this); throw new Error('close failed'); });
  await expect(h.run(async () => { throw reason; })).rejects.toBe(reason);
});
it('checks cancellation queued by actual final native close at the public handoff', async () => {
  const h = await fixture(), actual = IDBDatabase.prototype.close; let cancelled = false;
  vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) { actual.call(this); queueMicrotask(() => { cancelled = true; }); });
  await expect(h.run(async () => 42, () => { if (cancelled) throw false; })).rejects.toBe(false);
});
it('bounds the actual readonly keepalive pump and still drains the child callback', async () => {
  const h = await fixture(), release = deferred(), actual = IDBObjectStore.prototype.count; let counts = 0, childDone = false;
  vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(function (this: IDBObjectStore, ...args) { if (this.name === DEVICE_SETUP_REMOVAL_STORE && ++counts === 65538) release.resolve(); return actual.apply(this, args); });
  await expect(h.run(async view => { view.signal.addEventListener('abort', () => release.resolve()); await release.promise; childDone = true; return 42; })).rejects.toMatchObject({ reason: 'scope-too-large' });
  expect(childDone).toBe(true); expect(counts).toBeLessThanOrEqual(65536);
});
for (const alteration of ['index', 'auto-increment'] as const) it('rejects a physically noncanonical shell schema ' + alteration, async () => {
  const h = await fixture(), factory = new IDBFactory(), db = await open(factory, 4, db => { const store = db.createObjectStore(DEVICE_SETUP_REMOVAL_STORE, alteration === 'auto-increment' ? { autoIncrement: true } : undefined); if (alteration === 'index') store.createIndex('foreign', 'profile'); store.add(h.shell, 'removed'); }); db.close();
  const work = vi.fn(async () => {}); await expect(withDeviceSetupRemovalShell({ factory, shell: h.shell, check() {}, work })).rejects.toMatchObject({ reason: 'unsupported-schema' }); expect(work).not.toHaveBeenCalled();
});
it('revokes its real signal synchronously before returning a failed ownership check', async () => {
  const h = await fixture(); let cancelled = false, immediately = false;
  await expect(h.run(async view => { cancelled = true; try { view.check(); } catch { /* retain first falsy */ } immediately = view.signal.aborted; return 42; }, () => { if (cancelled) throw 0; })).rejects.toBe(0); expect(immediately).toBe(true);
});
it('revokes the genuine Store proof signal even when its public aborted property is shadowed', async () => {
  const h = await fixture(), aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!, getter = vi.fn(() => { throw false; }); let cancelled = false, observed = false;
  await expect(h.run(async view => { Object.defineProperty(view.signal, 'aborted', { configurable: true, get: getter }); cancelled = true; try { view.check(); } catch { /* first logical cause is zero */ } observed = aborted.call(view.signal) as boolean; }, () => { if (cancelled) throw 0; })).rejects.toBe(0);
  expect(observed).toBe(true); expect(getter).not.toHaveBeenCalled();
});
