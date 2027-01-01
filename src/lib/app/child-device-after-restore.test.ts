import { afterEach, describe, expect, it } from 'vitest';
import { addressedTo, shows, takes } from '../../../test/fixtures/family-on-relay';
import { closeFamily, comesRight, device, f, finish, type Lost, lostPhone, NOBODYS, ROOT, rootOf, samGoesOn, spare, until } from '../../../test/fixtures/lost-phone';
import { backupOf, type Restored, restoredPhone, signingInAgain } from '../../../test/fixtures/restored-family';
import { buildRootLock, epochId, readFactTags, rootFingerprint, rootKeyName, rootsIndexName, tierKey, type VerifiedEvent, wireJson } from '../core';
import { sealFact } from '../core/events/seal';
import { insecureSeededRng } from '../core/ports';
import { keepUnseenKid } from './backup';
import { readSeenKids, removeChildDevice, unseenKids } from './child-devices';
import type { Confirmation } from './confirm';
import { restoreSeenKey } from './device-db';
import type { RekeyOptions, RekeyResult } from './rekey';
import type { RestoreWait } from './restore-wait';

// The children's devices in a parent's restore (spec 02 §2): whose writing keeps a root alive, and a device that can't be seen until later. The parent's only phone is lost (`lost-phone.ts`).

afterEach(closeFamily);

describe('the newest root of the parent\'s own vault is one that nobody has, and a child\'s phone wrote under it there (02 §2, 04 §6)', { timeout: 500_000 }, () => {
  it.each([['goes', true], ['stays', false]] as const)('that phone %s: the restore asks about the root, gets the yes and finishes', async (_name, goes) => {
    const lost = await lostPhone('child wrote', { named: false, mine: true }), { samPhone } = f.sc.fx.devices, tier = f.sc.fx.vaults.mum.tiers.family!, epoch = epochId(1, ROOT); await lost.sam.close();
    const counter = Math.max(...f.relay.events.filter((e) => e.kind === 4460 && e.pubkey === samPhone.pubkey).map((e) => readFactTags(e)!.counter)) + 1;
    f.relay.publish(sealFact({ key: samPhone, tierId: tier, epochId: epoch, tierKey: tierKey(ROOT, epoch, tier), counter, createdAt: f.w.clock.nowSeconds(), rng: insecureSeededRng('child wrote'), content: { v: 1, l: '5000', type: 'entry', item: (50).toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'under it' } } as never }));
    const p = await restoredPhone(f, 'mum', lost.file), asked: RestoreWait[] = [], gone = goes ? [samPhone.pubkey] : []; expect(await finish(p, gone, undefined, asked)).toBeNull();
    expect(asked.filter((w) => w.kind === 'keys')).toEqual([{ kind: 'keys', root: NOBODYS, others: false }]); await comesRight(lost, p, gone);
    expect(unseenKids(p.session.snapshot(), f.mum.pubkey, readSeenKids(await p.w.db.setting(restoreSeenKey(p.id))), new Set()), 'asked about nothing more').toEqual([]);
    await until(() => rootOf(p, f.mum.pubkey) !== NOBODYS); expect([NOBODYS, rootFingerprint(f.sc.fx.vaults.mum.root)]).not.toContain(rootOf(p, f.mum.pubkey));
  });
});

describe('the parent who doesn\'t manage the family loses the phone that had set up a child\'s device, and the child\'s vault names a root that nobody has (02 §2)', { timeout: 500_000 }, () => {
  it('the restore finishes, that device goes with the lost phone, and the child\'s own phone goes on working', async () => {
    const lost = await lostPhone('the other parent', { who: 'dad', spare: true }), asked: Confirmation[] = []; expect(takes(lost.other!, spare.pubkey)).toBe('live');
    const p = await restoredPhone(f, 'dad', lost.file); expect(await finish(p, [])).toBeNull();
    // Mum's app asks about new devices once she has read the removals.
    await until(() => takes(lost.other!, spare.pubkey) === 'removed'); expect(takes(lost.other!, spare.pubkey)).toBe('removed');
    lost.other!.session.wantListDevices({ clock: f.w.clock, onError: (e: unknown) => void f.errors.push(String(e)), confirm: async (c: Confirmation) => { asked.push(c); return true; } } as never);
    await comesRight(lost, p, [spare.pubkey]); await samGoesOn(lost, p); expect(asked.map((c) => 'device' in c && c.device === p.key.pubkey ? 'the new phone' : 'device' in c && c.device === device('tabletSam') ? 'tablet' : c)).toEqual(['the new phone']);
  });
});

describe('nothing of a child\'s vault can be read in a restore, and the lost phone had written there (02 §2)', { timeout: 500_000 }, () => {
  /** The backup has no key of Sam's vault, nor a message that brings one. */
  async function withoutKey(seed: string) {
    const at: { file?: Uint8Array } = {}, lost = await lostPhone(seed, { spare: true, named: false, last: async (mum) => {
      const { sam, ada, mum: own } = f.sc.fx.vaults; await mum.keys.delete(rootKeyName(sam.vaultId, rootFingerprint(sam.root))); await mum.keys.delete(rootsIndexName(sam.vaultId));
      // The messages with the roots can't be told apart from outside, so the other two are made again.
      const locks = [own, ada].map((v) => buildRootLock({ device: mum.key, recipient: f.mum.pubkey, vaultId: v.vaultId, root: v.root, rng: insecureSeededRng(`again ${v.vaultId}`), clock: f.w.clock }));
      await mum.store.commit({ events: { del: (await mum.store.events()).filter((x) => x.kind === 1059).map((x) => x.id), put: locks.map((e) => ({ id: e.id, wire: wireJson(e), kind: e.kind, author: e.pubkey, v: null, c: null, authored: false, storedAt: 0 })) } });
      await mum.close(); await mum.open(); at.file = await backupOf(f, mum);
    } });
    await lost.other!.close(); return { lost, file: at.file! };
  }
  /** What this phone itself has made for a device: its messages lie in its own store. */
  const sentTo = async (p: Pick<Restored, 'w' | 'key'>, to: string): Promise<number> => (await p.w.stores.get(p.key.pubkey)!.events()).filter((r) => r.kind === 1059 && addressedTo(JSON.parse(r.wire) as VerifiedEvent, to)).length;
  const unseen = async (p: Pick<Restored, 'w' | 'id' | 'session'>): Promise<string[]> => unseenKids(p.session.snapshot(), f.mum.pubkey, readSeenKids(await p.w.db.setting(restoreSeenKey(p.id))), new Set()).map((d) => d.device).sort();

  /** The same phone signed in again instead, its PIN forgotten: what it asked about those children, and the new profile. */
  async function anew(old: Lost['old']) {
    await old.open(); const { run, phone } = await signingInAgain(f, old), asked: Extract<RekeyResult, { reason: 'unseen' }>[] = []; let r = await run();
    for (let n = 0; n < 12 && !r.ok; n++) {
      let next: Partial<RekeyOptions>;
      if (r.reason === 'unseen') { asked.push(r); expect(await run()).toEqual(r); next = { acceptUnseen: r.children }; } else if (r.reason === 'child-device') next = { childAnswer: { device: r.device, remove: false } }; else if (r.reason === 'stay-removed') next = { acceptStay: { devices: [...r.stay, ...(r.added ?? []), ...(r.kids?.named ?? [])].map((d) => d.device), hidden: r.hidden, lost: r.lost ?? 0 } }; else break;
      r = await run(next);
    }
    if (!r.ok) throw new Error(JSON.stringify(r)); const p = phone(r.profile.id); await p.open(); return { p, asked };
  }

  it.each([['restore', false], ['new sign-in after a forgotten PIN', true]] as const)('the person is told so once before the %s goes on; what shows later is asked about, and gets nothing from here until it is answered', async (_name, forgotten) => {
    const { lost, file } = await withoutKey(`unseen ${forgotten}`), theirs = [device('samPhone'), device('tabletSam'), spare.pubkey].sort(); let p: Awaited<ReturnType<typeof anew>>['p'];
    if (forgotten) { const made = await anew(lost.old); p = made.p; expect(made.asked).toEqual([{ ok: false, reason: 'unseen', step: 'recovering', children: [f.sam.pubkey], names: ['Sam'] }]); } else {
      const asked: RestoreWait[] = [], restored = await restoredPhone(f, 'mum', file); p = restored; expect(await finish(restored, [], undefined, asked)).toBeNull(); expect(asked.filter((w) => w.kind === 'unseen')).toEqual([{ kind: 'unseen', children: [f.sam.pubkey], names: ['Sam'], others: false }]);
    }
    expect(await unseen(p)).toEqual([]);
    // The other parent's phone comes back, and once the new one knows it, a message from it with the vault's root arrives.
    const { dadPhone } = f.sc.fx.devices, { sam } = f.sc.fx.vaults; await lost.other!.open(); await until(() => takes(p as never, dadPhone.pubkey) === 'live');
    f.relay.publish(buildRootLock({ device: dadPhone, recipient: f.mum.pubkey, vaultId: sam.vaultId, root: sam.root, rng: insecureSeededRng('comes'), clock: f.w.clock })); p.session.openMessages(); await until(() => takes(p as never, spare.pubkey) === 'live'); await f.pass(20); expect(theirs.map((d) => takes(p as never, d))).toEqual(['live', 'live', 'live']);
    expect(await unseen(p)).toEqual(theirs); expect(await Promise.all(theirs.map((d) => sentTo(p, d))), 'nothing before the answer').toEqual([0, 0, 0]);
    // The same after the app was closed.
    await p.close(); await p.open(); await f.pass(20); expect(await unseen(p)).toEqual(theirs); expect(await Promise.all(theirs.map((d) => sentTo(p, d)))).toEqual([0, 0, 0]);

    await keepUnseenKid(p.session, { db: p.w.db }, device('samPhone')); await until(() => false, 20); expect(await unseen(p)).toEqual(theirs.filter((d) => d !== device('samPhone')));
    expect(await sentTo(p, device('samPhone')), 'the child still uses it').toBeGreaterThan(0); expect(await sentTo(p, spare.pubkey)).toBe(0);
    const no: string[] = []; p.session.addHostPending('goes', (h, s) => removeChildDevice(h, { clock: f.w.clock, rng: f.w.rng, db: p.w.db, onError: (e: unknown) => void no.push(String(e)), confirm: async () => true } as never, { device: spare.pubkey }, s));
    await until(() => takes(p as never, spare.pubkey) === 'removed'); expect(takes(p as never, spare.pubkey)).toBe('removed'); expect(await unseen(p)).toEqual([device('tabletSam')]);
    await until(() => takes(lost.other!, spare.pubkey) === 'removed' && shows(lost.other!, 3)); expect(takes(lost.other!, spare.pubkey)).toBe('removed'); expect([await sentTo(p, spare.pubkey), no, f.errors]).toEqual([0, [], []]);
  });

  it('nobody is told or asked anything where the child\'s vault can be read', async () => {
    const lost = await lostPhone('seen', { named: false }), p = await restoredPhone(f, 'mum', lost.file), asked: RestoreWait[] = []; expect(await finish(p, [], undefined, asked)).toBeNull(); await f.pass(10);
    expect(asked.map((w) => w.kind)).not.toContain('unseen'); expect(await unseen(p)).toEqual([]); expect(await sentTo(p, device('samPhone')), 'it gets keys as ever').toBeGreaterThan(0);
  });
});
