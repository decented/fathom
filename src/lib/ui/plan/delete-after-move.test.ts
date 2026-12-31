import { afterEach, describe, expect, it } from 'vitest';
import { openMumPhone } from '../../../../test/fixtures/open-real';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId } from '../../../../test/fixtures/views';
import { itemKey, type SaveRequest, type VerifiedEvent } from '../../core';
import { newDeviceKey } from '../../core/events/fact-event';
import { insecureSeededRng } from '../../core/ports';
import { currentTier, deleteEntryRequest, editEntryRequests } from '../log/requests';
import { deleteItemRequest, editProjectRequests } from './requests';

// Spec 05 §3, §7: a move's purge is refused once its item is deleted, and that is the deletion the person asked for, not a save undoing their own work. Every save here is the app's own, on a real session.

type Session = Awaited<ReturnType<typeof openMumPhone>>;
type Type = 'project' | 'todo' | 'entry';
const none = { kind: 'none' } as const, NOW = 1_700_000_100, DAY = 86_400;
const PROJECT = itemId(1), TODO = itemId(3), DONE = itemId(5), ENTRY = itemId(4), laptop = newDeviceKey(insecureSeededRng('mum-laptop'));
const open: Session[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });

function world() {
  const s = scenario({ laptop: { key: laptop, owner: 'mum' } }); s.standardFamily(); s.bindChild('mumPhone', laptop); s.batch('mumPhone');
  const mum = s.fx.people.mum.pubkey;
  s.fact('mumPhone', 'mum', 'private', { type: 'project', item: PROJECT, op: 'create', set: { title: 'Bridge', owner: mum, status: 'active', deadline: none } });
  s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: TODO, op: 'create', set: { title: 'Glue', owner: mum, deadline: none, project_id: PROJECT } });
  s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: DONE, op: 'create', set: { title: 'Wood', owner: mum, deadline: none, project_id: PROJECT } });
  s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: DONE, op: 'tick' });
  s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ENTRY, op: 'create', set: { date: '2026-10-14', mode: 'write', text: 'mine', project_ids: [PROJECT] } });
  let turn = 0;
  const phone = async (clock: Parameters<typeof openMumPhone>[1] = NOW, device?: Parameters<typeof openMumPhone>[2]): Promise<Session> => { const f = await openMumPhone(s, clock, device); open.push(f); return f; };
  const share = (f: Session, shared: boolean) => editProjectRequests({ snap: f.snapshot()!, owner: mum, id: PROJECT, values: { title: 'Bridge', description: '', deadline: none }, shared, rng: insecureSeededRng('share-' + turn++) });
  const link = (f: Session, projectIds: string[], isShared: (id: string) => boolean) => editEntryRequests({ snap: f.snapshot()!, owner: mum, id: ENTRY,
    values: { date: '2026-10-14', title: '', text: 'mine', media: [], projectIds }, blobs: [], newProjects: [], isShared, rng: insecureSeededRng('link-' + turn++) });
  const remove = (f: Session, id: string, type: Type) => [(type === 'entry' ? deleteEntryRequest(f.snapshot()!, mum, id) : deleteItemRequest(f.snapshot()!, mum, id, type))!];
  const alive = (f: Session, id: string, type: Type): boolean => { const state = f.snapshot()!.model.items.get(itemKey(mum, id, type))?.result.state; return !!state && !state.tombstoned; };
  return { s, mum, phone, share, link, remove, alive };
}
async function save(f: Session, reqs: SaveRequest[]): Promise<VerifiedEvent[]> {
  expect(reqs.length).toBeGreaterThan(0);
  const r = await f.saveMany(reqs); expect(r.ok, JSON.stringify(r)).toBe(true); return r.ok ? r.events : [];
}
/** Every fact of the item but its tombstone is dropped. */
const dropped = (f: Session, id: string): boolean => [...f.snapshot()!.ledger.facts.values()].filter((x) => x.content.item === id && x.content.op !== 'tombstone').every((x) => f.snapshot()!.model.deleted.has(x.id));

describe('deleting what this device moved to other readers within the week', () => {
  it.each([['shared', [true]], ['shared, unshared and shared again', [true, false, true]], ['shared and unshared', [true, false]]] as const)('a project that was %s, its to-dos and its entry can each be deleted', async (_name, turns) => {
    const w = world(), f = await w.phone();
    for (const shared of turns) await save(f, w.share(f, shared));
    for (const [id, type] of [[TODO, 'todo'], [PROJECT, 'project'], [DONE, 'todo'], [ENTRY, 'entry']] as const) {
      await save(f, w.remove(f, id, type)); expect(w.alive(f, id, type)).toBe(false); expect(dropped(f, id)).toBe(true);
    }
  });

  it('a project deleted first leaves its to-dos and its entry as they were', async () => {
    const w = world(), f = await w.phone();
    await save(f, w.share(f, true)); await save(f, w.remove(f, PROJECT, 'project'));
    for (const [id, type] of [[TODO, 'todo'], [DONE, 'todo'], [ENTRY, 'entry']] as const) expect(w.alive(f, id, type)).toBe(true);
  });

  it('an entry linked to a shared project can be deleted, and one linked, unlinked and linked again', async () => {
    for (const links of [[true], [true, false, true]]) {
      const w = world(), f = await w.phone();
      await save(f, w.link(f, [], () => false));
      for (const linked of links) await save(f, w.link(f, linked ? [PROJECT] : [], (id) => id === PROJECT));
      expect(currentTier(f.snapshot()!, w.mum, ENTRY)).toBe('family');
      await save(f, w.remove(f, ENTRY, 'entry')); expect(w.alive(f, ENTRY, 'entry')).toBe(false); expect(dropped(f, ENTRY)).toBe(true);
    }
  });

  it('still can on the ninth day, where no batch has been signed since', async () => {
    let now = NOW; const w = world(), f = await w.phone({ nowSeconds: () => now });
    await save(f, w.share(f, true)); now += 9 * DAY;
    await save(f, w.remove(f, TODO, 'todo')); expect(w.alive(f, TODO, 'todo')).toBe(false);
  });

  it.each([['the new facts and not the purges', (e: VerifiedEvent[], purges: Set<string>) => e.filter((x) => !purges.has(x.id))], ['the first half', (e: VerifiedEvent[]) => e.slice(0, e.length >> 1)]] as const)(
    'offline, with a second device that has only %s: both end with everything deleted', async (_name, part) => {
      const w = world(), a = await w.phone(), b = await w.phone(NOW, laptop);
      const moved = await save(a, w.share(a, true)), purges = new Set(moved.filter((e) => a.snapshot()!.ledger.facts.get(e.id)?.content.type === 'purge').map((e) => e.id));
      expect(purges.size).toBeGreaterThan(0);
      await b.receive(part(moved, purges));
      // Neither hears the other: each deletes what it can see, and both delete the project.
      const fromA = [...await save(a, w.remove(a, PROJECT, 'project')), ...await save(a, w.remove(a, TODO, 'todo'))];
      const fromB = [...await save(b, w.remove(b, PROJECT, 'project')), ...await save(b, w.remove(b, ENTRY, 'entry'))];
      await b.receive([...moved, ...fromA]); await a.receive(fromB);
      for (const f of [a, b]) for (const [id, type] of [[PROJECT, 'project'], [TODO, 'todo'], [ENTRY, 'entry']] as const) { expect(w.alive(f, id, type)).toBe(false); expect(dropped(f, id)).toBe(true); }
      expect([...a.snapshot()!.model.deleted].sort()).toEqual([...b.snapshot()!.model.deleted].sort());
      // And the first device goes on saving.
      await save(a, w.remove(a, DONE, 'todo'));
    });
});

describe('an entry taken back from a shared project within the week', () => {
  it.each(['the same device', 'a second device of the same person'])('an entry moved by sharing its project can be unlinked on %s, and nothing the first move replaced comes back', async (where) => {
    const w = world(), a = await w.phone(), before = [...a.snapshot()!.model.items.get(itemKey(w.mum, ENTRY, 'entry'))!.result.state!.factIds];
    const moved = await save(a, w.share(a, true));
    const f = where === 'the same device' ? a : await w.phone(NOW, laptop); if (f !== a) await f.receive(moved);
    const now = [...f.snapshot()!.model.items.get(itemKey(w.mum, ENTRY, 'entry'))!.result.state!.factIds];
    const back = await save(f, w.link(f, [], (id) => id === PROJECT)); if (f !== a) await a.receive(back);
    for (const s of [a, f]) {
      expect(currentTier(s.snapshot()!, w.mum, ENTRY)).toBe('private');
      expect([...before, ...now].filter((id) => !s.snapshot()!.model.deleted.has(id))).toEqual([]);
    }
  });
});
