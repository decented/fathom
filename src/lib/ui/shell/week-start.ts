import type { DeviceDb } from '../../app/device-db';

// The week-start device setting (spec 05 §4 "week start", 08 §3: "This week" is the calendar week starting on Monday, or on the day the device setting names). It is the
// day number the views take as `weekStartsOn`: 0 = Sunday .. 6 = Saturday. A device setting, so it is this device's and is not synced.

export const WEEK_START_KEY = 'week-start';
/** Monday, the en-GB week. */
export const DEFAULT_WEEK_START = 1;

export type WeekDay = 0 | 1 | 2 | 3 | 4 | 5 | 6;
export const WEEK_DAYS: readonly WeekDay[] = [1, 2, 3, 4, 5, 6, 0];

/** A saved value as a day, or the default for anything that is not a day number 0 to 6. */
export function parseWeekStart(raw: string | null): WeekDay {
  const n = raw === null || raw.trim() === '' ? NaN : Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 6 ? (n as WeekDay) : DEFAULT_WEEK_START;
}

export async function readWeekStart(db: Pick<DeviceDb, 'setting'>): Promise<WeekDay> {
  return parseWeekStart(await db.setting(WEEK_START_KEY));
}

export async function writeWeekStart(db: Pick<DeviceDb, 'putSetting'>, day: number): Promise<void> {
  if (!Number.isInteger(day) || day < 0 || day > 6) throw new Error('week start: a day from 0 (Sunday) to 6 (Saturday)');
  await db.putSetting(WEEK_START_KEY, String(day));
}
