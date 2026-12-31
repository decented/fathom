import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import { earlierNote } from './form.svelte';
import ItemSwitches from './ItemSwitches.svelte';

// What is said at a chosen item (spec 10 §4): the file gives its earlier versions as well, with what was taken out of it.
const at = (earlier: { versions: boolean; media: boolean }, showText = true, includeMedia = false, entry = true) => {
  const html = render(ItemSwitches, { props: { id: 'x', entry, showText, includeMedia, earlier, ontext: () => undefined, onmedia: () => undefined } }).body.replace(/<!--.*?-->/g, '');
  const said = /<p[^>]*id="x"[^>]*>(.*?)<\/p>/s.exec(html)?.[1]?.trim() ?? null, inputs = [...html.matchAll(/<input[^>]*>/g)].map((m) => m[0]);
  return { said, described: inputs.map((i) => i.includes('aria-describedby="x"')) };
};
const CHANGED = 'This item was changed after it was first written. The file also shows its earlier versions, with everything that was taken out since.';

describe('the switches of an item in an evidence file', () => {
  it('its text shown: say that the earlier versions go in, and of photos only where one was taken out', () => {
    expect(at({ versions: true, media: false })).toEqual({ said: CHANGED, described: [true, false] });
    expect(at({ versions: true, media: true })).toEqual({ said: `${CHANGED} Photos and recordings that were taken out can be opened with it too.`, described: [true, false] });
    expect(at({ versions: true, media: false }, true, false, false)).toEqual({ said: CHANGED, described: [true] }); // a project or a to-do has no photos
  });
  it('its text withheld and its photos included: say that those taken out go in', () => {
    expect(at({ versions: true, media: true }, false, true)).toEqual({ said: 'Photos and recordings that were taken out of it go into the file too.', described: [false, true] });
  });
  it('say nothing where there is nothing: one version, or neither text nor photos', () => {
    for (const [earlier, text, media] of [[{ versions: false, media: false }, true, true], [{ versions: true, media: true }, false, false], [{ versions: true, media: false }, false, true]] as const) expect(at(earlier, text, media)).toEqual({ said: null, described: [false, false] });
  });
});
describe('the line above "Make the file"', () => {
  it('says it once more for all that is chosen, and nothing where it applies to none', () => {
    expect(earlierNote([[], ['proof.earlierMediaOnly'], ['proof.earlier', 'proof.earlierMedia']])).toBe('proof.earlierNote');
    expect(earlierNote([[], ['proof.earlierMediaOnly']])).toBe('proof.earlierNoteMedia'); expect(earlierNote([[], []])).toBeNull();
  });
  it('stands right before the button', () => {
    expect(readFileSync('src/lib/ui/proof/ProofExport.svelte', 'utf8')).toMatch(/\{#if note\}<p class="note">\{t\(note\)\}<\/p>\{\/if\}\n  <div class="actions">/);
  });
});
