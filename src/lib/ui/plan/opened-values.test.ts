import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The habit form, the day block's form and the portfolio builder hand their request builder the values they opened with (07 §6). The builders are
// tested beside them; the repository has no DOM test environment, so the hand-over is held at the source.
const source = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8');

describe('a form hands over the values it opened with', () => {
  it('habit', () => {
    expect(source('./HabitCard.svelte')).toContain('editHabitRequest(snap, row.owner, row.id, { title, perWeek, minutes, start }, opened)');
  });
  it('day block', () => {
    expect(source('../today/DayBlockEdit.svelte')).toMatch(/onsave\(\{[^;]*\}, opened\)/);
    expect(source('../today/DayPlanSection.svelte')).toContain('editBlockRequest(s, owner, b.id, v, base)');
  });
  it('portfolio, from a copy the form does not change', () => {
    expect(source('../timeline/PortfolioBuilder.svelte')).toContain('opened = valuesOf(p);');
    expect(source('../timeline/PortfolioBuilder.svelte')).toContain('editPortfolioRequests(snap, owner, id, values(), viewer, opened)');
  });
});
