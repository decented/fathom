import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../../test/fixtures/device-setup-pair';
import { fromHex, utf8 } from '../bytes';
import { rootKeyName, rootsIndexName } from '../keys/keyring';
import { rootFingerprint } from '../keys/vault';
import { OpeningScope } from '../opening';
import { memoryKeyStore, type KeyStore } from '../ports';
import { memoryStore } from '../store/memory';
import { META } from '../store/store';
import { DeviceSetupReads } from './device-setup-store';
import { DeviceSetupProtectedRead } from './device-setup-protected-read';
import { inspectDeviceSetupTargetRootOverlap } from './device-setup-target-overlap';

const VAULT = '11'.repeat(16), ROOT = '42'.repeat(32), FP = rootFingerprint(ROOT), cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function harness(source: KeyStore = memoryKeyStore()) {
  const scope = new OpeningScope(), store = memoryStore(), reads = new DeviceSetupReads(store, scope, () => {}), reader = new DeviceSetupProtectedRead({ source, reads, scope, check() {} });
  const bytes = fromHex(ROOT, 32), frontier = [{ vault: VAULT, fp: FP, bytes }]; cleanup.push(async () => { await reader.close(); scope.cancel(); bytes.fill(0); await store.close(); });
  return { source, scope, reads, reader, frontier, run: () => inspectDeviceSetupTargetRootOverlap({ frontier, reader, scope, check() {} }) };
}
for (const indexed of [false, true]) for (const present of [false, true]) it(`observes exact indexed=${indexed}/present=${present} separately without changing either protected value`, async () => {
  const h = harness(); if (indexed) await h.source.put(rootsIndexName(VAULT), utf8(JSON.stringify([FP]))); if (present) await h.source.put(rootKeyName(VAULT, FP), fromHex(ROOT, 32));
  const put = vi.spyOn(h.source, 'put'), remove = vi.spyOn(h.source, 'delete');
  expect(await h.run()).toEqual([{ vault: VAULT, fp: FP, indexed, present }]); expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
  expect(await h.source.get(rootsIndexName(VAULT))).toEqual(indexed ? utf8(JSON.stringify([FP])) : null); expect(await h.source.get(rootKeyName(VAULT, FP))).toEqual(present ? fromHex(ROOT, 32) : null);
  expect(h.frontier[0]!.bytes).toEqual(fromHex(ROOT, 32));
});
for (const malformed of [new Uint8Array([0xc3, 0x28]), new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('[]')]), utf8('{}'), utf8('[null]')]) it(`refuses malformed or lossy root index ${Array.from(malformed).slice(0, 4)}`, async () => {
  const h = harness(); await h.source.put(rootsIndexName(VAULT), malformed); await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-local-state' });
  expect(await h.source.get(rootsIndexName(VAULT))).toEqual(malformed);
});
it('refuses unknown indexed history rather than silently deleting or omitting it', async () => {
  const h = harness(), other = rootFingerprint('43'.repeat(32)); await h.source.put(rootsIndexName(VAULT), utf8(JSON.stringify([FP, other])));
  await expect(h.run()).rejects.toMatchObject({ reason: 'history-not-ready' }); expect(await h.source.get(rootsIndexName(VAULT))).toEqual(utf8(JSON.stringify([FP, other])));
});
it('distinguishes a conflicting indexed root prefix from missing authenticated history', async () => {
  const h = harness(), other = FP.slice(0, 8) + (FP.slice(8) === '0'.repeat(56) ? '1' : '0').repeat(56), get = vi.spyOn(h.source, 'get');
  await h.source.put(rootsIndexName(VAULT), utf8(JSON.stringify([other]))); await expect(h.run()).rejects.toMatchObject({ reason: 'key-conflict' }); expect(get).toHaveBeenCalledTimes(1);
});
it('counts every duplicate index occurrence before deduplication across the whole expected frontier', async () => {
  const h = harness(), frontier = Array.from({ length: 55 }, (_, index) => ({ vault: index.toString(16).padStart(32, '0'), fp: FP, bytes: fromHex(ROOT, 32) }));
  cleanup.push(() => { for (const root of frontier) root.bytes.fill(0); });
  for (const root of frontier) await h.source.put(rootsIndexName(root.vault), utf8(JSON.stringify(Array.from({ length: 300 }, () => FP))));
  const get = vi.spyOn(h.source, 'get');
  await expect(inspectDeviceSetupTargetRootOverlap({ frontier, reader: h.reader, scope: h.scope, check() {} })).rejects.toMatchObject({ reason: 'scope-too-large' });
  expect(get).toHaveBeenCalledTimes(55); expect(get.mock.calls.every(([name]) => name.startsWith('roots:'))).toBe(true);
});
it('refuses excessive permitted vaults before any protected provider read', async () => {
  const h = harness(), frontier = Array.from({ length: 65 }, (_, index) => ({ vault: index.toString(16).padStart(32, '0'), fp: FP, bytes: fromHex(ROOT, 32) }));
  cleanup.push(() => { for (const root of frontier) root.bytes.fill(0); }); const get = vi.spyOn(h.source, 'get');
  await expect(inspectDeviceSetupTargetRootOverlap({ frontier, reader: h.reader, scope: h.scope, check() {} })).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(get).not.toHaveBeenCalled();
});
it('refuses protected bytes disagreeing with the exact full expected fingerprint', async () => {
  const h = harness(); await h.source.put(rootKeyName(VAULT, FP), fromHex('43'.repeat(32), 32)); await expect(h.run()).rejects.toMatchObject({ reason: 'key-conflict' });
  expect(await h.source.get(rootKeyName(VAULT, FP))).toEqual(fromHex('43'.repeat(32), 32));
});
it('owns expected root bytes before the first actual provider can mutate caller input', async () => {
  const source = memoryKeyStore(), h = harness(source), original = source.get.bind(source); await source.put(rootKeyName(VAULT, FP), fromHex(ROOT, 32));
  vi.spyOn(source, 'get').mockImplementation(async name => { h.frontier[0]!.bytes.fill(0); return original(name); });
  expect(await h.run()).toEqual([{ vault: VAULT, fp: FP, indexed: false, present: true }]);
});
it('rejects expected metadata accessors and invalid fingerprint material before protected provider dispatch', async () => {
  const h = harness(), get = vi.spyOn(h.source, 'get'), accessor = vi.fn(() => VAULT);
  Object.defineProperty(h.frontier[0], 'vault', { get: accessor }); await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-local-state' });
  expect(accessor).not.toHaveBeenCalled(); expect(get).not.toHaveBeenCalled();
  const other = harness(); other.frontier[0]!.bytes.fill(0); const anotherGet = vi.spyOn(other.source, 'get');
  await expect(other.run()).rejects.toMatchObject({ reason: 'key-conflict' }); expect(anotherGet).not.toHaveBeenCalled();
});
it('observes an actual encrypted pending target prefix without opening a family or clearing its registry gate', async () => {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
  const target = await h.target(issued.qr), vault = h.s.fx.vaults.mum, fp = rootFingerprint(vault.root), bytes = fromHex(vault.root, 32);
  const scope = new OpeningScope(), reads = new DeviceSetupReads(target.store, scope, () => {}), reader = new DeviceSetupProtectedRead({ source: target.keys, reads, scope, check() {} });
  cleanup.push(async () => { await reader.close(); scope.cancel(); bytes.fill(0); });
  const run = () => inspectDeviceSetupTargetRootOverlap({ frontier: [{ vault: vault.vaultId, fp, bytes }], reader, scope, check() {} });
  await target.keys.put(rootsIndexName(vault.vaultId), utf8(JSON.stringify([fp])));
  expect(await run()).toEqual([{ vault: vault.vaultId, fp, indexed: true, present: false }]);
  await target.keys.put(rootKeyName(vault.vaultId, fp), bytes); expect(await run()).toEqual([{ vault: vault.vaultId, fp, indexed: true, present: true }]);
  expect(await target.store.meta(META.familyId)).toBeNull(); expect(await target.store.meta(META.anchor)).toBeNull(); expect((await h.db.profile(target.row.id))?.deviceSetup).toBe(target.row.deviceSetup);
});
