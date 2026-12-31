import { DEVICE_SETUP_IMAGE_LIMITS } from '../core/sync/device-setup-store';
import { IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { fakeSigner } from '../../../test/fake-signer';
import { readDeviceKey, writerLockName } from './key-names';
import { initializeDeviceSetupTarget } from './device-setup-target';
import { receiveDeviceSetupTargetBatch } from './device-setup-target-ingress';
import { inspectDeviceSetupTargetRoute } from './device-setup-target-route';
import { prepareDeviceSetupTargetInstallationFromHeld } from './device-setup-target-inspect';
import { readFactTags } from '../core/events/fact-event';
import { verifySignedEvent } from '../core/events/event';
import { parseWire } from '../core/events/wire';
import { OpeningScope } from '../core/opening';
import { META } from '../core/store/store';
import { profileKeyStore, type DeviceSetupExistingKeyStore, type ProfileKeyStore } from '../platform/browser/keystore';
import { idbGraceSlots } from '../platform/browser/keystore-storage';
import { openIdbStore } from '../platform/idb/idb-store';
import { withExistingDeviceSetupJournalStore } from '../platform/idb/device-setup-existing-store';
import * as auth from './device-setup-removal-authenticate';
import * as nativeIngress from '../platform/idb/device-setup-ingress-store';
import * as projection from '../platform/idb/device-setup-ingress-image';
import { deviceSetupRemovalImageDigest, readDeviceSetupRemovalImage } from '../platform/idb/device-setup-removal-image';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
async function harness() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const slots = new Map<string, string>(), grace = idbGraceSlots(h.factory);
  const strings = { get length() { return slots.size; }, key(index: number) { return [...slots.keys()][index] ?? null; },
    getItem(name: string) { return slots.get(name) ?? null; }, setItem(name: string, value: string) { slots.set(name, value); }, removeItem(name: string) { slots.delete(name); } };
  const stores = new Map<string, ProfileKeyStore & DeviceSetupExistingKeyStore>();
  const keyStoreFor = (profileId: string) => {
    let value = stores.get(profileId);
    if (!value) { value = profileKeyStore({ idb: h.factory, locks: h.locks, profileId, strings, grace, rp: { rpId: 'fathom.test', rpName: 'Fathom' } }); stores.set(profileId, value); }
    return value;
  };
  cleanup.push(() => { for (const key of stores.values()) key.lock(); });
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
  const result = await initializeDeviceSetupTarget({ ...h.ports, keyStoreFor }, issued.qr, { scope: h.targetScope, check() {}, onUri() {} });
  if (result.kind !== 'pending') throw Error('fixture target'); const row = (await h.db.profile(result.profile))!, key = keyStoreFor(row.id);
  await key.unlockGrace(); const device = (await readDeviceKey(key))!; cleanup.push(() => { device.secretKey.fill(0); }); key.lock();
  const store = await openIdbStore({ factory: h.factory, devicePubkey: device.pubkey }); cleanup.push(() => store.close());
  const hello = (await store.events()).find(event => event.kind === 1059)!;
  const accepted = await h.source.acceptDeviceSetupSourceHello(hello.wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
  const bound = await h.source.confirmDeviceSetupSource(accepted.candidate); if (bound.kind !== 'bound') throw Error('fixture binding');
  const staged = await h.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw Error('fixture staging');
  const tiers = new Set([h.s.fx.vaults.mum, h.s.fx.vaults.sam, h.s.fx.vaults.ada].flatMap(vault => Object.values(vault.tiers)));
  const sourceRows = await h.sourceStore.events(), incoming = sourceRows.filter(event => event.kind === 4460 && tiers.has(readFactTags(verifySignedEvent(parseWire(event.wire))!)!.tierId)
    || event.kind === 1059 && verifySignedEvent(parseWire(event.wire))!.tags.some(tag => tag[0] === 'p' && tag[1] === device.pubkey));
  const wires = incoming.map(event => event.wire), scope = new OpeningScope(); cleanup.push(() => scope.cancel());
  const ports = { db: h.db, factory: h.factory, strings, locks: h.locks, clock: h.clock }, control = { scope, check() {} };
  const run = (input: readonly string[] = wires) => receiveDeviceSetupTargetBatch(ports, row.id, row.deviceSetup!, input, control);
  return { ...h, rng: h.ports.rng, row, device, key, keyStoreFor, store, incoming, sourceRows, wires, scope, ports, control, run, bound };
}

it('atomically admits a complete proved batch and leaves actual pending setup ready for explicit preparation', async () => {
  const h = await harness(), before = await h.store.readAll();
  expect(await inspectDeviceSetupTargetRoute(h.ports, h.row.id, h.row.deviceSetup!, h.control)).toBe('initial');
  expect(await h.run()).toEqual({ added: h.wires.length });
  const after = await h.store.readAll(); expect(after.events).toHaveLength(before.events.length + h.wires.length);
  expect(after.outbox).toEqual(before.outbox); expect(await h.store.meta(META.anchor)).toBeNull();
  expect((await h.db.profile(h.row.id))!.deviceSetup).toBe(h.row.deviceSetup);
  expect(await inspectDeviceSetupTargetRoute(h.ports, h.row.id, h.row.deviceSetup!, h.control)).toBe('incoming');
  await expect(prepareDeviceSetupTargetInstallationFromHeld({ db: h.db, locks: h.locks, rng: h.rng,
    signer: fakeSigner({ key: h.s.fx.people.mum.key, clock: h.clock }), keyStoreFor: h.keyStoreFor,
    withStore: (device, work, check) => withExistingDeviceSetupJournalStore({ factory: h.factory, device, work, check }) }, h.row.id, h.row.deviceSetup!, h.control)).resolves.toBeDefined();
});
it('proves and credits an exact duplicate retry without adding rows or a revision', async () => {
  const h = await harness(); await h.run(); const before = await h.store.readAll();
  await expect(h.run()).resolves.toEqual({ added: 0 }); expect(await h.store.readAll()).toEqual(before);
});
it('refuses partial incoming ciphertext without persisting even its valid prefix', async () => {
  const h = await harness(), before = await h.store.readAll();
  await expect(h.run(h.wires.filter(wire => wire !== h.incoming.find(row => row.id === h.bound.fact)!.wire))).rejects.toMatchObject({ knownAdded: null });
  expect(await h.store.readAll()).toEqual(before);
});
it('refuses foreign adult history and preserves all current target rows', async () => {
  const h = await harness(), before = await h.store.readAll(), held = new Set(h.wires);
  const foreign = h.sourceRows.find(row => row.kind === 4460 && !held.has(row.wire))!; expect(foreign).toBeDefined();
  await expect(h.run([...h.wires, foreign.wire])).rejects.toMatchObject({ knownAdded: null }); expect(await h.store.readAll()).toEqual(before);
});
it('refuses a late invalid signature without retaining earlier valid additions', async () => {
  const h = await harness(), before = await h.store.readAll(), event = JSON.parse(h.wires[0]!) as { sig: string }; event.sig = '00'.repeat(64);
  await expect(h.run([...h.wires, JSON.stringify(event)])).rejects.toMatchObject({ knownAdded: null }); expect(await h.store.readAll()).toEqual(before);
});
it('captures input before the first registry provider can replace its wires', async () => {
  const h = await harness(), input = [...h.wires], read = h.db.profile.bind(h.db);
  vi.spyOn(h.db, 'profile').mockImplementation(async id => { input.fill('changed'); return read(id); });
  await expect(h.run(input)).resolves.toEqual({ added: h.wires.length });
});
it('refuses a busy target before reading native factory or clock providers', async () => {
  const h = await harness(), held = await h.locks.tryHold(writerLockName(h.row.device)); expect(held).not.toBeNull();
  const factory = vi.fn(() => h.factory), clock = vi.fn(() => h.clock);
  try { await expect(receiveDeviceSetupTargetBatch({ ...h.ports, get factory() { return factory(); }, get clock() { return clock(); } }, h.row.id, h.row.deviceSetup!, h.wires, h.control)).rejects.toMatchObject({ knownAdded: null, cause: { reason: 'busy' } }); }
  finally { await held!.release(); }
  expect(factory).not.toHaveBeenCalled(); expect(clock).not.toHaveBeenCalled();
});
it('compares every physical cell at commit after the complete future proof', async () => {
  const h = await harness(), before = await h.store.events(), actual = auth.authenticateDeviceSetupIngressImage;
  vi.spyOn(auth, 'authenticateDeviceSetupIngressImage').mockImplementation(async (...args) => { await actual(...args); await h.store.commit({ meta: { [META.counter]: 'changed' } }); });
  await expect(h.run()).rejects.toMatchObject({ knownAdded: null, cause: { reason: 'changed-image' } });
  expect(await h.store.events()).toEqual(before);
});
it('retains known durable additions and a falsy failure after the native terminal', async () => {
  const h = await harness(), actual = nativeIngress.commitDeviceSetupIngress;
  vi.spyOn(nativeIngress, 'commitDeviceSetupIngress').mockImplementation(async args => { await actual(args); throw 0; });
  await expect(h.run()).rejects.toMatchObject({ knownAdded: h.wires.length, cause: 0 });
  expect((await h.store.events()).length).toBe(h.wires.length + 1);
  const held = await h.locks.tryHold(writerLockName(h.row.device)); expect(held).not.toBeNull(); await held!.release();
});
it('rejects retired input before any registry provider', async () => {
  const h = await harness(), read = vi.spyOn(h.db, 'profile'); h.scope.cancel();
  await expect(h.run()).rejects.toMatchObject({ knownAdded: null }); expect(read).not.toHaveBeenCalled();
});
it('keeps input projection inside the bound the whole Receive has for its rows', async () => {
  const h = await harness(), before = await h.store.readAll(), actual = projection.proposeDeviceSetupIngressImage;
  vi.spyOn(projection, 'proposeDeviceSetupIngressImage').mockImplementation(async args => {
    // The image just read has used some of the SAME meter before any future input is decoded.
    args.charge(DEVICE_SETUP_IMAGE_LIMITS.bytes - 4096); return actual(args);
  });
  await expect(h.run()).rejects.toMatchObject({ knownAdded: null }); expect(await h.store.readAll()).toEqual(before);
});
it('never lends genuine native provenance to a projected future image', async () => {
  const h = await harness(), check = () => {}, image = await readDeviceSetupRemovalImage({ factory: h.factory, device: h.device.pubkey, check });
  const proposal = await projection.proposeDeviceSetupIngressImage({ image, wires: h.wires, storedAt: h.clock.nowSeconds(), visit: async () => {}, charge() {}, check });
  expect(() => deviceSetupRemovalImageDigest(proposal.image, check)).toThrowError(expect.objectContaining({ reason: 'invalid-image' }));
  expect(projection.deviceSetupIngressProposalFor(image, proposal, check)).toBe(proposal.image);
  expect(() => projection.deviceSetupIngressProposalFor(image, { ...proposal }, check)).toThrow();
  const reread = await readDeviceSetupRemovalImage({ factory: h.factory, device: h.device.pubkey, check });
  expect(deviceSetupRemovalImageDigest(reread, check)).toBe(deviceSetupRemovalImageDigest(image, check));
  expect(() => projection.deviceSetupIngressProposalFor(reread, proposal, check)).toThrow();
});
it('writes the exact derived fact index and advances its revision once for the whole batch', async () => {
  const h = await harness(), check = () => {}, before = await readDeviceSetupRemovalImage({ factory: h.factory, device: h.device.pubkey, check });
  await h.run(); await expect(readDeviceSetupRemovalImage({ factory: h.factory, device: h.device.pubkey, check })).resolves.toBeDefined();
  const after = await readDeviceSetupRemovalImage({ factory: h.factory, device: h.device.pubkey, check });
  const revision = (image: typeof before) => image.stores['fact-meta']!.find(cell => (cell.key as readonly string[])[0] === 'state')!.value as { value: number };
  expect(revision(after).value).toBe(revision(before).value + 1);
  const indexed = after.stores['fact-meta']!.filter(cell => (cell.key as readonly string[])[0] !== 'state');
  expect(indexed).toHaveLength(h.incoming.filter(row => row.kind === 4460).length);
  await h.run(); const retry = await readDeviceSetupRemovalImage({ factory: h.factory, device: h.device.pubkey, check });
  expect(revision(retry)).toEqual(revision(after));
});
it('refuses a forged native write plan before consulting IndexedDB', async () => {
  const h = await harness(), open = vi.spyOn(h.factory, 'open');
  await expect(nativeIngress.commitDeviceSetupIngress({ factory: h.factory, proposal: { added: 0, image: {} as never }, check() {}, known() {} })).rejects.toMatchObject({ reason: 'invalid-image' });
  expect(open).not.toHaveBeenCalled();
});
it('retains physical writer ownership until cancelled whole-proof work settles', async () => {
  const h = await harness(), actual = auth.authenticateDeviceSetupIngressImage;
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; }), barrier = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(auth, 'authenticateDeviceSetupIngressImage').mockImplementation(async (...args) => { enter(); await barrier; return actual(...args); });
  const running = h.run(); void running.catch(() => {});
  await Promise.race([entered, running.then(() => { throw Error('proof did not enter'); })]); h.scope.cancel();
  expect(await h.locks.tryHold(writerLockName(h.row.device))).toBeNull(); release();
  await expect(running).rejects.toMatchObject({ knownAdded: null });
  const held = await h.locks.tryHold(writerLockName(h.row.device)); expect(held).not.toBeNull(); await held!.release();
  expect(await h.store.events()).toHaveLength(1);
});
it('holds a previously unproved partial current image rather than repairing it with a favorable future', async () => {
  const h = await harness(), fact = h.incoming.find(row => row.kind === 4460)!;
  await h.store.commit({ events: { put: [{ ...fact, authored: false, imported: true }] } }); const before = await h.store.readAll();
  await expect(h.run()).rejects.toMatchObject({ knownAdded: null }); expect(await h.store.readAll()).toEqual(before);
});
it('refuses further incoming writes after installing intent has been authenticated', async () => {
  const h = await harness(); await h.run();
  await prepareDeviceSetupTargetInstallationFromHeld({ db: h.db, locks: h.locks, rng: h.rng,
    signer: fakeSigner({ key: h.s.fx.people.mum.key, clock: h.clock }), keyStoreFor: h.keyStoreFor,
    withStore: (device, work, check) => withExistingDeviceSetupJournalStore({ factory: h.factory, device, work, check }) }, h.row.id, h.row.deviceSetup!, h.control);
  const before = await h.store.readAll(); await expect(h.run()).rejects.toMatchObject({ knownAdded: null, cause: { reason: 'unsupported-phase' } });
  expect(await h.store.readAll()).toEqual(before);
});
it('rejects a noncanonical valid signed wire rather than normalizing caller input', async () => {
  const h = await harness(), check = () => {}, image = await readDeviceSetupRemovalImage({ factory: h.factory, device: h.device.pubkey, check });
  await expect(projection.proposeDeviceSetupIngressImage({ image, wires: [h.wires[0]! + '\n'], storedAt: h.clock.nowSeconds(), visit: async () => {}, charge() {}, check })).rejects.toMatchObject({ reason: 'invalid-wire' });
});
it('preserves an actual typed event barrier during proposed input admission', async () => {
  const h = await harness(), row = h.incoming.find(value => value.kind === 4460)!;
  await h.store.commit({ deleted: { put: [{ type: 'event', id: row.id, author: row.author, c: row.c, at: h.clock.nowSeconds() }] } });
  const check = () => {}, image = await readDeviceSetupRemovalImage({ factory: h.factory, device: h.device.pubkey, check });
  await expect(projection.proposeDeviceSetupIngressImage({ image, wires: [row.wire], storedAt: h.clock.nowSeconds(), visit: async () => {}, charge() {}, check })).rejects.toMatchObject({ reason: 'barred-event' });
});
it('aborts payload additions atomically when a derived fact-index write throws a falsy failure', async () => {
  const h = await harness(), before = await h.store.readAll(), add = IDBObjectStore.prototype.add;
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['add']>) {
    if (this.name === 'fact-meta') throw 0;
    return add.apply(this, args);
  });
  await expect(h.run()).rejects.toMatchObject({ knownAdded: null, cause: 0 });
  expect(await h.store.readAll()).toEqual(before);
});
it('rejects a forged signature in the projection before whole-image authentication can run', async () => {
  const h = await harness(), check = () => {}, image = await readDeviceSetupRemovalImage({ factory: h.factory, device: h.device.pubkey, check });
  const event = JSON.parse(h.wires[0]!) as { sig: string }; event.sig = '00'.repeat(64);
  await expect(projection.proposeDeviceSetupIngressImage({ image, wires: [JSON.stringify(event)], storedAt: h.clock.nowSeconds(), visit: async () => {}, charge() {}, check })).rejects.toMatchObject({ reason: 'invalid-wire' });
});
