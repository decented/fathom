import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { type Family, familyOnRelay, type Phone, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { type AnyPhone, canOpen, signingInAgain, todo } from '../../../test/fixtures/restored-family';
import { buildRootLock, rootFingerprint } from '../core';
import { insecureSeededRng } from '../core/ports';
import { successorConfig } from './device-removal';
import { canCancelRekey, findRekey, type RekeyOptions, type RekeyResult } from './rekey';
import { rekeyOf } from './rekey-state';
import { currentRootOf } from './tier-rotation';

// A parent signs in anew on a phone whose PIN is forgotten, after another device of theirs named a root that nobody has for their own vault and was lost (spec 02 §2, 04 §6 "A root nobody stands behind"): whole
// apps over one relay.

const ROOT = 'e7'.repeat(32), NOBODYS = rootFingerprint(ROOT);
let f: Family;
afterEach(async () => { await f.close(); });
const until = async (check: () => boolean, most = 120): Promise<boolean> => { for (let n = 0; n < most && !check(); n++) { await f.pass(1); await setTimeout(20); } return check(); };
const vaultOf = (p: AnyPhone, owner: string) => p.session.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === owner)!, rootOf = (p: AnyPhone, owner: string): string => currentRootOf(p.session.snapshot()!, vaultOf(p, owner));
type Stop = Exclude<RekeyResult, { ok: true }>;
/** What the person says to each question: none of their other devices is left, the children still use theirs, and they go on. Null where nothing was asked. */
function yes(r: Stop, goes?: string): Partial<RekeyOptions> | null {
  if (r.reason === 'own-device') return { goneDevice: { device: r.device, ...(r.hidden ? { hidden: r.hidden } : {}) } };
  if (r.reason === 'child-device') return { childAnswer: { device: r.device, remove: r.device === goes, ...(r.hidden ? { hidden: r.hidden } : {}) } };
  if (r.reason === 'stay-removed') return { acceptStay: { devices: [...r.stay, ...(r.added ?? []), ...(r.kids?.named ?? [])].map((d) => d.device), hidden: r.hidden, lost: r.lost ?? 0 } };
  if (r.reason === 'relays') return { acceptUnread: r.relays };
  if (r.reason === 'apart') return { acceptApart: true };
  return r.reason === 'keys' ? { acceptKeys: r.roots } : null;
}
/** The family writes, the parent's laptop names that root, and is lost. `record`: whose vault a version of the family record names it for as well, which the parent's phone has. */
async function lost(seed: string, who: 'mum' | 'dad', record?: 'mum' | 'sam') {
  f = await familyOnRelay(seed, who === 'mum' ? { oneOfDads: true } : { oneOfMums: true }); const me = f[who].pubkey, phone = await f.phone(who), other = await f.phone(who === 'mum' ? 'dad' : 'mum'), laptop = await f.phone(who === 'mum' ? 'laptop' : 'dadLaptop'); await f.pass(5);
  const wrote = [await save(phone, me, 1), await save(laptop, me, 2)]; await f.pass(5);
  expect(await laptop.session.fathom().save(successorConfig(laptop.session.snapshot()!, vaultOf(laptop, me), NOBODYS, 2, '2026-01-01T00:00:00.000Z').req)).toMatchObject({ ok: true });
  expect(await until(() => rootOf(phone, me) === NOBODYS && [phone, other].every((p) => shows(p, 2)))).toBe(true); await laptop.session.settled(); await laptop.close();
  if (record) {
    f.nextRecord(((last: { vaults: { pubkey: string }[] }) => ({ vaults: last.vaults.map((v) => (v.pubkey === f[record].pubkey ? { ...v, root_fp: NOBODYS, root_n: 2 } : v)) })) as never); expect(await until(() => vaultOf(phone, f[record].pubkey).rootFp === NOBODYS)).toBe(true);
  }
  if (who === 'dad') other.session.wantListDevices({ clock: f.w.clock, confirm: async () => true } as never);
  return { me, phone, other, laptop, wrote, kid: f.sam.pubkey };
}

describe('a new sign-in where the newest root of the parent\'s own vault is one that nobody has', { timeout: 900_000 }, () => {
  it.each([['the managing parent', 'mum', undefined], ['the other parent', 'dad', undefined], ['the managing parent, where the family record names it too', 'mum', 'mum']] as const)('%s: once the device that named it is said to be gone, it asks about the root once, and after the yes it finishes', async (_name, who, record) => {
    const { me, phone: old, other, laptop, wrote, kid } = await lost(`anew ${who}`, who, record), { run, w, ports, phone } = await signingInAgain(f, old), asked: Stop[] = [];
    let r = await run();
    for (let n = 0; n < 12 && !r.ok; n++) {
      asked.push(r); if (r.reason === 'keys') break; const next = yes(r); if (next === null) break; r = await run(next);
    }
    // Nothing is signed yet, and without a yes nothing will be: it can be given up.
    expect(r).toEqual({ ok: false, reason: 'keys', step: 'recovering', roots: [{ owner: me, root: NOBODYS }] }); expect(asked.map((x) => x.reason)).toContain('own-device'); expect(asked.at(-2)!.reason).not.toBe('keys');
    expect(await run()).toEqual(r); expect(w.guardianSigner.requests.filter((q) => q.method === 'sign_event')).toEqual([]); expect(await canCancelRekey(ports, (await findRekey(w.db, old.row.id))!.id)).toBe(true); expect(takes(other, laptop.key.pubkey)).toBe('live');
    ports.checkpoint = async (at) => { if (at === 'after-recovered') throw new Error('closed here'); }; expect(await run({ acceptKeys: [{ owner: me, root: NOBODYS }] })).toMatchObject({ detail: 'setup-problem' }); expect(f.errors.splice(0)).toEqual([expect.stringContaining('closed here')]); expect(rekeyOf((await findRekey(w.db, old.row.id))!)?.keys, 'kept with the progress').toEqual([{ owner: me, root: NOBODYS }]);
    delete ports.checkpoint; r = await run();
    for (let n = 0; n < 12 && !r.ok; n++) { asked.push(r); const next = r.reason === 'keys' ? null : yes(r); if (next === null) break; r = await run(next); }
    expect(r.ok ? null : r).toBeNull(); if (!r.ok) return;

    const p = phone(r.profile.id) as AnyPhone & { open(): Promise<void> }; await p.open(); const gone = [old.key.pubkey, laptop.key.pubkey], before = [NOBODYS, rootFingerprint(f.sc.fx.vaults[who].root)];
    await until(() => gone.every((d) => takes(other, d) === 'removed') && [p, other].every((x) => !before.includes(rootOf(x, me)) && vaultOf(x, me).rootFp === rootOf(p, me) && vaultOf(x, kid).rootN === 2));
    expect([gone.map((d) => takes(other, d)), [p, other].map((x) => [before.includes(rootOf(x, me)), vaultOf(x, me).rootN, vaultOf(x, kid).rootN])]).toEqual([['removed', 'removed'], [[false, 3, 2], [false, 3, 2]]]);
    const since = [await save(p as unknown as Phone, me, 20), await todo(p, kid, 21)], theirs = [await save(other, other.session.profile.person, 22), await todo(other, kid, 23)], all = [1, 2, 20, 21, 22, 23];
    await until(() => [p, other].every((x) => all.every((n) => shows(x as Phone, n))) && [...since, ...theirs].every((id) => f.relay.events.some((e) => e.id === id)));
    expect([p, other].map((x) => all.map((n) => shows(x as Phone, n)))).toEqual([p, other].map(() => all.map(() => true)));
    for (const x of [p, other]) expect(wrote.map((id) => x.session.snapshot()!.ledger.status.get(id)?.kind)).toEqual(['accepted', 'accepted']);
    expect(await canOpen(f, laptop, wrote[1]!), 'the check itself').toBe(true); for (const id of [...since, ...theirs]) expect([await canOpen(f, laptop, id), await canOpen(f, old, id)], 'what the devices that went open').toEqual([false, false]);
    expect(f.errors).toEqual([]);
  });

  it('asks nothing where the message with that root has waited on the relay, and signs in with it', async () => {
    const { me, phone: old, laptop } = await lost('it waits there', 'mum', 'mum'), { run, phone } = await signingInAgain(f, old), asked: string[] = [];
    f.relay.publish(buildRootLock({ device: laptop.key, recipient: me, vaultId: f.sc.fx.vaults.mum.vaultId, root: ROOT, rng: insecureSeededRng('waits'), clock: f.w.clock }));
    let r = await run(); for (let n = 0; n < 12 && !r.ok; n++) { asked.push(r.reason); const next = r.reason === 'keys' ? null : yes(r); if (next === null) break; r = await run(next); }
    expect(r.ok ? null : r).toBeNull(); expect(asked).not.toContain('keys'); if (!r.ok) return; const p = phone(r.profile.id) as AnyPhone & { open(): Promise<void> }; await p.open(); await save(p as unknown as Phone, me, 20);
  });
});

describe('a new sign-in where the family record names a root for a child\'s vault that nobody has', { timeout: 900_000 }, () => {
  /** The family writes, for Sam too; then a version of the record names that root for Sam's vault, which the parent's only phone has. `off`: that version turns sync off as well. */
  async function named(seed: string, who: 'mum' | 'dad', off = false) {
    f = await familyOnRelay(seed, { oneOfMums: true, oneOfDads: true }); const me = f[who].pubkey, kid = f.sam.pubkey, old = await f.phone(who), other = await f.phone(who === 'mum' ? 'dad' : 'mum'); await f.pass(5);
    const wrote = [await save(old, me, 1), await todo(old, kid, 2)]; await f.pass(5); expect(await until(() => [1, 2].every((n) => shows(other, n)))).toBe(true);
    f.nextRecord(((last: { vaults: { pubkey: string }[] }) => ({ ...(off ? { storage: { mode: 1 } } : {}), vaults: last.vaults.map((v) => (v.pubkey === kid ? { ...v, root_fp: NOBODYS, root_n: 2 } : v)) })) as never);
    expect(await until(() => [old, other].every((p) => vaultOf(p, kid).rootFp === NOBODYS))).toBe(true); if (who === 'dad') other.session.wantListDevices({ clock: f.w.clock, confirm: async () => true } as never);
    return { me, kid, old, other, wrote, asks: { ok: false, reason: 'keys', step: 'recovering', roots: [{ owner: kid, root: NOBODYS, child: 'Sam' }], ...(off ? { noSync: true } : {}) } };
  }
  const signed = (w: { guardianSigner: { requests: { method: string }[] } }): unknown[] => w.guardianSigner.requests.filter((q) => q.method === 'sign_event');
  /** Yes to everything until the question about keys, or to the end. */
  async function through(run: (o?: Partial<RekeyOptions>) => Promise<RekeyResult>, asked: string[], keys: boolean, goes?: string): Promise<RekeyResult> {
    let r = await run();
    for (let n = 0; n < 12 && !r.ok; n++) { asked.push(r.reason); const next = r.reason === 'keys' && !keys ? null : yes(r, goes); if (next === null) break; r = await run(next); }
    return r;
  }

  it.each([['the managing parent', 'mum', 'on'], ['the managing parent, and that child\'s phone goes', 'mum', 'goes'], ['the other parent', 'dad', 'on'], ['the managing parent, where no relay answers and they go on without it', 'mum', 'unread'], ['the managing parent, without sync', 'mum', 'off']] as const)('%s: it asks about that child\'s keys once, keeps the old profile until the yes, and then finishes; the vault gets its next root', async (_name, who, sync) => {
    const { me, kid, old, other, wrote, asks } = await named(`child's ${who} ${sync}`, who, sync === 'off'), { run, w, ports, phone, relay } = await signingInAgain(f, old), asked: string[] = []; relay.opens = sync !== 'unread'; const sams = f.sc.fx.devices.samPhone.pubkey, goes = sync === 'goes' ? sams : undefined;
    expect(await through(run, asked, false, goes)).toEqual(asks); expect(asked.includes('relays')).toBe(sync === 'unread');
    // Nothing is signed or deleted, and it can be given up. A yes to another vault's root is none to this one.
    expect(await run({ acceptKeys: [{ owner: me, root: NOBODYS }, { owner: kid, root: 'ab'.repeat(32) }] })).toEqual(asks); expect(signed(w)).toEqual([]); expect(w.deletedStores).not.toContain(old.row.device); expect(await w.db.profile(old.row.id)).not.toBeNull();
    expect(await canCancelRekey(ports, (await findRekey(w.db, old.row.id))!.id)).toBe(true);
    ports.checkpoint = async (at) => { if (at === 'after-recovered') throw new Error('closed here'); }; ports.onError = () => undefined; expect(await run({ acceptKeys: [{ owner: kid, root: NOBODYS }] })).toMatchObject({ detail: 'setup-problem' });
    expect(rekeyOf((await findRekey(w.db, old.row.id))!)?.keys, 'kept with the progress').toEqual([{ owner: kid, root: NOBODYS }]); delete ports.checkpoint;
    const since: string[] = [], r = await through(run, since, false); expect(r.ok ? null : r).toBeNull(); expect(since).toEqual([]); if (!r.ok) return; expect(w.deletedStores).toContain(old.row.device);

    relay.opens = true; const p = phone(r.profile.id) as AnyPhone & { open(): Promise<void> }; await p.open(); const before = [NOBODYS, rootFingerprint(f.sc.fx.vaults.sam.root)], parents = sync === 'off' ? [p] : [p, other];
    await until(() => parents.every((x) => !before.includes(rootOf(x, kid)) && vaultOf(x, kid).rootFp === rootOf(p, kid))); expect(parents.map((x) => [before.includes(rootOf(x, kid)), vaultOf(x, kid).rootN])).toEqual(parents.map(() => [false, 3]));
    await save(p as unknown as Phone, me, 20); await todo(p, kid, 21); await until(() => parents.every((x) => [1, 2, 20, 21].every((n) => shows(x as Phone, n))));
    expect(parents.map((x) => [1, 2, 20, 21].map((n) => shows(x as Phone, n)))).toEqual(parents.map(() => [true, true, true, true])); for (const id of wrote) expect(p.session.snapshot()!.ledger.status.get(id)?.kind).toBe('accepted');
    if (sync !== 'off') { await until(() => (takes(other, sams) === 'removed') === (sync === 'goes')); expect(takes(other, sams)).toBe(sync === 'goes' ? 'removed' : 'live'); }
    if (sync !== 'unread') expect(f.errors).toEqual([]);
  });

  it('asks nothing about a child\'s root that the other parent\'s phone, which is in use, has named: it has it, and it can still come', async () => {
    f = await familyOnRelay('the other parent\'s', { oneOfMums: true, oneOfDads: true }); const old = await f.phone('mum'), dad = await f.phone('dad'), kid = f.sam.pubkey; await f.pass(5);
    expect(await dad.session.fathom().save(successorConfig(dad.session.snapshot()!, vaultOf(dad, kid), NOBODYS, 2, '2026-01-01T00:00:00.000Z').req)).toMatchObject({ ok: true }); expect(await until(() => rootOf(old, kid) === NOBODYS)).toBe(true);
    const { run } = await signingInAgain(f, old), asked: string[] = [], r = await through(run, asked, false); expect(r.ok ? null : r).toBeNull(); expect(asked).not.toContain('keys');
  });

  it('asks once for the parent\'s own keys and the child\'s together, where nobody has either', async () => {
    const { me, phone: old, kid } = await lost('both', 'mum', 'sam'), { run, w } = await signingInAgain(f, old), asked: string[] = [];
    expect(await through(run, asked, false)).toEqual({ ok: false, reason: 'keys', step: 'recovering', roots: [{ owner: me, root: NOBODYS }, { owner: kid, root: NOBODYS, child: 'Sam' }] }); expect(signed(w)).toEqual([]);
    const r = await through(run, asked, true); expect(r.ok ? null : r).toBeNull(); expect(asked.filter((x) => x === 'keys')).toHaveLength(2); // once in each of the two runs of questions
  });

  it('without sync asks about the parent\'s own keys too, and makes the next root', async () => {
    const { me, kid, old } = await named('own, without sync', 'mum', true); expect(await old.session.fathom().save(successorConfig(old.session.snapshot()!, vaultOf(old, me), NOBODYS, 2, '2026-01-01T00:00:00.000Z').req)).toMatchObject({ ok: true });
    const { run, phone } = await signingInAgain(f, old), asked: string[] = []; expect(await through(run, asked, false)).toMatchObject({ reason: 'keys', roots: [{ owner: me, root: NOBODYS }, { owner: kid, root: NOBODYS, child: 'Sam' }] });
    const r = await through(run, asked, true); expect(r.ok ? null : r).toBeNull(); if (!r.ok) return; const p = phone(r.profile.id) as AnyPhone & { open(): Promise<void> }; await p.open();
    await until(() => [me, kid].every((o) => rootOf(p, o) !== NOBODYS)); expect([me, kid].map((o) => vaultOf(p, o).rootN)).toEqual([3, 3]); await save(p as unknown as Phone, me, 20); await todo(p, kid, 21); expect([1, 2, 20, 21].map((n) => shows(p as unknown as Phone, n))).toEqual([true, true, true, true]); expect(f.errors).toEqual([]);
  });
});
