import { expect, it, vi } from 'vitest';
import { finalizeEvent } from 'nostr-tools/pure';
import { scenario } from '../../../../test/fixtures/scenario';
import { toBase64 } from '../../core/bytes';
import { NOTICE_BYTES } from '../../core/events/notice-shape';
import { wireJson } from '../../core/events/wire';
import { pcalPub, signPcalDeletion, signPcalEntry, signPcalEvent, signPcalMeta, type PcalEntry } from '../../core/calendar/pcal-wire';
import type { SignedEvent } from '../../core/ports';
import { createSyncWorkerService } from './sync-worker-service';
import { parseHostSyncMessage, parseWorkerSyncMessage } from './sync-worker-protocol';

// Spec 09 B.4 and B.8: the calendar role's allowlist lives in the Worker. Only a granted calendar key's 30871/30872 (exactly `d` and `n`) and the entry's kind 5 go on
// the calendar connection, only to that grant's relays that are also configured, and the device connection never carries them.
const scope = { protocol: 5 as const, instance: 'cd'.repeat(16), revision: 'record-1', build: 'fixture-build' };
const endpoint = 'wss://relay.fixture.example', second = 'wss://second.fixture.example', unconfigured = 'wss://elsewhere.fixture.example';
const flush = async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); };
const SK = new Uint8Array(32).fill(0x07), OTHER = new Uint8Array(32).fill(0x09);
const PUB = pcalPub(SK), OTHER_PUB = pcalPub(OTHER);
const READ = new Uint8Array(32).fill(0x11), D = 'cd'.repeat(16), SHARE = 'a1'.repeat(16), OTHER_SHARE = 'b2'.repeat(16);
const rng = { bytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };
const ENTRY: PcalEntry = { v: 1, summary: 'Swim', start: { date: '2026-12-12', time: '10:00', tz: 'Europe/London' }, status: 'confirmed', rev: 1 };
const args = (sk = SK) => ({ sk, d: D, n: 1, readKey: READ, createdAt: 1_800_000_000, rng });
const payload = (event: SignedEvent) => ({ eventId: event.id, wire: wireJson(event) });
const entry = (sk = SK) => payload(signPcalEntry(ENTRY, args(sk)));
const meta = () => payload(signPcalMeta({ v: 1, title: 'Park', rev: 1, live: [D] }, args()));
const deletion = () => payload(signPcalDeletion({ sk: SK, d: D, createdAt: 1_800_000_001 }));
const signed = (kind: number, tags: string[][], content = '', sk = SK) => payload(finalizeEvent({ kind, created_at: 1_800_000_000, tags, content }, sk));
const fact = () => { const s = scenario(); s.standardFamily(); return payload(s.events[0]!); };
const metaFilter = { kinds: [30872], authors: [PUB], limit: 4 };
const entryFilter = { kinds: [30871], authors: [PUB], '#d': [D], limit: 512 };

function harness(outcome: unknown = { kind: 'accepted' }, relays = [endpoint, second]) {
  const ok = () => ({ result: Promise.resolve(outcome), settled: Promise.resolve() });
  const beginSend = vi.fn(ok), beginIdentityPublication = vi.fn(ok);
  const beginCalendarPublication = vi.fn((_input: unknown, _signal: AbortSignal, ..._rest: unknown[]) => ok());
  const calendarRead = vi.fn((_input: { endpoint: string; filter: unknown }, _signal: AbortSignal) => ({
    result: Promise.resolve({ stop: 'eose', events: ['{"fixture":"wire"}'] }), settled: Promise.resolve(), cancel: vi.fn() }));
  const post = vi.fn(), send = vi.fn(async () => ({ kind: 'accepted' as const }));
  const binding = { beginSend, beginIdentityPublication, beginCalendarPublication, calendarRead, send, pause() {}, async close() {}, subscribeConnection: () => () => {} };
  const service = createSyncWorkerService({ build: scope.build, post, binding: () => binding as never });
  service.receive({ type: 'init', scope, relays, media: [] });
  const messages = () => post.mock.calls.map(([m]) => m);
  const results = () => messages().filter(m => m.type === 'publication-result' || m.type === 'result');
  const grant = (grants: unknown = [{ share: SHARE, pub: PUB, relays: [endpoint] }], view = 'view-1') => service.receive({ type: 'calendar-grants', scope, view, grants });
  const publish = async (body: { eventId: string; wire: string }, target = endpoint, type = 'publish-calendar', request = 'calendar-1') => {
    service.receive({ type, scope, request, endpoint: target, ...body }); await flush();
  };
  return { beginSend, beginIdentityPublication, beginCalendarPublication, calendarRead, send, service, post, messages, results, grant, publish };
}

it('captures the closed calendar messages: grants, a publication, the two reader filters and the read result', () => {
  const grants = { type: 'calendar-grants', scope, view: 'view-1', grants: [{ share: SHARE, pub: PUB, relays: [endpoint, second] }] };
  expect(parseHostSyncMessage(grants)).toEqual(grants);
  expect(parseHostSyncMessage({ ...grants, grants: [] })).not.toBeNull();
  const g = (extra: Record<string, unknown> = {}) => ({ share: SHARE, pub: PUB, relays: [endpoint], ...extra });
  for (const bad of [[g({ relays: [] })], [g({ relays: [endpoint, endpoint] })], [g({ relays: [endpoint, second, 'wss://3.example', 'wss://4.example'] })],
    [g({ pub: PUB.toUpperCase() })], [g(), g({ share: OTHER_SHARE, relays: [second] })], [g(), g({ pub: OTHER_PUB })], [g({ extra: 1 })], [{ pub: PUB, relays: [endpoint] }], [g({ share: 'ab' })],
    Array.from({ length: 33 }, (_, i) => ({ share: i.toString(16).padStart(32, '0'), pub: i.toString(16).padStart(64, '0'), relays: [endpoint] }))]) expect(parseHostSyncMessage({ ...grants, grants: bad })).toBeNull();
  // M6: a grant names its share, and comes from a view.
  const { view: _view, ...noView } = grants;
  expect(parseHostSyncMessage(noView)).toBeNull();
  const protect = { type: 'calendar-protect', scope, keys: [PUB] };
  expect(parseHostSyncMessage(protect)).toEqual(protect);
  for (const keys of [[], [PUB.toUpperCase()], Array.from({ length: 9 }, () => PUB)]) expect(parseHostSyncMessage({ ...protect, keys })).toBeNull();
  const publication = { type: 'publish-calendar', scope, request: 'calendar-1', endpoint, ...entry() };
  expect(parseHostSyncMessage(publication)).toEqual(publication);
  expect(parseHostSyncMessage({ ...publication, extra: true })).toBeNull();
  for (const filter of [metaFilter, entryFilter]) expect(parseHostSyncMessage({ type: 'calendar-read-start', scope, request: 'read-1', endpoint, filter })).not.toBeNull();
  for (const filter of [{ ...metaFilter, limit: 5 }, { ...metaFilter, '#d': [D] }, { ...metaFilter, authors: [PUB, OTHER_PUB] }, { ...entryFilter, limit: 4 }, { ...entryFilter, '#d': [] },
    { ...entryFilter, '#d': [D, D] }, { ...entryFilter, '#d': ['ab'.repeat(32)] }, { ...entryFilter, '#d': Array.from({ length: 257 }, (_, i) => i.toString(16).padStart(32, '0')) },
    { ...entryFilter, kinds: [30872] }, { ...entryFilter, since: 1 }, { kinds: [4460], authors: [PUB], limit: 4 }])
    expect(parseHostSyncMessage({ type: 'calendar-read-start', scope, request: 'read-1', endpoint, filter })).toBeNull();
  const result = { type: 'calendar-read-result', scope, request: 'read-1', stop: 'eose', events: ['{}'] };
  expect(parseWorkerSyncMessage(result)).toEqual(result);
  expect(parseWorkerSyncMessage({ ...result, stop: 'done' })).toBeNull();
  expect(parseWorkerSyncMessage({ ...result, events: Array.from({ length: 513 }, () => '{}') })).toBeNull();
  expect(parseWorkerSyncMessage({ ...result, events: ['x'.repeat(4 * 1024 * 1024 + 1)] })).toBeNull();
});

it.each([
  ['an entry (30871)', entry],
  ['the meta (30872)', meta],
  ['the entry\'s kind 5', deletion],
])('publishes %s on the calendar role only, with no AUTH callback', async (_name, body) => {
  const h = harness(); h.grant();
  await h.publish(body());
  expect(h.beginSend).not.toHaveBeenCalled(); expect(h.beginIdentityPublication).not.toHaveBeenCalled(); expect(h.send).not.toHaveBeenCalled();
  expect(h.beginCalendarPublication).toHaveBeenCalledOnce();
  expect(h.beginCalendarPublication.mock.calls[0]!.length).toBe(2);
  expect(h.results()).toEqual([{ type: 'publication-result', scope, request: 'calendar-1', outcome: { kind: 'accepted' } }]);
  expect(h.messages().at(-1)).toEqual({ type: 'publication-settled', scope, request: 'calendar-1' });
  await h.service.close();
});

it('reports a relay that demands AUTH on the calendar socket as authorization-unavailable (not sent)', async () => {
  const h = harness({ kind: 'unavailable', reason: 'authentication-required' }); h.grant();
  await h.publish(entry());
  expect(h.results()[0]).toMatchObject({ outcome: { kind: 'unavailable', reason: 'authorization-unavailable' } });
  await h.service.close();
});

it.each([
  ['anything before grants arrive', (h: ReturnType<typeof harness>) => h.publish(entry())],
  ['a fact (4460) on the calendar role', async (h: ReturnType<typeof harness>) => { h.grant(); await h.publish(fact()); }],
  ['an event signed by a key that is not granted', async (h: ReturnType<typeof harness>) => { h.grant(); await h.publish(entry(OTHER)); }],
  ['a relay outside the grant, though configured', async (h: ReturnType<typeof harness>) => { h.grant(); await h.publish(entry(), second); }],
  ['a relay in the grant but not configured', async (h: ReturnType<typeof harness>) => { h.grant([{ share: SHARE, pub: PUB, relays: [endpoint, unconfigured] }]); await h.publish(entry(), unconfigured); }],
  ['a kind 5 naming another key\'s entry', async (h: ReturnType<typeof harness>) => { h.grant(); await h.publish(signed(5, [['a', `30871:${OTHER_PUB}:${D}`], ['k', '30871']])); }],
  ['a kind 5 naming the meta kind', async (h: ReturnType<typeof harness>) => { h.grant(); await h.publish(signed(5, [['a', `30872:${PUB}:${D}`], ['k', '30872']])); }],
  ['a kind 5 with content', async (h: ReturnType<typeof harness>) => { h.grant(); await h.publish(signed(5, [['a', `30871:${PUB}:${D}`], ['k', '30871']], 'why')); }],
  ['a kind 5 with its tags in the other order', async (h: ReturnType<typeof harness>) => { h.grant(); await h.publish(signed(5, [['k', '30871'], ['a', `30871:${PUB}:${D}`]])); }],
  ['an entry with an extra tag', async (h: ReturnType<typeof harness>) => { h.grant(); await h.publish(signed(30871, [['d', D], ['n', '1'], ['p', OTHER_PUB]], 'c2VhbGVk')); }],
  ['an entry with no n tag', async (h: ReturnType<typeof harness>) => { h.grant(); await h.publish(signed(30871, [['d', D]], 'c2VhbGVk')); }],
  ['a gift wrap', async (h: ReturnType<typeof harness>) => { h.grant(); await h.publish(signed(1059, [['p', OTHER_PUB]], 'ciphertext')); }],
  ['an entry whose grant was withdrawn', async (h: ReturnType<typeof harness>) => { h.grant(); h.grant([]); await h.publish(entry()); }],
])('refuses %s', async (_name, run) => {
  const h = harness();
  await run(h);
  expect(h.beginCalendarPublication).not.toHaveBeenCalled(); expect(h.beginSend).not.toHaveBeenCalled(); expect(h.send).not.toHaveBeenCalled();
  expect(h.results()).toEqual([{ type: 'publication-result', scope, request: 'calendar-1', outcome: { kind: 'error', code: 'protocol' } }]);
  expect(h.messages().at(-1)).toEqual({ type: 'publication-settled', scope, request: 'calendar-1' });
  await h.service.close();
});

it.each([
  ['an entry', entry], ['the meta', meta], ['the entry\'s kind 5', deletion],
  ['a 30871 signed by any key', () => payload(signPcalEvent(30871, JSON.stringify(ENTRY), args(OTHER)))],
])('never carries %s on the device connection, publish or publish-owned, granted or not', async (_name, body) => {
  for (const type of ['publish', 'publish-owned']) {
    const h = harness(); h.grant([{ share: SHARE, pub: PUB, relays: [endpoint] }, { share: OTHER_SHARE, pub: OTHER_PUB, relays: [endpoint] }]);
    await h.publish(body(), endpoint, type);
    expect(h.send).not.toHaveBeenCalled(); expect(h.beginSend).not.toHaveBeenCalled(); expect(h.beginCalendarPublication).not.toHaveBeenCalled();
    expect(h.results()[0]).toMatchObject({ outcome: { kind: 'error', code: 'protocol' } });
    await h.service.close();
  }
});

it('reads a granted key on its grant\'s configured relay with the reader\'s filter, answering once, and counts a read until its socket has retired', async () => {
  const h = harness(); h.grant();
  const retire: (() => void)[] = [];
  h.calendarRead.mockImplementation(() => ({ result: Promise.resolve({ stop: 'eose', events: ['{"fixture":"wire"}'] }), settled: new Promise<void>(yes => { retire.push(yes); }), cancel: vi.fn() }));
  h.service.receive({ type: 'calendar-read-start', scope, request: 'read-1', endpoint, filter: entryFilter }); await flush();
  expect(h.calendarRead).toHaveBeenCalledOnce();
  expect(h.calendarRead.mock.calls[0]![0]).toEqual({ endpoint, filter: entryFilter });
  const answers = () => h.messages().filter(m => m.type === 'calendar-read-result');
  expect(answers()).toEqual([{ type: 'calendar-read-result', scope, request: 'read-1', stop: 'eose', events: ['{"fixture":"wire"}'] }]);
  // Two reads whose sockets are still retiring: a third is busy until one has.
  h.service.receive({ type: 'calendar-read-start', scope, request: 'read-2', endpoint, filter: metaFilter }); await flush();
  h.service.receive({ type: 'calendar-read-start', scope, request: 'read-3', endpoint, filter: metaFilter }); await flush();
  expect(h.calendarRead).toHaveBeenCalledTimes(2);
  expect(answers().at(-1)).toEqual({ type: 'calendar-read-result', scope, request: 'read-3', stop: 'busy', events: [] });
  retire[0]!(); await flush();
  h.service.receive({ type: 'calendar-read-start', scope, request: 'read-4', endpoint, filter: metaFilter }); await flush();
  expect(h.calendarRead).toHaveBeenCalledTimes(3);
  expect(answers()).toHaveLength(4);
  expect(h.beginSend).not.toHaveBeenCalled(); expect(h.send).not.toHaveBeenCalled();
  await h.service.close();
});

it.each([
  ['before grants arrive', (h: ReturnType<typeof harness>) => h.service.receive({ type: 'calendar-read-start', scope, request: 'read-1', endpoint, filter: metaFilter })],
  ['for a key that is not granted', (h: ReturnType<typeof harness>) => { h.grant(); h.service.receive({ type: 'calendar-read-start', scope, request: 'read-1', endpoint, filter: { ...metaFilter, authors: [OTHER_PUB] } }); }],
  ['on a configured relay outside the grant', (h: ReturnType<typeof harness>) => { h.grant(); h.service.receive({ type: 'calendar-read-start', scope, request: 'read-1', endpoint: second, filter: metaFilter }); }],
  ['on a granted relay that is not configured', (h: ReturnType<typeof harness>) => { h.grant([{ share: SHARE, pub: PUB, relays: [unconfigured] }]); h.service.receive({ type: 'calendar-read-start', scope, request: 'read-1', endpoint: unconfigured, filter: metaFilter }); }],
])('refuses a calendar read %s as failed, with no events', async (_name, run) => {
  const h = harness();
  run(h); await flush();
  expect(h.calendarRead).not.toHaveBeenCalled();
  expect(h.messages().filter(m => m.type === 'calendar-read-result')).toEqual([{ type: 'calendar-read-result', scope, request: 'read-1', stop: 'failed', events: [] }]);
  await h.service.close();
});

it('cancels a calendar read and a calendar publication whose grant is withdrawn, and a read the host cancels', async () => {
  const h = harness(); h.grant();
  const cancel = vi.fn();
  h.calendarRead.mockImplementation(() => ({ result: new Promise(() => {}), settled: new Promise(() => {}), cancel }));
  h.service.receive({ type: 'calendar-read-start', scope, request: 'read-1', endpoint, filter: metaFilter }); await flush();
  h.grant([{ share: OTHER_SHARE, pub: OTHER_PUB, relays: [endpoint] }]); await flush();
  expect(cancel).toHaveBeenCalledOnce();
  expect(h.messages().filter(m => m.type === 'calendar-read-result')).toEqual([{ type: 'calendar-read-result', scope, request: 'read-1', stop: 'cancelled', events: [] }]);
  h.grant();
  h.service.receive({ type: 'calendar-read-start', scope, request: 'read-2', endpoint, filter: metaFilter }); await flush();
  h.service.receive({ type: 'cancel', scope, request: 'read-2' }); await flush();
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(h.messages().filter(m => m.type === 'calendar-read-result').at(-1)).toEqual({ type: 'calendar-read-result', scope, request: 'read-2', stop: 'cancelled', events: [] });
  await h.service.close();
});

it('clears its grants when the Worker scope ends', async () => {
  const h = harness(); h.grant();
  await h.service.close();
  // A closed service takes nothing; a fresh one has no grants until the host sends them.
  const fresh = harness();
  await fresh.publish(entry());
  expect(fresh.beginCalendarPublication).not.toHaveBeenCalled();
  await fresh.service.close();
});

it('M6: refuses to grant, read or send for a key the page declared as the device or identity key, whatever grants follow', async () => {
  const h = harness();
  h.service.receive({ type: 'calendar-protect', scope, keys: [PUB] });
  h.grant();
  await h.publish(entry());
  expect(h.beginCalendarPublication).not.toHaveBeenCalled();
  h.service.receive({ type: 'calendar-read-start', scope, request: 'read-1', endpoint, filter: metaFilter }); await flush();
  expect(h.calendarRead).not.toHaveBeenCalled();
  await h.service.close();
});

it('M6: a key that signed a notice of a removal is this device\'s own, and no grant makes it a calendar\'s', async () => {
  const h = harness();
  await h.publish(signed(4470, [], toBase64(new Uint8Array(NOTICE_BYTES))), endpoint, 'publish');
  expect(h.send).toHaveBeenCalledOnce();
  h.grant();
  await h.publish(entry(), endpoint, 'publish-calendar', 'calendar-2');
  expect(h.beginCalendarPublication).not.toHaveBeenCalled();
  await h.service.close();
});

it('m6: grants are held per view, so one view\'s grants never cancel or replace another\'s', async () => {
  const h = harness();
  h.grant([{ share: SHARE, pub: PUB, relays: [endpoint] }], 'view-1');
  h.grant([{ share: OTHER_SHARE, pub: OTHER_PUB, relays: [endpoint] }], 'view-2');
  await h.publish(entry());
  expect(h.beginCalendarPublication).toHaveBeenCalledOnce();
  // A view's empty grants withdraw only its own.
  h.grant([], 'view-2');
  await h.publish(entry(), endpoint, 'publish-calendar', 'calendar-2');
  expect(h.beginCalendarPublication).toHaveBeenCalledTimes(2);
  h.grant([], 'view-1');
  await h.publish(entry(), endpoint, 'publish-calendar', 'calendar-3');
  expect(h.beginCalendarPublication).toHaveBeenCalledTimes(2);
  await h.service.close();
});

it('M6: learns the device key from what it carries (a fact\'s signer, an AUTH event, a wrap read\'s recipient) and never grants it, even granted later', async () => {
  const device = finalizeEvent({ kind: 22242, created_at: 1_800_000_000, tags: [], content: '' }, SK);
  for (const teach of [
    (h: ReturnType<typeof harness>) => h.service.receive({ type: 'query-start', scope, request: 'q-1', endpoint, filter: { kinds: [1059], '#p': [PUB], limit: 10 } }),
    (h: ReturnType<typeof harness>) => h.service.receive({ type: 'auth-result', scope, request: 'nobody', authId: 'a-1', result: { kind: 'signed', eventId: device.id, eventWire: wireJson(device) } }),
  ]) {
    const h = harness();
    teach(h); await flush();
    h.grant();
    await h.publish(entry());
    expect(h.beginCalendarPublication).not.toHaveBeenCalled();
    await h.service.close();
  }
  // A grant made before the key is learnt is withdrawn when it is, and its work cancelled.
  const h = harness(); h.grant();
  const cancel = vi.fn();
  h.calendarRead.mockImplementation(() => ({ result: new Promise(() => {}), settled: new Promise(() => {}), cancel }));
  h.service.receive({ type: 'calendar-read-start', scope, request: 'read-1', endpoint, filter: metaFilter }); await flush();
  h.service.receive({ type: 'calendar-protect', scope, keys: [PUB] }); await flush();
  expect(cancel).toHaveBeenCalledOnce();
  await h.publish(entry());
  expect(h.beginCalendarPublication).not.toHaveBeenCalled();
  await h.service.close();
});

it('M6: a fact published on the device connection makes its signer a key the calendar role refuses', async () => {
  const h = harness();
  const body = fact(), signer = (JSON.parse(body.wire) as { pubkey: string }).pubkey;
  await h.publish(body, endpoint, 'publish', 'fact-1');
  h.grant([{ share: SHARE, pub: signer, relays: [endpoint] }]);
  h.service.receive({ type: 'calendar-read-start', scope, request: 'read-1', endpoint, filter: { ...metaFilter, authors: [signer] } }); await flush();
  expect(h.calendarRead).not.toHaveBeenCalled();
  await h.service.close();
});
