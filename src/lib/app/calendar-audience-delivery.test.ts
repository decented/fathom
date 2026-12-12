import { describe, expect, it } from 'vitest';
import { addChild, familyWorld, SAM, type FamilyWorld } from '../../../test/fakes/family-world';
import type { ProfileSession } from './runtime';
import { beginCalendarAudience, CALENDAR_AUDIENCE_FLOW, readCalendarAudience, readyCalendarAudiences, runCalendarAudience, type CalendarAudienceProgress } from './calendar-audience';
import { childSessionLockName, withChildSession } from './child-profile';
import { CALENDAR_AUDIENCE_NAME, childProfileKeyName, writeSealedJson } from './key-names';
import { takeFor, publishOwn } from './exchange';
import { calendarAccess } from './audience-access';
import { calendarEventDetail } from '../views/calendar';
import { createCalendarRequest, type CalendarValues } from '../ui/calendar/requests';

// Calendar save stall (trial 23, Pixel): saving an event waited on re-giving an audience's keys to a child profile on the same phone, and that give never
// completed. Ruling (cal-ruling.md section 6, read34-cal.md C1/C2): delivery to a child profile on this device never gates a calendar save. Beginning on an
// existing audience is never pending and writes no progress; a run at stage `deliver` with the audience ready deletes the progress and is done, and
// calls `refreshLocalChildAudienceKeys` no more. The child pass (spec 15 section 3, 04 section 5) is the only local delivery.
//
// These tests fold in the three diagnosis reproductions `cal-stall-repro{,2,3}.test.ts`: the register path through the scheduler (now test 4), the clean
// reuse path (now test 1's un-held half) and the held-child-lock stall signature (now tests 1 to 3, asserting the fixed behaviour). The child's busy
// session is stood in for by holding its session lock through the `locks` port, a seam production has (the child pass takes the same lock).

const signal = () => new AbortController().signal;
const progressOf = (s: ProfileSession) => s.withHost((h) => readCalendarAudience(h.keyStore));
const waitingAudience = (s: ProfileSession) => s.state().scheduler.waiting.filter((x) => x.what === CALENDAR_AUDIENCE_FLOW);
const registerScheduled = (w: FamilyWorld, s: ProfileSession) => s.addHostPending(CALENDAR_AUDIENCE_FLOW, (host, active) => runCalendarAudience(host, w.familyPorts, active));
async function ticks(w: FamilyWorld, s: ProfileSession, n: number, ms = 31_000) { for (let i = 0; i < n; i++) { await w.clock.advance(ms); await s.settled(); } }

/** A managing guardian on one phone with Sam's child profile hosted on it, and the audiences [] and [Sam] already registered (as on the Pixel from trials 16 and 17). */
async function phone() {
  const w = familyWorld();
  const row = await w.setUpGuardian();
  const session = await w.open(w.main.runtime, row);
  await addChild(w, session, 'sam', SAM);
  const sam = session.snapshot()!.records.at(-1)!.children[0]!;
  const childRow = (await w.db.profiles()).find((p) => p.person === sam.pubkey)!;
  const tiers: Record<'guardians' | 'withSam', string> = { guardians: '', withSam: '' };
  await session.withHost(async (host) => {
    for (const [name, children] of [['guardians', []], ['withSam', [sam.pubkey]]] as const) {
      const begun = await beginCalendarAudience(host, w.familyPorts, { children });
      if (!begun.ok) throw new Error(begun.reason);
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'done' });
      tiers[name] = begun.tierId;
    }
  });
  await session.settled();
  expect(readyCalendarAudiences(session.snapshot(), row.person).map((a) => a.tierId).sort()).toEqual([tiers.guardians, tiers.withSam].sort());
  return { w, row, session, sam, childRow, tiers };
}

/** Sealed progress as the Pixel held it: stage `deliver` for [Sam], written by the begin that took the reuse path before this fix. */
async function seedDeliver(p: Awaited<ReturnType<typeof phone>>): Promise<void> {
  const { session, row, sam, tiers } = p;
  const vault = session.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === row.person)!;
  const members = [row.person, sam.pubkey].sort();
  const progress: CalendarAudienceProgress = { v: 1, owner: row.person, vaultId: vault.vaultId, tierId: tiers.withSam, children: [sam.pubkey], members, stage: 'deliver', base: null, record: null };
  await session.withHost((h) => writeSealedJson(h.keyStore, CALENDAR_AUDIENCE_NAME, { ...progress }));
}

describe('calendar save never waits for delivery to a child profile on this phone (trial 23 stall; ruling C1, read34 C1/C2)', () => {
  it('test 1: an existing audience reused with a child profile on this phone whose session is busy is not pending, writes no progress and leaves nothing waiting', async () => {
    const { w, session, sam, childRow, tiers } = await phone();
    const held = await w.locks.tryHold(childSessionLockName(childRow.id));
    expect(held).not.toBeNull();
    const confirms = w.confirms.length, requests = w.signed(w.guardianSigner).length;
    // The editor's save (CalendarEditor.svelte, familyHost.beginAudience): `pending: false` means the form commits at once.
    expect(await session.withHost((h) => beginCalendarAudience(h, w.familyPorts, { children: [sam.pubkey] }))).toEqual({ ok: true, tierId: tiers.withSam, reused: true, pending: false });
    expect(await progressOf(session), 'no sealed progress after the begin (read34 C2)').toBeNull();
    registerScheduled(w, session);
    session.retry();
    await session.settled();
    await ticks(w, session, 6);
    expect(waitingAudience(session)).toEqual([]);
    expect(await progressOf(session)).toBeNull();
    expect(w.confirms.length).toBe(confirms);
    expect(w.signed(w.guardianSigner).length).toBe(requests);
    held!.release();
    await session.close();
  });

  it('test 1b: the same reuse with the child session free is not pending either (the clean-world half of the diagnosis reproduction)', async () => {
    const { w, session, sam, tiers } = await phone();
    expect(await session.withHost((h) => beginCalendarAudience(h, w.familyPorts, { children: [sam.pubkey] }))).toEqual({ ok: true, tierId: tiers.withSam, reused: true, pending: false });
    expect(await progressOf(session)).toBeNull();
    await session.close();
  });

  it('test 2: sealed `deliver` progress for a ready audience with the child busy runs once to done, deletes the progress, and a following save of any child set is not refused as running', async () => {
    const p = await phone();
    const { w, session, sam, childRow, tiers } = p;
    await seedDeliver(p);
    const held = await w.locks.tryHold(childSessionLockName(childRow.id));
    expect(held).not.toBeNull();
    expect(await session.withHost((h) => runCalendarAudience(h, w.familyPorts, signal()))).toEqual({ status: 'done' });
    expect(await progressOf(session)).toBeNull();
    expect(await session.withHost((h) => beginCalendarAudience(h, w.familyPorts, { children: [] }))).toEqual({ ok: true, tierId: tiers.guardians, reused: true, pending: false });
    expect(await session.withHost((h) => beginCalendarAudience(h, w.familyPorts, { children: [sam.pubkey] }))).toEqual({ ok: true, tierId: tiers.withSam, reused: true, pending: false });
    held!.release();
    await session.close();
  });

  it('test 3: in the same seeded state a save with no child succeeds after one run (the phone saves 2 to 4)', async () => {
    const p = await phone();
    const { w, session, childRow, tiers } = p;
    await seedDeliver(p);
    const held = await w.locks.tryHold(childSessionLockName(childRow.id));
    expect(held).not.toBeNull();
    // The scheduler runs the stalled work once, as every open and tick does on the phone.
    registerScheduled(w, session);
    session.retry();
    await session.settled();
    expect(waitingAudience(session)).toEqual([]);
    expect(await session.withHost((h) => beginCalendarAudience(h, w.familyPorts, { children: [] }))).toEqual({ ok: true, tierId: tiers.guardians, reused: true, pending: false });
    held!.release();
    await session.close();
  });

  it('test 4 (pin): a new audience still asks for confirmation, is signed, and stays pending until it is registered, through the scheduler', async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian();
    const session = await w.open(w.main.runtime, row);
    await addChild(w, session, 'sam', SAM);
    const sam = session.snapshot()!.records.at(-1)!.children[0]!;
    const confirms = w.confirms.length, signs = w.count(w.guardianSigner, 'sign_event', 4464);
    const begun = await session.withHost((h) => beginCalendarAudience(h, w.familyPorts, { children: [sam.pubkey] }));
    expect(begun).toMatchObject({ ok: true, reused: false, pending: true });
    if (!begun.ok) throw new Error('not begun');
    expect((await progressOf(session))?.stage).toBe('register');
    expect(readyCalendarAudiences(session.snapshot(), row.person)).toEqual([]);
    registerScheduled(w, session);
    session.retry();
    await session.settled();
    await ticks(w, session, 3);
    expect(await progressOf(session)).toBeNull();
    expect(w.confirms.slice(confirms).filter((request) => request.kind === 'calendar-audience')).toHaveLength(1);
    expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(signs + 1);
    expect(readyCalendarAudiences(session.snapshot(), row.person).map((a) => a.tierId)).toEqual([begun.tierId]);
    await session.close();
  });

  it('test 5 (pin, read34 C2): a new audience registered while the child is busy reaches done; after the save, with no manual trigger, a child pass gives the child the keys and it reads the event', async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian();
    const session = await w.open(w.main.runtime, row);
    await addChild(w, session, 'sam', SAM);
    const sam = session.snapshot()!.records.at(-1)!.children[0]!;
    const childRow = (await w.db.profiles()).find((p) => p.person === sam.pubkey)!;
    const series = 'd1'.repeat(16);
    const held = await w.locks.tryHold(childSessionLockName(childRow.id));
    expect(held).not.toBeNull();
    const begun = await session.withHost((h) => beginCalendarAudience(h, w.familyPorts, { children: [sam.pubkey] }));
    if (!begun.ok) throw new Error('not begun');
    expect(begun).toMatchObject({ reused: false, pending: true });
    expect(await session.withHost((h) => runCalendarAudience(h, w.familyPorts, signal()))).toEqual({ status: 'done' });
    expect(await progressOf(session)).toBeNull();
    const vault = session.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === row.person)!;
    const epoch = `e1-${vault.rootFp.slice(0, 8)}`;
    // The editor commits: the guardian writes under the new tier.
    const values: CalendarValues = { summary: 'Garden visit', description: '', location: '', start: { date: '2026-12-10' }, rrule: '', participants: [], reminders: [], status: 'confirmed', audience: begun.tierId };
    await session.withHost(async (host) => {
      const saved = await host.fathom().save(createCalendarRequest(session.snapshot()!, row.person, series, values)!);
      expect(saved.ok).toBe(true);
      await host.fathom().requestBatch();
      await publishOwn(w.db, row, host.fathom(), host.store);
    });
    // The child's session was busy throughout: it holds no key of the tier yet.
    held!.release();
    // No manual trigger: only the scheduler's own rounds.
    await ticks(w, session, 4, 61_000);
    const key = await session.withHost((h) => h.keyStore.get(childProfileKeyName(childRow.id)));
    expect(key).not.toBeNull();
    const read = await withChildSession(w.familyPorts, (await w.db.profile(childRow.id))!, key!, null, async (child) => {
      await takeFor(w.db, (await w.db.profile(childRow.id))!, child.fathom);
      const snap = child.fathom.snapshot()!;
      expect(child.fathom.canReadEpoch(begun.tierId, epoch)).toBe(true);
      expect(calendarEventDetail(snap, sam.pubkey, row.person, series, calendarAccess(snap, child.fathom, null))?.event.summary).toBe('Garden visit');
    });
    expect(read.ok).toBe(true);
    key!.fill(0);
    expect(w.errors).toEqual([]);
    await session.close();
  });
});
