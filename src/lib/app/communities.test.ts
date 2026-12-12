import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import type { CommunityLink } from '../core/calendar/community-link';
import {
  addFollow, addSkip, autoCopies, AUTO_COPIES_MAX, cachedView, changeFor, CACHE_EVENTS_MAX, COPIES_MAX, copyLinkOf, evictable, hasRoomForLink, setShare, SKIPS_MAX, versionChanged, copyOfCommunityEvent, dueForRead, FOLLOWS_MAX, followId, markGone, markSeen, projectCommunity,
  READ_MAX_AGE_SECONDS, readCommunities, recordFailure, recordRead, setCopyLink, setLayer, stopFollowing, trimCache, type CopyLink,
} from './communities';
import { carriedSettingKeys, communitiesKey, communityCacheKey, profileSettingKeys } from './device-db';
import { memoryDeviceDb } from './device-db-memory';

const owner = new Uint8Array(32).fill(21);
const other = new Uint8Array(32).fill(22);
const publisher = getPublicKey(owner);
const link = (identifier = 'club', relays = ['wss://r.example']): CommunityLink => ({ publisher, identifier, relays });
const dated = (name: string, created_at = 5, secret = owner, start = '2026-12-02') =>
  finalizeEvent({ kind: 31922, created_at, content: '', tags: [['d', name], ['title', name], ['start', start]] }, secret);
const calendar = (identifier: string, members: string[], created_at = 10, title = 'Club') =>
  finalizeEvent({ kind: 31924, created_at, content: '', tags: [['d', identifier], ['title', title], ...members.map((m) => ['a', `31922:${publisher}:${m}`])] }, owner);
const NOW = 1_800_000_000;
const clean = (events: unknown[]) => ({ events, relays: [{ url: 'wss://r.example', outcome: 'eose' }] });
const partial = (events: unknown[]) => ({ events, relays: [{ url: 'wss://r.example', outcome: 'timeout' }] });

async function setup() {
  const db = memoryDeviceDb();
  const added = await addFollow(db, 'p1', link(), NOW);
  if (!added.ok) throw new Error('follow');
  return { db, follow: added.follow };
}

describe('community settings lifecycle', () => {
  it('carries the follows through a re-key, but not the refetchable cache; both go with the profile', () => {
    expect(carriedSettingKeys).toContain(communitiesKey);
    expect(carriedSettingKeys).not.toContain(communityCacheKey);
    expect(profileSettingKeys).toContain(communitiesKey);
    expect(profileSettingKeys).toContain(communityCacheKey);
    expect([communitiesKey('p'), communityCacheKey('p')]).toEqual(['communities:p', 'community-cache:p']);
  });
});

describe('followed communities', () => {
  it('follows with the layer on, titled from the link, once per address, at most 20', async () => {
    const { db, follow } = await setup();
    expect(follow).toMatchObject({ id: followId(publisher, 'club'), title: 'club', on: true, readAt: null, followedAt: NOW, failed: false, relays: ['wss://r.example'] });
    expect(await addFollow(db, 'p1', link(), NOW + 5)).toEqual({ ok: true, follow, added: false });
    for (let i = 1; i < FOLLOWS_MAX; i++) expect((await addFollow(db, 'p1', link(`c${i}`), NOW)).ok).toBe(true);
    expect(await addFollow(db, 'p1', link('one-too-many'), NOW)).toEqual({ ok: false, reason: 'limit' });
    expect((await readCommunities(db, 'p1')).follows).toHaveLength(FOLLOWS_MAX);
    expect((await readCommunities(db, 'p2')).follows).toEqual([]);
  });

  it('toggles a layer and decides when a read is due', async () => {
    const { db, follow } = await setup();
    expect(await setLayer(db, 'p1', follow.id, false)).toBe(true);
    expect((await readCommunities(db, 'p1')).follows[0]!.on).toBe(false);
    expect(await setLayer(db, 'p1', 'nope', true)).toBe(false);
    expect(dueForRead({ on: false, readAt: null }, NOW)).toBe(false);
    expect(dueForRead({ on: true, readAt: null }, NOW)).toBe(true);
    expect(dueForRead({ on: true, readAt: NOW - READ_MAX_AGE_SECONDS + 1 }, NOW)).toBe(false);
    expect(dueForRead({ on: true, readAt: NOW - READ_MAX_AGE_SECONDS }, NOW)).toBe(true);
  });

  it('reads defensively: damaged settings and entries are dropped, never trusted', async () => {
    const db = memoryDeviceDb();
    for (const bad of ['not json', '[]', '{"v":2,"follows":[],"copies":[]}', '{"v":1}', 'null']) {
      await db.putSetting(communitiesKey('p'), bad);
      expect(await readCommunities(db, 'p')).toEqual({ follows: [], copies: [] });
    }
    const good = { publisher, identifier: 'ok', relays: ['wss://r.example'], title: 'T', on: true, followedAt: 1, readAt: null };
    await db.putSetting(communitiesKey('p'), JSON.stringify({ v: 1, copies: [{ owner: 'o', event: 'e', follow: 'zzz', address: 'a', seenId: 'f'.repeat(64), seenAt: 1 }], follows: [
      good, { ...good, identifier: 'bad-relay', relays: ['ws://plain.example'] }, { ...good, identifier: 'bad-key', publisher: 'xyz' }, { ...good, identifier: 'no-on', on: 'yes' },
      { ...good, identifier: 'noncanonical', relays: ['wss://r.example/'] }, 7, null, { ...good, identifier: 'ok', title: 'dup' },
    ] }));
    const state = await readCommunities(db, 'p');
    expect(state.follows.map((f) => (f.type === 'public' ? f.identifier : f.pub))).toEqual(['ok', 'noncanonical']);
    expect(state.follows[1]!.relays).toEqual(['wss://r.example']); // a spelling variant is made canonical, not trusted as written
    expect(state.copies).toEqual([]); // its follow is unknown
  });

  it('caches the verified list and newest members, reads them back re-verified, and updates title and time', async () => {
    const { db, follow } = await setup();
    const list = calendar('club', ['a', 'b'], 10, 'Forest club');
    const a = dated('a'), b = dated('b', 6);
    const forged = { ...a, content: 'tampered' };
    const stranger = dated('c', 5, other);
    const view = await recordRead(db, 'p1', follow.id, clean([list, a, forged, b, stranger, { junk: true }]), NOW + 60);
    expect(view?.calendar?.title).toBe('Forest club');
    expect(view?.events.map((e) => e.title).sort()).toEqual(['a', 'b']);
    expect((await readCommunities(db, 'p1')).follows[0]).toMatchObject({ title: 'Forest club', readAt: NOW + 60, failed: false });
    const stored = JSON.parse((await db.setting(communityCacheKey('p1')))!);
    expect(stored.follows[follow.id]).toHaveLength(3);
    expect((await cachedView(db, 'p1', follow))?.events).toHaveLength(2);

    // A cache edited on disk is not trusted: a forged event is dropped when projected again.
    stored.follows[follow.id][1] = { ...stored.follows[follow.id][1], content: 'edited' };
    await db.putSetting(communityCacheKey('p1'), JSON.stringify(stored));
    expect((await cachedView(db, 'p1', follow))?.events.length).toBeLessThan(2);
  });

  it('keeps the old cache and marks the layer failed when a read holds no valid list', async () => {
    const { db, follow } = await setup();
    await recordRead(db, 'p1', follow.id, clean([calendar('club', ['a']), dated('a')]), NOW + 1);
    expect(await recordRead(db, 'p1', follow.id, clean([dated('a')]), NOW + 2)).toBeUndefined();
    expect((await readCommunities(db, 'p1')).follows[0]).toMatchObject({ readAt: NOW + 1, failed: true });
    expect((await cachedView(db, 'p1', follow))?.events).toHaveLength(1);
    await recordRead(db, 'p1', follow.id, clean([calendar('club', ['a']), dated('a')]), NOW + 3);
    expect((await readCommunities(db, 'p1')).follows[0]).toMatchObject({ readAt: NOW + 3, failed: false });
    await recordFailure(db, 'p1', follow.id);
    expect((await readCommunities(db, 'p1')).follows[0]!.failed).toBe(true);
    expect(await recordRead(db, 'p1', 'gone', clean([calendar('club', [])]), NOW)).toBeUndefined();
  });

  it('merges a partial read into the cache instead of replacing it, and does not count it as updated', async () => {
    const { db, follow } = await setup();
    const a = dated('a'), b = dated('b');
    await recordRead(db, 'p1', follow.id, clean([calendar('club', ['a', 'b'], 10, 'Old title'), a, b]), NOW + 1);
    // The new list arrived, the member request did not: keep the old members, take the new list and title, leave "last updated" alone.
    const view = await recordRead(db, 'p1', follow.id, partial([calendar('club', ['a', 'b'], 11, 'New title')]), NOW + 2);
    expect(view?.events.map((e) => e.title).sort()).toEqual(['a', 'b']);
    expect((await readCommunities(db, 'p1')).follows[0]).toMatchObject({ title: 'New title', readAt: NOW + 1, failed: true });
    expect((await cachedView(db, 'p1', follow))?.events).toHaveLength(2);
    // A read that finished replaces the cache: the member the organiser took off the list goes.
    await recordRead(db, 'p1', follow.id, clean([calendar('club', ['a'], 12, 'New title'), a]), NOW + 3);
    expect((await cachedView(db, 'p1', follow))?.events.map((e) => e.title)).toEqual(['a']);
    expect(JSON.parse((await db.setting(communityCacheKey('p1')))!).follows[follow.id]).toHaveLength(2);
    expect((await readCommunities(db, 'p1')).follows[0]).toMatchObject({ readAt: NOW + 3, failed: false });
    // A partial read with nothing at all keeps what it had.
    expect(await recordRead(db, 'p1', follow.id, partial([]), NOW + 4)).toBeDefined();
    expect((await readCommunities(db, 'p1')).follows[0]).toMatchObject({ readAt: NOW + 3, failed: true });
  });

  it('caps the cache at 256 events and 256 KiB, newest members kept and the list always first', () => {
    const names = Array.from({ length: 300 }, (_, i) => `e${i}`);
    const list = calendar('club', names);
    const events = names.map((n, i) => dated(n, 100 + i));
    const kept = trimCache({ publisher, identifier: 'club' }, [...events, list]) as { id: string; created_at: number }[];
    expect(kept).toHaveLength(CACHE_EVENTS_MAX);
    expect(kept[0]!.id).toBe(list.id);
    // The list names its first 256 members only (e0..e255, made at 100..355): the newest 255 of those are kept, the list first.
    expect(kept[1]!.created_at).toBe(355);
    expect(kept.at(-1)!.created_at).toBe(101);
    const heavy = names.slice(0, 10).map((n, i) => finalizeEvent({ kind: 31922, created_at: 200 + i, content: 'x'.repeat(60_000), tags: [['d', n], ['title', n], ['start', '2026-12-02']] }, owner));
    const small = trimCache({ publisher, identifier: 'club' }, [calendar('club', names.slice(0, 10)), ...heavy]);
    expect(JSON.stringify(small).length).toBeLessThanOrEqual(256 * 1024);
    expect(small.length).toBeLessThan(11);
    expect(trimCache({ publisher, identifier: 'club' }, [dated('x')])).toEqual([]);
  });

  it('stops following: the follow, its cache and its copy links go; another follow stays', async () => {
    const { db, follow } = await setup();
    const second = await addFollow(db, 'p1', link('second'), NOW);
    if (!second.ok) throw new Error('follow');
    const listA = calendar('club', ['a']), eventA = dated('a');
    await recordRead(db, 'p1', follow.id, clean([listA, eventA]), NOW);
    await recordRead(db, 'p1', second.follow.id, clean([calendar('second', ['s']), dated('s')]), NOW);
    const copy = (f: string, event: string, address: string): CopyLink => ({ owner: 'fam', event, follow: f, address, seenId: eventA.id, seenAt: NOW });
    await setCopyLink(db, 'p1', copy(follow.id, 'ev1', `31922:${publisher}:a`));
    await setCopyLink(db, 'p1', copy(second.follow.id, 'ev2', `31922:${publisher}:s`));
    await stopFollowing(db, 'p1', follow.id);
    const state = await readCommunities(db, 'p1');
    expect(state.follows.map((f) => f.id)).toEqual([second.follow.id]);
    expect(state.copies.map((c) => c.event)).toEqual(['ev2']);
    expect(await cachedView(db, 'p1', follow)).toBeUndefined();
    expect(await cachedView(db, 'p1', second.follow)).toBeDefined();
    await stopFollowing(db, 'p1', second.follow.id);
    expect(await db.setting(communitiesKey('p1'))).toBeNull();
    expect(await db.setting(communityCacheKey('p1'))).toBeNull();
  });

  it('keeps copy links per family event, marks them seen, and finds "already copied"', async () => {
    const { db, follow } = await setup();
    const a = dated('a');
    const address = `31922:${publisher}:a`;
    const base: CopyLink = { owner: 'fam', event: 'ev1', follow: follow.id, address, seenId: a.id, seenAt: NOW };
    expect(await setCopyLink(db, 'p1', base)).toBe(true);
    expect(await setCopyLink(db, 'p1', { ...base, follow: 'unknown' })).toBe(false);
    expect(await setCopyLink(db, 'p1', { ...base, seenId: 'short' })).toBe(false);
    const state = await readCommunities(db, 'p1');
    expect(copyLinkOf(state, 'fam', 'ev1')).toEqual(base);
    expect(copyLinkOf(state, 'fam', 'ev9')).toBeUndefined();
    expect(copyOfCommunityEvent(state, follow.id, address)?.event).toBe('ev1');
    const newer = dated('a', 6);
    expect(await markSeen(db, 'p1', 'fam', 'ev1', newer.id, NOW + 9)).toBe(true);
    expect(copyLinkOf(await readCommunities(db, 'p1'), 'fam', 'ev1')).toMatchObject({ seenId: newer.id, seenAt: NOW + 9 });
    expect(await markSeen(db, 'p1', 'fam', 'nope', newer.id, NOW)).toBe(false);
    await setCopyLink(db, 'p1', { ...base, seenAt: NOW + 20 });
    expect((await readCommunities(db, 'p1')).copies).toHaveLength(1);
  });

  it('"Keep mine" on a gone event hides the notice but keeps the link; a new version listed later shows "changed" again', async () => {
    const { db, follow } = await setup();
    const a1 = dated('a'), a2 = dated('a', 6, owner, '2026-12-03');
    const f = { publisher, identifier: 'club' };
    const base: CopyLink = { owner: 'fam', event: 'ev1', follow: follow.id, address: `31922:${publisher}:a`, seenId: a1.id, seenAt: NOW };
    await setCopyLink(db, 'p1', base);
    await setCopyLink(db, 'p1', { ...base, event: 'ev2' });
    const gone = projectCommunity(f, [calendar('club', ['b'], 20), a1]);
    expect(changeFor(base, gone)).toBe('gone');
    expect(await markGone(db, 'p1', 'fam', 'ev1')).toBe(true);
    expect(await markGone(db, 'p1', 'fam', 'nope')).toBe(false);
    const state = await readCommunities(db, 'p1');
    expect(state.copies.map((c) => c.event)).toEqual(['ev1', 'ev2']); // nothing is forgotten
    const seen = copyLinkOf(state, 'fam', 'ev1')!;
    expect(seen.gone).toBe(true);
    expect(copyLinkOf(state, 'fam', 'ev2')!.gone).toBeUndefined();
    expect(changeFor(seen, gone)).toBe('unchanged'); // the notice stays hidden
    expect(changeFor(seen, projectCommunity(f, [calendar('club', ['a'], 21), a1]))).toBe('unchanged'); // listed again, same version
    expect(changeFor(seen, projectCommunity(f, [calendar('club', ['a'], 21), a2]))).toBe('changed'); // listed again, new version
    expect(await markSeen(db, 'p1', 'fam', 'ev1', a2.id, NOW + 1)).toBe(true);
    expect(copyLinkOf(await readCommunities(db, 'p1'), 'fam', 'ev1')).toEqual({ ...base, seenId: a2.id, seenAt: NOW + 1 });
  });

  it('a lagging relay with an older list or event changes nothing: no rollback, no false notice', async () => {
    const { db, follow } = await setup();
    const a1 = dated('a', 5), a2 = dated('a', 8, owner, '2026-12-03'), b = dated('b', 7);
    await recordRead(db, 'p1', follow.id, clean([calendar('club', ['a'], 10, 'Club v1'), a1]), NOW);
    await recordRead(db, 'p1', follow.id, clean([calendar('club', ['a', 'b'], 20, 'Club v2'), a2, b]), NOW + 1);
    const copyA: CopyLink = { owner: 'fam', event: 'a', follow: follow.id, address: `31922:${publisher}:a`, seenId: a2.id, seenAt: NOW };
    const copyB: CopyLink = { ...copyA, event: 'b', address: `31922:${publisher}:b`, seenId: b.id };
    // The relay that answers eose has not seen the latest: the old list (without b) and the old a.
    const view = await recordRead(db, 'p1', follow.id, clean([calendar('club', ['a'], 10, 'Club v1'), a1]), NOW + 2);
    expect(view?.calendar?.title).toBe('Club v2');
    expect(view?.events.map((e) => [e.title, e.id]).sort()).toEqual([['a', a2.id], ['b', b.id]]);
    const cached = await cachedView(db, 'p1', follow);
    expect(changeFor(copyA, cached)).toBe('unchanged');
    expect(changeFor(copyB, cached)).toBe('unchanged');
    // A copy that remembers when its version was signed never takes an older version as a change, even if the cache is empty and a lagging relay is the first to answer.
    const fresh = { ...copyA, seenCreatedAt: 8 };
    expect(changeFor(fresh, projectCommunity({ publisher, identifier: 'club' }, [calendar('club', ['a'], 10), a1]))).toBe('unchanged');
    expect(changeFor({ ...fresh, seenCreatedAt: 4 }, projectCommunity({ publisher, identifier: 'club' }, [calendar('club', ['a'], 10), a1]))).toBe('changed');
    // Only a newer valid list that no longer names an event makes it gone.
    const after = await recordRead(db, 'p1', follow.id, clean([calendar('club', ['a'], 30, 'Club v3')]), NOW + 3);
    expect(changeFor(copyB, after)).toBe('gone');
    expect(changeFor(copyA, after)).toBe('unchanged');
  });

  it('drops duplicates and superseded events before the cap, keeps a large list, and does not call a good read failed', async () => {
    const names = Array.from({ length: 200 }, (_, i) => `e${i}`);
    const events = names.flatMap((n, i) => [dated(n, 100 + i), dated(n, 50 + i), dated(n, 100 + i)]); // two versions, one repeated
    const kept = trimCache({ publisher, identifier: 'club' }, [...events, ...events, calendar('club', names)]) as { id: string; created_at: number }[];
    expect(kept).toHaveLength(201); // the list and the newest version of each of the 200 members
    expect(new Set(kept.map((e) => e.id)).size).toBe(201);
    expect(kept.slice(1).every((e, i) => e.created_at === 299 - i)).toBe(true);

    // A list that alone is larger than the byte cap is still kept, and the read that brought it is a success.
    const big = finalizeEvent({ kind: 31924, created_at: 10, content: 'x'.repeat(300 * 1024), tags: [['d', 'club'], ['title', 'Big'], ['a', `31922:${publisher}:a`]] }, owner);
    expect(trimCache({ publisher, identifier: 'club' }, [dated('a'), big]).map((e) => (e as { id: string }).id)).toEqual([big.id]);
    const { db, follow } = await setup();
    const view = await recordRead(db, 'p1', follow.id, clean([big, dated('a')]), NOW);
    expect(view?.calendar?.title).toBe('Big');
    expect((await readCommunities(db, 'p1')).follows[0]).toMatchObject({ title: 'Big', readAt: NOW, failed: false });
  });

  it('judges a copy against the cache alone: unchanged, changed, gone or unknown', () => {
    const f = { publisher, identifier: 'club' };
    const a1 = dated('a', 5), a2 = dated('a', 6, owner, '2026-12-03');
    const address = `31922:${publisher}:a`;
    const copy = { address, seenId: a1.id };
    const withBoth = calendar('club', ['a', 'b']);
    expect(changeFor(copy, projectCommunity(f, [withBoth, a1]))).toBe('unchanged');
    expect(changeFor(copy, projectCommunity(f, [withBoth, a2]))).toBe('changed');
    expect(changeFor(copy, projectCommunity(f, [calendar('club', ['b']), a1]))).toBe('gone');
    expect(changeFor(copy, projectCommunity(f, [withBoth]))).toBe('unknown'); // still listed, its event is not in the cache
    expect(changeFor(copy, projectCommunity(f, [withBoth, finalizeEvent({ kind: 31922, created_at: 9, content: '', tags: [['d', 'a'], ['title', 'a'], ['start', '2026-02-30']] }, owner)]))).toBe('unknown');
    expect(changeFor(copy, undefined)).toBe('unknown');
    expect(changeFor(copy, projectCommunity(f, []))).toBe('unknown');
  });
});

describe('sharing a follow with children: what the device keeps (spec 09 §13, C.1 to C.4)', () => {
  const SAM = 'b1'.repeat(32);
  const hex = (n: number) => n.toString(16).padStart(64, '0');
  const linkTo = (follow: string, i: number, over: Partial<CopyLink> = {}): CopyLink => ({ owner: 'fam', event: hex(i).slice(32), follow, address: `31922:${publisher}:e${i}`, seenId: hex(i), seenAt: i, ...over });

  it('keeps the rule in the follow beside the existing fields, and reads a follow with no rule exactly as before', async () => {
    const { db, follow } = await setup();
    expect(follow.share).toBeUndefined();
    expect(await setShare(db, 'p1', follow.id, { children: [SAM], mode: 'check', skips: [] })).toBe(true);
    const saved = (await readCommunities(db, 'p1')).follows[0]!;
    expect(saved).toMatchObject({ id: follow.id, title: 'club', on: true, share: { children: [SAM], mode: 'check', skips: [] } });
    expect(await db.setting(communitiesKey('p1'))).toContain('"share"');
    // Unreadable rules are dropped without touching the follow.
    const raw = JSON.parse((await db.setting(communitiesKey('p1')))!);
    raw.follows[0].share = { children: ['not-a-key'], mode: 'auto', skips: [] };
    await db.putSetting(communitiesKey('p1'), JSON.stringify(raw));
    expect((await readCommunities(db, 'p1')).follows[0]).toMatchObject({ id: follow.id, on: true });
    expect((await readCommunities(db, 'p1')).follows[0]!.share).toBeUndefined();
  });

  it('a shared follow is read when Calendar opens even with its layer off; an unshared one with its layer off is not', () => {
    const rule = { children: [SAM], mode: 'check' as const, skips: [] };
    expect(dueForRead({ on: false, readAt: null, share: rule }, NOW)).toBe(true);
    expect(dueForRead({ on: false, readAt: NOW - READ_MAX_AGE_SECONDS + 1, share: rule }, NOW)).toBe(false);
    expect(dueForRead({ on: false, readAt: null }, NOW)).toBe(false);
  });

  it('keeps skipped events with their content hash, replaces one that is skipped again, and drops the oldest beyond 512', async () => {
    const { db, follow } = await setup();
    expect(await addSkip(db, 'p1', follow.id, { address: 'x', hash: hex(1) })).toBe(false);
    await setShare(db, 'p1', follow.id, { children: [SAM], mode: 'check', skips: [] });
    for (let i = 0; i < SKIPS_MAX + 3; i++) await addSkip(db, 'p1', follow.id, { address: `a${i}`, hash: hex(i) });
    await addSkip(db, 'p1', follow.id, { address: 'a600', hash: hex(9) });
    const skips = (await readCommunities(db, 'p1')).follows[0]!.share!.skips;
    expect(skips).toHaveLength(SKIPS_MAX);
    expect(skips.some((s) => s.address === 'a0' || s.address === 'a2')).toBe(false);
    expect(skips.at(-1)).toEqual({ address: 'a600', hash: hex(9) });
    expect(skips.filter((s) => s.address === 'a600')).toHaveLength(1);
    expect(await addSkip(db, 'p1', follow.id, { address: 'b', hash: 'short' })).toBe(false);
  });

  it('copy links carry what sharing needs, and the old fields still round-trip', async () => {
    const { db, follow } = await setup();
    const full = linkTo(follow.id, 1, { auto: true, copiedHash: hex(5), sourceHash: hex(6), endsAt: NOW + 5 });
    await setCopyLink(db, 'p1', full, NOW);
    await setCopyLink(db, 'p1', linkTo(follow.id, 2), NOW);
    const state = await readCommunities(db, 'p1');
    expect(state.copies.find((c) => c.event === full.event)).toEqual(full);
    expect(state.copies.find((c) => c.event !== full.event)).toEqual(linkTo(follow.id, 2));
    expect(autoCopies(state, follow.id)).toBe(1);
    expect(AUTO_COPIES_MAX).toBe(256);
  });

  it('beyond the limit only a link whose source has ended is evicted (the oldest such); when none has ended the link is not kept', async () => {
    const { db, follow } = await setup();
    const copies = Array.from({ length: COPIES_MAX }, (_, i) => linkTo(follow.id, i + 1, { seenAt: 100 + i, endsAt: NOW + 1000 }));
    await db.putSetting(communitiesKey('p1'), JSON.stringify({ v: 1, follows: [follow], copies }));
    const state = await readCommunities(db, 'p1');
    expect(state.copies).toHaveLength(COPIES_MAX);
    expect(hasRoomForLink(state, NOW)).toBe(false);
    expect(await setCopyLink(db, 'p1', linkTo(follow.id, 5000), NOW)).toBe(false);
    expect((await readCommunities(db, 'p1')).copies).toHaveLength(COPIES_MAX);
    // Replacing a link already held always fits.
    expect(hasRoomForLink(state, NOW, { owner: 'fam', event: copies[3]!.event })).toBe(true);
    // Two sources have ended, a link with no known end never counts as ended: the older ended one goes.
    const aged = copies.map((c, i) => (i === 10 ? { ...c, endsAt: NOW - 10, seenAt: 5000 } : i === 20 ? { ...c, endsAt: NOW - 10, seenAt: 3 } : i === 0 ? (({ endsAt: _e, ...rest }) => rest)(c) : c));
    await db.putSetting(communitiesKey('p1'), JSON.stringify({ v: 1, follows: [follow], copies: aged }));
    expect(evictable({ endsAt: NOW - 10 }, NOW)).toBe(true);
    expect(evictable({}, NOW)).toBe(false);
    expect(evictable({ endsAt: NOW + 10 }, NOW)).toBe(false);
    expect(await setCopyLink(db, 'p1', linkTo(follow.id, 5000), NOW)).toBe(true);
    const after = await readCommunities(db, 'p1');
    expect(after.copies).toHaveLength(COPIES_MAX);
    expect(after.copies.some((c) => c.event === aged[20]!.event)).toBe(false);
    expect(after.copies.some((c) => c.event === aged[10]!.event)).toBe(true);
    expect(after.copies.some((c) => c.event === aged[0]!.event)).toBe(true);
  });

  it('a newer version of an event is a change; the same or an older one is not', () => {
    const a = dated('a', 5), newer = dated('a', 6), older = dated('a', 4);
    const seen = { seenId: a.id, seenCreatedAt: 5 };
    const asEvent = (e: ReturnType<typeof dated>) => ({ id: e.id, createdAt: e.created_at });
    expect(versionChanged(seen, asEvent(a))).toBe(false);
    expect(versionChanged(seen, asEvent(newer))).toBe(true);
    expect(versionChanged(seen, asEvent(older))).toBe(false);
  });
});
