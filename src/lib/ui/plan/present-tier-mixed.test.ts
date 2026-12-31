import { afterEach, describe, expect, it, vi } from 'vitest';
import { days, type Device, editEntry, editProject, editTodo, ENTRY, isDone, newEntry, newProject, newTodo, others, PROJECT, reads, remove, shows, snapOf, sync, tick, tiers, TODO, twoAdults } from '../../../../test/fixtures/two-adults';
import * as rules from '../../../../test/fixtures/rules-0.4.0/rules';
import { authorityFor, itemKey, serializeFactContent } from '../../core';
import { leftOut } from '../../core/model/left-out';

// A family doesn't update every device on one day. One that is still on 0.4.0 judges, shows and writes by that release's rules (test/fixtures/rules-0.4.0): whatever the two make of an item's text, they
// agree on its tier, on what is deleted and on what a purge drops, and 0.4.0 takes every change this version writes.

const old = vi.hoisted(() => ({ devices: new Set<string>(), now: false }));
vi.mock('../../core/model/model', async (real) => { const now = await real<typeof import('../../core/model/model')>(), then = await import('../../../../test/fixtures/rules-0.4.0/model');
  return { ...now, buildModel: (ledger: Parameters<typeof now.buildModel>[0]) => (old.now ? then : now).buildModel(ledger) }; });
vi.mock('../../core/pipeline/written-on', async (real) => { const now = await real<typeof import('../../core/pipeline/written-on')>(); return { ...now, writtenOn: (...a: Parameters<typeof now.writtenOn>) => (old.now ? a[0] : now.writtenOn(...a)) }; });
vi.mock('../../core/model/dropped', async (real) => { const now = await real<typeof import('../../core/model/dropped')>(); return { ...now, purgeIds: (...a: Parameters<typeof now.purgeIds>) => (old.now ? rules.purgeIds(a[0], a[1], a[2], a[3]) : now.purgeIds(...a)) }; });

vi.mock('../../core/model/kept', async (real) => { const now = await real<typeof import('../../core/model/kept')>(); return { ...now, keptRequests: (...a: Parameters<typeof now.keptRequests>) => (old.now ? [] : now.keptRequests(...a)) }; });

const open: Awaited<ReturnType<typeof twoAdults>>[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); old.devices.clear(); old.now = false; });

/** All that a device does goes by its own version's rules: its session, and the requests its screens build. */
async function as<T>(d: Device, act: (d: Device) => Promise<T>): Promise<T> { const was = old.now; old.now = old.devices.has(d.name); try { return await act(d); } finally { old.now = was; } }
async function start(...olds: Device['name'][]) {
  for (const n of olds) old.devices.add(n);
  const f = await twoAdults(); open.push(f);
  const opened: Device[] = [];
  for (const name of ['phone', 'laptop', 'dad'] as const) {
    old.now = old.devices.has(name); const d = await f.open(name); old.now = false; opened.push(d);
    const { receive, requestBatch, saveMany } = d.f; d.f.receive = (...a) => as(d, () => receive(...a)); d.f.requestBatch = (...a) => as(d, () => requestBatch(...a)); d.f.saveMany = (...a) => as(d, () => saveMany(...a));
  }
  const [phone, laptop, dad] = opened as [Device, Device, Device];
  await as(phone, (d) => newProject(d, PROJECT, 'Garden', 'fine')); await as(phone, (d) => newTodo(d, TODO, 'Dig', 'fine', PROJECT)); await as(phone, (d) => newEntry(d, ENTRY, 'Day one', 'fine', [PROJECT]));
  await sync(f);
  return { f, phone, laptop, dad };
}
const share = (d: Device) => as(d, () => editProject(d, { shared: true })), unshare = (d: Device) => as(d, () => editProject(d, { shared: false }));
const secrets = (d: Device, more = '') => as(d, async () => [...await editEntry(d, { text: `SECRET entry${more}` }), ...await editTodo(d, { notes: `SECRET to-do${more}` }), ...await tick(d, more ? 'untick' : 'tick'), ...await editProject(d, { description: `SECRET project${more}` })]);
const IDS = [[ENTRY, 'entry'], [TODO, 'todo'], [PROJECT, 'project']] as const;
/** What the two versions have to agree on: each item's tier and whether it is deleted, and which facts are dropped. */
const agreed = (d: Device, mum: string) => { const s = snapOf(d); return { tiers: tiers(d), gone: IDS.map(([id, type]) => s.model.items.get(itemKey(mum, id, type))?.result.state?.tombstoned), deleted: [...s.model.deleted].sort(), refused: [...s.model.status].flatMap(([id, x]) => (x.kind === 'refused' ? [id] : [])).sort() }; };

it('0.4.0 accepts every change that carries the mark, and folds it to the same words', async () => {
  const w = await start(); const first = snapOf(w.phone).model.items.get(itemKey(w.f.mum, ENTRY, 'entry'))!.result.state!.factIds[0]!;
  await secrets(w.phone); await share(w.phone); await unshare(w.phone); await secrets(w.phone, ' two');
  const { ledger } = snapOf(w.phone), marked = [...ledger.facts.values()].filter((f) => f.vaultOwner === w.f.mum && f.content.set?.on !== undefined);
  expect(marked.map((f) => `${f.content.type} ${f.content.op}`).sort()).toEqual(['entry create', 'entry edit', 'entry edit', 'project create', 'project edit', 'project edit', 'todo create', 'todo edit', 'todo edit', 'todo tick', 'todo tick', 'todo untick']);
  expect(marked.filter((f) => f.content.set!.on === first)).toHaveLength(1);
  for (const f of marked) {
    const read = rules.parseFactContent(serializeFactContent(f.content));
    expect(read, f.content.op).toEqual(f.content); expect(rules.validateFactFields(read!, { owner: f.vaultOwner, child: false }, f.createdAt)).toBe(true);
  }
  for (const [id, type] of IDS) {
    const facts = [...ledger.facts.values()].filter((f) => f.content.item === id && f.content.type === type), ctx = { family: { managing: w.f.mum, guardians: new Set([w.f.mum, w.f.dad]), children: new Set<string>() }, vaultOwner: w.f.mum, tierName: 'private' as const, personOfDevice: () => w.f.mum };
    const r = rules.foldItem(facts.map((f) => ({ id: f.id, author: f.author, content: f.content })), (f, op, s) => authorityFor({ ...ctx, tierName: ledger.facts.get(f.id)!.tierName })(f, op, s));
    expect([r.held, r.refused, r.state!.done]).toEqual([[], [], false]);
    expect(r.state!.fields).toMatchObject(type === 'entry' ? { text: 'SECRET entry two' } : type === 'todo' ? { notes: 'SECRET to-do two' } : { description: 'SECRET project two' });
  }
});

describe('a phone that has updated and a laptop that has not, or the other way round', () => {
  for (const [olds, name] of [[['laptop'], 'the laptop is on 0.4.0'], [['phone'], 'the phone is on 0.4.0'], [['dad'], 'the other adult is on 0.4.0'], [['laptop', 'dad'], 'only the phone has updated']] as const)
    for (const ahead of ['phone', 'laptop'] as const) it(`agree on tier, deletion and purges when ${name} and the ${ahead} had written more`, async () => {
      const w = await start(...olds), { f, phone, laptop, dad } = w, same = () => expect(agreed(laptop, f.mum)).toEqual(agreed(phone, f.mum));
      await as(w[ahead], (d) => others(d, 10));
      await secrets(laptop); await share(phone); await sync(f); same();
      expect(tiers(phone)).toEqual({ entry: 'family', todo: 'family', project: 'family' });
      await unshare(laptop); await sync(f); same(); await share(phone); await sync(f); same();
      await as(laptop, (d) => editTodo(d, { title: 'Dig on' }));
      // 0.4.0 lets nobody take back a move of its own within the week before the old facts are erased: it saves nothing, and the person tries again later.
      if (old.devices.has('phone')) { const was = agreed(phone, f.mum); await expect(unshare(phone)).rejects.toThrow('would-unaccept-own'); expect(agreed(phone, f.mum)).toEqual(was); await sync(f); await days(f, 9); }
      await unshare(phone); await sync(f); same();
      await days(f, 9); same();
      await share(laptop); await sync(f); same(); await as(phone, remove); await sync(f); same();
      expect([agreed(phone, f.mum).gone, shows(dad, f.mum)]).toEqual([[true, true, true], { entry: null, todo: null, project: null }]);
    });

  it('really are two versions: the laptop on 0.4.0 shows the words that crossed the share, writes no mark, and the phone does neither', async () => {
    const w = await start('laptop'), { f, phone, laptop } = w; await as(laptop, (d) => others(d, 10)); const [entry] = await secrets(laptop); await share(phone); await sync(f);
    expect([shows(laptop, f.mum).entry, shows(phone, f.mum).entry]).toEqual(['SECRET entry', 'fine']);
    await unshare(laptop); await sync(f); const [marked] = await as(phone, (d) => editEntry(d, { title: 'x' })), on = (id: string | undefined) => snapOf(phone).ledger.facts.get(id!)!.content.set!.on;
    expect([on(entry), typeof on(marked)]).toEqual([undefined, 'string']);
  });

  // A limit that only updating the device removes: 0.4.0 takes the mark for a field of the item and copies it when it shares. It names an event, by its id, and holds no word; whoever has updated ignores it there.
  it('0.4.0 hands the other adult the mark itself when it shares, an event id and no word, and an updated device makes nothing of it', async () => {
    const w = await start('laptop'), { f, phone, laptop, dad } = w; await as(phone, (d) => editEntry(d, { title: 'Day 1' })); await sync(f); await share(laptop); await sync(f);
    const given = [...snapOf(dad).ledger.facts.values()].filter((x) => x.vaultOwner === f.mum && x.content.set?.on !== undefined), first = given[0]!.content.set!.on as string;
    expect(given.map((x) => [x.content.type, x.content.op])).toEqual([['entry', 'create']]); expect(first).toMatch(/^[0-9a-f]{64}$/); expect(snapOf(dad).ledger.facts.has(first)).toBe(false);
    for (const d of [phone, dad]) expect('on' in snapOf(d).model.items.get(itemKey(f.mum, ENTRY, 'entry'))!.result.state!.fields).toBe(false);
    // The next move by an updated device takes it out.
    await unshare(phone); await share(phone); await sync(f);
    const last = [...snapOf(dad).model.items.get(itemKey(f.mum, ENTRY, 'entry'))!.result.state!.factIds].reverse().map((id) => snapOf(dad).ledger.facts.get(id)!).find((x) => x.content.op === 'create')!;
    expect(last.content.set).not.toHaveProperty('on');
  });

  it('what a take-back keeps of a losing share is on no page of a laptop on 0.4.0, and that one doesn\'t give it to anybody when it shares the project again', async () => {
    const w = await start('laptop'), { f, phone, laptop, dad } = w; await as(phone, (d) => others(d, 40)); await secrets(laptop); await share(laptop); await share(phone); await sync(f);
    expect(tiers(phone)).toEqual({ entry: 'family', todo: 'family', project: 'family' }); const fine = { entry: 'fine', todo: 'fine', project: 'fine' }, had = reads(dad, 'SECRET');
    await unshare(phone); await sync(f);
    const kept = [...snapOf(phone).ledger.facts.values()].filter((x) => x.tierName === 'private' && x.author === phone.key.pubkey && JSON.stringify(x.content).includes('SECRET')); expect(kept).toHaveLength(3);
    for (const d of [phone, laptop]) expect([shows(d, f.mum), isDone(d, f.mum)]).toEqual([fine, false]);
    await days(f, 9); for (const d of [phone, laptop]) expect([shows(d, f.mum), isDone(d, f.mum)]).toEqual([fine, false]);
    await share(laptop); await sync(f); const child = await f.open('child'); await sync(f);
    expect([reads(dad, 'SECRET'), shows(dad, f.mum), isDone(dad, f.mum), reads(child, 'SECRET'), shows(child, f.mum), isDone(child, f.mum)]).toEqual([had, fine, false, 0, fine, false]);
  });

  it('the updated phone still gives the other adult nothing, and the words stay in its list', async () => {
    const w = await start('laptop'), { f, phone, laptop, dad } = w; await as(laptop, (d) => others(d, 10)); await secrets(laptop); await share(phone); await sync(f);
    await as(phone, (d) => editEntry(d, { text: 'fine.' })); await as(phone, (d) => editTodo(d, { notes: 'fine.' })); await sync(f); await unshare(phone); await sync(f); await share(phone); await sync(f);
    expect([reads(dad, 'SECRET'), shows(dad, f.mum), IDS.map(([id, type]) => leftOut(snapOf(phone), f.mum, id, type, f.mum).length)]).toEqual([0, { entry: 'fine.', todo: 'fine.', project: 'fine' }, [1, 2, 1]]);
  });
});
