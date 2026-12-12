import { describe, expect, it } from 'vitest';
import { fromHex, toHex } from '../bytes';
import { insecureSeededRng } from '../ports';
import { emptyPcalRecord, pcalAgedOut, pcalCapRefusal, pcalCapsBroken, pcalDelivered, pcalEntryOf, pcalEventRefused, pcalMarkSent, pcalRefusedEntries, pcalRefused, planPcalPublish, readPcalRecord, type PcalPlanInput, type PcalPubRecord, type PcalSource } from './pcal-publish';
import { openPcalEntry, openPcalMeta, pcalDKey, pcalEntryD, pcalMetaD, pcalPub, verifyPcalEvent } from './pcal-wire';
import type { CalendarEvent } from './types';

// Spec 09 B.3–B.4, B.6: what the publisher signs and in which order, from the calendar's folded events and its own record.
const SK = '11'.repeat(32), KEY1 = '22'.repeat(32), KEY2 = '33'.repeat(32), PUB = pcalPub(fromHex(SK)), DKEY = pcalDKey(fromHex(SK));
const TODAY = '2026-12-09', NOW = 1_800_000_000;
const ITEM_A = 'a1'.repeat(16), ITEM_B = 'b2'.repeat(16);
const ev = (summary: string, extra: Partial<CalendarEvent> = {}): CalendarEvent => ({ eventId: 'x', summary, start: { date: '2026-12-20' }, status: 'confirmed', ...extra });
const src = (item: string, event: CalendarEvent): PcalSource => ({ item, event });
const RELAY_A = 'wss://a.example', RELAY_B = 'wss://b.example';
const base = (sources: PcalSource[], record?: PcalPubRecord, extra: Partial<PcalPlanInput> = {}): PcalPlanInput =>
  ({ sk: SK, n: 1, readKey: KEY1, title: 'Swimming', sources, record, relays: [RELAY_A], today: TODAY, now: NOW, rng: insecureSeededRng('pcal-publish'), ...extra });
const acceptAll = (plan: ReturnType<typeof planPcalPublish>, at = NOW, relay = RELAY_A): PcalPubRecord => plan.outgoing.reduce((r, o) => pcalMarkSent(r, o, relay, at), plan.record);
const metaOf = (plan: ReturnType<typeof planPcalPublish>, key = fromHex(KEY1)) => openPcalMeta(verifyPcalEvent(plan.outgoing.find((o) => o.kind === 30872)!.event, PUB)!, key);

describe('planPcalPublish', () => {
  it('creates: entries first, then the meta listing them', () => {
    const plan = planPcalPublish(base([src(ITEM_A, ev('Gala')), src(ITEM_B, ev('Training'))]));
    expect(plan.outgoing.map((o) => o.kind)).toEqual([30871, 30871, 30872]);
    expect(metaOf(plan)?.live).toEqual([pcalEntryD(DKEY, ITEM_A), pcalEntryD(DKEY, ITEM_B)].sort());
    const entry = openPcalEntry(verifyPcalEvent(plan.outgoing[0]!.event, PUB)!, fromHex(KEY1))!;
    expect(entry.rev).toBe(1);
    expect(Object.values(plan.record.entries).every((s) => s.to.length === 0)).toBe(true);
    expect(plan.outgoing.every((o) => o.relays.join() === RELAY_A)).toBe(true);
  });
  it('sends nothing again once a relay took it, and an unconfirmed one again with the same rev and created_at', () => {
    const first = planPcalPublish(base([src(ITEM_A, ev('Gala'))]));
    expect(planPcalPublish(base([src(ITEM_A, ev('Gala'))], acceptAll(first))).outgoing).toEqual([]);
    const again = planPcalPublish(base([src(ITEM_A, ev('Gala'))], first.record, { now: NOW + 50 }));
    expect(again.outgoing.map((o) => [o.kind, o.rev, o.event.created_at])).toEqual(first.outgoing.map((o) => [o.kind, o.rev, o.event.created_at]));
  });
  it('edits: only the changed entry, with a higher rev and created_at; the meta is unchanged when live and title are', () => {
    const record = acceptAll(planPcalPublish(base([src(ITEM_A, ev('Gala')), src(ITEM_B, ev('Training'))])));
    const plan = planPcalPublish(base([src(ITEM_A, ev('Gala', { location: 'Pool' })), src(ITEM_B, ev('Training'))], record));
    expect(plan.outgoing.map((o) => [o.kind, o.d])).toEqual([[30871, pcalEntryD(DKEY, ITEM_A)]]);
    expect(plan.outgoing[0]!.rev).toBe(2);
    expect(plan.outgoing[0]!.event.created_at).toBe(NOW + 1); // max(now, highest seen + 1)
  });
  it('a quick double edit: the second replaces the first under the same queue key, with a higher rev', () => {
    const record = acceptAll(planPcalPublish(base([src(ITEM_A, ev('Gala'))])));
    const one = planPcalPublish(base([src(ITEM_A, ev('Gala 1'))], record));
    const two = planPcalPublish(base([src(ITEM_A, ev('Gala 2'))], one.record));
    expect(two.outgoing[0]!.key).toBe(one.outgoing[0]!.key);
    expect(two.outgoing[0]!.rev).toBeGreaterThan(one.outgoing[0]!.rev);
    expect(two.outgoing[0]!.event.created_at).toBeGreaterThan(one.outgoing[0]!.event.created_at);
  });
  it('withdraws: the meta without the entry first, then a kind 5 for the entry address only, at or after its created_at', () => {
    const record = acceptAll(planPcalPublish(base([src(ITEM_A, ev('Gala')), src(ITEM_B, ev('Training'))])));
    const plan = planPcalPublish(base([src(ITEM_B, ev('Training'))], record));
    expect(plan.outgoing.map((o) => o.kind)).toEqual([30872, 5]);
    expect(metaOf(plan)?.live).toEqual([pcalEntryD(DKEY, ITEM_B)]);
    const deletion = plan.outgoing[1]!.event;
    expect(deletion.tags).toEqual([['a', `30871:${PUB}:${pcalEntryD(DKEY, ITEM_A)}`], ['k', '30871']]);
    expect(deletion.created_at).toBeGreaterThan(record.entries[pcalEntryD(DKEY, ITEM_A)]!.at);
    // A re-added entry outranks its own deletion.
    const back = planPcalPublish(base([src(ITEM_A, ev('Gala')), src(ITEM_B, ev('Training'))], acceptAll(plan)));
    expect(back.outgoing[0]!.event.created_at).toBeGreaterThan(deletion.created_at);
  });
  it('ages out an entry whose end is more than 30 days past', () => {
    const old = ev('Old', { start: { date: '2026-11-01' }, end: { date: '2026-11-08' } });
    expect(pcalAgedOut(old, TODAY)).toBe(true);
    expect(pcalAgedOut(ev('Recent', { start: { date: '2026-11-15' } }), TODAY)).toBe(false);
    expect(pcalAgedOut(ev('Weekly', { start: { date: '2025-01-01' }, rrule: 'FREQ=WEEKLY' }), TODAY)).toBe(false);
    expect(pcalAgedOut(ev('Ended', { start: { date: '2025-01-01' }, rrule: 'FREQ=WEEKLY;COUNT=3' }), TODAY)).toBe(true);
    expect(pcalAgedOut(ev('Until', { start: { date: '2025-01-01' }, rrule: 'FREQ=WEEKLY;UNTIL=20261201' }), TODAY)).toBe(false);
    const record = acceptAll(planPcalPublish(base([src(ITEM_A, ev('Old', { start: { date: '2026-11-20' } }))], undefined, { today: '2026-11-25' })));
    const plan = planPcalPublish(base([src(ITEM_A, ev('Old', { start: { date: '2026-11-20' } }))], record, { today: '2027-01-15' }));
    expect(plan.outgoing.map((o) => o.kind)).toEqual([30872, 5]);
  });
  it('a new code (n+1) re-publishes every live entry and the meta under it, at the same addresses', () => {
    const first = planPcalPublish(base([src(ITEM_A, ev('Gala'))]));
    const plan = planPcalPublish(base([src(ITEM_A, ev('Gala'))], acceptAll(first), { n: 2, readKey: KEY2 }));
    expect(plan.outgoing.map((o) => [o.kind, o.d])).toEqual(first.outgoing.map((o) => [o.kind, o.d]));
    expect(plan.outgoing.every((o) => o.event.tags[1]![1] === '2')).toBe(true);
    expect(metaOf(plan, fromHex(KEY2))?.live).toEqual([pcalEntryD(DKEY, ITEM_A)]);
  });
  it('stop: a stopped meta with nothing live, then a kind 5 for every entry, never for the meta', () => {
    const record = acceptAll(planPcalPublish(base([src(ITEM_A, ev('Gala')), src(ITEM_B, ev('Training'))])));
    const plan = planPcalPublish(base([src(ITEM_A, ev('Gala'))], record, { mode: 'stop' }));
    expect(plan.outgoing.map((o) => o.kind)).toEqual([30872, 5, 5]);
    expect(metaOf(plan)).toMatchObject({ stopped: true, live: [] });
    expect(plan.outgoing.filter((o) => o.kind === 5).every((o) => o.event.tags[0]![1]!.startsWith('30871:'))).toBe(true);
    expect(plan.outgoing.some((o) => o.kind === 5 && o.d === pcalMetaD(DKEY))).toBe(false);
    expect(plan.record.stopped).toBe(true);
    expect(planPcalPublish(base([], acceptAll(plan), { mode: 'stop' })).outgoing).toEqual([]);
  });
  it('created_at follows the highest value the read-back saw', () => {
    const d = pcalEntryD(DKEY, ITEM_A);
    const plan = planPcalPublish(base([src(ITEM_A, ev('Gala'))], undefined, { seen: new Map([[d, NOW + 500], [pcalMetaD(DKEY), NOW + 900]]) }));
    expect(plan.outgoing[0]!.event.created_at).toBe(NOW + 501);
    expect(plan.outgoing[1]!.event.created_at).toBe(NOW + 901);
  });
  it('never puts the audience, participants, reminders, calendar or item id in an entry', () => {
    const entry = pcalEntryOf({ ...ev('Gala'), participants: ['p'], reminders: [10], rrule: 'FREQ=WEEKLY', overrides: [{ recurrenceId: '2026-12-27', summary: 'Moved', participants: ['q'], reminders: [5] }] });
    expect(Object.keys(entry).sort()).toEqual(['overrides', 'rrule', 'start', 'status', 'summary', 'v']);
    expect(entry.overrides).toEqual([{ recurrenceId: '2026-12-27', summary: 'Moved' }]);
    const plan = planPcalPublish(base([src(ITEM_A, ev('Gala'))]));
    expect(JSON.stringify(plan.outgoing.map((o) => o.event))).not.toContain(ITEM_A);
  });
  it('keeps at most 64 overrides, dropping the oldest first', () => {
    const overrides = Array.from({ length: 70 }, (_, i) => ({ recurrenceId: `2027-01-${String((i % 28) + 1).padStart(2, '0')}`.replace('2027-01', `20${27 + Math.floor(i / 28)}-01`), summary: `o${i}` }));
    const entry = pcalEntryOf({ ...ev('Weekly'), rrule: 'FREQ=DAILY', overrides });
    expect(entry.overrides).toHaveLength(64);
    expect(entry.overrides![0]!.recurrenceId > overrides.map((o) => o.recurrenceId).sort()[5]!).toBe(true);
  });
  it('M1: delivery is per relay; one relay taking an event leaves it owed to the other, and only to it', () => {
    const relays = [RELAY_A, RELAY_B];
    const first = planPcalPublish(base([src(ITEM_A, ev('Gala'))], undefined, { relays }));
    const onA = acceptAll(first, NOW, RELAY_A);
    expect(pcalDelivered(onA, relays)).toBe(false);
    const again = planPcalPublish(base([src(ITEM_A, ev('Gala'))], onA, { relays, now: NOW + 50 }));
    expect(again.outgoing.map((o) => [o.kind, o.relays, o.rev, o.event.created_at])).toEqual(first.outgoing.map((o) => [o.kind, [RELAY_B], o.rev, o.event.created_at]));
    expect(again.changed).toBe(false);
    expect(pcalDelivered(acceptAll(again, NOW, RELAY_B), relays)).toBe(true);
  });
  it('M2: a relay that refuses for good owes nothing; a version already queued for a relay is not signed again', () => {
    const relays = [RELAY_A, RELAY_B];
    const first = planPcalPublish(base([src(ITEM_A, ev('Gala'))], undefined, { relays }));
    const refused = pcalRefused(acceptAll(first, NOW, RELAY_A), RELAY_B, 'blocked');
    expect(pcalDelivered(refused, relays)).toBe(true);
    expect(planPcalPublish(base([src(ITEM_A, ev('Gala'))], refused, { relays })).outgoing).toEqual([]);
    const queued = planPcalPublish(base([src(ITEM_A, ev('Gala'))], first.record, { relays, queued: () => new Set(relays) }));
    expect(queued).toMatchObject({ outgoing: [], changed: false });
    // A new event while every relay refuses: recorded, sent nowhere.
    const none = planPcalPublish(base([src(ITEM_A, ev('Gala')), src(ITEM_B, ev('New'))], pcalRefused(refused, RELAY_A, 'restricted'), { relays }));
    expect(none.outgoing).toEqual([]);
    expect(none.changed).toBe(true);
  });
  it('M4: Stop under a higher n (a thief\'s) is sealed with the held key and tagged with that n', () => {
    const record = acceptAll(planPcalPublish(base([src(ITEM_A, ev('Gala'))])));
    const plan = planPcalPublish(base([], record, { mode: 'stop', n: 999, seen: new Map([[pcalMetaD(DKEY), NOW + 400]]) }));
    const meta = plan.outgoing.find((o) => o.kind === 30872)!;
    expect(meta.event.tags).toContainEqual(['n', '999']);
    expect(meta.event.created_at).toBe(NOW + 401);
    expect(openPcalMeta(verifyPcalEvent(meta.event, PUB)!, fromHex(KEY1))).toMatchObject({ stopped: true });
  });
  it('m2: Stop also deletes the entries the read-back found that the record never held, and never the meta', () => {
    const other = pcalEntryD(DKEY, ITEM_B);
    const plan = planPcalPublish(base([], undefined, { mode: 'stop', seen: new Map([[other, NOW - 5], [pcalMetaD(DKEY), NOW - 5]]) }));
    expect(plan.outgoing.map((o) => [o.kind, o.d])).toEqual([[30872, pcalMetaD(DKEY)], [5, other]]);
  });
  it('never publishes a copy of a followed calendar\'s event, does not count it as skipped, and withdraws one sent before it became a copy', () => {
    const copy = (item: string, event: CalendarEvent): PcalSource => ({ item, event, copied: true });
    const plan = planPcalPublish(base([src(ITEM_A, ev('Gala')), copy(ITEM_B, ev('Club night'))]));
    expect(plan.outgoing.map((o) => [o.kind, o.d])).toEqual([[30871, pcalEntryD(DKEY, ITEM_A)], [30872, pcalMetaD(DKEY)]]);
    expect(metaOf(plan)?.live).toEqual([pcalEntryD(DKEY, ITEM_A)]);
    expect(plan.skipped).toEqual([]);
    expect(Object.keys(plan.record.entries)).toEqual([pcalEntryD(DKEY, ITEM_A)]);
    // An event already sent that is adopted as a copy (it gains `source`) leaves the meta, and its address gets a kind 5.
    const record = acceptAll(planPcalPublish(base([src(ITEM_A, ev('Gala')), src(ITEM_B, ev('Club night'))])));
    const after = planPcalPublish(base([src(ITEM_A, ev('Gala')), copy(ITEM_B, ev('Club night'))], record));
    expect(after.outgoing.map((o) => [o.kind, o.d])).toEqual([[30872, pcalMetaD(DKEY)], [5, pcalEntryD(DKEY, ITEM_B)]]);
    expect(metaOf(after)?.live).toEqual([pcalEntryD(DKEY, ITEM_A)]);
  });
  it('the record round-trips and refuses damage', () => {
    const plan = planPcalPublish(base([src(ITEM_A, ev('Gala'))]));
    expect(readPcalRecord(JSON.stringify(plan.record))).toEqual(plan.record);
    const refused = pcalRefused(acceptAll(plan), RELAY_B, 'auth-required');
    expect(readPcalRecord(JSON.stringify(refused))).toEqual(refused);
    expect(readPcalRecord(JSON.stringify({ ...refused, refusing: { [RELAY_B]: 'tired' } }))).toBeUndefined();
    // A record of the first format (one `ok` for every relay) starts afresh.
    expect(readPcalRecord(JSON.stringify({ v: 1, pub: PUB, n: 1, entries: {}, meta: null }))).toBeUndefined();
    expect(readPcalRecord('{')).toBeUndefined();
    expect(readPcalRecord(JSON.stringify({ ...emptyPcalRecord(PUB, 1), entries: { nope: {} } }))).toBeUndefined();
  });
  it('a version one relay refuses for good (Minor 2) is owed to it no more, round-trips, and a new version is owed again', () => {
    const both = { relays: [RELAY_A, RELAY_B] };
    const plan = planPcalPublish(base([src(ITEM_A, ev('Gala'))], undefined, both));
    const entry = plan.outgoing.find((o) => o.kind === 30871)!;
    let record = pcalMarkSent(plan.record, entry, RELAY_A, NOW);
    record = pcalEventRefused(record, entry, RELAY_B);
    record = pcalMarkSent(pcalMarkSent(record, plan.outgoing.find((o) => o.kind === 30872)!, RELAY_A, NOW), plan.outgoing.find((o) => o.kind === 30872)!, RELAY_B, NOW);
    expect(pcalDelivered(record, [RELAY_A, RELAY_B])).toBe(true);
    expect(readPcalRecord(JSON.stringify(record))).toEqual(record);
    const next = planPcalPublish(base([src(ITEM_A, ev('Gala', { location: 'Pool' }))], record, both));
    expect(next.outgoing.find((o) => o.kind === 30871)?.relays).toEqual([RELAY_A, RELAY_B]);
    expect(readPcalRecord(JSON.stringify({ ...record, floor: { at: -1, rev: 0 } }))).toBeUndefined();
  });
});

describe('pcalRefusedEntries: the lasting refusal line of the Share screen', () => {
  const both = { relays: [RELAY_A, RELAY_B] };
  const refusedByB = () => {
    const plan = planPcalPublish(base([src(ITEM_A, ev('Gala')), src(ITEM_B, ev('Club night'))], undefined, both));
    const entries = plan.outgoing.filter((o) => o.kind === 30871);
    let record = plan.record;
    for (const entry of entries) record = pcalMarkSent(record, entry, RELAY_A, NOW);
    record = pcalEventRefused(record, entries[0]!, RELAY_B);
    return { record, entries };
  };
  it('counts the live entries each share relay refuses, and keeps counting while the other relay and the other entry are taken', () => {
    const { record, entries } = refusedByB();
    expect(pcalRefusedEntries(record, [RELAY_A, RELAY_B])).toEqual([{ relay: RELAY_B, count: 1 }]);
    const later = pcalMarkSent(record, entries[1]!, RELAY_B, NOW + 60);
    expect(later.lastError).toBeUndefined();
    expect(pcalRefusedEntries(later, [RELAY_A, RELAY_B])).toEqual([{ relay: RELAY_B, count: 1 }]);
    expect(pcalRefusedEntries(emptyPcalRecord(PUB, 1), [RELAY_A, RELAY_B])).toEqual([]);
  });
  it('clears when the entry is changed or withdrawn, and when the relay is no longer one of the share\'s or refuses the whole share', () => {
    const { record } = refusedByB();
    const changed = planPcalPublish(base([src(ITEM_A, ev('Gala', { location: 'Pool' })), src(ITEM_B, ev('Club night'))], record, both)).record;
    expect(pcalRefusedEntries(changed, [RELAY_A, RELAY_B])).toEqual([]);
    const withdrawn = planPcalPublish(base([src(ITEM_B, ev('Club night'))], record, both)).record;
    expect(pcalRefusedEntries(withdrawn, [RELAY_A, RELAY_B])).toEqual([]);
    expect(pcalRefusedEntries(record, [RELAY_A])).toEqual([]);
    expect(pcalRefusedEntries(pcalRefused(record, RELAY_B, 'auth-required'), [RELAY_A, RELAY_B])).toEqual([]);
  });
  it('a refused withdrawal (a kind 5 on a gone entry) is not counted: only live entries are', () => {
    const { record } = refusedByB();
    const withdrawn = planPcalPublish(base([src(ITEM_B, ev('Club night'))], record, both));
    const deletion = withdrawn.outgoing.find((o) => o.kind === 5)!;
    expect(deletion).toBeDefined();
    // The relay refuses the deletion itself: the entry (gone) now names it in `no`, as a live one would.
    const refused = pcalEventRefused(withdrawn.record, deletion, RELAY_B);
    expect(Object.values(refused.entries).some((sent) => sent.gone === true && sent.no?.includes(RELAY_B))).toBe(true);
    expect(pcalRefusedEntries(refused, [RELAY_A, RELAY_B])).toEqual([]);
  });
  it('a new link starts every entry afresh, so it clears too', () => {
    const { record } = refusedByB();
    const renewed = planPcalPublish({ ...base([src(ITEM_A, ev('Gala')), src(ITEM_B, ev('Club night'))], record, both), n: 2 }).record;
    expect(pcalRefusedEntries(renewed, [RELAY_A, RELAY_B])).toEqual([]);
  });
});

describe('pcalCapRefusal (M-5)', () => {
  it('refuses an entry over 16 KiB', () => {
    const long = ev('Long', { description: 'x'.repeat(9000) + 'é'.repeat(4000) });
    expect(pcalCapRefusal([src(ITEM_A, long)], ITEM_A, TODAY)).toBe('too-long');
    expect(pcalCapRefusal([src(ITEM_A, ev('Short'))], ITEM_A, TODAY)).toBeNull();
  });
  it('refuses the 257th live entry, and aged-out entries do not count', () => {
    const many = Array.from({ length: 256 }, (_, i) => src(toHex(new Uint8Array(16).fill(i)), ev(`E${i}`)));
    expect(pcalCapRefusal(many, many[0]!.item, TODAY)).toBeNull();
    expect(pcalCapRefusal([...many, src(ITEM_A, ev('One more'))], ITEM_A, TODAY)).toBe('full');
    expect(pcalCapRefusal([...many, src(ITEM_A, ev('Old', { start: { date: '2026-01-01' } }))], ITEM_A, TODAY)).toBeNull();
  });
  it('m3: a calendar already over the caps refuses only a save that raises the count or the total', () => {
    const over = Array.from({ length: 257 }, (_, i) => src(i.toString(16).padStart(32, '0'), ev(`E${i}`, { description: 'd'.repeat(20) })));
    const shorter = src(over[0]!.item, ev('E0'));
    expect(pcalCapRefusal([shorter, ...over.slice(1)], shorter.item, TODAY, over[0]!)).toBeNull();
    expect(pcalCapRefusal([...over, src(ITEM_A, ev('New'))], ITEM_A, TODAY, null)).toBe('full');
    const longer = src(over[0]!.item, ev('E0', { description: 'd'.repeat(40) }));
    expect(pcalCapRefusal([longer, ...over.slice(1)], longer.item, TODAY, over[0]!)).toBe('full');
  });
  it('m4: the size is measured with the largest rev, as the publisher may sign it', () => {
    const size = (e: CalendarEvent) => new TextEncoder().encode(JSON.stringify({ ...pcalEntryOf(e), rev: 0 })).byteLength;
    const pad = 16 * 1024 - size(ev('Edge', { description: '' }));
    const edge = ev('Edge', { description: 'x'.repeat(pad) });
    expect(size(edge)).toBe(16 * 1024);
    expect(pcalCapRefusal([src(ITEM_A, edge)], ITEM_A, TODAY)).toBe('too-long');
  });
  it('copies of followed calendars\' events count for none of the caps, and saving one is never refused', () => {
    const long = ev('Long', { description: 'x'.repeat(9000) + 'é'.repeat(4000) });
    const copiedLong: PcalSource = { item: ITEM_A, event: long, copied: true };
    expect(pcalCapRefusal([copiedLong], ITEM_A, TODAY)).toBeNull();
    expect(pcalCapsBroken([copiedLong], TODAY)).toBeNull();
    expect(pcalCapsBroken([src(ITEM_A, long)], TODAY)).toBe('too-long');
    const many = Array.from({ length: 256 }, (_, i) => src(toHex(new Uint8Array(16).fill(i)), ev(`E${i}`)));
    const copies = Array.from({ length: 10 }, (_, i): PcalSource => ({ item: toHex(new Uint8Array(16).fill(255 - i)).replace(/^../, 'ee'), event: ev(`C${i}`), copied: true }));
    expect(pcalCapsBroken([...many, ...copies], TODAY)).toBeNull();
    expect(pcalCapRefusal([...many, ...copies], copies[0]!.item, TODAY)).toBeNull();
    expect(pcalCapRefusal([...many, src(ITEM_A, ev('One more'))], ITEM_A, TODAY)).toBe('full');
    expect(pcalCapRefusal([...many, { item: ITEM_A, event: ev('A copy'), copied: true }], ITEM_A, TODAY)).toBeNull();
  });
  it('refuses past 2 MiB in all', () => {
    const big = Array.from({ length: 200 }, (_, i) => src(toHex(new Uint8Array(16).fill(i)), ev(`E${i}`, { description: 'y'.repeat(10_000), location: 'z'.repeat(1000) })));
    expect(pcalCapRefusal(big, big[0]!.item, TODAY)).toBe('full');
    expect(pcalCapRefusal(big.slice(0, 150), big[0]!.item, TODAY)).toBeNull();
  });
});
