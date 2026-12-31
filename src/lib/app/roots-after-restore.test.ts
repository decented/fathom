import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { addressedTo, type Family, familyOnRelay, type Phone, removeDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { type AnyPhone, backupOf, canOpen, restoredPhone, signedInAgain, todo } from '../../../test/fixtures/restored-family';
import { beginRemoveDevice, DEVICE_REMOVAL_FLOW, readDeviceRemoval, removableDevices, runRemoveDevice } from './device-removal';
import { readFactHeader } from '../core/crypto/fact-cipher';
import { DEVICE_REMOVAL_NAME } from './key-names';
import { rootsOwed } from './roots-after-restore';
import { currentRootOf } from './tier-rotation';
import { stillUnheard } from './unread-guardians';

// After a restore or a new sign-in the person's new device gives their vault and the children's new roots by itself (spec 04 §6), whole app: what the family writes from then on doesn't open with
// anything the lost device has.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });

type Vault = 'dad' | 'mum' | 'sam' | 'ada';
/** Each vault's root as a phone sees it: its number, and the start of its name. */
const roots = (f: Family, p: AnyPhone): Record<Vault, string> => {
  const snap = p.session.snapshot()!, record = snap.records.at(-1)!;
  return Object.fromEntries((['dad', 'mum', 'sam', 'ada'] as const).map((who) => { const v = record.vaults.find((x) => x.vaultId === f.sc.fx.vaults[who].vaultId)!; return [who, `${v.rootN} ${currentRootOf(snap, v).slice(0, 8)}`]; })) as Record<Vault, string>;
};
const numbers = (r: Record<Vault, string>): Record<Vault, number> => Object.fromEntries(Object.entries(r).map(([k, x]) => [k, Number(x.split(' ')[0])])) as Record<Vault, number>;
const owed = (p: AnyPhone) => rootsOwed(p.session.snapshot()!, p.session.profile.person, p.key.pubkey);
/** Runs until the phone finds nothing owed and no removal under way; the minutes that took, or null. */
async function done(f: Family, p: AnyPhone, most = 90): Promise<number | null> {
  for (let minutes = 0; minutes < most; minutes++) {
    if (owed(p) === null && await p.session.withHost((h) => readDeviceRemoval(h.keyStore)) === null) return minutes;
    await f.pass(1); await setTimeout(20); // what the app loads on first use takes real time
  }
  return null;
}
let n = 100;
/** Every phone writes, in its own vault and a parent in Sam's too; once it is all over the relay, which of it each of the lost devices can open, and which phone doesn't show it. */
async function everybodyWrites(f: Family, phones: Record<string, AnyPhone>, lost: AnyPhone[]): Promise<{ lost: string[]; missing: string[] }> {
  const wrote: { what: string; n: number; id: string }[] = [];
  for (const [name, p] of Object.entries(phones)) {
    const mine = ++n; wrote.push({ what: `${name}'s entry`, n: mine, id: await save(p as Phone, p.session.profile.person, mine, p.session.profile.role === 'child' ? 'own' : 'family') });
    if (p.session.profile.role !== 'child') { const his = ++n; wrote.push({ what: `${name}'s to-do for Sam`, n: his, id: await todo(p, f.sam.pubkey, his) }); }
  }
  await f.until(() => wrote.every((w) => Object.values(phones).every((p) => shows(p as Phone, w.n))), 40);
  const out = { lost: [] as string[], missing: [] as string[] };
  for (const w of wrote) {
    for (const [i, p] of lost.entries()) if (await canOpen(f, p, w.id)) out.lost.push(`${w.what}, by lost phone ${i + 1}`);
    for (const [name, p] of Object.entries(phones)) if (!shows(p as Phone, w.n)) out.missing.push(`${w.what}, on ${name}'s`);
  }
  return out;
}
const NOBODY = { lost: [], missing: [] };

/** A family that has written, the phone of `who` backed up and then lost. Mum's phone answers the question about a new device with `yes`. */
async function family(seed: string, who: 'dad' | 'mum' = 'dad', configured = true) {
  const f = await familyOnRelay(seed, { oneOfDads: true, configured }); open.push(f);
  const dad = await f.phone('dad'), mum = await f.phone('mum'), sam = await f.phone('sam'), answer = { yes: true, asked: 0, say: () => {} };
  mum.session.wantListDevices({ clock: f.w.clock, confirm: () => { answer.asked++; return answer.yes ? Promise.resolve(true) : new Promise<boolean>((said) => { answer.say = () => said(true); }); } } as never);
  await f.pass(15); await save(dad, f.dad.pubkey, 1); await save(mum, f.mum.pubkey, 2); await save(sam, f.sam.pubkey, 3, 'own'); await f.pass(5);
  const old = who === 'dad' ? dad : mum, file = await backupOf(f, old);
  return { f, dad, mum, sam, old, file, answer };
}
const oldWriting = (p: AnyPhone): boolean[] => [1, 2, 3].map((k) => shows(p as Phone, k));

describe('a parent who doesn\'t manage the family restores', { timeout: 900_000 }, () => {
  it('every vault the lost phone had the root of gets one new root, and that phone opens nothing written since', async () => {
    const { f, dad: old, mum, sam, file } = await family('dad restores'); await old.close();
    const before = roots(f, mum), dad = await restoredPhone(f, 'dad', file); expect(await dad.finish()).not.toBeNull();
    const asked = dad.asked(4469);
    expect(await done(f, dad)).not.toBeNull(); await f.pass(10);
    const now = roots(f, dad);
    expect(numbers(now)).toEqual({ dad: 2, mum: 1, sam: 2, ada: 2 }); expect(now.dad).not.toBe(before.dad); expect([roots(f, mum), roots(f, sam)]).toEqual([now, now]);
    expect(await everybodyWrites(f, { dad, mum, sam }, [old])).toEqual(NOBODY);
    expect([dad, mum, sam].map(oldWriting)).toEqual([[true, true, true], [true, true, true], [true, true, true]]);
    // The person said that the phone is gone when they restored: nothing is asked again, and it isn't offered for removal any more.
    expect(dad.asked(4469)).toBe(asked); expect(removableDevices(dad.session.snapshot(), f.dad.pubkey, dad.key.pubkey)).toEqual([]);
    await f.pass(30); expect(roots(f, dad)).toEqual(now);
  });

  it('before the managing parent\'s yes nothing is changed, however long it takes, and the lost phone can still read what the row says; afterwards it can\'t', async () => {
    const w = await family('a yes after two days'), { f, dad: old, mum, sam, file, answer } = w; await old.close(); answer.yes = false;
    const before = roots(f, mum), dad = await restoredPhone(f, 'dad', file); expect(await dad.finish()).not.toBeNull();
    for (let i = 0; i < 8; i++) { await f.w.clock.advance(21_600_000); await f.pass(5); }
    expect(answer.asked).toBe(1); expect(roots(f, dad)).toEqual(before); expect(owed(dad)?.devices.map((d) => d.device)).toEqual([old.key.pubkey]);
    const mine = await save(dad as never, f.dad.pubkey, 50), forSam = await todo(dad, f.sam.pubkey, 51), his = await save(sam, f.sam.pubkey, 52, 'own'); await f.pass(5);
    expect([await canOpen(f, old, mine), await canOpen(f, old, forSam), await canOpen(f, old, his)]).toEqual([true, true, true]);
    answer.say(); expect(await done(f, dad)).not.toBeNull(); await f.pass(10);
    expect(numbers(roots(f, dad))).toEqual({ dad: 2, mum: 1, sam: 2, ada: 2 }); expect([roots(f, mum), roots(f, sam)]).toEqual([roots(f, dad), roots(f, dad)]);
    expect(await everybodyWrites(f, { dad, mum, sam }, [old])).toEqual(NOBODY);
    for (const p of [dad, mum, sam]) expect([...oldWriting(p), shows(p as Phone, 50), p === sam || shows(p as Phone, 51), shows(p as Phone, 52)]).toEqual(Array(6).fill(true));
  });

  it('closed after each step it has noted, it goes on where it was and makes no second root', async () => {
    const { f, dad: old, mum, sam, file } = await family('closed on the way'); await old.close();
    const dad = await restoredPhone(f, 'dad', file); expect(await dad.finish()).not.toBeNull();
    // Each state of the removal is stored once, and right after that the app is gone.
    const seen = new Set<string>(), put = dad.keys.put.bind(dad.keys); let gone = false, ends = false;
    dad.keys.put = async (name, value) => {
      await put(name, value); if (name !== DEVICE_REMOVAL_NAME) return;
      const { vaults } = JSON.parse(new TextDecoder().decode(value)) as { vaults: { fp: string | null; locked: boolean; configured: boolean; hello: boolean }[] }, at = JSON.stringify(vaults.map((v) => [v.fp !== null, v.locked, v.configured, v.hello]));
      if (!seen.has(at)) { seen.add(at); gone = true; throw new Error('the app is gone'); }
    };
    for (let minutes = 0; minutes < 400 && !ends; minutes++) {
      if (gone) { gone = false; await dad.close(); await dad.open(); }
      await f.pass(1); await setTimeout(20); ends = !gone && owed(dad) === null && await dad.session.withHost((h) => readDeviceRemoval(h.keyStore)) === null;
    }
    expect(ends).toBe(true); expect(seen.size).toBe(13); // begun, and four steps for each of three vaults
    await f.until(() => [dad, mum, sam].every((p) => numbers(roots(f, p)).sam === 2 && numbers(roots(f, p)).ada === 2 && numbers(roots(f, p)).dad === 2), 60);
    expect(numbers(roots(f, dad))).toEqual({ dad: 2, mum: 1, sam: 2, ada: 2 }); expect([roots(f, mum), roots(f, sam)]).toEqual([roots(f, dad), roots(f, dad)]);
    expect(await everybodyWrites(f, { dad, mum, sam }, [old])).toEqual(NOBODY); expect(f.errors).not.toContain('asked again');
  });

  it('from a backup older than the newest roots: the next ones follow those, and old writing stays readable', async () => {
    const f = await familyOnRelay('an old backup'); open.push(f);
    const old = await f.phone('dad'), mum = await f.phone('mum'), sam = await f.phone('sam'), file = await backupOf(f, old);
    mum.session.wantListDevices({ clock: f.w.clock, confirm: async () => true } as never);
    await f.pass(15); await save(old, f.dad.pubkey, 1); await save(mum, f.mum.pubkey, 2); await save(sam, f.sam.pubkey, 3, 'own');
    expect((await removeDevice(f, old, f.dadLaptop.pubkey)).minutes).not.toBeNull(); await f.pass(10); await save(old, f.dad.pubkey, 4); await save(sam, f.sam.pubkey, 5, 'own'); await todo(old, f.sam.pubkey, 6); await f.pass(5); await old.close();
    const dad = await restoredPhone(f, 'dad', file); expect(await dad.finish()).not.toBeNull(); expect(await done(f, dad)).not.toBeNull(); await f.pass(10);
    expect(numbers(roots(f, dad))).toEqual({ dad: 3, mum: 1, sam: 3, ada: 3 }); expect([roots(f, mum), roots(f, sam)]).toEqual([roots(f, dad), roots(f, dad)]);
    expect(await everybodyWrites(f, { dad, mum, sam }, [old])).toEqual(NOBODY);
    for (const p of [dad, mum, sam]) expect([...oldWriting(p), ...[4, 5, 6].map((k) => shows(p as Phone, k))]).toEqual(Array(6).fill(true));
  });

  it('a week later on the next phone: the next roots, which neither phone from before has', async () => {
    const { f, dad: old, mum, sam, file } = await family('two restores'); await old.close();
    const first = await restoredPhone(f, 'dad', file); expect(await first.finish()).not.toBeNull(); expect(await done(f, first)).not.toBeNull(); await f.pass(10);
    await save(first as never, f.dad.pubkey, 4); await f.pass(5); const again = await backupOf(f, first); await first.close();
    for (let i = 0; i < 28; i++) { await f.w.clock.advance(21_600_000); await f.pass(1); }
    const dad = await restoredPhone(f, 'dad', again, 'restored again'); expect(await dad.finish()).not.toBeNull(); expect(await done(f, dad)).not.toBeNull(); await f.pass(10);
    expect(numbers(roots(f, dad))).toEqual({ dad: 3, mum: 1, sam: 3, ada: 3 });
    expect(await everybodyWrites(f, { dad, mum, sam }, [old, first])).toEqual(NOBODY); expect([...oldWriting(dad), shows(dad as never, 4)]).toEqual([true, true, true, true]);
  });
});

describe('the managing parent restores', { timeout: 900_000 }, () => {
  it('the new roots come at once, for every device that went with it, and the other parent\'s phone learns of the new device and of them', async () => {
    const { f, dad, mum: old, sam, file } = await family('mum restores', 'mum'); await old.close();
    const mum = await restoredPhone(f, 'mum', file); expect(await mum.finish()).not.toBeNull(); expect(mum.gone.sort()).toEqual([f.laptop.pubkey, f.tablet.pubkey].sort());
    expect(await done(f, mum)).not.toBeNull(); await f.pass(10);
    expect(numbers(roots(f, mum))).toEqual({ dad: 1, mum: 2, sam: 2, ada: 2 }); expect(roots(f, dad)).toEqual(roots(f, mum));
    // Sam's own phone was set up by the one that is replaced, but it is asked about and stays (02 §2).
    expect([dad, mum, sam].map((p) => takes(p as never, sam.key.pubkey))).toEqual(['live', 'live', 'live']); expect(roots(f, sam)).toEqual(roots(f, mum));
    expect([old.key.pubkey, f.laptop.pubkey, f.tablet.pubkey].map((d) => takes(mum as never, d))).toEqual(['removed', 'removed', 'removed']); expect(removableDevices(mum.session.snapshot(), f.mum.pubkey, mum.key.pubkey)).toEqual([]);
    expect(await everybodyWrites(f, { dad, mum, sam }, [old])).toEqual(NOBODY); expect([dad, mum, sam].map(oldWriting)).toEqual([[true, true, true], [true, true, true], [true, true, true]]);
  });
});

describe('the managing parent restores after the other parent made new roots', { timeout: 900_000 }, () => {
  it.each([['which her lost phone had taken', true], ['which only the relay has for her, with Sam\'s phone off until there are newer ones', false]] as const)('what he, she and Sam wrote under them still opens on every phone in use, the restored one included: roots %s', async (name, taken) => {
    const f = await familyOnRelay(`his roots, ${name}`, { configured: true, samBy: 'dad' }); open.push(f);
    const dad = await f.phone('dad'), old = await f.phone('mum'), sam = await f.phone('sam'), start = (r: Record<Vault, string>, who: Vault) => r[who].split(' ')[1]!;
    await f.pass(15); await save(dad, f.dad.pubkey, 1); await save(old, f.mum.pubkey, 2); await save(sam, f.sam.pubkey, 3, 'own'); await f.pass(5);
    const first = roots(f, dad), file = await backupOf(f, old); if (!taken) await old.close();
    expect((await removeDevice(f, dad, f.dadLaptop.pubkey)).minutes).not.toBeNull(); await f.pass(10);
    const his = roots(f, dad), wrote: [who: Vault, id: string][] = [['dad', await save(dad, f.dad.pubkey, 4)], ['sam', await todo(dad, f.sam.pubkey, 5)], ['sam', await save(sam, f.sam.pubkey, 6, 'own')]];
    if (taken) { wrote.push(['sam', await todo(old, f.sam.pubkey, 7)]); await save(old, f.mum.pubkey, 8); }
    await f.pass(5); if (taken) await old.close(); else await sam.close();
    // Each of it is under the roots he made, not under the first ones. Not what Sam writes while her phone is off: his phone goes by the root the record names, and only she signs the next one (04 §6).
    for (const who of ['dad', 'sam', 'ada'] as const) expect(start(his, who)).not.toBe(start(first, who));
    const under = wrote.map(([who, id]) => `${who} ${readFactHeader(f.relay.events.find((e) => e.id === id)!.content).epochId.split('-')[1]}`); if (!taken) under.splice(2, 1);
    expect(under).toEqual((taken ? wrote : wrote.slice(0, 2)).map(([who]) => `${who} ${start(his, who)}`));
    const mum = await restoredPhone(f, 'mum', file); expect(await mum.finish()).not.toBeNull(); expect(await done(f, mum)).not.toBeNull(); await f.pass(10); if (!taken) { await sam.open(); await f.pass(10); }
    const now = roots(f, mum); for (const who of ['sam', 'ada'] as const) expect([start(his, who), start(first, who)]).not.toContain(start(now, who));
    expect([roots(f, dad), roots(f, sam)]).toEqual([now, now]);
    const all = taken ? [1, 2, 3, 4, 5, 6, 7, 8] : [1, 2, 3, 4, 5, 6], lacks = () => Object.entries({ dad, mum, sam }).flatMap(([who, p]) => all.filter((k) => !shows(p as Phone, k)).map((k) => `${k} on ${who}'s`));
    expect(lacks()).toEqual([]); for (const [, id] of wrote) expect([await canOpen(f, dad, id), await canOpen(f, mum, id)]).toEqual([true, true]);
    expect(await everybodyWrites(f, { dad, mum, sam }, [old])).toEqual(NOBODY);
    // Read from what each phone keeps, too.
    for (const p of [dad, mum, sam]) { await p.close(); await p.open(); } await f.pass(5); expect(lacks()).toEqual([]);
  });
});

describe('the managing parent restores while the other parent\'s phone is off', { timeout: 900_000 }, () => {
  it.each([['', true], [', in a family whose vaults had no configuration yet', false]] as const)('the new roots wait until he opens Fathom, a week later; then his phone and hers read each other%s', async (_name, configured) => {
    const { f, dad, mum: old, sam, file } = await family(`dad away for a week ${configured}`, 'mum', configured); await dad.close(); await old.close();
    const mum = await restoredPhone(f, 'mum', file); expect(await mum.finish()).not.toBeNull(); await f.pass(30); const meanwhile = await save(mum as never, f.mum.pubkey, 60);
    for (let i = 0; i < 28; i++) { await f.w.clock.advance(21_600_000); await f.pass(1); }
    expect(numbers(roots(f, mum))).toEqual({ dad: 1, mum: 1, sam: 1, ada: 1 }); expect(stillUnheard(mum.session.snapshot()!, f.mum.pubkey).map((g) => g.name)).toEqual(['Dad']); expect(owed(mum)?.devices.map((d) => d.device)).toContain(old.key.pubkey);
    await dad.open(); expect(await done(f, mum)).not.toBeNull(); await f.pass(10);
    expect(numbers(roots(f, mum))).toEqual({ dad: 1, mum: 2, sam: 2, ada: 2 }); expect(roots(f, dad)).toEqual(roots(f, mum));
    expect([shows(dad, 60), await canOpen(f, old, meanwhile)]).toEqual([true, true]);
    // Sam's own phone is asked about in a restore and stays (02 §2).
    expect([dad, mum, sam].map((p) => takes(p as never, sam.key.pubkey))).toEqual(['live', 'live', 'live']); expect(roots(f, sam)).toEqual(roots(f, mum));
    expect(await everybodyWrites(f, { dad, mum, sam }, [old])).toEqual(NOBODY); expect([dad, mum, sam].map(oldWriting)).toEqual([[true, true, true], [true, true, true], [true, true, true]]);
  });
});

describe('a new sign-in after a forgotten PIN', { timeout: 900_000 }, () => {
  it('gives the vaults new roots as well, which the key before doesn\'t get', async () => {
    const { f, dad: old, mum, sam } = await family('signed in again'), dad = await signedInAgain(f, old);
    expect(await done(f, dad)).not.toBeNull(); await f.pass(10);
    expect(numbers(roots(f, dad))).toEqual({ dad: 2, mum: 1, sam: 2, ada: 2 }); expect(await everybodyWrites(f, { dad, mum, sam }, [old])).toEqual(NOBODY);
    expect([dad, mum, sam].map(oldWriting)).toEqual([[true, true, true], [true, true, true], [true, true, true]]);
  });
});

describe('a removal by hand with another device of the person in use', { timeout: 900_000 }, () => {
  /** Mum's phone removes her laptop; her tablet is in use too. */
  const three = async (seed: string) => { const f = await familyOnRelay(seed, { oneOfDads: true }); open.push(f); const mum = await f.phone('mum'), tablet = await f.phone('tablet'), sam = await f.phone('sam'), laptop = await f.phone('laptop'); await f.pass(15); await laptop.close(); return { f, mum, tablet, sam, laptop }; };
  it('one root for each vault: the other device leaves it to the one that removed', async () => {
    const { f, mum, tablet, laptop } = await three('one of two makes them'); expect((await removeDevice(f, mum, laptop.key.pubkey)).minutes).not.toBeNull(); await f.pass(90);
    expect(numbers(roots(f, tablet))).toEqual({ dad: 1, mum: 2, sam: 2, ada: 2 }); expect(roots(f, mum)).toEqual(roots(f, tablet)); expect([owed(mum), owed(tablet)]).toEqual([null, null]);
  });
  it('where that one is gone before it made them, the other does after an hour', async () => {
    const { f, mum, tablet, sam, laptop } = await three('left half-way'); expect((await mum.session.withHost((h) => beginRemoveDevice(h, laptop.key.pubkey))).ok).toBe(true);
    mum.session.addHostPending(DEVICE_REMOVAL_FLOW, (h, s) => runRemoveDevice(h, { clock: f.w.clock, rng: f.w.rng, confirm: async () => true, checkpoint: (at) => { if (at === 'remove-device:signed') throw new Error('stopped here'); } }, s)); mum.session.retry();
    expect(await f.until(() => takes(tablet, laptop.key.pubkey) === 'removed' && tablet.session.snapshot()!.ledger.identityCuts(laptop.key.pubkey, f.mum.pubkey).length > 0, 30)).toBe(true); await mum.close();
    await f.pass(40); expect(numbers(roots(f, tablet))).toEqual({ dad: 1, mum: 1, sam: 1, ada: 1 });
    expect(await done(f, tablet)).not.toBeNull(); await f.pass(10); expect(numbers(roots(f, tablet))).toEqual({ dad: 1, mum: 2, sam: 2, ada: 2 });
    expect(await everybodyWrites(f, { tablet, sam }, [laptop])).toEqual(NOBODY);
  });
});

describe('the phone that made the newest version of the family\'s record never sent it, and the managing parent has another key now', { timeout: 900_000 }, () => {
  const version = (p: AnyPhone): number => p.session.snapshot()!.records.at(-1)!.version;
  /** Once this phone has a version after `above`, what it writes still gets to the relay, as facts go first (05 §5), and so do its messages to herself, but none to anybody else: no copy of that version and no key,
   * until `away.for` is null again. */
  const noMessageAfter = (f: Family, p: AnyPhone, above: number): void => {
    let shut = false; f.relay.away.for = (e) => e.kind === 1059 && !addressedTo(e, f.mum.pubkey) && (shut ||= (p.session.snapshot()?.records.at(-1)?.version ?? 0) > above);
  };
  it('the phone she restored on was closed as soon as it had made the new roots, and she signed in again on it', async () => {
    const { f, dad, mum: old, sam, file } = await family('closed before it sent', 'mum'); await old.close();
    const was = version(dad), mum = await restoredPhone(f, 'mum', file); noMessageAfter(f, mum, was + 1);
    expect(await mum.finish()).not.toBeNull(); expect(await done(f, mum)).not.toBeNull(); await f.pass(10);
    const made = version(mum); expect([made, version(dad)]).toEqual([was + 2, was + 1]);
    const again = await signedInAgain(f, mum); f.relay.away.for = null; expect(again.key.pubkey).not.toBe(mum.key.pubkey);
    await f.until(() => takes(dad, again.key.pubkey) === 'live', 60); await setTimeout(20); expect({ newer: version(again) > made, his: version(dad), knows: takes(dad, again.key.pubkey) }).toEqual({ newer: true, his: version(again), knows: 'live' });
    expect(await done(f, again)).not.toBeNull(); await f.pass(10);
    // Sam's own phone is asked about in a restore and stays (02 §2).
    expect(takes(dad, sam.key.pubkey)).toBe('live'); expect(await everybodyWrites(f, { dad, mum: again, sam }, [old, mum])).toEqual(NOBODY); expect([dad, again].map(oldWriting)).toEqual([[true, true, true], [true, true, true]]);
  });
  it('her phone was lost as soon as it had removed a laptop, made the new roots and a backup, and she restores that', async () => {
    const { f, dad, mum: old, sam } = await family('lost before it sent', 'mum'), was = version(dad); noMessageAfter(f, old, was);
    expect((await removeDevice(f, old, f.laptop.pubkey)).minutes).not.toBeNull(); await f.pass(10);
    const made = version(old), file = await backupOf(f, old); expect([made > was, version(dad)]).toEqual([true, was]); await old.close(); f.relay.away.for = null;
    const mum = await restoredPhone(f, 'mum', file); expect(await mum.finish()).not.toBeNull();
    await f.until(() => takes(dad, mum.key.pubkey) === 'live', 60); await setTimeout(20); expect({ newer: version(mum) > made, his: version(dad), knows: takes(dad, mum.key.pubkey) }).toEqual({ newer: true, his: version(mum), knows: 'live' });
    expect(await done(f, mum)).not.toBeNull(); await f.pass(10);
    // Sam's own phone is asked about in a restore and stays (02 §2).
    expect(takes(dad, sam.key.pubkey)).toBe('live'); expect(await everybodyWrites(f, { dad, mum, sam }, [old])).toEqual(NOBODY); expect([dad, mum].map(oldWriting)).toEqual([[true, true, true], [true, true, true]]);
  });
});
