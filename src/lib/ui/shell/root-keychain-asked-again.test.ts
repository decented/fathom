import { useWebSocketImplementation } from 'nostr-tools/pool';
import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../../test/fixtures/device-setup-pair';
import { ControlledSignetSocket } from '../../../../test/fixtures/signet-sdk-transport';
import { fakeSigner } from '../../../../test/fake-signer';
import { initializeDeviceSetupTarget } from '../../app/device-setup-target';
import { keychainDidNotAnswer } from '../../core/sync/device-setup-failure';
import { openDeviceDb } from '../../platform/browser/device-db';
import { desktopKeyStores } from '../../platform/desktop/keystore';
import { desktopVault, type DesktopVaultImage } from '../../platform/desktop/vault';
import { createApp } from './root';

// A keychain the shell gave no answer about at start (a stuck Secret Service, an error from `vault_status`), and a set-up on this device. The screens say "Unlock it, then press Continue" (or Remove,
// or Back and the step again), so the press has to ask the shell again (14 §5), as the open-failed screen's Try again does. Everything here is the real Root in its desktop form: the route, the
// controllers, the holder and `desktopKeyStores`, over a fake of the shell's IPC. The fake refuses with the shell's wire names (vault.rs), and "no answer" is a rejected `vault_status`, which `startStatus` reads as null at once.
const boundary = vi.hoisted(() => ({ pair: null as unknown as (...args: never[]) => Promise<unknown>, scan: null as unknown }));
vi.mock('../../platform/browser/device-setup-camera', () => ({ captureDeviceSetupCamera: async () => ({}), consumeDeviceSetupCameraScan: () => boundary.scan }));
vi.mock('../../platform/browser/device-setup-signer', async original => ({ ...await original<object>(), pairDeviceSetupSigner: (...args: never[]) => boundary.pair(...args) }));

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
class Channel extends EventTarget { onmessage: ((event: MessageEvent) => void) | null = null; postMessage() {} close() {} }
const outcome = <T>(job: Promise<T>) => job.then(value => ({ value }), (error: Error) => ({ error }));
const memoryStorage = () => {
  const map = new Map<string, string>();
  return { map, get length() { return map.size; }, key: (index: number) => [...map.keys()][index] ?? null, getItem: (name: string) => map.get(name) ?? null, setItem(name: string, value: string) { map.set(name, value); }, removeItem(name: string) { map.delete(name); } };
};

/** The shell's IPC, with the rules of vault.rs that matter here. */
function shell() {
  const images = new Map<string, DesktopVaultImage>(), calls: string[] = [];
  const state = { answers: false, keychain: true, serial: 0 };
  const invoke = async (command: string, args: { profile: string; expectedRevision: string | null; image: Pick<DesktopVaultImage, 'slots' | 'grace'> }): Promise<unknown> => {
    calls.push(command);
    if (command === 'vault_status') { if (!state.answers) throw 'io'; return { keychain: state.keychain, profiles: [...images.keys()] }; }
    if (command === 'vault_load') {
      const image = images.get(args.profile);
      if (image && !state.keychain) throw 'unavailable';
      return structuredClone(image ?? { revision: '0', slots: {}, grace: null });
    }
    if (command === 'vault_commit') {
      if (!state.keychain) throw 'unavailable';
      if ((images.get(args.profile)?.revision ?? '0') !== args.expectedRevision) throw 'conflict';
      const revision = (++state.serial).toString(16).padStart(32, '0');
      images.set(args.profile, structuredClone({ revision, ...args.image }));
      return { revision };
    }
    if (command === 'vault_destroy') { if (!state.keychain) throw 'unavailable'; images.delete(args.profile); return null; }
    return null;
  };
  return { images, calls, state, invoke };
}
const asked = (s: ReturnType<typeof shell>, command: string): number => s.calls.filter(call => call === command).length;

async function world(saved: boolean) {
  vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('BroadcastChannel', Channel);
  const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const db = await openDeviceDb({ factory: h.factory, keyRange: IDBKeyRange }); cleanup.push(() => db.close());
  vi.stubGlobal('indexedDB', h.factory);
  vi.spyOn(Date, 'now').mockReturnValue(h.clock.nowSeconds() * 1000);
  ControlledSignetSocket.configure(h.s.fx.people.mum.key.secretKey); ControlledSignetSocket.requests = []; ControlledSignetSocket.all = []; ControlledSignetSocket.observe = null; ControlledSignetSocket.observerErrors = [];
  useWebSocketImplementation(ControlledSignetSocket as unknown as typeof WebSocket); vi.stubGlobal('WebSocket', class { constructor() { throw Error('unexpected native SDK socket'); } });
  const s = shell(), local = memoryStorage(), issued = await h.source.issueDeviceSetupSource();
  if (issued.kind !== 'issued') throw Error('fixture issue');
  const signer = Object.assign(fakeSigner({ key: h.s.fx.people.mum.key, clock: h.clock }), { close() {} });
  boundary.scan = JSON.parse(issued.qr);
  boundary.pair = async () => ({ signer, bunkerUri: 'bunker://' + h.s.fx.people.mum.pubkey + '?relay=wss%3A%2F%2Frelay.primal.net' });
  // A set-up saved on this device by an earlier run of the app, whose keychain answered: its wrapping is in the vault, and in the same IndexedDB the app opens below.
  let reference: { profile: string; reservation: string } | null = null;
  if (saved) {
    s.state.answers = true;
    const earlier = desktopKeyStores({ status: { keychain: true, profiles: [] }, strings: local, vault: desktopVault(s.invoke as never), browser: () => { throw Error('the browser keystore must not be used'); } });
    const stores = new Map<string, ReturnType<typeof earlier.store>>();
    const keyStoreFor = (profileId: string) => { let store = stores.get(profileId); if (!store) { store = earlier.store({ profileId, idb: h.factory, locks: h.locks }); stores.set(profileId, store); } return store; };
    const result = await initializeDeviceSetupTarget({ ...h.ports, db, keyStoreFor }, issued.qr, { scope: h.targetScope, check() {}, onUri() {} });
    if (result.kind !== 'pending' || result.held !== null) throw Error('fixture target');
    for (const store of stores.values()) store.lock();
    const row = (await db.profile(result.profile))!;
    reference = { profile: row.id, reservation: row.deviceSetup! };
    s.state.answers = false; s.calls.length = 0;
  }
  const nativeLocks = { request(name: string, options: unknown, callback?: unknown) {
    const run = (typeof options === 'function' ? options : callback) as (lock: Lock | null) => Promise<unknown>, lock = { name, mode: 'exclusive' } as Lock;
    if (typeof options === 'function') return h.locks.withLock(name, () => run(lock));
    return (async () => { const held = await h.locks.tryHold(name); if (!held) return run(null); try { return await run(lock); } finally { await held.release(); } })();
  } } as unknown as LockManager;
  const win = Object.assign(new EventTarget(), { indexedDB: h.factory, localStorage: local, AbortSignal, BroadcastChannel: Channel, setTimeout, clearTimeout, setInterval, clearInterval, __TAURI_INTERNALS__: { invoke: s.invoke },
    navigator: { locks: nativeLocks, onLine: false, userAgent: 'keychain-asked-again', storage: { persist: async () => false } }, document: Object.assign(new EventTarget(), { visibilityState: 'visible' }), location: { hostname: 'fathom.test', origin: 'https://fathom.test' } }) as unknown as Window & typeof globalThis;
  vi.stubGlobal('window', win);
  const app = await createApp(win, {}); cleanup.push(async () => { app.controller.stop(); await app.dispose().catch(() => {}); });
  return { h, s, app, local, db, reference: reference! };
}
const video = {} as HTMLVideoElement;
async function pending(w: Awaited<ReturnType<typeof world>>) {
  const entry = w.app.deviceSetup.pending(); cleanup.push(() => entry.close().catch(() => {}));
  return { entry, value: await entry.ready };
}
async function camera(w: Awaited<ReturnType<typeof world>>) {
  const entry = w.app.deviceSetup.camera(); cleanup.push(() => entry.close().catch(() => {}));
  return { entry, value: await entry.ready };
}

describe('a keychain the shell gave no answer about at start, when a set-up step is pressed', () => {
  it('Continue: refused while there is still no answer, without touching the vault; once the shell answers, the same press goes on', async () => {
    const w = await world(true), { entry, value } = await pending(w);
    expect(asked(w.s, 'vault_status')).toBe(1);
    expect(await outcome(value.resume(w.reference))).toMatchObject({ error: { name: 'KeychainUnavailable' } });
    expect(asked(w.s, 'vault_status')).toBe(2); expect(asked(w.s, 'vault_load')).toBe(0);
    expect(await outcome(value.resume(w.reference))).toMatchObject({ error: { name: 'KeychainUnavailable' } });
    expect(asked(w.s, 'vault_status')).toBe(3); expect(asked(w.s, 'vault_load')).toBe(0);
    w.s.state.answers = true;
    expect(await value.resume(w.reference)).toMatchObject({ kind: 'pending', held: null });
    expect(asked(w.s, 'vault_status')).toBe(4); expect(asked(w.s, 'vault_load')).toBeGreaterThan(0);
    // Answered now: the next press doesn't wait on the shell again.
    await entry.close();
    const again = await pending(w);
    expect(await again.value.resume(w.reference)).toMatchObject({ kind: 'pending', held: null });
    expect(asked(w.s, 'vault_status')).toBe(4);
  });

  it('Back, then the step again: a new screen asks too', async () => {
    const w = await world(true), first = await pending(w);
    expect(await outcome(first.value.resume(w.reference))).toMatchObject({ error: { name: 'KeychainUnavailable' } });
    await first.entry.close();
    w.s.state.answers = true;
    const second = await pending(w);
    expect(await second.value.resume(w.reference)).toMatchObject({ kind: 'pending', held: null });
  });

  it('the cold continuation asks too', async () => {
    const w = await world(true), entry = w.app.deviceSetup.initialContinuation(); cleanup.push(() => entry.close().catch(() => {}));
    const value = await entry.ready;
    expect(await value.resume(w.reference)).toMatchObject({ kind: 'pending', held: 'keychain' });
    expect(asked(w.s, 'vault_status')).toBe(2); expect(asked(w.s, 'vault_load')).toBe(0);
    await entry.close();
    w.s.state.answers = true;
    const next = w.app.deviceSetup.initialContinuation(); cleanup.push(() => next.close().catch(() => {}));
    expect(await (await next.ready).resume(w.reference)).toMatchObject({ kind: 'pending', held: null });
  });

  it('Remove: refused while there is no answer, and it goes on and removes once the shell answers', async () => {
    const w = await world(true), { value } = await pending(w);
    expect(keychainDidNotAnswer((await outcome(value.remove(w.reference)) as { error: unknown }).error)).toBe(true);
    expect(asked(w.s, 'vault_load')).toBe(0); expect((await w.db.profile(w.reference.profile))?.deviceSetup).toBe(w.reference.reservation);
    w.s.state.answers = true;
    expect(await value.remove(w.reference)).toMatchObject({ kind: 'removed' });
    expect(await w.db.profile(w.reference.profile)).toBeFalsy();
  });

  it('a new-device scan: a fresh id is refused while there is no answer; pressed again once the shell answers, its image is in the keychain', async () => {
    const w = await world(false), first = await camera(w);
    expect(await first.value.start({ video })).toEqual({ kind: 'refused', reason: 'keychain' });
    expect(asked(w.s, 'vault_status')).toBe(2); expect(asked(w.s, 'vault_commit')).toBe(0); expect(w.s.images.size).toBe(0);
    await first.entry.close();
    w.s.state.answers = true;
    const second = await camera(w), result = await second.value.start({ video });
    expect(result).toMatchObject({ kind: 'pending', held: null });
    expect(w.s.images.has((result as { profile: string }).profile)).toBe(true);
    expect(w.local.map.size).toBe(0);
  });

  it('the shell answers that no keychain answers: a profile with a vault file stays refused, by the vault, and nothing falls back to local storage; the keychain coming back needs no restart', async () => {
    const w = await world(true), { value } = await pending(w);
    w.s.state.answers = true; w.s.state.keychain = false;
    expect(await outcome(value.resume(w.reference))).toMatchObject({ error: { name: 'KeychainUnavailable' } });
    expect(asked(w.s, 'vault_load')).toBeGreaterThan(0); expect(w.local.map.size).toBe(0);
    expect(keychainDidNotAnswer((await outcome(value.remove(w.reference)) as { error: unknown }).error)).toBe(true);
    expect(w.local.map.size).toBe(0);
    w.s.state.keychain = true;
    expect(await value.resume(w.reference)).toMatchObject({ kind: 'pending', held: null });
  });

  it('the shell answers that no keychain answers: a fresh id is new on a computer with no keychain, so local storage, as at a start that heard the same', async () => {
    const w = await world(false), { value } = await camera(w);
    w.s.state.answers = true; w.s.state.keychain = false;
    expect(await value.start({ video })).toMatchObject({ kind: 'pending', held: null });
    expect(w.s.images.size).toBe(0); expect(asked(w.s, 'vault_commit')).toBe(0);
    expect(w.local.map.size).toBeGreaterThan(0);
  });
});
