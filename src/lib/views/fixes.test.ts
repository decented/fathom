import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId, snapshotOf, utc, withL } from '../../../test/fixtures/views';
import { batchDue } from '../core';
import { logStream } from './entries';
import { projects } from './projects';
import { syncPanel } from './sync';
import { timeline } from './timeline';
import { today } from './today';
import { todos } from './todos';

const clock = { nowSec: utc(2026, 10, 15), tz: 'UTC' };
function family() {
  const s = scenario();
  s.standardFamily();
  return s;
}

describe('ties on l break by the event id (spec 03 §6)', () => {
  it('orders entries, to-dos, projects and timeline items with equal l by event id', () => {
    const s = family();
    const mum = s.fx.people.mum.pubkey;
    const e = [1, 2].map((n) => s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(n === 1 ? 2 : 1), op: 'create', set: { date: '2026-10-15', mode: 'write', text: `e${n}` } }));
    const t = [1, 2].map((n) => s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(n === 1 ? 12 : 11), op: 'create', set: { title: `t${n}`, owner: mum, deadline: { kind: 'none' } } }));
    const p = [1, 2].map((n) => s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(n === 1 ? 22 : 21), op: 'create', set: { title: `p${n}`, owner: mum, status: 'active', deadline: { kind: 'none' } } }));
    // Item ids run opposite to the event ids' order on purpose: the item id must not decide.
    const [eLo, eHi] = e[0]!.id < e[1]!.id ? [e[0]!, e[1]!] : [e[1]!, e[0]!];
    const [tLo, tHi] = t[0]!.id < t[1]!.id ? [t[0]!, t[1]!] : [t[1]!, t[0]!];
    const [pLo, pHi] = p[0]!.id < p[1]!.id ? [p[0]!, p[1]!] : [p[1]!, p[0]!];
    const snap = withL(snapshotOf(s), { [eLo.id]: '500', [eHi.id]: '500', [tLo.id]: '500', [tHi.id]: '500', [pLo.id]: '500', [pHi.id]: '500' });
    const text = (f: { id: string }, rows: { factId: string; title: string }[]) => rows.find((r) => r.factId === f.id)!.title;
    const log = logStream(snap, { person: mum }, mum).flatMap((g) => g.entries);
    expect(log.map((r) => r.factId)).toEqual([eHi.id, eLo.id]); // newest first: the higher id
    expect(text(eHi, log)).toBeDefined();
    expect(todos(snap, mum, clock, mum).none.map((r) => r.factId)).toEqual([tLo.id, tHi.id]); // oldest first
    expect(projects(snap, mum, mum).map((r) => r.lastActivityFactId)).toEqual([pHi.id, pLo.id]); // most recent first
    const months = timeline(snap, mum, { kinds: ['entry'] }, 'UTC');
    expect(months[0]!.items.map((i) => i.factId)).toEqual([eHi.id, eLo.id]);
  });
});

describe('links to deleted projects disappear (spec 08 §2)', () => {
  it('drops them from entry rows, the timeline and to-do rows, but keeps links to projects not held yet', () => {
    const s = family();
    const mum = s.fx.people.mum.pubkey;
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'P', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(2), op: 'create', set: { title: 'Q', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(10), op: 'create', set: { date: '2026-10-15', mode: 'write', text: 'x', project_ids: [itemId(1), itemId(2), itemId(3)] } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(20), op: 'create', set: { title: 'T', owner: mum, deadline: { kind: 'none' }, project_id: itemId(1) } });
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'tombstone' });
    const snap = snapshotOf(s);
    expect(logStream(snap, { person: mum }, mum)[0]!.entries[0]!.projectIds).toEqual([itemId(2), itemId(3)]);
    expect(logStream(snap, { person: mum }, mum, { projectId: itemId(1) })).toEqual([]);
    const e = timeline(snap, mum, {}, 'UTC').flatMap((m) => m.items).find((i) => i.kind === 'entry');
    expect(e?.kind === 'entry' && e.projectIds).toEqual([itemId(2), itemId(3)]);
    expect(todos(snap, mum, clock, mum).none[0]!.projectId).toBeNull();
  });
});

describe('addedBy follows the latest accepted create (spec 08 §3)', () => {
  it("a guardian's re-issue shows the guardian", () => {
    const s = family();
    const { sam, mum } = { sam: s.fx.people.sam.pubkey, mum: s.fx.people.mum.pubkey };
    const set = { title: 'Tidy', owner: sam, deadline: { kind: 'none' } };
    s.fact('samPhone', 'sam', 'own', { type: 'todo', item: itemId(1), op: 'create', set });
    expect(todos(snapshotOf(s), sam, clock, sam).none[0]!.addedBy).toBeNull();
    s.fact('mumPhone', 'sam', 'own', { type: 'todo', item: itemId(1), op: 'create', set: { ...set, title: 'Tidy properly' } });
    expect(todos(snapshotOf(s), sam, clock, sam).none[0]!.addedBy).toEqual({ pubkey: mum, name: 'Mum' });
  });
});

describe('syncPanel and today (spec 15 §6)', () => {
  it('counts an edit with no create as waiting for its item', () => {
    const s = family();
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: { date: '2026-10-15', mode: 'write', text: 'x' } });
    // A lone edit with no create waits for the item (a type mismatch is refused instead; the model groups by type, so it is not reachable from facts alone).
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(2), op: 'edit', set: { text: 'orphan' } });
    const p = syncPanel(snapshotOf(s), s.fx.devices.mumPhone.pubkey, 5, null);
    expect(p.parked).toEqual([{ group: 'waiting-item', count: 1, final: false }]);
  });

  it('uses one definition of unconfirmed for the count and the cadence, matching the core cadence', () => {
    const s = family();
    const mum = s.fx.devices.mumPhone.pubkey;
    const person = s.fx.people.mum.pubkey;
    for (let n = 1; n <= 3; n++) s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(n), op: 'create', set: { date: '2026-10-15', mode: 'write', text: `e${n}` } });
    for (const phase of ['unbatched', 'batched'] as const) {
      if (phase === 'batched') s.batch('mumPhone');
      const snap = snapshotOf(s);
      for (const last of [null, 1_000 - 100, 1_000 - 100_000]) {
        const panel = syncPanel(snap, mum, 1_000, last);
        expect(panel.nextBatch!.due, `${phase} last=${String(last)}`).toBe(batchDue(snap, mum, person, 1_000, last));
        expect(panel.unconfirmed > 0).toBe(panel.nextBatch!.dueAtSec !== null);
      }
    }
  });

  it('memoises per snapshot and inputs', () => {
    const s = family();
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(1), op: 'create', set: { date: '2026-10-15', mode: 'write', text: 'x' } });
    const snap = snapshotOf(s);
    const mum = s.fx.people.mum.pubkey;
    const dev = s.fx.devices.mumPhone.pubkey;
    expect(syncPanel(snap, dev, 5, null)).toBe(syncPanel(snap, dev, 5, null));
    expect(syncPanel(snap, dev, 6, null)).not.toBe(syncPanel(snap, dev, 5, null));
    expect(today(snap, mum, clock, mum)).toBe(today(snap, mum, { ...clock }, mum));
    expect(today(snap, mum, { ...clock, tz: 'Pacific/Auckland' }, mum)).not.toBe(today(snap, mum, clock, mum));
    expect(today(snapshotOf(s), mum, clock, mum)).not.toBe(today(snap, mum, clock, mum));
  });
});
