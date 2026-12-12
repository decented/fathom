import { describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId, withCreatedAt, withL } from '../../../test/fixtures/views';
import { shuffled } from '../../../test/shuffle';
import { buildLedger, buildModel, epochId, tierKey, type Snapshot, type VerifiedEvent } from '../core';
import { addDays, expandEvent, exportCalendar, exportCalendarFile } from '../core/calendar';
import { calendarEventDetail, calendarRange, calendarSources, calendarView, type CalendarAccess, type CalendarViewOptions } from './calendar';

const MUM_AUD = 'a1'.repeat(16);
const DAD_AUD = 'a2'.repeat(16);
const MUM_OTHER_AUD = 'a3'.repeat(16);
const DAY: CalendarViewOptions = { view: 'day', date: '2026-10-15', tz: 'UTC' };
const stamp = { dtstamp: '20261015T120000Z' };

/** Real sealed facts/ledger/fold, with explicitly provisioned test audience tiers. No test infers audience readership from a participant list. */
function setup() {
  const s = scenario(); s.standardFamily();
  s.fx.vaults.mum.tiers.audience = MUM_AUD;
  s.fx.vaults.dad.tiers.audience = DAD_AUD;
  const extra = (id: string) => id === MUM_AUD || id === MUM_OTHER_AUD ? s.fx.vaults.mum : id === DAD_AUD ? s.fx.vaults.dad : null;
  const records = s.fx.records.map((record) => ({ ...record, vaults: record.vaults.map((vault) => ({ ...vault, tiers: { ...vault.tiers, ...(vault.pubkey === s.fx.people.mum.pubkey ? { 'aud-calendar': MUM_AUD, 'aud-other': MUM_OTHER_AUD } : vault.pubkey === s.fx.people.dad.pubkey ? { 'aud-calendar': DAD_AUD } : {}) } })) }));
  const snapshot = (events: readonly VerifiedEvent[] = s.events): Snapshot => {
    const ledger = buildLedger({ ...s.input(events), records,
      keyFor: (tier, epoch) => { const row = extra(tier); return row ? epoch === epochId(1, row.root) ? tierKey(row.root, epoch, tier) : null : s.fx.keyFor(tier, epoch); },
      tierIndex: (tier) => { const row = extra(tier); return row ? { vaultOwner: row.owner, tierName: 'audience' as const } : s.fx.tierIndex(tier); },
    });
    return { records, ledger, model: buildModel(ledger), highWater: ledger.openedHighWater };
  };
  const event = (owner: 'mum' | 'dad', id = itemId(1), fields: Record<string, unknown> = {}) => s.fact(owner === 'mum' ? 'mumPhone' : 'dadPhone', owner, 'audience', { type: 'cal.event', item: id, op: 'create', set: { summary: `${owner} event`, start: { date: '2026-10-15' }, status: 'confirmed', audience: owner === 'mum' ? MUM_AUD : DAD_AUD, ...fields } });
  const override = (owner: 'mum' | 'dad', id: string, fields: Record<string, unknown>) => s.fact(owner === 'mum' ? 'mumPhone' : 'dadPhone', owner, 'audience', { type: 'cal.override', item: id, op: 'create', set: { event_id: itemId(1), recurrence_id: '2026-10-15', ...fields } });
  const access: CalendarAccess = { canReadAudience: ({ viewer, tierId }) => viewer === s.fx.people.mum.pubkey || viewer === s.fx.people.dad.pubkey || (viewer === s.fx.people.sam.pubkey && tierId === MUM_AUD), audienceMembers: ({ tierId }) => [s.fx.people.mum.pubkey, s.fx.people.dad.pubkey, ...(tierId === MUM_AUD ? [s.fx.people.sam.pubkey] : [])] };
  return { s, snapshot, event, override, access, mum: s.fx.people.mum.pubkey, dad: s.fx.people.dad.pubkey, sam: s.fx.people.sam.pubkey, ada: s.fx.people.ada.pubkey };
}

describe('calendar access and authenticated source identity', () => {
  it('fails closed without an audience policy, including for guardians, and never turns participants into readers', () => {
    const w = setup(); w.event('mum', itemId(1), { participants: [w.ada] });
    const snap = w.snapshot();
    expect(calendarSources(snap, w.mum)).toEqual([]);
    expect(calendarSources(snap, w.ada, w.access)).toEqual([]);
    expect(calendarView(snap, w.ada, DAY, w.access).exportView.events).toEqual([]);
    expect(calendarView(snap, w.sam, DAY, w.access).events[0]!.participants.map((p) => p.pubkey)).toEqual([w.ada]);
    const allowUnknown = vi.fn(() => true);
    expect(calendarSources(snap, 'ff'.repeat(32), { canReadAudience: allowUnknown })).toEqual([]);
    expect(allowUnknown).not.toHaveBeenCalled();
    expect(calendarEventDetail(snap, w.sam, w.mum, itemId(1), w.access)?.canEdit).toBe(false);
    expect(calendarEventDetail(snap, w.mum, w.mum, itemId(1), w.access)).toMatchObject({ tierId: MUM_AUD, creator: { pubkey: w.mum }, canEdit: true, audience: [w.mum, w.dad, w.sam] });
  });

  it('qualifies duplicate event IDs by actual vault and joins overrides only within that same vault', () => {
    const w = setup();
    w.event('mum', itemId(1), { rrule: 'FREQ=DAILY;COUNT=2' });
    w.event('dad', itemId(1), { rrule: 'FREQ=DAILY;COUNT=2' });
    w.override('mum', itemId(2), { summary: 'Mum changed' });
    w.override('dad', itemId(2), { summary: 'Dad changed' });
    const result = calendarView(w.snapshot(), w.mum, DAY, w.access);
    expect(result.events.map((e) => [e.owner, e.summary]).sort()).toEqual([[w.mum, 'Mum changed'], [w.dad, 'Dad changed']].sort());
    expect(new Set(result.events.map((e) => e.seriesId)).size).toBe(2);
    expect(result.exportView.events.map((e) => e.eventId).sort()).toEqual([`${w.mum}:${itemId(1)}`, `${w.dad}:${itemId(1)}`].sort());
    expect(calendarEventDetail(w.snapshot(), w.sam, w.dad, itemId(1), w.access)).toBeNull();
    const other = calendarEventDetail(w.snapshot(), w.mum, w.dad, itemId(1), w.access)!;
    expect(other.tierId).toBe(DAD_AUD);
    expect(other.overrideItems).toEqual([{ id: itemId(2), recurrenceId: '2026-10-15', tierId: DAD_AUD }]);
  });

  it('requires every effective contributor to be readable in the actual current tier and never reuses an old-tier override', () => {
    const w = setup();
    w.event('mum', itemId(1), { rrule: 'FREQ=DAILY;COUNT=2', description: 'Old private detail' });
    w.override('mum', itemId(2), { summary: 'Old-tier exception' });
    w.s.fx.vaults.mum.tiers.audience = MUM_OTHER_AUD;
    w.s.fact('mumPhone', 'mum', 'audience', { type: 'cal.event', item: itemId(1), op: 'edit', set: { summary: 'Cross-tier private edit' } });
    expect(calendarSources(w.snapshot(), w.sam, w.access)).toEqual([]);
    w.event('mum', itemId(1), { summary: 'New audience copy', audience: MUM_OTHER_AUD, rrule: 'FREQ=DAILY;COUNT=2' });
    const onlyNew: CalendarAccess = { canReadAudience: ({ tierId }) => tierId === MUM_OTHER_AUD };
    const source = calendarSources(w.snapshot(), w.sam, onlyNew)[0]!;
    expect(source.event.summary).toBe('New audience copy');
    expect(source.event.description).toBeUndefined();
    expect(source.overrideItems).toEqual([]);
    expect(calendarView(w.snapshot(), w.sam, DAY, onlyNew).events[0]!.summary).toBe('New audience copy');
  });

  it('rejects an ambiguous signed-record tier mapping even when an injected callback says yes', () => {
    const w = setup(); w.event('mum');
    const snap = w.snapshot();
    const record = { ...snap.ledger.record, vaults: snap.ledger.record.vaults.map((v) => v.pubkey === w.dad ? { ...v, tiers: { ...v.tiers, duplicate: MUM_AUD } } : v) };
    expect(calendarSources({ ...snap, ledger: { ...snap.ledger, record } }, w.mum, w.access)).toEqual([]);
  });

  it('passes each accepted contributor’s exact epoch to the audience capability check', () => {
    const w = setup();
    const first = w.event('mum');
    const changed = w.s.fact('mumPhone', 'mum', 'audience', { type: 'cal.event', item: itemId(1), op: 'edit', set: { summary: 'Changed' } });
    const snap = w.snapshot();
    const facts = new Map(snap.ledger.facts);
    const a = facts.get(first.id)!; const b = facts.get(changed.id)!;
    facts.set(first.id, { ...a, epochId: 'e1-aaaaaaaa' });
    facts.set(changed.id, { ...b, epochId: 'e2-bbbbbbbb' });
    const mixed = { ...snap, ledger: { ...snap.ledger, facts } };
    const reads = vi.fn(({ epochId: epoch }: { epochId?: string }) => epoch === 'e2-bbbbbbbb');
    expect(calendarSources(mixed, w.sam, { canReadAudience: reads })).toEqual([]);
    expect(reads.mock.calls[0]![0]).toMatchObject({ epochId: 'e1-aaaaaaaa' });
    const all = vi.fn((_query: { epochId?: string }) => true);
    expect(calendarSources(mixed, w.sam, { canReadAudience: all })).toHaveLength(1);
    expect(all.mock.calls.map((call) => call[0])).toEqual(expect.arrayContaining([expect.objectContaining({ epochId: 'e1-aaaaaaaa' }), expect.objectContaining({ epochId: 'e2-bbbbbbbb' })]));
  });
});

describe('calendar override resolution and stable order', () => {
  it('selects the greatest last accepted fact, ignores signed time, and is stable under input shuffles', () => {
    const w = setup(); w.event('mum', itemId(1), { rrule: 'FREQ=DAILY;COUNT=2' });
    w.override('mum', itemId(10), { summary: 'First override' });
    const second = w.override('mum', itemId(11), { summary: 'Second override' });
    const edited = w.s.fact('dadPhone', 'mum', 'audience', { type: 'cal.override', item: itemId(10), op: 'edit', set: { summary: 'Edited first wins' } });
    const snap = withCreatedAt(w.snapshot(), { [edited.id]: 1, [second.id]: 9_999_999_999 });
    expect(calendarView(snap, w.mum, DAY, w.access).events[0]!.summary).toBe('Edited first wins');
    expect(calendarSources(snap, w.mum, w.access)[0]!.lastChangedBy?.pubkey).toBe(w.dad);
    for (let n = 0; n < 6; n++) expect(calendarSources(w.snapshot(shuffled(w.s.events, `calendar-${n}`)), w.mum, w.access)[0]!.event.overrides).toEqual([{ recurrenceId: '2026-10-15', summary: 'Edited first wins' }]);
    const tied = withL(snap, { [edited.id]: '500', [second.id]: '500' });
    expect(calendarView(tied, w.mum, DAY, w.access).events[0]!.summary).toBe(edited.id > second.id ? 'Edited first wins' : 'Second override');
  });

  it('omits tombstoned facts and overrides without resurrecting their former values', () => {
    const w = setup(); w.event('mum', itemId(1), { rrule: 'FREQ=DAILY;COUNT=2' });
    w.override('mum', itemId(2), { status: 'cancelled' });
    expect(calendarView(w.snapshot(), w.mum, DAY, w.access).events).toEqual([]);
    w.s.fact('mumPhone', 'mum', 'audience', { type: 'cal.override', item: itemId(2), op: 'tombstone' });
    expect(calendarView(w.snapshot(), w.mum, DAY, w.access).events[0]!.summary).toBe('mum event');
    w.s.fact('dadPhone', 'mum', 'audience', { type: 'cal.event', item: itemId(1), op: 'tombstone' });
    const result = calendarView(w.snapshot(), w.mum, DAY, w.access);
    expect(result.events).toEqual([]); expect(result.exportView.events).toEqual([]);
  });
});

describe('calendar views, deadlines and markers', () => {
  it('makes full month/week grids with an explicit week start, and bounds agenda ranges and zones', () => {
    expect(calendarRange({ ...DAY, view: 'month' })).toEqual({ from: '2026-09-28', to: '2026-11-02' });
    expect(calendarRange({ ...DAY, view: 'month', weekStartsOn: 0 })).toEqual({ from: '2026-09-27', to: '2026-11-01' });
    expect(calendarRange({ ...DAY, view: 'week', weekStartsOn: 0 })).toEqual({ from: '2026-10-11', to: '2026-10-18' });
    expect(calendarRange({ ...DAY, view: 'day' })).toEqual({ from: '2026-10-15', to: '2026-10-16' });
    expect(calendarRange({ ...DAY, view: 'agenda' })).toEqual({ from: '2026-10-15', to: '2026-11-15' });
    expect(() => calendarRange({ ...DAY, view: 'agenda', range: { from: '2026-01-01', to: '2028-01-02' } })).toThrow(/two years/);
    expect(() => calendarRange({ ...DAY, date: '2026-02-30' })).toThrow();
    expect(() => calendarRange({ ...DAY, weekStartsOn: 8 })).toThrow();
    const w = setup();
    expect(() => calendarView(w.snapshot(), w.mum, { ...DAY, tz: 'Mars/Base' })).toThrow();
    const month = calendarView(w.snapshot(), w.mum, { ...DAY, view: 'month' });
    expect(month.days).toHaveLength(35);
    expect(month.days.filter((d) => d.inPeriod)).toHaveLength(31);
  });

  it('includes prior-start spanning events, converts zones before filtering, and respects exclusive midnight ends', () => {
    const w = setup();
    w.event('mum', itemId(1), { summary: 'Long all-day trip', start: { date: '2026-09-01' }, end: { date: '2026-10-16' } });
    w.event('mum', itemId(2), { summary: 'Night before', start: { date: '2026-10-14', time: '23:30', tz: 'UTC' }, end: { date: '2026-10-15', time: '00:00', tz: 'UTC' } });
    w.event('mum', itemId(3), { summary: 'New York night', start: { date: '2026-10-14', time: '23:30', tz: 'America/New_York' }, end: { date: '2026-10-15', time: '01:00', tz: 'America/New_York' } });
    const result = calendarView(w.snapshot(), w.mum, DAY, w.access);
    expect(result.events.map((e) => e.summary).sort()).toEqual(['Long all-day trip', 'New York night']);
    expect(result.events.find((e) => e.summary === 'New York night')!.start).toEqual({ date: '2026-10-15', time: '03:30', tz: 'UTC' });
    expect(result.days[0]!.rows).toHaveLength(2);
    const month = calendarView(w.snapshot(), w.mum, { ...DAY, view: 'month' }, w.access);
    const trip = month.events.find((e) => e.summary === 'Long all-day trip')!;
    expect(month.days.filter((d) => d.rows.includes(trip))).toHaveLength(19);
  });

  it('includes moved-in exceptions and omits moved-out or cancelled starts', () => {
    const w = setup(); w.event('mum', itemId(1), { start: { date: '2026-09-01' }, rrule: 'FREQ=DAILY;COUNT=60' });
    w.override('mum', itemId(2), { recurrence_id: '2026-09-03', start: { date: '2026-10-15' }, summary: 'Moved into today' });
    w.override('mum', itemId(3), { start: { date: '2026-11-01' } });
    const result = calendarView(w.snapshot(), w.mum, DAY, w.access);
    expect(result.events.map((e) => [e.summary, e.recurrenceId])).toEqual([['Moved into today', '2026-09-03']]);
  });

  it('enforces built-in tier access and the own/guardian-child marker boundary on a full guardian snapshot', () => {
    const w = setup();
    const project = (person: 'mum' | 'dad' | 'sam', tier: 'private' | 'family' | 'own', n: number, title: string) => w.s.fact(person === 'sam' ? 'samPhone' : person === 'mum' ? 'mumPhone' : 'dadPhone', person, tier, { type: 'project', item: itemId(n), op: 'create', set: { title, owner: w.s.fx.people[person].pubkey, deadline: { kind: 'hard', date: DAY.date }, status: 'active' } });
    project('mum', 'private', 10, 'Mum private deadline'); project('mum', 'family', 11, 'Shared deadline'); project('dad', 'private', 12, 'Dad private deadline'); project('sam', 'own', 13, 'Sam deadline');
    for (const [person, tier, device] of [['mum', 'private', 'mumPhone'], ['dad', 'family', 'dadPhone'], ['sam', 'own', 'samPhone'], ['ada', 'own', 'tabletAda']] as const) w.s.fact(device, person, tier, { type: 'entry', item: itemId(20), op: 'create', set: { date: DAY.date, mode: 'write', text: `${person} logged` } });
    w.s.fact('samPhone', 'sam', 'own', { type: 'entry', item: itemId(21), op: 'create', set: { date: DAY.date, mode: 'write', text: 'Second Sam entry' } });
    const snap = w.snapshot();
    const mum = calendarView(snap, w.mum, DAY);
    expect(mum.deadlines.map((r) => r.summary).sort()).toEqual(['Mum private deadline', 'Sam deadline', 'Shared deadline']);
    expect(mum.markers.map((r) => r.owner).sort()).toEqual([w.mum, w.sam, w.ada].sort());
    expect(mum.markers.find((r) => r.owner === w.sam)).toMatchObject({ colour: 'teal', count: 2, entryIds: [itemId(21), itemId(20)] });
    const sam = calendarView(snap, w.sam, DAY);
    expect(sam.deadlines.map((r) => r.summary).sort()).toEqual(['Sam deadline', 'Shared deadline']);
    expect(sam.markers.map((r) => r.owner)).toEqual([w.sam]);
    expect(calendarView(snap, 'ff'.repeat(32), DAY).rows).toEqual([]);
    expect(exportCalendar(mum.exportView, stamp)).not.toContain('logged');
    expect(exportCalendar(mum.exportView, stamp)).not.toContain('Dad private');
  });

  it('uses actual vault owners for person filters, retains completed deadlines, converts timed deadlines, and omits none/deleted', () => {
    const w = setup();
    w.s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(10), op: 'create', set: { title: 'Done project', owner: w.mum, deadline: { kind: 'soft', date: DAY.date }, status: 'done' } });
    w.s.fact('samPhone', 'sam', 'own', { type: 'todo', item: itemId(10), op: 'create', set: { title: 'Sam timed deadline', owner: w.sam, deadline: { kind: 'hard', date: '2026-10-14', time: '23:30', tz: 'America/New_York' } } });
    w.s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(11), op: 'create', set: { title: 'No deadline', owner: w.mum, deadline: { kind: 'none' } } });
    w.s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(12), op: 'create', set: { title: 'Deleted deadline', owner: w.mum, deadline: { kind: 'hard', date: DAY.date } } });
    w.s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(12), op: 'tombstone' });
    const result = calendarView(w.snapshot(), w.mum, DAY);
    expect(result.deadlines).toHaveLength(2);
    expect(result.deadlines.find((r) => r.owner === w.mum)).toMatchObject({ completed: true, hardness: 'soft' });
    expect(result.deadlines.find((r) => r.owner === w.sam)).toMatchObject({ date: DAY.date, time: '03:30', hardness: 'hard' });
    expect(result.exportView.deadlines.find((d) => d.kind === 'todo')!.date).toBe(DAY.date);
    expect(result.exportView.deadlines.map((d) => d.itemId).sort()).toEqual([`${w.mum}:${itemId(10)}`, `${w.sam}:${itemId(10)}`].sort());
    expect(calendarView(w.snapshot(), w.mum, { ...DAY, filters: { people: [w.sam] } }).deadlines.map((r) => r.summary)).toEqual(['Sam timed deadline']);
    expect(calendarView(w.snapshot(), w.mum, { ...DAY, filters: { types: [] } }).rows).toEqual([]);
  });

  it('reports a whole-series expansion issue instead of partial rows or a misleading default zone', () => {
    const w = setup(); w.event('mum', itemId(1), { start: { date: '2026-10-12' }, rrule: 'FREQ=WEEKLY;COUNT=3' });
    w.override('mum', itemId(2), { recurrence_id: '2026-10-13', summary: 'Not an occurrence' });
    w.event('mum', itemId(3), { summary: 'Unsupported zone', start: { date: DAY.date, time: '10:00', tz: 'Mars/Base' } });
    const result = calendarView(w.snapshot(), w.mum, DAY, w.access);
    expect(result.events).toEqual([]); expect(result.exportView.events).toEqual([]);
    expect(result.issues.map((i) => i.id).sort()).toEqual([itemId(1), itemId(3)]);
  });
});

describe('calendar participant filters and exact filtered ICS', () => {
  it('filters effective participants per occurrence and replaces hidden exceptions with safe cancellations in a visible master', () => {
    const w = setup(); w.event('mum', itemId(1), { summary: 'Visible master', participants: [w.sam], start: { date: '2026-10-14' }, rrule: 'FREQ=DAILY;COUNT=3' });
    w.override('mum', itemId(2), { summary: 'HIDDEN_OVERRIDE_TITLE', description: 'HIDDEN_DESCRIPTION', location: 'HIDDEN_LOCATION', participants: [w.ada], start: { date: '2026-10-16' } });
    const result = calendarView(w.snapshot(), w.mum, { ...DAY, view: 'agenda', range: { from: '2026-10-14', to: '2026-10-17' }, filters: { people: [w.sam], types: ['event'] } }, w.access);
    expect(result.events.map((r) => r.recurrenceId)).toEqual(['2026-10-14', '2026-10-16']);
    expect(result.exportView.events[0]!.overrides).toEqual([{ recurrenceId: DAY.date, status: 'cancelled' }]);
    const text = exportCalendar(result.exportView, stamp);
    expect(text).not.toContain('HIDDEN_'); expect(text).not.toContain(w.ada);
    expect(text).toContain('STATUS:CANCELLED');
    expect(expandEvent(result.exportView.events[0]!, { from: '2026-10-14', to: '2026-10-17' }).map((o) => o.recurrenceId)).toEqual(result.events.map((r) => r.recurrenceId));
  });

  it('materializes only visible exceptions when the master is filtered out, with stable qualified occurrence identities', () => {
    const w = setup(); w.event('mum', itemId(1), { summary: 'HIDDEN_MASTER', description: 'HIDDEN_MASTER_DESCRIPTION', participants: [w.ada], start: { date: '2026-10-14' }, rrule: 'FREQ=DAILY;COUNT=3' });
    // Explicitly clear inherited description so the visible occurrence carries only its own visible content.
    w.override('mum', itemId(2), { summary: 'Visible exception', description: '', participants: [w.sam] });
    const result = calendarView(w.snapshot(), w.mum, { ...DAY, filters: { people: [w.sam] } }, w.access);
    expect(result.events.map((r) => r.summary)).toEqual(['Visible exception']);
    const exported = result.exportView.events;
    expect(exported).toHaveLength(1);
    expect(exported[0]).toMatchObject({ eventId: `${w.mum}:${itemId(1)}@${DAY.date}`, summary: 'Visible exception', start: { date: DAY.date } });
    expect(exported[0]!.rrule).toBeUndefined(); expect(exported[0]!.overrides).toBeUndefined();
    const text = exportCalendar(result.exportView, stamp);
    expect(text).not.toContain('HIDDEN_'); expect(text).not.toContain(w.ada); expect(text).not.toContain('RRULE');
  });

  it('exports a selected timed exception honestly when its inherited end is the second DST fold', () => {
    const w = setup(); w.event('mum', itemId(1), { summary: 'Hidden master', participants: [w.ada], start: { date: '2026-10-24', time: '01:30', tz: 'Europe/London' }, rrule: 'FREQ=DAILY;COUNT=3' });
    w.override('mum', itemId(2), { recurrence_id: '2026-10-25', summary: 'Visible folded hour', participants: [w.sam] });
    const result = calendarView(w.snapshot(), w.mum, { ...DAY, date: '2026-10-25', filters: { people: [w.sam] } }, w.access);
    expect(result.events).toHaveLength(1);
    expect(result.exportView.events[0]!.end).toEqual({ date: '2026-10-25', time: '01:30', tz: 'UTC' });
    const text = exportCalendar(result.exportView, stamp);
    expect(text).toContain('SUMMARY:Visible folded hour'); expect(text).toContain('DTEND;TZID=UTC:20261025T013000');
  });

  it('keeps neutral events independent of person toggles and omits every event when its type is hidden', () => {
    const w = setup(); w.event('mum', itemId(1), { participants: [w.sam] }); w.event('dad', itemId(2), { summary: 'Neutral' });
    const result = calendarView(w.snapshot(), w.mum, { ...DAY, filters: { people: [] } }, w.access);
    expect(result.events.map((r) => r.summary)).toEqual(['Neutral']);
    expect(result.events[0]!.participants).toEqual([]);
    expect(calendarView(w.snapshot(), w.mum, { ...DAY, filters: { types: ['deadline'] } }, w.access).exportView.events).toEqual([]);
  });
});

describe('a long timed series (the calendar rows review)', () => {
  const london = (date: string) => ({ date, time: '10:00', tz: 'Europe/London' });

  it('a daily series of 600 shown in the month of its end: its last days are drawn and nothing is unavailable', () => {
    const w = setup(); w.event('mum', itemId(1), { summary: 'Swimming', start: london('2026-01-01'), rrule: 'FREQ=DAILY;COUNT=600' });
    const last = addDays('2026-01-01', 599);
    const result = calendarView(w.snapshot(), w.mum, { view: 'month', date: last, tz: 'Europe/London' }, w.access);
    expect([result.issues, result.cutShort]).toEqual([[], []]);
    expect(result.events.at(-1)!.recurrenceId).toBe(last);
    expect(result.events.filter((r) => r.date.slice(0, 7) === last.slice(0, 7))).toHaveLength(Number(last.slice(8)));
  });

  it('a series past the reach: the dates that can be told are drawn, it is named (not unavailable), and export leaves out only it', () => {
    const w = setup();
    w.event('mum', itemId(1), { summary: 'Swimming', start: london('2000-01-01'), rrule: 'FREQ=DAILY;COUNT=20000' });
    const end = addDays('2000-01-01', 19999), beyond = addDays(end, 2);
    w.override('mum', itemId(2), { recurrence_id: beyond, summary: 'Changed' });
    w.event('dad', itemId(3), { summary: 'Football', start: london(end) });
    const result = calendarView(w.snapshot(), w.mum, { view: 'month', date: end, tz: 'Europe/London' }, w.access);
    expect(result.issues).toEqual([]);
    expect(result.cutShort).toEqual([{ owner: w.mum, id: itemId(1), summary: 'Swimming' }]);
    const swims = result.events.filter((r) => r.summary === 'Swimming').map((r) => r.recurrenceId);
    expect(swims.at(-1)).toBe(end);
    expect(swims.filter((d) => d.slice(0, 7) === end.slice(0, 7))).toHaveLength(Number(end.slice(8))); // every day of the month up to its end
    expect(result.events.some((r) => r.summary === 'Football')).toBe(true);
    const file = exportCalendarFile(result.exportView, stamp);
    expect(file.skipped).toEqual([{ eventId: `${w.mum}:${itemId(1)}`, summary: 'Swimming' }]);
    expect(file.ics).toContain('SUMMARY:Football');
    expect(file.ics).not.toContain('SUMMARY:Swimming');
  });
});
