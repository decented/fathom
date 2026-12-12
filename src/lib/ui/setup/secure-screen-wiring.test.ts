import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The repository has no DOM test environment, so what each screen holds the window secure for is read from its source: every screen that draws a set-up code or its check words
// holds the window from the moment that data exists (not from when it is drawn: the page is hidden before a thumbnail is taken) until it is gone or the screen is.
const read = (file: string): string => readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
const screens: readonly (readonly [string, RegExp])[] = [
  ['DeviceSetupSource.svelte', /\$effect\(\(\) => \{ if \(!\(view\.qr \|\| view\.words\)\) return; return holdSecureScreen\(\); \}\);/],
  ['DeviceSetupTarget.svelte', /\$effect\(\(\) => \{ if \(!\(view\.uri \|\| view\.dialogue\)\) return; return holdSecureScreen\(\); \}\);/],
  ['DeviceSetupPending.svelte', /\$effect\(\(\) => \{ if \(!\(initial\?\.uri \|\| initial\?\.dialogue\)\) return; return holdSecureScreen\(\); \}\);/],
  ['ChildDeviceSetupSource.svelte', /\$effect\(\(\) => \{ if \(!\(view\.qr \|\| view\.words\)\) return; return holdSecureScreen\(\); \}\);/],
  ['ChildDeviceSetupTarget.svelte', /\$effect\(\(\) => \{ if \(!view\.words\) return; return holdSecureScreen\(\); \}\);/],
];

describe('the screens that show a set-up code or its check words', () => {
  it.each(screens)('%s holds the window secure while it has them', (file, effect) => {
    const source = read(file);
    expect(source).toMatch(/import \{ holdSecureScreen \} from '\.\/secure-screen';/);
    expect(source).toMatch(effect);
  });
  it('no other set-up screen draws a QR code or check words without one of the above', () => {
    const drawing = ['DeviceSetupSourceDelivery.svelte', 'JoinStep.svelte', 'RestoreStep.svelte'].filter((file) => /words\.join|<QrCode|view\.qr/.test(read(file)));
    expect(drawing).toEqual([]);
  });
});
