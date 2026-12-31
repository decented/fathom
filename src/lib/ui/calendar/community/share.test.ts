import { describe, expect, it } from 'vitest';
import type { CommunityEvent } from '../../../core/calendar/community';
import { AUTO_COPIES_MAX, DEFAULT_SHARE_MODE, type CommunityView, type CopyLink, type Follow, type ShareRule } from '../../../app/communities';
import type { CalendarEventDetail } from '../../../views/calendar';
import { audienceEdit } from '../audience';
import {
  communityCopyValues, copyHash, copyItemId, followAddress, planShare, planStop, sourceAddress, sourceContentHash, sourceKey, valuesContent,
  type FamilyCopy, type PlanInput,
} from './share';

const PUB = 'ab'.repeat(32), ME = 'a1'.repeat(32), DAD = 'a2'.repeat(32), SAM = 'b1'.repeat(32);
const NOW = Date.UTC(2026, 11, 10, 9, 0) / 1000;
const TIER = 'c1'.repeat(16);
const hex = (n: number) => n.toString(16).padStart(64, '0');

const dated = (name: string, over: Partial<Extract<CommunityEvent, { allDay: true }>> = {}, id = 1): CommunityEvent => ({
  allDay: true, startDate: '2026-12-20', address: { kind: 31922, publisher: PUB, identifier: name }, id: hex(id), createdAt: 5, title: name, description: 'Bring a coat.', ...over,
});
const timed = (name: string, startSeconds: number, over: Partial<Extract<CommunityEvent, { allDay: false }>> = {}): CommunityEvent => ({
  allDay: false, startSeconds, endSeconds: startSeconds + 5400, startZone: 'Europe/London', address: { kind: 31923, publisher: PUB, identifier: name }, id: hex(7), createdAt: 5, title: name, description: '', location: 'Main hall', ...over,
});
const view = (events: CommunityEvent[], members: CommunityEvent[] = events): CommunityView => ({
  calendar: { id: hex(99), title: 'Club', members: members.map((e) => e.address), leftOut: 0, truncated: false }, events,
});
const rule = (over: Partial<ShareRule> = {}): ShareRule => ({ children: [SAM], mode: 'auto', skips: [], ...over });
const follow = (share: ShareRule): Follow & { share: ShareRule } => ({ type: 'public', id: 'f1', publisher: PUB, identifier: 'club', relays: ['wss://r.example'], title: 'Club', on: false, followedAt: 1, readAt: NOW, failed: false, share });
const keyOf = (e: CommunityEvent) => sourceKey(followAddress({ publisher: PUB, identifier: 'club' }), sourceAddress(e));
const hashOf = (e: CommunityEvent) => sourceContentHash(e)!;

/** A family event as the planner sees it: its content hash is the source's by default (an unedited copy). */
function copy(e: CommunityEvent, over: Partial<FamilyCopy> & { content?: Partial<ReturnType<typeof valuesContent>> } = {}): FamilyCopy {
  const content = { ...valuesContent(communityCopyValues(e)!), ...over.content };
  const { content: _content, ...rest } = over;
  return {
    owner: ME, id: copyItemId(ME, keyOf(e)), tierId: TIER, source: keyOf(e), hash: copyHash(content), factIds: ['f'.repeat(64)],
    detail: { audience: null, event: { eventId: 'x', ...content } } as unknown as CalendarEventDetail, ...rest,
  };
}
const link = (e: CommunityEvent, c: FamilyCopy, over: Partial<CopyLink> = {}): CopyLink => ({
  owner: c.owner, event: c.id, follow: 'f1', address: sourceAddress(e), seenId: e.id, seenCreatedAt: e.createdAt, seenAt: NOW, auto: true, copiedHash: c.hash, sourceHash: hashOf(e), endsAt: NOW + 86_400 * 10, ...over,
});
const plan = (over: Partial<PlanInput> & { share?: ShareRule }) => planShare({
  follow: follow(over.share ?? rule()), view: over.view, copies: over.copies ?? [], family: over.family ?? [], deleted: over.deleted ?? new Set(), viewer: ME, now: over.now ?? NOW,
});

describe('the keys that identify a copy (C.2)', () => {
  it('derives the source key and the copy id exactly as the spec says, the same on every device', () => {
    const fa = `31924:${PUB}:club`, sa = `31922:${PUB}:swim`;
    expect(followAddress({ publisher: PUB, identifier: 'club' })).toBe(fa);
    expect(sourceAddress(dated('swim'))).toBe(sa);
    const key = sourceKey(fa, sa);
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(sourceKey(fa, sa)).toBe(key);
    expect(sourceKey(fa, `31922:${PUB}:other`)).not.toBe(key);
    expect(sourceKey(`31924:${PUB}:other`, sa)).not.toBe(key);
    const id = copyItemId(ME, key);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(copyItemId(ME, key)).toBe(id);
    expect(copyItemId(DAD, key)).not.toBe(id);
  });

  it('hashes what a community says and what the family event holds the same way, ignoring empty and absent alike', () => {
    const e = dated('swim', { location: 'Pool' });
    const values = communityCopyValues(e)!;
    expect(values.audience).toMatch(/^0+$/);
    const content = valuesContent(values);
    expect(copyHash(content)).toBe(hashOf(e));
    expect(copyHash({ ...content, description: undefined, location: '' })).toBe(copyHash({ summary: content.summary, start: content.start, status: 'confirmed' }));
    expect(copyHash({ ...content, summary: `  ${content.summary}  ` })).toBe(copyHash(content));
    expect(copyHash({ ...content, location: 'Elsewhere' })).not.toBe(copyHash(content));
  });

  it('converts in a fixed zone, never the device\'s, so every device gets the same hash', () => {
    const at = Date.UTC(2026, 11, 20, 18, 0) / 1000;
    const known = timed('concert', at);
    expect(communityCopyValues(known)?.start).toEqual({ date: '2026-12-20', time: '18:00', tz: 'Europe/London' });
    const unknown = timed('concert', at, { startZone: undefined, endZone: undefined });
    expect(communityCopyValues(unknown)?.start).toEqual({ date: '2026-12-20', time: '18:00', tz: 'UTC' });
  });

  it('refuses an event that would not be a valid family event', () => {
    expect(communityCopyValues(dated('x', { title: '   ' }))).toBeUndefined();
  });
});

describe('what a shared follow plans (C.3, C.4)', () => {
  const swim = dated('swim');
  const gala = dated('gala', { startDate: '2026-12-22' }, 2);

  it('check-first is the default mode, and new events wait instead of being copied', () => {
    expect(DEFAULT_SHARE_MODE).toBe('check');
    const p = plan({ share: rule({ mode: DEFAULT_SHARE_MODE }), view: view([swim, gala]) });
    expect(p.actions).toEqual([]);
    expect(p.waiting.map((w) => [w.kind, w.address, w.hash])).toEqual([['new', sourceAddress(swim), hashOf(swim)], ['new', sourceAddress(gala), hashOf(gala)]]);
  });

  it('in check-first mode a change to a shared event waits too: as an update for an unedited copy, as a review for an edited one', () => {
    const c1 = copy(swim), c2 = copy(gala, { content: { summary: 'Gala (my edit)' } });
    const changedSwim = dated('swim', { title: 'Swim gala', createdAt: 9 }, 11), changedGala = dated('gala', { startDate: '2026-12-22', location: 'New pool', createdAt: 9 }, 12);
    const p = plan({
      share: rule({ mode: 'check' }), view: view([changedSwim, changedGala]), family: [c1, c2],
      copies: [link(swim, c1), link(gala, copy(gala), { copiedHash: hashOf(gala), owner: c2.owner, event: c2.id })],
    });
    expect(p.actions).toEqual([]);
    expect(p.waiting.map((w) => [w.kind, w.address])).toEqual([['update', sourceAddress(swim)], ['review', sourceAddress(gala)]]);
    expect(p.waiting[0]!.copy).toEqual({ owner: ME, event: c1.id });
  });

  it('a change that is not to the title, place, description or time is not a change (a new id with the same content waits for nothing)', () => {
    const c = copy(swim);
    const again = dated('swim', { createdAt: 99 }, 77);
    expect(plan({ share: rule({ mode: 'check' }), view: view([again]), family: [c], copies: [link(swim, c)] })).toMatchObject({ actions: [], waiting: [] });
  });

  it('automatic mode creates a copy for each event that has not ended, and none for one that has', () => {
    const past = dated('old', { startDate: '2026-12-01' }, 3), ongoing = dated('camp', { startDate: '2026-12-08', endDate: '2026-12-12' }, 4);
    const p = plan({ view: view([swim, past, ongoing]) });
    expect(p.actions.map((a) => a.kind === 'create' && a.address)).toEqual([sourceAddress(swim), sourceAddress(ongoing)]);
    const create = p.actions[0]!;
    expect(create.kind === 'create' && create.id).toBe(copyItemId(ME, keyOf(swim)));
    expect(create.kind === 'create' && create.source).toBe(keyOf(swim));
  });

  it('an open timed event that ends later today is still copied; one that ended an hour ago is not', () => {
    const later = timed('now', NOW - 1800, { endSeconds: NOW + 1800 });
    const over = timed('done', NOW - 7200, { endSeconds: NOW - 3600 });
    expect(plan({ view: view([later, over]) }).actions.map((a) => a.kind === 'create' && a.address.endsWith(':now'))).toEqual([true]);
  });

  it('automatic mode updates an unedited copy when the source changes, and leaves an edited one alone', () => {
    const c1 = copy(swim), c2 = copy(gala, { content: { summary: 'Gala (my edit)' } });
    const changed1 = dated('swim', { location: 'New pool', createdAt: 9 }, 11), changed2 = dated('gala', { startDate: '2026-12-22', location: 'New pool', createdAt: 9 }, 12);
    const p = plan({
      view: view([changed1, changed2]), family: [c1, c2],
      copies: [link(swim, c1), link(gala, copy(gala), { copiedHash: hashOf(gala), owner: c2.owner, event: c2.id })],
    });
    expect(p.actions.map((a) => [a.kind, a.kind === 'update' && a.address])).toEqual([['update', sourceAddress(swim)]]);
    expect(p.waiting).toEqual([]);
  });

  it('a copy made by hand (no auto) is never updated or withdrawn by sharing, however unedited it looks', () => {
    const c = copy(swim);
    const manual = { ...link(swim, c) } as CopyLink;
    delete manual.auto;
    const changed = dated('swim', { location: 'New pool', createdAt: 9 }, 11);
    expect(plan({ view: view([changed]), family: [c], copies: [manual] }).actions).toEqual([]);
    expect(plan({ view: view([], []), family: [c], copies: [manual] }).actions).toEqual([]);
  });

  it('withdraws only an unedited copy with a future end, and only when the newest list no longer names it', () => {
    const edited = copy(gala, { content: { summary: 'Gala (my edit)' } });
    const unedited = copy(swim), ended = dated('trip', { startDate: '2026-12-01' }, 5), endedCopy = copy(ended);
    const copies = [link(swim, unedited), link(gala, edited, { copiedHash: hashOf(gala) }), link(ended, endedCopy)];
    const p = plan({ view: view([], []), family: [unedited, edited, endedCopy], copies });
    expect(p.actions.map((a) => a.kind === 'withdraw' && a.copy.id)).toEqual([unedited.id]);
  });

  it('the new half of a split copy (its own item id as `source`, no link) is never updated, withdrawn, adopted or stopped; the copy it came from is still kept in step', () => {
    const c = copy(swim);
    // The half left behind was edited by the split; the new half is a new item whose `source` is its own id, with content that still equals the source's.
    const half = copy(swim, { id: '7'.repeat(32), source: '7'.repeat(32) });
    const changed = dated('swim', { location: 'New pool', createdAt: 9 }, 11);
    const both = plan({ view: view([changed]), family: [c, half], copies: [link(swim, c)] });
    expect(both.actions.map((a) => [a.kind, a.kind === 'update' && a.copy.id])).toEqual([['update', c.id]]);
    // Gone from the community: only the linked copy is withdrawn.
    expect(plan({ view: view([], []), family: [c, half], copies: [link(swim, c)] }).actions.map((a) => a.kind === 'withdraw' && a.copy.id)).toEqual([c.id]);
    // The linked copy edited (as a split does): nothing is withdrawn or updated, and the half is still left alone.
    const edited = copy(swim, { content: { summary: 'Swim (until the split)' } });
    expect(plan({ view: view([], []), family: [edited, half], copies: [link(swim, c)] }).actions).toEqual([]);
    expect(plan({ view: view([changed]), family: [edited, half], copies: [link(swim, c)] }).actions).toEqual([]);
    // Neither the planner's key lookups nor Stop find it.
    expect(plan({ view: view([swim]), family: [half] }).actions.map((a) => a.kind)).toEqual(['create']);
    expect(planStop({ follow: { id: 'f1' }, copies: [link(swim, c)], family: [half], now: NOW })).toEqual([]);
  });

  it('a listed event whose own event is missing or invalid is unknown, never gone: nothing is withdrawn', () => {
    const c = copy(swim);
    expect(plan({ view: view([], [swim]), family: [c], copies: [link(swim, c)] }).actions).toEqual([]);
  });

  it('a capped list withdraws nothing: an event pushed past the cap is unknown, not gone (C-M1)', () => {
    const c = copy(swim);
    const capped: CommunityView = { calendar: { ...view([], []).calendar!, truncated: true }, events: [] };
    expect(plan({ view: capped, family: [c], copies: [link(swim, c)] }).actions).toEqual([]);
    // The same view without the flag is a real withdrawal.
    expect(plan({ view: view([], []), family: [c], copies: [link(swim, c)] }).actions.map((a) => a.kind)).toEqual(['withdraw']);
  });

  it('a read with no valid list plans nothing', () => {
    const c = copy(swim);
    expect(planShare({ follow: follow(rule()), view: { calendar: undefined, events: [] }, copies: [link(swim, c)], family: [c], deleted: new Set(), viewer: ME, now: NOW })).toMatchObject({ actions: [], waiting: [] });
  });

  it('a skipped event is not offered again until its content changes', () => {
    const skipped = rule({ mode: 'check', skips: [{ address: sourceAddress(swim), hash: hashOf(swim) }] });
    expect(plan({ share: skipped, view: view([swim]) }).waiting).toEqual([]);
    const changed = dated('swim', { title: 'Swim gala' }, 8);
    expect(plan({ share: skipped, view: view([changed]) }).waiting.map((w) => w.address)).toEqual([sourceAddress(swim)]);
    // Automatic mode honours a skip made before the mode changed.
    expect(plan({ share: { ...skipped, mode: 'auto' }, view: view([swim]) }).actions).toEqual([]);
  });

  it('two guardians make no duplicate: another guardian\'s live copy is "Already shared", and nothing is created or waits', () => {
    const theirs: FamilyCopy = { ...copy(swim), owner: DAD, id: 'd'.repeat(32), detail: { audience: [DAD, ME, SAM], event: { eventId: 'x', summary: 'swim', start: { date: '2026-12-20' } } } as unknown as CalendarEventDetail };
    for (const mode of ['auto', 'check'] as const) {
      const p = plan({ share: rule({ mode }), view: view([swim]), family: [theirs] });
      expect(p.actions).toEqual([]);
      expect(p.waiting).toEqual([]);
      expect(p.already).toEqual([{ address: sourceAddress(swim), title: 'swim', owner: DAD, children: [ME, SAM] }]);
    }
    const unreadable = { ...theirs, detail: { ...theirs.detail, audience: null } } as FamilyCopy;
    expect(plan({ view: view([swim]), family: [unreadable] }).already[0]!.children).toBeNull();
  });

  it('adopts the guardian\'s own item with the same source instead of creating it again (a second device, or a lost link)', () => {
    const own = copy(swim);
    const p = plan({ view: view([swim]), family: [own] });
    expect(p.actions.map((a) => a.kind)).toEqual(['adopt']);
    // An own item with a different (manual) id and the same source is adopted too.
    const manual = copy(swim, { id: '9'.repeat(32) });
    expect(plan({ view: view([swim]), family: [manual] }).actions.map((a) => a.kind)).toEqual(['adopt']);
  });

  it('a copy that was deleted is never made again, and a link whose copy is gone offers nothing', () => {
    const c = copy(swim);
    expect(plan({ view: view([swim]), deleted: new Set([c.id]) })).toMatchObject({ actions: [], waiting: [] });
    expect(plan({ view: view([dated('swim', { title: 'Swim gala' }, 8)]), family: [], copies: [link(swim, c)] })).toMatchObject({ actions: [], waiting: [] });
  });

  it('stops copying at 256 copies made for the follow, and says so; a manual copy is not counted', () => {
    const others = Array.from({ length: AUTO_COPIES_MAX }, (_, i) => dated(`e${i}`, {}, 100 + i));
    const copies: CopyLink[] = others.map((e, i) => ({ owner: ME, event: hex(i).slice(32), follow: 'f1', address: sourceAddress(e), seenId: e.id, seenAt: 1, auto: true as const }));
    const full = plan({ view: view([swim]), copies });
    expect(full).toMatchObject({ actions: [], waiting: [], capped: true });
    expect(plan({ share: rule({ mode: 'check' }), view: view([swim]), copies })).toMatchObject({ waiting: [], capped: true });
    const manual = copies.map((c) => { const m = { ...c }; delete m.auto; return m; });
    expect(plan({ view: view([swim]), copies: manual })).toMatchObject({ capped: false });
    expect(plan({ view: view([swim]), copies: copies.slice(1) }).actions.map((a) => a.kind)).toEqual(['create']);
  });
});

describe('an event on the last supported date (C.4)', () => {
  it('is planned like any other, and so is the ordinary event beside it', () => {
    const last = dated('for ever', { startDate: '9999-12-31' }, 2), swim = dated('swim');
    const made = plan({ view: view([last, swim]) });
    expect(made.actions.map((a) => [a.kind, 'event' in a ? a.event.title : null])).toEqual([['create', 'for ever'], ['create', 'swim']]);
  });
});

describe('what stopping removes (C.4)', () => {
  const upcoming = dated('swim'), started = dated('camp', { startDate: '2026-12-08', endDate: '2026-12-14' }, 4), editedOne = dated('gala', { startDate: '2026-12-22' }, 2);
  it('removes only unedited copies Fathom made whose start is still ahead, leaving started, edited and hand-made ones', () => {
    const c1 = copy(upcoming), c2 = copy(started), c3 = copy(editedOne, { content: { summary: 'mine' } }), c4 = copy(dated('hand', {}, 6));
    const handMade = { ...link(dated('hand', {}, 6), c4) } as CopyLink;
    delete handMade.auto;
    const copies = [link(upcoming, c1), link(started, c2), link(editedOne, c3, { copiedHash: hashOf(editedOne) }), handMade];
    const stop = planStop({ follow: { id: 'f1' }, copies, family: [c1, c2, c3, c4], now: NOW });
    expect(stop.map((s) => s.copy.id)).toEqual([c1.id]);
    expect(planStop({ follow: { id: 'other' }, copies, family: [c1, c2, c3, c4], now: NOW })).toEqual([]);
  });
});

describe('changing the chosen children (C.4)', () => {
  it('adding is a new audience for future copies; removing a reader is refused', () => {
    expect(audienceEdit([SAM], [SAM, 'c0'.repeat(32)])).toBe('widen');
    expect(audienceEdit([SAM], [SAM])).toBe('keep');
    expect(audienceEdit([SAM, 'c0'.repeat(32)], [SAM])).toBe('refuse');
  });
});
