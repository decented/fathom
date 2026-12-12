import { describe, expect, it } from 'vitest';
import { memoryDeviceDb } from '../../app/device-db-memory';
import { dismissReminder, exportReminderDue, lastExportKey, readExportState, reminderOffKey, setReminderOff, WEEK_SEC } from './export-reminder';

const DAY = 86_400;
const base = { lastExportAt: null, dismissedAt: null, off: false, mode: 1 as const, role: 'adult' as const, firstEntryAt: 1_000_000, nowSec: 1_000_000 + 8 * DAY };

describe('the export reminder (spec 15 §2, 05 §1, 05 §9)', () => {
  it('waits for the first week of entries, then shows', () => {
    expect(exportReminderDue({ ...base, nowSec: 1_000_000 + 6 * DAY })).toBe(false);
    expect(exportReminderDue({ ...base, nowSec: 1_000_000 + WEEK_SEC })).toBe(true);
  });
  it('never shows before there is an entry', () => {
    expect(exportReminderDue({ ...base, firstEntryAt: null })).toBe(false);
  });
  it('comes back a week after an export and a week after "not now", whichever is later', () => {
    expect(exportReminderDue({ ...base, lastExportAt: base.nowSec - 2 * DAY })).toBe(false);
    expect(exportReminderDue({ ...base, lastExportAt: base.nowSec - 7 * DAY })).toBe(true);
    expect(exportReminderDue({ ...base, dismissedAt: base.nowSec - DAY })).toBe(false);
    expect(exportReminderDue({ ...base, lastExportAt: base.nowSec - 20 * DAY, dismissedAt: base.nowSec - 3 * DAY })).toBe(false);
    expect(exportReminderDue({ ...base, lastExportAt: base.nowSec - 3 * DAY, dismissedAt: base.nowSec - 20 * DAY })).toBe(false);
  });
  it('can be turned off, never shows to a child, and is for mode 1', () => {
    expect(exportReminderDue({ ...base, off: true })).toBe(false);
    expect(exportReminderDue({ ...base, role: 'child' })).toBe(false);
    expect(exportReminderDue({ ...base, role: 'guardian' })).toBe(true);
    expect(exportReminderDue({ ...base, mode: 2 })).toBe(false);
  });
});

describe('the reminder state in the device settings (per profile, spec 05 §4)', () => {
  it('reads nothing saved as a fresh state and ignores junk', async () => {
    const db = memoryDeviceDb();
    expect(await readExportState(db, 'ann')).toEqual({ lastExportAt: null, dismissedAt: null, off: false });
    await db.putSetting(lastExportKey('ann'), 'yesterday');
    expect((await readExportState(db, 'ann')).lastExportAt).toBeNull();
  });
  it('round-trips the last export, "not now" and off', async () => {
    const db = memoryDeviceDb();
    await db.putSetting(lastExportKey('ann'), '1760000000');
    await dismissReminder(db, 'ann', 1_760_100_000.9);
    await setReminderOff(db, 'ann', true);
    expect(await readExportState(db, 'ann')).toEqual({ lastExportAt: 1_760_000_000, dismissedAt: 1_760_100_000, off: true });
    await setReminderOff(db, 'ann', false);
    expect(await db.setting(reminderOffKey('ann'))).toBeNull();
  });
  it('gives a second profile on the device its own reminder', async () => {
    const db = memoryDeviceDb();
    await db.putSetting(lastExportKey('ann'), '1760000000');
    await dismissReminder(db, 'ann', 1_760_100_000);
    await setReminderOff(db, 'ann', true);
    expect(await readExportState(db, 'ben')).toEqual({ lastExportAt: null, dismissedAt: null, off: false });
    await setReminderOff(db, 'ben', true);
    await setReminderOff(db, 'ann', false);
    expect((await readExportState(db, 'ben')).off).toBe(true);
    expect((await readExportState(db, 'ann')).off).toBe(false);
  });
});
