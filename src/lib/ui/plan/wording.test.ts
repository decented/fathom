import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { t } from '../t';

// Small wording: a guardian looking at a child's screens reads the child's name, not "you"; one item is singular; the family choice says whose things show.
const who = vi.hoisted(() => ({ viewer: 'guardian' }));
vi.mock('../shell/shell.svelte', () => ({ shell: { snap: { get profile() { return { person: who.viewer }; }, people: [{ pubkey: 'child', name: 'Sam' }] } } }));
const { default: HabitAdd } = await import('./HabitAdd.svelte');
const { PlanActions } = await import('./actions.svelte');
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('wording', () => {
  it('asks what the child wants to do', () => {
    who.viewer = 'guardian';
    expect(render(HabitAdd, { props: { owner: 'child', actions: new PlanActions() } }).body).toContain('What does Sam want to do?');
  });
  it('asks the person themselves as before', () => {
    who.viewer = 'child';
    expect(render(HabitAdd, { props: { owner: 'child', actions: new PlanActions() } }).body).toContain('What do you want to do?');
  });
  it('names the child in the day plan’s heading and in the habit’s edit form', () => {
    expect(t('day.titleFor', { name: 'Sam' })).toBe('Sam’s day'.replace('’', '\''));
    expect(read('../today/DayPlanSection.svelte')).toContain("t('day.titleFor', { name: childName })");
    expect(read('../today/DayPlanSection.svelte')).toContain("t('day.showAsFor', { name: childName })");
    expect(read('./HabitCard.svelte')).toContain("t('habits.nameFor', { name: childName })");
  });
  it('has a singular for one unconfirmed item', () => {
    expect(t('proof.unconfirmed.one')).toBe("1 item isn't confirmed yet; it'll show as unconfirmed.");
    expect(t('proof.unconfirmed.many', { n: '2' })).toBe("2 items aren't confirmed yet; they'll show as unconfirmed.");
    expect(read('../proof/ProofExport.svelte')).toContain("view.n === 1 ? t('proof.unconfirmed.one')");
  });
  it.each(['../today/TodayScreen.svelte', './PlanScreen.svelte', '../timeline/TimelineScreen.svelte'])('%s says only your own things show under Family', (file) => {
    expect(read(file)).toContain("{#if shell.snap.viewing === FAMILY_VIEW}<p>{t('family.ownOnly')}</p>{/if}");
  });
  it('says what the reminders page is for', () => expect(t('settings.reminders.summary')).toBe('When Fathom reminds you.'));
});

describe('words that depend on whose it is, or how many', () => {
  it('a guardian searching a child\'s entries is not told they are searching their own', () => {
    expect(t('log.searchOther')).toBe('Search these entries');
    expect(readFileSync(new URL('../log/LogList.svelte', import.meta.url), 'utf8')).toContain("own ? t('log.searchLabel') : t('log.searchOther')");
  });
  it('one item left out of an evidence file is one item', () => {
    expect(t('proof.leftOut.one')).toMatch(/^1 item has /);
    expect(t('proof.leftOut.many', { n: '3' })).toMatch(/^3 items have /);
  });
});
