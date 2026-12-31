import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId, snapshotOf, utc } from '../../../test/fixtures/views';
import { memoryDeviceDb } from './device-db-memory';
import { notificationDeliveredKey } from './device-db';
import { createReminderScheduler, type ReminderContext, type ReminderNotification, type ReminderPermission } from './reminders-scheduler';
import { DEFAULT_REMINDER_PREFERENCES } from './reminders';

function world() {
  const s = scenario(); s.standardFamily(); const mum = s.fx.people.mum.pubkey;
  s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(1), op: 'create', set: { title: 'Current private task', owner: mum, deadline: { kind: 'soft', date: '2026-10-15' } } });
  let snap = snapshotOf(s); let active = true; let nowSec = utc(2026, 10, 15, 8, 59); let permission: ReminderPermission = 'granted';
  const callbacks: (() => void)[] = []; const shown: ReminderNotification[] = []; const closed: string[] = []; const errors: unknown[] = []; const opened: string[] = [];
  const db = memoryDeviceDb(); let permissionRequests = 0;
  const context: ReminderContext = { profileId: 'profile-a', person: mum, active: () => active, snapshot: () => snap, clock: () => ({ nowSec, tz: 'UTC' }), access: () => ({ canReadAudience: () => false }), idKey: () => new Uint8Array(32).fill(7) };
  const scheduler = createReminderScheduler({ settings: db, timers: { schedule: (_ms, fn) => { callbacks.push(fn); return () => undefined; } }, notifications: { permission: () => permission, requestPermission: async () => { permissionRequests++; return permission; }, show: (notification) => { shown.push(notification); return () => { closed.push(notification.id); }; } }, text: (item) => ({ title: 'Reminder', body: item.summary }), navigate: (href) => { opened.push(href); }, onError: (error) => { errors.push(error); } });
  return { s, db, context, scheduler, callbacks, shown, closed, errors, opened, enabled: { ...DEFAULT_REMINDER_PREFERENCES, enabled: true }, now: (sec: number) => { nowSec = sec; }, active: (value: boolean) => { active = value; }, permission: (value: ReminderPermission) => { permission = value; }, snapshot: () => { snap = snapshotOf(s); }, permissionRequests: () => permissionRequests };
}

describe('open-profile reminder scheduler', () => {
  it('never asks browser permission automatically and schedules nothing without consent, permission or writer authority', () => {
    const w = world();
    expect(w.scheduler.update(w.context, { ...DEFAULT_REMINDER_PREFERENCES }).items).toEqual([]);
    w.permission('default'); expect(w.scheduler.update(w.context, w.enabled).items).toEqual([]);
    w.permission('granted'); w.active(false); expect(w.scheduler.update(w.context, w.enabled).items).toEqual([]);
    expect(w.callbacks).toEqual([]); expect(w.permissionRequests()).toBe(0);
  });

  it('claims and fires once, including duplicate/stale timer callbacks and a scheduler refresh', async () => {
    const w = world(); const plan = w.scheduler.update(w.context, w.enabled);
    expect(plan.items).toHaveLength(1);
    w.now(utc(2026, 10, 15, 9));
    w.callbacks[0]!(); w.callbacks[0]!(); await w.scheduler.settled();
    expect(w.shown).toHaveLength(1); expect(w.shown[0]!.body).toBe('Current private task');
    w.scheduler.update(w.context, w.enabled); w.callbacks.at(-1)!(); await w.scheduler.settled();
    expect(w.shown).toHaveLength(1);
    expect(await w.db.setting(notificationDeliveredKey('profile-a'))).not.toContain('Current private task');
    expect(w.errors).toEqual([]);
  });

  it('cancels after lock/close and defeats an already queued stale timer', async () => {
    const w = world(); w.scheduler.update(w.context, w.enabled); w.now(utc(2026, 10, 15, 9));
    w.active(false); w.scheduler.stop(); w.callbacks[0]!(); await w.scheduler.settled();
    expect(w.shown).toEqual([]); expect(await w.db.setting(notificationDeliveredKey('profile-a'))).toBeNull();
  });

  it('rechecks the latest accepted item/access before showing, even without a scheduled update after the record changed', async () => {
    const w = world(); w.scheduler.update(w.context, w.enabled);
    w.s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(1), op: 'tombstone' }); w.snapshot();
    w.now(utc(2026, 10, 15, 9)); w.callbacks[0]!(); await w.scheduler.settled();
    expect(w.shown).toEqual([]); expect(await w.db.setting(notificationDeliveredKey('profile-a'))).toBeNull();
  });

  it('checks lock and record changes again after an asynchronous delivery-state write', async () => {
    const w = world(); const original = w.db.putSetting.bind(w.db); let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    w.db.putSetting = async (key, value) => { await gate; await original(key, value); };
    w.scheduler.update(w.context, w.enabled); w.now(utc(2026, 10, 15, 9)); w.callbacks[0]!();
    for (let n = 0; n < 20; n++) await Promise.resolve();
    w.active(false); w.scheduler.stop(); release(); await w.scheduler.settled();
    expect(w.shown).toEqual([]);
  });

  it('leaves a shown reminder up through a routine refresh, still opening its item, and closes it on stop', async () => {
    const w = world(); w.scheduler.update(w.context, w.enabled); w.now(utc(2026, 10, 15, 9)); w.callbacks[0]!(); await w.scheduler.settled();
    w.now(utc(2026, 10, 15, 9, 5)); w.scheduler.update(w.context, w.enabled); w.scheduler.update(w.context, w.enabled);
    expect(w.closed).toEqual([]);
    w.shown[0]!.onclick();
    expect(w.opened).toHaveLength(1);
    w.scheduler.stop();
    expect(w.closed).toEqual([]); // a clicked reminder is already gone
    const other = world(); other.scheduler.update(other.context, other.enabled); other.now(utc(2026, 10, 15, 9)); other.callbacks[0]!(); await other.scheduler.settled();
    other.scheduler.update(other.context, other.enabled); other.scheduler.stop();
    expect(other.closed).toEqual([other.shown[0]!.id]);
    other.shown[0]!.onclick();
    expect(other.opened).toEqual([]);
  });

  it.each([
    ['another context', (w: ReturnType<typeof world>) => { w.scheduler.update({ ...w.context }, w.enabled); }],
    ['consent withdrawn', (w: ReturnType<typeof world>) => { w.scheduler.update(w.context, { ...w.enabled, enabled: false }); }],
    ['permission withdrawn', (w: ReturnType<typeof world>) => { w.permission('denied'); w.scheduler.update(w.context, w.enabled); }],
    ['a session no longer active', (w: ReturnType<typeof world>) => { w.active(false); w.scheduler.update(w.context, w.enabled); }],
  ])('closes a shown reminder on an update with %s, and its click then does nothing', async (_, change) => {
    const w = world(); w.scheduler.update(w.context, w.enabled); w.now(utc(2026, 10, 15, 9)); w.callbacks[0]!(); await w.scheduler.settled();
    change(w);
    expect(w.closed).toEqual([w.shown[0]!.id]);
    w.shown[0]!.onclick();
    expect(w.opened).toEqual([]);
  });

  it('closes an already displayed notification on lock/stop and refuses permission revoked at timer time', async () => {
    const w = world(); w.scheduler.update(w.context, w.enabled); w.now(utc(2026, 10, 15, 9)); w.callbacks[0]!(); await w.scheduler.settled();
    w.scheduler.stop(); expect(w.closed).toEqual([w.shown[0]!.id]);
    const other = world(); other.scheduler.update(other.context, other.enabled); other.now(utc(2026, 10, 15, 9)); other.permission('denied'); other.callbacks[0]!(); await other.scheduler.settled();
    expect(other.shown).toEqual([]);
  });
});

it('still shows a claimed reminder once if a routine refresh overlaps its delivery write', async () => {
  const w = world(), put = w.db.putSetting.bind(w.db);
  let start!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const resume = new Promise<void>((resolve) => { release = resolve; });
  w.db.putSetting = async (key, value) => { start(); await resume; await put(key, value); };
  w.scheduler.update(w.context, w.enabled);
  w.now(utc(2026, 10, 15, 9));
  w.callbacks[0]!();
  await started;
  w.scheduler.update(w.context, w.enabled);
  w.callbacks.at(-1)!();
  release();
  await w.scheduler.settled();
  expect(w.shown).toHaveLength(1);
});
