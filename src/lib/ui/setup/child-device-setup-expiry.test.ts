import { render } from 'svelte/server';
import { IDBFactory as FakeIDBFactory, IDBKeyRange as FakeIDBKeyRange } from 'fake-indexeddb';
import { memoryDeviceDb } from '../../app/device-db-memory';
import type { SessionKeyStore } from '../../app/runtime-ports';
import { inProcessLocks } from '../../core/ports';
import { androidProfileKeyStore } from '../../platform/android/keystore';
import type { AndroidVault, AndroidVaultImage } from '../../platform/android/vault';
import { openKeysDb, VALUES_STORE } from '../../platform/browser/keystore-storage';
import { epochIndexName, epochKeyName, rootKeyName, rootsIndexName } from '../../core/keys/keyring';
import { parseEpochId } from '../../core/keys/vault';
import { describe, expect, it, vi } from 'vitest';
import { addChild, familyWorld, SAM } from '../../../../test/fakes/family-world';
import { readDeviceKey } from '../../app/key-names';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from '../../app/records';
import { memoryStore } from '../../core/store/memory';
import { parseChildDeviceSetupQr, type DeviceSetupQr } from '../../core/sync/device-setup-qr';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { createChildDeviceSetupTarget } from './child-device-setup-target.svelte';
import { createPhysicalRetirement } from '../shell/physical-retirement';
import { createSetupLifecycle } from '../shell/setup-lifecycle';
import { bindPrivateSetupController } from '../shell/private-setup-controller.svelte';

// A child's new device whose code runs out after guardian confirmation, using the real ceremony/proof/installer over stand-in camera, transport, signer and storage ports.
// The child's key lives only in this controller, so nothing past the scan may zero it because of the code (02 §3).
const scan = vi.hoisted(() => ({ qr: null as unknown }));
vi.mock('../../platform/browser/device-setup-camera', () => ({ captureDeviceSetupCamera: async () => ({}), consumeDeviceSetupCameraScan: () => scan.qr }));
vi.mock('../../platform/browser/setup-network-status', () => ({ onSetupNetworkWaiting: () => () => {}, setupNetworkWaiting: () => false }));
const { default: ChildTarget } = await import('./ChildDeviceSetupTarget.svelte');

const RELAYS = ['wss://relay.one.example', 'wss://relay.two.example'];
const CODE_SECONDS = 600;

async function ceremony(installDb = (db: ReturnType<typeof familyWorld>['db']) => db, installKeys?: (profileId: string) => SessionKeyStore) {
  const w = familyWorld({ outboxEndpoints: browserEndpointCodec });
  const row = await w.setUpGuardian(undefined, { lock: false });
  const s = await w.open(w.main.runtime, row);
  await addChild(w, s, 'sam', { ...SAM, profile: undefined });
  await s.withHost(async (host) => {
    const record = await signRecord(host.signer!, nextRecord(latestRecordEvent(host.fathom().snapshot()!), { storage: { mode: 2, relays: RELAYS, media: [] } }), w.clock.nowSeconds());
    const saved = await host.fathom().save(familyFact(record));
    if (!saved.ok) throw new Error('mode 2 refused: ' + saved.reason);
  });
  await s.settled();
  const child = s.fathom().snapshot()!.ledger.record.children[0]!.pubkey, f = s.fathom();
  const issued = await f.issueChildDeviceSetup({ child });
  if (!issued.ok) throw new Error('issue refused: ' + issued.reason);
  const qr: DeviceSetupQr = parseChildDeviceSetupQr(issued.qr) as DeviceSetupQr; scan.qr = qr;
  // The child's device gets the same world's stores: what it installs is read back from there.
  const stores = new Map<string, ReturnType<typeof memoryStore>>();
  const ports = { db: installDb(w.db), rng: w.rng, clock: w.clock, locks: w.locks, keyStoreFor: installKeys ?? w.keyStoreFor,
    openStore: async (device: string) => { if (!stores.has(device)) stores.set(device, memoryStore()); return stores.get(device)!; } };
  let wires: readonly string[] = [], hellos: string[] = [];
  const send = vi.fn(async (input: { wire: string }) => { hellos.push(input.wire); });
  const collect = vi.fn(async ({ accept }: { accept(wire: string): void }) => { for (const wire of wires) accept(wire); });
  const target = createChildDeviceSetupTarget({ send: send as never, collect: collect as never, install: ports as never });
  const confirm = async (): Promise<void> => {
    expect((await f.acceptChildDeviceSetupHello(issued.ceremony, hellos[0]!)).kind).toBe('candidate');
    const confirmed = await f.confirmChildDeviceSetup(issued.ceremony);
    if (confirmed.kind !== 'bound') throw new Error('confirm refused: ' + confirmed.reason);
    const packet = await f.childDeviceSetupPacket(issued.ceremony);
    if (packet.kind !== 'packet') throw new Error('packet refused: ' + packet.reason);
    wires = packet.wires;
  };
  const expire = async (): Promise<void> => { await w.clock.advance((CODE_SECONDS + 100) * 1000); };
  const installed = async () => {
    const profile = (await ports.db.profiles()).find((one) => one.person === child && one.role === 'child');
    if (!profile) return null;
    const keys = ports.keyStoreFor(profile.id); await keys.unlockGrace();
    try { return { profile, device: await readDeviceKey(keys) }; } finally { keys.lock(); }
  };
  return { w, s, target, db: ports.db, send, collect, confirm, expire, installed, close: async () => { await target.close(); await s.close(); await w.main.runtime.closeProfile(); } };
}
const screen = (controller: unknown): { html: string; buttons: string[] } => {
  const html = render(ChildTarget, { props: { controller: controller as never, clock: { nowSeconds: () => 100 } as never, timers: { schedule: () => () => {} } as never } }).body;
  return { html: html.replace(/&#39;/g, '’'), buttons: [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map(m => m[1]!.trim()) };
};
const zero = (bytes: Uint8Array): boolean => bytes.every(value => value === 0);

describe('a child\'s device the guardian confirmed before the code ran out', () => {
  it('carries on past the expiry: Receive stores, and the key that installs is the real one', async () => {
    const h = await ceremony();
    await h.target.start({ video: {} as HTMLVideoElement });
    expect(h.target.state.phase).toBe('words');
    await h.confirm(); await h.expire();
    const shown = screen(h.target);
    expect(shown.html).not.toContain('expired'); expect(shown.buttons).toEqual(['Receive setup data']);
    await h.target.receive();
    expect(h.target.state.phase).toBe('done');
    const done = await h.installed(); expect(done?.device?.pubkey).toBe(done?.profile.device); expect(zero(done!.device!.secretKey)).toBe(false);
    await h.close();
  });
  it('a lost acknowledgement, then Send again past the expiry: the send is refused, and only the send', async () => {
    const h = await ceremony();
    h.send.mockImplementationOnce(async (input: { wire: string }) => { (h as unknown as { lost: string }).lost = input.wire; throw new Error('no relay said it accepted'); });
    await h.target.start({ video: {} as HTMLVideoElement });
    expect(h.target.state).toMatchObject({ phase: 'words', hello: 'failed' });
    // The guardian had it all the same.
    const lost = (h as unknown as { lost: string }).lost; await h.send({ wire: lost }); h.send.mockClear();
    await h.confirm(); await h.expire();
    const words = h.target.state.words;
    await h.target.sendHello();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.target.state).toMatchObject({ phase: 'words', words, hello: 'refused', error: 'expired' });
    const shown = screen(h.target);
    expect(shown.buttons).toEqual(['Receive setup data']); expect(shown.html).toContain('If they were already confirmed on the other device, press Receive setup data');
    await h.target.receive();
    expect(h.target.state.phase).toBe('done');
    const done = await h.installed(); expect(done?.device?.pubkey).toBe(done?.profile.device); expect(zero(done!.device!.secretKey)).toBe(false);
    await h.close();
  });
  it('Send again during a receive does nothing at all, and the key that installs is the real one', async () => {
    const h = await ceremony();
    h.send.mockImplementationOnce(async (input: { wire: string }) => { (h as unknown as { lost: string }).lost = input.wire; throw new Error('no relay said it accepted'); });
    await h.target.start({ video: {} as HTMLVideoElement });
    const lost = (h as unknown as { lost: string }).lost; await h.send({ wire: lost }); h.send.mockClear();
    await h.confirm(); await h.expire();
    let release!: () => void; const parked = new Promise<void>(resolve => { release = resolve; });
    const real = h.collect.getMockImplementation()!;
    h.collect.mockImplementationOnce(async (args: { accept(wire: string): void }) => { await parked; await real(args); });
    const receiving = h.target.receive(); await vi.waitFor(() => expect(h.collect).toHaveBeenCalled());
    expect(h.target.state.phase).toBe('receiving');
    expect(screen(h.target).buttons).toEqual([]);
    await h.target.sendHello();
    expect(h.send).not.toHaveBeenCalled(); expect(h.target.state.phase).toBe('receiving');
    release(); await receiving;
    expect(h.target.state.phase).toBe('done');
    const done = await h.installed(); expect(done?.device?.pubkey).toBe(done?.profile.device); expect(zero(done!.device!.secretKey)).toBe(false);
    await h.close();
  });
  it('after a Receive that found nothing, Send again past the expiry still leaves Receive working', async () => {
    const h = await ceremony();
    h.send.mockImplementationOnce(async (input: { wire: string }) => { (h as unknown as { lost: string }).lost = input.wire; throw new Error('no relay said it accepted'); });
    await h.target.start({ video: {} as HTMLVideoElement });
    const lost = (h as unknown as { lost: string }).lost; await h.send({ wire: lost }); h.send.mockClear();
    await h.target.receive(); expect(h.target.state.phase).toBe('none');
    await h.confirm(); await h.expire();
    await h.target.sendHello();
    expect(h.target.state).toMatchObject({ phase: 'none', hello: 'refused' }); expect(screen(h.target).buttons).toEqual(['Receive setup data']);
    h.collect.mockClear(); await h.target.receive();
    expect(h.collect).toHaveBeenCalledTimes(1); expect(h.target.state.phase).toBe('done');
    await h.close();
  });
});

describe('a child\'s device with the code still live', () => {
  it('Send again during a receive does nothing: only the phase stops it here, as the code would still allow it', async () => {
    const h = await ceremony();
    await h.target.start({ video: {} as HTMLVideoElement }); await h.confirm(); h.send.mockClear();
    let release!: () => void; const parked = new Promise<void>(resolve => { release = resolve; });
    const real = h.collect.getMockImplementation()!;
    h.collect.mockImplementationOnce(async (args: { accept(wire: string): void }) => { await parked; await real(args); });
    const receiving = h.target.receive(); await vi.waitFor(() => expect(h.collect).toHaveBeenCalled());
    expect(h.target.state.phase).toBe('receiving');
    await h.target.sendHello();
    expect(h.send).not.toHaveBeenCalled(); expect(h.target.state.phase).toBe('receiving');
    release(); await receiving;
    expect(h.target.state.phase).toBe('done');
    await h.close();
  });
});

describe('a child\'s device past the code, not confirmed', () => {
  it('a code read after its expiry is told the truth: nothing made, nothing sent', async () => {
    const h = await ceremony(); await h.expire();
    await h.target.start({ video: {} as HTMLVideoElement });
    expect(h.target.state).toMatchObject({ phase: 'expired', words: null, hello: null }); expect(h.send).not.toHaveBeenCalled();
    expect(screen(h.target).html).toContain('That set-up code has expired.');
    await h.close();
  });
});

// Regression: baseline close finished while the installer still owned the key.
// The installer-only database facade keeps guardian background reads out of this gate.
// Real ceremony/proof/installer/core, stand-in camera/transport/signer/storage;
// native vaults and physical devices are not exercised.
it('close during the first install read waits and preserves the installed device key', async () => {
  let release!: () => void, entered = false;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  // Only the target installer receives this wrapper. Guardian/background
  // db.profiles calls cannot satisfy this gate.
  const h = await ceremony((db) => ({ ...db, profiles: async () => { entered = true; await gate; return db.profiles(); } }));
  let receiving: Promise<void> | undefined, closing: Promise<void> | undefined;
  try {
    await h.target.start({ video: {} as HTMLVideoElement });
    await h.confirm();
    receiving = h.target.receive(); void receiving.catch(() => {});
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
    expect(h.target.state).toMatchObject({ phase: 'receiving', installing: true });
    let closed = false;
    closing = h.target.close().then(() => { closed = true; }); void closing.catch(() => {});
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const closedWhileInstallOwnedKey = closed;
    release();
    const results = await Promise.allSettled([receiving, closing]);
    expect(closedWhileInstallOwnedKey).toBe(false);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(closed).toBe(true);
    const installed = await h.installed();
    expect(installed).not.toBeNull();
    expect(installed!.device?.pubkey).toBe(installed!.profile.device);
    expect(zero(installed!.device!.secretKey)).toBe(false);
  } finally {
    release();
    await Promise.allSettled([receiving, closing].filter((job): job is Promise<void> => !!job));
    await h.close();
  }
});


it('holds ordinary admission while the child target installer still owns its device key', async () => {
  let release!: () => void, entered = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const h = await ceremony(db => ({ ...db, profiles: async () => { entered = true; await gate; return db.profiles(); } }));
  const work = createPhysicalRetirement(), resources = createPhysicalRetirement();
  const root = createSetupLifecycle({ work, resources, stopOrdinary() {}, retireSigners: async () => {}, renewOrdinary() {} });
  const entry = root.target(async () => bindPrivateSetupController(h.target,
    { kind: 'target', mode: root.mode, resources, checkSignerRetirement() {} }));
  let receiving: Promise<void> | undefined, closing: Promise<void> | undefined, retired = false;
  try {
    const controller = await entry.ready;
    await controller.start({ video: {} as HTMLVideoElement }); await h.confirm();
    receiving = controller.receive(); void receiving.catch(() => {});
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
    expect(h.target.state).toMatchObject({ phase: 'receiving', installing: true });
    closing = entry.close().then(() => { retired = true; }); void closing.catch(() => {});
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(retired).toBe(false);
    const ordinary = vi.fn(); expect(() => root.admit(ordinary)).toThrow(); expect(ordinary).not.toHaveBeenCalled();
    release();
    expect((await Promise.allSettled([receiving, closing])).map(value => value.status)).toEqual(['fulfilled', 'fulfilled']);
    const installed = await h.installed(); expect(installed).not.toBeNull();
    expect(installed!.device?.pubkey).toBe(installed!.profile.device); expect(zero(installed!.device!.secretKey)).toBe(false);
    await root.admit(ordinary); expect(ordinary).toHaveBeenCalledTimes(1);
  } finally {
    release();
    await Promise.allSettled([...(receiving ? [receiving] : []), ...(closing ? [closing] : [])]);
    await entry.close().catch(() => {}); await root.dispose().catch(() => {}); await h.close();
  }
});


// Real Android JS wrapping/value adapters over a fake native vault and IndexedDB.
// Actual child ceremony/proof/installer; no Android hardware or root route enabling.
type ChildCeremony = Awaited<ReturnType<typeof ceremony>>;
type InstalledChild = Awaited<ReturnType<ChildCeremony['installed']>>;
async function childKeyAbsent(keys: SessionKeyStore, name: string): Promise<void> {
  const value = await keys.get(name);
  try { expect(value === null).toBe(true); } finally { value?.fill(0); }
}
function childAndroidKeys() {
  const idb = new FakeIDBFactory(), locks = inProcessLocks();
  const images = new Map<string, AndroidVaultImage>();
  let revision = 0, commits = 0;
  const hooks: { commit?: () => Promise<void>; loadFailure?: Error; uncertainCommit?: Error } = {};
  const vault: AndroidVault = {
    async load({ namespace }) {
      if (hooks.loadFailure) throw hooks.loadFailure;
      return structuredClone(images.get(namespace) ?? { revision: '0', slots: {}, grace: null });
    },
    async commit(args) {
      if ((images.get(args.namespace)?.revision ?? '0') !== args.revision) throw Object.assign(new Error('stale test image'), { name: 'Busy' });
      commits++; await hooks.commit?.();
      // The fake native CAS is atomic at the actual commit, after the test gate.
      if ((images.get(args.namespace)?.revision ?? '0') !== args.revision) throw Object.assign(new Error('stale test image at commit'), { name: 'Busy' });
      const image: AndroidVaultImage = structuredClone({ revision: (++revision).toString(16).padStart(32, '0'), slots: args.slots, grace: args.grace });
      images.set(args.namespace, image);
      if (hooks.uncertainCommit) throw hooks.uncertainCommit;
      return { revision: image.revision };
    },
    async destroy() { throw new Error('child install must not destroy a namespace'); },
  };
  const open = (profileId: string) => androidProfileKeyStore({ profileId, idb, locks, vault });
  async function valueNames(profileId: string): Promise<string[]> {
    const db = await openKeysDb(idb);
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
      const keys = results[0]!.value;
      if (keys.some(key => typeof key !== 'string' || !key.startsWith(prefix))) throw new Error('unexpected key namespace');
      return keys.map(key => (key as string).slice(prefix.length));
    } finally { db.close(); }
  }
  return { idb, hooks, images, open, valueNames, commits: () => commits };
}

it('installs through the Android value adapter and retains the key while a native wrapping commit is out', async () => {
  vi.stubGlobal('IDBKeyRange', FakeIDBKeyRange);
  const native = childAndroidKeys(), targetDb = memoryDeviceDb();
  let release!: () => void, entered = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  native.hooks.commit = async () => { if (!entered) { entered = true; await gate; } };
  let h: ChildCeremony | undefined;
  let receiving: Promise<void> | undefined, closing: Promise<void> | undefined, retired = false;
  let readback: InstalledChild = null;
  try {
    h = await ceremony(() => targetDb, native.open);
    await h.target.start({ video: {} as HTMLVideoElement }); await h.confirm();
    receiving = h.target.receive(); void receiving.catch(() => {});
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
    expect(h.target.state).toMatchObject({ phase: 'receiving', installing: true });
    expect((await targetDb.profiles()).length).toBe(0);
    closing = h.target.close().then(() => { retired = true; }); void closing.catch(() => {});
    await new Promise<void>(resolve => setTimeout(resolve, 0)); expect(retired).toBe(false);
    release();
    expect((await Promise.allSettled([receiving, closing])).map(value => value.status)).toEqual(['fulfilled', 'fulfilled']);
    readback = await h.installed(); expect(readback !== null).toBe(true);
    expect(readback!.device?.pubkey).toBe(readback!.profile.device); expect(zero(readback!.device!.secretKey)).toBe(false);
    expect(readback!.profile.role).toBe('child'); expect((await targetDb.profiles()).length).toBe(1);
    // Reopen through another actual Android adapter instance, not a cached plaintext holder.
    const keys = native.open(readback!.profile.id); expect(await keys.unlockGrace()).toBe(true);
    try {
      await childKeyAbsent(keys, 'signer'); await childKeyAbsent(keys, 'session');
      const record = h.s.fathom().snapshot()!.ledger.record, child = readback!.profile.person;
      const sourcePerson = h.s.profile.person;
      const own = record.vaults.find(vault => vault.pubkey === child)!.tiers['own']!;
      const family = record.vaults.find(vault => vault.pubkey === sourcePerson)!.tiers['family']!;
      const allowed = new Set([own, family]);
      for (const vault of record.vaults) {
        await childKeyAbsent(keys, rootKeyName(vault.vaultId, vault.rootFp));
        await childKeyAbsent(keys, rootsIndexName(vault.vaultId));
        for (const tier of Object.values(vault.tiers)) if (!allowed.has(tier)) await childKeyAbsent(keys, epochIndexName(tier));
      }
      for (const tier of allowed) {
        const index = await keys.get(epochIndexName(tier));
        try {
          expect(index !== null).toBe(true);
          const epochs: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(index!));
          expect(Array.isArray(epochs)).toBe(true);
          if (!Array.isArray(epochs)) throw new Error('test epoch index is not a list');
          expect(epochs.length).toBeGreaterThan(0); expect(new Set(epochs).size).toBe(epochs.length);
          for (const epoch of epochs) {
            expect(typeof epoch).toBe('string');
            if (typeof epoch !== 'string') throw new Error('test epoch id is not text');
            expect(parseEpochId(epoch) !== null).toBe(true);
            const value = await keys.get(epochKeyName(tier, epoch));
            try { expect(value !== null).toBe(true); expect(value?.byteLength).toBe(32); }
            finally { value?.fill(0); }
          }
        } finally { index?.fill(0); }
      }
      const names = await native.valueNames(readback!.profile.id);
      expect(names).toContain('device'); expect(names.some(name => name.startsWith('root:') || name.startsWith('roots:'))).toBe(false);
      for (const name of names) if (name.startsWith('epoch:') || name.startsWith('epochs:')) expect(allowed.has(name.split(':')[1]!)).toBe(true);
    } finally { keys.lock(); }
  } finally {
    release(); await Promise.allSettled([...(receiving ? [receiving] : []), ...(closing ? [closing] : [])]);
    readback?.device?.secretKey.fill(0); try { await h?.close(); } finally { vi.unstubAllGlobals(); }
  }
});

it('keeps an uncertain native wrapping commit out of the child profile registry', async () => {
  vi.stubGlobal('IDBKeyRange', FakeIDBKeyRange);
  const native = childAndroidKeys(), targetDb = memoryDeviceDb();
  const failure = new Error('test native commit persisted but acknowledgement was lost'); native.hooks.uncertainCommit = failure;
  let h: ChildCeremony | undefined;
  try {
    h = await ceremony(() => targetDb, native.open);
    await h.target.start({ video: {} as HTMLVideoElement }); await h.confirm();
    await expect(h.target.receive()).rejects.toBe(failure);
    expect(native.commits()).toBe(1); expect(native.images.size).toBe(1);
    expect((await targetDb.profiles()).length).toBe(0); const unexpected = await h.installed();
    try { expect(unexpected === null).toBe(true); } finally { unexpected?.device?.secretKey.fill(0); }
    expect(h.target.state.installing).toBe(false);
  } finally { try { await h?.close(); } finally { vi.unstubAllGlobals(); } }
});

it('does not register a child when the Android wrapping key cannot be opened', async () => {
  vi.stubGlobal('IDBKeyRange', FakeIDBKeyRange);
  const native = childAndroidKeys(), targetDb = memoryDeviceDb();
  native.hooks.loadFailure = Object.assign(new Error('test native key unavailable'), { name: 'KeyLost' });
  let h: ChildCeremony | undefined;
  try {
    h = await ceremony(() => targetDb, native.open);
    await h.target.start({ video: {} as HTMLVideoElement }); await h.confirm();
    await expect(h.target.receive()).rejects.toMatchObject({ name: 'KeyLost' });
    expect(native.commits()).toBe(0); expect((await targetDb.profiles()).length).toBe(0); const unexpected = await h.installed();
    try { expect(unexpected === null).toBe(true); } finally { unexpected?.device?.secretKey.fill(0); }
    expect(h.target.state.installing).toBe(false);
  } finally { try { await h?.close(); } finally { vi.unstubAllGlobals(); } }
});
