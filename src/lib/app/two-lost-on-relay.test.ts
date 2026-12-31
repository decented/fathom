import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { familyWorld } from '../../../test/fakes/family-world';
import { type Family, familyOnRelay, type Name, opensWith, type Phone, removeDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { readRootsIndex, rootKeyName, tierKey, toHex } from '../core';
import { readFactHeader } from '../core/crypto/fact-cipher';
import { openFact } from '../core/events/seal';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { goOnWithRestore, makeExport, RECOVERY_ID, restoreFromFile, resumeRecovery } from './backup';
import { restoreRecoverKey } from './device-db';
import { beginRemoveDevice, DEVICE_REMOVAL_FLOW, runRemoveDevice } from './device-removal';
import { answerUsedBefore, signIn } from './first-run';
import { readRestoreWait } from './restore-wait';
import { currentRootOf } from './tier-rotation';

// One parent loses two devices one after the other, each removed by the next, while the other parent's phone is shut or is on for a part of it (spec 04 §6 "A removed device's own root", "While it can't be told").
// The whole app of each phone over the made-up relay; nobody presses anything. `root 1` is the first root of the child's vault, `root 2` the one that the first removal made, `root 3` the one of the second.
const open: Family[] = [], closing: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const c of closing.splice(0)) await c().catch(() => undefined); for (const f of open.splice(0)) await f.close(); });
const HOUR = 3_600_000;
type Seen = Pick<Phone, 'session'>;

type Lost = { firstBy: Name; lost: 'dadLaptop' | 'laptop'; last: Name; late: Name };
const DADS: Lost = { firstBy: 'dad', lost: 'dadLaptop', last: 'dadTablet', late: 'mum' }, MUMS: Lost = { firstBy: 'mum', lost: 'laptop', last: 'tablet', late: 'dad' };
async function begin(seed: string, { firstBy, lost, last, late }: Lost) {
  const f = await familyOnRelay(seed, { dadTablet: true }); open.push(f); const vault = f.sc.fx.vaults.sam, owner = f.sam.pubkey;
  const one = await f.phone(firstBy), other = await f.phone(late), tab = await f.phone(last), sam = await f.phone('sam'); await f.pass(15);
  const made = await other.session.withHost((h) => makeExport(h, { clock: f.w.clock, rng: f.w.rng, app: 'fathom test' })); if (!made.ok) throw new Error(made.reason); await other.close();
  const entry = (p: Seen) => p.session.snapshot()!.records.at(-1)!.vaults.find((v) => v.vaultId === vault.vaultId)!, root = (p: Seen): string => currentRootOf(p.session.snapshot()!, entry(p));
  const root1 = root(tab); await removeDevice(f, one, f[lost].pubkey); await f.pass(10); const root2 = root(tab); expect(root2).not.toBe(root1);
  await save(sam, owner, 500, 'own'); expect(await f.until(() => shows(tab, 500), 40)).toBe(true);
  const under = async (p: Seen, id: string): Promise<string> => readFactHeader((JSON.parse((await ('store' in p ? (p as Phone).store.events() : p.session.withHost((h) => h.store.events()))).find((x) => x.id === id)!.wire) as { content: string }).content).epochId.split('-')[1]!;
  let n = 2000;
  /** The root that a save in Sam's vault from this phone lies under now, or why there is none. */
  const saves = async (p: Seen): Promise<{ id: string; under: string } | { id: null; under: string }> => {
    const r = await p.session.fathom().save({ vaultOwner: owner, tierName: 'own', content: { type: 'todo', item: (n++).toString(16).padStart(32, '0'), op: 'create', set: { title: 'x', owner, deadline: { kind: 'soft', date: '2026-10-15' } } } });
    return r.ok ? { id: r.event.id, under: await under(p, r.event.id) } : { id: null, under: r.reason };
  };
  // One entry lies under root 2 for certain: whoever reads it has that root. The child's own, just now, can still lie under root 1.
  let between = await saves(tab); for (let i = 0; i < 30 && between.under !== root2.slice(0, 8); i++) { await f.pass(1); between = await saves(tab); }
  expect(between.under).toBe(root2.slice(0, 8)); expect(await f.until(() => f.relay.events.some((e) => e.id === between.id), 30)).toBe(true);
  /** Whether this phone has root 2, by the entry under it that it reads. */
  const reads2 = (p: Seen): boolean => p.session.snapshot()!.ledger.facts.has(between.id!);
  /** Whether one of the lost devices opens this, with every root it has and every key message that was sent to it. */
  const lostOpens = async (id: string): Promise<boolean> => {
    const roots = await Promise.all((await readRootsIndex(one.keys, vault.vaultId)).map(async (fp) => [fp.slice(0, 8), toHex((await one.keys.get(rootKeyName(vault.vaultId, fp)))!)] as const)), fact = f.relay.events.find((e) => e.id === id)!;
    return opensWith(f, id, [one.key, f[lost]], ['sam', 'dad', 'mum']) || openFact(fact, (tier, epoch) => { const held = roots.find(([fp]) => epoch.endsWith(fp)); return held ? tierKey(held[1], epoch, tier) : null; }).ok;
  };
  const day = async () => { for (let h = 0; h < 24; h++) await f.w.clock.advance(HOUR); };
  /** What this phone writes under, minute after minute, once it takes the second device for removed. */
  const watch = async (minutes: number, done: () => boolean, on: Seen = other): Promise<string[]> => {
    const seen: string[] = []; for (let i = 0; i < minutes && !(done() && seen.at(-1) === root(on).slice(0, 8)); i++) { await f.pass(1); await setTimeout(40); if (takes(on as Phone, one.key.pubkey) === 'removed') { const { under: at } = await saves(on); if (seen.at(-1) !== at) seen.push(at); } } return seen;
  };
  return { f, file: made.bytes, one, other, tab, sam, owner, vault, entry, root, root1, root2, reads2, saves, under, lostOpens, day, watch, keepers: vault.tiers.keepers! };
}

/** Mum's new phone: she signs in, says that she used Fathom before, and restores the file. What her restore asks about another device she answers with "it's gone". */
async function restoredPhone(f: Family, file: Uint8Array) {
  const w = familyWorld({ identity: f.sc.fx.people.mum.key, outboxEndpoints: browserEndpointCodec, seed: 'restored', clock: f.w.clock }); w.main.ports.loadOutboxTransport = async () => f.relay.transport() as never;
  const onError = (e: unknown): void => void f.errors.push(String(e)), signed = await signIn(w.signInPorts, { onUri: () => undefined }); if (!signed.ok) throw new Error(signed.reason); await answerUsedBefore(w.db, signed.profile.id, true);
  const out = await restoreFromFile((await w.db.profile(signed.profile.id))!, file, { db: w.db, locks: w.locks, clock: w.clock, rng: w.rng, keyStoreFor: w.keyStoreFor, openStore: w.familyPorts.openStore, deleteStore: w.familyPorts.deleteStore, reconnectSigner: w.main.ports.reconnectSigner, onError }, { confirmAnchor: async () => true, deviceLabel: 'New phone', platform: 'web' });
  if (!out.ok) throw new Error(JSON.stringify(out));
  const id = out.profile.id, session = await w.open(w.main.runtime, (await w.db.profile(id))!); session.subscribeSyncStatus(() => undefined); closing.push(() => w.main.runtime.closeProfile()); await resumeRecovery(session, { db: w.db, clock: w.clock, onError });
  /** Until the restore has ended; the minutes that took, or null. */
  const finish = async (most: number): Promise<number | null> => {
    for (let minutes = 0; minutes < most; minutes++) {
      if ((await w.db.setting(restoreRecoverKey(id))) === null) return minutes;
      const wait = readRestoreWait(session.state().scheduler.waiting.find((x) => x.what === RECOVERY_ID)?.detail); if (wait) await goOnWithRestore(session, { db: w.db }, wait);
      await f.pass(1); await setTimeout(20);
    }
    return null;
  };
  return { session, finish };
}
type Restored = Awaited<ReturnType<typeof restoredPhone>>;

describe('two devices of one parent lost one after the other', { timeout: 1_150_000 }, () => {
  it.each([['Dad loses two, and Mum\'s phone, which looks after the record, was shut', DADS], ['Mum loses two, and Dad\'s phone was shut', MUMS]] as const)('%s: on again it has both roots within half an hour, by itself', async (what, who) => {
    const t = await begin(`two lost ${what}`, who), { f, one, other, tab, sam } = t; await t.day(); await one.close(); await removeDevice(f, tab, one.key.pubkey); await f.pass(10);
    const root3 = t.root(tab); expect([t.root1, t.root2]).not.toContain(root3); await save(sam, t.owner, 501, 'own'); expect(await f.until(() => shows(tab, 501), 40)).toBe(true);
    await other.open(); const seen = await t.watch(30, () => shows(other, 500) && shows(other, 501) && t.reads2(other) && t.root(other) === root3);
    expect([shows(other, 500), shows(other, 501), t.reads2(other), t.root(other) === root3]).toEqual([true, true, true, true]); expect(seen.filter((x) => x !== 'no-key')).toEqual([root3.slice(0, 8)]);
    await f.pass(10); expect([t.entry(other).rootFp, t.entry(tab).rootFp]).toEqual([root3, root3]);
    const hers = await t.saves(other), his = await save(sam, t.owner, 502, 'own'); expect([hers.under, await t.under(sam, his)]).toEqual([root3.slice(0, 8), root3.slice(0, 8)]);
    expect(await f.until(() => shows(other, 502) && f.relay.events.some((e) => e.id === hers.id), 30)).toBe(true);
    for (const id of [hers.id!, his]) expect(await t.lostOpens(id)).toBe(false);
  });

  it('both on one day: the phone that was shut meanwhile writes under the last root within half an hour, and neither lost device opens it', async () => {
    const t = await begin('two lost on one day', DADS), { f, one, other, tab, sam } = t; await one.close(); await removeDevice(f, tab, one.key.pubkey); await f.pass(10); const root3 = t.root(tab); expect([t.root1, t.root2]).not.toContain(root3);
    await other.open(); const seen = await t.watch(30, () => shows(other, 500) && t.reads2(other) && t.root(other) === root3); expect([shows(other, 500), t.reads2(other), t.root(other) === root3]).toEqual([true, true, true]); expect(seen.filter((x) => x !== 'no-key')).toEqual([root3.slice(0, 8)]);
    // The child's phone goes by the record, which her phone has only now moved on.
    expect(await f.until(() => t.entry(sam).rootFp === root3, 15)).toBe(true); await f.pass(5);
    const { id } = await t.saves(other), his = await save(sam, t.owner, 502, 'own'); expect(await t.under(sam, his)).toBe(root3.slice(0, 8)); expect(await f.until(() => shows(other, 502) && f.relay.events.some((e) => e.id === id), 30)).toBe(true);
    for (const x of [id!, his]) expect(await t.lostOpens(x)).toBe(false);
  });

  it('the other phone is lost as well meanwhile, and restored on a new one from a backup made before both: once the restore has ended it writes under the last root, and neither lost device opens it', async () => {
    const t = await begin('two lost, restored', DADS), { f, one, tab } = t; await t.day(); await one.close(); await removeDevice(f, tab, one.key.pubkey); await f.pass(10); const root3 = t.root(tab); expect([t.root1, t.root2]).not.toContain(root3);
    const back = await restoredPhone(f, t.file); expect(await back.finish(120)).not.toBeNull(); const seen = await t.watch(30, () => t.root(back) === t.root(tab), back);
    expect(t.root(back)).toBe(t.root(tab)); expect([t.root1, t.root2].map((x) => x.slice(0, 8)).filter((x) => seen.includes(x))).toEqual([]); expect(await f.until(() => shows(back as unknown as Phone, 500) && t.reads2(back), 30)).toBe(true);
    const { id, under } = await t.saves(back); expect(under).toBe(t.root(tab).slice(0, 8)); expect(await f.until(() => f.relay.events.some((e) => e.id === id), 30)).toBe(true); expect(await t.lostOpens(id!)).toBe(false);
  });

  it('the other phone is on between the two removals and stays on: it writes under root 2, and under root 3 once the second is lost', async () => {
    const t = await begin('two lost, on between', DADS), { f, one, other, tab } = t; await t.day(); await other.open();
    // Its note can be here before the root itself is: nothing goes out meanwhile, and nothing under root 1 once the note is known.
    const first: string[] = []; for (let i = 0; i < 30 && first.at(-1) !== t.root2.slice(0, 8); i++) { await f.pass(1); await setTimeout(40); if (t.root(other) === t.root2) first.push((await t.saves(other)).under); }
    expect([...new Set(first)].filter((x) => x !== 'no-key')).toEqual([t.root2.slice(0, 8)]); expect(await f.until(() => shows(other, 500) && t.reads2(other), 10)).toBe(true);
    await one.close(); await removeDevice(f, tab, one.key.pubkey); const root3 = t.root(tab), seen = await t.watch(30, () => t.root(other) === root3); expect(seen).not.toContain(t.root1.slice(0, 8)); expect(seen.at(-1)).toBe(root3.slice(0, 8));
    const { id } = await t.saves(other); expect(await f.until(() => f.relay.events.some((e) => e.id === id), 30)).toBe(true); expect(await t.lostOpens(id!)).toBe(false);
  });

  it('the other phone, with root 2 and without the note of root 3, saves nothing in that vault; it removes a device of its own then, and all go on under one root that neither lost device has', async () => {
    const t = await begin('two lost, own removal', DADS), { f, one, other, tab } = t; await t.day(); await one.close();
    // The tablet's configurations of Sam's vault don't get to the relay yet; its removal of the phone does.
    f.relay.away.for = (e) => e.pubkey === tab.key.pubkey && e.tags.some((x) => x[0] === 'v' && x[1] === t.keepers); await removeDevice(f, tab, one.key.pubkey, 15); expect(f.relay.away.tried.length).toBeGreaterThan(0);
    await other.open(); expect(await f.until(() => takes(other, one.key.pubkey) === 'removed' && t.root(other) === t.root2 && shows(other, 500) && t.reads2(other), 30)).toBe(true);
    expect((await t.saves(other)).under).toBe('no-key'); await f.pass(5); expect((await t.saves(other)).under).toBe('no-key'); expect(t.entry(other).rootFp).toBe(t.root1);
    expect((await removeDevice(f, other, f.laptop.pubkey)).minutes).not.toBeNull(); const mine = t.root(other); expect([t.root1, t.root2]).not.toContain(mine); expect((await t.saves(other)).under).toBe(mine.slice(0, 8));
    f.relay.away.for = null; tab.session.retry(); expect(await f.until(() => t.root(other) === t.root(tab) && t.entry(other).rootFp === t.root(tab), 120)).toBe(true);
    const { id, under } = await t.saves(other); expect(under).toBe(t.root(tab).slice(0, 8)); expect(await f.until(() => f.relay.events.some((e) => e.id === id), 30)).toBe(true); expect(await t.lostOpens(id!)).toBe(false);
  });

  it('the device that removed the second one is shut before it could make new roots: the other phone writes nothing under root 1 once it knows of the removal', async () => {
    const t = await begin('two lost, shut before the roots', DADS), { f, one, other, tab } = t; await t.day(); await one.close();
    expect((await tab.session.withHost((h) => beginRemoveDevice(h, one.key.pubkey))).ok).toBe(true);
    tab.session.addHostPending(DEVICE_REMOVAL_FLOW, (h, s) => runRemoveDevice(h, { clock: f.w.clock, rng: f.w.rng, confirm: async () => true, onError: (e: unknown) => void f.errors.push(String(e)), checkpoint: async (at: string) => { if (at === 'remove-device:signed') await new Promise((_, stop) => { closing.push(async () => stop(new Error('shut'))); }); } } as never, s)); tab.session.retry();
    await f.pass(3); await setTimeout(200); await f.pass(3); f.relay.away.for = (e) => e.pubkey === tab.key.pubkey; await other.open();
    const seen = await t.watch(20, () => false); expect(takes(other, one.key.pubkey)).toBe('removed'); expect(seen).toEqual(['no-key']);
  });
});
