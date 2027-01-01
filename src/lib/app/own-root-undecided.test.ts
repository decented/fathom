import { afterEach, describe, expect, it } from 'vitest';
import { closeFamily, comesRight, f, finish, lostPhone, until, vaultOf } from '../../../test/fixtures/lost-phone';
import { type Phone, takes } from '../../../test/fixtures/family-on-relay';
import { type AnyPhone, restoredPhone, signingInAgain } from '../../../test/fixtures/restored-family';
import { deviceItemId, epochId, readFactTags, sealFact, tierKey, type VerifiedEvent } from '../core';
import { rootUndecided } from '../core/keys/root-notes';
import { insecureSeededRng } from '../core/ports';
import { successorConfig } from './device-removal';
import type { RekeyResult } from './rekey';

// Where it can't be told yet which root of the person's own vault is the current one (spec 04 §6 "While it can't be told"), a restore and a new sign-in go on and finish, and the vault gets its next root.

afterEach(closeFamily);
type Who = 'mum' | 'dad';
/** The phone that is replaced leaves the person's own vault in that state. */
const undecided = (who: Who) => async (old: Phone): Promise<void> => {
  const me = old.key.pubkey, owner = f[who].pubkey, v = f.sc.fx.vaults[who], tierId = (v.tiers as Record<string, string>)['private']!, epoch = epochId(1, v.root), fathom = old.session.fathom();
  const note = successorConfig(old.session.snapshot()!, vaultOf(old, owner), 'c7'.repeat(32), 2, '2026-01-01T00:00:00.000Z').req.content;
  expect((await fathom.save({ vaultOwner: owner, tierName: 'family', content: { type: 'device', item: deviceItemId(me), op: 'edit', set: { removal: { by: 'device', cut: `999999:${'ab'.repeat(32)}` } } } })).ok).toBe(true);
  expect((await fathom.requestBatch())?.state).toBe('signed'); await f.pass(3);
  const its = [...f.relay.events, ...(await old.store.events()).map((row) => JSON.parse(row.wire) as VerifiedEvent)].filter((e) => e.kind === 4460 && e.pubkey === me), counter = Math.max(...its.map((e) => readFactTags(e)!.counter)) + 1;
  f.relay.publish(sealFact({ key: old.key, tierId, epochId: epoch, tierKey: tierKey(v.root, epoch, tierId), content: { v: 1, ...note, l: '100000' } as never, counter, createdAt: f.w.clock.nowSeconds(), rng: insecureSeededRng('undecided') })); await f.pass(2);
};
const lose = (who: Who, how: string) => lostPhone(`undecided ${how} ${who}`, { named: false, ...(who === 'dad' ? { who: 'dad' as const } : {}), last: undecided(who) });

describe('the current root of the person\'s own vault can\'t be told yet', { timeout: 300_000 }, () => {
  it.each(['mum', 'dad'] as const)('%s restores: it finishes and comes right', async (who) => {
    const lost = await lose(who, 'restore');
    if (who === 'dad') lost.other!.session.wantListDevices({ clock: f.w.clock, onError: (e: unknown) => void f.errors.push(String(e)), confirm: async () => true } as never);
    const p = await restoredPhone(f, who, lost.file);
    expect(await finish(p, [])).toBeNull();
    await comesRight(lost, p, []);
    expect(rootUndecided(p.session.snapshot()!, vaultOf(p, lost.me))).toBe(false);
  });

  it.each(['mum', 'dad'] as const)('%s signs in again after a forgotten PIN: it finishes and comes right', async (who) => {
    const lost = await lose(who, 'sign-in'); await lost.old.open();
    if (who === 'dad') lost.other!.session.wantListDevices({ clock: f.w.clock, onError: (e: unknown) => void f.errors.push(String(e)), confirm: async () => true } as never);
    const run = await signingInAgain(f, lost.old); let r: RekeyResult = await run.run();
    for (let n = 0; n < 8 && !r.ok; n++) {
      r = r.reason === 'child-device' ? await run.run({ childAnswer: { device: r.device, remove: false } })
        : r.reason === 'stay-removed' ? await run.run({ acceptStay: { devices: [...r.stay, ...(r.added ?? []), ...(r.kids?.named ?? [])].map((d) => d.device), hidden: r.hidden } }) : await run.run();
    }
    expect(r).toMatchObject({ ok: true }); if (!r.ok) return;
    const p = run.phone(r.profile.id); await p.open(); await until(() => takes(p as unknown as Phone, lost.old.key.pubkey) === 'removed');
    await comesRight(lost, p as AnyPhone, []);
    expect(rootUndecided(p.session.snapshot()!, vaultOf(p as AnyPhone, lost.me))).toBe(false);
  });
});
