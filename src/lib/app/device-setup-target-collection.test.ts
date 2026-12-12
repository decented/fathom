import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { readDeviceKey, writerLockName } from './key-names';
import { initializeDeviceSetupTarget } from './device-setup-target';
import { collectDeviceSetupTargetInput, type DeviceSetupTargetCollectionPorts } from './device-setup-target-collection';
import * as ingress from './device-setup-target-ingress';
import * as auth from './device-setup-removal-authenticate';
import * as nativeIngress from '../platform/idb/device-setup-ingress-store';
import { OpeningScope } from '../core/opening';
import { inProcessLocks } from '../core/ports';
import { dbName } from '../core/store/store';
import { profileKeyStore, type DeviceSetupExistingKeyStore, type ProfileKeyStore } from '../platform/browser/keystore';
import { idbGraceSlots } from '../platform/browser/keystore-storage';
import { openIdbStore } from '../platform/idb/idb-store';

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
  const packet = await h.source.readDeviceSetupSourcePacket(bound.fact);
  if (packet.kind !== 'packet') throw Error('fixture packet');
  const wires = packet.wires, scope = new OpeningScope(); cleanup.push(() => scope.cancel());
  const ports = { db: h.db, factory: h.factory, strings, locks: h.locks, clock: h.clock }, control = { scope, check() {} };
  const run = (collect: DeviceSetupTargetCollectionPorts['collect'] = async ({ accept }) => { for (const wire of wires) accept(wire); }) =>
    collectDeviceSetupTargetInput({ ...ports, collect }, row.id, row.deviceSetup!, control);
  return { ...h, row, device, key, store, wires, scope, ports, control, run, bound };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
const profile = '01'.repeat(16), reservation = '02'.repeat(16);
function inputOnly(collect: DeviceSetupTargetCollectionPorts['collect']) {
  const scope = new OpeningScope(); cleanup.push(() => scope.cancel());
  const db = { profile: vi.fn(async () => { throw Error('unexpected native profile access'); }) };
  const ports: DeviceSetupTargetCollectionPorts = { db, factory: new IDBFactory(), strings: { getItem() { return null; }, setItem() {}, removeItem() {} },
    locks: inProcessLocks(), clock: { nowSeconds: () => 1800000000 }, collect };
  const control = { scope, check() {} };
  return { ports, scope, control, run: () => collectDeviceSetupTargetInput(ports, profile, reservation, control) };
}

it('collects actual production source packets without any native writer and then authenticates the entire target image', async () => {
  const h = await harness(), read = vi.spyOn(h.db, 'profile');
  await expect(h.run(async function (this: unknown, args) {
    expect(this).toBeUndefined(); expect(Object.keys(args).sort()).toEqual(['accept', 'profile', 'reservation', 'signal']); expect(Object.isFrozen(args)).toBe(true);
    expect(read).not.toHaveBeenCalled();
    const held = await h.locks.tryHold(writerLockName(h.row.device)); expect(held).not.toBeNull(); await held!.release();
    await h.locks.withLock('fathom-write-' + dbName(h.row.device), async () => { for (const wire of h.wires) args.accept(wire); });
    expect(read).not.toHaveBeenCalled();
  })).resolves.toEqual({ kind: 'stored', received: h.wires.length, added: h.wires.length });
  expect((await h.store.events()).length).toBe(h.wires.length + 1);
});
it('reports an authenticated duplicate retry with known zero additions', async () => {
  const h = await harness(); await h.run(); const before = await h.store.readAll();
  await expect(h.run()).resolves.toEqual({ kind: 'stored', received: h.wires.length, added: 0 }); expect(await h.store.readAll()).toEqual(before);
});
it('does not persist a valid prefix when the complete collected image is missing a bound fact', async () => {
  const h = await harness(), before = await h.store.readAll();
  await expect(h.run(async ({ accept }) => { for (const wire of h.wires) if ((JSON.parse(wire) as { id: string }).id !== h.bound.fact) accept(wire); })).rejects.toMatchObject({ knownAdded: null });
  expect(await h.store.readAll()).toEqual(before);
});
it('repeats native ownership proof after collection instead of trusting the original profile reference', async () => {
  const h = await harness(), before = await h.store.readAll();
  await expect(h.run(async ({ accept }) => { for (const wire of h.wires) accept(wire); await h.db.removeProfile(h.row.id); })).rejects.toMatchObject({ knownAdded: null });
  expect(await h.store.readAll()).toEqual(before);
});
it('holds a busy native target after input collection without having owned its writer during input', async () => {
  const h = await harness(), holds: { release(): void | Promise<void> }[] = [];
  try { await expect(h.run(async ({ accept }) => { const held = await h.locks.tryHold(writerLockName(h.row.device)); expect(held).not.toBeNull(); if (held) holds.push(held); for (const wire of h.wires) accept(wire); })).rejects.toMatchObject({ knownAdded: null, cause: { reason: 'busy' } }); }
  finally { for (const held of holds) await held.release(); }
  expect(await h.store.events()).toHaveLength(1);
});
it('keeps actual input work admitted until physical settlement after cancellation', async () => {
  const h = await harness(), entered = deferred(), finish = deferred(); let settled = false, late = false;
  const running = h.run(async ({ accept, signal }) => { accept(h.wires[0]!); entered.resolve(); await finish.promise; expect(signal.aborted).toBe(true); try { accept(h.wires[1]!); } catch { late = true; } });
  void running.then(() => { settled = true; }, () => { settled = true; }); await entered.promise; h.scope.cancel(); await new Promise(resolve => setTimeout(resolve, 0));
  expect(settled).toBe(false); const held = await h.locks.tryHold(writerLockName(h.row.device)); expect(held).not.toBeNull(); await held!.release();
  finish.resolve(); await expect(running).rejects.toMatchObject({ knownAdded: null }); expect(late).toBe(true); expect(await h.store.events()).toHaveLength(1);
});
it('retains the first callback failure even when the provider catches it and throws a different falsy error', async () => {
  let first: unknown, stoppedAtRefusal: boolean | null = null;
  const h = inputOnly(async ({ accept, signal }) => { try { accept(''); } catch (error) { first = error; } stoppedAtRefusal = signal.aborted; throw 0; });
  const result = await h.run().catch(error => error);
  expect(result).toMatchObject({ knownAdded: null, cause: first }); expect(first).toBeDefined(); expect(stoppedAtRefusal).toBe(true); expect(h.ports.db.profile).not.toHaveBeenCalled();
});
it('retains a falsy input provider rejection and discards every earlier wire', async () => {
  const h = inputOnly(async ({ accept }) => { accept('ciphertext'); throw 0; });
  await expect(h.run()).rejects.toMatchObject({ knownAdded: null, cause: 0 }); expect(h.ports.db.profile).not.toHaveBeenCalled();
});
it('returns waiting for empty input without granting native zero-addition credit', async () => {
  const native = vi.spyOn(ingress, 'receiveDeviceSetupTargetBatch'), h = inputOnly(async () => {});
  await expect(h.run()).resolves.toEqual({ kind: 'waiting', received: 0 }); expect(native).not.toHaveBeenCalled(); expect(h.ports.db.profile).not.toHaveBeenCalled();
});
it('rejects invalid identifiers before reading an input provider getter', async () => {
  const h = inputOnly(async () => {}), read = vi.fn(() => h.ports.collect), ports = { ...h.ports, get collect() { return read(); } };
  await expect(collectDeviceSetupTargetInput(ports, 'invalid', reservation, h.control)).rejects.toMatchObject({ cause: { reason: 'invalid-context' }, knownAdded: null }); expect(read).not.toHaveBeenCalled();
});
it('rejects an already retired invocation before reading any provider port', async () => {
  const h = inputOnly(async () => {}), read = vi.fn(() => h.ports.db); h.scope.cancel();
  await expect(collectDeviceSetupTargetInput({ ...h.ports, get db() { return read(); } }, profile, reservation, h.control)).rejects.toMatchObject({ knownAdded: null }); expect(read).not.toHaveBeenCalled();
});
it('fences a collect getter that cancels before returning its callable', async () => {
  const h = inputOnly(async () => {}), call = vi.fn(async () => {});
  await expect(collectDeviceSetupTargetInput({ ...h.ports, get collect() { h.scope.cancel(); return call; } }, profile, reservation, h.control)).rejects.toMatchObject({ knownAdded: null }); expect(call).not.toHaveBeenCalled();
});
it('preserves an exact falsy collect getter failure', async () => {
  const h = inputOnly(async () => {});
  await expect(collectDeviceSetupTargetInput({ ...h.ports, get collect(): DeviceSetupTargetCollectionPorts['collect'] { throw 0; } }, profile, reservation, h.control)).rejects.toMatchObject({ knownAdded: null, cause: 0 });
});
it('charges duplicate occurrences against the 16384 occurrence limit before native proof', async () => {
  const h = inputOnly(async ({ accept, signal }) => { let refused = 0; for (let index = 0; index < 16385; index++) { try { accept('x'); } catch { refused++; } } expect(refused).toBe(1); expect(signal.aborted).toBe(true); });
  await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'scope-too-large' }, knownAdded: null }); expect(h.ports.db.profile).not.toHaveBeenCalled();
});
it('measures actual UTF8 bytes before admitting a per-wire value', async () => {
  const h = inputOnly(async ({ accept, signal }) => { expect(() => accept('é'.repeat(524289))).toThrowError(expect.objectContaining({ reason: 'scope-too-large' })); expect(signal.aborted).toBe(true); });
  await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'scope-too-large' }, knownAdded: null }); expect(h.ports.db.profile).not.toHaveBeenCalled();
});
it('charges repeated wire bytes against the entire 8MiB budget', async () => {
  const h = inputOnly(async ({ accept, signal }) => { const wire = 'x'.repeat(1024 * 1024); let refused = 0; for (let index = 0; index < 9; index++) { try { accept(wire); } catch { refused++; } } expect(refused).toBe(1); expect(signal.aborted).toBe(true); });
  await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'scope-too-large' }, knownAdded: null }); expect(h.ports.db.profile).not.toHaveBeenCalled();
});
it('passes every duplicate to the fixed native owner rather than filtering a favorable subset', async () => {
  const native = vi.spyOn(ingress, 'receiveDeviceSetupTargetBatch').mockResolvedValue({ added: 0 }), h = inputOnly(async ({ accept }) => { for (let index = 0; index < 16384; index++) accept('x'); });
  await expect(h.run()).resolves.toEqual({ kind: 'stored', received: 16384, added: 0 }); expect(native.mock.calls[0]![3]).toHaveLength(16384);
});
it('captures the fixed native port references before the input provider can replace them', async () => {
  const native = vi.spyOn(ingress, 'receiveDeviceSetupTargetBatch').mockResolvedValue({ added: 0 });
  const h = inputOnly(async ({ accept }) => { h.ports.factory = new IDBFactory(); h.ports.db = { profile: async () => null }; accept('x'); }), original = { db: h.ports.db, factory: h.ports.factory };
  await h.run(); expect(native.mock.calls[0]![0].db).toBe(original.db); expect(native.mock.calls[0]![0].factory).toBe(original.factory);
});
it('retires retained input callbacks after a successful terminal', async () => {
  let accept!: (wire: string) => void;
  const h = inputOnly(async args => { accept = args.accept; }); await h.run();
  expect(() => accept('late')).toThrowError(expect.objectContaining({ reason: 'retired' })); expect(h.ports.db.profile).not.toHaveBeenCalled();
});
it('poisons an in-flight native proof on a caught late input callback and drains actual native work', async () => {
  const h = await harness(), entered = deferred(), finish = deferred(), actual = auth.authenticateDeviceSetupIngressImage; let accept!: (wire: string) => void, settled = false;
  vi.spyOn(auth, 'authenticateDeviceSetupIngressImage').mockImplementation(async (...args) => { entered.resolve(); await finish.promise; return actual(...args); });
  const running = h.run(async args => { accept = args.accept; for (const wire of h.wires) accept(wire); });
  void running.then(() => { settled = true; }, () => { settled = true; }); await Promise.race([entered.promise, running.then(() => { throw Error('native proof did not enter'); })]);
  expect(() => accept(h.wires[0]!)).toThrowError(expect.objectContaining({ reason: 'retired' })); await new Promise(resolve => setTimeout(resolve, 0)); expect(settled).toBe(false);
  expect(await h.locks.tryHold(writerLockName(h.row.device))).toBeNull(); finish.resolve();
  await expect(running).rejects.toMatchObject({ cause: { reason: 'retired' }, knownAdded: null }); expect(await h.store.events()).toHaveLength(1);
  const held = await h.locks.tryHold(writerLockName(h.row.device)); expect(held).not.toBeNull(); await held!.release();
});
it('retains known durable additions when the native terminal throws a falsy failure', async () => {
  const h = await harness(), actual = nativeIngress.commitDeviceSetupIngress;
  vi.spyOn(nativeIngress, 'commitDeviceSetupIngress').mockImplementation(async args => { await actual(args); throw 0; });
  await expect(h.run()).rejects.toMatchObject({ knownAdded: h.wires.length, cause: 0 }); expect(await h.store.events()).toHaveLength(h.wires.length + 1);
});
it('retains known durable zero when a duplicate native terminal throws a falsy failure', async () => {
  const h = await harness(); await h.run(); const actual = nativeIngress.commitDeviceSetupIngress;
  vi.spyOn(nativeIngress, 'commitDeviceSetupIngress').mockImplementation(async args => { await actual(args); throw 0; });
  await expect(h.run()).rejects.toMatchObject({ knownAdded: 0, cause: 0 });
});
it('preserves known additions while denying success revoked by final input-listener cleanup', async () => {
  const h = await harness(); let live = true; h.control.check = () => { if (!live) throw 0; };
  await expect(h.run(async ({ accept, signal }) => { for (const wire of h.wires) accept(wire); signal.addEventListener('abort', () => { live = false; }); })).rejects.toMatchObject({ knownAdded: h.wires.length, cause: 0 });
  expect(await h.store.events()).toHaveLength(h.wires.length + 1);
});
it('preserves known additions and the actual external-listener retirement failure', async () => {
  const h = await harness(), remove = h.scope.signal.removeEventListener.bind(h.scope.signal);
  vi.spyOn(h.scope.signal, 'removeEventListener').mockImplementation((...args) => { remove(...args); throw 0; });
  await expect(h.run()).rejects.toMatchObject({ knownAdded: h.wires.length, cause: 0 });
});

it('collection native dispatch fact stays false when actual input fails before native ingress', async () => {
  const h = inputOnly(async ({ accept }) => { accept('ciphertext'); throw undefined; });
  await expect(h.run()).rejects.toMatchObject({ cause: undefined, knownAdded: null, nativeStarted: false }); expect(h.ports.db.profile).not.toHaveBeenCalled();
});
it('collection native dispatch fact records the actual native attempt even when another real writer is busy', async () => {
  const h = await harness(), lease = await h.locks.tryHold(writerLockName(h.row.device)); if (!lease) throw Error('fixture native writer');
  try { await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'busy' }, knownAdded: null, nativeStarted: true }); }
  finally { await lease.release(); }
  expect(await h.store.events()).toHaveLength(1);
});
it('collection native dispatch fact retains actual late additions after a real commit and genuine cancellation', async () => {
  const h = await harness(), commit = nativeIngress.commitDeviceSetupIngress;
  vi.spyOn(nativeIngress, 'commitDeviceSetupIngress').mockImplementation(async args => { await commit(args); h.scope.cancel(); });
  await expect(h.run()).rejects.toMatchObject({ cause: { name: 'AbortError' }, knownAdded: h.wires.length, nativeStarted: true }); expect(await h.store.events()).toHaveLength(h.wires.length + 1);
});
