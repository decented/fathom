import { describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId, withCreatedAt, withL } from '../../../test/fixtures/views';
import { shuffled } from '../../../test/shuffle';
import { buildLedger, buildModel, epochId, tierKey, type Snapshot, type VerifiedEvent } from '../core';
import { addDays, exportCalendar, exportCalendarFile } from '../core/calendar';
import { calendarEventDetail, calendarSources, calendarView, namedCalendars, type CalendarAccess, type CalendarViewOptions } from './calendar';
import { reminderPlan, DEFAULT_REMINDER_PREFERENCES } from '../app/reminders';
import { exportOmissions, withoutHidden } from '../app/calendar-layers';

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


const CAL = itemId(40);
const OTHER_CAL = itemId(41);

describe('named calendars in the calendar view (spec 09 §14)', () => {
  const calendar = (w: ReturnType<typeof setup>, owner: 'mum' | 'dad', id = CAL, name = 'Swimming', audience = owner === 'mum' ? MUM_AUD : DAD_AUD) =>
    w.s.fact(owner === 'mum' ? 'mumPhone' : 'dadPhone', owner, 'audience', { type: 'cal.calendar', item: id, op: 'create', set: { name, audience } });

  it('hides the title in a long-series warning with the event’s calendar layer', () => {
    const w = setup();
    calendar(w, 'mum');
    const last = addDays('2000-01-01', 19999);
    w.event('mum', itemId(1), { calendar: CAL, summary: 'Private lesson', start: { date: '2000-01-01', time: '10:00', tz: 'Europe/London' }, rrule: 'FREQ=DAILY;COUNT=20000' });
    w.override('mum', itemId(2), { recurrence_id: addDays(last, 2), summary: 'Changed' });
    const view = calendarView(w.snapshot(), w.mum, { view: 'month', date: last, tz: 'Europe/London' }, w.access);
    expect(view.cutShort.map((s) => s.summary)).toEqual(['Private lesson']);
    expect(withoutHidden(view.events, new Set([CAL]))).toEqual([]);
    expect(withoutHidden(view.cutShort, new Set([CAL]))).toEqual([]);
    expect(withoutHidden(view.cutShort, new Set([OTHER_CAL]))).toHaveLength(1);
  });

  it('reports a skipped copy with no drawn dates without revealing its hidden title', () => {
    const w = setup();
    calendar(w, 'mum');
    w.event('mum', itemId(1), {
      calendar: CAL, summary: 'Private lesson', source: itemId(8),
      start: { date: '2026-01-01', time: '01:30', tz: 'Europe/London' }, rrule: 'FREQ=DAILY;COUNT=401',
    });
    const view = calendarView(w.snapshot(), w.mum, { view: 'day', date: '2027-02-06', tz: 'Europe/London' },
      { ...w.access, copyWalkAllowance: () => ({ remaining: 0 }) });
    expect(view.events).toHaveLength(0);
    const { skipped, ics } = exportCalendarFile(view.exportView, stamp);
    expect(skipped).toEqual([{ eventId: `${w.mum}:${itemId(1)}`, summary: 'Private lesson' }]);
    expect(ics).not.toContain('Private lesson');
    expect(exportOmissions(view, skipped, new Set())).toEqual({ titles: ['Private lesson'], unnamed: false });
    expect(exportOmissions(view, skipped, new Set([CAL]))).toEqual({ titles: [], unnamed: true });
    expect(exportOmissions(view, [], new Set([CAL]))).toEqual({ titles: [], unnamed: false });
  });

  it('checks the owner, layer and current master title again for each omission after saving', () => {
    const w = setup();
    calendar(w, 'mum');
    w.event('mum', itemId(1), { calendar: CAL, summary: 'Lesson' });
    w.event('dad', itemId(1), { summary: 'Lesson' });
    const view = calendarView(w.snapshot(), w.mum, DAY, w.access);
    const skipped = view.exportView.events.map(({ eventId, summary }) => ({ eventId, summary }));
    expect(exportOmissions(view, skipped, new Set([CAL]))).toEqual({ titles: ['Lesson'], unnamed: true });
    expect(exportOmissions(view, skipped, new Set())).toEqual({ titles: ['Lesson', 'Lesson'], unnamed: false });
    const stale = [{ eventId: skipped[0]!.eventId, summary: 'Previous title' }];
    expect(exportOmissions(view, stale, new Set())).toEqual({ titles: [], unnamed: true });
    expect(exportOmissions({ ...view, exportView: { events: [], deadlines: [] } }, skipped, new Set())).toEqual({ titles: [], unnamed: true });
  });

  it('labels a row with the calendar it is in, and the row and the detail agree', () => {
    const w = setup(); calendar(w, 'mum'); w.event('mum', itemId(1), { calendar: CAL }); w.event('mum', itemId(2), { summary: 'Family one' });
    const view = calendarView(w.snapshot(), w.mum, DAY, w.access);
    expect(view.events.map((r) => [r.summary, r.calendar?.name ?? null]).sort()).toEqual([['Family one', null], ['mum event', 'Swimming']]);
    expect(calendarEventDetail(w.snapshot(), w.mum, w.mum, itemId(1), w.access)?.calendar).toMatchObject({ id: CAL, name: 'Swimming', audience: MUM_AUD, shared: false, canEdit: true });
    expect(namedCalendars(w.snapshot(), w.mum, w.access).map((c) => c.name)).toEqual(['Swimming']);
  });

  it('shows an event as Family when its calendar is absent, unknown, tombstoned, in another vault or cannot be read', () => {
    const w = setup(); calendar(w, 'mum'); calendar(w, 'dad', OTHER_CAL, 'Dad club');
    w.event('mum', itemId(1), { calendar: itemId(99) }); // unknown
    w.event('mum', itemId(2), { calendar: OTHER_CAL }); // a calendar of another vault
    w.event('dad', itemId(3), { calendar: CAL }); // and the other way round
    w.s.fact('mumPhone', 'mum', 'audience', { type: 'cal.calendar', item: itemId(42), op: 'create', set: { name: 'Gone', audience: MUM_AUD } });
    w.event('mum', itemId(4), { calendar: itemId(42) });
    w.s.fact('mumPhone', 'mum', 'audience', { type: 'cal.calendar', item: itemId(42), op: 'tombstone' });
    const snap = w.snapshot();
    for (const row of calendarView(snap, w.mum, DAY, w.access).events) expect(row.calendar, row.summary).toBeNull();
    expect(calendarView(snap, w.mum, DAY, w.access).events).toHaveLength(4);
    expect(namedCalendars(snap, w.mum, w.access).map((c) => c.name)).toEqual(['Dad club', 'Swimming']);
  });

  it('a device that cannot read the calendar still shows the events it can read, as Family', () => {
    const w = setup();
    w.s.fx.vaults.mum.tiers.audience = MUM_OTHER_AUD; // a guardians-only calendar, as a child is not in its audience
    calendar(w, 'mum', CAL, 'Mediation', MUM_OTHER_AUD);
    w.s.fx.vaults.mum.tiers.audience = MUM_AUD;
    w.event('mum', itemId(1), { calendar: CAL });
    const snap = w.snapshot();
    expect(calendarView(snap, w.mum, DAY, w.access).events[0]!.calendar?.name).toBe('Mediation');
    const asSam = calendarView(snap, w.sam, DAY, w.access);
    expect(asSam.events.map((r) => [r.summary, r.calendar])).toEqual([['mum event', null]]);
    expect(namedCalendars(snap, w.sam, w.access)).toEqual([]);
  });

  it('refuses a calendar whose sealed tier differs from its own audience field', () => {
    const w = setup(); calendar(w, 'mum', CAL, 'Odd', MUM_OTHER_AUD); w.event('mum', itemId(1), { calendar: CAL });
    expect(namedCalendars(w.snapshot(), w.mum, w.access)).toEqual([]);
    expect(calendarView(w.snapshot(), w.mum, DAY, w.access).events[0]!.calendar).toBeNull();
  });

  it('reads `shared` as a flag, true only when it is true', () => {
    const w = setup(); calendar(w, 'mum');
    expect(namedCalendars(w.snapshot(), w.mum, w.access)[0]!.shared).toBe(false);
    w.s.fact('mumPhone', 'mum', 'audience', { type: 'cal.calendar', item: CAL, op: 'edit', set: { shared: true } });
    expect(namedCalendars(w.snapshot(), w.mum, w.access)[0]!.shared).toBe(true);
  });

  it('hiding a layer is a view only: the rows alone change, never the export, the reminders or the sources', () => {
    const w = setup(); calendar(w, 'mum'); w.event('mum', itemId(1), { calendar: CAL, start: { date: '2026-10-15', time: '10:00', tz: 'UTC' }, reminders: [60] }); w.event('mum', itemId(2), { summary: 'Family one' });
    const snap = w.snapshot();
    const view = calendarView(snap, w.mum, DAY, w.access);
    const hidden = new Set([CAL]);
    expect(withoutHidden(view.rows, hidden).map((r) => r.kind === 'event' ? r.summary : '')).toEqual(['Family one']);
    expect(withoutHidden(view.rows, new Set()).length).toBe(view.rows.length);
    // The rows are all the filter touches: the same view still carries both events for export, and a second read gives the same export and reminders.
    expect(view.events).toHaveLength(2);
    expect(exportCalendar(view.exportView, stamp)).toContain('mum event');
    expect(calendarSources(snap, w.mum, w.access).map((s) => s.event.summary).sort()).toEqual(['Family one', 'mum event']);
    const clock = { nowSec: Date.UTC(2026, 9, 15, 8) / 1000, tz: 'UTC' };
    const plan = reminderPlan(snap, w.mum, clock, { ...DEFAULT_REMINDER_PREFERENCES, enabled: true }, w.access, { idKey: new Uint8Array(32).fill(7) });
    expect(plan.items.map((i) => i.summary)).toContain('mum event');
    // Rows with no calendar, deadlines and markers are never hidden.
    expect(withoutHidden([{ kind: 'deadline' }, { kind: 'log', calendar: null }], hidden)).toHaveLength(2);
  });
});
