import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADA, addChild, familyWorld, SAM, until } from '../../../../test/fakes/family-world';
import { beginAddChild, runAddChild } from '../../app/family';
import { shortNpub } from '../../app/first-run';
import { readClientLinksKey } from '../../app/key-names';
import type { FamilyPorts } from '../../app/family';
import { ADD_GUARDIAN_FLOW, beginAddGuardian, runAddGuardian } from '../../app/add-guardian';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from '../../app/records';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { familyHost, RESUME_RETRY_MS } from './family-host.svelte';

// spec 01 §4 "Resuming, in detail": family work (and a restored profile's recovery) is registered on every open of an adult's or guardian's profile; a session that opens before
// the shell's ports are there must not go without it for good.
const fake = vi.hoisted(() => ({
  ports: null as unknown,
  throwing: false,
  remembered: [] as string[],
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
    refreshProfile: () => Promise.resolve(),
    reopen: () => Promise.resolve(),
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

describe('FamilyHost storage change (spec 05 §1)', () => {
  it('begins a change, registers the flow, and the confirmed change reaches the accepted record with no progress left', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    fake.state.snap = { session: s, sessionState: s.state(), profiles: [] };
    fake.state.db = w.db;
    fake.ports = w.familyPorts;
    (familyHost as unknown as { ports: unknown }).ports = null; // the host keeps the first ports it was given; this world's are the ones to ask
    expect(await familyHost.changeStorage({ mode: 2, relays: ['wss://a.example'], media: [] })).toEqual({ ok: false, reason: 'too-few-relays' });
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
