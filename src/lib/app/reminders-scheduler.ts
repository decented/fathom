import type { Snapshot } from '../core';
import type { CalendarAccess, Clock } from '../views';
import type { DeviceDb } from './device-db';
import type { Timers } from './runtime-ports';
import { claimReminder, reminderPlan, type ReminderItem, type ReminderPlan, type ReminderPreferences } from './reminders';

export type ReminderPermission = 'unsupported' | 'default' | 'granted' | 'denied';
export interface ReminderNotification { id: string; title: string; body: string; onclick(): void }
export interface Notifications {
  permission(): ReminderPermission;
  /** Called only by the explicit Settings action, never by the scheduler. */
  requestPermission(): Promise<ReminderPermission>;
  show(notification: ReminderNotification): () => void;
}
export interface ReminderContext {
  profileId: string; person: string;
  /** False as soon as the actual session closes, locks, switches or loses its writer lock. */
  active(): boolean;
  snapshot(): Snapshot | null;
  clock(): Clock;
  access(snapshot: Snapshot): CalendarAccess;
  /** A fresh copy of the profile's reminder-id key; the planner zeroes it after use. */
  idKey(): Uint8Array;
}
export interface ReminderSchedulerPorts {
  settings: Pick<DeviceDb, 'setting' | 'putSetting'>;
  timers: Timers;
  notifications: Notifications;
  text(item: ReminderItem): { title: string; body: string };
  navigate(href: string): void;
  onError?(error: unknown): void;
}
export interface ReminderScheduler {
  update(context: ReminderContext, preferences: ReminderPreferences): ReminderPlan;
  stop(): void;
  settled(): Promise<void>;
}

/** Schedules only the current unlocked writer profile. Every timer re-plans from fresh accepted data and rechecks permission/session after each await. */
export function createReminderScheduler(ports: ReminderSchedulerPorts): ReminderScheduler {
  let generation = 0;
  let session = 0;
  let context: ReminderContext | null = null;
  let preferences: ReminderPreferences | null = null;
  let timers: (() => void)[] = [];
  const shown = new Set<() => void>();
  let writes = Promise.resolve();
  const cancelTimers = (): void => { for (const cancel of timers.splice(0)) cancel(); };
  const closeShown = (): void => { for (const close of shown) close(); shown.clear(); };
  const active = (expected: number): boolean => expected === generation && context !== null && preferences?.enabled === true && context.active() && ports.notifications.permission() === 'granted';
  const plan = (): ReminderPlan => {
    if (!context || !preferences || !context.active()) return { items: [], issues: [] };
    const snap = context.snapshot();
    if (!snap) return { items: [], issues: [] };
    const idKey = context.idKey();
    try { return reminderPlan(snap, context.person, context.clock(), preferences, context.access(snap), { idKey }); } finally { idKey.fill(0); }
  };
  const fire = (id: string, expected: number): void => {
    const run = writes.then(async () => {
      if (!active(expected) || !context) return;
      let item = plan().items.find((i) => i.id === id);
      if (!item || item.at > context.clock().nowSec) return;
      const own = context;
      // A routine re-plan replaces timers, but a claim already being persisted still owns delivery.
      // A stop, loss of consent or change of session invalidates it even if we later resume.
      const started = session;
      const eligible = (): boolean => started === session && active(generation) && context === own
        && plan().items.some((i) => i.id === id && i.at <= own.clock().nowSec);
      if (!(await claimReminder(ports.settings, own.profileId, item, own.clock().nowSec, eligible)) || !eligible()) return;
      item = plan().items.find((i) => i.id === id);
      if (!item) return;
      const text = ports.text(item);
      const close = ports.notifications.show({ id, ...text, onclick: () => {
        shown.delete(close);
        // A routine re-plan leaves it up, so the click is judged by the session, not by the plan it was shown under.
        if (started === session && active(generation)) ports.navigate(item!.href);
      } });
      shown.add(close);
    });
    writes = run.catch((error) => { try { ports.onError?.(error); } catch { /* Reporting must not reopen a delivery lane or repeat a claim. */ } });
  };
  return {
    update(next, prefs) {
      const changed = next !== context;
      if (changed) session++;
      generation++; cancelTimers(); context = next; preferences = { ...prefs };
      const on = active(generation);
      // A shown reminder stays through a routine refresh; it goes with the context, the consent or the permission it was shown under.
      if (changed || !on) closeShown();
      if (!on) { session++; return { items: [], issues: [] }; }
      const result = plan(); const expected = generation;
      for (const item of result.items) timers.push(ports.timers.schedule(Math.max(0, (item.at - next.clock().nowSec) * 1000), () => fire(item.id, expected)));
      return result;
    },
    stop() { session++; generation++; cancelTimers(); closeShown(); context = null; preferences = null; },
    settled: () => writes,
  };
}
