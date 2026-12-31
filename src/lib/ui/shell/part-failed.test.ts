import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';

// A part of a screen whose code does not load (offline before it was cached, or a release that removed the old files) says so and offers a way on,
// rather than leaving a gap or a loading line for ever (07 §1, no dead ends). A browser may keep a failed `import()` and answer it again from memory,
// so Try again reloads the page, as the frame's own line does (lazy-part.svelte.ts).
const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file: string): string => readFileSync(root + file, 'utf8');
const screens = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.svelte')).map((f) => f.replaceAll('\\', '/'));
const pages = readdirSync(root + '../../routes', { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.svelte')).map((f) => '../../routes/' + f.replaceAll('\\', '/'));

describe('every part loaded on demand has a failure branch', () => {
  it.each([...screens, ...pages].filter((f) => read(f).includes('{#await ')))('%s', (file) => {
    for (const [block] of read(file).matchAll(/\{#await [\s\S]*?\{\/await\}/g)) {
      // `part()` never rejects: the frame shows its own line.
      if (!block.startsWith('{#await part(')) expect(block, block).toContain('{:catch}');
    }
  });
  it('covers the screens', () => {
    expect(screens).toContain('shell/DeviceSetupFrame.svelte');
    expect(screens.length).toBeGreaterThan(50);
    expect(pages).toContain('../../routes/setup/+page.svelte');
  });
});

describe('the line for a part that did not load', () => {
  it('says so, with Try again, in a button that submits no form', async () => {
    const { default: PartFailed } = await import('./PartFailed.svelte');
    const html = render(PartFailed, { props: {} }).body;
    expect(html).toContain('role="alert"');
    expect(html).toContain('This part didn');
    expect(html).toMatch(/<button type="button"[^>]*>Try again<\/button>/);
  });
  it('reloads the page, to the given place where there is one', () => {
    expect(read('shell/PartFailed.svelte')).toContain('to === undefined ? location.reload() : location.replace(to)');
  });
});

describe('the device settings read', () => {
  it('has a failure branch, with a way to read again', () => {
    const source = read('settings/ThisDeviceSection.svelte');
    expect(source).toMatch(/timeoutsFailed = true/);
    expect(source).toContain("t('settings.timeout.loadFailed')");
    expect(source).toContain('onclick={() => timeoutRead++}');
  });
});
