import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../test/fake-signer';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { verifySignedEvent } from '../core/events/event';
import { parseWire, wireJson } from '../core/events/wire';
import { OpeningScope } from '../core/opening';
import { DeviceSetupProtectedRead } from '../core/sync/device-setup-protected-read';
import { dbName } from '../core/store/store';
import { deviceSetupTargetPreparePorts, deviceSetupTargetInstallPorts, deviceSetupTargetCompletePorts, deviceSetupTargetRetirePorts } from '../ui/setup/device-setup-ports';
import { KEYS_DB, VALUES_STORE } from '../platform/browser/keystore-storage';
import { openDeviceDb } from '../platform/browser/device-db';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from './device-setup-target';
import { prepareDeviceSetupTargetInstallation, prepareDeviceSetupTargetInstallationWithSigner } from './device-setup-target-inspect';
import { installDeviceSetupTargetRoots, installDeviceSetupTargetRootsWithSigner } from './device-setup-target-install';
import { completeDeviceSetupTarget, completeDeviceSetupTargetWithSigner } from './device-setup-target-complete';
import { retireDeviceSetupTargetWithSigner } from './device-setup-target-retire';
import { writerLockName } from './key-names';
import { SIGNER_TIMEOUT_MS } from '../platform/browser/signer';

// Real native target/keys/Store and real strict SDK adapter. Only SDK method
// promises are controlled here; the separate actual-SDK/socket witness and native
// Chromium witness cover its internal implementation and real Web Locks.
const lib = vi.hoisted(() => ({ createBunkerSigner: vi.fn() }));
vi.mock('signet-login', () => lib);
const cleanup: (() => void | Promise<void>)[] = [];
beforeEach(() => { lib.createBunkerSigner.mockReset(); vi.stubGlobal('IDBKeyRange', IDBKeyRange); });
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const phases = ['prepare', 'install', 'complete', 'retire'] as const;
type Phase = typeof phases[number];
const req = <T>(r: IDBRequest<T>): Promise<T> => new Promise((yes, no) => { r.onsuccess = () => yes(r.result); r.onerror = () => no(r.error); });
async function harness(phase: Phase) {
  const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
  const target = await h.target(issued.qr), candidate = await h.source.acceptDeviceSetupSourceHello(target.original.wire);
  if (candidate.kind !== 'candidate') throw Error('fixture candidate');
  const bound = await h.source.confirmDeviceSetupSource(candidate.candidate); if (bound.kind !== 'bound') throw Error('fixture binding');
  const staged = await h.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw Error('fixture stage');
  const incoming = (await h.sourceStore.events()).filter(row => row.kind === 4460 || row.kind === 1059 && verifySignedEvent(parseWire(row.wire))!.tags.some(tag => tag[0] === 'p' && tag[1] === target.device.pubkey));
  await target.store.commit({ events: { put: incoming.map(row => ({ ...row, authored: false, imported: true })) } }); target.keys.lock();
  const scope = new OpeningScope(); cleanup.push(() => scope.cancel());
  // The pair fixture's registry is in-memory. Production retirement performs an
  // actual deviceDB2 compare-clear, so seed that same exact row for EVERY phase.
  const db = await openDeviceDb({ factory: h.factory, keyRange: IDBKeyRange }); cleanup.push(() => db.close());
  for (const row of await h.db.profiles()) {
    const { cursor: _cursor, published: _published, deviceSetup, ...insert } = row;
    if (deviceSetup !== undefined) await db.reserveDeviceSetupProfile(insert, deviceSetup); else await db.addProfile(insert);
  }
  const deps = { db, locks: h.locks, factory: h.factory, rng: h.ports.rng, keyStoreFor: h.keyStoreFor };
  const identity = fakeSigner({ key: h.s.fx.people.mum.key, clock: h.clock }), control = { scope, check() {} }, chain = h.s.fx.recordEvents.map(wireJson);
  const fixedPrepare = deviceSetupTargetPreparePorts(deps), fixedInstall = deviceSetupTargetInstallPorts(deps), fixedComplete = deviceSetupTargetCompletePorts(deps);
  if (phase !== 'prepare') await prepareDeviceSetupTargetInstallation({ ...fixedPrepare, signer: identity }, target.row.id, target.row.deviceSetup!, chain, control);
  if (phase === 'complete' || phase === 'retire') await installDeviceSetupTargetRoots({ ...fixedInstall, signer: identity }, target.row.id, target.row.deviceSetup!, control);
  if (phase === 'retire') await completeDeviceSetupTarget({ ...fixedComplete, signer: identity }, target.row.id, target.row.deviceSetup!, control);
  const raw = { pubkey: target.row.person, bunkerUri: '', signEvent: identity.signEvent,
    nip44: identity.nip44, nip46: { ping: async () => {} }, close: vi.fn(async () => {}) };
  lib.createBunkerSigner.mockImplementation((args: { uri: string }) => ({ ...raw, bunkerUri: args.uri }));
  const run = () => phase === 'prepare'
    ? prepareDeviceSetupTargetInstallationWithSigner(deviceSetupTargetPreparePorts(deps), target.row.id, target.row.deviceSetup!, chain, control)
    : phase === 'install'
      ? installDeviceSetupTargetRootsWithSigner(deviceSetupTargetInstallPorts(deps), target.row.id, target.row.deviceSetup!, control)
      : phase === 'complete'
        ? completeDeviceSetupTargetWithSigner(deviceSetupTargetCompletePorts(deps), target.row.id, target.row.deviceSetup!, control)
        : retireDeviceSetupTargetWithSigner(deviceSetupTargetRetirePorts(deps), target.row.id, target.row.deviceSetup!, control);
  const snapshot = async () => {
    const names = await target.store.metaNames('', 8192), meta: Record<string, string | null> = Object.create(null);
    for (const name of names.names) meta[name] = await target.store.meta(name);
    expect((await h.factory.databases()).some(db => db.name === KEYS_DB)).toBe(true);
    const keysDb = await req(h.factory.open(KEYS_DB));
    try {
      const tx = keysDb.transaction(VALUES_STORE, 'readonly'), done = new Promise<void>((yes, no) => { tx.oncomplete = () => yes(); tx.onabort = () => no(tx.error); });
      const store = tx.objectStore(VALUES_STORE), [keys, values] = await Promise.all([req(store.getAllKeys()), req(store.getAll())]); await done;
      return { rows: await target.store.readAll(), meta, keys, values, profile: await db.profile(target.row.id) };
    } finally { keysDb.close(); }
  };
  const held = async () => {
    expect(await h.locks.tryHold(writerLockName(target.device.pubkey))).toBeNull();
    expect(await h.locks.tryHold('fathom-write-' + dbName(target.device.pubkey))).toBeNull();
  };
  return { ...h, db, target, scope, deps, raw, run, snapshot, held };
}
function observe(job: Promise<unknown>): Promise<{ value: unknown } | { error: unknown }> {
  const observed = job.then(value => ({ value }), error => ({ error })); cleanup.push(async () => { await observed; }); return observed;
}

for (const phase of phases) {
  it(phase + ': both real writers and SDK key stay owned through delayed actual close', async () => {
    const h = await harness(phase), close = deferred<void>(), entered = deferred<void>();
    h.raw.close.mockImplementation(() => { entered.resolve(); return close.promise; });
    const result = observe(h.run()); cleanup.push(() => close.resolve());
    await Promise.race([entered.promise, result.then(() => { expect(h.raw.close).toHaveBeenCalledTimes(1); })]);
    await h.held(); const copy = lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey as Uint8Array;
    expect(copy.some(Boolean)).toBe(true); let finished = false; void result.then(() => { finished = true; });
    await tick(); expect(finished).toBe(false); close.resolve();
    expect(await result).toHaveProperty('value'); expect(copy).toEqual(new Uint8Array(32)); expect(lib.createBunkerSigner).toHaveBeenCalledTimes(1);
  });

  it(phase + ': cancellation during an actual connection retains both writers until late close and preserves the native image', async () => {
    const h = await harness(phase), before = await h.snapshot(), connected = deferred<typeof h.raw>(), close = deferred<void>();
    lib.createBunkerSigner.mockReturnValue(connected.promise); h.raw.close.mockImplementation(() => close.promise);
    const result = observe(h.run()); cleanup.push(() => { connected.resolve(h.raw); close.resolve(); });
    await vi.waitFor(() => expect(lib.createBunkerSigner).toHaveBeenCalledTimes(1)); h.scope.cancel();
    await h.held(); let finished = false; void result.then(() => { finished = true; }); await tick(); expect(finished).toBe(false);
    connected.resolve({ ...h.raw, bunkerUri: lib.createBunkerSigner.mock.calls[0]![0].uri });
    await vi.waitFor(() => expect(h.raw.close).toHaveBeenCalledTimes(1)); await h.held(); expect(finished).toBe(false);
    close.resolve(); expect(await result).toMatchObject({ error: { cause: { name: 'AbortError' } } });
    expect(await h.snapshot()).toEqual(before); expect(lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey).toEqual(new Uint8Array(32));
  });

  it(phase + ': wrong actual Signet identity closes its acquired signer without changing native state', async () => {
    const h = await harness(phase), before = await h.snapshot(); h.raw.pubkey = '1'.repeat(64);
    expect(await observe(h.run())).toHaveProperty('error');
    expect(h.raw.close).toHaveBeenCalledTimes(1); expect(await h.snapshot()).toEqual(before);
  });

  it(phase + ': false close failure preserves already committed phase effects and truthfully reports a hold', async () => {
    const h = await harness(phase), before = await h.snapshot(); h.raw.close.mockRejectedValue(false);
    const result = await observe(h.run()); expect(result).toMatchObject({ error: { cause: false } });
    const error = 'error' in result ? result.error : null;
    expect(error).toMatchObject(phase === 'prepare' ? { knownInstalling: true } : phase === 'install' ? { attemptedWrites: 6, acknowledgedWrites: 6 }
      : phase === 'complete' ? { knownCompleted: true } : { knownCleared: true, knownRetired: true });
    const after = await h.snapshot(); expect(after.rows).toEqual(before.rows);
    if (phase === 'install') { expect(after.values).not.toEqual(before.values); expect(after.meta).toEqual(before.meta); }
    else expect(after.meta).not.toEqual(before.meta);
    expect(lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey).toEqual(new Uint8Array(32));
  });

  it(phase + ': a protected foreign bootstrap refuses before contacting the SDK', async () => {
    const h = await harness(phase); await h.target.keys.unlockGrace();
    const raw = (await h.target.keys.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY))!;
    try { const body = JSON.parse(new TextDecoder().decode(raw)); body.profile = 'f'.repeat(32); await h.target.keys.put(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY, new TextEncoder().encode(JSON.stringify(body))); }
    finally { raw.fill(0); h.target.keys.lock(); }
    const before = await h.snapshot(); expect(await observe(h.run())).toHaveProperty('error');
    expect(lib.createBunkerSigner).not.toHaveBeenCalled(); expect(await h.snapshot()).toEqual(before);
  });
}

it('a proof/sealing failure of zero survives an additional false SDK-close failure', async () => {
  const h = await harness('prepare'), before = await h.snapshot(); h.deps.rng = { bytes() { throw 0; } }; h.raw.close.mockRejectedValue(false);
  expect(await observe(h.run())).toMatchObject({ error: { cause: 0, knownInstalling: false } });
  expect(h.raw.close).toHaveBeenCalledTimes(1); expect(await h.snapshot()).toEqual(before);
});

for (const phase of phases) it(phase + ': exactly one stored-URI read goes through the existing metered protected reader', async () => {
  const h = await harness(phase), get = vi.spyOn(DeviceSetupProtectedRead.prototype, 'get');
  expect(await observe(h.run())).toHaveProperty('value');
  expect(get.mock.calls.filter(([name]) => name === 'signer')).toHaveLength(1);
});

for (const phase of phases) it(phase + ': actual profile release settlement precedes the public handoff and preserves known effects on false rejection', async () => {
  const h = await harness(phase), entered = deferred<void>(), release = deferred<void>();
  const original = h.locks.tryHold.bind(h.locks);
  h.deps.locks = { ...h.locks, async tryHold(name) {
    const held = await original(name);
    if (!held || name !== writerLockName(h.target.device.pubkey)) return held;
    return { release() { const actual = (async () => { entered.resolve(); await release.promise; await held.release(); throw false; })(); void actual.catch(() => {}); return actual; } };
  } };
  const result = observe(h.run()); cleanup.push(() => release.resolve());
  await Promise.race([entered.promise, result.then(() => { expect(false, 'public result escaped before actual release').toBe(true); })]);
  expect(await h.locks.tryHold(writerLockName(h.target.device.pubkey))).toBeNull(); let done = false; void result.then(() => { done = true; }); await tick(); expect(done).toBe(false);
  release.resolve(); const observed = await result;
  expect(observed).toMatchObject({ error: { cause: false } });
  const error = 'error' in observed ? observed.error : null;
  expect(error).toMatchObject(phase === 'prepare' ? { knownInstalling: true } : phase === 'install' ? { attemptedWrites: 6, acknowledgedWrites: 6 }
    : phase === 'complete' ? { knownCompleted: true } : { knownCleared: true, knownRetired: true });
});

it('the real five-minute signer ceiling never releases phase writers before a late constructor and close retire', async () => {
  const h = await harness('prepare'), before = await h.snapshot(), connected = deferred<typeof h.raw>(), close = deferred<void>();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  lib.createBunkerSigner.mockReturnValue(connected.promise); h.raw.close.mockImplementation(() => close.promise);
  const result = observe(h.run()); cleanup.push(() => { connected.resolve(h.raw); close.resolve(); });
  await vi.waitFor(() => expect(lib.createBunkerSigner).toHaveBeenCalledTimes(1));
  let done = false; void result.then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(SIGNER_TIMEOUT_MS);
  expect(done).toBe(false); await h.held(); expect(lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey.some(Boolean)).toBe(true);
  connected.resolve({ ...h.raw, bunkerUri: lib.createBunkerSigner.mock.calls[0]![0].uri });
  await vi.waitFor(() => expect(h.raw.close).toHaveBeenCalledTimes(1)); expect(done).toBe(false); await h.held();
  close.resolve(); expect(await result).toMatchObject({ error: { cause: { name: 'TimeoutError' }, knownInstalling: false } });
  expect(await h.snapshot()).toEqual(before); expect(lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey).toEqual(new Uint8Array(32));
});
