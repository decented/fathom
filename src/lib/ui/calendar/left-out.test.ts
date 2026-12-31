import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { epochId, type FactContent, itemKey, readFactTags, type SaveRequest, type Snapshot, tierKey } from '../../core';
import { buildLedger } from '../../core/model/ledger';
import { shownFacts } from '../../core/model/dropped';
import { leftOut } from '../../core/model/left-out';
import { buildModel } from '../../core/model/model';
import { insecureSeededRng } from '../../core/ports';
import { overrideChanges } from './community/share';
import { calendarSources } from '../../views/calendar';
import { editCalendarRequest, eventSet, eventTier, moveCalendarRequests, overrideCalendarRequest, type CalendarValues } from './requests';

// An event that moved to another audience, and what somebody wrote for the first one meanwhile (spec 09 §3, 06 §3 "Left out"). A changed date of a series is an item of its own, so it can stay behind whole.

const FIRST = 'a4'.repeat(16), SECOND = 'a6'.repeat(16), EVENT = 'e1'.repeat(16);
const values: CalendarValues = { summary: 'Swimming', description: '', location: '', start: { date: '2026-10-19' }, rrule: 'FREQ=DAILY;COUNT=5', participants: [], reminders: [], status: 'confirmed', audience: FIRST };

function world() {
  const s = scenario(); s.standardFamily(); const tiers = s.fx.vaults.mum.tiers, root = s.fx.vaults.mum.root, mum = s.fx.people.mum.pubkey, erased = new Set<string>();
  const audience = (tier: string) => tier === FIRST || tier === SECOND;
  const write = (device: 'mumPhone' | 'dadPhone', tier: string, content: Omit<FactContent, 'v' | 'l'>) => { tiers.audience = tier; const f = s.fact(device, 'mum', 'audience', content); delete (tiers as Record<string, string>).audience; return f.id; };
  /** What a device makes of what is held: with the keys of the audiences in `reads`, and without the facts in `without`. */
  const snap = (reads: readonly string[] = [FIRST, SECOND], without: (event: { id: string; tier: string }) => boolean = (e) => erased.has(e.id)): Snapshot => {
    tiers.audience = FIRST; const base = s.input(s.events.filter((e) => !without({ id: e.id, tier: readFactTags(e)!.tierId }))); delete (tiers as Record<string, string>).audience;
    const ledger = buildLedger({ ...base, keyFor: (tier: string, epoch: string) => (audience(tier) ? (reads.includes(tier) && epoch === epochId(1, root) ? tierKey(root, epoch, tier) : null) : base.keyFor(tier, epoch)),
      tierIndex: (tier: string) => (audience(tier) ? { vaultOwner: mum, tierName: 'audience' as const } : base.tierIndex(tier)) }), model = buildModel(ledger);
    const record = { ...ledger.record, vaults: ledger.record.vaults.map((v) => (v.pubkey === mum ? { ...v, tiers: { ...v.tiers, [`a:${FIRST}`]: FIRST, [`a:${SECOND}`]: SECOND } } : v)) };
    return { records: [record] as unknown as Snapshot['records'], ledger: Object.assign(Object.create(ledger) as typeof ledger, { record }), model, highWater: '0' };
  };
  const save = (reqs: readonly (SaveRequest | null)[]) => { if (reqs.length === 0 || reqs.includes(null)) throw new Error('nothing to save'); return (reqs as SaveRequest[]).map((r) => write('mumPhone', r.tierId!, r.content)); };
  const rng = insecureSeededRng('dates');
  /** The week after a move, on a device that reads both audiences. */
  const erase = () => { for (const id of snap().model.deleted) erased.add(id); };
  return { mum, dad: s.fx.people.dad.pubkey, sam: s.fx.people.sam.pubkey, write, snap, erase, save, change: (recurrenceId: string, summary: string) => overrideCalendarRequest(snap(), mum, mum, EVENT, recurrenceId, { summary }, rng), move: () => moveCalendarRequests(snap(), mum, mum, EVENT, { ...values, audience: SECOND }, rng) };
}

it('a date changed for the first audience after the series moved is in the series\' list, and goes from it when the series says the same', () => {
  const w = world(); w.save([{ vaultOwner: w.mum, tierName: 'audience', tierId: FIRST, content: { type: 'cal.event', item: EVENT, op: 'create', set: eventSet(values) } }]); w.save([w.change('2026-10-20', 'Swimming, late')]);
  const behind = w.change('2026-10-21', 'Swimming, no lift'), late = editCalendarRequest(w.snap(), w.mum, w.mum, EVENT, { ...values, summary: 'Swimming club' });
  w.save(w.move()); const [change] = w.save([behind]), [edit] = w.save([late]);
  const s = w.snap(), shownDates = () => [...w.snap().model.items.values()].filter((m) => m.type === 'cal.override' && eventTier(w.snap(), w.mum, m.item, 'cal.override') === SECOND).map((m) => [String(m.result.state!.fields.recurrence_id), m.result.state!.fields.summary]).sort();
  expect(s.model.items.get(itemKey(w.mum, EVENT, 'cal.event'))!.result.state!.fields).toMatchObject({ summary: 'Swimming', audience: SECOND });
  expect(shownDates()).toEqual([['2026-10-20', 'Swimming, late']]);
  const list = () => leftOut(w.snap(), w.mum, EVENT, 'cal.event', w.mum).map((x) => ({ id: x.id, tier: x.tierId, on: x.recurrenceId, by: x.by, ...x.fields }));
  expect(list()).toEqual([{ id: edit, tier: FIRST, on: undefined, by: w.mum, summary: 'Swimming club' }, { id: change, tier: FIRST, on: '2026-10-21', by: w.mum, summary: 'Swimming, no lift' }]);
  // The next change of that date is a new item for the present audience; it takes nothing from the one left behind.
  w.save([w.change('2026-10-21', 'Swimming, with a lift')]);
  expect(shownDates()).toEqual([['2026-10-20', 'Swimming, late'], ['2026-10-21', 'Swimming, with a lift']]); expect(list()).toHaveLength(2);
  w.save([w.change('2026-10-21', 'Swimming, no lift')]); w.save([editCalendarRequest(w.snap(), w.mum, w.mum, EVENT, { ...values, audience: SECOND, summary: 'Swimming club' })]);
  expect(list()).toEqual([]);
});

it('every way the app writes an event writes for its present audience, and a second move takes nothing along or away', () => {
  const w = world(); w.save([{ vaultOwner: w.mum, tierName: 'audience', tierId: FIRST, content: { type: 'cal.event', item: EVENT, op: 'create', set: eventSet(values) } }]);
  const late = editCalendarRequest(w.snap(), w.mum, w.mum, EVENT, { ...values, location: 'Pool' }), behind = w.change('2026-10-21', 'Swimming, no lift');
  w.save(w.move()); const left = [...w.save([late]), ...w.save([behind])];
  const here = [editCalendarRequest(w.snap(), w.mum, w.mum, EVENT, { ...values, audience: SECOND, summary: 'Swim' }), w.change('2026-10-20', 'Late'), w.change('2026-10-21', 'On time')];
  expect(here.map((r) => r?.tierId)).toEqual([SECOND, SECOND, SECOND]); for (const r of here) w.save([r]);
  const back = moveCalendarRequests(w.snap(), w.mum, w.mum, EVENT, values, insecureSeededRng('back')); expect(new Set(back.map((r) => r.tierId))).toEqual(new Set([FIRST]));
  expect(back.flatMap((r) => (r.content.type === 'purge' ? (r.content.set!.ids as string[]) : [])).filter((id) => left.includes(id))).toEqual([]);
  expect(JSON.stringify(back)).not.toMatch(/Pool|no lift/);
});

it('of two changes to one date made at once, the one the calendar doesn\'t draw is in the list', () => {
  const w = world(); w.save([{ vaultOwner: w.mum, tierName: 'audience', tierId: FIRST, content: { type: 'cal.event', item: EVENT, op: 'create', set: eventSet(values) } }]);
  const one = w.change('2026-10-21', 'Swimming, late'), two = w.change('2026-10-21', 'Swimming, no lift'), [lost] = w.save([one]); w.save([two]);
  const list = () => leftOut(w.snap(), w.mum, EVENT, 'cal.event', w.mum).map((x) => ({ id: x.id, on: x.recurrenceId, ...x.fields }));
  expect(calendarSources(w.snap(), w.mum, { canReadAudience: () => true })[0]!.event.overrides?.map((o) => o.summary)).toEqual(['Swimming, no lift']);
  expect(list()).toEqual([{ id: lost, on: '2026-10-21', summary: 'Swimming, late' }]); w.save([w.change('2026-10-21', 'Swimming, late')]); expect(list()).toEqual([]);
});

describe('a version that lost to another device\'s move, when the event moves on', () => {
  const RIGHT = { start: { date: '2026-10-20' } } as Partial<CalendarValues>, to = (w: ReturnType<typeof world>, audience: string, change: Partial<CalendarValues>) => moveCalendarRequests(w.snap(), w.mum, w.mum, EVENT, { ...values, ...change, audience }, insecureSeededRng(`${audience} ${JSON.stringify(change)}`));
  const edit = (w: ReturnType<typeof world>, change: Partial<CalendarValues>) => [editCalendarRequest(w.snap(), w.mum, w.mum, EVENT, { ...values, ...change })];
  /** What a device set up later for the first audience alone, which finds only what no purge has named, draws. */
  const later = (w: ReturnType<typeof world>) => { const named = new Set(w.snap().model.deleted); return calendarSources(w.snap([FIRST], (e) => named.has(e.id)), w.mum, { canReadAudience: () => true }).map((x) => [x.event.start, x.event.location ?? '']); };
  const list = (w: ReturnType<typeof world>) => leftOut(w.snap(), w.mum, EVENT, 'cal.event', w.mum).map((p) => [p.tierId, p.given, p.fields.location]);
  /** Two devices move the event to the first audience at once. The laptop's move has `mine`, and the laptop then puts the date right; the phone's, with the right date, wins. */
  function crossed(mine: Partial<CalendarValues>) {
    const w = world(); w.save([{ vaultOwner: w.mum, tierName: 'audience', tierId: SECOND, content: { type: 'cal.event', item: EVENT, op: 'create', set: eventSet({ ...values, rrule: '', audience: SECOND }) } }]);
    const laptop = to(w, FIRST, { rrule: '', ...mine }), phone = to(w, FIRST, { rrule: '', ...RIGHT }); w.save(laptop); return { w, phone };
  }

  it('stays whole when it holds something of its own, so nobody of the old audience is given its date without the correction', () => {
    const { w, phone } = crossed({ location: 'Pool' }); w.save(edit(w, { rrule: '', location: 'Pool', ...RIGHT })); w.save(phone); expect(later(w)).toEqual([[RIGHT.start, '']]);
    w.save(to(w, SECOND, { rrule: '', ...RIGHT })); expect(eventTier(w.snap(), w.mum, EVENT)).toBe(SECOND); expect(later(w)).toEqual([[RIGHT.start, 'Pool']]);
    w.erase(); expect(list(w)).toEqual([[FIRST, true, 'Pool']]);
  });
  it('and so does a later one, which may have a correction of it; one with nothing of its own goes whole', () => {
    // The laptop writes its correction only after a third device's move has come in between, which says nothing that the event doesn't.
    const { w, phone } = crossed({ location: 'Pool' }), third = to(w, SECOND, { rrule: '', ...RIGHT }), put = edit(w, { rrule: '', location: 'Pool', ...RIGHT }); expect(third.length).toBeGreaterThan(0);
    const between = phone.filter((r) => r.content.op === 'create' && r.content.type === 'cal.event'); w.save(between); w.save(put); w.save(phone);
    w.save(to(w, SECOND, { rrule: '', ...RIGHT })); expect(later(w)).toEqual([[RIGHT.start, '']]); w.erase(); expect(list(w)).toEqual([[FIRST, true, 'Pool']]);
    const plain = crossed(RIGHT); plain.w.save(plain.phone); expect(later(plain.w)).toEqual([[RIGHT.start, '']]); plain.w.save(to(plain.w, SECOND, { rrule: '', ...RIGHT })); expect(later(plain.w)).toEqual([]);
  });
});

describe('somebody who doesn\'t read every audience an event had', () => {
  /** An event of the first audience whose place was put right moves to the second and, a week later, back. */
  function moved() {
    const w = world(), edit = (location: string) => editCalendarRequest(w.snap(), w.mum, w.mum, EVENT, { ...values, location }), to = (audience: string) => moveCalendarRequests(w.snap(), w.mum, w.mum, EVENT, { ...values, location: 'New place', audience }, insecureSeededRng(audience));
    w.save([{ vaultOwner: w.mum, tierName: 'audience', tierId: FIRST, content: { type: 'cal.event', item: EVENT, op: 'create', set: eventSet(values) } }]); w.save([edit('Old place')]); w.save([edit('New place')]); w.save(to(SECOND)); w.erase(); w.save(to(FIRST));
    expect(leftOut(w.snap(), w.mum, EVENT, 'cal.event', w.mum)).toEqual([]); expect(leftOut(w.snap(), w.mum, EVENT, 'cal.event', w.dad)).toEqual([]); return w;
  }
  // Each still holds the first facts: nothing it can read says that they were replaced.
  it('a child whose device was never given the second one has nothing in the list', () => {
    const w = moved(), s = w.snap([FIRST], (e) => e.tier === SECOND); expect(shownFacts(s, w.mum, EVENT, 'cal.event')).toHaveLength(1); expect(leftOut(s, w.mum, EVENT, 'cal.event', w.sam)).toEqual([]);
  });
  it('nor has a guardian whose device hasn\'t got the key to the second one yet', () => {
    const w = moved(), s = w.snap([FIRST], () => false); expect(shownFacts(s, w.mum, EVENT, 'cal.event')).toHaveLength(1); expect(leftOut(s, w.mum, EVENT, 'cal.event', w.dad)).toEqual([]);
  });
  it('a guardian who reads both has what the owner\'s list has', () => {
    const w = world(); w.save([{ vaultOwner: w.mum, tierName: 'audience', tierId: FIRST, content: { type: 'cal.event', item: EVENT, op: 'create', set: eventSet(values) } }]); const late = editCalendarRequest(w.snap(), w.mum, w.mum, EVENT, { ...values, location: 'Pool' }); w.save(w.move()); w.save([late]);
    const list = (viewer: string) => leftOut(w.snap(), w.mum, EVENT, 'cal.event', viewer).map((p) => p.fields); expect([list(w.mum), list(w.dad), list(w.sam)]).toEqual([[{ location: 'Pool' }], [{ location: 'Pool' }], []]);
  });
});

describe('a changed date of a copy that stayed behind when another device widened the copy', () => {
  const DATE = '2026-10-21', copy = (w: ReturnType<typeof world>, summary: string) => overrideChanges(w.snap(), w.mum, EVENT, eventTier(w.snap(), w.mum, EVENT)!, [{ recurrenceId: DATE, summary }]);
  /** A copy of a followed series, made for the first audience; one device of Mum's widens it while another brings a changed date into step. */
  function crossed() {
    const w = world(); w.save([{ vaultOwner: w.mum, tierName: 'audience', tierId: FIRST, content: { type: 'cal.event', item: EVENT, op: 'create', set: eventSet(values) } }]);
    const late = copy(w, 'Swimming, late').requests; w.save(w.move()); w.save(late); return w;
  }
  const drawn = (w: ReturnType<typeof world>) => calendarSources(w.snap(), w.mum, { canReadAudience: () => true })[0]!.event.overrides?.map((o) => [o.recurrenceId, o.summary]) ?? [];

  it('is brought into step by the next read', () => {
    const w = crossed(); expect(eventTier(w.snap(), w.mum, EVENT)).toBe(SECOND); expect(drawn(w)).toEqual([]);
    const next = copy(w, 'Swimming, late'); if (next.requests.length > 0) w.save(next.requests);
    expect(drawn(w)).toEqual([[DATE, 'Swimming, late']]);
  });
  it('and no request of that read is one the save refuses', () => {
    const w = crossed(), next = copy(w, 'Swimming, later still'); expect(next.requests).toHaveLength(1);
    const r = next.requests[0]!, [id] = w.save(next.requests), after = w.snap(), state = after.model.items.get(itemKey(w.mum, r.content.item, 'cal.override'))!.result.state!;
    // Accepted but not among the facts its item shows is what the save refuses as `not-present-tier`.
    expect({ accepted: after.model.acceptedFactIds.has(id!), shown: state.factIds.includes(id!) }).toEqual({ accepted: true, shown: true });
  });

  it('gets one new item for its date, the same on each device, which the next reads change or take away', () => {
    const w = crossed(), again = copy(w, 'Swimming, late'), item = again.requests[0]!.content.item; expect(again.requests.map((r) => [r.content.op, r.tierId])).toEqual([['create', SECOND]]);
    expect(copy(w, 'Swimming, late').requests[0]!.content.item).toBe(item); w.save(again.requests); expect(copy(w, 'Swimming, late').requests).toEqual([]);
    const next = copy(w, 'Swimming, later still').requests; expect(next.map((r) => [r.content.op, r.content.item])).toEqual([['edit', item]]); w.save(next); expect(drawn(w)).toEqual([[DATE, 'Swimming, later still']]);
    const gone = overrideChanges(w.snap(), w.mum, EVENT, SECOND, []).requests; expect(gone.map((r) => [r.content.op, r.content.item])).toEqual([['tombstone', item]]); w.save(gone); expect(drawn(w)).toEqual([]);
  });
});
