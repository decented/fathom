import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { snapshotOf } from '../../../../test/fixtures/views';
import { newDeviceKey } from '../../core/events/fact-event';
import { insecureSeededRng } from '../../core/ports';
import RemovedHereLine from '../settings/RemovedHereLine.svelte';
import { removedAs, type RemovedAs } from './removed-line';

// A removed device's line (spec 15 §1, 02 §4): when it is due, and what it says. The whole app, a reopening included, is in removed-says-so.test.ts.
const said = (as: RemovedAs, quiet = false): string => render(RemovedHereLine, { props: { as, quiet } }).body.replace(/<!--.*?-->/g, '').replaceAll('&#39;', "'");

/** Mum's phone and laptop, both bound, so that the laptop can remove the phone. */
function twoOfMums() {
  const laptop = newDeviceKey(insecureSeededRng('removed-line-laptop'));
  const s = scenario({ laptop: { key: laptop, owner: 'mum' } }); s.standardFamily(); s.bindChild('mumPhone', laptop); s.batch('mumPhone');
  return { s, laptop: laptop.pubkey, phone: s.fx.devices.mumPhone.pubkey, kid: s.fx.devices.samPhone.pubkey };
}
const of = (s: ReturnType<typeof scenario>, device: string, role: 'guardian' | 'adult' | 'child' = 'guardian') => removedAs(snapshotOf(s), { device, role });

describe('when a device says that it was removed', () => {
  it('not while the removal is only a wish; once it counts, in the words for whose device it is; never on the person\'s other device', () => {
    const { s, laptop, phone, kid } = twoOfMums();
    s.removeByDevice('mumPhone', 'samPhone', '0');
    expect(of(s, kid, 'child')).toBeNull();
    s.batch('mumPhone');
    expect(of(s, kid, 'child')).toBe('child');
    expect(of(s, phone)).toBeNull();
    expect(of(s, laptop)).toBeNull();
  });
  it('a parent\'s, and alone with no family', () => {
    const { s, laptop, phone } = twoOfMums();
    s.removeByIdentity('mumPhone', 'dadPhone', 'dad', '0'); s.batch('mumPhone');
    const dad = s.fx.devices.dadPhone.pubkey;
    expect([of(s, dad, 'guardian'), of(s, dad, 'adult'), of(s, phone), of(s, laptop)]).toEqual(['parent', 'alone', null, null]);
  });
  it('goes again where the removal turns out not to count', () => {
    const { s, kid } = twoOfMums();
    s.removeByDevice('mumPhone', 'samPhone', '0'); s.batch('mumPhone');
    expect(of(s, kid, 'child')).toBe('child');
    // The phone that removed it is then removed by its identity: every removal it made is cancelled (02 §4 rule 2).
    s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0'); s.batch('dadPhone');
    expect(of(s, kid, 'child')).toBeNull();
  });
  it('what was written after its last batch is no longer shown on the removed device, and what came before still is', () => {
    const { s, kid } = twoOfMums(), BEFORE = 'b'.repeat(32), AFTER = 'f'.repeat(32);
    const wrote = (item: string, text: string) => s.fact('samPhone', 'sam', 'own', { type: 'entry', item, op: 'create', set: { date: '2026-01-01', mode: 'write', text } });
    const shown = () => [BEFORE, AFTER].map((item) => [...snapshotOf(s).model.items.values()].some((x) => x.item === item));
    wrote(BEFORE, 'before'); const { cut } = s.closeBy('samPhone', 'samPhone'); wrote(AFTER, 'after');
    expect(shown()).toEqual([true, true]);
    s.removeByDevice('mumPhone', 'samPhone', cut); s.batch('mumPhone');
    expect(of(s, kid, 'child')).toBe('child');
    expect(shown()).toEqual([true, false]);
  });
  it('says nothing before there is anything read', () => {
    expect(removedAs(null, { device: 'a'.repeat(64), role: 'guardian' })).toBeNull();
  });
});

const LOST = 'What is only on this device is then lost for good.';
const CHILD_FIRST = 'If a child has a profile here, open it first while you’re online and leave Fathom open for a few minutes, so that what they wrote last can be sent. Fathom can’t say for certain when all of it has arrived.';
const DELETE = `Fathom’s data has to be deleted from it first (on a phone, uninstall the app), for everybody who uses Fathom here. ${LOST}`;

describe('the words of a removed device\'s line', () => {
  it.each([
    ['parent', 'This device has been removed from your family. Nothing new can be saved on it. What was written on it last may not have reached the others, and may no longer be shown here. The rest can still be read. Use Fathom on another device if you can.', [DELETE, CHILD_FIRST]],
    ['alone', 'This device has been removed. Nothing new can be saved on it. What was written on it last may not have reached your other devices, and may no longer be shown here. The rest can still be read. Use Fathom on another device if you can.', [DELETE]],
  ] as const)('%s: how to use the device again is folded away under its first words', (as, shown, folded) => {
    const html = said(as);
    expect(html).toMatch(/^<div class="line[^"]*" role="status">/);
    expect(html).toContain(`<p>${shown}</p>`);
    expect(html).toMatch(/<details><summary>To use it on this one again<\/summary>/);
    expect([...html.slice(html.indexOf('<details>')).matchAll(/<p>([^<]*)<\/p>/g)].map((m) => m[1])).toEqual(folded);
  });
  it('child: all of it is shown', () => {
    const html = said('child');
    expect(html).toMatch(/^<div class="line[^"]*" role="status">/);
    expect(html).toContain('<p>This device isn’t connected to your family any more. Nothing new can be saved here. Your parents may not see what you wrote last, and it may no longer be shown here. The rest can still be read. Ask one of them to set it up again.</p>');
    expect(html).not.toContain('<details');
  });
  it('only a child\'s has the way to setting the phone up again, and not beside the Sync panel\'s words', () => {
    expect(said('child')).toMatch(/<\/p> *<\/div> *<p class="way[^"]*"><a class="button[^"]*" href="\/setup\/child-device">Set this up as a child's device<\/a><\/p>/);
    expect([said('parent'), said('alone'), said('child', true)].filter((html) => html.includes('<a'))).toEqual([]);
  });
  it('the copy beside the Sync panel\'s words is not announced a second time', () => {
    expect(said('child', true)).not.toContain('role=');
  });
  it('is in the page of the signed-in frame, loaded only where it is needed', () => {
    const frame = readFileSync(new URL('./AppFrame.svelte', import.meta.url), 'utf8');
    expect(frame.indexOf("part(import('../settings/RemovedHereLine.svelte'))")).toBeGreaterThan(frame.indexOf('<main id="main"'));
    expect(frame).toMatch(/\{#if removed\}\{#await part\(import\('\.\.\/settings\/RemovedHereLine\.svelte'\)\)/);
    expect(frame).not.toContain('removed.parent');
  });
});
