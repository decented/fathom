import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { DraftSummary } from '../../app/drafts';
import { draftPreview, draftTime, entryDrafts, resumeHref } from './draft-offer';

// What an unfinished entry is offered with (spec 07 §7).
const ME = 'aa'.repeat(32);
const draft = (fields: Record<string, unknown>, more: Partial<DraftSummary> = {}): DraftSummary => ({ id: '1'.repeat(32), kind: 'new', owner: ME, updatedAt: 0, fields, ...more });
const at = (iso: string): number => Date.parse(iso) / 1000;

describe('the first words of an unfinished entry', () => {
  it('are the title, else the first line that has any', () => {
    expect(draftPreview(draft({ title: ' Museum ', text: 'We went.' }))).toBe('Museum');
    expect(draftPreview(draft({ title: ' ', text: '\n  \n We went. \nThen home.' }))).toBe('We went.');
    expect(draftPreview(draft({ title: '', text: '' }))).toBe('');
  });
  it('of a guided entry are the person’s first answer, or what they were typing, never the question', () => {
    const turns = [{ from: 'fathom', text: 'What did you do?' }, { from: 'person', text: ' ' }, { from: 'ai', text: 'And then?' }, { from: 'person', text: 'Made a kite' }];
    expect(draftPreview(draft({ title: '', text: '', turns }))).toBe('Made a kite');
    expect(draftPreview(draft({ title: '', text: '', turns: turns.slice(0, 1), guide: { question: 'What did you do?', input: 'A bri' } }))).toBe('A bri');
    expect(draftPreview(draft({ turns: turns.slice(0, 1), guide: { question: 'What did you do?', input: '' } }))).toBe('');
  });
  it('are cut at 120 characters without splitting one, and damaged fields give none', () => {
    expect(draftPreview(draft({ text: '🌳'.repeat(121) }))).toBe('🌳'.repeat(120) + '…');
    expect(draftPreview(draft({ text: 'a'.repeat(120) }))).toBe('a'.repeat(120));
    expect(draftPreview(draft({ title: 3, text: null, turns: [null, 'x', { from: 'person', text: 4 }], guide: 'no' }))).toBe('');
  });
});

describe('when an unfinished entry was written', () => {
  it('is the time today, and the date as well on any other day, by the person’s own clock', () => {
    const clock = { nowSec: at('2026-12-02T09:00:00Z'), tz: 'Europe/London' };
    expect(draftTime(draft({}, { updatedAt: at('2026-12-02T08:05:00Z') }), clock)).toMatch(/^8:05\sam$/);
    expect(draftTime(draft({}, { updatedAt: at('2026-12-01T16:30:00Z') }), clock)).toMatch(/^Tuesday,? 1 December 2026, 4:30\spm$/);
    // The same instant is still today further west.
    expect(draftTime(draft({}, { updatedAt: at('2026-12-02T01:00:00Z') }), { nowSec: at('2026-12-02T02:00:00Z'), tz: 'America/New_York' })).toMatch(/^8:00\spm$/);
  });
});

describe('which drafts are offered', () => {
  it('the writer’s own entries, new or edited, and never an event', () => {
    const mine = draft({}), edit = draft({}, { id: '2'.repeat(32), kind: 'edit' });
    expect(entryDrafts([mine, draft({}, { owner: 'bb'.repeat(32) }), draft({}, { kind: 'calendar-new' }), edit], ME)).toEqual([mine, edit]);
    expect([mine, edit].map(resumeHref)).toEqual([`/log/new?draft=${mine.id}`, `/log/${edit.id}/edit?draft=${edit.id}`]);
  });
});

describe('where an unfinished entry is offered (spec 07 §7: told, never resumed by itself)', () => {
  const source = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8');
  it('beside a new entry that was not started from a draft, and on the person’s own Today when they may write', () => {
    expect(source('./EditorHost.svelte')).toMatch(/\{#if mode === 'new' && draft === null && editor\.step === 'write'\}<UnfinishedLine besideLog \/>\{\/if\}/);
    expect(source('../today/TodayScreen.svelte')).toMatch(/\{#if own && !readOnly\}\{#await part\(import\('\.\.\/log\/UnfinishedLine\.svelte'\)\) then line\}\{#if line\}<line\.default \/>\{\/if\}\{\/await\}\{\/if\}/);
  });
  it('the line leaves out the entry that is open in an editor, says when, and links to the draft', () => {
    const line = source('./UnfinishedLine.svelte');
    expect(line).toContain('!s.drafts.tracking(d.id)');
    expect(line).toContain("t('log.draftFrom', { time: draftTime(draft, clock.value) })");
    expect(line).toContain('href={resumeHref(draft)}');
    expect(line).not.toContain('goto(');
  });
  it('each card in the log shows the time beside the first words', () => {
    const list = source('./LogList.svelte');
    expect(list).toContain("t('drafts.lastChanged', { time: draftTime(d, clock.value) })");
    expect(list).toContain('draftPreview(d)');
  });
});
