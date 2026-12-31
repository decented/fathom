import { afterEach, describe, expect, it } from 'vitest';
import { ENTRY, idOf, newEntry, newProject, newTodo, snapOf, sync, TODO, twoAdults, write } from '../../../../test/fixtures/two-adults';
import { insecureSeededRng } from '../../core/ports';
import { projectDetail, projects } from '../../views';
import { editEntryRequests, newEntryRequests } from '../log/requests';
import { deleteItemRequest, editProjectRequests, editTodoRequests, projectStatusRequest, tickRequest } from '../plan/requests';
import { shownItem, widening } from './widening';

// Which ordinary change gives anybody anything new (spec 08 §4): every change on every state of an entry, a to-do and a project, built as the screens build it and judged as the question judges it.

const open: Awaited<ReturnType<typeof twoAdults>>[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const NONE = { kind: 'none' as const }, rng = insecureSeededRng('check');
const A = idOf(0xa001), B = idOf(0xa002), P = idOf(0xa003), NAME: Record<string, string> = { [A]: 'A', [B]: 'B', [P]: 'P', '': '-' };

describe('the owner: every ordinary change, on every state of an entry and a to-do', () => {
  it('only a new link to a shared project, or sharing a project, gives anybody anything; and with "keep" nothing does', async () => {
    const f = await twoAdults(); open.push(f); const d = await f.open('phone'), mum = f.mum;
    await newProject(d, A, 'A', '', true); await newProject(d, B, 'B', '', true); await newProject(d, P, 'P', '');
    let n = 0xe000; const entries: { id: string; links: string[]; tier: string }[] = [], tds: { id: string; project: string; tier: string }[] = [];
    for (const ls of [[], [A], [B], [P], [A, B], [A, P], [B, P], [A, B, P]]) for (const shared of [false, true]) {
      if (shared && !ls.some((x) => x !== P)) continue; const id = idOf(++n);
      await write(d, newEntryRequests({ snap: snapOf(d), owner: mum, id, blobs: [], newProjects: [], values: { date: '2026-01-01', title: `E${n}`, text: 'w', media: [], projectIds: ls }, sharedProjectLinked: shared }));
      entries.push({ id, links: ls, tier: shared ? 'family' : 'private' });
    }
    for (const p of ['', A, B, P]) for (const tier of ['private', 'family'] as const) { if (tier === 'family' && (p === '' || p === P)) continue; const id = idOf(++n);
      await write(d, [{ vaultOwner: mum, tierName: tier, content: { type: 'todo', item: id, op: 'create', set: { title: `T${n}`, owner: mum, deadline: NONE, ...(p ? { project_id: p } : {}) } } }]); tds.push({ id, project: p, tier }); }
    const snap = snapOf(d), isShared = (id: string) => projects(snap, mum, mum).find((r) => r.id === id)?.shared === true, odd: string[] = []; let looked = 0;
    const judge = (what: string, should: boolean, keepable: boolean, build: (keep: boolean) => ReturnType<typeof editEntryRequests>, item?: string, type: 'entry' | 'todo' | 'project' = 'entry') => {
      looked++; const shown = item ? shownItem(snap, mum, item, type) : undefined, wide = widening(snap, build(false), shown), kept = widening(snap, build(true), shown);
      if ((wide !== null) !== should) odd.push(`${what}: asks=${wide !== null}, should=${should} -> ${JSON.stringify(wide?.items.map((i) => i.type + ' ' + i.item.slice(-4)))}`);
      if (keepable && kept !== null) odd.push(`${what}: "Keep it private" still gives -> ${JSON.stringify(kept.items.map((i) => i.type + ' ' + i.item.slice(-4)))}`);
    };
    for (const e of entries) {
      const base = { date: '2026-01-01', title: `E${parseInt(e.id, 16)}`, text: 'w', media: [], projectIds: e.links, turns: [] }, name = `entry ${e.tier} [${e.links.map((l) => NAME[l]).join('')}]`;
      const edit = (change: Partial<typeof base>) => (keepPrivate: boolean) => editEntryRequests({ snap, owner: mum, id: e.id, values: { ...base, mode: 'write', ...change }, blobs: [], newProjects: [], base, isShared, keepPrivate, rng });
      judge(`${name} words`, false, true, edit({ text: 'x' }), e.id);
      for (const l of [A, B, P]) { const next = e.links.includes(l) ? e.links.filter((x) => x !== l) : [...e.links, l]; judge(`${name} toggles ${NAME[l]}`, e.tier === 'private' && l !== P && !e.links.includes(l), true, edit({ projectIds: next }), e.id); }
    }
    for (const x of tds) {
      const base = { title: `T${parseInt(x.id, 16)}`, notes: '', projectId: x.project, deadline: NONE }, name = `to-do ${x.tier} in ${NAME[x.project]}`;
      const edit = (change: Partial<typeof base>) => (keepPrivate: boolean) => editTodoRequests({ snap, owner: mum, id: x.id, values: { ...base, ...change }, base, keepPrivate, rng });
      judge(`${name} words`, false, true, edit({ notes: 'x' }), x.id, 'todo'); judge(`${name} tick`, false, true, () => [tickRequest(snap, mum, x.id, 'tick')!]);
      for (const p of ['', A, B, P]) if (p !== x.project) judge(`${name} goes to ${NAME[p]}`, x.tier === 'private' && (p === A || p === B), true, edit({ projectId: p }), x.id, 'todo');
    }
    for (const p of [A, B, P]) {
      const row = projectDetail(snap, mum, p, mum)!.project, base = { title: row.title, description: '', deadline: NONE, shared: row.shared };
      const edit = (change: Partial<typeof base>) => () => { const { shared, ...rest } = { ...base, ...change }; return editProjectRequests({ snap, owner: mum, id: p, values: rest, shared, base, rng }); };
      judge(`project ${NAME[p]} renamed`, false, true, edit({ title: 'new' }), p, 'project'); judge(`project ${NAME[p]} done`, false, true, () => [projectStatusRequest(snap, mum, p, 'done')!]); judge(`project ${NAME[p]} deleted`, false, true, () => [deleteItemRequest(snap, mum, p, 'project')!]);
      judge(`project ${NAME[p]} ${row.shared ? 'taken back' : 'shared'}`, !row.shared, row.shared, edit({ shared: !row.shared }), p, 'project');
    }
    expect(looked).toBe(98); expect(odd).toEqual([]);
  });
});

describe('the others: a child in its own vault, a guardian there, and the other adult', () => {
  it('no change asks, and none gives anybody anything', async () => {
    const f = await twoAdults(); open.push(f); const mum = await f.open('phone'), dad = await f.open('dad'), child = await f.open('child'), sam = child.person, odd: string[] = []; let looked = 0;
    await newProject(child, A, 'A', ''); await newTodo(child, TODO, 'Dig', 'n', ''); await newEntry(child, ENTRY, 'Day', 'w', []); await sync(f);
    await newProject(mum, B, 'B', '', true); await sync(f);
    for (const [who, d] of [['child', child], ['guardian', mum]] as const) {
      const snap = snapOf(d), look = (what: string, item: string, type: 'entry' | 'todo' | 'project', build: () => ReturnType<typeof editEntryRequests>) => { looked++; let reqs; try { reqs = build(); } catch { return; } const tiersOf = [...new Set(reqs.map((r) => r.tierName))]; if (widening(snap, reqs, what === 'tick' || what === 'project done' ? undefined : shownItem(snap, sam, item, type)) !== null || tiersOf.some((x) => x !== 'own')) odd.push(`${who} ${what} ${tiersOf}`); };
      const base = { title: 'Dig', notes: 'n', projectId: '', deadline: NONE };
      look('to-do words', TODO, 'todo', () => editTodoRequests({ snap, owner: sam, id: TODO, values: { ...base, notes: 'x' }, base, rng })); look('to-do into project', TODO, 'todo', () => editTodoRequests({ snap, owner: sam, id: TODO, values: { ...base, projectId: A }, base, rng }));
      look('tick', TODO, 'todo', () => [tickRequest(snap, sam, TODO, 'tick')!]); look('project renamed', A, 'project', () => editProjectRequests({ snap, owner: sam, id: A, values: { title: 'new', description: '', deadline: NONE }, shared: false, base: { title: 'A', description: '', deadline: NONE, shared: false }, rng }));
      look('project done', A, 'project', () => [projectStatusRequest(snap, sam, A, 'done')!]);
      if (who === 'child') { const e = { date: '2026-01-01', title: 'Day', text: 'w', media: [], projectIds: [] as string[], turns: [] }; look('entry linked', ENTRY, 'entry', () => editEntryRequests({ snap, owner: sam, id: ENTRY, values: { ...e, mode: 'write', projectIds: [A] }, blobs: [], newProjects: [], base: e, isShared: () => false, rng })); }
    }
    // The other adult has no way to write in Mum's shared project: what the app would send is refused by the core.
    const r = await dad.f.saveMany([{ vaultOwner: f.mum, tierName: 'family', content: { type: 'project', item: B, op: 'edit', set: { title: 'by Dad' } } }]);
    expect([looked, r.ok]).toEqual([11, false]); expect(odd).toEqual([]);
  });
});
