import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// A button has its own light or dark background, so it takes the text colour made for it, never the colour of what it sits on: Today's rows are white on
// the table, and Edit and Delete there were white on white. The repository has no DOM test environment, so this reads the stylesheet.
describe('button text', () => {
  it('is the text colour on the button background, not inherited', () => {
    const theme = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');
    expect(theme).toMatch(/\nbutton \{\s*color: var\(--text\);\s*\}/);
    // After the reset that makes form controls inherit, so that it wins.
    expect(theme.indexOf('\nbutton {\n  color: var(--text)')).toBeGreaterThan(theme.indexOf('color: inherit;'));
  });
});
