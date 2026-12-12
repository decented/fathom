import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { OpeningScope } from '../../core/opening';
import { inProcessLocks, type KeyStore } from '../../core/ports';
import { profileKeyStore } from './keystore';
import { memoryGraceSlots } from './keystore-storage';
const profile = 'a'.repeat(32), cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function harness() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const idb = new IDBFactory(), locks = inProcessLocks(), map = new Map<string, string>();
  const strings = { get length() { return map.size; }, key: (index: number) => [...map.keys()][index] ?? null, getItem: (name: string) => map.get(name) ?? null,
    setItem(name: string, value: string) { map.set(name, value); }, removeItem(name: string) { map.delete(name); } };
  const grace = memoryGraceSlots(), config = { idb, locks, strings, grace, profileId: profile, rp: { rpId: 'fathom.test', rpName: 'Fathom' } };
  const keys = profileKeyStore(config);
  await keys.withFreshDeviceSetupKey(new Uint8Array(32).fill(7), async scope => { await scope.put('device-setup:bootstrap', new Uint8Array([4, 5])); scope.preserve(); }, () => {});
  const logical = new OpeningScope();
  cleanup.push(() => { keys.lock(); logical.cancel(); });
  return { keys, locks, logical, peer: () => profileKeyStore(config), run: (inspect: (scope: KeyStore) => Promise<void>, commit: (check: () => void) => Promise<void>, check = () => logical.check()) => keys.withExistingDeviceSetupRetirement({ inspect, commit, check }) };
}
for (const operation of ['get', 'put', 'delete'] as const) it(`retires retained admission ${operation} synchronously before the private commit can dispatch`, async () => {
  const h = await harness(), retained: { value: KeyStore | null } = { value: null }, put = vi.spyOn(IDBObjectStore.prototype, 'put'); let dispatched = false;
  await expect(h.run(async scope => { retained.value = scope; expect(await scope.get('device-setup:bootstrap')).toEqual(new Uint8Array([4, 5])); }, async check => {
    const scope = retained.value!;
    const rejected = operation === 'get' ? scope.get('device-setup:bootstrap') : operation === 'put' ? scope.put('forbidden', new Uint8Array([9])) : scope.delete('device-setup:bootstrap');
    void rejected.catch(() => {}); check(); dispatched = true;
  })).rejects.toMatchObject({ name: 'DeviceSetupExistingKeyHeld' });
  expect(dispatched).toBe(false); expect(put).not.toHaveBeenCalled();
});
for (const operation of ['put', 'delete'] as const) it(`refuses caught readonly admission ${operation} before private commit`, async () => {
  const h = await harness(), commit = vi.fn(async () => {}), put = vi.spyOn(IDBObjectStore.prototype, 'put'), encrypt = vi.spyOn(crypto.subtle, 'encrypt');
  await expect(h.run(async scope => { const rejected = operation === 'put' ? scope.put('forbidden', new Uint8Array([9])) : scope.delete('device-setup:bootstrap'); void rejected.catch(() => {}); }, commit)).rejects.toMatchObject({ name: 'DeviceSetupExistingKeyHeld' });
  expect(commit).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled(); expect(encrypt).not.toHaveBeenCalled();
});
it('physically drains abandoned admission decrypt before Store commit and preserves falsy cancellation', async () => {
  const h = await harness(), entered = deferred(), release = deferred(), decrypt = crypto.subtle.decrypt.bind(crypto.subtle), commit = vi.fn(async () => {}); let revoked = false, settled = false;
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => { const value = await decrypt(...args); if (value.byteLength === 2) { entered.resolve(); await release.promise; } return value; });
  const running = h.run(async scope => { void scope.get('device-setup:bootstrap').catch(() => {}); await entered.promise; }, commit, () => { if (revoked) throw 0; });
  void running.then(() => { settled = true; }, () => { settled = true; }); await entered.promise; await new Promise(resolve => setImmediate(resolve));
  try { revoked = true; expect(settled).toBe(false); expect(commit).not.toHaveBeenCalled(); expect(await h.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull(); }
  finally { release.resolve(); }
  await expect(running).rejects.toBe(0); expect(commit).not.toHaveBeenCalled();
});
it('keeps a competing actual key writer queued until the exact Store commit promise physically settles', async () => {
  const h = await harness(), peer = h.peer(), entered = deferred(), release = deferred(), trace: string[] = []; let settled = false;
  const running = h.run(async scope => { expect(await scope.get('device-setup:bootstrap')).toEqual(new Uint8Array([4, 5])); }, async check => { entered.resolve(); await release.promise; check(); trace.push('store-terminal'); });
  void running.then(() => { settled = true; }, () => { settled = true; }); await entered.promise;
  const writer = peer.withExistingDeviceSetupKey(async scope => { trace.push('key-write'); await scope.put('epoch:next', new Uint8Array(32).fill(9)); }, () => {});
  await new Promise(resolve => setImmediate(resolve));
  try { expect(settled).toBe(false); expect(trace).toEqual([]); expect(await h.locks.tryHold('fathom-keystore-' + profile)).toBeNull(); expect(await h.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull(); }
  finally { release.resolve(); await Promise.allSettled([running, writer]); }
  await running; await writer; expect(trace).toEqual(['store-terminal', 'key-write']); expect(h.keys.isLocked()).toBe(true); expect(peer.isLocked()).toBe(true);
});
it('captures commit getter cancellation before any actual protected decrypt or Store callback', async () => {
  const h = await harness(), decrypt = vi.spyOn(crypto.subtle, 'decrypt'), commit = vi.fn(async () => {});
  await expect(h.keys.withExistingDeviceSetupRetirement({ inspect: async () => {}, get commit() { h.logical.cancel(); return commit; }, check: () => h.logical.check() })).rejects.toMatchObject({ name: 'AbortError' });
  expect(commit).not.toHaveBeenCalled(); expect(decrypt).not.toHaveBeenCalled(); expect(h.keys.isLocked()).toBe(true);
});
