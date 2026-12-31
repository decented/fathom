import type { DeviceDb } from '../app/device-db';
import { serialNativeReminderWork } from '../app/native-reminder-queue';
import { CHANNEL_OPEN_PATH, isScheduledOpenPath, type GenericReminderText, type ScheduledChannel, type ScheduledReminderItem, type ScheduledReminders } from '../app/scheduled-reminders';
import { "reminder.native.title" as nativeTitle, "reminder.native.body" as nativeBody } from '../paraglide-android/messages.js';

// What the native sides of the reminders share (spec 14 §3 `ScheduledReminders`, §4, §6): the Android plugin and the desktop shell both hold only an opaque id, a time, a channel, the generic words and
// the channel's fixed screen, and both are reached through the page's one native queue. Only the Android and desktop builds load this module (each caller imports it dynamically inside a branch that
// compares the build target inline).

/** What a native side takes for one reminder: android/…/FathomRemindersPlugin.kt and src-tauri/src/reminders.rs (`Incoming`) check exactly these fields. */
export interface NativeReminderItem { id: string; at: number; channel: ScheduledChannel; title: string; body: string; path: string }

// These words do not vary with a person's style: the native side holds one fixed text for every profile. They live in the platform catalogue, which no web build loads.
// The two messages are imported by name, never through the `m` namespace indexed by id: a dynamic `m[id]` keeps the whole platform catalogue, and this module is in the desktop build too,
// which must not carry the Android-only wording (the same-phone link's `mysignet.app`, `where.signetLink`).
/** The only words the native side may hold or show (spec 14 §6), through the same message system as the rest of the app. */
export const genericReminderText = (): GenericReminderText => ({ title: nativeTitle(), body: nativeBody() });

/** THE PRIVACY BOUNDARY (the default under M5 question 3). Builds what crosses to the native side and is stored there: the opaque id, the time, the channel, the generic text and the
 * fixed open path of the channel. Nothing else of the port's item is read, so no title, name, entry id or link can follow it, whatever a caller puts in the item. */
export function toNativeItem(item: ScheduledReminderItem, generic: GenericReminderText): NativeReminderItem {
  const channel: ScheduledChannel = item.channel === 'deadlines' || item.channel === 'log' ? item.channel : 'calendar';
  if (!/^[0-9a-f]{64}$/.test(item.id) || !Number.isSafeInteger(item.at)) throw new RangeError('Invalid scheduled reminder');
  return { id: item.id, at: item.at, channel, title: generic.title, body: generic.body, path: CHANNEL_OPEN_PATH[channel] };
}

export const openedPath = (value: { path: string | null }): string | null => isScheduledOpenPath(value.path) ? value.path : null;

/** A forgotten profile, or a re-key that retires one, cancels what it had scheduled (spec 14 §4). A profile leaves the list by `DeviceDb.removeProfile`, or by `addProfile` of the one that takes its place, so this one wrap covers them all. The cancel goes through the
 * page's one native queue, so no hand-over still in line can land after it, and comes first; its failure does not stop the removal: deleting a profile's data matters more than one leftover generic reminder,
 * which the sweep at the next start drops. */
export function clearRemindersOnRemoval(db: DeviceDb, scheduled: () => Pick<ScheduledReminders, 'clear'>): DeviceDb {
  const cancel = async (id: string): Promise<void> => { try { await serialNativeReminderWork(() => scheduled().clear(id)); } catch { /* see above */ } };
  return { ...db, async removeProfile(id) {
    await cancel(id);
    await db.removeProfile(id);
  }, async addProfile(row) {
    for (const gone of row.replaced ?? []) await cancel(gone.id);
    return db.addProfile(row);
  } };
}

/** At start: the native side drops every stored reminder list whose profile is not on this device any more. The list is sent only after the registry was read successfully, and what the native side
 * is not given (a failed read, something that is not a list) it does not touch, so a read that goes wrong can never wipe a real profile's reminders. Failures are dropped: the next start tries again. */
export async function dropReminderLeftovers(db: Pick<DeviceDb, 'profiles'>, scheduled: () => Pick<ScheduledReminders, 'keepOnly'>): Promise<void> {
  try {
    // The registry is read inside the queue, so every hand-over already asked for belongs to a profile this read sees.
    await serialNativeReminderWork(async () => {
      const rows = await db.profiles();
      if (!Array.isArray(rows) || !rows.every((row) => typeof row?.id === 'string')) return;
      await scheduled().keepOnly(rows.map((row) => row.id));
    });
  } catch { /* see above */ }
}
