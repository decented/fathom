import type { DeviceSetupHelloSend } from './device-setup-target-hello-transfer';
import { IDBDatabase, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { fakeSigner } from '../../../test/fake-signer';
import { readFactTags } from '../core/events/fact-event';
import { verifySignedEvent } from '../core/events/event';
import { parseWire, wireJson } from '../core/events/wire';
import { deviceItemId } from '../core/facts/fields';
import { rootFingerprint } from '../core/keys/vault';
import { rootsIndexName } from '../core/keys/keyring';
import { utf8 } from '../core/bytes';
import { OpeningScope } from '../core/opening';
import { DEVICE_SETUP_META_PREFIX, DEVICE_SETUP_JOURNAL_META_PREFIX } from '../core/keys/meta-seal';
import { dbName } from '../core/store/store';
import { DEVICE_SETUP_REMOVAL_RECEIPT_KEY } from '../core/sync/device-setup-removal-receipt';
import { openDeviceDb } from '../platform/browser/device-db';
import { profileKeyStore } from '../platform/browser/keystore';
import { idbGraceSlots, KEYS_DB, VALUES_STORE, GRACE_STORE } from '../platform/browser/keystore-storage';
import * as receiptModule from '../platform/browser/device-setup-native-removal-receipt';
import * as storeModule from '../platform/idb/device-setup-removal-store';
import * as historyModule from '../core/sync/device-setup-history-closure';
import { deviceSetupRemovalImageDigest, readDeviceSetupRemovalImage } from '../platform/idb/device-setup-removal-image';
import { withExistingDeviceSetupCompletionStore, withExistingDeviceSetupJournalStore, withExistingDeviceSetupStore } from '../platform/idb/device-setup-existing-store';
import { openIdbStore } from '../platform/idb/idb-store';
import { initializeDeviceSetupTarget, DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from './device-setup-target';
import { prepareDeviceSetupTargetInstallation } from './device-setup-target-inspect';
import { installDeviceSetupTargetRoots } from './device-setup-target-install';
import { completeDeviceSetupTarget } from './device-setup-target-complete';
import { removeDeviceSetupTarget, DeviceSetupRemovalHeld } from './device-setup-removal-initial';
import { writerLockName } from './key-names';
import { addReminder, readReminders } from '../ui/setup/reminder';
import { shortNpub } from './first-run';
import { createDeviceSetupPendingTarget } from '../ui/setup/device-setup-pending.svelte';
import * as fixed from '../ui/setup/device-setup-ports';
import { inspectDeviceSetupTargetRoute, discoverDeviceSetupTargetRoute } from './device-setup-target-route';
import { clearDeviceSetupReservation } from '../platform/browser/device-setup-clear-reservation';
import { retireDeviceSetupTarget } from './device-setup-target-retire';
import { markDeviceSetupRemovalIntent } from '../platform/browser/device-setup-removal-intent';

const cleanup: (() => void | Promise<void>)[] = [];
const unblock: (() => void)[] = [];
afterEach(async () => { for (const go of unblock.splice(0)) go(); vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
async function open(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => { const request = factory.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
}
async function routeFixture(phase: 'initial' | 'pending' | 'installing' | 'partial' | 'installed' | 'completed' = 'completed', foreign = false) {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const base = await deviceSetupPairFixture(); cleanup.push(() => base.close());
  const db = await openDeviceDb({ factory: base.factory, keyRange: IDBKeyRange }); cleanup.push(() => db.close());
  const slots = new Map<string, string>(), strings = { get length() { return slots.size; }, key(index: number) { return [...slots.keys()][index] ?? null; },
    getItem(name: string) { return slots.get(name) ?? null; }, setItem(name: string, value: string) { slots.set(name, value); }, removeItem(name: string) { slots.delete(name); } };
  const grace = idbGraceSlots(base.factory), keys = new Map<string, ReturnType<typeof profileKeyStore>>();
  const keyStoreFor = (profile: string) => { let key = keys.get(profile); if (!key) { key = profileKeyStore({ idb: base.factory, profileId: profile, strings, grace, locks: base.locks,
    rp: { rpId: 'fathom.test', rpName: 'Fathom' } }); keys.set(profile, key); } return key; };
  cleanup.push(() => { for (const key of keys.values()) key.lock(); });
  const issued = await base.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture source issue');
  const target = await initializeDeviceSetupTarget({ ...base.ports, db, keyStoreFor }, issued.qr, { scope: base.targetScope, check() {}, onUri() {} });
  if (target.kind !== 'pending' || target.store !== 'claimed' || target.hello !== 'staged' || target.held !== null) throw Error('native target fixture initialization');
  const row = (await db.profile(target.profile))!, key = keyStoreFor(row.id), scope = new OpeningScope(); cleanup.push(() => scope.cancel());
  const store = await openIdbStore({ factory: base.factory, devicePubkey: row.device }); cleanup.push(() => store.close());
  let original!: { wire: string };
  await key.withExistingDeviceSetupReadKey(async scope => { const bytes = (await scope.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY))!; original = JSON.parse(new TextDecoder().decode(bytes)); }, () => {});
  const signer = fakeSigner({ key: base.s.fx.people.mum.key, clock: base.clock });
  if (phase !== 'initial') {
    const accepted = await base.source.acceptDeviceSetupSourceHello(original.wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
    const bound = await base.source.confirmDeviceSetupSource(accepted.candidate); if (bound.kind !== 'bound') throw Error('fixture binding');
    const staged = await base.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw Error('fixture stage');
    const tiers = new Set([base.s.fx.vaults.mum, base.s.fx.vaults.sam, base.s.fx.vaults.ada].flatMap(vault => Object.values(vault.tiers)));
    const incoming = (await base.sourceStore.events()).filter(event => event.kind === 4460 && (foreign || tiers.has(readFactTags(verifySignedEvent(parseWire(event.wire))!)!.tierId))
      || event.kind === 1059 && verifySignedEvent(parseWire(event.wire))!.tags.some(tag => tag[0] === 'p' && tag[1] === row.device));
    await store.commit({ events: { put: incoming.map(event => ({ ...event, authored: false, imported: true })) } });
    if (!['initial', 'pending'].includes(phase)) await prepareDeviceSetupTargetInstallation({ db, locks: base.locks, rng: base.ports.rng, signer, keyStoreFor,
      withStore: (device, work, check) => withExistingDeviceSetupJournalStore({ factory: base.factory, device, work, check }) }, row.id, target.reservation, base.s.fx.recordEvents.map(wireJson), { scope, check() {} });
    if (phase === 'installed' || phase === 'completed') await installDeviceSetupTargetRoots({ db, locks: base.locks, signer, keyStoreFor,
      withStore: (device, work, check) => withExistingDeviceSetupStore({ factory: base.factory, device, work, check }) }, row.id, target.reservation, { scope, check() {} });
    if (phase === 'partial') { const vault = base.s.fx.vaults.mum; await key.unlockGrace(); try { await key.put(rootsIndexName(vault.vaultId), utf8(JSON.stringify([rootFingerprint(vault.root)]))); } finally { key.lock(); } }
    if (phase === 'completed') await completeDeviceSetupTarget({ db, locks: base.locks, signer, rng: base.ports.rng, keyStoreFor,
      withStore: (device, work, check) => withExistingDeviceSetupCompletionStore({ factory: base.factory, device, work, check }) }, row.id, target.reservation, { scope, check() {} });
  }
  const ports = { db, factory: base.factory, strings, locks: base.locks };
  const run = (check: () => void = () => {}) => removeDeviceSetupTarget(ports, row.id, target.reservation, { scope, check });
  const image = () => readDeviceSetupRemovalImage({ factory: base.factory, device: row.device, check() {} });
  return { base, row, key, db, slots, strings, store, scope, signer, ports, run, image };
}


function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function pending(h: Awaited<ReturnType<typeof routeFixture>>, closing?: () => Promise<void>,send?: DeviceSetupHelloSend) {
  const signerCalls = vi.fn(async (args: { client: { pubkey: string }; bunkerUri: string; signal: AbortSignal }) => {
    expect(args.client.pubkey).not.toBe(h.row.device); expect(args.bunkerUri.startsWith('bunker://')).toBe(true);
    const actor = fakeSigner({ key: h.base.s.fx.people.mum.key, clock: h.base.clock });
    return { pubkey: actor.pubkey, signEvent: actor.signEvent.bind(actor), nip44: actor.nip44,
      async close() { await closing?.(); } };
  });
  const deps = { db: h.db, locks: h.base.locks, rng: h.base.ports.rng, clock: h.base.clock, factory: h.ports.factory,
    keyStoreFor: (profile: string) => { if (profile !== h.row.id) throw Error('foreign profile'); return h.key; } };
  const ports = { route: h.ports, transfer: send ? fixed.deviceSetupTargetHelloTransferPorts({ ...h.ports,clock: h.base.clock },{ send }) : undefined, hello: fixed.deviceSetupTargetHelloPorts({ ...h.ports, clock: h.base.clock }), remove: h.ports, recordRemovalReminder: async (device: string) => { await addReminder(h.db, shortNpub(device)); },
    initial: { ...fixed.deviceSetupTargetResumePorts(deps), connectSigner: signerCalls },
    prepare: { ...fixed.deviceSetupTargetPreparePorts(deps), connectSigner: signerCalls },
    install: { ...fixed.deviceSetupTargetInstallPorts(deps), connectSigner: signerCalls },
    complete: { ...fixed.deviceSetupTargetCompletePorts(deps), connectSigner: signerCalls },
    retire: { ...fixed.deviceSetupTargetRetirePorts(deps), connectSigner: signerCalls } };
  const controller = createDeviceSetupPendingTarget(async () => ports); cleanup.push(() => controller.close());
  return { controller, signerCalls, ports, reference: { profile: h.row.id, reservation: h.row.deviceSetup! } };
}
it('the pending controller routes a genuine initial target to its original words without exposing a child command capability', async () => {
  const h = await routeFixture('initial'), p = pending(h), result = await p.controller.resume(p.reference);
  expect(result.kind).toBe('pending'); expect(p.controller.state.route).toBe('initial'); expect(p.controller.initialState?.dialogue?.words).toHaveLength(4);
  expect(Object.hasOwn(p.controller, 'initial')).toBe(false); expect(p.signerCalls).toHaveBeenCalledTimes(1);
  const close = p.controller.close(); expect(p.controller.initialState?.dialogue ?? null).toBeNull(); await close; expect((await h.db.profile(h.row.id))!.deviceSetup).toBe(h.row.deviceSetup);
});
it('a genuine incoming pending image waits without connecting a signer or entering initial continuation', async () => {
  const h = await routeFixture('pending'), p = pending(h), hash = deviceSetupRemovalImageDigest(await h.image(), () => {});
  expect(await p.controller.resume(p.reference)).toEqual({ kind: 'waiting', phase: 'incoming' }); expect(p.controller.state.phase).toBe('incoming'); expect(p.controller.initialState).toBeNull(); expect(p.signerCalls).not.toHaveBeenCalled();
  expect(deviceSetupRemovalImageDigest(await h.image(), () => {})).toBe(hash);
});
it('explicit incoming preparation discovers held records and completes through four actual signer owners',async()=>{
  const h=await routeFixture('pending'),p=pending(h),hash=deviceSetupRemovalImageDigest(await h.image(),()=>{});
  expect(await p.controller.resume(p.reference)).toEqual({kind:'waiting',phase:'incoming'});expect(p.signerCalls).not.toHaveBeenCalled();
  expect(deviceSetupRemovalImageDigest(await h.image(),()=>{})).toBe(hash);
  expect(await p.controller.prepare(p.reference)).toEqual({kind:'ready'});
  expect(p.controller.state).toMatchObject({phase:'ready',knownRetired:true,knownCleared:true});expect(p.signerCalls).toHaveBeenCalledTimes(4);
  expect(Object.hasOwn((await h.db.profile(h.row.id))!,'deviceSetup')).toBe(false);expect(p.controller.initialState).toBeNull();
});
it('explicit preparation never falls back to pairing or initial continuation on an initial image',async()=>{
  const h=await routeFixture('initial'),p=pending(h),hash=deviceSetupRemovalImageDigest(await h.image(),()=>{});
  await expect(p.controller.prepare(p.reference)).rejects.toBeInstanceOf(TypeError);expect(p.signerCalls).not.toHaveBeenCalled();expect(p.controller.initialState).toBeNull();
  expect(deviceSetupRemovalImageDigest(await h.image(),()=>{})).toBe(hash);
});
it('preparation admission publishes busy before caller getters and early close prevents all phase dispatch',async()=>{
  const h=await routeFixture('pending'),p=pending(h),getter=vi.fn(()=>h.row.id),run=p.controller.prepare(p.reference);
  expect(await p.controller.prepare({get profile(){return getter();},reservation:h.row.deviceSetup!})).toEqual({kind:'refused',reason:'busy'});
  expect(getter).not.toHaveBeenCalled();const result=run.catch((error:unknown)=>error),closing=p.controller.close();await closing;
  expect(await result).toMatchObject({name:'AbortError'});expect(p.signerCalls).not.toHaveBeenCalled();expect(p.controller.state.phase).toBe('closed');
});
it('preparation close owns an actual late signer retirement and preserves native installing intent without readiness',async()=>{
  const h=await routeFixture('pending'),entered=deferred<void>(),finish=deferred<void>();unblock.push(()=>finish.resolve());
  const p=pending(h,async()=>{entered.resolve();await finish.promise;}),run=p.controller.prepare(p.reference);void run.catch(()=>{});
  await Promise.race([entered.promise,run.then(()=>{throw Error('preparation unexpectedly completed before signer retirement');},error=>{throw error;})]);
  let closed=false;const closing=p.controller.close().then(()=>{closed=true;});
  try {
    await tick();expect(closed).toBe(false);expect(p.controller.state.phase).toBe('closing');expect(p.signerCalls).toHaveBeenCalledTimes(1);
    expect(await h.base.locks.tryHold(writerLockName(h.row.device))).toBeNull();expect(await h.base.locks.tryHold('fathom-write-'+dbName(h.row.device))).toBeNull();
  } finally {finish.resolve();}
  await expect(run).rejects.toMatchObject({knownInstalling:true});await closing;expect(p.controller.state.phase).toBe('closed');
  const scope=new OpeningScope();cleanup.push(()=>scope.cancel());
  expect((await inspectDeviceSetupTargetRoute(h.ports,h.row.id,h.row.deviceSetup!,{scope,check(){}}))).toBe('installing');
  expect((await h.db.profile(h.row.id))!.deviceSetup).toBe(h.row.deviceSetup);
});
it('actual installing continuation proves roots, completes native floors and retires the marked target through fresh signer owners', async () => {
  const h = await routeFixture('installing'), p = pending(h); expect(await p.controller.resume(p.reference)).toEqual({ kind: 'ready' });
  expect(p.controller.state).toMatchObject({ phase: 'ready', knownRetired: true }); expect(Object.hasOwn((await h.db.profile(h.row.id))!, 'deviceSetup')).toBe(false);
  expect(p.signerCalls).toHaveBeenCalledTimes(3); expect((await h.store.metaNames('device-setup:', 8192)).names).toEqual(['device-setup:index:v1']);
});
it('actual completed continuation goes directly through proven retirement without initial pairing or reinstallation', async () => {
  const h = await routeFixture('completed'), p = pending(h); expect(await p.controller.resume(p.reference)).toEqual({ kind: 'ready' }); expect(p.signerCalls).toHaveBeenCalledTimes(1); expect(p.controller.initialState).toBeNull();
  expect(Object.hasOwn((await h.db.profile(h.row.id))!, 'deviceSetup')).toBe(false);
});
it('marked target Remove uses complete native ownership cleanup without a signer or generic profile removal', async () => {
  const h = await routeFixture('completed'), p = pending(h), result = await p.controller.remove(p.reference);
  expect(result.kind).toBe('removed'); expect(p.controller.state.knownRemoval?.registry).toBe(true); expect(p.signerCalls).not.toHaveBeenCalled(); expect(await h.db.profile(h.row.id)).toBeNull(); expect(await readReminders(h.db)).toEqual([shortNpub(h.row.device)]);
});
it('controller continuation retains a real late signer close before any later phase or ready result', async () => {
  const h = await routeFixture('installing'), gate = deferred<void>(), entered = deferred<void>(); unblock.push(() => gate.resolve()); let calls = 0;
  const p = pending(h, async () => { if (++calls === 1) { entered.resolve(); await gate.promise; } }); let finished = false;
  const work = p.controller.resume(p.reference).then(result => { finished = true; return result; }); await entered.promise; await tick(); expect(finished).toBe(false); expect(p.signerCalls).toHaveBeenCalledTimes(1);
  gate.resolve(); expect(await work).toEqual({ kind: 'ready' }); expect(p.signerCalls).toHaveBeenCalledTimes(3);
});

it('actual removal and a late reminder write remain owned through closing and preserve the durable disconnect label', async () => {
  const h = await routeFixture('completed'), p = pending(h), gate = deferred<void>(); unblock.push(() => gate.resolve()); const actual = p.ports.recordRemovalReminder;
  const reminder = vi.fn(async (device: string) => { await actual(device); await gate.promise; }); p.ports.recordRemovalReminder = reminder;
  const removing = p.controller.remove(p.reference).then(value => ({ value }), error => ({ error }));
  await vi.waitFor(() => { expect(p.controller.state.knownRemoval?.registry || p.controller.state.phase === 'held').toBe(true); }, { timeout: 15000 });
  expect(p.controller.state.knownRemoval?.registry).toBe(true); expect(reminder).toHaveBeenCalledTimes(1); let finished = false;
  const close = p.controller.close().then(() => { finished = true; }); await tick(); expect(finished).toBe(false); gate.resolve(); await removing; await close;
  expect(await h.db.profile(h.row.id)).toBeNull(); expect(await readReminders(h.db)).toEqual([shortNpub(h.row.device)]);
});

it('cold pending hello independently proves only the actual original wire without a signer or Store write', async () => {
  const h = await routeFixture('initial'), p = pending(h), before = deviceSetupRemovalImageDigest(await h.image(), () => {});
  const result = await p.controller.hello(p.reference); expect(result).toMatchObject({ kind: 'hello', profile: h.row.id, reservation: h.row.deviceSetup, device: h.row.device });
  expect(result.kind).toBe('hello'); if (result.kind !== 'hello') throw Error('hello refused');
  expect((await h.store.events()).map(event => event.wire)).toContain(result.wire); expect(Object.keys(result).sort()).toEqual(['device','kind','profile','relays','reservation','source','wire']);
  expect(p.controller.initialState).toBeNull(); expect(p.signerCalls).not.toHaveBeenCalled(); expect(deviceSetupRemovalImageDigest(await h.image(), () => {})).toBe(before);
});
it('pending hello preserves the existing original words without reconnecting or returning a child command', async () => {
  const h = await routeFixture('initial'), p = pending(h); await p.controller.resume(p.reference); const dialogue = p.controller.initialState!.dialogue;
  expect((await p.controller.hello(p.reference)).kind).toBe('hello'); expect(p.controller.initialState!.dialogue).toBe(dialogue); expect(p.signerCalls).toHaveBeenCalledTimes(1); expect(Object.hasOwn(p.controller,'initial')).toBe(false);
});
it('pending hello refuses incoming state without pairing, normalization or readiness', async () => {
  const h = await routeFixture('pending'), p = pending(h), before = deviceSetupRemovalImageDigest(await h.image(), () => {});
  await expect(p.controller.hello(p.reference)).rejects.toBeDefined(); expect(p.controller.state.phase).toBe('held'); expect(p.controller.state.knownRetired).toBe(false); expect(p.signerCalls).not.toHaveBeenCalled(); expect(deviceSetupRemovalImageDigest(await h.image(), () => {})).toBe(before);
});
it('pending hello requires an actual marked reference rather than discovering a fresh or ordinary target', async () => {
  const h = await routeFixture('initial'), p = pending(h); await expect(p.controller.hello({ profile: h.row.id })).rejects.toBeInstanceOf(TypeError); expect(p.signerCalls).not.toHaveBeenCalled(); expect(p.controller.initialState).toBeNull();
});
it('pending hello admission precedes caller getters and closing owns a queued native loader', async () => {
  const h = await routeFixture('initial'), p = pending(h), getter = vi.fn(() => h.row.id), actual = p.controller.hello(p.reference), result = actual.catch((error: unknown) => error);
  expect(await p.controller.hello({ get profile() { return getter(); }, reservation: h.row.deviceSetup })).toEqual({ kind: 'refused', reason: 'busy' }); expect(getter).not.toHaveBeenCalled();
  await p.controller.close(); expect(await result).toMatchObject({ name: 'AbortError' }); expect(p.signerCalls).not.toHaveBeenCalled();
});
it('pending hello denies data after caller abort in actual scope cleanup while hiding words on close', async () => {
  const h = await routeFixture('initial'), p = pending(h), abort = new AbortController(), cancel = OpeningScope.prototype.cancel; await p.controller.resume(p.reference);
  vi.spyOn(OpeningScope.prototype,'cancel').mockImplementation(function(this: OpeningScope) { cancel.call(this); abort.abort(); });
  await expect(p.controller.hello({ ...p.reference, signal: abort.signal })).rejects.toBeDefined(); const closing = p.controller.close(); expect(p.controller.initialState).toBeNull(); await closing;
});
it('pending hello ignores a synthetic abort event on an unrevoked genuine signal', async () => {
  const h = await routeFixture('initial'), p = pending(h), abort = new AbortController(), actual = p.ports.hello.db.profile.bind(p.ports.hello.db);
  p.ports.hello = { ...p.ports.hello, db: { async profile(id: string) { abort.signal.dispatchEvent(new Event('abort')); return actual(id); } } };
  const outcome = await p.controller.hello({ ...p.reference, signal: abort.signal }).then(value => ({ value }), error => ({ error }));
  expect(outcome).toMatchObject({ value: { kind: 'hello' } }); expect(p.signerCalls).not.toHaveBeenCalled();
});
it('closed pending hello refuses before caller identity getters', async () => {
  const h = await routeFixture('initial'), p = pending(h), getter = vi.fn(() => h.row.id); await p.controller.close();
  expect(await p.controller.hello({ get profile() { return getter(); } })).toEqual({ kind: 'refused', reason: 'cancelled' }); expect(getter).not.toHaveBeenCalled();
});

it('mounted pending transfer reads its actual cold original hello and grants only unverified local completion', async () => {
  const h = await routeFixture('initial'), inputs: string[] = [], before = deviceSetupRemovalImageDigest(await h.image(),() => {}), p = pending(h,undefined,async ({wire}) => { inputs.push(wire); });
  expect(await p.controller.transferHello(p.reference)).toMatchObject({ kind: 'finished',delivery: 'unverified',profile: h.row.id,reservation: h.row.deviceSetup,device: h.row.device });
  expect(inputs).toEqual([(await h.store.events())[0]!.wire]); expect(p.signerCalls).not.toHaveBeenCalled(); expect(p.controller.initialState).toBeNull(); expect(deviceSetupRemovalImageDigest(await h.image(),() => {})).toBe(before);
});
it('mounted pending transfer with no fixed host service refuses without connecting or changing the image', async () => {
  const h = await routeFixture('initial'), p = pending(h), before = deviceSetupRemovalImageDigest(await h.image(),() => {});
  expect(await p.controller.transferHello(p.reference)).toEqual({ kind: 'refused',reason: 'not-ready' }); expect(p.signerCalls).not.toHaveBeenCalled(); expect(deviceSetupRemovalImageDigest(await h.image(),() => {})).toBe(before);
});
it('mounted pending transfer preserves original words and uses no second signer after resume', async () => {
  const h = await routeFixture('initial'), p = pending(h,undefined,async () => {}); await p.controller.resume(p.reference); const dialogue = p.controller.initialState!.dialogue;
  expect((await p.controller.transferHello(p.reference)).kind).toBe('finished'); expect(p.controller.initialState!.dialogue).toBe(dialogue); expect(p.signerCalls).toHaveBeenCalledTimes(1);
});
it('mounted pending transfer Back owns actual I/O while words hide and competing getters stay cold', async () => {
  const h = await routeFixture('initial'), entered = deferred<void>(), finish = deferred<void>(), getter = vi.fn(() => h.row.id); unblock.push(() => finish.resolve()); let nested: Promise<void> | undefined;
  const p = pending(h,undefined,async ({signal}) => { signal.addEventListener('abort',() => { nested = p.controller.close(); }); entered.resolve(); await finish.promise; }); await p.controller.resume(p.reference);
  const result = p.controller.transferHello(p.reference).then(value => ({ value }),error => ({ error })); await Promise.race([entered.promise,result.then(() => { throw Error('mounted producer did not enter'); })]);
  expect(await p.controller.prepare({ get profile() { return getter(); },reservation: h.row.deviceSetup })).toEqual({ kind: 'refused',reason: 'busy' }); expect(getter).not.toHaveBeenCalled();
  const closing = p.controller.close(); let settled = false; void closing.then(() => { settled = true; });
  try { expect(nested).toBe(closing); expect(p.controller.close()).toBe(closing); expect(p.controller.initialState).toBeNull(); await tick(); expect(settled).toBe(false); }
  finally { finish.resolve(); }
  expect(await result).toMatchObject({ error: { known: { dispatched: true,settled: true,fulfilled: true } } }); await closing; expect((await h.db.profile(h.row.id))!.deviceSetup).toBe(h.row.deviceSetup);
});
it('mounted pending transfer retains admitted reference after a rejected possible effect', async () => {
  const h = await routeFixture('initial'), send = vi.fn(async () => { throw false; }), p = pending(h,undefined,send);
  const result = await p.controller.transferHello(p.reference).then(value => ({ value }),error => ({ error }));
  expect(result).toMatchObject({ error: { cause: false,known: { dispatched: true,settled: true,fulfilled: false } } });
  await expect(p.controller.transferHello({ profile: 'ab'.repeat(16),reservation: h.row.deviceSetup })).rejects.toBeInstanceOf(TypeError); expect(send).toHaveBeenCalledTimes(1); expect(p.signerCalls).not.toHaveBeenCalled();
});
it('mounted pending transfer refuses actual incoming images before dispatch without a signer or readiness', async () => {
  const h = await routeFixture('pending'), send = vi.fn(async () => {}), p = pending(h,undefined,send), before = deviceSetupRemovalImageDigest(await h.image(),() => {});
  const result = await p.controller.transferHello(p.reference).then(value => ({ value }),error => ({ error })); expect(result).toMatchObject({ error: { known: { dispatched: false,settled: false,fulfilled: false } } });
  expect(send).not.toHaveBeenCalled(); expect(p.signerCalls).not.toHaveBeenCalled(); expect(deviceSetupRemovalImageDigest(await h.image(),() => {})).toBe(before);
});
it('a removal whose last step failed says it failed, and the next command clears that', async () => {
  const h = await routeFixture('completed'), p = pending(h); p.ports.recordRemovalReminder = async () => { throw new Error('reminder'); };
  expect(p.controller.state.removalFailed).toBeFalsy();
  await expect(p.controller.remove(p.reference)).rejects.toThrow('reminder');
  expect(p.controller.state).toMatchObject({ phase: 'held', removalFailed: true }); expect(p.controller.state.knownRemoval?.registry).toBe(true);
});
