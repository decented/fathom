import { afterEach, describe, expect, it } from 'vitest';
import * as nip44 from 'nostr-tools/nip44';
import { addressedTo, type Family, familyOnRelay, opensWith, type Phone, removeDevice, removeKidDevice, takes } from '../../../test/fixtures/family-on-relay';
import { itemKey, readFactTags, type VerifiedEvent } from '../core';
import { rootFingerprint } from '../core/keys/vault';
import { storeRoot } from '../core/keys/keyring';
import { successorConfig } from './device-removal';
import { currentRootOf } from './tier-rotation';

// The note of a child's newer root, left out by a configuration that a phone wrote without having read the one with it (spec 04 §6 "A root's note isn't lost"). Whole apps on one relay.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const KIDS = ['sam', 'ada'] as const;
const rootsOn = (f: Family, p: Phone): string[] => { const snap = p.session.snapshot()!; return KIDS.map((kid) => currentRootOf(snap, snap.records.at(-1)!.vaults.find((v) => v.vaultId === f.sc.fx.vaults[kid].vaultId)!)); };
const firstRoots = (f: Family): string[] => KIDS.map((kid) => rootFingerprint(f.sc.fx.vaults[kid].root));
const configs = (f: Family): string[] => f.relay.events.filter((e) => e.kind === 4460 && KIDS.some((kid) => readFactTags(e)?.tierId === f.sc.fx.vaults[kid].tiers.keepers)).map((e) => e.pubkey);

/** A to-do of the child's, that a parent's phone writes in the child's vault. */
const toDo = async (p: Phone, owner: string, n: number): Promise<string> => {
  const r = await p.session.fathom().save({ vaultOwner: owner, tierName: 'own', content: { type: 'todo', item: (0xa000 + n).toString(16).padStart(32, '0'), op: 'create', set: { title: 'Pack a bag', owner, deadline: { kind: 'soft', date: '2026-10-15' } } } });
  if (!r.ok) throw new Error(JSON.stringify(r)); return r.event.id;
};
const recordNames = (f: Family, p: Phone): string[] => KIDS.map((kid) => p.session.snapshot()!.records.at(-1)!.vaults.find((v) => v.vaultId === f.sc.fx.vaults[kid].vaultId)!.rootFp);
/** Those of these facts that are in the children's vaults. */
const children = (f: Family, p: Phone, ids: readonly string[]): string[] => ids.filter((id) => KIDS.some((kid) => f.sc.fx.vaults[kid].owner === p.session.snapshot()!.ledger.facts.get(id)?.vaultOwner));
/** Dad's word to Mum that a vault has a new root (06 §5 (c)), which her record then names. */
function isHello(f: Family, e: VerifiedEvent): boolean {
  if (!addressedTo(e, f.mum.pubkey)) return false;
  const open = (text: string, from: string) => JSON.parse(nip44.decrypt(text, nip44.getConversationKey(f.mum.key.secretKey, from))) as { pubkey: string; content: string; kind: number };
  try { const seal = open(e.content, e.pubkey); return open(seal.content, seal.pubkey).kind === 4467; } catch { return false; }
}

describe('a child\'s newer root whose note a later configuration left out', { timeout: 600_000 }, () => {
  /**
   * Dad's phone removes his laptop, so both children's vaults get a new root. Mum's phone, shut since before, then writes the children's configurations without having read his: what he sent isn't on the relay for that while.
   * A phone that already counts his can't leave the note out, because the write is sealed under the root it names.
   */
  async function leftOut(also: 'dad' | 'tablet', o: { /** What else is done under the new root before Mum's phone writes. */ then?: (f: Family, dad: Phone, tablet: Phone) => Promise<void>; /** Nobody else is opened again. */ alone?: true } = {}) {
    const f = await familyOnRelay(`left out ${also}`); open.push(f); const mum = await f.phone('mum'), dad = await f.phone('dad'), tablet = await f.phone('tablet'), laptop = await f.phone('dadLaptop'); await f.pass(20);
    await mum.close(); f.relay.away.for = (e) => isHello(f, e); const before = f.relay.events.length;
    expect((await removeDevice(f, dad, laptop.key.pubkey, 120)).minutes).not.toBeNull(); await laptop.close();
    const news = (p: Phone) => rootsOn(f, p).every((fp, i) => fp !== firstRoots(f)[i]); expect(await f.until(() => news(dad) && news(tablet), 120), 'a new root').toBe(true); await o.then?.(f, dad, tablet); const roots = rootsOn(f, dad);
    const holds = async (): Promise<boolean> => { for (const [i, kid] of KIDS.entries()) if (!await tablet.session.fathom().holdsRoot(f.sc.fx.vaults[kid].vaultId, roots[i]!)) return false; return true; };
    if (!o.then) { for (let n = 0; n < 120 && !await holds(); n++) await f.pass(1); expect(await holds(), 'the tablet has it').toBe(true); }
    const facts = [...(also === 'dad' ? dad : tablet).session.snapshot()!.ledger.facts.values()], had = facts.map((x) => x.id), top = facts.reduce((l, x) => (BigInt(x.content.l) > l ? BigInt(x.content.l) : l), 0n); await dad.close(); await tablet.close(); const later = f.relay.events.splice(before);
    await mum.open(); expect(rootsOn(f, mum)).toEqual(firstRoots(f)); 
    // What she writes comes after all that he did.
    for (let n = 0, l = 0n; l <= top + 5n; n++) { const id = await toDo(mum, f.sam.pubkey, 1000 + n); l = BigInt(mum.session.snapshot()!.ledger.facts.get(id)!.content.l); }
    const wrote: string[] = [];
    for (const kid of KIDS) {
      const v = f.sc.fx.vaults[kid], now = mum.session.snapshot()!.model.items.get(itemKey(v.owner, v.vaultId, 'vault.config'))?.result.state;
      const r = await mum.session.fathom().save({ vaultOwner: v.owner, tierName: 'keepers', content: { type: 'vault.config', item: v.vaultId, op: now ? 'edit' : 'create', set: { ...(now ? {} : { vault: v.vaultId }), roots: {}, tiers: {} } } });
      if (!r.ok) throw new Error(`${kid}: ${JSON.stringify(r)}`); wrote.push(r.event.id);
    }
    expect(await f.until(() => wrote.every((id) => f.relay.events.some((e) => e.id === id)), 30), 'hers is sent').toBe(true);
    await mum.close(); if (!o.alone) f.relay.events.push(...later); // and she is shut, so that she doesn't put it back herself
    const other = also === 'dad' ? dad : tablet, count = configs(f).length; if (!o.alone) await other.open();
    return { f, mum, laptop, roots, other, count, had, later };
  }
  it.each(['dad', 'tablet'] as const)('is put back by any phone that reads both and has that root, here %s; then nobody writes again, and nothing new opens for the removed laptop', async (also) => {
    const { f, mum, laptop, roots, other, count: wrote } = await leftOut(also);
    expect(await f.until(() => rootsOn(f, other).join() === roots.join() && configs(f).length > wrote, 60), 'back').toBe(true); expect(new Set(configs(f).slice(wrote))).toEqual(new Set([other.key.pubkey]));
    await mum.open(); expect(await f.until(() => rootsOn(f, mum).join() === roots.join(), 60), 'on hers too').toBe(true);
    expect(recordNames(f, mum)).toEqual(firstRoots(f));
    await f.pass(10); const count = configs(f).length; await f.pass(90); expect(configs(f).length).toBe(count);
    const ids = [await toDo(mum, f.sam.pubkey, 60), await toDo(other, f.sam.pubkey, 61)]; await f.until(() => ids.every((id) => f.relay.events.some((e) => e.id === id)), 60);
    expect(ids.map((id) => opensWith(f, id, [laptop.key], ['dad', 'sam', 'ada']))).toEqual([false, false]);
    await mum.close(); await mum.open(); await f.pass(20); expect([rootsOn(f, mum), configs(f).length]).toEqual([roots, count]);
    // Dad's word gets through at last, and is taken now that the note it names is there.
    if (also === 'dad') { f.relay.away.for = null; expect(await f.until(() => recordNames(f, mum).join() === roots.join(), 180), 'the record names it').toBe(true); }
  });

  /** What `p` makes of all it had, in every state it comes to from now on. */
  function watch(f: Family, p: Phone, had: readonly string[]) {
    const seen = { first: 0, gone: new Set<string>(), apart: new Set<string>(), kid: new Set<string>() };
    const look = (snap: NonNullable<ReturnType<Phone['session']['snapshot']>>) => {
      if (rootsOn(f, p).some((fp, i) => fp === firstRoots(f)[i])) seen.first++;
      for (const id of had) if (!snap.ledger.facts.has(id)) seen.gone.add(`${snap.ledger.openedContent.get(id)?.type ?? 'unopened'}: ${JSON.stringify(snap.ledger.status.get(id))}`);
      for (const id of snap.ledger.ownApart) seen.apart.add(id); seen.kid.add(takes(p, f.kid.pubkey));
    };
    look(p.session.snapshot()!); return { seen, off: p.session.fathom().subscribe((snap) => { if (snap) look(snap); }) };
  }
  it('nothing falls out meanwhile: what was written under the new root, a removal of the child\'s own device too, counts in every state in between, and that device is sent nothing', async () => {
    const { f, mum, roots, other: dad, had } = await leftOut('dad', { then: async (g, his) => { await toDo(his, g.sam.pubkey, 70); await removeKidDevice(g, his, g.kid.pubkey); expect(takes(his, g.kid.pubkey)).toBe('removed'); await g.pass(20); } });
    const sent = f.relay.events.length, { seen, off } = watch(f, dad, had);
    expect(await f.until(() => seen.first > 0 && rootsOn(f, dad).join() === roots.join(), 60), 'left out, and back').toBe(true); await f.pass(30); off();
    expect({ gone: [...seen.gone], apart: seen.apart.size, kid: [...seen.kid] }).toEqual({ gone: [], apart: 0, kid: ['removed'] });
    expect(f.relay.events.slice(sent).filter((e) => addressedTo(e, f.kid.pubkey))).toEqual([]);
    await mum.open(); expect(await f.until(() => rootsOn(f, mum).join() === roots.join() && children(f, dad, had).every((id) => mum.session.snapshot()!.ledger.facts.has(id)), 90), 'and on hers').toBe(true); expect(takes(mum, f.kid.pubkey)).toBe('removed');
  });
  it('the newest one is found where the version that names it lies under another left-out root', async () => {
    const { f, roots, other: dad, had } = await leftOut('dad', { then: async (g, his) => {
      const second = rootsOn(g, his); // and then Dad's phone gives both vaults a third one, which no record names yet either
      for (const [i, kid] of KIDS.entries()) {
        const root = `${i + 5}e`.repeat(32), fp = rootFingerprint(root), snap = his.session.snapshot()!, entry = snap.records.at(-1)!.vaults.find((v) => v.vaultId === g.sc.fx.vaults[kid].vaultId)!;
        await storeRoot(his.keys, entry.vaultId, root); const saved = await his.session.fathom().save(successorConfig(snap, entry, fp, 3, '2026-01-03T00:00:00.000Z').req); if (!saved.ok) throw new Error(JSON.stringify(saved));
      }
      expect(rootsOn(g, his).some((fp, i) => fp === second[i])).toBe(false); await toDo(his, g.sam.pubkey, 71); await g.pass(20);
    } });
    const { seen, off } = watch(f, dad, had); expect(await f.until(() => seen.first > 0 && rootsOn(f, dad).join() === roots.join(), 60), 'left out, and back').toBe(true); await f.pass(10); off(); expect([...seen.gone]).toEqual([]);
  });
  it.each(['before', 'after'] as const)('only the phone that wrote it is left: it takes that root, which came %s the configuration that names it, and puts the note back', async (when) => {
    const { f, mum, roots, count, later } = await leftOut('dad', { alone: true });
    const locks = later.filter((e) => e.kind === 1059), rest = later.filter((e) => e.kind !== 1059), [one, two] = when === 'before' ? [locks, rest] : [rest, locks];
    f.relay.events.push(...one); await mum.open(); await f.pass(15); expect(rootsOn(f, mum)).toEqual(firstRoots(f)); await mum.close(); await mum.open(); await f.pass(5); expect(rootsOn(f, mum)).toEqual(firstRoots(f));
    f.relay.events.push(...two); await mum.close(); await mum.open(); // as a phone that is opened again reads the relay
    expect(await f.until(() => rootsOn(f, mum).join() === roots.join(), 90), 'back').toBe(true); await f.pass(10); expect(configs(f).length).toBeGreaterThan(count);
    await mum.close(); await mum.open(); expect(rootsOn(f, mum)).toEqual(roots); const tiers = KIDS.flatMap((kid) => Object.values(f.sc.fx.vaults[kid].tiers) as string[]); expect(later.filter((e) => e.kind === 4460 && tiers.includes(readFactTags(e)!.tierId) && !mum.session.snapshot()!.ledger.facts.has(e.id)).map((e) => mum.session.snapshot()!.ledger.status.get(e.id))).toEqual([]);
  });
});
