import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { type ChildPhone, childPhone, type Question } from '../../../test/fakes/child-phone';
import { crash } from '../../../test/fakes/child-world';
import { memoryKeyStore, type Snapshot } from '../core';
import { readFactTags } from '../core/events/fact-event';
import { buildLedger } from '../core/model/ledger';
import { buildModel } from '../core/model/model';
import { finishChildRemovals, removeChildDevice, unsignedChildRemovals } from './child-devices';
import { removalFacts } from './removal-signature';
import { askAnyway, cannotKeep, childDevicesBeingRemoved, ownCut, writeOwnAtLast } from './child-writing';

// What a child wrote on a phone of its own stays with the family when a guardian removes that phone (spec 02 §4 "Closed before it is cut"). The earliest cut of a device wins for good, so on every way through the removal
// each cut that is written has to be the one at the last closing batch.

vi.setConfig({ testTimeout: 120_000 });
let c: ChildPhone;
afterEach(async () => { await c?.end(); });
/** Every cut the device is under, as the family counts them. */
const cuts = (): string[] => [...new Set(c.bound().cuts.map((x) => x.cut))];
const own = (): string | null => ownCut(c.s.fathom().snapshot()!, c.child, c.phone.device, c.row.device);
/** Nothing of a removal is written, by anybody. */
const untouched = () => ({ cuts: cuts(), own: own(), by: c.bound().by });
const UNTOUCHED = { cuts: [], own: null, by: null };
const REFUSED = { status: 'refused', detail: 'child-writing-refused' }, all = (n: number): boolean[] => Array<boolean>(n).fill(true);

describe('a child\'s phone is removed', () => {
  it('and everything the child wrote on it is still there, for the family and on the child\'s next phone', async () => {
    c = await childPhone(); const ids = [await c.phone.write(1), await c.phone.write(2)], photo = await c.phone.writePhoto(3); ids.push(photo.id);
    await c.phone.bring(); expect((await c.s.fathom().receiveBlobs([photo.photo])).stored).toEqual([photo.sha256]);
    expect(c.shows(ids)).toEqual(all(3));
    expect(await c.remove()).toEqual({ status: 'done' });
    expect(c.shows(ids)).toEqual(all(3)); expect(await c.s.fathom().blob(photo.sha256)).toEqual(photo.photo.bytes);
    expect(c.asked).toMatchObject([{ chosen: true, count: 0 }]);
    // One cut, whoever names it: the last closing batch.
    expect(cuts()).toEqual([own()]); expect(own()).toMatch(/^1:/); expect(c.bound().cuts).toEqual([{ cut: own(), by: 'identity' }]);
    expect(removalFacts(c.s.fathom().snapshot()!, c.child, c.phone.device).filter((f) => f.batchN === null)).toEqual([]);
    const next = await c.setUp('next'); await next.take(); expect(ids.map(next.shows)).toEqual(all(3)); await next.close();
    // What is written on it afterwards stays out, as ever.
    const late = await c.phone.write(4); await c.phone.bring(); expect(c.shows([late])).toEqual([false]);
    expect(await childDevicesBeingRemoved({ get: async () => null }, c.s.fathom().snapshot())).toEqual([]);
  });

  it('one that made batches keeps what came after its last one too', async () => {
    c = await childPhone(); const ids = [await c.phone.write(1), await c.phone.write(2)]; await c.phone.batch(); ids.push(await c.phone.write(3), await c.phone.write(4)); await c.phone.bring();
    expect(c.s.fathom().snapshot()!.ledger.chainFor(c.phone.device, c.child)).toHaveLength(1);
    expect(await c.remove()).toEqual({ status: 'done' });
    expect(c.shows(ids)).toEqual(all(4)); expect(cuts()).toEqual([own()]); expect(own()).toMatch(/^2:/);
  });

  it('more than one batch holds is closed over by as many as it takes', async () => {
    c = await childPhone(); const ids = await c.phone.writeMany(1, 305); await c.phone.bring();
    expect(await c.remove()).toEqual({ status: 'done' });
    expect(c.shows(ids).filter((x) => !x)).toEqual([]); expect(cuts()).toEqual([own()]); expect(own()).toMatch(/^2:/);
  });

  it('what lies past something that never came can\'t be kept: the question says how many, and it is all that is lost', async () => {
    c = await childPhone(); const ids = [await c.phone.write(1), await c.phone.write(2), await c.phone.write(3), await c.phone.write(4)]; await c.phone.bring(ids[1]!);
    expect(await c.remove({ confirm: [() => false] })).toEqual({ status: 'refused', detail: 'declined' });
    expect(c.asked).toMatchObject([{ count: 2 }]); expect(untouched()).toEqual(UNTOUCHED);
    expect(await c.remove()).toEqual({ status: 'done' }); expect(c.shows(ids)).toEqual([true, false, false, false]); expect(cuts()).toEqual([own()]);
  });

  it('and where that comes while My Signet is asked, all is kept', async () => {
    c = await childPhone(); const ids = [await c.phone.write(1), await c.phone.write(2), await c.phone.write(3)]; await c.phone.bring(ids[1]!);
    c.signet.batch = 'silent'; expect(await c.remove()).toEqual({ status: 'waiting', cause: 'signer' });
    await c.phone.bring(); c.signet.batch = 'yes'; c.w.clock.advance(400_000);
    expect(await c.remove()).toEqual({ status: 'done' }); expect(c.shows(ids)).toEqual(all(3)); expect(c.asked).toHaveLength(1);
  });

  it('the person is asked again where more can\'t be kept than they were told, once', async () => {
    c = await childPhone(); const told = vi.fn(); const first = await c.phone.write(1); await c.phone.bring();
    // It was read to its end, so the question gave a number.
    await c.s.withHost(async (host) => { const { keepYes } = await import('./child-writing'); await keepYes(host.keyStore, c.phone.device, { v: 1, told: 0, anyway: null }); });
    const lost = await c.phone.write(2), past = await c.phone.write(3);
    c.signet.before = async (kind) => { if (kind === 4469) { told(); await c.phone.bring(lost); } };
    expect(await c.remove({ confirm: [(q) => { expect(untouched()).toEqual(UNTOUCHED); return q.count === 1; }] })).toEqual({ status: 'done' });
    expect(c.asked).toMatchObject([{ count: 1 }]); expect(c.shows([first, past])).toEqual([true, false]); expect(told).toHaveBeenCalled();
  });
});

describe('My Signet and the closing batches', () => {
  it.each(['batch', 'removal'] as const)('it says no to the %s: nothing is cut, also after a restart, and "Try again" ends it with everything kept', async (what) => {
    c = await childPhone(); const ids = [await c.phone.write(1), await c.phone.write(2)]; await c.phone.bring();
    c.signet[what] = 'no'; expect(await c.remove()).toEqual(REFUSED); expect(untouched()).toEqual(UNTOUCHED);
    await c.reopen(); const asked = c.signet.asked.length;
    // The page finds it again by itself, and doesn't ask My Signet a second time for what it refused.
    expect(await c.s.withHost((h) => childDevicesBeingRemoved(h.keyStore, h.fathom().snapshot()))).toEqual([c.phone.device]);
    expect(await c.remove()).toEqual(REFUSED); expect(c.signet.asked).toHaveLength(asked); expect(untouched()).toEqual(UNTOUCHED);
    c.signet[what] = 'yes'; expect(await c.remove({ pressed: true })).toEqual({ status: 'done' });
    expect(c.shows(ids)).toEqual(all(2)); expect(cuts()).toEqual([own()]); expect(c.asked).toHaveLength(1);
  });

  it('"Remove it anyway" asks once more, naming all that isn\'t confirmed; a no leaves everything as it was', async () => {
    c = await childPhone(); const ids = [await c.phone.write(1), await c.phone.write(2)]; await c.phone.batch(); ids.push(await c.phone.write(3)); await c.phone.bring();
    c.signet.batch = 'no'; expect(await c.remove()).toEqual(REFUSED);
    await c.s.withHost((h) => askAnyway(h, c.phone.device));
    expect(await c.remove({ confirm: [() => false] })).toEqual(REFUSED); expect(c.asked.at(-1)).toMatchObject({ anyway: true, count: 1 }); expect(untouched()).toEqual(UNTOUCHED);
    await c.s.withHost((h) => askAnyway(h, c.phone.device));
    // The removal's own batch has to be signed; only the child's writing isn't confirmed.
    c.signet.batch = 'yes'; expect(await c.remove()).toEqual({ status: 'done' }); expect(c.asked).toHaveLength(3);
    expect(c.shows(ids)).toEqual([true, true, false]); expect(cuts()).toEqual([own()]); expect(own()).toMatch(/^1:/);
    // Nothing of the closing is left to be signed or stored later.
    const left = c.signet.asked.length; await c.s.withHost((h) => h.fathom().requestBatch()); await c.s.settled(); expect(c.signet.asked.slice(left)).not.toContain(4469);
  });

  it('"Remove it anyway" does nothing where nothing was asked, or where the person has already said yes to it', async () => {
    c = await childPhone(); await c.phone.write(1); await c.phone.bring();
    await c.s.withHost((h) => askAnyway(h, c.phone.device)); expect(await c.s.withHost((h) => childDevicesBeingRemoved(h.keyStore, h.fathom().snapshot()))).toEqual([]);
  });

  it('it doesn\'t answer: the removal waits, goes on by itself after a restart, and covers what came meanwhile', async () => {
    c = await childPhone(); const ids = [await c.phone.write(1)]; await c.phone.bring();
    c.signet.batch = 'silent'; expect(await c.remove()).toEqual({ status: 'waiting', cause: 'signer' }); expect(untouched()).toEqual(UNTOUCHED);
    ids.push(await c.phone.write(2)); await c.phone.bring(); await c.reopen(); expect(await c.remove()).toEqual({ status: 'waiting', cause: 'signer' }); expect(untouched()).toEqual(UNTOUCHED);
    ids.push(await c.phone.write(3)); await c.phone.bring(); c.signet.batch = 'yes'; c.w.clock.advance(400_000);
    expect(await c.remove()).toEqual({ status: 'done' }); expect(c.shows(ids)).toEqual(all(3)); expect(cuts()).toEqual([own()]); expect(c.asked).toHaveLength(1);
  });

  it('a phone that never stops writing is removed all the same', async () => {
    c = await childPhone(); const ids = [await c.phone.write(1)]; await c.phone.bring(); let n = 1;
    c.signet.before = async (kind) => { if (kind === 4469 && c.bound().cut === null) { ids.push(await c.phone.write(++n)); await c.phone.bring(); } };
    expect(await c.remove()).toEqual({ status: 'done' });
    // What was there as the last look began is kept, and only what came after it is out.
    expect(ids.length).toBeGreaterThan(3); expect(c.shows(ids)).toEqual([...all(ids.length - 1), false]); expect(cuts()).toEqual([own()]);
  });
});

describe('the app is closed on the way', () => {
  it.each(['cut-child-device:confirmed', 'cut-child-device:closed', 'cut-child-device:removed'])('at %s: it goes on without asking again, and every cut is the same', async (at) => {
    c = await childPhone(); const ids = [await c.phone.write(1), await c.phone.write(2)]; await c.phone.bring();
    await expect(c.remove({ checkpoint: (point) => { if (point === at) crash(); } })).rejects.toThrow('the app stopped');
    await c.reopen(); expect(await c.s.withHost((h) => childDevicesBeingRemoved(h.keyStore, h.fathom().snapshot()))).toEqual([c.phone.device]);
    expect(await c.remove()).toEqual({ status: 'done' });
    expect(c.asked).toHaveLength(1); expect(c.shows(ids)).toEqual(all(2)); expect(cuts()).toEqual([own()]); expect(own()).toMatch(/^1:/);
    expect(await c.s.withHost((h) => childDevicesBeingRemoved(h.keyStore, h.fathom().snapshot()))).toEqual([]);
  });

  it('what finishes removals by itself signs none at a cut of its own while the closing waits', async () => {
    c = await childPhone(); const ids = [await c.phone.write(1)]; await c.phone.bring(); c.signet.batch = 'silent'; await c.remove(); await c.reopen();
    expect(unsignedChildRemovals(c.s.fathom().snapshot()!, c.row.device, c.row.person)).toEqual([]);
    expect(await c.s.withHost((h) => finishChildRemovals(h, new AbortController().signal))).toEqual({ status: 'done' }); expect(untouched()).toEqual(UNTOUCHED); expect(c.shows(ids)).toEqual([true]);
  });
});

describe('a cut at the last batch known here', () => {
  it('isn\'t written where that batch isn\'t the last any more once the write begins', async () => {
    c = await childPhone(); const ids = [await c.phone.write(1)]; await c.phone.bring(); const f = c.s.fathom(), old = f.snapshot()!, at = { child: c.child, device: c.phone.device };
    await c.phone.batch(); ids.push(await c.phone.write(2)); await c.phone.bring();
    expect(await writeOwnAtLast(f, old, at, () => true)).toBe(false); expect(untouched()).toEqual(UNTOUCHED);
    expect(await writeOwnAtLast(f, f.snapshot()!, at, () => false)).toBe(false); expect(untouched()).toEqual(UNTOUCHED);
    expect(await writeOwnAtLast(f, f.snapshot()!, at, () => true)).toBe(true); expect(own()).toMatch(/^1:/);
  });

  it('nor where a closing has cut the device meanwhile', async () => {
    c = await childPhone(); const ids = [await c.phone.write(1)]; await c.phone.bring(); const f = c.s.fathom(), old = f.snapshot()!;
    expect(await c.s.withHost((h) => f.closeChildDevice(h.signer, c.phone.device))).toMatchObject({ ok: true });
    expect(await writeOwnAtLast(f, old, { child: c.child, device: c.phone.device }, () => true)).toBe(false); expect(own()).toBeNull(); expect(c.shows(ids)).toEqual([true]);
  });
});

describe('a guardian without a link from the child', () => {
  /** What Mum's new phone asks about Sam's old profile on the tablet, which a phone of Mum's that is gone had set up. */
  async function asks(mode: 1 | 2, noLink: ['sam', 'mum' | 'dad'][], batched = true): Promise<Question[]> {
    const s = scenario({}, { noLink, ...(mode === 1 ? { offline: true } : {}) }); s.standardFamily();
    const entry = (n: number) => s.fact('tabletSam', 'sam', 'own', { type: 'entry', item: n.toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `sam ${n}` } });
    if (batched) { entry(1); s.batch('tabletSam'); } entry(2); entry(3);
    const { cut } = s.closeBy('mumPhone', 'mumPhone'); s.removeByIdentity('dadPhone', 'mumPhone', 'mum', cut);
    const ledger = buildLedger(s.input()), snap: Snapshot = { records: s.fx.records, ledger, model: buildModel(ledger), highWater: '0' }, asked: Question[] = [], { samPhone, tabletAda, tabletSam } = s.fx.devices;
    const host = { profile: { id: 'a', person: s.fx.people.mum.pubkey }, device: { pubkey: 'ab'.repeat(32) }, keyStore: memoryKeyStore(), store: { deletedRows: async () => [] }, fathom: () => ({ writable: true, snapshot: () => snap }) };
    const db = { profiles: async () => [samPhone, tabletAda].map((k) => ({ device: k.pubkey })), setting: async () => null };
    expect(await removeChildDevice(host as never, { db: db as never, confirm: async (q) => { asked.push(q as Question); return false; } }, { device: tabletSam.pubkey }, new AbortController().signal)).toEqual({ status: 'refused', detail: 'declined' });
    return asked;
  }
  it('is told of every item that isn\'t confirmed, and who can remove the device without hiding them', async () => {
    const [q, ...more] = await asks(2, [['sam', 'mum']]);
    expect(more).toEqual([]); expect(q).toMatchObject({ count: 2, others: [expect.any(String)] }); expect(q!.chosen).toBeUndefined(); expect(q).not.toHaveProperty('all');
  });
  it('and where nothing of it was ever confirmed, that it is everything written there', async () => {
    const [q] = await asks(2, [['sam', 'mum']], false); expect(q).toMatchObject({ count: 2, all: true });
  });
  it('is told of nobody where no guardian has a link, or where the others have nothing of what was written (sync off)', async () => {
    const [none] = await asks(2, [['sam', 'mum'], ['sam', 'dad']]); expect(none).toMatchObject({ count: 2 }); expect(none).not.toHaveProperty('others');
    const [off] = await asks(1, [['sam', 'mum']]); expect(off).toMatchObject({ count: 2 }); expect(off).not.toHaveProperty('others');
  });
});

describe('what the record of a device tells', () => {
  const entry = (n: number) => ({ type: 'entry' as const, item: n.toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text: `sam ${n}` } });
  const snapshot = (s: ReturnType<typeof scenario>, without: readonly string[] = []): Snapshot => { const ledger = buildLedger({ ...s.input(), events: s.events.filter((e) => !without.includes(e.id)) }); return { records: s.fx.records, ledger, model: buildModel(ledger), highWater: '0' }; };

  it('a counter whose item was deleted for good is no gap: what comes after it can be kept', () => {
    const s = scenario(); s.standardFamily(); const { samPhone } = s.fx.devices, sam = s.fx.people.sam.pubkey, facts = [1, 2, 3].map((n) => s.fact('samPhone', 'sam', 'own', entry(n))), snap = snapshot(s, [facts[1]!.id]), c = readFactTags(facts[1]!)!.counter;
    const deleted = [{ id: facts[1]!.id, type: 'event' as const, author: samPhone.pubkey, c, at: 0 }];
    expect(cannotKeep(snap, [], samPhone.pubkey, sam)).toBe(1); expect(cannotKeep(snap, deleted, samPhone.pubkey, sam)).toBe(0);
    expect(cannotKeep(snap, [{ ...deleted[0]!, author: 'ab'.repeat(32) }], samPhone.pubkey, sam)).toBe(1);
  });

  it('this device signs its own removal at the cut it named, not at a lower one of another\'s that may not last', async () => {
    const s = scenario(); s.standardFamily(); const { samPhone, mumPhone } = s.fx.devices;
    s.fact('samPhone', 'sam', 'own', entry(1)); s.batch('samPhone'); s.fact('samPhone', 'sam', 'own', entry(2)); s.batch('samPhone');
    const chain = snapshot(s).ledger.chainFor(samPhone.pubkey, s.fx.people.sam.pubkey), [low, high] = chain.map((b) => `${b.n}:${b.eventId}`) as [string, string];
    s.removeByDevice('dadPhone', 'samPhone', low); s.batch('dadPhone'); s.removeByDevice('mumPhone', 'samPhone', high); s.batch('mumPhone');
    const snap = snapshot(s), asked: { cut: string }[] = []; expect(snap.ledger.devices.get(samPhone.pubkey)!.cut).toBe(low);
    const host = { profile: { person: s.fx.people.mum.pubkey }, device: mumPhone, fathom: () => ({ writable: true, snapshot: () => snap, confirmRemovals: async (list: { cut: string }[]) => { asked.push(...list); return { ok: true }; } }) };
    expect(await finishChildRemovals(host as never, new AbortController().signal)).toEqual({ status: 'done' }); expect(asked.map((x) => x.cut)).toEqual([high]);
  });
});
