import { describe, expect, it } from 'vitest';
import type { DeviceName } from '../../../../test/fixtures/family';
import { scenario } from '../../../../test/fixtures/scenario';
import { batchCovers, batchHash, parseBatch } from '../batches/batch';
import type { VerifiedEvent } from '../events/event';
import { deviceItemId } from '../facts/fields';
import { readFactTags } from '../events/fact-event';
import type { OpenResult } from '../events/seal';
import { wireJson } from '../events/wire';
import { insecureSeededRng, type Rng } from '../ports';
import type { DeletedRow, EventRow } from '../store/store';
import { BATCH_AFTER_FACTS, BATCH_EVERY_SEC, batchDue, nextBatchTemplate, unconfirmedCount } from './batching';
import { rebuild, type Snapshot } from './rebuild';

type Scenario = ReturnType<typeof scenario>;

const NOW = 1_800_000_000;
const item = (i: number): string => i.toString(16).padStart(32, '0');

const rowOf = (ev: VerifiedEvent): EventRow => {
  const tags = readFactTags(ev)!;
  return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: tags.tierId, c: tags.counter, authored: false, storedAt: 0 };
};

function snapshotOf(s: Scenario, events: readonly VerifiedEvent[] = s.events): Promise<Snapshot | null> {
  return rebuild({ removals: [],
    events,
    seedRecords: s.fx.recordEvents,
    anchor: s.fx.people.mum.pubkey,
    familyId: s.fx.familyId,
    keys: async () => ({ keyFor: s.fx.keyFor, tierIndex: s.fx.tierIndex }),
    caches: { verify: new Set<string>(), open: new Map<string, OpenResult>() },
  });
}

const std = (): Scenario => {
  const s = scenario();
  s.standardFamily();
  return s;
};

const entry = (s: Scenario, i: number, device: DeviceName = 'mumPhone') => s.fact(device, device === 'dadPhone' ? 'dad' : 'mum', 'family', { type: 'entry', item: item(i), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `t${i}` } });

const mum = (s: Scenario) => s.fx.devices.mumPhone.pubkey;
const person = (s: Scenario) => s.fx.people.mum.pubkey;

/** Counts the bytes it hands out, so a test can tell whether a salt was drawn. */
function countingRng(seed: string): Rng & { calls: number } {
  const base = insecureSeededRng(seed);
  const r = { calls: 0, bytes: (n: number) => (r.calls++, base.bytes(n)) };
  return r;
}

describe('nextBatchTemplate (spec 03 §3)', () => {
  it('covers the counters after the chain end up to the highest held, in counter order, chained to the previous batch', async () => {
    const s = std();
    entry(s, 1);
    entry(s, 2);
    const snap = (await snapshotOf(s))!;
    const chain = snap.ledger.chainFor(mum(s), person(s));
    expect(chain).toHaveLength(1);
    const own = s.events.filter((e) => e.pubkey === mum(s));
    const counters = own.map((e) => readFactTags(e)!.counter);
    const t = nextBatchTemplate(snap, s.events.map(rowOf), mum(s), person(s), insecureSeededRng('salt'), NOW)!;
    expect(t).not.toBeNull();
    const signed = s.fx.signAs('mum', t);
    const b = parseBatch(signed)!;
    expect(b.n).toBe(2);
    expect(b.prev).toBe(chain[0]!.eventId);
    expect(b.range).toEqual([chain[0]!.range[1] + 1, Math.max(...counters)]);
    const ids = own.filter((e) => readFactTags(e)!.counter >= b.range[0]).sort((a, c) => readFactTags(a)!.counter - readFactTags(c)!.counter);
    expect(b.hashes).toEqual(ids.map((e) => batchHash(b.salt, e.id)));
    expect(t.created_at).toBe(NOW);
  });

  it('a signed batch makes those facts confirmed, and the chain verifies', async () => {
    const s = std();
    const a = entry(s, 1);
    const b2 = entry(s, 2);
    const snap = (await snapshotOf(s))!;
    expect(snap.ledger.facts.get(a.id)!.batchN).toBeNull();
    const t = nextBatchTemplate(snap, s.events.map(rowOf), mum(s), person(s), insecureSeededRng('salt'), NOW)!;
    const signed = s.fx.signAs('mum', t);
    const batchId = parseBatch(signed)!.eventId;
    const bf = s.fact('mumPhone', 'mum', 'family', { type: 'batch', item: batchId.slice(0, 32), op: 'create', set: { batch: signed } });
    const after = (await snapshotOf(s))!;
    expect(after.ledger.chainFor(mum(s), person(s)).map((x) => x.n)).toEqual([1, 2]);
    expect(after.ledger.facts.get(a.id)!.batchN).toBe(2);
    expect(after.ledger.facts.get(b2.id)!.batchN).toBe(2);
    // The batch fact itself waits for the next batch.
    expect(after.ledger.facts.get(bf.id)!.batchN).toBeNull();
    const next = nextBatchTemplate(after, s.events.map(rowOf), mum(s), person(s), insecureSeededRng('salt2'), NOW)!;
    expect(parseBatch(s.fx.signAs('mum', next))!.range).toEqual([readFactTags(bf)!.counter, readFactTags(bf)!.counter]);
  });

  it('includes a deleted fact, from its `deleted` row, and the chain still verifies', async () => {
    const s = std();
    const a = entry(s, 1);
    const mid = entry(s, 2);
    const z = entry(s, 3);
    const snap = (await snapshotOf(s))!;
    const midC = readFactTags(mid)!.counter;
    const rows = s.events.filter((e) => e.id !== mid.id).map(rowOf);
    const deleted: DeletedRow[] = [{ id: mid.id, type: 'event', author: mum(s), c: midC, at: 1 }];
    const t = nextBatchTemplate(snap, rows, mum(s), person(s), insecureSeededRng('salt'), NOW, { deleted })!;
    const signed = s.fx.signAs('mum', t);
    const b = parseBatch(signed)!;
    expect(b.hashes[midC - b.range[0]]).toBe(batchHash(b.salt, mid.id));
    expect(b.range[1]).toBe(readFactTags(z)!.counter);
    // The deleted fact is gone from what the device holds; the batch still verifies and confirms its neighbours.
    s.fact('mumPhone', 'mum', 'family', { type: 'batch', item: b.eventId.slice(0, 32), op: 'create', set: { batch: signed } });
    const after = (await snapshotOf(s, s.events.filter((e) => e.id !== mid.id)))!;
    expect(after.ledger.chainFor(mum(s), person(s)).map((x) => x.n)).toEqual([1, 2]);
    expect(after.ledger.facts.get(a.id)!.batchN).toBe(2);
    expect(after.ledger.facts.get(z.id)!.batchN).toBe(2);
    expect(after.ledger.facts.has(mid.id)).toBe(false);
  });

  it('stops just before a counter held neither stored nor deleted, and is null if that is the first', async () => {
    const s = std();
    const a = entry(s, 1);
    const hole = entry(s, 2);
    entry(s, 3);
    const snap = (await snapshotOf(s))!;
    const rows = s.events.filter((e) => e.id !== hole.id).map(rowOf);
    const t = nextBatchTemplate(snap, rows, mum(s), person(s), insecureSeededRng('x'), NOW)!;
    expect(parseBatch(s.fx.signAs('mum', t))!.range[1]).toBe(readFactTags(a)!.counter);
    // First counter after the chain end missing: nothing to cover.
    const end = snap.ledger.chainFor(mum(s), person(s)).at(-1)!.range[1];
    const firstAfterEnd = s.events.find((e) => e.pubkey === mum(s) && readFactTags(e)!.counter === end + 1)!;
    const rng = countingRng('y');
    const none = nextBatchTemplate(snap, s.events.filter((e) => e.id !== firstAfterEnd.id).map(rowOf), mum(s), person(s), rng, NOW);
    expect(none).toBeNull();
    expect(rng.calls).toBe(0);
  });

  it('a counter held twice is covered by the lower id and the range goes on; a true gap still ends it (spec 05 §3)', async () => {
    const s = std();
    const snap0 = (await snapshotOf(s))!;
    const end = snap0.ledger.chainFor(mum(s), person(s)).at(-1)!.range[1];
    const mk = (c: number, text: string) => s.fx.sealWith(s.fx.devices.mumPhone, 'mum', 'family', { type: 'entry', item: item(c), op: 'create', set: { date: '2026-01-01', mode: 'write', text }, l: '1000' }, c);
    const a = mk(end + 1, 'a');
    const b = mk(end + 1, 'b');
    const c2 = mk(end + 2, 'c');
    const c4 = mk(end + 4, 'd');
    const rows = [...s.events.filter((e) => e.pubkey !== mum(s) || readFactTags(e)!.counter <= end), a, b, c2, c4].map(rowOf);
    const t = nextBatchTemplate(snap0, rows, mum(s), person(s), insecureSeededRng('x'), NOW)!;
    const batch = parseBatch(s.fx.signAs('mum', t))!;
    const low = a.id < b.id ? a : b;
    expect(batch.range).toEqual([end + 1, end + 2]);
    expect(batch.hashes).toHaveLength(2);
    expect(batchCovers(batch, { id: low.id, author: mum(s), counter: end + 1 })).toBe(true);
    expect(batchCovers(batch, { id: (low === a ? b : a).id, author: mum(s), counter: end + 1 })).toBe(false);
    // The order the rows come in does not matter, nor does a deleted row standing for one of the two.
    const flipped = nextBatchTemplate(snap0, [...rows].reverse(), mum(s), person(s), insecureSeededRng('x'), NOW)!;
    expect(flipped).toEqual(t);
    const high = low === a ? b : a;
    const del: DeletedRow = { id: high.id, type: 'event', author: mum(s), c: end + 1, l: null, cause: c2.id, at: NOW };
    const viaDeleted = nextBatchTemplate(snap0, rows.filter((r) => r.id !== high.id), mum(s), person(s), insecureSeededRng('x'), NOW, { deleted: [del] })!;
    expect(viaDeleted).toEqual(t);
  });

  it('is null when everything held is already batched', async () => {
    const s = std();
    const snap = (await snapshotOf(s))!;
    const end = snap.ledger.chainFor(mum(s), person(s)).at(-1)!.range[1];
    const rows = s.events.map(rowOf).filter((r) => r.author !== mum(s) || (r.c ?? 0) <= end);
    expect(nextBatchTemplate(snap, rows, mum(s), person(s), insecureSeededRng('x'), NOW)).toBeNull();
  });

  it('covers at most 300, and the next batch picks up where it ended', async () => {
    const s = std();
    for (let i = 1; i <= 305; i++) entry(s, i);
    const snap = (await snapshotOf(s))!;
    const rows = s.events.map(rowOf);
    const t = nextBatchTemplate(snap, rows, mum(s), person(s), insecureSeededRng('x'), NOW)!;
    const b = parseBatch(s.fx.signAs('mum', t))!;
    expect(b.hashes).toHaveLength(300);
    expect(b.range[1] - b.range[0] + 1).toBe(300);
    s.fact('mumPhone', 'mum', 'family', { type: 'batch', item: b.eventId.slice(0, 32), op: 'create', set: { batch: s.fx.signAs('mum', t) } });
    const snap2 = (await snapshotOf(s))!;
    const t2 = nextBatchTemplate(snap2, s.events.map(rowOf), mum(s), person(s), insecureSeededRng('x'), NOW)!;
    const b2 = parseBatch(s.fx.signAs('mum', t2))!;
    expect(b2.range[0]).toBe(b.range[1] + 1);
    expect(b2.n).toBe(3);
  }, 120_000);

  it('draws the salt from the rng and clamps created_at against the latest relay time (spec 05 §3)', async () => {
    const s = std();
    entry(s, 1);
    const snap = (await snapshotOf(s))!;
    const rows = s.events.map(rowOf);
    const a = nextBatchTemplate(snap, rows, mum(s), person(s), insecureSeededRng('same'), NOW)!;
    const b = nextBatchTemplate(snap, rows, mum(s), person(s), insecureSeededRng('same'), NOW)!;
    const c = nextBatchTemplate(snap, rows, mum(s), person(s), insecureSeededRng('other'), NOW)!;
    expect(a).toEqual(b);
    expect(a.content).not.toEqual(c.content);
    const clamped = nextBatchTemplate(snap, rows, mum(s), person(s), insecureSeededRng('same'), NOW, { latestRelaySec: NOW - 10_000 })!;
    expect(clamped.created_at).toBe(NOW - 10_000 + 300);
    const fine = nextBatchTemplate(snap, rows, mum(s), person(s), insecureSeededRng('same'), NOW, { latestRelaySec: NOW })!;
    expect(fine.created_at).toBe(NOW);
  });

  it('ignores other devices\' facts, gift wraps and others\' deleted rows', async () => {
    const s = std();
    entry(s, 1);
    entry(s, 2, 'dadPhone');
    const snap = (await snapshotOf(s))!;
    const rows = [...s.events.map(rowOf), { ...rowOf(s.events[0]!), id: 'w'.repeat(64), kind: 1059, author: mum(s), c: null }];
    const deleted: DeletedRow[] = [{ id: 'd'.repeat(64), type: 'event', author: s.fx.devices.dadPhone.pubkey, c: 999, at: 1 }, { id: 'e'.repeat(64), type: 'blob', author: mum(s), c: 998, at: 1 }];
    const t = nextBatchTemplate(snap, rows, mum(s), person(s), insecureSeededRng('x'), NOW, { deleted })!;
    const own = s.events.filter((e) => e.pubkey === mum(s)).map((e) => readFactTags(e)!.counter);
    expect(parseBatch(s.fx.signAs('mum', t))!.range[1]).toBe(Math.max(...own));
  });
});

describe('batchDue (spec 03 §3 cadence)', () => {
  it('is due at 200 unbatched facts, not at 199', async () => {
    const s = std();
    // The standard family leaves a few of mum's phone's facts waiting already.
    const waiting = [...(await snapshotOf(s))!.ledger.facts.values()].filter((f) => f.author === mum(s) && f.counter > 2 && f.content.type !== 'batch').length;
    expect(waiting).toBeGreaterThan(0);
    for (let i = 1; i <= BATCH_AFTER_FACTS - 1 - waiting; i++) entry(s, i);
    expect(batchDue((await snapshotOf(s))!, mum(s), person(s), NOW, NOW)).toBe(false);
    entry(s, 1000);
    expect(batchDue((await snapshotOf(s))!, mum(s), person(s), NOW, NOW)).toBe(true);
  }, 120_000);

  it('is due 24 hours after the last batch, if anything is waiting', async () => {
    const s = std();
    entry(s, 1);
    const snap = (await snapshotOf(s))!;
    expect(batchDue(snap, mum(s), person(s), NOW, NOW - BATCH_EVERY_SEC + 1)).toBe(false);
    expect(batchDue(snap, mum(s), person(s), NOW, NOW - BATCH_EVERY_SEC)).toBe(true);
    // Never batched through this device's meta: any waiting fact makes one due.
    expect(batchDue(snap, mum(s), person(s), NOW, null)).toBe(true);
  });

  it('is never due with nothing unbatched, and a trailing batch fact alone does not count', async () => {
    const s = std();
    const idle = (await snapshotOf(s))!;
    // standardFamily leaves mum's phone with unbatched child-binding facts; batch them, which leaves only the batch fact.
    const t = nextBatchTemplate(idle, s.events.map(rowOf), mum(s), person(s), insecureSeededRng('x'), NOW)!;
    const signed = s.fx.signAs('mum', t);
    s.fact('mumPhone', 'mum', 'family', { type: 'batch', item: parseBatch(signed)!.eventId.slice(0, 32), op: 'create', set: { batch: signed } });
    const snap = (await snapshotOf(s))!;
    expect(batchDue(snap, mum(s), person(s), NOW, NOW - 10 * BATCH_EVERY_SEC)).toBe(false);
    expect(batchDue(snap, mum(s), person(s), NOW, null)).toBe(false);
  });

  it('a trailing batch fact and a timestamp fact never make a batch due on their own (03 §3, M7 finish B1), and the next real fact\'s batch covers them', async () => {
    const s = std();
    const idle = (await snapshotOf(s))!;
    const signed = s.fx.signAs('mum', nextBatchTemplate(idle, s.events.map(rowOf), mum(s), person(s), insecureSeededRng('x'), NOW)!);
    const batchId = parseBatch(signed)!.eventId;
    s.fact('mumPhone', 'mum', 'family', { type: 'batch', item: batchId.slice(0, 32), op: 'create', set: { batch: signed } });
    const stamp = s.fact('mumPhone', 'mum', 'family', { type: 'timestamp', item: 'ab'.repeat(16), op: 'create', set: { batch: batchId, ots: 'AA==' } });
    const snap = (await snapshotOf(s))!;
    expect(snap.ledger.facts.get(stamp.id)?.content.type, 'the timestamp fact is held').toBe('timestamp');
    expect(batchDue(snap, mum(s), person(s), NOW, NOW - 10 * BATCH_EVERY_SEC)).toBe(false);
    expect(batchDue(snap, mum(s), person(s), NOW, null)).toBe(false);
    expect(unconfirmedCount(snap, mum(s), person(s))).toBe(0);
    const written = entry(s, 1);
    const later = (await snapshotOf(s))!;
    expect(batchDue(later, mum(s), person(s), NOW, NOW - BATCH_EVERY_SEC)).toBe(true);
    const next = parseBatch(s.fx.signAs('mum', nextBatchTemplate(later, s.events.map(rowOf), mum(s), person(s), insecureSeededRng('y'), NOW)!))!;
    for (const e of [stamp, written]) expect(batchCovers(next, { id: e.id, author: mum(s), counter: readFactTags(e)!.counter })).toBe(true);
  });

  describe('a device.session fact on a device that has never batched (M5 task 10a, 02 §1)', () => {
    const KEY = 'ab'.repeat(32);
    const withSession = () => {
      const s = std();
      const dad = s.fx.devices.dadPhone.pubkey;
      const made = s.fact('dadPhone', 'dad', 'private', { type: 'device.session', item: deviceItemId(dad), op: 'create', set: { session: KEY } });
      return { s, dad, who: s.fx.people.dad.pubkey, made };
    };

    it('does not make the first batch due on its own', async () => {
      const { s, dad, who } = withSession();
      expect(batchDue((await snapshotOf(s))!, dad, who, NOW, null)).toBe(false);
    });

    it('the first other fact does, and that batch covers both', async () => {
      const { s, dad, who, made } = withSession();
      const written = entry(s, 1, 'dadPhone');
      const snap = (await snapshotOf(s))!;
      expect(batchDue(snap, dad, who, NOW, null)).toBe(true);
      const t = nextBatchTemplate(snap, s.events.map(rowOf), dad, who, insecureSeededRng('x'), NOW)!;
      const batch = parseBatch(s.fx.signAs('dad', t))!;
      for (const e of [made, written]) expect(batchCovers(batch, { id: e.id, author: dad, counter: readFactTags(e)!.counter })).toBe(true);
    });

    it('still counts for the 24-hour and 200-fact rules once a batch exists', async () => {
      const { s, dad, who } = withSession();
      const snap = (await snapshotOf(s))!;
      expect(batchDue(snap, dad, who, NOW, NOW - BATCH_EVERY_SEC)).toBe(true);
      expect(batchDue(snap, dad, who, NOW, NOW - BATCH_EVERY_SEC + 1)).toBe(false);
      for (let i = 1; i <= BATCH_AFTER_FACTS - 2; i++) entry(s, i, 'dadPhone');
      expect(batchDue((await snapshotOf(s))!, dad, who, NOW, NOW)).toBe(false);
      entry(s, 1000, 'dadPhone');
      expect(batchDue((await snapshotOf(s))!, dad, who, NOW, NOW)).toBe(true);
    }, 120_000);

    it('another device\'s facts do not change it', async () => {
      const { s, dad, who } = withSession();
      entry(s, 1, 'mumPhone');
      expect(batchDue((await snapshotOf(s))!, dad, who, NOW, null)).toBe(false);
    });
  });

  it('counts only this device\'s facts', async () => {
    const s = std();
    entry(s, 1, 'dadPhone');
    const snap = (await snapshotOf(s))!;
    const idle = batchDue(snap, mum(s), person(s), NOW, null);
    const dad = batchDue(snap, s.fx.devices.dadPhone.pubkey, s.fx.people.dad.pubkey, NOW, null);
    expect(dad).toBe(true);
    // Mum's phone has the child-binding facts waiting, whatever dad did.
    expect(idle).toBe(true);
  });
});
