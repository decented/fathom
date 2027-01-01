import { afterEach, describe, expect, it } from 'vitest';
import { closeSessions, ENTRY, recordBy, type RemovalWorld, removalWorld, rootsOf, TODO, TOP, under, wires } from '../../../test/fixtures/removal-world';
import { type Fathom, itemKey, rootFingerprint, storeRoot, type VerifiedEvent, wireJson } from '../core';
import { rootNotes } from '../core/keys/root-notes';
import { beginCalendarAudience, runCalendarAudience } from './calendar-audience';
import { beginRemoveDevice, runRemoveDevice, successorConfig } from './device-removal';
import { rotateForRemovals } from './tier-rotation';

// Whatever numbers the record and a vault's configuration give its roots (spec 01 §3 "A root's number", 04 §6), a root that was followed by another never becomes the current one again, and the next removal finishes.

afterEach(closeSessions);
const signal = () => new AbortController().signal, fp8 = (root: string) => rootFingerprint(root).slice(0, 8), [B, C, D, E, X] = ['b2', 'c3', 'd4', 'f6', 'e5'].map((h) => h.repeat(32)) as [string, string, string, string, string];
type Vault = Record<string, unknown>;
async function family() {
  const w = await removalWorld(), sam = w.s.fx.people.sam.pubkey, f = w.phone.f;
  for (const d of [w.phone, w.lap]) for (const root of [B, C, D, E, X]) await storeRoot(d.keyStore, w.s.fx.vaults.sam.vaultId, root);
  const entry = (at: Fathom = f) => at.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === sam)!;
  const keep = async (at: Fathom, r: VerifiedEvent) => { expect(await at.save({ vaultOwner: w.mum, tierName: 'family', content: { type: 'family', item: w.s.fx.familyId, op: 'edit', set: { record: JSON.parse(wireJson(r)) as unknown } } })).toMatchObject({ ok: true }); return r; };
  const names = async (root: string, n: number, at: Fathom = f) => expect(await at.saveMany([successorConfig(at.snapshot()!, entry(at), rootFingerprint(root), n, '2026-01-01T00:00:00.000Z').req])).toMatchObject({ ok: true });
  /** The next version of the record, with this root and number for Sam's vault. */
  const lists = (prev: VerifiedEvent, root: string | null, n: number) => { const b = JSON.parse(prev.content) as { version: number; vaults: Vault[] };
    return keep(f, w.s.fx.signAs('mum', { kind: 4464, created_at: prev.created_at + 10, tags: [], content: JSON.stringify({ ...b, version: b.version + 1, vaults: b.vaults.map((v) => (v['pubkey'] === sam ? { ...v, ...(root ? { root_fp: rootFingerprint(root) } : {}), root_n: n } : v)) }) })); };
  const makes = async (prev: VerifiedEvent, root: string) => { const n = rootNotes(f.snapshot()!, entry()).next!; await names(root, n); return lists(prev, root, n); };
  return { w, sam, f, keep, names, lists, makes };
}
/** The ordinary work after news, then a removal: `newest` stays the current root until the removal brings a new one, which stays too. */
async function staysNewest({ w, sam, f }: Awaited<ReturnType<typeof family>>, newest: string) {
  await rotateForRemovals(f);
  expect(rootsOf(f, sam).current).toBe(fp8(newest));
  expect(under(await f.save({ vaultOwner: sam, tierName: 'own', content: TODO(sam, 60) }))).toBe(`e1-${fp8(newest)}`);
  for (const [i, gone] of [w.laptop, w.tablet].entries()) {
    const before = rootsOf(f, sam).current;
    expect(await beginRemoveDevice(w.phone.host, gone.pubkey)).toEqual({ ok: true });
    expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
    await rotateForRemovals(f);
    const now = rootsOf(f, sam).current; expect([before, ...[w.s.fx.vaults.sam.root, B, C, D, E, X].map(fp8)]).not.toContain(now);
    expect(under(await f.save({ vaultOwner: sam, tierName: 'own', content: TODO(sam, 61 + i) }))).toBe(`e1-${now}`);
  }
}

describe('a root that was followed by another is never the current one again', () => {
  it.each([1002, 1003, 5000, TOP - 5])('the record\'s number goes up to %i for the same root, and two more roots follow', async (n) => {
    const at = await family(); let prev = await at.lists(at.w.v3, null, n);
    for (const [i, root] of [B, C].entries()) { await at.names(root, n + 1 + i); prev = await at.lists(prev, root, n + 1 + i); }
    await staysNewest(at, C);
  });

  it('a device in use named one with the highest number that counts, a root was made that the record never listed, and another version of the record takes the place of an earlier one', async () => {
    const at = await family(), { w, f, keep } = at;
    await at.names(X, 1001, w.lap.f); await w.lap.f.requestBatch(); await f.receive(await wires(w.lap));
    const fourth = await at.lists(w.v3, X, 1001);
    await at.names(B, 1002); await at.makes(await at.makes(await at.makes(fourth, C), D), E);
    let other = fourth; const b = JSON.parse(w.v3.content) as { guardians: Vault[] };
    for (let i = 0; other.id >= fourth.id; i++) other = w.s.fx.signAs('mum', { kind: 4464, created_at: w.v3.created_at + 11 + i, tags: [], content: JSON.stringify({ ...b, version: 4, guardians: b.guardians.map((g) => ({ ...g, colour: 'red' })) }) });
    await keep(w.tab.f, other); await w.tab.f.requestBatch(); await f.receive(await wires(w.tab));
    await staysNewest(at, E);
  });
});

it.each([1, TOP])('a new calendar group is listed under the vault\'s current root, with the record\'s number %i', async (n) => {
  const w = await removalWorld(), vid = w.s.fx.vaults.mum.vaultId, f = w.phone.f; await storeRoot(w.phone.keyStore, vid, B);
  const r = recordBy(w, (v) => (v['pubkey'] === w.mum ? { ...v, root_n: n } : v));
  expect(await f.save({ vaultOwner: w.mum, tierName: 'family', content: { type: 'family', item: w.s.fx.familyId, op: 'edit', set: { record: JSON.parse(wireJson(r)) as unknown } } })).toMatchObject({ ok: true });
  expect(await f.saveMany([successorConfig(f.snapshot()!, f.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === w.mum)!, rootFingerprint(B), 2, '2026-01-01T00:00:00.000Z').req])).toMatchObject({ ok: true });
  expect(rootsOf(f, w.mum).current).toBe(fp8(B));
  const begun = await beginCalendarAudience(w.phone.host, w.ports, { children: [] }) as { tierId: string }; await runCalendarAudience(w.phone.host, w.ports as never, signal());
  const tiers = f.snapshot()!.model.items.get(itemKey(w.mum, vid, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { epochs: { root_fp: string }[] }>;
  expect(tiers[begun.tierId]!.epochs.map((e) => e.root_fp)).toEqual([rootFingerprint(B)]);
  expect(under(await f.save({ vaultOwner: w.mum, tierName: 'private', content: ENTRY(70) }))).toBe(`e1-${fp8(B)}`);
});
