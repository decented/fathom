import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { SignerRejected } from '../../../test/fake-signer';
import { addressedTo, type Family, familyOnRelay, finishRemoval, openMessage, opensWith, type Phone, removeKidDevice, rootIn, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { type DeviceKey, deviceItemId, epochId, type VerifiedEvent } from '../core';
import { removalNamedDevices } from '../core/bindings/signer-only';
import { readFactHeader } from '../core/crypto/fact-cipher';
import { beginRemoveDevice, currentCut, readDeviceRemoval } from './device-removal';

// A device that was removed earlier, by one that is removed itself now, stays removed on every phone of the family when My Signet says no to it or doesn't answer (spec 02 §4), whole app. Mum's laptop had
// removed her tablet by itself, as earlier versions did, and her phone removes the laptop.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });

/** The two phones, with the tablet removed by the laptop, which is shut since. `says.tablet`: what My Signet answers Mum's phone for the tablet's removal; `asked`: how often it was asked for that. */
async function family(seed: string) {
  const f = await familyOnRelay(seed); open.push(f); const mum = await f.phone('mum'), dad = await f.phone('dad'), laptop = await f.phone('laptop'), tablet = f.tablet.pubkey, says = { tablet: 'yes' as 'yes' | 'no' | 'silent', asked: 0 };
  const signer = mum.signer as unknown as { signEvent(t: { kind: number; tags: string[][] }): Promise<unknown> }, real = signer.signEvent.bind(signer);
  signer.signEvent = async (t) => {
    if (t.kind === 4469 && t.tags.some((x) => x[0] === 'p' && x[1] === tablet)) { says.asked++; if (says.tablet === 'no') throw new SignerRejected('no'); if (says.tablet === 'silent') throw Object.assign(new Error('no answer'), { name: 'TimeoutError' }); }
    return real(t);
  };
  await f.pass(20); const core = laptop.session.fathom(), cut = currentCut(core.snapshot()!, tablet, f.mum.pubkey);
  const r = await core.save({ vaultOwner: f.mum.pubkey, tierName: 'family', content: { type: 'device', item: deviceItemId(tablet), op: 'edit', set: { removal: { cut, by: 'device' } } } }); if (!r.ok) throw new Error(JSON.stringify(r));
  expect((await core.requestBatch())?.state).toBe('signed'); expect(await f.until(() => [mum, dad].every((p) => takes(p, tablet) === 'removed'))).toBe(true);
  /** The phones that took the tablet for live at any moment from now on. */
  const live = new Set<string>(), watch = (p: Phone) => p.session.fathom().subscribe(() => { if (takes(p, tablet) !== 'removed') live.add(p.name); });
  /** What anybody sent the tablet since that holds a key or a root. */
  const since = f.relay.events.length, sent = () => f.relay.events.slice(since).filter((e) => addressedTo(e, tablet) && (Object.keys(openMessage(e, f.tablet)?.tiers ?? {}).length > 0 || rootIn(e, f.tablet).length > 0)).length;
  const removesLaptop = async (wait: number) => { expect(await mum.session.withHost((h) => beginRemoveDevice(h, f.laptop.pubkey))).toEqual({ ok: true }); return finishRemoval(f, mum, wait); };
  const under = () => mum.session.withHost((h) => readDeviceRemoval(h.keyStore)), signed = (p: Phone) => p.session.snapshot()!.ledger.identityCuts(tablet, f.mum.pubkey).length > 0, held = () => [...mum.session.snapshot()!.ledger.heldBack ?? []];
  /** Both write, both read it, and the tablet can't open either. */
  const outOfReach = async () => {
    const hers = await save(mum, f.mum.pubkey, 1), his = await save(dad, f.dad.pubkey, 2); expect(await f.until(() => shows(dad, 1) && shows(mum, 2), 60)).toBe(true);
    expect([opensWith(f, hers, [f.tablet], ['mum', 'sam', 'ada']), opensWith(f, his, [f.tablet], ['mum', 'sam', 'ada'])]).toEqual([false, false]);
  };
  await laptop.close();
  return { f, mum, dad, tablet, says, live, watch, sent, removesLaptop, under, signed, held, outOfReach };
}
const waits = (r: { waiting: string[] }) => r.waiting.filter((x) => x.startsWith('device-removal'));

describe('a device removed earlier, while the one that had removed it is removed', { timeout: 900_000 }, () => {
  it('My Signet says no to it: neither phone ever takes it for live or sends it a key, and it is asked for again only by a press', async () => {
    const { f, mum, dad, tablet, says, live, watch, sent, removesLaptop, under, signed, held, outOfReach } = await family('says no'); expect(held()).toEqual([]);
    says.tablet = 'no'; watch(mum); watch(dad); const r = await removesLaptop(15);
    expect({ minutes: r.minutes, waits: waits(r) }).toEqual({ minutes: null, waits: ['device-removal: signer-refused (stay-not-signed)'] });
    expect(await f.until(() => takes(dad, f.laptop.pubkey) === 'removed', 60)).toBe(true); await f.pass(30); expect({ live: [...live], sent: sent(), asked: says.asked, held: held() }).toEqual({ live: [], sent: 0, asked: 1, held: [tablet] });
    await outOfReach();
    // The app is closed and opened again: from the start nothing is made ready for it.
    await mum.close(); await mum.open(); expect(held()).toEqual([tablet]); watch(mum); await f.pass(10); says.tablet = 'yes'; expect((await finishRemoval(f, mum, 30)).minutes).not.toBeNull();
    expect(await under()).toBeNull(); expect(await f.until(() => signed(dad), 60)).toBe(true); expect({ live: [...live], sent: sent(), asked: says.asked, held: held() }).toEqual({ live: [], sent: 0, asked: 2, held: [] });
  });
  it('My Signet doesn\'t answer for it for a day: nobody sends it a key or a root, and the removal goes on by itself once it does', async () => {
    const { f, mum, dad, tablet, says, sent, removesLaptop, under, signed, outOfReach } = await family('silent for a day');
    says.tablet = 'silent'; const r = await removesLaptop(10); expect({ minutes: r.minutes, waits: waits(r) }).toEqual({ minutes: null, waits: ['device-removal: signer-asleep'] });
    for (let h = 0; h < 24; h++) { await f.w.clock.advance(3_600_000); for (let k = 0; k < 60; k++) await setImmediate(); }
    await f.pass(5); expect({ laptop: [takes(mum, f.laptop.pubkey), takes(dad, f.laptop.pubkey)], sent: sent() }).toEqual({ laptop: ['removed', 'removed'], sent: 0 }); expect(await under()).not.toBeNull();
    says.tablet = 'yes'; for (let n = 0; n < 60 && await under() !== null; n++) await f.pass(1);
    expect(await under()).toBeNull(); expect(await f.until(() => signed(dad) && takes(dad, tablet) === 'removed', 60)).toBe(true); await outOfReach(); expect(sent()).toBe(0);
  });
  it.each([['has only the notice of its removal', true], ['has nothing of its removal, not even the notice', false]] as const)('the other parent\'s phone %s, and his vault gets a new key: with the notice the laptop isn\'t sent it, without it is; the tablet isn\'t either way', async (_name, notice) => {
    const { f, mum, dad, tablet, says, sent, removesLaptop } = await family(`only the notice ${notice}`), { mumPhone, dadPhone, samPhone } = f.sc.fx.devices; says.tablet = 'no'; await f.pass(15);
    // Nothing else of Mum's phone gets out, and no message gets to Dad's: one with keys can bring a removal too.
    f.relay.away.for = (e) => (e.pubkey === mum.key.pubkey && !(notice && e.kind === 4470)) || addressedTo(e, dadPhone.pubkey) || addressedTo(e, f.dad.pubkey);
    const begun = f.relay.events.length, since = () => f.relay.events.slice(begun); await removesLaptop(5);
    expect(await f.until(() => notice ? takes(dad, f.laptop.pubkey) === 'removed' : f.relay.away.tried.some((e) => e.kind === 4470), 60)).toBe(true);
    // With the laptop its removal of the tablet stops counting, and Mum's own isn't here yet: Dad's phone shows the tablet as in use.
    expect({ laptop: takes(dad, f.laptop.pubkey), tablet: takes(dad, tablet), of: since().filter((e) => e.pubkey === mum.key.pubkey).map((e) => e.kind) }).toEqual(notice ? { laptop: 'removed', tablet: 'live', of: [4470] } : { laptop: 'live', tablet: 'removed', of: [] });
    /** The keys Dad's phone has sent a device since, by tier and epoch. */
    const got = (key: DeviceKey) => [...new Set(since().filter((e) => addressedTo(e, key.pubkey)).flatMap((e) => { const m = openMessage(e, key); return m?.sender === dadPhone.pubkey ? Object.entries(m.tiers).flatMap(([tier, keys]) => Object.keys(keys).map((epoch) => `${tier} ${epoch}`)) : []; }))].sort();
    // A device of Sam's is removed, so Dad's family tier moves on, and its new key is due to everybody else.
    await removeKidDevice(f, dad, samPhone.pubkey); expect(await f.until(() => got(mumPhone).length > 0, 60)).toBe(true); await f.pass(15);
    expect({ laptop: got(f.laptop), tablet: got(f.tablet), sent: sent() }).toEqual({ laptop: notice ? [] : got(mumPhone), tablet: [], sent: 0 });
  });
  it('the other parent\'s phone, opened for the first time while only the notice is there, sends the tablet a key, and that ends by itself once Mum\'s own removal of the tablet arrives: a new key is made that the tablet isn\'t sent', async () => {
    const f = await familyOnRelay('only the notice, first opened then'); open.push(f); const mum = await f.phone('mum'), laptop = await f.phone('laptop'), tablet = f.tablet.pubkey, { mumPhone, dadPhone } = f.sc.fx.devices;
    const signer = mum.signer as unknown as { signEvent(t: { kind: number; tags: string[][] }): Promise<unknown> }, real = signer.signEvent.bind(signer);
    signer.signEvent = async (t) => { if (t.kind === 4469 && t.tags.some((x) => x[0] === 'p' && x[1] === tablet)) throw new SignerRejected('no'); return real(t); };
    await f.pass(20); const core = laptop.session.fathom(), cut = currentCut(core.snapshot()!, tablet, f.mum.pubkey);
    expect((await core.save({ vaultOwner: f.mum.pubkey, tierName: 'family', content: { type: 'device', item: deviceItemId(tablet), op: 'edit', set: { removal: { cut, by: 'device' } } } })).ok).toBe(true);
    expect((await core.requestBatch())?.state).toBe('signed'); expect(await f.until(() => takes(mum, tablet) === 'removed')).toBe(true); await f.pass(5); await laptop.close();
    /** Which a message of Mum's phone is: the notice that the laptop is removed, or her own removal of the tablet. */
    const which = (e: { id: string; kind: number; pubkey: string }): 'notice' | 'removal' | 'other' | null => {
      if (e.pubkey !== mum.key.pubkey) return null; if (e.kind === 4470) return 'notice';
      const c = mum.session.snapshot()!.ledger.openedContent.get(e.id), removal = c?.set?.['removal'] as { by?: string } | undefined;
      return c?.type === 'device' && c.item === deviceItemId(tablet) && removal?.by === 'device' ? 'removal' : 'other';
    };
    // Of Mum's phone only the notice gets out, and no message gets to Dad's: one with keys can bring a removal too.
    const there = new Set(['notice']), toDad = (e: VerifiedEvent) => addressedTo(e, dadPhone.pubkey) || addressedTo(e, f.dad.pubkey);
    f.relay.away.for = (e) => { const kind = which(e); return (kind !== null && !there.has(kind)) || toDad(e); };
    const begun = f.relay.events.length; expect(await mum.session.withHost((h) => beginRemoveDevice(h, f.laptop.pubkey))).toEqual({ ok: true }); await finishRemoval(f, mum, 5);
    /** The keys Dad's phone has sent a device since, by tier and epoch. */
    const got = (key: DeviceKey) => [...new Set(f.relay.events.slice(begun).filter((e) => addressedTo(e, key.pubkey)).flatMap((e) => { const m = openMessage(e, key); return m?.sender === dadPhone.pubkey ? Object.entries(m.tiers).flatMap(([tier, keys]) => Object.keys(keys).map((epoch) => `${tier} ${epoch}`)) : []; }))].sort();
    const dad = await f.phone('dad'), written = async (n: number) => { const id = await save(dad, f.dad.pubkey, n); expect(await f.until(() => f.relay.events.some((e) => e.id === id), 60)).toBe(true); return id; };
    const tabletOpens = (id: string) => opensWith(f, id, [f.tablet], ['mum', 'sam', 'ada']);
    expect(await f.until(() => takes(dad, f.laptop.pubkey) === 'removed' && got(f.tablet).length > 0, 60)).toBe(true); await f.pass(15);
    const window = got(f.tablet), meanwhile = await written(2), family = f.sc.fx.vaults.dad.tiers.family!;
    // The limit (02 §4): the tablet is shown as in use, has been sent the new key (no root), and can open what is written under it.
    expect({ tablet: takes(dad, tablet), of: f.relay.events.slice(begun).filter((e) => e.pubkey === mum.key.pubkey).map((e) => e.kind), keys: window, roots: f.relay.events.slice(begun).filter((e) => addressedTo(e, tablet) && rootIn(e, f.tablet).length > 0).length, opens: tabletOpens(meanwhile) }).toEqual({ tablet: 'live', of: [4470], keys: got(mumPhone), roots: 0, opens: true });
    const arrives = f.relay.events.length, fresh = () => got(mumPhone).filter((key) => !window.includes(key)), sentSince = () => f.relay.events.slice(arrives).filter((e) => addressedTo(e, tablet) && (Object.keys(openMessage(e, f.tablet)?.tiers ?? {}).length > 0 || rootIn(e, f.tablet).length > 0)).length;
    // Her removal of the tablet arrives, and nothing is pressed on any phone.
    there.add('removal'); expect(await f.until(() => f.relay.events.slice(arrives).some((e) => which(e) === 'removal'), 120)).toBe(true); await f.pass(30);
    expect(removalNamedDevices(dad.session.snapshot()!.ledger).has(tablet)).toBe(true);
    // Then the rest of what her phone has to send gets there too, the batch over that removal among it: with that the tablet is removed here, and the next key is made.
    f.relay.away.for = null; expect(await f.until(() => fresh().length > 0, 180)).toBe(true); await f.pass(15);
    const after = await written(3); expect(await f.until(() => shows(mum, 3), 60)).toBe(true);
    const under = `${family} ${readFactHeader(f.relay.events.find((e) => e.id === after)!.content).epochId}`;
    expect({ tablet: takes(dad, tablet), keys: got(f.tablet), sent: sentSince(), underNew: fresh().includes(under), opens: [tabletOpens(after), opensWith(f, after, [mumPhone], [])] }).toEqual({ tablet: 'removed', keys: window, sent: 0, underNew: true, opens: [false, true] });
  });
  it.each([['its removal, the notice, the batch', ['removal', 'notice', 'batch']], ['its removal, the batch, the notice', ['removal', 'batch', 'notice']], ['the notice, its removal, the batch', ['notice', 'removal', 'batch']]] as const)('the other parent\'s phone reads %s, with the connection gone after each: nobody sends the tablet a key or a root, and once the batch is read it is removed there', async (_name, order) => {
    const { f, mum, dad, tablet, says, sent, removesLaptop, outOfReach } = await family(order.join(' ')); says.tablet = 'no';
    /** Which of the three a message of Mum's phone is: its own removal of the tablet, the notice that the laptop is removed, or a batch. */
    const which = (e: { id: string; kind: number; pubkey: string }): string | null => {
      if (e.pubkey !== mum.key.pubkey) return null; if (e.kind === 4470) return 'notice';
      const c = mum.session.snapshot()!.ledger.openedContent.get(e.id), removal = c?.set?.['removal'] as { by?: string } | undefined;
      return c?.type === 'batch' ? 'batch' : c?.type === 'device' && c.item === deviceItemId(tablet) && removal?.by === 'device' ? 'removal' : null;
    };
    const there = new Set<string>(), begun = f.relay.events.length, arrived = (kind: string) => f.relay.events.slice(begun).some((e) => which(e) === kind); f.relay.away.for = (e) => { const kind = which(e); return kind !== null && !there.has(kind); };
    await removesLaptop(5); expect(['removal', 'notice', 'batch'].filter(arrived)).toEqual([]); const seen: unknown[] = [];
    for (const kind of order) { there.add(kind); expect(await f.until(() => arrived(kind), 120), kind).toBe(true); await f.pass(30); seen.push([kind, takes(dad, f.laptop.pubkey), takes(dad, tablet), sent()]); }
    expect(seen.map((s) => (s as unknown[])[3]), JSON.stringify(seen)).toEqual([0, 0, 0]); expect([takes(dad, f.laptop.pubkey), takes(dad, tablet)]).toEqual(['removed', 'removed']); await outOfReach(); expect(sent()).toBe(0);
  });
});
