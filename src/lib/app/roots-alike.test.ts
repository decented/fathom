import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { type Family, familyOnRelay, type Phone, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { type AnyPhone, backupOf, canOpen, restoredPhone, todo } from '../../../test/fixtures/restored-family';
import { buildRootLock, epochId, openFact, readFactTags, readRootsIndex, rootFingerprint, sealFact, tierKey, type VerifiedEvent } from '../core';
import { readFactHeader } from '../core/crypto/fact-cipher';
import { insecureSeededRng } from '../core/ports';
import { successorConfig } from './device-removal';
import { currentRootOf } from './tier-rotation';

// Two roots of one vault whose fingerprints begin with the same 8 hex, so that their epochs have the same ids (spec 04 §6 "Which root serves an epoch"), and a fact whose place in the order nothing bears out
// (05 §3). Whole apps over one relay (family-on-relay.ts): one parent restores on a new phone, the other goes on with theirs.

let f: Family; afterEach(async () => { await f?.close(); });
/** Two roots whose fingerprints share their first 8 hex, found by trying small numbers (the later one's is the lower), and the name of a third like them that nobody has. */
const FIRST = 'd3f4'.padStart(64, '0'), SECOND = 'c493'.padStart(64, '0'), first = rootFingerprint(FIRST), second = rootFingerprint(SECOND), nobodys = first.slice(0, 8) + 'cd'.repeat(28);
type Snap = NonNullable<ReturnType<Phone['session']['snapshot']>>; type Parent = 'mum' | 'dad'; type Whose = 'own' | 'sam';
const vaultOf = (p: AnyPhone, owner: string) => p.session.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === owner)!;
const rootOf = (p: AnyPhone, owner: string): string => currentRootOf(p.session.snapshot()!, vaultOf(p, owner));
const statusOf = (p: AnyPhone, id: string): string | undefined => p.session.snapshot()!.ledger.status.get(id)?.kind;
async function until(check: () => boolean, most = 90): Promise<boolean> { for (let n = 0; n < most && !check(); n++) { await f.pass(1); await setTimeout(20); } return check(); }

/** The family writes, `who` makes a backup and goes on writing; then that phone is closed for good. `says` is what it still sends, each fact with its next counter. */
async function lostPhone(seed: string, who: Parent, whose: Whose, says: (at: { old: Phone; /** What it showed when it was closed. */ snap: Snap; raw(owner: Parent | 'sam', tier: string, content: object, l: string, root?: string): string; owner: string; vault: Parent | 'sam' }) => void) {
  const vault = whose === 'own' ? who : 'sam' as const; f = await familyOnRelay(seed, { configured: true, oneOfDads: true, roots: { [vault]: FIRST } });
  const old = await f.phone(who), other = await f.phone(who === 'mum' ? 'dad' : 'mum'), sam = await f.phone('sam'), me = f[who].pubkey, kid = f.sam.pubkey; await f.pass(5);
  if (who === 'dad') other.session.wantListDevices({ clock: f.w.clock, onError: (e: unknown) => void f.errors.push(String(e)), confirm: async () => true } as never);
  const wrote = [await save(old, me, 1), await save(sam, kid, 2, 'own')]; await f.pass(5); const file = await backupOf(f, old); wrote.push(await save(old, me, 3), await todo(old, kid, 4), await save(sam, kid, 5, 'own'), await save(other, f[who === 'mum' ? 'dad' : 'mum'].pubkey, 6)); await f.pass(5);
  await old.session.settled(); const snap = old.session.snapshot()!; await old.close(); await f.pass(1);
  let counter = Math.max(...[...f.relay.events, ...(await old.store.events()).map((r) => JSON.parse(r.wire) as VerifiedEvent)].filter((e) => e.kind === 4460 && e.pubkey === old.key.pubkey).map((e) => readFactTags(e)!.counter));
  // What the relay hasn't got yet of it, so that nothing is missing before what comes now.
  for (const row of await old.store.events()) if (row.kind === 4460 && row.author === old.key.pubkey && !f.relay.events.some((e) => e.id === row.id)) f.relay.publish(JSON.parse(row.wire) as VerifiedEvent);
  says({ old, snap, owner: f.sc.fx.people[vault].pubkey, vault, raw: (owner, tier, content, l, root = f.sc.fx.vaults[owner].root) => {
    const tierId = (f.sc.fx.vaults[owner].tiers as Record<string, string>)[tier]!, epoch = epochId(1, root);
    const e = sealFact({ key: old.key, tierId, epochId: epoch, tierKey: tierKey(root, epoch, tierId), content: { v: 1, ...content, l } as never, counter: ++counter, createdAt: f.w.clock.nowSeconds(), rng: insecureSeededRng(`raw ${counter}`) });
    f.relay.publish(e); return e.id;
  } });
  await f.pass(8);
  return { old, other, sam, me, his: f[who === 'mum' ? 'dad' : 'mum'].pubkey, kid, file, wrote, vault, owner: f.sc.fx.people[vault].pubkey };
}
type Lost = Awaited<ReturnType<typeof lostPhone>>;
/** The old phone names `fp` as the vault's current root, and sends the root to whoever may have it where there is one. */
const names = (fp: string, root?: string): Parameters<typeof lostPhone>[3] => ({ old, snap, raw, owner, vault }) => {
  const entry = snap.records.at(-1)!.vaults.find((v) => v.pubkey === owner)!;
  if (root) for (const to of vault === 'sam' ? [f.mum, f.dad] : [f.sc.fx.people[vault]]) f.relay.publish(buildRootLock({ device: old.key, recipient: to.pubkey, vaultId: entry.vaultId, root, rng: insecureSeededRng(`to ${to.name}`), clock: f.w.clock }));
  raw(vault, vault === 'sam' ? 'keepers' : 'private', successorConfig(snap, entry, fp, 2, '2026-01-01T00:00:00.000Z').req.content, '1000000');
};

/** Nothing is named: for comparison. */
const nothing = (): void => undefined;
const words = (vault: Parent | 'sam', n: number): [string, object] => { const item = n.toString(16).padStart(32, '0');
  return vault === 'sam' ? ['own', { type: 'todo', item, op: 'create', set: { title: `to-do ${n}`, owner: f.sam.pubkey, deadline: { kind: 'none' } } }] : ['family', { type: 'entry', item, op: 'create', set: { date: '2026-01-01', mode: 'write', text: `entry ${n}` } }]; };
const holds = async (p: AnyPhone, owner: string, fp: string): Promise<boolean> => (await readRootsIndex(p.keys, vaultOf(p, owner).vaultId)).includes(fp);
/** Whether a fact on the relay opens with this very root. */
const opensUnder = (id: string, root: string): boolean => { const e = f.relay.events.find((x) => x.id === id)!; return openFact(e, (tier, epoch) => (epoch.endsWith(rootFingerprint(root).slice(0, 8)) ? tierKey(root, epoch, tier) : null)).ok; };

/** The other parent's phone goes on reading what it read, and knows the child's devices. */
const readsAll = (lost: Lost, p: AnyPhone): void => {
  expect(lost.wrote.map((id) => statusOf(p, id)), 'what was written').toEqual(lost.wrote.map(() => 'accepted'));
  expect([f.sc.fx.devices.samPhone, f.sc.fx.devices.tabletSam, f.kid].map((d) => takes(p as Phone, d.pubkey)), 'the child\'s devices').toEqual(['live', 'live', 'live']);
};
/** The restore finishes, the old phone is out on both parents' phones, the vault has a root of its own, both read each other, and the old phone opens nothing of it. */
async function comesRight(lost: Lost) {
  const p = await restoredPhone(f, lost.old.name as Parent, lost.file), both = [p, lost.other] as const, minutes = await p.finish(90);
  expect(minutes, JSON.stringify([p.session.state().scheduler.waiting, f.errors])).not.toBeNull();
  await until(() => both.every((x) => takes(x as Phone, lost.old.key.pubkey) === 'removed')); expect(both.map((x) => takes(x as Phone, lost.old.key.pubkey))).toEqual(['removed', 'removed']);
  await until(() => both.every((x) => [lost.me, lost.kid].every((o) => ![first, second, nobodys, ...f.vaults().map((v) => rootFingerprint(v.root))].includes(vaultOf(x, o).rootFp) && rootOf(x, o) === rootOf(p, o))) && lost.wrote.every((id) => both.every((x) => statusOf(x, id) === 'accepted')), 180);
  expect(both.map((x) => vaultOf(x, lost.owner).rootFp.slice(0, 8) === first.slice(0, 8)), 'the next root').toEqual([false, false]); for (const x of both) readsAll(lost, x);
  const since = [await save(p as never, lost.me, 20), await todo(p, lost.kid, 21), await save(lost.other, lost.his, 22), await todo(lost.other, lost.kid, 23)], numbers = [20, 21, 22, 23];
  await until(() => both.every((x) => numbers.every((n) => shows(x as Phone, n))) && [21, 23].every((n) => shows(lost.sam, n))); expect(both.map((x) => numbers.map((n) => shows(x as Phone, n))), 'each parent reads the other').toEqual(both.map(() => numbers.map(() => true)));
  expect([21, 23].map((n) => shows(lost.sam, n)), 'the child reads both').toEqual([true, true]);
  expect(await canOpen(f, lost.old, lost.wrote[2]!), 'the check itself').toBe(true); expect(await Promise.all(since.map((id) => canOpen(f, lost.old, id))), 'what the old phone opens of it').toEqual(since.map(() => false)); expect(f.errors).toEqual([]);
  return p;
}

const WHERE = (['mum', 'dad'] as const).flatMap((who) => (['own', 'sam'] as const).map((whose) => [who, whose === 'own' ? 'their own vault' : 'a child\'s vault', whose] as const));
describe('a vault names a root like its first one before a parent restores (04 §6)', { timeout: 500_000 }, () => {
  it('the roots these tests use are alike', () => { expect(first).not.toBe(second); expect([second, nobodys].map((fp) => fp.slice(0, 8))).toEqual([first.slice(0, 8), first.slice(0, 8)]); });

  it.each(['mum', 'dad'] as const)('for comparison, nothing is named: %s restores, and the restore finishes', async (who) => {
    const lost = await lostPhone(`compared ${who}`, who, 'own', nothing); readsAll(lost, lost.other); await comesRight(lost);
  });

  it.each(WHERE)('%s restores, in %s, one that nobody has: everything under the first is still read, and the restore finishes', async (who, _where, whose) => {
    const lost = await lostPhone(`name ${who} ${whose}`, who, whose, names(nobodys)); readsAll(lost, lost.other);
    await comesRight(lost);
  });

  it.each(WHERE.filter(([, , whose]) => whose === 'sam'))('%s restores, in %s, one that was sent as well: what lies under either is read, what is written goes under the current one, and the restore finishes', async (who, _where, whose) => {
    let under = ''; const lost = await lostPhone(`root ${who} ${whose}`, who, whose, (at) => { names(second, SECOND)(at); under = at.raw(at.vault, ...words(at.vault, 40), '1000001', SECOND); }), both = whose === 'sam';
    expect([opensUnder(under, FIRST), opensUnder(under, SECOND), opensUnder(lost.wrote[both ? 3 : 0]!, FIRST)], 'the two are told apart by the key alone').toEqual([false, true, true]);
    expect(readFactHeader(f.relay.events.find((e) => e.id === under)!.content).epochId).toBe(epochId(1, FIRST));
    // The other parent has the roots of the child's vault, and of this parent's own only the keys that were sent.
    if (both) {
      lost.other.session.openMessages(); for (let n = 0; n < 60 && !(await holds(lost.other, lost.owner, second)); n++) { await f.pass(1); await setTimeout(20); }
      expect(await holds(lost.other, lost.owner, second), 'the other parent has it').toBe(true); await until(() => statusOf(lost.other, under) === 'accepted'); expect(statusOf(lost.other, under), 'what lies under it').toBe('accepted');
      const id = await todo(lost.other, lost.kid, 41); await until(() => f.relay.events.some((e) => e.id === id)); expect([opensUnder(id, FIRST), opensUnder(id, SECOND)], 'what is written now').toEqual([false, true]); lost.wrote.push(id);
    }
    readsAll(lost, lost.other); const p = await comesRight(lost);
    expect(await holds(p, lost.owner, second), 'the new phone has it').toBe(true); await until(() => statusOf(p, under) === 'accepted'); expect(statusOf(p, under), 'what lies under it, on the new phone').toBe('accepted');
  });
});

describe('a fact with the highest place in the order there can be, before a parent restores (05 §3)', { timeout: 500_000 }, () => {
  it.each([['mum', 'own'], ['mum', 'sam'], ['dad', 'own']] as const)('%s restores, and it lies in %s vault: the other parent goes on saving, and the restore finishes', async (who, whose) => {
    const lost = await lostPhone(`far ${who} ${whose}`, who, whose, ({ raw, vault }) => raw(vault, vault === 'sam' ? 'own' : 'family', { type: vault === 'sam' ? 'todo' : 'entry', item: '7e'.repeat(16), op: 'create', set: vault === 'sam' ? { title: 'far', owner: f.sam.pubkey, deadline: { kind: 'none' } } : { date: '2026-01-01', mode: 'write', text: 'far' } }, '9'.repeat(78)));
    const id = await save(lost.other, lost.his, 10); expect(BigInt(lost.other.session.snapshot()!.ledger.facts.get(id)!.l)).toBeLessThan(1000n); lost.wrote.push(id);
    await comesRight(lost);
  });
});
