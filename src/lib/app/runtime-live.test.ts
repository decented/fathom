import { afterEach, describe, expect, it, vi } from 'vitest';
import { runtimeOutboxFixture, turn, until, RELAY } from '../../../test/fixtures/runtime-outbox';
import { wireJson } from '../core/events/wire';
import type { SyncQuery } from '../core/sync/finite-receive-types';
import type { FiniteFactReceiveCallbacks, FiniteFactReceiveSummary } from './finite-receive';
import type { OutboxTransportAttachment } from './outbox-driver';
import { retireRuntimeOutbox } from './runtime';
import { CATCH_UP_EVERY_MS, createRuntimeLive, LIVE_HEALTHY_MS, LIVE_OVERLAP_SEC, liveTargets, WRAP_OVERLAP_SEC } from './runtime-live';
import { openWhenFree } from './receive-turn';
import { OpeningScope } from '../core/opening';
import { insecureSeededRng } from '../core/ports';
import { parseFamilyRecord } from '../core/family/record';
import { buildRecordWrap } from '../core/sync/record-wrap';
import type { AcceptDeviceRecordEnvelopeResult } from '../core/sync/device-record-envelope-types';
import type { CatchUpVerdict, LiveLanePorts } from './runtime-outbox';
import { PAGE_LIMIT, PAGES_PER_PASS, PAGE_CEILING_SEC } from './catch-up-paging';
import type { LiveRelayState } from './sync-status';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); });
const DEVICE = 'ee'.repeat(32);
const stop = (value: FiniteFactReceiveSummary['stop']): FiniteFactReceiveSummary => ({ stop: value, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' });

async function live(options: { realDevice?: boolean; negentropy?: boolean; failLive?: number; inbox?: (signal: AbortSignal) => Promise<boolean>; paging?: LiveLanePorts['paging']; receive?: (query: SyncQuery, callbacks: FiniteFactReceiveCallbacks, signal: AbortSignal) => FiniteFactReceiveSummary | Promise<FiniteFactReceiveSummary> } = {}) {
  await import('../core/sync/finite-receive');
  const h = await runtimeOutboxFixture(cleanup, 2, { automatic: true }), t = h.tab(), session = await t.open(); await retireRuntimeOutbox(t.runtime);
  const core = session.fathom();
  const subs: { query: SyncQuery; callbacks: FiniteFactReceiveCallbacks; signal: AbortSignal; end(value: FiniteFactReceiveSummary): void }[] = [];
  const loads: OutboxTransportAttachment[] = [];
  let closed = 0, released = 0, failed = 0, current: typeof core | null = core;
  const relays: ReadonlyMap<string, LiveRelayState>[] = [], caught: boolean[] = [], checks: { endpoint: string; checkedAtSec: number | null; paged: boolean }[] = [];
  const catchUp = vi.fn(async (_index: number, _signal: AbortSignal): Promise<CatchUpVerdict> => 'agreed');
  const ports: LiveLanePorts = {
    core, current: () => current, clock: h.clock, timers: h.clock, env: t.env, device: options.realDevice ? session.profile.device : DEVICE,
    acquireNetwork: async () => ({ release() { released++; } }),
    load: async attachment => {
      loads.push(attachment);
      return { ...h.transport(), async close() { closed++; },
        ...(options.negentropy === false ? {} : { negentropy: () => { throw Error('unused'); } }),
        ...(options.receive ? { receive(query: SyncQuery, callbacks: FiniteFactReceiveCallbacks, signal: AbortSignal) {
          const result = Promise.resolve().then(() => options.receive!(query, callbacks, signal)); return { result, settled: result.then(() => {}), cancel() {} };
        } } : {}),
        live(query: SyncQuery, callbacks: FiniteFactReceiveCallbacks, signal: AbortSignal) {
          if (options.failLive && options.failLive-- > 0) { failed++; throw Error('subscribe failed'); }
          let resolve!: (value: FiniteFactReceiveSummary) => void;
          const result = new Promise<FiniteFactReceiveSummary>(yes => { resolve = yes; });
          const end = (value: FiniteFactReceiveSummary) => resolve(value);
          signal.addEventListener('abort', () => end(stop({ kind: 'unavailable', reason: 'cancelled' })), { once: true });
          subs.push({ query, callbacks, signal, end });
          return { result, settled: result.then(() => {}), cancel: () => end(stop({ kind: 'unavailable', reason: 'cancelled' })) };
        } } as never;
    },
    synced: vi.fn(), catchUp, caughtUp: (complete: boolean) => { caught.push(complete); }, relays: states => { relays.push(states); }, onError: error => { h.errors.push(error); },
    checked: (endpoint, check) => { checks.push({ endpoint, ...check }); },
    ...(options.inbox ? { inbox: options.inbox } : {}),
    ...(options.paging ? { paging: options.paging } : {}),
  };
  const lane = createRuntimeLive(ports); cleanup.push(() => lane.close());
  return { h, core, session, lane, subs, loads, relays, caught, checks, catchUp, ports, closed: () => closed, released: () => released, failed: () => failed, retire: () => { current = null; } };
}

it('runs a pass of the identity inbox after each catch-up pass, after the panel has the catch-up (spec 05 §6)', async () => {
  const order: string[] = [];
  const inbox = vi.fn(async () => { order.push('inbox'); return true; });
  const x = await live({ inbox }); x.catchUp.mockImplementation(async () => { order.push('catch-up'); return 'agreed'; });
  x.lane.start(); await until(() => inbox.mock.calls.length === 1);
  expect(order).toEqual(['catch-up', 'inbox']); expect(x.caught).toEqual([true]);
  x.lane.nudge!(); await until(() => inbox.mock.calls.length === 2);
  expect(order).toEqual(['catch-up', 'inbox', 'catch-up', 'inbox']);
});

it('subscribes to family facts and this device\'s wraps on the relay, then catches up through the ingress lane', async () => {
  const x = await live(); x.lane.start(); await until(() => x.subs.length === 2);
  expect(x.loads[0]!.role).toBe('live');
  const facts = x.subs.find(sub => sub.query.filter.kinds[0] === 4460)!, wraps = x.subs.find(sub => sub.query.filter.kinds[0] === 1059)!;
  expect(facts.query.endpoint).toBe(RELAY); expect(facts.query.filter).toMatchObject({ limit: 128, since: x.h.clock.nowSeconds() - LIVE_OVERLAP_SEC });
  expect(wraps.query).toEqual({ endpoint: RELAY, filter: { kinds: [1059], '#p': [DEVICE], limit: 128, since: x.h.clock.nowSeconds() - WRAP_OVERLAP_SEC } });
  await until(() => x.caught.length === 1); expect(x.catchUp).toHaveBeenCalledTimes(1); expect(x.caught).toEqual([true]);
  // EOSE on both subscriptions marks the relay connected; it is never a completeness claim.
  expect(x.relays.at(-1)!.get(RELAY)).toBe('waiting'); facts.callbacks.eose!(); expect(x.relays.at(-1)!.get(RELAY)).toBe('waiting');
  wraps.callbacks.eose!(); expect(x.relays.at(-1)!.get(RELAY)).toBe('connected');
  // Events go through the ordinary receive pipeline; a duplicate is simply dropped there.
  expect(await facts.callbacks.batch(1, [wireJson(x.h.s.events[0]!)])).toBe('ack');
  expect(await wraps.callbacks.batch(1, [JSON.stringify({ kind: 1059 })])).toBe('ack');
  expect(x.ports.synced).toHaveBeenCalled();
});

it('re-subscribes at once after a bounded stop and with backoff after a failure, marking the relay unreachable', async () => {
  const x = await live(); x.lane.start(); await until(() => x.subs.length === 2);
  const facts = x.subs.find(sub => sub.query.filter.kinds[0] === 4460)!;
  facts.end(stop({ kind: 'bounded', reason: 'event-limit' })); await until(() => x.subs.length === 3);
  x.subs[2]!.end(stop({ kind: 'error', code: 'connection' })); await turn();
  expect(x.relays.at(-1)!.get(RELAY)).toBe('unreachable'); expect(x.subs).toHaveLength(3);
  await x.h.clock.advance(1_000); await until(() => x.subs.length === 4);
  x.subs[3]!.end(stop({ kind: 'refused', reason: 'restricted' })); await turn(); expect(x.relays.at(-1)!.get(RELAY)).toBe('refused');
});

it('a relay reads connected only while both its subscriptions are: the wraps one answering never vouches for a facts one that is down (R5-06)', async () => {
  const x = await live(); x.lane.start(); await until(() => x.subs.length === 2);
  const facts = x.subs.find(sub => sub.query.filter.kinds[0] === 4460)!, wraps = x.subs.find(sub => sub.query.filter.kinds[0] === 1059)!;
  facts.end(stop({ kind: 'refused', reason: 'restricted' })); await turn();
  expect(x.relays.at(-1)!.get(RELAY)).toBe('refused');
  wraps.callbacks.eose!();
  expect(x.relays.at(-1)!.get(RELAY)).toBe('refused');
  // Facts back and answering: now both are, and the relay reads connected.
  await x.h.clock.advance(1_000); await until(() => x.subs.length === 3);
  x.subs[2]!.callbacks.eose!();
  expect(x.relays.at(-1)!.get(RELAY)).toBe('connected');
});

it('changed() is idempotent; nudge() catches up again; close() cancels, closes its view and releases the lock', async () => {
  const x = await live(); x.lane.start(); await until(() => x.subs.length === 2 && x.caught.length === 1);
  for (let i = 0; i < 5; i++) x.lane.changed(); await turn(); expect(x.subs).toHaveLength(2);
  x.lane.nudge!(); await until(() => x.caught.length === 2); expect(x.catchUp).toHaveBeenCalledTimes(2);
  await x.lane.close();
  expect(x.subs.every(sub => sub.signal.aborted)).toBe(true); expect(x.closed()).toBe(1); expect(x.released()).toBe(1);
});

it('re-subscribes when the accepted record changes, and skips catch-up when the pool has no Negentropy', async () => {
  const x = await live({ negentropy: false }); x.lane.start(); await until(() => x.subs.length === 2); await turn();
  expect(x.catchUp).not.toHaveBeenCalled();
  await x.h.mode(x.core, 2, true); x.lane.changed(); await until(() => x.subs.length === 4);
  expect(x.subs.slice(0, 2).every(sub => sub.signal.aborted)).toBe(true);
});

it('re-subscribes when key access moves just after the snapshot notification that drove changed() (a root installed, keys refreshed), with no other trigger (R5-07)', async () => {
  const x = await live(); x.lane.start(); await until(() => x.subs.length === 2 && x.caught.length === 1);
  // As the Runtime drives the lane: from the Core's snapshot notification, which comes before the Core moves its key-access revision.
  const off = x.core.subscribe(() => x.lane.changed());
  try {
    const before = x.core.keyAccessRevision;
    await x.core.refreshKeys();
    expect(x.core.keyAccessRevision).not.toBe(before);
    await x.h.clock.advance(0); await until(() => x.subs.length === 4);
    expect(x.subs.slice(0, 2).every(sub => sub.signal.aborted)).toBe(true);
  } finally { off(); }
});

it('goes live on the first three relays in the order the family record lists them, not in URL order (spec 05 §6)', async () => {
  const x = await live();
  // z is listed first and sorts last by URL; the second spelling of z is the same endpoint and takes no place.
  await x.h.relays(x.core, ['wss://z.example', 'wss://c.example', 'wss://z.example/', 'wss://b.example', 'wss://a.example']);
  x.lane.start(); await until(() => x.subs.length === 6);
  expect([...new Set(x.subs.map(sub => sub.query.endpoint))]).toEqual(expect.arrayContaining(['wss://z.example', 'wss://c.example', 'wss://b.example']));
  expect(x.subs.some(sub => sub.query.endpoint === 'wss://a.example')).toBe(false);
  expect(x.subs.filter(sub => sub.query.endpoint === 'wss://z.example')).toHaveLength(2);
  await turn(); expect(x.subs).toHaveLength(6);
});

it('liveTargets keeps each target\'s index in the sorted configuration and puts unlisted ones last', () => {
  const t = (id: string, ...aliases: string[]) => ({ id, url: id, aliases: aliases.length ? aliases : [id] });
  const sorted = [t('wss://a.example'), t('wss://b.example'), t('wss://c.example'), t('wss://z.example', 'wss://Z.example', 'wss://z.example/')];
  expect(liveTargets(sorted, ['wss://z.example/', 'wss://c.example', 'wss://b.example', 'wss://a.example']).map(value => [value.target.id, value.relay]))
    .toEqual([['wss://z.example', 3], ['wss://c.example', 2], ['wss://b.example', 1]]);
  expect(liveTargets(sorted, []).map(value => value.relay)).toEqual([0, 1, 2]);
});

it('a relay list change re-scopes the live view before the new subscriptions start', async () => {
  const x = await live(); x.lane.start(); await until(() => x.subs.length === 2);
  const before = x.loads[0]!.configuration()!.revision;
  await x.h.mode(x.core, 2, true); x.lane.changed(); await until(() => x.subs.length === 4);
  expect(x.loads[0]!.configuration()!.revision).not.toBe(before);
});

it('never holds the Core\'s one finite receive while subscribed, so catch-up and explicit receive are not refused as busy', async () => {
  const x = await live(); x.lane.start(); await until(() => x.subs.length === 2); await turn();
  const open = await x.core.openFiniteFactReceive({}); expect(open.kind).toBe('ready');
  // A batch arriving while another holder has it waits and then goes through.
  const facts = x.subs.find(sub => sub.query.filter.kinds[0] === 4460)!, reply = facts.callbacks.batch(1, [wireJson(x.h.s.events[0]!)]);
  await turn(); if (open.kind === 'ready') open.operation.cancel();
  for (let i = 0; i < 20 && !(await Promise.race([reply.then(() => true), turn().then(() => false)])); i++) await x.h.clock.advance(250);
  expect(await reply).toBe('ack');
});

const factsOf = (x: Awaited<ReturnType<typeof live>>) => x.subs.filter(sub => sub.query.filter.kinds[0] === 4460);
/** Advance the fake clock in small steps, letting the lane's promise chains run between them. */
async function step(x: Awaited<ReturnType<typeof live>>, ms: number): Promise<void> { for (let left = ms; left > 0; left -= 250) { await x.h.clock.advance(Math.min(250, left)); await turn(); } }

it('a relay that sends EOSE and then fails still backs off 1, 5, 15, then 60 s; staying healthy after EOSE resets the step', async () => {
  const x = await live(); x.lane.start(); await until(() => factsOf(x).length === 1); await turn();
  const fail = () => { const sub = factsOf(x).at(-1)!; sub.callbacks.eose!(); sub.end(stop({ kind: 'error', code: 'connection' })); };
  for (const delay of [1_000, 5_000, 15_000, 60_000, 60_000]) {
    const before = factsOf(x).length; fail(); await turn();
    await step(x, delay - 250); expect(factsOf(x)).toHaveLength(before);
    await step(x, 250); await until(() => factsOf(x).length === before + 1);
  }
  // A subscription that stays open a minute after EOSE is healthy: its next failure retries after 1 s again.
  const sub = factsOf(x).at(-1)!, before = factsOf(x).length; sub.callbacks.eose!(); await step(x, LIVE_HEALTHY_MS);
  sub.end(stop({ kind: 'error', code: 'connection' })); await turn(); await step(x, 1_000); await until(() => factsOf(x).length === before + 1);
});

it('a subscribe that fails is retried with the backoff, marking the relay unreachable meanwhile', async () => {
  const x = await live({ failLive: 2 }); x.lane.start(); await until(() => x.failed() === 2); await turn();
  expect(x.subs).toHaveLength(0); expect(x.relays.at(-1)!.get(RELAY)).toBe('unreachable');
  await step(x, 1_000); await until(() => x.subs.length === 2);
});

it('catches up again every five minutes while it runs (how back-dated facts arrive), and stops when closed', async () => {
  const x = await live(); x.lane.start(); await until(() => x.caught.length === 1);
  await x.h.clock.advance(CATCH_UP_EVERY_MS - 1_000); await turn(); expect(x.catchUp).toHaveBeenCalledTimes(1);
  await x.h.clock.advance(1_000); await until(() => x.caught.length === 2); expect(x.catchUp).toHaveBeenCalledTimes(2);
  await x.lane.close(); await x.h.clock.advance(CATCH_UP_EVERY_MS); await turn(); expect(x.catchUp).toHaveBeenCalledTimes(2);
});

// Known gap B (spec 02 §2, docs/m5-nip55.md "Device prompts at once"): a `devices` hello is an identity wrap (`#p` the person), which the live lane does not subscribe to; only the inbox
// pass after a catch-up reads it. So a hello (or the device fact it was parked on) that arrives just after a pass is read at the next press or the five-minute catch-up. This pins
// the live lane alone, not the runtime (this fixture does not wire `changed()` to snapshots, and the batch is a fact the session already holds): a runtime-level change such as a pass on
// every snapshot would not turn it red. It is not a behaviour anyone wants.
it('known gap (the lane alone): a facts batch on the live subscription after a pass starts no identity inbox pass before the next catch-up', async () => {
  const inbox = vi.fn(async () => true);
  const x = await live({ inbox }); x.lane.start(); await until(() => inbox.mock.calls.length === 1);
  const facts = factsOf(x)[0]!;
  expect(await facts.callbacks.batch(1, [wireJson(x.h.s.events[0]!)])).toBe('ack');
  await x.h.clock.advance(CATCH_UP_EVERY_MS - 1_000); await turn(); expect(inbox).toHaveBeenCalledTimes(1);
  await x.h.clock.advance(1_000); await until(() => inbox.mock.calls.length === 2);
});

it('drops a received event of the wrong kind page-side before the pipeline', async () => {
  const x = await live(); x.lane.start(); await until(() => x.subs.length === 2); await turn();
  const facts = factsOf(x)[0]!, wraps = x.subs.find(sub => sub.query.filter.kinds[0] === 1059)!;
  const ingest = vi.spyOn(x.core, 'openFiniteFactReceive'), receive = vi.spyOn(x.core, 'receive');
  expect(await wraps.callbacks.batch(1, [JSON.stringify({ kind: 1, created_at: 1 }), wireJson(x.h.s.events[0]!)])).toBe('ack');
  expect(receive).not.toHaveBeenCalled();
  expect(await wraps.callbacks.batch(2, [JSON.stringify({ kind: 1059 })])).toBe('ack'); expect(receive).toHaveBeenCalledOnce();
  const before = x.core.snapshot()!.model.acceptedFactIds.size;
  expect(await facts.callbacks.batch(1, [JSON.stringify({ ...x.h.s.events[0]!, kind: 1 })])).toBe('ack');
  expect(x.core.snapshot()!.model.acceptedFactIds.size).toBe(before); expect(ingest).not.toHaveBeenCalled();
});

it('a catch-up that starts while a live batch holds the Core\'s receive waits for it instead of being refused busy, and goes first', async () => {
  const x = await live(); x.lane.start(); await until(() => x.subs.length === 2); await turn();
  // A live batch holds the receive: its ingest is held open here until released.
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  const original = x.core.openFiniteFactReceive.bind(x.core);
  const spy = vi.spyOn(x.core, 'openFiniteFactReceive').mockImplementationOnce(async options => {
    const opened = await original(options);
    if (opened.kind !== 'ready') return opened;
    const operation = opened.operation;
    return { kind: 'ready', operation: { ...operation, ingest: async (wire: string) => { await held; return operation.ingest(wire); }, cancel: () => operation.cancel() } };
  });
  const facts = factsOf(x)[0]!, batch = facts.callbacks.batch(1, [wireJson(x.h.s.events[0]!)]); await until(() => spy.mock.calls.length === 1); await turn();
  // Catch-up's ingress operation opens now: it is not refused busy, it waits.
  const controller = new AbortController(); let opened: Awaited<ReturnType<typeof x.core.openFiniteFactReceive>> | null | undefined;
  const ingress = openWhenFree(x.core, input => original(input), { signal: controller.signal }, x.h.clock).then(value => { opened = value; return value; });
  await turn(); await x.h.clock.advance(250); await turn(); expect(opened).toBeUndefined();
  // A second live batch arriving meanwhile lets the waiting catch-up go first.
  const later = facts.callbacks.batch(2, [wireJson(x.h.s.events[0]!)]);
  release(); expect(await batch).toBe('ack');
  for (let i = 0; i < 20 && opened === undefined; i++) { await x.h.clock.advance(250); await turn(); }
  expect(opened).toMatchObject({ kind: 'ready' });
  let second: string | undefined; void later.then(value => { second = value; }); await turn(); expect(second).toBeUndefined();
  if (opened?.kind === 'ready') opened.operation.cancel(); await ingress;
  for (let i = 0; i < 20 && second === undefined; i++) { await x.h.clock.advance(250); await turn(); }
  expect(second).toBe('ack');
});

it('opens each received device wrap through the 1059 router and offers a held one again after the next change (spec 05 §6, 04 §4)', async () => {
  const x = await live(); x.lane.start(); await until(() => x.subs.length === 2); await turn();
  const wraps = x.subs.find(sub => sub.query.filter.kinds[0] === 1059)!;
  const record = vi.spyOn(x.core, 'acceptDeviceRecordEnvelope').mockResolvedValue({ kind: 'refused', reason: 'unsupported-inner' });
  const epoch = vi.spyOn(x.core, 'acceptDeviceEpochEnvelope').mockResolvedValue({ kind: 'held', reason: 'missing-proof' });
  const wire = JSON.stringify({ kind: 1059, created_at: 1 });
  expect(await wraps.callbacks.batch(1, [wire])).toBe('ack');
  expect(record).toHaveBeenCalledWith(wire, expect.objectContaining({ expectedRecord: x.core.snapshot()!.ledger.record.eventId }));
  expect(epoch).toHaveBeenCalledOnce();
  // The same snapshot does not retry; a new one (a record, binding or key arrived) does.
  x.lane.changed(); await turn(); expect(epoch).toHaveBeenCalledOnce();
  epoch.mockResolvedValue({ kind: 'accepted', added: 1, refold: 'ready' });
  const original = x.core.snapshot()!; vi.spyOn(x.core, 'snapshot').mockReturnValue({ ...original });
  x.lane.changed(); await until(() => epoch.mock.calls.length === 2);
  x.lane.changed(); await turn(); expect(epoch).toHaveBeenCalledTimes(2);
});

// Lane scheduling contract only: receiver verdicts are controlled, while the
// intervening snapshot comes from a real Core save. This does not establish
// cryptographic predecessor delivery or the historic farewell failure's cause.
it.each(['missing-record', 'stale-record'] as const)(
  'live wrap handoff: retries a first %s verdict when a snapshot change arrived before that verdict settled',
  async reason => {
    const x = await live(); x.lane.start(); await until(() => x.subs.length === 2); await turn();
    const wraps = x.subs.find(sub => sub.query.filter.kinds[0] === 1059)!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const record = vi.spyOn(x.core, 'acceptDeviceRecordEnvelope')
      .mockImplementationOnce(async () => {
        await gate;
        return reason === 'missing-record' ? { kind: 'held', reason } : { kind: 'refused', reason };
      })
      .mockResolvedValue({ kind: 'unchanged' });
    const wire = JSON.stringify({ kind: 1059, id: 'ab'.repeat(32), created_at: 1 });
    const delivery = wraps.callbacks.batch(1, [wire]);
    try {
      await until(() => record.mock.calls.length === 1);
      const before = x.core.snapshot();
      await x.h.save(x.session);
      expect(x.core.snapshot()).not.toBe(before);
      // The actual snapshot change is announced while the first verdict waits.
      // There is no second change, timer advance, nudge or redelivery afterwards.
      x.lane.changed(); await turn();
      expect(record).toHaveBeenCalledOnce();
      release();
      expect(await delivery).toBe('ack');
      await turn(); await turn();
      expect(record).toHaveBeenCalledTimes(2);
      expect(record.mock.calls[1]![1]).toMatchObject({ expectedRecord: x.core.snapshot()!.ledger.record.eventId });
      await turn();
      expect(record).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await delivery;
    }
  },
);

it('live wrap handoff: another wrap judged against the latest snapshot cannot hide a first held result that used the old snapshot', async () => {
  const x = await live(); x.lane.start(); await until(() => x.subs.length === 2); await turn();
  const wraps = x.subs.find(sub => sub.query.filter.kinds[0] === 1059)!;
  const first = JSON.stringify({ kind: 1059, id: 'ab'.repeat(32), created_at: 1 });
  const second = JSON.stringify({ kind: 1059, id: 'cd'.repeat(32), created_at: 1 });
  let release!: () => void, firstCalls = 0, secondCalls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(x.core, 'acceptDeviceRecordEnvelope').mockImplementation(async wire => {
    if (wire === first) { firstCalls++; return { kind: 'held', reason: 'missing-record' }; }
    secondCalls++;
    if (secondCalls === 1) { await gate; return { kind: 'held', reason: 'missing-record' }; }
    return { kind: 'unchanged' };
  });
  expect(await wraps.callbacks.batch(1, [first])).toBe('ack');
  expect(firstCalls).toBe(1);
  const delivery = wraps.callbacks.batch(2, [second]);
  try {
    await until(() => secondCalls === 1);
    await x.h.save(x.session);
    // This starts retrying the already-held first wrap, behind the pending second
    // verdict. Both must be judged again, once, under the new snapshot.
    x.lane.changed(); await turn();
    release();
    expect(await delivery).toBe('ack');
    await turn(); await turn();
    expect(firstCalls).toBe(2);
    expect(secondCalls).toBe(2);
    await turn();
    expect([firstCalls, secondCalls]).toEqual([2, 2]);
  } finally { release(); await delivery; }
});

it.each(['unchanged snapshot', 'retired lane'] as const)('live wrap handoff: no extra receiver call with %s', async boundary => {
  const x = await live(); x.lane.start(); await until(() => x.subs.length === 2); await turn();
  const wraps = x.subs.find(sub => sub.query.filter.kinds[0] === 1059)!;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const record = vi.spyOn(x.core, 'acceptDeviceRecordEnvelope').mockImplementation(async () => {
    await gate; return { kind: 'held', reason: 'missing-record' };
  });
  const delivery = wraps.callbacks.batch(1, [JSON.stringify({ kind: 1059, id: 'ab'.repeat(32), created_at: 1 })]);
  try {
    await until(() => record.mock.calls.length === 1);
    if (boundary === 'retired lane') {
      await x.h.save(x.session); x.lane.changed();
      const closed = x.lane.close(); release();
      expect(await delivery).toBe('unavailable'); await closed;
    } else {
      release(); expect(await delivery).toBe('ack');
      x.lane.changed();
    }
    await turn(); await turn();
    expect(record).toHaveBeenCalledOnce();
  } finally { release(); await delivery; }
});

it('live wrap handoff: a genuine held farewell is accepted after its predecessor arrives before the held verdict is handed back', async () => {
  const x = await live({ realDevice: true }); x.lane.start(); await until(() => x.subs.length === 2); await turn();
  const wraps = x.subs.find(sub => sub.query.filter.kinds[0] === 1059)!;
  expect(wraps.query.filter).toEqual(expect.objectContaining({ '#p': [x.session.profile.device] }));
  const records = x.h.records(), base = records.at(-1)!, parsed = parseFamilyRecord(base)!;
  const content = JSON.parse(base.content) as Record<string, unknown>;
  const predecessor = x.h.s.fx.signAs('mum', { kind: 4464, created_at: x.h.clock.nowSeconds() + 1, tags: [],
    content: JSON.stringify({ ...content, version: parsed.version + 1 }) });
  const farewell = x.h.s.fx.signAs('mum', { kind: 4464, created_at: x.h.clock.nowSeconds() + 2, tags: [],
    content: JSON.stringify({ ...content, version: parsed.version + 2, storage: { mode: 1 } }) });
  const scope = new OpeningScope();
  let wire: string;
  try {
    wire = buildRecordWrap({ record: farewell, device: x.h.s.fx.devices.dadPhone, recipient: x.session.profile.device,
      rng: insecureSeededRng('live-handoff-farewell'), clock: x.h.clock, scope }).wire;
  } finally { scope.cancel(); }
  const original = x.core.acceptDeviceRecordEnvelope.bind(x.core);
  const verdicts: AcceptDeviceRecordEnvelopeResult[] = [];
  let release!: () => void, firstChecked!: (result: AcceptDeviceRecordEnvelopeResult) => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = new Promise<AcceptDeviceRecordEnvelopeResult>(resolve => { firstChecked = resolve; });
  const receiver = vi.spyOn(x.core, 'acceptDeviceRecordEnvelope').mockImplementation(async (...args) => {
    const result = await original(...args); verdicts.push(result);
    // Preserve the real receiver/result; control only when its first completed
    // verdict reaches the lane. This is not a relay/publication or full Runtime proof.
    if (verdicts.length === 1) { firstChecked(result); await gate; }
    return result;
  });
  const delivery = wraps.callbacks.batch(1, [wire]);
  try {
    expect(await first).toEqual({ kind: 'held', reason: 'missing-record' });
    await x.core.setFamily({ anchor: x.h.s.fx.people.mum.pubkey, familyId: parsed.familyId, records: [...records, predecessor] });
    expect(x.core.snapshot()!.ledger.record.eventId).toBe(predecessor.id);
    x.lane.changed(); await turn();
    expect(receiver).toHaveBeenCalledOnce();
    release(); expect(await delivery).toBe('ack');
    await expect.poll(() => verdicts.length, { timeout: 2_000 }).toBe(2);
    expect(verdicts[1]).toEqual({ kind: 'accepted', change: 'advanced', recordId: farewell.id });
    expect(receiver.mock.calls[1]![1].expectedRecord).toBe(predecessor.id);
    expect(x.core.snapshot()!.ledger.record.eventId).toBe(farewell.id);
    expect(x.core.snapshot()!.ledger.record.storage.mode).toBe(1);
  } finally { release(); await delivery; }
}, 10_000);

it('live wrap handoff: a receiver error waits for another snapshot instead of spinning on the same one', async () => {
  const x = await live(); x.lane.start(); await until(() => x.subs.length === 2); await turn();
  const wraps = x.subs.find(sub => sub.query.filter.kinds[0] === 1059)!;
  const failure = new Error('TEST receiver failure');
  const record = vi.spyOn(x.core, 'acceptDeviceRecordEnvelope')
    .mockResolvedValueOnce({ kind: 'held', reason: 'missing-record' })
    .mockRejectedValueOnce(failure)
    .mockResolvedValue({ kind: 'unchanged' });
  expect(await wraps.callbacks.batch(1, [JSON.stringify({ kind: 1059, id: 'ab'.repeat(32), created_at: 1 })])).toBe('ack');
  await x.h.save(x.session); x.lane.changed();
  await turn(); await turn();
  expect(record).toHaveBeenCalledTimes(2);
  expect(x.h.errors).toContain(failure);
  x.lane.changed(); await turn();
  expect(record).toHaveBeenCalledTimes(2);
  await x.h.save(x.session); x.lane.changed();
  await turn(); await turn();
  expect(record).toHaveBeenCalledTimes(3);
});

it('retries held wraps in one loop at a time, and offers each at most eight times until the record, vault configs or key access change', async () => {
  const x = await live(); x.lane.start(); await until(() => x.subs.length === 2); await turn();
  const wraps = x.subs.find(sub => sub.query.filter.kinds[0] === 1059)!;
  vi.spyOn(x.core, 'acceptDeviceRecordEnvelope').mockResolvedValue({ kind: 'refused', reason: 'unsupported-inner' });
  let gate: Promise<void> = Promise.resolve(), inFlight = 0, most = 0;
  const epoch = vi.spyOn(x.core, 'acceptDeviceEpochEnvelope').mockImplementation(async () => {
    inFlight++; most = Math.max(most, inFlight); await gate; inFlight--; return { kind: 'held', reason: 'missing-proof' };
  });
  const wire = JSON.stringify({ kind: 1059, created_at: 1 });
  expect(await wraps.callbacks.batch(1, [wire])).toBe('ack');
  expect(epoch).toHaveBeenCalledTimes(1);
  const original = x.core.snapshot()!, snapshot = vi.spyOn(x.core, 'snapshot');
  const change = () => { snapshot.mockReturnValue({ ...original }); x.lane.changed(); };
  // Changes while a retry round is held up start no second loop: the running one goes round once more.
  let open!: () => void; gate = new Promise<void>(yes => { open = yes; });
  change(); await until(() => epoch.mock.calls.length === 2);
  change(); change(); change(); await turn();
  expect(epoch).toHaveBeenCalledTimes(2);
  open(); gate = Promise.resolve();
  await until(() => epoch.mock.calls.length === 3); await turn(); await turn();
  expect(epoch).toHaveBeenCalledTimes(3); expect(most).toBe(1);
  // Each further change offers it again, up to eight offers in all under the same basis.
  for (let i = 0; i < 10; i++) { change(); await turn(); await turn(); }
  expect(epoch).toHaveBeenCalledTimes(8);
  // New key access (a root or epoch arrived) resets the count.
  vi.spyOn(x.core, 'keyAccessRevision', 'get').mockReturnValue('other');
  change(); await until(() => epoch.mock.calls.length === 9);
});

/** A relay without NIP-77 holding family facts at these `created_at` times; it serves newest first, `until` inclusive. */
function pagedRelay(times: number[]) {
  const windows: { since: number; until?: number }[] = [];
  let saved: unknown = null;
  const writes: unknown[] = [];
  const paging: NonNullable<LiveLanePorts['paging']> = {
    async page(_index, window, observe) {
      windows.push({ since: window.since, ...(window.until === undefined ? {} : { until: window.until }) });
      const served = times.filter(at => at >= window.since && (window.until === undefined || at <= window.until)).sort((a, b) => b - a).slice(0, window.limit);
      observe(served.map(at => JSON.stringify({ id: at.toString(16).padStart(64, '0'), created_at: at })));
      return 'read';
    },
    progress: { read: async () => saved, write: async value => { saved = JSON.parse(JSON.stringify(value)); writes.push(saved); } },
  };
  return { paging, windows, writes, saved: () => saved as { facts: Record<string, Record<string, number | string>>; wraps: Record<string, Record<string, number>> } };
}

it('pages a relay without NIP-77 back to the family start, saves where it got to, and resumes after a reload (spec 05 §6, task 12a)', async () => {
  const times = Array.from({ length: 600 }, (_, i) => 1_000 + i), relay = pagedRelay(times);
  const wrapQueries: SyncQuery[] = [];
  const x = await live({ paging: relay.paging, receive: query => { wrapQueries.push(query); return stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }); } });
  x.catchUp.mockResolvedValue('unsupported');
  x.lane.start(); await until(() => x.caught.length === 1);
  // Sixteen pages a pass: the sweep ran out of pages and saved its resume point.
  expect(relay.windows).toHaveLength(PAGES_PER_PASS);
  expect(relay.windows[0]).toEqual({ since: 0, until: x.h.clock.nowSeconds() + PAGE_CEILING_SEC });
  expect(relay.windows[1]).toEqual({ since: 0, until: 1_599 - (PAGE_LIMIT - 1) });
  const saved = relay.saved().facts[RELAY]!;
  expect(saved).toMatchObject({ since: 0, top: 1_599, paged: x.h.clock.nowSeconds() });
  expect(typeof saved['scope']).toBe('string');
  expect(x.caught).toEqual([false]);
  // Device wraps are paged on the relay too, beyond the live 3-day window.
  expect(wrapQueries[0]).toEqual({ endpoint: RELAY, filter: { kinds: [1059], '#p': [DEVICE], limit: PAGE_LIMIT, since: 0, until: x.h.clock.nowSeconds() + PAGE_CEILING_SEC } });
  expect(relay.saved().wraps[RELAY]).toEqual({ since: 0 });
  await x.lane.close();
  // A reload: a fresh lane reads the saved cursor and resumes; the comparison is not tried again within the day.
  const again = await live({ paging: relay.paging, receive: () => stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }) });
  again.lane.start(); await until(() => again.caught.length === 1);
  expect(again.catchUp).not.toHaveBeenCalled();
  // The panel: the first pass did not finish the sweep (no "last checked" yet, read page by page); the second did.
  expect(x.checks).toEqual([{ endpoint: RELAY, checkedAtSec: null, paged: true }]);
  expect(again.checks).toEqual([{ endpoint: RELAY, checkedAtSec: again.h.clock.nowSeconds(), paged: true }]);
  expect(relay.windows[PAGES_PER_PASS]).toEqual({ since: 0, until: saved['until'] });
  expect(relay.saved().facts[RELAY]).toMatchObject({ since: 1_599 });
  expect(relay.saved().facts[RELAY]!['until']).toBeUndefined();
  // Every fact was paged in exactly once per sweep position: the windows cover 1,000 to 1,599 with no gap.
  const covered = new Set<number>();
  for (const window of relay.windows) for (const at of times) if (at >= window.since && (window.until === undefined || at <= window.until)) covered.add(at);
  expect(covered.size).toBe(times.length);
});

it('a relay whose comparison agrees is not paged for facts; its device wraps still are', async () => {
  const relay = pagedRelay([1, 2, 3]), wrapQueries: SyncQuery[] = [];
  const x = await live({ paging: relay.paging, receive: query => { wrapQueries.push(query); return stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }); } });
  x.lane.start(); await until(() => x.caught.length === 1);
  expect(x.caught).toEqual([true]); expect(relay.windows).toEqual([]); expect(wrapQueries).toHaveLength(1);
  expect(x.checks).toEqual([{ endpoint: RELAY, checkedAtSec: x.h.clock.nowSeconds(), paged: false }]);
});

it('agreement moves the paging cursor up to now under the current filter, so a later fallback to paging does not read the family from its start', async () => {
  const times = [10, 20, 30], relay = pagedRelay(times);
  const x = await live({ paging: relay.paging, receive: () => stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }) });
  x.lane.start(); await until(() => x.caught.length === 1);
  const now = x.h.clock.nowSeconds(), agreed = relay.saved().facts[RELAY]!;
  expect(agreed).toMatchObject({ since: now }); expect(typeof agreed['scope']).toBe('string');
  expect(relay.windows).toEqual([]);
  // The relay stops comparing: the paged read starts a day below the agreement, not at the family's start.
  x.catchUp.mockResolvedValue('unsupported');
  x.lane.nudge!(); await until(() => x.caught.length === 2);
  expect(relay.windows[0]).toEqual({ since: now - 24 * 3600, until: x.h.clock.nowSeconds() + PAGE_CEILING_SEC });
});

it('agreement records the filter the comparison began under, not one it brought in, so a later paged fallback reads that binding\'s older facts (spec 05 §6, task 12a)', async () => {
  const relay = pagedRelay([10, 20, 30]), seed = (scope: string) => relay.paging.progress.write({ v: 1, device: DEVICE, facts: { [RELAY]: { since: 1, scope } }, wraps: {} });
  const x = await live({ paging: relay.paging, receive: () => stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }) });
  await seed('stale');
  x.lane.start(); await until(() => x.caught.length === 1);
  const before = relay.saved().facts[RELAY]!['scope'];
  expect(typeof before).toBe('string'); expect(before).not.toBe('stale');
  // The comparison brings in a binding: every read of the Core's filter after it began carries one more author.
  let tampered = false;
  const open = x.core.openFiniteFactReceive.bind(x.core);
  vi.spyOn(x.core, 'openFiniteFactReceive').mockImplementation(async input => {
    const result = await open(input);
    if (!tampered || result.kind !== 'ready') return result;
    const operation = { ...result.operation, query: { ...result.operation.query, filter: { ...result.operation.query.filter, authors: [...result.operation.query.filter.authors, 'ab'.repeat(32)] } } };
    return { ...result, operation };
  });
  x.catchUp.mockImplementation(async () => { tampered = true; return 'agreed'; });
  await seed('stale');
  x.lane.nudge!(); await until(() => x.caught.length === 2);
  expect(relay.saved().facts[RELAY]!['scope']).toBe(before);
});

it('a relay that answers the comparison but times out on every pass is paged for a day after three in a row; an agreement in between starts the count again (spec 05 §6, task 12a)', async () => {
  const relay = pagedRelay([1, 2, 3]);
  const x = await live({ paging: relay.paging, receive: () => stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }) });
  const pass = async (verdict: CatchUpVerdict) => { x.catchUp.mockResolvedValue(verdict); const count = x.caught.length; x.lane.nudge!(); await until(() => x.caught.length === count + 1); };
  x.catchUp.mockResolvedValue('slow');
  x.lane.start(); await until(() => x.caught.length === 1);
  await pass('slow');
  expect(relay.windows).toEqual([]); expect(relay.saved().facts[RELAY]).toMatchObject({ slow: 2 });
  await pass('agreed');
  expect(relay.saved().facts[RELAY]!['slow']).toBeUndefined();
  await pass('slow'); await pass('slow');
  expect(relay.windows).toEqual([]);
  await pass('slow');
  expect(relay.windows.length).toBeGreaterThan(0);
  expect(relay.saved().facts[RELAY]).toMatchObject({ paged: x.h.clock.nowSeconds() }); expect(relay.saved().facts[RELAY]!['slow']).toBeUndefined();
  expect(x.checks.at(-1)).toMatchObject({ endpoint: RELAY, paged: true });
  // Within the day the comparison is not tried again.
  const calls = x.catchUp.mock.calls.length;
  x.lane.nudge!(); await until(() => x.caught.length === 7);
  expect(x.catchUp.mock.calls.length).toBe(calls);
});

it('a comparison that did not run (busy, a dropped connection) neither pages nor marks the relay as lacking NIP-77', async () => {
  const relay = pagedRelay([1, 2, 3]);
  const x = await live({ paging: relay.paging, receive: () => stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }) });
  x.catchUp.mockResolvedValue('skipped');
  x.lane.start(); await until(() => x.caught.length === 1);
  expect(relay.windows).toEqual([]); expect(relay.saved().facts[RELAY]?.['paged']).toBeUndefined(); expect(x.checks).toEqual([]);
});

it('a partial comparison pages the relay this pass, without the caught-up mark or the day\'s paged mark, and clears the slow count (spec 05 §6)', async () => {
  const relay = pagedRelay([1, 2, 3]);
  const x = await live({ paging: relay.paging, receive: () => stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }) });
  x.catchUp.mockResolvedValue('slow');
  x.lane.start(); await until(() => x.caught.length === 1);
  expect(relay.saved().facts[RELAY]).toMatchObject({ slow: 1 });
  x.catchUp.mockResolvedValue('partial');
  x.lane.nudge!(); await until(() => x.caught.length === 2);
  expect(relay.windows.length).toBeGreaterThan(0);
  expect(x.caught).toEqual([false, false]);
  const saved = relay.saved().facts[RELAY]!;
  expect(saved['paged']).toBeUndefined(); expect(saved['slow']).toBeUndefined();
  expect(x.checks.at(-1)).toEqual({ endpoint: RELAY, checkedAtSec: x.h.clock.nowSeconds(), paged: true });
  // The comparison runs again the next pass.
  const calls = x.catchUp.mock.calls.length;
  x.lane.nudge!(); await until(() => x.caught.length === 3);
  expect(x.catchUp.mock.calls.length).toBe(calls + 1);
});

it.each(['partial', 'unsupported'] as const)('%s with the Core refusing the read: no relay is said to be paged, nothing is marked caught up', async verdict => {
  const relay = pagedRelay([1, 2, 3]);
  const x = await live({ paging: relay.paging, receive: () => stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }) });
  x.catchUp.mockImplementation(async () => { vi.spyOn(x.core, 'openFiniteFactReceive').mockResolvedValue({ kind: 'refused', reason: 'scope-too-large' }); return verdict; });
  x.lane.start(); await until(() => x.caught.length === 1);
  expect(relay.windows).toEqual([]); expect(x.checks).toEqual([]); expect(x.caught).toEqual([false]);
});

it('partial with a first page that was not read: no relay is said to be paged', async () => {
  const windows: unknown[] = [];
  const paging: NonNullable<LiveLanePorts['paging']> = { async page(_index, window) { windows.push(window); return null; }, progress: { read: async () => null, write: async () => {} } };
  const x = await live({ paging, receive: () => stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }) });
  x.catchUp.mockResolvedValue('partial');
  x.lane.start(); await until(() => x.caught.length === 1);
  expect(windows).toHaveLength(1); expect(x.checks).toEqual([]);
});

describe('how often a partial comparison pages (spec 05 §6)', () => {
  const quiet = () => stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } });
  const pass = async (x: Awaited<ReturnType<typeof live>>): Promise<void> => { const count = x.caught.length; x.lane.nudge!(); await until(() => x.caught.length > count); };
  it('an unfinished sweep resumes every pass; a finished one restarts at most hourly, and the panel keeps its last sweep', async () => {
    const relay = pagedRelay(Array.from({ length: 600 }, (_, i) => 1_000 + i));
    const x = await live({ paging: relay.paging, receive: quiet }); x.catchUp.mockResolvedValue('partial');
    x.lane.start(); await until(() => x.caught.length === 1);
    expect(relay.windows).toHaveLength(PAGES_PER_PASS); expect(relay.saved().facts[RELAY]!['until']).toBeDefined(); expect(relay.saved().facts[RELAY]!['swept']).toBeUndefined();
    expect(x.checks.at(-1)).toEqual({ endpoint: RELAY, checkedAtSec: null, paged: true });
    await pass(x);
    expect(relay.windows.length).toBeGreaterThan(PAGES_PER_PASS);
    const finishedAt = x.h.clock.nowSeconds(), done = relay.windows.length;
    expect(relay.saved().facts[RELAY]).toMatchObject({ since: 1_599, swept: finishedAt }); expect(relay.saved().facts[RELAY]!['until']).toBeUndefined();
    expect(x.checks.at(-1)).toEqual({ endpoint: RELAY, checkedAtSec: finishedAt, paged: true });
    await pass(x);
    expect(relay.windows).toHaveLength(done);
    expect(x.checks.at(-1)).toEqual({ endpoint: RELAY, checkedAtSec: finishedAt, paged: true });
    expect(x.caught.every(complete => !complete)).toBe(true);
    await x.h.clock.advance(3_599_000); await pass(x);
    expect(relay.windows).toHaveLength(done);
    await x.h.clock.advance(1_000); await pass(x); await until(() => relay.windows.length > done);
    expect(relay.windows[done]).toEqual({ since: 0, until: x.h.clock.nowSeconds() + PAGE_CEILING_SEC });
    // These rows all lie within the overlap, so the restart takes two passes again before it finishes.
    await pass(x); await pass(x);
    expect(relay.saved().facts[RELAY]).toMatchObject({ swept: x.h.clock.nowSeconds() });
  });
  it('the rest survives a reload, in the saved cursor', async () => {
    const relay = pagedRelay([1, 2, 3]);
    const first = await live({ paging: relay.paging, receive: quiet }); first.catchUp.mockResolvedValue('partial');
    first.lane.start(); await until(() => first.caught.length === 1);
    const done = relay.windows.length; expect(done).toBeGreaterThan(0); await first.lane.close();
    const again = await live({ paging: relay.paging, receive: quiet }); again.catchUp.mockResolvedValue('partial');
    again.lane.start(); await until(() => again.caught.length === 1);
    expect(relay.windows).toHaveLength(done);
  });
  it('a change of filter is a new sweep, not a restart: it does not wait out the hour', async () => {
    const relay = pagedRelay([1, 2, 3]);
    const x = await live({ paging: relay.paging, receive: quiet }); x.catchUp.mockResolvedValue('partial');
    x.lane.start(); await until(() => x.caught.length === 1);
    const done = relay.windows.length, open = x.core.openFiniteFactReceive.bind(x.core);
    vi.spyOn(x.core, 'openFiniteFactReceive').mockImplementation(async input => {
      const result = await open(input); if (result.kind !== 'ready') return result;
      return { ...result, operation: { ...result.operation, query: { ...result.operation.query, filter: { ...result.operation.query.filter, authors: [...result.operation.query.filter.authors, 'ab'.repeat(32)] } } } };
    });
    await pass(x);
    expect(relay.windows.length).toBeGreaterThan(done); expect(relay.windows[done]).toEqual({ since: 0, until: x.h.clock.nowSeconds() + PAGE_CEILING_SEC });
  });
  it('agreement ends the rest: the next partial pages at once', async () => {
    const relay = pagedRelay([1, 2, 3]);
    const x = await live({ paging: relay.paging, receive: quiet }); x.catchUp.mockResolvedValue('partial');
    x.lane.start(); await until(() => x.caught.length === 1);
    const done = relay.windows.length;
    x.catchUp.mockResolvedValue('agreed'); await pass(x);
    expect(relay.saved().facts[RELAY]!['swept']).toBeUndefined();
    x.catchUp.mockResolvedValue('partial'); await pass(x);
    expect(relay.windows.length).toBeGreaterThan(done);
  });
  it('a saved rest later than this device\'s clock is no rest (the clock moved back)', async () => {
    const relay = pagedRelay([1, 2, 3]), x = await live({ paging: relay.paging, receive: quiet }); x.catchUp.mockResolvedValue('partial');
    await relay.paging.progress.write({ v: 1, device: DEVICE, facts: { [RELAY]: { since: 0, swept: x.h.clock.nowSeconds() + 60 } }, wraps: {} } as never);
    x.lane.start(); await until(() => x.caught.length === 1);
    expect(relay.windows.length).toBeGreaterThan(0);
  });
  it('a relay without NIP-77 keeps paging every pass, finished or not, and has no rest', async () => {
    const relay = pagedRelay([1, 2, 3]);
    const x = await live({ paging: relay.paging, receive: quiet }); x.catchUp.mockResolvedValue('unsupported');
    x.lane.start(); await until(() => x.caught.length === 1);
    for (let n = 0; n < 3; n++) { const done = relay.windows.length; await pass(x); expect(relay.windows.length).toBeGreaterThan(done); }
    expect(relay.saved().facts[RELAY]!['swept']).toBeUndefined();
  });
  it('the slow route keeps paging every pass of its day, with no rest', async () => {
    const relay = pagedRelay([1, 2, 3]);
    const x = await live({ paging: relay.paging, receive: quiet }); x.catchUp.mockResolvedValue('slow');
    x.lane.start(); await until(() => x.caught.length === 1);
    await pass(x); expect(relay.windows).toEqual([]);
    await pass(x); expect(relay.windows.length).toBeGreaterThan(0);
    for (let n = 0; n < 2; n++) { const done = relay.windows.length; await pass(x); expect(relay.windows.length).toBeGreaterThan(done); }
    expect(relay.saved().facts[RELAY]!['swept']).toBeUndefined();
  });
  it('a sweep that stopped on its first page has not finished: the next pass tries again', async () => {
    let calls = 0, saved: unknown = null;
    const paging: NonNullable<LiveLanePorts['paging']> = { async page() { calls++; return null; }, progress: { read: async () => saved, write: async value => { saved = JSON.parse(JSON.stringify(value)); } } };
    const x = await live({ paging, receive: quiet }); x.catchUp.mockResolvedValue('partial');
    x.lane.start(); await until(() => x.caught.length === 1);
    await pass(x);
    expect(calls).toBe(2);
  });
});

it('a page a bound cut short counts down to the oldest fact the Core took; a cut page that took nothing stops the pass where it was (spec 05 §6)', async () => {
  const times = Array.from({ length: 100 }, (_, i) => 1_000 + i), windows: { until?: number }[] = [];
  let saved: unknown = null, calls = 0;
  const paging: NonNullable<LiveLanePorts['paging']> = {
    async page(_index, window, observe) {
      windows.push(window.until === undefined ? {} : { until: window.until });
      const served = times.filter(at => at >= window.since && (window.until === undefined || at <= window.until)).sort((a, b) => b - a).slice(0, window.limit);
      // The first page is cut by the queue bound after the Core took 10; the second is cut before it took any.
      if (++calls === 1) { observe(served.slice(0, 10).map(at => JSON.stringify({ id: at.toString(16).padStart(64, '0'), created_at: at }))); return 'cut'; }
      return 'cut';
    },
    progress: { read: async () => saved, write: async value => { saved = JSON.parse(JSON.stringify(value)); } },
  };
  const x = await live({ paging, receive: () => stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }) });
  x.catchUp.mockResolvedValue('unsupported');
  x.lane.start(); await until(() => x.caught.length === 1);
  expect(windows).toEqual([{ until: x.h.clock.nowSeconds() + PAGE_CEILING_SEC }, { until: 1_090 }]);
  expect((saved as { facts: Record<string, unknown> }).facts[RELAY]).toMatchObject({ since: 0, until: 1_090, top: 1_099 });
});

it('a wrap this session already settled is not routed again when the paged read or the live REQ brings it back (spec 05 §6, task 12a)', async () => {
  const id = 'ab'.repeat(32), wire = JSON.stringify({ id, kind: 1059, created_at: 1_000 });
  const relay = pagedRelay([]);
  const x = await live({ paging: relay.paging, receive: async (_query, callbacks) => {
    expect(await callbacks.batch(1, [wire])).toBe('ack');
    return stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } });
  } });
  vi.spyOn(x.core, 'acceptDeviceRecordEnvelope').mockResolvedValue({ kind: 'refused', reason: 'unsupported-inner' });
  const epoch = vi.spyOn(x.core, 'acceptDeviceEpochEnvelope').mockResolvedValue({ kind: 'accepted', added: 1, refold: 'ready' });
  x.lane.start(); await until(() => x.caught.length === 1); await until(() => epoch.mock.calls.length === 1);
  x.lane.nudge!(); await until(() => x.caught.length === 2); await turn();
  const wraps = x.subs.find(sub => sub.query.filter.kinds[0] === 1059)!;
  expect(await wraps.callbacks.batch(1, [wire])).toBe('ack');
  expect(epoch).toHaveBeenCalledOnce();
  // The page still counted it: the wrap cursor moved past it.
  expect(relay.saved().wraps[RELAY]).toMatchObject({ since: 1_000 });
});

it('each catch-up pass starts from the next relay, every relay still visited, also across a lane that retires and returns (spec 05 §6)', async () => {
  const x = await live();
  await x.h.relays(x.core, ['wss://a.example', 'wss://b.example', 'wss://c.example']);
  const order = () => x.catchUp.mock.calls.map(call => call[0]);
  x.lane.start(); await until(() => x.caught.length === 1);
  expect(order()).toEqual([0, 1, 2]);
  x.lane.nudge!(); await until(() => x.caught.length === 2);
  expect(order().slice(3)).toEqual([1, 2, 0]);
  expect(x.caught).toEqual([true, true]);
  await x.lane.close();
  // A phone's session: the lane closes on hide and a new one starts on return. The turn stays with the Core, or a short session would always begin at the same relay.
  const back = createRuntimeLive(x.ports); cleanup.push(() => back.close());
  back.start(); await until(() => x.caught.length === 3);
  expect(order().slice(6)).toEqual([2, 0, 1]);
});

it('a pass that starts from another relay is still not caught up while any relay isn\'t agreed', async () => {
  const x = await live();
  await x.h.relays(x.core, ['wss://a.example', 'wss://b.example']);
  x.catchUp.mockImplementation(async index => index === 0 ? 'incomplete' : 'agreed');
  x.lane.start(); await until(() => x.caught.length === 1);
  x.lane.nudge!(); await until(() => x.caught.length === 2);
  expect(x.catchUp.mock.calls.map(call => call[0])).toEqual([0, 1, 1, 0]);
  expect(x.caught).toEqual([false, false]);
});
