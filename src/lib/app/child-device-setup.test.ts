import { describe, expect, it } from 'vitest';
import { addChild, familyWorld, SAM } from '../../../test/fakes/family-world';
import { inProcessLocks, memoryStore } from '../core';
import { toHex } from '../core/bytes';
import { newDeviceKey } from '../core/events/fact-event';
import { broughtBy, epochBringersName, readBringers } from '../core/keys/epoch-bringers';
import { OpeningScope } from '../core/opening';
import { fixedClock, insecureSeededRng } from '../core/ports';
import { type ChildDeviceSetupProof, proveChildDeviceSetup } from '../core/sync/child-device-setup';
import { buildDeviceSetupHello } from '../core/sync/device-setup-message';
import { parseChildDeviceSetupQr } from '../core/sync/device-setup-qr';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { type ChildDeviceInstallPorts, installChildDevice } from './child-device-setup';
import { resetChildPin } from './child-profile';
import { memoryDeviceDb } from './device-db-memory';
import { noteFlow } from './family-making';
import { createProfile, updateProfile } from './profiles';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from './records';

// One profile per child on a device (spec 15 §3), for the child's own set-up by camera (01 §7).
describe('a child\'s device set up by camera where a guardian\'s profile is already making the child\'s profile', () => {
  const child = 'c1'.repeat(32), deps = { rng: insecureSeededRng('child-install'), clock: fixedClock(1_800_000_000) };
  const flow = { step: 'saved', vault: null, child, profile: 'aa'.repeat(16), device: null, alone: false };
  it.each([
    ['an add-a-child', { ...flow, kind: 'add-child' as const }],
    ['"Add a child to this device"', { ...flow, kind: 'child-profile' as const, alone: true }],
    ['a set-up-again whose old profile is gone', { ...flow, kind: 'remove-child' as const, again: 'bb'.repeat(16) }],
  ])('is refused while %s is under way, with the guardian whose request it is, and makes no keys', async (_what, noted) => {
    const db = memoryDeviceDb();
    const guardian = await createProfile(db, deps, { person: 'a1'.repeat(32), device: 'd1'.repeat(32), role: 'guardian', name: 'Alex', colour: 'teal' });
    await noteFlow(db, guardian.id, noted);
    const none = (): never => { throw new Error('nothing is made'); };
    const proof = { child, chain: { records: [{ children: [{ pubkey: child, name: 'Sam', colour: 'teal' }], devices: {} }], events: [] }, keys: new Map(), facts: [] } as unknown as ChildDeviceSetupProof;
    expect(await installChildDevice({ db, ...deps, locks: inProcessLocks(), keyStoreFor: none, openStore: none, deleteStore: none }, { qr: {} as never, device: { pubkey: 'e1'.repeat(32) } as never, proof })).toEqual({ ok: false, reason: 'being-made', by: 'Alex' });
    expect((await db.profiles()).map((p) => p.id)).toEqual([guardian.id]);
  });
});

describe('a child\'s device set up by camera where a given-up add left a profile of theirs (spec 01 §5, 15 §3)', () => {
  const RELAYS = ['wss://relay.one.example', 'wss://relay.two.example'];
  /** A guardian who syncs, with Sam and a profile of Sam's here that carries the mark, and Sam's set-up data from that guardian. `lists`: whether the record lists the profile's device. */
  async function marked(lists: boolean) {
    const w = familyWorld({ outboxEndpoints: browserEndpointCodec });
    const s = await w.open(w.main.runtime, await w.setUpGuardian());
    await addChild(w, s, 'sam', SAM);
    await s.withHost(async (host) => {
      const record = await signRecord(host.signer!, nextRecord(latestRecordEvent(host.fathom().snapshot()!), { storage: { mode: 2, relays: RELAYS, media: [] }, ...(lists ? {} : { devices: {} }) }), w.clock.nowSeconds());
      const saved = await host.fathom().save(familyFact(record));
      if (!saved.ok) throw new Error('refused: ' + saved.reason);
    });
    await s.settled();
    const row = (await w.db.profiles()).find((p) => p.role === 'child')!, f = s.fathom();
    await updateProfile(w.db, row.id, { unlisted: true });
    const issued = await f.issueChildDeviceSetup({ child: row.person });
    if (!issued.ok) throw new Error(issued.reason);
    const qr = parseChildDeviceSetupQr(issued.qr), device = newDeviceKey(w.rng);
    const hello = buildDeviceSetupHello({ device, recipient: qr.device, code: qr.code, rng: w.rng, clock: w.clock, scope: new OpeningScope(), check: () => {} }).wire;
    expect((await f.acceptChildDeviceSetupHello(issued.ceremony, hello)).kind).toBe('candidate');
    expect((await f.confirmChildDeviceSetup(issued.ceremony)).kind).toBe('bound');
    const packet = await f.childDeviceSetupPacket(issued.ceremony);
    if (packet.kind !== 'packet') throw new Error(packet.reason);
    await s.close();
    const scope = new OpeningScope(), proof = proveChildDeviceSetup({ qr, device, wires: packet.wires, scope });
    const installWith = (over: Partial<ChildDeviceInstallPorts>) => installChildDevice({ db: w.db, rng: w.rng, clock: w.clock, locks: w.locks, keyStoreFor: w.keyStoreFor, deleteStore: async () => { throw new Error('nothing is replaced here'); }, openStore: async (d) => { if (!w.stores.has(d)) w.stores.set(d, memoryStore()); return w.stores.get(d)!; }, ...over }, { qr, device, proof });
    return { w, row, proof, scope, by: qr.device, install: () => installWith({}), installWith };
  }

  it('is refused when the record no longer lists that profile but the family still knows its device: it is the child\'s own', async () => {
    const { w, row, proof, scope, install } = await marked(false);
    expect(proof.chain.records.at(-1)!.devices[row.person] ?? []).not.toContain(row.device);
    expect(await install()).toEqual({ ok: false, reason: 'already-here' });
    expect((await w.db.profiles()).filter((p) => p.person === row.person)).toHaveLength(1);
    scope.cancel();
  });

  it('is refused when the record lists it', async () => {
    const { scope, install } = await marked(true);
    expect(await install()).toEqual({ ok: false, reason: 'already-here' });
    scope.cancel();
  });

  it.each([['another family\'s', { familyId: 'fa'.repeat(16) }], ['an adult\'s', { role: 'adult' as const }]])('goes on beside %s profile of the same person', async (_whose, over) => {
    const { w, row, scope, install } = await marked(false);
    await w.db.removeProfile(row.id);
    await createProfile(w.db, w, { ...row, id: 'ac'.repeat(16), device: newDeviceKey(w.rng).pubkey, ...over });
    expect((await install()).ok).toBe(true);
    scope.cancel();
  });

  it('goes on beside one the family knows nothing of, and leaves it as it was', async () => {
    const { w, row, scope, install } = await marked(false);
    await w.db.removeProfile(row.id);
    const left = await createProfile(w.db, w, { ...row, id: 'ab'.repeat(16), device: newDeviceKey(w.rng).pubkey });
    await updateProfile(w.db, left.id, { unlisted: true });
    const made = await install();
    expect(made.ok).toBe(true);
    expect((await w.db.profiles()).filter((p) => p.person === row.person).map((p) => p.unlisted === true)).toEqual([true, false]);
    scope.cancel();
  });

  it('has no lock, and no guardian can set one from another device: the lock is where the profile is (spec 15 §3)', async () => {
    const { w, row, scope, installWith } = await marked(false);
    const phone = memoryDeviceDb();
    const installed = await installWith({ db: phone });
    if (!installed.ok) throw new Error(installed.reason);
    expect(installed.profile).toMatchObject({ role: 'child', person: row.person, lock: 'none' });
    expect((await phone.profiles()).map((p) => p.role)).toEqual(['child']);
    const guardian = (await w.db.profiles()).find((p) => p.role === 'guardian')!;
    expect(await resetChildPin(w.familyPorts, w.keyStoreFor(guardian.id), installed.profile.id, { secret: '123456', kind: 'pin' })).toEqual({ ok: false, reason: 'no-profile' });
    expect(await phone.profile(installed.profile.id)).toMatchObject({ lock: 'none' });
    scope.cancel();
  });

  it('notes for each key it was given which device gave it, and that it came with the set-up (spec 04 §5)', async () => {
    const { w, row, proof, scope, by, install } = await marked(false); await w.db.removeProfile(row.id);
    expect((await install()).ok).toBe(true);
    const made = (await w.db.profiles()).find((p) => p.person === row.person)!, tiers = [...proof.keys]; expect(tiers.length).toBeGreaterThan(0);
    for (const [tier, epochs] of tiers) {
      const known = readBringers(await w.innerOf(made.id).get(epochBringersName(tier)));
      for (const [epoch, key] of epochs) expect(broughtBy(known, epoch, toHex(key))).toMatchObject({ devices: [by], setUp: true });
    }
    scope.cancel();
  });

  it.each(['the database can\'t be opened', 'the data can\'t all be written', 'the profile\'s row can\'t be written'])('can be tried again with the same setup data after %s', async (what) => {
    const { w, row, scope, installWith } = await marked(false);
    await w.db.removeProfile(row.id);
    let fails = true;
    const failure = new Error('no space');
    const broken = <T extends object>(on: T, method: string, first = 0): T => new Proxy(on, { get: (target, key) => {
      const value: unknown = Reflect.get(target, key, target);
      if (key === method && fails && first-- <= 0) return () => Promise.reject(failure);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const ports = { ...(what.startsWith('the profile') ? { db: broken(w.db, 'addProfile') } : {}),
      openStore: async (d: string) => {
        if (what.startsWith('the database') && fails) throw failure;
        if (!w.stores.has(d)) w.stores.set(d, memoryStore());
        return what.startsWith('the data can') ? broken(w.stores.get(d)!, 'commit', 2) : w.stores.get(d)!;
      } };
    await expect(installWith(ports)).rejects.toThrow('no space');
    expect((await w.db.profiles()).filter((p) => p.person === row.person)).toEqual([]);
    fails = false;
    const made = await installWith(ports);
    expect(made.ok).toBe(true);
    expect((await w.db.profiles()).filter((p) => p.person === row.person)).toHaveLength(1);
    scope.cancel();
  });
});
