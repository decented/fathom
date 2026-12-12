import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { fakeSigner } from '../../../test/fake-signer';
import { OpeningScope } from '../core/opening';
import { META } from '../core/store/store';
import { openIdbStore } from '../platform/idb/idb-store';
import { withExistingDeviceSetupStore } from '../platform/idb/device-setup-existing-store';
import { migrateDeviceSetupTargetSeed } from '../platform/idb/device-setup-seed-migration';
import { stageDeviceSetupInitialHello } from '../platform/idb/device-setup-hello-stage';
import { initializeDeviceSetupTarget, initializeDeviceSetupTargetDialogue } from './device-setup-target';
import { resumeDeviceSetupTargetDialogue, type DeviceSetupTargetResumePorts } from './device-setup-target-resume';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
async function fixture() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('actual source did not issue');
  return { ...h, issued, control: { scope: h.targetScope, check() {}, onUri() {} } };
}
function continuation(h: Awaited<ReturnType<typeof fixture>>): DeviceSetupTargetResumePorts {
  return { db: h.db, locks: h.locks, clock: h.clock, rng: h.ports.rng, keyStoreFor: h.keyStoreFor,
    probeStore: h.ports.probeStore, claimStore: h.ports.claimStore, checkAllowAlways: h.ports.checkAllowAlways,
    withStore: (device, work, check) => withExistingDeviceSetupStore({ factory: h.factory, device, work, check }),
    migrateStore: (device, version, meta, migrated, check) => migrateDeviceSetupTargetSeed({ factory: h.factory, device, version, meta, migrated, check }),
    stageHello: (device, meta, event, queue, staged, check) => stageDeviceSetupInitialHello({ factory: h.factory, device, meta, event, queue, staged, check }),
    connectSigner: async () => Object.assign(fakeSigner({ key: h.s.fx.people.mum.key, clock: h.clock }), { close() {} }),
  };
}

it('projects exactly the actual target and source words after the staged hello, without a binding or ordinary floor', async () => {
  const h = await fixture(), value = await initializeDeviceSetupTargetDialogue(h.ports, h.issued.qr, h.control);
  expect(value.result).toMatchObject({ kind: 'pending', store: 'claimed', hello: 'staged', held: null });
  if (value.result.kind !== 'pending' || !value.dialogue) throw Error('dialogue missing');
  const row = (await h.db.profile(value.result.profile))!, store = await openIdbStore({ factory: h.factory, devicePubkey: row.device }); cleanup.push(() => store.close());
  const events = await store.events(); expect(events).toHaveLength(1);
  const source = await h.source.acceptDeviceSetupSourceHello(events[0]!.wire); expect(source.kind).toBe('candidate');
  if (source.kind !== 'candidate') throw Error('actual source did not recognize hello');
  expect(value.dialogue).toEqual({ profile: row.id, reservation: row.deviceSetup, person: row.person, device: row.device,
    source: h.s.fx.devices.mumPhone.pubkey, expiresAt: source.expiresAt, words: source.words });
  expect(Object.keys(value.dialogue).sort()).toEqual(['device','expiresAt','person','profile','reservation','source','words']);
  expect(Object.isFrozen(value)).toBe(true); expect(Object.isFrozen(value.dialogue)).toBe(true); expect(Object.isFrozen(value.dialogue.words)).toBe(true);
  expect(h.source.snapshot()!.ledger.devices.has(row.device)).toBe(false); expect(await store.meta(META.familyId)).toBeNull(); expect(row.deviceSetup).toBe(value.result.reservation);
});
it('keeps the existing metadata-only result shape', async () => {
  const h = await fixture(), result = await initializeDeviceSetupTarget(h.ports, h.issued.qr, h.control);
  expect(result.kind).toBe('pending');
  expect(Object.keys(result).sort()).toEqual(['held','hello','kind','profile','reservation','store']);
});
it('returns no words or profile for a different actual signer identity', async () => {
  const h = await fixture(); h.ports.pairSigner = async () => ({ signer: Object.assign(fakeSigner({ key: h.s.fx.people.dad.key, clock: h.clock }), { close() {} }), bunkerUri: 'bunker://' + h.s.fx.people.dad.pubkey });
  expect(await initializeDeviceSetupTargetDialogue(h.ports, h.issued.qr, h.control)).toEqual({ result: { kind: 'refused', reason: 'signer-mismatch' }, dialogue: null });
  expect(await h.db.profiles()).toEqual([]);
});
it('suppresses already computed words after a late actual cleanup failure while keeping the staged pending target', async () => {
  const h = await fixture(), claim = h.ports.claimStore;
  h.ports.claimStore = async (...args) => { const store = await claim(...args), close = store.close; store.close = async () => { await close.call(store); throw false; }; return store; };
  const value = await initializeDeviceSetupTargetDialogue(h.ports, h.issued.qr, h.control);
  expect(value.result).toMatchObject({ kind: 'pending', store: 'claimed', hello: 'staged', held: 'storage-error' }); expect(value.dialogue).toBeNull();
  if (value.result.kind === 'pending') expect((await h.db.profile(value.result.profile))!.deviceSetup).toBe(value.result.reservation);
});
it('suppresses words after the staged target expires during physical cleanup', async () => {
  const h = await fixture(), claim = h.ports.claimStore;
  h.ports.claimStore = async (...args) => { const store = await claim(...args), close = store.close; store.close = async () => { await close.call(store); await h.clock.advance(600000); }; return store; };
  const value = await initializeDeviceSetupTargetDialogue(h.ports, h.issued.qr, h.control);
  expect(value.result).toMatchObject({ kind: 'pending', hello: 'staged', held: 'expired' }); expect(value.dialogue).toBeNull();
});
it('suppresses words on cancellation during actual cleanup and preserves the known reservation', async () => {
  const h = await fixture(), claim = h.ports.claimStore;
  h.ports.claimStore = async (...args) => { const store = await claim(...args), close = store.close; store.close = async () => { await close.call(store); h.targetScope.cancel(); }; return store; };
  const value = await initializeDeviceSetupTargetDialogue(h.ports, h.issued.qr, h.control);
  expect(value.result).toMatchObject({ kind: 'pending', hello: 'staged', held: 'cancelled' }); expect(value.dialogue).toBeNull();
});
it('cold continuation derives the same words from actual protected state and preserves the exact original hello', async () => {
  const h = await fixture(), first = await initializeDeviceSetupTargetDialogue(h.ports, h.issued.qr, h.control);
  if (first.result.kind !== 'pending') throw Error('fixture initialization');
  const row = (await h.db.profile(first.result.profile))!, store = await openIdbStore({ factory: h.factory, devicePubkey: row.device }); cleanup.push(() => store.close());
  const before = await store.readAll(), scope = new OpeningScope(); cleanup.push(() => scope.cancel());
  const resumed = await resumeDeviceSetupTargetDialogue(continuation(h), row.id, first.result.reservation, { scope, check() {} });
  expect(resumed.result).toMatchObject({ kind: 'pending', store: 'claimed', hello: 'staged', metadataKey: 'present', migrated: false, held: null });
  expect(resumed.dialogue).toEqual(first.dialogue); expect(Object.isFrozen(resumed.dialogue)).toBe(true);
  expect(await store.readAll()).toEqual(before); expect(await store.meta(META.familyId)).toBeNull();
});
it('cold continuation refuses a different actual signer without exposing words', async () => {
  const h = await fixture(), first = await initializeDeviceSetupTargetDialogue(h.ports, h.issued.qr, h.control);
  if (first.result.kind !== 'pending') throw Error('fixture initialization');
  const ports = continuation(h); ports.connectSigner = async () => Object.assign(fakeSigner({ key: h.s.fx.people.dad.key, clock: h.clock }), { close() {} });
  const scope = new OpeningScope(); cleanup.push(() => scope.cancel());
  const value = await resumeDeviceSetupTargetDialogue(ports, first.result.profile, first.result.reservation, { scope, check() {} });
  expect(value.result).toMatchObject({ kind: 'pending', held: 'signer-mismatch' }); expect(value.dialogue).toBeNull();
});
