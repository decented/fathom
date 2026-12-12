import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// WCAG 2.2 AA for the theme tokens (spec 14 §8; M2 plan Task 13): 1.4.3 text 4.5:1, 1.4.11 UI boundaries and the focus ring 3:1.
// Reads the real tokens from theme.css so a changed colour cannot drift below the bar unnoticed.
const css = readFileSync('src/lib/ui/theme.css', 'utf8');

function tokens(block: string): Record<string, string> {
  return Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-f]{6});/g)].map((m) => [m[1]!, m[2]!]));
}
const lightBlock = /^:root \{([\s\S]*?)^\}/m.exec(css)![1]!;
const darkBlock = /@media \(prefers-color-scheme: dark\) \{\s*:root \{([\s\S]*?)^ {2}\}/m.exec(css)![1]!;
const light = tokens(lightBlock);
const dark = { ...light, ...tokens(darkBlock) };

const lum = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: string, b: string): number => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

const TEXT: [string, string][] = [
  ['text', 'bg'], ['text', 'surface'], ['text', 'surface-2'], ['text-muted', 'bg'], ['text-muted', 'surface'], ['text-muted', 'surface-2'],
  ['link', 'bg'], ['link', 'surface'], ['on-accent', 'accent'], ['danger', 'bg'], ['danger', 'surface'], ['ok', 'bg'], ['ok', 'surface'], ['accent', 'surface'], ['warn-text', 'warn-bg'],
  ...['blue', 'green', 'purple', 'orange', 'pink', 'red', 'teal', 'yellow'].map((c): [string, string] => [`person-${c}`, 'surface-2']),
  ['accent', 'surface-2'], ['ok', 'surface-2'],
];
const UI: [string, string][] = [
  ['border', 'bg'], ['border', 'surface'], ['focus', 'bg'], ['focus', 'surface'], ['accent', 'surface'], ['ok', 'surface'],
  ...['blue', 'green', 'purple', 'orange', 'pink', 'red', 'teal', 'yellow'].flatMap((c): [string, string][] => [[`person-${c}`, 'bg'], [`person-${c}`, 'surface'], [`person-${c}`, 'surface-2']]),
];

describe.each([['light', light], ['dark', dark]] as const)('theme contrast: %s', (_name, th) => {
  it.each(TEXT)('text %s on %s is at least 4.5:1', (fg, bg) => {
    expect(ratio(th[fg]!, th[bg]!), `${fg} ${th[fg]} on ${bg} ${th[bg]}`).toBeGreaterThanOrEqual(4.5);
  });
  it.each(UI)('boundary %s on %s is at least 3:1', (fg, bg) => {
    expect(ratio(th[fg]!, th[bg]!), `${fg} ${th[fg]} on ${bg} ${th[bg]}`).toBeGreaterThanOrEqual(3);
  });
});

describe.each([['light', light], ['dark', dark]] as const)('cut paper: %s', (_scheme, theme) => {
  for (const colour of ['blue', 'green', 'purple', 'orange', 'pink', 'red', 'teal', 'yellow']) {
    it(`keeps text, edges, focus and change stickers legible on the ${colour} frame`, () => {
      for (const bg of [theme[`frame-${colour}`]!, theme[`frame-deep-${colour}`]!]) {
        const ink = theme[`frame-ink-${colour}`]!;
        expect(ratio(ink, bg)).toBeGreaterThanOrEqual(4.5);
        expect(ratio(theme[`frame-edge-${colour}`]!, bg)).toBeGreaterThanOrEqual(3);
        // Frame focus uses the ink outline with a table-colour outer ring.
        expect(ratio(ink, theme[`frame-${colour}`]!)).toBeGreaterThanOrEqual(3);
      }
      const sticker = theme[colour === 'yellow' ? 'sticker-on-yellow' : 'sticker']!;
      expect(ratio(theme['sticker-ink']!, sticker)).toBeGreaterThanOrEqual(4.5);
    });
  }
  it('keeps text, edges and the ink focus outline legible on paper', () => {
    expect(ratio(theme['paper-ink']!, theme.paper!)).toBeGreaterThanOrEqual(4.5);
    expect(ratio(theme['paper-edge']!, theme.paper!)).toBeGreaterThanOrEqual(4.5);
  });
});
