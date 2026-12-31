import { render } from 'svelte/server';
import { expect, it } from 'vitest';
import ReadingLine from './ReadingLine.svelte';

// The line of a removal's question that changes while it is open (02 §4), as the page shows it, without what only keeps its room.
const ONE = 'wss://one.example', TWO = 'wss://two.example/a';
const KEEP = 'If you still have it, open Fathom there while you’re online and wait until Settings, Sync there says “No changes from this device are waiting for confirmation.” That can take a day or two. Then remove it here.';
const hidden = (n: number) => `Nothing it wrote has been confirmed. All of it will be hidden on every phone (items so far: ${n}). ${KEEP}`;
const text = (how: 'reading' | 'short' | 'silent' | 'read', count: number | null = 0, device = 'Phone', more: { relays?: string[]; family?: string[]; waits?: boolean; since?: number; solo?: boolean } = {}) => {
  const html = render(ReadingLine, { props: { how, count, device, ...more } }).body.replace(/<!--.*?-->/g, '');
  const [, before = '', said = '', after = ''] = /^(.*?)<div role="status"[^>]*>(.*?)<\/div>(.*)$/s.exec(html.replace(/^.*?<p/s, '<p')) ?? [];
  const plain = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return { said: plain(said), warns: said.includes('warn'), room: after.split('aria-hidden="true"').slice(1).map((s) => (s.match(/<p/g) ?? []).length), first: plain(before) };
};

it('says while it reads that some may be lost, and by itself what is left to say once all is read', () => {
  expect(text('reading')).toMatchObject({ said: 'Fathom is still reading what Phone wrote lately. If you remove it now, some of that may be lost.', warns: true });
  expect(text('reading', 3).said).toBe(`Fathom is still reading what Phone wrote lately. If you remove it now, some of that may be lost. ${hidden(3)}`);
  expect(text('read')).toMatchObject({ said: 'Fathom has now read everything it has sent. Anything it wrote and hasn’t sent yet will be hidden.', warns: false });
  expect(text('read', 3)).toMatchObject({ said: hidden(3), warns: true });
});
it('says so where the reading stopped short, also of a device without a name', () => {
  expect(text('short').said).toBe('What Phone wrote lately may be lost. Fathom hasn’t read all of it yet.');
  expect(text('short', 2).said).toContain(hidden(2));
  expect(text('short', null, '').said).toBe('What it wrote lately may be lost. Fathom hasn’t read all of it yet.');
});
it('names the relays that gave nothing, and never says then that all is read', () => {
  expect(text('silent', 0, 'Phone', { relays: [ONE] })).toMatchObject({ said: `Fathom has read all it could get. ${ONE} didn’t answer, so what Phone sent only there may be lost.`, warns: true });
  expect(text('silent', 0, 'Phone', { relays: [ONE, TWO] }).said).toBe(`Fathom has read all it could get. ${ONE} and ${TWO} didn’t answer, so what Phone sent only to them may be lost.`);
  expect(text('silent', null, '', { relays: [ONE] }).said).toBe(`Fathom has read all it could get. ${ONE} didn’t answer, so what the device sent only there may be lost.`);
  expect(text('silent', null, '', { relays: [ONE, TWO] }).said).toBe(`Fathom has read all it could get. ${ONE} and ${TWO} didn’t answer, so what the device sent only to them may be lost.`);
  expect(text('silent', 2, 'Phone', { relays: [ONE] }).said).toContain(`may be lost. ${hidden(2)}`);
  expect(text('silent', 0, 'Phone', { relays: ['wss://one.example/\n\u202e'] }).said).toContain('wss://one.example/\\u000a\\u202e didn’t'); // as Settings shows it
});
it('keeps room for all but one of the family\'s relays, the longest of them, since those could still turn out not to answer', () => {
  const room = (family?: string[]) => { const html = render(ReadingLine, { props: { how: 'reading', count: 0, device: 'Phone', ...(family ? { family } : {}) } }).body; return html.split('aria-hidden="true"').slice(1).at(-1)!; };
  expect(text('reading', 0, 'Phone', { family: [ONE, TWO] }).room).toEqual([2, 2, 2]); expect(room([ONE, TWO])).toContain(`${TWO} didn’t`); expect(room([ONE, TWO])).not.toContain(ONE);
  expect(text('reading', 0, 'Phone', { family: [ONE] }).room).toEqual([2, 2]); // alone it is read or it isn't
});
it('says nothing of waiting where a no means no', () => {
  expect(text('silent', 0, 'Phone', { relays: [ONE], waits: false }).first).toBe(''); expect(text('silent', 0, 'Phone', { relays: [ONE] }).first).toContain('If you wait');
});
it('keeps the room of the longest it can become, and says what "Wait" does, whatever it says', () => {
  const all = (['reading', 'short', 'read'] as const).map((how) => text(how));
  expect(all.map((x) => x.room)).toEqual([[2, 2], [2, 2], [2, 2]]); expect(text('reading', null).room).toEqual([1, 1]); // without a number of its own there is less to become
  expect(new Set(all.map((x) => x.first))).toEqual(new Set(['If you wait, nothing changes yet and Phone still gets everything. Fathom asks you again once it has read all it can get.']));
});
