import { Capacitor, registerPlugin } from '@capacitor/core';
import type { DeviceDb } from '../../app/device-db';
import { useNativeReminderStart, useNativeReminderTimers } from '../../app/native-reminder-queue';
import type { Notifications, ReminderPermission } from '../../app/reminders-scheduler';
import type { GenericReminderText, ScheduledChannel, ScheduledReminders } from '../../app/scheduled-reminders';
import { m } from '../../paraglide-android/messages.js';
import { clearRemindersOnRemoval as clearOnRemoval, dropReminderLeftovers as dropLeftovers, genericReminderText, openedPath, toNativeItem, type NativeReminderItem } from '../native-reminders';

// Kept here so the Android code and its tests find them where they always were.
export { genericReminderText, toNativeItem };
export type { NativeReminderItem };

// The page's one native queue times each call out (spec 14 §4); its timers are the runtime's, handed over here because the app layer holds none.
useNativeReminderTimers({ schedule: (ms, fn) => { const handle = setTimeout(fn, ms); return () => clearTimeout(handle); } });
// The plugin registers every profile's alarms again on its worker at each start, ahead of every call of the page. `status` queues behind that, so the page's first queued call waits for it and its
// ten seconds do not count the time spent behind the registration. Without the plugin (a plain browser) it fails at once and holds nothing up.
useNativeReminderStart(() => androidReminders().status());

/** What the FathomReminders plugin takes (android/app/src/main/java/org/fathom/trial/FathomRemindersPlugin.kt). */
/** `exactAlarmsSettable`: the system has an "Alarms & reminders" page the person can use for this app. True only on Android 12 and 12L (API 31 and 32); from 13 the permission is granted at install and has no switch. */
export interface NativeReminderStatus { notifications: 'granted' | 'denied' | 'prompt'; exactAlarms: boolean; exactAlarmsSettable: boolean }
export interface NativeChannelLabels { calendar: string; deadlines: string; log: string }
export interface AndroidReminders {
  status(): Promise<NativeReminderStatus>;
  /** Shows the system permission prompt (Android 13 and later). Only the Settings action calls this. */
  requestNotifications(): Promise<NativeReminderStatus>;
  replaceAll(args: { profile: string; items: NativeReminderItem[]; labels: NativeChannelLabels }): Promise<{ scheduled: number; waiting: number; exactAlarms: boolean }>;
  clear(args: { profile: string }): Promise<void>;
  /** Drops every stored profile not in the list. The native side refuses a list that is missing or malformed and drops nothing. */
  keepProfiles(args: { profiles: string[] }): Promise<void>;
  openSettings(args: { page: 'notifications' | 'alarms' }): Promise<void>;
  /** The path of a tapped notification, once; null when there is none. */
  takeOpenPath(): Promise<{ path: string | null }>;
}

// The channel names are Android's own (notification channels); the generic words, `toNativeItem` and the removal wiring are shared with the desktop (../native-reminders).
const text = (id: 'reminder.channel.calendar' | 'reminder.channel.deadlines' | 'reminder.channel.log'): string => (m[id] as () => string)();
export const channelLabels = (): NativeChannelLabels => ({ calendar: text('reminder.channel.calendar'), deadlines: text('reminder.channel.deadlines'), log: text('reminder.channel.log') });

export function androidScheduledReminders(native: Pick<AndroidReminders, 'replaceAll' | 'clear' | 'keepProfiles'>, generic: () => GenericReminderText = genericReminderText, labels: () => NativeChannelLabels = channelLabels): ScheduledReminders {
  return {
    async replaceAll(profile, items) { const words = generic(); await native.replaceAll({ profile, items: items.map((item) => toNativeItem(item, words)), labels: labels() }); },
    async clear(profile) { await native.clear({ profile }); },
    async keepOnly(profiles) { await native.keepProfiles({ profiles: [...profiles] }); },
  };
}

export interface AndroidNotifications extends Notifications {
  /** Asks the plugin for the current state; `permission()` answers from the last one. */
  refresh(): Promise<NativeReminderStatus>;
  exactAlarms(): boolean | null;
  /** Whether the system has a page where the person can allow exact alarms for the app; null until the plugin has answered. */
  exactAlarmsSettable(): boolean | null;
}
/** Native alarms deliver every notification, so `show` does nothing here: the page's own timers are not used on this target and one reminder never shows twice. */
export function androidNotifications(native: Pick<AndroidReminders, 'status' | 'requestNotifications'>): AndroidNotifications {
  let status: NativeReminderStatus | null = null;
  const permission = (): ReminderPermission => status === null ? 'unsupported' : status.notifications === 'prompt' ? 'default' : status.notifications;
  return {
    permission,
    exactAlarms: () => status?.exactAlarms ?? null,
    exactAlarmsSettable: () => status?.exactAlarmsSettable ?? null,
    async refresh() { status = await native.status(); return status; },
    async requestPermission() { status = await native.requestNotifications(); return permission(); },
    show: () => () => undefined,
  };
}

let plugin: AndroidReminders | null = null;
export function androidReminders(): AndroidReminders {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') throw Object.assign(new Error('Android runtime required'), { name: 'NotSupported' });
  return plugin ??= registerPlugin<AndroidReminders>('FathomReminders');
}
export { openedPath };

/** A forgotten profile, or a re-key that retires one, cancels what it had scheduled (spec 14 §4): see the shared wiring. */
export function clearRemindersOnRemoval(db: DeviceDb, scheduled: () => Pick<ScheduledReminders, 'clear'> = () => androidScheduledReminders(androidReminders())): DeviceDb { return clearOnRemoval(db, scheduled); }

/** At start: the native side drops every stored reminder list whose profile is not on this device any more: see the shared wiring. */
export function dropReminderLeftovers(db: Pick<DeviceDb, 'profiles'>, scheduled: () => Pick<ScheduledReminders, 'keepOnly'> = () => androidScheduledReminders(androidReminders())): Promise<void> { return dropLeftovers(db, scheduled); }
