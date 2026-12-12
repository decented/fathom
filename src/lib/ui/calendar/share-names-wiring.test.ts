import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The repository has no DOM test environment, so where the children's-name check runs (spec 09 B.7) is read from the sources: at Share, on rename, and in the editor's save path.
const read = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8');

describe('where the children\'s-name check runs', () => {
  it('the editor checks before it saves, and Save anyway runs the save again without the check', () => {
    const editor = read('./CalendarEditor.svelte');
    const check = editor.indexOf('shareNameWarning(snap, viewer, owner');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(editor.indexOf("s.fathom().saveMany(requests,"));
    expect(editor).toMatch(/async function commit\(acceptNames = false\)/);
    expect(editor).toMatch(/if \(!acceptNames\) \{\s*const names = shareNameWarning/);
    expect(editor).toMatch(/onconfirm=\{\(\) => \{ nameWarning = null; void commit\(true\); \}\}/);
    expect(editor).toMatch(/cancelLabel=\{t\('calendar\.share\.edit'\)\} confirmLabel=\{t\('calendar\.share\.saveAnyway'\)\}/);
  });
  it('the editor\'s check is inside commit, which every path reaches (the form\'s Save, and the wait for a new audience)', () => {
    const editor = read('./CalendarEditor.svelte');
    expect(editor).toMatch(/void commit\(\)/);
    expect(editor).toMatch(/await commit\(\);/);
  });
  it('a rename of a calendar checks the new name, and Save anyway renames', () => {
    const section = read('../settings/CalendarsSection.svelte');
    expect(section).toMatch(/renameNameHits\(s, viewer, edit\.id, edit\.name\)/);
    expect(section).toMatch(/void rename\(true\)/);
  });
  it('Share checks the calendar and every live entry before it creates the share, and Share anyway goes on', () => {
    const screen = read('../settings/ShareCalendar.svelte');
    expect(screen.indexOf('shareNameHits(')).toBeGreaterThan(0);
    expect(screen.indexOf('shareNameHits(')).toBeLessThan(screen.indexOf('createShare(ctx'));
    expect(screen).toMatch(/void begin\(true\)/);
  });
});

// The session's rule on copies of followed calendars' events, and the full caps check at Share (m3): wired in the components, which have no DOM test here.
describe('the Share screen and the editor on copies', () => {
  it('Share passes today for the full caps check, and says how many copies will not be shared', () => {
    const screen = read('../settings/ShareCalendar.svelte');
    expect(screen).toMatch(/rng: cryptoRng, today: todayLocal \}/);
    expect(screen).toMatch(/copiesLeftOut\(session\.fathom\(\), snap, calendar\.id, todayLocal\(\)\)/);
    expect(screen).toMatch(/\{#if copies > 0\}<p id="share-copies">\{copiesLine\(copies\)\}<\/p>\{\/if\}/);
    expect(screen).toMatch(/n === 1 \? t\('calendar\.share\.copies\.one'\) : t\('calendar\.share\.copies\.many', \{ count: countLabel\(n\) \}\)/);
    expect(screen).toMatch(/\{#if copies > 0 && kind !== 'compromised'\}<p id="share-copies">/);
  });
  it('Capture hands the copy\'s `source` to the editor, which puts it in the fact that creates the event', () => {
    const capture = read('./capture/Capture.svelte'), review = read('./capture/review.ts');
    expect(capture).toMatch(/\.\.\.\(from\?\.source\.key \? \{ source: from\.source\.key \} : \{\}\)/);
    expect(review).toMatch(/source\?: string;/);
  });
  it('the editor says a copy in a calendar shared by link is not shared by link', () => {
    const editor = read('./CalendarEditor.svelte'), fields = read('./CalendarFormFields.svelte');
    // Also for "this and following": the new half of a split copy carries `source` too.
    expect(editor).toMatch(/copyLine = \$derived\(!!form && !!live\.value && /);
    expect(editor).not.toMatch(/copyLine = \$derived\(scope !== 'following'/);
    expect(editor).toMatch(/splitSource\(snap,owner,id,nextId\)/);
    expect(editor).toMatch(/scope === 'series' \? capture\?\.source : undefined/);
    expect(editor).toMatch(/copyNotShared\(live\.value, owner, eventId \?\? null, calendars\.find\(\(c\) => c\.id === form\?\.calendar\)\?\.shared === true\)/);
    expect(editor).toMatch(/copied=\{copyLine\}/);
    expect(fields).toMatch(/\{#if chosenCalendar\?\.shared && copied\}<p id="event-calendar-copy">\{t\('calendar\.named\.copyNotShared'\)\}<\/p>\{\/if\}/);
  });
});
