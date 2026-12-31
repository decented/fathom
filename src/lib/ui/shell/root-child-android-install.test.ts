import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { addChild, familyWorld, SAM } from '../../../../test/fakes/family-world';
import { inProcessLocks } from '../../core/ports';
import { dbName } from '../../core/store/store';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from '../../app/records';
import { removeChildDevice } from '../../app/child-devices';
import { readDeviceKey } from '../../app/key-names';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { parseChildDeviceSetupQr, type DeviceSetupQr } from '../../core/sync/device-setup-qr';
import { epochIndexName, epochKeyName, rootKeyName, rootsIndexName } from '../../core/keys/keyring';
import { parseEpochId } from '../../core/keys/vault';
import { openKeysDb, VALUES_STORE } from '../../platform/browser/keystore-storage';
import type { AndroidVault, AndroidVaultImage } from '../../platform/android/vault';
import type { SessionKeyStore } from '../../app/runtime-ports';
import type { App } from './root';

// Actual Android composition root, bridge, JS key adapter, ceremony/proof and
// installer. Only Capacitor, camera, transport, IndexedDB and Web Locks stand in.
// This does not establish Android IPC, OS sealing, optical reads or phone use.
// The primary test reproduced the original Android NotSupported guard before enabling.
const native = vi.hoisted(() => ({
  vault: null as AndroidVault | null,
  calls: [] as string[], unexpected: [] as string[], kept: [] as string[][],
  qr: null as unknown,
  /** The profiles whose reminders were cancelled, where that may happen; null where it may not. */
  cleared: null as string[] | null,
}));
vi.mock('@capacitor/core', () => {
  const unexpected = (name: string): never => { native.unexpected.push(name); throw new Error('Unexpected native call: ' + name); };
  const reminders = {
    async status() { native.calls.push('reminders.status'); return { notifications: 'denied', exactAlarms: false, exactAlarmsSettable: false }; },
    async keepProfiles({ profiles }: { profiles: string[] }) { native.calls.push('reminders.keepProfiles'); native.kept.push([...profiles]); },
    async requestNotifications() { return unexpected('reminders.requestNotifications'); },
    async replaceAll() { return unexpected('reminders.replaceAll'); },
    async clear({ profile }: { profile: string }) { if (!native.cleared) return unexpected('reminders.clear'); native.cleared.push(profile); },
    async openSettings() { return unexpected('reminders.openSettings'); },
    async takeOpenPath() { return unexpected('reminders.takeOpenPath'); },
  };
  return { Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' }, registerPlugin(name: string) {
    native.calls.push('register.' + name);
    if (name === 'FathomVault' && native.vault) return native.vault;
    if (name === 'FathomReminders') return reminders;
    return unexpected('register.' + name);
  } };
});
vi.mock('../../platform/browser/device-setup-camera', () => ({
  captureDeviceSetupCamera: async () => ({}), consumeDeviceSetupCameraScan: () => native.qr,
}));

class Channel extends EventTarget {
  onmessage: ((event: MessageEvent) => void) | null = null;
  postMessage() {} close() {}
}
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  const failures: unknown[] = [];
  for (const close of cleanup.splice(0).reverse()) { try { await close(); } catch (error) { failures.push(error); } }
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals();
  // Startup sweeping deliberately catches native errors; inspect the independent
  // record as well, rather than accepting an error swallowed by production code.
  if (native.unexpected.length) failures.push(new Error('Unexpected native calls: ' + native.unexpected.join(', ')));
  native.vault = null;
  if (failures.length) throw new AggregateError(failures, 'root fixture retirement failed');
});
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

function fakeNativeVault() {
  const images = new Map<string, AndroidVaultImage>();
  const hooks: { commit?: () => Promise<void>; loadCode?: string; uncertain?: boolean; /** The namespaces whose keys may be deleted. */ gone?: string[] } = {};
  let revision = 0, commits = 0;
  // The combined phone lineage has biometric methods on the same native plugin.
  // This fixture has no biometric copy/hardware; prompting must remain impossible.
  const absentBiometrics = {
    async biometricStatus({ credentialId }: { namespace: string; credentialId: string | null }) {
      native.calls.push('vault.biometricStatus');
      if (credentialId !== null) { native.unexpected.push('vault.biometricStatus.withCredential'); throw new Error('fixture must have no biometric copy'); }
      return { status: 'no-hardware' as const };
    },
    async biometricCancel() { native.calls.push('vault.biometricCancel'); },
    async biometricForget({ keep }: { namespace: string; keep: string | null }) {
      native.calls.push('vault.biometricForget');
      if (keep !== null) { native.unexpected.push('vault.biometricForget.withCredential'); throw new Error('fixture must retain no biometric copy'); }
    },
    async biometricEnrolBegin(): Promise<never> { native.unexpected.push('vault.biometricEnrolBegin'); throw new Error('no biometric prompt allowed'); },
    async biometricEnrolFinish(): Promise<never> { native.unexpected.push('vault.biometricEnrolFinish'); throw new Error('no biometric enrolment allowed'); },
    async biometricUnwrap(): Promise<never> { native.unexpected.push('vault.biometricUnwrap'); throw new Error('no biometric unwrap allowed'); },
  };
  const vault: AndroidVault & typeof absentBiometrics = {
    ...absentBiometrics,
    async load({ namespace }) {
      native.calls.push('vault.load');
      if (hooks.loadCode) throw Object.assign(new Error('test native load failure'), { code: hooks.loadCode });
      return structuredClone(images.get(namespace) ?? { revision: '0', slots: {}, grace: null });
    },
    async commit(args) {
      native.calls.push('vault.commit');
      const check = (): void => { if ((images.get(args.namespace)?.revision ?? '0') !== args.revision) throw Object.assign(new Error('test CAS conflict'), { code: 'Busy' }); };
      check(); commits++; await hooks.commit?.();
      // Recheck after the test gate. Check and commit have no intervening await.
      check();
      const image: AndroidVaultImage = structuredClone({ revision: (++revision).toString(16).padStart(32, '0'), slots: args.slots, grace: args.grace });
      images.set(args.namespace, image);
      if (hooks.uncertain) throw Object.assign(new Error('test persisted commit with lost acknowledgement'), { code: 'StorageUncertain' });
      return { revision: image.revision };
    },
    async destroy({ namespace }) { if (hooks.gone) { hooks.gone.push(namespace); images.delete(namespace); return; } native.unexpected.push('vault.destroy'); throw new Error('child install must not destroy native data'); },
  };
  return { vault, hooks, images, commits: () => commits };
}

// Preserve the callback promise as the actual hold. Unlike an always-granted
// shim, ifAvailable refuses contention and a queued AbortSignal leaves the queue.
function lockManager(): LockManager {
  const locks = inProcessLocks();
  return { async request(name: string, options: unknown, callback?: unknown) {
    const opts = typeof options === 'function' ? {} : options as LockOptions;
    const run = (typeof options === 'function' ? options : callback) as (lock: Lock | null) => unknown;
    if (opts.mode === 'shared' || opts.steal) throw new Error('unexpected Web Lock mode');
    const lock = { name, mode: 'exclusive' } as Lock;
    if (opts.ifAvailable) {
      const held = await locks.tryHold(name);
      if (!held) return await run(null);
      try { return await run(lock); } finally { await held.release(); }
    }
    if (opts.signal) {
      const held = await locks.hold!(name, opts.signal);
      try { return await run(lock); } finally { await held.release(); }
    }
    return locks.withLock(name, async () => run(lock));
  } } as unknown as LockManager;
}

async function fixture() {
  vi.stubEnv('VITE_FATHOM_TARGET', 'android');
  vi.stubEnv('VITE_FATHOM_TEST_SIGNER', ''); vi.resetModules();
  native.calls = []; native.unexpected = []; native.kept = []; native.cleared = null;
  const storage = fakeNativeVault(); native.vault = storage.vault;
  const factory = new IDBFactory();
  vi.stubGlobal('indexedDB', factory); vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('BroadcastChannel', Channel);
  const win = Object.assign(new EventTarget(), {
    indexedDB: factory, localStorage: new Map(), AbortSignal, BroadcastChannel: Channel, setTimeout, clearTimeout,
    navigator: { locks: lockManager(), onLine: false, userAgent: 'android-root-child-test', storage: { persist: async () => false } },
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }), location: { hostname: 'localhost', origin: 'https://localhost' },
  });
  // Align protocol clocks without freezing Date.now or the test wait deadlines.
  const world = familyWorld({ startMs: Date.now(), outboxEndpoints: browserEndpointCodec });
  cleanup.push(() => world.main.runtime.closeProfile());
  const row = await world.setUpGuardian(undefined, { lock: false });
  const guardian = await world.open(world.main.runtime, row);
  cleanup.push(() => guardian.close());
  await addChild(world, guardian, 'sam', { ...SAM, profile: undefined });
  await guardian.withHost(async host => {
    const record = await signRecord(host.signer!, nextRecord(latestRecordEvent(host.fathom().snapshot()!), { storage: { mode: 2, relays: ['wss://relay.one.example', 'wss://relay.two.example'], media: [] } }), world.clock.nowSeconds());
    const saved = await host.fathom().save(familyFact(record));
    if (!saved.ok) throw new Error('guardian mode 2 refused: ' + saved.reason);
  });
  await guardian.settled();
  const core = guardian.fathom(), child = core.snapshot()!.ledger.record.children[0]!.pubkey;
  let issued!: Extract<Awaited<ReturnType<typeof core.issueChildDeviceSetup>>, { ok: true }>, wires: readonly string[] = [];
  const hellos: string[] = [];
  /** The guardian shows a new code. */
  const showCode = async (): Promise<void> => {
    const made = await core.issueChildDeviceSetup({ child });
    if (!made.ok) throw new Error('guardian issue refused: ' + made.reason);
    issued = made; wires = []; hellos.length = 0;
    cleanup.push(() => core.closeChildDeviceSetup(made.ceremony));
    const qr = parseChildDeviceSetupQr(made.qr);
    if (!qr) throw new Error('guardian did not issue a valid child QR');
    native.qr = qr as DeviceSetupQr;
  };
  await showCode();
  const { createApp } = await import('./root');
  const { settledNativeReminderWork } = await import('../../app/native-reminder-queue');
  const apps = new Set<App>();
  cleanup.push(async () => {
    const results = await Promise.allSettled([...apps].map(app => app.dispose()));
    await settledNativeReminderWork();
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  });
  let rootsOpened = 0;
  const openRoot = async () => {
    const app = await createApp(win as never, {
      liveSync: false, recordMediaConsent: false,
      deviceSetupHelloTransport: { async send({ wire }) { hellos.push(wire); } },
      deviceSetupInputTransport: { async collect({ accept }) { for (const wire of wires) accept(wire); } },
    });
    apps.add(app); rootsOpened++;
    await vi.waitFor(() => expect(native.kept.length).toBe(rootsOpened));
    await settledNativeReminderWork();
    return app;
  };
  const app = await openRoot();
  expect(native.kept).toEqual([[]]); expect(await app.db.profiles()).toEqual([]);
  const confirm = async () => {
    expect(hellos).toHaveLength(1);
    expect((await core.acceptChildDeviceSetupHello(issued.ceremony, hellos[0]!)).kind).toBe('candidate');
    const confirmed = await core.confirmChildDeviceSetup(issued.ceremony);
    if (confirmed.kind !== 'bound') throw new Error('guardian confirm refused: ' + confirmed.reason);
    const packet = await core.childDeviceSetupPacket(issued.ceremony);
    if (packet.kind !== 'packet') throw new Error('guardian packet refused: ' + packet.reason);
    wires = packet.wires;
  };
  return { app, openRoot, apps, storage, factory, core, child, guardianPerson: guardian.profile.person, confirm, guardian, world, showCode };
}

async function absent(keys: SessionKeyStore, name: string) {
  const value = await keys.get(name);
  try { expect(value === null).toBe(true); } finally { value?.fill(0); }
}
async function valueNames(factory: IDBFactory, profileId: string): Promise<string[]> {
  const db = await openKeysDb(factory);
  try {
    const tx = db.transaction(VALUES_STORE, 'readonly');
    const done = new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); });
    const read = new Promise<IDBValidKey[]>((resolve, reject) => {
      const request = tx.objectStore(VALUES_STORE).getAllKeys(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    const results = await Promise.allSettled([read, done]);
    if (results[0]!.status !== 'fulfilled') throw results[0]!.reason;
    if (results[1]!.status !== 'fulfilled') throw results[1]!.reason;
    const prefix = profileId + '/';
    return results[0]!.value.map(name => {
      if (typeof name !== 'string' || !name.startsWith(prefix)) throw new Error('unexpected target key namespace');
      return name.slice(prefix.length);
    });
  } finally { db.close(); }
}
async function assertScope(h: Awaited<ReturnType<typeof fixture>>, app: App, profileId: string) {
  const keys = app.keyStore(profileId); expect(await keys.unlockGrace()).toBe(true);
  try {
    const device = await readDeviceKey(keys);
    try {
      expect(device !== null).toBe(true);
      expect(device!.pubkey).toBe((await app.db.profile(profileId))!.device);
      expect(device!.secretKey.some(byte => byte !== 0)).toBe(true);
    } finally { device?.secretKey.fill(0); }
    await absent(keys, 'signer'); await absent(keys, 'session');
    const record = h.core.snapshot()!.ledger.record;
    const own = record.vaults.find(vault => vault.pubkey === h.child)!.tiers['own']!;
    const guardian = record.vaults.find(vault => vault.pubkey === h.guardianPerson)!;
    const allowed = new Set([own, guardian.tiers['family']!]);
    for (const vault of record.vaults) {
      await absent(keys, rootKeyName(vault.vaultId, vault.rootFp)); await absent(keys, rootsIndexName(vault.vaultId));
      for (const tier of Object.values(vault.tiers)) if (!allowed.has(tier)) await absent(keys, epochIndexName(tier));
    }
    for (const tier of allowed) {
      const index = await keys.get(epochIndexName(tier));
      try {
        expect(index !== null).toBe(true);
        const epochs: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(index!));
        if (!Array.isArray(epochs)) throw new Error('epoch index is not a list');
        expect(epochs.length).toBeGreaterThan(0); expect(new Set(epochs).size).toBe(epochs.length);
        for (const epoch of epochs) {
          if (typeof epoch !== 'string' || parseEpochId(epoch) === null) throw new Error('invalid epoch id');
          const value = await keys.get(epochKeyName(tier, epoch));
          try { expect(value !== null).toBe(true); expect(value?.byteLength).toBe(32); } finally { value?.fill(0); }
        }
      } finally { index?.fill(0); }
    }
    const names = await valueNames(h.factory, profileId);
    expect(names).toContain('device');
    expect(names.some(name => name.startsWith('root:') || name.startsWith('roots:'))).toBe(false);
    for (const name of names) if (name.startsWith('epoch:') || name.startsWith('epochs:')) expect(allowed.has(name.split(':')[1]!)).toBe(true);
  } finally { keys.lock(); }
}

it('installs and reopens a guardian-issued child through the Android root', async () => {
  const h = await fixture(), gate = deferred(); let entered = false;
  h.storage.hooks.commit = async () => { if (!entered) { entered = true; await gate.promise; } };
  // FEATURE RED: must throw NotSupported here on the unchanged guarded root,
  // after the native startup and independent guardian issuance above succeeded.
  const entry = h.app.deviceSetup.childCamera();
  let receiving: Promise<void> | undefined, closing: Promise<void> | undefined;
  try {
    const target = await entry.ready;
    await target.start({ video: {} as HTMLVideoElement }); expect(target.state.phase).toBe('words'); await h.confirm();
    receiving = target.receive(); void receiving.catch(() => {});
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
    expect(target.state).toMatchObject({ phase: 'receiving', installing: true });
    expect(await h.app.db.profiles()).toEqual([]);
    let retired = false; closing = entry.close().then(() => { retired = true; }); void closing.catch(() => {});
    await tick(); expect(retired).toBe(false);
    const ordinary = vi.fn(); expect(() => h.app.ordinary(ordinary)).toThrow(); expect(ordinary).not.toHaveBeenCalled();
    expect(() => h.app.keyStore('not-yet-published')).toThrow();
    gate.resolve();
    expect((await Promise.allSettled([receiving, closing])).map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(h.app.deviceSetup.mode()).toBe('ordinary'); await h.app.ordinary(ordinary); expect(ordinary).toHaveBeenCalledTimes(1);
    const rows = await h.app.db.profiles(); expect(rows).toHaveLength(1);
    const row = rows[0]!; expect(row.role).toBe('child'); expect(row.person).toBe(h.child);
    await assertScope(h, h.app, row.id);
    await h.app.dispose(); h.apps.delete(h.app);
    const reopened = await h.openRoot();
    await assertScope(h, reopened, row.id);
    const opened = await reopened.runtime.openProfile(row);
    if (!opened.ok) throw new Error('fresh actual root refused installed child: ' + opened.reason);
    await opened.session.ready();
    expect(opened.session.profile.person).toBe(h.child); expect(opened.session.profile.role).toBe('child');
    expect(opened.session.fathom().writable).toBe(true); expect(opened.session.signer()).toBeNull();
    expect(opened.session.fathom().snapshot()!.ledger.record.familyId).toBe(h.core.snapshot()!.ledger.record.familyId);
    // A child's open root cannot become the guardian source of another setup.
    const source = reopened.deviceSetup.childSource(h.child);
    await expect(source.ready).rejects.toMatchObject({ name: 'AbortError' });
    await expect(source.close()).rejects.toMatchObject({ name: 'AbortError' });
    expect(native.calls.filter(call => call.startsWith('register.') && !['register.FathomVault', 'register.FathomReminders'].includes(call))).toEqual([]);
    expect(native.unexpected).toEqual([]);
  } finally {
    gate.resolve(); await Promise.allSettled([...(receiving ? [receiving] : []), ...(closing ? [closing] : [])]); await entry.close();
  }
}, 30_000);

it('sets the phone up again after its device was removed, on the actual databases and keys, and finishes at the next start what a stop left of the old profile', async () => {
  const h = await fixture(), databases = async () => (await h.factory.databases()).map((d) => d.name);
  const target = async (app: App) => {
    const entry = app.deviceSetup.childCamera(), controller = await entry.ready;
    await controller.start({ video: {} as HTMLVideoElement }); await h.confirm(); await controller.receive();
    return { entry, controller };
  };
  const first = await target(h.app); expect(first.controller.state.phase).toBe('done'); await first.entry.close();
  const old = (await h.app.db.profiles())[0]!;
  expect(await h.guardian.withHost((host) => removeChildDevice(host, { db: h.world.db, confirm: async () => true }, { device: old.device }, new AbortController().signal))).toEqual({ status: 'done' });
  await h.guardian.settled(); await h.showCode();
  const again = await target(h.app), namespace = [...h.storage.images.keys()];
  expect(again.controller.state).toMatchObject({ phase: 'removed-here', child: 'Sam' });
  expect(await h.app.db.profiles()).toEqual([old]); expect(await databases()).toContain(dbName(old.device)); expect(namespace).toHaveLength(1);
  // The app is stopped as it goes to delete the old profile: the new one is in its place already, and the old one is only what is left over.
  const real = h.factory.deleteDatabase.bind(h.factory), stopped = vi.spyOn(h.factory, 'deleteDatabase').mockImplementation(() => { throw new Error('stopped'); });
  h.storage.hooks.gone = []; native.cleared = [];
  await again.controller.setUpAgain(); expect(again.controller.state.phase).toBe('done'); await again.entry.close();
  expect(stopped).toHaveBeenCalledTimes(1);
  const [row, ...more] = await h.app.db.profiles(); expect(more).toEqual([]);
  expect(row).toMatchObject({ person: h.child, replaced: [{ id: old.id, device: old.device }] }); expect(row!.device).not.toBe(old.device);
  expect(await databases()).toEqual(expect.arrayContaining([dbName(old.device), dbName(row!.device)])); expect(h.storage.hooks.gone).toEqual([]); expect(native.cleared).toEqual([old.id]);
  await h.app.dispose(); h.apps.delete(h.app); stopped.mockImplementation(real);
  const reopened = await h.openRoot();
  await vi.waitFor(async () => expect((await reopened.db.profiles())[0]!.replaced).toEqual([]), { timeout: 10_000 });
  expect(await databases()).not.toContain(dbName(old.device)); expect(h.storage.hooks.gone).toEqual(namespace); expect(h.storage.images.size).toBe(1);
  await assertScope(h, reopened, row!.id);
  const opened = await reopened.runtime.openProfile((await reopened.db.profiles())[0]!);
  if (!opened.ok) throw new Error('the new profile was refused: ' + opened.reason);
  await opened.session.ready(); expect(opened.session.profile.person).toBe(h.child); expect(opened.session.fathom().writable).toBe(true);
  expect(native.unexpected).toEqual([]);
}, 60_000);

for (const failure of ['uncertain-commit', 'key-lost'] as const) {
  it(`actual Android root leaves no child registry row after ${failure}`, async () => {
    const h = await fixture();
    if (failure === 'uncertain-commit') h.storage.hooks.uncertain = true; else h.storage.hooks.loadCode = 'KeyLost';
    const entry = h.app.deviceSetup.childCamera();
    try {
      const target = await entry.ready;
      await target.start({ video: {} as HTMLVideoElement }); await h.confirm();
      await expect(target.receive()).rejects.toMatchObject({ name: failure === 'uncertain-commit' ? 'StorageUncertain' : 'KeyLost' });
      expect(await h.app.db.profiles()).toEqual([]); expect(target.state.installing).toBe(false);
      expect(h.storage.commits()).toBe(failure === 'uncertain-commit' ? 1 : 0);
      expect(h.storage.images.size).toBe(failure === 'uncertain-commit' ? 1 : 0);
      await entry.close();
      const ordinary = vi.fn(); await h.app.ordinary(ordinary); expect(ordinary).toHaveBeenCalledTimes(1);
    } finally { await entry.close(); }
  });
}

it('actual Android root without a guardian session cannot issue a usable child code', async () => {
  const h = await fixture(), entry = h.app.deviceSetup.childSource(h.child);
  await expect(entry.ready).rejects.toMatchObject({ name: 'AbortError' });
  await expect(entry.close()).rejects.toMatchObject({ name: 'AbortError' });
  expect(h.storage.commits()).toBe(0); expect(await h.app.db.profiles()).toEqual([]);
});

// A closed TEST guardian is seeded through public adapters, not a user restore.
// Its identity connection is deliberately omitted: child setup uses the bound
// guardian device and real link/root/chain authority, not an identity signature.
async function guardianRootFixture() {
  vi.stubEnv('VITE_FATHOM_TARGET', 'android');
  vi.stubEnv('VITE_FATHOM_TEST_SIGNER', ''); vi.resetModules();
  native.calls = []; native.unexpected = []; native.kept = []; native.cleared = null;
  const storage = fakeNativeVault(); native.vault = storage.vault;
  const factory = new IDBFactory();
  vi.stubGlobal('indexedDB', factory); vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('BroadcastChannel', Channel);
  vi.stubGlobal('WebSocket', class { constructor() { native.unexpected.push('WebSocket'); throw new Error('no identity or relay socket belongs to this root fixture'); } });
  const win = Object.assign(new EventTarget(), {
    indexedDB: factory, localStorage: new Map(), AbortSignal, BroadcastChannel: Channel, setTimeout, clearTimeout,
    navigator: { locks: lockManager(), onLine: false, userAgent: 'android-root-guardian-test', storage: { persist: async () => false } },
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }), location: { hostname: 'localhost', origin: 'https://localhost' },
  });
  const world = familyWorld({ startMs: Date.now(), outboxEndpoints: browserEndpointCodec });
  cleanup.push(() => world.main.runtime.closeProfile());
  const row = await world.setUpGuardian(undefined, { lock: false });
  const external = await world.open(world.main.runtime, row);
  cleanup.push(() => external.close());
  await addChild(world, external, 'sam', { ...SAM, profile: undefined });
  await external.withHost(async host => {
    const record = await signRecord(host.signer!, nextRecord(latestRecordEvent(host.fathom().snapshot()!), { storage: { mode: 2, relays: ['wss://relay.one.example', 'wss://relay.two.example'], media: [] } }), world.clock.nowSeconds());
    const saved = await host.fathom().save(familyFact(record));
    if (!saved.ok) throw new Error('source seed mode 2 refused: ' + saved.reason);
  });
  await external.stopOutbox(); await external.settled();
  const { CLIENT_LINKS_NAME } = await import('../../app/key-names');
  const copies = new Map<string, Uint8Array>();
  cleanup.push(() => { for (const bytes of copies.values()) bytes.fill(0); copies.clear(); });
  const seed = await external.withHost(async host => {
    const snapshot = host.fathom().snapshot();
    if (!snapshot) throw new Error('completed test guardian has no snapshot');
    const child = snapshot.ledger.record.children[0]!.pubkey;
    for (const name of world.innerOf(row.id).names) {
      if (name === 'signer' || name === 'session' || name === CLIENT_LINKS_NAME) continue;
      const bytes = await host.keyStore.get(name);
      if (bytes) copies.set(name, bytes);
    }
    expect(copies.has('device')).toBe(true); expect(copies.has('meta')).toBe(true);
    expect(copies.has('signer') || copies.has('session') || copies.has(CLIENT_LINKS_NAME)).toBe(false);
    const rows = await host.store.readAll(), page = await host.store.metaNames('', 8192);
    expect(page.more).toBe(false); expect(rows.blobHashes).toEqual([]); expect(await host.store.drafts()).toEqual([]);
    const meta: Record<string, string | null> = Object.create(null);
    for (const name of page.names) meta[name] = await host.store.meta(name);
    return { rows, meta, deleted: await host.store.deletedRows(), child, head: snapshot.ledger.record.eventId,
      familyId: snapshot.ledger.record.familyId, source: host.profile.person, device: host.profile.device };
  });
  // The test clock is static and all source jobs were settled. Close its runtime
  // before the copied device identity is opened in the separate Android store.
  await world.main.runtime.closeProfile();
  expect(world.main.runtime.current()).toBeNull();
  const savedRow = await world.db.profile(row.id);
  if (!savedRow || savedRow.role !== 'guardian') throw new Error('source seed is not a completed guardian');

  const collector: { input?: import('./root').DeviceSetupHelloCollectInput } = {};
  const sent: { packets: { wires: readonly string[]; index: readonly string[]; relays: readonly string[] }[] } = { packets: [] };
  const retired = { reader: false };
  const { createApp } = await import('./root');
  const { settledNativeReminderWork } = await import('../../app/native-reminder-queue');
  const app = await createApp(win as never, {
    liveSync: false, recordMediaConsent: false,
    deviceSetupHelloCollector: { async collect(input) {
      collector.input = input;
      await new Promise<void>(resolve => {
        if (input.signal.aborted) { resolve(); return; }
        input.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      retired.reader = true;
    } },
    deviceSetupSourceTransport: { async send(input) {
      sent.packets.push({ wires: [...input.wires], index: [...input.index], relays: [...input.relays] });
    } },
  });
  cleanup.push(async () => { try { await app.dispose(); } finally { await settledNativeReminderWork(); } });
  await vi.waitFor(() => expect(native.kept).toEqual([[]])); await settledNativeReminderWork();
  expect(await app.db.profiles()).toEqual([]);
  const keys = app.keyStore(savedRow.id);
  expect(await keys.unlockGrace()).toBe(true);
  try {
    for (const [name, bytes] of copies) { try { await keys.put(name, bytes); } finally { bytes.fill(0); } }
    await absent(keys, 'signer'); await absent(keys, 'session'); await absent(keys, CLIENT_LINKS_NAME);
  } finally { keys.lock(); for (const bytes of copies.values()) bytes.fill(0); copies.clear(); }
  const { openIdbStore } = await import('../../platform/idb/idb-store');
  const imported = await openIdbStore({ factory, devicePubkey: savedRow.device });
  try {
    // Copy actual sealed metadata and its key; never plant plaintext authority.
    await imported.commit({ events: { put: seed.rows.events }, parked: { put: seed.rows.parked }, outbox: { put: seed.rows.outbox }, deleted: { put: seed.deleted }, meta: seed.meta });
  } finally { await imported.close(); }
  const { createProfile } = await import('../../app/profiles');
  // Registry publication comes last, after actual Android key/value and store writes.
  const registered = await createProfile(app.db, { rng: world.rng, clock: world.clock }, {
    id: savedRow.id, person: savedRow.person, device: savedRow.device, role: 'guardian', name: savedRow.name, colour: savedRow.colour,
    lock: 'none', lockRequired: false, setup: null, familyId: savedRow.familyId, anchor: savedRow.anchor,
  });
  const opened = await app.runtime.openProfile(registered);
  if (!opened.ok) throw new Error('actual Android guardian opening refused: ' + opened.reason);
  await opened.session.ready();
  const core = opened.session.fathom(), snapshot = core.snapshot();
  if (!snapshot) throw new Error('actual Android guardian has no loaded snapshot');
  expect(core.writable).toBe(true); expect(opened.session.profile.role).toBe('guardian'); expect(opened.session.signer()).toBeNull();
  expect(snapshot.ledger.record.eventId).toBe(seed.head);
  expect(snapshot.ledger.record.children.find(child => child.pubkey === seed.child)?.links.some(link => link.guardian === seed.source)).toBe(true);
  const vault = snapshot.ledger.record.vaults.find(value => value.pubkey === seed.child)!;
  expect(await core.holdsRoot(vault.vaultId, vault.rootFp)).toBe(true);
  expect(native.unexpected).toEqual([]);
  return { app, seed, collector, sent, retired };
}

async function decodeActualChildQr(drawing: import('../setup/qr').QrPath): Promise<DeviceSetupQr> {
  const scale = 6, edge = drawing.size * scale;
  if (!Number.isSafeInteger(drawing.size) || drawing.size < 21 || drawing.size > 200) throw new Error('invalid actual source QR size');
  const pixels = new Uint8ClampedArray(edge * edge * 4).fill(255);
  try {
    const runs = [...drawing.path.matchAll(/M(\d+) (\d+)h(\d+)v1h-(\d+)z/g)];
    if (!runs.length || runs.map(run => run[0]).join('') !== drawing.path) throw new Error('unexpected actual QR drawing grammar');
    for (const run of runs) {
      const x = Number(run[1]), y = Number(run[2]), width = Number(run[3]), backwards = Number(run[4]);
      if (width !== backwards || width < 1 || x + width > drawing.size || y >= drawing.size) throw new Error('actual QR run out of range');
      for (let py = y * scale; py < (y + 1) * scale; py++) for (let px = x * scale; px < (x + width) * scale; px++) {
        const offset = (py * edge + px) * 4; pixels[offset] = 0; pixels[offset + 1] = 0; pixels[offset + 2] = 0;
      }
    }
    const decoder = await import('jsqr');
    const decoded = decoder.default(pixels, edge, edge, { inversionAttempts: 'dontInvert' });
    if (!decoded) throw new Error('actual guardian QR drawing did not decode');
    const { expandDeviceSetupQr } = await import('../../core/sync/device-setup-qr');
    return parseChildDeviceSetupQr(expandDeviceSetupQr(decoded.data));
  } finally { pixels.fill(0); }
}

it('issues and confirms a usable guardian-issued child through the Android root', async () => {
  const h = await guardianRootFixture();
  // Independent SOURCE FEATURE RED on today's unchanged Android guard, after
  // the actual guardian root has reloaded valid signed and sealed fixture state.
  const entry = h.app.deviceSetup.childSource(h.seed.child);
  const { OpeningScope } = await import('../../core/opening');
  const scope = new OpeningScope();
  let target: import('../../core').DeviceKey | undefined;
  try {
    const source = await entry.ready; await source.start();
    expect(source.state.phase).toBe('showing'); expect(source.state.qr !== null).toBe(true);
    const qr = await decodeActualChildQr(source.state.qr!);
    expect(qr.type).toBe('fathom-child-device-setup'); expect(qr.person).toBe(h.seed.child);
    expect(qr.device).toBe(h.seed.device); expect(qr.familyId).toBe(h.seed.familyId); expect(qr.head).toBe(h.seed.head);
    expect(qr.expiresAt).toBeGreaterThan(h.app.deviceSetup.clock.nowSeconds());
    const { cryptoRng, newDeviceKey } = await import('../../core');
    target = newDeviceKey(cryptoRng);
    const { buildDeviceSetupHello, openDeviceSetupMessage } = await import('../../core/sync/device-setup-message');
    const hello = buildDeviceSetupHello({ device: target, recipient: qr.device, code: qr.code, rng: cryptoRng, clock: h.app.deviceSetup.clock, scope, check: () => scope.check() });
    await vi.waitFor(() => expect(h.collector.input !== undefined).toBe(true));
    await h.collector.input!.accept(hello.wire);
    expect(source.state.phase).toBe('words');
    const { deviceCheckWords } = await import('../../core/sync/device-check-words');
    const { fromHex } = await import('../../core/bytes');
    const code = fromHex(qr.code, 16);
    try { expect(source.state.words).toEqual(deviceCheckWords(code, target.pubkey)); } finally { code.fill(0); }
    await source.confirm();
    expect(h.retired.reader).toBe(true); expect(source.state.phase).toBe('sent'); expect(h.sent.packets).toHaveLength(1);
    const packet = h.sent.packets[0]!;
    expect(packet.relays).toEqual(qr.relays); expect(packet.wires.length).toBeGreaterThan(0); expect(packet.index.length).toBeGreaterThan(0);
    const { proveChildDeviceSetup } = await import('../../core/sync/child-device-setup');
    const proof = proveChildDeviceSetup({ qr, device: target, wires: packet.wires, scope });
    expect(proof.child).toBe(h.seed.child); expect(proof.guardian).toBe(h.seed.source); expect(proof.binding.length).toBe(64);
    expect(proof.keys.size).toBe(2);
    const { assembleDeviceSetupIndex } = await import('../../core/sync/device-setup-index');
    const parts = packet.index.map(wire => {
      const opened = openDeviceSetupMessage(wire, target!, scope, () => scope.check());
      if (opened.kind !== 'index' || opened.sender !== qr.device) throw new Error('source emitted an invalid index');
      return { packet: opened.packet, part: opened.part, parts: opened.parts, ids: opened.ids, at: opened.inner.created_at };
    });
    const indexed = assembleDeviceSetupIndex(parts);
    expect(indexed).toEqual(packet.wires.map(wire => (JSON.parse(wire) as { id: string }).id));
    await entry.close();
    expect(h.app.deviceSetup.mode()).toBe('ordinary');
    const current = h.app.runtime.current(); expect(current !== null).toBe(true);
    const snapshot = current!.fathom().snapshot();
    expect(snapshot?.ledger.devices.get(target.pubkey)?.person).toBe(h.seed.child);
    expect(snapshot?.ledger.facts.has(proof.binding)).toBe(true);
    expect(current!.signer()).toBeNull(); expect(native.unexpected).toEqual([]);
  } finally { try { await entry.close(); } finally { scope.cancel(); target?.secretKey.fill(0); } }
}, 30_000);
