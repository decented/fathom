import { afterEach, describe, expect, it } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { DAY, type Device, editEntry, editProject, editTodo, ENTRY, hand, idOf, newEntry, newProject, newTodo, others, PROJECT, reads, shows, snapOf, sync, tiers, TODO, twoAdults, write } from '../../../../test/fixtures/two-adults';
import { parseWire, toHex } from '../../core';
import { leftOut } from '../../core/model/left-out';
import { type FairCursors, planOutbox } from '../../core/sync/outbox';
import { localQueueView } from '../../views';

// How the purge of a move leaves the device that made it (spec 05 §5, §7), through that device's own queue.

const open: Awaited<ReturnType<typeof twoAdults>>[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const share = (d: Device) => editProject(d, { shared: true }), unshare = (d: Device) => editProject(d, { shared: false });
const IDS = [[ENTRY, 'entry'], [TODO, 'todo'], [PROJECT, 'project']] as const, ALL = [true, true, true], FINE = { entry: 'fine', todo: 'fine', project: 'fine' }, PRIVATE = { entry: 'private', todo: 'private', project: 'private' };
const inList = (d: Device, w: string) => IDS.map(([id, type]) => leftOut(snapOf(d), d.person, id, type, d.person).some((p) => JSON.stringify(p.fields).includes(w)));
const bytes = new Uint8Array(40).fill(9), hash = toHex(sha256(bytes)), PHOTO = { media_id: idOf(0xf1), type: 'photo', mime: 'image/jpeg', size: 40, sha256: hash, key: 'cd'.repeat(32) };

/** What `d`'s own queue sends now to the family's relay and media server, which take only what `takes` lets through; in order. The rest is refused, and tried again when its wait is over. */
async function send(f: Awaited<ReturnType<typeof twoAdults>>, d: Device, takes: (ref: string) => boolean = () => true): Promise<string[]> {
  const port = d.f.outbox(), sent: string[] = []; let cursors: FairCursors = { event: null, blob: null };
  for (;;) {
    const snapshot = await port.read(), plan = planOutbox({ nowSec: f.clock.nowSeconds(), active: true, reserved: [], cursors, snapshot }), next = plan.dispatch[0]; if (!next) return sent;
    const ready = await port.prepare(next, snapshot.configuration.revision); if (ready.kind !== 'ready') throw new Error(`not ready: ${JSON.stringify(ready)}`);
    const ok = takes(next.key.ref); if (ok) sent.push(next.key.ref); cursors = { event: next.key.type === 'event' ? next.order : cursors.event, blob: next.key.type === 'blob' ? next.order : cursors.blob };
    await port.complete(ready.attempt.token, ok ? { kind: 'accepted' } : { kind: 'refused', note: 'blocked: not now' });
  }
}

describe('a purge that couldn\'t be sent at once', () => {
  it('waits when its item has been shared again meanwhile, and goes with the next take-back, so that the first share is ended everywhere', async () => {
    const f = await twoAdults(); open.push(f); const phone = await f.open('phone'), laptop = await f.open('laptop'); await newEntry(phone, ENTRY, 'Day one', 'fine', [PROJECT]); await newProject(phone, PROJECT, 'Garden', 'fine'); await share(phone); await sync(f); await send(f, phone);
    const first = (d: Device) => [...snapOf(d).ledger.facts.values()].filter((x) => x.content.item === ENTRY && x.tierName === 'family' && x.content.op === 'create' && x.content.set!.text === 'fine').length;
    const relay = new Set<string>(), on = async () => { for (const id of await send(f, phone)) relay.add(id); await laptop.f.receive((await phone.store.events()).filter((r) => relay.has(r.id)).map((r) => parseWire(r.wire))); }, week = async (d: Device) => { for (let i = 0; i < 9; i++) { await f.clock.advance(DAY * 1000); await others(d, 1); await d.f.requestBatch(); } };
    // Without a connection: taken back, erased here after a week, and shared once more with other words.
    const [held] = (await unshare(phone)).filter((id) => { const c = snapOf(phone).ledger.facts.get(id)!.content; return c.type === 'purge' && c.set!.item === ENTRY; }); await week(phone); await editEntry(phone, { text: 'new' }); await share(phone); expect(first(phone)).toBe(0);
    await on(); expect(relay.has(held!)).toBe(false); expect([shows(laptop, f.mum).entry, first(laptop)]).toEqual(['new', 1]);
    await unshare(phone); await on(); expect(relay.has(held!)).toBe(true); await week(laptop); expect([shows(laptop, f.mum).entry, first(laptop)]).toEqual(['new', 0]);
  });
  it('still goes when its own device has erased what it names meanwhile, so that the person\'s other devices and the relays erase it too', async () => {
    const f = await twoAdults(); open.push(f); const phone = await f.open('phone'), laptop = await f.open('laptop'); await newEntry(phone, ENTRY, 'Day one', 'fine', [PROJECT]); await newProject(phone, PROJECT, 'Garden', 'fine'); await share(phone); await sync(f);
    const shared = (d: Device) => [...snapOf(d).ledger.facts.values()].filter((x) => x.tierName === 'family' && x.content.item === ENTRY).length, week = async (d: Device) => { for (let i = 0; i < 9; i++) { await f.clock.advance(DAY * 1000); await others(d, 1); await d.f.requestBatch(); } };
    await send(f, phone); const made = await unshare(phone), purges = made.filter((id) => snapOf(phone).ledger.facts.get(id)!.content.type === 'purge'); expect(purges).toHaveLength(2); expect(shared(laptop)).toBeGreaterThan(0);
    await week(phone); expect(shared(phone)).toBe(0); await phone.reopen();
    const sent = await send(f, phone); expect(purges.filter((id) => !sent.includes(id))).toEqual([]); expect(await send(f, phone)).toEqual([]);
    await laptop.f.receive((await phone.store.events()).filter((r) => sent.includes(r.id)).map((r) => parseWire(r.wire))); await week(laptop); expect(shared(laptop)).toBe(0);
  });
});

/** The laptop's share loses. It alone has the words, and a photo that the phone hasn't fetched. The phone takes the project back; nothing of that has left it. */
async function takenBack() {
  const f = await twoAdults(); open.push(f); const phone = await f.open('phone'), laptop = await f.open('laptop'), dad = await f.open('dad');
  await newProject(phone, PROJECT, 'Garden', 'fine'); await newTodo(phone, TODO, 'Dig', 'fine', PROJECT); await newEntry(phone, ENTRY, 'Day one', 'fine', [PROJECT]); await sync(f);
  await others(phone, 40); await editEntry(laptop, { text: 'LAPTOP entry' }); await editTodo(laptop, { notes: 'LAPTOP to-do' }); await editProject(laptop, { description: 'LAPTOP project' });
  await write(laptop, [{ vaultOwner: f.mum, tierName: 'private', content: { type: 'entry', item: ENTRY, op: 'edit', set: { media: [PHOTO] } }, blobs: [{ sha256: hash, bytes }] }]);
  await share(laptop); await share(phone); await sync(f); await send(f, phone); expect(shows(phone, f.mum)).toEqual(FINE);
  const made = await unshare(phone), content = (id: string) => snapOf(phone).ledger.facts.get(id)!.content, about = (id: string) => { const c = content(id); return c.type === 'purge' ? c.set!.item : c.item; };
  /** What the save made of an item: what it kept, or the purge. */
  const kept = made.filter((id) => content(id).op !== 'create'), purges = made.filter((id) => content(id).type === 'purge'), of = (ids: readonly string[], item: string) => ids.filter((id) => about(id) === item);
  expect([kept.length, purges.length]).toEqual([3, 3]); return { f, phone, laptop, dad, made, kept, purges, of };
}
const fetched = (d: Device) => d.f.receiveBlobs([{ sha256: hash, bytes, server: 'https://media.example' }]);

describe('the purge of a take-back that kept words of a share that lost', () => {
  it('leaves the device only after what the take-back kept of the same item, also when that waits for a photo, and still after the app is opened again', async () => {
    const { f, phone, kept, purges, of, made } = await takenBack(), first = await send(f, phone), [photo] = of(kept, ENTRY), [held] = of(purges, ENTRY);
    // The entry's kept words name a photo this phone hasn't got; the to-do's and the project's name none.
    for (const item of [TODO, PROJECT]) { const at = [...of(kept, item), ...of(purges, item)].map((id) => first.indexOf(id)); expect(at).toHaveLength(2); expect(at[0]).toBeGreaterThanOrEqual(0); expect(at[1]).toBeGreaterThan(at[0]!); }
    expect(made.filter((id) => !first.includes(id)).sort()).toEqual([photo, held].sort());
    await phone.reopen(); expect(await send(f, phone)).toEqual([]);
    const port = phone.f.outbox(), key = { type: 'event' as const, ref: held! }, now = await port.read(), relay = now.configuration.relays[0]!.id;
    expect(await port.prepare({ key, endpoint: relay, order: { ...key, createdAt: 0, endpoint: relay } }, now.configuration.revision)).toEqual({ kind: 'blocked', reason: 'awaiting-kept-words' });
    // Settings counts it as waiting to be sent, and gives no reason of its own for it: the photo is reason enough.
    const view = (rows: typeof now.rows) => localQueueView({ ...now, rows }, f.clock.nowSeconds()).events, all = view(now.rows), without = view(now.rows.filter((r) => r.row.ref !== held));
    expect([all.total, all.blocked]).toEqual([without.total + 1, without.blocked]); expect(all.blocked).toContainEqual({ reason: 'missing-media', count: 1 });
    await fetched(phone); expect((await send(f, phone)).filter((id) => made.includes(id))).toEqual([photo, held]);
  });

  it('waits while the relay refuses what was kept, and so does the next share\'s, which names the same words; nobody else\'s page waits for either', async () => {
    const { f, phone, dad, kept, purges, made, of } = await takenBack(); await fetched(phone); const child = await f.open('child'); await sync(f); const refuse = (id: string) => !kept.includes(id);
    // Only the person's own devices read the tier a take-back's purge is in: what the others see doesn't hang on it.
    const page = () => [shows(dad, f.mum), shows(child, f.mum)], was = page(), tier = (id: string) => snapOf(phone).ledger.facts.get(id)!.tierId;
    for (const id of purges) for (const d of [dad, child]) expect(d.reads.has(tier(id))).toBe(false);
    const first = await send(f, phone, refuse); expect(made.filter((id) => !first.includes(id)).sort()).toEqual([...kept, ...purges].sort()); expect(page()).toEqual(was);
    const again = [...await share(phone), ...await editEntry(phone, { text: 'shared again' })], next = again.filter((id) => snapOf(phone).ledger.facts.get(id)!.content.type === 'purge'); expect(next).toHaveLength(3);
    const second = await send(f, phone, refuse); expect(again.filter((id) => !second.includes(id)).sort()).toEqual([...next].sort());
    const give = async (ids: readonly string[]) => { const rows = (await phone.store.events()).filter((r) => ids.includes(r.id)); for (const d of [dad, child]) await d.f.receive(rows.filter((r) => d.reads.has(r.v!)).map((r) => parseWire(r.wire))); };
    await give(second); const now = page(); expect(now.map((p) => p.entry)).toEqual(['shared again', 'shared again']);
    await f.clock.advance(3_600_000); const last = await send(f, phone);
    for (const item of [ENTRY, TODO, PROJECT]) { const [words, end] = [of(kept, item)[0]!, of(next, item)[0]!].map((id) => last.indexOf(id)); expect(words).toBeGreaterThanOrEqual(0); expect(end).toBeGreaterThan(words!); }
    await give(last); expect(page()).toEqual(now);
  });

  it('goes from another device that sends everything again only after those words as well, and doesn\'t wait there for good', async () => {
    const { f, phone, laptop, made, kept, purges, of } = await takenBack(); await fetched(phone); await hand(phone, laptop, f.sent); const [seed] = [await laptop.f.seedOutboxHistory({ expectedRecord: snapOf(laptop).records.at(-1)!.eventId, maxRows: 1024 })]; expect(seed).toMatchObject({ kind: 'committed', more: false });
    const sent = await send(f, laptop); for (const item of [ENTRY, TODO, PROJECT]) { const [words, end] = [of(kept, item)[0]!, of(purges, item)[0]!].map((id) => sent.indexOf(id)); expect(words).toBeGreaterThanOrEqual(0); expect(end).toBeGreaterThan(words!); }
    expect(made.filter((id) => !sent.includes(id))).toEqual([]); expect((await laptop.f.outbox().read()).rows.filter((r) => r.source.kind === 'blocked' && r.source.reason === 'awaiting-kept-words')).toEqual([]);
  });

  it('so no device erases the words or the photo while what was kept hasn\'t come, and none is lost once it has', async () => {
    const { f, phone, laptop, kept, purges } = await takenBack(), relay = new Set<string>(); expect(await laptop.store.blobHashes()).toEqual([hash]);
    /** A day of use, in which the laptop gets from the phone only what the relay took. */
    const day = async (takes: (id: string) => boolean) => {
      await f.clock.advance(DAY * 1000); for (const d of [phone, laptop]) { await others(d, 1); if ((await d.f.requestBatch())?.state !== 'signed') throw new Error('not signed'); }
      for (const id of await send(f, phone, takes)) relay.add(id); await laptop.f.receive((await phone.store.events()).filter((r) => relay.has(r.id)).map((r) => parseWire(r.wire))); await hand(laptop, phone, f.sent);
    };
    const holds = async () => ({ list: inList(laptop, 'LAPTOP'), photo: await laptop.store.blobHashes(), barred: (await laptop.store.deletedRows()).some((r) => r.type === 'blob') });
    for (let i = 0; i < 9; i++) await day((id) => !kept.includes(id));
    expect(await holds()).toEqual({ list: ALL, photo: [hash], barred: false }); expect(tiers(laptop)).toEqual(PRIVATE); for (const id of [...kept, ...purges]) expect(relay.has(id)).toBe(false);
    await fetched(phone); for (let i = 0; i < 9; i++) await day(() => true);
    for (const id of [...kept, ...purges]) expect(relay.has(id)).toBe(true); expect(await holds()).toEqual({ list: ALL, photo: [hash], barred: false }); expect(reads(laptop, 'LAPTOP')).toBe(3);
  });
});
