import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';
import { itemKey, type FactType, type LedgerFact, type Snapshot } from '../../core';
import { validateFactFields } from '../../core/facts/fields';
import { foldItem } from '../../core/facts/fold';
import { insecureSeededRng } from '../../core/ports';
import { createCalendarRequest, editCalendarRequest, eventSet, moveCalendarRequests, overrideCalendarRequest, splitSource, validCalendarValues, type CalendarValues } from './requests';

const FIRST = 'a1'.repeat(16), SECOND = 'a2'.repeat(16), EVENT = itemId(300), OVERRIDE = itemId(301);
const values: CalendarValues = { summary: 'A visit', description: '', location: '', start: { date: '2026-10-19' }, rrule: 'FREQ=DAILY;COUNT=3', participants: [], reminders: [], status: 'confirmed', audience: FIRST };

/** These tests exercise request construction over already accepted fields; consensus is tested by signed calendar model fixtures. */
function setup() {
  const s = scenario(); s.standardFamily();
  const base = snapshotOf(s), owner = s.fx.people.mum.pubkey, dad = s.fx.people.dad.pubkey, child = s.fx.people.sam.pubkey;
  const record = { ...base.ledger.record, vaults: base.ledger.record.vaults.map((v) => v.pubkey === owner ? { ...v, tiers: { ...v.tiers, [`a:${FIRST}`]: FIRST, [`a:${SECOND}`]: SECOND } } : v) };
  let snap: Snapshot = { ...base, records: [record], ledger: { ...base.ledger, record } };
  let sequence = 100;
  function add(type: FactType, id: string, fields: Record<string, unknown>, tierId = FIRST, op:'create'|'edit' = 'create') {
    const fact: LedgerFact = { id: (++sequence).toString(16).padStart(64, '0'), author: s.fx.devices.mumPhone.pubkey, vaultOwner: owner, tierName: 'audience', tierId, epochId: '1:00000000', counter: sequence, l: String(sequence), createdAt: 1, batchN: null, content: { v: 1, l: String(sequence), type, item: id, op, set: fields } };
    const result = foldItem([...snap.ledger.facts.values()].filter((f) => f.vaultOwner === owner && f.content.type === type && f.content.item === id).concat(fact), () => ({ ok: true }));
    snap = { ...snap, ledger: { ...snap.ledger, facts: new Map([...snap.ledger.facts, [fact.id, fact]]) }, model: { ...snap.model, items: new Map([...snap.model.items, [itemKey(owner, id, type), { key: itemKey(owner, id, type), vaultOwner: owner, item: id, type, result }]]) } };
    return fact;
  }
  return { snap: () => snap, owner, dad, child, add };
}

describe('calendar write requests', () => {
  it('keeps no-reminder distinct from an omitted default and validates endpoint/zone semantics', () => {
    expect(eventSet(values)).toMatchObject({ reminders: [] });
    expect(validCalendarValues(values)).toBe(true);
    expect(validCalendarValues({ ...values, summary: ' ' })).toBe(false);
    expect(validCalendarValues({ ...values, participants: ['not-a-pubkey'] })).toBe(false);
    expect(validCalendarValues({ ...values, start: { date: '2026-10-19', time: '12:00', tz: 'Europe/London' }, end: { date: '2026-10-19', time: '11:00', tz: 'Europe/London' } })).toBe(false);
  });
  it('creates only in the owner guardian’s unambiguous audience tier', () => {
    const h = setup();
    expect(createCalendarRequest(h.snap(), h.owner, EVENT, values)).toMatchObject({ vaultOwner: h.owner, tierName: 'audience', tierId: FIRST, content: { type: 'cal.event', op: 'create' } });
    expect(createCalendarRequest(h.snap(), h.dad, EVENT, values)).toBeNull();
    expect(createCalendarRequest(h.snap(), h.child, EVENT, values)).toBeNull();
    h.add('cal.event',EVENT,eventSet(values));
    expect(createCalendarRequest(h.snap(),h.owner,EVENT,values)).toBeNull();
  });
  it('puts `source` in the fact that creates the event, and refuses one that is not 32 hex', () => {
    const h = setup(), KEY = 'f0'.repeat(16);
    const request = createCalendarRequest(h.snap(), h.owner, EVENT, { ...values, source: KEY })!;
    expect(request.content).toMatchObject({ op: 'create', set: { source: KEY } });
    expect(validateFactFields({ ...request.content, v: 1, l: '200' }, { owner: h.owner, child: false }, 1)).toBe(true);
    expect(createCalendarRequest(h.snap(), h.owner, EVENT, values)!.content.set).not.toHaveProperty('source');
    expect(createCalendarRequest(h.snap(), h.owner, EVENT, { ...values, source: 'nope' })).toBeNull();
    // An edit that says nothing about `source` leaves it; one that names it sets it in the same fact as the other changes.
    h.add('cal.event', EVENT, { ...eventSet(values), source: KEY });
    expect(editCalendarRequest(h.snap(), h.owner, h.owner, EVENT, values)).toBeNull();
    expect(editCalendarRequest(h.snap(), h.owner, h.owner, EVENT, { ...values, summary: 'Renamed' })?.content.set).toEqual({ summary: 'Renamed' });
  });
  it('splitSource: the new half of a split copy gets its own id as `source`, the new half of any other event gets none', () => {
    const h = setup(), NEXT = itemId(400);
    h.add('cal.event', EVENT, eventSet(values));
    expect(splitSource(h.snap(), h.owner, EVENT, NEXT)).toBeUndefined();
    h.add('cal.event', itemId(401), { ...eventSet(values), source: 'f0'.repeat(16) });
    expect(splitSource(h.snap(), h.owner, itemId(401), NEXT)).toBe(NEXT);
    expect(splitSource(h.snap(), h.owner, itemId(402), NEXT)).toBeUndefined();
  });
  it('allows another guardian to edit but prevents an edit from claiming a new audience', () => {
    const h = setup(); h.add('cal.event', EVENT, { ...eventSet(values), description: 'Old details' });
    expect(editCalendarRequest(h.snap(), h.dad, h.owner, EVENT, values)?.content.set).toEqual({ description: null });
    expect(editCalendarRequest(h.snap(), h.child, h.owner, EVENT, values)).toBeNull();
    expect(editCalendarRequest(h.snap(), h.dad, h.owner, EVENT, { ...values, audience: SECOND })).toBeNull();
  });
  it('moves stable series and occurrence identities together, and only the owner can reissue', () => {
    const h = setup();
    const origin = h.add('cal.event', EVENT, { ...eventSet(values), custom_future_field: 'retained' });
    h.add('cal.override', itemId(303), { event_id: EVENT, recurrence_id: '2026-10-21', description: 'Different audience' }, SECOND);
    const occurrence = h.add('cal.override', OVERRIDE, { event_id: EVENT, recurrence_id: '2026-10-20', status: 'cancelled' });
    const moved = { ...values, audience: SECOND };
    expect(moveCalendarRequests(h.snap(), h.dad, h.owner, EVENT, moved, insecureSeededRng('forbidden'))).toEqual([]);
    const requests = moveCalendarRequests(h.snap(), h.owner, h.owner, EVENT, moved, insecureSeededRng('move'));
    expect(requests.map((r) => r.content.type)).toEqual(['cal.event', 'cal.override', 'purge', 'purge']);
    expect(requests.every((r) => r.tierId === SECOND)).toBe(true);
    expect(requests[0]?.content).toMatchObject({ item: EVENT, op: 'create', set: { audience: SECOND, custom_future_field: 'retained', reminders: [] } });
    expect(requests[1]?.content).toMatchObject({ item: OVERRIDE, op: 'create', set: { event_id: EVENT, recurrence_id: '2026-10-20', status: 'cancelled' } });
    expect(requests.slice(2).flatMap((r) => r.content.set?.ids as string[])).toEqual([origin.id, occurrence.id]);
  });
  it('never copies fields from a hidden cross-audience edit when moving exceptions', () => {
    const h = setup(); h.add('cal.event',EVENT,eventSet(values));
    h.add('cal.override',OVERRIDE,{event_id:EVENT,recurrence_id:'2026-10-20',summary:'Visible'},FIRST);
    h.add('cal.override',OVERRIDE,{description:'Secret from a different audience'},SECOND,'edit');
    const moved = moveCalendarRequests(h.snap(),h.owner,h.owner,EVENT,{...values,audience:SECOND},insecureSeededRng('hidden-edit'));
    expect(moved.some((r) => r.content.type === 'cal.override')).toBe(false);
    expect(JSON.stringify(moved)).not.toContain('Secret from a different audience');
    h.add('cal.event',EVENT,{description:'Hidden master edit'},SECOND,'edit');
    expect(moveCalendarRequests(h.snap(),h.owner,h.owner,EVENT,{...values,audience:SECOND},insecureSeededRng('hidden-master'))).toEqual([]);
    expect(editCalendarRequest(h.snap(),h.owner,h.owner,EVENT,values)).toBeNull();
  });
  it('preserves the prior winning duplicate exception when an audience move assigns fresh Lamports', () => {
    const h = setup(); h.add('cal.event', EVENT, eventSet(values));
    const later = itemId(305);
    h.add('cal.override', OVERRIDE, {event_id:EVENT,recurrence_id:'2026-10-20',summary:'First'});
    h.add('cal.override', later, {event_id:EVENT,recurrence_id:'2026-10-20',summary:'Second'});
    h.add('cal.override', OVERRIDE, {event_id:EVENT,recurrence_id:'2026-10-20',summary:'First changed last'});
    const requests = moveCalendarRequests(h.snap(),h.owner,h.owner,EVENT,{...values,audience:SECOND},insecureSeededRng('preservewinner'));
    const overrides = requests.filter((r) => r.content.type === 'cal.override');
    expect(overrides.map((r) => r.content.item)).toEqual([later,OVERRIDE]);
    expect(overrides.at(-1)?.content.set?.summary).toBe('First changed last');
  });
  it('omits optional nulls when creating an occurrence and retains them when editing one', () => {
    const h = setup(); h.add('cal.event',EVENT,eventSet(values));
    const patch = {start:{date:'2026-10-21'},end:null,description:'',participants:[]};
    const created = overrideCalendarRequest(h.snap(),h.owner,h.owner,EVENT,'2026-10-20',patch,insecureSeededRng('create-override'))!;
    expect(created.content.set).not.toHaveProperty('end');
    expect(validateFactFields({...created.content,v:1,l:'200'},{owner:h.owner,child:false},1)).toBe(true);
    h.add('cal.override',OVERRIDE,{event_id:EVENT,recurrence_id:'2026-10-20',end:{date:'2026-10-21'}});
    expect(overrideCalendarRequest(h.snap(),h.owner,h.owner,EVENT,'2026-10-20',patch,insecureSeededRng('edit-override'))?.content.set?.end).toBeNull();
  });
  it('updates the deterministic occurrence winner and refuses an orphan occurrence', () => {
    const h = setup(); h.add('cal.event', EVENT, eventSet(values));
    h.add('cal.override', OVERRIDE, { event_id: EVENT, recurrence_id: '2026-10-20', summary: 'Earlier' });
    const later = itemId(302); h.add('cal.override', later, { event_id: EVENT, recurrence_id: '2026-10-20', summary: 'Later' });
    const request = overrideCalendarRequest(h.snap(), h.dad, h.owner, EVENT, '2026-10-20', { status: 'cancelled' }, insecureSeededRng('override'));
    expect(request?.content).toMatchObject({ item: later, op: 'edit', set: { event_id: EVENT, recurrence_id: '2026-10-20', status: 'cancelled' } });
    expect(overrideCalendarRequest(h.snap(), h.dad, h.owner, EVENT, '2026-11-20', { status: 'cancelled' }, insecureSeededRng('orphan'))).toBeNull();
  });
});
