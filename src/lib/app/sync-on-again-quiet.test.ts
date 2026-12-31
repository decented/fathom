import { afterEach, describe, expect, it } from 'vitest';
import { type Family, familyOnRelay, type Phone, save } from '../../../test/fixtures/family-on-relay';
import { arrived, change, FIRST_RELAY, FOUND, head, look, OFF, ON, STILL_OFF } from '../../../test/fixtures/sync-off-and-on';
import { relaysToLookAt } from '../views/storage';

// Spec 05 §1 "Sync turned off, and on again": with sync off no phone opens a way to a relay without a press, and none does where sync was never on.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const family = async (seed: string, o: Parameters<typeof familyOnRelay>[1] = {}): Promise<Family> => { const f = await familyOnRelay(`sync on again, quiet: ${seed}`, o); open.push(f); return f; };
const offered = (p: Phone, person: string) => relaysToLookAt(p.session.snapshot()!, person, p.key.pubkey);
/** Opened anew, to the front, online again, and a day open. */
async function aDay(f: Family, phones: readonly Phone[]): Promise<void> {
  for (const p of phones) { await p.close(); await p.open(); p.env.set({ visible: false }); await f.pass(1); p.env.set({ visible: true }); p.env.set({ online: false }); await f.pass(1); p.env.set({ online: true }); }
  for (let hour = 0; hour < 24; hour++) { await f.w.clock.advance(3_540_000); await f.pass(1); }
}

describe('no relay is asked without a press', () => {
  it('on a child\'s phone and on the managing guardian\'s second one with sync off', { timeout: 900_000 }, async () => {
    const f = await family('others'), mum = await f.phone('mum'), laptop = await f.phone('laptop'), sam = await f.phone('sam'); await f.pass(20);
    await change(f, mum, OFF); const others = [laptop, sam];
    await f.until(() => others.every((p) => head(p).storage.mode === 1), 60); await f.pass(20);
    const quiet = others.map((p) => p.net.opened); for (const p of others) p.net.asked.splice(0);
    await save(sam, f.sam.pubkey, 3, 'own'); await save(laptop, f.mum.pubkey, 4); await aDay(f, others);
    // The version that turned sync on again lies on the relay, and still nobody asks.
    await change(f, mum, ON); await arrived(f, mum, ...others); await aDay(f, others);
    expect([others.map((p) => p.net.opened), others.map((p) => p.net.asked), others.map((p) => head(p).storage.mode)]).toEqual([quiet, [[], []], [1, 1]]);
    expect([offered(laptop, f.mum.pubkey), offered(sam, f.sam.pubkey)]).toEqual([[FIRST_RELAY], [FIRST_RELAY]]);
    expect(await look(f, sam)).toEqual(FOUND); expect([...new Set(sam.net.asked)]).toEqual([FIRST_RELAY]);
  });
  it('nor after a press that found sync still off', { timeout: 900_000 }, async () => {
    const f = await family('one look'), mum = await f.phone('mum'), sam = await f.phone('sam'); await f.pass(20);
    await change(f, mum, OFF); await f.until(() => head(sam).storage.mode === 1, 60); await f.pass(20);
    const before = sam.net.opened; expect(await look(f, sam)).toEqual(STILL_OFF); expect(sam.net.opened).toBe(before + 1);
    sam.net.asked.splice(0); await aDay(f, [sam]); expect([sam.net.opened, sam.net.asked]).toEqual([before + 1, []]);
  });
  it('never where sync was never on: not even a press asks, and no phone offers one', { timeout: 900_000 }, async () => {
    const f = await family('never', { never: true }), mum = await f.phone('mum'), laptop = await f.phone('laptop'), dad = await f.phone('dad'), sam = await f.phone('sam'), phones = [mum, laptop, dad, sam], persons = [f.mum, f.mum, f.dad, f.sam];
    expect(phones.map((p) => head(p).storage.mode)).toEqual([1, 1, 1, 1]);
    for (const [k, p] of phones.entries()) await save(p, persons[k]!.pubkey, k + 1, p === sam ? 'own' : 'family');
    await aDay(f, phones);
    for (const [k, p] of phones.entries()) { expect(offered(p, persons[k]!.pubkey)).toEqual([]); expect(await look(f, p)).toEqual({ kind: 'refused', reason: 'not-now' }); }
    for (const p of phones) p.session.requestOutbox();
    await f.pass(10);
    expect(phones.map((p) => [p.net.opened, p.net.asked])).toEqual(phones.map(() => [0, []]));
  });
});
