import { IDBDatabase, IDBKeyRange } from 'fake-indexeddb';
import { render } from 'svelte/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../../test/fixtures/device-setup-pair';
import { fakeSigner } from '../../../../test/fake-signer';
import { initializeDeviceSetupTarget } from '../../app/device-setup-target';
import { readDeviceKey, writerLockName } from '../../app/key-names';
import { verifySignedEvent } from '../../core/events/event';
import { readFactTags } from '../../core/events/fact-event';
import { parseWire } from '../../core/events/wire';
import { dbName } from '../../core/store/store';
import { openDeviceDb } from '../../platform/browser/device-db';
import { profileKeyStore } from '../../platform/browser/keystore';
import { idbGraceSlots } from '../../platform/browser/keystore-storage';
import { openIdbStore } from '../../platform/idb/idb-store';
import { createDeviceSetupPendingTarget } from './device-setup-pending.svelte';
import * as fixed from './device-setup-ports';

// A saved set-up whose code has run out, on the real stores and the real controller, as the screen draws it. The code's expiry only matters before the check words are
// confirmed (02 §3), and the new device learns of a confirmation only when the data arrives. Even no hello on record proves nothing: committed rows can be lost after the hello
// went out, so that set-up keeps Receive too, and nothing tells the person to remove it.
vi.mock('../../platform/browser/setup-network-status', () => ({ onSetupNetworkWaiting: () => () => {}, setupNetworkWaiting: () => false }));
const { default: Pending } = await import('./DeviceSetupPending.svelte');

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
const CODE_SECONDS = 600;
// The resume ports' Allow always check is real by default in these tests only as a pass: a spy lets one test refuse it.
const fixedResume = { allow: async (): Promise<void> => {} };

async function fixture(stop?: 'store-claimed') {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const base = await deviceSetupPairFixture(); cleanup.push(() => base.close());
  const db = await openDeviceDb({ factory: base.factory, keyRange: IDBKeyRange }); cleanup.push(() => db.close());
  const slots = new Map<string, string>(), strings = { get length() { return slots.size; }, key(index: number) { return [...slots.keys()][index] ?? null; },
    getItem(name: string) { return slots.get(name) ?? null; }, setItem(name: string, value: string) { slots.set(name, value); }, removeItem(name: string) { slots.delete(name); } };
  const grace = idbGraceSlots(base.factory), keys = new Map<string, ReturnType<typeof profileKeyStore>>();
  const keyStoreFor = (profile: string) => { let key = keys.get(profile); if (!key) { key = profileKeyStore({ idb: base.factory, profileId: profile, strings, grace, locks: base.locks, rp: { rpId: 'fathom.test', rpName: 'Fathom' } }); keys.set(profile, key); } return key; };
  cleanup.push(() => { for (const key of keys.values()) key.lock(); });
  const issued = await base.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
  const claim = base.ports.claimStore;
  const target = await initializeDeviceSetupTarget({ ...base.ports, db, keyStoreFor, ...(stop ? { claimStore: async (...args: Parameters<typeof claim>) => { const store = await claim(...args); await store.close(); throw new Error('stopped after the claim'); } } : {}) }, issued.qr, { scope: base.targetScope, check() {}, onUri() {} });
  if (target.kind !== 'pending' || target.hello !== (stop ? 'unstaged' : 'staged') || target.held !== (stop ? 'storage-error' : null)) throw Error('fixture target');
  const row = (await db.profile(target.profile))!, route = { db, factory: base.factory, strings, locks: base.locks };
  const reference = { profile: row.id, reservation: row.deviceSetup! };
  const deviceKey = async () => { const key = keyStoreFor(row.id); await key.unlockGrace(); try { const device = await readDeviceKey(key); return device; } finally { key.lock(); } };
  const before = (await deviceKey())!, secret = before.secretKey.slice();
  /** The other device takes the hello and confirms the words, inside the ten minutes. Returns what it sends. */
  const confirmOnTheOtherDevice = async () => {
    const store = await openIdbStore({ factory: base.factory, devicePubkey: row.device });
    try {
      const hello = (await store.events()).find(event => event.kind === 1059)!;
      const accepted = await base.source.acceptDeviceSetupSourceHello(hello.wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
      const bound = await base.source.confirmDeviceSetupSource(accepted.candidate); if (bound.kind !== 'bound') throw Error('fixture binding');
      const staged = await base.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw Error('fixture stage');
    } finally { await store.close(); }
    const tiers = new Set([base.s.fx.vaults.mum, base.s.fx.vaults.sam, base.s.fx.vaults.ada].flatMap(vault => Object.values(vault.tiers)));
    return (await base.sourceStore.events()).filter(event => event.kind === 4460 && tiers.has(readFactTags(verifySignedEvent(parseWire(event.wire))!)!.tierId)
      || event.kind === 1059 && verifySignedEvent(parseWire(event.wire))!.tags.some(tag => tag[0] === 'p' && tag[1] === row.device)).map(event => event.wire);
  };
  /** The set-up as it stands when sign-in finished but the hello was never stored: reserved with its keys, and no store yet. */
  const dropStore = () => new Promise<void>((resolve, reject) => { const request = base.factory.deleteDatabase(dbName(row.device)); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); });
  /** The hello's commit lost after it went out (a power cut, or the database deleted by hand), leaving the store as it was before the hello. The fake keeps every commit, so this does it by hand. */
  const loseHelloRows = async () => {
    const opened = await new Promise<IDBDatabase>((resolve, reject) => { const request = base.factory.open(dbName(row.device)); request.onsuccess = () => resolve(request.result as IDBDatabase); request.onerror = () => reject(request.error); });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = opened.transaction(['events', 'outbox', 'fact-meta'], 'readwrite');
        tx.objectStore('events').clear(); tx.objectStore('outbox').clear(); tx.objectStore('fact-meta').put({ source: 'state', id: 'revision', value: 0 });
        tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
      });
    } finally { opened.close(); }
  };
  const connect = vi.fn(async (_args: { client: { pubkey: string }; bunkerUri: string; signal: AbortSignal }) => {
    const actor = fakeSigner({ key: base.s.fx.people.mum.key, clock: base.clock });
    return { pubkey: actor.pubkey, signEvent: actor.signEvent.bind(actor), nip44: actor.nip44, async close() {} };
  });
  const deps = { db, locks: base.locks, rng: base.ports.rng, clock: base.clock, factory: base.factory, keyStoreFor: (profile: string) => { if (profile !== row.id) throw Error('foreign profile'); return keyStoreFor(row.id); } };
  const controller = (wires: readonly string[] = []) => {
    const ports = { route, remove: route, recordRemovalReminder: async () => {}, initial: { ...fixed.deviceSetupTargetResumePorts(deps), connectSigner: connect, checkAllowAlways: () => fixedResume.allow() } } as never;
    const made = createDeviceSetupPendingTarget(async () => ports, async () => ({ ...route, clock: base.clock, collect: async ({ accept }: { accept(wire: string): void }) => { for (const wire of wires) accept(wire); } }));
    cleanup.push(() => made.close()); return made;
  };
  const expire = () => base.clock.advance((CODE_SECONDS + 100) * 1000);
  return { base, db, row, route, reference, deviceKey, secret, confirmOnTheOtherDevice, dropStore, loseHelloRows, connect, controller, expire };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const screen = (h: Fixture, controller: unknown, withReservation = false): { html: string; buttons: string[] } => {
  const html = render(Pending, { props: { controller: controller as never, profile: h.row.id, ...(withReservation ? { reservation: h.reference.reservation } : {}), clock: h.base.clock as never, timers: { schedule: () => () => {} } as never, onfinished: () => {} } }).body;
  return { html: html.replace(/&#39;/g, '’'), buttons: [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map(m => m[1]!.trim()) };
};
const expectKeyIntact = async (h: Fixture): Promise<void> => {
  const device = await h.deviceKey(); expect(device?.pubkey).toBe(h.row.device); expect(device?.secretKey).toEqual(h.secret);
  expect((await h.db.profile(h.row.id))?.deviceSetup).toBe(h.reference.reservation);
};

describe('a saved set-up confirmed before its code ran out, resumed after', () => {
  it('carries on: nothing calls it expired, Receive is there and stores, and the key is intact', async () => {
    const h = await fixture(), wires = await h.confirmOnTheOtherDevice(); await h.expire();
    const controller = h.controller(wires), result = await controller.resume({ profile: h.row.id });
    expect(result).toMatchObject({ kind: 'pending', held: 'expired' }); expect(controller.state.route).toBe('initial');
    const shown = screen(h, controller);
    expect(shown.html).not.toContain('expired'); expect(shown.html).not.toContain('can’t carry on');
    expect(shown.html).toContain('If the words were confirmed on the other device, press Receive setup data');
    expect(shown.buttons[0]).toBe('Receive setup data');
    await expectKeyIntact(h);
    expect(await controller.receive({ profile: h.row.id })).toMatchObject({ kind: 'stored', added: wires.length });
    expect(controller.state.route).toBe('incoming');
    const after = screen(h, controller);
    expect(after.html).not.toContain('expired'); expect(after.buttons).toContain('Continue');
    await expectKeyIntact(h);
  });
  it('does not offer Remove because of the expiry: opened without the reservation, as on main, there is none', async () => {
    const h = await fixture(), wires = await h.confirmOnTheOtherDevice(); await h.expire();
    const controller = h.controller(wires); await controller.resume({ profile: h.row.id });
    expect(screen(h, controller).buttons).not.toContain('Remove set-up');
  });
  it('with the reservation, Remove is what main offered, and the words beside it say nothing of expiry', async () => {
    const h = await fixture(), wires = await h.confirmOnTheOtherDevice(); await h.expire();
    const controller = h.controller(wires); await controller.resume(h.reference);
    const shown = screen(h, controller, true);
    expect(shown.buttons).toContain('Remove set-up'); expect(shown.html).not.toContain('expired'); expect(shown.html).not.toContain('Press Remove set-up');
  });
  it('a Receive that finds nothing keeps the honest words, not a request to confirm on a code that has run out', async () => {
    const h = await fixture(); await h.confirmOnTheOtherDevice(); await h.expire();
    const controller = h.controller([]); await controller.resume({ profile: h.row.id });
    expect(await controller.receive({ profile: h.row.id })).toMatchObject({ kind: 'waiting' });
    const shown = screen(h, controller);
    expect(shown.html).not.toContain('confirm that the words match'); expect(shown.html).not.toContain('expired');
    expect(shown.html).toContain('If the words were confirmed on the other device, wait until it says sending finished');
    expect(shown.html).toContain('If they weren’t, make a new code on the other device and scan it.');
    expect(shown.buttons).toContain('Receive setup data'); expect(shown.buttons).not.toContain('Remove set-up');
    await expectKeyIntact(h);
  });
  it('a set-up holding its data past the expiry is never told so', async () => {
    const h = await fixture(), wires = await h.confirmOnTheOtherDevice();
    const first = h.controller(wires); await first.resume({ profile: h.row.id }); await first.receive({ profile: h.row.id }); await first.close();
    await h.expire();
    const controller = h.controller(); expect(await controller.resume({ profile: h.row.id })).toMatchObject({ kind: 'waiting', phase: 'incoming' });
    const shown = screen(h, controller);
    expect(shown.html).not.toContain('expired'); expect(shown.buttons).not.toContain('Remove set-up'); expect(shown.buttons).toContain('Continue');
    await expectKeyIntact(h);
  });
  it('in doubt the set-up is not expired: a stored hello with no answer yet reads the same as a confirmed one', async () => {
    const h = await fixture(); await h.expire();
    const controller = h.controller(); await controller.resume({ profile: h.row.id });
    expect(controller.state.lapsed).toBe('unknown');
    expect(screen(h, controller).html).not.toContain('expired');
  });
  it('and when the stored set-up cannot be read after the refusal, it is in doubt too', async () => {
    const h = await fixture(); await h.dropStore(); await h.expire();
    const controller = h.controller(), tryHold = h.base.locks.tryHold.bind(h.base.locks); let calls = 0;
    vi.spyOn(h.base.locks, 'tryHold').mockImplementation(async (name: string) => (name === writerLockName(h.row.device) && ++calls === 3 ? null : tryHold(name)));
    await controller.resume({ profile: h.row.id });
    expect(calls).toBe(3); expect(controller.state.lapsed).toBe('unknown'); expect(screen(h, controller).buttons).not.toContain('Remove set-up');
  });
});

describe('a saved set-up with no hello on record, past its code', () => {
  it('that never stored a hello says only that there is no record, keeps Receive first, and directs no one to Remove, which stays', async () => {
    const h = await fixture(); await h.dropStore(); await h.expire();
    const controller = h.controller(); expect(await controller.resume({ profile: h.row.id })).toMatchObject({ kind: 'pending', held: 'expired' });
    expect(controller.state.lapsed).toBe('unsent');
    const shown = screen(h, controller);
    expect(shown.html).toContain('This device has no record of sending anything to the other device');
    expect(shown.html).not.toContain('expired'); expect(shown.html).not.toContain('hadn’t sent'); expect(shown.html).not.toContain('can’t carry on'); expect(shown.html).not.toContain('Press Remove');
    expect(shown.buttons[0]).toBe('Receive setup data'); expect(shown.buttons).toContain('Remove set-up');
    await expectKeyIntact(h);
    expect(await controller.remove({ profile: h.row.id })).toMatchObject({ kind: 'removed' });
    expect(await h.db.profile(h.row.id)).toBeFalsy();
    const removed = screen(h, controller);
    expect(removed.html).toContain('The saved setup has been removed'); expect(removed.html).not.toContain('Press Remove set-up');
  });
  it('that has a store with no hello in it reads the same: this is not proof the words were not confirmed', async () => {
    const h = await fixture('store-claimed'); await h.expire();
    const controller = h.controller(); await controller.resume({ profile: h.row.id });
    expect(controller.state.lapsed).toBe('unsent');
    const shown = screen(h, controller);
    expect(shown.buttons[0]).toBe('Receive setup data'); expect(shown.buttons).toContain('Remove set-up'); expect(shown.html).not.toContain('Press Remove');
    await expectKeyIntact(h);
  });
  it('whose hello went out and was confirmed, then lost its rows: Receive stores and the key is intact', async () => {
    const h = await fixture(), wires = await h.confirmOnTheOtherDevice(); await h.loseHelloRows(); await h.expire();
    const controller = h.controller(wires); expect(await controller.resume({ profile: h.row.id })).toMatchObject({ kind: 'pending', held: 'expired' });
    expect(controller.state.lapsed).toBe('unsent');
    const shown = screen(h, controller);
    expect(shown.buttons[0]).toBe('Receive setup data'); expect(shown.html).not.toContain('expired'); expect(shown.html).not.toContain('Press Remove');
    await expectKeyIntact(h);
    expect(await controller.receive({ profile: h.row.id })).toMatchObject({ kind: 'stored', added: wires.length });
    expect(controller.state.route).toBe('incoming'); expect(controller.state.lapsed).toBeNull();
    await expectKeyIntact(h);
  });
  it('a Receive that finds nothing there does not ask for a confirmation that can no longer be made', async () => {
    const h = await fixture('store-claimed'); await h.expire();
    const controller = h.controller([]); await controller.resume({ profile: h.row.id });
    expect(await controller.receive({ profile: h.row.id })).toMatchObject({ kind: 'waiting' });
    const shown = screen(h, controller);
    expect(shown.html).not.toContain('confirm that the words match'); expect(shown.html).toContain('If the words were confirmed on the other device, wait until it says sending finished');
    expect(shown.buttons[0]).toBe('Receive setup data'); expect(shown.buttons).toContain('Remove set-up');
    await expectKeyIntact(h);
  });
  it('with no store at all, Receive can only fail: the key stays, and Remove is still there', async () => {
    const h = await fixture(); await h.dropStore(); await h.expire();
    const controller = h.controller([]); await controller.resume({ profile: h.row.id });
    await controller.receive({ profile: h.row.id }).catch(() => {});
    expect(screen(h, controller).buttons).toContain('Remove set-up');
    await expectKeyIntact(h);
  });
  it('without the reservation Remove stays available, undirected, and takes the set-up when pressed', async () => {
    const h = await fixture('store-claimed'); await h.expire();
    const controller = h.controller(); await controller.resume({ profile: h.row.id });
    const shown = screen(h, controller);
    expect(shown.buttons).toContain('Remove set-up'); expect(shown.html).not.toContain('Remove set-up,'); expect(shown.html).not.toContain('Press Remove');
    expect(await controller.remove({ profile: h.row.id })).toMatchObject({ kind: 'removed' });
  });
  it('a set-up that has not lapsed is not read as lapsed', async () => {
    const h = await fixture();
    const controller = h.controller(); expect(await controller.resume({ profile: h.row.id })).toMatchObject({ kind: 'pending', held: null });
    expect(controller.state.lapsed).toBeNull();
  });
});

describe('the commit that stores the hello', () => {
  // A hello goes out once this commit is reported done, so it has to reach the disk before then: the options each hello transaction was opened with, on the new device's own store.
  const watchHelloTransactions = () => {
    const seen: { db: string; options: unknown }[] = [], original = IDBDatabase.prototype.transaction;
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args: Parameters<typeof original>) {
      const stores = [args[0]].flat() as string[];
      if (args[1] === 'readwrite' && stores.includes('events') && stores.includes('outbox')) seen.push({ db: this.name, options: args[2] });
      return original.apply(this, args);
    });
    return seen;
  };
  it('is strict when a scan stores it', async () => {
    const seen = watchHelloTransactions();
    const h = await fixture(), own = seen.filter(one => one.db === dbName(h.row.device));
    expect(own.length).toBeGreaterThan(0); for (const one of own) expect(one.options).toEqual({ durability: 'strict' });
  });
  it('is strict when a resume stores it', async () => {
    const h = await fixture('store-claimed'), seen = watchHelloTransactions();
    const controller = h.controller(); expect(await controller.resume({ profile: h.row.id })).toMatchObject({ held: null, hello: 'staged' });
    const own = seen.filter(one => one.db === dbName(h.row.device));
    expect(own.length).toBeGreaterThan(0); for (const one of own) expect(one.options).toEqual({ durability: 'strict' });
  });
});

describe('a Signet that does not answer', () => {
  it('reconnecting says Signet, not storage', async () => {
    const h = await fixture(); h.connect.mockRejectedValueOnce(new Error('asleep'));
    expect(await h.controller().resume({ profile: h.row.id })).toMatchObject({ held: 'signer-unavailable' });
  });
  it('the Allow always check says Signet, not storage', async () => {
    const h = await fixture(), allowed = vi.spyOn(fixedResume, 'allow').mockRejectedValueOnce(new Error('not allowed'));
    expect(await h.controller().resume({ profile: h.row.id })).toMatchObject({ held: 'signer-unavailable' }); expect(allowed).toHaveBeenCalledTimes(1);
  });
  it.each([['pairing', 'pairSigner'], ['the Allow always check', 'checkAllowAlways']] as const)('%s during a scan says Signet, not storage', async (_name, step) => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange); const base = await deviceSetupPairFixture(); cleanup.push(() => base.close());
    const slots = new Map<string, string>(), strings = { get length() { return slots.size; }, key(index: number) { return [...slots.keys()][index] ?? null; }, getItem(name: string) { return slots.get(name) ?? null; }, setItem(name: string, value: string) { slots.set(name, value); }, removeItem(name: string) { slots.delete(name); } };
    const keyStoreFor = (profile: string) => profileKeyStore({ idb: base.factory, profileId: profile, strings, grace: idbGraceSlots(base.factory), locks: base.locks, rp: { rpId: 'fathom.test', rpName: 'Fathom' } });
    const issued = await base.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
    const result = await initializeDeviceSetupTarget({ ...base.ports, keyStoreFor, [step]: async () => { throw new Error('asleep'); } }, issued.qr, { scope: base.targetScope, check() {}, onUri() {} });
    expect(result).toEqual({ kind: 'refused', reason: 'signer-unavailable' });
  });
});

describe('a code that runs out while waiting on Signet', () => {
  it('during a scan\'s pairing stays expired, and is not put down to Signet', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange); const base = await deviceSetupPairFixture(); cleanup.push(() => base.close());
    const slots = new Map<string, string>(), strings = { get length() { return slots.size; }, key(index: number) { return [...slots.keys()][index] ?? null; }, getItem(name: string) { return slots.get(name) ?? null; }, setItem(name: string, value: string) { slots.set(name, value); }, removeItem(name: string) { slots.delete(name); } };
    const keyStoreFor = (profile: string) => profileKeyStore({ idb: base.factory, profileId: profile, strings, grace: idbGraceSlots(base.factory), locks: base.locks, rp: { rpId: 'fathom.test', rpName: 'Fathom' } });
    const issued = await base.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
    const shown = vi.fn();
    const result = await initializeDeviceSetupTarget({ ...base.ports, keyStoreFor, pairSigner: async ({ onUri }) => { await base.clock.advance((CODE_SECONDS + 100) * 1000); onUri('nostrconnect://example'); throw new Error('unreachable: the lease refuses first'); } }, issued.qr, { scope: base.targetScope, check() {}, onUri: shown });
    expect(result).toMatchObject({ reason: 'expired' }); expect(shown).not.toHaveBeenCalled();
  });
});

describe('Continue beside a pause', () => {
  it('runs a fresh continuation, so a cause that has cleared carries on', async () => {
    const h = await fixture(); h.connect.mockRejectedValueOnce(new Error('asleep'));
    const controller = h.controller(); const first = await controller.resume({ profile: h.row.id });
    expect(first).toMatchObject({ kind: 'pending', held: 'signer-unavailable' });
    expect(screen(h, controller).html).toMatch(/press Continue to try again/i);
    const second = await controller.resume({ profile: h.row.id });
    expect(second).toMatchObject({ kind: 'pending', held: null, hello: 'staged' }); expect(controller.initialState?.dialogue?.words).toHaveLength(4);
    expect(h.connect).toHaveBeenCalledTimes(2);
  });
  it('re-reads an expiry too: a clock put right carries on', async () => {
    const h = await fixture(); const read = vi.spyOn(h.base.clock, 'nowSeconds'), real = h.base.clock.nowSeconds(); read.mockReturnValue(real + CODE_SECONDS + 100);
    const controller = h.controller(); expect(await controller.resume({ profile: h.row.id })).toMatchObject({ held: 'expired' }); expect(controller.state.lapsed).toBe('unknown');
    expect(screen(h, controller).buttons).toContain('Continue');
    read.mockReturnValue(real);
    expect(await controller.resume({ profile: h.row.id })).toMatchObject({ held: null }); expect(controller.state.lapsed).toBeNull();
  });
  it('re-reads an expiry with no hello on record too: a clock put right stores the hello and carries on', async () => {
    const h = await fixture('store-claimed'); const read = vi.spyOn(h.base.clock, 'nowSeconds'), real = h.base.clock.nowSeconds(); read.mockReturnValue(real + CODE_SECONDS + 100);
    const controller = h.controller(); expect(await controller.resume({ profile: h.row.id })).toMatchObject({ held: 'expired' }); expect(controller.state.lapsed).toBe('unsent');
    const shown = screen(h, controller);
    expect(shown.buttons).toContain('Continue'); expect(shown.html).toContain('If this device’s date and time are wrong, correct them and press Continue.');
    read.mockReturnValue(real);
    expect(await controller.resume({ profile: h.row.id })).toMatchObject({ held: null, hello: 'staged' }); expect(controller.state.lapsed).toBeNull();
    await expectKeyIntact(h);
  });
  it('is not offered when the controller itself is stuck, since it could only be refused', async () => {
    const h = await fixture(); const controller = h.controller();
    const stuck = Object.create(controller, { stuck: { value: true }, state: { get: () => ({ ...controller.state, phase: 'held', route: 'initial', error: new Error('x') }) } });
    const shown = screen(h, stuck);
    expect(shown.buttons).not.toContain('Continue'); expect(shown.html).not.toMatch(/press Continue to try again/i);
  });
});
