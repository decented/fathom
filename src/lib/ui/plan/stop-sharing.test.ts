import { afterEach, describe, expect, it } from 'vitest';
import { days, type Device, editEntry, editProject, editTodo, ENTRY, hand, idOf, isDone, newEntry, newProject, newTodo, others, PROJECT, reads, shows, snapOf, stored, sync, tick, tiers, TODO, twoAdults, write } from '../../../../test/fixtures/two-adults';
import { parseWire } from '../../core';
import { leftOut } from '../../core/model/left-out';
import { stillShared } from '../../core/model/still-shared';
import { insecureSeededRng } from '../../core/ports';
import { projectDetail } from '../../views';
import { t } from '../t';
import { stopSharingRequests } from './stop-sharing';

// A person takes a project back on a device that hasn't seen that another device had shared it too (spec 05 §7). That share is not among what the take-back ends, so the relays go on giving it to every device of the
// family that is set up later. Once a device of the person's has both, it finds the share, and one press ends it.

const open: Awaited<ReturnType<typeof twoAdults>>[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const IDS = [[ENTRY, 'entry'], [TODO, 'todo'], [PROJECT, 'project']] as const, ITEMS = IDS.map(([item, type]) => ({ item, type }));
const ALL = [true, true, true], NOTHING = { entry: null, todo: null, project: null }, PRIVATE = { entry: 'private', todo: 'private', project: 'private' }, FINE = { entry: 'fine', todo: 'fine', project: 'fine' };
const share = (d: Device) => editProject(d, { shared: true }), unshare = (d: Device) => editProject(d, { shared: false });
const words = async (d: Device, w: string) => { await editEntry(d, { text: `${w} entry` }); await editTodo(d, { notes: `${w} to-do` }); await editProject(d, { description: `${w} project` }); };
const inList = (d: Device, w: string) => IDS.map(([id, type]) => leftOut(snapOf(d), d.person, id, type, d.person).some((p) => JSON.stringify(p.fields).includes(w))), listed = (d: Device) => IDS.map(([id, type]) => leftOut(snapOf(d), d.person, id, type, d.person).length);
const found = (d: Device, owner = d.person) => IDS.map(([id, type]) => stillShared(snapOf(d), owner, id, type).length);
let presses = 0;
const asked = (d: Device) => stopSharingRequests({ snap: snapOf(d), owner: d.person, items: ITEMS, rng: insecureSeededRng(`press ${++presses}`) }), press = (d: Device) => write(d, asked(d));

/** The laptop shares the project, with `w` in it; the phone, which hasn't seen that, shares it and takes it back at once. Then each gets what the others wrote. */
async function unseen(w: string | null = null) {
  const f = await twoAdults(); open.push(f); const phone = await f.open('phone'), laptop = await f.open('laptop'), dad = await f.open('dad');
  await newProject(phone, PROJECT, 'Garden', 'fine'); await newTodo(phone, TODO, 'Dig', 'fine', PROJECT); await newEntry(phone, ENTRY, 'Day one', 'fine', [PROJECT]); await sync(f);
  if (w) await words(laptop, w); await share(laptop); await others(phone, 40); await share(phone); await tick(phone); await unshare(phone); expect(found(phone)).toEqual([0, 0, 0]); await sync(f);
  expect([tiers(phone), tiers(laptop)]).toEqual([PRIVATE, PRIVATE]); return { f, phone, laptop, dad };
}
/** What a phone of the child's that is set up now is given. */
async function later(f: Awaited<ReturnType<typeof twoAdults>>) { const child = await f.open('child'); await sync(f); return child; }

describe('a share that the device taking the project back hadn\'t seen', () => {
  it('is found on the person\'s own devices whatever it says, and on nobody else\'s', async () => {
    const { f, phone, laptop, dad } = await unseen(), child = await later(f);
    // It says what the items say, so nothing is in the list, and yet a new phone is given all three.
    expect([listed(phone), found(phone), found(laptop)]).toEqual([[0, 0, 0], [1, 1, 1], [1, 1, 1]]); expect(shows(child, f.mum)).toEqual(FINE);
    expect([found(dad, f.mum), found(child, f.mum)]).toEqual([[0, 0, 0], [0, 0, 0]]); expect(stopSharingRequests({ snap: snapOf(dad), owner: f.mum, items: ITEMS, rng: insecureSeededRng('dad') })).toEqual([]);
    const [entry] = stillShared(snapOf(phone), f.mum, ENTRY, 'entry'); expect([entry!.tierName, entry!.content.op, entry!.author]).toEqual(['family', 'create', laptop.key.pubkey]);
    // Nor is there anything to find in an item that is shared, or that has only ever been taken back in step.
    await share(phone); await sync(f); expect([found(phone), found(laptop)]).toEqual([[0, 0, 0], [0, 0, 0]]); await unshare(phone); await sync(f); expect([found(phone), found(laptop)]).toEqual([[0, 0, 0], [0, 0, 0]]);
  });

  it('is ended by one press: a child\'s phone set up nine days later is given nothing, what only that share held is in the person\'s list, and no page changes', async () => {
    const { f, phone, laptop, dad } = await unseen('LAPTOP'); expect([found(phone), inList(phone, 'LAPTOP')]).toEqual([[1, 1, 1], ALL]);
    /** All that the project's page has, but for the facts it stands in and their times, which are new after every move. */
    const page = (d: Device) => [shows(d, f.mum), isDone(d, f.mum), JSON.stringify(projectDetail(snapOf(d), f.mum, PROJECT, d.person), (k, v: unknown) => (/^(factId|l|lastL|confirmation|createdAt|lastActivity.*)$/.test(k) ? undefined : v))], was = [page(phone), page(dad)]; expect(was[0]!.slice(0, 2)).toEqual([FINE, true]);
    await f.clock.advance(3_600_000); const made = await press(phone); expect(made.length).toBeGreaterThan(0); for (const id of made) expect(snapOf(phone).ledger.facts.get(id)!.tierName).toBe('private');
    await sync(f); expect([page(phone), page(dad)]).toEqual(was); expect(page(laptop)).toEqual(was[0]); expect([found(phone), found(laptop)]).toEqual([[0, 0, 0], [0, 0, 0]]);
    await days(f, 9); const child = await later(f); expect([shows(child, f.mum), reads(child, 'LAPTOP')]).toEqual([NOTHING, 0]); expect([inList(phone, 'LAPTOP'), inList(laptop, 'LAPTOP')]).toEqual([ALL, ALL]); expect([page(phone), page(laptop)]).toEqual([was[0], was[0]]);
  });

  it.each([0, 1, 3, 6])('is still given to a phone of the child\'s that is set up %s days after the press, so what the press says afterwards is that sharing is ending', async (n) => {
    const { f, phone } = await unseen('LAPTOP'); await f.clock.advance(3_600_000); await press(phone); await sync(f); if (n) await days(f, n); expect(reads(await later(f), 'LAPTOP')).toBeGreaterThan(0);
    expect(t('wording.ended')).toBe('Sharing is ending. That takes about a week once this device is online. Devices that already had it may keep their copy, and one added before then may still get one.');
  });

  it('is ended as well when it says what the items say, with nothing for the list', async () => {
    const { f, phone, laptop } = await unseen(); await press(laptop); await sync(f); await days(f, 9); const child = await later(f);
    expect([shows(child, f.mum), shows(phone, f.mum), listed(phone), found(phone)]).toEqual([NOTHING, FINE, [0, 0, 0], [0, 0, 0]]);
  });

  it('pressing twice, or on two devices before either has seen the other, does no harm', async () => {
    const { f, phone, laptop } = await unseen('LAPTOP'); await press(phone); expect(asked(phone)).toEqual([]);
    // The laptop hasn't heard of it. It has gone on writing, which the other device's press must not lose either.
    await editEntry(laptop, { title: 'Day one, put right' }); await press(laptop); expect(asked(laptop)).toEqual([]); await sync(f);
    const all = () => { for (const d of [phone, laptop]) { expect([tiers(d), shows(d, f.mum), isDone(d, f.mum), found(d), inList(d, 'LAPTOP')]).toEqual([PRIVATE, FINE, true, [0, 0, 0], ALL]); expect(asked(d)).toEqual([]);
      const entry = JSON.stringify([snapOf(d).model.items.get(`${f.mum}|${ENTRY}|entry`)?.result.state?.fields, leftOut(snapOf(d), f.mum, ENTRY, 'entry', f.mum)]); expect(entry).toContain('put right'); } };
    all(); await days(f, 9); all(); const child = await later(f); expect([shows(child, f.mum), reads(child, 'LAPTOP')]).toEqual([NOTHING, 0]);
  });

  it('nor does a press on a device that has got a take-back but not yet its purge: the list may then have words that the person had replaced, and nothing is lost', async () => {
    const f = await twoAdults(); open.push(f); const phone = await f.open('phone'), laptop = await f.open('laptop'); await newProject(phone, PROJECT, 'Garden', 'fine'); await newTodo(phone, TODO, 'Dig', 'fine', PROJECT); await newEntry(phone, ENTRY, 'Day one', 'fine', [PROJECT]);
    await share(phone); await sync(f); await words(phone, 'NEW'); const made = await unshare(phone), purges = made.filter((id) => snapOf(phone).ledger.facts.get(id)!.content.type === 'purge'), rows = (await phone.store.events()).filter((r) => r.authored && r.kind === 4460 && !purges.includes(r.id));
    await laptop.f.receive(rows.map((r) => parseWire(r.wire))); expect([tiers(laptop), found(laptop)]).toEqual([PRIVATE, [1, 1, 1]]);
    await press(laptop); await sync(f); const NEW = { entry: 'NEW entry', todo: 'NEW to-do', project: 'NEW project' }, all = () => { for (const d of [phone, laptop]) expect([shows(d, f.mum), inList(d, 'fine'), listed(d), found(d)]).toEqual([NEW, ALL, [1, 1, 1], [0, 0, 0]]); };
    all(); await days(f, 9); all(); expect(shows(await later(f), f.mum)).toEqual(NOTHING);
  });

  it('takes a change along whose share an earlier take-back ended without having seen it', async () => {
    const f = await twoAdults(); open.push(f); const phone = await f.open('phone'), laptop = await f.open('laptop'), tablet = await f.open('tablet'); await newEntry(phone, ENTRY, 'Day one', 'fine', [PROJECT]); await newProject(phone, PROJECT, 'Garden', 'fine'); await sync(f);
    // The laptop's correction stands on a share the phone ends; the tablet's share sorts after it. The phone has seen neither.
    await share(phone); await sync(f); await others(tablet, 20); await unshare(tablet); await share(tablet); await editEntry(laptop, { text: 'LAPTOP entry' }); await others(phone, 60); await unshare(phone); await sync(f);
    const own = () => [...snapOf(phone).ledger.facts.values()].filter((x) => x.content.item === ENTRY && x.tierName === 'family').map((x) => x.id), list = () => leftOut(snapOf(phone), f.mum, ENTRY, 'entry', f.mum).map((p) => p.fields);
    expect([tiers(phone).entry, stillShared(snapOf(phone), f.mum, ENTRY, 'entry').length, list()]).toEqual(['private', 1, [{ text: 'LAPTOP entry' }]]); const held = own(), made = await press(phone);
    // All of it is named, and the words are kept under the share that is ended now.
    const facts = made.map((id) => snapOf(phone).ledger.facts.get(id)!.content), named = facts.filter((c) => c.type === 'purge').flatMap((c) => c.set!.ids as string[]); expect(held.filter((id) => !named.includes(id))).toEqual([]);
    expect(facts.filter((c) => c.item === ENTRY && c.op === 'edit').map((c) => c.set!.text)).toEqual(['LAPTOP entry']); await sync(f); await days(f, 9);
    expect([list(), shows(phone, f.mum).entry, await stored(phone, held)]).toEqual([[{ text: 'LAPTOP entry' }], 'fine', []]); const child = await later(f); expect([shows(child, f.mum), reads(child, 'LAPTOP')]).toEqual([NOTHING, 0]);
  });

  it('the purge of a press waits, as a take-back\'s does, until the relays have what it keeps', async () => {
    const { phone } = await unseen('LAPTOP'), made = await press(phone), about = new Set(made), waiting = (await phone.f.outbox().read()).rows.filter((r) => about.has(r.row.ref) && r.source.kind === 'blocked');
    expect(waiting.map((r) => [snapOf(phone).ledger.facts.get(r.row.ref)!.content.type, r.source])).toEqual(IDS.map(() => ['purge', { kind: 'blocked', reason: 'awaiting-kept-words' }]));
  });
});

it('there is nothing to find or to press for in a child\'s own vault', async () => {
  const f = await twoAdults(); open.push(f); const child = await f.open('child'), ITEM = idOf(0xc9); await newEntry(child, ITEM, 'Mine', 'fine', []); await editEntry(child, { text: 'better' }, ITEM);
  expect(stillShared(snapOf(child), child.person, ITEM, 'entry')).toEqual([]); expect(stopSharingRequests({ snap: snapOf(child), owner: child.person, items: [{ item: ITEM, type: 'entry' }], rng: insecureSeededRng('child') })).toEqual([]);
});
