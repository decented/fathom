import { type DeviceDb, lastExportKey, reminderDismissedKey, reminderOffKey } from '../../app/device-db';

// Backup reminders are in-app prompts, separate from scheduled event notifications. They share
// the device settings recorded by manual and automatic exports (spec 05 §9, 15 §2).

// Each person exports their own data, so the three keys are per profile (spec 05 §4): `<name>:<profile id>`, and a second profile on a shared device has its own reminder.

// The three key builders live in app/device-db.ts, where a re-key carries them to the new profile (spec 15 §4).
export { lastExportKey, reminderDismissedKey, reminderOffKey };

export const WEEK_SEC = 7 * 24 * 60 * 60;

type Reader = Pick<DeviceDb, 'setting'>;
type Writer = Pick<DeviceDb, 'putSetting'>;

export interface ExportState {
  lastExportAt: number | null;
  dismissedAt: number | null;
  off: boolean;
}

/** A setting as seconds; anything that is not a plain non-negative whole number counts as nothing saved. */
function seconds(raw: string | null): number | null {
  if (raw === null || !/^\d{1,15}$/.test(raw)) return null;
  const at = Number(raw);
  // The view formats a four-digit year. A corrupt value must not break Today or Backup.
  return at <= 253_402_300_799 ? at : null;
}

export async function readExportState(db: Reader, profileId: string): Promise<ExportState> {
  const [last, dismissed, off] = await Promise.all([db.setting(lastExportKey(profileId)), db.setting(reminderDismissedKey(profileId)), db.setting(reminderOffKey(profileId))]);
  return { lastExportAt: seconds(last), dismissedAt: seconds(dismissed), off: off === '1' };
}

/** "Not now": the next interval starts at dismissal. */
export const dismissReminder = (db: Writer, profileId: string, nowSec: number): Promise<void> => db.putSetting(reminderDismissedKey(profileId), String(Math.max(0, Math.floor(nowSec))));

/** On or off (spec 05 §9 "can be turned off"). Turning it on clears nothing else: a recent dismissal still holds it back until the interval is over. */
export const setReminderOff = (db: Writer, profileId: string, off: boolean): Promise<void> => db.putSetting(reminderOffKey(profileId), off ? '1' : null);

export interface DueInput extends ExportState {
  nowSec: number;
  /** The signed time of the person's earliest entry, null with none (`TodayView.firstEntryAt`). */
  firstEntryAt: number | null;
  /** The storage mode (spec 01 §3). Weekly on one device, monthly in modes 2 and 3 (05 §9). */
  mode: 1 | 2 | 3;
  role: 'adult' | 'guardian' | 'child';
}

// The settings are instants. Keep their UTC time and clamp a missing day to the last day
// of the following month, including leap years. Changing the device zone never restarts the wait.
function nextMonth(at: number): number {
  const next = new Date(at * 1000);
  const day = next.getUTCDate();
  next.setUTCMonth(next.getUTCMonth() + 2, 0);
  next.setUTCDate(Math.min(day, next.getUTCDate()));
  return next.getTime() / 1000;
}

export function exportReminderDue(i: DueInput): boolean {
  if (i.role === 'child' || i.off || i.firstEntryAt === null) return false;
  const latest = Math.max(i.firstEntryAt, i.lastExportAt ?? 0, i.dismissedAt ?? 0);
  return i.nowSec >= (i.mode === 1 ? latest + WEEK_SEC : nextMonth(latest));
}
