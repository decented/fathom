import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Cancelling a date and making a calendar both take away the control that was pressed (WCAG 2.4.3). There is no DOM test environment, so this reads the source.
const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('where the keyboard goes', () => {
  it('to the event\'s heading, once it or one of its dates is cancelled or put back', () => {
    const change = /async function changeStatus[\s\S]*?\n {2}\}/.exec(read('./CalendarDetail.svelte'))?.[0] ?? '';
    expect(change).toMatch(/finally \{ busy = false; \}[\s\S]*await tick\(\);\s+settleFocus\(null, \[heading\]\);/);
  });
  it('to the name box, once a calendar is made and the form can be used again', () => {
    const page = read('../settings/CalendarsSection.svelte');
    expect(page).toMatch(/if \(!made \|\| busy \|\| waiting\) return;\s+made = false;\s+settleFocus\(null, \[nameInput\]\);/);
    expect(page).toMatch(/id="calendar-name" bind:this=\{nameInput\}/);
  });
});
