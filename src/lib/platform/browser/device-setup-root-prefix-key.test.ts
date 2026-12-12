import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { toHex, utf8 } from '../../core/bytes';
import { rootKeyName, rootsIndexName } from '../../core/keys/keyring';
import { rootFingerprint } from '../../core/keys/vault';
import { OpeningScope } from '../../core/opening';
import { inProcessLocks, type KeyStore } from '../../core/ports';
import { memoryStore } from '../../core/store/memory';
import { DeviceSetupReads } from '../../core/sync/device-setup-store';
import { profileKeyStore } from './keystore';
import { memoryGraceSlots } from './keystore-storage';
const profile = 'a'.repeat(32), cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function harness() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const idb = new IDBFactory(), locks = inProcessLocks(), map = new Map<string, string>();
  const strings = { get length() { return map.size; }, key: (index: number) => [...map.keys()][index] ?? null, getItem: (name: string) => map.get(name) ?? null,
    setItem(name: string, value: string) { map.set(name, value); }, removeItem(name: string) { map.delete(name); } };
  const keys = profileKeyStore({ idb, locks, strings, grace: memoryGraceSlots(), profileId: profile, rp: { rpId: 'fathom.test', rpName: 'Fathom' } });
  await keys.withFreshDeviceSetupKey(new Uint8Array(32).fill(7), async scope => { await scope.put('device-setup:bootstrap', new Uint8Array([4, 5])); scope.preserve(); }, () => {});
  const resources = new OpeningScope(), logical = new OpeningScope(), store = memoryStore(), reads = new DeviceSetupReads(store, resources, () => {});
  const bytes = new Uint8Array(32).fill(1), roots = [{ vault: '11'.repeat(16), fp: rootFingerprint(toHex(bytes)), bytes }];
  cleanup.push(async () => { keys.lock(); logical.cancel(); resources.cancel(); await reads.drain(); store.close(); bytes.fill(0); });
  return { keys, locks, reads, roots, logical, run: (inspect: (scope: KeyStore) => Promise<typeof roots>, check = () => logical.check()) => keys.withExistingDeviceSetupRootPrefix({ inspect, reads, scope: logical, check }) };
}
for (const operation of ['put', 'delete'] as const) it(`synchronously refuses caught admission ${operation} before any exact prefix write`, async () => {
  const h = await harness(), put = vi.spyOn(IDBObjectStore.prototype, 'put'), encrypt = vi.spyOn(crypto.subtle, 'encrypt');
  await expect(h.run(async scope => {
    const rejected = operation === 'put' ? scope.put('forbidden', new Uint8Array([9])) : scope.delete('device-setup:bootstrap'); void rejected.catch(() => {});
    await expect(scope.get('device-setup:bootstrap')).rejects.toMatchObject({ name: 'DeviceSetupExistingKeyHeld' }); return h.roots;
  })).rejects.toMatchObject({ attemptedWrites: 0, cause: { name: 'DeviceSetupExistingKeyHeld' } });
  expect(put).not.toHaveBeenCalled(); expect(encrypt).not.toHaveBeenCalled();
});
it('keeps a captured admission view permanently read-only during private prefix-audit decryption', async () => {
  const h = await harness(), root = h.roots[0]!, index = rootsIndexName(root.vault);
  await h.keys.withExistingDeviceSetupKey(scope => scope.put(index, utf8('[]')), () => {});
  let captured: KeyStore | null = null, attempted = false; const decrypt = crypto.subtle.decrypt.bind(crypto.subtle), put = vi.spyOn(IDBObjectStore.prototype, 'put');
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => {
    const value = await decrypt(...args), aad = (args[0] as AesGcmParams).additionalData;
    if (captured && aad && new TextDecoder().decode(aad).endsWith('|' + index)) { attempted = true; void captured.put('epoch:forbidden', new Uint8Array(32)).catch(() => {}); }
    return value;
  });
  await expect(h.run(async scope => { captured = scope; return h.roots; })).rejects.toMatchObject({ attemptedWrites: 0, cause: { name: 'DeviceSetupExistingKeyHeld' } });
  expect(attempted).toBe(true); expect(put).not.toHaveBeenCalled(); captured = null;
  await h.keys.withExistingDeviceSetupReadKey(async scope => { expect(await scope.get('epoch:forbidden')).toBeNull(); expect(await scope.get(rootKeyName(root.vault, root.fp))).toBeNull(); }, () => {});
});
it('drains an abandoned actual admission decrypt before any prefix write and preserves its falsy cancellation', async () => {
  const h = await harness(), entered = deferred(), finish = deferred(), decrypt = crypto.subtle.decrypt.bind(crypto.subtle); let revoked = false, settled = false, decryptPending = false, overtook = false;
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => { const value = await decrypt(...args); if (value.byteLength === 2) { decryptPending = true; entered.resolve(); await finish.promise; decryptPending = false; } return value; });
  const get = IDBObjectStore.prototype.get;
  vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function(this: IDBObjectStore, ...args) {
    if (this.name === 'values' && typeof args[0] === 'string' && args[0].includes('/roots:') && decryptPending) overtook = true;
    return get.apply(this, args);
  });
  const put = vi.spyOn(IDBObjectStore.prototype, 'put'), running = h.run(async scope => { void scope.get('device-setup:bootstrap').catch(() => {}); await entered.promise; return h.roots; }, () => { if (revoked) throw 0; });
  void running.then(() => { settled = true; }, () => { settled = true; }); await entered.promise; await new Promise(resolve => setImmediate(resolve)); revoked = true;
  try { expect(settled).toBe(false); expect(await h.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull(); expect(put).not.toHaveBeenCalled(); } finally { finish.resolve(); }
  await expect(running).rejects.toMatchObject({ attemptedWrites: 0, acknowledgedWrites: 0, cause: 0 }); expect(put).not.toHaveBeenCalled(); expect(overtook).toBe(false);
});
it('owns the admitted frontier before awaiting abandoned reads and writes only its original exact bytes', async () => {
  const h = await harness(), entered = deferred(), finish = deferred(), decrypt = crypto.subtle.decrypt.bind(crypto.subtle), original = new Uint8Array(h.roots[0]!.bytes);
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => { const value = await decrypt(...args); if (value.byteLength === 2) { entered.resolve(); await finish.promise; } return value; });
  const running = h.run(async scope => { void scope.get('device-setup:bootstrap').catch(() => {}); await entered.promise; return h.roots; });
  await entered.promise; await new Promise(resolve => setImmediate(resolve)); h.roots[0]!.bytes.fill(42); finish.resolve();
  expect(await running).toEqual({ attemptedWrites: 2, acknowledgedWrites: 2 });
  await h.keys.withExistingDeviceSetupReadKey(async scope => { expect(await scope.get(rootKeyName(h.roots[0]!.vault, h.roots[0]!.fp))).toEqual(original); }, () => {}); original.fill(0);
});
for (const mutation of ['negative-key', 'raw-root'] as const) it(`refuses reentrant ${mutation} writes during actual private index encryption before native dispatch`, async () => {
  const h = await harness(), encrypt = crypto.subtle.encrypt.bind(crypto.subtle), root = h.roots[0]!; let captured: KeyStore | null = null, attempted = false;
  const put = vi.spyOn(IDBObjectStore.prototype, 'put');
  vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args) => {
    const value = await encrypt(...args), aad = (args[0] as AesGcmParams).additionalData;
    if (captured && aad && new TextDecoder().decode(aad).endsWith('|' + rootsIndexName(root.vault))) {
      attempted = true; void captured.put(mutation === 'raw-root' ? rootKeyName(root.vault, root.fp) : 'epoch:forbidden', root.bytes).catch(() => {});
    }
    return value;
  });
  await expect(h.run(async scope => { captured = scope; return h.roots; })).rejects.toMatchObject({ attemptedWrites: 1, acknowledgedWrites: 0, cause: { name: 'DeviceSetupExistingKeyHeld' } });
  expect(attempted).toBe(true); expect(put).not.toHaveBeenCalled(); captured = null;
  await h.keys.withExistingDeviceSetupReadKey(async scope => { expect(await scope.get(rootKeyName(root.vault, root.fp))).toBeNull(); expect(await scope.get(rootsIndexName(root.vault))).toBeNull(); }, () => {});
});
