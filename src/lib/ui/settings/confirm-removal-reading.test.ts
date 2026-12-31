import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import type { Confirmation } from '../../app/confirm';
import { t } from '../t';
import ConfirmChange from './ConfirmChange.svelte';
import { momentLabel } from './format';

// The question before a removal where the reading is over and a relay gave nothing (02 §4 "Read before the cut"): it names that relay, and its presses are those of any other removal.
const page = (request: Confirmation, solo = false) => {
  const html = render(ConfirmChange, { props: { request, solo, onanswer: () => undefined } }).body.replace(/<!--[^]*?-->/g, '').replace(/<div class="room[^]*?<\/div>/g, '');
  const plain = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return { said: plain(html), buttons: [...html.matchAll(/<button[^>]*>([^]*?)<\/button>/g)].map((m) => plain(m[1]!)) };
};
const silent = ['wss://two.example'], relays = ['wss://one.example', 'wss://two.example'], device = 'b'.repeat(64);

it('one\'s own device: names the relay, and a no is a no', () => {
  const out = page({ kind: 'remove-device', name: 'Phone', device, npub: null, count: 2, silent, relays, watch: () => () => undefined });
  expect(out.said).toContain('Fathom has read all it could get. wss://two.example didn’t answer, so what Phone sent only there may be lost.');
  expect(out.said.match(/items so far: 2/g)).toHaveLength(1); // with the line that can still change, not above it as well
  expect(out.said).not.toContain('If you wait'); expect(out.said).not.toContain('now read all'); expect(out.buttons).toEqual(['Cancel', 'Remove the device']);
});
it.each([true, undefined] as const)('a child\'s device (chosen: %s): the same', (chosen) => {
  const out = page({ kind: 'cut-child-device', name: 'Sam', person: 'a'.repeat(64), device, count: 0, silent, relays, watch: () => () => undefined, ...(chosen ? { chosen } : {}) });
  expect(out.said).toContain('Fathom has read all it could get. wss://two.example didn’t answer, so what the device sent only there may be lost.');
  expect(out.said).not.toContain('If you wait'); expect(out.buttons[0]).toBe('Cancel');
});
it('where all was read before it was asked, it says nothing of the reading', () => {
  const out = page({ kind: 'remove-device', name: 'Phone', device, npub: null, count: 0 });
  expect(out.said).not.toContain('Fathom has'); expect(out.buttons[0]).toBe('Cancel');
});

// What the question before a device of one's own is removed says of what will be hidden, and how to keep it (02 §4).
describe('a device of one\'s own, and what will be hidden', () => {
  const ask = (over: object, solo = false) => page({ kind: 'remove-device', name: 'Phone', device, npub: null, count: 0, ...over } as Confirmation, solo).said;
  const noon = Date.UTC(2026, 11, 3, 12) / 1000, watch = () => () => undefined;
  const keep = 'If you still have it, open Fathom there while you’re online and wait until Settings, Sync there says “No changes from this device are waiting for confirmation.” That can take a day or two. Then remove it here.';
  it('names the day of the last confirmation, and how many items so far', () => {
    expect(ask({ count: 2, since: noon })).toContain(`Anything it wrote after ${momentLabel(noon)} isn’t confirmed and will be hidden on every phone (items so far: 2). ${keep}`);
    expect(ask({ count: 2, since: noon }, true)).toContain(`Anything it wrote after ${momentLabel(noon)} isn’t confirmed and will be hidden on all your devices (items so far: 2). ${keep}`);
  });
  it('says that all of it is hidden where nothing was ever confirmed', () => {
    expect(ask({ count: 1 })).toContain(`Nothing it wrote has been confirmed. All of it will be hidden on every phone (items so far: 1). ${keep}`);
    expect(ask({ count: 4 }, true)).toContain(`Nothing it wrote has been confirmed. All of it will be hidden on all your devices (items so far: 4). ${keep}`);
  });
  it('says it also while what the device wrote is still being read', () => {
    for (const how of [{ unread: 'reading' }, { unread: 'short' }, { silent }]) expect(ask({ count: 3, since: noon, relays, watch, ...how })).toContain('will be hidden on every phone (items so far: 3).');
  });
  it('quotes the words Settings, Sync uses, and says nothing where everything is confirmed', () => {
    expect(keep).toContain(`“${t('today.allConfirmed')}”`);
    for (const over of [{ since: noon }, {}, { since: noon, unread: 'reading', relays, watch }]) expect(ask(over)).not.toMatch(/will be hidden|items so far|If you still have it/);
  });
});

// What the question before a child's own device is removed says of what the child wrote on it (02 §4 "Closed before it is cut").
describe('a child\'s own device, and what the child wrote on it', () => {
  const ask = (over: object) => page({ kind: 'cut-child-device', name: 'Sam', person: 'a'.repeat(64), device, count: 0, ...over } as Confirmation);
  it('where everything that came from it is kept, it names no number, and says that what it hasn\'t sent will be hidden and what to do first', () => {
    const out = ask({ chosen: true }); expect(out.said).toContain('It gets no new keys'); expect(out.said).toContain('What has reached this device from it is kept, also if somebody else wrote it. What Sam wrote on it and it hasn’t sent yet will be hidden for your whole family, for good. If you still have it, open Fathom there first and leave it open for a few minutes while it’s online.'); expect(out.said).not.toMatch(/can’t be kept|hides/); expect(out.buttons).toEqual(['Cancel', 'Remove the device']);
  });
  it('says how many can\'t be kept, where some can\'t', () => {
    expect(ask({ chosen: true, count: 3 }).said).toContain('3 of Sam’s latest items on it can’t be kept, because something Sam wrote before them hasn’t reached this device. Removing it hides them for your whole family, for good.');
  });
  it('and that the rest is kept, whoever wrote it: where some can\'t be, and while the reading isn\'t over', () => {
    const rest = 'Everything else that has reached this device from it is kept, also if somebody else wrote it. What Sam wrote on it and it hasn’t sent yet will be hidden', watch = () => () => undefined;
    for (const over of [{ count: 3 }, { unread: 'reading', relays, watch }, { unread: 'short', relays, watch }, { silent, relays, watch }]) { const { said } = ask({ chosen: true, ...over }); expect(said).toContain(rest); expect(said).not.toContain('What has reached this device'); }
    for (const over of [{ count: 3 }, { count: 3, all: true }, { chosen: true, anyway: true, count: 3 }]) expect(ask(over).said).not.toContain('also if somebody else wrote it'); // nothing that isn't confirmed is kept there
  });
  it('without a link from the child it says that all of them are hidden, and who can remove it without that', () => {
    const out = ask({ count: 4, others: ['Bea', 'Cal'] });
    expect(out.said).toContain('Removing it hides all 4 of those items for your whole family, for good.'); expect(out.said).toContain('Bea or Cal can remove it from their own device without losing them.');
    expect(ask({ count: 4 }).said).not.toContain('from their own device'); expect(ask({ count: 0 }).said).not.toMatch(/hides|hidden/);
  });
  it('without a link, on a phone of which nothing was ever confirmed, it says that everything written on it is hidden, not the latest of it', () => {
    const out = ask({ count: 4, all: true, others: ['Bea'] });
    expect(out.said).toContain('you can’t confirm what Sam wrote on it. Removing it hides everything Sam wrote on it (4) for your whole family, for good.'); expect(out.said).toContain('Bea can remove it from their own device without losing them.');
    expect(out.said).not.toMatch(/last|latest|stays with the family/);
  });
  it('"Remove it anyway" is asked about once more', () => {
    const out = ask({ chosen: true, anyway: true, count: 5 });
    expect(out.said).toContain('Remove Sam’s device anyway?'); expect(out.said).toContain('Everything Sam wrote on it that isn’t confirmed yet (5) is then hidden for your whole family, for good.'); expect(out.buttons).toEqual(['Cancel', 'Remove it anyway']);
  });
});
