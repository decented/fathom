import { describe, expect, it } from 'vitest';
import { familyWorld, until } from '../../../test/fakes/family-world';
import { fromHex, itemKey, type Fathom, type SignedEvent } from '../core';
import { insecureSeededRng } from '../core/ports';
import { readCalShare } from '../core/facts/cal-share';
import { newestPcalMeta, openPcalMeta, pcalDKey, pcalEntryD, pcalMetaD, pcalPub, readPcalTags, signPcalEntry, signPcalMeta } from '../core/calendar/pcal-wire';
import { createNamedCalendar } from '../ui/calendar/named';
import { createCalendarRequest, editCalendarRequest, type CalendarValues } from '../ui/calendar/requests';
import { beginCalendarAudience, runCalendarAudience } from './calendar-audience';
import { attachCalendarTransport, publishRound, publisherView, readRecord, type CalendarPublisher, type RoundContext } from './calendar-publisher';
import { createShare, newLink, shareStatus, stopSharing, takeOverPublishing, type ShareContext } from './calendar-shares';
import type { CalendarGrant, CalendarReadStop, CalendarTransport } from './calendar-transport';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from './records';

// Spec 09 B.4, B.6: the publisher against relays that fail. Each relay of the fake can be offline, refuse publications (for good or not), or answer reads with
// anything but EOSE, so the multi-relay, refusal, read-back, reload and thief paths are exercised (an independent review's M1 to M5, m1, m2 and m5).
const RELAY_A = 'wss://a.example', RELAY_B = 'wss://b.example';
const CAL = 'ca'.repeat(16), EV1 = 'e1'.repeat(16), EV2 = 'e2'.repeat(16);
const TODAY = '2026-12-09', OTHER_DEVICE = 'ab'.repeat(32);

type Publish = 'accept' | 'offline' | { refuse: string } | 'auth';
interface Attempt { relay: string; kind: number; id: string }
function faultyRelays() {
  const stored = new Map<string, SignedEvent[]>(), attempts: Attempt[] = [];
  const publish = new Map<string, Publish>(), reads = new Map<string, CalendarReadStop[]>(), entryReads = new Map<string, CalendarReadStop>();
  /** A relay's answer to one event, before its mode: a note it refuses that event with, or undefined. */
  const eventRefuse = new Map<string, (event: SignedEvent) => string | undefined>();
  /** Relays whose reads that time out deliver nothing at all (the relay holds events, but none arrive in time). */
  const silent = new Set<string>();
  /** While set, every read waits for it; `reading` counts reads in flight per relay, and `overlap` the most at once. */
  const gate: { wait: Promise<void> | null; reading: Map<string, number>; overlap: number } = { wait: null, reading: new Map(), overlap: 0 };
  let grants: readonly CalendarGrant[] = [];
  const protectedKeys: string[] = [];
  const put = (relay: string, event: SignedEvent): void => {
    const list = stored.get(relay) ?? [];
    if (event.kind === 5) {
      const address = event.tags.find((t) => t[0] === 'a')![1]!;
      stored.set(relay, list.filter((e) => !(`${e.kind}:${e.pubkey}:${readPcalTags(e)?.d}` === address && e.created_at <= event.created_at)));
      return;
    }
    const d = readPcalTags(event)!.d;
    const older = list.find((e) => e.kind === event.kind && e.pubkey === event.pubkey && readPcalTags(e)?.d === d);
    if (older && older.created_at > event.created_at) return;
    stored.set(relay, [...list.filter((e) => e !== older), event]);
  };
  const transport: CalendarTransport = {
    setCalendarGrants(g) { grants = g; },
    protectCalendarKeys(keys) { protectedKeys.push(...keys); },
    beginCalendarPublication(input) {
      const relay = input.endpoint.url, event = JSON.parse((input.payload as { wire: string }).wire) as SignedEvent;
      attempts.push({ relay, kind: event.kind, id: event.id });
      const note = eventRefuse.get(relay)?.(event);
      if (note !== undefined) return { result: Promise.resolve({ kind: 'refused' as const, note }), settled: Promise.resolve() };
      const mode = publish.get(relay) ?? 'accept';
      if (mode === 'accept') put(relay, event);
      const result = mode === 'accept' ? { kind: 'accepted' as const } : mode === 'offline' ? { kind: 'unavailable' as const, reason: 'offline' as const }
        : mode === 'auth' ? { kind: 'unavailable' as const, reason: 'authorization-unavailable' as const } : { kind: 'refused' as const, note: mode.refuse };
      return { result: Promise.resolve(result), settled: Promise.resolve() };
    },
    async readCalendar({ endpoint, filter }) {
      gate.reading.set(endpoint, (gate.reading.get(endpoint) ?? 0) + 1);
      gate.overlap = Math.max(gate.overlap, gate.reading.get(endpoint)!);
      try { if (gate.wait) await gate.wait; } finally { gate.reading.set(endpoint, gate.reading.get(endpoint)! - 1); }
      const queue = reads.get(endpoint) ?? [];
      const stop = '#d' in filter ? entryReads.get(endpoint) ?? 'eose' : (queue.length > 1 ? queue.shift()! : queue[0] ?? 'eose');
      if (stop !== 'eose' && stop !== 'timeout' && stop !== 'limit' || stop === 'timeout' && silent.has(endpoint)) return { stop, events: [] };
      const events = (stored.get(endpoint) ?? []).filter((e) => e.kind === filter.kinds[0] && e.pubkey === filter.authors[0] && (!('#d' in filter) || filter['#d'].includes(readPcalTags(e)!.d)));
      return { stop, events: events.map((e) => JSON.stringify(e)) };
    },
  };
  return { transport, stored, attempts, publish, reads, entryReads, eventRefuse, silent, gate, grants: () => grants, protectedKeys, inject: put };
}

const values = (summary: string, extra: Partial<CalendarValues> = {}): CalendarValues =>
  ({ summary, description: '', location: '', start: { date: '2026-12-20' }, rrule: '', participants: [], reminders: [], status: 'confirmed', audience: '', calendar: CAL, ...extra });

async function setup(relays = [RELAY_A, RELAY_B]) {
  const w = familyWorld();
  const row = await w.setUpGuardian();
  let session = await w.open(w.main.runtime, row);
  let audience = '', device = '';
  await session.withHost(async (host) => {
    device = host.device.pubkey;
    const begun = await beginCalendarAudience(host, w.familyPorts, { children: [] });
    if (!begun.ok) throw new Error('no audience');
    audience = begun.tierId;
    expect(await runCalendarAudience(host, w.familyPorts, new AbortController().signal)).toEqual({ status: 'done' });
    const previous = latestRecordEvent(host.fathom().snapshot()!)!;
    const record = await signRecord(host.signer, nextRecord(previous, { storage: { mode: 2, relays, media: [] } }), w.clock.nowSeconds());
    expect((await host.fathom().save(familyFact(record))).ok).toBe(true);
  });
  let f = session.fathom() as Fathom;
  const made = createNamedCalendar(f.snapshot()!, f.person, CAL, { name: 'Swimming', audience });
  if (!made.ok) throw new Error('no calendar: ' + made.reason);
  expect((await f.saveMany(made.write.requests, made.write.guards)).ok).toBe(true);
  const relay = faultyRelays();
  const rng = insecureSeededRng('calendar-faults');
  let now = 1_800_000_000;
  const attach = (target: Fathom): CalendarPublisher => attachCalendarTransport(target, { transport: relay.transport, live: () => true, timers: { schedule: () => () => {} } as never, nowSec: () => now, onError: (e) => { throw e; } });
  const h = {
    w, relay, device, rng,
    get f() { return f; },
    round: (): RoundContext => ({ f, device, rng, nowSec: () => now, today: () => TODAY }),
    share: (): ShareContext => ({ f, device, rng, today: () => TODAY }),
    publisher: attach(f),
    tick(s: number) { now += s; },
    async addEvent(id: string, v: CalendarValues) { const r = createCalendarRequest(f.snapshot()!, f.person, id, { ...v, audience }); expect(r).not.toBeNull(); expect((await f.saveMany([r!])).ok).toBe(true); },
    async editEvent(id: string, v: CalendarValues) { const r = editCalendarRequest(f.snapshot()!, f.person, f.person, id, { ...v, audience }); expect(r).not.toBeNull(); expect((await f.saveMany([r!])).ok).toBe(true); },
    /** Rounds (a minute apart while a read-back is owed) until nothing waits for its read-back, then the queue drains (a relay's back-off is waited out). */
    async publish(rounds = 6) {
      for (let i = 0; i < rounds; i++) {
        const work = await publishRound(h.round());
        await until(() => [...work.keys()].every((item) => { const s = shareOf(f, item); return !s || publisherView(f, item, s).readBack !== 'running'; }), 'read-back');
        await h.publisher.settled();
        if (![...work.values()].includes('waiting-read-back')) break;
        now += 61;
      }
      await h.publisher.settled();
    },
    /** The pool restarts: this publisher stops and a new one attaches to the same session. */
    reattach() { h.publisher.stop(); h.publisher = attach(f); },
    /** Waits out every lane's back-off and drains again. */
    async drain() { now += 700; h.publisher.kick(); await h.publisher.settled(); },
    /** A reload: the session closes and a new one opens over the same store; its publisher starts with nothing in memory. */
    async reload() {
      h.publisher.stop(); await h.publisher.settled();
      await session.close();
      session = await w.open(w.main.runtime, row);
      f = session.fathom() as Fathom;
      h.publisher = attach(f);
    },
    async setFamilyRelays(list: string[]) {
      await session.withHost(async (host) => {
        const previous = latestRecordEvent(host.fathom().snapshot()!)!;
        const record = await signRecord(host.signer, nextRecord(previous, { storage: { mode: 2, relays: list, media: [] } }), w.clock.nowSeconds() + 5);
        expect((await host.fathom().save(familyFact(record))).ok).toBe(true);
      });
    },
    close: () => session.close(),
  };
  return h;
}
function shareOf(f: Fathom, item: string) { const st = f.snapshot()!.model.items.get(itemKey(f.person, item, 'cal.share'))?.result.state; return st && !st.tombstoned ? readCalShare(st.fields) : undefined; }
function metaOn(relay: ReturnType<typeof faultyRelays>, url: string, sk: string, key: string) {
  const pub = pcalPub(fromHex(sk));
  const meta = newestPcalMeta(pub, relay.stored.get(url) ?? [], (m) => m.d === pcalMetaD(pcalDKey(fromHex(sk))));
  return meta ? { n: meta.n, at: meta.event.created_at, opened: openPcalMeta(meta, fromHex(key)) } : undefined;
}
const entriesOn = (relay: ReturnType<typeof faultyRelays>, url: string) => (relay.stored.get(url) ?? []).filter((e) => e.kind === 30871).length;

describe('delivery to every relay (M1)', () => {
  it('Stop with one relay offline: the share is not finished until that relay has the stopped meta and the kind 5s', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare(h.share(), CAL, [RELAY_A, RELAY_B]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    const s = shareOf(h.f, shared.item)!;
    expect(entriesOn(h.relay, RELAY_B)).toBe(1);
    h.relay.publish.set(RELAY_B, 'offline');
    h.tick(60);
    expect((await stopSharing(h.share(), shared.item)).ok).toBe(true);
    for (let i = 0; i < 3; i++) { await h.publish(); h.tick(30); }
    expect(metaOn(h.relay, RELAY_A, s.sk, s.keys['1']!)?.opened).toMatchObject({ stopped: true });
    h.relay.publish.set(RELAY_B, 'accept');
    await h.publish(); await h.drain();
    expect(metaOn(h.relay, RELAY_B, s.sk, s.keys['1']!)?.opened).toMatchObject({ stopped: true, live: [] });
    expect(entriesOn(h.relay, RELAY_B)).toBe(0);
    await h.close();
  });

  it('a reload after one relay took an event: the other relay still gets it', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    h.relay.publish.set(RELAY_B, 'offline');
    const shared = await createShare(h.share(), CAL, [RELAY_A, RELAY_B]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    expect(entriesOn(h.relay, RELAY_A)).toBe(1);
    expect(entriesOn(h.relay, RELAY_B)).toBe(0);
    await h.reload();
    h.relay.publish.set(RELAY_B, 'accept');
    await h.publish(); await h.drain();
    const s = shareOf(h.f, shared.item)!;
    expect(entriesOn(h.relay, RELAY_B)).toBe(1);
    expect(metaOn(h.relay, RELAY_B, s.sk, s.keys['1']!)?.opened?.live).toHaveLength(1);
    await h.close();
  });

  it('a reload mid-Stop: the unfinished Stop resumes and reaches the relay that was offline', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare(h.share(), CAL, [RELAY_A, RELAY_B]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    const s = shareOf(h.f, shared.item)!;
    h.relay.publish.set(RELAY_B, 'offline');
    h.tick(60);
    expect((await stopSharing(h.share(), shared.item)).ok).toBe(true);
    await h.publish();
    await h.reload();
    h.relay.publish.set(RELAY_B, 'accept');
    await h.publish(); await h.drain();
    expect(metaOn(h.relay, RELAY_B, s.sk, s.keys['1']!)?.opened).toMatchObject({ stopped: true });
    expect(entriesOn(h.relay, RELAY_B)).toBe(0);
    await h.close();
  });
});

describe('refusals (M2)', () => {
  it('a relay that refuses for good is offered each event once, never again; every relay refusing is reported', async () => {
    const h = await setup([RELAY_A]);
    await h.addEvent(EV1, values('Gala'));
    h.relay.publish.set(RELAY_A, { refuse: 'restricted: members only' });
    const shared = await createShare(h.share(), CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    const first = h.relay.attempts.length;
    expect(first).toBeGreaterThan(0);
    for (let i = 0; i < 4; i++) { h.tick(30); await h.publish(); await h.drain(); }
    expect(h.relay.attempts.length).toBe(first);
    expect((await shareStatus(h.share(), CAL))?.allRefuse).toBe(true);
    await h.close();
  });

  it('an unchanged event is not signed again, nor the record rewritten, while its relay is offline', async () => {
    const h = await setup([RELAY_A]);
    await h.addEvent(EV1, values('Gala'));
    h.relay.publish.set(RELAY_A, 'offline');
    const shared = await createShare(h.share(), CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    let writes = 0;
    const f = h.f, write = f.setPrivateCalendarRecord.bind(f);
    f.setPrivateCalendarRecord = (item, value) => { writes++; return write(item, value); };
    for (let i = 0; i < 3; i++) { h.tick(30); await publishRound(h.round()); await h.publisher.settled(); }
    expect(writes).toBe(0);
    expect(new Set(h.relay.attempts.filter((a) => a.kind === 30871).map((a) => a.id)).size).toBe(1);
    await h.close();
  });
});

describe('the read-back (M3, M5)', () => {
  it('relays that refuse the read (CLOSED auth-required) are reported, not retried for ever', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    h.relay.reads.set(RELAY_A, ['auth-required']); h.relay.reads.set(RELAY_B, ['auth-required']);
    const shared = await createShare(h.share(), CAL, [RELAY_A, RELAY_B]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    expect((await shareStatus(h.share(), CAL))?.allRefuse).toBe(true);
    await h.close();
  });

  it('a relay that refuses the read with CLOSED blocked: counts as refusing; the other relay is published to', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    h.relay.reads.set(RELAY_A, ['blocked']);
    const shared = await createShare(h.share(), CAL, [RELAY_A, RELAY_B]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    expect(entriesOn(h.relay, RELAY_B)).toBe(1);
    expect(h.relay.attempts.some((a) => a.relay === RELAY_A)).toBe(false);
    expect((await shareStatus(h.share(), CAL))?.allRefuse).toBe(false);
    await h.close();
  });

  it('relays that never answer EOSE: nothing is published', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    h.relay.reads.set(RELAY_A, ['timeout']); h.relay.reads.set(RELAY_B, ['timeout']);
    const shared = await createShare(h.share(), CAL, [RELAY_A, RELAY_B]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    expect(h.relay.attempts).toEqual([]);
    await h.close();
  });

  it('M5: one relay at EOSE and one timing out: published to the first, the other noted as lagging', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    h.relay.reads.set(RELAY_B, ['timeout']);
    const shared = await createShare(h.share(), CAL, [RELAY_A, RELAY_B]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    expect(entriesOn(h.relay, RELAY_A)).toBe(1);
    expect((await shareStatus(h.share(), CAL))).toMatchObject({ readBack: 'done', lagging: [RELAY_B] });
    await h.close();
  });

  it('a relay that stays down (every read failed) cannot hold up the others for good: after the retries it is lagging', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    h.relay.reads.set(RELAY_B, ['failed']);
    h.relay.publish.set(RELAY_B, 'offline');
    const shared = await createShare(h.share(), CAL, [RELAY_A, RELAY_B]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish(8);
    expect(entriesOn(h.relay, RELAY_A)).toBe(1);
    expect((await shareStatus(h.share(), CAL))?.lagging).toEqual([RELAY_B]);
    await h.close();
  });

  it('a Stop whose relays all refuse the read finishes (retired), with nothing sent', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare(h.share(), CAL, [RELAY_A, RELAY_B]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    await h.reload();
    h.relay.reads.set(RELAY_A, ['auth-required']); h.relay.reads.set(RELAY_B, ['restricted']);
    h.relay.attempts.length = 0;
    h.tick(60);
    expect((await stopSharing(h.share(), shared.item)).ok).toBe(true);
    await h.publish();
    expect((await publishRound(h.round())).get(shared.item)).toBe('retired');
    expect(h.relay.attempts).toEqual([]);
    await h.close();
  });

  it('a lagging relay (no answer the first time) is waited for, and its higher n makes this device behind', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare(h.share(), CAL, [RELAY_A, RELAY_B]);
    if (!shared.ok) throw new Error('not shared');
    const s = shareOf(h.f, shared.item)!, sk = fromHex(s.sk);
    h.relay.inject(RELAY_B, signPcalMeta({ v: 1, title: 'Swimming', rev: 9, live: [] }, { sk, d: pcalMetaD(pcalDKey(sk)), n: 2, readKey: fromHex('44'.repeat(32)), createdAt: 1_800_000_000, rng: insecureSeededRng('other') }));
    h.relay.reads.set(RELAY_B, ['busy', 'eose']);
    await h.publish();
    expect(h.relay.attempts).toEqual([]);
    expect((await shareStatus(h.share(), CAL))?.behind).toBe(true);
    await h.close();
  });

  it('an entries read that stops short (limit) is not a complete answer from that relay', async () => {
    const h = await setup([RELAY_A]);
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare(h.share(), CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    h.relay.attempts.length = 0;
    await h.reload();
    h.relay.entryReads.set(RELAY_A, 'limit');
    h.tick(60);
    await h.editEvent(EV1, values('Gala', { location: 'Pool' }));
    await h.publish();
    expect(h.relay.attempts).toEqual([]);
    await h.close();
  });
});

describe("a thief's meta (M4)", () => {
  it('Stop is not blocked by a high-n meta signed with the old key: the stopped meta goes out above it', async () => {
    const h = await setup([RELAY_A]);
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare(h.share(), CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    const s = shareOf(h.f, shared.item)!, sk = fromHex(s.sk);
    h.relay.inject(RELAY_A, signPcalMeta({ v: 1, title: 'Mine now', rev: 99, live: [] }, { sk, d: pcalMetaD(pcalDKey(sk)), n: 999, readKey: fromHex('55'.repeat(32)), createdAt: 1_800_000_500, rng: insecureSeededRng('thief') }));
    await h.reload();
    h.tick(60);
    expect((await stopSharing(h.share(), shared.item)).ok).toBe(true);
    await h.publish();
    const meta = metaOn(h.relay, RELAY_A, s.sk, s.keys['1']!)!;
    expect(meta.n).toBe(999);
    expect(meta.at).toBeGreaterThan(1_800_000_500);
    expect(entriesOn(h.relay, RELAY_A)).toBe(0);
    await h.close();
  });
});

describe('the queue order (m1)', () => {
  it('a kind 5 never overtakes the meta that drops its entry, even over a pending edit', async () => {
    const h = await setup([RELAY_A]);
    await h.addEvent(EV1, values('Gala'));
    await h.addEvent(EV2, values('Training'));
    const shared = await createShare(h.share(), CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    h.relay.publish.set(RELAY_A, 'offline');
    h.tick(60);
    await h.editEvent(EV1, values('Gala', { location: 'Pool' }));
    await publishRound(h.round()); await h.publisher.settled();
    h.tick(10);
    await h.editEvent(EV1, values('Gala', { calendar: '' }));
    await publishRound(h.round()); await h.publisher.settled();
    h.relay.publish.set(RELAY_A, 'accept');
    h.relay.attempts.length = 0;
    await h.drain();
    expect(h.relay.attempts.map((a) => a.kind)).toEqual([30872, 5]);
    await h.close();
  });
});

describe('Stop after a takeover (m2)', () => {
  it('deletes every entry the relays hold, also those this device never sent', async () => {
    const h = await setup([RELAY_A]);
    const shared = await createShare({ ...h.share(), device: OTHER_DEVICE }, CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    const s = shareOf(h.f, shared.item)!, sk = fromHex(s.sk), dKey = pcalDKey(sk), key = fromHex(s.keys['1']!);
    const d1 = pcalEntryD(dKey, EV1), d2 = pcalEntryD(dKey, EV2), rng = insecureSeededRng('other device');
    for (const d of [d1, d2]) h.relay.inject(RELAY_A, signPcalEntry({ v: 1, summary: 'X', start: { date: '2026-12-20' }, status: 'confirmed', rev: 1 }, { sk, d, n: 1, readKey: key, createdAt: 1_799_999_000, rng }));
    h.relay.inject(RELAY_A, signPcalMeta({ v: 1, title: 'Swimming', rev: 1, live: [d1, d2].sort() }, { sk, d: pcalMetaD(dKey), n: 1, readKey: key, createdAt: 1_799_999_000, rng }));
    expect((await takeOverPublishing(h.share(), shared.item)).ok).toBe(true);
    expect((await stopSharing(h.share(), shared.item)).ok).toBe(true);
    await h.publish();
    expect(entriesOn(h.relay, RELAY_A)).toBe(0);
    expect(h.relay.attempts.filter((a) => a.kind === 5)).toHaveLength(2);
    await h.close();
  });
});

describe('a stopped share whose relay left the family relays (m5)', () => {
  it('finishes: the relay that left is marked, and the share is retired rather than read back for ever', async () => {
    const h = await setup([RELAY_A, RELAY_B]);
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare(h.share(), CAL, [RELAY_A, RELAY_B]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    h.tick(60);
    expect((await stopSharing(h.share(), shared.item)).ok).toBe(true);
    await h.setFamilyRelays([RELAY_A]);
    // The host refuses a relay that is not configured, for reads and publications alike.
    h.relay.reads.set(RELAY_B, ['failed']);
    h.relay.publish.set(RELAY_B, 'offline');
    await h.reload();
    h.relay.attempts.length = 0;
    for (let i = 0; i < 3; i++) { await h.publish(); h.tick(30); }
    expect((await publishRound(h.round())).get(shared.item)).toBe('retired');
    expect(h.relay.attempts.filter((a) => a.relay === RELAY_B)).toEqual([]);
    await h.close();
  });
});

describe('the caps at Share, and what the publisher skips (m3)', () => {
  it('Share refuses a calendar that is already over the caps, with the B.3 words', async () => {
    const h = await setup([RELAY_A]);
    await h.addEvent(EV1, values('Long', { description: 'é'.repeat(9_000) }));
    expect(await createShare(h.share(), CAL, [RELAY_A])).toEqual({ ok: false, reason: 'too-long' });
    await h.close();
  });

  it('an event the publisher skips is counted on the Share screen', async () => {
    const h = await setup([RELAY_A]);
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare(h.share(), CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    // A save that bypassed the editor's check (a co-guardian's older build, say).
    await h.addEvent(EV2, values('Long', { description: 'é'.repeat(9_000) }));
    await h.publish();
    expect((await shareStatus(h.share(), CAL))?.skipped).toBe(1);
    await h.close();
  });
});

describe('an event a relay refuses for good (the final review, Minor 2)', () => {
  it('an entry the relay calls invalid (too large) is offered once, and does not hold up the entries and the meta behind it', async () => {
    const h = await setup([RELAY_A]);
    await h.addEvent(EV1, values('Gala'));
    await h.addEvent(EV2, values('Training'));
    const shared = await createShare(h.share(), CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    const s = shareOf(h.f, shared.item)!, d1 = pcalEntryD(pcalDKey(fromHex(s.sk)), EV1);
    h.relay.eventRefuse.set(RELAY_A, (e) => (e.kind === 30871 && readPcalTags(e)?.d === d1 ? 'invalid: event too large' : undefined));
    await h.publish();
    expect(entriesOn(h.relay, RELAY_A)).toBe(1);
    expect(metaOn(h.relay, RELAY_A, s.sk, s.keys['1']!)?.opened?.live).toHaveLength(2);
    const offered = () => h.relay.attempts.filter((a) => a.kind === 30871 && h.relay.stored.get(RELAY_A)?.every((e) => e.id !== a.id)).length;
    expect(offered()).toBe(1);
    for (let i = 0; i < 3; i++) { h.tick(60); await publishRound(h.round()); await h.drain(); }
    expect(offered()).toBe(1);
    expect((await shareStatus(h.share(), CAL))?.queued).toBe(0);
    // The refusal is a lasting state of the record: the screen's `refused` still names the relay after every other event has been taken and the last-error code is gone.
    const lasting = await shareStatus(h.share(), CAL);
    expect(lasting?.lastError).toBeNull();
    expect(lasting?.refused).toEqual([{ relay: RELAY_A, count: 1 }]);
    // A new version of that event is offered again, and the line clears with it.
    h.relay.eventRefuse.delete(RELAY_A);
    h.tick(60);
    await h.editEvent(EV1, values('Gala', { location: 'Pool' }));
    await publishRound(h.round()); await h.drain();
    expect(entriesOn(h.relay, RELAY_A)).toBe(2);
    expect((await shareStatus(h.share(), CAL))?.refused).toEqual([]);
    await h.close();
  });
});

describe('the refusal count between a new code and the next round (the review of the copy fix, m3)', () => {
  it('shows no count once a new code is saved, until the round that plans it has run', async () => {
    const h = await setup([RELAY_A]);
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare(h.share(), CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    const s = shareOf(h.f, shared.item)!, d1 = pcalEntryD(pcalDKey(fromHex(s.sk)), EV1);
    h.relay.eventRefuse.set(RELAY_A, (e) => (e.kind === 30871 && readPcalTags(e)?.d === d1 ? 'invalid: event too large' : undefined));
    await h.publish();
    expect((await shareStatus(h.share(), CAL))?.refused).toEqual([{ relay: RELAY_A, count: 1 }]);
    // A new code: the record is still the old link's until the next round plans it, and its refusals are the old link's.
    expect((await newLink(h.share(), shared.item)).ok).toBe(true);
    expect((await shareStatus(h.share(), CAL))?.refused).toEqual([]);
    await h.close();
  });
});

describe('the publisher record stays bounded (the final review, Minor 5)', () => {
  it('a withdrawal every relay has is dropped from the record; the item coming back is signed above it', async () => {
    const h = await setup([RELAY_A]);
    await h.addEvent(EV1, values('Gala'));
    await h.addEvent(EV2, values('Training'));
    const shared = await createShare(h.share(), CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    const s = shareOf(h.f, shared.item)!, d2 = pcalEntryD(pcalDKey(fromHex(s.sk)), EV2);
    const first = (await readRecord(h.f, shared.item))!.entries[d2]!;
    h.tick(60);
    await h.editEvent(EV2, values('Training', { calendar: '' }));
    await publishRound(h.round()); await h.drain();
    expect(h.relay.attempts.at(-1)?.kind).toBe(5);
    h.tick(60);
    await publishRound(h.round()); await h.drain();
    const record = (await readRecord(h.f, shared.item))!;
    expect(Object.keys(record.entries)).toHaveLength(1);
    expect(record.entries[d2]).toBeUndefined();
    expect(record.floor!.rev).toBeGreaterThanOrEqual(first.rev);
    h.tick(60);
    await h.editEvent(EV2, values('Training', { calendar: CAL }));
    await publishRound(h.round()); await h.drain();
    const back = (await readRecord(h.f, shared.item))!.entries[d2]!;
    expect(back.at).toBeGreaterThan(record.floor!.at);
    expect(back.rev).toBeGreaterThan(record.floor!.rev);
    expect(entriesOn(h.relay, RELAY_A)).toBe(2);
    await h.close();
  });
});

describe('a new code tries refusing relays once again (the final review, Minor 4)', () => {
  it('a relay that refused the share (CLOSED blocked:) is read and published to after a new link, once the family has fixed it', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    h.relay.reads.set(RELAY_A, ['blocked']);
    const shared = await createShare(h.share(), CAL, [RELAY_A, RELAY_B]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    expect(entriesOn(h.relay, RELAY_A)).toBe(0);
    expect(Object.keys((await readRecord(h.f, shared.item))!.refusing)).toEqual([RELAY_A]);
    h.relay.reads.set(RELAY_A, ['eose']);
    h.tick(60);
    await h.publish();
    expect(entriesOn(h.relay, RELAY_A)).toBe(0);
    expect((await newLink(h.share(), shared.item)).ok).toBe(true);
    expect((await readRecord(h.f, shared.item))!.refusing).toEqual({});
    h.tick(60);
    await h.publish();
    expect(entriesOn(h.relay, RELAY_A)).toBe(1);
    expect(metaOn(h.relay, RELAY_A, shareOf(h.f, shared.item)!.sk, shareOf(h.f, shared.item)!.keys['2']!)?.n).toBe(2);
    await h.close();
  });

  it('a relay that still refuses is recorded again, and the others carry on', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    h.relay.reads.set(RELAY_A, ['blocked']);
    const shared = await createShare(h.share(), CAL, [RELAY_A, RELAY_B]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    expect((await newLink(h.share(), shared.item)).ok).toBe(true);
    h.tick(60);
    await h.publish();
    expect(Object.keys((await readRecord(h.f, shared.item))!.refusing)).toEqual([RELAY_A]);
    expect(metaOn(h.relay, RELAY_B, shareOf(h.f, shared.item)!.sk, shareOf(h.f, shared.item)!.keys['2']!)?.n).toBe(2);
    await h.close();
  });
});

describe('a takeover and a relay that only times out (the final review, Minor 1)', () => {
  /** Another device made the share (n = 1 in this device's fold), and has since moved it to n = 2 on relay B only; relay A still holds n = 1. */
  async function takenOver() {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare({ ...h.share(), device: OTHER_DEVICE }, CAL, [RELAY_A, RELAY_B]);
    if (!shared.ok) throw new Error('not shared');
    const s = shareOf(h.f, shared.item)!, sk = fromHex(s.sk), rng = insecureSeededRng('other device');
    h.relay.inject(RELAY_A, signPcalMeta({ v: 1, title: 'Swimming', rev: 1, live: [] }, { sk, d: pcalMetaD(pcalDKey(sk)), n: 1, readKey: fromHex(s.keys['1']!), createdAt: 1_799_999_000, rng }));
    h.relay.inject(RELAY_B, signPcalMeta({ v: 1, title: 'Swimming', rev: 2, live: [] }, { sk, d: pcalMetaD(pcalDKey(sk)), n: 2, readKey: fromHex('66'.repeat(32)), createdAt: 1_799_999_500, rng }));
    expect((await takeOverPublishing(h.share(), shared.item)).ok).toBe(true);
    return { h, item: shared.item };
  }

  it('relay B (holding n = 2) times out, relay A answers with n = 1: nothing is published under the old n, and the share shows behind', async () => {
    const { h } = await takenOver();
    h.relay.reads.set(RELAY_B, ['timeout']); h.relay.silent.add(RELAY_B);
    await h.publish();
    expect(h.relay.attempts).toEqual([]);
    expect(await shareStatus(h.share(), CAL)).toMatchObject({ behind: true, readBack: 'done', lagging: [RELAY_B] });
    // The next open reads again; relay B answers this time and shows n = 2: still behind, still nothing sent.
    await h.reload();
    h.relay.reads.set(RELAY_B, ['eose']); h.relay.silent.delete(RELAY_B);
    await h.publish();
    expect(h.relay.attempts).toEqual([]);
    expect((await shareStatus(h.share(), CAL))?.behind).toBe(true);
    await h.close();
  });

  it('once every relay has answered a takeover once, a relay that lags later no longer holds it back', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare({ ...h.share(), device: OTHER_DEVICE }, CAL, [RELAY_A, RELAY_B]);
    if (!shared.ok) throw new Error('not shared');
    expect((await takeOverPublishing(h.share(), shared.item)).ok).toBe(true);
    h.relay.reads.set(RELAY_B, ['timeout']); h.relay.silent.add(RELAY_B);
    await h.publish();
    expect(h.relay.attempts).toEqual([]);
    await h.reload();
    h.relay.reads.set(RELAY_B, ['eose']);
    await h.publish();
    expect(entriesOn(h.relay, RELAY_A)).toBe(1);
    expect((await readRecord(h.f, shared.item))?.checked).toBe(true);
    await h.reload();
    h.relay.reads.set(RELAY_B, ['timeout']);
    h.tick(60);
    await h.editEvent(EV1, values('Gala', { location: 'Pool' }));
    await h.publish();
    expect(await shareStatus(h.share(), CAL)).toMatchObject({ behind: false, lagging: [RELAY_B] });
    expect(h.relay.attempts.filter((a) => a.relay === RELAY_A && a.kind === 30871)).toHaveLength(2);
    await h.close();
  });
});

describe('read-backs never overlap (the final review, Minor 7)', () => {
  it('a pool restart during a read-back does not start a second one beside it; the share is published once the first has settled', async () => {
    const h = await setup([RELAY_A]);
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare(h.share(), CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    let open!: () => void;
    h.relay.gate.wait = new Promise((resolve) => { open = resolve; });
    await publishRound(h.round());
    await until(() => (h.relay.gate.reading.get(RELAY_A) ?? 0) === 1, 'first read');
    h.reattach();
    await publishRound(h.round());
    await publishRound(h.round());
    expect(h.relay.gate.overlap).toBe(1);
    h.relay.gate.wait = null; open();
    await h.publish();
    expect(h.relay.gate.overlap).toBe(1);
    expect(entriesOn(h.relay, RELAY_A)).toBe(1);
    await h.close();
  });

  it('a read-back no relay answers shows as failed on the Share screen, and is tried again', async () => {
    const h = await setup([RELAY_A]);
    await h.addEvent(EV1, values('Gala'));
    h.relay.reads.set(RELAY_A, ['failed', 'eose']);
    const shared = await createShare(h.share(), CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    await publishRound(h.round());
    await until(() => publisherView(h.f, shared.item, shareOf(h.f, shared.item)!).readBack === 'failed', 'failed');
    expect((await shareStatus(h.share(), CAL))?.readBack).toBe('failed');
    await h.publish();
    expect(entriesOn(h.relay, RELAY_A)).toBe(1);
    await h.close();
  });
});

describe('Stop and a relay that calls the stopped meta invalid (the final review, Minor 2 and its known limit)', () => {
  it('Stop does not count as finished while a relay refuses its stopped meta: it keeps trying, and the share is not retired', async () => {
    const h = await setup([RELAY_A, RELAY_B]);
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare(h.share(), CAL, [RELAY_A, RELAY_B]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    h.relay.eventRefuse.set(RELAY_A, (e) => (e.kind === 30872 ? 'invalid: created_at too late' : undefined));
    h.tick(60);
    expect((await stopSharing(h.share(), shared.item)).ok).toBe(true);
    await h.publish();
    await h.drain();
    expect((await publishRound(h.round())).get(shared.item)).not.toBe('retired');
    const before = h.relay.attempts.filter((a) => a.relay === RELAY_A && a.kind === 30872).length;
    await h.drain();
    expect(h.relay.attempts.filter((a) => a.relay === RELAY_A && a.kind === 30872).length).toBeGreaterThan(before);
    h.relay.eventRefuse.delete(RELAY_A);
    await h.drain();
    expect((await publishRound(h.round())).get(shared.item)).toBe('retired');
    await h.close();
  });
});
