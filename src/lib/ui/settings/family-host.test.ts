import { afterEach, describe, expect, it, vi } from 'vitest';
import { childPhone } from '../../../../test/fakes/child-phone';
import { ADA, addChild, familyWorld, replaceRecordHead, SAM, until } from '../../../../test/fakes/family-world';
import { addChildStatus, beginAddChild, runAddChild } from '../../app/family';
import { readRemoveChildProgress } from '../../app/child-removal';
import { createProfile, updateProfile } from '../../app/profiles';
import { shortNpub } from '../../app/first-run';
import { readClientLinksKey } from '../../app/key-names';
import type { FamilyPorts } from '../../app/family';
import { ADD_GUARDIAN_FLOW, beginAddGuardian, runAddGuardian } from '../../app/add-guardian';
import { inProcessLocks, memoryKeyStore } from '../../core/ports';
import { memoryDeviceDb } from '../../app/device-db-memory';
import { DEVICE_REMOVAL_NAME, writeSealedJson } from '../../app/key-names';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from '../../app/records';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { cutId, familyHost, removeId, RESUME_RETRY_MS } from './family-host.svelte';
import { watchUnderWay } from '../shell/under-way';

// spec 01 §4 "Resuming, in detail": family work (and a restored profile's recovery) is registered on every open of an adult's or guardian's profile; a session that opens before
// the shell's ports are there must not go without it for good.
const fake = vi.hoisted(() => ({
  ports: null as unknown,
  throwing: false,
  remembered: [] as string[],
  reopened: 0,
  refreshProfile: () => undefined as void,
  state: { snap: { session: null as unknown, sessionState: null as unknown, profiles: [] as unknown[] }, db: null as unknown, finishingRestore: false },
}));
vi.mock('../shell/shell.svelte', () => ({
  shell: {
    ordinary: <T>(run: (signal: AbortSignal) => T | PromiseLike<T>) => Promise.resolve(run(new AbortController().signal)),
    get snap() {
      return fake.state.snap;
    },
    get db() {
      return fake.state.db;
    },
    get finishingRestore() {
      return fake.state.finishingRestore;
    },
    familyPorts: () => { if (fake.throwing) throw Object.assign(new Error('closed'), { name: 'AbortError' }); return fake.ports; },
    rememberDisconnect: (npub: string) => Promise.resolve(void fake.remembered.push(npub)),
    refreshSetups: () => Promise.resolve(),
    refreshProfile: () => Promise.resolve(fake.refreshProfile()),
    reopen: () => Promise.resolve(void fake.reopened++),
    after: () => () => undefined,
  },
}));

afterEach(() => {
  familyHost.stop();
  fake.ports = null;
  fake.remembered.length = 0;
});

describe('FamilyHost confirmations and My Signet (01 §2)', () => {
  it('a yes is the person\'s own action, so the signature it leads to may open My Signet; a no is not', async () => {
    const allowSignerScreen = vi.fn(), answered = vi.fn(), askingPerson = vi.fn(() => answered);
    fake.state.snap = { session: { closed: false, profile: { role: 'guardian' }, allowSignerScreen, askingPerson }, sessionState: {}, profiles: [] };
    const request = { kind: 'calendar-audience', members: [] } as const;
    const no = familyHost.confirm(request, new AbortController().signal);
    // While the dialog is open the session knows the person is being asked (review R5-04), until it is answered.
    expect(askingPerson).toHaveBeenCalledTimes(1); expect(answered).not.toHaveBeenCalled();
    familyHost.queue.at(-1)!.settle(false);
    await expect(no).resolves.toBe(false);
    expect(answered).toHaveBeenCalledTimes(1);
    expect(allowSignerScreen).not.toHaveBeenCalled();
    const yes = familyHost.confirm(request, new AbortController().signal);
    familyHost.queue.at(-1)!.settle(true);
    await expect(yes).resolves.toBe(true);
    expect(allowSignerScreen).toHaveBeenCalledTimes(1);
  });
});

describe('FamilyHost after a first child is added (15 §3)', () => {
  const finish = (): Promise<void> => (familyHost as unknown as { afterFinish(): Promise<void> }).afterFinish();
  const asAdult = (): void => {
    fake.reopened = 0;
    fake.state.snap = { session: null, sessionState: null, profiles: [], profile: { id: 'p', role: 'adult' } } as typeof fake.state.snap;
    fake.refreshProfile = () => { fake.state.snap = { ...fake.state.snap, profile: { id: 'p', role: 'guardian' } } as typeof fake.state.snap; };
  };
  afterEach(() => { fake.refreshProfile = () => undefined; });

  it('opens the profile again as a guardian\'s, once a recording under way is in the draft', async () => {
    asAdult();
    let kept!: (why: string | null) => void;
    const stop = watchUnderWay(() => ({ what: 'recording', keep: () => new Promise((resolve) => { kept = resolve; }), drop: () => undefined }));
    const done = finish();
    await until(() => kept !== undefined);
    expect(fake.reopened).toBe(0);
    kept(null);
    await done;
    expect(fake.reopened).toBe(1);
    stop();
  });

  it('leaves the profile open when the recording cannot be kept, or when another profile is open by then', async () => {
    asAdult();
    let stop = watchUnderWay(() => ({ what: 'recording', keep: async () => 'No space.', drop: () => undefined }));
    await finish();
    expect(fake.reopened).toBe(0);
    stop();
    asAdult();
    stop = watchUnderWay(() => ({ what: 'recording', keep: async () => { fake.state.snap = { ...fake.state.snap, profile: { id: 'other', role: 'child' } } as typeof fake.state.snap; return null; }, drop: () => undefined }));
    await finish();
    expect(fake.reopened).toBe(0);
    stop();
  });
});

describe('FamilyHost reads and an AbortError', () => {
  const aborted = (): Error => Object.assign(new Error('the opening was cancelled'), { name: 'AbortError' });
  const guardianSession = (withHost: () => Promise<unknown>) => ({ closed: false, profile: { role: 'guardian' }, withHost });

  it('refresh: says nothing for a read this host cancelled itself, and reports an AbortError it did not cancel (an IndexedDB transaction abort) and any other failure', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      let failure: Error = aborted();
      let cancel = true;
      fake.state.snap = { session: guardianSession(() => { if (cancel) familyHost.stop(); return Promise.reject(failure); }), sessionState: {}, profiles: [] };
      fake.ports = {};
      await familyHost.refresh();
      expect(errors).not.toHaveBeenCalled();
      cancel = false;
      failure = aborted();
      await familyHost.refresh();
      expect(errors).toHaveBeenCalledWith(failure);
      errors.mockClear();
      failure = new Error('a real failure');
      cancel = true;
      await familyHost.refresh();
      expect(errors).toHaveBeenCalledWith(failure);
    } finally { errors.mockRestore(); }
  });

  it('refresh: stop during a read in flight arms no timer and logs nothing, so no read follows while a flow is under way', async () => {
    vi.useFakeTimers();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const withHost = vi.fn(() => { familyHost.stop(); return Promise.reject(aborted()); });
      fake.state.snap = { session: guardianSession(withHost), sessionState: {}, profiles: [] };
      fake.ports = {};
      familyHost.making = 'child'; // a flow under way: a read re-arms the poll
      await familyHost.refresh();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(withHost).toHaveBeenCalledTimes(1);
      expect(errors).not.toHaveBeenCalled();
      // A read nothing cancelled still keeps the poll going.
      withHost.mockImplementation(() => Promise.reject(new Error('a real failure')));
      await familyHost.refresh();
      expect(vi.getTimerCount()).toBe(1);
    } finally { familyHost.making = null; familyHost.stop(); errors.mockRestore(); vi.useRealTimers(); }
  });

  it('resume: says nothing for a read this host cancelled itself, and reports an AbortError it did not cancel', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const w = familyWorld();
      const g0 = await w.setUpGuardian();
      const s = await w.open(w.main.runtime, g0);
      fake.state.snap = { session: s, sessionState: s.state(), profiles: [] };
      fake.state.db = w.db;
      fake.ports = w.familyPorts satisfies FamilyPorts;
      const failure = aborted();
      vi.spyOn(s, 'withHost').mockImplementation(() => { familyHost.stop(); return Promise.reject(failure); });
      await familyHost.resume(s);
      expect(errors).not.toHaveBeenCalled();
      await s.close();
      // A session the host does not cancel: the same AbortError is some other abort.
      const t = await w.open(w.main.runtime, g0);
      fake.state.snap = { session: t, sessionState: t.state(), profiles: [] };
      vi.spyOn(t, 'withHost').mockImplementation(() => Promise.reject(failure));
      await familyHost.resume(t);
      expect(errors).toHaveBeenCalledWith(failure);
      vi.restoreAllMocks();
      await t.close();
    } finally { errors.mockRestore(); }
  });
});

describe('FamilyHost.resume', () => {
  it('drops private audience progress from the UI when the signed-in frame closes', () => {
    familyHost.audiencePending = { v: 1, owner: 'ab'.repeat(32), vaultId: 'ab'.repeat(16), tierId: 'ac'.repeat(16), members: ['ab'.repeat(32)], children: [], stage: 'deliver', base: null, record: null };
    familyHost.stop();
    expect(familyHost.audiencePending).toBeNull();
  });

  it('takes the shell\'s ports afresh for a new session: a set-up renews the ordinary session and retires the ports of the one before (02 §3)', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const first = await w.open(w.main.runtime, g0);
    const wantFirst = vi.spyOn(first, 'wantListDevices');
    const retired = { ...w.familyPorts, name: 'retired' } as FamilyPorts, renewed = { ...w.familyPorts, name: 'renewed' } as FamilyPorts;
    fake.state.snap = { session: first, sessionState: first.state(), profiles: [] };
    fake.state.db = w.db;
    fake.ports = retired;
    await familyHost.resume(first);
    expect(wantFirst.mock.calls[0]?.[0]).toBe(retired);
    await first.close();
    const second = await w.open(w.main.runtime, g0);
    const wantSecond = vi.spyOn(second, 'wantListDevices');
    fake.state.snap = { session: second, sessionState: second.state(), profiles: [] };
    fake.ports = renewed;
    await familyHost.resume(second);
    expect(wantSecond.mock.calls[0]?.[0]).toBe(renewed);
    await second.close();
  });

  it('has no ports while a private set-up holds the ordinary epoch, and tries again', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    const wantList = vi.spyOn(s, 'wantListDevices');
    fake.state.snap = { session: s, sessionState: s.state(), profiles: [] };
    fake.state.db = w.db;
    fake.throwing = true;
    await familyHost.resume(s);
    expect(wantList).not.toHaveBeenCalled();
    fake.throwing = false; fake.ports = w.familyPorts satisfies FamilyPorts;
    await until(() => wantList.mock.calls.length > 0, 'the work is registered once the epoch is free');
    await s.close();
  });

  it('registers the work when the ports become available after the first try, so a restored profile\'s recovery is never left unregistered', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    const wantList = vi.spyOn(s, 'wantListDevices');
    fake.state.snap = { session: s, sessionState: s.state(), profiles: [] };
    fake.state.db = w.db;
    fake.ports = null; // the shell has not got its ports yet
    await familyHost.resume(s);
    expect(wantList).not.toHaveBeenCalled();
    fake.ports = w.familyPorts satisfies FamilyPorts;
    await new Promise((r) => setTimeout(r, RESUME_RETRY_MS * 3)); // the retry is a real timer
    await until(() => wantList.mock.calls.length > 0, 'the work is registered once the ports are there');
    expect(wantList).toHaveBeenCalledTimes(1);
    await familyHost.resume(s); // once per session
    expect(wantList).toHaveBeenCalledTimes(1);
    await s.close();
  });
});

describe('FamilyHost and a pairing that reached the wrong person (spec 01 §5 step 2, 17 S10)', () => {
  it('saves the disconnect reminder once when the add-a-child is refused as the wrong persona, and not again on later reads', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', { ...SAM, profile: undefined });
    w.control.nextPersona = 'sam'; // asked for Ada, Sam's Signet was approved
    expect(await s.withHost((h) => beginAddChild(h, w.familyPorts, { ...ADA, persona: w.persona('ada').key.pubkey, profile: undefined }))).toEqual({ ok: true });
    s.addHostPending('add-child', (host, signal) => runAddChild(host, w.familyPorts, signal));
    await until(() => s.state().scheduler.waiting.some((x) => x.what === 'add-child' && x.detail === 'wrong-persona'), 'wrong persona');
    fake.state.snap = { session: s, sessionState: s.state(), profiles: [] };
    fake.state.db = w.db;
    fake.ports = w.familyPorts;
    const key = (await s.withHost((h) => readClientLinksKey(h.keyStore)))!;
    await familyHost.refresh();
    expect(fake.remembered).toEqual([shortNpub(key.pubkey)]);
    await familyHost.refresh(); // the person may have dismissed it by now: it is not saved again for the same refusal
    expect(fake.remembered).toHaveLength(1);
    familyHost.stop();
    await s.close();
  });
});

describe('FamilyHost and a child another device added meanwhile (spec 01 §5 step 3)', () => {
  it('tells it by the child\'s name, and saves no reminder to disconnect: the right Signet was paired', async () => {
    const w = familyWorld();
    const s = await w.open(w.main.runtime, await w.setUpGuardian());
    w.control.nextPersona = 'sam';
    expect(await s.withHost((h) => beginAddChild(h, w.familyPorts, SAM))).toEqual({ ok: true });
    const pubkey = w.persona('sam').key.pubkey;
    w.control.checkpoint = async (at) => {
      if (at !== 'after-effect:add-child:vaultCreated') return;
      w.control.checkpoint = null;
      await s.withHost((h) => replaceRecordHead(w, h, (c) => ({ ...c, children: [{ pubkey, name: 'Sam', colour: 'teal', birth: '2016-04', links: [] }],
        vaults: [...(c['vaults'] as unknown[]), { pubkey, vault_id: '1c'.repeat(16), root_fp: '2c'.repeat(32), root_n: 1, tiers: { own: '3c'.repeat(16), keepers: '4c'.repeat(16) } }] })));
      throw Object.assign(new Error('the app stopped'), { name: 'AbortError' });
    };
    fake.state.db = w.db; fake.ports = w.familyPorts;
    fake.state.snap = { session: s, sessionState: s.state(), profiles: await w.db.profiles() };
    await familyHost.refresh(); // registers the add
    await until(() => w.control.checkpoint === null, 'stopped');
    await until(async () => { s.retry(); await s.settled(); return (await s.withHost((h) => addChildStatus(h.keyStore))) === null; }, 'the add is over');
    expect(familyHost.addedElsewhere).toEqual(['Sam']);
    fake.state.snap = { ...fake.state.snap, sessionState: s.state() };
    await familyHost.refresh();
    expect(familyHost.adding).toBeNull(); expect(fake.remembered).toEqual([]);
    // It is about this session's press: another add takes it away.
    expect(await familyHost.startAddChild({ ...ADA, profile: undefined })).toEqual({ ok: true });
    expect(familyHost.addedElsewhere).toEqual([]);
    familyHost.stop();
    await s.close();
  });
});

describe('FamilyHost and the removal of a profile a given-up add left (spec 01 §5)', () => {
  it.each([[true, false], [true, true], [false, false]])('needs neither the network nor Signet only for such a one (left by an add: %s, stopped once its row is gone: %s)', async (left, stopped) => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g);
    await addChild(w, s, 'sam', SAM);
    const sam = (await w.db.profiles()).find((p) => p.role === 'child')!;
    const row = left ? await createProfile(w.db, w, { person: 'ab'.repeat(32), device: 'cd'.repeat(32), role: 'child', name: 'Ada', colour: 'orange', familyId: sam.familyId!, anchor: sam.anchor! }) : sam;
    if (left) await updateProfile(w.db, row.id, { unlisted: true });
    await s.settled();
    fake.state.db = w.db; fake.ports = w.familyPorts;
    const see = async () => { fake.state.snap = { session: s, sessionState: s.state(), profiles: await w.db.profiles() }; };
    await see();
    w.guardianSigner.asleep(); w.main.env.set({ online: false });
    let hit = false;
    if (stopped) w.control.checkpoint = (at) => { if (at === 'after-effect:remove-child:destroyed') { hit = true; throw Object.assign(new Error('the app stopped'), { name: 'AbortError' }); } };
    expect(await familyHost.startRemove(row.id)).toEqual({ ok: true });
    if (stopped) { // Fathom starts again, with only the removal's own progress to say what it was of
      await until(async () => { await s.settled(); return hit; }, 'stopped');
      familyHost.stop(); await s.close();
      expect(await w.db.profile(row.id)).toBeNull();
      w.control.checkpoint = null;
      s = await w.open(w.main.runtime, g);
    }
    for (let i = 0; i < 20; i++) { await see(); await familyHost.refresh(); s.retry(); await s.settled(); }
    const over = (await s.withHost((h) => readRemoveChildProgress(h.keyStore, row.id))) === null;
    expect(over).toBe(left); expect((await w.db.profile(row.id)) === null).toBe(left);
    if (!left) expect(s.state().scheduler.waiting.find((x) => x.what === removeId(row.id))?.reason).toBe('offline');
    familyHost.stop();
    await s.close();
  });
});

describe('FamilyHost and a child\'s phone being removed (spec 02 §4 "Closed before it is cut")', () => {
  it('My Signet\'s no is still there when the profile is opened again, without another question, and "Remove it anyway" removes it after one more', async () => {
    const c = await childPhone(), device = c.phone.device; await c.phone.write(1); await c.phone.bring(); await c.reopen();
    fake.state.db = c.w.db; fake.ports = c.w.familyPorts;
    const see = async () => { fake.state.snap = { session: c.s, sessionState: c.s.state(), profiles: await c.w.db.profiles() }; await familyHost.refresh(); }, waits = () => familyHost.waitingFor(cutId(device))?.detail;
    const asked = () => c.w.confirms.filter((q) => q.kind === 'cut-child-device');
    await see(); expect(familyHost.cutting.has(device)).toBe(false);
    c.signet.batch = 'no'; expect(await familyHost.removeOldDevice(device)).toEqual({ ok: true });
    await until(async () => { await see(); return waits() === 'child-writing-refused'; }, 'the no'); expect(asked()).toHaveLength(1);
    familyHost.stop(); await c.reopen(); await see(); expect(familyHost.cutting.has(device)).toBe(true);
    await until(async () => { await see(); return waits() === 'child-writing-refused'; }, 'the no after a restart'); expect(asked()).toHaveLength(1); expect(c.bound().cut).toBeNull();
    c.signet.batch = 'yes'; await familyHost.removeChildAnyway(device);
    await until(async () => { await see(); return c.bound().cut !== null; }, 'removed'); expect(asked().map((q) => 'anyway' in q)).toEqual([false, true]);
    familyHost.stop(); await c.end();
  });
});

describe('FamilyHost and an add-a-guardian pairing that reached the wrong child (spec 01 §6 step 2, 17 S10)', () => {
  it('saves the disconnect reminder when a child persona other than the one asked for signs in to link the new guardian', async () => {
    const w = familyWorld({ outboxEndpoints: browserEndpointCodec });
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', { ...SAM, profile: undefined });
    await s.withHost(async (host) => {
      const previous = latestRecordEvent(host.fathom().snapshot()!)!;
      const record = await signRecord(host.signer, nextRecord(previous, { storage: { mode: 2, relays: ['wss://relay.example'], media: [] } }), w.clock.nowSeconds());
      expect((await host.fathom().save(familyFact(record))).ok).toBe(true);
    });
    w.control.nextPersona = 'ada'; // Sam's link asked for, Ada's Signet approved
    expect(await s.withHost((h) => beginAddGuardian(h, w.rng, { guardian: 'be'.repeat(32), name: 'Bea', colour: 'blue' }))).toEqual({ ok: true });
    s.addHostPending(ADD_GUARDIAN_FLOW, (host, signal) => runAddGuardian(host, w.familyPorts, signal));
    await until(() => s.state().scheduler.waiting.some((x) => x.what === ADD_GUARDIAN_FLOW && x.detail === 'wrong-persona'), 'wrong persona');
    fake.state.snap = { session: s, sessionState: s.state(), profiles: [] };
    fake.state.db = w.db;
    // No ports: the host does not register the add again here (with the fake signer, the same wrong persona would answer again at once, in a loop).
    fake.ports = null;
    (familyHost as unknown as { ports: unknown; wrongNoted: boolean }).ports = null; // nor the ports an earlier test gave it
    (familyHost as unknown as { wrongNoted: boolean }).wrongNoted = false; // the earlier test's refusal was noted on this (shared) host
    const key = (await s.withHost((h) => readClientLinksKey(h.keyStore)))!;
    await familyHost.refresh();
    expect(fake.remembered).toEqual([shortNpub(key.pubkey)]);
    await familyHost.refresh();
    expect(fake.remembered).toHaveLength(1);
    familyHost.stop();
    await s.close();
  });
});

describe("FamilyHost and a child's lock reset (spec 15 §3)", () => {
  it('a child whose key did not open is offered to be set up again, until a reset opens it', async () => {
    const id = 'ab'.repeat(16);
    let opens = false;
    const child = { id, role: 'child', lock: 'pin' };
    fake.ports = {
      db: { profile: async () => child, updateProfile: async () => child },
      locks: inProcessLocks(), timers: { schedule: () => () => undefined },
      openChildKeyStore: async () => { if (!opens) throw Object.assign(new Error('no'), { name: 'WrongKey' }); return { setPin: async () => undefined, lock: () => undefined }; },
    };
    fake.state.snap = { session: { closed: false, profile: { role: 'guardian' }, withHost: (run: (host: unknown) => unknown) => run({ keyStore: { get: async () => new Uint8Array(32) } }) }, sessionState: null, profiles: [] };
    expect(await familyHost.resetPin(id, { secret: '123456', kind: 'pin' })).toEqual({ ok: false, reason: 'wrong-key' });
    expect(familyHost.childKey(id)).toEqual({ status: false, options: true });
    opens = true;
    expect(await familyHost.resetPin(id, { secret: '123456', kind: 'pin' })).toEqual({ ok: true });
    expect(familyHost.childKey(id)).toEqual({ status: false, options: false });
  });
});

describe('FamilyHost storage change (spec 05 §1)', () => {
  it('begins a change, registers the flow, and the confirmed change reaches the accepted record with no progress left', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    fake.state.snap = { session: s, sessionState: s.state(), profiles: [] };
    fake.state.db = w.db;
    fake.ports = w.familyPorts;
    (familyHost as unknown as { ports: unknown }).ports = null; // the host keeps the first ports it was given; this world's are the ones to ask
    expect(await familyHost.changeStorage({ mode: 2, relays: [], media: [] })).toEqual({ ok: false, reason: 'too-few-relays' });
    expect(familyHost.storage).toBeNull();
    expect(await familyHost.changeStorage({ mode: 2, relays: ['wss://a.example', 'wss://b.example'], media: [] })).toEqual({ ok: true, changed: true });
    await until(() => s.snapshot()!.records.at(-1)!.storage.mode === 2, 'mode 2 accepted');
    await until(async () => { await familyHost.refresh(); return familyHost.storage === null; }, 'progress cleared');
    expect(s.snapshot()!.records.at(-1)!.storage).toEqual({ mode: 2, relays: ['wss://a.example', 'wss://b.example'], media: [] });
    expect(w.confirms.at(-1)).toMatchObject({ kind: 'storage-mode', from: 1, mode: 2 });
    expect(await familyHost.changeStorage({ mode: 2, relays: ['wss://b.example', 'wss://a.example'], media: [] })).toEqual({ ok: true, changed: false });
    // the outbox preparation is its own registered step once mode 2 is accepted
    await familyHost.refresh();
    expect(s.state().scheduler.waiting.some((x) => x.what === 'storage-seed')).toBe(false);
    expect((await s.withHost((h) => h.store.readAll())).outbox.length).toBeGreaterThan(0);
    familyHost.stop();
    await s.close();
  });
});

describe('FamilyHost reads in one queue: a read in flight never hides a newer write (09 §3)', () => {
  /** A guardian's session whose next flows read (`read`, the one that returns `audience`) reads at once and is then held until `release`. */
  async function heldRead() {
    let answer: (ok: boolean) => void = () => {};
    const w = familyWorld({ confirm: () => new Promise<boolean>((resolve) => { answer = resolve; }) }); // the person has not answered yet
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    fake.state.snap = { session: s, sessionState: s.state(), profiles: [] };
    fake.state.db = w.db;
    fake.ports = w.familyPorts;
    (familyHost as unknown as { ports: unknown }).ports = null; // the host keeps the first ports it was given; this world's are the ones to ask
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const state = { holding: true, reads: 0 };
    const withHost = s.withHost.bind(s);
    vi.spyOn(s, 'withHost').mockImplementation(async (fn) => {
      const result = await withHost(fn);
      if (result !== null && typeof result === 'object' && 'audience' in result) {
        state.reads++;
        if (state.holding) { state.holding = false; await held; }
      }
      return result;
    });
    const refreshes = vi.spyOn(familyHost, 'refresh');
    const close = async () => { answer(false); familyHost.stop(); vi.restoreAllMocks(); await s.close(); };
    return { s, state, release, refreshes, close };
  }

  it('a new audience that waits is known as pending when the start returns, even when a background read began before it and reads nothing under way', async () => {
    const { state, release, refreshes, close } = await heldRead();
    // A background read (a scheduler round's state, the poll) reads the keystore before the start writes its progress, and finishes after it.
    const background = familyHost.refresh();
    await until(() => !state.holding, 'the background read has read');
    // The calendar editor reads "nothing pending" as "the flow ended" and then looks for the audience: when the start returns, the audience must be pending.
    const begun = familyHost.beginAudience([]).then((result) => ({ result, pending: familyHost.audiencePending }));
    await until(() => refreshes.mock.calls.length >= 2, 'the start, its progress written, asks for a read');
    release();
    await background;
    const { result, pending } = await begun;
    expect(result).toMatchObject({ ok: true, pending: true });
    expect(pending).not.toBeNull();
    await close();
  });

  it('the read a profile open makes cannot finish after a save\'s own read and take its audience progress back', async () => {
    const { s, state, release, refreshes, close } = await heldRead();
    const resumed = familyHost.resume(s);
    await until(() => !state.holding, 'the open\'s read has read, before the save');
    const begun = familyHost.beginAudience([]).then((result) => ({ result, pending: familyHost.audiencePending }));
    await until(() => refreshes.mock.calls.length >= 2, 'the start, its progress written, asks for a read');
    release();
    await resumed;
    const { result, pending } = await begun;
    expect(result).toMatchObject({ ok: true, pending: true });
    expect(pending).not.toBeNull();
    expect(familyHost.audiencePending).not.toBeNull(); // the open's read, done by now, did not take it back
    await close();
  });

  it('a read asked for after a cancel, while the cancelled read ends, still follows for the current session', async () => {
    const { state, release, close } = await heldRead();
    const first = familyHost.refresh();
    await until(() => !state.holding, 'the first read has read');
    familyHost.stop(); // cancels the read in flight (as before a reopen)
    const after = familyHost.refresh();
    release();
    await first;
    await after;
    expect(state.reads).toBe(2);
    await close();
  });
});

describe('FamilyHost and a device removal that is no longer shown (04 §6)', () => {
  const vault = (vaultId: string, configured: boolean) => ({ vaultId, owner: 'cd'.repeat(32), fp: 'ef'.repeat(32), n: 2, locked: true, configured, hello: false });
  /** A removal of `device`, which is cut: new roots nobody asked for, of which one is named (number 2) and one isn't. The record still has number 1. */
  const shown = async (device: string) => {
    const ks = memoryKeyStore(), listed = { vaultId: 'ab'.repeat(16), rootN: 1 };
    const snapshot = { records: [{ vaults: [listed], children: [], storage: { mode: 1 } }], ledger: { devices: new Map([[device, { cut: '0' }]]) } };
    const session = { closed: false, profile: { id: 'p', role: 'adult', person: 'cd'.repeat(32) }, snapshot: () => snapshot, addHostPending: vi.fn(), withHost: (run: (host: unknown) => unknown) => run({ keyStore: ks }) };
    fake.state.snap = { session, sessionState: null, profiles: [] };
    fake.state.db = memoryDeviceDb();
    fake.ports = {};
    await writeSealedJson(ks, DEVICE_REMOVAL_NAME, { v: 1, device, confirmed: true, vaults: [vault(listed.vaultId, true), vault('12'.repeat(16), false)], record: null, stay: [], sentFirst: true });
    await familyHost.refresh();
    expect(familyHost.deviceRemoval?.device).toBe(device);
    return { ks, listed };
  };

  it('is not called finished while new keys still wait', async () => {
    const { listed } = await shown('a1'.repeat(32));
    listed.rootN = 2;
    await familyHost.refresh();
    expect(familyHost.deviceRemoval).toBeNull();
    expect(familyHost.devicesRemoved).toEqual([]);
  });

  it('is called finished once its progress is gone and the device is cut', async () => {
    const { ks } = await shown('a2'.repeat(32));
    await ks.delete(DEVICE_REMOVAL_NAME);
    await familyHost.refresh();
    expect(familyHost.deviceRemoval).toBeNull();
    expect(familyHost.devicesRemoved).toEqual(['a2'.repeat(32)]);
  });
});
