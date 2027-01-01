import { render } from 'svelte/server';
import { afterEach, describe, expect, it } from 'vitest';
import { closeSessions, ENTRY, numbers, recordBy, type RemovalWorld, removalWorld, rootsOf, TODO, TOP, under, wires } from '../../../test/fixtures/removal-world';
import { buildRootHello, type Fathom, itemKey, rootFingerprint, type SaveRequest, storeRoot, wireJson } from '../core';
import { rootNotes } from '../core/keys/root-notes';
import { insecureSeededRng } from '../core/ports';
import { saveProblem } from '../ui/log/errors';
import SaveProblemText from '../ui/settings/SaveProblemText.svelte';
import { beginRemoveDevice, peekDeviceRemoval, runRemoveDevice, successorConfig } from './device-removal';
import { DEVICE_REMOVAL_NAME, readSealedJson, rootHelloName, writeSealedJson } from './key-names';
import { removalFacts } from './removal-signature';
import { dropRootHello, listHelloRoot } from './root-hello';
import { lostRoots } from './settle-removal';
import { routeDeviceWrap, routeIdentityWrap } from './wrap-router';

// A vault whose newest root isn't here, or whose root numbers can't be counted on, while a device is removed (spec 04 §6 "Which root notes count", "A root nobody stands behind").

afterEach(closeSessions);
const text = (html: string): string => html.replace(/<!--.*?-->/g, '').trim();
const signal = () => new AbortController().signal, NOBODYS = rootFingerprint('e7'.repeat(32)), fp8 = (root: string) => rootFingerprint(root).slice(0, 8);
const entryOf = (f: Fathom, owner: string) => f.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === owner)!;
/** Names a root in the vault's configuration from this device, as its current one. */
async function name(f: Fathom, owner: string, fp: string, n: number, change: (req: SaveRequest) => SaveRequest = (r) => r) {
  const r = await f.saveMany([change(successorConfig(f.snapshot()!, entryOf(f, owner), fp, n, '2026-01-01T00:00:00.000Z').req)]);
  expect(r).toMatchObject({ ok: true });
}
async function removeOn(w: RemovalWorld, rounds = 1, between: () => Promise<void> = async () => {}) {
  const waits: unknown[] = [], out: unknown[] = [await beginRemoveDevice(w.phone.host, w.laptop.pubkey)];
  for (let i = 0; i < rounds; i++) { out.push(await runRemoveDevice(w.phone.host, { ...w.ports, waits: (_d, wait) => void waits.push(wait) }, signal())); await between(); }
  return { out, waits };
}
/** What a device made for the others comes to one of them: its writing, and the roots it locked to that one. */
async function delivers(from: { f: Fathom; store: RemovalWorld['phone']['store'] }, to: { f: Fathom }) {
  await to.f.receive(await wires(from));
  for (const row of await from.store.events()) if (row.kind === 1059) await to.f.acceptDeviceRootEnvelope(row.wire).catch(() => undefined);
}
/** Every message to a device that `from` has made, offered to `to` as the app offers what comes from a relay, until all of it is settled. */
async function keysTo(from: { store: RemovalWorld['phone']['store'] }, to: Fathom) {
  let taken = 0;
  for (let left = 1, pass = 0; left > 0 && pass < 5; pass++) { left = 0; for (const row of await from.store.events()) if (row.kind === 1059) { const r = await routeDeviceWrap(to, row.wire, signal()); if (r.kind === 'retry') left++; else if (r.as === 'epoch') taken++; } }
  expect(taken).toBeGreaterThan(0);
}
async function helloFrom(w: RemovalWorld, mum: Awaited<ReturnType<RemovalWorld['device']>>, n: number, rootFp = NOBODYS) {
  const hello = wireJson(buildRootHello({ device: w.laptop, recipient: w.s.fx.people.mum.pubkey, vaultId: w.s.fx.vaults.dad.vaultId, rootFp, n, rng: insecureSeededRng(`hello-${n}`), clock: w.ports.clock }));
  await mum.f.receive([JSON.parse(hello) as unknown]);
  return hears(w, mum, hello);
}
/** The managing parent's phone opens a message to their identity and does what it asks. */
async function hears(w: RemovalWorld, mum: Awaited<ReturnType<RemovalWorld['device']>>, wire: string) {
  const opened = await mum.f.openIdentityWrap(wire); if (opened.kind !== 'opened') return opened.kind;
  return routeIdentityWrap(mum.f, opened.token, signal(), { declined: () => false, rootHello: async (h, sg) => ((await listHelloRoot(mum.host, w.ports, sg, h)).status === 'done' ? 'done' : 'retry'), dropRootHello: (h) => dropRootHello(mum.host, h) });
}

describe('a root that only a device being removed has named', () => {
  it.each([['the next number', 2], ['the highest number there is', TOP]] as const)('told to the managing parent with %s: the removal ends, and each vault has a new root', async (_name, n) => {
    const w = await removalWorld({ who: 'dad' }), mum = await w.device(w.s.fx.devices.mumPhone, 'mum-phone', 'mum'), kid = await w.child(), dad = w.s.fx.people.dad.pubkey, sam = w.s.fx.people.sam.pubkey;
    await helloFrom(w, mum, n);
    expect(rootsOf(mum.f, dad).record).toEqual(n === 2 ? [NOBODYS.slice(0, 8), 2] : [fp8(w.s.fx.vaults.dad.root), 1]);
    for (const p of [w.phone.f, kid.f]) await p.receive(await wires(mum));
    const { out } = await removeOn(w, 3, async () => { await mum.f.receive(await wires(w.phone)); await w.phone.f.receive(await wires(mum)); });
    for (const p of [w.phone, mum]) await kid.f.receive(await wires(p));
    expect(out).toEqual([{ ok: true }, { status: 'done' }, { status: 'done' }, { status: 'done' }]);
    const mine = under(await w.phone.f.save({ vaultOwner: dad, tierName: 'private', content: ENTRY(11) }));
    expect([fp8(w.s.fx.vaults.dad.root), NOBODYS.slice(0, 8)].some((fp) => mine.endsWith(fp)) || !mine.startsWith('e')).toBe(false);
    expect(rootsOf(w.phone.f, sam).current).not.toBe(fp8(w.s.fx.vaults.sam.root));
    // What it wrote itself is there too: its own word that the laptop is removed.
    expect(removalFacts(w.phone.f.snapshot()!, dad, w.laptop.pubkey).some((x) => x.author === w.phone.key.pubkey && (x.content.set!['removal'] as { by: string }).by === 'device' && x.batchN !== null)).toBe(true);
    // Mum's phone lists his new root, which has the next number, and the child's; a message about a root she hasn't got yet is looked at once more, as the app does.
    for (const _again of [0, 1]) for (const row of await w.phone.store.events()) if (row.kind === 1059) await hears(w, mum, row.wire);
    expect(rootsOf(mum.f, dad).record).toEqual([rootsOf(w.phone.f, dad).current, n === 2 ? 3 : 2]);
    // The child's phone holds no root: it writes under the next one once the record that names it and the keys have come (04 §6).
    await kid.f.receive(await wires(mum)); await keysTo(w.phone, kid.f);
    expect(under(await kid.f.save({ vaultOwner: sam, tierName: 'own', content: ENTRY(12) }))).toBe(`e1-${rootsOf(w.phone.f, sam).current}`);
  });

  it('told to the managing parent with a number no root can have: it is settled at once, the record stays as it is, and what an earlier version of Fathom had begun for it is gone', async () => {
    const w = await removalWorld({ who: 'dad' }), mum = await w.device(w.s.fx.devices.mumPhone, 'mum-phone', 'mum'), vaultId = w.s.fx.vaults.dad.vaultId, at = rootHelloName(vaultId), before = mum.f.snapshot()!.ledger.record.eventId, begun = { v: 1, vaultId, rootFp: NOBODYS, n: TOP, record: null };
    await writeSealedJson(mum.keyStore, at, begun);
    // Other messages for the vault, just past the bound, about another root and about this one: not what was begun, so that stays for its own.
    for (const [n, fp] of [[1002, rootFingerprint('d3'.repeat(32))], [1003, NOBODYS]] as const) { expect(await helloFrom(w, mum, n, fp)).toEqual({ kind: 'done', as: 'root-hello' }); expect(await readSealedJson(mum.keyStore, at)).toEqual(begun); }
    expect(await helloFrom(w, mum, TOP)).toEqual({ kind: 'done', as: 'root-hello' }); expect(await readSealedJson(mum.keyStore, at)).toBeNull();
    // Asked for by itself it does no more.
    await writeSealedJson(mum.keyStore, at, begun); expect(await listHelloRoot(mum.host, w.ports, signal(), { vaultId, rootFp: NOBODYS, n: TOP })).toEqual({ status: 'done' }); expect(await readSealedJson(mum.keyStore, at)).toBeNull();
    // With another message that is settled, what was begun with such a number goes, and what can still be listed stays.
    const settled = { vaultId, rootFp: rootFingerprint('d3'.repeat(32)), n: 1 }, fits = { ...begun, n: 3 };
    await writeSealedJson(mum.keyStore, at, begun); expect(await listHelloRoot(mum.host, w.ports, signal(), settled)).toEqual({ status: 'done' }); expect(await readSealedJson(mum.keyStore, at)).toBeNull();
    await writeSealedJson(mum.keyStore, at, fits); expect(await listHelloRoot(mum.host, w.ports, signal(), settled)).toEqual({ status: 'done' }); expect(await readSealedJson(mum.keyStore, at)).toEqual(fits);
    expect(mum.f.snapshot()!.ledger.record.eventId).toBe(before);
    // The highest one within the bound is listed as ever.
    expect(await helloFrom(w, mum, 1001)).toEqual({ kind: 'done', as: 'root-hello' }); expect(rootsOf(mum.f, w.s.fx.people.dad.pubkey).record).toEqual([NOBODYS.slice(0, 8), 1001]);
  });

  it('told to the managing parent and noted in the person\'s own vault, with no batch over it: it isn\'t waited for once the removal holds', async () => {
    const w = await removalWorld({ who: 'dad' }), mum = await w.device(w.s.fx.devices.mumPhone, 'mum-phone', 'mum'), dad = w.s.fx.people.dad.pubkey;
    await helloFrom(w, mum, 2); await name(w.lap.f, dad, NOBODYS, 2);
    for (const from of [mum, w.lap]) await w.phone.f.receive(await wires(from));
    expect([rootsOf(w.phone.f, dad).record[0], under(await w.phone.f.save({ vaultOwner: dad, tierName: 'private', content: ENTRY(8) }))]).toEqual([NOBODYS.slice(0, 8), 'no-key']);
    expect((await removeOn(w)).out).toEqual([{ ok: true }, { status: 'done' }]);
    expect(under(await w.phone.f.save({ vaultOwner: dad, tierName: 'private', content: ENTRY(9) }))).toBe(`e1-${rootsOf(w.phone.f, dad).current}`);
    expect([fp8(w.s.fx.vaults.dad.root), NOBODYS.slice(0, 8)]).not.toContain(rootsOf(w.phone.f, dad).current);
  });

  it('in a child\'s configuration, confirmed: the next one is made on the root before, which is here, and gets a number above both', async () => {
    const w = await removalWorld(), sam = w.s.fx.people.sam.pubkey;
    await name(w.lap.f, sam, NOBODYS, 2);
    expect((await w.lap.f.requestBatch())?.state).toBe('signed'); await w.phone.f.receive(await wires(w.lap));
    expect(rootsOf(w.phone.f, sam).current).toBe(NOBODYS.slice(0, 8));
    expect((await removeOn(w)).out).toEqual([{ ok: true }, { status: 'done' }]);
    expect(await w.phone.f.holdsRoot(w.s.fx.vaults.sam.vaultId, entryOf(w.phone.f, sam).rootFp)).toBe(true);
    expect(rootsOf(w.phone.f, sam).record[1]).toBe(3);
  });

  it('stays the vault\'s until the next one is there: on no phone does anything go under the root before, and then all go by the next', async () => {
    const w = await removalWorld(), sam = w.s.fx.people.sam.pubkey, two = 'd2'.repeat(32), older = [fp8(w.s.fx.vaults.sam.root), fp8(two)];
    for (const d of [w.tab, w.phone, w.lap]) await storeRoot(d.keyStore, w.s.fx.vaults.sam.vaultId, two);
    await name(w.tab.f, sam, rootFingerprint(two), 2); await w.lap.f.receive(await wires(w.tab));
    await name(w.lap.f, sam, NOBODYS, 3); expect((await w.lap.f.requestBatch())?.state).toBe('signed');
    for (const p of [w.phone, w.tab]) for (const from of [w.tab, w.lap]) await p.f.receive(await wires(from));
    w.control.crashAt = 'remove-device:signed'; await removeOn(w).catch(() => undefined); await w.tab.f.receive(await wires(w.phone));
    for (const p of [w.phone, w.tab]) {
      expect(rootsOf(p.f, sam).current).toBe(NOBODYS.slice(0, 8));
      expect(under(await p.f.save({ vaultOwner: sam, tierName: 'own', content: TODO(sam, 50) }))).toBe('no-key');
    }
    expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
    await delivers(w.phone, w.tab);
    const now = rootsOf(w.phone.f, sam).current; expect(older).not.toContain(now); expect(rootsOf(w.phone.f, sam).record).toEqual([now, 4]);
    for (const p of [w.phone, w.tab]) expect(under(await p.f.save({ vaultOwner: sam, tierName: 'own', content: TODO(sam, 51) }))).toBe(`e1-${now}`);
  });

  it('and that leaves the vault\'s first root out of its configuration: nothing goes back to that one, and the phone that removes the device gets to the next by itself', async () => {
    const w = await removalWorld(), sam = w.s.fx.people.sam.pubkey, first = entryOf(w.phone.f, sam).rootFp;
    await name(w.tab.f, sam, first, 1); await w.lap.f.receive(await wires(w.tab));
    await name(w.lap.f, sam, NOBODYS, 2, (r) => { const set = r.content.set as { roots: Record<string, unknown> }; return { ...r, content: { ...r.content, set: { ...set, roots: { [NOBODYS]: set.roots[NOBODYS] } } } } as SaveRequest; });
    expect((await w.lap.f.requestBatch())?.state).toBe('signed'); for (const p of [w.phone, w.tab]) for (const from of [w.tab, w.lap]) await p.f.receive(await wires(from));
    w.control.crashAt = 'remove-device:signed'; await removeOn(w).catch(() => undefined); await w.tab.f.receive(await wires(w.phone));
    for (const p of [w.phone, w.tab]) {
      expect(rootNotes(p.f.snapshot()!, entryOf(p.f, sam)).first.get(first), 'the check itself').toMatchObject({ n: 1, gone: [] });
      expect([rootsOf(p.f, sam).current, under(await p.f.save({ vaultOwner: sam, tierName: 'own', content: TODO(sam, 54) }))]).toEqual([NOBODYS.slice(0, 8), 'no-key']);
    }
    expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' }); await delivers(w.phone, w.tab);
    const now = rootsOf(w.phone.f, sam).current; expect([first.slice(0, 8), NOBODYS.slice(0, 8)]).not.toContain(now); expect(rootsOf(w.phone.f, sam).record).toEqual([now, 3]);
    for (const p of [w.phone, w.tab]) expect(under(await p.f.save({ vaultOwner: sam, tierName: 'own', content: TODO(sam, 55) }))).toBe(`e1-${now}`);
  });

  it.each([['before the removal', false], ['only after the next root was made', true]] as const)('with a number and a counter of its own choosing, seen %s: one next root is made and stands, on a phone that was away too', async (_name, late) => {
    const w = await removalWorld({ who: 'dad' }), dad = w.s.fx.people.dad.pubkey, sam = w.s.fx.people.sam.pubkey, kept: string[] = [];
    // What only the laptop sees makes its own counter far higher than any other device's.
    const far = w.s.fx.sealWith(w.tablet, 'dad', 'private', { ...ENTRY(77), l: '9'.repeat(40) }, 3); await w.lap.f.receive([JSON.parse(wireJson(far)) as unknown]);
    for (const owner of [dad, sam]) { const r = await w.lap.f.saveMany([successorConfig(w.lap.f.snapshot()!, entryOf(w.lap.f, owner), NOBODYS, 1001, '2026-01-01T00:00:00.000Z').req]); if (!r.ok) throw new Error(r.reason); kept.push(...r.events.map((e) => e.id)); }
    expect((await w.lap.f.requestBatch())?.state).toBe('signed');
    const its = (await wires(w.lap)).filter((e) => (e as { id: string }).id !== far.id), notes = its.filter((e) => kept.includes((e as { id: string }).id)); expect(notes).toHaveLength(2);
    await w.phone.f.receive(late ? its.filter((e) => !notes.includes(e)) : its);
    const { out } = await removeOn(w); expect(out).toEqual([{ ok: true }, { status: 'done' }]);
    const now = [dad, sam].map((owner) => rootsOf(w.phone.f, owner).current);
    await w.phone.f.receive(late ? notes : []); expect([dad, sam].map((owner) => rootsOf(w.phone.f, owner).current)).toEqual(now);
    expect(lostRoots(w.phone.f.snapshot()!, dad, w.phone.key.pubkey)).toBeNull(); expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
    // The tablet was away for all of it: it gets what the laptop wrote first, and the rest after that.
    await w.tab.f.receive(its); await w.tab.f.receive(await wires(w.phone)); await delivers(w.phone, w.tab);
    for (const p of [w.phone, w.tab]) {
      expect([dad, sam].map((owner) => rootsOf(p.f, owner).current)).toEqual(now); expect(now).not.toContain(NOBODYS.slice(0, 8));
      expect(under(await p.f.save({ vaultOwner: dad, tierName: 'private', content: ENTRY(p === w.phone ? 60 : 61) }))).toBe(`e1-${now[0]}`);
      expect(under(await p.f.save({ vaultOwner: sam, tierName: 'own', content: TODO(sam, p === w.phone ? 62 : 63) }))).toBe(`e1-${now[1]}`);
    }
  });

  it('where the phone that made the last root is lost as well, and the record never got that root: a phone that has it writes nothing under the first one again', async () => {
    const w = await removalWorld({ who: 'dad' }), mum = await w.device(w.s.fx.devices.mumPhone, 'mum-phone', 'mum'), dad = w.s.fx.people.dad.pubkey, sam = w.s.fx.people.sam.pubkey, first = [fp8(w.s.fx.vaults.dad.root), fp8(w.s.fx.vaults.sam.root)], seen: string[] = [], hers: string[] = [];
    expect((await removeOn(w)).out).toEqual([{ ok: true }, { status: 'done' }]); await w.tab.f.receive(await wires(w.phone)); await delivers(w.phone, w.tab);
    let n = 70; const tries = async (f: Fathom, owners: readonly string[]): Promise<void> => { for (const owner of owners) (f === mum.f ? hers : seen).push(under(await f.save({ vaultOwner: owner, tierName: owner === sam ? 'own' : 'private', content: owner === sam ? TODO(sam, n++) : ENTRY(n++) }))); };
    await tries(w.tab.f, [dad, sam]);
    // The tablet removes the phone. Mum's phone was away: it hears of both removals and has none of the roots made since.
    expect(await beginRemoveDevice(w.tab.host, w.phone.key.pubkey)).toEqual({ ok: true });
    expect(await runRemoveDevice(w.tab.host, { ...w.ports, checkpoint: async () => { await tries(w.tab.f, [dad, sam]); await mum.f.receive([...await wires(w.phone), ...await wires(w.tab)]); await tries(mum.f, [sam]); } }, signal())).toEqual({ status: 'done' });
    await tries(w.tab.f, [dad, sam]);
    expect(seen.length).toBeGreaterThan(20); expect(hers.slice(0, 2)).toEqual(['no-key', 'no-key']); expect(seen.filter((at) => first.some((fp) => at.endsWith(fp)))).toEqual([]);
    expect(seen.slice(-2)).toEqual([dad, sam].map((owner) => `e1-${rootsOf(w.tab.f, owner).current}`)); expect(rootsOf(w.tab.f, sam).config.find(([, , current]) => current)?.[1]).toBe(3);
  });
});

describe('a root that a device that counts has named', () => {
  it('isn\'t gone round: the vault waits for it, the others get their new roots, and it goes on once it is here', async () => {
    const w = await removalWorld(), sam = w.s.fx.people.sam.pubkey, two = 'd2'.repeat(32);
    await storeRoot(w.tab.keyStore, w.s.fx.vaults.sam.vaultId, two); await name(w.tab.f, sam, rootFingerprint(two), 2);
    await w.phone.f.receive(await wires(w.tab));
    const { out, waits } = await removeOn(w);
    expect(out[1]).toEqual({ status: 'waiting', cause: 'working' }); expect(waits.at(-1)).toEqual({ kind: 'keys', names: [expect.any(String)] });
    expect([rootsOf(w.phone.f, sam).current, rootsOf(w.phone.f, w.mum).current === fp8(w.s.fx.vaults.mum.root)]).toEqual([fp8(two), false]);
    await storeRoot(w.phone.keyStore, w.s.fx.vaults.sam.vaultId, two);
    expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
    expect(rootsOf(w.phone.f, sam).record[1]).toBe(3);
  });
});

describe('the numbers of roots', () => {
  it.each([['as it was', 1], ['with a number too far above the record\'s, which doesn\'t count', TOP]] as const)('noted once more %s: the removal gives the next one, and nothing is written under the old roots, by the child\'s own phone either once its keys have come', async (_name, n) => {
    const w = await removalWorld(), sam = w.s.fx.people.sam.pubkey, kid = await w.child();
    await numbers(w, w.mum, n); await numbers(w, sam, n);
    expect((await w.lap.f.requestBatch())?.state).toBe('signed'); for (const p of [w.phone.f, kid.f]) await p.receive(await wires(w.lap));
    expect((await removeOn(w)).out).toEqual([{ ok: true }, { status: 'done' }]);
    expect([rootsOf(w.phone.f, w.mum).record[1], rootsOf(w.phone.f, sam).record[1]]).toEqual([2, 2]);
    expect(under(await w.phone.f.save({ vaultOwner: w.mum, tierName: 'private', content: ENTRY(10) }))).toBe(`e1-${rootsOf(w.phone.f, w.mum).current}`);
    // The child's phone holds no root: it learns of the next one by the keys that the removal sends it.
    await kid.f.receive(await wires(w.phone)); await keysTo(w.phone, kid.f);
    expect(under(await kid.f.save({ vaultOwner: sam, tierName: 'own', content: ENTRY(12) }))).toBe(`e1-${rootsOf(w.phone.f, sam).current}`);
  });

  it('where a device in use has named the highest number that counts, none is left for a next root: the removal says so and isn\'t finished', async () => {
    const w = await removalWorld(), two = 'd2'.repeat(32);
    for (const d of [w.lap, w.phone]) await storeRoot(d.keyStore, w.s.fx.vaults.mum.vaultId, two);
    await name(w.lap.f, w.mum, rootFingerprint(two), 1001); await w.phone.f.receive(await wires(w.lap));
    const waits: unknown[] = []; expect(await beginRemoveDevice(w.phone.host, w.tablet.pubkey)).toEqual({ ok: true });
    for (let i = 0; i < 2; i++) expect(await runRemoveDevice(w.phone.host, { ...w.ports, waits: (_d, wait) => void waits.push(wait) }, signal())).toEqual({ status: 'waiting', cause: 'working' });
    expect(waits.at(-1)).toMatchObject({ kind: 'number' }); expect(await peekDeviceRemoval(w.phone.keyStore)).not.toBeNull();
  });

  it('a root keeps the number it was first named with; one within the bound moves the next number on, and past the bound the next follows the roots that count', async () => {
    const w = await removalWorld(), sam = w.s.fx.people.sam.pubkey, notes = () => rootNotes(w.phone.f.snapshot()!, entryOf(w.phone.f, sam)), other = rootFingerprint('d3'.repeat(32));
    await name(w.lap.f, sam, NOBODYS, 7); await w.phone.f.receive(await wires(w.lap));
    expect(notes().next).toBe(8);
    const v = { ...(w.lap.f.snapshot()!.model.items.get(itemKey(sam, w.s.fx.vaults.sam.vaultId, 'vault.config'))!.result.state!.fields['roots'] as Record<string, object>) };
    expect((await w.lap.f.save({ vaultOwner: sam, tierName: 'keepers', epochId: `e1-${fp8(w.s.fx.vaults.sam.root)}`, content: { type: 'vault.config', item: w.s.fx.vaults.sam.vaultId, op: 'edit', set: { roots: { ...v, [NOBODYS]: { current: true, n: 900 } } } } })).ok).toBe(true);
    await w.phone.f.receive(await wires(w.lap));
    expect([notes().next, notes().first.get(NOBODYS)?.n]).toEqual([8, 7]);
    await name(w.lap.f, sam, other, 1001, (r) => ({ ...r, epochId: `e1-${fp8(w.s.fx.vaults.sam.root)}` })); await w.phone.f.receive(await wires(w.lap));
    // The laptop still counts, so there is no number left until it is removed.
    expect(notes().next).toBeNull();
    expect((await w.lap.f.requestBatch())?.state).toBe('signed'); await w.phone.f.receive(await wires(w.lap));
    expect((await removeOn(w)).out).toEqual([{ ok: true }, { status: 'done' }]);
    expect(rootsOf(w.phone.f, sam).record[1]).toBe(2);
  });
});

describe('progress of a removal that can\'t be read', () => {
  it('is made again from what the ledger shows: the removal goes on and every vault gets its root', async () => {
    const w = await removalWorld(), sam = w.s.fx.people.sam.pubkey;
    w.control.crashAt = 'remove-device:signed'; await removeOn(w).catch(() => undefined);
    await writeSealedJson(w.phone.keyStore, DEVICE_REMOVAL_NAME, { v: 1, device: w.laptop.pubkey, confirmed: true, vaults: [{ vaultId: w.s.fx.vaults.sam.vaultId, owner: sam, fp: NOBODYS, n: TOP + 1, locked: true, configured: false, hello: false }], record: null, stay: [] });
    expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
    for (const [owner, root] of [[w.mum, w.s.fx.vaults.mum.root], [sam, w.s.fx.vaults.sam.root]] as const) expect(rootsOf(w.phone.f, owner).current).not.toBe(fp8(root));
  });
  const unread = { status: 'refused', detail: 'removal-unread' };
  it.each([['which still names the device', true], ['which names none', false]] as const)('%s, with no removal of it in effect: it says that it lost track, not that it is done', async (_name, names) => {
    const w = await removalWorld(); if (names) expect((await removeOn(w)).out[1]).toEqual({ status: 'done' }); // an earlier removal is another matter
    await writeSealedJson(w.phone.keyStore, DEVICE_REMOVAL_NAME, { v: 1, device: names ? w.tablet.pubkey : 'x', confirmed: true, vaults: 'none' });
    const before = rootsOf(w.phone.f, w.mum).current;
    expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual(unread); expect(rootsOf(w.phone.f, w.mum).current).toBe(before);
    expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
  });
  it('where it names no device and one was removed: the vaults get their next roots, and it still says that it lost track', async () => {
    const w = await removalWorld(); w.control.crashAt = 'remove-device:signed'; await removeOn(w).catch(() => undefined);
    await writeSealedJson(w.phone.keyStore, DEVICE_REMOVAL_NAME, { v: 1, vaults: [] });
    expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual(unread); expect(await peekDeviceRemoval(w.phone.keyStore)).toBeNull();
    expect(rootsOf(w.phone.f, w.mum).current).not.toBe(fp8(w.s.fx.vaults.mum.root));
  });
});

describe('where nothing can be saved for want of the newest keys', () => {
  it('a person\'s own vault says that another device of theirs has them; a child\'s names the parent, as before', async () => {
    const w = await removalWorld(), sam = w.s.fx.people.sam.pubkey, words = (r: Awaited<ReturnType<Fathom['save']>>) => r.ok ? 'saved' : text(render(SaveProblemText, { props: { problem: saveProblem(r) } }).body);
    for (const owner of [w.mum, sam]) await name(w.lap.f, owner, NOBODYS, 2); await w.phone.f.receive(await wires(w.lap));
    expect(words(await w.phone.f.save({ vaultOwner: w.mum, tierName: 'private', content: ENTRY(80) }))).toBe('The newest keys are on another device of yours. Open Fathom there. If you no longer have it, remove it in Settings, Devices.');
    expect(words(await w.phone.f.save({ vaultOwner: sam, tierName: 'own', content: TODO(sam, 81) }))).toBe('This can’t be saved yet. This device is waiting for new keys from Mum’s devices. Try again once they have synced.');
    // Once the keys are there it saves as ever.
    expect((await removeOn(w)).out).toEqual([{ ok: true }, { status: 'done' }]);
    expect([await w.phone.f.save({ vaultOwner: w.mum, tierName: 'private', content: ENTRY(82) }), await w.phone.f.save({ vaultOwner: sam, tierName: 'own', content: TODO(sam, 83) })].map(words)).toEqual(['saved', 'saved']);
  });
});

describe('the device that made a root shows itself only after the next one was made', () => {
  it('what it wrote under its root is read once its root has come, and everybody goes on under the newest', async () => {
    const w = await removalWorld(), mum = w.mum, vaultId = w.s.fx.vaults.mum.vaultId, two = 'd2'.repeat(32), fp = rootFingerprint(two);
    // The tablet made a root and the record names it already; its configuration hasn't come to the phone.
    await storeRoot(w.tab.keyStore, vaultId, two); expect(await w.tab.f.storeRerootLocks({ vaultId, rootFp: fp, exclude: [] })).toMatchObject({ ok: true });
    await name(w.tab.f, mum, fp, 2);
    const v4 = recordBy(w, (v) => (v['pubkey'] === mum ? { ...v, root_fp: fp, root_n: 2 } : v)), fact = await w.lap.f.save({ vaultOwner: w.mum, tierName: 'family', content: { type: 'family', item: w.s.fx.familyId, op: 'edit', set: { record: JSON.parse(wireJson(v4)) as unknown } } });
    expect(fact.ok && (await w.lap.f.requestBatch())?.state).toBe('signed');
    await w.phone.f.receive(await wires(w.lap)); await w.tab.f.receive(await wires(w.lap));
    const late = await w.tab.f.save({ vaultOwner: mum, tierName: 'private', content: ENTRY(40) }); if (!late.ok) throw new Error(late.reason);
    expect(rootsOf(w.phone.f, mum)).toMatchObject({ record: [fp.slice(0, 8), 2] });
    expect((await removeOn(w)).out).toEqual([{ ok: true }, { status: 'done' }]);
    expect(rootsOf(w.phone.f, mum).record[1]).toBe(3);
    // Now all of the tablet's comes, and the phone's goes to it.
    await w.phone.f.receive(await wires(w.tab)); await w.tab.f.receive(await wires(w.phone));
    for (const [to, from] of [[w.phone, w.tab], [w.tab, w.phone]] as const) for (const row of await from.store.events()) if (row.kind === 1059) await to.f.acceptDeviceRootEnvelope(row.wire).catch(() => undefined);
    for (const f of [w.phone.f, w.tab.f]) {
      expect(f.snapshot()!.model.acceptedFactIds.has(late.event.id)).toBe(true);
      expect(under(await f.save({ vaultOwner: mum, tierName: 'private', content: ENTRY(f === w.phone.f ? 41 : 42) }))).toBe(`e1-${rootsOf(w.phone.f, mum).current}`);
    }
  });
});
