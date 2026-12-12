import { describe, expect, it } from 'vitest';
import { familyWorld, until } from '../../../test/fakes/family-world';
import { fromHex, itemKey, wireJson, type Fathom, type SignedEvent, type Snapshot } from '../core';
import { insecureSeededRng } from '../core/ports';
import { readCalShare } from '../core/facts/cal-share';
import { deviceItemId } from '../core/facts/fields';
import { parsePcalLink } from '../core/calendar/pcal-link';
import { newestPcalMeta, openPcalEntry, openPcalMeta, pcalDKey, pcalMetaD, pcalPub, readPcalTags, signPcalMeta, verifyPcalEvent } from '../core/calendar/pcal-wire';
import { createNamedCalendar } from '../ui/calendar/named';
import { createCalendarRequest, editCalendarRequest, type CalendarValues } from '../ui/calendar/requests';
import { shareCapRefusal } from '../ui/calendar/share-caps';
import { beginCalendarAudience, runCalendarAudience } from './calendar-audience';
import { attachCalendarTransport, publishRound, publisherView, type RoundContext } from './calendar-publisher';
import { createShare, markCompromisedOnDeviceRemoval, newLink, reshareCompromised, shareStatus, stopSharing, takeOverPublishing, type ShareContext } from './calendar-shares';
import type { CalendarGrant, CalendarReadFilter, CalendarTransport } from './calendar-transport';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from './records';

// Spec 09 B.4–B.6, publishing: the scheduler round and the queue against a fake calendar channel that behaves as a relay (addressable replace, kind 5), over a real
// session. The pool's calendar role itself (its own socket, no AUTH, the Worker's allowlist) is tested in src/lib/platform/browser.
const RELAY_A = 'wss://a.example', RELAY_B = 'wss://b.example', RELAY_C = 'wss://c.example';
const CAL = 'ca'.repeat(16), EV1 = 'e1'.repeat(16), EV2 = 'e2'.repeat(16);
const TODAY = '2026-12-09', OTHER_DEVICE = 'ab'.repeat(32);

interface Sent { relay: string; kind: number; event: SignedEvent }
function fakeRelays(refuse: (relay: string, event: SignedEvent) => string | null = () => null) {
  const stored = new Map<string, SignedEvent[]>(), sent: Sent[] = [], reads: { relay: string; filter: CalendarReadFilter }[] = [];
  let grants: readonly CalendarGrant[] = [];
  const put = (relay: string, event: SignedEvent): void => {
    const list = stored.get(relay) ?? [];
    if (event.kind === 5) {
      const address = event.tags.find((t) => t[0] === 'a')![1]!;
      stored.set(relay, list.filter((e) => !(`${e.kind}:${e.pubkey}:${readPcalTags(e)?.d}` === address && e.created_at <= event.created_at)));
      return;
    }
    const d = readPcalTags(event)!.d;
    stored.set(relay, [...list.filter((e) => !(e.kind === event.kind && e.pubkey === event.pubkey && readPcalTags(e)?.d === d)), event]);
  };
  const transport: CalendarTransport = {
    setCalendarGrants(g) { grants = g; },
    protectCalendarKeys() {},
    beginCalendarPublication(input) {
      const relay = input.endpoint.url, event = JSON.parse((input.payload as { wire: string }).wire) as SignedEvent;
      // The Worker accepts only the canonical wire form (`wireJson`: id, pubkey, created_at, kind, tags, content, sig); another key order is a protocol error there.
      expect((input.payload as { wire: string }).wire).toBe(wireJson(event));
      const note = refuse(relay, event);
      if (note === null) { sent.push({ relay, kind: event.kind, event }); put(relay, event); }
      return { result: Promise.resolve(note === null ? { kind: 'accepted' as const } : note === 'auth' ? { kind: 'unavailable' as const, reason: 'authorization-unavailable' as const } : { kind: 'refused' as const, note }), settled: Promise.resolve() };
    },
    async readCalendar({ endpoint, filter }) {
      reads.push({ relay: endpoint, filter });
      const events = (stored.get(endpoint) ?? []).filter((e) => e.kind === filter.kinds[0] && e.pubkey === filter.authors[0] && (!('#d' in filter) || filter['#d'].includes(readPcalTags(e)!.d)));
      return { stop: 'eose', events: events.map((e) => JSON.stringify(e)) };
    },
  };
  return { transport, sent, stored, reads, grants: () => grants, inject: put };
}

const values = (summary: string, extra: Partial<CalendarValues> = {}, audience = ''): CalendarValues =>
  ({ summary, description: '', location: '', start: { date: '2026-12-20' }, rrule: '', participants: [], reminders: [], status: 'confirmed', audience, calendar: CAL, ...extra });

async function setup(relays = [RELAY_A, RELAY_B]) {
  const w = familyWorld();
  const row = await w.setUpGuardian();
  const session = await w.open(w.main.runtime, row);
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
  const f = session.fathom() as Fathom;
  const made = createNamedCalendar(f.snapshot()!, f.person, CAL, { name: 'Swimming', audience });
  if (!made.ok) throw new Error('no calendar: ' + made.reason);
  expect((await f.saveMany(made.write.requests, made.write.guards)).ok).toBe(true);
  const relay = fakeRelays();
  const rng = insecureSeededRng('calendar-shares');
  let now = 1_800_000_000;
  const round: RoundContext = { f, device, rng, nowSec: () => now, today: () => TODAY };
  const share: ShareContext = { f, device, rng };
  const publisher = attachCalendarTransport(f, { transport: relay.transport, live: () => true, timers: { schedule: () => () => {} } as never, nowSec: () => now, onError: (e) => { throw e; } });
  const addEvent = async (id: string, v: CalendarValues) => { const r = createCalendarRequest(f.snapshot()!, f.person, id, { ...v, audience }); expect(r).not.toBeNull(); expect((await f.saveMany([r!])).ok).toBe(true); };
  const editEvent = async (id: string, v: CalendarValues) => { const r = editCalendarRequest(f.snapshot()!, f.person, f.person, id, { ...v, audience }); expect(r).not.toBeNull(); expect((await f.saveMany([r!])).ok).toBe(true); };
  /** Rounds until nothing is waiting for its read-back, and the queue has drained. */
  const publish = async () => {
    for (let i = 0; i < 5; i++) {
      const work = await publishRound(round);
      if (![...work.values()].includes('waiting-read-back')) break;
      await until(() => [...work.keys()].every((item) => { const s = shareOf(f, item); return !s || publisherView(f, item, s).readBack !== 'running'; }), 'read-back');
    }
    await until(async () => { await publisher.settled(); return true; });
    await publisher.settled();
  };
  return { w, session, f, audience, device, relay, round, share, publisher, addEvent, editEvent, publish, tick: (s: number) => { now += s; }, close: () => session.close() };
}
function shareOf(f: Fathom, item: string) { const st = f.snapshot()!.model.items.get(itemKey(f.person, item, 'cal.share'))?.result.state; return st && !st.tombstoned ? readCalShare(st.fields) : undefined; }
const kinds = (sent: Sent[], relay = RELAY_A) => sent.filter((s) => s.relay === relay).map((s) => s.kind);
function liveOn(relay: ReturnType<typeof fakeRelays>, url: string, sk: string, key: string): string[] {
  const pub = pcalPub(fromHex(sk));
  const meta = newestPcalMeta(pub, relay.stored.get(url) ?? [], (m) => m.d === pcalMetaD(pcalDKey(fromHex(sk))));
  return meta ? openPcalMeta(meta, fromHex(key))?.live ?? [] : [];
}

describe('private calendar publishing (spec 09 B.4)', () => {
  it('Share needs sync (mode 1 refuses); a share sets `shared` on the calendar in the same batch; the code reads back', async () => {
    const h = await setup();
    const shared = await createShare(h.share, CAL, [RELAY_A]);
    expect(shared.ok).toBe(true);
    if (!shared.ok) return;
    const snap = h.f.snapshot()!;
    expect(snap.model.items.get(itemKey(h.f.person, CAL, 'cal.calendar'))?.result.state?.fields.shared).toBe(true);
    const status = (await shareStatus(h.share, CAL))!;
    expect(status).toMatchObject({ state: 'on', n: 1, publisher: h.device, isPublisher: true, relays: [RELAY_A] });
    expect(parsePcalLink(status.code)).toMatchObject({ ok: true, link: { n: 1, relays: [RELAY_A] } });
    expect(await createShare(h.share, CAL, [RELAY_A])).toEqual({ ok: false, reason: 'already-shared' });
    expect(await createShare(h.share, CAL, [RELAY_C])).toEqual({ ok: false, reason: 'relays' });
    await h.close();
    const m1 = await setup([RELAY_A]);
    await m1.session.withHost(async (host) => {
      const previous = latestRecordEvent(host.fathom().snapshot()!)!;
      const record = await signRecord(host.signer, nextRecord(previous, { storage: { mode: 1 } }), m1.w.clock.nowSeconds() + 5);
      expect((await host.fathom().save(familyFact(record))).ok).toBe(true);
    });
    expect(await createShare(m1.share, CAL, [RELAY_A])).toEqual({ ok: false, reason: 'sync-off' });
    await m1.close();
  });

  it('create, edit and withdraw: entries first, the meta after, and the meta without the entry before its kind 5; only the share relays', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    await h.addEvent(EV2, values('Training'));
    const shared = await createShare(h.share, CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    expect(kinds(h.relay.sent)).toEqual([30871, 30871, 30872]);
    expect(h.relay.sent.every((s) => s.relay === RELAY_A)).toBe(true);
    expect(h.relay.grants()).toEqual([{ share: shared.item, pub: pcalPub(fromHex(shareOf(h.f, shared.item)!.sk)), relays: [RELAY_A] }]);
    // The read-back used the reader's filters only.
    expect(h.relay.reads.map((r) => r.filter.kinds[0])).toContain(30872);
    const s = shareOf(h.f, shared.item)!;
    expect(liveOn(h.relay, RELAY_A, s.sk, s.keys['1']!)).toHaveLength(2);
    // An edit: only the changed entry.
    h.relay.sent.length = 0; h.tick(60);
    await h.editEvent(EV1, values('Gala', { location: 'Pool' }));
    await h.publish();
    expect(kinds(h.relay.sent)).toEqual([30871]);
    const opened = openPcalEntry(verifyPcalEvent(h.relay.sent[0]!.event, pcalPub(fromHex(s.sk)))!, fromHex(s.keys['1']!))!;
    expect(opened).toMatchObject({ summary: 'Gala', location: 'Pool', rev: 2 });
    expect(JSON.stringify(opened)).not.toContain(h.audience);
    // Withdraw (moved out of the calendar): the meta without it first, then a kind 5 for its address.
    h.relay.sent.length = 0; h.tick(60);
    await h.editEvent(EV2, values('Training', { calendar: '' }));
    await h.publish();
    expect(kinds(h.relay.sent)).toEqual([30872, 5]);
    expect(liveOn(h.relay, RELAY_A, s.sk, s.keys['1']!)).toHaveLength(1);
    expect(h.relay.sent[1]!.event.tags[0]![1]!.startsWith('30871:')).toBe(true);
    await h.close();
  });

  it('a quick double edit: the newer replaces the queued one, and only it is sent', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare(h.share, CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    h.publisher.stop();
    h.relay.sent.length = 0;
    await h.editEvent(EV1, values('Gala one'));
    await publishRound(h.round);
    await h.editEvent(EV1, values('Gala two'));
    await publishRound(h.round);
    const again = attachCalendarTransport(h.f, { transport: h.relay.transport, live: () => true, timers: { schedule: () => () => {} } as never, nowSec: () => 1_800_000_100, onError: (e) => { throw e; } });
    again.kick(); await again.settled();
    expect(kinds(h.relay.sent)).toEqual([30871]);
    const s = shareOf(h.f, shared.item)!;
    expect(openPcalEntry(verifyPcalEvent(h.relay.sent[0]!.event, pcalPub(fromHex(s.sk)))!, fromHex(s.keys['1']!))?.summary).toBe('Gala two');
    await h.close();
  });

  it('a stale device does not publish under a lower n, and a new link refuses with "behind"', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare(h.share, CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    const s = shareOf(h.f, shared.item)!, sk = fromHex(s.sk);
    // Another device of the organiser's already published under n = 2.
    h.relay.inject(RELAY_A, signPcalMeta({ v: 1, title: 'Swimming', rev: 9, live: [] }, { sk, d: pcalMetaD(pcalDKey(sk)), n: 2, readKey: fromHex('44'.repeat(32)), createdAt: 1_800_000_000, rng: insecureSeededRng('other') }));
    await h.publish();
    expect(h.relay.sent).toEqual([]);
    expect((await publishRound(h.round)).get(shared.item)).toBe('behind');
    expect((await shareStatus(h.share, CAL))?.behind).toBe(true);
    expect(await newLink(h.share, shared.item)).toEqual({ ok: false, reason: 'behind' });
    await h.close();
  });

  it('a device that is not the publisher publishes nothing, and "Send from this device instead" reads back before it publishes', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare({ ...h.share, device: OTHER_DEVICE }, CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    expect(h.relay.sent).toEqual([]);
    expect(h.relay.reads).toEqual([]);
    expect((await shareStatus(h.share, CAL))).toMatchObject({ isPublisher: false, publisher: OTHER_DEVICE });
    expect(await stopSharing(h.share, shared.item)).toEqual({ ok: false, reason: 'not-publisher' });
    expect((await takeOverPublishing(h.share, shared.item)).ok).toBe(true);
    await h.publish();
    expect(h.relay.reads.length).toBeGreaterThan(0);
    expect(kinds(h.relay.sent)).toEqual([30871, 30872]);
    await h.close();
  });

  it('pauses when a share relay leaves the family relays, and a paused share contacts nothing', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare(h.share, CAL, [RELAY_B]);
    if (!shared.ok) throw new Error('not shared');
    await h.session.withHost(async (host) => {
      const previous = latestRecordEvent(host.fathom().snapshot()!)!;
      const record = await signRecord(host.signer, nextRecord(previous, { storage: { mode: 2, relays: [RELAY_A], media: [] } }), h.w.clock.nowSeconds() + 5);
      expect((await host.fathom().save(familyFact(record))).ok).toBe(true);
    });
    expect((await publishRound(h.round)).get(shared.item)).toBe('paused');
    expect(shareOf(h.f, shared.item)?.state).toBe('paused');
    // (The session's own task may have read the share back while it was on.) From here on nothing is contacted.
    await h.publisher.settled();
    h.relay.reads.length = 0; h.relay.sent.length = 0;
    await h.publish();
    expect(h.relay.sent).toEqual([]);
    expect(h.relay.reads).toEqual([]);
    expect(h.relay.grants()).toEqual([]);
    // A new link carries on, on the relays still among the family's (here none, so the family's first); it reads back before it publishes.
    expect((await newLink(h.share, shared.item)).ok).toBe(true);
    expect(shareOf(h.f, shared.item)).toMatchObject({ state: 'on', n: 2, relays: [RELAY_A] });
    await h.publish();
    expect(h.relay.reads.every((r) => r.relay === RELAY_A)).toBe(true);
    expect(kinds(h.relay.sent)).toEqual([30871, 30872]);
    await h.close();
  });

  it('the caps on save into a shared calendar, from the spec words', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    expect((await createShare(h.share, CAL, [RELAY_A])).ok).toBe(true);
    const snap = h.f.snapshot()!;
    const long = values('Long', { description: 'é'.repeat(9_000) }, h.audience);
    expect(shareCapRefusal(snap, h.f.person, h.f.person, EV2, { values: long }, TODAY)).toBe('calendar.share.tooLong');
    expect(shareCapRefusal(snap, h.f.person, h.f.person, EV2, { values: { ...long, calendar: '' } }, TODAY)).toBeNull();
    expect(shareCapRefusal(snap, h.f.person, h.f.person, EV2, { values: values('Short', {}, h.audience) }, TODAY)).toBeNull();
    await h.close();
  });

  it('every relay refusing is reported, and the last failure is kept for the Share screen', async () => {
    const h = await setup();
    h.relay.transport.beginCalendarPublication = fakeRelays(() => 'auth').transport.beginCalendarPublication;
    await h.addEvent(EV1, values('Gala'));
    if (!(await createShare(h.share, CAL, [RELAY_A, RELAY_B])).ok) throw new Error('not shared');
    await h.publish();
    const status = (await shareStatus(h.share, CAL))!;
    expect(status).toMatchObject({ allRefuse: true, lastError: 'auth-required', lastSent: null });
    await h.close();
  });

  it('a new link re-publishes everything under n+1 at the same addresses; the old code no longer opens the meta', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare(h.share, CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    const before = h.relay.sent.map((s) => readPcalTags(s.event)!.d);
    h.relay.sent.length = 0; h.tick(60);
    expect((await newLink(h.share, shared.item)).ok).toBe(true);
    await h.publish();
    const s = shareOf(h.f, shared.item)!;
    expect(s.n).toBe(2);
    expect(Object.keys(s.keys)).toEqual(['1', '2']);
    expect(h.relay.sent.map((x) => readPcalTags(x.event))).toEqual(before.map((d) => ({ d, n: 2 })));
    const meta = newestPcalMeta(pcalPub(fromHex(s.sk)), h.relay.stored.get(RELAY_A)!)!;
    expect(openPcalMeta(meta, fromHex(s.keys['1']!))).toBeUndefined();
    expect(openPcalMeta(meta, fromHex(s.keys['2']!))?.live).toHaveLength(1);
    await h.close();
  });

  it('stop: a stopped meta and a kind 5 for each entry (never the meta), state stopped and `shared` cleared', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    await h.addEvent(EV2, values('Training'));
    const shared = await createShare(h.share, CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    h.relay.sent.length = 0; h.tick(60);
    expect((await stopSharing(h.share, shared.item)).ok).toBe(true);
    const snap = h.f.snapshot()!;
    expect(shareOf(h.f, shared.item)?.state).toBe('stopped');
    expect(snap.model.items.get(itemKey(h.f.person, CAL, 'cal.calendar'))?.result.state?.fields.shared).toBeUndefined();
    await h.publish();
    expect(kinds(h.relay.sent)).toEqual([30872, 5, 5]);
    const s = shareOf(h.f, shared.item)!;
    expect(openPcalMeta(verifyPcalEvent(h.relay.sent[0]!.event, pcalPub(fromHex(s.sk)))!, fromHex(s.keys['1']!))).toMatchObject({ stopped: true, live: [] });
    expect(h.relay.sent.filter((x) => x.kind === 5).every((x) => x.event.tags[0]![1]!.startsWith('30871:'))).toBe(true);
    h.relay.sent.length = 0;
    await h.publish();
    expect(h.relay.sent).toEqual([]);
    await h.close();
  });

  it('a removed device of the owner marks a share compromised; the re-share is a new item and is never marked again; the old one sends its stopped meta and goes', async () => {
    const h = await setup();
    await h.addEvent(EV1, values('Gala'));
    const shared = await createShare(h.share, CAL, [RELAY_A]);
    if (!shared.ok) throw new Error('not shared');
    await h.publish();
    // A removal of another device of this person's, after the share was made (its fact's counter is above the share's).
    const removedDevice = 'cd'.repeat(32);
    const at = h.f.snapshot()!;
    const l = String(BigInt(at.ledger.facts.get(at.model.items.get(itemKey(h.f.person, shared.item, 'cal.share'))!.result.state!.creatorFactId)!.l) + 1n);
    const removed = (snap: Snapshot): Snapshot => {
      const factId = 'fa'.repeat(32);
      const devices = new Map(snap.ledger.devices); devices.set(removedDevice, { device: removedDevice, person: h.f.person, selfBound: false, bindingFactId: 'b', bindingL: '1', cut: '0', by: 'device', cuts: [{ cut: '0', by: 'device' }] });
      const facts = new Map(snap.ledger.facts); facts.set(factId, { ...[...snap.ledger.facts.values()][0]!, id: factId, author: h.device, l, content: { v: 1, l, type: 'device', item: deviceItemId(removedDevice), op: 'edit', set: { removal: { cut: '0' } } } });
      const items = new Map(snap.model.items); const key = itemKey(h.f.person, deviceItemId(removedDevice), 'device');
      items.set(key, { key, vaultOwner: h.f.person, item: deviceItemId(removedDevice), type: 'device', result: { state: { type: 'device', item: deviceItemId(removedDevice), fields: {}, creatorFactId: factId, createDevices: [], tombstoned: false, done: false, doneCites: [], factIds: [factId], lastL: l }, refused: [], held: [], ignored: [] } as never });
      return { ...snap, ledger: { ...snap.ledger, devices, facts }, model: { ...snap.model, items } };
    };
    const lost = new Proxy(h.f, { get: (t, p) => (p === 'snapshot' ? () => removed(t.snapshot()!) : Reflect.get(t, p, t)) as unknown }) as Fathom;
    expect(await markCompromisedOnDeviceRemoval(lost)).toBe(1);
    expect(shareOf(h.f, shared.item)?.state).toBe('compromised');
    expect(await markCompromisedOnDeviceRemoval(lost)).toBe(0);
    h.relay.sent.length = 0; h.tick(60);
    const oldPub = pcalPub(fromHex(shareOf(h.f, shared.item)!.sk));
    // Nothing goes out until the person confirms the re-share.
    await h.publish();
    expect(h.relay.sent).toEqual([]);
    const again = await reshareCompromised(h.share, shared.item);
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.item).not.toBe(shared.item);
    await h.publish();
    // The old key's stopped meta (and the deletion of its entry), and the new share's entry and meta.
    expect(h.relay.sent.filter((x) => x.event.pubkey === oldPub).map((x) => x.kind)).toEqual([30872, 5]);
    expect(h.relay.sent.filter((x) => x.event.pubkey !== oldPub).map((x) => x.kind)).toEqual([30871, 30872]);
    await h.publish();
    // The predecessor is tombstoned once its terminal publication is done: its keys leave the folded state.
    const old = h.f.snapshot()!.model.items.get(itemKey(h.f.person, shared.item, 'cal.share'))?.result.state;
    expect(old?.tombstoned).toBe(true);
    expect(old?.fields).toEqual({});
    // Another removal round never marks the re-share.
    expect(await markCompromisedOnDeviceRemoval(lost)).toBe(0);
    expect(shareOf(h.f, again.item)?.state).toBe('on');
    await h.close();
  });
});
