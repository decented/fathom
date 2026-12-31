import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { shuffled } from '../../../../test/shuffle';
import { type VerifiedEvent, verifySignedEvent } from '../events/event';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { type KeyLookup, type OpenResult, sealFact } from '../events/seal';
import { epochId } from '../keys/vault';
import { parseWire, wireJson } from '../events/wire';
import type { FamilyRecord } from '../family/record';
import { insecureSeededRng } from '../ports';
import type { FactStatus } from '../model/ledger';
import type { EventRow, ParkedRow, Write } from '../store/store';
import { rebuild, type RebuildInput, reconcile, type Snapshot } from './rebuild';

type Scenario = ReturnType<typeof scenario>;

const FAM = '27'.repeat(16);

function input(s: Scenario, events: readonly VerifiedEvent[], seedRecords: readonly VerifiedEvent[], keys?: RebuildInput['keys']): RebuildInput {
  return {
    events,
    seedRecords,
    removals: [],
    anchor: s.fx.people.mum.pubkey,
    familyId: s.fx.familyId,
    keys: keys ?? (async () => ({ keyFor: s.fx.keyFor, tierIndex: s.fx.tierIndex })),
    caches: { verify: new Set<string>(), open: new Map<string, OpenResult>() },
  };
}

function eventRow(ev: VerifiedEvent, storedAt = 0): EventRow {
  const tags = readFactTags(ev)!;
  return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: tags.tierId, c: tags.counter, authored: false, storedAt };
}

function applyWrite(rows: { events: EventRow[]; parked: ParkedRow[] }, w: Write): { events: EventRow[]; parked: ParkedRow[] } {
  const events = new Map(rows.events.map((r) => [r.id, r]));
  const parked = new Map(rows.parked.map((r) => [r.id, r]));
  for (const id of w.events?.del ?? []) events.delete(id);
  for (const r of w.events?.put ?? []) events.set(r.id, r);
  for (const id of w.parked?.del ?? []) parked.delete(id);
  for (const r of w.parked?.put ?? []) parked.set(r.id, r);
  return { events: [...events.values()], parked: [...parked.values()] };
}

const verified = (wire: string): VerifiedEvent => verifySignedEvent(parseWire(wire))!;
const allEvents = (rows: { events: EventRow[]; parked: ParkedRow[] }): VerifiedEvent[] => [...rows.events, ...rows.parked].map((r) => verified(r.wire));

/** A comparable, order-free view of a snapshot. */
function view(snap: Snapshot) {
  const sorted = <T,>(m: ReadonlyMap<string, T>) => [...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    records: snap.records.map((r) => r.eventId),
    facts: sorted(snap.ledger.facts),
    status: sorted(snap.ledger.status),
    devices: sorted(snap.ledger.devices),
    conflicts: [...snap.ledger.conflicts].sort(),
    items: sorted(snap.model.items),
    deleted: [...snap.model.deleted].sort(),
    highWater: snap.highWater,
  };
}

describe('rebuild: the record chain fixed point', () => {
  it('resolves incoming candidates separately from a device seeded after version1', async () => {
    const s = scenario(); s.standardFamily();
    const previous = s.fx.recordEvents.at(-1)!;
    const version = (n: number) => s.fx.signAs('mum', { kind: 4464, created_at: previous.created_at + n, tags: [], content: JSON.stringify({ ...JSON.parse(previous.content), version: n }) });
    const v1 = version(1), v2 = version(2), v3 = version(3), v4 = version(4);
    const baseline = input(s, [], [v3]);
    expect((await rebuild({ ...baseline, candidateRecords: [v1, v2] }))!.records.map(r => r.eventId)).toEqual([v3.id]);
    expect((await rebuild({ ...input(s, [], [v3]), candidateRecords: [v1, v2, v4] }))!.records.map(r => r.eventId)).toEqual([v3.id, v4.id]);
    expect(baseline.seedRecords).toEqual([v3]);
  });
  it('returns null when there is no chain: no seed, or a seed the anchor did not sign', async () => {
    const s = scenario();
    s.standardFamily();
    expect(await rebuild(input(s, s.events, []))).toBeNull();
    const wrongAnchor = input(s, s.events, s.fx.recordEvents);
    expect(await rebuild({ ...wrongAnchor, anchor: s.fx.people.dad.pubkey })).toBeNull();
    expect(await rebuild({ ...wrongAnchor, familyId: 'ab'.repeat(16) })).toBeNull();
  });

  it('reaches v2 through a family fact readable under v1', async () => {
    const s = scenario();
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[1] } });
    const snap = (await rebuild(input(s, s.events, [s.fx.recordEvents[0]!])))!;
    expect(snap.records.map((r) => r.version)).toEqual([1, 2]);
    expect(snap.ledger.record.eventId).toBe(s.fx.recordEvents[1]!.id);
    // Without the family fact the device stays on v1.
    const without = (await rebuild(input(s, s.events.slice(0, -1), [s.fx.recordEvents[0]!])))!;
    expect(without.records.map((r) => r.version)).toEqual([1]);
  });

  it('takes more than one round: v3 sits under a tier readable only once v2 is known', async () => {
    const s = scenario();
    s.standardFamily();
    const v2 = s.fx.recordEvents[1]!;
    const v3 = s.fx.signAs('mum', { kind: 4464, created_at: 1_700_000_000, tags: [], content: JSON.stringify({ ...JSON.parse(v2.content), version: 3 }) });
    const f2 = s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: v2 } });
    const f3 = s.fact('mumPhone', 'mum', 'private', { type: 'family', item: '28'.repeat(16), op: 'create', set: { record: v3 } });
    const privateTier = s.fx.vaults.mum.tiers.private!;
    let calls = 0;
    const versionsAsked: number[] = [];
    const keys: RebuildInput['keys'] = async (r: FamilyRecord) => {
      calls++;
      versionsAsked.push(r.version);
      // mum's private tier opens only once the chain has reached v2.
      const keyFor: KeyLookup = (tierId, epoch) => (tierId === privateTier && r.version < 2 ? null : s.fx.keyFor(tierId, epoch));
      return { keyFor, tierIndex: s.fx.tierIndex };
    };
    for (const seed of ['a', 'b', 'c']) {
      calls = 0;
      versionsAsked.length = 0;
      const snap = (await rebuild(input(s, shuffled(s.events, seed), [s.fx.recordEvents[0]!], keys)))!;
      expect(snap.records.map((r) => r.version)).toEqual([1, 2, 3]);
      expect(versionsAsked).toEqual([1, 2, 3]);
      const familyFacts = 2;
      expect(calls).toBeLessThanOrEqual(familyFacts + 1);
    }
    // The v3 carrier alone is unreachable: it needs v2 first, and v2 has no carrier.
    const orphan = (await rebuild(input(s, s.events.filter((e) => e.id !== f2.id), [s.fx.recordEvents[0]!], keys)))!;
    expect(orphan.records.map((r) => r.version)).toEqual([1]);
    expect(f3.id).not.toBe(f2.id);
  });

  // spec 01 §3 "The accepted chain only grows"
  it('a device seeded at v2 stays at v2 when a family fact carries v1, and still extends to v3', async () => {
    const s = scenario();
    s.standardFamily();
    const v1 = s.fx.recordEvents[0]!;
    const v2 = s.fx.recordEvents[1]!;
    const v3 = s.fx.signAs('mum', { kind: 4464, created_at: 1_700_000_000, tags: [], content: JSON.stringify({ ...JSON.parse(v2.content), version: 3 }) });
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: v1 } });
    expect((await rebuild(input(s, s.events, [v2])))!.records.map((r) => r.version)).toEqual([2]);
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: '29'.repeat(16), op: 'create', set: { record: v3 } });
    expect((await rebuild(input(s, s.events, [v2])))!.records.map((r) => r.version)).toEqual([2, 3]);
  });

  it('highWater is the highest l among accepted facts, else 0', async () => {
    const stranger = newDeviceKey(insecureSeededRng('stranger-device'));
    const s = scenario({ stranger: { key: stranger, owner: 'sam' } });
    expect((await rebuild(input(s, [], s.fx.recordEvents)))!.highWater).toBe('0');
    s.standardFamily();
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'hello' } });
    // The stranger's fact has the highest l but its device is unknown, so it is not folded.
    const unbound = s.fact(stranger, 'sam', 'own', { type: 'entry', item: '0b'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'who' } });
    const snap = (await rebuild(input(s, s.events, s.fx.recordEvents)))!;
    expect(snap.ledger.status.get(unbound.id)).toEqual({ kind: 'parked', reason: 'unknown-device' });
    expect(snap.highWater).toBe(String(s.events.length - 1));
  });

  it('gives equal snapshots for the same events in any order', async () => {
    const s = scenario();
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[1] } });
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'a' } });
    s.batch('samPhone');
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0d'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'b' } });
    const chain = await Promise.all(['one', 'two', 'three'].map((seed) => rebuild(input(s, shuffled(s.events, seed), shuffled(s.fx.recordEvents, seed)))));
    const views = chain.map((x) => view(x!));
    expect(views[0]!.facts.length).toBeGreaterThan(5);
    expect(views[1]).toEqual(views[0]);
    expect(views[2]).toEqual(views[0]);
  });
});

describe('reconcile', () => {
  const SELF = '00'.repeat(32);

  it('moves an unknown-device event to events once its binding arrives, folded once', async () => {
    const s = scenario();
    s.selfBind('mumPhone');
    s.selfBind('dadPhone');
    const bind = s.bindChild('mumPhone', 'samPhone');
    const entry = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0e'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'den' } });
    const withoutBinding = s.events.filter((e) => e.id !== bind.id);

    // Everything starts in `events`; without the binding the sam phone's fact has to wait.
    let rows = { events: withoutBinding.map((e) => eventRow(e)), parked: [] as ParkedRow[] };
    const snap1 = (await rebuild(input(s, allEvents(rows), s.fx.recordEvents)))!;
    expect(snap1.ledger.status.get(entry.id)).toEqual({ kind: 'parked', reason: 'unknown-device' });
    const w1 = reconcile({ snapshot: snap1, rows, self: SELF, now: 1000 });
    expect(w1.events?.del).toEqual([entry.id]);
    expect(w1.parked?.put).toEqual([{ id: entry.id, wire: wireJson(entry), author: entry.pubkey, reason: 'parked:unknown-device', since: 1000, nextRetry: null }]);
    rows = applyWrite(rows, w1);
    expect(rows.events.some((r) => r.id === entry.id)).toBe(false);

    // The binding arrives; the parked fact is re-processed.
    rows = { ...rows, events: [...rows.events, eventRow(bind, 2000)] };
    const snap2 = (await rebuild(input(s, allEvents(rows), s.fx.recordEvents)))!;
    expect(snap2.ledger.status.get(entry.id)).toEqual({ kind: 'accepted' });
    const w2 = reconcile({ snapshot: snap2, rows, self: SELF, now: 3000 });
    expect(w2.parked?.del).toEqual([entry.id]);
    expect(w2.events?.put).toEqual([{ ...eventRow(entry), storedAt: 3000 }]);
    expect(w2.events?.del).toBeUndefined();
    rows = applyWrite(rows, w2);
    expect(rows.parked).toEqual([]);
    // Folded once: one accepted fact, one model item for it.
    expect([...snap2.ledger.facts.keys()].filter((id) => id === entry.id)).toHaveLength(1);
    expect([...snap2.model.items.values()].filter((i) => i.item === '0e'.repeat(16))).toHaveLength(1);
    // Nothing more to do.
    expect(reconcile({ snapshot: snap2, rows, self: SELF, now: 4000 })).toEqual({});
  });

  it('moves a beyond-cut fact out to parked when a removal arrives', async () => {
    const s = scenario();
    s.standardFamily();
    const kept = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0f'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'kept' } });
    s.batch('samPhone');
    const lost = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '10'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'lost' } });
    const before = [...s.events];
    const batchId = (await rebuild(input(s, before, s.fx.recordEvents)))!.ledger.chainFor(s.fx.devices.samPhone.pubkey, s.fx.people.sam.pubkey)[0]!.eventId;
    const removal = s.removeByIdentity('mumPhone', 'samPhone', 'mum', `1:${batchId}`);

    const rows = { events: s.events.map((e) => eventRow(e)), parked: [] as ParkedRow[] };
    const snap = (await rebuild(input(s, s.events, s.fx.recordEvents)))!;
    expect(snap.ledger.status.get(lost.id)).toEqual({ kind: 'beyond-cut' });
    const w = reconcile({ snapshot: snap, rows, self: SELF, now: 500 });
    expect(w.events?.del).toEqual([lost.id]);
    expect(w.parked?.put?.map((r) => [r.id, r.reason, r.since])).toEqual([[lost.id, 'beyond-cut', 500]]);
    expect(w.events?.del).not.toContain(kept.id);
    expect(w.events?.del).not.toContain(removal.id);

    // Facts this device authored stay in events whatever their status.
    const own = reconcile({ snapshot: snap, rows, self: s.fx.devices.samPhone.pubkey, now: 500 });
    expect(own).toEqual({});
  });

  it('moves a self-authored parked row back to events', async () => {
    const s = scenario();
    s.standardFamily();
    const mine = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '11'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'mine' } });
    const snap = (await rebuild(input(s, s.events, s.fx.recordEvents)))!;
    const parked: ParkedRow = { id: mine.id, wire: wireJson(mine), author: mine.pubkey, reason: 'parked:no-key', since: 1, nextRetry: null };
    const w = reconcile({ snapshot: snap, rows: { events: [], parked: [parked] }, self: mine.pubkey, now: 9 });
    expect(w.events?.put?.[0]).toMatchObject({ id: mine.id, authored: true, storedAt: 9 });
    expect(w.parked?.del).toEqual([mine.id]);
  });

  // Synthetic snapshots for the caps: reconcile reads only the ledger's statuses, bindings and conflicts.
  const fakeSnapshot = (status: Map<string, FactStatus>, bound: readonly string[] = []): Snapshot =>
    ({ ledger: { status, devices: new Map(bound.map((d) => [d, { device: d, cut: null, cuts: [] }])), conflicts: new Set<string>(), facts: new Map(), record: { guardians: [], children: [], devices: {} } }, model: { acceptedFactIds: new Set<string>() } }) as unknown as Snapshot;
  const parkedRow = (id: string, author: string, since: number, reason = 'parked:no-key'): ParkedRow => ({ id, wire: '{}', author, reason, since, nextRetry: null });
  const idOf = (n: number) => n.toString(16).padStart(64, '0');
  const authorOf = (n: number) => `a${n.toString(16).padStart(63, '0')}`;
  const noKey: FactStatus = { kind: 'parked', reason: 'no-key' };

  // spec 05 §6 step 3: the caps and the 30-day drop apply only to authors not bound in the settled ledger.
  it("caps an unbound author's parked rows at 1,000, dropping the oldest", () => {
    const rows: ParkedRow[] = [];
    const status = new Map<string, FactStatus>();
    for (let i = 0; i < 1005; i++) {
      // since runs backwards through the ids, so the oldest are the highest ids.
      const r = parkedRow(idOf(i), authorOf(1), 5000 - i);
      rows.push(r);
      status.set(r.id, noKey);
    }
    const other = parkedRow(idOf(5000), authorOf(2), 1);
    rows.push(other);
    status.set(other.id, noKey);
    const w = reconcile({ snapshot: fakeSnapshot(status), rows: { events: [], parked: rows }, self: SELF, now: 6000 });
    expect(w.parked?.put).toBeUndefined();
    expect(w.parked?.del).toEqual([1000, 1001, 1002, 1003, 1004].map(idOf).sort());
  });

  it("caps unbound authors' parked rows at 10,000 in all, dropping the oldest", () => {
    const rows: ParkedRow[] = [];
    const status = new Map<string, FactStatus>();
    // 11 authors with 950 rows each is 10,450 rows; none is over its own cap.
    for (let a = 0; a < 11; a++) {
      for (let i = 0; i < 950; i++) {
        const n = a * 950 + i;
        const r = parkedRow(idOf(n), authorOf(a), n + 1);
        rows.push(r);
        status.set(r.id, noKey);
      }
    }
    const w = reconcile({ snapshot: fakeSnapshot(status), rows: { events: [], parked: rows }, self: SELF, now: 20_000 });
    expect(w.parked?.del).toHaveLength(450);
    expect(w.parked?.del).toEqual(Array.from({ length: 450 }, (_, n) => idOf(n)).sort());
  });

  describe('8 MiB of unbound parked rows in all (spec 05 §6 step 3)', () => {
    const big = (id: string, author: string, since: number): ParkedRow => ({ ...parkedRow(id, author, since), wire: 'x'.repeat(262_144 + 200) });
    const statuses = (rows: ParkedRow[]) => new Map<string, FactStatus>(rows.map((r) => [r.id, noKey]));
    it('the sequence that stopped a source: about 125 facts of 262,144 characters keep the newest 8 MiB, the oldest dropped first', () => {
      const rows = Array.from({ length: 125 }, (_, i) => big(idOf(i), authorOf(i), 1000 + i));
      const w = reconcile({ snapshot: fakeSnapshot(statuses(rows)), rows: { events: [], parked: rows }, self: SELF, now: 2000 });
      const gone = new Set(w.parked!.del!), kept = rows.filter((r) => !gone.has(r.id));
      expect(kept.reduce((sum, r) => sum + r.wire.length, 0)).toBeLessThanOrEqual(8 * 1024 * 1024);
      expect(kept).toHaveLength(31);
      expect(kept.map((r) => r.id)).toEqual(rows.slice(-31).map((r) => r.id));
    });
    it('counts the bytes, not the characters', () => {
      const wide = (id: string, since: number): ParkedRow => ({ ...parkedRow(id, authorOf(1), since), wire: '€'.repeat(1024 * 1024) });
      const rows = [wide(idOf(1), 1), wide(idOf(2), 2), wide(idOf(3), 3)];
      expect(reconcile({ snapshot: fakeSnapshot(statuses(rows)), rows: { events: [], parked: rows }, self: SELF, now: 10 }).parked?.del).toEqual([idOf(1)]);
    });
    it('does not touch the rows of a device the record lists: they keep the row caps alone', () => {
      const rows = Array.from({ length: 125 }, (_, i) => big(idOf(i), authorOf(1), i));
      const base = fakeSnapshot(statuses(rows));
      const snapshot = { ...base, ledger: { ...base.ledger, record: { guardians: [{ pubkey: 'mum' }], children: [], devices: { mum: [authorOf(1)] } } } } as unknown as Snapshot;
      expect(reconcile({ snapshot, rows: { events: [], parked: rows }, self: SELF, now: 200 }).parked).toBeUndefined();
      // A device listed under someone the record no longer has is outside the policy, as it is outside the finite receive's.
      const stale = { ...base, ledger: { ...base.ledger, record: { guardians: [], children: [], devices: { gone: [authorOf(1)] } } } } as unknown as Snapshot;
      expect(reconcile({ snapshot: stale, rows: { events: [], parked: rows }, self: SELF, now: 200 }).parked?.del?.length).toBeGreaterThan(0);
    });
    it('does not touch rows under the cap, a bound device’s or an imported row', () => {
      const under = [big(idOf(1), authorOf(1), 1), big(idOf(2), authorOf(1), 2)];
      expect(reconcile({ snapshot: fakeSnapshot(statuses(under)), rows: { events: [], parked: under }, self: SELF, now: 10 }).parked).toBeUndefined();
      const bound = Array.from({ length: 125 }, (_, i) => big(idOf(i), authorOf(1), i));
      const snapshot = { ...fakeSnapshot(statuses(bound)), ledger: { ...fakeSnapshot(statuses(bound)).ledger, devices: new Map([[authorOf(1), { cut: null, cuts: [] }]]) } } as unknown as Snapshot;
      expect(reconcile({ snapshot, rows: { events: [], parked: bound }, self: SELF, now: 200 }).parked).toBeUndefined();
      const imported = bound.map((r): ParkedRow => ({ ...r, imported: true }));
      expect(reconcile({ snapshot: fakeSnapshot(statuses(imported)), rows: { events: [], parked: imported }, self: SELF, now: 200 }).parked).toBeUndefined();
    });
  });

  describe('8 MiB of a cut device\'s parked rows in all (spec 05 §6 step 3)', () => {
    const big = (id: string, author: string, since: number, reason = 'parked:newer-version'): ParkedRow => ({ ...parkedRow(id, author, since, reason), wire: 'x'.repeat(262_144 + 200) });
    const cutSnapshot = (rows: ParkedRow[], cuts: Record<string, { cut: string | null; cuts: unknown[] }>) => {
      const base = fakeSnapshot(new Map<string, FactStatus>(rows.map((r) => [r.id, noKey])));
      return { ...base, ledger: { ...base.ledger, devices: new Map(Object.entries(cuts)) } } as unknown as Snapshot;
    };
    it('keeps the oldest 8 MiB whatever the reason, across every cut device, and drops the newest', () => {
      const rows = Array.from({ length: 135 }, (_, i) => big(idOf(i), authorOf(i % 3), 1000 + i, ['parked:newer-version', 'parked:no-key', 'beyond-cut'][i % 3]));
      const snapshot = cutSnapshot(rows, { [authorOf(0)]: { cut: '1:x', cuts: [] }, [authorOf(1)]: { cut: null, cuts: [{ cut: '0', by: 'identity' }] }, [authorOf(2)]: { cut: '2:y', cuts: [{ cut: '2:y', by: 'device' }] } });
      const gone = new Set(reconcile({ snapshot, rows: { events: [], parked: rows }, self: SELF, now: 90_000_000 }).parked!.del!);
      const kept = rows.filter((r) => !gone.has(r.id));
      expect(kept.map((r) => r.id)).toEqual(rows.slice(0, 31).map((r) => r.id));
      expect(kept.reduce((sum, r) => sum + r.wire.length, 0)).toBeLessThanOrEqual(8 * 1024 * 1024);
    });
    it('leaves alone a device with no cut, this device, an imported row, and rows under the cap', () => {
      const rows = Array.from({ length: 125 }, (_, i) => big(idOf(i), authorOf(1), i));
      expect(reconcile({ snapshot: cutSnapshot(rows, { [authorOf(1)]: { cut: null, cuts: [] } }), rows: { events: [], parked: rows }, self: SELF, now: 200 }).parked?.del).toBeUndefined();
      const cut = { [authorOf(1)]: { cut: '1:x', cuts: [] } };
      const imported = rows.map((r): ParkedRow => ({ ...r, imported: true }));
      expect(reconcile({ snapshot: cutSnapshot(imported, cut), rows: { events: [], parked: imported }, self: SELF, now: 200 }).parked?.del).toBeUndefined();
      const few = rows.slice(0, 31);
      expect(reconcile({ snapshot: cutSnapshot(few, cut), rows: { events: [], parked: few }, self: SELF, now: 200 }).parked?.del).toBeUndefined();
      const own = rows.map((r): ParkedRow => ({ ...r, reason: 'x' }));
      expect(reconcile({ snapshot: { ...cutSnapshot(own, cut), ledger: { ...cutSnapshot(own, cut).ledger, status: new Map() } } as unknown as Snapshot, rows: { events: [], parked: own }, self: authorOf(1), now: 200 }).parked?.del).toBeUndefined();
    });
  });

  it("never caps a bound device's rows: 1,500 no-key rows are all kept, and they leave the total cap's count", () => {
    const rows: ParkedRow[] = [];
    const status = new Map<string, FactStatus>();
    const bound = authorOf(7);
    for (let i = 0; i < 1500; i++) {
      const r = parkedRow(idOf(i), bound, 100 + i);
      rows.push(r);
      status.set(r.id, noKey);
    }
    // 10,000 unbound rows on top: within the total once the bound device's rows are left out.
    for (let a = 0; a < 10; a++) {
      for (let i = 0; i < 1000; i++) {
        const r = parkedRow(idOf(10_000 + a * 1000 + i), authorOf(100 + a), 5000 + i, 'parked:unknown-device');
        rows.push(r);
        status.set(r.id, { kind: 'parked', reason: 'unknown-device' });
      }
    }
    const w = reconcile({ snapshot: fakeSnapshot(status, [bound]), rows: { events: [], parked: rows }, self: SELF, now: 100 + 60 * 86_400 });
    // Sixty days on, the bound device's rows still wait; only the unbound rows age out.
    expect(w.parked?.del).toEqual(rows.filter((r) => r.author !== bound).map((r) => r.id).sort());
    expect(reconcile({ snapshot: fakeSnapshot(status, [bound]), rows: { events: [], parked: rows }, self: SELF, now: 6000 })).toEqual({});
  });

  it('never caps or ages out rows imported from an export: 1,500 of an unbound author, 31 days old, are all kept (spec 05 §6 step 3)', () => {
    const rows: ParkedRow[] = [];
    const status = new Map<string, FactStatus>();
    const now = 100 + 31 * 86_400;
    for (let i = 0; i < 1500; i++) {
      const r = { ...parkedRow(idOf(i), authorOf(3), 100 + i, 'parked:unknown-device'), imported: true };
      rows.push(r);
      status.set(r.id, { kind: 'parked', reason: 'unknown-device' });
    }
    // The same author's rows that came from elsewhere still age out, and are counted without the imported ones.
    const live = parkedRow(idOf(5000), authorOf(3), 100, 'parked:unknown-device');
    rows.push(live);
    status.set(live.id, { kind: 'parked', reason: 'unknown-device' });
    expect(reconcile({ snapshot: fakeSnapshot(status), rows: { events: [], parked: rows }, self: SELF, now })).toEqual({ parked: { del: [live.id] } });
  });

  it('the imported mark moves with a row between events and parked', async () => {
    const s = scenario();
    s.standardFamily();
    const entry = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '13'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
    const out = reconcile({ snapshot: fakeSnapshot(new Map([[entry.id, { kind: 'parked', reason: 'unknown-device' }]])), rows: { events: [{ ...eventRow(entry), imported: true }], parked: [] }, self: SELF, now: 5 });
    expect(out.parked?.put).toEqual([expect.objectContaining({ id: entry.id, imported: true })]);
    const back = reconcile({ snapshot: fakeSnapshot(new Map([[entry.id, { kind: 'accepted' }]])), rows: { events: [], parked: out.parked!.put! }, self: SELF, now: 6 });
    expect(back.events?.put).toEqual([expect.objectContaining({ id: entry.id, imported: true })]);
  });

  it('counts a newly parked row of an unbound author against the cap, and does not touch deleted', async () => {
    const s = scenario();
    s.standardFamily();
    // 1,000 old parked rows from sam's phone, then one event from the same author that has to be parked now; the
    // synthetic ledger has no bindings, so the author counts as unbound.
    const entry = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '12'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
    const status = new Map<string, FactStatus>([[entry.id, { kind: 'parked', reason: 'unknown-device' }]]);
    const rows: ParkedRow[] = [];
    for (let i = 0; i < 1000; i++) {
      const r = parkedRow(idOf(i), entry.pubkey, 100 + i, 'parked:unknown-device');
      rows.push(r);
      status.set(r.id, { kind: 'parked', reason: 'unknown-device' });
    }
    // The new row (since = now) is the newest, so the oldest existing row is the one dropped.
    const now = 100 + 1000;
    const w = reconcile({ snapshot: fakeSnapshot(status), rows: { events: [eventRow(entry)], parked: rows }, self: SELF, now });
    expect(w.parked?.del).toEqual([idOf(0)]);
    expect(w.parked?.put?.map((r) => r.id)).toEqual([entry.id]);
    expect(w).not.toHaveProperty('deleted');
  });

  it("drops an unbound author's rows after 30 days whatever stopped them, and never a bound device's", () => {
    const now = 10_000_000;
    const day30 = 30 * 86_400;
    const reasons: [string, FactStatus][] = [
      ['parked:unknown-device', { kind: 'parked', reason: 'unknown-device' }],
      ['parked:no-key', noKey],
      ['refused:sequence:jump', { kind: 'refused', reason: 'sequence:jump' }],
      ['beyond-cut', { kind: 'beyond-cut' }],
      ['parked:newer-version', { kind: 'parked', reason: 'newer-version' }],
    ];
    const rows: ParkedRow[] = [];
    const status = new Map<string, FactStatus>();
    const stranger = authorOf(1);
    const bound = authorOf(2);
    reasons.forEach(([reason, st], i) => {
      for (const [author, since, tag] of [[stranger, now - day30 - 1, 1], [stranger, now - day30, 2], [bound, now - day30 - 1, 3]] as const) {
        const r = parkedRow(idOf(i * 16 + tag), author, since, reason);
        rows.push(r);
        status.set(r.id, st);
      }
    });
    const w = reconcile({ snapshot: fakeSnapshot(status, [bound]), rows: { events: [], parked: rows }, self: SELF, now });
    expect(w).toEqual({ parked: { del: reasons.map((_, i) => idOf(i * 16 + 1)).sort() } });
  });

  it("a stranger's fact under a random `v` parks as no-key and ages out after 30 days", async () => {
    const s = scenario();
    s.standardFamily();
    const rng = insecureSeededRng('stranger-junk');
    const stranger = newDeviceKey(rng);
    const root = '5a'.repeat(32);
    const junk = sealFact({
      key: stranger,
      tierId: '5b'.repeat(16),
      epochId: epochId(1, root),
      tierKey: new Uint8Array(32).fill(9),
      content: { v: 1, l: '1', type: 'entry', item: '5c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'junk' } },
      counter: 1,
      createdAt: 1_700_000_000,
      rng,
    });
    const snap = (await rebuild(input(s, [...s.events, junk], s.fx.recordEvents)))!;
    expect(snap.ledger.status.get(junk.id)).toEqual(noKey);
    const since = 1_000_000;
    const parked = [parkedRow(junk.id, stranger.pubkey, since)];
    expect(reconcile({ snapshot: snap, rows: { events: [], parked }, self: SELF, now: since + 30 * 86_400 })).toEqual({});
    expect(reconcile({ snapshot: snap, rows: { events: [], parked }, self: SELF, now: since + 30 * 86_400 + 1 })).toEqual({ parked: { del: [junk.id] } });
  });

  it('refreshes the reason of a row that stays parked, keeping its since', () => {
    const row = parkedRow('06'.repeat(32), authorOf(1), 42, 'parked:unknown-device');
    const status = new Map<string, FactStatus>([[row.id, { kind: 'parked', reason: 'binding-conflict' }]]);
    const w = reconcile({ snapshot: fakeSnapshot(status), rows: { events: [], parked: [row] }, self: SELF, now: 100 });
    expect(w).toEqual({ parked: { put: [{ ...row, reason: 'parked:binding-conflict' }] } });
  });

  it('leaves rows the ledger has no status for where they are', () => {
    const rows = { events: [{ id: '07'.repeat(32), wire: '{}', kind: 1059, author: authorOf(1), v: null, c: null, authored: false, storedAt: 0 }], parked: [] };
    expect(reconcile({ snapshot: fakeSnapshot(new Map()), rows, self: SELF, now: 1 })).toEqual({});
  });
});

// spec 05 §7: rebuild hands the erased facts to the ledger as sequence predecessors.
describe('rebuild with erased facts', () => {
  it('a fact below an erased far-ahead one keeps its refusal', async () => {
    const s = scenario();
    s.standardFamily();
    const dad = s.fx.devices.dadPhone;
    const c = Math.max(...s.events.filter((e) => e.pubkey === dad.pubkey).map((e) => readFactTags(e)!.counter));
    const base = (await rebuild(input(s, s.events, s.fx.recordEvents)))!;
    const L = [...base.ledger.facts.values()].filter((f) => f.author === dad.pubkey).map((f) => BigInt(f.l)).reduce((x, y) => (x > y ? x : y));
    const far = s.fx.sealWith(dad, 'dad', 'family', { l: (L + 2n ** 32n).toString(), type: 'entry', item: '42'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'far' } }, c + 1);
    const low = s.fx.sealWith(dad, 'dad', 'family', { l: (L + 1n).toString(), type: 'entry', item: '43'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'low' } }, c + 2);
    const erased = [{ id: far.id, author: dad.pubkey, c: c + 1, l: (L + 2n ** 32n).toString() }];
    const snap = (await rebuild({ ...input(s, [...s.events, low], s.fx.recordEvents), erased }))!;
    expect(snap.ledger.status.get(low.id)).toEqual({ kind: 'refused', reason: 'sequence:not-increasing' });
    expect((await rebuild(input(s, [...s.events, low], s.fx.recordEvents)))!.ledger.status.get(low.id)).toEqual({ kind: 'accepted' });
  });
});
