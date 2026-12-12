import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId, snapshotOf, withCreatedAt } from '../../../test/fixtures/views';
import { projectDetail, projects, sharedWithYou } from './projects';

function build() {
  const s = scenario();
  s.standardFamily();
  const mum = s.fx.people.mum.pubkey;
  const project = (n: number, title: string, status: string, deadline: unknown, extra: Record<string, unknown> = {}) =>
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(n), op: 'create', set: { title, owner: mum, status, deadline, ...extra } });
  return { s, mum, project };
}

const hard = (date: string, time?: string) => ({ kind: 'hard', date, ...(time ? { time } : {}) });

describe('projects (spec 08 §2)', () => {
  it('orders active first by nearest deadline then recent activity, then done, then archived', () => {
    const { s, mum, project } = build();
    project(1, 'archived', 'archived', hard('2026-01-01'));
    project(2, 'done', 'done', hard('2026-01-02'));
    project(3, 'active no deadline, older', 'active', { kind: 'none' });
    project(4, 'active far', 'active', hard('2026-12-01'));
    project(5, 'active near', 'active', hard('2026-11-01'));
    project(6, 'active near, earlier in the day', 'active', hard('2026-11-01', '09:00'));
    project(7, 'active no deadline, newer', 'active', { kind: 'none' });
    expect(projects(snapshotOf(s), mum, mum).map((p) => p.title)).toEqual([
      'active near, earlier in the day',
      'active near',
      'active far',
      'active no deadline, newer',
      'active no deadline, older',
      'done',
      'archived',
    ]);
  });

  it('breaks a deadline tie by the most recent activity: an entry or a to-do touching the project counts', () => {
    const { s, mum, project } = build();
    project(1, 'quiet', 'active', { kind: 'none' });
    project(2, 'touched by an entry', 'active', { kind: 'none' });
    project(3, 'touched by a to-do', 'active', { kind: 'none' });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(20), op: 'create', set: { date: '2026-10-15', mode: 'write', text: 'x', project_ids: [itemId(2)] } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(30), op: 'create', set: { title: 'do', owner: mum, deadline: { kind: 'none' }, project_id: itemId(3) } });
    const rows = projects(snapshotOf(s), mum, mum);
    expect(rows.map((p) => p.title)).toEqual(['touched by a to-do', 'touched by an entry', 'quiet']);
    expect(rows[0]!.openTodos).toBe(1);
    expect(rows[1]!.linkedEntries).toBe(1);
  });

  it('does not use created_at for recency', () => {
    const { s, mum, project } = build();
    const a = project(1, 'made first', 'active', { kind: 'none' });
    const b = project(2, 'made second', 'active', { kind: 'none' });
    const snap = withCreatedAt(snapshotOf(s), { [a.id]: 900, [b.id]: 100 });
    expect(projects(snap, mum, mum).map((p) => p.title)).toEqual(['made second', 'made first']);
  });

  it('hides a tombstoned project and carries status, sharing and the buttons a viewer may use', () => {
    const { s, mum, project } = build();
    project(1, 'gone', 'active', { kind: 'none' });
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'tombstone' });
    project(2, 'shared one', 'active', { kind: 'none' }, { shared: true, description: 'bridge' });
    const rows = projects(snapshotOf(s), mum, s.fx.people.dad.pubkey);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: 'shared one', shared: true, description: 'bridge', can: { edit: false, delete: false } });
    expect(projects(snapshotOf(s), mum, mum)[0]!.can).toMatchObject({ edit: true, delete: true });
  });
});

describe('sharedWithYou (spec 08 §2, 15 §1)', () => {
  function family() {
    const { s, mum, project } = build();
    const dad = s.fx.people.dad.pubkey;
    const sam = s.fx.people.sam.pubkey;
    const dadProject = (n: number, title: string, status: string, deadline: unknown, tier: 'private' | 'family' = 'family', shared = true) =>
      s.fact('dadPhone', 'dad', tier, { type: 'project', item: itemId(n), op: 'create', set: { title, owner: dad, status, deadline, shared } });
    return { s, mum, dad, sam, project, dadProject };
  }

  it('lists only another member\'s shared projects, and none of the viewer\'s own', () => {
    const { s, mum, dad, project, dadProject } = family();
    project(1, 'Mum shares', 'active', { kind: 'none' }, { shared: true });
    project(2, 'Mum keeps', 'active', { kind: 'none' });
    dadProject(3, 'Dad shares', 'active', { kind: 'none' });
    dadProject(4, 'Dad keeps', 'active', { kind: 'none' }, 'private', false);
    s.fact('samPhone', 'sam', 'own', { type: 'project', item: itemId(5), op: 'create', set: { title: 'Sam, not shared', owner: s.fx.people.sam.pubkey, status: 'active', deadline: { kind: 'none' } } });
    const forMum = sharedWithYou(snapshotOf(s), mum);
    expect(forMum.map((p) => p.title)).toEqual(['Dad shares']);
    expect(forMum[0]).toMatchObject({ owner: dad, shared: true, can: { edit: false, delete: false } });
    expect(sharedWithYou(snapshotOf(s), dad).map((p) => p.title)).toEqual(['Mum shares']);
  });

  it('uses the own list order: active by deadline then activity, then done, then archived, across owners', () => {
    const { s, project, dadProject } = family();
    project(1, 'mum archived', 'archived', { kind: 'none' }, { shared: true });
    dadProject(2, 'dad done', 'done', { kind: 'none' });
    dadProject(3, 'dad far', 'active', hard('2026-12-01'));
    project(4, 'mum near', 'active', hard('2026-11-01'), { shared: true });
    dadProject(5, 'dad none', 'active', { kind: 'none' });
    expect(sharedWithYou(snapshotOf(s), s.fx.people.sam.pubkey).map((p) => p.title)).toEqual(['mum near', 'dad far', 'dad none', 'dad done', 'mum archived']);
  });

  it('is empty when nobody else shares, and hides a tombstoned project', () => {
    const { s, mum, dadProject } = family();
    expect(sharedWithYou(snapshotOf(s), mum)).toEqual([]);
    dadProject(3, 'Dad shares', 'active', { kind: 'none' });
    s.fact('dadPhone', 'dad', 'family', { type: 'project', item: itemId(3), op: 'tombstone' });
    expect(sharedWithYou(snapshotOf(s), mum)).toEqual([]);
  });
});

describe('projectDetail (spec 08 §2)', () => {
  it('shows the open to-dos and the linked entries newest first, and nothing for an unknown project', () => {
    const { s, mum, project } = build();
    project(1, 'Bridge', 'active', hard('2026-12-01'));
    const link = [itemId(1)];
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(20), op: 'create', set: { date: '2026-10-10', mode: 'write', text: 'older', project_ids: link } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(21), op: 'create', set: { date: '2026-10-12', mode: 'write', text: 'newer', project_ids: link } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(22), op: 'create', set: { date: '2026-10-13', mode: 'write', text: 'unrelated' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(30), op: 'create', set: { title: 'later', owner: mum, deadline: hard('2026-11-20'), project_id: itemId(1) } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(31), op: 'create', set: { title: 'sooner', owner: mum, deadline: hard('2026-11-10'), project_id: itemId(1) } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(32), op: 'create', set: { title: 'finished', owner: mum, deadline: { kind: 'none' }, project_id: itemId(1) } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(32), op: 'tick' });
    const snap = snapshotOf(s);
    const d = projectDetail(snap, mum, itemId(1), mum)!;
    expect(d.project.title).toBe('Bridge');
    expect(d.openTodos.map((t) => t.title)).toEqual(['sooner', 'later']);
    expect(d.entries.map((e) => e.title)).toEqual(['newer', 'older']);
    expect(d.project.linkedEntries).toBe(2);
    expect(projectDetail(snap, mum, itemId(99), mum)).toBeNull();
  });
});
