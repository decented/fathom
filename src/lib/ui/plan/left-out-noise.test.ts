import { afterEach, expect, it, vi } from 'vitest';
import { days, type Device, editEntry, editProject, editTodo, idOf, newEntry, newProject, newTodo, PROJECT, snapOf, sync, TODO, twoAdults } from '../../../../test/fixtures/two-adults';
import * as rules from '../../../../test/fixtures/rules-0.4.0/rules';
import { leftOut } from '../../core/model/left-out';

// How often an item says that there is other wording of it (spec 06 §3 "Left out"), on ordinary histories: a line that is on everything teaches people to ignore it.

const old = vi.hoisted(() => ({ now: false }));
vi.mock('../../core/model/model', async (real) => { const now = await real<typeof import('../../core/model/model')>(), then = await import('../../../../test/fixtures/rules-0.4.0/model');
  return { ...now, buildModel: (ledger: Parameters<typeof now.buildModel>[0]) => (old.now ? then : now).buildModel(ledger) }; });
vi.mock('../../core/pipeline/written-on', async (real) => { const now = await real<typeof import('../../core/pipeline/written-on')>(); return { ...now, writtenOn: (...a: Parameters<typeof now.writtenOn>) => (old.now ? a[0] : now.writtenOn(...a)) }; });
vi.mock('../../core/model/dropped', async (real) => { const now = await real<typeof import('../../core/model/dropped')>(); return { ...now, purgeIds: (...a: Parameters<typeof now.purgeIds>) => (old.now ? rules.purgeIds(a[0], a[1], a[2], a[3]) : now.purgeIds(...a)) }; });
vi.mock('../../core/model/kept', async (real) => { const now = await real<typeof import('../../core/model/kept')>(); return { ...now, keptRequests: (...a: Parameters<typeof now.keptRequests>) => (old.now ? [] : now.keptRequests(...a)) }; });

const open: Awaited<ReturnType<typeof twoAdults>>[] = [];
afterEach(async () => { old.now = false; for (const f of open.splice(0)) await f.close(); });
const ENTRIES = Array.from({ length: 10 }, (_, i) => idOf(0xc00 + i)), share = (d: Device) => editProject(d, { shared: true }), unshare = (d: Device) => editProject(d, { shared: false });
/** How many of the twelve items have a line, on each of the person's devices. */
const lines = (d: Device) => [...ENTRIES.map((id) => [id, 'entry'] as const), [TODO, 'todo'] as const, [PROJECT, 'project'] as const].filter(([id, type]) => leftOut(snapOf(d), d.person, id, type, d.person).length > 0).length;

/** A project with ten entries and a to-do that moves `moves` times, from one device and the other in turn, `apart` days between moves; every item is written in while it is shared and while it is private. */
async function history(moves: number, apart: number, inStep: boolean) {
  const f = await twoAdults(); open.push(f); const phone = await f.open('phone'), laptop = await f.open('laptop'); await f.open('dad');
  await newProject(phone, PROJECT, 'Garden', 'one'); await newTodo(phone, TODO, 'Dig', 'one', PROJECT); for (const id of ENTRIES) await newEntry(phone, id, 'Day', 'one', [PROJECT]); await sync(f);
  for (let i = 0; i < moves; i++) {
    const on = i % 2 === 0 ? phone : laptop, other = i % 2 === 0 ? laptop : phone;
    if (!inStep) await editEntry(other, { title: `other ${i}` }, ENTRIES[i % 10]);
    await (i % 2 === 0 ? share : unshare)(on); await sync(f); if (apart > 0) await days(f, apart);
    for (const id of ENTRIES) await editEntry(on, { text: `text ${i}` }, id); await editTodo(on, { notes: `text ${i}` }); await editProject(on, { description: `text ${i}` }); await sync(f);
  }
  return { f, phone, laptop };
}
// How many of the twelve have a line: on the phone and the laptop after the update, on the phone once it has shared the project and once the laptop has taken it back, nine days on, and on a tablet set up later.
for (const [name, version, moves, apart, inStep, expected] of [
  ['this version, moves within a week', 'now', 6, 0, true, 0], ['this version, moves nine days apart', 'now', 4, 9, true, 0],
  ['0.4.0, moves within a week', 'old', 6, 0, true, 0], ['0.4.0, moves nine days apart', 'old', 4, 9, true, 0],
  // The title that crossed the last move, which is on no page. 0.4.0 took the earlier ones along with its next move.
  ['0.4.0, a change on the other device at each move', 'old', 6, 0, false, 1],
] as const) it(name, async () => {
  old.now = version === 'old'; const { f, phone, laptop } = await history(moves, apart, inStep);
  // The update: the same events, read by this version.
  old.now = false; for (const d of [phone, laptop]) await d.reopen();
  const seen = [lines(phone), lines(laptop)]; await share(phone); await sync(f); seen.push(lines(phone)); await unshare(laptop); await sync(f); seen.push(lines(phone)); await days(f, 9); seen.push(lines(phone));
  const tablet = await f.open('tablet'); await f.relay(tablet); seen.push(lines(tablet));
  expect(seen).toEqual(Array(6).fill(expected)); if (!inStep) expect(leftOut(snapOf(phone), phone.person, ENTRIES[5]!, 'entry', phone.person).map((p) => p.fields)).toEqual([{ title: 'other 5' }]);
}, 120_000);
