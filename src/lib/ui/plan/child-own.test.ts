import { afterEach, expect, it } from 'vitest';
import { type Device, editEntry, editProject, editTodo, ENTRY, idOf, isDone, newEntry, newProject, newTodo, PROJECT, reads, shows, snapOf, sync, tick, TODO, twoAdults, write } from '../../../../test/fixtures/two-adults';
import { itemKey, type SaveRequest } from '../../core';
import { insecureSeededRng } from '../../core/ports';
import { leftOut } from '../../core/model/left-out';
import { proofWarnings } from '../../core/proof/collect';
import { deleteItemRequest, editProjectRequests, editTodoRequests } from './requests';

// A child's own vault has one tier for all of a child's items, and nothing moves there (spec 06 §3): so an item there shows everything its tier holds, a guardian's replacement takes nothing from the child, and
// nothing a guardian or the child does puts the child's words anywhere else.

const open: Awaited<ReturnType<typeof twoAdults>>[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const NONE = { kind: 'none' as const }, IDS = [[ENTRY, 'entry'], [TODO, 'todo'], [PROJECT, 'project']] as const, SHED = idOf(0xb1), rng = insecureSeededRng('own');

it('what a child wrote stays the child\'s, in the child\'s own tier, through a correction, a replacement, an attempt to share it and a deletion', async () => {
  const f = await twoAdults(); open.push(f); const phone = await f.open('phone'), dad = await f.open('dad'), child = await f.open('child'), sam = child.person, own = f.sc.fx.vaults.sam.tiers.own;
  await newProject(phone, SHED, 'Shed', 'shared by Mum', true); await newProject(child, PROJECT, 'Den', 'first'); await newTodo(child, TODO, 'Feed the cat', 'SECRET to-do', PROJECT); await newEntry(child, ENTRY, 'Day one', 'SECRET entry', [PROJECT]);
  await editProject(child, { description: 'SECRET project' }); await tick(child); await sync(f);
  /** All of it is in the child's own tier, on the page of whoever reads that, and none of it is in the list. */
  const holds = (project: string, done: boolean) => { for (const d of [phone, dad, child]) {
    const s = snapOf(d), facts = [...s.ledger.facts.values()].filter((x) => IDS.some(([id]) => id === x.content.item) || JSON.stringify(x.content).includes('SECRET')); expect(facts.length).toBeGreaterThanOrEqual(5); expect(new Set(facts.map((x) => x.tierId))).toEqual(new Set([own]));
    expect([shows(d, sam), isDone(d, sam)]).toEqual([{ entry: 'SECRET entry', todo: 'SECRET to-do', project }, done]); expect(IDS.map(([id, type]) => leftOut(s, sam, id, type, d.person))).toEqual([[], [], []]);
  } };
  holds('SECRET project', true);

  // A guardian corrects a title, and tries to share the project, which nobody can in a child's vault.
  const on = (d: Device, reqs: SaveRequest[]) => { expect(reqs.map((r) => [r.vaultOwner, r.tierName])).toEqual(reqs.map(() => [sam, 'own'])); return write(d, reqs); };
  await on(phone, editTodoRequests({ snap: snapOf(phone), owner: sam, id: TODO, values: { title: 'Feed both cats', notes: 'SECRET to-do', projectId: PROJECT, deadline: NONE }, rng }));
  await on(phone, editProjectRequests({ snap: snapOf(phone), owner: sam, id: PROJECT, values: { title: 'The den', description: 'SECRET project', deadline: NONE }, shared: true, rng })); await sync(f); holds('SECRET project', true);

  // A guardian's replacement, as an older Fathom may have written one: the to-do stays ticked, since only the child says what is done, and the child's versions are still among the item's own.
  const replace = (type: 'todo' | 'project', item: string, set: Record<string, unknown>): SaveRequest => ({ vaultOwner: sam, tierName: 'own', content: { type, item, op: 'create', set: { owner: sam, deadline: NONE, ...set } } });
  await write(dad, [replace('todo', TODO, { title: 'Feed the cats', notes: 'SECRET to-do' }), replace('project', PROJECT, { title: 'Den', status: 'active', description: 'corrected' })]); await sync(f); holds('corrected', true);
  await tick(child, 'untick'); await editEntry(child, { title: 'Day 1' }); await editTodo(child, { title: 'Feed them' }).catch(() => undefined); await sync(f); holds('corrected', false);
  const first = snapOf(phone).model.items.get(itemKey(sam, PROJECT, 'project'))!.result.state!.factIds; expect(first).toHaveLength(4);
  // The child's device has no batch signed yet, so its versions are the ones an evidence file would have to leave out: they are counted, before the project is deleted and after.
  const counted = () => proofWarnings(snapOf(phone), sam, [{ item: PROJECT, type: 'project' }]).leftOut; expect(counted()).toBe(1);
  await write(phone, [deleteItemRequest(snapOf(phone), sam, PROJECT, 'project')]); await sync(f); expect(counted()).toBe(1);
  expect(reads(child, 'shared by Mum')).toBe(1);
});
