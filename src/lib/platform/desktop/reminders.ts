import type { DeviceDb } from '../../app/device-db';
import { useNativeReminderTimers } from '../../app/native-reminder-queue';
import type { Notifications, ReminderPermission } from '../../app/reminders-scheduler';
import type { GenericReminderText, ScheduledReminders } from '../../app/scheduled-reminders';
import { clearRemindersOnRemoval as clearOnRemoval, dropReminderLeftovers as dropLeftovers, genericReminderText, toNativeItem, type NativeReminderItem } from '../native-reminders';
import { tauriInvoke } from './vault';

/** Reminders through the desktop shell (spec 14 §3 `ScheduledReminders` and `Notifications`, §4, §5; plan M5 task 6; src-tauri/src/reminders.rs). The shell keeps the list and shows the notification, with the
 * generic words only, over the system's notification service; this page hands it the next 14 days. No command takes a path: a click carries one of the three fixed screens, and the page asks for it after unlock.
 * Only the desktop build loads this module. */

// The page's one native queue times each call out (spec 14 §4); its timers are the runtime's, handed over here because the app layer holds none. The shell answers at once, so there is no start gate.
useNativeReminderTimers({ schedule: (ms, fn) => { const handle = setTimeout(fn, ms); return () => clearTimeout(handle); } });

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

export interface DesktopReminderStatus { available: boolean }
/** What the shell takes (`reminders_*` in src-tauri/src/main.rs). */
export interface DesktopReminders {
  status(): Promise<DesktopReminderStatus>;
  replaceAll(args: { profile: string; items: NativeReminderItem[] }): Promise<void>;
  clear(args: { profile: string }): Promise<void>;
  /** Drops every stored profile not in the list. The shell refuses a list that is missing or malformed and drops nothing. */
  keepProfiles(args: { profiles: string[] }): Promise<void>;
  /** The path of a clicked notification, once; null when there is none. */
  takeOpenPath(): Promise<{ path: string | null }>;
}

/** The shell's reminders over its IPC entry. */
export function desktopRemindersOver(invoke: Invoke): DesktopReminders {
  return {
    async status() {
      const status = await invoke('reminders_status') as { available?: unknown } | null;
      if (!status || typeof status.available !== 'boolean') throw new TypeError('Invalid reminder status');
      return { available: status.available };
    },
    async replaceAll({ profile, items }) { await invoke('reminders_replace_all', { profile, items }); },
    async clear({ profile }) { await invoke('reminders_clear', { profile }); },
    async keepProfiles({ profiles }) { await invoke('reminders_keep_only', { profiles }); },
    async takeOpenPath() {
      const taken = await invoke('reminders_take_open_path') as { path?: unknown } | null;
      return { path: typeof taken?.path === 'string' ? taken.path : null };
    },
  };
}

let shell: DesktopReminders | null = null;
/** The shell's reminders, or a `NotSupported` error outside the desktop shell. */
export function desktopReminders(win: Window = window): DesktopReminders { return shell ??= desktopRemindersOver(tauriInvoke(win)); }

export function desktopScheduledReminders(native: Pick<DesktopReminders, 'replaceAll' | 'clear' | 'keepProfiles'>, generic: () => GenericReminderText = genericReminderText): ScheduledReminders {
  return {
    async replaceAll(profile, items) { const words = generic(); await native.replaceAll({ profile, items: items.map((item) => toNativeItem(item, words)) }); },
    async clear(profile) { await native.clear({ profile }); },
    async keepOnly(profiles) { await native.keepProfiles({ profiles: [...profiles] }); },
  };
}

export interface DesktopNotifications extends Notifications {
  /** Asks the shell for the current state; `permission()` answers from the last one. */
  refresh(): Promise<DesktopReminderStatus>;
  /** Exact alarms are an Android notion; the host reads the same field from both. */
  exactAlarms(): null;
  exactAlarmsSettable(): null;
}
/** Linux asks for no permission: a notification service on the session bus is all it needs. So the permission is 'granted' when the shell can show a notification and 'unsupported' when it cannot (no bus or no service,
 * and every other system for now). The shell shows every notification, so `show` does nothing here: the page's own timers are not used on this target and one reminder never shows twice. */
export function desktopNotifications(native: Pick<DesktopReminders, 'status'>): DesktopNotifications {
  let status: DesktopReminderStatus | null = null;
  const permission = (): ReminderPermission => status?.available ? 'granted' : 'unsupported';
  return {
    permission,
    exactAlarms: () => null,
    exactAlarmsSettable: () => null,
    async refresh() { status = await native.status(); return status; },
    async requestPermission() { status = await native.status(); return permission(); },
    show: () => () => undefined,
  };
}

/** A forgotten profile cancels what it had scheduled (spec 14 §4): see the shared wiring. */
export function clearRemindersOnRemoval(db: DeviceDb, scheduled: () => Pick<ScheduledReminders, 'clear'> = () => desktopScheduledReminders(desktopReminders())): DeviceDb { return clearOnRemoval(db, scheduled); }

/** At start: the shell drops every stored reminder list whose profile is not on this device any more: see the shared wiring. */
export function dropReminderLeftovers(db: Pick<DeviceDb, 'profiles'>, scheduled: () => Pick<ScheduledReminders, 'keepOnly'> = () => desktopScheduledReminders(desktopReminders())): Promise<void> { return dropLeftovers(db, scheduled); }

export { genericReminderText };
