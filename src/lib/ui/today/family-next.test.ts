import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { familyNext } from './family-next';

// A guardian's Today says the next thing in each child's day: the one with a time, which somebody has to act on, ahead of an all-day one.
const holiday = { summary: 'School holiday', start: { date: '2026-10-15' } };
const dentist = { summary: 'Dentist', start: { date: '2026-10-15', time: '15:30' } };
const swim = { summary: 'Swimming', start: { date: '2026-10-15', time: '17:00' } };

describe('the next thing in a child’s day', () => {
  it('is the first with a time, with the number of others', () => expect(familyNext([holiday, dentist, swim])).toEqual({ row: dentist, more: 2 }));
  it('is an all-day one only when nothing has a time', () => expect(familyNext([holiday])).toEqual({ row: holiday, more: 0 }));
  it('is nothing when nothing is left', () => expect(familyNext([])).toBeNull());
  it('is what the panel shows', () => {
    const panel = readFileSync(new URL('./FamilyPanel.svelte', import.meta.url), 'utf8');
    expect(panel).toContain('next: familyNext(day.stillToCome)');
    expect(panel).toContain("t('family.andMore'");
  });
});
