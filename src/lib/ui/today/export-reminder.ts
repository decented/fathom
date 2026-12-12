import { type DeviceDb, lastExportKey, reminderDismissedKey, reminderOffKey } from '../../app/device-db';

// The export reminder (spec 15 §2: "export reminder after the first week of entries"; 05 §1 mode 1: "Fathom reminds people to make one"; 05 §9: weekly in
// mode 1, "can be turned off"). The state lives in the device settings (spec 05 §4), as decimal seconds or the text '1', so Settings (Task 19) and
// the export (Task 20) read and write the same keys: Task 20 writes `lastExportKey(profileId)` after a verified export; Task 19's Backup section switches the
// reminder back on with `setReminderOff(db, profileId, false)`.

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
  return raw !== null && /^\d{1,15}$/.test(raw) ? Number(raw) : null;
}

export async function readExportState(db: Reader, profileId: string): Promise<ExportState> {
  const [last, dismissed, off] = await Promise.all([db.setting(lastExportKey(profileId)), db.setting(reminderDismissedKey(profileId)), db.setting(reminderOffKey(profileId))]);
  return { lastExportAt: seconds(last), dismissedAt: seconds(dismissed), off: off === '1' };
}

/** "Not now": the reminder comes back a week later. */
export const dismissReminder = (db: Writer, profileId: string, nowSec: number): Promise<void> => db.putSetting(reminderDismissedKey(profileId), String(Math.max(0, Math.floor(nowSec))));

/** On or off (spec 05 §9 "can be turned off"). Turning it on clears nothing else: a recent "not now" still holds it back until its week is over. */
export const setReminderOff = (db: Writer, profileId: string, off: boolean): Promise<void> => db.putSetting(reminderOffKey(profileId), off ? '1' : null);

export interface DueInput extends ExportState {
  nowSec: number;
  /** The signed time of the person's earliest entry, null with none (`TodayView.firstEntryAt`). */
  firstEntryAt: number | null;
  /** The storage mode (spec 01 §3). Modes 2 and 3 remind monthly (05 §9) and arrive with sync (M4); only mode 1 is shown here. */
  mode: 1 | 2 | 3;
  role: 'adult' | 'guardian' | 'child';
}

/**
 * Whether to show the reminder now: mode 1, an adult or guardian (spec 05 §9 "reminds a guardian"; a child never holds the export header), not
 * turned off, at least a week since the first entry, and at least a week since the later of the last export and the last "not now".
 */
export function exportReminderDue(i: DueInput): boolean {
  if (i.mode !== 1 || i.role === 'child' || i.off || i.firstEntryAt === null) return false;
  if (i.nowSec < i.firstEntryAt + WEEK_SEC) return false;
  const last = Math.max(i.lastExportAt ?? 0, i.dismissedAt ?? 0);
  return last === 0 || i.nowSec >= last + WEEK_SEC;
}
