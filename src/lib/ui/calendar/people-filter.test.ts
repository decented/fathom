import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FAMILY_VIEW } from '../shell/controller';
import { t } from '../t';
import { shownOnly, startingPeople } from './people-filter';

const MUM = 'aa'.repeat(32), SAM = 'bb'.repeat(32);
const people = [{ pubkey: MUM, name: 'Rowan' }, { pubkey: SAM, name: 'Sam' }];

describe('who the calendar starts with', () => {
  it('a guardian on their own calendar, or on the family view, starts with everyone', () => {
    expect(startingPeople(MUM, MUM, true)).toBeNull();
    expect(startingPeople(FAMILY_VIEW, MUM, true)).toBeNull();
    expect(startingPeople(null, MUM, true)).toBeNull();
  });
  it('viewing a child starts with that child, and a child starts with themselves', () => {
    expect(startingPeople(SAM, MUM, true)).toEqual([SAM]);
    expect(startingPeople(SAM, SAM, false)).toEqual([SAM]);
  });
});

describe('what the closed Filters box says', () => {
  it('names who is shown when someone is left out, and nothing when no one is', () => {
    expect(shownOnly(people, [MUM])).toEqual([people[0]]);
    expect(shownOnly(people, [])).toEqual([]);
    expect(shownOnly(people, null)).toBeNull();
    expect(shownOnly(people, [MUM, SAM])).toBeNull();
  });
  it('in words', () => {
    expect(t('calendar.filtersOnly' as never, { names: 'Rowan' } as never)).toBe('Filters: showing Rowan only');
    const screen = readFileSync(new URL('./CalendarScreen.svelte', import.meta.url), 'utf8');
    expect(screen).toMatch(/<summary>\{.*calendar\.filtersOnly/);
    expect(screen).toMatch(/selectedPeople = startingPeople\(viewing, viewer, profileRole === 'guardian'\)/);
  });
});
