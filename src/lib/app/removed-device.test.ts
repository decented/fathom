import { afterEach, describe, expect, it } from 'vitest';
import { type DeviceKey } from '../core';
import { fakeSigner } from '../../../test/fake-signer/signer';
import { signDeterministic } from '../../../test/deterministic-sign';
import { beginRemoveDevice } from './device-removal';
import { afterRemoval } from './after-removal';
import type { SyncTransportStatus } from './sync-status';
import { epochBringersName } from '../core/keys/epoch-bringers';
import { epochSetName } from '../core/keys/epoch-set';
import { CATCH_UP_PROGRESS_NAME, readSealedJson, writeSealedJson } from './key-names';
import { addressedTo, epochsOnRelay, type Family, familyOnRelay, firstKey, keyMessage, openMessage, opensWith, recordIn, OTHER_KEY, type Phone, finishRemoval, removeDevice, removeKidDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';

// A removed device and the family's other phones, whole app (spec 02 §4, 04 §6): each phone that was shut or has missed keys comes to know of the removal by itself and sends the device nothing.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });

/** What a removed device that still writes sends `to`: its first key, and for each epoch that came up since a key nobody made, one by one and all together. */
function writesTo(f: Family, by: DeviceKey, to: Phone, binding: string, ahead = 0): void {
  const v = f.sc.fx.vaults.mum, tier = v.tiers.family!, fresh = epochsOnRelay(f, tier).slice(1);
  for (const set of [...fresh.map((e) => [e]), fresh]) f.relay.publish(keyMessage({ from: by, to: to.key.pubkey, binding, vaultId: v.vaultId, tier, keys: { ...firstKey(f, 'mum', 'family'), ...Object.fromEntries(set.map((e) => [e, OTHER_KEY])) }, at: f.w.clock.nowSeconds() + ahead }));
}
/** The epochs after the first whose keys `from` sent `to` since. */
const sentBy = (f: Family, from: Phone, to: DeviceKey, since: number): string[] => f.relay.events.slice(since).filter((e) => addressedTo(e, to.pubkey)).flatMap((e) => { const m = openMessage(e, to); return m?.sender === from.key.pubkey ? Object.values(m.tiers ?? {}).flatMap((x) => Object.keys(x)) : []; }).filter((epoch) => !epoch.startsWith('e1-'));
/** The record versions whose copies for `p` lie on the relay. */
const recordsTo = (f: Family, p: Phone): number[] => f.relay.events.filter((e) => addressedTo(e, p.key.pubkey)).flatMap((e) => recordIn(e, p.key) ?? []);
const versionOf = (p: Phone): number => p.session.snapshot()!.records.at(-1)!.version;
const bindingOf = (on: Phone, p: Phone): string => on.session.snapshot()!.ledger.devices.get(p.key.pubkey)!.bindingFactId;
/** Opens the shut phones and waits until each has read every removal. Returns how much was on the relay before: a phone reads the family's facts before it sends any key of its own (04 §5). */
async function openAll(f: Family, phones: readonly Phone[], gone: readonly DeviceKey[]): Promise<number> {
  const since = f.relay.events.length;
  for (const p of phones) await p.open();
  await f.until(() => phones.every((p) => gone.every((d) => takes(p, d.pubkey) === 'removed')));
  // Once it knows, a phone still has to move its own keys on, which takes it a moment.
  await f.pass(10);
  return since;
}

describe('a parent\'s removed phone', { timeout: 900_000 }, () => {
  /** Dad's phone is shut while Mum removes her laptop and then her tablet. */
  const missedTwo = async (seed: string) => {
    const f = await familyOnRelay(seed); open.push(f);
    const mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(20);
    const binding = bindingOf(mum, dad); await dad.close(); await f.pass(5);
    for (const d of [f.laptop, f.tablet]) {
      expect((await removeDevice(f, mum, d.pubkey)).minutes).not.toBeNull();
      expect(await f.until(() => recordsTo(f, dad).includes(versionOf(mum))), 'the record that names the new keys has been sent').toBe(true); await f.pass(10);
    }
    return { f, mum, dad, binding };
  };
  it('is removed on the other parent\'s phone too, which had missed two changes; that phone sends it nothing and takes nothing from it', async () => {
    const { f, mum, dad, binding } = await missedTwo('one'), since = await openAll(f, [dad], [f.tablet, f.laptop]);
    writesTo(f, f.tablet, dad, binding);
    await save(mum, f.mum.pubkey, 1); const his = await save(dad, f.dad.pubkey, 2); await f.until(() => shows(dad, 1) && shows(mum, 2)); await f.pass(10);
    expect({ tablet: takes(dad, f.tablet.pubkey), laptop: takes(dad, f.laptop.pubkey), mum: takes(dad, mum.key.pubkey), sent: sentBy(f, dad, f.tablet, since) }).toEqual({ tablet: 'removed', laptop: 'removed', mum: 'live', sent: [] });
    expect({ his: shows(dad, 1), hers: shows(mum, 2), tablet: opensWith(f, his, [f.tablet], ['mum', 'sam', 'ada']) }).toEqual({ his: true, hers: true, tablet: false });
  });
  it('gets none of the keys the other parent\'s phone had made ready for it before it was shut', async () => {
    const f = await familyOnRelay('ready'); open.push(f);
    const mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(20);
    // Dad's phone moves its keys on when the laptop goes, and has new ones for the tablet that don't get out.
    f.relay.away.for = (e) => addressedTo(e, f.tablet.pubkey); await removeDevice(f, mum, f.laptop.pubkey);
    expect(await f.until(() => takes(dad, f.laptop.pubkey) === 'removed')).toBe(true); await f.pass(20);
    const ready = f.relay.away.tried.filter((e) => openMessage(e, f.tablet)?.sender === dad.key.pubkey).length;
    await dad.close(); await removeDevice(f, mum, f.tablet.pubkey); await f.pass(10); f.relay.away.for = null;
    const since = await openAll(f, [dad], [f.tablet, f.laptop]); await save(mum, f.mum.pubkey, 1); const his = await save(dad, f.dad.pubkey, 2); await f.until(() => shows(dad, 1) && shows(mum, 2)); await f.pass(10);
    expect(ready).toBeGreaterThan(0); expect(sentBy(f, dad, f.tablet, since)).toEqual([]);
    expect({ his: shows(dad, 1), hers: shows(mum, 2), tablet: opensWith(f, his, [f.tablet], ['mum', 'sam', 'ada']) }).toEqual({ his: true, hers: true, tablet: false });
  });
  it('and so where the removed one is silent', async () => {
    const { f, mum, dad, binding } = await missedTwo('quiet'), since = await openAll(f, [dad], [f.tablet, f.laptop]);
    void binding;
    await save(mum, f.mum.pubkey, 1); const his = await save(dad, f.dad.pubkey, 2); await f.until(() => shows(dad, 1) && shows(mum, 2)); await f.pass(10);
    expect({ tablet: takes(dad, f.tablet.pubkey), laptop: takes(dad, f.laptop.pubkey), mum: takes(dad, mum.key.pubkey), sent: sentBy(f, dad, f.tablet, since) }).toEqual({ tablet: 'removed', laptop: 'removed', mum: 'live', sent: [] });
    expect({ his: shows(dad, 1), hers: shows(mum, 2), tablet: opensWith(f, his, [f.tablet], ['mum', 'sam', 'ada']) }).toEqual({ his: true, hers: true, tablet: false });
  });
  it('is removed there also when the phone reads its messages before the family\'s entries', async () => {
    const { f, dad, binding } = await missedTwo('two');
    writesTo(f, f.tablet, dad, binding); f.relay.slow('facts'); await dad.open(); await f.pass(5); f.relay.answer('facts');
    expect(await f.until(() => takes(dad, f.tablet.pubkey) === 'removed' && takes(dad, f.laptop.pubkey) === 'removed')).toBe(true);
  });
  // A key once taken in gives way to the rightful one once the device that brought it is removed (04 §5).
  it('and the phone then reads what the other parent writes', async () => {
    const { f, mum, dad, binding } = await missedTwo('three');
    writesTo(f, f.tablet, dad, binding); f.relay.slow('facts'); await dad.open(); await f.pass(5); f.relay.answer('facts');
    await f.until(() => takes(dad, f.tablet.pubkey) === 'removed'); await save(mum, f.mum.pubkey, 1);
    expect(await f.until(() => shows(dad, 1), 90)).toBe(true);
  });
});

describe('a parent\'s phone removed after it had sent a key while it was still the family\'s', { timeout: 900_000 }, () => {
  /** Dad's phone missed a change, takes in the key the tablet sends for it, catches up; then the tablet is removed, the relay loses what it had for Dad, and Dad's phone is opened again.
   * `ahead`: the tablet's messages are dated so many seconds in the future. `alone`: the rightful ones reach the relay only after Dad's phone has been on for a while. `last`: Dad's phone
   * is shut before the removal, no message for it reaches the relay from then on, and Mum had written before that. `noted`: up to that moment Dad's phone kept no note of who brought a key,
   * nor a message with a different one, as versions up to 0.4.0 don't. */
  const run = async (seed: string, o: { ahead?: number; alone?: boolean; last?: boolean; /** Dad's phone stays open throughout. */ stays?: true; noted?: 'from before the removal' | 'from after the removal' } = {}) => {
    const f = await familyOnRelay(seed); open.push(f);
    const mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(20);
    const binding = bindingOf(mum, dad); await dad.close(); await f.pass(5);
    await removeDevice(f, mum, f.laptop.pubkey); await f.pass(10);
    const rightful = o.alone ? f.relay.events.filter((e) => addressedTo(e, dad.key.pubkey)) : [];
    for (const e of rightful) f.relay.events.splice(f.relay.events.indexOf(e), 1);
    let transport: SyncTransportStatus | null = null; const watch = () => dad.session.subscribeSyncStatus((status) => { if (status.kind === 'ready') transport = status.transport; });
    writesTo(f, f.tablet, dad, binding, o.ahead); await dad.open(); watch(); await f.pass(40);
    for (const e of rightful) f.relay.publish(e);
    if (o.alone) await f.pass(20);
    const tier = f.sc.fx.vaults.mum.tiers.family!, forget = async () => { await dad.close(); await dad.keys.delete(epochBringersName(tier)); };
    const others = new TextDecoder().decode(await dad.keys.get(epochSetName(tier)) ?? new Uint8Array()).includes(OTHER_KEY);
    const waitsFor = (): Record<string, unknown> => ({ keys: transport?.keysHeld, open: dad.session.state().keysPending }), waited = waitsFor();
    if (o.noted === 'from before the removal') { await forget(); await dad.open(); await f.pass(5); }
    const before = takes(dad, f.tablet.pubkey), held = f.relay.events.filter((e) => addressedTo(e, dad.key.pubkey));
    if (o.last) { await save(mum, f.mum.pubkey, 3); await f.pass(5); await dad.close(); f.relay.away.for = (e) => addressedTo(e, dad.key.pubkey); }
    await removeDevice(f, mum, f.tablet.pubkey); if (!o.last && !o.stays) await dad.close();
    for (const e of held) f.relay.events.splice(f.relay.events.indexOf(e), 1);
    if (o.noted === 'from after the removal') await forget();
    if (!o.stays) { transport = null; await dad.open(); watch(); } await f.until(() => takes(dad, f.tablet.pubkey) === 'removed', 60); await f.pass(20);
    return { f, mum, dad, before, others, waited, waitsFor, since: f.relay.events.length };
  };
  it('the removal is read there and holds, and nothing more is sent to it', async () => {
    const { f, mum, dad, before, since } = await run('early one');
    const his = await save(dad, f.dad.pubkey, 2); await f.until(() => shows(mum, 2));
    expect({ before, now: takes(dad, f.tablet.pubkey), mum: takes(dad, mum.key.pubkey), sent: sentBy(f, dad, f.tablet, since), opens: opensWith(f, his, [f.tablet], ['mum', 'sam', 'ada']) }).toEqual({ before: 'live', now: 'removed', mum: 'live', sent: [], opens: false });
  });
  it('Sync names whose keys the phone waits for while they lie beside others, and doesn\'t say it is up to date; once they are in it says nothing of the kind', async () => {
    const { f, mum, waited, waitsFor } = await run('early five', { stays: true }); await f.until(() => waitsFor()['open'] === false);
    expect(waited).toEqual({ keys: [mum.key.pubkey], open: true }); expect(waitsFor()).toEqual({ keys: undefined, open: false });
  });
  // The rightful message was kept beside the tablet's key, over the reopening, and takes its place once the tablet is removed (04 §5).
  it.each([['as it is', {}], ['with the tablet\'s messages dated 20 hours ahead', { ahead: 72_000 }], ['with the tablet\'s messages alone on the relay at first', { alone: true }]] as const)('the phone reads what the other parent writes after that, and it what the phone writes: %s', async (how, o) => {
    const { f, mum, dad, before, since } = await run(`early two ${how}`, o); expect(before).toBe('live');
    await save(mum, f.mum.pubkey, 1); const his = await save(dad, f.dad.pubkey, 2);
    expect(await f.until(() => shows(dad, 1) && shows(mum, 2), 90)).toBe(true);
    expect({ sent: sentBy(f, dad, f.tablet, since), opens: opensWith(f, his, [f.tablet], ['mum', 'sam', 'ada']) }).toEqual({ sent: [], opens: false });
  });
  it.each(['from before the removal', 'from after the removal'] as const)('the phone reads on also when it took that key in under a version that didn\'t note who brought it, with notes only %s', async (noted) => {
    const { f, mum, dad, before, others, since } = await run(`early four ${noted}`, { alone: true, noted }); expect(before).toBe('live'); expect(others).toBe(true);
    await save(mum, f.mum.pubkey, 1); const his = await save(dad, f.dad.pubkey, 2);
    expect(await f.until(() => shows(dad, 1) && shows(mum, 2), 90)).toBe(true);
    expect({ sent: sentBy(f, dad, f.tablet, since), opens: opensWith(f, his, [f.tablet], ['mum', 'sam', 'ada']) }).toEqual({ sent: [], opens: false });
  });
  it('the phone reads what the other parent had written before, from the message it kept alone', async () => {
    const { f, dad, before } = await run('early three', { last: true }); expect([before, takes(dad, f.tablet.pubkey)]).toEqual(['live', 'removed']);
    expect(await f.until(() => shows(dad, 3), 30)).toBe(true);
  });
});

describe('what the family\'s phones say after a removal (04 §6)', { timeout: 900_000 }, () => {
  it('a device hasn\'t caught up until it writes under a key made since, and then it has; the phone that removed it is not among them', async () => {
    const f = await familyOnRelay('caught up'); open.push(f);
    const mum = await f.phone('mum'), dad = await f.phone('dad'), after = () => { const left = afterRemoval(mum.session.snapshot()!, f.laptop.pubkey, mum.key.pubkey); return { ...left, behind: [...left.behind, ...left.quiet] }; };
    await save(dad, f.dad.pubkey, 1); await f.until(() => shows(mum, 1)); await dad.close();
    await removeDevice(f, mum, f.laptop.pubkey); await f.pass(5);
    expect(after().behind).toContain(dad.key.pubkey); expect(after().behind).not.toContain(mum.key.pubkey); expect([after().unknown, after().added]).toEqual([[], []]);
    await dad.open(); await f.until(() => takes(dad, f.laptop.pubkey) === 'removed'); await f.pass(10);
    await save(dad, f.dad.pubkey, 3); await f.until(() => shows(mum, 3)); expect(await f.until(() => !after().behind.includes(dad.key.pubkey))).toBe(true);
    expect(after().unknown).not.toContain(dad.key.pubkey);
  });
});

describe('My Signet connected again while a removal waits for it (01 §2, 04 §6)', { timeout: 900_000 }, () => {
  /** Settings, This device, "Connect My Signet", as the screen does it while a removal waits. */
  const connectAgain = (f: Family, p: Phone) => p.session.pairAgain({ pair: async () => ({ signer: fakeSigner({ key: f.mum.key, clock: f.w.clock }), bunkerUri: 'bunker://' + 'cd'.repeat(32) + '?relay=wss%3A%2F%2Frelay.primal.net' }), checkAllowAlways: async () => undefined }, undefined, { replace: true });
  it.each(['and stays open', 'and is closed in between'] as const)('the same removal goes on and is finished, asked about once: My Signet stops answering after the person has confirmed, %s', async (how) => {
    const f = await familyOnRelay(`connect again ${how}`); open.push(f);
    const mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(20);
    const tablet = f.tablet.pubkey, bound = () => mum.session.snapshot()!.ledger.devices.get(tablet)!; let asked = 0; const confirm = async () => { asked++; return true; };
    mum.signer.asleep(); await mum.session.withHost((h) => beginRemoveDevice(h, tablet));
    const since = f.relay.events.length, first = await finishRemoval(f, mum, 12, confirm);
    expect({ first: first.minutes, waits: first.waiting.filter((x) => x.startsWith('device-removal')), asked, cut: bound().cut, sent: sentBy(f, mum, f.tablet, since) }).toEqual({ first: null, waits: ['device-removal: signer-asleep'], asked: 1, cut: null, sent: [] });
    if (how === 'and is closed in between') {
      await mum.close(); mum.state.link = 'silent'; await mum.open(); const again = await finishRemoval(f, mum, 5, confirm);
      expect({ again: again.minutes, waits: again.waiting.filter((x) => x.startsWith('device-removal')), asked }).toEqual({ again: null, waits: ['device-removal: cant-reach-signer'], asked: 1 });
    }
    expect(await connectAgain(f, mum)).toEqual({ ok: true });
    // Nothing is pressed after this.
    expect(await f.until(() => mum.session.snapshot()!.ledger.identityCuts(tablet, f.mum.pubkey).length > 0, 30)).toBe(true); expect(asked).toBe(1);
    expect(await f.until(() => takes(dad, tablet) === 'removed', 60)).toBe(true); await f.pass(10);
    const hers = await save(mum, f.mum.pubkey, 5); await f.until(() => shows(dad, 5)); expect({ dad: shows(dad, 5), tablet: opensWith(f, hers, [f.tablet], ['mum', 'sam', 'ada']) }).toEqual({ dad: true, tablet: false });
  });
});

describe('a removed device whose facts have no end', { timeout: 900_000 }, () => {
  /** Five seconds at a time with real time between: reading thousands of rows is work, and a made-up minute would end it. */
  const slowly = async (f: Family, check: () => boolean, minutes: number): Promise<boolean> => {
    for (let n = 0; n < minutes * 12 && !check(); n++) { await f.w.clock.advance(5_000); await new Promise((yes) => setTimeout(yes, 30)); }
    return check();
  };
  it('holds up nobody but itself: the other parent\'s phone reads the others\' facts, learns of the removal, sends its keys to the rest and none to it', async () => {
    const f = await familyOnRelay('no end one', { paged: true }); open.push(f);
    const mum = await f.phone('mum'), dad = await f.phone('dad');
    // Dad's phone has read the relay once; in real time too, as the app still loads its parts.
    for (let n = 0; n < 200 && await dad.keys.get(CATCH_UP_PROGRESS_NAME) === null; n++) { await f.pass(1); await new Promise((yes) => setTimeout(yes, 20)); }
    expect(takes(dad, f.tablet.pubkey)).toBe('live'); await dad.close();
    await removeDevice(f, mum, f.tablet.pubkey); await f.pass(10);
    // Newer than everything else there, so neither the ordinary sweep nor the live subscription comes past them.
    const now = f.w.clock.nowSeconds(), tier = f.sc.fx.vaults.mum.tiers.family!, since = f.relay.events.length;
    for (let n = 0; n < 2_500; n++) f.relay.events.push(signDeterministic({ kind: 4460, created_at: now + 60 + Math.floor(n / 4), tags: [['v', tier], ['c', String(50_000 + n)]], content: 'x' }, f.tablet.secretKey));
    // Such sweeps have been long before, as after ten rounds each.
    const saved = await readSealedJson(dad.keys, CATCH_UP_PROGRESS_NAME) as { facts: Record<string, Record<string, unknown>>; authors?: unknown }, relay = Object.keys(saved.facts)[0]!;
    saved.facts[relay]!['long'] = now; await writeSealedJson(dad.keys, CATCH_UP_PROGRESS_NAME, { ...saved, authors: { [relay]: { tiers: '', read: { [f.tablet.pubkey]: { since: 0, long: now } } } } }); await dad.open(); let named: readonly string[] = []; const status = dad.session.subscribeSyncStatus((s) => { if (s.kind === 'ready' && s.transport.readingDevices) named = s.transport.readingDevices; });
    expect(await slowly(f, () => takes(dad, f.tablet.pubkey) === 'removed', 15)).toBe(true);
    // Its keys go out once the others' facts are read, with the tablet's still coming.
    expect(await slowly(f, () => named.length > 0 && f.relay.events.slice(since).some((e) => addressedTo(e, mum.key.pubkey) && openMessage(e, mum.key)?.sender === dad.key.pubkey), 10)).toBe(true);
    const his = await save(dad, f.dad.pubkey, 2); expect(await slowly(f, () => shows(mum, 2), 30)).toBe(true); status();
    expect({ now: takes(dad, f.tablet.pubkey), named, sent: sentBy(f, dad, f.tablet, since), opens: opensWith(f, his, [f.tablet], ['mum', 'sam', 'ada']) }).toEqual({ now: 'removed', named: [f.tablet.pubkey], sent: [], opens: false });
  });
  it('one that is still the family\'s gets the other parent\'s keys once its facts are read to the end, and nobody waits for it meanwhile', async () => {
    const f = await familyOnRelay('no end two', { paged: true }); open.push(f);
    const mum = await f.phone('mum'), dad = await f.phone('dad');
    for (let n = 0; n < 200 && await dad.keys.get(CATCH_UP_PROGRESS_NAME) === null; n++) { await f.pass(1); await new Promise((yes) => setTimeout(yes, 20)); }
    await dad.close(); await removeDevice(f, mum, f.laptop.pubkey); await f.pass(10); await mum.close(); // Only what Dad's phone sends is looked at.
    const now = f.w.clock.nowSeconds(), tier = f.sc.fx.vaults.mum.tiers.family!, since = f.relay.events.length, rows = new Set<unknown>();
    for (let n = 0; n < 1_500; n++) { const e = signDeterministic({ kind: 4460, created_at: now + 60 + Math.floor(n / 4), tags: [['v', tier], ['c', String(50_000 + n)]], content: 'x' }, f.tablet.secretKey); rows.add(e); f.relay.events.push(e); }
    const saved = await readSealedJson(dad.keys, CATCH_UP_PROGRESS_NAME) as { facts: Record<string, Record<string, unknown>> }, relay = Object.keys(saved.facts)[0]!;
    saved.facts[relay]!['long'] = now; await writeSealedJson(dad.keys, CATCH_UP_PROGRESS_NAME, { ...saved, authors: { [relay]: { tiers: '', read: { [f.tablet.pubkey]: { since: 0, long: now } } } } }); await dad.open();
    const keysTo = (to: DeviceKey) => f.relay.events.slice(since).filter((e) => addressedTo(e, to.pubkey) && openMessage(e, to)?.sender === dad.key.pubkey).length;
    expect(await slowly(f, () => keysTo(mum.key) > 0, 10)).toBe(true); expect({ tablet: keysTo(f.tablet), bound: takes(dad, f.tablet.pubkey) }).toEqual({ tablet: 0, bound: 'live' });
    for (let n = f.relay.events.length - 1; n >= 0; n--) if (rows.has(f.relay.events[n])) f.relay.events.splice(n, 1);
    // The place counted from is unchanged: the rows taken out lay after it.
    expect(await slowly(f, () => keysTo(f.tablet) > 0, 20)).toBe(true);
  });
});

describe('a parent\'s removed phone with a child\'s profile on it', { timeout: 900_000 }, () => {
  it.each(['child first', 'parent first'] as const)('both are removed on every phone that was shut meanwhile, and open nothing written after: %s', async (order) => {
    const f = await familyOnRelay(`both ${order}`); open.push(f);
    const mum = await f.phone('mum'), dad = await f.phone('dad'), sam = await f.phone('sam'); await f.pass(20);
    const bindings = [bindingOf(mum, dad), bindingOf(mum, sam)] as const; await dad.close(); await sam.close(); await f.pass(5);
    const parent = () => removeDevice(f, mum, f.tablet.pubkey), child = () => removeKidDevice(f, mum, f.kid.pubkey);
    if (order === 'child first') { await child(); await parent(); } else { await parent(); await child(); }
    await f.pass(10);
    const since = await openAll(f, [dad, sam], [f.tablet, f.kid]);
    for (const by of [f.tablet, f.kid]) { writesTo(f, by, dad, bindings[0]); writesTo(f, by, sam, bindings[1]); }
    await save(mum, f.mum.pubkey, 1); const his = await save(dad, f.dad.pubkey, 2); await f.until(() => shows(dad, 1) && shows(sam, 1) && shows(mum, 2));
    await f.pass(10);
    for (const p of [dad, sam]) expect({ tablet: takes(p, f.tablet.pubkey), kid: takes(p, f.kid.pubkey), sent: [...sentBy(f, p, f.tablet, since), ...sentBy(f, p, f.kid, since)] }, p.name).toEqual({ tablet: 'removed', kid: 'removed', sent: [] });
    expect({ dad: shows(dad, 1), sam: shows(sam, 1), mum: shows(mum, 2), opened: opensWith(f, his, [f.tablet, f.kid], ['mum', 'sam', 'ada']) }).toEqual({ dad: true, sam: true, mum: true, opened: false });
  });
});
