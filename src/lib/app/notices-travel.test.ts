import { afterEach, describe, expect, it } from 'vitest';
import { addressedTo, familyOnRelay, removeDevice, type Family, type Phone } from '../../../test/fixtures/family-on-relay';
import { removedHere } from '../core/bindings/signer-only';
import { openRemovalNotice } from '../core/sync/removal-notice';
import { epochBringersName } from '../core/keys/epoch-bringers';
import { epochSetName } from '../core/keys/epoch-set';
import { epochIndexName, epochKeyName } from '../core/keys/keyring';
import { epochId } from '../core/keys/vault';
import { CATCH_UP_PROGRESS_NAME } from './key-names';
import { familyFact } from './records';

// A removal reaches every phone of the family by itself (spec 02 §4 "Notices", 05 §6): whole apps on one relay.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const family = async (...args: Parameters<typeof familyOnRelay>) => { const f = await familyOnRelay(...args); open.push(f); return f; };
const removal = (f: Family, who: 'mum' | 'dad', device: string) => f.sc.fx.signAs(who, { kind: 4469, created_at: f.w.clock.nowSeconds(), tags: [['p', device], ['cut', '0'], ['app', 'fathom']], content: '' });
const knows = (p: Phone, device: string): boolean => removedHere(p.session.snapshot()!.ledger, device);
/** The notices on the relay: who sent each, and which device it names. */
const notices = (f: Family) => f.relay.events.filter((e) => e.kind === 4470).map((e) => ({ by: e.pubkey, of: openRemovalNotice(e, f.sc.fx.familyId)?.device }));
const DAY_MS = 86_400_000;

describe('a removal that one phone knows of', { timeout: 600_000 }, () => {
  it('is known to every other one, and each guardian\'s device sends it once; a child\'s never does', async () => {
    const f = await family('notice all'), lost = f.dadLaptop.pubkey, mum = await f.phone('mum'), tablet = await f.phone('tablet'), dad = await f.phone('dad'), sam = await f.phone('sam'), all = [mum, tablet, dad, sam]; await f.pass(10);
    expect(all.map((p) => knows(p, lost))).toEqual([false, false, false, false]);
    await tablet.session.fathom().keepRemovals([{ event: removal(f, 'dad', lost), from: tablet.key.pubkey }]);
    expect(await f.until(() => all.every((p) => knows(p, lost)), 30)).toBe(true); await f.pass(20);
    expect(notices(f).map(({ by, of }) => `${by} ${of}`).sort()).toEqual([mum, tablet, dad].map((p) => `${p.key.pubkey} ${lost}`).sort());
  });

  it('is known to a phone that holds none of that person\'s keys, which then sends the removed device nothing', async () => {
    const f = await family('notice no keys'), T = f.sc.fx.devices.mumPhone.pubkey, laptop = await f.phone('laptop'), dad = await f.phone('dad'); await f.pass(20);
    const { mum } = f.sc.fx.vaults, tier = mum.tiers.family!; await dad.close();
    for (const name of [epochKeyName(tier, epochId(1, mum.root)), epochIndexName(tier), epochSetName(tier), epochBringersName(tier), CATCH_UP_PROGRESS_NAME]) await dad.keys.delete(name);
    // No key message gets through to it, so nothing but the notice can tell it.
    f.relay.away.for = (e) => addressedTo(e, dad.key.pubkey); await removeDevice(f, laptop, T, 20); const since = f.relay.events.length;
    await dad.open(); expect(await f.until(() => knows(dad, T), 30)).toBe(true); await f.pass(30);
    expect(f.relay.events.slice(since).filter((e) => addressedTo(e, T))).toEqual([]);
  });

  it('is known to a phone opened every day although the notice was sent three days late, on a relay that can\'t compare', async () => {
    const f = await family('notice late', { paged: true }), lost = f.laptop.pubkey, away = await f.phone('dadLaptop'), dad = await f.phone('dad'); await f.pass(10);
    f.relay.away.for = (e) => e.pubkey === away.key.pubkey; await away.session.fathom().keepRemovals([{ event: removal(f, 'mum', lost), from: away.key.pubkey }]); await f.pass(5); await away.close();
    for (let day = 0; day < 3; day++) { await dad.close(); await f.w.clock.advance(DAY_MS); await dad.open(); await f.pass(6); }
    expect(knows(dad, lost)).toBe(false); await dad.close(); f.relay.away.for = null; await away.open(); expect(await f.until(() => notices(f).length > 0, 30)).toBe(true); await away.close();
    const [late] = f.relay.events.filter((e) => e.kind === 4470); expect(f.w.clock.nowSeconds() - late!.created_at).toBeGreaterThan(3 * 86400);
    await dad.open(); expect(await f.until(() => knows(dad, lost), 10)).toBe(true);
  });

  it('is known although the record no longer lists the device that says so', async () => {
    const f = await family('notice unlisted'), T = f.sc.fx.devices.mumPhone.pubkey, laptop = await f.phone('laptop'), dad = await f.phone('dad'); await f.pass(10); await dad.close();
    const last = JSON.parse(f.sc.fx.recordEvents.at(-1)!.content) as { version: number; devices: Record<string, string[]> }, next = f.sc.fx.signAs('mum', { kind: 4464, created_at: f.w.clock.nowSeconds(), tags: [], content: JSON.stringify({ ...last, version: last.version + 1, devices: { ...last.devices, [f.mum.pubkey]: last.devices[f.mum.pubkey]!.filter((key) => key !== laptop.key.pubkey) } }) });
    f.relay.publish(f.sc.fact('mumPhone', 'mum', 'family', familyFact(next).content)); f.sc.batch('mumPhone'); f.relay.publish(f.sc.events.at(-1)!);
    await laptop.session.fathom().keepRemovals([{ event: removal(f, 'mum', T), from: laptop.key.pubkey }]); await f.pass(5);
    await dad.open(); expect(await f.until(() => knows(dad, T), 20)).toBe(true); expect(await f.until(() => dad.session.snapshot()!.ledger.record.version === last.version + 1, 20)).toBe(true); expect(dad.session.fathom().noticeAuthors()).toContain(laptop.key.pubkey);
  });

  it('is known although only a version of the record that lost to another one of its number lists the device that says so', async () => {
    const f = await family('notice lost version', { unlisted: 'tablet' }), lost = f.laptop.pubkey, mum = await f.phone('mum'), tablet = await f.phone('tablet'), dad = await f.phone('dad'); await f.pass(10);
    const last = JSON.parse(f.sc.fx.recordEvents.at(-1)!.content) as { version: number; devices: Record<string, string[]> }, version = last.version + 1;
    const make = (at: number, mums: string[]) => f.sc.fx.signAs('mum', { kind: 4464, created_at: at, tags: [], content: JSON.stringify({ ...last, version, devices: { ...last.devices, [f.mum.pubkey]: mums } }) });
    const now = f.w.clock.nowSeconds(), stands = make(now, last.devices[f.mum.pubkey]!); let loses = stands;
    for (let n = 1; loses.id <= stands.id; n++) loses = make(now + n, [...last.devices[f.mum.pubkey]!, tablet.key.pubkey]);
    for (const record of [loses, stands]) f.relay.publish(f.sc.fact('mumPhone', 'mum', 'family', familyFact(record).content)); f.sc.batch('mumPhone'); f.relay.publish(f.sc.events.at(-1)!);
    expect(await f.until(() => [mum, dad].every((p) => p.session.snapshot()!.ledger.record.eventId === stands.id), 30)).toBe(true); expect([mum, dad].map((p) => knows(p, lost))).toEqual([false, false]);
    // What Mum's phone passes on doesn't get out, so Dad's can only hear it from the tablet itself.
    f.relay.away.for = (e) => e.kind === 4470 && e.pubkey === mum.key.pubkey; await tablet.session.fathom().keepRemovals([{ event: removal(f, 'mum', lost), from: tablet.key.pubkey }]);
    expect(await f.until(() => notices(f).length > 0, 20)).toBe(true); await f.until(() => [mum, dad].every((p) => knows(p, lost)), 20);
    expect([mum, dad].map((p) => knows(p, lost))).toEqual([true, true]); expect(notices(f).filter(({ by }) => by === mum.key.pubkey)).toEqual([]);
    // It is asked for and nothing else: no version that stands lists it, and nobody sends it a key.
    expect(dad.session.snapshot()!.records.some((record) => Object.values(record.devices).flat().includes(tablet.key.pubkey))).toBe(false);
    expect(dad.session.fathom().followedKeys()).toEqual([]);
  });
});
