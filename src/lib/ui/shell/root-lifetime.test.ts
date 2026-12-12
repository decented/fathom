import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getPublicKey } from 'nostr-tools/pure';
import { inProcessLocks, insecureSeededRng } from '../../core/ports';
import { newDeviceKey, newClientKey } from '../../core/events/fact-event';
import * as setupSigners from '../setup/signers';
import type { PairedSigner } from '../setup/signers';
import { createProfile } from '../../app/profiles';
import { writeDeviceKey } from '../../app/key-names';
import { createApp, type App, type AppComposition } from './root';

const cleanup: (() => void | Promise<void>)[] = [];
const release: (() => void)[] = [];
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const outcome = <T>(job: Promise<T>) => job.then(value => ({ value }), error => ({ error }));
class Channel extends EventTarget { onmessage: ((event: MessageEvent) => void) | null = null; postMessage() {} close() {} }
beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('indexedDB', new IDBFactory()); vi.stubGlobal('BroadcastChannel', Channel); });
afterEach(async () => { for (const unblock of release.splice(0)) unblock(); for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
async function appFixture(release?: (name: string) => Promise<void>,composition: AppComposition = {}) {
  const inner = inProcessLocks();
  const locks = { request(name: string, options: unknown, callback?: unknown) {
    const run = (typeof options === 'function' ? options : callback) as (lock: Lock | null) => Promise<unknown>;
    const lock = { name, mode: 'exclusive' } as Lock;
    if (typeof options === 'function') return inner.withLock(name, () => run(lock));
    return (async () => { const held = await inner.tryHold(name); if (!held) return run(null);
      try { return await run(lock); } finally { try { await release?.(name); } finally { await held.release(); } }
    })();
  } } as unknown as LockManager;
  const values = new Map<string, string>();
  const localStorage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const win = Object.assign(new EventTarget(), { indexedDB, localStorage, AbortSignal, BroadcastChannel: Channel, setTimeout, clearTimeout,
    navigator: { locks, onLine: false, userAgent: 'synthetic', storage: { persist: async () => false } },
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }), location: { hostname: 'fathom.test', origin: 'https://fathom.test' } }) as unknown as Window & typeof globalThis;
  const app = await createApp(win,composition);
  cleanup.push(async () => { app.controller.stop(); await app.dispose().catch(() => {}); });
  return app;
}
async function openAdult(app: App, role: 'adult' | 'guardian' = 'adult') {
  const rng = insecureSeededRng('root-native-adult'), device = newDeviceKey(rng), person = getPublicKey(new Uint8Array(32).fill(0x33));
  cleanup.push(() => { device.secretKey.fill(0); });
  const row = await createProfile(app.db, { rng, clock: { nowSeconds: () => 1_800_000_000 } }, { person, device: device.pubkey, role, name: 'Synthetic', colour: 'blue' });
  const keys = app.keyStore(row.id); expect(await keys.unlockGrace()).toBe(true); await writeDeviceKey(keys, device); keys.lock();
  const opened = await app.runtime.openProfile(row); expect(opened.ok).toBe(true); if (!opened.ok) throw Error('synthetic profile did not open');
  await opened.session.ready(); return { row, session: opened.session, keys };
}
it('actual root target waits the entire admitted workflow, including late finally, before controller readiness', async () => {
  const app = await appFixture(), body = deferred<void>(), final = deferred<void>(), cleaning = deferred<void>();
  release.push(() => { body.resolve(); final.resolve(); }); let signal!: AbortSignal;
  const job = app.ordinary(async epoch => { signal = epoch; try { await body.promise; } finally { cleaning.resolve(); await final.promise; } });
  const entry = app.deviceSetup.camera(); cleanup.push(() => entry.close().catch(() => {})); let ready = false;
  const controller = entry.ready.then(value => { ready = true; return value; });
  expect(signal.aborted).toBe(true); expect(app.deviceSetup.mode()).toBe('target-preparing');
  const getter = vi.fn(() => 'unused'); const mode = Object.defineProperty({}, 'kind', { get: getter });
  expect(() => app.setup.signIn(mode as Parameters<App['setup']['signIn']>[0], { onUri() {}, onChecking() {} })).toThrowError();
  expect(getter).not.toHaveBeenCalled(); body.resolve(); await cleaning.promise; await tick(); expect(ready).toBe(false);
  final.resolve(); await job; expect((await controller).state.phase).toBe('idle'); await entry.close(); expect(app.deviceSetup.mode()).toBe('ordinary');
  expect(await app.ordinary(() => 42)).toBe(42); expect(await app.db.profiles()).toEqual([]);
});
it('actual root keeps one session facade and waits withHost bodies outside runtime logical job sets', async () => {
  const app = await appFixture(), notices: unknown[] = []; const off = app.runtime.subscribe(session => notices.push(session)); cleanup.push(off);
  const { session } = await openAdult(app); expect(app.runtime.current()).toBe(session); expect(notices.at(-1)).toBe(session);
  const body = deferred<void>(), final = deferred<void>(), cleaning = deferred<void>(); release.push(() => { body.resolve(); final.resolve(); });
  const job = session.withHost(async host => { expect(host.profile.role).toBe('adult'); try { await body.promise; } finally { cleaning.resolve(); await final.promise; } });
  // Ordinary bounded close has no registration for withHost; the independent root owner must retain it.
  await app.runtime.closeProfile(); expect(app.runtime.current()).toBeNull();
  const entry = app.deviceSetup.initialContinuation(); cleanup.push(() => entry.close().catch(() => {})); let ready = false;
  const controller = entry.ready.then(value => { ready = true; return value; }); body.resolve(); await cleaning.promise; await tick(); expect(ready).toBe(false);
  const callback = vi.fn(async () => {}); expect(() => session.withHost(callback)).toThrowError(); expect(callback).not.toHaveBeenCalled();
  final.resolve(); await job; expect((await controller).state.phase).toBe('idle'); await entry.close();
  expect(() => session.withHost(callback)).toThrowError(); expect(callback).not.toHaveBeenCalled();
});
it('actual root target retains native profile release after ordinary core close has returned', async () => {
  const freed = deferred<void>(), releasing = deferred<void>(); release.push(() => freed.resolve());
  const app = await appFixture(async name => { if (name.startsWith('fathom-db-')) { releasing.resolve(); await freed.promise; } });
  await openAdult(app); const entry = app.deviceSetup.camera(); cleanup.push(() => entry.close().catch(() => {})); let ready = false;
  const controller = entry.ready.then(value => { ready = true; return value; }); await releasing.promise; await tick(); expect(ready).toBe(false);
  freed.resolve(); expect((await controller).state.phase).toBe('idle'); await entry.close();
});
it('actual root source retains the same live core and gates ordinary callbacks until its controller closes', async () => {
  const app = await appFixture(), { session } = await openAdult(app), core = session.fathom(), snapshot = core.snapshot();
  const entry = app.deviceSetup.source(); cleanup.push(() => entry.close().catch(() => {})); const source = await entry.ready;
  expect(app.runtime.current()).toBe(session); expect(core.snapshot()).toBe(snapshot); expect(core.writable).toBe(true); expect(session.closed).toBe(false);
  const callback = vi.fn(async () => {}); expect(() => session.withHost(callback)).toThrowError(); expect(callback).not.toHaveBeenCalled();
  expect(() => app.runtime.closeProfile()).toThrowError(); expect(source.state.phase).toBe('idle');
  await entry.close(); expect(session.closed).toBe(false); expect(session.fathom()).toBe(core); expect(app.runtime.current()).toBe(session);
});
it('retained public key handles are gated before provider lookup and remain stale after target exit', async () => {
  const app = await appFixture(), keys = app.keyStore('a'.repeat(32)); const entry = app.deviceSetup.camera(); cleanup.push(() => entry.close().catch(() => {}));
  // The old epoch still permits admitted native cleanup during preparation.
  // A retained public key handle must already refuse fresh ordinary reads.
  expect(() => keys.isLocked()).toThrowError(); await entry.ready;
  expect(() => keys.get('unused')).toThrowError(); expect(() => keys.isLocked()).toThrowError(); expect(() => keys.unlockGrace()).toThrowError();
  await entry.close(); expect(() => keys.keyState()).toThrowError(); const next = app.keyStore('a'.repeat(32)); expect(next).not.toBe(keys); expect(await next.keyState()).toBe('new');
});
it('source refusal without an adult session closes cleanly and leaves ordinary admission available', async () => {
  const app = await appFixture(), entry = app.deviceSetup.source(); expect(await outcome(entry.ready)).toMatchObject({ error: { name: 'AbortError' } });
  await outcome(entry.close()); expect(await app.ordinary(() => 'continued')).toBe('continued');
});

it('the root permits a guardian adult source while the actual core retains ceremony eligibility authority', async () => {
  const app = await appFixture(), { session } = await openAdult(app, 'guardian'); const entry = app.deviceSetup.source(); cleanup.push(() => entry.close().catch(() => {}));
  const source = await entry.ready; expect(source.state.phase).toBe('idle'); expect(session.closed).toBe(false); await entry.close(); expect(session.closed).toBe(false);
});

it('captured ordinary pair/child factories refuse before caller getters during and after private target ownership', async () => {
  const app = await appFixture(), family = app.familyPorts({ confirm: async () => false, onChildUri() {} }), rekey = app.rekeyPorts({});
  const entry = app.deviceSetup.camera(); cleanup.push(() => entry.close().catch(() => {})); await entry.ready;
  const getter = vi.fn(() => { throw Error('caller getter must remain cold'); });
  const pair = Object.defineProperty({}, 'device', { get: getter }) as Parameters<typeof rekey.pairSigner>[0];
  const childPair = Object.defineProperty({}, 'clientKey', { get: getter }) as Parameters<typeof family.pairChildSigner>[0];
  const child = Object.defineProperty({}, 'child', { get: getter }) as Parameters<App['createChildKeyStore']>[0];
  expect(() => rekey.pairSigner(pair)).toThrowError(); expect(() => family.pairChildSigner(childPair)).toThrowError(); expect(() => app.createChildKeyStore(child)).toThrowError(); expect(getter).not.toHaveBeenCalled();
  await entry.close(); expect(() => rekey.pairSigner(pair)).toThrowError(); expect(() => family.pairChildSigner(childPair)).toThrowError(); expect(() => family.createChildKeyStore(child)).toThrowError(); expect(getter).not.toHaveBeenCalled();
});
it('retained destructive Store cleanup cannot act after its actual old cohort has drained', async () => {
  const app = await appFixture(), ports = app.restorePorts(), entry = app.deviceSetup.camera(); cleanup.push(() => entry.close().catch(() => {})); await entry.ready;
  const remove = vi.spyOn(indexedDB, 'deleteDatabase'); expect(() => ports.deleteStore('a'.repeat(64))).toThrowError(); expect(remove).not.toHaveBeenCalled();
  await entry.close(); expect(() => ports.deleteStore('a'.repeat(64))).toThrowError(); expect(remove).not.toHaveBeenCalled();
});
it('ordinary factory UI getters cannot reenter private admission during their own construction', async () => {
  const app = await appFixture(), lookup = vi.fn(() => { expect(() => app.deviceSetup.camera()).toThrowError(); return undefined; });
  app.rekeyPorts({ get askChildPin() { return lookup(); } }); expect(lookup).toHaveBeenCalledTimes(1); expect(app.deviceSetup.mode()).toBe('ordinary');
});

it('actual root disposal owns a late ordinary finally before closing its device database', async () => {
  const app = await appFixture(), { session } = await openAdult(app), body = deferred<void>(), done = deferred<void>(), cleaning = deferred<void>(); release.push(() => { body.resolve(); done.resolve(); });
  const work = session.withHost(async () => { try { await body.promise; } finally { cleaning.resolve(); await done.promise; } }); let closed = false;
  const disposing = app.dispose().then(() => { closed = true; }); expect(app.deviceSetup.mode()).toBe('retiring'); expect(() => app.ordinary(() => {})).toThrowError();
  body.resolve(); await cleaning.promise; await tick(); expect(closed).toBe(false); expect((await app.db.profiles()).length).toBe(1);
  done.resolve(); await work; await disposing; expect(session.closed).toBe(true); expect(app.deviceSetup.mode()).toBe('retired'); await expect(app.db.profiles()).rejects.toBeInstanceOf(Error);
});
it('actual private root disposal closes the controller and keeps all stale entry methods fenced', async () => {
  const app = await appFixture(), entry = app.deviceSetup.camera(), camera = await entry.ready; const disposing = app.dispose();
  expect(camera.state.phase).toBe('closing'); const getter = vi.fn(); const options = Object.defineProperty({}, 'video', { get: getter }) as Parameters<typeof camera.start>[0];
  expect(() => camera.start(options)).toThrowError(); expect(getter).not.toHaveBeenCalled(); await disposing; expect(camera.state.phase).toBe('closed'); expect(app.deviceSetup.mode()).toBe('retired');
});
it('a private pending root rejects a missing profile without ordinary namespace repair or a signer connection', async () => {
  const app = await appFixture(), entry = app.deviceSetup.pending(), pending = await entry.ready, open = vi.spyOn(indexedDB, 'open');
  await expect(pending.resume({ profile: 'a'.repeat(32), reservation: 'b'.repeat(32) })).rejects.toHaveProperty('reason', 'invalid-context'); expect(open).not.toHaveBeenCalled(); expect(await app.db.profiles()).toEqual([]); await entry.close();
});

it('a real marked target boots to the picker without opening an ordinary key namespace', async () => {
  const app = await appFixture(), profile = 'a'.repeat(32), reservation = 'b'.repeat(32);
  await app.db.reserveDeviceSetupProfile({ id: profile, person: 'c'.repeat(64), device: 'd'.repeat(64), role: 'adult', name: 'Synthetic', colour: 'blue', lock: 'none', lockRequired: false, setup: null, createdAt: 1 }, reservation);
  const open = vi.spyOn(indexedDB, 'open'); await app.controller.start(); expect(app.controller.state.screen).toBe('picker'); expect(app.controller.state.profile).toBeNull(); expect(open).not.toHaveBeenCalled();
});
it('source ownership pauses shell locks and picker timers without closing or reopening its actual core', async () => {
  const app = await appFixture(); await openAdult(app); await app.controller.start(); const session = app.runtime.current()!, core = session.fathom();
  const entry = app.deviceSetup.source(); cleanup.push(() => entry.close().catch(() => {})); await entry.ready; await app.controller.lockNow(); await app.controller.showPicker(); app.controller.activity();
  expect(session.closed).toBe(false); expect(app.runtime.current()).toBe(session); expect(app.controller.state.screen).toBe('open');
  await entry.close(); await app.controller.refreshProfile(); expect(app.runtime.current()).toBe(session); expect(session.fathom()).toBe(core);
});


it('actual root target retirement seals unsaved native drafts before ordinary RNG admission is fenced', async () => {
  const app = await appFixture(), { row, session } = await openAdult(app), id = 'e'.repeat(32);
  await session.drafts.open(); session.drafts.track(id, () => ({ kind: 'new', owner: row.person, fields: { text: 'Unsaved before camera setup' }, media: [] }));
  const entry = app.deviceSetup.camera(); cleanup.push(() => entry.close().catch(() => {}));
  expect(await outcome(entry.ready)).toHaveProperty('value'); await entry.close();
  const reopened = await app.runtime.openProfile(row); expect(reopened.ok).toBe(true); if (!reopened.ok) throw Error('expected ordinary reopen');
  await reopened.session.ready(); const draft = await reopened.session.drafts.read(id); expect(draft?.body.fields.text).toBe('Unsaved before camera setup');
});
it('actual root page disposal retains the sealed native editor draft before database retirement', async () => {
  const app = await appFixture(), { row, session } = await openAdult(app), id = 'f'.repeat(32);
  await session.drafts.open(); session.drafts.track(id, () => ({ kind: 'new', owner: row.person, fields: { text: 'Unsaved before database upgrade' }, media: [] }));
  expect(await outcome(app.dispose())).toEqual({ value: undefined });
  const { openIdbStore } = await import('../../platform/idb/idb-store'); const store = await openIdbStore({ factory: indexedDB, devicePubkey: row.device });
  try { const rows = await store.drafts(); expect(rows.map(draft => draft.id)).toContain(id); expect(rows.find(draft => draft.id === id)?.iv.byteLength).toBe(12); }
  finally { await store.close(); }
});


it('actual App disposal publishes one completion before a synchronous mode observer reenters it', async () => {
  const app = await appFixture(), close = vi.spyOn(app.db, 'close'); let nested: Promise<void> | null = null;
  app.deviceSetup.subscribe(mode => { if (mode === 'retiring') nested = app.dispose(); });
  const first = app.dispose(); expect(nested).toBe(first); expect(app.dispose()).toBe(first);
  await first; expect(close).toHaveBeenCalledTimes(1); expect(app.deviceSetup.mode()).toBe('retired');
});

it('actual App disposal fences ordinary admission before controller cleanup dispatch', async () => {
  const app = await appFixture(), original = app.controller.stop.bind(app.controller), dispatch = vi.fn(); let refused = false;
  vi.spyOn(app.controller, 'stop').mockImplementation(() => {
    try { void app.ordinary(dispatch); } catch { refused = true; }
    original();
  });
  await app.dispose(); expect(refused).toBe(true); expect(dispatch).not.toHaveBeenCalled();
});

it('Root hello host construction is inert and default camera transfer has no provider', async () => {
  const app = await appFixture(), entry = app.deviceSetup.camera(), getter = vi.fn(); cleanup.push(() => entry.close().catch(() => {})); const controller = await entry.ready;
  expect(await controller.transferHello({ get signal() { return getter(); } })).toEqual({ kind: 'refused',reason: 'not-ready' }); expect(getter).not.toHaveBeenCalled(); await entry.close();
});
it('Root captures only own hello data callables without invoking an accessor or opening native storage', async () => {
  const getter = vi.fn(() => async () => {}), open = vi.spyOn(indexedDB,'open');
  const port = Object.defineProperty({},'send',{ enumerable: true,get: getter }) as NonNullable<AppComposition['deviceSetupHelloTransport']>;
  await expect(appFixture(undefined,{ deviceSetupHelloTransport: port })).rejects.toBeInstanceOf(TypeError); expect(getter).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled();
});
it('Root refuses additional host endpoint authority without reading that getter', async () => {
  const getter = vi.fn(() => 'wss://unused'), open = vi.spyOn(indexedDB,'open');
  const port = { send: async () => {},get endpoint() { return getter(); } };
  await expect(appFixture(undefined,{ deviceSetupHelloTransport: port })).rejects.toBeInstanceOf(TypeError); expect(getter).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled();
});

// A displayed child code is useful only while its pairing is actually pending.
function childPairHarness(app: App, shown: (string | null)[]) {
  const family = app.familyPorts({ confirm: async () => false, onChildUri: uri => { shown.push(uri); } });
  const clientKey = newClientKey(insecureSeededRng('child-pair-display'));
  cleanup.push(() => { clientKey.secretKey.fill(0); });
  return (signal = new AbortController().signal) => family.pairChildSigner({ clientKey, signal, onUri: uri => family.onChildUri?.(uri) });
}

it('actual family ports dismiss a child code when the pairing times out', async () => {
  const expired = Object.assign(new Error('pairing expired'), { name: 'TimeoutError' });
  vi.spyOn(setupSigners, 'pairSigner').mockImplementationOnce(async args => { args.onUri('expired-code'); throw expired; });
  const app = await appFixture(), shown: (string | null)[] = [], pair = childPairHarness(app, shown);
  await expect(pair()).rejects.toBe(expired);
  expect(shown).toEqual(['expired-code', null]);
});

it('actual family ports dismiss the code once a child signer is connected', async () => {
  const signer = { pubkey: 'b'.repeat(64) } as PairedSigner['signer'];
  vi.spyOn(setupSigners, 'pairSigner').mockImplementationOnce(async args => { args.onUri('connected-code'); return { signer, bunkerUri: 'synthetic' }; });
  const app = await appFixture(), shown: (string | null)[] = [], pair = childPairHarness(app, shown);
  await expect(pair()).resolves.toBe(signer);
  expect(shown).toEqual(['connected-code', null]);
});

it('a late old pairing cannot replace or dismiss a newer child code from another ports instance', async () => {
  let rejectOld!: (error: Error) => void, rejectNew!: (error: Error) => void;
  let oldUri!: (uri: string) => void;
  const oldWork = new Promise<PairedSigner>((_, reject) => { rejectOld = reject; });
  const newWork = new Promise<PairedSigner>((_, reject) => { rejectNew = reject; });
  const expired = Object.assign(new Error('pairing expired'), { name: 'TimeoutError' });
  release.push(() => { rejectOld(expired); rejectNew(expired); });
  vi.spyOn(setupSigners, 'pairSigner')
    .mockImplementationOnce(args => { oldUri = args.onUri; args.onUri('old-code'); return oldWork; })
    .mockImplementationOnce(args => { args.onUri('new-code'); return newWork; });
  const app = await appFixture(), shown: (string | null)[] = [];
  const old = outcome(childPairHarness(app, shown)()), next = outcome(childPairHarness(app, shown)());
  expect(shown.at(-1)).toBe('new-code');
  oldUri('late-old-code');
  expect(shown.at(-1)).toBe('new-code');
  rejectOld(expired); await old;
  expect(shown.at(-1)).toBe('new-code');
  rejectNew(expired); await next;
  expect(shown.at(-1)).toBeNull();
});

it('a child pair settling after private target admission cannot call the retired UI', async () => {
  let reject!: (error: Error) => void;
  const expired = Object.assign(new Error('pairing expired'), { name: 'TimeoutError' });
  const work = new Promise<PairedSigner>((_, no) => { reject = no; });
  release.push(() => reject(expired));
  vi.spyOn(setupSigners, 'pairSigner').mockImplementationOnce(args => { args.onUri('retiring-code'); return work; });
  const app = await appFixture(), shown: (string | null)[] = [], job = outcome(childPairHarness(app, shown)());
  const entry = app.deviceSetup.camera(); cleanup.push(() => entry.close().catch(() => {}));
  reject(expired); await job; await entry.ready;
  expect(shown).toEqual(['retiring-code']);
  await entry.close();
});

it('an aborted child pairing clears its code while the ordinary screen is still live', async () => {
  const aborted = Object.assign(new Error('pairing cancelled'), { name: 'AbortError' });
  vi.spyOn(setupSigners, 'pairSigner').mockImplementationOnce(args => {
    args.onUri('cancelled-code');
    return new Promise((_, reject) => args.signal!.addEventListener('abort', () => reject(aborted), { once: true }));
  });
  const app = await appFixture(), shown: (string | null)[] = [], controller = new AbortController();
  const job = outcome(childPairHarness(app, shown)(controller.signal));
  controller.abort();
  expect(await job).toEqual({ error: aborted });
  expect(shown).toEqual(['cancelled-code', null]);
});
