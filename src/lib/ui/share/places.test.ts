import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Every place that saves anything (spec 08 §4 "The question"). What gives readers to something a person wrote goes through the one question; what doesn't is listed with the reason. A file that saves and is in neither list
// fails here, and so does one more save in a file that is. The repository has no DOM test environment, so where the screens hand over what they showed is read from their sources.

const SRC = new URL('../../../', import.meta.url), read = (file: string): string => readFileSync(new URL(file, SRC), 'utf8');
const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => /\.(ts|svelte)$/.test(f) && !/\.test\.ts$|paraglide|share-harness|^lib\/core\/|^lib\/platform\//.test(f)).sort();
/** Calls that hand requests to a session, comments aside. */
const saves = (source: string): number => (source.replace(/\/\*[^]*?\*\/|(^|\s)\/\/[^\n]*/g, '').match(/\.save(Many)?\s*\(/g) ?? []).length;

/** The way out for everything that can give readers. */
const QUESTION = { 'lib/ui/share/ask.ts': 1 };

const NEVER: Record<string, [count: number, why: string]> = {
  'lib/ui/calendar/CalendarDetail.svelte': [1, 'an event\'s status, or its deletion, for its present audience'],
  'lib/ui/calendar/CalendarEditor.svelte': [2, 'one asks before it (`allowed`), and the other saves nothing: it checks that nothing changed'],
  'lib/ui/calendar/community/share-port.ts': [1, 'copies of a followed calendar, by the rule the guardian set'],
  'lib/ui/calendar/community/share-run.ts': [5, 'the same copies'],
  'lib/ui/log/EntryEditor.svelte': [1, 'the press; editor.svelte.ts asks'],
  'lib/ui/log/editor.svelte.ts': [2, 'a tick in the to-do\'s present tier, and a deletion'],
  'lib/ui/proof/form.svelte.ts': [1, 'a file the person takes away'],
  'lib/ui/settings/CalendarsSection.svelte': [1, 'a new calendar, whose form names the children beside their boxes, and the readers of one that exists after the question'],
  'lib/ui/settings/DeviceName.svelte': [1, 'the name of a device, always the family\'s'],
  'lib/ui/settings/MeSection.svelte': [1, 'a person\'s own settings'],
  'lib/ui/settings/ModelConnections.svelte': [3, 'connections to a model, private'],
  'lib/ui/settings/TodayParts.svelte': [1, 'a person\'s own settings'],
  'lib/ui/settings/model-budget.ts': [1, 'a counter of the model connection'],
  'lib/ui/wording/press.ts': [1, 'ending a share, and what it keeps goes to private'],
  // The family, its devices and keys. Somebody who joins is given what is shared with the family (04 §5), which is the press that adds them.
  'lib/app/add-guardian.ts': [1, 'joining'], 'lib/app/child-profile.ts': [2, 'joining'], 'lib/app/family.ts': [2, 'the record and the vault'], 'lib/app/first-run.ts': [2, 'the first record'], 'lib/app/guardian-join.ts': [1, 'joining'],
  'lib/app/child-writing.ts': [1, 'devices'], 'lib/app/child-removal.ts': [1, 'devices'], 'lib/app/device-removal.ts': [4, 'devices: the removals themselves, and the roots and keys that follow them'], 'lib/app/signer-only.ts': [1, 'devices'], 'lib/app/ready-for-new-device.ts': [1, 'a child\'s settings written once more as they hold, for the guardians who read them already (02 §3)'], 'lib/app/runtime.ts': [1, 'the session\'s own record'],
  'lib/app/tier-rotation.ts': [2, 'new keys for the readers who stay, and the note of a root put back as it was (04 §6), which names no new reader'], 'lib/app/calendar-audience.ts': [1, 'registers an audience, with nothing in it'], 'lib/app/stamp.ts': [2, 'a proof of time, beside its item'],
  'lib/app/calendar-publisher.ts': [2, 'a calendar shared by link, which has its own words'], 'lib/app/calendar-shares.ts': [2, 'the same'],
};

it('every save in the app is through the question or listed as one that gives nobody anything', () => {
  const found = Object.fromEntries(files.map((f) => [f, saves(read(f))]).filter(([, n]) => n !== 0));
  expect(found).toEqual({ ...QUESTION, ...Object.fromEntries(Object.entries(NEVER).map(([f, [n]]) => [f, n])) });
});

/** Each way in: where it is, how it hands over what the person was shown, and the tests that press both answers on real sessions. */
const PLACES: Record<string, { file: string; asks: RegExp[]; tests: [string, string] }> = {
  'sharing a project, and a project\'s form that was open meanwhile': {
    file: 'lib/ui/plan/ProjectForm.svelte', asks: [/shown: shownItem\(snap, found!, id, 'project'\)/, /actions\.editProject\(owner, id, values, share, opened\)/], tests: ['project.test.ts', 'asks with everybody\\\'s name, children too, says what goes, and writes nothing before the press'],
  },
  'a new project made shared': { file: 'lib/ui/plan/ProjectForm.svelte', asks: [/onchange=\{\(\) => \(told = \[\.\.\.familyReaders\]\)\}/, /actions\.createProject\(owner, values, share, told\)/, /t\('share\.readers', \{ names: readerNames \}\)/], tests: ['project.test.ts', 'made shared by a form that named its readers asks nothing'] },
  'a to-do\'s form': { file: 'lib/ui/plan/TodoItem.svelte', asks: [/shown: snap \? shownItem\(snap, row\.owner, row\.id, 'todo'\) : \{ item: row\.id, readers: \[\], facts: \[\] \}/, /actions\.saveTodoForm\([^;]*, opened\);/], tests: ['forms.test.ts', 'a to-do\\\'s edit ("%s")'] },
  'quick add': { file: 'lib/ui/plan/QuickAdd.svelte', asks: [/void \[owner, projectId, begun\];\n    told = untrack\(readersNow\);/, /deadlineFrom\(submitted\) \}, told\)/, /t\('share\.readers', \{ names \}\)/], tests: ['forms.test.ts', 'quick add: nothing asked for the readers it named'] },
  'one private thing of a shared project': { file: 'lib/ui/share/kept.ts', asks: [/await actions\.run\(\(snap, keep\) => \{/, /keep \|\| !keptPrivate\(snap, owner, item, type\) \? \[\] : moveRequests\(/], tests: ['item.test.ts', '%s: "Share" gives this one thing to everybody named, and no other'] },
  'an event moved to somebody new, its form and its draft': { file: 'lib/ui/calendar/CalendarEditor.svelte', asks: [/new AudiencePress\(/, /const snap = await allowed\(\);/], tests: ['events.test.ts', 'asks with the child\\\'s name and what goes along, and "Share" gives it to them'] },
  'a named calendar\'s readers': { file: 'lib/ui/settings/CalendarsSection.svelte', asks: [/await intent\.press\.allows\(\)/], tests: ['events.test.ts', 'asks before its name goes to someone new ("%s")'] },
  'an entry, new or changed, and its draft': { file: 'lib/ui/log/editor.svelte.ts', asks: [/await saveShown\(fathom, /, /\{ shown: this\.shown,/, /step: this\.step, shown: this\.shown/, /shown: shownItem\(snap, owner, id, 'entry'\)/], tests: ['forms.test.ts', 'the draft of an entry\\\'s edit ("%s")'] },
};

describe('each place that can give readers', () => {
  it.each(Object.entries(PLACES))('%s', (_name, { file, asks, tests: [test, name] }) => {
    const source = read(file);
    for (const part of asks) expect(source).toMatch(part);
    expect(read(`lib/ui/share/${test}`)).toContain(name);
  });

  it('the app\'s frame shows the question, and closes it when the page changes or the app is locked', () => {
    const frame = read('lib/ui/shell/AppFrame.svelte');
    expect(frame).toMatch(/\{#if question\.now\}/); expect(frame).toMatch(/const path = \$derived\(page\.url\.pathname\);\n {2}\$effect\(\(\) => \{\n {4}void path;\n {4}return \(\) => question\.now\?\.answer\(\{ kind: 'close' \}\);/);
  });

  it('the screens of Plan and the timeline save only through the question', () => {
    const actions = read('lib/ui/plan/actions.svelte.ts');
    expect(actions.match(/saveShown\(/g)).toHaveLength(1); expect(actions).toMatch(/const saved = await saveShown\(fathom, \(snap, keep\) => build\(snap, keep\)/);
  });
});
