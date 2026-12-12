import type { ReminderItem } from './reminders';

/** Reminders that fire while the app is closed (spec 14 §3 `ScheduledReminders`). Beside `Notifications`, which only shows a notification while the page runs. */
export type ScheduledChannel = 'calendar' | 'deadlines' | 'log';
export interface ScheduledReminderItem {
  /** Opaque: the planner's delivery id, an HMAC (under the profile's own key) of the viewer, the entry and the time. */
  id: string;
  /** Absolute time, in milliseconds since the epoch. */
  at: number;
  channel: ScheduledChannel;
  title: string;
  body: string;
  /** An in-app path opened after unlock. */
  openPath: string;
}
export interface ScheduledReminders {
  /** Replaces everything this profile has scheduled with `items`, cancelling what is no longer in the list. */
  replaceAll(profile: string, items: readonly ScheduledReminderItem[]): Promise<void>;
  /** Cancels and forgets everything this profile has scheduled. */
  clear(profile: string): Promise<void>;
  /** Cancels and forgets every profile that is not in `profiles`: the sweep for what a failed `clear` left behind. Callers pass the complete registry or nothing. */
  keepOnly(profiles: readonly string[]): Promise<void>;
}
export interface GenericReminderText { title: string; body: string }

/** The paths a notification may open. They name a screen, never an entry (spec 14 §6): the person finds the item after unlock. */
export const CHANNEL_OPEN_PATH: Readonly<Record<ScheduledChannel, string>> = { calendar: '/calendar', deadlines: '/calendar', log: '/log' };
export const SCHEDULED_OPEN_PATHS: ReadonlySet<string> = new Set(Object.values(CHANNEL_OPEN_PATH));
export const isScheduledOpenPath = (value: unknown): value is string => typeof value === 'string' && SCHEDULED_OPEN_PATHS.has(value);

/** The planner's item as the port takes it. Only the opaque id, the time and the kind of item are read from the planner's item; its summary, owner, entry id and link are never looked at. */
export function toScheduledItem(item: ReminderItem, text: GenericReminderText): ScheduledReminderItem {
  const channel: ScheduledChannel = item.kind === 'deadline' ? 'deadlines' : 'calendar';
  return { id: item.id, at: item.at * 1000, channel, title: text.title, body: text.body, openPath: CHANNEL_OPEN_PATH[channel] };
}
