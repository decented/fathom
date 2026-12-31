import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// A to-do or habit row on a narrow phone, or with large text: the buttons drop under the title instead of squeezing it or leaving the screen (WCAG 1.4.4,
// 1.4.10). The repository has no DOM test environment, so these read the styles from the source.
const style = (file: string): string => /<style>([\s\S]*)<\/style>/.exec(readFileSync(new URL(file, import.meta.url), 'utf8'))![1]!;
const rule = (file: string, selector: string): string => new RegExp(`\\n  ${selector.replace('.', '\\.')} \\{([^}]*)\\}`).exec(style(file))?.[1] ?? '';

describe.each(['./TodoItem.svelte', './HabitCard.svelte'])('%s', (file) => {
  it('lets the row wrap, with room kept for the title beside the tick', () => {
    expect(rule(file, '.line')).toContain('flex-wrap: wrap');
    expect(rule(file, '.title')).toContain('flex: 1 1 min(10rem, calc(100% - 3rem))');
  });
  it('lets the two buttons stack rather than run off the screen', () => {
    expect(rule(file, '.buttons')).toContain('flex-wrap: wrap');
    expect(rule(file, '.buttons')).not.toContain('flex: none');
  });
});
