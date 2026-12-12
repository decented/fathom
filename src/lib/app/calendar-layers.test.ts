import { describe, expect, it } from 'vitest';
import { carriedSettingKeys, calendarLayersKey, profileSettingKeys, removedWithProfileKeys } from './device-db';
import { memoryDeviceDb } from './device-db-memory';
import { HIDDEN_MAX, hiddenCalendars, setCalendarShown, withoutHidden } from './calendar-layers';

const id = (n: number) => n.toString(16).padStart(32, '0');

describe('named calendar layers on one profile (spec 09 §14)', () => {
  it('shows every calendar by default, and keeps nothing for a profile that hid none', async () => {
    const db = memoryDeviceDb();
    expect((await hiddenCalendars(db, 'p1')).size).toBe(0);
    await setCalendarShown(db, 'p1', id(1), true);
    expect(await db.setting(calendarLayersKey('p1'))).toBeNull();
  });
  it('hides and shows one calendar at a time, per profile', async () => {
    const db = memoryDeviceDb();
    await setCalendarShown(db, 'p1', id(1), false);
    await setCalendarShown(db, 'p1', id(2), false);
    await setCalendarShown(db, 'p2', id(3), false);
    expect([...await hiddenCalendars(db, 'p1')]).toEqual([id(1), id(2)]);
    expect([...await hiddenCalendars(db, 'p2')]).toEqual([id(3)]);
    await setCalendarShown(db, 'p1', id(1), true);
    expect([...await hiddenCalendars(db, 'p1')]).toEqual([id(2)]);
    await setCalendarShown(db, 'p1', id(2), true);
    expect(await db.setting(calendarLayersKey('p1'))).toBeNull();
  });
  it('reads defensively: a value that does not parse hides nothing', async () => {
    const db = memoryDeviceDb();
    for (const bad of ['not json', '[]', '{"v":1}', '{"v":1,"hidden":"x"}', 'null']) {
      await db.putSetting(calendarLayersKey('p1'), bad);
      expect((await hiddenCalendars(db, 'p1')).size, bad).toBe(0);
    }
    await db.putSetting(calendarLayersKey('p1'), JSON.stringify({ v: 1, hidden: [id(1), 'nope', 7, id(2)] }));
    expect([...await hiddenCalendars(db, 'p1')]).toEqual([id(1), id(2)]);
  });
  it('is bounded: the oldest marks fall out', async () => {
    const db = memoryDeviceDb();
    for (let n = 1; n <= HIDDEN_MAX + 3; n++) await setCalendarShown(db, 'p1', id(n), false);
    const hidden = [...await hiddenCalendars(db, 'p1')];
    expect(hidden).toHaveLength(HIDDEN_MAX);
    expect(hidden[0]).toBe(id(4));
  });
  it('refuses something that is not a calendar id', async () => {
    await expect(setCalendarShown(memoryDeviceDb(), 'p1', 'nope', false)).rejects.toThrow(RangeError);
  });
  it('is carried through a re-key and removed with the profile', () => {
    expect(carriedSettingKeys).toContain(calendarLayersKey);
    expect(profileSettingKeys).toContain(calendarLayersKey);
    expect(removedWithProfileKeys).toContain(calendarLayersKey);
    expect(calendarLayersKey('p')).toBe('calendar-layers:p');
  });
  it('filters only rows that name a hidden calendar', () => {
    const rows = [{ calendar: { id: id(1) } }, { calendar: { id: id(2) } }, { calendar: null }, {}];
    expect(withoutHidden(rows, new Set([id(1)]))).toEqual(rows.slice(1));
    expect(withoutHidden(rows, new Set())).toEqual(rows);
  });
});

it('keeps rapid changes to two calendars and applies each in order', async () => {
  const db = memoryDeviceDb();
  await Promise.all([setCalendarShown(db, 'p1', id(1), false), setCalendarShown(db, 'p1', id(2), false)]);
  expect([...await hiddenCalendars(db, 'p1')]).toEqual([id(1), id(2)]);
  await Promise.all([setCalendarShown(db, 'p1', id(2), true), setCalendarShown(db, 'p1', id(3), false)]);
  expect([...await hiddenCalendars(db, 'p1')]).toEqual([id(1), id(3)]);
});

it('applies later layer choices after a failed write without keeping the failed choice', async () => {
  const db = memoryDeviceDb(), put = db.putSetting.bind(db);
  let first = true;
  db.putSetting = async (key, value) => {
    if (first) { first = false; throw new Error('write failed'); }
    await put(key, value);
  };
  const failed = setCalendarShown(db, 'p1', id(1), false);
  const next = setCalendarShown(db, 'p1', id(2), false);
  await expect(failed).rejects.toThrow('write failed');
  expect([...await next]).toEqual([id(2)]);
});

it('reopening Calendar sees queued layer changes even before the first setting write finishes', async () => {
  const db = memoryDeviceDb();
  const first = setCalendarShown(db, 'p1', id(1), false);
  const second = setCalendarShown(db, 'p1', id(2), false);
  const reopened = hiddenCalendars(db, 'p1');
  await Promise.all([first, second]);
  expect([...await reopened]).toEqual([id(1), id(2)]);
});

it('a read queued behind a failed layer change returns the last persisted choice', async () => {
  const db = memoryDeviceDb();
  await setCalendarShown(db, 'p1', id(3), false);
  db.putSetting = async () => { throw new Error('write failed'); };
  const failed = setCalendarShown(db, 'p1', id(4), false);
  const reopened = hiddenCalendars(db, 'p1');
  await expect(failed).rejects.toThrow('write failed');
  expect([...await reopened]).toEqual([id(3)]);
});
