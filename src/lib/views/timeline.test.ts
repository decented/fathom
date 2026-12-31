import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId, snapshotOf, utc, withCreatedAt } from '../../../test/fixtures/views';
import { localParts } from './time';
import { timeline } from './timeline';

function build() {
  const s = scenario();
  s.standardFamily();
  return { s, mum: s.fx.people.mum.pubkey, sam: s.fx.people.sam.pubkey };
}

describe('timeline (spec 10 §1)', () => {
  it('groups by month newest first and orders inside a month by l, newest first', () => {
    const { s, mum } = build();
    const e1 = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: { date: '2026-09-30', mode: 'write', text: 'sept' } });
    const e2 = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(2), op: 'create', set: { date: '2026-10-03', mode: 'write', text: 'oct a' } });
    const e3 = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(3), op: 'create', set: { date: '2026-10-01', mode: 'write', text: 'oct b' } });
    const snap = withCreatedAt(snapshotOf(s), { [e1.id]: 1, [e2.id]: 2, [e3.id]: 3 });
    const months = timeline(snap, mum);
    expect(months.map((m) => m.month)).toEqual(['2026-10', '2026-09']);
    expect(months[0]!.items.map((i) => (i.kind === 'entry' ? i.title : ''))).toEqual(['oct b', 'oct a']);
  });

  it('shows an edited entry once, as edited, with its earlier versions', () => {
    const { s, mum } = build();
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: { date: '2026-10-03', mode: 'write', text: 'v1' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'edit', set: { text: 'v2' } });
    const items = timeline(snapshotOf(s), mum).flatMap((m) => m.items);
    expect(items).toHaveLength(1);
    const e = items[0]!;
    expect(e).toMatchObject({ kind: 'entry', edited: true, title: 'v2' });
    expect(e.kind === 'entry' && e.earlier.map((r) => r.factId)).toEqual([c.id]);
  });

  it('shows projects started, done and archived, and to-dos ticked with the entry that ticked them', () => {
    const { s, mum } = build();
    const p = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'edit', set: { description: 'not a status change' } });
    const d = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'edit', set: { status: 'done' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'edit', set: { status: 'active' } });
    const a = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'edit', set: { status: 'archived' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(2), op: 'create', set: { title: 'Glue', owner: mum, deadline: { kind: 'none' } } });
    const tick = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(2), op: 'tick', cites: [itemId(9)] });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(3), op: 'create', set: { title: 'Not done', owner: mum, deadline: { kind: 'none' } } });
    const snap = withCreatedAt(snapshotOf(s), { [p.id]: utc(2026, 10, 2), [d.id]: utc(2026, 10, 5), [a.id]: utc(2026, 11, 1), [tick.id]: utc(2026, 11, 2) });
    const months = timeline(snap, mum, {}, 'UTC');
    expect(months.map((m) => m.month)).toEqual(['2026-11', '2026-10']);
    const kinds = (m: number) => months[m]!.items.map((i) => [i.kind, i.kind === 'project' ? i.event : i.kind === 'todo' ? i.citedEntryId : null]);
    expect(kinds(0)).toEqual([
      ['todo', itemId(9)],
      ['project', 'archived'],
    ]);
    expect(kinds(1)).toEqual([
      ['project', 'done'],
      ['project', 'started'],
    ]);
  });

  it('shows facts whose signed time is past the dates there are, beside the ordinary ones (spec 05 §3: a display hint only)', () => {
    const { s, mum } = build();
    const p = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(2), op: 'create', set: { title: 'Glue', owner: mum, deadline: { kind: 'none' } } });
    const tick = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(2), op: 'tick' });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(3), op: 'create', set: { date: '2026-10-01', mode: 'write', text: 'gone' } });
    const tomb = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(3), op: 'tombstone' });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(4), op: 'create', set: { date: '2026-10-03', mode: 'write', text: 'ordinary' } });
    const snap = withCreatedAt(snapshotOf(s), { [p.id]: 1e15, [tick.id]: 1e15, [tomb.id]: 1e15 });
    for (const tz of ['UTC', 'Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      const months = timeline(snap, mum, {}, tz);
      expect(months.map((m) => [m.month, m.items.map((i) => i.kind).sort()]), tz).toEqual([['9999-12', ['project', 'removed', 'todo']], ['2026-10', ['entry']]]);
    }
  });

  it('a project re-issued by a share keeps its start and its done date: started in March, done in May, shared in June (spec 08 §4, 10 §1)', () => {
    const { s, mum } = build();
    const mar = utc(2023, 3, 10);
    const may = utc(2023, 5, 20);
    const jun = utc(2023, 6, 15);
    // The scenario signs at 1_700_000_000 (Nov 2023), so the times are earlier. What a share writes (08 §4): a create under `family` carrying the original times, and a purge of the old events.
    const c = s.fact('mumPhone', 'mum', 'family', {
      type: 'project',
      item: itemId(1),
      op: 'create',
      set: { title: 'Bridge', owner: mum, status: 'done', deadline: { kind: 'none' }, shared: true, started_at: mar, status_at: [{ status: 'done', at: may }] },
    });
    const snap = withCreatedAt(snapshotOf(s), { [c.id]: jun });
    const items = timeline(snap, mum, {}, 'UTC').flatMap((m) => m.items.map((i) => [m.month, i.kind, i.kind === 'project' ? i.event : null, i.date]));
    expect(items).toEqual([
      ['2023-05', 'project', 'done', '2023-05-20'],
      ['2023-03', 'project', 'started', '2023-03-10'],
    ]);
  });

  it('a carried start and status times date their rows; an edit after the create is dated by its own signed time', () => {
    const { s, mum } = build();
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'B', owner: mum, status: 'active', deadline: { kind: 'none' }, started_at: utc(2023, 1, 2), status_at: [{ status: 'archived', at: utc(2023, 2, 3) }] } });
    const d = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'edit', set: { status: 'done' } });
    const snap = withCreatedAt(snapshotOf(s), { [c.id]: utc(2023, 6, 1), [d.id]: utc(2023, 7, 1) });
    const rows = timeline(snap, mum, {}, 'UTC').flatMap((m) => m.items.map((i) => [i.kind === 'project' ? i.event : null, i.date]));
    expect(rows).toEqual([
      ['done', '2023-07-01'],
      ['archived', '2023-02-03'],
      ['started', '2023-01-02'],
    ]);
  });

  describe('the carried times are advisory (spec 06 §4 project row, 10 §1)', () => {
    const base = { title: 'B', owner: '', status: 'done', deadline: { kind: 'none' } };
    const rows = (snap: ReturnType<typeof snapshotOf>, mum: string) =>
      timeline(snap, mum, {}, 'UTC').flatMap((m) => m.items.flatMap((i) => (i.kind === 'project' ? [[i.event, i.date]] : [])));

    it('a create and an edit carrying late or malformed values both stand; the timeline clamps a late time to the fact\'s own and ignores a malformed one', () => {
      const { s, mum } = build();
      const set = { ...base, owner: mum, started_at: utc(2024, 1, 1), status_at: [{ status: 'done', at: utc(2024, 2, 2) }, { status: 'archived', at: 'x' }, 7, { status: 'active', at: 5 }, { status: 'done', at: 0 }] };
      const c = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set });
      const e = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'edit', set: { status: 'archived', started_at: utc(2020, 1, 1), status_at: 'junk' } });
      const snap = withCreatedAt(snapshotOf(s), { [c.id]: utc(2023, 6, 1), [e.id]: utc(2023, 7, 1) });
      expect(snap.ledger.facts.has(c.id) && snap.ledger.facts.has(e.id)).toBe(true);
      expect(snap.model.items.get(`${mum}|${itemId(1)}|project`)?.result.state?.fields.status).toBe('archived'); // the edit stood
      expect(rows(snap, mum)).toEqual([
        ['archived', '2023-07-01'], // the edit's keys are not read; its status is
        ['done', '2023-06-01'], // late: the create's own time
        ['started', '2023-06-01'], // late: the create's own time
      ]);
    });

    it('a malformed started_at falls back to the create\'s own time, and an earlier one is kept', () => {
      const { s, mum } = build();
      const odd = [0, -1, 'x', 1.5];
      const fs = [...odd, utc(2023, 2, 2)].map((v, i) => s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(i + 1), op: 'create', set: { ...base, owner: mum, started_at: v } }));
      const snap = withCreatedAt(snapshotOf(s), Object.fromEntries(fs.map((f) => [f.id, utc(2023, 6, 1)])));
      const dates = timeline(snap, mum, {}, 'UTC').flatMap((m) => m.items.map((i) => i.date));
      expect(dates.filter((d) => d === '2023-06-01')).toHaveLength(4);
      expect(dates.filter((d) => d === '2023-02-02')).toHaveLength(1);
    });

    it('reads at most 100 status times of a create', () => {
      const { s, mum } = build();
      const c = s.fact('mumPhone', 'mum', 'private', {
        type: 'project',
        item: itemId(1),
        op: 'create',
        set: { ...base, owner: mum, status_at: Array.from({ length: 150 }, (_, i) => ({ status: 'done', at: utc(2023, 1, 1) + i })) },
      });
      const snap = withCreatedAt(snapshotOf(s), { [c.id]: utc(2023, 6, 1) });
      expect(rows(snap, mum)).toHaveLength(101);
    });
  });

  it("dates a re-issued tick by its `at`, not its signed time (spec 06 §4, 08 §4)", () => {
    const { s, mum } = build();
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(2), op: 'create', set: { title: 'Glue', owner: mum, deadline: { kind: 'none' } } });
    const tick = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(2), op: 'tick', at: 1_699_000_000 }); // 2023-11-03, before the scenario's signed time
    const snap = withCreatedAt(snapshotOf(s), { [tick.id]: utc(2026, 11, 2) });
    const item = timeline(snap, mum, {}, 'UTC')[0]!.items[0]!;
    expect([item.kind, item.date]).toEqual(['todo', '2023-11-03']);
  });

  it("uses the viewer's zone for the date of a fact", () => {
    const { s, mum } = build();
    const p = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'B', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    const snap = withCreatedAt(snapshotOf(s), { [p.id]: utc(2026, 10, 31, 23, 30) });
    expect(timeline(snap, mum, {}, 'UTC')[0]!.month).toBe('2026-10');
    expect(timeline(snap, mum, {}, 'Pacific/Auckland')[0]!.month).toBe('2026-11');
  });

  it('shows a deleted item as removed, at the tombstone, and hides the item itself', () => {
    const { s, sam } = build();
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: itemId(1), op: 'create', set: { date: '2026-10-03', mode: 'write', text: 'bad day' } });
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: itemId(2), op: 'create', set: { date: '2026-10-04', mode: 'write', text: 'kept' } });
    const t = s.fact('mumPhone', 'sam', 'own', { type: 'entry', item: itemId(1), op: 'tombstone' });
    const snap = withCreatedAt(snapshotOf(s), { [t.id]: utc(2026, 10, 20) });
    const items = timeline(snap, sam, {}, 'UTC').flatMap((m) => m.items);
    expect(items.map((i) => i.kind)).toEqual(['removed', 'entry']);
    const removed = items[0]!;
    expect(removed).toMatchObject({ kind: 'removed', id: itemId(1), itemType: 'entry', date: '2026-10-20', l: snap.ledger.facts.get(t.id)!.l });
    expect(items.some((i) => i.kind === 'entry' && i.title === 'bad day')).toBe(false);
  });

  it('marks confirmation from the batch that covers the fact', () => {
    const { s, mum } = build();
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: { date: '2026-10-03', mode: 'write', text: 'covered' } });
    s.batch('mumPhone');
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(2), op: 'create', set: { date: '2026-10-04', mode: 'write', text: 'waiting' } });
    const items = timeline(snapshotOf(s), mum).flatMap((m) => m.items);
    expect(items.map((i) => [i.kind === 'entry' ? i.title : '', i.confirmation])).toEqual([
      ['waiting', 'not-yet-confirmed'],
      ['covered', 'confirmed'],
    ]);
  });

  it('filters by project, kind and date range, and only shows the person asked for', () => {
    const { s, mum, sam } = build();
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: { date: '2026-10-03', mode: 'write', text: 'linked', project_ids: [itemId(50)] } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(2), op: 'create', set: { date: '2026-11-03', mode: 'write', text: 'later' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(50), op: 'create', set: { title: 'P', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: itemId(3), op: 'create', set: { date: '2026-10-03', mode: 'write', text: 'sam' } });
    const snap = snapshotOf(s);
    const all = (f = {}) => timeline(snap, mum, f, 'UTC').flatMap((m) => m.items);
    expect(all()).toHaveLength(3);
    expect(all({ kinds: ['entry'] }).map((i) => i.kind)).toEqual(['entry', 'entry']);
    expect(all({ projectId: itemId(50) }).map((i) => i.kind).sort()).toEqual(['entry', 'project']);
    expect(all({ from: '2026-11-01' }).map((i) => (i.kind === 'entry' ? i.title : ''))).toEqual(['later']);
    expect(all({ to: '2026-10-31', kinds: ['entry'] })).toHaveLength(1);
    expect(timeline(snap, sam, {}, 'UTC').flatMap((m) => m.items)).toHaveLength(1);
  });
});

describe('localParts', () => {
  it('gives a date in the years 0001 to 9999 for any number, in any zone', () => {
    for (const tz of ['UTC', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Etc/GMT+12', 'No/Such_Zone']) {
      for (const sec of [8.64e12, 1e15, Number.MAX_SAFE_INTEGER, Infinity]) expect(localParts(sec, tz).date, `${tz} ${sec}`).toMatch(/^9999-12-(29|30)$/);
      for (const sec of [-8.64e12, -1e15, -Number.MAX_SAFE_INTEGER, -Infinity]) expect(localParts(sec, tz).date, `${tz} ${sec}`).toMatch(/^0001-01-0[12]$/);
      expect(localParts(NaN, tz)).toEqual(localParts(0, tz));
    }
    expect(localParts(utc(2026, 10, 3), 'UTC')).toEqual({ date: '2026-10-03', time: '12:00' });
  });
});
