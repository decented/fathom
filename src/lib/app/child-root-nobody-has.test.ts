import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { addressedTo, type Phone, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { closeFamily, comesRight, device, f, finish, lostPhone, NOBODYS, ROOT, rootOf, samGoesOn, spare, until } from '../../../test/fixtures/lost-phone';
import { type AnyPhone, backupOf, restoredPhone, signingInAgain, todo } from '../../../test/fixtures/restored-family';
import { buildRootLock, epochId, readFactTags, rootFingerprint, rootKeyName, rootsIndexName, tierKey, type VerifiedEvent, wireJson } from '../core';
import { sealFact } from '../core/events/seal';
import { insecureSeededRng } from '../core/ports';
import type { RekeyOptions, RekeyResult } from './rekey';

// A child's vault names a root that nobody has when a parent restores on a new phone or signs in anew (spec 02 §2 "A child's root nobody has"). The lost phone had written that root's name into the
// configuration of Sam's vault (`lost-phone.ts`).

afterEach(closeFamily);
const ONE_FACT = 4460;
const listed = (x: AnyPhone): boolean => Object.values(x.session.snapshot()!.records.at(-1)!.devices).flat().includes(spare.pubkey);
/** Sam's phone goes, and the others stay. */
const answer = (r: Extract<RekeyResult, { ok: false }>): Partial<RekeyOptions> | null => r.reason === 'child-device' ? { childAnswer: { device: r.device, remove: r.device === device('samPhone') } }
  : r.reason === 'stay-removed' ? { acceptStay: { devices: [...[...r.stay, ...(r.added ?? []), ...(r.kids?.named ?? [])].map((x) => x.device), ...(r.more ?? []), ...(r.kids?.more ?? [])], hidden: r.hidden } } : null;
const PARENTS = [['two parents', {}], ['one parent', { alone: true }]] as const;
describe('a parent\'s only phone is lost, and a child\'s vault names a root that nobody has (02 §2)', { timeout: 500_000 }, () => {
  it.each(PARENTS)('%s: the child\'s phone goes with the lost one: the restore finishes', async (_name, o) => {
    const lost = await lostPhone('goes', o), p = await restoredPhone(f, 'mum', lost.file); expect(await finish(p, [device('samPhone')])).toBeNull();
    await comesRight(lost, p, [device('samPhone')]);
  });

  it.each(PARENTS)('%s: every device the family confirmed stays, and one it never confirmed goes: the restore finishes, and the child\'s own phone goes on working', async (_name, o) => {
    const lost = await lostPhone('stays', { ...o, spare: true }), p = await restoredPhone(f, 'mum', lost.file); expect(await finish(p, [])).toBeNull();
    await comesRight(lost, p, [spare.pubkey]); await samGoesOn(lost, p);
  });

  it('for comparison, with every root here: the restore finishes the same way', async () => {
    const lost = await lostPhone('compared', { named: false, spare: true }), p = await restoredPhone(f, 'mum', lost.file); expect(await finish(p, [device('samPhone')])).toBeNull(); await comesRight(lost, p, [device('samPhone'), spare.pubkey]);
  });

  it('every device the family confirmed stays and there is no other: the restore finishes, and the child\'s own phone goes on working', async () => {
    const lost = await lostPhone('all stay'), p = await restoredPhone(f, 'mum', lost.file); expect(await finish(p, [])).toBeNull(); await comesRight(lost, p, []); await samGoesOn(lost, p);
  });

  it.each([['as they were written', false], ['the last first', true]] as const)('the other parent\'s phone gets what the new one wrote one at a time, %s: at no moment is anything sent to the device that nobody confirmed, and in the end it is removed there', async (_name, reversed) => {
    const lost = await lostPhone('in turn', { spare: true }), had = new Set(f.relay.events.map((e) => e.id)); await lost.other!.close(); const p = await restoredPhone(f, 'mum', lost.file); expect(await finish(p, [])).toBeNull(); await f.pass(2); await p.close();
    const made = f.relay.events.filter((e) => !had.has(e.id) && e.pubkey === p.key.pubkey), kept = made.filter((e) => e.kind === ONE_FACT).sort((a, b) => readFactTags(a)!.counter - readFactTags(b)!.counter), others = f.relay.events.filter((e) => !had.has(e.id) && e.kind !== ONE_FACT);
    for (const e of [...kept, ...others]) f.relay.events.splice(f.relay.events.indexOf(e), 1);
    await lost.other!.open(); await f.pass(3); expect(kept.length).toBeGreaterThan(4); const states: string[] = [];
    // The messages and notices come last: they carry the same removals.
    for (const e of [...(reversed ? [...kept].reverse() : kept), ...others]) { f.relay.publish(e); await f.pass(3); states.push(takes(lost.other!, spare.pubkey)); expect(f.relay.events.filter((x) => addressedTo(x, spare.pubkey))).toEqual([]); expect(listed(lost.other!)).toBe(false); }
    expect(states.at(-1)).toBe('removed'); expect(states.slice(states.indexOf('removed')).every((s) => s === 'removed'), states.join()).toBe(true);
    await p.open(); await comesRight(lost, p, [spare.pubkey]);
  });

  it.each([['before the vault has its next one', true], ['once the vault has its next one', false]] as const)('the missing root turns up after the restore, %s: both parents read what lies under it, and both go on under one root', async (_name, early) => {
    const lost = await lostPhone('turns up', { spare: true }), { vaultId, tiers } = f.sc.fx.vaults.sam, tier = tiers.own!, epoch = epochId(1, ROOT), its = lost.old.key, counter = Math.max(...[...f.relay.events, ...(await lost.old.store.events()).map((r) => JSON.parse(r.wire) as VerifiedEvent)].filter((e) => e.kind === ONE_FACT && e.pubkey === its.pubkey).map((e) => readFactTags(e)!.counter)) + 1;
    // Its last words lie under that root.
    for (const row of await lost.old.store.events()) if (row.kind === ONE_FACT && row.author === its.pubkey) f.relay.publish(JSON.parse(row.wire) as VerifiedEvent);
    const words = sealFact({ key: its, tierId: tier, epochId: epoch, tierKey: tierKey(ROOT, epoch, tier), counter, createdAt: f.w.clock.nowSeconds(), rng: insecureSeededRng('words'), content: { v: 1, l: '1000000', type: 'todo', item: (40).toString(16).padStart(32, '0'), op: 'create', set: { title: 'to-do 40', owner: f.sam.pubkey, deadline: { kind: 'none' } } } as never }); f.relay.publish(words);
    const comes = (): void => { for (const who of [f.mum, f.dad]) f.relay.publish(buildRootLock({ device: its, recipient: who.pubkey, vaultId, root: ROOT, rng: insecureSeededRng(`late ${who.name}`), clock: f.w.clock })); };
    if (early) await lost.other!.close(); const p = await restoredPhone(f, 'mum', lost.file); expect(await finish(p, [])).toBeNull();
    if (early) { expect(rootOf(p, f.sam.pubkey)).toBe(NOBODYS); comes(); await f.pass(10); await lost.other!.open(); }
    await comesRight(lost, p, [spare.pubkey]); if (!early) comes();
    for (const x of [p, lost.other!]) x.session.openMessages(); await until(() => [p, lost.other!].every((x) => shows(x as Phone, 40)), 90);
    expect([p, lost.other!].map((x) => x.session.snapshot()!.ledger.status.get(words.id)?.kind), 'its last words').toEqual(['accepted', 'accepted']); expect(rootOf(p, f.sam.pubkey)).toBe(rootOf(lost.other!, f.sam.pubkey)); expect(rootOf(p, f.sam.pubkey)).not.toBe(NOBODYS);
    await todo(p, f.sam.pubkey, 41); await todo(lost.other!, f.sam.pubkey, 42); await until(() => [p, lost.other!].every((x) => [41, 42].every((n) => shows(x as Phone, n)))); expect([p, lost.other!].map((x) => [41, 42].map((n) => shows(x as Phone, n)))).toEqual([[true, true], [true, true]]);
  });

  it('the same backup is restored a second time, on one more phone: that restore finishes too', async () => {
    const lost = await lostPhone('twice', { spare: true }), first = await restoredPhone(f, 'mum', lost.file); expect(await finish(first, [device('samPhone')])).toBeNull(); await f.pass(3); await first.close();
    const p = await restoredPhone(f, 'mum', lost.file, 'restored again'); expect(await finish(p, [device('samPhone')])).toBeNull(); await comesRight(lost, p, [device('samPhone'), spare.pubkey, first.key.pubkey], [first]);
  });

  it('the app is closed once everything is signed and before any of it is saved: opened again, the restore finishes', async () => {
    const lost = await lostPhone('closed', { spare: true }), p = await restoredPhone(f, 'mum', lost.file), store = p.w.stores.get(p.key.pubkey)!, commit = store.commit.bind(store); let stopped = false;
    store.commit = async (write, ...rest) => { if (stopped || write.events?.put?.some((row) => row.kind === ONE_FACT && row.authored)) { stopped = true; throw new Error('closed here'); } return commit(write, ...rest); };
    expect(await finish(p, [device('samPhone')], () => stopped)).toBeNull(); expect(stopped, 'the save was reached').toBe(true); expect([...await store.events()].some((row) => row.kind === ONE_FACT && row.authored)).toBe(false);
    await p.close(); store.commit = commit; f.errors.splice(0); await p.open(); expect(await finish(p, [device('samPhone')])).toBeNull(); await comesRight(lost, p, [device('samPhone'), spare.pubkey]);
  });

  it('a new sign-in after a forgotten PIN asks about that root, which only the vault\'s configuration names, before anything is signed, and after the yes finishes as well', async () => {
    const lost = await lostPhone('anew', { spare: true }); await lost.old.open(); const { run, phone, w } = await signingInAgain(f, lost.old); let r: RekeyResult = await run(), keys = 0;
    for (let n = 0; n < 8 && !r.ok; n++) { if (r.reason === 'keys') { keys++; expect(r.roots).toEqual([{ owner: f.sam.pubkey, root: NOBODYS, child: 'Sam' }]); expect(w.guardianSigner.requests.filter((q) => q.method === 'sign_event')).toEqual([]); } const next = r.reason === 'keys' ? { acceptKeys: r.roots } : answer(r); if (next === null) break; r = await run(next); }
    expect(r.ok ? null : r).toBeNull(); expect(keys).toBe(1); if (!r.ok) return; const p = phone(r.profile.id); await p.open(); await comesRight(lost, p, [device('samPhone'), spare.pubkey]);
  });


  it('a child\'s tablet that only the lost phone had removed, of a child without a link to this parent: the restore finishes, and the tablet doesn\'t come back into use', async () => {
    const lost = await lostPhone('stays removed', { before() {
      f.nextRecord(((last: { children: { pubkey: string; links: { tags: string[][] }[] }[] }) => ({ children: last.children.map((c) => (c.pubkey !== f.sam.pubkey ? c : { ...c, links: c.links.filter((l) => !l.tags.some((x) => x[1] === f.mum.pubkey)) })) })) as never);
      f.relay.publish(f.sc.removeByDevice('mumPhone', 'tabletSam', '0')); f.relay.publish(f.sc.batch('mumPhone'));
    } });
    expect(takes(lost.other!, device('tabletSam'))).toBe('removed'); const p = await restoredPhone(f, 'mum', lost.file); expect(await finish(p, [])).toBeNull(); await comesRight(lost, p, [device('tabletSam')]);
  });

  it('no key of the child\'s vault is in the backup nor on the relay: the parent\'s own restore finishes, and the child\'s devices get nothing from the new phone', async () => {
    const at: { file?: Uint8Array } = {};
    const lost = await lostPhone('no key', { spare: true, last: async (mum) => {
      const { sam, ada, mum: own } = f.sc.fx.vaults; await mum.keys.delete(rootKeyName(sam.vaultId, rootFingerprint(sam.root))); await mum.keys.delete(rootsIndexName(sam.vaultId));
      // The messages with the roots can't be told apart from outside, so the other two are made again.
      const locks = [own, ada].map((v) => buildRootLock({ device: mum.key, recipient: f.mum.pubkey, vaultId: v.vaultId, root: v.root, rng: insecureSeededRng(`again ${v.vaultId}`), clock: f.w.clock }));
      await mum.store.commit({ events: { del: (await mum.store.events()).filter((x) => x.kind === 1059).map((x) => x.id), put: locks.map((e) => ({ id: e.id, wire: wireJson(e), kind: e.kind, author: e.pubkey, v: null, c: null, authored: false, storedAt: 0 })) } });
      await mum.close(); await mum.open(); at.file = await backupOf(f, mum);
    } });
    const p = await restoredPhone(f, 'mum', at.file!); expect(await finish(p, [device('samPhone')])).toBeNull(); expect([device('samPhone'), spare.pubkey].map((d) => takes(p as never, d))).toEqual(['unknown', 'unknown']);
    await until(() => takes(lost.other!, lost.old.key.pubkey) === 'removed'); expect(takes(lost.other!, lost.old.key.pubkey)).toBe('removed'); expect(f.relay.events.filter((e) => addressedTo(e, spare.pubkey))).toEqual([]);
  });
});
