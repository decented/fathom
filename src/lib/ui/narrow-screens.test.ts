import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// WCAG 1.4.10 and 1.4.4: nothing is wider than the screen at 360 px or at 200% text, and a control is at least the app's target size. Layout needs a browser, so the rules are read from the styles.
const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
const rule = (css: string, selector: string): string => { const at = css.indexOf(`${selector} {`); return at < 0 ? '' : css.slice(at, css.indexOf('}', at)); };

describe('lists of people', () => {
  it.each(['./setup/UnfinishedSetups.svelte', './profile/ProfilePicker.svelte'])('%s: the column may be narrower than its longest word', (file) => {
    expect(rule(read(file), '  ul')).toContain('grid-template-columns: minmax(0, 1fr)');
  });
  it('a long name in the unfinished list wraps', () => {
    const name = rule(read('./setup/UnfinishedSetups.svelte'), '.name');
    expect(name).toContain('min-width: 0');
    expect(name).toContain('overflow-wrap: anywhere');
  });
});

describe('settings fields', () => {
  it('a field with no type of its own, an address and a text box look and measure like the rest', () => {
    const css = read('./settings/settings.css');
    const at = css.indexOf(".settings input[type='month']"), block = css.slice(at, css.indexOf('}', at));
    for (const selector of ['.settings input:not([type])', ".settings input[type='url']", '.settings textarea']) expect(block).toContain(selector);
    expect(block).toContain('min-height: var(--target)');
  });
});
