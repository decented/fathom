import type { Snapshot } from '../core';
import type { CalendarAccess, Clock } from '../views';
import { NATIVE_REMINDER_HORIZON_SEC, NATIVE_REMINDER_PLAN_LIMIT, reminderPlan, type ReminderPlan, type ReminderPreferences } from './reminders';
import { serialNativeReminderWork, settledNativeReminderWork } from './native-reminder-queue';
import type { ReminderPermission } from './reminders-scheduler';
import { toScheduledItem, type GenericReminderText, type ScheduledReminderItem, type ScheduledReminders } from './scheduled-reminders';

export interface NativeReminderContext {
  profileId: string; person: string;
  /** True while this profile's session is open and its writer. Visibility is not asked: the list is handed over as the app goes to the background. */
  active(): boolean;
  snapshot(): Snapshot | null;
  clock(): Clock;
  access(snapshot: Snapshot): CalendarAccess;
  /** A fresh copy of the profile's reminder-id key; the planner zeroes it after use. */
  idKey(): Uint8Array;
}
export interface NativeReminderSyncPorts {
  scheduled: ScheduledReminders;
  /** The generic words the native side may hold (spec 14 §6): never a title or a name. */
  text(): GenericReminderText;
  onError?(error: unknown): void;
  /** Desktop: the shell can hold the list while its notification service is missing (the permission then reads `unsupported`) and shows it once the service is back, so a missing service is not a reason to clear or to stop handing over; only consent off and removal clear. Android has no such state: a permission that is not granted clears. */
  keepWhileServiceMissing?: boolean;
}
export interface NativeReminderSync {
  /** Hands the native side the next 14 days, or clears it without consent or permission (on the desktop a missing service is not a withdrawn permission: `keepWhileServiceMissing`). A context that is not active leaves the native list as it is: lock and background are not a reason to cancel. */
  update(context: NativeReminderContext, preferences: ReminderPreferences, permission: ReminderPermission): ReminderPlan;
  /** The last hand-over before the session closes, from the last context; nothing happens once the session is gone. */
  handOver(permission: ReminderPermission): ReminderPlan | null;
  /** Cancels everything the profile has scheduled (consent off, profile forgotten). */
  clear(profile: string): void;
  forget(): void;
  settled(): Promise<void>;
}
const EMPTY: ReminderPlan = { items: [], issues: [] };
const signature = (items: readonly ScheduledReminderItem[]): string => items.map((item) => `${item.id}@${item.at}`).join(',');

/** Reuses the one planner, over 14 days, and passes the native side the port's items. The hand-over is skipped when the list is unchanged since the last one. */
export function createNativeReminderSync(ports: NativeReminderSyncPorts): NativeReminderSync {
  const usable = (permission: ReminderPermission): boolean => permission === 'granted' || (ports.keepWhileServiceMissing === true && permission === 'unsupported');
  let sent = new Map<string, string>();
  let last: { context: NativeReminderContext; preferences: ReminderPreferences } | null = null;
  const enqueue = (profile: string, key: string, work: () => Promise<void>): void => {
    // The queue is shared by the whole page, so order holds across sessions and against `clear` (a failed call is reported, and asked again when the plan next changes).
    void serialNativeReminderWork(work).catch((error) => { sent.delete(profile); try { ports.onError?.(error); } catch { /* A failing report must not stop the next hand-over. */ } });
    sent.set(profile, key);
  };
  const clear = (profile: string): void => {
    // A cleared profile is not handed over again by the last hand-over of the session (`handOver`, at a lock) until an `update` brings consent back: consent off, then a lock before the save is done, must not re-arm.
    if (last && last.context.profileId === profile) last = { context: last.context, preferences: { ...last.preferences, enabled: false } };
    if (sent.get(profile) !== 'clear') enqueue(profile, 'clear', () => ports.scheduled.clear(profile));
  };
  const run = (context: NativeReminderContext, preferences: ReminderPreferences): ReminderPlan => {
    const snap = context.active() ? context.snapshot() : null;
    if (!snap) return EMPTY;
    const idKey = context.idKey();
    let plan: ReminderPlan;
    try { plan = reminderPlan(snap, context.person, context.clock(), preferences, context.access(snap), { idKey, horizonSec: NATIVE_REMINDER_HORIZON_SEC, limit: NATIVE_REMINDER_PLAN_LIMIT }); } finally { idKey.fill(0); }
    // Too many to plan: keep what the native side has, and report the issue.
    if (plan.items.length === 0 && plan.issues.some((issue) => issue.code === 'limit-exceeded')) return plan;
    const text = ports.text();
    const items = plan.items.map((item) => toScheduledItem(item, text));
    const key = signature(items);
    if (sent.get(context.profileId) !== key) enqueue(context.profileId, key, () => ports.scheduled.replaceAll(context.profileId, items));
    return plan;
  };
  return {
    update(context, preferences, permission) {
      last = { context, preferences: { ...preferences } };
      if (!preferences.enabled || !usable(permission)) { clear(context.profileId); return EMPTY; }
      return run(context, preferences);
    },
    handOver(permission) {
      if (!last || !last.preferences.enabled || !usable(permission)) return null;
      return run(last.context, last.preferences);
    },
    clear,
    forget() { last = null; },
    settled: settledNativeReminderWork,
  };
}
