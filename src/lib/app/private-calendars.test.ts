import { finalizeEvent } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { toHex } from '../core/bytes';
import type { PcalLink } from '../core/calendar/pcal-link';
import { planPcalPublish } from '../core/calendar/pcal-publish';
import { pcalDKey, pcalEntryD, pcalMetaD, pcalPub, signPcalEntry, signPcalMeta, type PcalEntry, type PcalMeta } from '../core/calendar/pcal-wire';
import {
  addFollow, changeFor, FOLLOWS_MAX, markSeen, privateFollowId, readCommunities, setCopyLink, stopFollowing, type CommunityState, type PrivateFollow,
} from './communities';
import { communitiesKey } from './device-db';
import { memoryDeviceDb } from './device-db-memory';
import {
  addPrivateFollow, cachedPrivateView, chooseLive, forgetPrivateKeys, parseHeldKeys, projectPrivate, recordPrivateRead, trimPrivateCache, type PcalKeyPort,
} from './private-calendars';

const SK = new Uint8Array(32).fill(31);
const PUB = pcalPub(SK);
const K1 = new Uint8Array(32).fill(41), K2 = new Uint8Array(32).fill(42);
const dKey = pcalDKey(SK);
const rng = { bytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };
const dA = pcalEntryD(dKey, 'aa'.repeat(16)), dB = pcalEntryD(dKey, 'bb'.repeat(16));
const META_D = pcalMetaD(dKey);
const NOW = 1_800_000_000;
const entry = (summary: string, rev = 1): PcalEntry => ({ v: 1, summary, start: { date: '2026-12-12', time: '10:00', tz: 'Europe/London' }, end: { date: '2026-12-12', time: '11:00', tz: 'Europe/London' }, status: 'confirmed', rev });
const sealEntry = (d: string, e: PcalEntry, n = 1, key = K1, createdAt = 100) => signPcalEntry(e, { sk: SK, d, n, readKey: key, createdAt, rng });
const sealMeta = (m: Partial<PcalMeta>, n = 1, key = K1, createdAt = 200) => signPcalMeta({ v: 1, title: 'Swimming', rev: 1, live: [dA, dB], ...m } as PcalMeta, { sk: SK, d: META_D, n, readKey: key, createdAt, rng });
const link = (n = 1, key = K1, relays = ['wss://r.example']): PcalLink => ({ pub: PUB, key: toHex(key), n, relays });
const clean = (events: unknown[]) => ({ events, relays: [{ url: 'wss://r.example', outcome: 'eose' }] });

function keyPort(): PcalKeyPort & { store: Map<string, string>; writable: boolean } {
  const store = new Map<string, string>();
  const port = {
    store, writable: true,
    async read(id: string) { return store.get(id) ?? null; },
    async write(id: string, value: string | null) { if (!port.writable) return false; if (value === null) store.delete(id); else store.set(id, value); return true; },
  };
  return port;
}
const keysOf = async (port: PcalKeyPort, id: string) => parseHeldKeys(await port.read(id));

async function followed() {
  const db = memoryDeviceDb(), port = keyPort();
  const result = await addPrivateFollow(db, 'p1', link(), NOW, port);
  if (!result.ok) throw new Error('follow');
  return { db, port, follow: result.follow };
}

describe('private follows: storage (spec 09 B.8)', () => {
  it('follows by code: the key is sealed apart, the follow keeps pub, relays, title and n only', async () => {
    const { db, port, follow } = await followed();
    expect(follow).toEqual({ type: 'private', id: privateFollowId(PUB), pub: PUB, n: 1, relays: ['wss://r.example'], title: '', on: true, followedAt: NOW, readAt: null, failed: false });
    const raw = await db.setting(communitiesKey('p1'));
    expect(raw).not.toContain(toHex(K1));
    expect([...(await keysOf(port, follow.id)).entries()].map(([n, k]) => [n, toHex(k)])).toEqual([[1, toHex(K1)]]);
  });
  it('old saved follows parse as public; one list holds both, and the 20 limit is shared', async () => {
    const db = memoryDeviceDb(), port = keyPort();
    await db.putSetting(communitiesKey('p1'), JSON.stringify({ v: 1, copies: [], follows: [{ publisher: 'ab'.repeat(32), identifier: 'club', relays: ['wss://r.example'], title: 'Club', on: true, followedAt: 1, readAt: null, failed: false }] }));
    expect((await readCommunities(db, 'p1')).follows[0]).toMatchObject({ type: 'public', identifier: 'club' });
    for (let i = 1; i < FOLLOWS_MAX; i++) expect((await addFollow(db, 'p1', { publisher: 'ab'.repeat(32), identifier: `c${i}`, relays: ['wss://r.example'] }, NOW)).ok).toBe(true);
    expect(await addPrivateFollow(db, 'p1', link(), NOW, port)).toEqual({ ok: false, reason: 'limit' });
    expect(port.store.size).toBe(0);
  });
  it('an unknown follow type is dropped, not misread', async () => {
    const db = memoryDeviceDb();
    await db.putSetting(communitiesKey('p1'), JSON.stringify({ v: 1, copies: [], follows: [{ type: 'other', pub: PUB, n: 1, relays: ['wss://r.example'], title: '', on: true, followedAt: 1, readAt: null }] }));
    expect((await readCommunities(db, 'p1')).follows).toEqual([]);
  });
  it('a key that cannot be sealed follows nothing', async () => {
    const db = memoryDeviceDb(), port = keyPort();
    port.writable = false;
    expect(await addPrivateFollow(db, 'p1', link(), NOW, port)).toEqual({ ok: false, reason: 'keys' });
    expect((await readCommunities(db, 'p1')).follows).toEqual([]);
  });
  it('a higher-n code updates the follow and adds its key; a lower n is ignored; copies and cache are kept', async () => {
    const { db, port, follow } = await followed();
    await recordPrivateRead(db, 'p1', follow.id, clean([sealMeta({}), sealEntry(dA, entry('Swim'))]), new Map([[1, K1]]), NOW);
    await setCopyLink(db, 'p1', { owner: 'o'.repeat(64), event: 'e'.repeat(32), follow: follow.id, address: `30871:${PUB}:${dA}`, seenId: 'f'.repeat(64), seenAt: NOW });
    const up = await addPrivateFollow(db, 'p1', link(2, K2, ['wss://s.example']), NOW, port);
    expect(up).toMatchObject({ ok: true, added: false, updated: true, follow: { n: 2, relays: ['wss://s.example'] } });
    expect([...(await keysOf(port, follow.id)).keys()].sort()).toEqual([1, 2]);
    const state = await readCommunities(db, 'p1');
    expect(state.copies).toHaveLength(1);
    expect((await cachedPrivateView(db, 'p1', state.follows[0] as PrivateFollow, await keysOf(port, follow.id))).events.map((e) => e.title)).toEqual(['Swim']);
    const down = await addPrivateFollow(db, 'p1', link(1, K1), NOW, port);
    expect(down).toMatchObject({ ok: true, updated: false, follow: { n: 2 } });
  });
  it('re-following the same code after its key was lost stores the key again', async () => {
    const { db, port, follow } = await followed();
    port.store.clear();
    expect(await addPrivateFollow(db, 'p1', link(), NOW, port)).toMatchObject({ ok: true, added: false, updated: true });
    expect((await keysOf(port, follow.id)).has(1)).toBe(true);
  });
  it('unfollow deletes the key first, and refuses while the key cannot be deleted', async () => {
    const { db, port, follow } = await followed();
    port.writable = false;
    await expect(forgetPrivateKeys(port, follow.id)).rejects.toThrow();
    expect(port.store.has(follow.id)).toBe(true);
    port.writable = true;
    await forgetPrivateKeys(port, follow.id);
    await stopFollowing(db, 'p1', follow.id);
    expect(port.store.has(follow.id)).toBe(false);
    expect((await readCommunities(db, 'p1')).follows).toEqual([]);
  });
});

describe('private follows: what a read shows (spec 09 B.8)', () => {
  const keys = new Map([[1, K1]]);
  const follow = { pub: PUB, n: 1 };

  it('shows the live entries, titled from the meta; a withdrawn entry is gone by the manifest', () => {
    const view = projectPrivate(follow, [sealMeta({ live: [dA] }), sealEntry(dA, entry('Swim')), sealEntry(dB, entry('Withdrawn'))], keys);
    expect(view.calendar?.title).toBe('Swimming');
    expect(view.events.map((e) => e.title)).toEqual(['Swim']);
    expect(view.events[0]!.address).toEqual({ kind: 30871, publisher: PUB, identifier: dA });
  });
  it('a wrong signature is hidden and counted; so is an entry under a key not held', () => {
    const good = sealEntry(dA, entry('Swim'));
    const forged = { ...sealEntry(dB, entry('Forged'), 1, K1, 300), sig: good.sig };
    const view = projectPrivate(follow, [sealMeta({}), good, forged], keys);
    expect(view.events.map((e) => e.title)).toEqual(['Swim']);
    expect(view.private?.unreadable).toBe(1);
    const other = finalizeEvent({ kind: 30871, created_at: 1, tags: [['d', dB], ['n', '1']], content: sealEntry(dB, entry('x'), 1, K2).content }, SK);
    expect(projectPrivate(follow, [sealMeta({}), good, other], keys).private?.unreadable).toBe(1);
  });
  it('an all-day entry that ends on the last supported date does not hide the rest of the calendar', () => {
    const last: PcalEntry = { v: 1, summary: 'For ever', start: { date: '2026-12-12' }, end: { date: '9999-12-31' }, status: 'confirmed', rev: 1 };
    const view = projectPrivate(follow, [sealMeta({}), sealEntry(dA, entry('Swim')), sealEntry(dB, last)], keys);
    expect(view.events.map((e) => e.title)).toEqual(['Swim', 'For ever']);
    expect(view.events[1]).toMatchObject({ allDay: true, startDate: '2026-12-12', endDate: '9999-12-31' });
  });
  it('a meta from another key is not the calendar', () => {
    const stranger = new Uint8Array(32).fill(9);
    const theirs = signPcalMeta({ v: 1, title: 'Fake', rev: 1, live: [dA] }, { sk: stranger, d: META_D, n: 1, readKey: K1, createdAt: 999, rng });
    expect(projectPrivate(follow, [theirs], keys).calendar).toBeUndefined();
  });
  it('a new link: holders of the new code see no change marks; holders of the old one see "code has changed" and keep what they saw', async () => {
    const old = [sealMeta({}), sealEntry(dA, entry('Swim', 1)), sealEntry(dB, entry('Gala', 1))];
    const relinked = [sealMeta({ rev: 2 }, 2, K2, 300), sealEntry(dA, entry('Swim', 2), 2, K2, 301), sealEntry(dB, entry('Gala', 2), 2, K2, 301)];
    const before = projectPrivate(follow, old, keys);
    const copy = { address: `30871:${PUB}:${dA}`, seenId: before.events[0]!.id, seenCreatedAt: before.events[0]!.createdAt };
    const both = new Map([[1, K1], [2, K2]]);
    const after = projectPrivate({ pub: PUB, n: 2 }, [...relinked, ...old], both);
    expect(changeFor(copy, after)).toBe('unchanged');
    expect(after.private?.newCode).toBe(false);
    // An old holder: the relay now serves only n=2; its cache still has n=1.
    const merged = trimPrivateCache(follow, [...relinked, ...old], keys);
    const stale = projectPrivate(follow, [...relinked, ...merged], keys);
    expect(stale.private?.newCode).toBe(true);
    expect(stale.events.map((e) => e.title)).toEqual(['Swim', 'Gala']);
    expect(chooseLive(follow, [relinked[0]], keys)).toBeNull();
    // An edit is a change; an older version served by a lagging relay is not.
    const edited = projectPrivate(follow, [sealMeta({}), sealEntry(dA, entry('Swim moved', 2), 1, K1, 150)], keys);
    expect(changeFor(copy, edited)).toBe('changed');
    const lagging = projectPrivate(follow, [sealMeta({}), sealEntry(dA, entry('Swim older', 0), 1, K1, 50)], keys);
    expect(changeFor({ ...copy, seenCreatedAt: 100 }, lagging)).toBe('unchanged');
    expect(changeFor(copy, projectPrivate(follow, [sealMeta({ live: [dB] }), sealEntry(dB, entry('Gala'))], keys))).toBe('gone');
  });
  it('stopped is sticky: a later meta that is not stopped does not bring the calendar back', async () => {
    const { db, port, follow: f } = await followed();
    const held = await keysOf(port, f.id);
    await recordPrivateRead(db, 'p1', f.id, clean([sealMeta({}), sealEntry(dA, entry('Swim'))]), held, NOW);
    const stopped = await recordPrivateRead(db, 'p1', f.id, clean([sealMeta({ live: [], stopped: true }, 1, K1, 300)]), held, NOW + 1);
    expect(stopped?.private?.stopped).toBe(true);
    expect(stopped?.events).toEqual([]);
    const thief = await recordPrivateRead(db, 'p1', f.id, clean([sealMeta({ live: [dA] }, 1, K1, 400), sealEntry(dA, entry('Swim'))]), held, NOW + 2);
    expect(thief?.private?.stopped).toBe(true);
    expect(thief?.events).toEqual([]);
    expect(((await readCommunities(db, 'p1')).follows[0] as PrivateFollow).stopped).toBe(true);
    expect(chooseLive({ pub: PUB, n: 1, stopped: true }, [sealMeta({}, 1, K1, 500)], held)).toBeNull();
  });
  it('stopped is "ever seen": a stopped meta with a newer one that is not stopped, in either order and across reads, stops the follow', async () => {
    const stop = sealMeta({ live: [], stopped: true }, 1, K1, 300), newer = sealMeta({ live: [dA] }, 1, K1, 400), swim = sealEntry(dA, entry('Swim'));
    expect(projectPrivate(follow, [newer, stop, swim], keys).private?.stopped).toBe(true);
    expect(projectPrivate(follow, [stop, newer, swim], keys).events).toEqual([]);
    expect(chooseLive(follow, [newer, stop], keys)).toBeNull();
    // The newer one is cached first; the stopped one arrives later from another relay.
    const { db, port, follow: f } = await followed();
    const held = await keysOf(port, f.id);
    await recordPrivateRead(db, 'p1', f.id, clean([newer, swim]), held, NOW);
    const later = await recordPrivateRead(db, 'p1', f.id, clean([stop]), held, NOW + 1);
    expect(later?.private?.stopped).toBe(true);
    expect(later?.events).toEqual([]);
    expect(((await readCommunities(db, 'p1')).follows[0] as PrivateFollow).stopped).toBe(true);
  });
  it('a stopped meta under a newer n opens with any held key, so it still reads as stopped; one no held key opens reads as "code has changed"', async () => {
    // The publisher's own Stop after a thief's higher n (M4): tagged n = 9, sealed with the n = 1 read key this reader holds.
    const stop = planPcalPublish({ sk: toHex(SK), n: 9, readKey: toHex(K1), title: 'Swimming', sources: [], record: undefined, relays: ['wss://r.example'], today: '2026-12-10', now: NOW, rng, mode: 'stop' })
      .outgoing.find((o) => o.kind === 30872)!.event;
    expect(stop.tags).toContainEqual(['n', '9']);
    const swim = sealEntry(dA, entry('Swim'));
    const seen = projectPrivate(follow, [sealMeta({ live: [dA] }), swim, stop], keys);
    expect(seen.private).toMatchObject({ stopped: true, newCode: true });
    expect(seen.events).toEqual([]);
    expect(chooseLive(follow, [sealMeta({ live: [dA] }), stop], keys)).toBeNull();
    const { db, port, follow: f } = await followed();
    const held = await keysOf(port, f.id);
    await recordPrivateRead(db, 'p1', f.id, clean([sealMeta({ live: [dA] }), swim]), held, NOW);
    const later = await recordPrivateRead(db, 'p1', f.id, clean([stop]), held, NOW + 1);
    expect(later?.private?.stopped).toBe(true);
    expect(((await readCommunities(db, 'p1')).follows[0] as PrivateFollow).stopped).toBe(true);
    // Sealed with a key this reader never held: not stopped, and the newer n says the code has changed.
    const foreign = sealMeta({ live: [], stopped: true }, 9, K2, 300);
    const changed = projectPrivate(follow, [sealMeta({ live: [dA] }), swim, foreign], keys);
    expect(changed.private).toMatchObject({ stopped: false, newCode: true });
    expect(changed.events.map((e) => e.title)).toEqual(['Swim']);
  });
  it('the read records title and time, keeps signed ciphertext only, and opens it again on load', async () => {
    const { db, port, follow: f } = await followed();
    const held = await keysOf(port, f.id);
    await recordPrivateRead(db, 'p1', f.id, clean([sealMeta({}), sealEntry(dA, entry('Swim')), { junk: true }]), held, NOW);
    const state = await readCommunities(db, 'p1');
    expect(state.follows[0]).toMatchObject({ title: 'Swimming', readAt: NOW, failed: false });
    const cacheText = (await db.setting('community-cache:p1'))!;
    expect(cacheText).not.toContain('Swim');
    expect(cacheText).not.toContain('junk');
    expect((await cachedPrivateView(db, 'p1', state.follows[0] as PrivateFollow, held)).events.map((e) => e.title)).toEqual(['Swim']);
    // Without the key nothing opens.
    expect((await cachedPrivateView(db, 'p1', state.follows[0] as PrivateFollow, new Map())).events).toEqual([]);
  });
  it('the cache keeps at most 2 MiB of entry plaintext', () => {
    const live = Array.from({ length: 200 }, (_, i) => pcalEntryD(dKey, i.toString(16).padStart(32, '0')));
    const big = (i: number) => sealEntry(live[i]!, { ...entry(`E${i}`), description: 'x'.repeat(10_000) }, 1, K1, 100 + i);
    const raw = [sealMeta({ live }), ...live.map((_, i) => big(i))];
    const kept = trimPrivateCache(follow, raw, keys);
    expect(kept.length - 1).toBeLessThan(210);
    expect(kept.length - 1).toBeGreaterThan(190);
    expect((kept.length - 1) * 10_000).toBeLessThanOrEqual(2 * 1024 * 1024);
  });
  it('change marks for a private copy go by the plaintext hash, and markSeen takes it', async () => {
    const { db, follow: f } = await followed();
    const view = projectPrivate(follow, [sealMeta({}), sealEntry(dA, entry('Swim'))], keys);
    const seenId = view.events[0]!.id;
    await setCopyLink(db, 'p1', { owner: 'o'.repeat(64), event: 'e'.repeat(32), follow: f.id, address: `30871:${PUB}:${dA}`, seenId: 'f'.repeat(64), seenAt: NOW });
    expect(await markSeen(db, 'p1', 'o'.repeat(64), 'e'.repeat(32), seenId, NOW, view.events[0]!.createdAt)).toBe(true);
    const state: CommunityState = await readCommunities(db, 'p1');
    expect(changeFor(state.copies[0]!, view)).toBe('unchanged');
  });
});
