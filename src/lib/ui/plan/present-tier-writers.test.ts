import { afterEach, describe, expect, it } from 'vitest';
import { type Device, editEntry, editProject, editTodo, ENTRY, idOf, newEntry, newProject, newTodo, others, PROJECT, remove, snapOf, sync, tick, tiers, TODO, twoAdults, write } from '../../../../test/fixtures/two-adults';
import { itemKey } from '../../core';
import { leftOut } from '../../core/model/left-out';
import { projectStatusRequest } from './requests';

// A save that its item would not show is refused (spec 05 §3). So every way the app writes one of these items has to write in the item's present tier, however it came there.

const open: Awaited<ReturnType<typeof twoAdults>>[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const LINKED = idOf(0xb1), PLAIN = idOf(0xb2);
async function start() {
  const f = await twoAdults(); open.push(f);
  const phone = await f.open('phone'), laptop = await f.open('laptop');
  await newProject(phone, PROJECT, 'Garden', 'fine'); await newTodo(phone, TODO, 'Dig', 'fine', PROJECT); await newEntry(phone, ENTRY, 'Day one', 'fine', [PROJECT]);
  await newProject(phone, LINKED, 'Shed', 'fine', true); await newProject(phone, PLAIN, 'Attic', 'fine'); await sync(f);
  return { f, phone, laptop };
}
type World = Awaited<ReturnType<typeof start>>;
const share = (d: Device) => editProject(d, { shared: true }), unshare = (d: Device) => editProject(d, { shared: false });
/** Each fact of an item that a save made is one the item shows. Only what a take-back keeps of a share it ends isn't: a private change that names a `create` of that item the family had, which a purge of the same save ends, and it's in the list. */
function allShown(d: Device, ids: readonly string[]): void {
  const s = snapOf(d), named = new Set(ids.flatMap((id) => { const { type, set } = s.ledger.facts.get(id)!.content; return type === 'purge' ? (set!.ids as string[]).map((x) => `${String(set!.item)}|${x}`) : []; }));
  for (const id of ids) {
    const { tierName, content: { type, item, op, set } } = s.ledger.facts.get(id)!, ended = s.ledger.facts.get(String(set?.on)); if (type === 'purge') continue;
    if (tierName === 'private' && op !== 'create' && ended?.tierName === 'family' && ended.content.op === 'create' && ended.content.item === item && named.has(`${item}|${ended.id}`)) { expect(leftOut(s, d.person, item, type, d.person).map((p) => p.id), `kept ${type} ${op}`).toContain(id); continue; }
    expect(s.model.items.get(itemKey(d.person, item, type))!.result.state!.factIds, `${type} ${op}`).toContain(id);
  }
}

const HISTORIES: Record<string, (w: World) => Promise<unknown>> = {
  'never shared': async () => {},
  'shared': (w) => share(w.phone),
  'taken back': async (w) => { await share(w.phone); await unshare(w.phone); },
  'shared while the laptop wrote in private': async (w) => { await others(w.laptop, 10); await editEntry(w.laptop, { text: 'x' }); await editTodo(w.laptop, { notes: 'x' }); await tick(w.laptop); await editProject(w.laptop, { description: 'x' }); await share(w.phone); },
  'taken back while the laptop wrote for the family': async (w) => { await share(w.phone); await sync(w.f); await others(w.laptop, 10); await editEntry(w.laptop, { text: 'x' }); await editTodo(w.laptop, { notes: 'x' }); await editProject(w.laptop, { description: 'x' }); await unshare(w.phone); },
  'shared on both at once': async (w) => { await others(w.laptop, 5); await share(w.laptop); await share(w.phone); },
  'shared on one while the other shared it and took it back': async (w) => { await others(w.laptop, 5); await share(w.laptop); await unshare(w.laptop); await others(w.phone, 40); await share(w.phone); },
};
describe('each way the app writes an entry, a to-do or a project is saved and shown', () => {
  for (const [name, history] of Object.entries(HISTORIES)) it(name, async () => {
    const w = await start(); await history(w); await sync(w.f); let n = 0;
    for (const d of [w.phone, w.laptop]) {
      const status = (s: 'done' | 'active') => write(d, [projectStatusRequest(snapOf(d), d.person, PROJECT, s)]);
      const ways = [() => editEntry(d, { text: `text ${++n}` }), () => editEntry(d, { title: `title ${++n}` }), () => editTodo(d, { title: `title ${++n}` }), () => editTodo(d, { notes: `notes ${++n}` }), () => tick(d), () => tick(d, 'untick'),
        () => editProject(d, { title: `title ${++n}` }), () => editProject(d, { description: `about ${++n}` }), () => status('done'), () => status('active'),
        // A link that changes the tier, there and back.
        () => editEntry(d, { projectIds: [LINKED] }), () => editEntry(d, { text: `text ${++n}` }), () => editEntry(d, { projectIds: [PLAIN], text: `text ${++n}` }), () => editEntry(d, { projectIds: [PROJECT] }),
        () => editTodo(d, { projectId: LINKED }), () => editTodo(d, { projectId: PLAIN, notes: `notes ${++n}` }), () => editTodo(d, { projectId: PROJECT })];
      for (const way of ways) allShown(d, await way());
      const shared = tiers(d).project === 'family';
      for (const to of [!shared, shared]) { allShown(d, await editProject(d, { shared: to })); allShown(d, [...await editEntry(d, { text: `text ${++n}` }), ...await editTodo(d, { notes: `notes ${++n}` }), ...await tick(d)]); }
      await sync(w.f);
    }
    await remove(w.laptop); await sync(w.f);
    for (const [id, type] of [[ENTRY, 'entry'], [TODO, 'todo'], [PROJECT, 'project']] as const) expect(snapOf(w.phone).model.items.get(itemKey(w.f.mum, id, type))!.result.state!.tombstoned).toBe(true);
  });
});

it('a private change that names a share is let pass only in a save that ends that share', async () => {
  const { f, phone, laptop } = await start(); await others(phone, 40); await editEntry(laptop, { text: 'LAPTOP' }); await share(laptop); await share(phone); await sync(f);
  const made = await unshare(phone), content = (id: string) => snapOf(phone).ledger.facts.get(id)!.content, kept = made.filter((id) => content(id).set?.on !== undefined && content(id).op === 'edit'), elsewhere = made.filter((id) => content(id).type === 'purge' && content(id).set!.item !== ENTRY);
  expect(kept).toHaveLength(1); allShown(phone, made); expect(() => allShown(phone, kept)).toThrow('entry edit'); expect(() => allShown(phone, [...kept, ...elsewhere])).toThrow('entry edit');
});

it('a change for readers the item no longer has is refused, and nothing of it is kept; a deletion for them is not', async () => {
  const w = await start(); await share(w.phone); const d = w.phone, held = (await d.store.events()).length;
  const old = (type: 'entry' | 'todo' | 'project', item: string, op: 'edit' | 'tick' | 'untick' | 'tombstone', set?: Record<string, unknown>) => d.f.saveMany([{ vaultOwner: d.person, tierName: 'private', content: { type, item, op, ...(set ? { set } : {}) } }]);
  const no = { ok: false, reason: 'refused', detail: 'not-present-tier' };
  expect([await old('entry', ENTRY, 'edit', { text: 'x' }), await old('project', PROJECT, 'edit', { description: 'x' }), await old('todo', TODO, 'edit', { notes: 'x' }), await old('todo', TODO, 'tick'), await old('todo', TODO, 'untick')]).toEqual([no, no, no, no, no]);
  expect((await d.store.events()).length).toBe(held);
  expect((await old('entry', ENTRY, 'tombstone')).ok).toBe(true);
});
