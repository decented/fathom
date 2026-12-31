import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The repository has no DOM test environment, so layout rules are read from the sources; the browser specs measure them.
const read = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8');

describe('the month and week grid', () => {
  it('keeps its hidden names inside its own sideways scroll, so they cannot widen the page', () => {
    expect(read('./CalendarScreen.svelte')).toMatch(/\.grid-scroll \{[^}]*position:relative/);
  });
});

describe('the date and time boxes and the day headings', () => {
  it('boxes in the event form keep their own height', () => {
    expect(read('./CalendarFormFields.svelte')).toMatch(/\.columns \{[^}]*align-items:flex-start/);
  });
  it('the date in the Agenda and Day heading has room inside its pill', () => {
    expect(read('./CalendarScreen.svelte')).toMatch(/\.days:not\(\.month, \.week\) \.day h3 a \{[^}]*padding-inline:\.75rem/);
  });
});
