import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Review R8-10: about 35 buttons say `aria-disabled={busy}` while a press is out; they must look disabled too, and Keep must not hide the removal's confirmation
// while the removal is still running. The repository has no DOM test environment, so these read the stylesheet and the handler from the source.
const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('aria-disabled buttons look and act disabled', () => {
  it('the theme styles aria-disabled buttons as it styles disabled ones', () => expect(read('./theme.css')).toMatch(/button:disabled,\s*button\[aria-disabled='true'\]\s*\{\s*opacity: 0\.6;/));
  it('Keep does nothing while the removal is out', () => expect(read('./setup/RemoveSetup.svelte')).toMatch(/aria-disabled=\{busy\} onclick=\{\(\) => \{\s*if \(!busy\) onkeep\(\);\s*\}\}>\{t\('setup\.remove\.keep'\)\}/));
});
