import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId, snapshotOf, utc } from '../../../test/fixtures/views';
import { buildLedger, buildModel, epochId, tierKey, type Snapshot } from '../core';
import { addDays } from '../core/calendar';
import { type CalendarAccess } from '../views';
import { memoryDeviceDb } from './device-db-memory';
import { notificationDeliveredKey, notificationPreferencesKey } from './device-db';
import { claimReminder, DEFAULT_REMINDER_PREFERENCES, MAX_REMINDER_LEAD_MINUTES, readReminderPreferences, reminderPlan, saveReminderPreferences } from './reminders';

const enabled = { ...DEFAULT_REMINDER_PREFERENCES, enabled: true };
const clock = { nowSec: utc(2026, 10, 15, 8), tz: 'UTC' };
const AUD = 'a1'.repeat(16);
const idKey = new Uint8Array(32).fill(7);
function calendar() {
  const s = scenario(); s.standardFamily(); s.fx.vaults.mum.tiers.audience = AUD;
  const records = s.fx.records.map((r) => ({ ...r, vaults: r.vaults.map((v) => v.pubkey === s.fx.people.mum.pubkey ? { ...v, tiers: { ...v.tiers, 'aud-calendar': AUD } } : v) }));
  const snapshot = (): Snapshot => {
    const ledger = buildLedger({ ...s.input(), records, keyFor: (id, epoch) => id === AUD ? epoch === epochId(1, s.fx.vaults.mum.root) ? tierKey(s.fx.vaults.mum.root, epoch, id) : null : s.fx.keyFor(id, epoch), tierIndex: (id) => id === AUD ? { vaultOwner: s.fx.people.mum.pubkey, tierName: 'audience' } : s.fx.tierIndex(id) });
    return { records, ledger, model: buildModel(ledger), highWater: ledger.openedHighWater };
  };
  const event = (n: number, fields: Record<string, unknown>) => s.fact('mumPhone', 'mum', 'audience', { type: 'cal.event', item: itemId(n), op: 'create', set: { summary: 'Event title', start: { date: '2026-10-15', time: '10:00', tz: 'UTC' }, status: 'confirmed', audience: AUD, ...fields } });
  const access: CalendarAccess = { canReadAudience: ({ viewer, epochId: epoch }) => epoch !== undefined && (viewer === s.fx.people.mum.pubkey || viewer === s.fx.people.sam.pubkey) };
  return { s, snapshot, event, access, mum: s.fx.people.mum.pubkey, sam: s.fx.people.sam.pubkey, ada: s.fx.people.ada.pubkey };
}

describe('reminder planning (09 §7, 14 §6)', () => {
  it('is disabled until explicit profile consent, even with readable events', () => {
    const w = calendar(); w.event(1, {});
    expect(reminderPlan(w.snapshot(), w.mum, clock, { ...DEFAULT_REMINDER_PREFERENCES }, w.access, { idKey })).toEqual({ items: [], issues: [] });
  });

  it('uses exact event offsets, defaults only for missing lists, respects explicit none and gives deterministic IDs', () => {
    const w = calendar(); w.event(1, { reminders: [60, 60, 0] }); w.event(2, { summary: 'Old event using default' }); w.event(3, { summary: 'No reminders', reminders: [] });
    const plan = reminderPlan(w.snapshot(), w.mum, clock, enabled, w.access, { idKey });
    expect(plan.items.map((r) => [r.summary, r.at])).toEqual(expect.arrayContaining([['Event title', utc(2026, 10, 15, 9)], ['Event title', utc(2026, 10, 15, 10)], ['Old event using default', utc(2026, 10, 15, 9)]]));
    expect(plan.items).toHaveLength(3);
    expect(plan.items.every((r) => /^[0-9a-f]{64}$/.test(r.id))).toBe(true);
    expect(plan.items.map((r) => r.id)).toEqual(reminderPlan(w.snapshot(), w.mum, clock, enabled, w.access, { idKey }).items.map((r) => r.id));
    // Opaque (spec 05 line 96): the same inputs under another profile's key give other ids, and the old unkeyed hash of the same inputs matches none of them.
    const other = reminderPlan(w.snapshot(), w.mum, clock, enabled, w.access, { idKey: new Uint8Array(32).fill(8) });
    expect(other.items.map((r) => r.id).some((id) => plan.items.some((p) => p.id === id))).toBe(false);
    const shifted = reminderPlan(w.snapshot(), w.mum, { ...clock, nowSec: clock.nowSec + 60 }, enabled, w.access, { idKey });
    expect(shifted.items.map((r) => r.id)).toEqual(plan.items.map((r) => r.id));
  });

  it('reminds at local09:00 for all-day events and preserves timed event instants across device zones', () => {
    const w = calendar(); w.event(1, { summary: 'All-day', start: { date: '2026-10-15' }, reminders: [60, 1440] });
    w.event(2, { summary: 'New York call', start: { date: '2026-10-15', time: '09:00', tz: 'America/New_York' }, reminders: [0] });
    const plan = reminderPlan(w.snapshot(), w.mum, { nowSec: utc(2026, 10, 14, 6), tz: 'Europe/London' }, enabled, w.access, { idKey });
    expect(plan.items.filter((r) => r.summary === 'All-day').map((r) => r.at)).toEqual([utc(2026, 10, 14, 8), utc(2026, 10, 15, 7)]);
    expect(plan.items.find((r) => r.summary === 'New York call')!.at).toBe(utc(2026, 10, 15, 13));
  });

  it('keeps all-day day-before reminders at civil09:00 across spring and autumn clock changes', () => {
    for (const [date, nowSec, expected] of [
      ['2026-03-29', utc(2026, 3, 27), utc(2026, 3, 28, 9)],
      ['2026-10-25', utc(2026, 10, 23), utc(2026, 10, 24, 8)],
    ] as const) {
      const w = calendar();
      w.event(1, { summary: 'All-day', start: {date}, reminders:[1440] });
      w.event(2, { summary: 'Timed', start: {date,time:'09:00',tz:'Europe/London'},reminders:[1440] });
      const plan = reminderPlan(w.snapshot(),w.mum,{nowSec,tz:'Europe/London'},enabled,w.access,{ idKey });
      expect(plan.items.find((i) => i.summary === 'All-day')?.at).toBe(expected);
      // Timed events deliberately retain elapsed offsets from their exact instant.
      expect(plan.items.find((i) => i.summary === 'Timed')?.at).toBe(expected + (date.includes('03-') ? -3600 : 3600));
    }
  });

  it('surfaces a civil all-day offset landing inside a local clock gap', () => {
    const w = calendar(); w.event(1,{start:{date:'2026-03-29'},reminders:[450]});
    const plan = reminderPlan(w.snapshot(),w.mum,{nowSec:utc(2026,3,28),tz:'Europe/London'},enabled,w.access,{ idKey });
    expect(plan.items).toEqual([]);
    expect(plan.issues).toContainEqual({owner:w.mum,itemId:itemId(1),code:'nonexistent-time'});
  });

  it('uses hard day-before/day and soft day09:00 defaults, omits completed items and keeps source identities distinct', () => {
    const s = scenario(); s.standardFamily(); const mum = s.fx.people.mum.pubkey;
    for (const [n, kind, status] of [[1, 'hard', 'active'], [2, 'soft', 'active'], [3, 'hard', 'done'], [4, 'none', 'active']] as const) s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(n), op: 'create', set: { title: `Project ${n}`, owner: mum, deadline: kind === 'none' ? { kind } : { kind, date: '2026-10-16' }, status } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(1), op: 'create', set: { title: 'Todo with same raw id', owner: mum, deadline: { kind: 'hard', date: '2026-10-16' } } });
    const result = reminderPlan(snapshotOf(s), mum, clock, enabled, undefined, { idKey });
    expect(result.items.filter((i) => i.summary === 'Project 1').map((i) => i.at)).toEqual([utc(2026, 10, 15, 9), utc(2026, 10, 16, 9)]);
    expect(result.items.filter((i) => i.summary === 'Project 2').map((i) => i.at)).toEqual([utc(2026, 10, 16, 9)]);
    expect(result.items.some((i) => i.summary === 'Project 3' || i.summary === 'Project 4')).toBe(false);
    expect(new Set(result.items.map((i) => i.id)).size).toBe(5);
  });

  it('does not include inaccessible sibling/private/audience titles from a full guardian snapshot', () => {
    const w = calendar(); w.event(1, { summary: 'Audience event', reminders: [0] });
    for (const [person, device, tier, n, title] of [['mum', 'mumPhone', 'private', 10, 'MUM_PRIVATE'], ['sam', 'samPhone', 'own', 11, 'SAM_OWN'], ['ada', 'tabletAda', 'own', 12, 'ADA_PRIVATE']] as const) w.s.fact(device, person, tier, { type: 'todo', item: itemId(n), op: 'create', set: { title, owner: w.s.fx.people[person].pubkey, deadline: { kind: 'hard', date: '2026-10-16' } } });
    const snap = w.snapshot();
    const sam = reminderPlan(snap, w.sam, clock, enabled, w.access, { idKey });
    expect(sam.items.map((i) => i.summary)).toContain('Audience event');
    expect(sam.items.map((i) => i.summary)).toContain('SAM_OWN');
    expect(JSON.stringify(sam)).not.toMatch(/MUM_PRIVATE|ADA_PRIVATE/);
    expect(reminderPlan(snap, w.ada, clock, enabled, w.access, { idKey }).items.every((i) => i.summary === 'ADA_PRIVATE')).toBe(true);
    expect(reminderPlan(snap, w.sam, clock, enabled, undefined, { idKey }).items.some((i) => i.summary === 'Audience event')).toBe(false);
  });

  it('replans moved/cancelled occurrences, bounds the horizon, and surfaces oversized foreign offsets', () => {
    const w = calendar(); w.event(1, { start: { date: '2026-10-15', time: '10:00', tz: 'UTC' }, rrule: 'FREQ=DAILY;COUNT=20', reminders: [60] });
    w.s.fact('mumPhone', 'mum', 'audience', { type: 'cal.override', item: itemId(2), op: 'create', set: { event_id: itemId(1), recurrence_id: '2026-10-15', status: 'cancelled' } });
    w.s.fact('mumPhone', 'mum', 'audience', { type: 'cal.override', item: itemId(3), op: 'create', set: { event_id: itemId(1), recurrence_id: '2026-10-16', start: { date: '2026-10-17', time: '12:00', tz: 'UTC' }, summary: 'Moved' } });
    w.event(4, { summary: 'Oversized offset', reminders: [MAX_REMINDER_LEAD_MINUTES + 1] });
    const plan = reminderPlan(w.snapshot(), w.mum, clock, enabled, w.access, { idKey });
    expect(plan.items.some((i) => i.recurrenceId === '2026-10-15')).toBe(false);
    expect(plan.items.find((i) => i.recurrenceId === '2026-10-16')!.at).toBe(utc(2026, 10, 17, 11));
    expect(plan.items.every((i) => i.at <= clock.nowSec + 7 * 86_400)).toBe(true);
    expect(plan.issues).toContainEqual({ owner: w.mum, itemId: itemId(4), code: 'offset-too-large' });
  });
  it('a series whose last dates are past the walk\'s reach still reminds of the dates that can be told, and records the rest', () => {
    // 20,000 days at 10:00 London ending on 2026-10-17: the days after it, in the band where DST gaps could still count, are past `EXPAND_REACH`.
    const w = calendar(); w.event(1, { summary: 'Long swim', start: { date: addDays('2026-10-17', -19999), time: '10:00', tz: 'Europe/London' }, rrule: 'FREQ=DAILY;COUNT=20000', reminders: [0] });
    const plan = reminderPlan(w.snapshot(), w.mum, clock, enabled, w.access, { idKey });
    expect(plan.items.filter((i) => i.summary === 'Long swim').map((i) => i.recurrenceId)).toEqual(['2026-10-15', '2026-10-16', '2026-10-17']);
    expect(plan.issues).toEqual([{ owner: w.mum, itemId: itemId(1), code: 'calendar-unavailable' }]);
  });
});

describe('device-local reminder consent and opaque delivery state', () => {
  it('defaults invalid/unreadable preferences to off and validates saved values', async () => {
    const db = memoryDeviceDb(); expect(await readReminderPreferences(db, 'a')).toEqual(DEFAULT_REMINDER_PREFERENCES);
    await saveReminderPreferences(db, 'a', enabled); expect(await readReminderPreferences(db, 'a')).toEqual(enabled);
    expect(await readReminderPreferences(db, 'b')).toEqual(DEFAULT_REMINDER_PREFERENCES);
    await db.putSetting(notificationPreferencesKey('a'), '{bad'); expect((await readReminderPreferences(db, 'a')).enabled).toBe(false);
    await expect(saveReminderPreferences(db, 'a', { ...enabled, defaultLeadMinutes: -1 })).rejects.toThrow();
  });

  it('claims before delivery, suppresses repeated IDs across reopen and never stores payload titles', async () => {
    const db = memoryDeviceDb(); const item = { id: 'a'.repeat(64), at: clock.nowSec };
    expect(await claimReminder(db, 'a', item, clock.nowSec, () => true)).toBe(true);
    expect(await claimReminder(db, 'a', item, clock.nowSec, () => true)).toBe(false);
    const saved = JSON.parse((await db.setting(notificationDeliveredKey('a')))!);
    expect(saved).toEqual({ [item.id]: clock.nowSec });
    expect(await claimReminder(db, 'b', item, clock.nowSec, () => true)).toBe(true);
    expect(await claimReminder(db, 'c', item, clock.nowSec, () => false)).toBe(false);
    expect(await db.setting(notificationDeliveredKey('c'))).toBeNull();
  });
});

it('only reminds guardians of a child’s hard deadlines, while the child still gets both kinds (08 §6)', () => {
  const s = scenario();
  s.standardFamily();
  const sam = s.fx.people.sam.pubkey, guardian = s.fx.people.mum.pubkey;
  for (const [index, kind] of ['hard', 'soft'].entries()) {
    s.fact('samPhone', 'sam', 'own', { type: 'todo', item: itemId(index + 1), op: 'create',
      set: { title: kind, owner: sam, deadline: { kind, date: '2026-10-16' } } });
  }
  const snap = snapshotOf(s);
  const titles = (viewer: string) => reminderPlan(snap, viewer, clock, enabled, undefined, { idKey }).items.map((item) => item.summary).sort();
  expect(titles(guardian)).toEqual(['hard', 'hard']);
  expect(titles(sam)).toEqual(['hard', 'hard', 'soft']);
});
