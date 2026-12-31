import { render } from 'svelte/server';
import { afterEach, expect, it } from 'vitest';
import { type Family, familyOnRelay, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import ConfirmChange from '../ui/settings/ConfirmChange.svelte';
import { removeChildDevice } from './child-devices';

// Spec 02 §4 "The question", in the whole app over a relay: no device can tell what another wrote and hasn't sent, so the question before a child's phone is removed says what becomes of that.
const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const words = (q: object): string => render(ConfirmChange, { props: { request: { id: 'q', ...q } as never, onanswer: () => {} } }).body.replace(/<!--[^]*?-->/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

it('what a child\'s phone has sent is kept, what it hasn\'t is hidden, and the question says both once it has read', { timeout: 900_000 }, async () => {
  const f = await familyOnRelay('child unsent'); open.push(f); const mum = await f.phone('mum'), dad = await f.phone('dad'), sam = await f.phone('sam'); sam.state.connected = false; await f.pass(10);
  await save(sam, f.sam.pubkey, 201, 'own');
  expect(await f.until(() => [mum, dad].every((p) => shows(p, 201)), 60)).toBe(true);
  f.relay.away.for = (e) => e.pubkey === sam.key.pubkey; // the phone reaches nothing
  await save(sam, f.sam.pubkey, 202, 'own'); await f.pass(5);
  const asked: string[] = []; // "Wait" while it still reads, yes once it asks again
  mum.session.addHostPending('cut', (h, s) => removeChildDevice(h, { db: mum.db, confirm: async (q) => { asked.push(words(q)); return !('unread' in q); } }, { device: sam.key.pubkey }, s)); mum.session.retry();
  expect(await f.until(() => takes(mum, sam.key.pubkey) === 'removed', 300)).toBe(true); await f.pass(10);
  f.relay.away.for = null; sam.session.retry(); await f.pass(120);
  expect([mum, dad].map((p) => [201, 202].map((n) => shows(p, n)))).toEqual([[true, false], [true, false]]);
  const last = asked.at(-1)!;
  expect(last).toContain('What has reached this device from it is kept'); expect(last).toContain('hasn’t sent yet will be hidden for your whole family, for good. If you still have it, open Fathom there first');
});
