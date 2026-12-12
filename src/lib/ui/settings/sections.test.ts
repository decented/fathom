import { describe, expect, it } from 'vitest';
import { sectionOf, sectionsFor } from './sections';

// Spec 15 §5: who sees which Settings section.
describe('sectionsFor', () => {
  const ids = (role: 'adult' | 'guardian' | 'child', managing: boolean) => sectionsFor(role, managing).map((s) => s.id);

  it('gives a guardian or adult every section, Storage to the managing guardian or an adult', () => {
    expect(ids('guardian', true)).toEqual(['me', 'family', 'devices', 'storage', 'backup', 'this-device', 'sync', 'reminders', 'models', 'calendars', 'communities', 'about']);
    expect(ids('adult', true)).toContain('storage');
    expect(ids('guardian', false)).not.toContain('storage');
  });

  it("gives a child Me, the app lock, their own reminder consent and About", () => {
    expect(ids('child', false)).toEqual(['me', 'this-device', 'reminders', 'about']);
  });

  it('gives named calendars to adults and guardians, never to a child (spec 09 §14)', () => {
    expect(ids('adult', true)).toContain('calendars');
    expect(ids('guardian', false)).toContain('calendars');
    expect(ids('child', false)).not.toContain('calendars');
  });

  it('gives community calendars to adults and guardians, never to a child (spec 09 §13)', () => {
    expect(ids('adult', true)).toContain('communities');
    expect(ids('guardian', false)).toContain('communities');
    expect(ids('child', false)).not.toContain('communities');
  });
});

describe('sectionOf', () => {
  it('reads the section from the path', () => {
    expect(sectionOf('/settings/family')).toBe('family');
    expect(sectionOf('/settings/backup/')).toBe('backup');
    expect(sectionOf('/settings')).toBeNull();
    expect(sectionOf('/settings/nope')).toBeNull();
  });
});
