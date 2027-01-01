import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RESTORE_RECOVER_ID } from '../../app/device-db';
import { WAIT_PREFIX } from '../../app/restore-wait';

const at = vi.hoisted(() => ({ finishing: true, waiting: [] as { what: string; reason: string; detail?: string }[] }));
vi.mock('../shell/shell.svelte', () => ({ shell: { get finishingRestore() { return at.finishing; }, get snap() { return { sessionState: { scheduler: { waiting: at.waiting } } }; }, retryWork: () => {} } }));
const asked = vi.hoisted(() => ({ name: null as string | null }));
vi.mock('./finishing', async (load) => ({ ...(await load<typeof import('./finishing')>()), askedAboutDevice: () => asked.name }));
import RestoreBanner from './RestoreBanner.svelte';
import { t } from '../t';

// The banner of a restore that is finishing (spec 01 §4, 02 §2), which the frame loads only then.
const shown = (): string => render(RestoreBanner, { props: {} }).body.replace(/<!--.*?-->/g, '');
const buttons = (html: string): string[] => [...html.matchAll(/<button type="button"[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]!);

describe('the banner of a restore that is finishing', () => {
  beforeEach(() => { at.finishing = true; at.waiting = []; });
  it('says so while it runs, in a status line without a button', () => {
    const html = shown();
    expect(html).toMatch(/<div class="banner[^"]*" role="status">/); expect(html).toContain('Finishing your restore'); expect(buttons(html)).toEqual([]);
  });
  it('says who has to say yes before the old device can\'t read any more, and only where somebody else is asked', () => {
    asked.name = 'Mum'; expect(shown()).toContain('Until Mum has said yes to this device, your old one can still read what your family writes.');
    asked.name = null; expect(shown()).not.toContain('can still read');
  });
  it('names what is not read yet, and offers to try again or to go on without it', () => {
    at.waiting = [{ what: RESTORE_RECOVER_ID, reason: 'signer-refused', detail: `${WAIT_PREFIX}${JSON.stringify({ kind: 'relays', relays: ['relay.example'], managing: false, others: true })}` }];
    const html = shown();
    expect(html).toContain('relay.example'); expect(html).toContain('Other phones in your family'); expect(buttons(html)).toEqual(['Try again', 'Go on without it']);
  });
  it('says that a child\'s device may be there that can\'t be seen yet, and offers to go on', () => {
    at.waiting = [{ what: RESTORE_RECOVER_ID, reason: 'signer-refused', detail: `${WAIT_PREFIX}${JSON.stringify({ kind: 'unseen', children: ['ab'.repeat(32)], names: ['Sam'], others: false })}` }];
    const html = shown(); expect(html).toContain('Your old device wrote things for Sam that this device has no key for.'); expect(buttons(html)).toEqual(['Try again', 'Go on without it']);
  });
  it('says who no longer sees what while sync is off, and offers to go on or to give the restore up', () => {
    at.waiting = [{ what: RESTORE_RECOVER_ID, reason: 'signer-refused', detail: `${WAIT_PREFIX}${JSON.stringify({ kind: 'apart', names: ['Dad'], managing: true, others: false })}` }];
    const html = shown(); expect(html).toContain('you no longer see what Dad shared with you'); expect(html).toContain('can’t save anything for the children'); expect(buttons(html)).toEqual(['Go on', t('setup.restore.giveUp')]);
  });
  it('offers a way out where trying again may not help', () => {
    at.waiting = [{ what: RESTORE_RECOVER_ID, reason: 'signer-refused', detail: 'corrupt-setup' }]; expect(buttons(shown())).toHaveLength(2);
  });
  // Said even after the person pressed "Remove it": a stopped restore removes nothing, and whoever has a stolen phone could go on reading.
  it('says wherever a restore stops that it isn\'t done and that the old device may still have access', () => {
    for (const detail of ['recover: child-tier-missing', 'child-tier-missing', 'recover: cut-mismatch', 'recover: stuck:fold:x', 'old-not-removed']) {
      at.waiting = [{ what: RESTORE_RECOVER_ID, reason: 'signer-refused', detail }]; const html = shown();
      expect(html, detail).toMatch(/The restore (isn't|could not be) finished\./);
      expect(html, detail).toContain('Until the restore is done, your old device may still have access, and so may any other device you asked to remove, and you can\'t save or change anything here.'); expect(buttons(html), detail).toEqual(['Try again']);
    }
    at.waiting = [{ what: RESTORE_RECOVER_ID, reason: 'signer-refused', detail: 'corrupt-setup' }]; expect(shown()).toContain('Your old device may still have access.');
    expect(t('restore.finishing.stopWarning')).toContain('it may go on having access');
  });
  it('names another device the family still lists, and offers to say that it is gone or to give the restore up', () => {
    const ask = (label: string) => { at.waiting = [{ what: RESTORE_RECOVER_ID, reason: 'signer-refused', detail: `${WAIT_PREFIX}${JSON.stringify({ kind: 'device', device: 'd'.repeat(64), label, children: [], others: true })}` }]; return shown(); };
    expect(ask('Old laptop')).toContain('Old laptop'); expect(buttons(ask('Old laptop'))).toEqual(['Try again', 'I no longer have that device', 'Give this restore up']);
    expect(ask('')).toContain('another device of yours'); expect(ask('')).not.toContain('“”');
  });
  it('says of one the family hasn\'t confirmed that finishing removes it, and what to do where it is the person\'s own; what is only on it is said to be lost before that is confirmed', () => {
    const ask = (label: string) => { at.waiting = [{ what: RESTORE_RECOVER_ID, reason: 'signer-refused', detail: `${WAIT_PREFIX}${JSON.stringify({ kind: 'device', device: 'd'.repeat(64), label, children: [], unconfirmed: true, others: true })}` }]; return shown(); };
    expect(ask('Tablet')).toContain('Another device was added for you, “Tablet”, and your family hasn\'t confirmed it yet. Finishing this restore removes it. If it is yours, use “add a device” there and give this restore up here.');
    expect(buttons(ask('Tablet'))).toEqual(['Try again', 'I no longer have that device', 'Give this restore up']); expect(ask('')).toContain('Another device was added for you, and your family'); expect(ask('')).not.toContain('“”');
    for (const id of ['restore.finishing.goneWarning', 'restore.finishing.goneWarningUnnamed', 'restore.finishing.removeWarning', 'restore.finishing.removeWarningUnnamed', 'devices.confirm.added', 'devices.confirm.addedMore'] as const) expect(t(id, { device: 'Tablet', count: 2 }), id).toMatch(/only on (it|them) is lost for your family/);
  });
  it('once this device had joined, says that it can\'t take part while that one is there, and offers to remove it but nothing to give up', () => {
    const ask = (label: string) => { at.waiting = [{ what: RESTORE_RECOVER_ID, reason: 'signer-refused', detail: `${WAIT_PREFIX}${JSON.stringify({ kind: 'device', device: 'd'.repeat(64), label, children: [], again: true, others: true })}` }]; return shown(); };
    expect(ask('Tablet')).toContain('“Tablet”, and this device can\'t take part'); expect(buttons(ask('Tablet'))).toEqual(['Try again', 'Remove that device']); expect(ask('')).not.toContain('“”');
  });
  it('names the devices that stay removed, a child\'s with the child, and says how much stays hidden, each only where there is some; one press goes on', () => {
    const says = (names: object[], hidden: number) => { at.waiting = [{ what: RESTORE_RECOVER_ID, reason: 'signer-refused', detail: `${WAIT_PREFIX}${JSON.stringify({ kind: 'stay', names, stay: [], hidden, others: false })}` }]; return shown(); };
    const both = says([{ name: 'Old laptop', device: 'd'.repeat(64) }, { name: '', device: 'e'.repeat(64), child: 'Sam' }], 3);
    expect(both).toContain('Old laptop'); expect(both).toContain('Sam: '); expect(both).toContain('stay removed'); expect(both).toContain('Items: 3'); expect(buttons(both)).toEqual(['Go on']);
    expect(says([{ name: 'Old laptop', device: 'd'.repeat(64) }], 0)).not.toContain('Items:'); expect(says([], 3)).not.toContain('stay removed'); expect(says([], 3)).not.toContain('More devices');
    at.waiting = [{ what: RESTORE_RECOVER_ID, reason: 'signer-refused', detail: `${WAIT_PREFIX}${JSON.stringify({ kind: 'stay', names: [], stay: [], hidden: 0, more: ['d'.repeat(64), 'e'.repeat(64)], others: false })}` }];
    expect(shown()).toContain('More devices were added for you'); expect(shown()).toContain('How many: 2'); expect(buttons(shown())).toEqual(['Go on']);
  });
  // Every form is locked and core refuses the save, so nothing is kept to be sent later: "held" would say it was.
  it('says that nothing can be saved, never that new writing is held', () => {
    at.waiting = []; expect(shown()).toContain('You can\'t save or change anything here until it is done.');
    const all = Object.entries(JSON.parse(readFileSync('messages/en-GB.json', 'utf8')) as Record<string, unknown>).filter(([id]) => id.startsWith('restore.finishing.'));
    expect(all.filter(([, words]) => /\bheld\b/.test(String(words))).map(([id]) => id)).toEqual([]);
  });
  it('is gone once the restore is done', () => { at.finishing = false; expect(shown()).not.toContain('banner'); });
  it('is a part of the frame that loads on demand, so its words are not in the first page', () => {
    const frame = readFileSync(new URL('../shell/AppFrame.svelte', import.meta.url), 'utf8');
    expect(frame).toMatch(/\{#if shell\.finishingRestore\}\{#await part\(import\('\.\.\/backup\/RestoreBanner\.svelte'\)\) then banner\}/); expect(frame).not.toContain('restore.finishing.');
  });
  it('asks whether the child still uses a phone the old device had set up, with an answer for each, and says what goes without a question', () => {
    const wait = (w: object): void => { at.waiting = [{ what: RESTORE_RECOVER_ID, reason: 'signer-refused', detail: `${WAIT_PREFIX}${JSON.stringify({ ...w, others: false })}` }]; };
    wait({ kind: 'child', device: 'd', label: 'Red phone', name: 'Sam' }); expect(shown()).toContain('“Red phone” was set up for Sam on your old device. Does Sam still use it?'); expect(buttons(shown())).toEqual(['Sam still uses it', 'Remove it']);
    const kids = { named: [{ device: 'a'.repeat(64), name: 'Tablet', child: 'Sam' }], more: ['b'.repeat(64)], lived: false }; wait({ kind: 'stay', names: [], stay: [], hidden: 0, kids });
    expect(shown()).toContain('your family hasn&#39;t confirmed them'.replace('&#39;', "'")); expect(shown()).toContain('How many: 1.'); expect(buttons(shown())).toEqual(['Go on']);
    wait({ kind: 'stay', names: [], stay: [], hidden: 0, kids: { ...kids, more: [], lived: true } }); expect(shown()).toContain('The profiles your old device had for Sam are removed along with it.');
  });
});
