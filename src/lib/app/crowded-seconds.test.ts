import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { addressedTo, familyOnRelay, removeDevice, save, shows, takes, type Family, type Phone } from '../../../test/fixtures/family-on-relay';
import { readFactTags, type VerifiedEvent, wireJson } from '../core';
import { buildBatchTemplate } from '../core/batches/batch';
import type { DeviceKey } from '../core/events/fact-event';
import { sealFact } from '../core/events/seal';
import { epochId, tierKey } from '../core/keys/vault';
import { insecureSeededRng } from '../core/ports';

// More facts in one second than a page holds (spec 05 §6), over a relay that can't compare: whole apps on one relay.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const family = async (...args: Parameters<typeof familyOnRelay>) => { const f = await familyOnRelay(...args); open.push(f); return f; };
/** What an older version made of an import: every entry dated in the same second. */
const imported = (f: Family, by: DeviceKey, owner: 'mum' | 'dad', count: number, at: number, first = 1_000, ahead = 0): VerifiedEvent[] => {
  const v = f.sc.fx.vaults[owner], tier = v.tiers.family!, epoch = epochId(1, v.root), key = tierKey(v.root, epoch, tier), rng = insecureSeededRng(`imported ${at} ${first}`);
  return Array.from({ length: count }, (_, n) => sealFact({ key: by, tierId: tier, epochId: epoch, tierKey: key, counter: first + n, createdAt: at, rng,
    content: { v: 1, type: 'entry', item: (first + n).toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'imported' }, l: String(first + n + ahead) } }));
};
const has = (p: Phone, first: number, count: number): number => Array.from({ length: count }, (_, n) => shows(p, first + n)).filter(Boolean).length;
const read = (p: Phone) => p.session.withHost(async (h) => h.sync!.familyRead());
const DAY_SEC = 86_400;
/** The app loads its code as it needs it, which takes real time however fast the clock here goes. */
const until = async (f: Family, check: () => boolean, most = 180): Promise<boolean> => { for (let n = 0; n < most / 10 && !check(); n++) { await f.until(check, 10); await setTimeout(100); } return check(); };

describe('more facts in one second than a page holds', { timeout: 600_000 }, () => {
  it('an import of 100 by an older version is seen whole on a second phone, before the family\'s facts count as read', async () => {
    const f = await family('crowded import', { paged: true }), at = f.w.clock.nowSeconds() - 5 * DAY_SEC;
    for (const e of imported(f, f.sc.fx.devices.mumPhone, 'mum', 100, at)) f.relay.publish(e);
    const dad = await f.phone('dad'), seen: number[] = [];
    f.each.do = () => { void read(dad).then((r) => { if (r.read) seen.push(has(dad, 1_000, 100)); }); };
    expect(await until(f, () => seen.length > 0)).toBe(true);
    expect([seen[0], await read(dad), f.errors]).toEqual([100, { read: true, behind: [], part: [] }, []]);
  });

  it('a removal by the other parent\'s phone in such a second is known before anything counts as read', async () => {
    const f = await family('crowded removal', { paged: true }), lost = f.dadLaptop.pubkey, before = new Set(f.relay.events.map((e) => e.id)), dad = await f.phone('dad'); await f.pass(5);
    await removeDevice(f, dad, lost); await f.pass(5); expect(takes(dad, lost)).toBe('removed'); await dad.close();
    // Only the facts can tell: no notice, and nothing the identity signed for itself.
    const his = f.relay.events.filter((e) => !before.has(e.id) && e.kind === 4460 && e.pubkey === dad.key.pubkey); f.relay.events.splice(0, f.relay.events.length, ...f.relay.events.filter((e) => e.kind !== 4470));
    let first = 1_000;
    // Mum's phone wrote more than a page in each of those seconds, and the relay gives his after all of it.
    for (const e of his) f.relay.late.add(e.id);
    for (const at of new Set(his.map((e) => e.created_at))) { for (const e of imported(f, f.sc.fx.devices.mumPhone, 'mum', 40, at, first)) f.relay.publish(e); first += 40; }
    // Days later, so that no standing subscription brings them either.
    await f.w.clock.advance(5 * DAY_SEC * 1_000);
    const laptop = await f.phone('laptop'), seen: string[] = [];
    f.each.do = () => { void read(laptop).then((r) => { if (r.read) seen.push(takes(laptop, lost)); }); };
    expect(await until(f, () => seen.length > 0, 60)).toBe(true); await f.pass(10);
    expect(new Set(seen)).toEqual(new Set(['removed']));
  });

  it('where the relay can\'t give the rest of what one phone wrote in it, that phone still gets keys, and what may be missing is said', async () => {
    const f = await family('crowded rest', { paged: true, counters: 'refuses' }), mum = f.sc.fx.devices.mumPhone.pubkey, at = f.w.clock.nowSeconds() - 5 * DAY_SEC;
    for (const e of imported(f, f.sc.fx.devices.mumPhone, 'mum', 100, at)) f.relay.publish(e);
    const dad = await f.phone('dad'); let last = null as Awaited<ReturnType<typeof read>> | null;
    f.each.do = () => { void read(dad).then((r) => { last = r; }); };
    expect(await until(f, () => last?.read === true)).toBe(true);
    expect([last, has(dad, 1_000, 100) < 100]).toEqual([{ read: true, behind: [], part: [mum] }, true]);
    expect(dad.session.syncStatus()).toMatchObject({ kind: 'ready', transport: { partDevices: [mum] } });
    const sent = f.relay.events.length;
    await removeDevice(f, dad, f.dadLaptop.pubkey); await f.pass(20);
    expect(f.relay.events.slice(sent).filter((e) => e.pubkey !== mum && addressedTo(e, mum)).length).toBeGreaterThan(0);
  });

  // The stated limit (05 §6). A batch names what it covers by salted hashes, so nothing can be asked for by one either.
  it.each([['read by pages stays missing, also once a batch covers it', true], ['that compares is fetched', false]])('a fact far from every other of its second, on a relay %s', async (_, paged) => {
    const f = await family(`crowded far ${paged}`, paged ? { paged } : {}), mum = f.sc.fx.devices.mumPhone, v = f.sc.fx.vaults.mum, tier = v.tiers.family!, epoch = epochId(1, v.root), at = f.w.clock.nowSeconds() - 5 * DAY_SEC;
    const laptop = await f.phone('laptop'), chain = laptop.session.snapshot()!.ledger.chainFor(mum.pubkey, f.mum.pubkey), before = chain.at(-1); await laptop.close();
    const counter = (e: VerifiedEvent): number => readFactTags(e)!.counter, hers = f.relay.events.filter((e) => e.kind === 4460 && e.pubkey === mum.pubkey), last = Math.max(...hers.map(counter)), far = last + 100;
    const near = imported(f, mum, 'mum', 40, at, last + 1, 1_000), alone = imported(f, mum, 'mum', 1, at, far, 1_000)[0]!, ids = new Map([...hers, ...near, alone].map((e) => [counter(e), e.id])), from = (before?.range[1] ?? 0) + 1;
    // Between them lie facts under keys nobody here has: the batch covers those as well.
    const batch = f.sc.fx.signAs('mum', buildBatchTemplate({ device: mum.pubkey, n: chain.length + 1, prev: before?.eventId ?? null, range: [from, far], saltHex: '7c'.repeat(16), createdAt: at + 60,
      factIds: Array.from({ length: far - from + 1 }, (_, n) => ids.get(from + n) ?? (from + n).toString(16).padStart(64, '0')) }));
    const covers = sealFact({ key: mum, tierId: tier, epochId: epoch, tierKey: tierKey(v.root, epoch, tier), counter: far + 1, createdAt: at + 60, rng: insecureSeededRng('covers'),
      content: { v: 1, type: 'batch', item: batch.id.slice(0, 32), op: 'create', set: { batch: JSON.parse(wireJson(batch)) as unknown }, l: String(far + 1_001) } });
    f.relay.late.add(alone.id); for (const e of [...near, alone, covers]) f.relay.publish(e);
    const dad = await f.phone('dad'); let seen = null as Awaited<ReturnType<typeof read>> | null;
    f.each.do = () => { void read(dad).then((r) => { seen = r; }); };
    expect(await until(f, () => seen?.read === true)).toBe(true); await f.pass(20);
    expect({ near: has(dad, last + 1, 40), batches: dad.session.snapshot()!.ledger.chainFor(mum.pubkey, f.mum.pubkey).length, far: shows(dad, far), seen }).toEqual({ near: 40, batches: chain.length + 1, far: !paged, seen: { read: true, behind: [], part: [] } });
  });

  it('a phone dates what it makes in one go so that every second of it fits a page', async () => {
    const f = await family('crowded dates', { paged: true }), mum = await f.phone('mum'); await f.pass(3); const before = new Set(f.relay.events.map((e) => e.id)), now = f.w.clock.nowSeconds();
    const r = await mum.session.fathom().saveMany(Array.from({ length: 100 }, (_, n) => ({ vaultOwner: f.mum.pubkey, tierName: 'family' as const, content: { type: 'entry' as const, item: (5_000 + n).toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text: `entry ${n}` } } })));
    expect(r.ok).toBe(true); expect(await until(f, () => f.relay.events.filter((e) => !before.has(e.id) && e.kind === 4460).length >= 100, 60)).toBe(true);
    const dates = f.relay.events.filter((e) => !before.has(e.id) && e.kind === 4460 && e.pubkey === mum.key.pubkey && e.created_at <= now).map((e) => e.created_at), each = new Map<number, number>();
    for (const at of dates) each.set(at, (each.get(at) ?? 0) + 1);
    expect([dates.length, Math.max(...each.values()), Math.max(...dates), Math.min(...dates)]).toEqual([100, 16, now, now - 6]);
    await save(mum, f.mum.pubkey, 1); expect(shows(mum, 1)).toBe(true);
  });
});
