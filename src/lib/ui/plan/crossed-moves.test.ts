import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { days, type Device, editEntry, editProject, editTodo, ENTRY, hand, idOf, isDone, newEntry, newProject, newTodo, OTHER, others, PROJECT, reads, remove, shows, snapOf, stored, sync, tick, tiers, TODO, twoAdults, write } from '../../../../test/fixtures/two-adults';
import * as rules from '../../../../test/fixtures/rules-0.4.0/rules';
import { itemKey, parseWire, toHex } from '../../core';
import { purgeIds } from '../../core/model/dropped';
import { leftOut } from '../../core/model/left-out';

// Two devices of one person share a project, or take it back, before they have seen each other (spec 05 §7, 06 §3 "Left out"). One of the two moves wins. What the person takes back afterwards isn't given to
// anybody again by the losing one, and what only the losing one held is in the list of what an item doesn't show.

const old = vi.hoisted(() => ({ purges: false }));
vi.mock('../../core/model/dropped', async (real) => { const now = await real<typeof import('../../core/model/dropped')>(); return { ...now, purgeIds: (...a: Parameters<typeof now.purgeIds>) => (old.purges ? rules.purgeIds(a[0], a[1], a[2], a[3]) : now.purgeIds(...a)) }; });

const open: Awaited<ReturnType<typeof twoAdults>>[] = [];
afterEach(async () => { old.purges = false; for (const f of open.splice(0)) await f.close(); });
type Kind = 'entry' | 'todo' | 'project';
const IDS: [string, Kind][] = [[ENTRY, 'entry'], [TODO, 'todo'], [PROJECT, 'project']];
async function start() {
  const f = await twoAdults(); open.push(f);
  const phone = await f.open('phone'), laptop = await f.open('laptop'), dad = await f.open('dad');
  await newProject(phone, PROJECT, 'Garden', 'fine'); await newTodo(phone, TODO, 'Dig', 'fine', PROJECT); await newEntry(phone, ENTRY, 'Day one', 'fine', [PROJECT]);
  await sync(f);
  return { f, phone, laptop, dad };
}
const share = (d: Device) => editProject(d, { shared: true }), unshare = (d: Device) => editProject(d, { shared: false });
const words = async (d: Device, w: string) => { await editEntry(d, { text: `${w} entry` }); await editTodo(d, { notes: `${w} to-do` }); await editProject(d, { description: `${w} project` }); };
const list = (d: Device, id: string, type: Kind) => leftOut(snapOf(d), d.person, id, type, d.person);
/** Which of the three items has these words in its list. */
const inList = (d: Device, w: string) => IDS.map(([id, type]) => list(d, id, type).some((p) => JSON.stringify(p.fields).includes(w)));
/** What the list of each of Mum's items holds on another person's device. */
const theirs = (d: Device, owner: string) => IDS.map(([id, type]) => leftOut(snapOf(d), owner, id, type, d.person).map((p) => p.fields));
const onPage = (d: Device, w: string) => JSON.stringify(shows(d, d.person)).includes(w);
const ALL = [true, true, true], NOTHING = { entry: null, todo: null, project: null }, PRIVATE = { entry: 'private', todo: 'private', project: 'private' };

describe('two devices took it back at once', () => {
  it('the losing words are still in the list after two more moves in step and another real erasure', async () => {
    const { f, phone, laptop } = await start(); await share(phone); await sync(f); await others(phone, 10);
    await words(laptop, 'LAPTOP'); await words(phone, 'PHONE'); await unshare(laptop); await unshare(phone); await sync(f);
    expect([onPage(phone, 'LAPTOP'), inList(phone, 'LAPTOP')], 'just crossed').toEqual([false, ALL]);
    await days(f, 9); expect(inList(phone, 'LAPTOP'), 'nine days on').toEqual(ALL);
    await share(phone); await sync(f); expect(inList(phone, 'LAPTOP'), 'shared again').toEqual(ALL);
    await unshare(phone); await sync(f); expect(inList(phone, 'LAPTOP'), 'taken back again').toEqual(ALL);
    await days(f, 9); expect([onPage(phone, 'LAPTOP'), inList(phone, 'LAPTOP')], 'after the second erasure').toEqual([false, ALL]);
  });

  it('with the same words: a later ordinary edit puts nothing in the list', async () => {
    const { f, phone, laptop } = await start(); await share(phone); await sync(f); await others(phone, 10); await unshare(laptop); await unshare(phone); await sync(f);
    expect(IDS.map(([id, t]) => list(phone, id, t).length)).toEqual([0, 0, 0]);
    await words(phone, 'NEXT'); await sync(f); expect(IDS.map(([id, t]) => list(phone, id, t).length)).toEqual([0, 0, 0]);
  });

  it('a piece whose words the other adult was given says so, also when the words they had are erased', async () => {
    const { f, phone, laptop, dad } = await start(); await share(phone); await sync(f); await others(phone, 10); await words(laptop, 'LAPTOP'); await sync(f); await editEntry(phone, { text: 'PHONE' });
    await unshare(laptop); await editEntry(laptop, { title: 'x' }); await editEntry(phone, { text: 'PHONE two' }); await unshare(phone); await sync(f);
    const pieces = (d: Device) => list(d, ENTRY, 'entry').filter((p) => p.tierName === 'private' && typeof p.fields.text === 'string' && reads(dad, p.fields.text) > 0).map((p) => [p.fields.text, p.given]);
    expect(pieces(phone)).toEqual([['LAPTOP entry', true]]); await days(f, 9); expect(pieces(phone)).toEqual([['LAPTOP entry', true]]);
    const tablet = await f.open('tablet'); await sync(f); expect(pieces(tablet)).toEqual([['LAPTOP entry', true]]);
  });
});

it('the words of a device that shared and took back while another shared are in the list, also once that one takes it back too', async () => {
  const { f, phone, laptop } = await start(); await words(laptop, 'LAPTOP'); await share(laptop); await unshare(laptop); await others(phone, 60); await share(phone); await sync(f);
  expect([tiers(phone).entry, onPage(phone, 'LAPTOP'), inList(phone, 'LAPTOP')], 'shared').toEqual(['family', false, ALL]);
  await unshare(phone); await sync(f);
  expect([tiers(phone).entry, onPage(phone, 'LAPTOP'), inList(phone, 'LAPTOP')], 'taken back').toEqual(['private', false, ALL]);
});

describe('two devices shared it at once', () => {
  it('the words only the losing one had are in the list', async () => {
    const { f, phone, laptop } = await start(); await others(phone, 20); await words(laptop, 'LAPTOP'); await share(laptop); await share(phone); await sync(f);
    expect(onPage(laptop, 'LAPTOP')).toBe(false); expect(inList(laptop, 'LAPTOP')).toEqual(ALL);
  });

  it('one of them with nothing of its own: nothing is in the list, also after ordinary edits and once it is taken back', async () => {
    const { f, phone, laptop } = await start(); await others(phone, 20); await share(laptop); await share(phone); await sync(f); const none = () => { for (const d of [phone, laptop]) expect(IDS.map(([id, t]) => list(d, id, t))).toEqual([[], [], []]); };
    none(); await words(phone, 'NEXT'); await sync(f); none(); await unshare(laptop); await sync(f); none(); await days(f, 9); none();
  });

  it('and both take it back at once: what only the losing share held is in the list once', async () => {
    const { f, phone, laptop } = await start(); await others(phone, 20); await words(laptop, 'LAPTOP'); await share(laptop); await share(phone); await sync(f);
    await unshare(laptop); await unshare(phone); await sync(f); const once = () => { for (const d of [phone, laptop]) expect(IDS.map(([id, t]) => list(d, id, t).length)).toEqual([1, 1, 1]); expect(inList(phone, 'LAPTOP')).toEqual(ALL); };
    once(); await days(f, 9); once();
  });

  it('the other adult and a child, who can\'t tell what was taken back, have nothing in the list, also of what was corrected on the losing share', async () => {
    const { f, phone, laptop, dad } = await start(); await others(phone, 40); await words(laptop, 'LAPTOP'); await share(laptop); await words(laptop, 'LATER'); await share(phone); await sync(f); const child = await f.open('child'); await sync(f);
    expect(inList(phone, 'LATER')).toEqual(ALL); for (const d of [dad, child]) { expect([shows(d, f.mum).entry, reads(d, 'LATER')]).toEqual(['fine', 3]); expect(theirs(d, f.mum)).toEqual([[], [], []]); }
  });

  /** Both share, the phone's wins, and nine days later the person takes the project back. A child's new phone comes nine days after that: the relays kept their promise to delete what they were asked to. */
  const later = async () => {
    const { f, phone, laptop } = await start(); await others(phone, 20); await share(laptop); await share(phone); await sync(f);
    await days(f, 9); // 0.4.0 lets nobody take back a move of its own sooner
    await unshare(phone); await sync(f); expect(tiers(phone)).toEqual(PRIVATE); await days(f, 9);
    const child = await f.open('child'); await sync(f);
    return shows(child, f.mum);
  };
  it('once it is taken back, a child\'s phone set up later is given nothing of it', async () => { expect(await later()).toEqual(NOTHING); });
  it('as it was with what 0.4.0 names in a purge', async () => { old.purges = true; expect(await later()).toEqual(NOTHING); });
  it('and once it is deleted instead, by the device whose share won or by the one whose share lost', async () => {
    for (const by of ['phone', 'laptop'] as const) {
      const w = await start(), { f, phone, laptop } = w; await others(phone, 20); await share(laptop); await share(phone); await sync(f); await remove(w[by]); await sync(f); await days(f, 9);
      const child = await f.open('child'); await sync(f); expect(shows(child, f.mum), by).toEqual(NOTHING);
    }
  });
  it('and as it is after a share and a take-back in step', async () => {
    const { f, phone } = await start(); await share(phone); await sync(f); await unshare(phone); await sync(f); await days(f, 9);
    const child = await f.open('child'); await sync(f); expect(shows(child, f.mum)).toEqual(NOTHING);
  });
});

describe('what a person has taken back is in nobody else\'s list', () => {
  it('after an ordinary share, corrections, a take-back and, nine days later, a new share; nor in the person\'s own', async () => {
    const { f, phone, laptop, dad } = await start(), child = await f.open('child'); await sync(f);
    await share(phone); await sync(f); await words(phone, 'WITHDRAWN'); await sync(f); expect(shows(dad, f.mum).entry).toBe('WITHDRAWN entry');
    await words(phone, 'fine again'); await sync(f); await unshare(phone); await sync(f); await days(f, 9); await share(phone); await sync(f);
    for (const d of [phone, laptop, dad, child]) expect([d.name, theirs(d, f.mum)]).toEqual([d.name, [[], [], []]]);
  });
  it('nor is a change that reaches the family only after the take-back and a new share, which the person\'s own list has', async () => {
    const { f, phone, laptop, dad } = await start(); await share(phone); await sync(f); await others(phone, 20); await editEntry(laptop, { text: 'LATE' }); await unshare(phone); await sync(f); await share(phone); await sync(f);
    expect([shows(dad, f.mum).entry, reads(dad, 'LATE')]).toEqual(['fine', 1]); expect([theirs(phone, f.mum), theirs(dad, f.mum)]).toEqual([[[{ text: 'LATE' }], [], []], [[], [], []]]);
  });
});

it('what only a losing share held stays in the list of somebody who shares all they have, once the last of their private facts is erased', async () => {
  const { f, phone, laptop } = await start(); await words(laptop, 'LAPTOP'); await share(laptop); for (const w of ['one', 'two', 'three', 'PHONE']) await words(phone, w); await share(phone); await others(phone, 6, [PROJECT]); await sync(f);
  expect([shows(phone, f.mum).entry, inList(phone, 'LAPTOP')]).toEqual(['PHONE entry', ALL]); await days(f, 9, [PROJECT]);
  expect([...snapOf(phone).ledger.facts.values()].filter((x) => x.vaultOwner === f.mum && x.tierName === 'private')).toEqual([]); for (const d of [phone, laptop]) expect(inList(d, 'LAPTOP')).toEqual(ALL);
});

describe('a project that two devices shared at once is taken back', () => {
  const PHOTO = { media_id: idOf(0xf1), type: 'photo', mime: 'image/jpeg', size: 10, sha256: 'ab'.repeat(32), key: 'cd'.repeat(32) };
  /** The laptop's share loses. It alone has the words, a photo, a date, a link, a status and a tick. */
  async function crossed() {
    const w = await start(), { f, phone, laptop } = w; await others(phone, 40);
    const edit = (item: string, type: Kind, set: Record<string, unknown>) => write(laptop, [{ vaultOwner: f.mum, tierName: 'private', content: { type, item, op: 'edit', set } }]);
    await words(laptop, 'LAPTOP'); await edit(ENTRY, 'entry', { media: [PHOTO], date: '2026-03-03', project_ids: [PROJECT, OTHER] }); await edit(TODO, 'todo', { deadline: { kind: 'hard', date: '2026-04-04' } }); await edit(PROJECT, 'project', { status: 'done' }); await tick(laptop);
    const losing = (await share(laptop)).filter((id) => snapOf(laptop).ledger.facts.get(id)!.content.type !== 'purge'); expect(losing).toHaveLength(4); await share(phone); await sync(f); // its purges are never erased
    expect([shows(phone, f.mum), shows(laptop, f.mum), isDone(laptop, f.mum)]).toEqual([{ entry: 'fine', todo: 'fine', project: 'fine' }, { entry: 'fine', todo: 'fine', project: 'fine' }, false]);
    return { ...w, losing };
  }
  const LEFT = [
    { text: 'LAPTOP entry', media: [PHOTO], date: '2026-03-03', project_ids: [PROJECT, OTHER] }, { notes: 'LAPTOP to-do', deadline: { kind: 'hard', date: '2026-04-04' }, done: true }, { description: 'LAPTOP project', status: 'done' },
  ];
  /** All that the list of each item holds, put together. */
  const lists = (d: Device) => IDS.map(([id, type]) => Object.assign({}, ...list(d, id, type).map((p) => ({ ...p.fields, ...(p.done === undefined ? {} : { done: p.done }) }))));

  it('what only the losing share held is in the list at once, after a real erasure, after opening the app again and on a tablet set up later; nobody else gets it', async () => {
    const { f, phone, laptop, dad, losing } = await crossed(), had = reads(dad, 'LAPTOP');
    await unshare(phone); await sync(f); for (const d of [phone, laptop]) expect([tiers(d), lists(d)]).toEqual([PRIVATE, LEFT]);
    await days(f, 9); expect(await stored(laptop, losing)).toEqual([]); for (const d of [phone, laptop]) expect(lists(d)).toEqual(LEFT);
    await laptop.reopen(); expect(lists(laptop)).toEqual(LEFT);
    const tablet = await f.open('tablet'), child = await f.open('child'); await sync(f);
    expect([lists(tablet), shows(tablet, f.mum).entry, isDone(tablet, f.mum)]).toEqual([LEFT, 'fine', false]);
    expect([shows(child, f.mum), reads(child, 'LAPTOP'), reads(child, 'ab'.repeat(32))]).toEqual([NOTHING, 0, 0]);
    // Shared once more, and corrected: none of it goes along, to the child or to the other adult, who has what the losing share gave them and nothing new.
    for (const d of [phone, laptop]) { await share(d); await sync(f); await editEntry(d, { title: d.name }); await editTodo(d, { title: d.name }); await sync(f); await unshare(d); await sync(f); }
    expect([shows(child, f.mum), reads(child, 'LAPTOP'), reads(child, 'ab'.repeat(32)), isDone(child, f.mum), reads(dad, 'LAPTOP')]).toEqual([{ entry: 'fine', todo: 'fine', project: 'fine' }, 0, 0, false, had]);
    await days(f, 9); for (const d of [phone, laptop, tablet]) expect(lists(d)).toEqual(LEFT);
  });

  it('a take-back that can\'t be stored leaves everything as it was, and one that is stored is whole when the app is opened again', async () => {
    const { f, phone } = await crossed(), ids = async () => (await phone.store.events()).map((r) => r.id).sort(), was = await ids(), seen = [tiers(phone), shows(phone, f.mum)], { commit } = phone.store;
    phone.store.commit = async () => { throw new Error('the disk is full'); };
    await expect(unshare(phone)).rejects.toThrow(); phone.store.commit = commit;
    expect([await ids(), tiers(phone), shows(phone, f.mum)]).toEqual([was, ...seen]); await phone.reopen(); expect([await ids(), tiers(phone), shows(phone, f.mum)]).toEqual([was, ...seen]);
    await unshare(phone); await phone.reopen(); expect([tiers(phone), lists(phone)]).toEqual([PRIVATE, LEFT]);
  });

  /** The laptop gets the phone's take-back one fact at a time: what `look` says of it after each. */
  async function pieces(look: (laptop: Device, n: number, piece: string) => void) {
    const { phone, laptop } = await crossed(), made = await unshare(phone), rows = new Map((await phone.store.events()).map((r) => [r.id, r.wire]));
    for (const id of made) {
      await laptop.f.receive([parseWire(rows.get(id)!)]);
      const { type, item, set } = snapOf(laptop).ledger.facts.get(id)!.content, about = type === 'purge' ? set!.item : item, n = IDS.findIndex(([x]) => x === about); look(laptop, n, `${type} of ${IDS[n]![1]}`);
    }
    expect([tiers(laptop), lists(laptop)]).toEqual([PRIVATE, LEFT]);
  }
  it('a device that gets the take-back piece by piece never shows the losing words, and has them in the list in the end', async () => {
    await pieces((d, _, piece) => expect(shows(d, d.person), piece).toEqual({ entry: 'fine', todo: 'fine', project: 'fine' }));
  });
  it('and has them in the list all the while', async () => { await pieces((d, n, piece) => expect(lists(d)[n], piece).toEqual(LEFT[n])); });
});

it('words of a shared entry that another device\'s had replaced unseen stay in the list when it is taken back, also once their writer has gone on', async () => {
  const { f, phone, laptop } = await start(); await share(phone); await sync(f); await others(phone, 20);
  // Both correct the shared entry at once. The phone's words win, so the laptop never sees FIRST on a page again, and writes on over the phone's.
  await editEntry(laptop, { text: 'FIRST' }); await editEntry(phone, { text: 'OTHER' }); await hand(phone, laptop, f.sent); expect(shows(laptop, f.mum).entry).toBe('OTHER'); await editEntry(laptop, { text: 'SECOND' });
  // The phone has none of the laptop's words yet when it takes the project back and shares it once more.
  await unshare(phone); await share(phone); await sync(f); expect(shows(phone, f.mum).entry).toBe('OTHER');
  const both = () => { for (const d of [phone, laptop]) expect(list(d, ENTRY, 'entry').map((p) => p.fields.text).sort()).toEqual(['FIRST', 'SECOND']); };
  both(); await unshare(phone); await sync(f); both(); await days(f, 9); both(); expect(reads(phone, 'FIRST')).toBe(1);
});

describe('whether another person was given the words of a piece', () => {
  const given = (d: Device) => IDS.map(([id, type]) => list(d, id, type).map((p) => p.given));
  it('isn\'t known to have happened for private words that crossed a first share, and can\'t be known once something that others read has been erased', async () => {
    const { f, phone, laptop, dad } = await start(); await others(laptop, 20); await words(laptop, 'LAPTOP'); await share(phone); await sync(f);
    expect([given(phone), reads(dad, 'LAPTOP')]).toEqual([[[false], [false], [false]], 0]); await days(f, 9); expect(given(phone)).toEqual([[false], [false], [false]]);
    await unshare(phone); await sync(f); expect(given(phone)).toEqual([[false], [false], [false]]);
    await days(f, 9); expect(given(phone)).toEqual([[null], [null], [null]]); const tablet = await f.open('tablet'); await sync(f); expect(given(tablet)).toEqual([[null], [null], [null]]);
  });
  it('is said of private words that the family was given in another version', async () => {
    const { f, phone, laptop } = await start(); await others(laptop, 20); await words(laptop, 'SAME'); await share(phone); await words(phone, 'SAME'); await words(phone, 'NEXT'); await sync(f); expect(given(phone)).toEqual([[], [], []]);
    await unshare(phone); await sync(f); expect(given(phone)).toEqual([[true], [true], [true]]);
  });
  it('is said of a recording, an answer or a project link that the family was given, also when another stands beside it or the recording has got its words since', async () => {
    const { f, phone, laptop, dad } = await start(), note = (n: number, transcript?: string) => ({ media_id: idOf(0xf0 + n), type: 'audio', mime: 'audio/webm', size: 10, duration_s: 2, sha256: String(n).repeat(64), key: 'cd'.repeat(32), ...(transcript ? { transcript } : {}) }), turn = (text: string) => ({ from: 'person', text });
    const edit = (d: Device, tierName: 'private' | 'family', set: Record<string, unknown>) => write(d, [{ vaultOwner: f.mum, tierName, content: { type: 'entry', item: ENTRY, op: 'edit', set } }]), LINK = idOf(0xa9);
    await share(phone); await edit(phone, 'family', { media: [note(1)], turns: [turn('ANSWER one')] }); await sync(f); expect([reads(dad, idOf(0xf1)), reads(dad, 'ANSWER one')]).toEqual([1, 1]);
    // Taken back; the laptop goes on in private while the phone shares once more.
    await unshare(phone); await sync(f); await others(phone, 5);
    await edit(laptop, 'private', { media: [note(1), note(2)] }); await edit(laptop, 'private', { turns: [turn('ANSWER one'), turn('ANSWER two')] }); await edit(laptop, 'private', { project_ids: [PROJECT, LINK] }); await edit(laptop, 'private', { media: [note(1, 'A robin')] });
    await edit(laptop, 'private', { media: [note(3)] }); await edit(laptop, 'private', { turns: [turn('ANSWER three')] }); await edit(laptop, 'private', { project_ids: [LINK] }); await share(phone); await sync(f);
    expect(list(phone, ENTRY, 'entry').map((p) => [Object.keys(p.fields), p.given])).toEqual([[['media'], true], [['turns'], true], [['project_ids'], true], [['media'], true], [['media'], false], [['turns'], false], [['project_ids'], false]]);
  });
  it('is said of what a take-back kept of a losing share, also once that share is erased', async () => {
    const { f, phone, laptop } = await start(); await others(phone, 20); await words(laptop, 'LAPTOP'); await share(laptop); await share(phone); await sync(f); expect(given(laptop)).toEqual([[true], [true], [true]]);
    await unshare(phone); await sync(f); expect(given(laptop)).toEqual([[true], [true], [true]]); await days(f, 9); expect(given(laptop)).toEqual([[true], [true], [true]]);
  });
});

it('a share that reaches a device only after its take-back is ended by the next one, and what only that share held is in the list from the start', async () => {
  const { f, phone, laptop } = await start(); await words(laptop, 'LAPTOP'); await share(laptop); await others(phone, 40); await share(phone); await unshare(phone); await sync(f);
  expect([tiers(phone), tiers(laptop), inList(phone, 'LAPTOP')]).toEqual([PRIVATE, PRIVATE, ALL]);
  await share(phone); await sync(f); await unshare(phone); await sync(f); expect(inList(laptop, 'LAPTOP')).toEqual(ALL); await days(f, 9); expect(inList(laptop, 'LAPTOP')).toEqual(ALL);
  const child = await f.open('child'); await sync(f); expect([shows(child, f.mum), reads(child, 'LAPTOP')]).toEqual([NOTHING, 0]);
});

// Until the person asks for it (stop-sharing.test.ts), nothing ends a share that the device taking the project back hadn't seen, so the relays go on giving it out (05 §7).
it.fails('a share that the device taking the project back had not seen is given to nobody who is set up later', async () => {
  const { f, phone, laptop } = await start(); await words(laptop, 'LAPTOP'); await share(laptop); await others(phone, 40); await share(phone); await unshare(phone); await sync(f); await days(f, 9);
  const child = await f.open('child'); await sync(f); expect([shows(child, f.mum), reads(child, 'LAPTOP')]).toEqual([NOTHING, 0]);
});

it('a change that names a share is stored only as part of the take-back that ends it', async () => {
  const { f, phone, laptop } = await start(); await others(phone, 20); await words(laptop, 'LAPTOP'); await share(laptop); await share(phone); await sync(f);
  const item = snapOf(phone).model.items.get(itemKey(f.mum, ENTRY, 'entry'))!.result.state!.factIds, creates = item.filter((id) => snapOf(phone).ledger.facts.get(id)!.content.op === 'create'), losing = creates[0]!; expect(creates).toHaveLength(2);
  const content = { type: 'entry' as const, item: ENTRY }, base = { vaultOwner: f.mum, tierName: 'private' as const }, set = { date: '2026-01-01', mode: 'write', text: 'fine' };
  const kept = { ...base, content: { ...content, op: 'edit' as const, set: { text: 'LAPTOP entry', on: losing } } }, back = { ...base, content: { ...content, op: 'create' as const, set } };
  const purge = (ids: string[]) => ({ ...base, content: { type: 'purge' as const, item: idOf(0xb7), op: 'create' as const, set: { item: ENTRY, ids } } }), no = { ok: false, reason: 'refused', detail: 'not-present-tier' };
  expect(await phone.f.saveMany([kept])).toEqual(no); expect(await phone.f.saveMany([kept, back])).toEqual(no); expect(await phone.f.saveMany([kept, back, purge([creates[1]!])])).toEqual(no);
  // After the new `create` it is an ordinary change, with the ordinary mark, whatever it says.
  const all = (d: Device) => purgeIds(snapOf(d), f.mum, ENTRY, 'entry'), r = await laptop.f.saveMany([back, kept, purge(all(laptop))]); if (!r.ok) throw new Error(`refused: ${JSON.stringify(r)}`);
  expect(snapOf(laptop).ledger.facts.get(r.events[1]!.id)!.content.set!.on).toBe(r.events[0]!.id);
  expect(all(phone)).toEqual(expect.arrayContaining(creates)); expect((await phone.f.saveMany([kept, back, purge(all(phone))])).ok).toBe(true);
});

describe('the evidence file', () => {
  const file = async (d: Device, includeMedia = false, person = d.person) => {
    const made = await d.f.proofBundle({ person, name: 'Mum', items: [{ item: ENTRY, type: 'entry', showText: true, includeMedia }] }); if (!made.ok) throw new Error(made.reason);
    const items = (JSON.parse(made.text) as { items: { facts: { event: { id: string } }[]; media?: { sha256: string }[] }[] }).items;
    return { ids: items.flatMap((i) => i.facts.map((x) => x.event.id)), media: items.flatMap((i) => (i.media ?? []).map((m) => m.sha256)), summary: made.summary };
  };
  const listed = (d: Device) => list(d, ENTRY, 'entry').map((p) => p.id);
  const batched = async (w: Awaited<ReturnType<typeof start>>) => { for (const d of [w.phone, w.laptop]) await d.f.requestBatch(); await sync(w.f); };

  it('of a private entry has no version that is in the list', async () => {
    const w = await start(), { f, phone, laptop } = w; await share(phone); await sync(f); await others(phone, 10); await words(laptop, 'LAPTOP'); await unshare(laptop); await unshare(phone); await sync(f); await batched(w);
    const l = listed(phone); expect(l.length).toBeGreaterThan(0); expect((await file(phone)).ids.filter((id) => l.includes(id))).toEqual([]);
  });

  it('of a shared entry has no version, and no photo of one, from a device that missed a take-back and a new share', async () => {
    const w = await start(), { f, phone, laptop } = w; await share(phone); await sync(f); await others(phone, 20);
    const bytes = new Uint8Array(40).fill(7), hash = toHex(sha256(bytes));
    await write(laptop, [{ vaultOwner: f.mum, tierName: 'family', content: { type: 'entry', item: ENTRY, op: 'edit', set: { text: 'LAPTOP', media: [{ media_id: idOf(0xf1), type: 'photo', mime: 'image/jpeg', size: 40, sha256: hash, key: 'cd'.repeat(32) }] } }, blobs: [{ sha256: hash, bytes }] }]);
    await phone.f.receiveBlobs([{ sha256: hash, bytes }]);
    await unshare(phone); await share(phone); await sync(f); await phone.f.receiveBlobs([{ sha256: hash, bytes }]); await batched(w);
    const l = listed(phone); expect([shows(phone, f.mum).entry, l.length]).toEqual(['fine', 1]);
    const made = await file(phone, true); expect({ versions: made.ids.filter((id) => l.includes(id)), photos: made.media, missing: made.summary.mediaMissing }).toEqual({ versions: [], photos: [], missing: 0 });
  });

  it('of a shared entry has no version of a share that lost, nor of its words in another version, and keeps the ones the entry showed', async () => {
    const w = await start(), { f, phone, laptop } = w; await others(phone, 40); await words(laptop, 'LAPTOP'); await share(laptop); await editEntry(laptop, { text: 'LAPTOP entry', title: 'Twice' }); await editEntry(laptop, { text: 'LAPTOP two' }); await editEntry(laptop, { text: 'LAPTOP entry' });
    await share(phone); const typed = await editEntry(phone, { text: 'typed' }); await sync(f); await batched(w);
    const { ids } = await file(phone), create = snapOf(phone).model.items.get(itemKey(f.mum, ENTRY, 'entry'))!.result.state!.factIds.at(-2)!;
    expect(ids).toEqual([create, ...typed]); expect(JSON.stringify(ids.map((id) => snapOf(phone).ledger.facts.get(id)!.content))).not.toContain('LAPTOP');
  });

  it('that the other adult makes of a shared entry has nothing that the person took back or that lost to another share', async () => {
    const w = await start(), { f, phone, laptop, dad } = w; await share(phone); await sync(f); await editEntry(phone, { text: 'WITHDRAWN' }); await editEntry(phone, { text: 'fine again' }); await sync(f); await unshare(phone); await sync(f); await days(f, 9);
    await others(phone, 40); await editEntry(laptop, { text: 'LAPTOP' }); await share(laptop); await share(phone); await editEntry(phone, { text: 'typed' }); await sync(f); await batched(w); expect([reads(dad, 'WITHDRAWN'), reads(dad, 'LAPTOP')]).toEqual([1, 1]);
    const texts = async (d: Device) => new Set((await file(d, false, f.mum)).ids.map((id) => snapOf(d).ledger.facts.get(id)!.content.set!.text)); expect([await texts(dad), await texts(phone)]).toEqual([new Set(['fine again', 'typed']), new Set(['fine again', 'typed'])]);
  });

  it('names a dropped version by its id alone, in the mark of one that was written on it', async () => {
    const w = await start(), { f, phone } = w; await share(phone); await sync(f); await unshare(phone); await sync(f); await batched(w);
    const { ids } = await file(phone), named = ids.map((id) => snapOf(phone).ledger.facts.get(id)!.content.set!.on);
    expect(named).toHaveLength(1); expect(ids).not.toContain(named[0]); expect(snapOf(phone).ledger.facts.get(named[0] as string)!.tierName).toBe('family');
  });

  it('of an entry deleted while private has no version of a device that had not seen it move', async () => {
    const w = await start(), { f, phone, laptop } = w; await others(laptop, 30); const [secret] = await editEntry(laptop, { text: 'SECRET' }); await share(phone); await unshare(phone); await sync(f);
    expect(listed(phone)).toEqual([secret]); await batched(w); expect((await file(phone)).ids).not.toContain(secret);
    await remove(phone); await sync(f); await batched(w);
    expect((await file(phone)).ids).not.toContain(secret);
  });
});

it('the other adult learns the ids of a shared item\'s private versions from the share\'s purge, and nothing else of them', async () => {
  const { f, phone, dad } = await start(); for (let i = 0; i < 3; i++) await editEntry(phone, { text: `v${i}` }); await sync(f);
  const priv = [...snapOf(phone).ledger.facts.values()].filter((x) => x.tierName === 'private' && x.content.item === ENTRY).map((x) => x.id);
  await share(phone); await sync(f);
  const texts = [...snapOf(dad).ledger.openedContent.values()].map((c) => [c.type, JSON.stringify(c)] as const);
  expect(priv.map((id) => texts.filter(([, t]) => t.includes(id)).map(([type]) => type))).toEqual(priv.map(() => ['purge']));
  expect(snapOf(dad).model.items.get(itemKey(f.mum, ENTRY, 'entry'))!.result.state!.fields).not.toHaveProperty('on');
});
