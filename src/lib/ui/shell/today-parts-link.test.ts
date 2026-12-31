import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { focusHeading, landOnTodayParts } from './today-parts-link';

// "Choose what Today shows" lands on the choices, not at the top of Me. The repository has no DOM test environment: the elements are stood in for.
const node = () => ({ focus: vi.fn(), scrollIntoView: vi.fn(), tabIndex: 0 });
const holding = (section: ReturnType<typeof node> | null) => ({ querySelector: (s: string) => (s === '#today-parts' ? section : null) }) as unknown as HTMLElement;

describe('the link to what Today shows', () => {
  it('focuses and scrolls to the choices', () => {
    const section = node();
    landOnTodayParts(holding(section), '#today-parts');
    expect(section.tabIndex).toBe(-1);
    expect(section.focus).toHaveBeenCalled();
    expect(section.scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
  });
  it('does nothing on an ordinary visit', () => {
    const section = node();
    landOnTodayParts(holding(section), '');
    expect(section.focus).not.toHaveBeenCalled();
  });
  it('leaves the heading alone when the link names the choices, and focuses it otherwise', () => {
    const heading = node();
    focusHeading(heading as unknown as HTMLElement, '#today-parts');
    expect(heading.focus).not.toHaveBeenCalled();
    focusHeading(heading as unknown as HTMLElement, '');
    expect(heading.focus).toHaveBeenCalled();
  });
  it('is wired into Me', () => {
    const me = readFileSync(new URL('../settings/MeSection.svelte', import.meta.url), 'utf8');
    expect(me).toContain('<h1 tabindex="-1" use:focusHeading>');
    expect(me).toContain('use:landOnTodayParts');
  });
});
