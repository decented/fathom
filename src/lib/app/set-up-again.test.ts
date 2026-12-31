import { describe, expect, it } from 'vitest';
import { ADA, addChild, familyWorld, listDevice, SAM } from '../../../test/fakes/family-world';
import { sessionKeys } from '../../../test/fakes/runtime-fakes';
import { inProcessLocks, type KeyStore, memoryKeyStore, memoryStore, type Store } from '../core';
import { newDeviceKey } from '../core/events/fact-event';
import { OpeningScope } from '../core/opening';
import { type ChildDeviceSetupProof, proveChildDeviceSetup } from '../core/sync/child-device-setup';
import { buildDeviceSetupHello } from '../core/sync/device-setup-message';
import { parseChildDeviceSetupQr } from '../core/sync/device-setup-qr';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { type ChildDeviceInstallPorts, clearReplaced, installChildDevice } from './child-device-setup';
import { removeChildDevice } from './child-devices';
import { memoryDeviceDb } from './device-db-memory';
import { readDeviceKey, writerLockName } from './key-names';
import { type ProfileRow, updateProfile } from './profiles';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from './records';

// A child's phone that was removed from the family, set up again on that same phone (spec 01 §7, 02 §4). The phone and the parent's device are two devices here, each with its own storage.

const RELAYS = ['wss://relay.one.example', 'wss://relay.two.example'];

async function family(kids: 'sam' | 'both' = 'sam') {
  const w = familyWorld({ outboxEndpoints: browserEndpointCodec }), s = await w.open(w.main.runtime, await w.setUpGuardian(undefined, { lock: false }));
  await addChild(w, s, 'sam', { ...SAM, profile: undefined });
  if (kids === 'both') await addChild(w, s, 'ada', { ...ADA, profile: undefined });
  await s.withHost(async (host) => {
    const record = await signRecord(host.signer!, nextRecord(latestRecordEvent(host.fathom().snapshot()!), { storage: { mode: 2, relays: RELAYS, media: [] } }), w.clock.nowSeconds());
    const saved = await host.fathom().save(familyFact(record));
    if (!saved.ok) throw new Error('refused: ' + saved.reason);
  });
  await s.settled();
  const child = (name: string): string => s.fathom().snapshot()!.ledger.record.children.find((c) => c.name === name)!.pubkey;

  /** The child's phone: its registry, databases and keys, which outlive the app. */
  const db = memoryDeviceDb(), locks = inProcessLocks(), stores = new Map<string, Store>(), keys = new Map<string, KeyStore>(), did: string[] = [];
  const ports = (over: Partial<ChildDeviceInstallPorts> = {}): ChildDeviceInstallPorts => ({ db, rng: w.rng, clock: w.clock, locks,
    keyStoreFor: (id) => {
      if (!keys.has(id)) keys.set(id, memoryKeyStore());
      const ks = sessionKeys(keys.get(id)!);
      return Object.assign(ks, { destroy: async () => { did.push(`keys ${id}`); keys.delete(id); } });
    },
    openStore: async (d) => { if (!stores.has(d)) stores.set(d, memoryStore()); return stores.get(d)!; },
    deleteStore: async (d) => { did.push(`database ${d}`); stores.delete(d); }, ...over });

  /** The parent's code, the words, the parent's yes and the set-up data, as the phone has proved it. */
  async function code(person: string) {
    const f = s.fathom(), issued = await f.issueChildDeviceSetup({ child: person });
    if (!issued.ok) throw new Error(issued.reason);
    const qr = parseChildDeviceSetupQr(issued.qr), device = newDeviceKey(w.rng);
    const hello = buildDeviceSetupHello({ device, recipient: qr.device, code: qr.code, rng: w.rng, clock: w.clock, scope: new OpeningScope(), check: () => {} }).wire;
    expect((await f.acceptChildDeviceSetupHello(issued.ceremony, hello)).kind).toBe('candidate');
    expect((await f.confirmChildDeviceSetup(issued.ceremony)).kind).toBe('bound');
    const packet = await f.childDeviceSetupPacket(issued.ceremony);
    if (packet.kind !== 'packet') throw new Error(packet.reason);
    await listDevice(w, s, person, device.pubkey);
    return { qr, device, proof: proveChildDeviceSetup({ qr, device, wires: packet.wires, scope: new OpeningScope() }) as ChildDeviceSetupProof };
  }
  async function setUp(person: string): Promise<ProfileRow> {
    const made = await installChildDevice(ports(), await code(person));
    if (!made.ok) throw new Error(made.reason);
    return made.profile;
  }
  const remove = async (device: string): Promise<void> => {
    expect(await s.withHost((host) => removeChildDevice(host, { db: w.db, confirm: async () => true }, { device }, new AbortController().signal))).toEqual({ status: 'done' });
    await s.settled();
    expect(s.fathom().snapshot()!.ledger.devices.get(device)!.cut).not.toBeNull();
  };
  /** Whether a profile could be opened: it is listed, its keys are there with the device key of its row, and its database holds its family. */
  const opens = async (row: ProfileRow): Promise<boolean> => {
    const listed = (await db.profiles()).some((p) => p.id === row.id), key = keys.has(row.id) ? await readDeviceKey(keys.get(row.id)!) : null;
    return listed && key?.pubkey === row.device && stores.has(row.device) && (await stores.get(row.device)!.events()).length > 0;
  };
  return { w, s, child, db, locks, stores, keys, did, ports, code, setUp, remove, opens };
}

describe('a child\'s phone that was removed, set up again on the same phone', () => {
  it('asks first and changes nothing by it; after the yes the new profile is there and the old one is gone, with its keys and its database', async () => {
    const f = await family(), old = await f.setUp(f.child('Sam'));
    await f.remove(old.device);
    const again = await f.code(old.person), before = [f.stores.size, f.keys.size];
    expect(await installChildDevice(f.ports(), again)).toEqual({ ok: false, reason: 'removed-here', name: 'Sam', profiles: [old.id] });
    expect([f.stores.size, f.keys.size]).toEqual(before);
    expect(f.did).toEqual([]);
    expect(await f.opens(old)).toBe(true);
    const made = await installChildDevice(f.ports(), { ...again, replaces: [old.id] });
    if (!made.ok) throw new Error(made.reason);
    expect(await f.db.profiles()).toHaveLength(1);
    expect(await f.opens(made.profile)).toBe(true);
    expect(made.profile).toMatchObject({ person: old.person, device: again.device.pubkey, role: 'child', name: 'Sam' });
    expect(f.did.sort()).toEqual([`database ${old.device}`, `keys ${old.id}`]);
    expect([[...f.stores.keys()], [...f.keys.keys()]]).toEqual([[made.profile.device], [made.profile.id]]);
    expect((await f.db.profile(made.profile.id))!.replaced ?? []).toEqual([]);
  });

  it('is refused as before where the profile\'s device was not removed, also with a yes', async () => {
    const f = await family(), old = await f.setUp(f.child('Sam')), again = await f.code(old.person);
    for (const args of [again, { ...again, replaces: [old.id] }]) expect(await installChildDevice(f.ports(), args)).toEqual({ ok: false, reason: 'already-here' });
    expect(await f.opens(old)).toBe(true);
    expect(f.did).toEqual([]);
  });

  it('is refused where the removal is only a wish: no batch covers it yet, and nobody signed it', async () => {
    const f = await family(), old = await f.setUp(f.child('Sam')), again = await f.code(old.person);
    // The set-up data of a parent whose removal is written and not in a batch: the same data with the removal's fact and without the batch that covers it.
    await f.remove(old.device);
    const later = await f.code(old.person), known = new Set(again.proof.facts.map((e) => e.id)), ledger = f.s.fathom().snapshot()!.ledger;
    const wished = later.proof.facts.filter((e) => (ledger.facts.get(e.id)?.content.set?.['removal'] as { by?: string } | undefined)?.by === 'device');
    expect(wished).toHaveLength(1);
    const wish = { ...later, proof: { ...later.proof, facts: later.proof.facts.filter((e) => known.has(e.id) || wished.includes(e)) } };
    expect(await installChildDevice(f.ports(), { ...wish, replaces: [old.id] })).toEqual({ ok: false, reason: 'already-here' });
    expect(await f.opens(old)).toBe(true);
  });

  it('where the setup data can\'t show who the old device is bound to, as when the other parent set it up: a removal the parent signed counts, one that nobody signed doesn\'t', async () => {
    const f = await family(), old = await f.setUp(f.child('Sam'));
    await f.remove(old.device);
    const again = await f.code(old.person), ledger = f.s.fathom().snapshot()!.ledger, binding = ledger.devices.get(old.device)!.bindingFactId;
    const without = (gone: (id: string) => boolean) => ({ ...again, proof: { ...again.proof, facts: again.proof.facts.filter((e) => !gone(e.id)) } });
    const signed = (id: string): boolean => (ledger.facts.get(id)?.content.set?.['removal'] as { by?: string } | undefined)?.by === 'identity';
    expect(again.proof.facts.filter((e) => e.id === binding || signed(e.id))).toHaveLength(2);
    expect(await installChildDevice(f.ports(), without((id) => id === binding))).toMatchObject({ ok: false, reason: 'removed-here', profiles: [old.id] });
    expect(await installChildDevice(f.ports(), without((id) => id === binding || signed(id)))).toEqual({ ok: false, reason: 'already-here' });
    expect(await f.opens(old)).toBe(true);
  });

  it('asks again where the yes was for another profile', async () => {
    const f = await family(), old = await f.setUp(f.child('Sam'));
    await f.remove(old.device);
    expect(await installChildDevice(f.ports(), { ...await f.code(old.person), replaces: ['ab'.repeat(16)] })).toMatchObject({ ok: false, reason: 'removed-here', profiles: [old.id] });
    expect(await f.opens(old)).toBe(true);
  });

  it('leaves another child\'s profile on the phone as it was', async () => {
    const f = await family('both'), ada = await f.setUp(f.child('Ada')), old = await f.setUp(f.child('Sam')), events = (await f.stores.get(ada.device)!.events()).length;
    await f.remove(old.device);
    const made = await installChildDevice(f.ports(), { ...await f.code(old.person), replaces: [old.id, ada.id] });
    expect(made.ok).toBe(true);
    expect((await f.db.profiles()).map((p) => p.name).sort()).toEqual(['Ada', 'Sam']);
    expect(await f.opens(ada)).toBe(true);
    expect((await f.stores.get(ada.device)!.events()).length).toBe(events);
    expect(await f.db.profile(ada.id)).toEqual(ada);
  });

  it('needs nobody\'s PIN: an app lock on the old profile goes with it, and the new one has none until the child sets one', async () => {
    const f = await family(), old = await f.setUp(f.child('Sam'));
    await updateProfile(f.db, old.id, { lock: 'pin' });
    await f.remove(old.device);
    const base = f.ports(), locked = f.ports({ keyStoreFor: (id) => id === old.id ? Object.assign(sessionKeys(f.keys.get(id)!, { pin: '123456' }), { destroy: () => base.keyStoreFor(id).destroy() }) : base.keyStoreFor(id) });
    const made = await installChildDevice(locked, { ...await f.code(old.person), replaces: [old.id] });
    if (!made.ok) throw new Error(made.reason);
    expect((await f.db.profiles()).map((p) => [p.id, p.lock])).toEqual([[made.profile.id, 'none']]);
    expect(f.keys.has(old.id)).toBe(false);
  });

  it('waits while the old profile is open in another tab, before it makes or deletes anything', async () => {
    const f = await family(), old = await f.setUp(f.child('Sam'));
    await f.remove(old.device);
    const other = (await f.locks.tryHold(writerLockName(old.device)))!, again = { ...await f.code(old.person), replaces: [old.id] }, before = [f.stores.size, f.keys.size];
    expect(await installChildDevice(f.ports(), again)).toEqual({ ok: false, reason: 'open-elsewhere' });
    expect([f.stores.size, f.keys.size]).toEqual(before);
    expect(await f.opens(old)).toBe(true);
    await other.release();
    expect((await installChildDevice(f.ports(), again)).ok).toBe(true);
  });

  it.each([
    ['the new profile\'s keys', 'old'], ['the new database', 'old'], ['the set-up data being written', 'old'], ['the change in the list of profiles', 'old'],
    ['the deletion of the old database', 'new'], ['the deletion of the old keys', 'new'], ['the note that the old one is gone', 'new'],
  ] as const)('a stop at %s leaves the %s profile, and only that one', async (at, left) => {
    const f = await family(), old = await f.setUp(f.child('Sam'));
    await f.remove(old.device);
    const again = { ...await f.code(old.person), replaces: [old.id] }, base = f.ports(), gone = new Error('stopped');
    let stopped = false;
    /** From the stop on nothing more is done: the app was closed. */
    const until = <T extends object>(on: T, method: string, after = 0): T => new Proxy(on, { get: (target, key) => {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => { if (key === method && after-- <= 0) stopped = true; if (stopped && key !== 'lock' && key !== 'close') return Promise.reject(gone); return (value as (...a: unknown[]) => unknown).apply(target, args); };
    } });
    const wrap: Partial<ChildDeviceInstallPorts> = at === 'the new profile\'s keys' ? { keyStoreFor: (id) => id === old.id ? base.keyStoreFor(id) : until(base.keyStoreFor(id), 'put') }
      : at === 'the new database' ? { openStore: () => { stopped = true; return Promise.reject(gone); } }
      : at === 'the set-up data being written' ? { openStore: async (d) => until(await base.openStore(d), 'commit', 2) }
      : at === 'the change in the list of profiles' ? { db: until(f.db, 'addProfile') }
      : at === 'the deletion of the old database' ? { deleteStore: () => { stopped = true; return Promise.reject(gone); } }
      : at === 'the deletion of the old keys' ? { keyStoreFor: (id) => id === old.id ? until(base.keyStoreFor(id), 'destroy') : base.keyStoreFor(id) }
      : { db: until(f.db, 'updateProfile') };
    const made = await installChildDevice(f.ports(wrap), again).catch((error: unknown) => { expect(error).toBe(gone); return null; });
    expect(stopped).toBe(true);
    const rows = await f.db.profiles();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id === old.id ? 'old' : 'new').toBe(left);
    expect(await f.opens(rows[0]!)).toBe(true);
    if (left === 'old') {
      expect(f.did).toEqual([]);
      expect(made).toBeNull();
      // The same set-up data can be tried again.
      expect((await installChildDevice(f.ports(), again)).ok).toBe(true);
    } else {
      expect(made?.ok).toBe(true);
      // The next start of the app finishes it, and does nothing more after that.
      await clearReplaced(f.ports());
      await clearReplaced(f.ports());
    }
    expect(await f.db.profiles()).toHaveLength(1);
    const now = (await f.db.profiles())[0]!;
    expect(now.replaced ?? []).toEqual([]);
    expect(await f.opens(now)).toBe(true);
    expect([f.stores.has(old.device), f.keys.has(old.id)]).toEqual([false, false]);
  });

  it('never clears away a profile that is in the list, whatever the note says', async () => {
    const f = await family('both'), ada = await f.setUp(f.child('Ada')), sam = await f.setUp(f.child('Sam'));
    await updateProfile(f.db, sam.id, { replaced: [{ id: ada.id, device: 'ab'.repeat(32) }, { id: 'cd'.repeat(16), device: ada.device }, { id: sam.id, device: sam.device }] });
    await clearReplaced(f.ports());
    expect(f.did).toEqual([]);
    expect([await f.opens(ada), await f.opens(sam)]).toEqual([true, true]);
  });
});
