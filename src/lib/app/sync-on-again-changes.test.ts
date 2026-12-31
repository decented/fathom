import * as nip44 from 'nostr-tools/nip44';
import { afterEach, describe, expect, it } from 'vitest';
import { addressedTo, type Family, familyOnRelay, type Phone, recordIn, removeDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { arrived, change, FIRST_RELAY, FOUND, head, look, OFF, ON, STILL_OFF } from '../../../test/fixtures/sync-off-and-on';
import type { VerifiedEvent } from '../core';
import { OpeningScope } from '../core/opening';
import { insecureSeededRng } from '../core/ports';
import { buildRecordWrap } from '../core/sync/record-wrap';
import { relaysToLookAt } from '../views/storage';

// Spec 05 §1 "Sync turned off, and on again": the family changed while sync was off, or a long time went by. One press on each phone still brings it back.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const family = async (seed: string, o: Parameters<typeof familyOnRelay>[1] = {}): Promise<Family> => { const f = await familyOnRelay(`sync on again, changes: ${seed}`, o); open.push(f); return f; };
const seen = (phones: Phone[], entries: number[]) => phones.map((p) => `${p.name}: ${entries.filter((n) => shows(p, n)).join(' ')}`);
const all = (phones: Phone[], entries: number[]) => phones.map((p) => `${p.name}: ${entries.join(' ')}`);
const together = async (f: Family, phones: Phone[], entries: number[], most = 90): Promise<void> => { await f.until(() => phones.every((p) => entries.every((n) => shows(p, n))), most); expect(seen(phones, entries)).toEqual(all(phones, entries)); };
const off = (f: Family, phones: Phone[]) => f.until(() => phones.every((p) => head(p).storage.mode === 1), 60);
const lists = (f: Family, mum: Phone): void => void mum.session.wantListDevices({ clock: f.w.clock, confirm: async () => true, onError: (e: unknown) => void f.errors.push(String(e)) });
const DAY = 86_400_000;

describe('the family changed while sync was off', () => {
  it('a device removed, and with it the roots renewed: the others come back and leave it out, and it finds nothing', { timeout: 900_000 }, async () => {
    const f = await family('removed'), mum = await f.phone('mum'), laptop = await f.phone('laptop'), dad = await f.phone('dad'), sam = await f.phone('sam'); await f.pass(20);
    await change(f, mum, OFF); await off(f, [laptop, dad, sam]); await f.pass(10);
    const roots = head(mum).vaults.map((v) => v.rootFp);
    await save(dad, f.dad.pubkey, 2); await save(sam, f.sam.pubkey, 3, 'own');
    const removal = await removeDevice(f, mum, laptop.key.pubkey, 60);
    expect([removal.minutes !== null, takes(mum, laptop.key.pubkey)]).toEqual([true, 'removed']);
    await save(mum, f.mum.pubkey, 4); await change(f, mum, ON); await save(mum, f.mum.pubkey, 1); await arrived(f, mum, dad, sam); await f.pass(40);
    expect(head(mum).vaults.map((v) => v.rootFp)).not.toEqual(roots);
    expect([await look(f, dad), await look(f, sam)]).toEqual([FOUND, FOUND]);
    await together(f, [mum, dad, sam], [1, 2, 3, 4]);
    // What is written from now on, under the new keys, comes over as well.
    await save(dad, f.dad.pubkey, 5); await save(sam, f.sam.pubkey, 6, 'own'); await together(f, [mum, dad, sam], [5, 6]);
    expect([dad, sam].map((p) => takes(p, laptop.key.pubkey))).toEqual(['removed', 'removed']);
    const said = await look(f, laptop); expect(said).toEqual(STILL_OFF); await f.pass(60);
    expect([head(laptop).storage.mode, seen([laptop], [1, 2, 3, 4, 5, 6])]).toEqual([1, ['laptop: ']]);
  });
  it('a device listed: it comes back as the others do', { timeout: 900_000 }, async () => {
    const f = await family('listed', { unlisted: 'tablet' }), mum = await f.phone('mum'), tablet = await f.phone('tablet'), dad = await f.phone('dad'); await f.pass(20);
    await change(f, mum, OFF); await off(f, [tablet, dad]); expect(head(tablet).storage.mode).toBe(1);
    await save(tablet, f.mum.pubkey, 2); await save(dad, f.dad.pubkey, 3);
    lists(f, mum); expect(await f.until(() => head(mum).devices[f.mum.pubkey]!.includes(tablet.key.pubkey), 60)).toBe(true);
    await change(f, mum, ON); await save(mum, f.mum.pubkey, 1); await arrived(f, mum, tablet, dad); await f.pass(40);
    expect([await look(f, tablet), await look(f, dad)]).toEqual([FOUND, FOUND]);
    await together(f, [mum, tablet, dad], [1, 2, 3]);
  });
  it('the family handed over: the version that turned sync on is the new managing guardian\'s', { timeout: 900_000 }, async () => {
    const f = await family('handed over'), mum = await f.phone('mum'), dad = await f.phone('dad'), sam = await f.phone('sam'); await f.pass(20);
    await change(f, mum, OFF); await off(f, [dad, sam]); await f.pass(30);
    await save(mum, f.mum.pubkey, 1); await save(dad, f.dad.pubkey, 2); await save(sam, f.sam.pubkey, 3, 'own');
    // No screen hands a family over yet; the versions are made here as spec 01 §4 has them, and lie on the relay as copies for each device and guardian.
    const plain = (e: VerifiedEvent, key: typeof dad.key): VerifiedEvent => { const seal = JSON.parse(nip44.decrypt(e.content, nip44.getConversationKey(key.secretKey, e.pubkey))) as { pubkey: string; content: string }; return JSON.parse(nip44.decrypt(seal.content, nip44.getConversationKey(key.secretKey, seal.pubkey))) as VerifiedEvent; };
    const last = f.relay.events.find((e) => addressedTo(e, dad.key.pubkey) && recordIn(e, dad.key) === head(mum).version)!, body = JSON.parse(plain(last, dad.key).content) as { version: number; managing: string };
    const at = f.w.clock.nowSeconds(), sign = (who: 'mum' | 'dad', content: object) => f.sc.fx.signAs(who, { kind: 4464, created_at: at, tags: [], content: JSON.stringify(content) });
    const handing = sign('mum', { ...body, version: body.version + 1, handover_to: f.dad.pubkey }), on = sign('dad', { ...body, version: body.version + 2, managing: f.dad.pubkey, storage: ON });
    for (const [record, from] of [[handing, mum.key], [on, dad.key]] as const) for (const to of [mum.key.pubkey, dad.key.pubkey, sam.key.pubkey]) f.relay.publish(buildRecordWrap({ record, device: from, recipient: to, rng: insecureSeededRng(`${record.id} ${to}`), clock: f.w.clock, scope: new OpeningScope() }).event);
    for (const p of [mum, dad, sam]) { expect(await look(f, p)).toEqual(FOUND); expect(head(p).managing).toBe(f.dad.pubkey); }
    await together(f, [mum, dad, sam], [1, 2, 3]);
  });
});

describe('a long time later', () => {
  it('a month off, and a month more before the press', { timeout: 900_000 }, async () => {
    const f = await family('months'), mum = await f.phone('mum'), dad = await f.phone('dad'), sam = await f.phone('sam'); await f.pass(20);
    await change(f, mum, OFF); await off(f, [dad, sam]); await f.pass(20);
    const month = async () => { for (let day = 0; day < 30; day++) await f.w.clock.advance(DAY); await f.pass(5); }, quiet = [dad, sam].map((p) => p.net.opened);
    await save(dad, f.dad.pubkey, 2); await month(); await save(sam, f.sam.pubkey, 3, 'own');
    await change(f, mum, ON); await save(mum, f.mum.pubkey, 1); await arrived(f, mum, dad, sam); await f.pass(40); await month();
    expect([dad, sam].map((p) => p.net.opened)).toEqual(quiet);
    for (const p of [dad, sam]) { expect(relaysToLookAt(p.session.snapshot()!, p === dad ? f.dad.pubkey : f.sam.pubkey, p.key.pubkey)).toEqual([FIRST_RELAY]); expect(await look(f, p)).toEqual(FOUND); }
    await together(f, [mum, dad, sam], [1, 2, 3]);
  });
});

describe('the managing guardian\'s second phone', () => {
  it('comes back by "Look for it now"', { timeout: 900_000 }, async () => {
    const f = await family('second looks'), mum = await f.phone('mum'), laptop = await f.phone('laptop'); await f.pass(20);
    await change(f, mum, OFF); await off(f, [laptop]); await save(laptop, f.mum.pubkey, 2); await change(f, mum, ON); await save(mum, f.mum.pubkey, 1); await arrived(f, mum, laptop); await f.pass(40);
    expect(await look(f, laptop)).toEqual(FOUND); await together(f, [mum, laptop], [1, 2]);
  });
  it.each([['after the first had turned it on', true], ['while the first still has it off', false]] as const)('or by "Turn on sync", %s: both end on one version, and the others follow', { timeout: 900_000 }, async (_what, first) => {
    const f = await family(`second turns on ${first}`), mum = await f.phone('mum'), laptop = await f.phone('laptop'), dad = await f.phone('dad'); await f.pass(20);
    await change(f, mum, OFF); await off(f, [laptop, dad]); await f.pass(20); await save(laptop, f.mum.pubkey, 2); await save(dad, f.dad.pubkey, 3);
    if (first) { await change(f, mum, ON); await f.pass(40); }
    await save(mum, f.mum.pubkey, 1); await change(f, laptop, ON); await arrived(f, laptop, mum, dad); await f.pass(40);
    if (!first) expect(await look(f, mum)).toEqual(FOUND);
    expect(await look(f, dad)).toEqual(FOUND);
    await f.until(() => new Set([mum, laptop, dad].map((p) => head(p).eventId)).size === 1, 90);
    expect(new Set([mum, laptop, dad].map((p) => head(p).eventId)).size).toBe(1);
    await together(f, [mum, laptop, dad], [1, 2, 3]);
  });
});

describe('a relay that asks who reads', () => {
  it('is told by a look, with this device\'s key alone', { timeout: 900_000 }, async () => {
    const f = await family('asks'), mum = await f.phone('mum'), dad = await f.phone('dad'), sam = await f.phone('sam'); await f.pass(20);
    await change(f, mum, OFF); await off(f, [dad, sam]); await f.pass(20); f.relay.door.asks = true;
    await save(dad, f.dad.pubkey, 2); await save(sam, f.sam.pubkey, 3, 'own');
    for (const p of [dad, sam]) { f.relay.door.answered.splice(0); expect(await look(f, p)).toEqual(STILL_OFF); expect([...new Set(f.relay.door.answered)]).toEqual([p.key.pubkey]); }
    await change(f, mum, ON); await save(mum, f.mum.pubkey, 1); await arrived(f, mum, dad, sam); await f.pass(40);
    for (const p of [dad, sam]) expect(await look(f, p)).toEqual(FOUND);
    await together(f, [mum, dad, sam], [1, 2, 3]);
  });
});

describe('off, on, off and on again', () => {
  it('offers the press whenever a phone stands without sync, and one press each time brings it back', { timeout: 900_000 }, async () => {
    const f = await family('twice'), mum = await f.phone('mum'), dad = await f.phone('dad'), offered = () => relaysToLookAt(dad.session.snapshot()!, f.dad.pubkey, dad.key.pubkey); await f.pass(20);
    for (const round of [1, 2]) {
      expect(offered()).toEqual([]);
      await change(f, mum, OFF); await off(f, [dad]); expect(offered()).toEqual([FIRST_RELAY]);
      await save(dad, f.dad.pubkey, 10 * round); await save(mum, f.mum.pubkey, 10 * round + 1);
      await change(f, mum, ON); await arrived(f, mum, dad); await f.pass(20); expect(offered()).toEqual([FIRST_RELAY]);
      expect(await look(f, dad)).toEqual(FOUND); await together(f, [mum, dad], [10 * round, 10 * round + 1]);
    }
  });
});
