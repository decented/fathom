import { afterEach, describe, expect, it } from 'vitest';
import { closeSessions, ENTRY, removalWorld, type RemovalWorld, rootsOf, TODO, under, wires } from '../../../test/fixtures/removal-world';
import { buildRootLock, epochKeyName, type Fathom, fromHex, memoryKeyStore, newDeviceKey, rootFingerprint, rootKeyName, type SaveRequest, tierKey, toHex, wireJson } from '../core';
import { sealFact } from '../core/events/seal';
import { missingChildRoots } from './add-guardian';
import { giveEpochKeys } from './child-profile';
import { insecureSeededRng } from '../core/ports';
import { beginRemoveDevice, runRemoveDevice, successorConfig } from './device-removal';
import { listHelloRoot } from './root-hello';
import { currentRootOf } from './tier-rotation';
import { routeDeviceWrap, routeIdentityWrap } from './wrap-router';

// Two devices of one parent are lost one after the other, each removed by the next, while the other parent's phone is shut (spec 04 §6 "A removed device's own root", "While it can't be told"). Over real core sessions, without a relay.
afterEach(closeSessions);
type Device = RemovalWorld['phone'];
const signal = () => new AbortController().signal, MADE_UP = 'e7'.repeat(32), fp8 = (root: string) => rootFingerprint(root).slice(0, 8);
const entryOf = (f: Fathom, owner: string) => f.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === owner)!;
const current = (f: Fathom, owner: string) => currentRootOf(f.snapshot()!, entryOf(f, owner));
const bytesOf = async (d: Device, vaultId: string, fp: string) => toHex((await d.keyStore.get(rootKeyName(vaultId, fp)))!);
async function name(f: Fathom, owner: string, fp: string, n: number, change: (r: SaveRequest) => SaveRequest = (r) => r) {
  expect(await f.saveMany([change(successorConfig(f.snapshot()!, entryOf(f, owner), fp, n, '2026-01-01T00:00:00.000Z').req)])).toMatchObject({ ok: true });
}
/** Every message that `from` made for this person's identity, opened with their signer and given to what it is for: how each ended. One that has to wait, as a hello before its root is here, is offered again, as the app does. */
async function opens(w: RemovalWorld, to: Device, person: string, from: Device | string): Promise<string[]> {
  const out = new Map<string, string>(), all = typeof from === 'string' ? [from] : (await from.store.events()).filter((r) => r.kind === 1059).map((r) => r.wire);
  let left = all.filter((x) => (JSON.parse(x) as { tags: string[][] }).tags.some((t) => t[0] === 'p' && t[1] === person));
  for (let pass = 0; left.length > 0 && pass < 3; pass++) { const again: string[] = []; for (const wire of left) {
    await to.f.receive([JSON.parse(wire) as unknown]); const opened = await to.f.openIdentityWrap(wire); if (opened.kind !== 'opened') { out.set(wire, opened.kind); continue; }
    const r = await routeIdentityWrap(to.f, opened.token, signal(), { rootHello: async (h, sg) => ((await listHelloRoot(to.host, w.ports, sg, h)).status === 'done' ? 'done' : 'retry') });
    out.set(wire, `${'as' in r ? r.as : ''} ${r.kind}`); if (r.kind === 'retry') again.push(wire);
  } left = again; }
  return [...out.values()];
}
/** The key messages that a device made for others, offered to one of them as the app does. */
async function keysTo(from: Device, to: Fathom) {
  for (let left = 1, pass = 0; left > 0 && pass < 5; pass++) { left = 0; for (const row of await from.store.events()) if (row.kind === 1059 && (await routeDeviceWrap(to, row.wire, signal())).kind === 'retry') left++; }
}
const removes = async (w: RemovalWorld, by: Device, device: string) => { expect(await beginRemoveDevice(by.host, device)).toEqual({ ok: true }); expect(await runRemoveDevice(by.host, w.ports, signal())).toEqual({ status: 'done' }); };

/** Dad's laptop is lost and his phone removes it (root 2 of Sam's vault), then the phone is lost and his tablet removes it (root 3). Mum's phone has seen nothing of it yet. */
async function twoLost(o: { spare?: ReturnType<typeof newDeviceKey>; fourth?: ReturnType<typeof newDeviceKey>; late?: (w: RemovalWorld) => Promise<void> } = {}) {
  const w = await removalWorld({ who: 'dad', ...(o.spare ? { spare: o.spare } : {}), ...(o.fourth ? { fourth: o.fourth } : {}) }), mum = await w.device(w.s.fx.devices.mumPhone, 'mum-phone', 'mum'), sam = w.s.fx.people.sam.pubkey, vault = w.s.fx.vaults.sam, me = w.s.fx.people.mum.pubkey;
  await removes(w, w.phone, w.laptop.pubkey); const two = current(w.phone.f, sam);
  const between = await w.phone.f.save({ vaultOwner: sam, tierName: 'own', content: TODO(sam, 50) }); if (!between.ok) throw new Error(between.reason);
  await w.phone.f.requestBatch(); await w.tab.f.receive(await wires(w.phone)); await keysTo(w.phone, w.tab.f);
  await o.late?.(w);
  await removes(w, w.tab, w.phone.key.pubkey); const three = current(w.tab.f, sam); expect(new Set([rootFingerprint(vault.root), two, three]).size).toBe(3);
  /** All that the tablet has, or without what it wrote itself in the children's vaults: their new roots aren't known then. */
  const all = async () => wires(w.tab), without = async () => { const its = new Set([...w.tab.f.snapshot()!.ledger.facts.values()].filter((f) => f.author === w.tab.key.pubkey && [sam, w.s.fx.people.ada.pubkey].includes(f.vaultOwner)).map((f) => f.id)); expect(its.size).toBeGreaterThan(1); return (await all()).filter((x) => !its.has((x as { id: string }).id)); };
  let n = 60; const saves = async (f: Fathom = mum.f) => under(await f.save({ vaultOwner: sam, tierName: 'own', content: TODO(sam, n++) }));
  const reads = (id: string, f: Fathom = mum.f) => f.snapshot()!.ledger.facts.has(id);
  return { w, mum, me, sam, vault, two, three, between: between.event.id, all, without, saves, reads };
}

describe('the other parent\'s phone, shut while two devices were lost one after the other', () => {
  it('takes both roots from the messages that are there, by itself, reads what was written between, and writes under the last; the record names it', async () => {
    const t = await twoLost(), { w, mum } = t; await mum.f.receive(await t.all()); await keysTo(w.tab, mum.f);
    expect(await t.saves()).toBe('no-key');
    expect(await opens(w, mum, t.me, w.phone)).toContain('root done'); expect(t.reads(t.between)).toBe(true); expect(current(mum.f, t.sam)).toBe(t.three);
    await opens(w, mum, t.me, w.tab); expect(await t.saves()).toBe(`e1-${t.three.slice(0, 8)}`);
    expect(rootsOf(mum.f, t.sam).record).toEqual([t.three.slice(0, 8), 3]);
  });
  it('opened between the two removals: takes root 2 as ever and writes under it, and under the last one once that is there', async () => {
    const w = await removalWorld({ who: 'dad' }), mum = await w.device(w.s.fx.devices.mumPhone, 'mum-phone', 'mum'), sam = w.s.fx.people.sam.pubkey, me = w.s.fx.people.mum.pubkey, save = async (n: number) => under(await mum.f.save({ vaultOwner: sam, tierName: 'own', content: TODO(sam, n) }));
    await removes(w, w.phone, w.laptop.pubkey); const two = current(w.phone.f, sam); await mum.f.receive(await wires(w.phone)); await keysTo(w.phone, mum.f); await opens(w, mum, me, w.phone); expect(await save(60)).toBe(`e1-${two.slice(0, 8)}`);
    await w.tab.f.receive(await wires(w.phone)); await keysTo(w.phone, w.tab.f); await removes(w, w.tab, w.phone.key.pubkey);
    await mum.f.receive(await wires(w.tab)); await keysTo(w.tab, mum.f); await opens(w, mum, me, w.tab); expect(await save(61)).toBe(`e1-${current(w.tab.f, sam).slice(0, 8)}`);
  });
});

describe('three devices lost one after the other', () => {
  it('the phone that was shut takes all three roots and writes under the last', async () => {
    const fourth = newDeviceKey(insecureSeededRng('fourth')), t = await twoLost({ fourth }), { w, mum } = t, second = await w.device(fourth, 'fourth'), dad = w.mum;
    await second.f.receive(await wires(w.phone)); await keysTo(w.phone, second.f); await second.f.receive(await t.all()); await keysTo(w.tab, second.f); await opens(w, second, dad, w.phone); await opens(w, second, dad, w.tab); expect(current(second.f, t.sam)).toBe(t.three);
    await w.tab.f.requestBatch(); await second.f.receive(await wires(w.tab)); await removes(w, second, w.tab.key.pubkey); const four = current(second.f, t.sam); expect([rootFingerprint(t.vault.root), t.two, t.three]).not.toContain(four);
    await mum.f.receive(await wires(second)); for (const from of [w.phone, w.tab, second]) await keysTo(from, mum.f); for (const from of [w.phone, w.tab, second]) await opens(w, mum, t.me, from);
    expect(await t.saves()).toBe(`e1-${four.slice(0, 8)}`); expect(t.reads(t.between)).toBe(true); expect(await Promise.all([t.two, t.three, four].map((fp) => mum.f.holdsRoot(t.vault.vaultId, fp)))).toEqual([true, true, true]);
    for (const lost of [w.phone, w.tab]) expect(await lost.f.holdsRoot(t.vault.vaultId, four)).toBe(false);
  });
});

describe('a removed device\'s own root, before the next one is known', () => {
  /** Mum's phone has root 2 and not yet the note of root 3. */
  async function marked(o: Parameters<typeof twoLost>[0] = {}) {
    const t = await twoLost(o); await t.mum.f.receive(await t.without()); await keysTo(t.w.tab, t.mum.f); expect(await opens(t.w, t.mum, t.me, t.w.phone)).toContain('root done');
    expect(current(t.mum.f, t.sam)).toBe(t.two); expect(t.reads(t.between)).toBe(true); return t;
  }
  it('is read with and never written under, also after a reopening; nothing that names it goes out; then the next one is written under', async () => {
    const t = await marked(), { w, mum } = t; expect(await t.saves()).toBe('no-key');
    expect(await mum.f.storeRootHello({ vaultId: t.vault.vaultId })).toMatchObject({ ok: false }); expect(rootsOf(mum.f, t.sam).record).toEqual([fp8(t.vault.root), 1]);
    const again = await mum.reopen(); expect([await t.saves(again), t.reads(t.between, again)]).toEqual(['no-key', true]);
    await again.receive(await t.all()); await opens(w, { ...mum, f: again, host: { ...mum.host, fathom: () => again } }, t.me, w.tab); expect(await t.saves(again)).toBe(`e1-${t.three.slice(0, 8)}`);
  });
  it('doesn\'t stand in the way of a removal of one\'s own: the next root is made on the one before, and is written under', async () => {
    const spare = newDeviceKey(insecureSeededRng('spare')), t = await marked({ spare }), { w, mum } = t; await removes(w, mum, spare.pubkey);
    const mine = current(mum.f, t.sam); expect([rootFingerprint(t.vault.root), t.two, t.three]).not.toContain(mine); expect(await t.saves()).toBe(`e1-${mine.slice(0, 8)}`);
    const note = [...mum.f.snapshot()!.ledger.facts.values()].filter((f) => f.author === mum.key.pubkey && f.content.type === 'vault.config' && f.vaultOwner === t.sam).at(-1)!; expect(note.epochId).toBe(`e1-${fp8(t.vault.root)}`);
  });
  it('is written under where the record itself names it: every device goes by that', async () => {
    const t = await marked(), { w, mum } = t; expect(await t.saves()).toBe('no-key'); expect(await listHelloRoot(mum.host, w.ports, signal(), { vaultId: t.vault.vaultId, rootFp: t.two, n: 2 })).toMatchObject({ status: 'done' });
    expect(rootsOf(mum.f, t.sam).record).toEqual([t.two.slice(0, 8), 2]); expect(await t.saves()).toBe(`e1-${t.two.slice(0, 8)}`);
  });
  it('that was here before its maker was removed is written under as before, also when its maker sends it again', async () => {
    const w = await removalWorld({ who: 'dad' }), mum = await w.device(w.s.fx.devices.mumPhone, 'mum-phone', 'mum'), sam = w.s.fx.people.sam.pubkey, me = w.s.fx.people.mum.pubkey, save = async (n: number) => under(await mum.f.save({ vaultOwner: sam, tierName: 'own', content: TODO(sam, n) }));
    await removes(w, w.phone, w.laptop.pubkey); const two = current(w.phone.f, sam); await mum.f.receive(await wires(w.phone)); await keysTo(w.phone, mum.f); await opens(w, mum, me, w.phone); expect(await save(60)).toBe(`e1-${two.slice(0, 8)}`);
    await w.phone.f.requestBatch(); await w.tab.f.receive(await wires(w.phone)); await keysTo(w.phone, w.tab.f); await removes(w, w.tab, w.phone.key.pubkey);
    const its = new Set([...w.tab.f.snapshot()!.ledger.facts.values()].filter((f) => f.author === w.tab.key.pubkey && f.vaultOwner === sam).map((f) => f.id)); await mum.f.receive((await wires(w.tab)).filter((x) => !its.has((x as { id: string }).id))); await keysTo(w.tab, mum.f);
    expect(current(mum.f, sam)).toBe(two); expect(await save(61)).toBe(`e1-${two.slice(0, 8)}`); await opens(w, mum, me, w.phone); expect(await save(62)).toBe(`e1-${two.slice(0, 8)}`);
  });
  it('is written under like any other once a device in use sends it too, and not because its maker sends it again', async () => {
    const t = await marked(), { w, mum } = t; await opens(w, mum, t.me, w.phone); expect(await t.saves()).toBe('no-key');
    const lock = wireJson(buildRootLock({ device: w.tablet, recipient: t.me, vaultId: t.vault.vaultId, root: await bytesOf(w.tab, t.vault.vaultId, t.two), rng: insecureSeededRng('again'), clock: w.ports.clock }));
    expect(await opens(w, mum, t.me, lock)).toEqual(['root done']); expect(await t.saves()).toBe(`e1-${t.two.slice(0, 8)}`);
  });
  it('that was named after the loss but confirmed before the cut is read with, and never written under', async () => {
    const late = rootFingerprint(MADE_UP), t = await twoLost({ late: async (w) => { const sam = w.s.fx.people.sam.pubkey; await w.phone.keyStore.put(rootKeyName(w.s.fx.vaults.sam.vaultId, late), fromHex(MADE_UP, 32)); await name(w.phone.f, sam, late, 9); await w.phone.f.requestBatch(); await w.tab.f.receive(await wires(w.phone)); } }), { w, mum } = t;
    await mum.f.receive(await t.without()); await keysTo(w.tab, mum.f); await opens(w, mum, t.me, w.phone); expect(current(mum.f, t.sam)).toBe(late); expect(await t.saves()).toBe('no-key');
    const lock = wireJson(buildRootLock({ device: w.phone.key, recipient: t.me, vaultId: t.vault.vaultId, root: MADE_UP, rng: insecureSeededRng('late'), clock: w.ports.clock }));
    expect(await opens(w, mum, t.me, lock)).toEqual(['root done']); expect(await t.saves()).toBe('no-key');
  });
  it('is refused where no version that counts names it: one named only after the cut, or never', async () => {
    const t = await twoLost(), { w, mum } = t, fp = rootFingerprint(MADE_UP); await w.phone.keyStore.put(rootKeyName(t.vault.vaultId, fp), fromHex(MADE_UP, 32));
    const lock = wireJson(buildRootLock({ device: w.phone.key, recipient: t.me, vaultId: t.vault.vaultId, root: MADE_UP, rng: insecureSeededRng('never'), clock: w.ports.clock }));
    await mum.f.receive(await t.all()); await keysTo(w.tab, mum.f); await opens(w, mum, t.me, w.phone); await opens(w, mum, t.me, w.tab);
    expect(await opens(w, mum, t.me, lock)).toEqual(['root retry']); expect(await mum.f.holdsRoot(t.vault.vaultId, fp)).toBe(false);
    await name(w.phone.f, t.sam, fp, 9); await mum.f.receive(await wires(w.phone));
    expect(await opens(w, mum, t.me, lock)).toEqual(['root retry']); expect(await mum.f.holdsRoot(t.vault.vaultId, fp)).toBe(false); expect(await t.saves()).toBe(`e1-${t.three.slice(0, 8)}`);
  });
});

describe('what goes out from a phone that has a removed device\'s own root', () => {
  it('names it nowhere while it is the current one, and gives a child on this phone no key of it; with the next one here it is an earlier root like any other', async () => {
    const t = await twoLost(), { w, mum } = t; await mum.f.receive(await t.without()); await keysTo(w.tab, mum.f); await opens(w, mum, t.me, w.phone); expect(current(mum.f, t.sam)).toBe(t.two); expect(await t.saves()).toBe('no-key');
    const under = (fp: string) => `e1-${fp.slice(0, 8)}`, own = t.vault.tiers.own!, gives = async () => { const ks = memoryKeyStore(), snap = mum.f.snapshot()!; await giveEpochKeys(mum.keyStore, ks, snap, snap.ledger.record, t.sam); return [t.vault.root, t.two, t.three].map(async (x) => (await ks.get(epochKeyName(own, x === t.vault.root ? `e1-${fp8(x)}` : under(x)))) !== null); };
    const known = new Set((await mum.store.events()).map((r) => r.id)), sent = async () => (await mum.store.events()).filter((r) => r.kind === 1059 && !known.has(r.id)).length;
    expect(await Promise.all(await gives())).toEqual([true, false, false]); expect(await mum.f.storeRootHello({ vaultId: t.vault.vaultId })).toMatchObject({ ok: false }); expect(await sent()).toBe(0); expect((await missingChildRoots(mum.host, mum.f.snapshot()!)).sort()).toEqual([t.sam, w.s.fx.people.ada.pubkey].sort());
    await mum.f.receive(await t.all()); await opens(w, mum, t.me, w.tab); expect(await t.saves()).toBe(under(t.three)); expect(await Promise.all(await gives())).toEqual([true, true, true]); expect(await missingChildRoots(mum.host, mum.f.snapshot()!)).toEqual([]);
  });
});

describe('while the batch that a cut names isn\'t here', () => {
  /** Mum's phone knew root 2 by its note, without having it; then the removal of its maker comes, whose batch lies under a key she hasn't got. */
  async function waiting(o: Parameters<typeof twoLost>[0] = {}) {
    const t = await twoLost(o), before = await wires(t.w.phone); await t.mum.f.receive(before); expect([current(t.mum.f, t.sam), await t.saves()]).toEqual([t.two, 'no-key']); await t.mum.f.receive(await t.all()); return t;
  }
  it('nothing is written in that vault, though the root before is the current one again; the batch ends it', async () => {
    const t = await waiting(), { w, mum } = t; expect(current(mum.f, t.sam)).toBe(rootFingerprint(t.vault.root)); expect(await t.saves()).toBe('no-key');
    const other = await mum.f.save({ vaultOwner: t.me, tierName: 'family', content: TODO(t.me, 90) }); expect(under(other)).toBe(`e1-${fp8(w.s.fx.vaults.mum.root)}`);
    await keysTo(w.tab, mum.f); expect(current(mum.f, t.sam)).toBe(t.two); expect(await t.saves()).toBe('no-key');
    await opens(w, mum, t.me, w.phone); await opens(w, mum, t.me, w.tab); expect(await t.saves()).toBe(`e1-${t.three.slice(0, 8)}`);
  });
  it('a removal of one\'s own goes through and ends it', async () => {
    const spare = newDeviceKey(insecureSeededRng('spare')), t = await waiting({ spare }), { w, mum } = t; await removes(w, mum, spare.pubkey);
    const mine = current(mum.f, t.sam); expect([rootFingerprint(t.vault.root), t.two]).not.toContain(mine); expect(await t.saves()).toBe(`e1-${mine.slice(0, 8)}`);
  });
  it('a newer root that a device in use named ends it', async () => {
    const t = await waiting(), { w, mum } = t, next = '5c'.repeat(32), fp = rootFingerprint(next); await name(mum.f, t.sam, fp, 4, (r) => ({ ...r, epochId: `e1-${fp8(t.vault.root)}` })); expect(current(mum.f, t.sam)).toBe(fp);
    const lock = wireJson(buildRootLock({ device: w.tablet, recipient: t.me, vaultId: t.vault.vaultId, root: next, rng: insecureSeededRng('next'), clock: w.ports.clock }));
    expect(await opens(w, mum, t.me, lock)).toEqual(['root done']); expect(await t.saves()).toBe(`e1-${fp.slice(0, 8)}`);
  });
  it('a note made up after the removal holds the vault up only until the batch is here, or the root that the removal made', async () => {
    const w = await removalWorld({ who: 'dad' }), mum = await w.device(w.s.fx.devices.mumPhone, 'mum-phone', 'mum'), sam = w.s.fx.people.sam.pubkey, me = w.s.fx.people.mum.pubkey, vault = w.s.fx.vaults.sam;
    let n = 70; const save = async () => under(await mum.f.save({ vaultOwner: sam, tierName: 'own', content: TODO(sam, n++) }));
    // The tablet's last batch lies under a key of Dad's that Mum's phone hasn't got.
    await removes(w, w.phone, w.laptop.pubkey); await w.tab.f.receive(await wires(w.phone)); await keysTo(w.phone, w.tab.f); expect(await w.tab.f.save({ vaultOwner: w.mum, tierName: 'private', content: ENTRY(40) })).toMatchObject({ ok: true }); await w.tab.f.requestBatch(); await w.phone.f.receive(await wires(w.tab));
    await mum.f.receive(await wires(w.phone)); await opens(w, mum, me, w.phone); const two = current(mum.f, sam); expect(await save()).toBe(`e1-${two.slice(0, 8)}`);
    await removes(w, w.phone, w.tablet.pubkey); const three = current(w.phone.f, sam), its = new Set([...w.phone.f.snapshot()!.ledger.facts.values()].filter((f) => f.content.type === 'vault.config' && Object.hasOwn(f.content.set?.['roots'] ?? {}, three)).map((f) => f.id)); expect(its.size).toBeGreaterThan(0);
    const used = (await w.tab.store.events()).filter((r) => r.author === w.tablet.pubkey && r.c !== null).map((r) => r.c!), e1 = `e1-${fp8(vault.root)}`, keepers = vault.tiers.keepers!;
    const madeUp = (at: number, root: string, roots: object) => JSON.parse(wireJson(sealFact({ key: w.tablet, tierId: keepers, epochId: e1, tierKey: tierKey(vault.root, e1, keepers), counter: Math.max(...used) + at, createdAt: w.ports.clock.nowSeconds(), rng: insecureSeededRng(`made up ${at}`), content: { v: 1, l: `90000${at}`, type: 'vault.config', item: vault.vaultId, op: 'edit', set: { roots: { ...roots, [rootFingerprint(root)]: { current: true, n: 900 } } } } as never }))) as unknown;
    const all = await wires(w.phone); await mum.f.receive([...all.filter((x) => !its.has((x as { id: string }).id)), madeUp(1, MADE_UP, {})]);
    // One that doesn't name root 2 as an earlier root would give way to it anyway, so nobody waits for that.
    expect([current(mum.f, sam), await save()]).toEqual([two, `e1-${two.slice(0, 8)}`]);
    await mum.f.receive([madeUp(2, '7e'.repeat(32), { [two]: { current: false, n: 2 } })]); expect([current(mum.f, sam), await save()]).toEqual([two, 'no-key']);
    const early = await mum.reopen(); await keysTo(w.phone, early); mum.f = early; expect(await save()).toBe(`e1-${two.slice(0, 8)}`);
    await early.receive(all); await opens(w, { ...mum, host: { ...mum.host, fathom: () => early } }, me, w.phone); expect([current(early, sam), await save()]).toEqual([three, `e1-${three.slice(0, 8)}`]);
  });
});
