import { setTimeout } from 'node:timers/promises';
import { expect } from 'vitest';
import { goOnWithRestore, RECOVERY_ID } from '../../src/lib/app/backup';
import { successorConfig } from '../../src/lib/app/device-removal';
import { readRestoreWait, type RestoreWait } from '../../src/lib/app/restore-wait';
import { rootsOwed } from '../../src/lib/app/roots-after-restore';
import { currentRootOf } from '../../src/lib/app/tier-rotation';
import { deviceItemId, memoryKeyStore, newDeviceKey, rootFingerprint } from '../../src/lib/core';
import { insecureSeededRng } from '../../src/lib/core/ports';
import { addressedTo, type Family, familyOnRelay, type Phone, save, shows, takes } from './family-on-relay';
import { type AnyPhone, backupOf, canOpen, type Restored, todo } from './restored-family';

// A parent's only phone is lost, after it named a root that nobody has for a child's vault (spec 02 §2). Whole apps over one relay (family-on-relay.ts): Mum manages the family and has one phone, which set up
// Sam's phone and both tablets; Dad has one phone.

/** The family of the test under way. */
export let f: Family;
export const closeFamily = (): Promise<void> => f.close();
export const ROOT = 'e7'.repeat(32), NOBODYS = rootFingerprint(ROOT), ONE_FACT = 4460;
/** A device that Mum's phone set up for Sam and that the family never confirmed. It has nothing but its own key. */
export const spare = newDeviceKey(insecureSeededRng('never confirmed')), spareDevice: AnyPhone = { key: spare, keys: memoryKeyStore(), session: { snapshot: () => null } } as unknown as AnyPhone;
export const device = (name: 'samPhone' | 'tabletSam' | 'tabletAda'): string => f.sc.fx.devices[name].pubkey;
export const vaultOf = (p: AnyPhone, owner: string) => p.session.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === owner)!;
export const rootOf = (p: AnyPhone, owner: string): string => currentRootOf(p.session.snapshot()!, vaultOf(p, owner));
/** Minutes go by until `check` holds; what an app loads on first use takes real time, so each has a little of it. */
export async function until(check: () => boolean, most = 60): Promise<boolean> { for (let n = 0; n < most && !check(); n++) { await f.pass(1); await setTimeout(20); } return check(); }

export interface Setting { /** Whose phone is lost: Mum's, who manages the family, or Dad's. */ who?: 'dad'; /** Mum is the only parent. */ alone?: true; /** That phone names a root nobody has for its own person's vault too. */ mine?: true; /** The device the family never confirmed is there too. */ spare?: true; /** False: every root is here, for comparison. */ named?: false; /** Before the phone is closed for good. */ last?(old: Phone): Promise<unknown>; /** What the family did before all this. */ before?(): void }
/** The family writes; Mum's phone is backed up, goes on writing, names that root for Sam's vault, and is lost. */
export async function lostPhone(seed: string, o: Setting = {}) {
  f = await familyOnRelay(seed, { oneOfMums: true, oneOfDads: true, ...(o.alone ? { oneParent: true } : {}) }); o.before?.(); const who = o.who ?? 'mum', me = f[who].pubkey, kid = f.sam.pubkey;
  const old = await f.phone(who), other = o.alone ? null : await f.phone(who === 'mum' ? 'dad' : 'mum'), sam = await f.phone('sam'); await f.pass(5);
  const wrote = [await save(sam, kid, 1, 'own'), await save(old, me, 2)]; await f.pass(5); const file = await backupOf(f, old); wrote.push(await save(old, me, 3), await todo(old, kid, 4), await save(sam, kid, 5, 'own')); await f.pass(5);
  if (o.spare) expect(await old.session.fathom().save({ vaultOwner: kid, tierName: 'own', content: { type: 'device', item: deviceItemId(spare.pubkey), op: 'create', set: { device: spare.pubkey, label: 'Spare', platform: 'web' } } })).toMatchObject({ ok: true });
  for (const owner of [...(o.named !== false ? [kid] : []), ...(o.mine ? [me] : [])]) expect(await old.session.fathom().save(successorConfig(old.session.snapshot()!, vaultOf(old, owner), NOBODYS, 2, '2026-01-01T00:00:00.000Z').req)).toMatchObject({ ok: true });
  await f.pass(5); expect([old, other ?? old].map((p) => rootOf(p, kid) === NOBODYS)).toEqual(Array(2).fill(o.named !== false)); await o.last?.(old); await old.session.settled(); await old.close();
  return { who, me, old, other, sam, file, wrote, /** The number of the vault's next root. */ next: o.named === false ? 2 : 3 };
}
export type Lost = Awaited<ReturnType<typeof lostPhone>>;

/** Minutes go by until the restore is through (null), or stops with a reason that isn't a question. The children's devices in `gone` go, the others stay; of everything else the person says yes. `asked`: what it asked. */
export async function finish(p: Restored, gone: readonly string[], closed: () => boolean = () => false, asked: RestoreWait[] = []): Promise<string | null> {
  for (let minutes = 0, stopped = 0; minutes < 90 && await p.left() && !closed(); minutes++) {
    const stop = p.session.state().scheduler.waiting.find((x) => x.what === RECOVERY_ID)?.detail, wait = readRestoreWait(stop);
    if (wait) asked.push(wait);
    if (wait) await goOnWithRestore(p.session, { db: p.w.db }, wait.kind === 'child' && gone.includes(wait.device) ? { ...wait, remove: true } : wait);
    // The person tries again twice.
    else if (stop !== undefined && ++stopped > 6) return stop; else if (stop !== undefined && stopped % 3 === 0) p.session.retry();
    await f.pass(1); await setTimeout(20);
  }
  return await p.left() && !closed() ? 'not finished' : null;
}

/** What the family is left with: `gone` and the lost phone are out on every parent's phone, Sam's vault has its next root there, all that was written is kept, and both parents write in both vaults what no removed device opens. */
export async function comesRight(lost: Lost, p: AnyPhone, gone: readonly string[], more: readonly AnyPhone[] = []): Promise<void> {
  const kid = f.sam.pubkey, parents = [p, ...(lost.other ? [lost.other] : [])] as Phone[], out = [lost.old.key.pubkey, ...gone], before = [NOBODYS, rootFingerprint(f.sc.fx.vaults.sam.root)];
  await until(() => parents.every((x) => out.every((d) => takes(x, d) === 'removed'))); expect(parents.map((x) => out.map((d) => takes(x, d))), 'the lost phone and what goes with it').toEqual(parents.map(() => out.map(() => 'removed')));
  await until(() => rootsOwed(p.session.snapshot()!, lost.me, p.key.pubkey ?? p.key) === null && parents.every((x) => !before.includes(rootOf(x, kid)) && vaultOf(x, kid).rootFp === rootOf(p, kid)), 120);
  expect(parents.map((x) => [before.includes(rootOf(x, kid)), rootOf(x, kid) === rootOf(p, kid), vaultOf(x, kid).rootN]), 'Sam\'s vault has its next root').toEqual(parents.map(() => [false, true, lost.next])); await f.pass(10);
  await until(() => parents.every((x) => lost.wrote.every((id) => x.session.snapshot()!.ledger.status.get(id)?.kind === 'accepted')));
  expect(parents.map((x) => lost.wrote.map((id) => x.session.snapshot()!.ledger.status.get(id)?.kind)), 'all that was written').toEqual(parents.map(() => lost.wrote.map(() => 'accepted')));
  const since = [await save(p as Phone, lost.me, 20), await todo(p, kid, 21), ...(lost.other ? [await save(lost.other, f[lost.who === 'mum' ? 'dad' : 'mum'].pubkey, 22), await todo(lost.other, kid, 23)] : [])], numbers = lost.other ? [20, 21, 22, 23] : [20, 21];
  await until(() => parents.every((x) => numbers.every((n) => shows(x, n))) && since.every((id) => f.relay.events.some((e) => e.id === id))); expect(parents.map((x) => numbers.map((n) => shows(x, n))), 'each parent reads the other').toEqual(parents.map(() => numbers.map(() => true)));
  expect(await canOpen(f, lost.old, lost.wrote[2]!), 'the check itself').toBe(true);
  for (const x of [lost.old, spareDevice, ...(gone.includes(device('samPhone')) ? [lost.sam] : []), ...more]) expect(await Promise.all(since.map((id) => canOpen(f, x, id))), 'what a removed device opens of it').toEqual(since.map(() => false));
  expect(f.relay.events.filter((e) => addressedTo(e, spare.pubkey)), 'sent to the device nobody confirmed').toEqual([]); expect(f.errors).toEqual([]);
}
/** Sam's own phone goes on: what it writes reaches the parents, and it reads what they write. */
export async function samGoesOn(lost: Lost, p: AnyPhone): Promise<void> {
  const parents = [p, ...(lost.other ? [lost.other] : [])] as Phone[], { sam } = lost, id = await save(sam, f.sam.pubkey, 30, 'own'); await until(() => parents.every((x) => shows(x, 30)) && [20, 21].every((n) => shows(sam, n)));
  expect([parents.map((x) => shows(x, 30)), [20, 21].map((n) => shows(sam, n)), [sam, ...parents].map((x) => takes(x, device('samPhone')))]).toEqual([parents.map(() => true), [true, true], ['live', ...parents.map(() => 'live')]]);
  await until(() => rootOf(sam, f.sam.pubkey) === rootOf(p, f.sam.pubkey)); expect(await canOpen(f, lost.old, id), 'what Sam writes since').toBe(false);
}
