import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// A half-typed habit belongs to the person it was typed for: the new-habit form is a component of its own, drawn anew for each person (spec 08 §3).
// The repository has no DOM test environment, so this is held at the source.
const source = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8');

describe('a separate new-habit form for each person', () => {
  it('the screen draws the form inside a key on the person shown', () => {
    expect(source('./HabitsScreen.svelte')).toMatch(/\{#key viewing\}\s*<HabitAdd owner=\{viewing\} \{actions\} \/>\s*\{\/key\}/);
  });
  it('what is typed is the form’s own state, not the screen’s', () => {
    expect(source('./HabitAdd.svelte')).toContain("let title = $state('');");
    expect(source('./HabitsScreen.svelte')).not.toMatch(/\$state/);
  });
});
