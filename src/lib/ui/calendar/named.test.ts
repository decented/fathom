import { describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';
import { itemKey, type FactType, type LedgerFact, type Snapshot } from '../../core';
import { foldItem } from '../../core/facts/fold';
import { insecureSeededRng } from '../../core/ports';
import { createCalendarRequest, editCalendarRequest, eventSet, moveCalendarRequests, type CalendarValues } from './requests';
import { blankCalendarForm, calendarForm, formValues, readCalendarForm } from './form';
import { CALENDARS_MAX, calendarCount, calendarOptions, chooseCalendar, changeCalendarAudience, createNamedCalendar, deleteNamedCalendar, eventsInCalendar, renameNamedCalendar } from './named';

// Audiences are ready when the test says so: the real rule reads the vault config, which these request tests do not build.
const ready = vi.hoisted(() => ({ audiences: [] as { tierId: string; members: string[]; children: string[] }[] }));
vi.mock('../../app/calendar-audience', async (original) => ({ ...(await original<typeof import('../../app/calendar-audience')>()), readyCalendarAudiences: () => ready.audiences }));

const CAL = itemId(400);
const FIRST = 'a1'.repeat(16), SECOND = 'a2'.repeat(16), EVENT = itemId(300), OVERRIDE = itemId(301);
const values: CalendarValues = { summary: 'A visit', description: '', location: '', start: { date: '2026-10-19' }, rrule: 'FREQ=DAILY;COUNT=3', participants: [], reminders: [], status: 'confirmed', audience: FIRST };

/** These tests exercise request construction over already accepted fields; consensus is tested by signed calendar model fixtures. */
function setup() {
  const s = scenario(); s.standardFamily();
  const base = snapshotOf(s), owner = s.fx.people.mum.pubkey, dad = s.fx.people.dad.pubkey, child = s.fx.people.sam.pubkey;
  const record = { ...base.ledger.record, vaults: base.ledger.record.vaults.map((v) => v.pubkey === owner ? { ...v, tiers: { ...v.tiers, [`a:${FIRST}`]: FIRST, [`a:${SECOND}`]: SECOND } } : v) };
  let snap: Snapshot = { ...base, records: [record], ledger: { ...base.ledger, record } };
  let sequence = 100;
  function add(type: FactType, id: string, fields: Record<string, unknown>, tierId = FIRST, op:'create'|'edit'|'tombstone' = 'create') {
    const fact: LedgerFact = { id: (++sequence).toString(16).padStart(64, '0'), author: s.fx.devices.mumPhone.pubkey, vaultOwner: owner, tierName: 'audience', tierId, epochId: '1:00000000', counter: sequence, l: String(sequence), createdAt: 1, batchN: null, content: { v: 1, l: String(sequence), type, item: id, op, set: fields } };
    const result = foldItem([...snap.ledger.facts.values()].filter((f) => f.vaultOwner === owner && f.content.type === type && f.content.item === id).concat(fact), () => ({ ok: true }));
    snap = { ...snap, ledger: { ...snap.ledger, facts: new Map([...snap.ledger.facts, [fact.id, fact]]) }, model: { ...snap.model, items: new Map([...snap.model.items, [itemKey(owner, id, type), { key: itemKey(owner, id, type), vaultOwner: owner, item: id, type, result }]]) } };
    return fact;
  }
  return { snap: () => snap, owner, dad, child, add };
}


describe('named calendar write requests (spec 09 §14)', () => {
  const name = (n: string) => ({ name: n, audience: FIRST });
  it('creates a calendar sealed under its own audience, trimmed, for a guardian who may create events', () => {
    const h = setup();
    const made = createNamedCalendar(h.snap(), h.owner, CAL, { name: '  Swimming ', audience: FIRST });
    expect(made).toMatchObject({ ok: true, write: { requests: [{ vaultOwner: h.owner, tierName: 'audience', tierId: FIRST, content: { type: 'cal.calendar', item: CAL, op: 'create', set: { name: 'Swimming', audience: FIRST } } }] } });
  });
  it('refuses a stranger, a child, a guardian who may not create events, a bad name, a bad audience and a repeated id', () => {
    const h = setup();
    expect(createNamedCalendar(h.snap(), h.child, CAL, name('Swimming'))).toEqual({ ok: false, reason: 'not-allowed' });
    expect(createNamedCalendar(h.snap(), h.dad, CAL, name('Swimming'))).toEqual({ ok: false, reason: 'not-allowed' }); // not managing, no audience of their own (09 §11)
    expect(createNamedCalendar(h.snap(), 'ff'.repeat(32), CAL, name('Swimming'))).toEqual({ ok: false, reason: 'not-allowed' });
    expect(createNamedCalendar(h.snap(), h.owner, CAL, name('   '))).toEqual({ ok: false, reason: 'invalid' });
    expect(createNamedCalendar(h.snap(), h.owner, CAL, name('x'.repeat(61)))).toEqual({ ok: false, reason: 'invalid' });
    expect(createNamedCalendar(h.snap(), h.owner, 'nope', name('Swimming'))).toEqual({ ok: false, reason: 'invalid' });
    expect(createNamedCalendar(h.snap(), h.owner, CAL, { name: 'Swimming', audience: 'c3'.repeat(16) })).toEqual({ ok: false, reason: 'audience' });
    expect(createNamedCalendar(h.snap(), h.owner, CAL, { name: 'x'.repeat(60), audience: SECOND })).toMatchObject({ ok: true });
    h.add('cal.calendar', CAL, name('Swimming'));
    expect(createNamedCalendar(h.snap(), h.owner, CAL, name('Again'))).toEqual({ ok: false, reason: 'invalid' });
  });
  it(`allows at most ${CALENDARS_MAX} calendars in one vault, tombstoned ones not counting`, () => {
    const h = setup();
    for (let n = 0; n < CALENDARS_MAX; n++) h.add('cal.calendar', itemId(500 + n), name(`Calendar ${n}`));
    expect(calendarCount(h.snap(), h.owner)).toBe(CALENDARS_MAX);
    expect(createNamedCalendar(h.snap(), h.owner, CAL, name('One more'))).toEqual({ ok: false, reason: 'limit' });
    h.add('cal.calendar', itemId(500), {}, FIRST, 'tombstone');
    expect(calendarCount(h.snap(), h.owner)).toBe(CALENDARS_MAX - 1);
    expect(createNamedCalendar(h.snap(), h.owner, CAL, name('One more'))).toMatchObject({ ok: true });
  });
  it('renames in the calendar\'s own tier, by either guardian, and refuses a child, an empty name and no change', () => {
    const h = setup(); h.add('cal.calendar', CAL, name('Swimming'));
    for (const who of [h.owner, h.dad]) expect(renameNamedCalendar(h.snap(), who, h.owner, CAL, ' Swim club ')).toMatchObject({ ok: true, write: { requests: [{ vaultOwner: h.owner, tierId: FIRST, content: { type: 'cal.calendar', op: 'edit', set: { name: 'Swim club' } } }] } });
    expect(renameNamedCalendar(h.snap(), h.child, h.owner, CAL, 'Swim club')).toEqual({ ok: false, reason: 'not-allowed' });
    expect(renameNamedCalendar(h.snap(), h.owner, h.owner, CAL, '')).toEqual({ ok: false, reason: 'invalid' });
    expect(renameNamedCalendar(h.snap(), h.owner, h.owner, CAL, 'Swimming')).toEqual({ ok: false, reason: 'unchanged' });
    expect(renameNamedCalendar(h.snap(), h.owner, h.owner, itemId(999), 'x')).toEqual({ ok: false, reason: 'unavailable' });
  });
  it('deletes only an empty calendar that is not shared, and guards the deletion against an event saved meanwhile', () => {
    const h = setup(); h.add('cal.calendar', CAL, name('Swimming'));
    const gone = deleteNamedCalendar(h.snap(), h.owner, h.owner, CAL);
    expect(gone).toMatchObject({ ok: true, write: { requests: [{ tierId: FIRST, content: { type: 'cal.calendar', op: 'tombstone', item: CAL } }], guards: { expectedRelatedItems: [{ type: 'cal.event', field: 'calendar', value: CAL, items: [] }] } } });
    h.add('cal.event', EVENT, { ...eventSet(values), calendar: CAL });
    expect(eventsInCalendar(h.snap(), h.owner, CAL)).toBe(1);
    expect(deleteNamedCalendar(h.snap(), h.owner, h.owner, CAL)).toEqual({ ok: false, reason: 'in-use' });
    expect(deleteNamedCalendar(h.snap(), h.dad, h.owner, CAL)).toEqual({ ok: false, reason: 'in-use' });
    h.add('cal.event', EVENT, {}, FIRST, 'tombstone');
    expect(eventsInCalendar(h.snap(), h.owner, CAL)).toBe(0);
    expect(deleteNamedCalendar(h.snap(), h.owner, h.owner, CAL)).toMatchObject({ ok: true });
    expect(deleteNamedCalendar(h.snap(), h.child, h.owner, CAL)).toEqual({ ok: false, reason: 'not-allowed' });
    h.add('cal.calendar', CAL, { shared: true }, FIRST, 'edit');
    expect(deleteNamedCalendar(h.snap(), h.owner, h.owner, CAL)).toEqual({ ok: false, reason: 'shared' });
  });
  it('counts an event that names the calendar even when this device cannot read it (the count is of the vault, not of a view)', () => {
    const h = setup(); h.add('cal.calendar', CAL, name('Swimming')); h.add('cal.event', EVENT, { ...eventSet(values), calendar: CAL }, SECOND);
    expect(eventsInCalendar(h.snap(), h.owner, CAL)).toBe(1);
  });
  it('changes the default audience by a reissue into the new tier, only to a wider one, and not while shared', () => {
    const h = setup(); h.add('cal.calendar', CAL, name('Swimming'));
    ready.audiences = [{ tierId: FIRST, members: [h.owner, h.dad], children: [] }, { tierId: SECOND, members: [h.owner, h.dad, h.child], children: [h.child] }];
    const widened = changeCalendarAudience(h.snap(), h.owner, CAL, SECOND, insecureSeededRng('widen'));
    expect(widened).toMatchObject({ ok: true });
    if (widened.ok) {
      expect(widened.write.requests.map((r) => [r.content.type, r.content.op, r.tierId])).toEqual([['cal.calendar', 'create', SECOND], ['purge', 'create', SECOND]]);
      expect(widened.write.requests[0]!.content.set).toEqual({ name: 'Swimming', audience: SECOND });
    }
    expect(changeCalendarAudience(h.snap(), h.dad, CAL, SECOND, insecureSeededRng('x'))).toEqual({ ok: false, reason: 'unavailable' }); // only the owner reissues
    expect(changeCalendarAudience(h.snap(), h.owner, CAL, FIRST, insecureSeededRng('x'))).toEqual({ ok: false, reason: 'unchanged' });
    h.add('cal.calendar', CAL, { audience: SECOND }, SECOND, 'create');
    expect(changeCalendarAudience(h.snap(), h.owner, CAL, FIRST, insecureSeededRng('x'))).toEqual({ ok: false, reason: 'audience' }); // narrowing
    ready.audiences = [];
  });
});

describe('the calendar field on event requests', () => {
  it('puts a new event in a calendar of its own vault, and only of its own vault', () => {
    const h = setup(); h.add('cal.calendar', CAL, { name: 'Swimming', audience: FIRST });
    expect(createCalendarRequest(h.snap(), h.owner, EVENT, { ...values, calendar: CAL })?.content.set).toMatchObject({ calendar: CAL });
    expect(createCalendarRequest(h.snap(), h.owner, EVENT, { ...values, calendar: '' })?.content.set).not.toHaveProperty('calendar');
    expect(createCalendarRequest(h.snap(), h.owner, EVENT, values)?.content.set).not.toHaveProperty('calendar');
    expect(createCalendarRequest(h.snap(), h.owner, EVENT, { ...values, calendar: itemId(777) })).toBeNull(); // unknown, or another vault's
    expect(createCalendarRequest(h.snap(), h.owner, EVENT, { ...values, calendar: 'Swimming' })).toBeNull();
  });
  it('moves an event between calendars as an edit of the field, and back to Family with null', () => {
    const h = setup(); h.add('cal.calendar', CAL, { name: 'Swimming', audience: FIRST }); h.add('cal.event', EVENT, eventSet(values));
    expect(editCalendarRequest(h.snap(), h.owner, h.owner, EVENT, { ...values, calendar: CAL })?.content.set).toEqual({ calendar: CAL });
    h.add('cal.event', EVENT, { calendar: CAL }, FIRST, 'edit');
    expect(editCalendarRequest(h.snap(), h.owner, h.owner, EVENT, { ...values, calendar: '' })?.content.set).toEqual({ calendar: null });
    expect(editCalendarRequest(h.snap(), h.dad, h.owner, EVENT, { ...values, calendar: itemId(777) })).toBeNull();
  });
  it('leaves a calendar this device cannot see alone when the values say nothing about it', () => {
    const h = setup(); h.add('cal.event', EVENT, { ...eventSet(values), calendar: itemId(778) });
    expect(editCalendarRequest(h.snap(), h.owner, h.owner, EVENT, { ...values, description: 'More' })?.content.set).toEqual({ description: 'More' });
    expect(editCalendarRequest(h.snap(), h.owner, h.owner, EVENT, values)).toBeNull();
  });
  it('keeps the calendar when an event is reissued into another audience, and clears it only when told to', () => {
    const h = setup(); h.add('cal.calendar', CAL, { name: 'Swimming', audience: FIRST }); h.add('cal.event', EVENT, { ...eventSet(values), calendar: CAL });
    const kept = moveCalendarRequests(h.snap(), h.owner, h.owner, EVENT, { ...values, audience: SECOND }, insecureSeededRng('keep'));
    expect(kept[0]!.content.set).toMatchObject({ calendar: CAL, audience: SECOND });
    const cleared = moveCalendarRequests(h.snap(), h.owner, h.owner, EVENT, { ...values, audience: SECOND, calendar: '' }, insecureSeededRng('clear'));
    expect(cleared[0]!.content.set).not.toHaveProperty('calendar');
  });
});

describe('the editor\'s Calendar select (spec 09 §14)', () => {
  const swim = { id: CAL, owner: 'mum', audience: SECOND }, dadClub = { id: itemId(401), owner: 'dad', audience: FIRST };
  it('starts a new event in Family, never in a last-used calendar', () => {
    expect(blankCalendarForm('2026-10-19', 'UTC').calendar).toBe('');
    expect(calendarForm({ eventId: 'x', summary: 'A', start: { date: '2026-10-19' } }, [], 'UTC').calendar).toBe('');
  });
  it('lists the event owner\'s calendars: another guardian\'s event offers its owner\'s, not the editor\'s own', () => {
    expect(calendarOptions([swim, dadClub], 'mum')).toEqual([swim]);
    expect(calendarOptions([swim, dadClub], 'dad')).toEqual([dadClub]);
    expect(calendarOptions([swim, dadClub], 'ada')).toEqual([]);
  });
  it('sets the audience to the calendar\'s default on choose, for a new event', () => {
    const h = setup(); ready.audiences = [{ tierId: SECOND, members: [h.owner, h.dad, h.child], children: [h.child] }];
    const input = { viewer: h.owner, owner: h.owner, calendar: swim, editing: false, audienceEditable: true, originalChildren: null, children: [] as string[] };
    expect(chooseCalendar(h.snap(), input)).toEqual({ children: [h.child], error: null });
    expect(chooseCalendar(h.snap(), { ...input, calendar: undefined, children: [h.child] })).toEqual({ children: [h.child], error: null }); // Family changes nothing
    ready.audiences = [];
  });
  it('widens a saved event\'s audience to the default, but never takes a reader away', () => {
    const h = setup(); ready.audiences = [{ tierId: SECOND, members: [h.owner, h.dad, h.child], children: [h.child] }];
    const input = { viewer: h.owner, owner: h.owner, calendar: swim, editing: true, audienceEditable: true, originalChildren: [] as readonly string[] | null, children: [] as string[] };
    expect(chooseCalendar(h.snap(), input).children).toEqual([h.child]);
    expect(chooseCalendar(h.snap(), { ...input, originalChildren: [h.dad], children: [h.dad] }).children).toEqual([h.dad]); // would drop dad: the field alone moves
    ready.audiences = [];
  });
  it('leaves the audience of another guardian\'s event, or an occurrence, as it is', () => {
    const h = setup(); ready.audiences = [{ tierId: SECOND, members: [h.owner, h.dad, h.child], children: [h.child] }];
    expect(chooseCalendar(h.snap(), { viewer: h.dad, owner: h.owner, calendar: swim, editing: true, audienceEditable: false, originalChildren: null, children: [] })).toEqual({ children: [], error: null });
    ready.audiences = [];
  });
  it('says the existing askManager words when the default audience is not ready and the guardian is not the managing one', () => {
    const h = setup(); ready.audiences = [];
    const input = { calendar: swim, editing: false, audienceEditable: true, originalChildren: null, children: [] as string[] };
    expect(chooseCalendar(h.snap(), { ...input, viewer: h.dad, owner: h.dad })).toEqual({ children: [], error: 'calendar.audience.askManager' });
    expect(chooseCalendar(h.snap(), { ...input, viewer: h.owner, owner: h.owner })).toEqual({ children: [], error: null }); // the managing guardian can register it on save
  });
  it('carries the calendar through the form and its drafts; an older draft has none', () => {
    const form = { ...blankCalendarForm('2026-10-19', 'UTC'), calendar: CAL };
    expect(readCalendarForm(JSON.parse(JSON.stringify(form)))?.calendar).toBe(CAL);
    const { calendar: _dropped, ...older } = form;
    expect(readCalendarForm(older)?.calendar).toBe('');
    expect(readCalendarForm({ ...form, calendar: 'nope' })).toBeNull();
    expect(formValues(form, FIRST).calendar).toBe(CAL);
    expect(formValues({ ...form, calendar: '' }, FIRST).calendar).toBe('');
    expect(formValues(form, FIRST, true).calendar).toBeUndefined();
  });
});
