import { afterEach, describe, expect, it } from 'vitest';
import { days, type Device, editEntry, editProject, editTodo, ENTRY, hand, idOf, isDone, newEntry, newProject, newTodo, others, PROJECT, reads, shows, snapOf, stored, sync, tick, tiers, TODO, twoAdults, write } from '../../../../test/fixtures/two-adults';
import { fakeSigner } from '../../../../test/fake-signer';
import { buildRootLock, inProcessLocks, itemKey, memoryKeyStore, memoryStore, newDeviceKey, openFathom, readFactTags, wireJson } from '../../core';
import { writeExport } from '../../core/export/export';
import { restore } from '../../core/export/restore';
import { insecureSeededRng } from '../../core/ports';
import { leftOut } from '../../core/model/left-out';
import { eventProof } from '../../core/sync/outbox-session';
import { entryDetail, projectDetail, todoById } from '../../views';
import { editTodoRequests } from './requests';

// The list of an item's words that are held and not shown (spec 06 §3 "Left out"): nothing a person wrote is ever gone without being in it, and ordinary use puts nothing in it.

const open: Awaited<ReturnType<typeof twoAdults>>[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
type Kind = 'entry' | 'todo' | 'project';
const IDS: [string, Kind][] = [[ENTRY, 'entry'], [TODO, 'todo'], [PROJECT, 'project']], SECRET = ['SECRET entry', 'SECRET to-do', 'SECRET project'];
async function start() {
  const f = await twoAdults(); open.push(f);
  const phone = await f.open('phone'), laptop = await f.open('laptop'), dad = await f.open('dad'), child = await f.open('child');
  await newProject(phone, PROJECT, 'Garden', 'fine'); await newTodo(phone, TODO, 'Dig', 'fine', PROJECT); await newEntry(phone, ENTRY, 'Day one', 'fine', [PROJECT]);
  await sync(f);
  return { f, phone, laptop, dad, child };
}
const share = (d: Device) => editProject(d, { shared: true }), unshare = (d: Device) => editProject(d, { shared: false });
const list = (d: Device, id: string, type: Kind, owner = d.person) => leftOut(snapOf(d), owner, id, type, d.person);
const lists = (d: Device) => IDS.map(([id, type]) => list(d, id, type).map((p) => ({ id: p.id, tier: p.tierName, ...p.fields, ...(p.done === undefined ? {} : { done: p.done }) })));
const secrets = async (d: Device) => [...await editEntry(d, { text: SECRET[0]! }), ...await editTodo(d, { notes: SECRET[1]! }), ...await editProject(d, { description: SECRET[2]! })];
const listed = (ids: readonly string[]) => ids.map((id, i) => [{ id, tier: 'private', [['text', 'notes', 'description'][i]!]: SECRET[i]! }]);

describe('words written in private that crossed a share', () => {
  for (const order of ['after', 'before'] as const) it(`are listed when they sort ${order} it: at once, after a real erasure, after opening the app again and on a tablet set up later`, async () => {
    const w = await start(); await others(order === 'after' ? w.laptop : w.phone, 10);
    const written = await secrets(w.laptop), first = IDS.map(([id, type]) => snapOf(w.phone).model.items.get(itemKey(w.f.mum, id, type))!.result.state!.factIds[0]!);
    await share(w.phone); await sync(w.f);
    for (const d of [w.phone, w.laptop]) expect(lists(d)).toEqual(listed(written));
    expect(list(w.laptop, ENTRY, 'entry')[0]).toMatchObject({ by: w.f.mum, writtenAt: snapOf(w.laptop).ledger.facts.get(written[0]!)!.createdAt, tierName: 'private', type: 'entry', item: ENTRY });
    await days(w.f, 9);
    // The `create`s the words stood on are really gone, so no fold has them any more.
    expect(await stored(w.phone, first)).toEqual([]);
    for (const d of [w.phone, w.laptop]) expect(lists(d)).toEqual(listed(written));
    await w.phone.reopen(); expect(lists(w.phone)).toEqual(listed(written));
    const tablet = await w.f.open('tablet'); await sync(w.f);
    expect(lists(tablet)).toEqual(listed(written));
    expect([reads(w.dad, 'SECRET'), reads(w.child, 'SECRET')]).toEqual([0, 0]);
  });

  it('are listed on a device restored from a backup made after the erasure', async () => {
    const w = await start(); await others(w.laptop, 10); const written = await secrets(w.laptop); await share(w.phone); await sync(w.f); await days(w.f, 9);
    const { sc, clock, mum } = w.f, { fx } = sc, rng = insecureSeededRng('backup'), { phone } = w;
    // Mum's own copies of the vault roots, as her phone keeps them (04 §4): the file is opened with her signer and nothing else.
    const locks = (['mum', 'sam', 'ada'] as const).map((v) => buildRootLock({ device: phone.key, recipient: mum, vaultId: fx.vaults[v].vaultId, root: fx.vaults[v].root, rng, clock }));
    await phone.store.commit({ events: { put: locks.map((e) => ({ id: e.id, wire: wireJson(e), kind: e.kind, author: e.pubkey, v: null, c: null, authored: false, storedAt: clock.nowSeconds() })) } });
    const file = await writeExport({ keyStore: phone.keyStore, store: phone.store, device: phone.key, person: mum, record: fx.record, app: 'fathom-test', rng, clock });
    const store = memoryStore(), keyStore = memoryKeyStore(), fathom = await openFathom({ store, keyStore, locks: inProcessLocks(), clock, rng, device: newDeviceKey(rng), person: mum, signer: null });
    try {
      expect(await restore({ file, signer: fakeSigner({ key: fx.people.mum.key, clock }), fathom, store, anchor: mum, familyId: fx.familyId, keyStore })).toMatchObject({ ok: true, dropped: 0 });
      expect(IDS.map(([id, type]) => leftOut(fathom.snapshot()!, mum, id, type, mum).map((p) => p.id))).toEqual(written.map((id) => [id]));
    } finally { await fathom.close(); }
  });

  it('are still sent to the person\'s other devices, before and after the `create` they stand on is erased', async () => {
    const w = await start(); await others(w.phone, 10); const written = await secrets(w.laptop); await share(w.phone); await hand(w.phone, w.laptop);
    const proofs = async () => { const rows = await w.laptop.store.events(); return written.map((id) => eventProof(rows.find((r) => r.id === id), snapOf(w.laptop), new Set()).kind); };
    expect(await proofs()).toEqual(['fact', 'fact', 'fact']);
    await sync(w.f); await days(w.f, 9);
    expect(snapOf(w.laptop).model.items.get(itemKey(w.f.mum, ENTRY, 'entry'))!.result.held).toEqual([{ id: written[0], reason: 'no-create' }]);
    expect(await proofs()).toEqual(['fact', 'fact', 'fact']);
  });

  it('a photo, a recording\'s words, a project\'s status, guided answers and a tick are listed too', async () => {
    const w = await start(); await others(w.laptop, 10);
    const media = [{ media_id: idOf(0xf1), type: 'photo', mime: 'image/jpeg', size: 10, sha256: 'ab'.repeat(32), key: 'cd'.repeat(32) }, { media_id: idOf(0xf2), type: 'audio', mime: 'audio/webm', size: 10, sha256: 'ac'.repeat(32), key: 'ce'.repeat(32), transcript: 'SECRET spoken' }];
    const turns = [{ from: 'fathom', text: 'How was it?' }, { from: 'person', text: 'SECRET answer' }];
    const edit = (item: string, type: Kind, set: Record<string, unknown>) => write(w.laptop, [{ vaultOwner: w.f.mum, tierName: 'private', content: { type, item, op: 'edit', set } }]);
    await edit(ENTRY, 'entry', { media }); await edit(ENTRY, 'entry', { turns }); await edit(PROJECT, 'project', { status: 'done' }); await tick(w.laptop); await share(w.phone); await sync(w.f);
    for (const d of [w.phone, w.laptop]) {
      expect(lists(d).map((l) => l.map(({ id: _, ...rest }) => rest))).toEqual([[{ tier: 'private', media }, { tier: 'private', turns }], [{ tier: 'private', done: true }], [{ tier: 'private', status: 'done' }]]);
      expect([isDone(d, w.f.mum), projectDetail(snapOf(d), w.f.mum, PROJECT, w.f.mum)!.project.status]).toEqual([false, 'active']);
    }
    expect([reads(w.dad, 'SECRET'), reads(w.dad, 'ab'.repeat(32)), reads(w.child, 'ab'.repeat(32)), isDone(w.dad, w.f.mum)]).toEqual([0, 0, 0, false]);
  });

  it('go from the list once the item says the same', async () => {
    const w = await start(); await others(w.laptop, 10); await secrets(w.laptop); await share(w.phone); await sync(w.f);
    await editEntry(w.phone, { text: SECRET[0]! }); await sync(w.f);
    expect(lists(w.laptop).map((l) => l.length)).toEqual([0, 1, 1]);
  });
});

it('what was written for the family while the item was taken back is listed, with the tier it was written in', async () => {
  const w = await start(); await share(w.phone); await sync(w.f); await others(w.laptop, 10);
  const [id] = await editEntry(w.laptop, { text: 'for the family' }); await unshare(w.phone); await sync(w.f);
  expect([shows(w.phone, w.f.mum).entry, lists(w.phone)[0]]).toEqual(['fine', [{ id, tier: 'family', text: 'for the family' }]]);
});

it('two devices that took the project back at once: the text of the one that sorts first is listed, once, also after an erasure; an older version seen by both is not', async () => {
  const w = await start(); await share(w.phone); await sync(w.f); await others(w.phone, 10);
  await editEntry(w.laptop, { text: 'laptop' }); await editEntry(w.phone, { text: 'phone' }); await unshare(w.laptop); await unshare(w.phone); await sync(w.f);
  const texts = (d: Device) => list(d, ENTRY, 'entry').map((x) => [x.tierName, x.fields.text]);
  for (const d of [w.phone, w.laptop]) expect([shows(d, w.f.mum).entry, texts(d)]).toEqual(['phone', [['private', 'laptop']]]);
  await days(w.f, 9); for (const d of [w.phone, w.laptop]) expect(texts(d)).toEqual([['private', 'laptop']]);
  // Shared and taken back with everyone in step: the `create`s before the latest had been seen, so they are earlier versions.
  await editEntry(w.phone, { text: 'after' }); await share(w.phone); await sync(w.f); await unshare(w.laptop); await sync(w.f);
  expect(texts(w.phone)).toEqual([['private', 'laptop']]);
});

describe('two devices correct one field at once, with no move between', () => {
  const NONE = { kind: 'none' as const }, rng = insecureSeededRng('two corrections');
  /** Whether what lost is anywhere for the person to read: among an item's earlier versions on its page, or in its list. */
  const found = (d: Device, owner: string, lost: string) => {
    const s = snapOf(d), pages = [entryDetail(s, owner, ENTRY, d.person), todoById(s, owner, TODO, { nowSec: 1_800_000_000, tz: 'UTC' }, d.person), projectDetail(s, owner, PROJECT, d.person)]; expect(pages).not.toContain(null);
    return { onPage: pages.map((p) => JSON.stringify(p).includes(lost)), listed: IDS.map(([id, type]) => JSON.stringify(list(d, id, type, owner)).includes(lost)) };
  };

  // Accepted for now (06 §3): the later one wins, and nothing says that the other was ever there but the versions on an entry's page.
  it('the later wins; the other is in no list, is among an entry\'s earlier versions until the entry moves, and to-dos and projects show no earlier version', async () => {
    const { f, phone, laptop } = await start(); await others(phone, 5); for (const [d, w] of [[laptop, 'LOST'], [phone, 'LATER']] as const) { await editEntry(d, { text: w }); await editTodo(d, { notes: w }); await editProject(d, { description: w }); } await sync(f);
    for (const d of [phone, laptop]) expect([shows(d, f.mum), found(d, f.mum, 'LOST'), reads(d, 'LOST')]).toEqual([{ entry: 'LATER', todo: 'LATER', project: 'LATER' }, { onPage: [true, false, false], listed: [false, false, false] }, 3]);
    await share(phone); await sync(f); await days(f, 9); for (const d of [phone, laptop]) expect([found(d, f.mum, 'LOST'), reads(d, 'LOST')]).toEqual([{ onPage: [false, false, false], listed: [false, false, false] }, 0]);
  });
  for (const later of ['child', 'guardian'] as const) it(`nor is it told in a child's own vault, here with the ${later}'s the later one`, async () => {
    const { f, phone, child } = await start(), sam = child.person, title = 'Feed the cat', base = { title, notes: 'first', projectId: '', deadline: NONE }, ITEM = idOf(0xd7); await newTodo(child, ITEM, title, 'first', ''); await sync(f);
    if (later === 'guardian') await others(phone, 20); else for (let i = 0; i < 20; i++) await newTodo(child, idOf(0xe00 + i), 'other', '', '');
    await write(phone, editTodoRequests({ snap: snapOf(phone), owner: sam, id: ITEM, values: { ...base, notes: 'GUARDIAN' }, base, rng })); await editTodo(child, { notes: 'CHILD' }, ITEM); await sync(f); const [wins, lost] = later === 'child' ? ['CHILD', 'GUARDIAN'] : ['GUARDIAN', 'CHILD'];
    for (const d of [phone, child]) expect([todoById(snapOf(d), sam, ITEM, { nowSec: 1_800_000_000, tz: 'UTC' }, d.person)!.notes, JSON.stringify(todoById(snapOf(d), sam, ITEM, { nowSec: 1_800_000_000, tz: 'UTC' }, d.person)).includes(lost!), list(d, ITEM, 'todo', sam), reads(d, lost!)]).toEqual([wins, false, [], 1]);
  });
});

it('ordinary use, with the devices in step, lists nothing, also on a tablet that a relay gives everything ever sent', async () => {
  const w = await start(); const none = [[], [], []];
  for (let round = 0; round < 3; round++) {
    const by = round % 2 === 0 ? w.phone : w.laptop, then = round % 2 === 0 ? w.laptop : w.phone;
    await editEntry(by, { text: `private ${round}` }); await editTodo(by, { notes: `private ${round}` }); await tick(by, round % 2 === 0 ? 'tick' : 'untick'); await sync(w.f); await share(by); await sync(w.f);
    expect([lists(w.phone), lists(w.laptop)]).toEqual([none, none]);
    await editEntry(then, { text: `shared ${round}` }); await editProject(then, { description: `shared ${round}` }); await sync(w.f);
    if (round === 1) await days(w.f, 9);
    await unshare(then); await sync(w.f);
    expect([lists(w.phone), lists(w.laptop)]).toEqual([none, none]);
  }
  await days(w.f, 9);
  // The first `create`s were erased between two moves, so no later purge of these devices names them again, and this relay kept them all.
  const tablet = await w.f.open('tablet'); await w.f.relay(tablet);
  expect(shows(tablet, w.f.mum)).toEqual(shows(w.phone, w.f.mum));
  for (const d of [w.phone, w.laptop, tablet]) expect(lists(d)).toEqual(none);
});

it('another person\'s device can\'t put words in the list, before or after an erasure', async () => {
  const w = await start(); await share(w.phone); await sync(w.f);
  const { sc } = w.f, own = (await w.dad.store.events()).filter((r) => r.author === w.dad.key.pubkey).map((r) => r.c!), l = (BigInt(snapOf(w.phone).ledger.openedHighWater) + 1n).toString();
  // Dad's device has the key of Mum's family tier, so it can seal a change there; one of the real app never would.
  const forge = (item: string, type: Kind, op: 'edit' | 'create', set: Record<string, unknown>, n: number) => sc.fx.sealWith(w.dad.key, 'mum', 'family', { l, type, item, op, set }, Math.max(...own) + n);
  const forged = [forge(ENTRY, 'entry', 'edit', { text: 'FORGED' }, 1)], seen = async () => { await w.phone.f.receive(forged); return lists(w.phone); };
  expect(await seen()).toEqual([[], [], []]);
  expect(readFactTags(forged[0]!)?.tierId).toBe(sc.fx.vaults.mum.tiers.family);
  await unshare(w.phone); await sync(w.f); expect(lists(w.phone)).toEqual([[], [], []]);
  await days(w.f, 9); expect(lists(w.phone)).toEqual([[], [], []]);
  expect(snapOf(w.phone).ledger.facts.has(forged[0]!.id)).toBe(true);
});

it('nothing of it is on the other adult\'s device or a child\'s, whatever the person does next', async () => {
  const w = await start(); await others(w.laptop, 10); await secrets(w.laptop); await share(w.phone); await sync(w.f);
  for (const d of [w.phone, w.laptop]) { await editEntry(d, { text: `${shows(d, w.f.mum).entry}!` }); await editTodo(d, { notes: `${shows(d, w.f.mum).todo}!` }); await sync(w.f); await unshare(d); await sync(w.f); await share(d); await sync(w.f); }
  for (const d of [w.dad, w.child]) expect([reads(d, 'SECRET'), shows(d, w.f.mum), IDS.map(([id, type]) => list(d, id, type, w.f.mum))]).toEqual([0, { entry: 'fine!!', todo: 'fine!!', project: 'fine' }, [[], [], []]]);
  expect([tiers(w.phone).entry, lists(w.phone).map((x) => x.length)]).toEqual(['family', [1, 1, 1]]);
});
