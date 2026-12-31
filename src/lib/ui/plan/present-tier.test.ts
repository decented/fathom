import { afterEach, describe, expect, it } from 'vitest';
import {
  days, type Device, editEntry, editProject, editTodo, ENTRY, hand, idOf, isDone, newEntry, newProject, newTodo, OTHER, others, PROJECT, reads, remove, shows, snapOf, stored, sync, tick, tiers, TODO, twoAdults,
} from '../../../../test/fixtures/two-adults';
import { itemKey } from '../../core';
import { leftOut } from '../../core/model/left-out';
import { proofWarnings } from '../../core/proof/collect';
import { todoById } from '../../views';

// An item shows, edits and moves only what its present tier holds (spec 05 §7, 08 §4): words a person wrote while an item was private never reach the family by a later correction, move or link they
// did not make with those words in it. Each test looks at what the other adult's own session can open.

/** Sees first and claims last, so that a set-up that breaks is an error like any other. */
function holds<T>(name: string, see: () => Promise<T>, claim: (seen: T) => void): void { it(name, async () => { claim(await see()); }); }

const open: Awaited<ReturnType<typeof twoAdults>>[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });

const SHARED = { entry: 'fine to share, entry', todo: 'fine to share, to-do', project: 'fine to share, project' };
const SECRET = { entry: 'SECRET entry', todo: 'SECRET to-do', project: 'SECRET project' };
const FAMILY = { entry: 'family', todo: 'family', project: 'family' }, PRIVATE = { entry: 'private', todo: 'private', project: 'private' };

/** Mum's phone, her laptop and Dad's phone, in step. Mum has a private project with an entry and a to-do in it. */
async function start(entries: [string, string][] = []) {
  const f = await twoAdults(); open.push(f);
  const phone = await f.open('phone'), laptop = await f.open('laptop'), dad = await f.open('dad');
  await newProject(phone, PROJECT, 'Garden', SHARED.project);
  await newTodo(phone, TODO, 'Dig', SHARED.todo, PROJECT);
  await newEntry(phone, ENTRY, 'Day one', SHARED.entry, [PROJECT]);
  for (const [id, text] of entries) await newEntry(phone, id, '', text, [PROJECT]);
  await sync(f);
  expect([shows(phone, f.mum), shows(laptop, f.mum), shows(dad, f.mum), reads(dad, 'fine to share')]).toEqual([SHARED, SHARED, { entry: null, todo: null, project: null }, 0]);
  return { f, phone, laptop, dad };
}
type World = Awaited<ReturnType<typeof start>>;
const writeSecrets = async (d: Device): Promise<string[]> => [...await editEntry(d, { text: SECRET.entry }), ...await editTodo(d, { notes: SECRET.todo }), ...await editProject(d, { description: SECRET.project })];
const typo = async (d: Device, mum: string): Promise<void> => {
  const now = shows(d, mum);
  await editEntry(d, { text: `${now.entry}.` }); await editTodo(d, { notes: `${now.todo}.` }); await editProject(d, { description: `${now.project}.` });
};
const share = (d: Device) => editProject(d, { shared: true }), unshare = (d: Device) => editProject(d, { shared: false });

/** Neither of Mum's devices has the other's change. `after`: the laptop had written more, so its words sort after the share; `before`: the phone had. `first`: whose change is sent first. */
async function crossed(order: 'after' | 'before', first: 'phone' | 'laptop' = 'phone', act: (d: Device) => Promise<string[]> = writeSecrets) {
  const w = await start(), { f, phone, laptop, dad } = w;
  await others(order === 'after' ? laptop : phone, 10);
  const secret = await act(laptop), moved = await share(phone), l = (id: string): bigint => BigInt(snapOf(phone).ledger.facts.get(id)!.l);
  if (first === 'phone') { await hand(phone, dad); await hand(phone, laptop); await hand(laptop, dad); await hand(laptop, phone); }
  else { await hand(laptop, dad); await hand(laptop, phone); await hand(phone, dad); await hand(phone, laptop); }
  await sync(f);
  for (const s of secret) for (const m of moved) expect(l(s) > l(m)).toBe(order === 'after');
  return { ...w, secret, moved };
}

describe('words written in private that sort after the share', () => {
  holds('are not shown as the shared item\'s text on the person\'s own devices, which show what the other adult reads', async () => {
    const w = await crossed('after'); return [w.phone, w.laptop, w.dad].map((d) => shows(d, w.f.mum));
  }, (seen) => expect(seen).toEqual([SHARED, SHARED, SHARED]));

  for (const on of ['phone', 'laptop'] as const) for (const first of ['phone', 'laptop'] as const)
    holds(`do not reach the other adult by a typo fix in the same field on the ${on}, the ${first}'s change sent first`, async () => {
      const w = await crossed('after', first); await typo(w[on], w.f.mum); await sync(w.f); return reads(w.dad, 'SECRET');
    }, (seen) => expect(seen).toBe(0));

  it.each(['phone', 'laptop'] as const)('do not reach the other adult by a typo fix in another field on the %s', async (on) => {
    const w = await crossed('after');
    await editEntry(w[on], { title: 'Day One' }); await editTodo(w[on], { title: 'Dig!' }); await editProject(w[on], { title: 'Garden!' }); await sync(w.f);
    expect([shows(w.dad, w.f.mum), reads(w.dad, 'SECRET'), reads(w.dad, 'Garden!')]).toEqual([SHARED, 0, 1]);
  });

  for (const [who, back, again] of [['the same phone', 'phone', 'phone'], ['the two devices in turn', 'laptop', 'phone']] as const)
    holds(`do not reach the other adult when the project is unshared and shared again, by ${who}`, async () => {
      const w = await crossed('after'); await unshare(w[back]); await sync(w.f); await share(w[again]); await sync(w.f); return { reads: reads(w.dad, 'SECRET'), tiers: tiers(w.phone) };
    }, (seen) => expect(seen).toEqual({ reads: 0, tiers: FAMILY }));

  holds('do not reach the other adult by a typo fix when the entry and the to-do were linked to a project that was shared already', async () => {
    const w = await start(), { f, phone, laptop, dad } = w;
    await newProject(phone, OTHER, 'Shared already', 'q', true); await sync(f); await others(laptop, 10);
    await editEntry(laptop, { text: SECRET.entry }); await editTodo(laptop, { notes: SECRET.todo });
    await editEntry(phone, { projectIds: [OTHER] }); await editTodo(phone, { projectId: OTHER }); await sync(f);
    await editEntry(phone, { text: `${shows(phone, f.mum).entry}.` }); await editTodo(phone, { notes: `${shows(phone, f.mum).todo}.` }); await sync(f);
    return { reads: reads(dad, 'SECRET'), tiers: tiers(phone) };
  }, (seen) => expect(seen).toEqual({ reads: 0, tiers: { entry: 'family', todo: 'family', project: 'private' } }));

  holds('are not in the evidence file made from the shared entry, which keeps its earlier versions, and the warning before it counts the same ones', async () => {
    const w = await crossed('after'), warned = () => proofWarnings(snapOf(w.phone), w.f.mum, [{ item: ENTRY, type: 'entry' }]);
    const typed = [...await editEntry(w.phone, { text: 'once' }), ...await editEntry(w.phone, { text: 'twice' })]; await sync(w.f);
    // The phone has its own versions signed for; the laptop's, which are not going in, wait for a signature still.
    if ((await w.phone.f.requestBatch())?.state !== 'signed') throw new Error('not signed');
    const phoneOnly = warned();
    await days(w.f, 1);
    const events = await evidence(w.phone);
    return { phoneOnly, shared: events.filter((id) => w.moved.includes(id)).length, typed: typed.filter((id) => events.includes(id)).length, all: events.length, secret: w.secret.filter((id) => events.includes(id)).length };
  }, (seen) => expect(seen).toEqual({ phoneOnly: { unconfirmed: 0, leftOut: 0 }, shared: 1, typed: 2, all: 3, secret: 0 }));
});

/** The ids of the events in an evidence file made from the entry on `d`. */
async function evidence(d: Device): Promise<string[]> {
  const made = await d.f.proofBundle({ person: d.person, name: 'Mum', items: [{ item: ENTRY, type: 'entry', showText: true, includeMedia: false }] });
  if (!made.ok) throw new Error(made.reason);
  return (JSON.parse(made.text) as { items: { facts: { event: { id: string } }[] }[] }).items.flatMap((i) => i.facts.map((x) => x.event.id));
}

/** The person takes the item back and shares it again, and more than a week of days with signed batches passes, so that what those moves dropped is really erased. */
async function movedAndErased(w: Awaited<ReturnType<typeof crossed>>) {
  const before = (await stored(w.phone, w.moved)).length;
  await unshare(w.phone); await sync(w.f); await share(w.phone); await sync(w.f); await days(w.f, 9);
  return { before, left: (await stored(w.phone, w.moved)).length };
}
describe('words that drop out of view', () => {
  for (const order of ['after', 'before'] as const)
    holds(`are kept on both of the person's devices when they sort ${order} the share, after two more moves and a real erasure`, async () => {
      const w = await crossed(order), erased = await movedAndErased(w);
      // Something was erased, or this would show nothing.
      if (erased.left >= erased.before) throw new Error(`nothing was erased: ${JSON.stringify(erased)}`);
      return [await stored(w.phone, w.secret), await stored(w.laptop, w.secret), w.secret];
    }, ([phone, laptop, secret]) => { expect(secret).toHaveLength(3); expect(phone).toEqual(secret); expect(laptop).toEqual(secret); });

  for (const order of ['after', 'before'] as const)
    holds(`are not named to the other adult by a later move's purge when they sort ${order} the share`, async () => {
      const w = await crossed(order); await unshare(w.phone); await sync(w.f); await share(w.phone); await sync(w.f); return w.secret.filter((id) => reads(w.dad, id) > 0);
    }, (seen) => expect(seen).toEqual([]));

  it('that sort before the share do not reach the other adult by a typo fix, nor by unsharing and sharing again', async () => {
    const w = await crossed('before'), { f, phone, dad } = w;
    expect([shows(phone, f.mum), shows(dad, f.mum)]).toEqual([SHARED, SHARED]);
    await typo(phone, f.mum); await sync(f); await unshare(phone); await sync(f); await share(phone); await sync(f);
    expect([reads(dad, 'SECRET'), shows(dad, f.mum).entry]).toEqual([0, `${SHARED.entry}.`]);
  });

  it('are not written again by any device when nobody asks', async () => {
    for (const order of ['after', 'before'] as const) {
      const w = await crossed(order), of = (d: Device): string[] => [...snapOf(d).ledger.facts.values()].filter((x) => [ENTRY, TODO, PROJECT].includes(x.content.item)).map((x) => x.id).sort(), was = of(w.phone);
      await days(w.f, 2);
      expect([of(w.phone), of(w.laptop), reads(w.dad, 'SECRET')]).toEqual([was, was, 0]);
    }
  });
});

describe('an item that was taken back', () => {
  holds('shows what its private tier holds, not what another device wrote for the family meanwhile', async () => {
    const w = await start(), { f, phone, laptop } = w; await share(phone); await sync(f); await others(laptop, 10);
    await editEntry(laptop, { text: 'for the family' }); await editTodo(laptop, { notes: 'for the family' }); await editProject(laptop, { description: 'for the family' });
    await unshare(phone); await sync(f); return { shows: [shows(phone, f.mum), shows(laptop, f.mum)], tiers: tiers(laptop) };
  }, (seen) => expect(seen).toEqual({ shows: [SHARED, SHARED], tiers: PRIVATE }));

  // Tier alone can't tell these from words written after the unshare: the edit says which `create` its writer had seen (the mark `on`).
  holds('does not give the family, when shared once more, private words from a device that had seen neither move', async () => {
    const w = await start(), { f, phone, laptop, dad } = w; await others(laptop, 20);
    const secret = await writeSecrets(laptop); await share(phone); const back = await unshare(phone); await sync(f);
    const l = (id: string): bigint => BigInt(snapOf(phone).ledger.facts.get(id)!.l);
    if (!secret.every((x) => back.every((b) => l(x) > l(b)))) throw new Error('the words do not sort after the unshare');
    if (reads(dad, 'SECRET') !== 0) throw new Error('given before the share');
    await share(phone); await sync(f); return reads(dad, 'SECRET');
  }, (seen) => expect(seen).toBe(0));

  it('is not shared again by a device that had not seen that, and what is typed next stays private', async () => {
    const w = await start(), { f, phone, laptop, dad } = w; await share(phone); await sync(f); await others(laptop, 12);
    await editEntry(laptop, { title: 'Day One' }); await editTodo(laptop, { title: 'Dig!' }); await editProject(laptop, { title: 'Garden!' });
    await unshare(phone); await sync(f); expect([tiers(phone), tiers(laptop)]).toEqual([PRIVATE, PRIVATE]);
    await writeSecrets(phone); await sync(f); await days(f, 1);
    expect([tiers(laptop), reads(dad, 'SECRET')]).toEqual([PRIVATE, 0]);
  });
});

describe('two moves that had not seen each other', () => {
  // The phone's move wins and carries the older text; the laptop's own move had the newer one.
  async function movers() {
    const w = await start(), { f, phone, laptop } = w; await others(phone, 10);
    const later = await editEntry(laptop, { text: 'typed later' }); const own = await share(laptop); await share(phone); await sync(f);
    return { ...w, later, own };
  }
  it('leave every device with one text and the item shared', async () => {
    const w = await movers(); expect([shows(w.laptop, w.f.mum), shows(w.dad, w.f.mum), tiers(w.laptop)]).toEqual([shows(w.phone, w.f.mum), shows(w.phone, w.f.mum), FAMILY]);
  });
  holds('do not let the next move lose the text the losing one carried: it goes from the family and is kept in private, in the list of what the entry doesn\'t show', async () => {
    const w = await movers(), carried = w.own.find((id) => { const c = snapOf(w.laptop).ledger.facts.get(id)?.content; return c?.item === ENTRY && c.op === 'create'; })!;
    const erased = await movedAndErased({ ...w, secret: w.later, moved: [...snapOf(w.phone).model.items.get(itemKey(w.f.mum, TODO, 'todo'))!.result.state!.factIds] });
    if (erased.left >= erased.before) throw new Error('nothing was erased');
    return { left: await stored(w.phone, [carried]), listed: [w.phone, w.laptop].map((d) => leftOut(snapOf(d), w.f.mum, ENTRY, 'entry', w.f.mum).map((p) => [p.tierName, p.fields])) };
  }, (seen) => expect(seen).toEqual({ left: [], listed: [[['private', { text: 'typed later' }]], [['private', { text: 'typed later' }]]] }));
});

it('an old edit does not bring back text the person has cleared since, once the clearing has been erased', async () => {
  const w = await start(), { f, phone, laptop, dad } = w;
  await editEntry(laptop, { text: 'SECRET and old' }); // never sent until later
  f.all.splice(f.all.indexOf(laptop), 1);
  const cleared = await editEntry(phone, { text: '' }); await share(phone); await sync(f); await days(f, 9);
  expect(await stored(phone, cleared)).toEqual([]);
  f.all.push(laptop); await sync(f);
  expect([shows(phone, f.mum).entry, shows(laptop, f.mum).entry, shows(dad, f.mum).entry, reads(dad, 'SECRET')]).toEqual(['', '', '', 0]);
});

describe('the evidence file', () => {
  const batched = async (w: Awaited<ReturnType<typeof start>>) => { for (const d of [w.phone, w.laptop]) await d.f.requestBatch(); await sync(w.f); };

  it('of an entry shared, taken back and shared again within the week holds the present version, and none that a move dropped', async () => {
    const w = await start(), creates = async (by: Promise<unknown>) => { await by; return snapOf(w.phone).model.items.get(itemKey(w.f.mum, ENTRY, 'entry'))!.result.state!.factIds.at(-1)!; };
    const first = await creates(share(w.phone)), back = await creates(unshare(w.phone)), again = await creates(share(w.phone)); await sync(w.f); await batched(w);
    expect(new Set([first, back, again]).size).toBe(3); expect((await stored(w.phone, [first, back, again])).length).toBe(3);
    expect(await evidence(w.phone)).toEqual([again]);
  });

  it('of an entry deleted after it was shared holds what its last readers had and the deletion, and no private word', async () => {
    const w = await start(); await others(w.laptop, 10); const secret = await editEntry(w.laptop, { text: SECRET.entry }); await share(w.phone); await sync(w.f);
    const [typed] = await editEntry(w.phone, { text: 'shared on' }), [gone] = await remove(w.phone); await sync(w.f); await batched(w);
    const events = await evidence(w.phone);
    expect(events).toEqual(expect.arrayContaining([typed, gone])); expect(events).toHaveLength(3); expect(events).not.toContain(secret[0]);
  });
});

describe('the mark a private change carries', () => {
  const marks = (d: Device, id: string) => [...snapOf(d).ledger.facts.values()].filter((f) => f.content.item === id && f.content.type !== 'purge').sort((x, y) => Number(BigInt(x.l) - BigInt(y.l))).map((f) => [f.tierName, f.content.op, f.content.set?.on]);
  const latest = (d: Device, id: string, type: 'entry' | 'todo' | 'project') => snapOf(d).model.items.get(itemKey(d.person, id, type))!.result.state!;

  it('names the `create` it was written on, is dropped by a move and is never on the other adult\'s device or a child\'s', async () => {
    const w = await start(), { f, phone, laptop, dad } = w, child = await f.open('child'), first = latest(phone, TODO, 'todo').factIds[0];
    await writeSecrets(laptop); await tick(laptop); await sync(f);
    expect(marks(phone, TODO)).toEqual([['private', 'create', undefined], ['private', 'edit', first], ['private', 'tick', first]]);
    // It is no field of the item, so no page, move or later edit can take it along.
    for (const d of [phone, laptop]) for (const [id, type] of [[ENTRY, 'entry'], [TODO, 'todo'], [PROJECT, 'project']] as const) expect('on' in latest(d, id, type).fields).toBe(false);
    await share(phone); await editTodo(phone, { notes: 'for all' }); await tick(phone, 'untick'); await sync(f);
    const shared = marks(dad, TODO); expect(shared).toEqual([['family', 'create', undefined], ['family', 'tick', undefined], ['family', 'edit', undefined], ['family', 'untick', undefined]]);
    expect(marks(child, TODO)).toEqual(shared);
    const family = latest(phone, TODO, 'todo').factIds[0]; await unshare(laptop); const back = latest(laptop, TODO, 'todo').factIds[0]; await editTodo(laptop, { notes: 'mine again' }); await sync(f);
    expect(marks(phone, TODO).filter(([tier, , on]) => tier === 'private' && on !== first)).toEqual([['private', 'create', undefined], ['private', 'create', family], ['private', 'edit', back]]);
    await share(laptop); await sync(f);
    for (const d of [dad, child]) for (const id of [ENTRY, TODO, PROJECT]) expect(marks(d, id).filter(([, , on]) => on !== undefined)).toEqual([]);
  });

  it('tells a device\'s own later words from the unseen ones, and an edit without it is read by its tier', async () => {
    const w = await start(), { f, phone, laptop } = w; await others(laptop, 20);
    const first = latest(laptop, ENTRY, 'entry').factIds[0]!; await editEntry(laptop, { text: 'unseen' }); await share(phone); await unshare(phone); await sync(f);
    expect(shows(phone, f.mum).entry).toBe(SHARED.entry);
    await editEntry(laptop, { title: 'seen' }); await sync(f); expect(latest(phone, ENTRY, 'entry').fields).toMatchObject({ title: 'seen', text: SHARED.entry });
    // As 0.4.0 writes it: no mark.
    const { ledger } = snapOf(phone), l = (BigInt(ledger.openedHighWater) + 1n).toString(), counter = Math.max(...(await laptop.store.events()).filter((r) => r.authored).map((r) => r.c!)) + 1;
    const plain = f.sc.fx.sealWith(laptop.key, 'mum', 'private', { l, type: 'entry', item: ENTRY, op: 'edit', set: { text: 'no mark' } }, counter);
    await phone.f.receive([plain]); expect(shows(phone, f.mum).entry).toBe('no mark');
    const stale = f.sc.fx.sealWith(laptop.key, 'mum', 'private', { l: (BigInt(l) + 1n).toString(), type: 'entry', item: ENTRY, op: 'edit', set: { text: 'old mark', on: first } }, counter + 1);
    await phone.f.receive([stale]); expect(shows(phone, f.mum).entry).toBe('no mark');
  });

  it('the time a project was marked done, on a device that writes no mark and took the project back as another did, isn\'t given to the family by the next share', async () => {
    const w = await start(), { f, phone, laptop, dad } = w; await share(phone); await sync(f); await others(phone, 20);
    await unshare(laptop);
    const l = (BigInt(snapOf(laptop).ledger.openedHighWater) + 1n).toString(), counter = Math.max(...(await laptop.store.events()).filter((r) => r.authored).map((r) => r.c!)) + 1;
    const done = f.sc.fx.sealWith(laptop.key, 'mum', 'private', { l, type: 'project', item: PROJECT, op: 'edit', set: { status: 'done' } }, counter);
    await unshare(phone); await hand(laptop, phone); await phone.f.receive([done]);
    // It counts and stands in the present tier, before the latest `create`: one of the project's earlier versions, so only what the project shows decides what goes along.
    expect(latest(phone, PROJECT, 'project')).toMatchObject({ fields: { status: 'active' }, factIds: expect.arrayContaining([done.id]) });
    await share(phone); await sync(f);
    const sets = [...snapOf(dad).ledger.facts.values()].filter((x) => x.content.item === PROJECT && x.content.op === 'create').map((x) => x.content.set!);
    expect(sets.length).toBeGreaterThan(1); for (const set of sets) expect(set).not.toHaveProperty('status_at');
  });

  it('a tick from a device that had seen neither move isn\'t given to the family by the next share', async () => {
    const w = await start(), { f, phone, laptop, dad } = w; await others(laptop, 20);
    await tick(laptop); await share(phone); await unshare(phone); await sync(f);
    expect([isDone(phone, f.mum), isDone(laptop, f.mum)]).toEqual([false, false]);
    await share(phone); await sync(f); expect(isDone(dad, f.mum)).toBe(false);
  });
});

describe('what is not words', () => {
  holds('a tick made in private while the to-do was shared: both adults see the same', async () => {
    const w = await crossed('after', 'phone', (d) => tick(d)); return [isDone(w.phone, w.f.mum), isDone(w.laptop, w.f.mum), isDone(w.dad, w.f.mum)];
  }, (seen) => expect(new Set(seen).size).toBe(1));
  holds('a link changed in private does not make a typo fix move the shared entry', async () => {
    const w = await crossed('after', 'phone', (d) => editEntry(d, { projectIds: [] })); await editEntry(w.phone, { title: 'Day One' }); await sync(w.f); return tiers(w.phone).entry;
  }, (seen) => expect(seen).toBe('family'));
});

describe('a to-do written in private, in a project that was being shared', () => {
  const NEW = idOf(0xd2);
  holds('is not given to the other adult by a typo fix', async () => {
    const w = await start(), { f, phone, laptop, dad } = w; await newTodo(laptop, NEW, 'SECRET errand', '', PROJECT); await share(phone); await sync(f);
    if (reads(dad, 'SECRET') !== 0) throw new Error('given already');
    await editTodo(phone, { title: 'SECRET errands' }, NEW); await sync(f); return { reads: reads(dad, 'SECRET'), kept: todoById(snapOf(phone), f.mum, NEW, { nowSec: 1, tz: 'UTC' }, f.mum) !== null };
  }, (seen) => expect(seen).toEqual({ reads: 0, kept: true }));
});

// A form or a draft that was open while another device shared its item: src/lib/ui/share/project.test.ts and forms.test.ts.

it('the device that shared the item can unshare it and delete it at once', async () => {
  const w = await crossed('after'); await unshare(w.phone); expect(tiers(w.phone)).toEqual(PRIVATE); await share(w.phone); await remove(w.phone);
  expect(tiers(w.phone)).toEqual({ entry: null, todo: null, project: null });
});
