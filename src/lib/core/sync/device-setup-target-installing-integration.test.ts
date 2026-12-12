import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../../test/fixtures/device-setup-pair';
import { verifySignedEvent } from '../events/event';
import { parseWire, wireJson } from '../events/wire';
import { createMetaVault, DEVICE_SETUP_META_PREFIX, metaKeyName } from '../keys/meta-seal';
import { rootKeyName } from '../keys/keyring';
import { OpeningScope } from '../opening';
import { dbName, META } from '../store/store';
import { DeviceSetupProtectedRead } from './device-setup-protected-read';
import { DeviceSetupReads, loadDeviceSetupMetadata } from './device-setup-store';
import { deriveDeviceSetupTargetBasis } from './device-setup-target-basis';
import { createDeviceSetupMetadata } from './device-setup-metadata';
import { captureDeviceSetupTargetInstalling, prepareDeviceSetupTargetInstalling } from './device-setup-target-installing';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
it('persists actual source-to-target proved installation intent with immutable hello chunks and no protected root/family write', async () => {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
  const target = await h.target(issued.qr), accepted = await h.source.acceptDeviceSetupSourceHello(target.original.wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
  const bound = await h.source.confirmDeviceSetupSource(accepted.candidate); if (bound.kind !== 'bound') throw Error('fixture binding');
  const staged = await h.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw Error('fixture staging');
  const incoming = (await h.sourceStore.events()).filter(row => row.kind === 4460 || row.kind === 1059 && verifySignedEvent(parseWire(row.wire))!.tags.some(tag => tag[0] === 'p' && tag[1] === target.device.pubkey));
  await target.store.commit({ events: { put: incoming.map(row => ({ ...row, authored: false, imported: true })) } });
  const scope = new OpeningScope(), rawMeta = await target.keys.get(metaKeyName); if (!rawMeta) throw Error('fixture meta');
  const vault = createMetaVault(rawMeta, h.ports.rng), codec = createDeviceSetupMetadata({ device: target.device, person: target.row.person, vault, scope, check() {} });
  cleanup.push(() => { scope.cancel(); vault.wipe(); rawMeta.fill(0); });
  const reads = new DeviceSetupReads(target.store, scope, () => {}), reader = new DeviceSetupProtectedRead({ source: target.keys, reads, scope, check() {} });
  const allocated: Uint8Array[] = []; cleanup.push(async () => { await reader.close(); await reads.drain(); for (const bytes of allocated) bytes.fill(0); });
  const put = vi.spyOn(target.keys, 'put'), rows = await target.store.readAll(), barriers = await target.store.deletedRows();
  await h.locks.withLock('fathom-write-' + dbName(target.device.pubkey), async () => {
    const basis = await deriveDeviceSetupTargetBasis({ qr: issued.qr, originalChain: h.s.fx.recordEvents.map(wireJson), device: target.device,
      person: target.row.person, rawStore: target.store, reads, negativeKeyFor: () => null, protectedReader: reader, scope, check() {} });
    expect(basis.digest).toBe(bound.frontier);
    const loaded = await loadDeviceSetupMetadata(reads, codec); for (const entry of loaded.journals) allocated.push(...entry.proofs.values());
    const oldNames = await target.store.metaNames(DEVICE_SETUP_META_PREFIX, 8192), old = new Map(await Promise.all(oldNames.names.map(async name => [name, await target.store.meta(name)] as const)));
    const prepared = prepareDeviceSetupTargetInstalling({ loaded, reads, expected: { profile: target.row.id, reservation: target.row.deviceSetup! }, basis, codec, check() {} });
    expect(put).not.toHaveBeenCalled(); await target.store.commit({ meta: prepared.meta });
    const after = await loadDeviceSetupMetadata(reads, codec); for (const entry of after.journals) allocated.push(...entry.proofs.values());
    const installing = captureDeviceSetupTargetInstalling({ stored: after.journals[0]!, expected: { profile: target.row.id, reservation: target.row.deviceSetup! }, codec, check() {} });
    expect(installing.chain.wires).toEqual(basis.chain.wires); expect(installing.basis.recipientBinding).toBe(bound.fact); expect(installing.basis.frontierDigest).toBe(bound.frontier);
    const journalName = codec.journalName(installing.journal.ceremony, 'target');
    expect(old.size).toBeGreaterThan(2); for (const [name, value] of old) if (name !== journalName) expect(await target.store.meta(name)).toBe(value);
    for (const root of basis.frontier) expect(await target.keys.get(rootKeyName(root.vault, root.fp))).toBeNull();
  });
  expect(await target.store.readAll()).toEqual(rows); expect(await target.store.deletedRows()).toEqual(barriers); expect(put).not.toHaveBeenCalled();
  expect(await target.store.meta(META.familyId)).toBeNull(); expect((await h.db.profile(target.row.id))!.deviceSetup).toBe(target.row.deviceSetup);
});
