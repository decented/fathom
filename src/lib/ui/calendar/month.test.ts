import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { t } from '../t';

const screen = readFileSync(new URL('./CalendarScreen.svelte', import.meta.url), 'utf8');

describe('a busy day in the month', () => {
  it('shows four rows, then how many more', async () => {
    const { capRows } = await import('./period');
    const rows = Array.from({ length: 8 }, (_, i) => i);
    expect(capRows(rows, [8, 9])).toEqual({ rows: [0, 1, 2, 3], layer: [], more: 6 });
    expect(capRows([0, 1], [2, 3, 4])).toEqual({ rows: [0, 1], layer: [2, 3], more: 1 });
    expect(capRows([0], [])).toEqual({ rows: [0], layer: [], more: 0 });
    expect(t('calendar.more' as never, { count: '6' } as never)).toBe('and 6 more');
    expect(screen).toMatch(/route\.view === 'month' \? capRows\(/);
    expect(screen).toMatch(/href=\{calendarHref\('day', day\.date\)\}[^>]*>\{t\('calendar\.more'/);
  });
  it('gives each title two lines', () => {
    expect(screen).toMatch(/\.month :global\(\.row-title\) \{[^}]*-webkit-line-clamp:2/);
  });
});

describe('the heading of a week', () => {
  it('names the days it covers', async () => {
    const { weekTitle } = await import('./period');
    expect(weekTitle('2026-12-22', 1)).toBe('21 to 27 December 2026');
    expect(weekTitle('2026-11-30', 1)).toBe('30 November to 6 December 2026');
    expect(weekTitle('2026-12-31', 1)).toBe('28 December 2026 to 3 January 2027');
    expect(weekTitle('2026-12-20', 0)).toBe('20 to 26 December 2026');
    expect(screen).toContain('weekTitle(route.date, shell.weekStart)');
  });
});
