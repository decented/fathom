import { afterEach, describe, expect, it } from 'vitest';
import { type Family, familyOnRelay, opensWith, type Phone, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { removeChildDevice, unbatchedCount } from './child-devices';

// A child's own phone is removed, whole app: what the child wrote on it stays readable on both parents' phones, whichever of them removes it, and also when both do at the same time (spec 02 §4 "Closed before it is cut").

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });

/** Mum, Dad and Sam's phone, which has no My Signet: nothing of what Sam wrote on it is in a batch. */
async function family(seed: string): Promise<{ f: Family; mum: Phone; dad: Phone; sam: Phone; wrote: number[] }> {
  const f = await familyOnRelay(seed); open.push(f); const mum = await f.phone('mum'), dad = await f.phone('dad'), sam = await f.phone('sam'); sam.state.connected = false; await f.pass(10);
  const wrote = [201, 202, 203, 204]; for (const n of wrote) await save(sam, f.sam.pubkey, n, 'own');
  expect(await f.until(() => [mum, dad].every((p) => wrote.every((n) => shows(p, n))), 60)).toBe(true);
  for (const p of [mum, dad]) expect(unbatchedCount(p.session.snapshot(), sam.key.pubkey, f.sam.pubkey)).toBeGreaterThanOrEqual(wrote.length);
  return { f, mum, dad, sam, wrote };
}
const remove = (from: Phone, device: string, asked: number[]): void => { from.session.addHostPending('cut', (h, s) => removeChildDevice(h, { db: from.db, confirm: async (q) => { asked.push((q as { count: number }).count); return true; } }, { device }, s)); from.session.retry(); };
/** A parent writes in the child's own vault: a to-do, since an entry there is the child's alone to write (06 §4). */
const todo = async (f: Family, from: Phone, n: number): Promise<string> => {
  const r = await from.session.fathom().save({ vaultOwner: f.sam.pubkey, tierName: 'own', content: { type: 'todo', item: n.toString(16).padStart(32, '0'), op: 'create', set: { title: `todo ${n}`, owner: f.sam.pubkey, deadline: { kind: 'soft', date: '2026-10-15' } } } });
  if (!r.ok) throw new Error(JSON.stringify(r)); return r.event.id;
};
const read = (p: Phone, ns: readonly number[]): number[] => ns.filter((n) => shows(p, n));

describe('a child\'s phone is removed, and what the child wrote on it is still read', { timeout: 900_000 }, () => {
  it.each(['mum', 'dad'] as const)('%s removes it: both parents read all of it, nothing written on it afterwards, and it reads nothing saved after them', async (who) => {
    const { f, mum, dad, sam, wrote } = await family(`child writing ${who}`), by = who === 'mum' ? mum : dad, asked: number[] = [];
    remove(by, sam.key.pubkey, asked);
    expect(await f.until(() => [mum, dad].every((p) => takes(p, sam.key.pubkey) === 'removed'), 90)).toBe(true); await f.pass(20);
    expect({ asked, mum: read(mum, wrote), dad: read(dad, wrote) }).toEqual({ asked: [0], mum: wrote, dad: wrote });
    // The lost phone goes on, online, in somebody's hand.
    await save(sam, f.sam.pubkey, 205, 'own').catch(() => undefined); const later = [await save(mum, f.mum.pubkey, 206), await save(dad, f.dad.pubkey, 207), await todo(f, mum, 208), await todo(f, dad, 209)];
    expect(await f.until(() => later.every((id) => f.relay.events.some((e) => e.id === id)), 60)).toBe(true); await f.pass(20);
    expect(read(mum, [205])).toEqual([]); expect(read(dad, [205])).toEqual([]); expect(read(mum, wrote)).toEqual(wrote);
    expect(read(mum, [206, 207, 208, 209])).toEqual([206, 207, 208, 209]); expect(read(sam, [206, 207, 208, 209])).toEqual([]); expect(later.filter((id) => opensWith(f, id, [sam.key], []))).toEqual([]);
  });

  it('both parents remove it at the same time, neither knowing of the other: both read all of it', async () => {
    const { f, mum, dad, sam, wrote } = await family('child writing both'), asked: number[] = [], parents = [mum.key.pubkey, dad.key.pubkey];
    f.relay.away.for = (e) => parents.includes(e.pubkey); remove(mum, sam.key.pubkey, asked); remove(dad, sam.key.pubkey, asked);
    expect(await f.until(() => [mum, dad].every((p) => takes(p, sam.key.pubkey) === 'removed'), 90)).toBe(true);
    const cuts = (p: Phone): string[] => [...new Set(p.session.snapshot()!.ledger.devices.get(sam.key.pubkey)!.cuts.map((c) => c.cut))];
    expect(cuts(mum)).not.toEqual(cuts(dad)); f.relay.away.for = null;
    expect(await f.until(() => [mum, dad].every((p) => cuts(p).length === 2), 120)).toBe(true); await f.pass(20);
    expect({ asked, mum: read(mum, wrote), dad: read(dad, wrote) }).toEqual({ asked: [0, 0], mum: wrote, dad: wrote });
  });
});
