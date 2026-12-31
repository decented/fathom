import { beforeEach, describe, expect, it } from 'vitest';
import { harness, MINE, type Harness } from '../../../../../test/fixtures/share-harness';
import { memoryDeviceDb } from '../../../app/device-db-memory';
import { communitiesKey } from '../../../app/device-db';
import { followId, readCommunities, setCopyLink, setShare, type CommunityView, type CopyLink, type Follow, type ShareRule } from '../../../app/communities';
import { itemKey } from '../../../core';
import type { CommunityEvent } from '../../../core/calendar/community';
import { calendarEventDetail } from '../../../views/calendar';
import { copyHash, contentOf, copyItemId, followAddress, sourceAddress, sourceContentHash, sourceKey } from './share';
import type { SharePort } from './share-port';
import { keepMine, runShare, sharePlan, shareWaiting, skipWaiting, stopSharing, tagSource, type ShareContext } from './share-run';

const PUB = 'ab'.repeat(32);
const NOW = Date.UTC(2026, 11, 10, 9, 0) / 1000;
const DADS = 'a2'.repeat(16);
const hex = (n: number) => n.toString(16).padStart(64, '0');

const dated = (name: string, over: Partial<Extract<CommunityEvent, { allDay: true }>> = {}, id = 1): CommunityEvent => ({
  allDay: true, startDate: '2026-12-20', address: { kind: 31922, publisher: PUB, identifier: name }, id: hex(id), createdAt: 5, title: name, description: 'Bring a coat.', ...over,
});
const timed = (name: string, startSeconds: number, id = 7): CommunityEvent => ({
  allDay: false, startSeconds, endSeconds: startSeconds + 5400, startZone: 'Europe/London', address: { kind: 31923, publisher: PUB, identifier: name }, id: hex(id), createdAt: 5, title: name, description: '', location: 'Main hall',
});
const view = (events: CommunityEvent[], members: CommunityEvent[] = events): CommunityView => ({ calendar: { id: hex(99), title: 'Club', members: members.map((e) => e.address), leftOut: 0, truncated: false }, events });

const keyOf = (e: CommunityEvent) => sourceKey(followAddress({ publisher: PUB, identifier: 'club' }), sourceAddress(e));
const idOf = (h: Harness, e: CommunityEvent) => copyItemId(h.mum, keyOf(e));
const liveEvents = (h: Harness, owner = h.mum) => [...h.snap().model.items.values()].filter((i) => i.vaultOwner === owner && i.type === 'cal.event' && i.result.state && !i.result.state.tombstoned);
const FID = followId(PUB, 'club');

async function setup(h: Harness, mode: ShareRule['mode'], copies: CopyLink[] = []) {
  const db = memoryDeviceDb();
  const follow: Follow = { type: 'public', id: FID, publisher: PUB, identifier: 'club', relays: ['wss://r.example'], title: 'Club', on: false, followedAt: 1, readAt: NOW, failed: false, share: { children: [h.sam], mode, skips: [] } };
  await db.putSetting(communitiesKey('p'), JSON.stringify({ v: 1, follows: [follow], copies }));
  const ctx: ShareContext = { port: h.port, db, profileId: 'p', now: () => NOW, audience: () => MINE };
  const current = async (): Promise<Follow> => (await readCommunities(db, 'p')).follows[0]!;
  return { db, ctx, current, links: async () => (await readCommunities(db, 'p')).copies };
}

let h: Harness;
beforeEach(() => { h = harness(); });

describe('copies made after a complete read (C.3, C.4)', () => {
  it('automatic mode copies each upcoming event into the share\'s audience with its source, and links it from the copy as read back', async () => {
    const swim = dated('swim'), concert = timed('concert', Date.UTC(2026, 11, 22, 18, 0) / 1000), done = dated('old', { startDate: '2026-12-01' }, 3);
    const { ctx, current, links } = await setup(h, 'auto');
    const result = await runShare(ctx, await current(), view([swim, concert, done]));
    expect(result).toEqual({ ok: true, done: 2 });
    const items = liveEvents(h);
    expect(items.map((i) => i.item).sort()).toEqual([idOf(h, swim), idOf(h, concert)].sort());
    for (const item of items) {
      const fact = [...h.snap().ledger.facts.values()].find((f) => f.content.item === item.item)!;
      expect(fact.tierId).toBe(MINE);
      expect(item.result.state!.fields).toMatchObject({ audience: MINE, reminders: [], status: 'confirmed' });
      expect(item.result.state!.fields.source).toBe(item.item === idOf(h, swim) ? keyOf(swim) : keyOf(concert));
    }
    // The fixed point: the hash of the converted source is the hash of the family event read back, so an unedited copy is recognised as unedited.
    for (const event of [swim, concert]) {
      const detail = calendarEventDetail(h.snap(), h.mum, h.mum, idOf(h, event), h.access)!;
      const link = (await links()).find((l) => l.address === sourceAddress(event))!;
      expect(link).toMatchObject({ auto: true, owner: h.mum, event: idOf(h, event), seenId: event.id, sourceHash: sourceContentHash(event) });
      expect(link.copiedHash).toBe(copyHash(contentOf(detail.event)));
      expect(link.copiedHash).toBe(sourceContentHash(event));
    }
  });

  it('check-first makes no copy by itself: an event waits until the guardian shares it, and a skipped one is not offered again until it changes', async () => {
    const swim = dated('swim'), gala = dated('gala', { startDate: '2026-12-22' }, 2);
    const { ctx, current, db } = await setup(h, 'check');
    expect(await runShare(ctx, await current(), view([swim, gala]))).toEqual({ ok: true, done: 0 });
    expect(liveEvents(h)).toHaveLength(0);
    expect(h.state.saves).toBe(0);
    const item = { kind: 'new' as const, address: sourceAddress(swim), title: 'swim', hash: sourceContentHash(swim)! };
    expect(await shareWaiting(ctx, await current(), view([swim, gala]), item)).toEqual({ ok: true, done: 1 });
    expect(liveEvents(h).map((i) => i.item)).toEqual([idOf(h, swim)]);
    const skip = { kind: 'new' as const, address: sourceAddress(gala), title: 'gala', hash: sourceContentHash(gala)! };
    expect(await skipWaiting(ctx, await current(), skip)).toBe(true);
    expect((await readCommunities(db, 'p')).follows[0]!.share!.skips).toEqual([{ address: skip.address, hash: skip.hash }]);
    // A refused save (the item changed meanwhile) copies nothing and says so.
    h.state.refuse = true;
    const other = { kind: 'new' as const, address: sourceAddress(dated('x', {}, 9)), title: 'x', hash: sourceContentHash(dated('x', {}, 9))! };
    expect(await shareWaiting(ctx, await current(), view([dated('x', {}, 9)]), other)).toEqual({ ok: false, reason: 'refused', done: 0 });
  });

  it('does nothing while edits are held, and nothing for a follow whose last read was not complete', async () => {
    const swim = dated('swim');
    const { ctx, current, db } = await setup(h, 'auto');
    h.state.held = true;
    expect(await runShare(ctx, await current(), view([swim]))).toEqual({ ok: false, reason: 'held', done: 0 });
    h.state.held = false;
    expect(h.state.saves).toBe(0);
    const failed = { ...(await current()), failed: true };
    expect(await runShare(ctx, failed, view([swim]))).toEqual({ ok: true, done: 0 });
    const never = { ...(await current()), readAt: null };
    expect(await runShare(ctx, never, view([swim]))).toEqual({ ok: true, done: 0 });
    expect(h.state.saves).toBe(0);
    void db;
  });

  it('a copy needs an audience for exactly the chosen children: without one nothing is made', async () => {
    const { ctx, current } = await setup(h, 'auto');
    expect(await runShare({ ...ctx, audience: () => null }, await current(), view([dated('swim')]))).toEqual({ ok: false, reason: 'no-audience', done: 0 });
    expect(liveEvents(h)).toHaveLength(0);
  });
});

describe('keeping copies in step (C.4)', () => {
  it('a source change updates an unedited copy in place, and a second run changes nothing', async () => {
    const swim = dated('swim');
    const { ctx, current, links } = await setup(h, 'auto');
    await runShare(ctx, await current(), view([swim]));
    const changed = dated('swim', { location: 'The new pool', description: 'New details.', createdAt: 9 }, 11);
    expect(await runShare(ctx, await current(), view([changed]))).toEqual({ ok: true, done: 1 });
    const detail = calendarEventDetail(h.snap(), h.mum, h.mum, idOf(h, swim), h.access)!;
    expect(detail.event).toMatchObject({ location: 'The new pool', description: 'New details.' });
    expect((await links())[0]).toMatchObject({ seenId: changed.id, copiedHash: copyHash(contentOf(detail.event)), sourceHash: sourceContentHash(changed), auto: true });
    const saves = h.state.saves;
    expect(await runShare(ctx, await current(), view([changed]))).toEqual({ ok: true, done: 0 });
    expect(h.state.saves).toBe(saves);
  });

  it('one event whose save is refused doesn\'t stop the others: they are brought in step, the run says that one was refused, and the next run tries it again', async () => {
    const first = dated('a'), second = dated('b', { startDate: '2026-12-21' }, 2), third = dated('c', { startDate: '2026-12-22' }, 3), { ctx, current } = await setup(h, 'auto');
    await runShare(ctx, await current(), view([first, second])); const { save } = h.port, bad = idOf(h, first); let tried = 0;
    h.port.save = async (requests, options) => { if (requests.some((r) => r.content.item === bad)) { tried++; return { ok: false, reason: 'refused', detail: 'not-present-tier' }; } return save(requests, options); };
    const next = view([{ ...first, id: hex(11), title: 'a two' }, { ...second, id: hex(12), title: 'b two' }, third]), titles = () => liveEvents(h).map((i) => i.result.state!.fields.summary).sort();
    expect(await runShare(ctx, await current(), next)).toEqual({ ok: false, reason: 'refused', done: 2 }); expect(titles()).toEqual(['a', 'b two', 'c']);
    expect(await runShare(ctx, await current(), next)).toEqual({ ok: false, reason: 'refused', done: 0 }); expect(tried).toBe(2);
    h.port.save = save; expect(await runShare(ctx, await current(), next)).toEqual({ ok: true, done: 1 }); expect(titles()).toEqual(['a two', 'b two', 'c']);
    // A device that can't write at all isn't asked again for each event.
    let asked = 0; h.port.save = async () => { asked++; return { ok: false, reason: 'not-writer' }; };
    expect(await runShare(ctx, await current(), view([{ ...first, id: hex(21), title: 'a three' }, { ...second, id: hex(22), title: 'b three' }, third]))).toEqual({ ok: false, reason: 'refused', done: 0 }); expect(asked).toBe(1);
  });

  it('a source change marks an edited copy for review instead of overwriting it, and it stays unedited-by-nobody', async () => {
    const swim = dated('swim');
    const { ctx, current, links } = await setup(h, 'auto');
    await runShare(ctx, await current(), view([swim]));
    h.add(h.mum, 'mumPhone', 'cal.event', idOf(h, swim), 'edit', { summary: 'Swim gala (mine)' });
    const before = (await links())[0]!;
    const changed = dated('swim', { location: 'The new pool', createdAt: 9 }, 11);
    expect(await runShare(ctx, await current(), view([changed]))).toEqual({ ok: true, done: 0 });
    expect(calendarEventDetail(h.snap(), h.mum, h.mum, idOf(h, swim), h.access)!.event.summary).toBe('Swim gala (mine)');
    // The link still names the version the copy was made from, so the copy's page says "The community changed this event."
    expect((await links())[0]).toEqual(before);
  });

  it('a withdrawn event removes only an unedited copy that has not ended', async () => {
    const swim = dated('swim'), gala = dated('gala', { startDate: '2026-12-22' }, 2), trip = dated('trip', { startDate: '2026-12-12' }, 3);
    const { ctx, current, db } = await setup(h, 'auto');
    await runShare(ctx, await current(), view([swim, gala, trip]));
    h.add(h.mum, 'mumPhone', 'cal.event', idOf(h, gala), 'edit', { location: 'Edited by Mum' });
    // The trip ends before the community drops it: its copy is history and stays.
    const later = { ...ctx, now: () => Date.UTC(2026, 11, 20, 9, 0) / 1000 };
    const result = await runShare(later, await (async () => ({ ...(await current()) }))(), view([], []));
    expect(result).toEqual({ ok: true, done: 1 });
    expect(liveEvents(h).map((i) => i.item).sort()).toEqual([idOf(h, gala), idOf(h, trip)].sort());
    void db;
  });

  it('a listed event whose own event is missing is left alone', async () => {
    const swim = dated('swim');
    const { ctx, current } = await setup(h, 'auto');
    await runShare(ctx, await current(), view([swim]));
    await runShare(ctx, await current(), view([], [swim]));
    expect(liveEvents(h)).toHaveLength(1);
  });

  it('a withdrawn copy is never created again, and the same event listed again is not copied twice', async () => {
    const swim = dated('swim');
    const { ctx, current } = await setup(h, 'auto');
    await runShare(ctx, await current(), view([swim]));
    await runShare(ctx, await current(), view([], []));
    expect(liveEvents(h)).toHaveLength(0);
    const saves = h.state.saves;
    expect(await runShare(ctx, await current(), view([swim]))).toEqual({ ok: true, done: 0 });
    expect(h.state.saves).toBe(saves);
  });
});

describe('what the guardian kept or skipped is compared with that version only', () => {
  const V0 = dated('swim'), V1 = dated('swim', { location: 'Tuesday pool', createdAt: 6 }, 11), V2 = dated('swim', { location: 'Wednesday pool', createdAt: 7 }, 12);
  const again = (event: CommunityEvent, createdAt: number): CommunityEvent => ({ ...event, createdAt, id: hex(createdAt) });
  const shared = async (mode: ShareRule['mode'] = 'check') => {
    const made = await setup(h, mode);
    const waiting = async (event: CommunityEvent) => sharePlan(made.ctx.port, await made.current(), view([event]), await made.links(), NOW).waiting;
    const share = async (event: CommunityEvent) => shareWaiting(made.ctx, await made.current(), view([event]), (await waiting(event))[0]!);
    const place = () => calendarEventDetail(h.snap(), h.mum, h.mum, idOf(h, V0), h.access)!.event.location;
    if (mode === 'check') await share(V0); else await runShare(made.ctx, await made.current(), view([V0]));
    return { ...made, waiting, share, place };
  };

  it.each(['Keep mine', 'Skip'])('%s on one version does not hide a later return to it, once another was taken in between', async (how) => {
    const { ctx, db, current, links, waiting, share, place } = await shared();
    if (how === 'Skip') await skipWaiting(ctx, await current(), (await waiting(V1))[0]!);
    else await keepMine(db, 'p', (await links())[0]!, V1, NOW);
    expect(await waiting(V1)).toEqual([]);
    expect(await share(V2)).toEqual({ ok: true, done: 1 });
    expect(place()).toBe('Wednesday pool');
    const back = again(V1, 8);
    expect(await waiting(back)).toMatchObject([{ kind: 'update', address: sourceAddress(V1) }]);
    // Switched to automatic, it is put right without asking.
    await setShare(db, 'p', FID, { ...(await current()).share!, mode: 'auto' });
    expect(await runShare(ctx, await current(), view([back]))).toEqual({ ok: true, done: 1 });
    expect(place()).toBe('Tuesday pool');
  });

  it('Keep mine compares with the version it was pressed on: a return to the one the copy was made from is offered again', async () => {
    const { db, links, waiting } = await shared();
    h.add(h.mum, 'mumPhone', 'cal.event', idOf(h, V0), 'edit', { summary: 'Swim (bring goggles)' });
    await keepMine(db, 'p', (await links())[0]!, V1, NOW);
    expect(await waiting(V1)).toEqual([]);
    expect(await waiting(again(V0, 8))).toMatchObject([{ kind: 'review' }]);
    expect(await waiting(V2)).toMatchObject([{ kind: 'review' }]);
  });

  it('only the last version skipped counts: a second skip takes the first one\'s place', async () => {
    const { ctx, current, waiting } = await shared();
    for (const version of [V1, V2]) {
      await skipWaiting(ctx, await current(), (await waiting(version))[0]!);
      expect(await waiting(version)).toEqual([]);
    }
    expect(await waiting(again(V1, 8))).toMatchObject([{ kind: 'update' }]);
  });

  it('what is offered after a skip can be taken, also when it is the version the link says the copy was made from', async () => {
    const { ctx, db, current, links, waiting, share, place } = await shared();
    // A copy an earlier version of the app left behind: its link names the organiser's version, and what the copy says is something else.
    h.add(h.mum, 'mumPhone', 'cal.event', idOf(h, V0), 'edit', { location: 'Old pool' });
    const copied = copyHash(contentOf(calendarEventDetail(h.snap(), h.mum, h.mum, idOf(h, V0), h.access)!.event));
    await setCopyLink(db, 'p', { ...(await links())[0]!, copiedHash: copied }, NOW);
    await skipWaiting(ctx, await current(), (await waiting(V1))[0]!);
    expect(await waiting(again(V0, 8))).toMatchObject([{ kind: 'update' }]);
    expect(await share(again(V0, 8))).toEqual({ ok: true, done: 1 });
    expect(place()).toBeUndefined();
    expect(await waiting(again(V0, 8))).toEqual([]);
  });

  it('a copy left as it was says the same as the organiser again, so nothing is offered', async () => {
    const { db, links, waiting } = await shared();
    await keepMine(db, 'p', (await links())[0]!, V1, NOW);
    expect(await waiting(again(V0, 8))).toEqual([]);
  });
});

describe('one guardian with two devices, each with links of its own', () => {
  it.each(['auto', 'check'] as const)('a change the other device already made is taken as read here (%s), so the next one is still applied or offered as an unedited copy’s', async (mode) => {
    const V0 = dated('swim'), V1 = dated('swim', { location: 'New pool', createdAt: 6 }, 11), V2 = dated('swim', { location: 'Newer pool', createdAt: 7 }, 12);
    const one = await setup(h, 'auto'), two = await setup(h, mode);
    for (const device of [one, two]) await runShare(device.ctx, await device.current(), view([V0]));
    expect((await two.links())[0]).toMatchObject({ auto: true, event: idOf(h, V0), sourceHash: sourceContentHash(V0) });
    await runShare(one.ctx, await one.current(), view([V1]));
    const saves = h.state.saves;
    expect(sharePlan(two.ctx.port, await two.current(), view([V1]), await two.links(), NOW).waiting).toEqual([]);
    await runShare(two.ctx, await two.current(), view([V1]));
    expect(h.state.saves).toBe(saves);
    expect((await two.links())[0]).toMatchObject({ auto: true, seenId: V1.id, sourceHash: sourceContentHash(V1), copiedHash: sourceContentHash(V1) });
    const plan = sharePlan(two.ctx.port, await two.current(), view([V2]), await two.links(), NOW);
    expect([...plan.actions, ...plan.waiting].map((a) => a.kind)).toEqual(['update']);
  });
});

describe('no duplicates (C.2)', () => {
  it('two devices that both create make one item with one id: the second one\'s create is refused, not repeated', async () => {
    const swim = dated('swim');
    const first = await setup(h, 'auto');
    const stale = h.snap();
    await runShare(first.ctx, await first.current(), view([swim]));
    // The other device has not synced yet: it sees no copy and tries the same create.
    const second = await setup(h, 'auto');
    const behind: SharePort = { ...h.port, snapshot: () => stale };
    const result = await runShare({ ...second.ctx, port: behind }, await second.current(), view([swim]));
    expect(result).toMatchObject({ ok: false, reason: 'refused' });
    expect(liveEvents(h)).toHaveLength(1);
    // Once it has synced, it finds the item by its source and adopts it as its own link without writing anything.
    const saves = h.state.saves;
    expect(await runShare(second.ctx, await second.current(), view([swim]))).toEqual({ ok: true, done: 1 });
    expect(h.state.saves).toBe(saves);
    expect(await second.links()).toEqual([expect.objectContaining({ owner: h.mum, event: idOf(h, swim), auto: true, copiedHash: sourceContentHash(swim), sourceHash: sourceContentHash(swim) })]);
  });

  it('another guardian\'s copy of the same source means no copy here, and the follow says who shared it', async () => {
    const swim = dated('swim');
    h.add(h.dad, 'dadPhone', 'cal.event', 'd'.repeat(32), 'create', { summary: 'swim', start: { date: '2026-12-20' }, status: 'confirmed', audience: DADS, source: keyOf(swim) });
    const { ctx, current } = await setup(h, 'auto');
    expect(await runShare(ctx, await current(), view([swim]))).toEqual({ ok: true, done: 0 });
    expect(liveEvents(h)).toHaveLength(0);
    expect(liveEvents(h, h.dad)).toHaveLength(1);
  });

  it('a copy someone deleted is not recreated', async () => {
    const swim = dated('swim');
    const { ctx, current } = await setup(h, 'auto');
    await runShare(ctx, await current(), view([swim]));
    h.add(h.mum, 'mumPhone', 'cal.event', idOf(h, swim), 'tombstone');
    const saves = h.state.saves;
    expect(await runShare(ctx, await current(), view([swim]))).toEqual({ ok: true, done: 0 });
    expect(h.state.saves).toBe(saves);
  });
});

describe('manual copies (C.2)', () => {
  it('an existing manual link is adopted, not copied again; the copy keeps its own audience', async () => {
    const swim = dated('swim');
    h.add(h.mum, 'mumPhone', 'cal.event', 'e'.repeat(32), 'create', { summary: 'swim', start: { date: '2026-12-20' }, status: 'confirmed', audience: MINE });
    const manual: CopyLink = { owner: h.mum, event: 'e'.repeat(32), follow: FID, address: sourceAddress(swim), seenId: swim.id, seenCreatedAt: 5, seenAt: 1 };
    const { ctx, current, links } = await setup(h, 'auto', [manual]);
    expect(await runShare(ctx, await current(), view([swim]))).toEqual({ ok: true, done: 0 });
    expect(liveEvents(h)).toHaveLength(1);
    expect(h.state.saves).toBe(0);
    expect(await links()).toEqual([manual]);
  });

  it('tags a manual copy with its source after it is saved, once, and refuses when someone changed it meanwhile', async () => {
    const swim = dated('swim');
    h.add(h.mum, 'mumPhone', 'cal.event', 'e'.repeat(32), 'create', { summary: 'swim', start: { date: '2026-12-20' }, status: 'confirmed', audience: MINE });
    expect(await tagSource(h.port, h.mum, 'e'.repeat(32), keyOf(swim))).toBe(true);
    expect(h.snap().model.items.get(itemKey(h.mum, 'e'.repeat(32), 'cal.event'))!.result.state!.fields.source).toBe(keyOf(swim));
    expect(await tagSource(h.port, h.mum, 'e'.repeat(32), keyOf(swim))).toBe(false);
    expect(await tagSource(h.port, h.mum, 'f'.repeat(32), keyOf(swim))).toBe(false);
    // A manual copy that carries a source but has no link (the link was lost) is adopted.
    const { ctx, current, links } = await setup(h, 'auto');
    expect(await runShare(ctx, await current(), view([swim]))).toEqual({ ok: true, done: 1 });
    expect(await links()).toEqual([expect.objectContaining({ owner: h.mum, event: 'e'.repeat(32), address: sourceAddress(swim) })]);
    expect((await links())[0]!.auto).toBeUndefined();
    expect(liveEvents(h)).toHaveLength(1);
  });
});

describe('the cap on copies (C.2)', () => {
  it('copying stops at 256 copies made for the follow', async () => {
    const swim = dated('swim');
    const copies: CopyLink[] = Array.from({ length: 256 }, (_, i) => ({ owner: h.mum, event: hex(i).slice(32), follow: FID, address: `31922:${PUB}:e${i}`, seenId: hex(i), seenAt: 1, auto: true as const }));
    const { ctx, current } = await setup(h, 'auto', copies);
    expect(await runShare(ctx, await current(), view([swim]))).toEqual({ ok: true, done: 0 });
    expect(liveEvents(h)).toHaveLength(0);
  });
});

describe('stop sharing with children (C.4)', () => {
  async function shared() {
    const swim = dated('swim'), gala = dated('gala', { startDate: '2026-12-22' }, 2), camp = dated('camp', { startDate: '2026-12-09', endDate: '2026-12-14' }, 3);
    const s = await setup(h, 'auto');
    await runShare(s.ctx, await s.current(), view([swim, gala, camp]));
    h.add(h.mum, 'mumPhone', 'cal.event', idOf(h, gala), 'edit', { location: 'Edited by Mum' });
    return { ...s, swim, gala, camp };
  }

  it('"Remove the copies of upcoming events" removes only unedited copies that have not started, then ends the rule', async () => {
    const { ctx, current, swim, gala, camp, db } = await shared();
    expect(liveEvents(h)).toHaveLength(3);
    expect(await stopSharing(ctx, await current(), 'remove')).toEqual({ ok: true, done: 1 });
    expect(liveEvents(h).map((i) => i.item).sort()).toEqual([idOf(h, gala), idOf(h, camp)].sort());
    expect(liveEvents(h).some((i) => i.item === idOf(h, swim))).toBe(false);
    expect((await readCommunities(db, 'p')).follows[0]!.share).toBeUndefined();
  });

  it('"Keep them" ends the rule and removes nothing', async () => {
    const { ctx, current, db } = await shared();
    expect(await stopSharing(ctx, await current(), 'keep')).toEqual({ ok: true, done: 0 });
    expect(liveEvents(h)).toHaveLength(3);
    expect((await readCommunities(db, 'p')).follows[0]!.share).toBeUndefined();
  });

  it('keeps the rule when a removal cannot be done, so nothing is half done unseen', async () => {
    const { ctx, current, db } = await shared();
    h.state.held = true;
    expect(await stopSharing(ctx, await current(), 'remove')).toMatchObject({ ok: false, reason: 'held' });
    h.state.held = false;
    h.state.refuse = true;
    expect(await stopSharing(ctx, await current(), 'remove')).toMatchObject({ ok: false, reason: 'refused' });
    expect((await readCommunities(db, 'p')).follows[0]!.share).toBeDefined();
    expect(liveEvents(h)).toHaveLength(3);
  });

  it('keeps the copy links of copies that stay, so their change notices still work', async () => {
    const { ctx, current, links } = await shared();
    await stopSharing(ctx, await current(), 'keep');
    expect(await links()).toHaveLength(3);
  });
});

describe('the rule on the follow', () => {
  it('is kept with the follow, only for a follow that exists, and is cleared with null', async () => {
    const db = memoryDeviceDb();
    const follow: Follow = { type: 'public', id: FID, publisher: PUB, identifier: 'club', relays: ['wss://r.example'], title: 'Club', on: true, followedAt: 1, readAt: null, failed: false };
    await db.putSetting(communitiesKey('p'), JSON.stringify({ v: 1, follows: [follow], copies: [] }));
    expect(await setShare(db, 'p', 'nope', { children: [h.sam], mode: 'check', skips: [] })).toBe(false);
    expect(await setShare(db, 'p', FID, { children: [], mode: 'check', skips: [] })).toBe(false);
    expect(await setShare(db, 'p', FID, { children: [h.sam], mode: 'check', skips: [] })).toBe(true);
    expect((await readCommunities(db, 'p')).follows[0]!.share).toEqual({ children: [h.sam], mode: 'check', skips: [] });
    expect(await setShare(db, 'p', FID, null)).toBe(true);
    expect((await readCommunities(db, 'p')).follows[0]!.share).toBeUndefined();
    expect(await setCopyLink(db, 'p', { owner: h.mum, event: 'e'.repeat(32), follow: FID, address: `31922:${PUB}:x`, seenId: hex(1), seenAt: 1 })).toBe(true);
  });
});
