import { setTimeout } from 'node:timers/promises';
import { afterEach, expect, it } from 'vitest';
import { type Family, familyOnRelay, type Phone, removeDevice, save, shows } from '../../../test/fixtures/family-on-relay';
import { type AnyPhone, backupOf, canOpen, restoredPhone } from '../../../test/fixtures/restored-family';
import { readDeviceRemoval, type RerootStep, successorConfig, waitsUnnamed } from './device-removal';
import { createDeviceSetupSource } from '../ui/setup/device-setup-source.svelte';
import { readRootsIndex, rootFingerprint, rootKeyName, storeRoot } from '../core';
import { toHex } from '../core/bytes';
import { currentRootOf } from './tier-rotation';
import type { SessionHost } from './runtime-ports';
import { rootsOwed } from './roots-after-restore';

// The new roots after a restore are used only once the family's servers have taken their locks (spec 04 §6), whole app. A server that takes nothing from a connection that doesn't sign in takes no lock to an
// identity (05 §5), so there the family goes on as it was.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
/** Settings, "Add a device" by camera, up to the code. */
const code = async (f: Family, p: AnyPhone): Promise<string> => { const c = createDeviceSetupSource(p.session.fathom(), f.w.clock as never); try { const r = await c.start(); return r.kind === 'issued' ? 'a code' : (r as { reason: string }).reason; } finally { await c.close(); } };
const numbers = (f: Family, p: AnyPhone): number[] => (['mum', 'sam', 'ada'] as const).map((who) => p.session.snapshot()!.records.at(-1)!.vaults.find((v) => v.vaultId === f.sc.fx.vaults[who].vaultId)!.rootN);

it('where no server takes a message to an identity, a restored phone goes on under the roots there were and both parents read each other; once one does, the new ones come by themselves', { timeout: 900_000 }, async () => {
  const f = await familyOnRelay('locks not taken', { oneOfDads: true, configured: true }); open.push(f);
  const dad = await f.phone('dad'), old = await f.phone('mum'), sam = await f.phone('sam'); await f.pass(15); await save(old, f.mum.pubkey, 1); await f.pass(5);
  const file = await backupOf(f, old); await old.close(); f.relay.door.takesUnsigned = false;
  const mum = await restoredPhone(f, 'mum', file); expect(await mum.finish()).not.toBeNull();
  for (let k = 0; k < 40; k++) { await f.pass(1); await setTimeout(20); }
  const phones = [dad, mum as unknown as Phone, sam]; await save(mum as unknown as Phone, f.mum.pubkey, 2); await save(dad, f.dad.pubkey, 3); await save(sam, f.sam.pubkey, 4, 'own');
  await f.until(() => phones.every((p) => [2, 3, 4].every((n) => shows(p, n))), 60);
  expect(phones.map((p) => [1, 2, 3, 4].map((n) => shows(p, n)))).toEqual(phones.map(() => [true, true, true, true])); expect(numbers(f, mum)).toEqual([1, 1, 1]);
  expect(rootsOwed(mum.session.snapshot()!, f.mum.pubkey, mum.key.pubkey)).not.toBeNull();
  expect(await code(f, mum)).toBe('a code');
  f.relay.door.takesUnsigned = true;
  for (let k = 0; k < 90 && (rootsOwed(mum.session.snapshot()!, f.mum.pubkey, mum.key.pubkey) !== null || await mum.session.withHost((h) => readDeviceRemoval(h.keyStore)) !== null); k++) { await f.pass(1); await setTimeout(20); }
  expect(await code(f, mum)).toBe('a code'); await f.pass(10); expect(phones.map((p) => numbers(f, p))).toEqual(phones.map(() => [2, 2, 2]));
  const later = await save(mum as unknown as Phone, f.mum.pubkey, 5); await f.until(() => phones.every((p) => shows(p, 5)), 40);
  expect(phones.map((p) => shows(p, 5))).toEqual([true, true, true]); expect(await canOpen(f, old, later)).toBe(false);
});

/** As right before the configuration that names it is saved. */
const storedAsNamed = async (h: SessionHost, v: RerootStep): Promise<void> => storeRoot(h.keyStore, v.vaultId, toHex((await h.keyStore.get(rootKeyName(v.vaultId, v.fp!)))!));
/** Mum's restored phone with the locks of all three new roots stored, on a relay that takes none of them; with `twoOfDads` it takes his, and he presses to have what waits there opened. */
async function waiting(seed: string, twoOfDads = false) {
  const f = await familyOnRelay(seed, { configured: true, ...(twoOfDads ? {} : { oneOfDads: true }) }); open.push(f); const laptop = twoOfDads ? await f.phone('dadLaptop') : null;
  const dad = await f.phone('dad'), old = await f.phone('mum'); await f.pass(15); const file = await backupOf(f, old); await old.close(); f.relay.door.takesUnsigned = twoOfDads ? (to) => to !== f.mum.pubkey : false;
  const mum = await restoredPhone(f, 'mum', file), under = () => mum.session.withHost((h) => readDeviceRemoval(h.keyStore)); expect(await mum.finish()).not.toBeNull();
  const step = { locked: true, configured: false };
  await until(f, async () => { if (twoOfDads) dad.session.openMessages(); return (await under())?.vaults.every((v) => v.locked && !v.configured) === true; }); const first = (await under())!; expect(first).toMatchObject({ sentFirst: true, vaults: [step, step, step] });
  /** Of each of these roots: whether this phone has its key, and whether it is among the vault's roots here. */
  const held = (steps: typeof first.vaults) => mum.session.withHost(async (h) => { const out: string[] = []; for (const v of steps) { const key = (await h.keyStore.get(rootKeyName(v.vaultId, v.fp!))) !== null, listed = (await readRootsIndex(h.keyStore, v.vaultId)).includes(v.fp!); out.push(`${key ? 'key' : 'none'}, ${listed ? 'listed' : 'apart'}`); } return out; });
  /** Until each of these was made again. */
  const madeAgain = () => until(f, async () => (await under())!.vaults.every((v, i) => v.fp !== first.vaults[i]!.fp && v.locked));
  return { f, dad, laptop, old, mum, under, first, held, madeAgain };
}
async function until(f: Family, ready: () => Promise<boolean>, most = 90): Promise<void> { for (let k = 0; k < most && !await ready(); k++) { await f.pass(1); await setTimeout(20); } expect(await ready()).toBe(true); }
const APART = ['key, apart', 'key, apart', 'key, apart'], GONE = ['none, apart', 'none, apart', 'none, apart'];

it('while the locks wait, a removal the person starts goes first and is finished', { timeout: 900_000 }, async () => {
  const { f, old, mum, under, first, held } = await waiting('locks wait'); expect(await held(first.vaults)).toEqual(APART); expect(await code(f, mum)).toBe('a code');
  expect((await removeDevice(f, mum as unknown as Phone, old.key.pubkey)).minutes).not.toBeNull(); expect(numbers(f, mum)).toEqual([2, 2, 2]); expect(await under()).toBeNull(); expect(await held(first.vaults)).toEqual(GONE);
});

it('a root whose locks were made before a device of the other parent was removed is never named: it is made again, also where a stop had left it among the vault\'s roots', { timeout: 900_000 }, async () => {
  const { f, dad, laptop, mum, under, first, held, madeAgain } = await waiting('his laptop goes', true); await mum.session.withHost((h) => storedAsNamed(h, first.vaults[1]!)); expect((await held(first.vaults))[1]).toBe('key, listed'); expect(await code(f, mum)).toBe('state-not-ready');
  const removed = removeDevice(f, dad, f.dadLaptop.pubkey, 200); await madeAgain(); expect(await held(first.vaults)).toEqual(GONE); expect(await held((await under())!.vaults)).toEqual(APART); expect(await code(f, mum)).toBe('a code');
  f.relay.door.takesUnsigned = true; expect((await removed).minutes).not.toBeNull();
  await until(f, async () => rootsOwed(mum.session.snapshot()!, f.mum.pubkey, mum.key.pubkey) === null && await under() === null); await f.pass(10);
  expect(numbers(f, mum)).toEqual(numbers(f, dad)); expect(numbers(f, mum)[0]).toBe(2); expect(numbers(f, mum)[1]).toBeGreaterThan(2);
  for (const p of [mum, dad]) for (const x of p.session.snapshot()!.ledger.facts.values()) for (const v of first.vaults) expect(JSON.stringify(x.content)).not.toContain(v.fp);
  const his = await save(dad, f.dad.pubkey, 6), hers = await save(mum as unknown as Phone, f.mum.pubkey, 7); await f.until(() => [dad, mum as unknown as Phone].every((p) => shows(p, 6) && shows(p, 7)), 40);
  expect([dad, mum as unknown as Phone].map((p) => [shows(p, 6), shows(p, 7)])).toEqual([[true, true], [true, true]]); expect([await canOpen(f, laptop!, his), await canOpen(f, laptop!, hers)]).toEqual([false, false]);
});

it('a vault nothing can be written in, as nobody has its root, gets the next one without the wait', { timeout: 900_000 }, async () => {
  const f = await familyOnRelay('nobody has his', { oneOfDads: true, configured: true }), nobodys = rootFingerprint('e7'.repeat(32)); open.push(f);
  const mum = await f.phone('mum'), old = await f.phone('dad'); mum.session.wantListDevices({ clock: f.w.clock, confirm: async () => true } as never); await f.pass(15);
  const snap = old.session.snapshot()!, own = snap.records.at(-1)!.vaults.find((v) => v.pubkey === f.dad.pubkey)!; expect((await old.session.fathom().saveMany([successorConfig(snap, own, nobodys, 2, '2026-01-01T00:00:00.000Z').req])).ok).toBe(true); await f.pass(5);
  const file = await backupOf(f, old); await old.close(); const dad = await restoredPhone(f, 'dad', file); expect(await dad.finish()).not.toBeNull();
  // Mum's phone hears of the new device in a message to her identity; from then on none is taken any more.
  await until(f, async () => mum.session.snapshot()!.records.at(-1)!.devices[f.dad.pubkey]!.includes(dad.key.pubkey)); f.relay.door.takesUnsigned = false; expect(dad.session.fathom().writesUnderRoot(own.vaultId)).toBe(false);
  await until(f, async () => dad.session.fathom().writesUnderRoot(own.vaultId)); await save(dad as unknown as Phone, f.dad.pubkey, 8); expect(shows(dad as unknown as Phone, 8)).toBe(true);
  expect(currentRootOf(dad.session.snapshot()!, own)).not.toBe(nobodys);
  // The children's wait, and stay the same ones; none of them stands in the way of a removal.
  const under = () => dad.session.withHost((h) => readDeviceRemoval(h.keyStore)), others = async () => (await under())!.vaults.filter((v) => v.vaultId !== own.vaultId).map((v) => [v.fp, v.configured]);
  await until(f, async () => (await others()).every(([made]) => made !== null)); const waits = await others(); expect(waits.map(([, named]) => named)).toEqual([false, false]);
  await mum.close(); for (let k = 0; k < 12; k++) { await f.pass(1); await setTimeout(20); } expect(await others()).toEqual(waits); expect(waitsUnnamed(await under(), dad.session.snapshot())).toBe(true);
  f.relay.door.takesUnsigned = true; await until(f, async () => { const p = await under(); return p === null || p.vaults.every((v) => v.configured); });
  const last = dad.session.snapshot()!; expect((['sam', 'ada'] as const).map((who) => currentRootOf(last, last.records.at(-1)!.vaults.find((v) => v.vaultId === f.sc.fx.vaults[who].vaultId)!))).toEqual(waits.map(([made]) => made));
});

it('restored once more from the phone that made them, no root that was never named keeps a set-up code from being shown, and its key stays', { timeout: 900_000 }, async () => {
  const { f, mum: first, first: made } = await waiting('restored again'); await save(first as unknown as Phone, f.mum.pubkey, 9); await f.pass(3); const file = await backupOf(f, first); await first.close();
  const mum = await restoredPhone(f, 'mum', file, 'restored again'); expect(await mum.finish()).not.toBeNull();
  await until(f, async () => await code(f, mum) === 'a code'); expect(shows(mum as unknown as Phone, 9)).toBe(true);
  const root = made.vaults[0]!; expect(await mum.session.withHost(async (h) => [(await h.keyStore.get(rootKeyName(root.vaultId, root.fp!))) !== null, (await readRootsIndex(h.keyStore, root.vaultId)).includes(root.fp!)])).toEqual([true, false]);
});
