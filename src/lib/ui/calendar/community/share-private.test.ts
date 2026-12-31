import { describe, expect, it, vi } from 'vitest';
import { harness, MINE } from '../../../../../test/fixtures/share-harness';
import { privateFollowId, readCommunities, setShare, type PrivateFollow } from '../../../app/communities';
import { memoryDeviceDb } from '../../../app/device-db-memory';
import { addPrivateFollow, cachedPrivateView, parseHeldKeys, privateCommunityEvent, readHeldKeys, recordPrivateRead, type PcalKeyPort } from '../../../app/private-calendars';
import { itemKey } from '../../../core';
import { toHex } from '../../../core/bytes';
import type { PcalLink } from '../../../core/calendar/pcal-link';
import { pcalDKey, pcalEntryD, pcalMetaD, pcalPub, signPcalEntry, signPcalMeta, type PcalEntry, type PcalMeta } from '../../../core/calendar/pcal-wire';
import type { CalendarEvent } from '../../../core/calendar';
import { CommunityHost } from './host.svelte';
import type { CommunityRead, PrivateSource } from './read-community';
import { keepMine } from './share-run';
import { copyEndMs, copyItemId, copyOverrideId, familyCopies, followAddress, lastEndMs, sourceAddress, sourceContentHash, sourceEndMs, sourceKey } from './share';

// Part C for private follows (spec C.2 to C.4 with B.8): the merge hazards X-1 to X-9 of the 9 December review, and B1-M1's remainder.

const SK = new Uint8Array(32).fill(31);
const PUB = pcalPub(SK);
const K1 = new Uint8Array(32).fill(41), K2 = new Uint8Array(32).fill(42);
const dKey = pcalDKey(SK);
const rng = { bytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };
const dA = pcalEntryD(dKey, 'aa'.repeat(16)), dB = pcalEntryD(dKey, 'bb'.repeat(16));
const META_D = pcalMetaD(dKey);
const NOW = 1_800_000_000; // 2027-01-15
const FID = privateFollowId(PUB);
const at = (date: string, time: string) => ({ date, time, tz: 'Europe/London' });
const entry = (summary: string, over: Partial<PcalEntry> = {}): PcalEntry => ({ v: 1, summary, start: at('2027-02-01', '10:00'), end: at('2027-02-01', '11:00'), status: 'confirmed', rev: 1, ...over });
const series = (over: Partial<PcalEntry> = {}): PcalEntry => entry('Swim', { rrule: 'FREQ=WEEKLY;INTERVAL=1', overrides: [{ recurrenceId: '2027-02-08', summary: 'Swim gala' }], ...over });
let clock = 100;
const sealEntry = (d: string, e: PcalEntry, n = 1, key = K1) => signPcalEntry(e, { sk: SK, d, n, readKey: key, createdAt: ++clock, rng });
const sealMeta = (m: Partial<PcalMeta>, n = 1, key = K1) => signPcalMeta({ v: 1, title: 'Swimming', rev: 1, live: [dA, dB], ...m } as PcalMeta, { sk: SK, d: META_D, n, readKey: key, createdAt: ++clock, rng });
const code = (n = 1, key = K1): PcalLink => ({ pub: PUB, key: toHex(key), n, relays: ['wss://r.example'] });

function keyPort(): PcalKeyPort & { store: Map<string, string>; unreadable: boolean } {
  const store = new Map<string, string>();
  const port = {
    store, unreadable: false,
    async read(id: string) { if (port.unreadable) throw new Error('no session'); return store.get(id) ?? null; },
    async write(id: string, value: string | null) { if (value === null) store.delete(id); else store.set(id, value); return true; },
  };
  return port;
}

/** A guardian's host over the real folded family calendar (share-harness), following one private calendar whose relay holds `relay.events`. */
async function privateShared(mode: 'check' | 'auto', events: unknown[], options: { on?: boolean; outcome?: string } = {}) {
  const h = harness();
  const db = memoryDeviceDb(), keys = keyPort();
  const relay: { events: unknown[]; outcome: CommunityRead['relays'][number]['outcome'] } = { events, outcome: (options.outcome ?? 'eose') as CommunityRead['relays'][number]['outcome'] };
  const readPrivate = vi.fn(async (_: PrivateSource, __: AbortSignal): Promise<CommunityRead> => ({ events: relay.events, relays: [{ url: 'wss://r.example', outcome: relay.outcome }] }));
  const host = new CommunityHost({ db, profileId: 'p', role: 'guardian', now: () => NOW, keys, readPrivate, read: vi.fn(), port: () => h.port, audience: () => MINE });
  const added = await addPrivateFollow(db, 'p', code(), NOW - 7200, keys);
  if (!added.ok) throw new Error('follow');
  await host.load();
  await host.setShare(FID, { children: [h.sam], mode, skips: [] });
  if (options.on === false) await host.setOn(FID, false);
  const live = (type: 'cal.event' | 'cal.override' = 'cal.event') => [...h.snap().model.items.values()].filter((i) => i.vaultOwner === h.mum && i.type === type && i.result.state && !i.result.state.tombstoned);
  const fields = (item: string, type: 'cal.event' | 'cal.override' = 'cal.event') => h.snap().model.items.get(itemKey(h.mum, item, type))!.result.state!.fields;
  return { h, db, keys, relay, readPrivate, host, live, fields };
}

describe('X-1: a private follow keeps its share rule', () => {
  it('setShare on a private follow survives the next read of the saved follows', async () => {
    const db = memoryDeviceDb();
    await addPrivateFollow(db, 'p', code(), NOW, keyPort());
    const rule = { children: ['cc'.repeat(32)], mode: 'check' as const, skips: [{ address: `30871:${PUB}:${dA}`, hash: 'ab'.repeat(32) }] };
    expect(await setShare(db, 'p', FID, rule)).toBe(true);
    expect((await readCommunities(db, 'p')).follows[0]).toMatchObject({ type: 'private', share: rule });
  });
});

describe('X-4: a private source is addressed as spec C.2 says', () => {
  it('the follow address is pcal:<pub> and the source address is the entry d', () => {
    expect(followAddress({ type: 'private', pub: PUB })).toBe(`pcal:${PUB}`);
    expect(followAddress({ type: 'public', publisher: 'ab'.repeat(32), identifier: 'club' })).toBe(`31924:${'ab'.repeat(32)}:club`);
    const event = privateCommunityEvent(PUB, dA, entry('Swim'), 5)!;
    expect(sourceAddress(event)).toBe(dA);
  });

  it('an automatic copy carries source = key(pcal:<pub>, d) under the deterministic id', async () => {
    const { host, live, fields, h } = await privateShared('auto', [sealMeta({ live: [dA] }), sealEntry(dA, entry('Swim'))]);
    await host.open();
    const key = sourceKey(`pcal:${PUB}`, dA);
    expect(live().map((i) => i.item)).toEqual([copyItemId(h.mum, key)]);
    expect(fields(live()[0]!.item)).toMatchObject({ source: key, summary: 'Swim', audience: MINE });
  });
});

describe('X-3 and X-6: a private follow shared with children is read, and copied after a complete read only', () => {
  it('reads with its layer off because it is shared, and copies once a relay reached the end', async () => {
    const { host, live, readPrivate, relay } = await privateShared('auto', [sealMeta({ live: [dA] }), sealEntry(dA, entry('Swim'))], { on: false, outcome: 'timeout' });
    await host.open();
    expect(readPrivate).toHaveBeenCalledTimes(1);
    expect(host.follows[0]).toMatchObject({ on: false, failed: true });
    expect(live()).toHaveLength(0);
    relay.outcome = 'eose';
    await host.refresh();
    expect(readPrivate).toHaveBeenCalledTimes(2);
    expect(host.follows[0]).toMatchObject({ failed: false, readAt: NOW });
    expect(live()).toHaveLength(1);
  });

  it('check-first: the private event waits, and Share puts it on the family calendar', async () => {
    const { host, live } = await privateShared('check', [sealMeta({ live: [dA] }), sealEntry(dA, entry('Swim'))]);
    await host.open();
    expect(live()).toHaveLength(0);
    const waiting = host.plans[FID]!.waiting;
    expect(waiting.map((w) => [w.kind, w.title])).toEqual([['new', 'Swim']]);
    expect(await host.shareItem(FID, waiting[0]!)).toBeNull();
    expect(live()).toHaveLength(1);
  });
});

describe('X-5: a private series is copied with its overrides and kept in step', () => {
  it('copies the series and its override; the read-back hash equals the source hash', async () => {
    const { host, live, fields, db } = await privateShared('auto', [sealMeta({ live: [dA] }), sealEntry(dA, series())]);
    await host.open();
    expect(live()).toHaveLength(1);
    const copy = live()[0]!.item;
    expect(fields(copy)).toMatchObject({ rrule: 'FREQ=WEEKLY;INTERVAL=1', start: at('2027-02-01', '10:00') });
    expect(live('cal.override').map((i) => fields(i.item, 'cal.override'))).toEqual([{ event_id: copy, recurrence_id: '2027-02-08', summary: 'Swim gala' }]);
    const link = (await readCommunities(db, 'p')).copies[0]!;
    expect(link).toMatchObject({ auto: true });
    expect(link.copiedHash).toBe(link.sourceHash);
    // An open-ended series has no known end: its link is never evicted.
    expect(link.endsAt).toBeUndefined();
  });

  it('a source with a change to a date it does not have is copied once and stays unedited: what the copy holds is compared, not what is drawn', async () => {
    const odd = series({ overrides: [{ recurrenceId: '2027-02-08', summary: 'Swim gala' }, { recurrenceId: '2027-02-09', status: 'cancelled' }] });
    const { host, live, db, h } = await privateShared('auto', [sealMeta({ live: [dA] }), sealEntry(dA, odd)]);
    await host.open();
    expect(live()).toHaveLength(1);
    const link = (await readCommunities(db, 'p')).copies[0]!;
    expect(link.copiedHash).toBe(link.sourceHash);
    const [copy] = familyCopies(h.snap(), h.mum, h.access);
    expect(copy!.detail.lapsed.map((o) => o.recurrenceId)).toEqual(['2027-02-09']);
    expect(copy!.hash).toBe(link.copiedHash);
  });

  it('a republish with only a new rev changes nothing; a changed override is brought in step, and a dropped one is removed', async () => {
    const { host, live, fields, relay, h } = await privateShared('auto', [sealMeta({ live: [dA] }), sealEntry(dA, series())]);
    await host.open();
    const saves = h.state.saves;
    relay.events = [sealMeta({ live: [dA], rev: 2 }), sealEntry(dA, series({ rev: 2 }))];
    await host.refresh();
    expect(h.state.saves).toBe(saves);
    relay.events = [sealMeta({ live: [dA], rev: 3 }), sealEntry(dA, series({ rev: 3, overrides: [{ recurrenceId: '2027-02-08', summary: 'Swim gala, bring a towel' }, { recurrenceId: '2027-02-15', status: 'cancelled' }] }))];
    await host.refresh();
    expect(live('cal.override').map((i) => fields(i.item, 'cal.override')).sort((a, b) => String(a.recurrence_id).localeCompare(String(b.recurrence_id)))).toEqual([
      { event_id: live()[0]!.item, recurrence_id: '2027-02-08', summary: 'Swim gala, bring a towel' },
      { event_id: live()[0]!.item, recurrence_id: '2027-02-15', status: 'cancelled' },
    ]);
    relay.events = [sealMeta({ live: [dA], rev: 4 }), sealEntry(dA, series({ rev: 4, overrides: [] }))];
    await host.refresh();
    expect(live('cal.override')).toEqual([]);
    expect(live()).toHaveLength(1);
  });

  it('an override the organiser takes away and puts back is made again under a new id, the same one on every device of the family', async () => {
    const cancelled = { recurrenceId: '2027-02-15', status: 'cancelled' as const };
    const run = async () => {
      const made = await privateShared('auto', [sealMeta({ live: [dA] }), sealEntry(dA, series({ overrides: [cancelled] }))]);
      const { host, live, relay, fields } = made;
      const step = async (rev: number, overrides: PcalEntry['overrides']) => {
        relay.events = [sealMeta({ live: [dA], rev }), sealEntry(dA, series({ rev, overrides }))];
        await host.refresh();
      };
      const held = () => live('cal.override').map((i) => [i.item, fields(i.item, 'cal.override').recurrence_id, fields(i.item, 'cal.override').status]);
      await host.open();
      return { ...made, step, held };
    };
    const one = await run(), two = await run();
    const copy = one.live()[0]!.item;
    const first = one.held()[0]![0] as string;
    // The first one keeps the id it always had.
    expect(first).toBe(copyOverrideId(copy, '2027-02-15'));
    const seen = new Set([first]);
    let rev = 1;
    for (let cycle = 0; cycle < 2; cycle++) {
      for (const device of [one, two]) await device.step(rev + 1, []);
      expect(one.held()).toEqual([]);
      for (const device of [one, two]) await device.step(rev + 2, [cancelled]);
      rev += 2;
      expect(one.held().map((o) => o.slice(1))).toEqual([['2027-02-15', 'cancelled']]);
      expect(two.held()).toEqual(one.held());
      const id = one.held()[0]![0] as string;
      expect(seen.has(id)).toBe(false);
      seen.add(id);
      const link = (await readCommunities(one.db, 'p')).copies[0]!;
      expect(link.copiedHash).toBe(link.sourceHash);
      const saves = one.h.state.saves;
      await one.host.refresh();
      expect(one.h.state.saves).toBe(saves);
    }
  });

  it('a change that did not reach the saved copy is not recorded as applied, so the next read tries again', async () => {
    const { host, live, relay, h, db } = await privateShared('auto', [sealMeta({ live: [dA] }), sealEntry(dA, series({ overrides: [] }))]);
    await host.open();
    const before = (await readCommunities(db, 'p')).copies[0]!.sourceHash;
    const save = h.port.save.bind(h.port);
    h.port.save = (requests, options) => save(requests.filter((r) => r.content.type !== 'cal.override'), options);
    relay.events = [sealMeta({ live: [dA], rev: 2 }), sealEntry(dA, series({ rev: 2 }))];
    await host.refresh();
    expect((await readCommunities(db, 'p')).copies[0]!.sourceHash).toBe(before);
    h.port.save = save;
    await host.refresh();
    expect(live('cal.override')).toHaveLength(1);
    expect((await readCommunities(db, 'p')).copies[0]!.sourceHash).not.toBe(before);
  });

  it('Keep mine takes the change off the waiting list and leaves the copy, until the organiser changes it again', async () => {
    const { host, live, fields, relay, h, db, keys } = await privateShared('check', [sealMeta({ live: [dA] }), sealEntry(dA, entry('Swim'))]);
    await host.open();
    await host.shareItem(FID, host.plans[FID]!.waiting[0]!);
    const copy = live()[0]!.item;
    h.add(h.mum, 'mumPhone', 'cal.event', copy, 'edit', { summary: 'Swim (bring goggles)' });
    const change = async (rev: number, summary: string) => {
      relay.events = [sealMeta({ live: [dA], rev }), sealEntry(dA, entry(summary, { rev }))];
      await host.refresh();
    };
    await change(2, 'Swim gala');
    expect(host.plans[FID]!.waiting.map((w) => w.kind)).toEqual(['review']);
    const before = (await readCommunities(db, 'p')).copies[0]!;
    // The event as the copy's page reads it: from the cache, with this profile's keys.
    const follow = (await readCommunities(db, 'p')).follows[0] as PrivateFollow;
    const current = (await cachedPrivateView(db, 'p', follow, await readHeldKeys(keys, FID), before.address))!.events[0]!;
    await keepMine(db, 'p', before, current, NOW);
    await host.load();
    await host.refresh();
    expect(host.plans[FID]!.waiting).toEqual([]);
    const after = (await readCommunities(db, 'p')).copies[0]!;
    expect(after).toMatchObject({ seenId: current.id, copiedHash: before.copiedHash, sourceHash: before.sourceHash });
    expect(fields(copy)).toMatchObject({ summary: 'Swim (bring goggles)' });
    await change(3, 'Swim gala, moved');
    expect(host.plans[FID]!.waiting.map((w) => w.kind)).toEqual(['review']);
  });

  it('an override change alone is a change: the hash covers the overrides', () => {
    const a = privateCommunityEvent(PUB, dA, series(), 5)!, b = privateCommunityEvent(PUB, dA, series({ overrides: [{ recurrenceId: '2027-02-08', summary: 'Other' }] }), 5)!;
    expect(sourceContentHash(a)).not.toBe(sourceContentHash(b));
    expect(sourceContentHash(a)).toBe(sourceContentHash(privateCommunityEvent(PUB, dA, series({ rev: 9 }), 6)!));
  });

  it('an ongoing series counts as future and is withdrawn when the organiser drops it; an ended series is not copied', async () => {
    const ended = series({ start: at('2026-01-05', '10:00'), end: at('2026-01-05', '11:00'), rrule: 'FREQ=WEEKLY;COUNT=3', overrides: [] });
    const started = series({ start: at('2026-12-07', '10:00'), end: at('2026-12-07', '11:00'), overrides: [] });
    const { host, live, relay } = await privateShared('auto', [sealMeta({ live: [dA, dB] }), sealEntry(dA, started), sealEntry(dB, ended)]);
    await host.open();
    expect(live()).toHaveLength(1);
    relay.events = [sealMeta({ live: [], rev: 2 })];
    await host.refresh();
    expect(live()).toHaveLength(0);
  });

  it('the end of a series: one-off, open-ended, counted, until, and a cancelled last occurrence', () => {
    const base: CalendarEvent = { eventId: 'x', summary: 'S', start: at('2027-02-01', '10:00'), end: at('2027-02-01', '11:00'), status: 'confirmed' };
    expect(lastEndMs(base)).toBe(Date.parse('2027-02-01T11:00:00Z'));
    expect(lastEndMs({ ...base, rrule: 'FREQ=WEEKLY' })).toBe(Infinity);
    expect(lastEndMs({ ...base, rrule: 'FREQ=WEEKLY;COUNT=3' })).toBe(Date.parse('2027-02-15T11:00:00Z'));
    expect(lastEndMs({ ...base, rrule: 'FREQ=WEEKLY;UNTIL=20270210' })).toBe(Date.parse('2027-02-08T11:00:00Z'));
    expect(lastEndMs({ ...base, rrule: 'FREQ=WEEKLY;COUNT=3', overrides: [{ recurrenceId: '2027-02-15', status: 'cancelled' }] })).toBe(Date.parse('2027-02-08T11:00:00Z'));
    // The 1000th day, in summer time, is 2029-10-27. A timed series that long is past the zone budget (Major 1 of the final review): its end is over-estimated,
    // by at most two days a year, never under-estimated.
    const long = lastEndMs({ ...base, rrule: 'FREQ=DAILY;COUNT=1000' })!;
    expect(long).toBeGreaterThanOrEqual(Date.parse('2029-10-27T10:00:00Z'));
    expect(long).toBeLessThanOrEqual(Date.parse('2029-11-05T11:00:00Z'));
    expect(lastEndMs({ ...base, start: { date: '2027-02-01' }, end: undefined, rrule: 'FREQ=DAILY;COUNT=1000' })).toBe(Date.parse('2029-10-28T00:00:00Z')); // all day: exact
    expect(copyEndMs({ ...base, rrule: 'FREQ=WEEKLY' })).toBe(Infinity);
    expect(sourceEndMs(privateCommunityEvent(PUB, dA, series(), 5)!)).toBe(Infinity);
  });
});

describe('X-7: unfollowing a shared private follow stops sharing before its key is deleted', () => {
  it('when stopping the share fails, the key and the follow stay', async () => {
    const { host, live, keys, h } = await privateShared('auto', [sealMeta({ live: [dA] }), sealEntry(dA, entry('Swim'))]);
    await host.open();
    expect(live()).toHaveLength(1);
    h.state.refuse = true;
    expect(await host.stop(FID)).toBe('refused');
    expect(keys.store.has(FID)).toBe(true);
    expect(host.follows).toHaveLength(1);
    h.state.refuse = false;
    expect(await host.stop(FID)).toBeNull();
    expect(keys.store.has(FID)).toBe(false);
    expect(live()).toHaveLength(0);
    expect(host.follows).toEqual([]);
  });
});

describe('X-9: a stopped or new-code private follow copies nothing and withdraws nothing', () => {
  it('stopped: the copies stay, nothing new is copied, and the plan says why', async () => {
    const { host, live, relay } = await privateShared('auto', [sealMeta({ live: [dA] }), sealEntry(dA, entry('Swim'))]);
    await host.open();
    expect(live()).toHaveLength(1);
    relay.events = [sealMeta({ live: [], stopped: true, rev: 2 })];
    await host.refresh();
    expect(host.follows[0]).toMatchObject({ stopped: true });
    await host.runShares();
    expect(live()).toHaveLength(1);
    expect(host.plans[FID]).toMatchObject({ paused: 'stopped', actions: [], waiting: [] });
  });

  it('new code: the copies stay, a new entry is not copied, and the plan says why', async () => {
    const { host, live, relay } = await privateShared('auto', [sealMeta({ live: [dA] }), sealEntry(dA, entry('Swim'))]);
    await host.open();
    relay.events = [sealMeta({ live: [dB], rev: 2 }, 2, K2), sealEntry(dB, entry('Gala'), 2, K2)];
    await host.refresh();
    await host.runShares();
    expect(live().length).toBe(1);
    expect(host.plans[FID]).toMatchObject({ paused: 'newCode' });
  });
});

describe('B1-M1: a private follow with no key asks for the code again', () => {
  it('a lost key: no relay is asked, the layer says to paste the code again, and nothing is copied or withdrawn', async () => {
    const { host, live, keys, readPrivate } = await privateShared('auto', [sealMeta({ live: [dA] }), sealEntry(dA, entry('Swim'))]);
    await host.open();
    expect(live()).toHaveLength(1);
    keys.store.clear();
    readPrivate.mockClear();
    await host.refresh();
    expect(readPrivate).not.toHaveBeenCalled();
    expect(host.views[FID]?.private?.noKey).toBe(true);
    expect(host.plans[FID]).toMatchObject({ paused: 'noKey' });
    expect(live()).toHaveLength(1);
    // Pasting the same code again stores the key and reads again.
    await host.followCode(code());
    expect(readPrivate).toHaveBeenCalledTimes(1);
    expect(host.views[FID]?.private?.noKey).toBe(false);
  });

  it('keys that cannot be looked at now (no open session) are not claimed lost', async () => {
    const { host, keys } = await privateShared('auto', [sealMeta({ live: [dA] }), sealEntry(dA, entry('Swim'))]);
    keys.unreadable = true;
    await host.load();
    expect(host.views[FID]?.private?.noKey).toBe(false);
  });

  it('a read with no key held is not a successful read: "last updated" does not move', async () => {
    const db = memoryDeviceDb(), keys = keyPort();
    await addPrivateFollow(db, 'p', code(), NOW, keys);
    const view = await recordPrivateRead(db, 'p', FID, { events: [sealMeta({ live: [dA] }), sealEntry(dA, entry('Swim'))], relays: [{ outcome: 'eose' }] }, new Map(), NOW);
    expect(view?.private?.noKey).toBe(true);
    expect((await readCommunities(db, 'p')).follows[0] as PrivateFollow).toMatchObject({ readAt: null, failed: true });
    const held = parseHeldKeys(keys.store.get(FID)!);
    await recordPrivateRead(db, 'p', FID, { events: [sealMeta({ live: [dA] })], relays: [{ outcome: 'eose' }] }, held, NOW);
    expect((await readCommunities(db, 'p')).follows[0]).toMatchObject({ readAt: NOW, failed: false });
  });
});

describe('C.1: the copies may go in one of the guardian\'s named calendars', () => {
  const SWIM = 'c1'.repeat(16);
  it('the rule keeps the calendar; copies go in it; a calendar shared by link or deleted falls back to the family calendar', async () => {
    const { host, h, live, fields, db, relay } = await privateShared('auto', [sealMeta({ live: [dA] }), sealEntry(dA, entry('Swim'))]);
    h.add(h.mum, 'mumPhone', 'cal.calendar', SWIM, 'create', { name: 'Swimming', audience: MINE });
    expect(await host.setShare(FID, { children: [h.sam], mode: 'auto', skips: [], calendar: SWIM })).toBe(true);
    expect((await readCommunities(db, 'p')).follows[0]!.share).toMatchObject({ calendar: SWIM });
    await host.open();
    expect(live().map((i) => fields(i.item).calendar)).toEqual([SWIM]);
    // Shared outside the family by link: part B would publish the copies, so a new copy goes in the family calendar, and the first copy is not moved.
    h.add(h.mum, 'mumPhone', 'cal.calendar', SWIM, 'edit', { shared: true });
    relay.events = [sealMeta({ live: [dA, dB], rev: 2 }), sealEntry(dA, entry('Swim')), sealEntry(dB, entry('Gala', { start: at('2027-02-02', '10:00'), end: at('2027-02-02', '11:00') }))];
    await host.refresh();
    expect(live().map((i) => [fields(i.item).summary, fields(i.item).calendar]).sort()).toEqual([['Gala', undefined], ['Swim', SWIM]]);
  });

  it('copyCalendar: the guardian\'s own live calendar that is not shared, else the family calendar', async () => {
    const { copyCalendar } = await import('./share');
    const h = harness();
    h.add(h.mum, 'mumPhone', 'cal.calendar', SWIM, 'create', { name: 'Swimming', audience: MINE });
    expect(copyCalendar(h.snap(), h.mum, h.access, { calendar: SWIM })).toBe(SWIM);
    expect(copyCalendar(h.snap(), h.mum, h.access, {})).toBe('');
    expect(copyCalendar(h.snap(), h.mum, h.access, { calendar: 'c2'.repeat(16) })).toBe('');
    h.add(h.dad, 'dadPhone', 'cal.calendar', 'c3'.repeat(16), 'create', { name: 'Dad\'s', audience: '0'.repeat(32) });
    expect(copyCalendar(h.snap(), h.mum, h.access, { calendar: 'c3'.repeat(16) })).toBe('');
    h.add(h.mum, 'mumPhone', 'cal.calendar', SWIM, 'edit', { shared: true });
    expect(copyCalendar(h.snap(), h.mum, h.access, { calendar: SWIM })).toBe('');
    const g = harness();
    g.add(g.mum, 'mumPhone', 'cal.calendar', SWIM, 'create', { name: 'Swimming', audience: MINE });
    g.add(g.mum, 'mumPhone', 'cal.calendar', SWIM, 'tombstone');
    expect(copyCalendar(g.snap(), g.mum, g.access, { calendar: SWIM })).toBe('');
  });
});
