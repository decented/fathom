import { describe, expect, it } from 'vitest';
import { calendarBackTarget, calendarHref, carryPlanQuery, calendarRoute, deadlineHref, shiftCalendarDate } from './navigation';

describe('calendar navigation', () => {
  it('defaults to agenda on phones and month on desktop, and rejects invalid route values', () => {
    expect(calendarRoute(new URLSearchParams(), '2026-10-19', true)).toEqual({ view: 'agenda', date: '2026-10-19' });
    expect(calendarRoute(new URLSearchParams('view=day&date=2024-02-29'), '2026-10-19')).toEqual({ view: 'day', date: '2024-02-29' });
    expect(calendarRoute(new URLSearchParams('view=bad&date=2026-02-30'), '2026-10-19')).toEqual({ view: 'month', date: '2026-10-19' });
  });
  it('moves by civil periods, clamps month ends and refuses unsupported years', () => {
    expect(shiftCalendarDate('2024-01-31', 'month', 1)).toBe('2024-02-29');
    expect(shiftCalendarDate('2026-03-31', 'agenda', -1)).toBe('2026-02-28');
    expect(shiftCalendarDate('2026-03-29', 'week', 1)).toBe('2026-04-05');
    expect(shiftCalendarDate('0001-01-01', 'day', -1)).toBeNull();
    expect(shiftCalendarDate('9999-12-31', 'month', 1)).toBeNull();
    expect(calendarHref('week', '2026-10-19')).toBe('/calendar?view=week&date=2026-10-19');
  });
});

describe('the link of a calendar deadline', () => {
  const owner = 'aa'.repeat(32);
  const id = 'e'.repeat(32);
  it('opens the project or the to-do itself, in its owner\'s name, not the plan list', () => {
    expect(deadlineHref({ itemType: 'project', owner, id })).toBe(`/plan/project/${id}?owner=${owner}`);
    expect(deadlineHref({ itemType: 'todo', owner, id })).toBe(`/plan/todo/${id}?owner=${owner}`);
  });
  it('carries the calendar the person came from, so Back returns to it', () => {
    const back = calendarHref('week', '2026-11-24');
    expect(deadlineHref({ itemType: 'todo', owner, id }, back)).toBe(`/plan/todo/${id}?owner=${owner}&from=${encodeURIComponent(back)}`);
    expect(calendarBackTarget(new URLSearchParams(`from=${encodeURIComponent(back)}`))).toBe(back);
  });
  it('takes a Back target only if it is a calendar page of this app', () => {
    for (const bad of ['https://example.com/calendar?view=day', '//example.com/calendar?view=day', '/plan', '/calendar/../plan', '/calendar?view=day\\x', 'javascript:alert(1)', ''])
      expect(calendarBackTarget(new URLSearchParams({ from: bad }))).toBeNull();
    expect(calendarBackTarget(new URLSearchParams())).toBeNull();
  });
});

describe('the query a plan item keeps when it opens its edit form and returns', () => {
  const owner = 'aa'.repeat(32);
  const back = calendarHref('day', '2026-11-24');
  it('keeps the owner and the calendar page, so Back and Cancel return where the person came from', () => {
    expect(carryPlanQuery(new URLSearchParams(`owner=${owner}&from=${encodeURIComponent(back)}`))).toBe(`?owner=${owner}&from=${encodeURIComponent(back)}`);
    expect(carryPlanQuery(new URLSearchParams(`owner=${owner}`))).toBe(`?owner=${owner}`);
  });
  it('keeps nothing else: no stray parameter, no owner that is not a key, no calendar address that is not ours', () => {
    expect(carryPlanQuery(new URLSearchParams())).toBe('');
    expect(carryPlanQuery(new URLSearchParams(`x=1&owner=not-a-key&from=${encodeURIComponent('https://example.com/')}`))).toBe('');
  });
});
