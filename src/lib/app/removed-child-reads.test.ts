import { afterEach, describe, expect, it } from 'vitest';
import { type Family, familyOnRelay, opensWith, type Phone, save, takes } from '../../../test/fixtures/family-on-relay';
import { removeChildDevice } from './child-devices';

// What a child's removed phone can still read (spec 04 §6), whole app: nothing saved on the phone that removed it, and of the other parent's what was written before their phone had heard of it. The
// question before the removal says so (`family.confirm.removeChildDeviceBody`).

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });

describe('what the family saves after a child\'s phone was removed', { timeout: 900_000 }, () => {
  it.each([['on', false], ['out of reach for an hour', true]] as const)('with the other parent\'s phone %s', async (_what, away) => {
    const f = await familyOnRelay(`removed child reads ${away}`), mum = await f.phone('mum'), dad = await f.phone('dad'), sam = await f.phone('sam'); open.push(f); await f.pass(20);
    const wrote: { by: Phone; knew: boolean; id: string }[] = []; let n = 100;
    const both = async (): Promise<void> => { for (const by of [mum, dad]) { const knew = takes(by, sam.key.pubkey) === 'removed'; wrote.push({ by, knew, id: await save(by, by.session.profile.person, ++n) }); } };
    if (away) { f.relay.away.for = (e) => e.pubkey === dad.key.pubkey; for (const k of ['facts', 'notices', 'wraps'] as const) f.relay.slow(k); }
    mum.session.addHostPending('cut', (h, s) => removeChildDevice(h, { db: mum.db, confirm: async () => true }, { device: sam.key.pubkey }, s)); mum.session.retry();
    await f.until(() => takes(mum, sam.key.pubkey) === 'removed', 60);
    await both(); for (const m of [1, 5, 30]) { await f.pass(m); await both(); }
    if (away) { f.relay.away.for = null; for (const k of ['facts', 'notices', 'wraps'] as const) f.relay.answer(k); }
    await f.until(() => takes(dad, sam.key.pubkey) === 'removed', 60); await f.pass(30); await both();
    const there = (id: string): boolean => f.relay.events.some((e) => e.id === id); await f.until(() => wrote.every((w) => there(w.id)), 60);
    const reads = wrote.filter((w) => opensWith(f, w.id, [sam.key], []));
    expect(wrote.filter((w) => !there(w.id))).toEqual([]);
    expect(reads.filter((w) => w.by === mum || w === wrote.at(-1))).toEqual([]);
    // Dad's phone hadn't heard of it: that is what the question has to say.
    expect(reads.length).toBeGreaterThan(away ? 3 : 0); if (away) expect(reads.every((w) => !w.knew)).toBe(true);
  });
});
