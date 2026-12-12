import { describe, expect, it, vi } from 'vitest';
import type { FactContent } from './content';
import { validateFactFields } from './fields';

const ITEM = 'ab'.repeat(16);
const SERIES = 'cd'.repeat(16);
const AUDIENCE = 'ef'.repeat(16);
const OWNER = 'aa'.repeat(32);
const PERSON = 'bb'.repeat(32);
const day = { date: '2026-10-18' };
const wall = { date: '2026-10-18', time: '12:30', tz: 'Europe/London' };
const event = { summary: 'A visit', start: day, audience: AUDIENCE, status: 'confirmed' };
const override = { event_id: SERIES, recurrence_id: '2026-10-18' };
const base = { 'cal.event': event, 'cal.override': override };
type CalendarType = keyof typeof base;
const make = (type: CalendarType, op: 'create' | 'edit', set: Record<string, unknown>): FactContent => ({ v: 1, l: '1', type, item: ITEM, op, set });
const valid = (type: CalendarType, op: 'create' | 'edit', patch: Record<string, unknown>) => validateFactFields(make(type, op, op === 'create' ? { ...base[type], ...patch } : patch), { owner: OWNER, child: false }, 1_700_000_000);
const optional = { description: '', location: '', end: wall, participants: [PERSON, PERSON], reminders: [0, 60, 1440, 2_147_483_647] };

describe('calendar field shapes: required fields and nulls', () => {
  it.each(['cal.event', 'cal.override'] as const)('%s accepts its minimal/full create and partial edit', (type) => {
    expect(valid(type, 'create', {})).toBe(true);
    expect(valid(type, 'create', { ...optional, summary: 'x'.repeat(200), start: wall, status: 'cancelled' })).toBe(true);
    expect(valid(type, 'edit', { summary: 'Changed', start: { date: '2024-02-29' }, status: 'confirmed' })).toBe(true);
    expect(valid(type, 'edit', {})).toBe(true);
  });
  for (const type of ['cal.event', 'cal.override'] as const) for (const key of Object.keys(base[type])) {
    it(`${type} requires ${key}, rejects create null and required edit null`, () => {
      const set: Record<string, unknown> = { ...base[type] };
      delete set[key];
      expect(validateFactFields(make(type, 'create', set), { owner: OWNER, child: false }, 1_700_000_000)).toBe(false);
      expect(valid(type, 'create', { [key]: null })).toBe(false);
      expect(valid(type, 'edit', { [key]: null })).toBe(false);
    });
  }
  for (const type of ['cal.event', 'cal.override'] as const) {
    const keys = type === 'cal.event' ? ['description', 'location', 'end', 'rrule', 'participants', 'reminders'] : ['summary', 'start', 'status', 'description', 'location', 'end', 'participants', 'reminders'];
    for (const key of keys) it(`${type}: optional ${key} rejects create null and accepts edit null`, () => {
      expect(valid(type, 'create', { [key]: null })).toBe(false);
      expect(valid(type, 'edit', { [key]: null })).toBe(true);
    });
  }
});

describe('calendar field shapes: known malformed values never pass as unknown', () => {
  const invalid: [string, unknown][] = [
    ['summary', ''], ['summary', 'x'.repeat(201)], ['summary', 1],
    ['description', 'x'.repeat(10001)], ['description', {}], ['location', 'x'.repeat(1001)], ['location', 1],
    ['status', 'tentative'], ['status', false],
    ['start', '2026-10-18'], ['start', []], ['start', {}], ['start', { date: '2026-02-30' }],
    ['start', { date: '1900-02-29' }], ['start', { date: '0000-01-01' }], ['start', { date: '2026-1-01' }],
    ['start', { date: '2026-10-18', time: '12:30' }], ['start', { date: '2026-10-18', tz: 'UTC' }],
    ['start', { ...wall, date: null }], ['start', { ...wall, time: null }], ['start', { ...wall, time: '24:00' }],
    ['start', { ...wall, time: '12:60' }], ['start', { ...wall, time: '1230' }], ['start', { ...wall, time: '12:30:00' }],
    ['start', { ...wall, tz: null }], ['start', { ...wall, tz: '' }], ['start', { ...wall, tz: 'A'.repeat(65) }],
    ['start', { ...wall, tz: 'Europe/London\n' }], ['start', { ...wall, tz: 'Not A Zone' }],
    ['end', {}], ['end', { ...wall, time: '25:00' }],
    ['participants', [PERSON.toUpperCase()]], ['participants', [ITEM]], ['participants', PERSON],
    ['participants', Array.from({ length: 51 }, () => PERSON)], ['participants', [null]],
    ['reminders', [0.5]], ['reminders', [-1]], ['reminders', [2_147_483_648]], ['reminders', [Infinity]],
    ['reminders', [NaN]], ['reminders', ['60']], ['reminders', 60], ['reminders', Array.from({ length: 11 }, () => 0)],
  ];
  it.each(invalid)('both types refuse malformed %s=%j on create/edit', (key, value) => {
    for (const type of ['cal.event', 'cal.override'] as const) {
      expect(valid(type, 'create', { [key]: value })).toBe(false);
      expect(valid(type, 'edit', { [key]: value })).toBe(false);
    }
  });
  it('refuses malformed event audience and override reference fields', () => {
    for (const audience of ['', 'ab', AUDIENCE.toUpperCase(), OWNER, 3, []]) {
      expect(valid('cal.event', 'create', { audience })).toBe(false);
      expect(valid('cal.event', 'edit', { audience })).toBe(false);
    }
    for (const event_id of ['', 'ab', SERIES.toUpperCase(), OWNER, 3, []]) {
      expect(valid('cal.override', 'create', { event_id })).toBe(false);
      expect(valid('cal.override', 'edit', { event_id })).toBe(false);
    }
    for (const recurrence_id of ['', '2026-02-30', '2026-10-18T12:30', '0000-01-01', 3, {}]) {
      expect(valid('cal.override', 'create', { recurrence_id })).toBe(false);
      expect(valid('cal.override', 'edit', { recurrence_id })).toBe(false);
    }
  });
});

describe('calendar fields: deterministic recurrence and feature forward compatibility', () => {
  it.each(['FREQ=DAILY', 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR;COUNT=10', 'FREQ=MONTHLY;UNTIL=20281231', 'FREQ=YEARLY;UNTIL=2028-12-31'])('accepts supported rule %s', (rrule) => {
    expect(valid('cal.event', 'create', { rrule })).toBe(true);
    expect(valid('cal.event', 'edit', { rrule })).toBe(true);
  });
  it.each(['', 'freq=DAILY', 'FREQ=HOURLY', 'FREQ=DAILY;BYHOUR=12', 'FREQ=DAILY;FREQ=WEEKLY', 'FREQ=DAILY;INTERVAL=0', 'FREQ=DAILY;COUNT=2147483648', 'FREQ=DAILY;COUNT=1;UNTIL=20281231', 'FREQ=DAILY;BYDAY=MO', 'FREQ=WEEKLY;BYDAY=MO,MO', 'FREQ=WEEKLY;BYDAY=XX', 'FREQ=MONTHLY;UNTIL=20260230', 'x'.repeat(1025)])('refuses unsupported/malformed rule %s', (rrule) => {
    expect(valid('cal.event', 'create', { rrule })).toBe(false);
    expect(valid('cal.event', 'edit', { rrule })).toBe(false);
  });
  it('accepts limits, leap days, duplicate IDs and unknown fields without depending on runtime zone support', () => {
    const unavailable = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => { throw new Error('Runtime timezone database must not decide fact validity'); });
    try {
      expect(valid('cal.event', 'create', { start: { date: '2000-02-29', time: '00:00', tz: 'Unreleased/Zone+1', future: null }, end: { date: '9999-12-31', time: '23:59', tz: 'A'.repeat(64) }, rrule: 'FREQ=YEARLY;COUNT=2147483647', participants: Array.from({ length: 50 }, () => PERSON), reminders: Array.from({ length: 10 }, () => 0), description: 'x'.repeat(10000), location: 'x'.repeat(1000), future: null, event_id: 'ignored field' })).toBe(true);
      expect(valid('cal.override', 'create', { ...optional, future: { deep: true } })).toBe(true);
      expect(unavailable).not.toHaveBeenCalled();
    } finally { unavailable.mockRestore(); }
  });
  it('never introduces a redundant cal.event event_id; the wire item is the event identity', () => {
    const fact = make('cal.event', 'create', event);
    expect(fact.item).toBe(ITEM);
    expect(Object.hasOwn(fact.set!, 'event_id')).toBe(false);
    const changed = make('cal.event', 'edit', { summary: 'Changed' });
    const replacement = make('cal.event', 'create', { ...event, audience: SERIES });
    expect([changed.item, replacement.item]).toEqual([ITEM, ITEM]);
    expect(make('cal.override', 'create', override)).toMatchObject({ item: ITEM, set: { event_id: SERIES, recurrence_id: '2026-10-18' } });
  });
});

describe('the optional source field of cal.event (spec 09 §13, C.2)', () => {
  const key = '0f'.repeat(16);
  it('accepts a 32 hex source on a create and an edit, and clears it with null', () => {
    expect(valid('cal.event', 'create', { source: key })).toBe(true);
    expect(valid('cal.event', 'edit', { source: key })).toBe(true);
    expect(valid('cal.event', 'edit', { source: null })).toBe(true);
    expect(valid('cal.event', 'create', {})).toBe(true);
  });
  it('refuses a source that is not 32 lowercase hex', () => {
    for (const bad of ['', 'xyz', key.toUpperCase(), key.slice(1), `${key}0`, 7, {}, []]) expect(valid('cal.event', 'create', { source: bad })).toBe(false);
  });
  it('is not a field of an override, which ignores it like any unknown key', () => {
    expect(valid('cal.override', 'create', { source: key })).toBe(true);
  });
});
