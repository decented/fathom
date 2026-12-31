import { expect, it } from 'vitest';
import type { ProfileRow } from '../../app/profiles';
import { childHere, noStillTold } from './openable-profiles';

it('a child has a profile of their own here only when one can be opened and the family has it', () => {
  const row = (over: Partial<ProfileRow>) => ({ id: '1', person: 'sam', role: 'child', ...over }) as ProfileRow;
  const here = (...profiles: ProfileRow[]) => childHere({ profiles, unfinished: [], rekeys: [] }, 'sam');
  expect(here(row({}))).toBe(true);
  expect(here(row({ unlisted: true }))).toBe(false);
  expect(here(row({ unlisted: true }), row({ id: '2' }))).toBe(true);
  expect(here(row({ unlisted: true, inFamily: true }))).toBe(true);
  expect(here(row({ role: 'adult' }))).toBe(false);
  expect(here(row({ person: 'ada' }))).toBe(false);
});
it('a no to a child\'s new device is told until they have a profile here again, and of one that was kept until that is removed', () => {
  const row = (over: Partial<ProfileRow>) => ({ id: '1', person: 'sam', role: 'child', ...over }) as ProfileRow;
  const told = (kept: boolean, ...profiles: ProfileRow[]) => noStillTold({ profiles, unfinished: [], rekeys: [] }, { child: 'sam', kept });
  expect([told(false), told(false, row({ person: 'ada' })), told(false, row({}))]).toEqual([true, true, false]);
  expect([told(true, row({ unlisted: true })), told(true), told(true, row({ unlisted: true }), row({ id: '2' }))]).toEqual([true, false, false]);
});
