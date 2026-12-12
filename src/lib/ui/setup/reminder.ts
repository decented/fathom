import type { DeviceDb } from '../../app/device-db';

// The reminder to disconnect Fathom in My Signet (spec 01 §4 "Resuming, in detail": kept until it has been shown once; 17 S10). Fathom cannot end the
// Signet connection of a setup it removed, so it tells the person which one to disconnect (the short npub of the removed device key). It is saved in the
// device settings the moment the setup is removed, so a reload, a restart, or a screen that changes under the person never loses it; the shell shows it on the
// next screen and keeps it there until the person has read it and dismissed it.

/** The device setting that holds the short npubs still to be shown (a JSON array of strings). */
export const REMINDER_KEY = 'disconnect-reminder';

type Settings = Pick<DeviceDb, 'setting' | 'putSetting'>;

/** A saved reminder that says an old connection was dropped (a new pairing replaces it, spec 01 §2), not that a set-up was removed. */
const OLD_CONNECTION = 'old:';
export const oldConnectionReminder = (shortNpub: string): string => OLD_CONNECTION + shortNpub;
/** A saved reminder that names no connection: a set-up was removed and Fathom could not read which one it left. */
export const UNNAMED_CONNECTION = 'unnamed';
/** What a saved reminder says. */
export const reminderView = (saved: string): { oldConnection: boolean; npub: string | null } =>
  saved === UNNAMED_CONNECTION ? { oldConnection: false, npub: null } : saved.startsWith(OLD_CONNECTION) ? { oldConnection: true, npub: saved.slice(OLD_CONNECTION.length) } : { oldConnection: false, npub: saved };

/** The short npubs waiting to be shown, oldest first. Anything unreadable counts as nothing saved. */
export async function readReminders(db: Pick<DeviceDb, 'setting'>): Promise<string[]> {
  const raw = await db.setting(REMINDER_KEY);
  if (raw === null) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** Saves one more reminder (once per npub). Returns the list now saved. */
export async function addReminder(db: Settings, shortNpub: string): Promise<string[]> {
  const all = await readReminders(db);
  if (!all.includes(shortNpub)) all.push(shortNpub);
  await db.putSetting(REMINDER_KEY, JSON.stringify(all));
  return all;
}

/** Drops the reminders that were shown (a reminder added while they were on screen stays). Returns the list now saved. */
export async function dismissReminders(db: Settings, shown: readonly string[]): Promise<string[]> {
  const rest = (await readReminders(db)).filter((x) => !shown.includes(x));
  await db.putSetting(REMINDER_KEY, rest.length === 0 ? null : JSON.stringify(rest));
  return rest;
}
