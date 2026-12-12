/**
 * What Settings says about exact alarms (docs/m5-android-reminders.md). Only a refusal is worth a note. The system page for the permission exists only on Android 12 and 12L (API 31 and 32); from
 * Android 13 the permission is granted at install, so a refusal there (a device that still turns exact alarms down) offers the person no page to open and no promise that one exists.
 */
export type ExactAlarmNotice = 'none' | 'late' | 'lateWithPage';
export function exactAlarmNotice(exactAlarms: boolean | null, settable: boolean | null): ExactAlarmNotice {
  if (exactAlarms !== false) return 'none';
  return settable === true ? 'lateWithPage' : 'late';
}
