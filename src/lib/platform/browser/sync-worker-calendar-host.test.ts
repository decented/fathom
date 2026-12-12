import { expect, it, vi } from 'vitest';
import { fakeClock } from '../../../../test/fake-signer/clock';
import type { OutboxSendInput } from '../../app/outbox-driver';
import type { CalendarReadFilter } from '../../app/calendar-transport';
import { createSyncWorkerPool, createSyncWorkerTransport, type SyncWorkerEndpoint, type SyncWorkerHostPorts } from './sync-worker-host';
import type { HostSyncMessage } from './sync-worker-protocol';

// Spec 09 B.4/B.8: the pool view's calendar channel. Grants reach a Worker before any calendar work that relies on them, once per change and per Worker.
const endpoint = 'wss://relay.fixture.example', other = 'wss://other.fixture.example';
const target = (id: string) => ({ id, url: id, aliases: [id] });
const PUB = 'ab'.repeat(32), D = 'cd'.repeat(16);
const SHARE = 'a1'.repeat(16), grants = [{ share: SHARE, pub: PUB, relays: [endpoint] }];
const filter: CalendarReadFilter = { kinds: [30871], authors: [PUB], '#d': [D], limit: 512 };
const input = (): OutboxSendInput => ({ endpoint: target(endpoint), payload: { kind: 'event', eventId: 'ef'.repeat(32), wire: '{"fixture":"stored wire"}' } });
const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

function harness() {
  const messages: HostSyncMessage[] = [], listeners = new Set<(value: unknown) => void>(), failures = new Set<() => void>();
  const worker: SyncWorkerEndpoint = {
    post: vi.fn((message: HostSyncMessage) => { messages.push(message); }),
    onMessage: fn => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    onFailure: fn => { failures.add(fn); return () => { failures.delete(fn); }; }, terminate: vi.fn(),
  };
  const clock = fakeClock(), start = vi.fn(async (_signal: AbortSignal) => worker), authenticate = vi.fn(async () => ({ kind: 'unavailable' as const, reason: 'closed' as const }));
  let serial = 0;
  const ports: SyncWorkerHostPorts = { start, timers: clock, build: 'fixture-build', active: () => true,
    configuration: () => ({ revision: 'record-1', relays: [target(endpoint), target(other)] }), authenticate, instance: () => (++serial).toString(16).padStart(32, '0') };
  const transport = createSyncWorkerTransport(ports);
  const emit = (message: unknown) => { for (const fn of [...listeners]) fn(message); };
  const scope = () => messages.filter(message => message.type === 'init').at(-1)!.scope;
  const ready = async () => { await flush(); emit({ type: 'ready', scope: scope() }); await flush(); };
  const types = () => messages.map(message => message.type);
  return { transport, start, authenticate, messages, emit, scope, ready, types, clock, fail: () => { for (const fn of [...failures]) fn(); } };
}

it('sends the grants before a calendar publication, as publish-calendar, and never answers a device AUTH request for it', async () => {
  const h = harness();
  h.transport.setCalendarGrants(grants);
  const operation = h.transport.beginCalendarPublication(input(), new AbortController().signal);
  try {
    await h.ready();
    expect(h.types()).toEqual(['init', 'calendar-grants', 'publish-calendar']);
    expect(h.messages[1]).toEqual({ type: 'calendar-grants', scope: h.scope(), view: (h.messages[1] as { view: string }).view, grants });
    const request = (h.messages[2] as Extract<HostSyncMessage, { type: 'publish-calendar' }>).request;
    h.emit({ type: 'authenticate', scope: h.scope(), request, endpoint, authId: 'calendar-auth', challenge: 'c' }); await flush();
    expect(h.authenticate).not.toHaveBeenCalled();
    expect(await operation.result).toEqual({ kind: 'error', code: 'protocol' });
    h.emit({ type: 'publication-settled', scope: h.scope(), request }); await operation.settled;
  } finally { await h.transport.close(); }
});

it('passes a relay\'s answer through and sends the same grants once per Worker, again to a fresh Worker', async () => {
  const h = harness();
  h.transport.setCalendarGrants(grants);
  try {
    const first = h.transport.beginCalendarPublication(input(), new AbortController().signal);
    await h.ready();
    let request = (h.messages.at(-1) as Extract<HostSyncMessage, { type: 'publish-calendar' }>).request;
    h.emit({ type: 'publication-result', scope: h.scope(), request, outcome: { kind: 'unavailable', reason: 'authorization-unavailable' } });
    h.emit({ type: 'publication-settled', scope: h.scope(), request });
    expect(await first.result).toEqual({ kind: 'unavailable', reason: 'authorization-unavailable' });
    await first.settled;
    const second = h.transport.beginCalendarPublication(input(), new AbortController().signal); await flush();
    expect(h.types().filter(type => type === 'calendar-grants')).toHaveLength(1);
    request = (h.messages.at(-1) as Extract<HostSyncMessage, { type: 'publish-calendar' }>).request;
    h.emit({ type: 'publication-result', scope: h.scope(), request, outcome: { kind: 'accepted' } });
    h.emit({ type: 'publication-settled', scope: h.scope(), request });
    expect(await second.result).toEqual({ kind: 'accepted' });
    h.transport.pause(); await flush();
    void h.transport.beginCalendarPublication(input(), new AbortController().signal);
    await h.ready();
    expect(h.start).toHaveBeenCalledTimes(2);
    expect(h.types().slice(-3)).toEqual(['init', 'calendar-grants', 'publish-calendar']);
  } finally { await h.transport.close(); }
});

it('tells a running Worker of changed grants at once, and treats anything invalid as no grants', async () => {
  const h = harness();
  try {
    h.transport.setCalendarGrants(grants);
    void h.transport.readCalendar({ endpoint, filter }, new AbortController().signal);
    await h.ready();
    expect(h.types().filter(type => type === 'calendar-grants')).toHaveLength(1);
    h.transport.setCalendarGrants(grants); await flush();
    expect(h.types().filter(type => type === 'calendar-grants')).toHaveLength(1);
    h.transport.setCalendarGrants([{ share: SHARE, pub: 'not hex', relays: [endpoint] }]); await flush();
    expect(h.messages.at(-1)).toMatchObject({ type: 'calendar-grants', scope: h.scope(), grants: [] });
  } finally { await h.transport.close(); }
});

it('reads with the filter after the grants and resolves the Worker\'s answer', async () => {
  const h = harness();
  h.transport.setCalendarGrants(grants);
  try {
    const read = h.transport.readCalendar({ endpoint, filter }, new AbortController().signal);
    await h.ready();
    expect(h.types()).toEqual(['init', 'calendar-grants', 'calendar-read-start']);
    const start = h.messages[2] as Extract<HostSyncMessage, { type: 'calendar-read-start' }>;
    expect(start).toEqual({ type: 'calendar-read-start', scope: h.scope(), request: start.request, endpoint, filter });
    h.emit({ type: 'calendar-read-result', scope: h.scope(), request: start.request, stop: 'eose', events: ['{"fixture":"wire"}'] });
    expect(await read).toEqual({ stop: 'eose', events: ['{"fixture":"wire"}'] });
  } finally { await h.transport.close(); }
});

it('resolves a read cancelled on abort (cancelling it in the Worker) and failed when the Worker fails, never rejecting', async () => {
  const h = harness();
  h.transport.setCalendarGrants(grants);
  try {
    const controller = new AbortController();
    const read = h.transport.readCalendar({ endpoint, filter }, controller.signal);
    await h.ready();
    const request = (h.messages.at(-1) as Extract<HostSyncMessage, { type: 'calendar-read-start' }>).request;
    controller.abort();
    expect(await read).toEqual({ stop: 'cancelled', events: [] });
    expect(h.messages.at(-1)).toEqual({ type: 'cancel', scope: h.scope(), request });
    // A late answer for it changes nothing.
    h.emit({ type: 'calendar-read-result', scope: h.scope(), request, stop: 'eose', events: [] });
    const failing = h.transport.readCalendar({ endpoint, filter }, new AbortController().signal); await flush();
    h.fail();
    expect(await failing).toEqual({ stop: 'failed', events: [] });
    const aborted = new AbortController(); aborted.abort();
    expect(await h.transport.readCalendar({ endpoint, filter }, aborted.signal)).toEqual({ stop: 'cancelled', events: [] });
  } finally { await h.transport.close(); }
});

it('refuses a read on an unconfigured relay or with a filter that is not the reader\'s as failed, starting no Worker', async () => {
  const h = harness();
  try {
    expect(await h.transport.readCalendar({ endpoint: 'wss://elsewhere.example', filter }, new AbortController().signal)).toEqual({ stop: 'failed', events: [] });
    expect(await h.transport.readCalendar({ endpoint, filter: { ...filter, limit: 4 } as unknown as CalendarReadFilter }, new AbortController().signal)).toEqual({ stop: 'failed', events: [] });
    await flush();
    expect(h.start).not.toHaveBeenCalled();
  } finally { await h.transport.close(); }
});

it('ends a read the Worker never answers at its own deadline', async () => {
  const h = harness();
  h.transport.setCalendarGrants(grants);
  try {
    const read = h.transport.readCalendar({ endpoint, filter }, new AbortController().signal);
    await h.ready();
    h.clock.advance(100_000); await flush();
    expect(await read).toEqual({ stop: 'timeout', events: [] });
    expect(h.messages.at(-1)!.type).toBe('cancel');
  } finally { await h.transport.close(); }
});

it('M6: tells the Worker the view\'s device and identity keys before any grant, and never grants one of them', async () => {
  const h = harness();
  const DEVICE = 'de'.repeat(32);
  h.transport.protectCalendarKeys([DEVICE]);
  h.transport.setCalendarGrants([{ share: SHARE, pub: DEVICE, relays: [endpoint] }]);
  try {
    void h.transport.readCalendar({ endpoint, filter }, new AbortController().signal);
    await h.ready();
    expect(h.types()).toEqual(['init', 'calendar-protect', 'calendar-read-start']);
    expect(h.messages[1]).toEqual({ type: 'calendar-protect', scope: h.scope(), keys: [DEVICE] });
    h.transport.setCalendarGrants(grants); await flush();
    expect(h.messages.at(-1)).toMatchObject({ type: 'calendar-grants', grants });
  } finally { await h.transport.close(); }
});

it('m6: two views on one pool keep their own grants in the Worker, and a closing view withdraws only its own', async () => {
  const messages: HostSyncMessage[] = [], listeners = new Set<(value: unknown) => void>();
  const worker: SyncWorkerEndpoint = { post: vi.fn((message: HostSyncMessage) => { messages.push(message); }), onMessage: fn => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    onFailure: () => () => {}, terminate: vi.fn() };
  let nonce = 0;
  const pool = createSyncWorkerPool({ start: async () => worker, build: 'fixture-build', instance: () => (++nonce).toString(16).padStart(32, '0') });
  const clock = fakeClock();
  const view = () => pool.attach({ timers: clock, active: () => true, configuration: () => ({ revision: 'record-1', relays: [target(endpoint), target(other)] }),
    authenticate: async () => ({ kind: 'unavailable' as const, reason: 'closed' as const }) });
  const one = view(), two = view();
  const OTHER_PUB = 'cd'.repeat(32), OTHER_SHARE = 'b2'.repeat(16);
  one.setCalendarGrants(grants);
  two.setCalendarGrants([{ share: OTHER_SHARE, pub: OTHER_PUB, relays: [endpoint] }]);
  try {
    void one.readCalendar({ endpoint, filter }, new AbortController().signal);
    await flush();
    const scope = messages.find((m) => m.type === 'init')!.scope;
    for (const fn of [...listeners]) fn({ type: 'ready', scope }); await flush();
    void two.readCalendar({ endpoint, filter: { ...filter, authors: [OTHER_PUB] } }, new AbortController().signal); await flush();
    const sent = messages.filter((m): m is Extract<HostSyncMessage, { type: 'calendar-grants' }> => m.type === 'calendar-grants');
    expect(sent.map((m) => m.grants.map((g) => g.pub))).toEqual([[PUB], [OTHER_PUB]]);
    expect(new Set(sent.map((m) => m.view)).size).toBe(2);
    await two.close(); await flush();
    const last = messages.filter((m) => m.type === 'calendar-grants').at(-1) as Extract<HostSyncMessage, { type: 'calendar-grants' }>;
    expect(last).toMatchObject({ view: sent[1]!.view, grants: [] });
  } finally { await one.close(); await pool.close(); }
});
