import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../test/fake-signer';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { wireJson } from '../core/events/wire';
import * as claims from '../core/sync/device-setup-config-claims';
import { OpeningScope } from '../core/opening';
import { idbGraceSlots } from '../platform/browser/keystore-storage';
import { withExistingDeviceSetupCompletionStore, withExistingDeviceSetupJournalStore, withExistingDeviceSetupStore } from '../platform/idb/device-setup-existing-store';
import { openIdbStore } from '../platform/idb/idb-store';
import { profileKeyStore } from '../platform/browser/keystore';
import { targetHeldMessage } from '../ui/setup/device-setup-held';
import { heldMessage } from '../ui/setup/device-setup-source-delivery.svelte';
import { initializeDeviceSetupTarget } from './device-setup-target';
import { collectDeviceSetupTargetInput, DeviceSetupTargetCollectionHeld } from './device-setup-target-collection';
import { completeDeviceSetupTarget } from './device-setup-target-complete';
import { prepareDeviceSetupTargetInstallation } from './device-setup-target-inspect';
import { DeviceSetupTargetInstallHeld, installDeviceSetupTargetRoots } from './device-setup-target-install';

// Spec 02 §3: a new device joins a family with years of history. Every step of both devices is the app's own: the source's proof and packet, and the new device's three steps over its own store.
// The full size is slow (minutes): `npm run test:target-large`.
const large = process.env['FATHOM_LARGE'] === '1';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });

async function setUp(history: { batches: number; covers?: number; roots?: number }, refuseAt?: 'receive' | 'install') {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  const h = await deviceSetupPairFixture(history); cleanup.push(() => h.close());
  const steps: Record<string, number> = {};
  const timed = async <T>(name: string, work: () => Promise<T>): Promise<T> => { const at = Date.now(); if (name === refuseAt) vi.spyOn(claims.DeviceSetupHistoryWork.prototype, 'charge').mockImplementation(() => { throw new claims.DeviceSetupConfigClaimsError('scope-too-large'); }); try { return await work(); } finally { steps[name] = Date.now() - at; if (large) console.log(name + ' ' + steps[name] + ' ms'); } };
  const issued = await timed('issue', () => h.source.issueDeviceSetupSource()); if (issued.kind !== 'issued') throw Error('issue: ' + JSON.stringify(issued));
  // The new device's own keys and database, as the browser holds them: its Receive reads both.
  const slots = new Map<string, string>(), grace = idbGraceSlots(h.factory), stores = new Map<string, ReturnType<typeof profileKeyStore>>();
  const strings = { get length() { return slots.size; }, key: (index: number) => [...slots.keys()][index] ?? null, getItem: (name: string) => slots.get(name) ?? null,
    setItem(name: string, value: string) { slots.set(name, value); }, removeItem(name: string) { slots.delete(name); } };
  const keyStoreFor = (id: string) => { let held = stores.get(id); if (!held) stores.set(id, held = profileKeyStore({ idb: h.factory, locks: h.locks, profileId: id, strings, grace, rp: { rpId: 'fathom.test', rpName: 'Fathom' } })); return held; };
  cleanup.push(() => { for (const keys of stores.values()) keys.lock(); });
  const started = await initializeDeviceSetupTarget({ ...h.ports, keyStoreFor }, issued.qr, { scope: h.targetScope, check() {}, onUri() {} }); if (started.kind !== 'pending') throw Error('target: ' + JSON.stringify(started));
  const row = (await h.db.profile(started.profile))!, profile = row.id, reservation = row.deviceSetup!;
  const store = await openIdbStore({ factory: h.factory, devicePubkey: row.device }); cleanup.push(() => store.close());
  const hello = (await store.events()).find(event => event.kind === 1059)!;
  const accepted = await timed('hello', () => h.source.acceptDeviceSetupSourceHello(hello.wire)); if (accepted.kind !== 'candidate') throw Error('hello: ' + JSON.stringify(accepted));
  const bound = await timed('confirm', () => h.source.confirmDeviceSetupSource(accepted.candidate)); if (bound.kind !== 'bound') throw Error('bind: ' + JSON.stringify(bound));
  const staged = await timed('stage', () => h.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 })); if (staged.kind !== 'staged' || staged.pending) throw Error('stage: ' + JSON.stringify(staged));
  const packet = await timed('packet', () => h.source.readDeviceSetupSourcePacket(bound.fact)); if (packet.kind !== 'packet') throw Object.assign(Error('packet: ' + JSON.stringify(packet)), { reason: packet.kind === 'refused' ? packet.reason : packet.kind });
  const scope = new OpeningScope(), signer = fakeSigner({ key: h.s.fx.people.mum.key, clock: h.clock }); cleanup.push(() => scope.cancel());
  const shared = { db: h.db, locks: h.locks, signer, keyStoreFor }, control = { scope, check() {} };
  const receive = (wires: readonly string[]) => collectDeviceSetupTargetInput({ db: h.db, factory: h.factory, strings, locks: h.locks, clock: h.clock, collect: async ({ accept }) => { for (const wire of wires) accept(wire); } }, profile, reservation, control);
  // Most of it arrives, then all of it: a Receive onto a store that already has a part proves that part too.
  await timed('receive', () => receive(packet.wires.slice(0, -1)));
  expect(await timed('receive again', () => receive(packet.wires))).toMatchObject({ kind: 'stored', added: 1 });
  await timed('prepare', () => prepareDeviceSetupTargetInstallation({ ...shared, rng: h.ports.rng, withStore: (device, work, check) => withExistingDeviceSetupJournalStore({ factory: h.factory, device, work, check }) },
    profile, reservation, h.s.fx.recordEvents.map(wireJson), control));
  await timed('install', () => installDeviceSetupTargetRoots({ ...shared, withStore: (device, work, check) => withExistingDeviceSetupStore({ factory: h.factory, device, work, check }) }, profile, reservation, control));
  const completed = await timed('complete', () => completeDeviceSetupTarget({ ...shared, rng: h.ports.rng, withStore: (device, work, check) => withExistingDeviceSetupCompletionStore({ factory: h.factory, device, work, check }) }, profile, reservation, control));
  return { completed, bound, steps, wires: packet.wires.length, bytes: packet.wires.reduce((sum, wire) => sum + wire.length, 0) };
}

const joined = (r: Awaited<ReturnType<typeof setUp>>): void => { expect(r.completed).toMatchObject({ kind: 'completed', frontierDigest: r.bound.frontier }); };

it('a new device joins a family with 760 set-up facts and a vault that has had an earlier root', async () => { joined(await setUp({ batches: 760, roots: 1 })); }, 600_000);

it('a packet of more than half its 8 MiB still goes: no part of the way counts it twice', async () => {
  const r = await setUp({ batches: 230, covers: 200 }); expect(r.bytes).toBeGreaterThan(4.3 * 1024 * 1024); joined(r);
}, 600_000);

it('a family past the packet\'s 8 MiB: the existing device refuses it, and says so', async () => {
  const refusal: unknown = await setUp({ batches: 430, covers: 200 }).then(() => null, error => error);
  expect(refusal).toMatchObject({ message: expect.stringMatching(/^packet: /), reason: 'scope-too-large' }); expect(heldMessage((refusal as { reason: unknown }).reason)).toBe('setup.device.source.tooLarge');
}, 600_000);

it.each(['receive', 'install'] as const)('a new device whose %s meets its bound is told so in words, through every wrapper the step puts around it', async step => {
  const error: unknown = await setUp({ batches: 5 }, step).then(() => null, reason => reason); expect(error).toBeInstanceOf(step === 'receive' ? DeviceSetupTargetCollectionHeld : DeviceSetupTargetInstallHeld);
  expect(targetHeldMessage({ failed: true, phase: 'held', error, pending: null })).toBe('setup.device.heldTooLarge');
}, 60_000);

it.runIf(large)('3,000 set-up facts', async () => {
  const r = await setUp({ batches: 3000, roots: 3 }); console.log('3000 set-up facts, ' + r.bytes + ' bytes, ms per step', JSON.stringify(r.steps)); joined(r);
}, 1_800_000);
