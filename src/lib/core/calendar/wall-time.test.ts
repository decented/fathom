import { describe, expect, it } from 'vitest';
import { addDays, addWallMinutes, addYearsClamped, daysBetween, daysInMonth, instantToWall, isCalendarDate, wallToInstant, weekday } from './index';

describe('honest wall time', () => {
  it('validates Gregorian dates including century leap rules and low years', () => {
    expect(isCalendarDate('2024-02-29')).toBe(true);
    expect(isCalendarDate('1900-02-29')).toBe(false);
    expect(isCalendarDate('2000-02-29')).toBe(true);
    expect(isCalendarDate('0000-01-01')).toBe(false);
    expect(isCalendarDate('2026-04-31')).toBe(false);
    expect(isCalendarDate('2026-1-01')).toBe(false);
    expect(addDays('0099-12-31', 1)).toBe('0100-01-01');
    expect(addDays('2024-03-01', -1)).toBe('2024-02-29');
    expect(daysInMonth(2024, 2)).toBe(29);
    expect(daysBetween('2026-03-28', '2026-03-30')).toBe(2);
    expect(weekday('2026-10-19')).toBe(0);
    expect(addYearsClamped('2024-02-29', 2)).toBe('2026-02-28');
  });

  it.each([
    ['Europe/London', '2026-03-28', '2026-03-28T09:00:00.000Z', '2026-03-30', '2026-03-30T08:00:00.000Z'],
    ['America/New_York', '2026-03-07', '2026-03-07T14:00:00.000Z', '2026-03-09', '2026-03-09T13:00:00.000Z'],
  ])('keeps 09:00 in %s through DST', (tz, beforeDate, beforeUtc, afterDate, afterUtc) => {
    expect(new Date(wallToInstant({ date: beforeDate, time: '09:00', tz })!).toISOString()).toBe(beforeUtc);
    const instant = wallToInstant({ date: afterDate, time: '09:00', tz })!;
    expect(new Date(instant).toISOString()).toBe(afterUtc);
    expect(instantToWall(instant, tz)).toEqual({ date: afterDate, time: '09:00', tz });
  });

  it('uses the first fold occurrence and exposes nonexistent local times', () => {
    expect(wallToInstant({ date: '2026-03-29', time: '01:30', tz: 'Europe/London' })).toBeNull();
    expect(wallToInstant({ date: '2026-03-08', time: '02:30', tz: 'America/New_York' })).toBeNull();
    expect(new Date(wallToInstant({ date: '2026-10-25', time: '01:30', tz: 'Europe/London' })!).toISOString()).toBe('2026-10-25T00:30:00.000Z');
    expect(new Date(wallToInstant({ date: '2026-11-01', time: '01:30', tz: 'America/New_York' })!).toISOString()).toBe('2026-11-01T05:30:00.000Z');
  });

  it('supports actual instants at both date boundaries without overflowing offset probes', () => {
    for (const value of [
      { date: '0001-01-01', time: '00:00', tz: 'UTC' },
      { date: '9999-12-31', time: '23:59', tz: 'UTC' },
      { date: '0001-01-01', time: '00:00', tz: 'Etc/GMT+12' },
      { date: '9999-12-31', time: '23:59', tz: 'Etc/GMT-14' },
    ]) {
      const instant = wallToInstant(value);
      expect(instant).not.toBeNull();
      expect(instantToWall(instant!, value.tz)).toEqual(value);
    }
    expect(new Date(wallToInstant({ date: '9999-12-31', time: '23:00', tz: 'UTC' })!).toISOString()).toBe('9999-12-31T23:00:00.000Z');
    expect(instantToWall(Date.parse('0001-01-01T00:00:00Z'), 'UTC')).toEqual({ date: '0001-01-01', time: '00:00', tz: 'UTC' });
  });

  it('rejects unsupported actual or local dates rather than aliasing BC to AD or returning a DST gap', () => {
    expect(() => wallToInstant({ date: '0001-01-01', time: '00:00', tz: 'Etc/GMT-14' })).toThrow(/outside supported/);
    expect(() => wallToInstant({ date: '9999-12-31', time: '23:59', tz: 'Etc/GMT+12' })).toThrow(/outside supported/);
    for (const instant of [Date.parse('0000-01-01T00:00:00Z'), Date.parse('+010000-01-01T00:00:00Z'), Infinity, NaN]) expect(() => instantToWall(instant, 'UTC')).toThrow(/outside supported/);
    expect(() => instantToWall(Date.parse('0001-01-01T00:00:00Z'), 'Etc/GMT+12')).toThrow(/outside supported/);
    expect(() => instantToWall(Date.parse('9999-12-31T23:59:59Z'), 'Etc/GMT-14')).toThrow();
    expect(wallToInstant({ date: '2026-03-29', time: '01:30', tz: 'Europe/London' })).toBeNull();
  });

  it('adds civil minutes without a device timezone or implicit DST conversion', () => {
    expect(addWallMinutes({ date: '2026-03-29', time: '00:30', tz: 'Europe/London' }, 60)).toEqual({ date: '2026-03-29', time: '01:30', tz: 'Europe/London' });
    expect(addWallMinutes({ date: '2026-10-18', time: '23:30', tz: 'Asia/Kolkata' }, 60)).toEqual({ date: '2026-10-19', time: '00:30', tz: 'Asia/Kolkata' });
    expect(() => wallToInstant({ date: '2026-10-18', time: '24:00', tz: 'Europe/London' })).toThrow();
    expect(() => wallToInstant({ date: '2026-10-18', time: '12:00', tz: 'Not/AZone' })).toThrow();
  });
});
