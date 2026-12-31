import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { t } from '../t';

const read = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8');

describe('discarding an event', () => {
  it('the button names an action, and the dialog asks the question', () => {
    expect(t('calendar.discard')).toBe('Discard');
    expect(t('calendar.discardQuestion' as never)).toBe('Discard these event changes?');
    expect(read('./CalendarEditor.svelte')).toContain("message={t('calendar.discardQuestion')}");
  });
  it('is offered once something has changed, or for a draft being continued', () => {
    expect(read('./CalendarEditor.svelte')).toMatch(/\{#if changed \|\| resumed \|\| capture\}<button type="button"[\s\S]*?>\{t\('calendar\.discard'\)\}<\/button>\{\/if\}/);
  });
});
