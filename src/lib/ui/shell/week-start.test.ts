import { describe, expect, it } from 'vitest';
import { memoryDeviceDb } from '../../app/device-db-memory';
import { DEFAULT_WEEK_START, parseWeekStart, readWeekStart, WEEK_DAYS, WEEK_START_KEY, writeWeekStart } from './week-start';

describe('the week-start device setting (spec 05 §4, 08 §3)', () => {
  it('is Monday until set, and reads back what was saved', async () => {
    const db = memoryDeviceDb();
    expect(await readWeekStart(db)).toBe(DEFAULT_WEEK_START);
    await writeWeekStart(db, 0);
    expect(await db.setting(WEEK_START_KEY)).toBe('0');
    expect(await readWeekStart(db)).toBe(0);
    await writeWeekStart(db, 6);
    expect(await readWeekStart(db)).toBe(6);
  });

  it('refuses a day that is not 0 to 6, and reads a damaged value as Monday', async () => {
    const db = memoryDeviceDb();
    for (const bad of [-1, 7, 1.5, NaN]) await expect(writeWeekStart(db, bad)).rejects.toThrow();
    for (const raw of ['7', '-1', 'monday', '', ' ', '1.5', null]) expect(parseWeekStart(raw)).toBe(1);
    expect(parseWeekStart('3')).toBe(3);
  });

  it('offers the week from Monday, Sunday last', () => {
    expect(WEEK_DAYS).toEqual([1, 2, 3, 4, 5, 6, 0]);
  });
});
