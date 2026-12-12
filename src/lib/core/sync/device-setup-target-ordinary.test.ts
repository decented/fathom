import { IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../../test/fake-signer';
import { deviceSetupPairFixture } from '../../../../test/fixtures/device-setup-pair';
import { prepareDeviceSetupTargetInstallation } from '../../app/device-setup-target-inspect';
import { installDeviceSetupTargetRoots } from '../../app/device-setup-target-install';
import { writerLockName } from '../../app/key-names';
import { withExistingDeviceSetupJournalStore, withExistingDeviceSetupStore } from '../../platform/idb/device-setup-existing-store';
import { verifySignedEvent } from '../events/event';
import { readFactTags } from '../events/fact-event';
import { openFact, sealFact } from '../events/seal';
import { parseWire, wireJson } from '../events/wire';
import { utf8 } from '../bytes';
import { createMetaVault, metaKeyName } from '../keys/meta-seal';
import { epochKeyName, rootKeyName, rootsIndexName } from '../keys/keyring';
import { epochSetName } from '../keys/epoch-set';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { OpeningScope } from '../opening';
import { insecureSeededRng, type KeyStore } from '../ports';
import { dbName, META } from '../store/store';
import { createDeviceSetupMetadata } from './device-setup-metadata';
import { DeviceSetupProtectedRead } from './device-setup-protected-read';
import { DeviceSetupReads, loadDeviceSetupMetadata } from './device-setup-store';
import { captureDeviceSetupTargetInstalling } from './device-setup-target-installing';
import { deriveDeviceSetupTargetOrdinaryBasis } from './device-setup-target-ordinary';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function harness(install = true) {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue'); const target = await h.target(issued.qr);
  const accepted = await h.source.acceptDeviceSetupSourceHello(target.original.wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
  const bound = await h.source.confirmDeviceSetupSource(accepted.candidate); if (bound.kind !== 'bound') throw Error('fixture bind');
  const staged = await h.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw Error('fixture stage');
  const incoming = (await h.sourceStore.events()).filter(row => row.kind === 4460 || row.kind === 1059 && verifySignedEvent(parseWire(row.wire))!.tags.some(tag => tag[0] === 'p' && tag[1] === target.device.pubkey));
  await target.store.commit({ events: { put: incoming.map(row => ({ ...row, authored: false, imported: true })) } }); target.keys.lock();
  const scope = new OpeningScope(); cleanup.push(() => scope.cancel()); const signer = fakeSigner({ key: h.s.fx.people.mum.key, clock: h.clock });
  await prepareDeviceSetupTargetInstallation({ db: h.db, locks: h.locks, rng: h.ports.rng, signer, keyStoreFor: h.keyStoreFor,
    withStore: (device, work, check) => withExistingDeviceSetupJournalStore({ factory: h.factory, device, work, check }) }, target.row.id, target.row.deviceSetup!, h.s.fx.recordEvents.map(wireJson), { scope, check() {} });
  if (install) await installDeviceSetupTargetRoots({ db: h.db, locks: h.locks, signer, keyStoreFor: h.keyStoreFor,
    withStore: (device, work, check) => withExistingDeviceSetupStore({ factory: h.factory, device, work, check }) }, target.row.id, target.row.deviceSetup!, { scope, check() {} });
  const keys = h.keyStoreFor(target.row.id);
  async function run(wrap = (scope: KeyStore) => scope, afterTrial = () => {}) {
    const hold = await h.locks.tryHold(writerLockName(target.device.pubkey)); if (!hold) throw Error('fixture busy');
    const outcome: { value: Awaited<ReturnType<typeof deriveDeviceSetupTargetOrdinaryBasis>> | null } = { value: null };
    const current = () => scope.check();
    try { await h.locks.withLock('fathom-write-' + dbName(target.device.pubkey), () => withExistingDeviceSetupStore({ factory: h.factory, device: target.device.pubkey, check: current,
      async work(view) {
        const physical = new OpeningScope(), reads = new DeviceSetupReads(view, physical, () => {}), retained: { reader: DeviceSetupProtectedRead | null } = { reader: null };
        try { await keys.withExistingDeviceSetupReadKey(async raw => {
          const reader = retained.reader = new DeviceSetupProtectedRead({ source: wrap(raw), reads, scope, check: current });
          const meta = await reader.get(metaKeyName); if (!meta) throw Error('fixture meta'); const vault = createMetaVault(meta, null); physical.defer(() => vault.wipe());
          const codec = createDeviceSetupMetadata({ device: target.device, person: target.row.person, vault, scope: physical, check: current });
          const loaded = await loadDeviceSetupMetadata(reads, codec); physical.defer(() => { for (const journal of loaded.journals) for (const bytes of journal.proofs.values()) bytes.fill(0); });
          const intent = captureDeviceSetupTargetInstalling({ stored: loaded.journals[0]!, expected: { profile: target.row.id, reservation: target.row.deviceSetup! }, codec, check: current });
          outcome.value = await deriveDeviceSetupTargetOrdinaryBasis({ chain: intent.chain, person: target.row.person, device: target.device.pubkey, recipientBinding: intent.basis.recipientBinding,
            frontier: intent.frontier, rawStore: view, reader, reads, scope, check: current });
          afterTrial();
        }, current); } finally { await retained.reader?.close(); await reads.drain(); physical.cancel(); }
      } })); } finally { hold.release(); }
    current(); if (!outcome.value) throw Error('fixture missing result'); return outcome.value;
  }
  return { ...h, target, bound, keys, scope, run };
}
it('rebuilds ordinary target binding/configuration from actual protected roots without any write or ordinary floor', async () => {
  const h = await harness(), rows = await h.target.store.readAll(), put = vi.spyOn(IDBObjectStore.prototype, 'put'), result = await h.run();
  expect(result.recipientBinding).toBe(h.bound.fact); expect(result.chain.pin.head).toBe(h.s.fx.recordEvents.at(-1)!.id); expect(result.configsDigest).toMatch(/^[0-9a-f]{64}$/); expect(result.highWater).not.toBe('0');
  expect(put).not.toHaveBeenCalled(); expect(await h.target.store.readAll()).toEqual(rows); expect(await h.target.store.meta(META.familyId)).toBeNull(); expect((await h.db.profile(h.target.row.id))!.deviceSetup).toBe(h.target.row.deviceSetup);
});
it('does not substitute authentic incoming candidate roots for missing actual protected roots', async () => {
  const h = await harness(false); await expect(h.run()).rejects.toMatchObject({ reason: 'not-ready' });
});
it('requires actual index discoverability even when every raw protected root is correct', async () => {
  const h = await harness(), own = h.s.fx.vaults.mum; await h.keys.withExistingDeviceSetupKey(scope => scope.delete(rootsIndexName(own.vaultId)), () => {});
  const put = vi.spyOn(IDBObjectStore.prototype, 'put'); await expect(h.run()).rejects.toMatchObject({ reason: 'not-ready' }); expect(put).not.toHaveBeenCalled();
});
it('refuses another adult root rather than using it as positive ordinary bootstrap knowledge', async () => {
  const h = await harness(), dad = h.s.fx.vaults.dad, bytes = Uint8Array.from(dad.root.match(/../g)!, value => parseInt(value, 16));
  try { await h.keys.withExistingDeviceSetupKey(scope => scope.put(rootKeyName(dad.vaultId, rootFingerprint(dad.root)), bytes), () => {}); } finally { bytes.fill(0); }
  await expect(h.run()).rejects.toThrow();
});
it('preserves the first falsy protected read failure through the tolerant ordinary key loader boundary', async () => {
  const h = await harness(); let reads = 0;
  await expect(h.run(scope => ({ ...scope, get(name) { if (name.startsWith('root:') && ++reads > 6) return Promise.reject(0); return scope.get(name); } }))).rejects.toBe(0); expect(reads).toBe(7);
});
it('holds malformed actual accepted epoch capsules instead of accepting a partial ordinary ring', async () => {
  const h = await harness(), tier = h.s.fx.vaults.mum.tiers.family!;
  await h.keys.withExistingDeviceSetupKey(scope => scope.put(epochSetName(tier), utf8('not a capsule')), () => {}); await expect(h.run()).rejects.toThrow();
});
it('withholds target readiness when a new actual non-frontier epoch reveals a genuine identity cut', async () => {
  const h = await harness(), original = h.s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0'), opened = openFact(original, h.s.fx.keyFor); if (!opened.ok) throw Error('fixture removal');
  // Epoch2 is neither the record's default nor indexed/configured. Only the independent
  // complete header/protected negative audit discovers this delivered key.
  const dad = h.s.fx.vaults.dad, tier = dad.tiers.family!, epoch = epochId(2, dad.root), bytes = tierKey(dad.root, epoch, tier);
  try {
    const event = sealFact({ key: h.s.fx.devices.dadPhone, tierId: tier, epochId: epoch, tierKey: bytes, content: opened.fact.content,
      counter: readFactTags(original)!.counter, createdAt: h.clock.nowSeconds(), rng: insecureSeededRng('ordinary-target-cut') });
    const tags = readFactTags(event)!; await h.target.store.commit({ events: { put: [{ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
      v: tags.tierId, c: tags.counter, authored: false, imported: true, storedAt: h.clock.nowSeconds() }] } });
    expect((await h.run()).recipientBinding).toBe(h.bound.fact);
    await h.keys.withExistingDeviceSetupKey(scope => scope.put(epochKeyName(tier, epoch), bytes), () => {});
    await expect(h.run()).rejects.toMatchObject({ reason: 'not-ready' });
  } finally { bytes.fill(0); }
});
it('keeps actual native/profile writers until a cancelled ordinary-ring decrypt physically settles', async () => {
  const h = await harness(), root = h.s.fx.vaults.mum, name = rootKeyName(root.vaultId, rootFingerprint(root.root)), entered = deferred(), finish = deferred(), decrypt = crypto.subtle.decrypt.bind(crypto.subtle); let reads = 0, settled = false;
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => { const raw = await decrypt(...args), aad = (args[0] as AesGcmParams).additionalData;
    if (aad && new TextDecoder().decode(aad).endsWith('|' + name) && ++reads === 3) { entered.resolve(); await finish.promise; } return raw; });
  const running = h.run(); void running.then(() => { settled = true; }, () => { settled = true; }); await Promise.race([entered.promise, running]); h.scope.cancel();
  try { expect(settled).toBe(false); expect(await h.locks.tryHold(writerLockName(h.target.device.pubkey))).toBeNull(); expect(await h.locks.tryHold('fathom-write-' + dbName(h.target.device.pubkey))).toBeNull(); } finally { finish.resolve(); }
  await expect(running).rejects.toMatchObject({ name: 'AbortError' });
});
it('refuses an EVENT binding barrier added by the actual final protected-index provider', async () => {
  const h = await harness(), index = rootsIndexName(h.s.fx.vaults.mum.vaultId); let reads = 0, changed = false;
  await expect(h.run(scope => ({ ...scope, async get(name) { const raw = await scope.get(name);
    if (name === index && ++reads === 3) { changed = true; await h.target.store.commit({ deleted: { put: [{ type: 'event', id: h.bound.fact, author: null, c: null, at: h.clock.nowSeconds() }] } }); }
    return raw;
  } }))).rejects.toMatchObject({ reason: 'not-ready' }); expect(changed).toBe(true); expect(reads).toBe(3);
});
for (const type of ['extension', 'newer-applicable', 'newer-wrong-manager', 'gap'] as const) it(`checks direct signed ${type} record knowledge against the complete pinned chain`, async () => {
  const h = await harness(), content = JSON.parse(h.s.fx.recordEvents.at(-1)!.content) as Record<string, unknown>;
  const event = h.s.fx.signAs(type === 'newer-wrong-manager' ? 'dad' : 'mum', { kind: 4464, tags: [], created_at: h.clock.nowSeconds(),
    content: JSON.stringify({ ...content, version: (content.version as number) + (type === 'gap' ? 2 : 1), ...(type.startsWith('newer') ? { v: 2 } : {}) }) });
  await h.target.store.commit({ events: { put: [{ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: null, c: null, authored: false, imported: true, storedAt: h.clock.nowSeconds() }] } });
  if (type === 'newer-wrong-manager') expect((await h.run()).recipientBinding).toBe(h.bound.fact); else await expect(h.run()).rejects.toThrow();
});
it('withholds ordinary metadata when cancellation arrives from the actual final shared drain', async () => {
  const h = await harness(), drain = DeviceSetupReads.prototype.drain; let drains = 0, exposed = false;
  vi.spyOn(DeviceSetupReads.prototype, 'drain').mockImplementation(async function(this: DeviceSetupReads) { await drain.call(this); if (++drains === 1) h.scope.cancel(); });
  await expect(h.run(scope => scope, () => { exposed = true; })).rejects.toMatchObject({ name: 'AbortError' }); expect(exposed).toBe(false); expect(drains).toBeGreaterThan(1);
});
