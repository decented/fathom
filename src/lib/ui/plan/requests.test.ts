import { describe, expect, it } from 'vitest';
import { openMumPhone } from '../../../../test/fixtures/open-real';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf, utc, withCreatedAt } from '../../../../test/fixtures/views';
import { itemKey, type SaveRequest } from '../../core';
import { insecureSeededRng } from '../../core/ports';
import { entryDetail, projectDetail, projects, timeline, todos } from '../../views';
import { deleteItemRequest, editProjectRequests, editTodoRequests, newProjectRequest, newTodoRequest, projectStatusRequest, tickRequest, tierOf, todoTier } from './requests';

// Spec 08 §2-§4, 06 §4: the facts the Plan screens save, applied to the fixture family and read back through the views.

function world() {
  const s = scenario();
  s.standardFamily();
  const mum = s.fx.people.mum.pubkey;
  const sam = s.fx.people.sam.pubkey;
  const apply = (reqs: (SaveRequest | null)[], device: 'mumPhone' | 'samPhone', owner: 'mum' | 'sam') => {
    for (const r of reqs) if (r) s.fact(device, owner, r.tierName, r.content);
    return snapshotOf(s);
  };
  return { s, mum, sam, apply, rng: insecureSeededRng('plan') };
}
const none = { kind: 'none' } as const;
const clock = { nowSec: utc(2026, 10, 15), tz: 'UTC' };
// Scenario facts are all signed at 1_700_000_000, so "done within 7 days" is judged just after it.
const soon = { nowSec: 1_700_000_100, tz: 'UTC' };
const pv = { title: ' Bridge ', description: '', deadline: none };
const tv = { title: 'Buy glue', notes: '', projectId: '', deadline: none };

describe('projects', () => {
  it('a new adult project is private, with no description, no `shared`, no nulls', () => {
    const { s, mum } = world();
    const req = newProjectRequest(snapshotOf(s), mum, itemId(1), pv, false);
    expect(req.tierName).toBe('private');
    expect(req.content.set).toEqual({ title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } });
  });

  it('a new shared project is under `family` with `shared: true`; a child never gets the key', () => {
    const { s, mum, sam } = world();
    const snap = snapshotOf(s);
    const shared = newProjectRequest(snap, mum, itemId(1), { ...pv, description: 'About' }, true);
    expect([shared.tierName, shared.content.set]).toEqual(['family', { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' }, description: 'About', shared: true }]);
    const child = newProjectRequest(snap, sam, itemId(2), pv, true);
    expect(child.tierName).toBe('own');
    expect(child.content.set).not.toHaveProperty('shared');
  });

  it('edit sends only the changed keys, null clears the description; unchanged is nothing', () => {
    const { s, mum, rng, apply } = world();
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' }, description: 'Old' } });
    const snap = snapshotOf(s);
    expect(editProjectRequests({ snap, owner: mum, id: itemId(1), values: { title: 'Bridge', description: 'Old', deadline: none }, shared: false, rng })).toEqual([]);
    const reqs = editProjectRequests({ snap, owner: mum, id: itemId(1), values: { title: 'Bridge 2', description: '', deadline: { kind: 'hard', date: '2026-11-01', time: '10:30' } }, shared: false, rng });
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.content).toEqual({ type: 'project', item: itemId(1), op: 'edit', set: { title: 'Bridge 2', description: null, deadline: { kind: 'hard', date: '2026-11-01', time: '10:30' } } });
    const row = projects(apply(reqs, 'mumPhone', 'mum'), mum, mum)[0]!;
    expect([row.title, row.description, row.deadline]).toEqual(['Bridge 2', null, { kind: 'hard', date: '2026-11-01', time: '10:30' }]);
  });

  it('edit writes only what changed since the form opened: a description edited on another device is not put back (R9-01)', () => {
    const { s, mum, rng } = world();
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' }, description: 'Old' } });
    const opened = { title: 'Bridge', description: 'Old', deadline: none, shared: false };
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'edit', set: { description: 'Newer' } });
    const snap = snapshotOf(s);
    const reqs = editProjectRequests({ snap, owner: mum, id: itemId(1), values: { title: 'Bridge 2', description: 'Old', deadline: none }, shared: false, base: opened, rng });
    expect(reqs.map((r) => r.content.set)).toEqual([{ title: 'Bridge 2' }]);
    expect(editProjectRequests({ snap, owner: mum, id: itemId(1), values: opened, shared: false, base: opened, rng })).toEqual([]);
  });

  it('done, archived and reopen are edits of `status`; the same status is nothing', () => {
    const { s, mum, apply } = world();
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    let snap = snapshotOf(s);
    expect(projectStatusRequest(snap, mum, itemId(1), 'active')).toBeNull();
    snap = apply([projectStatusRequest(snap, mum, itemId(1), 'done')], 'mumPhone', 'mum');
    expect(projects(snap, mum, mum)[0]!.status).toBe('done');
    snap = apply([projectStatusRequest(snap, mum, itemId(1), 'active')], 'mumPhone', 'mum');
    expect(projects(snap, mum, mum)[0]!.status).toBe('active');
  });

  it('deleting a project tombstones it in its tier; its to-dos lose the link and its entries stay', () => {
    const { s, mum, apply } = world();
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(2), op: 'create', set: { title: 'Glue', owner: mum, deadline: { kind: 'none' }, project_id: itemId(1) } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(3), op: 'create', set: { date: '2026-10-14', mode: 'write', text: 'x', project_ids: [itemId(1)] } });
    const snap = snapshotOf(s);
    const req = deleteItemRequest(snap, mum, itemId(1), 'project')!;
    expect([req.tierName, req.content]).toEqual(['private', { type: 'project', item: itemId(1), op: 'tombstone' }]);
    const after = apply([req], 'mumPhone', 'mum');
    expect(projects(after, mum, mum)).toEqual([]);
    expect(todos(after, mum, clock, mum).none[0]!.projectId).toBeNull();
    expect(entryDetail(after, mum, itemId(3), mum)).not.toBeNull();
  });

  it("a child's project is deleted by a guardian, not by the child (the view's `can`)", () => {
    const { s, mum, sam, apply } = world();
    const req = newProjectRequest(snapshotOf(s), sam, itemId(1), pv, false);
    const snap = apply([req], 'samPhone', 'sam');
    expect(projects(snap, sam, sam)[0]!.can.delete).toBe(false);
    expect(projects(snap, sam, mum)[0]!.can.delete).toBe(true);
  });
});

describe('to-dos', () => {
  it('a new to-do leaves out empty notes and project; its tier follows its project', () => {
    const { s, mum, sam } = world();
    s.fact('mumPhone', 'mum', 'family', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Shared', owner: mum, status: 'active', deadline: { kind: 'none' }, shared: true } });
    const snap = snapshotOf(s);
    const plain = newTodoRequest(snap, mum, itemId(2), { ...tv, title: ' Buy glue ' });
    expect([plain.tierName, plain.content.set]).toEqual(['private', { title: 'Buy glue', owner: mum, deadline: { kind: 'none' } }]);
    const linked = newTodoRequest(snap, mum, itemId(3), { ...tv, projectId: itemId(1), notes: 'n' });
    expect([linked.tierName, linked.content.set]).toEqual(['family', { title: 'Buy glue', owner: mum, deadline: { kind: 'none' }, notes: 'n', project_id: itemId(1) }]);
    expect(todoTier(snap, sam, '')).toBe('own');
  });

  it('a guardian adds to a child’s list and it shows “Added by”; the child cannot delete it', () => {
    const { s, mum, sam, apply } = world();
    const snap = apply([newTodoRequest(snapshotOf(s), sam, itemId(1), tv)], 'mumPhone', 'sam');
    const row = todos(snap, sam, clock, sam).none[0]!;
    expect(row.addedBy?.pubkey).toBe(mum);
    expect([row.can.edit, row.can.delete, row.can.tick]).toEqual([false, false, true]);
    expect(todos(snap, sam, clock, mum).none[0]!.can.delete).toBe(true);
  });

  it('tick and untick are ops in the to-do’s tier; the later wins and done shows for 7 days', () => {
    const { s, mum, apply } = world();
    let snap = apply([newTodoRequest(snapshotOf(s), mum, itemId(1), tv)], 'mumPhone', 'mum');
    snap = apply([tickRequest(snap, mum, itemId(1), 'tick')], 'mumPhone', 'mum');
    expect(todos(snap, mum, soon, mum).done.map((r) => r.id)).toEqual([itemId(1)]);
    const untick = tickRequest(snap, mum, itemId(1), 'untick')!;
    expect(untick.content).toEqual({ type: 'todo', item: itemId(1), op: 'untick' });
    snap = apply([untick], 'mumPhone', 'mum');
    expect(todos(snap, mum, soon, mum).done).toEqual([]);
    expect(todos(snap, mum, soon, mum).none).toHaveLength(1);
  });

  it('edit sends changed keys; null clears notes and the link; an unchanged form is nothing', () => {
    const { s, mum, rng, apply } = world();
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(2), op: 'create', set: { title: 'Glue', owner: mum, deadline: { kind: 'none' }, notes: 'old', project_id: itemId(1) } });
    const snap = snapshotOf(s);
    expect(editTodoRequests({ snap, owner: mum, id: itemId(2), values: { title: 'Glue', notes: 'old', projectId: itemId(1), deadline: none }, rng })).toEqual([]);
    const reqs = editTodoRequests({ snap, owner: mum, id: itemId(2), values: { title: 'Glue it', notes: '', projectId: '', deadline: { kind: 'soft', date: '2026-10-20' } }, rng });
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.content.set).toEqual({ title: 'Glue it', notes: null, project_id: null, deadline: { kind: 'soft', date: '2026-10-20' } });
    const row = todos(apply(reqs, 'mumPhone', 'mum'), mum, clock, mum).later[0]!;
    expect([row.title, row.notes, row.projectId]).toEqual(['Glue it', null, null]);
  });

  it('edit writes only what changed since the form opened: notes and a project link changed elsewhere stay (R9-01)', () => {
    const { s, mum, rng } = world();
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(2), op: 'create', set: { title: 'Glue', owner: mum, deadline: { kind: 'none' }, notes: 'old', project_id: itemId(1) } });
    const opened = { title: 'Glue', notes: 'old', projectId: itemId(1), deadline: none };
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(2), op: 'edit', set: { notes: 'newer', project_id: null } });
    const snap = snapshotOf(s);
    const reqs = editTodoRequests({ snap, owner: mum, id: itemId(2), values: { ...opened, title: 'Glue it' }, base: opened, rng });
    expect(reqs.map((r) => r.content.set)).toEqual([{ title: 'Glue it' }]);
  });
});

describe('sharing moves (spec 08 §4)', () => {
  function seeded() {
    const w = world();
    const { s, mum } = w;
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(9), op: 'create', set: { title: 'Other', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(2), op: 'create', set: { title: 'Open', owner: mum, deadline: { kind: 'none' }, project_id: itemId(1) } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(3), op: 'create', set: { title: 'Done', owner: mum, deadline: { kind: 'none' }, project_id: itemId(1) } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(3), op: 'tick', cites: [itemId(4)] });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(6), op: 'create', set: { title: 'Unrelated', owner: mum, deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(4), op: 'create', set: { date: '2026-10-14', mode: 'write', text: 'linked', project_ids: [itemId(1)] } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(5), op: 'create', set: { date: '2026-10-14', mode: 'write', text: 'both', project_ids: [itemId(1), itemId(9)] } });
    return { ...w, snap: snapshotOf(s) };
  }
  const tiers = (snap: ReturnType<typeof snapshotOf>, owner: string) => ({
    project: tierOf(snap, owner, itemId(1), 'project'),
    open: tierOf(snap, owner, itemId(2), 'todo'),
    done: tierOf(snap, owner, itemId(3), 'todo'),
    unrelated: tierOf(snap, owner, itemId(6), 'todo'),
    linked: tierOf(snap, owner, itemId(4), 'entry'),
    both: tierOf(snap, owner, itemId(5), 'entry'),
  });

  it('sharing moves the project, its to-dos and its linked entries to `family` by re-issue and purge, in one write', () => {
    const { mum, snap, rng, apply } = seeded();
    const reqs = editProjectRequests({ snap, owner: mum, id: itemId(1), values: { title: 'Bridge', description: '', deadline: none }, shared: true, rng });
    expect(reqs.every((r) => r.tierName === 'family')).toBe(true);
    expect(reqs[0]!.content).toMatchObject({ type: 'project', op: 'create', set: { title: 'Bridge', shared: true } });
    expect(JSON.stringify(reqs.map((r) => r.content.set ?? {}))).not.toContain('null');
    const after = apply(reqs, 'mumPhone', 'mum');
    expect(tiers(after, mum)).toEqual({ project: 'family', open: 'family', done: 'family', unrelated: 'private', linked: 'family', both: 'family' });
    expect(projects(after, mum, mum).find((p) => p.id === itemId(1))!.shared).toBe(true);
    // The done to-do is still done after the purge of its old tick, and still cites its entry.
    const list = todos(after, mum, soon, mum);
    expect(list.done.map((r) => r.id)).toEqual([itemId(3)]);
    expect(list.done[0]!.doneCites).toEqual([itemId(4)]);
    const detail = projectDetail(after, mum, itemId(1), mum)!;
    expect(detail.openTodos.map((r) => r.id)).toEqual([itemId(2)]);
    expect(detail.entries.map((e) => e.id).sort()).toEqual([itemId(4), itemId(5)]);
    // The old events are gone from the model.
    for (const id of [itemId(1), itemId(2), itemId(3), itemId(4), itemId(5)]) {
      const key = [...snap.model.items.keys()].find((k) => k.includes(id))!;
      for (const factId of snap.model.items.get(key)!.result.state!.factIds) expect(after.model.deleted.has(factId)).toBe(true);
    }
  });

  it('the fresh tick of a moved done to-do is signed now and carries the original time in `at` (spec 06 §4, 08 §4)', () => {
    const { mum, snap, rng, apply } = seeded();
    const tick = snap.model.items.get(`${mum}|${itemId(3)}|todo`)!.result.state!.factIds.find((f) => snap.ledger.facts.get(f)!.content.op === 'tick')!;
    const stamped = withCreatedAt(snap, { [tick]: 1_699_900_321 });
    const reqs = editProjectRequests({ snap: stamped, owner: mum, id: itemId(1), values: { title: 'Bridge', description: '', deadline: none }, shared: true, rng });
    const ticks = reqs.filter((r) => r.content.op === 'tick');
    expect(ticks.map((r) => [r.content.item, r.content.at, r.content.cites])).toEqual([[itemId(3), 1_699_900_321, [itemId(4)]]]);
    expect(reqs.every((r) => !('createdAt' in r))).toBe(true); // never a backdated created_at
    // A second move keeps the first `at` rather than the re-issued tick's signed time.
    const moved = apply(reqs, 'mumPhone', 'mum');
    const done = todos(moved, mum, { nowSec: 1_700_000_100, tz: 'UTC' }, mum).done;
    expect(done.map((r) => [r.id, r.doneAt])).toEqual([[itemId(3), 1_699_900_321]]);
    const back = editProjectRequests({ snap: moved, owner: mum, id: itemId(1), values: { title: 'Bridge', description: '', deadline: none }, shared: false, rng });
    expect(back.find((r) => r.content.op === 'tick')!.content.at).toBe(1_699_900_321);
  });

  it('unsharing moves them back to `private`, except an entry still linked to another shared project', () => {
    const { s, mum, snap, rng, apply } = seeded();
    apply(editProjectRequests({ snap, owner: mum, id: itemId(1), values: { title: 'Bridge', description: '', deadline: none }, shared: true, rng }), 'mumPhone', 'mum');
    // The other project is shared too (made so directly), so the entry linked to both stays under `family`.
    s.fact('mumPhone', 'mum', 'family', { type: 'project', item: itemId(9), op: 'create', set: { title: 'Other', owner: mum, status: 'active', deadline: { kind: 'none' }, shared: true } });
    const snap2 = snapshotOf(s);
    const reqs = editProjectRequests({ snap: snap2, owner: mum, id: itemId(1), values: { title: 'Bridge', description: '', deadline: none }, shared: false, rng });
    expect(reqs[0]!.content.set).not.toHaveProperty('shared');
    const after = apply(reqs, 'mumPhone', 'mum');
    expect(tiers(after, mum)).toEqual({ project: 'private', open: 'private', done: 'private', unrelated: 'private', linked: 'private', both: 'family' });
    expect(projects(after, mum, mum).find((p) => p.id === itemId(1))!.shared).toBe(false);
    expect(todos(after, mum, soon, mum).done.map((r) => r.id)).toEqual([itemId(3)]);
  });

  it('sharing and editing together: the edited fields are in the re-issue', () => {
    const { mum, snap, rng, apply } = seeded();
    const reqs = editProjectRequests({ snap, owner: mum, id: itemId(1), values: { title: 'Bridge 2', description: 'Words', deadline: none }, shared: true, rng });
    const row = projects(apply(reqs, 'mumPhone', 'mum'), mum, mum).find((p) => p.id === itemId(1))!;
    expect([row.title, row.description, row.shared]).toEqual(['Bridge 2', 'Words', true]);
  });

  it('a to-do linked to a shared project moves to `family`, and back when unlinked', () => {
    const { mum, snap, rng, apply } = seeded();
    const shared = apply(editProjectRequests({ snap, owner: mum, id: itemId(1), values: { title: 'Bridge', description: '', deadline: none }, shared: true, rng }), 'mumPhone', 'mum');
    const reqs = editTodoRequests({ snap: shared, owner: mum, id: itemId(6), values: { title: 'Unrelated', notes: '', projectId: itemId(1), deadline: none }, rng });
    expect(reqs.map((r) => [r.content.type, r.content.op, r.tierName])).toEqual([['todo', 'create', 'family'], ['purge', 'create', 'family']]);
    const linked = apply(reqs, 'mumPhone', 'mum');
    expect(tierOf(linked, mum, itemId(6), 'todo')).toBe('family');
    const back = editTodoRequests({ snap: linked, owner: mum, id: itemId(6), values: { title: 'Unrelated', notes: '', projectId: '', deadline: none }, rng });
    expect(back[0]!.content.set).not.toHaveProperty('project_id');
    expect(tierOf(apply(back, 'mumPhone', 'mum'), mum, itemId(6), 'todo')).toBe('private');
  });
});

describe('a share or unshare keeps the project\'s start and status times (spec 08 §4, 10 §1)', () => {
  const values = { title: 'Bridge', description: '', deadline: none };
  // The scenario signs every fact at 1_700_000_000 (Nov 2023), and a carried time may not be later than the fact's own, so the dates are earlier.
  const mar = utc(2023, 3, 10);
  const may = utc(2023, 5, 20);
  const jun = utc(2023, 6, 15);
  const rows = (snap: ReturnType<typeof snapshotOf>, mum: string) =>
    timeline(snap, mum, {}, 'UTC').flatMap((m) => m.items.flatMap((i) => (i.kind === 'project' ? [[i.event, i.date]] : [])));

  it('started in March, done in May, shared in June: the timeline still shows March and May', () => {
    const { s, mum, rng } = world();
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    const d = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'edit', set: { status: 'done' } });
    const before = withCreatedAt(snapshotOf(s), { [c.id]: mar, [d.id]: may });
    expect(rows(before, mum)).toEqual([['done', '2023-05-20'], ['started', '2023-03-10']]);
    const reqs = editProjectRequests({ snap: before, owner: mum, id: itemId(1), values, shared: true, rng });
    expect(reqs[0]!.content.set).toMatchObject({ status: 'done', shared: true, started_at: mar, status_at: [{ status: 'done', at: may }] });
    for (const r of reqs) s.fact('mumPhone', 'mum', r.tierName, r.content);
    const created = [...snapshotOf(s).ledger.facts.values()].find((f) => f.content.type === 'project' && f.content.op === 'create' && f.tierName === 'family')!;
    const after = withCreatedAt(snapshotOf(s), { [created.id]: jun });
    expect(rows(after, mum)).toEqual([['done', '2023-05-20'], ['started', '2023-03-10']]);
  });

  it('unsharing again keeps the carried times and adds a status change made in between', () => {
    const { s, mum, rng } = world();
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    const d = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'edit', set: { status: 'done' } });
    const stamp1 = withCreatedAt(snapshotOf(s), { [c.id]: mar, [d.id]: may });
    for (const r of editProjectRequests({ snap: stamp1, owner: mum, id: itemId(1), values, shared: true, rng })) s.fact('mumPhone', 'mum', r.tierName, r.content);
    const fam = [...snapshotOf(s).ledger.facts.values()].find((f) => f.content.type === 'project' && f.content.op === 'create' && f.tierName === 'family')!;
    const a = s.fact('mumPhone', 'mum', 'family', { type: 'project', item: itemId(1), op: 'edit', set: { status: 'archived' } });
    const stamp2 = withCreatedAt(snapshotOf(s), { [fam.id]: jun, [a.id]: utc(2023, 7, 1) });
    const back = editProjectRequests({ snap: stamp2, owner: mum, id: itemId(1), values, shared: false, rng });
    expect(back[0]!.tierName).toBe('private');
    expect(back[0]!.content.set).toMatchObject({ status: 'archived', started_at: mar, status_at: [{ status: 'done', at: may }, { status: 'archived', at: utc(2023, 7, 1) }] });
    expect(back[0]!.content.set).not.toHaveProperty('shared');
  });

  it('more than 100 status changes never block a share: the newest 100 are carried and the oldest dropped', () => {
    const { s, mum, rng } = world();
    // A re-issue that already carries 100 done times, then the project is reopened and marked done again: 101 moments.
    const carried = Array.from({ length: 100 }, (_, i) => ({ status: 'done', at: mar + i }));
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Bridge', owner: mum, status: 'done', deadline: { kind: 'none' }, started_at: mar, status_at: carried } });
    const r = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'edit', set: { status: 'active' } });
    const d = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'edit', set: { status: 'done' } });
    const snap = withCreatedAt(snapshotOf(s), { [c.id]: jun, [r.id]: utc(2023, 7, 1), [d.id]: utc(2023, 8, 1) });
    const set = editProjectRequests({ snap, owner: mum, id: itemId(1), values, shared: true, rng })[0]!.content.set!;
    const list = set.status_at as { status: string; at: number }[];
    expect(list).toHaveLength(100);
    expect(list[99]).toEqual({ status: 'done', at: utc(2023, 8, 1) }); // the newest is kept
    expect(list[0]).toEqual({ status: 'done', at: mar + 1 }); // the oldest carried one is dropped
    expect(set.started_at).toBe(mar);
  });

  it('a project never marked done carries its start alone', () => {
    const { s, mum, rng } = world();
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    const snap = withCreatedAt(snapshotOf(s), { [c.id]: mar });
    const set = editProjectRequests({ snap, owner: mum, id: itemId(1), values, shared: true, rng })[0]!.content.set!;
    expect(set.started_at).toBe(mar);
    expect(set).not.toHaveProperty('status_at');
  });

  it('a to-do or an entry moved with the project carries no project times', () => {
    const { s, mum, rng } = world();
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(3), op: 'create', set: { title: 'Glue', owner: mum, deadline: { kind: 'none' }, project_id: itemId(1) } });
    const reqs = editProjectRequests({ snap: snapshotOf(s), owner: mum, id: itemId(1), values, shared: true, rng });
    const todo = reqs.find((r) => r.content.type === 'todo' && r.content.op === 'create')!;
    expect(todo.content.set).not.toHaveProperty('started_at');
    expect(todo.content.set).not.toHaveProperty('status_at');
  });
});

describe('sharing moves at scale and through the real save (spec 08 §4, 06 §4 purge row)', () => {
  const shareOf = (snap: ReturnType<typeof snapshotOf>, mum: string, rng: ReturnType<typeof insecureSeededRng>, shared: boolean) =>
    editProjectRequests({ snap, owner: mum, id: itemId(1), values: { title: 'Bridge', description: '', deadline: none }, shared, rng });

  it('a project with more than 500 old events is purged in two purges of at most 500 ids, together covering every old event', () => {
    const { s, mum, rng, apply } = world();
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    for (let i = 0; i < 520; i++) s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'edit', set: { description: `d${i}` } });
    const snap = snapshotOf(s);
    const old = [...snap.model.items.get(`${mum}|${itemId(1)}|project`)!.result.state!.factIds];
    expect(old).toHaveLength(521);
    const reqs = shareOf(snap, mum, rng, true);
    const purges = reqs.filter((r) => r.content.type === 'purge');
    expect(purges.map((r) => (r.content.set!.ids as string[]).length)).toEqual([500, 21]);
    expect(purges.every((r) => r.tierName === 'family' && r.content.set!.item === itemId(1))).toBe(true);
    expect(new Set(purges.flatMap((r) => r.content.set!.ids as string[]))).toEqual(new Set(old));
    // The create comes first, so each purge is ordered after the re-issue; applied, every old event is gone.
    expect(reqs[0]!.content.op).toBe('create');
    const after = apply(reqs, 'mumPhone', 'mum');
    for (const id of old) expect(after.model.deleted.has(id)).toBe(true);
    expect(tierOf(after, mum, itemId(1), 'project')).toBe('family');
  }, 120_000);

  it('a share goes through the real saveMany check; a done to-do from a faster clock moves too, with `at` clamped to the new created_at', async () => {
    const s = scenario();
    s.standardFamily();
    const mum = s.fx.people.mum.pubkey;
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'edit', set: { status: 'done' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(3), op: 'create', set: { title: 'Done', owner: mum, deadline: { kind: 'none' }, project_id: itemId(1) } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(3), op: 'tick' });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(4), op: 'create', set: { date: '2026-10-14', mode: 'write', text: 'linked', project_ids: [itemId(1)] } });
    // The scenario signs at 1_700_000_000; the moving device's clock is earlier than that, so the old tick's time is "in the future".
    const clockSec = 1_699_990_000;
    const f = await openMumPhone(s, clockSec);
    const snap = f.snapshot()!;
    const reqs = shareOf(snap, mum, insecureSeededRng('plan-ids'), true);
    expect(reqs.find((r) => r.content.op === 'tick')!.content.at).toBe(1_700_000_000);
    const r = await f.saveMany(reqs);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    const after = f.snapshot()!;
    expect(tierOf(after, mum, itemId(1), 'project')).toBe('family');
    expect(tierOf(after, mum, itemId(3), 'todo')).toBe('family');
    expect(tierOf(after, mum, itemId(4), 'entry')).toBe('family');
    // The project's start time, carried from the original create (signed at 1_700_000_000), is clamped to the new created_at as a tick's `at` is.
    expect(reqs[0]!.content.set!.started_at).toBe(1_700_000_000);
    const created = r.events.find((e) => after.ledger.facts.get(e.id)?.content.type === 'project' && after.ledger.facts.get(e.id)?.content.op === 'create')!;
    expect(after.ledger.facts.get(created.id)!.content.set!.started_at).toBe(clockSec);
    expect(reqs[0]!.content.set!.status_at).toEqual([{ status: 'done', at: 1_700_000_000 }]);
    expect(after.ledger.facts.get(created.id)!.content.set!.status_at).toEqual([{ status: 'done', at: clockSec }]); // clamped as well
    const tick = r.events.find((e) => after.ledger.facts.get(e.id)?.content.op === 'tick')!;
    expect(after.ledger.facts.get(tick.id)!.content.at).toBe(tick.created_at);
    expect(tick.created_at).toBe(clockSec);
    await f.close();
  });

  // Within the seven days before the first move's old facts are erased, moving back leaves that move's purge in the tier the item has just left (05 §7).
  it('a project shared from this device can be unshared from it, and shared again, and every fact a move replaced stays dropped', async () => {
    const { s, mum } = world();
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(3), op: 'create', set: { title: 'Glue', owner: mum, deadline: { kind: 'none' }, project_id: itemId(1) } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(3), op: 'tick' });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(4), op: 'create', set: { date: '2026-10-14', mode: 'write', text: 'linked', project_ids: [itemId(1)] } });
    const f = await openMumPhone(s, 1_700_000_100), moved = [itemId(1), itemId(3), itemId(4)], replaced = new Set<string>();
    const facts = () => moved.flatMap((item) => (['project', 'todo', 'entry'] as const).flatMap((type) => f.snapshot()!.model.items.get(itemKey(mum, item, type))?.result.state?.factIds ?? []));
    for (const [turn, shared] of [true, false, true, false].entries()) {
      const before = facts();
      const r = await f.saveMany(editProjectRequests({ snap: f.snapshot()!, owner: mum, id: itemId(1), values: { title: 'Bridge', description: '', deadline: none }, shared, rng: insecureSeededRng(`turn-${turn}`) }));
      expect(r.ok, `turn ${turn}: ${JSON.stringify(r)}`).toBe(true);
      for (const id of before) replaced.add(id);
      const snap = f.snapshot()!, tier = shared ? 'family' : 'private';
      expect([tierOf(snap, mum, itemId(1), 'project'), tierOf(snap, mum, itemId(3), 'todo'), tierOf(snap, mum, itemId(4), 'entry')]).toEqual([tier, tier, tier]);
      expect([...replaced].filter((id) => !snap.model.deleted.has(id))).toEqual([]);
      expect(facts().every((id) => snap.ledger.facts.get(id)!.tierName === tier)).toBe(true);
      expect(snap.model.items.get(itemKey(mum, itemId(3), 'todo'))!.result.state!.done).toBe(true);
    }
    await f.close();
  });

  it('a to-do put in a shared project can be taken out of it again within the week, and put back', async () => {
    const { s, mum } = world();
    s.fact('mumPhone', 'mum', 'family', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', shared: true, deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(3), op: 'create', set: { title: 'Glue', owner: mum, deadline: { kind: 'none' } } });
    const f = await openMumPhone(s, 1_700_000_100);
    for (const [turn, projectId] of [itemId(1), '', itemId(1)].entries()) {
      const r = await f.saveMany(editTodoRequests({ snap: f.snapshot()!, owner: mum, id: itemId(3), values: { title: 'Glue', notes: '', projectId, deadline: none }, rng: insecureSeededRng(`todo-${turn}`) }));
      expect(r.ok, `turn ${turn}: ${JSON.stringify(r)}`).toBe(true);
      expect(tierOf(f.snapshot()!, mum, itemId(3), 'todo')).toBe(projectId ? 'family' : 'private');
    }
    await f.close();
  });
});
