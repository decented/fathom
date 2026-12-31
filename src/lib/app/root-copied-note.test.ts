import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { addressedTo, type Family, familyOnRelay, openMessage, type Phone, removeDevice, save, takes } from '../../../test/fixtures/family-on-relay';
import { buildRootHello, buildRootLock, epochId, fromHex, readFactTags, tierKey, type VerifiedEvent } from '../core';
import { openFact, sealFact } from '../core/events/seal';
import { rootFingerprint } from '../core/keys/vault';
import { insecureSeededRng } from '../core/ports';
import { currentRootOf } from './tier-rotation';

// A root's note that a second phone put back, and sends only once the device that made the root is removed (spec 04 §6 "A copied note"). Whole apps on one relay; the facts of the phone that is removed are
// written here with its key.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const ROOT = '5e'.repeat(32), FP = rootFingerprint(ROOT);
type Notes = Record<string, { n?: number; current?: boolean; by?: string[] }>;

/** Dad's phone, by its key alone: what it writes in Sam's vault, and what it can open. */
function dadsPhone(f: Family) {
  const key = f.sc.fx.devices.dadPhone, v = f.sc.fx.vaults.sam, rng = insecureSeededRng('dads phone'), epoch = epochId(1, v.root), keepers = v.tiers.keepers!, first = { id: epoch, root_fp: rootFingerprint(v.root) };
  let c = Math.max(...f.sc.events.filter((e) => e.pubkey === key.pubkey).map((e) => readFactTags(e)!.counter));
  const config = (set: object): void => f.relay.publish(sealFact({ key, tierId: keepers, epochId: epoch, tierKey: tierKey(v.root, epoch, keepers), content: { v: 1, l: String(900_000 + ++c), type: 'vault.config', item: v.vaultId, op: 'edit', set } as never, counter: c, createdAt: f.w.clock.nowSeconds(), rng }));
  return {
    key,
    makesRoot(n: number, to: readonly string[] = [f.mum.pubkey]): void {
      for (const recipient of to) f.relay.publish(buildRootLock({ device: key, recipient, vaultId: v.vaultId, root: ROOT, rng, clock: f.w.clock }));
      const tier = (name: string) => ({ name, members: [v.owner], epochs: [first, { id: epochId(1, ROOT), root_fp: FP }] });
      config({ roots: { [first.root_fp]: { current: false, n: 1 }, [FP]: { created: '2026-01-02T00:00:00.000Z', current: true, n } }, tiers: { [v.tiers.own!]: tier('own'), [keepers]: tier('keepers') } });
    },
    /** Its word to Mum's identity that the vault has this root (06 §5 (c)). */
    tellsMum: (n: number): void => f.relay.publish(buildRootHello({ device: key, recipient: f.mum.pubkey, vaultId: v.vaultId, rootFp: FP, n, rng, clock: f.w.clock })),
    leavesOut: (): void => config({ roots: {}, tiers: {} }),
    /** With the first roots, its own one and every key it was ever sent. */
    opens(id: string): boolean {
      const got = new Map<string, Uint8Array>(), fact = f.relay.events.find((e) => e.id === id); if (!fact) throw new Error('not on the relay');
      for (const e of f.relay.events) if (addressedTo(e, key.pubkey)) for (const [t, epochs] of Object.entries(openMessage(e, key)?.tiers ?? {})) for (const [ep, k] of Object.entries(epochs)) got.set(`${t} ${ep}`, fromHex(k, 32));
      return openFact(fact, (tier, ep) => got.get(`${tier} ${ep}`)?.slice() ?? [v.root, ROOT].filter((r) => ep.endsWith(rootFingerprint(r).slice(0, 8))).map((r) => tierKey(r, ep, tier))[0] ?? null).ok;
    },
  };
}
const samEntry = (f: Family, p: Phone) => p.session.snapshot()!.records.at(-1)!.vaults.find((x) => x.vaultId === f.sc.fx.vaults.sam.vaultId)!;
const samRoot = (f: Family, p: Phone): string => currentRootOf(p.session.snapshot()!, samEntry(f, p));
/** The roots above the first that this phone made itself for Sam's vault, with their numbers. */
const made = (f: Family, p: Phone): number[] => [...p.session.snapshot()!.ledger.facts.values()].filter((x) => x.author === p.key.pubkey && x.content.type === 'vault.config' && x.vaultOwner === f.sc.fx.vaults.sam.owner)
  .flatMap((x) => Object.values((x.content.set?.['roots'] ?? {}) as Notes).filter((r) => r.current === true && r.by === undefined && r.n! > 1).map((r) => r.n!)).sort();
/** Sam's vault has a configuration by Mum's phone, and an entry of Sam's from before. */
async function begun(f: Family, mum: Phone, sam: Phone): Promise<string> {
  const v = f.sc.fx.vaults.sam, first = rootFingerprint(v.root), tier = (name: string) => ({ name, members: [v.owner], epochs: [{ id: epochId(1, v.root), root_fp: first }] });
  const r = await mum.session.fathom().save({ vaultOwner: v.owner, tierName: 'keepers', content: { type: 'vault.config', item: v.vaultId, op: 'create', set: { vault: v.vaultId, roots: { [first]: { current: true, n: 1 } }, tiers: { [v.tiers.own!]: tier('own'), [v.tiers.keepers!]: tier('keepers') } } } });
  if (!r.ok) throw new Error(JSON.stringify(r)); const early = await save(sam, v.owner, 69, 'own'); expect(await f.until(() => [r.event.id, early].every((id) => f.relay.events.some((e) => e.id === id)), 60)).toBe(true); return early;
}
/** Mum's phone and Sam's each write in Sam's vault; whether the removed phone opens it. */
async function opensAfter(f: Family, mum: Phone, sam: Phone, gone: ReturnType<typeof dadsPhone>): Promise<boolean[]> {
  const owner = f.sc.fx.vaults.sam.owner, todo = await mum.session.fathom().save({ vaultOwner: owner, tierName: 'own', content: { type: 'todo', item: 'b2'.repeat(16), op: 'create', set: { title: 'After', owner, deadline: { kind: 'soft', date: '2026-10-15' } } } }); if (!todo.ok) throw new Error(JSON.stringify(todo));
  const ids = [todo.event.id, await save(sam, owner, 70, 'own')]; expect(await f.until(() => ids.every((id) => f.relay.events.some((e) => e.id === id)), 60)).toBe(true); return ids.map((id) => gone.opens(id));
}
/** Made-up minutes don't wait for the app's work, so real time goes by too. */
async function until(f: Family, check: () => boolean, most: number): Promise<boolean> { for (let i = 0; i < most && !check(); i++) { await f.pass(1); await setTimeout(50); } return check(); }

describe('a note that a second phone put back and sent only after the removal of the device that made the root', { timeout: 900_000 }, () => {
  // Only a phone that has the root puts its note back. The removed phone's own word goes with the removal, so the next number is one above those that are left: the record's, or that of the laptop's own copy.
  it.each([['only Mum\'s phone has the root', 2], ['Dad\'s laptop has it too and puts the note back as well', 6]] as const)('doesn\'t make that root the current one again where %s: every phone writes under the next one, and the removed phone opens none of it', async (_who, number) => {
    const f = await familyOnRelay('copied note'), both = number === 6; open.push(f); const mum = await f.phone('mum'), laptop = await f.phone('dadLaptop'), sam = await f.phone('sam'), gone = dadsPhone(f), first = rootFingerprint(f.sc.fx.vaults.sam.root); await f.pass(10);
    expect(gone.opens(await begun(f, mum, sam)), 'it could open what came before').toBe(true);
    /** The versions of Mum's, or of `by`, that name its root as current. */
    const copies = (p: Phone, by = mum) => [...p.session.snapshot()!.ledger.facts.values()].filter((x) => x.author === by.key.pubkey && x.content.type === 'vault.config' && (x.content.set?.['roots'] as Notes | undefined)?.[FP]?.current === true);
    // Her phone hands on to Dad a root of Sam's that it has, sooner or later: where his laptop is to be without it, that waits until the removal is done.
    const toDad = (e: VerifiedEvent): boolean => !both && addressedTo(e, f.dad.pubkey); f.relay.away.for = toDad;
    gone.makesRoot(5, both ? [f.mum.pubkey, f.dad.pubkey] : [f.mum.pubkey]); if (both) expect(await f.until(() => samRoot(f, laptop) === FP, 120), 'Dad\'s laptop reads it').toBe(true);
    expect(await f.until(() => samRoot(f, mum) === FP, 120), 'Mum\'s phone reads it').toBe(true); await f.pass(10);
    f.relay.away.for = (e) => e.pubkey === mum.key.pubkey || e.pubkey === laptop.key.pubkey || toDad(e); // from here on nothing of hers gets through, nor of his until both have done it
    gone.leavesOut(); expect(await f.until(() => copies(mum).length > 0 && (!both || copies(laptop, laptop).length > 0), 120), 'whoever has it puts it back').toBe(true);
    expect(copies(mum).map((x) => (x.content.set!['roots'] as Notes)[FP])).toEqual(copies(mum).map(() => expect.objectContaining({ n: 5, by: [gone.key.pubkey] })));
    const ids = copies(mum).map((x) => x.id), sent = (): string[] => ids.filter((id) => f.relay.events.some((e) => e.id === id)); await mum.close(); f.relay.away.for = toDad;
    expect((await removeDevice(f, laptop, gone.key.pubkey, 120)).minutes).not.toBeNull(); f.relay.away.for = null; expect([sent(), copies(laptop).length, copies(laptop, laptop).length > 0, await laptop.session.fathom().holdsRoot(f.sc.fx.vaults.sam.vaultId, FP)]).toEqual([[], 0, both, both]); const next = samRoot(f, laptop); expect([first, FP]).not.toContain(next);
    await mum.open(); expect(await until(f, () => sent().length === ids.length && ids.every((id) => laptop.session.snapshot()!.ledger.facts.has(id)), 400), 'her versions reach Dad\'s laptop').toBe(true);
    await until(f, () => [mum, laptop].every((p) => ![first, FP].includes(samRoot(f, p))) && takes(sam, gone.key.pubkey) === 'removed' && samEntry(f, mum).rootFp === samRoot(f, mum), 400); await f.pass(30);
    expect([mum, laptop, sam].map((p) => takes(p, gone.key.pubkey))).toEqual(['removed', 'removed', 'removed']); expect([samRoot(f, mum), samRoot(f, laptop)]).toEqual([next, next]); expect([made(f, laptop), made(f, mum)]).toEqual([[number], []]);
    expect(await opensAfter(f, mum, sam, gone)).toEqual([false, false]);
  });
  it('nor where the family record had come to name it, on the word of that phone from before: exactly one more root is made, by the phone that had removed it', async () => {
    const f = await familyOnRelay('listed root'); open.push(f); const mum = await f.phone('mum'), laptop = await f.phone('dadLaptop'), sam = await f.phone('sam'), gone = dadsPhone(f), first = rootFingerprint(f.sc.fx.vaults.sam.root); await f.pass(10); await begun(f, mum, sam);
    gone.makesRoot(5); expect(await f.until(() => samRoot(f, mum) === FP, 120), 'Mum\'s phone reads it').toBe(true); await f.pass(10);
    f.relay.away.for = (e) => e.pubkey === laptop.key.pubkey; // what Dad's laptop writes gets through later
    expect((await removeDevice(f, laptop, gone.key.pubkey, 120)).minutes).not.toBeNull(); const second = samRoot(f, laptop); expect([first, FP]).not.toContain(second); expect([made(f, laptop), takes(mum, gone.key.pubkey)]).toEqual([[2], 'live']); await laptop.close();
    gone.tellsMum(5); expect(await until(f, () => samEntry(f, mum).rootFp === FP, 400), 'the record names it').toBe(true); expect(samEntry(f, mum).rootN).toBe(5);
    f.relay.away.for = null; await laptop.open(); expect(await until(f, () => samEntry(f, laptop).rootN >= 5 && made(f, laptop).length > 1, 600), 'the next is made').toBe(true);
    const third = samRoot(f, laptop); expect([first, FP, second]).not.toContain(third); expect(await until(f, () => [mum, laptop].every((p) => samRoot(f, p) === third && samEntry(f, p).rootFp === third) && takes(sam, gone.key.pubkey) === 'removed', 600), 'on both, and in the record').toBe(true);
    await laptop.close(); await laptop.open(); await until(f, () => false, 60); await mum.close(); await mum.open(); await until(f, () => false, 60);
    expect([made(f, laptop), made(f, mum), samRoot(f, laptop), samRoot(f, mum)]).toEqual([[2, 6], [], third, third]); expect(await opensAfter(f, mum, sam, gone)).toEqual([false, false]);
  });
});
