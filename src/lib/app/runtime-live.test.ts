import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deferred, runtimeOutboxFixture, turn, until, RELAY } from '../../../test/fixtures/runtime-outbox';
import { wireJson } from '../core/events/wire';
import type { SyncQuery } from '../core/sync/finite-receive-types';
import type { FiniteFactReceiveCallbacks, FiniteFactReceiveSummary } from './finite-receive';
import type { OutboxTransportAttachment } from './outbox-driver';
import { retireRuntimeOutbox } from './runtime';
import { CATCH_UP_EVERY_MS, createRuntimeLive, LIVE_HEALTHY_MS, LIVE_OVERLAP_SEC, liveTargets, NOTICE_PAGE_MS, WRAP_OVERLAP_SEC } from './runtime-live';
import { openWhenFree } from './receive-turn';
import { OpeningScope } from '../core/opening';
import { insecureSeededRng } from '../core/ports';
import { parseFamilyRecord } from '../core/family/record';
import { buildRecordWrap } from '../core/sync/record-wrap';
import { sealRemovalNotice } from '../core/sync/removal-notice';
import type { AcceptDeviceRecordEnvelopeResult } from '../core/sync/device-record-envelope-types';
import type { CatchUpVerdict, LiveLanePorts } from './runtime-outbox';
import { PAGE_LIMIT, PAGES_PER_PASS, PAGE_CEILING_SEC } from './catch-up-paging';
import { LONG_SWEEP_ROUNDS } from './facts-by-author';
import type { LiveRelayState } from './sync-status';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); });
const DEVICE = 'ee'.repeat(32);
const stop = (value: FiniteFactReceiveSummary['stop']): FiniteFactReceiveSummary => ({ stop: value, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' });

async function live(options: { realDevice?: boolean; relayUrls?: readonly string[]; negentropy?: boolean; failLive?: number; holdSettled?: Promise<void>; inbox?: (signal: AbortSignal) => Promise<boolean>; paging?: LiveLanePorts['paging']; receive?: (query: SyncQuery, callbacks: FiniteFactReceiveCallbacks, signal: AbortSignal) => FiniteFactReceiveSummary | Promise<FiniteFactReceiveSummary> } = {}) {
  await import('../core/sync/finite-receive');
  const h = await runtimeOutboxFixture(cleanup, 2, { automatic: true, ...(options.relayUrls ? { relays: options.relayUrls } : {}) }), t = h.tab(), session = await t.open(); await retireRuntimeOutbox(t.runtime);
  const core = session.fathom();
  const noticeSubs: typeof subs = [];
  const subs: { query: SyncQuery; callbacks: FiniteFactReceiveCallbacks; signal: AbortSignal; end(value: FiniteFactReceiveSummary): void }[] = [];
  const loads: OutboxTransportAttachment[] = [];
  let closed = 0, released = 0, failed = 0, current: typeof core | null = core;
  const relays: ReadonlyMap<string, LiveRelayState>[] = [], caught: boolean[] = [], checks: { endpoint: string; checkedAtSec: number | null; paged: boolean }[] = [];
  const refused: unknown[] = [], keysHeld: (readonly string[])[] = [], read: (number | null)[] = [], behind: (readonly string[])[] = [], part: (readonly string[])[] = [];
  const catchUp = vi.fn(async (_index: number, _signal: AbortSignal, _named?: (count: number) => void): Promise<CatchUpVerdict> => 'agreed');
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
          if (options.failLive && query.filter.kinds[0] !== 4470 && options.failLive-- > 0) { failed++; throw Error('subscribe failed'); }
          let resolve!: (value: FiniteFactReceiveSummary) => void;
          const result = new Promise<FiniteFactReceiveSummary>(yes => { resolve = yes; });
          const end = (value: FiniteFactReceiveSummary) => resolve(value);
          signal.addEventListener('abort', () => end(stop({ kind: 'unavailable', reason: 'cancelled' })), { once: true });
          (query.filter.kinds[0] === 4470 ? noticeSubs : subs).push({ query, callbacks, signal, end });
          return { result, settled: result.then(() => options.holdSettled), cancel: () => end(stop({ kind: 'unavailable', reason: 'cancelled' })) };
        } } as never;
    },
    synced: vi.fn(), catchUp, caughtUp: (complete: boolean) => { caught.push(complete); }, relays: states => { relays.push(states); }, onError: error => { h.errors.push(error); },
    keysRefused: why => { refused.push(why); }, keysHeld: devices => { keysHeld.push(devices); }, factsRead: (at, still, some) => { read.push(at); behind.push(still ?? []); part.push(some ?? []); },
    checked: (endpoint, check) => { checks.push({ endpoint, ...check }); },
    ...(options.inbox ? { inbox: options.inbox } : {}),
    ...(options.paging ? { paging: options.paging } : {}),
  };
  const lane = createRuntimeLive(ports); cleanup.push(() => lane.close());
  return { h, core, session, lane, subs, noticeSubs, loads, relays, caught, checks, refused, keysHeld, read, behind, part, catchUp, ports, closed: () => closed, released: () => released, failed: () => failed, retire: () => { current = null; } };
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

it('when the inbox reads a hello that names a new device, catches up and subscribes again under the wider filter at once, and only once (02 §2)', async () => {
  const followed: { member: string; device: string }[] = [];
  const inbox = vi.fn(async () => { if (inbox.mock.calls.length === 2) followed.push({ member: 'aa'.repeat(32), device: 'bb'.repeat(32) }); return true; });
  const x = await live({ inbox }); vi.spyOn(x.core, 'followedKeys').mockImplementation(() => [...followed]);
  x.lane.start(); await until(() => x.subs.length === 2 && inbox.mock.calls.length === 1); await turn();
  // A pass that names nobody new starts nothing again.
  expect([x.subs.length, x.catchUp.mock.calls.length]).toEqual([2, 1]);
  x.lane.nudge!(); await until(() => x.subs.length === 4 && inbox.mock.calls.length === 3); await turn(); await turn();
  expect(x.subs.slice(0, 2).every(sub => sub.signal.aborted)).toBe(true);
  expect([x.subs.length, x.catchUp.mock.calls.length, inbox.mock.calls.length]).toEqual([4, 3, 3]);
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

it('changes close together leave one set of subscriptions: the newest starts it, once every earlier one has settled (spec 05 §6)', async () => {
  // A subscription settles only when the batch it is handing over is done, and each wrap in that batch may change the record or the keys.
  let release!: () => void; const holdSettled = new Promise<void>(yes => { release = yes; });
  const x = await live({ holdSettled }); x.lane.start(); await until(() => x.subs.length === 2 && x.caught.length === 1);
  await x.h.mode(x.core, 2, true); x.lane.changed(); await turn();
  await x.h.mode(x.core, 2, true); x.lane.changed(); await turn();
  // Neither has begun again while the first set is still being retired.
  expect(x.subs).toHaveLength(2);
  release(); await until(() => x.caught.length === 2); await turn(); await turn();
  const open = x.subs.filter(sub => !sub.signal.aborted).map(sub => `${sub.query.filter.kinds[0]} ${sub.query.endpoint}`).sort();
  expect(open).toEqual([`1059 ${RELAY}`, `4460 ${RELAY}`]); expect(x.subs).toHaveLength(4);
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
async function step(x: Pick<Awaited<ReturnType<typeof live>>, 'h'>, ms: number): Promise<void> { for (let left = ms; left > 0; left -= 250) { await x.h.clock.advance(Math.min(250, left)); await turn(); } }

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

it('retries held wraps in one loop at a time, and offers each at most eight times until the record, vault configs, key access or device bindings change', async () => {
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
  // So does a device binding (the one a held delivery's sender waited for, say), though the record, configs and keys are as they were.
  for (let i = 0; i < 10; i++) { change(); await turn(); await turn(); }
  expect(epoch).toHaveBeenCalledTimes(16);
  const device = 'cd'.repeat(32), devices = new Map(original.ledger.devices).set(device, { device, person: original.ledger.record.managing, bindingFactId: 'ce'.repeat(32), cut: null } as never);
  snapshot.mockReturnValue({ ...original, ledger: { ...original.ledger, devices } }); x.lane.changed(); await until(() => epoch.mock.calls.length === 17);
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
  const x = await live({ paging: relay.paging, receive: query => { if (query.filter.kinds[0] === 1059) wrapQueries.push(query); return stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }); } });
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
  const x = await live({ paging: relay.paging, receive: query => { if (query.filter.kinds[0] === 1059) wrapQueries.push(query); return stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }); } });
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

it('keeps a key delivery this device is too full to take in, says so, and offers it again at each catch-up and after a reload (spec 05 §6, 04 §6)', async () => {
  const wire = JSON.stringify({ id: 'ab'.repeat(32), kind: 1059, created_at: 1 }), relay = pagedRelay([]);
  const x = await live({ paging: relay.paging, receive: () => stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }) });
  vi.spyOn(x.core, 'acceptDeviceRecordEnvelope').mockResolvedValue({ kind: 'refused', reason: 'unsupported-inner' });
  const epoch = vi.spyOn(x.core, 'acceptDeviceEpochEnvelope').mockResolvedValue({ kind: 'refused', reason: 'store-too-large' });
  x.lane.start(); await until(() => x.subs.length === 2 && x.caught.length === 1); await turn();
  expect(x.refused.at(-1)).toBeNull();
  const wraps = x.subs.find(sub => sub.query.filter.kinds[0] === 1059)!;
  expect(await wraps.callbacks.batch(1, [wire])).toBe('ack');
  expect(epoch).toHaveBeenCalledOnce(); expect(x.refused.at(-1)).toBe('too-large');
  // Neither a changed snapshot nor the same wrap read again reads the whole store once more.
  const original = x.core.snapshot()!; vi.spyOn(x.core, 'snapshot').mockReturnValue({ ...original });
  x.lane.changed(); await turn(); expect(await wraps.callbacks.batch(2, [wire])).toBe('ack'); expect(epoch).toHaveBeenCalledOnce();
  x.lane.nudge!(); await until(() => x.caught.length === 2); expect(epoch).toHaveBeenCalledTimes(2);
  expect((relay.saved() as unknown as { refused?: string[] }).refused).toEqual(['ab'.repeat(32)]);
  await x.lane.close();
  // A new opening: nothing in memory, and the wrap cursor is past it. It comes from this device's own store.
  const again = await live({ paging: relay.paging, receive: () => stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }) });
  const held = vi.spyOn(again.core, 'heldWraps').mockResolvedValue([{ id: 'ab'.repeat(32), wire }]);
  vi.spyOn(again.core, 'acceptDeviceRecordEnvelope').mockResolvedValue({ kind: 'refused', reason: 'unsupported-inner' });
  const taken = vi.spyOn(again.core, 'acceptDeviceEpochEnvelope').mockResolvedValue({ kind: 'accepted', added: 1, refold: 'ready' });
  again.lane.start(); await until(() => again.caught.length === 1);
  expect(held).toHaveBeenCalledWith(['ab'.repeat(32)]); expect(taken).toHaveBeenCalledOnce(); expect(again.refused.at(-1)).toBeNull();
  expect(relay.saved()).not.toHaveProperty('refused');
});

describe('key deliveries this device is too full to take in (spec 05 §6)', () => {
  const wrap = (n: number) => { const id = n.toString(16).padStart(64, '0'); return { id, wire: JSON.stringify({ id, kind: 1059, created_at: 1 }) }; };
  async function full(count: number) {
    const relay = pagedRelay([]), x = await live({ paging: relay.paging, receive: () => stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }) });
    vi.spyOn(x.core, 'acceptDeviceRecordEnvelope').mockResolvedValue({ kind: 'refused', reason: 'unsupported-inner' });
    const epoch = vi.spyOn(x.core, 'acceptDeviceEpochEnvelope').mockResolvedValue({ kind: 'refused', reason: 'store-too-large' });
    x.lane.start(); await until(() => x.subs.length === 2 && x.caught.length === 1); await turn();
    const wraps = Array.from({ length: count }, (_, i) => wrap(i + 1));
    expect(await x.subs.find(sub => sub.query.filter.kinds[0] === 1059)!.callbacks.batch(1, wraps.map(each => each.wire))).toBe('ack');
    const pass = async (n: number) => { x.lane.nudge!(); await until(() => x.caught.length === n + 1); await turn(); };
    return { x, epoch, wraps, pass, saved: () => (relay.saved() as unknown as { refused?: string[] }).refused };
  }
  it('are tried again eight at a pass, the others first at the next', async () => {
    const f = await full(10); expect(f.epoch).toHaveBeenCalledTimes(10); f.epoch.mockClear();
    const tried = () => f.epoch.mock.calls.map(call => (JSON.parse(call[0] as string) as { id: string }).id);
    await f.pass(1); expect(tried()).toEqual(f.wraps.slice(0, 8).map(each => each.id));
    f.epoch.mockClear(); await f.pass(2); expect(tried().slice(0, 2)).toEqual(f.wraps.slice(8).map(each => each.id)); expect(tried()).toHaveLength(8);
  });
  it('are kept up to 256, the oldest dropped first', async () => {
    const f = await full(258); await f.pass(1);
    expect(f.saved()).toHaveLength(256); expect(f.saved()).not.toContain(f.wraps[0]!.id); expect(f.saved()).toContain(f.wraps[257]!.id);
  });
  it('say what a removed device may still read, once one was removed', async () => {
    const f = await full(1); expect(f.x.refused.at(-1)).toBe('too-large');
    const snap = f.x.core.snapshot()!, [key, binding] = [...snap.ledger.devices][0]!;
    vi.spyOn(f.x.core, 'snapshot').mockReturnValue({ ...snap, ledger: Object.create(snap.ledger, { devices: { value: new Map([...snap.ledger.devices, [key, { ...binding, cut: 1 } as never]]) } }) });
    await f.pass(1); expect(f.x.refused.at(-1)).toBe('too-large-removed');
  });
  it('stay in the saved list while they wait for something else, though the store is small enough again', async () => {
    const f = await full(1); f.epoch.mockResolvedValue({ kind: 'held', reason: 'missing-sender-binding' } as never);
    await f.pass(1); expect(f.x.refused.at(-1)).toBeNull(); expect(f.saved()).toEqual([f.wraps[0]!.id]);
    f.epoch.mockResolvedValue({ kind: 'accepted', added: 1, refold: 'ready' });
    const snap = f.x.core.snapshot()!; vi.spyOn(f.x.core, 'snapshot').mockReturnValue({ ...snap }); f.x.lane.changed(); await turn(); await f.pass(2); expect(f.saved()).toBeUndefined();
  });
});

it('names the devices whose keys are held back here as soon as one is, and again once it has been taken in (spec 04 §5)', async () => {
  const wire = JSON.stringify({ id: 'ac'.repeat(32), kind: 1059, created_at: 1 }), x = await live({ receive: () => stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }) }); let held: string[] = [];
  vi.spyOn(x.core, 'heldKeyDevices').mockImplementation(async () => held); vi.spyOn(x.core, 'heldKeyMessages').mockResolvedValue([]);
  vi.spyOn(x.core, 'acceptDeviceRecordEnvelope').mockResolvedValue({ kind: 'refused', reason: 'unsupported-inner' });
  const epoch = vi.spyOn(x.core, 'acceptDeviceEpochEnvelope').mockImplementation(async () => { held = [DEVICE]; return { kind: 'held', reason: 'key-conflict' }; });
  x.lane.start(); await until(() => x.subs.length === 2 && x.caught.length === 1); await turn(); expect(x.keysHeld.at(-1) ?? []).toEqual([]);
  const wraps = x.subs.find((sub) => sub.query.filter.kinds[0] === 1059)!;
  await wraps.callbacks.batch(1, [wire]); await turn(); expect(x.keysHeld.at(-1)).toEqual([DEVICE]);
  epoch.mockImplementation(async () => { held = []; return { kind: 'accepted', added: 1, refold: 'ready' }; });
  await wraps.callbacks.batch(2, [JSON.stringify({ id: 'ad'.repeat(32), kind: 1059, created_at: 2 })]); await turn(); expect(x.keysHeld.at(-1)).toEqual([]);
  await x.lane.close();
});

it('offers the key messages stored here once more at the start, and says when each has been through the router (spec 04 §5)', async () => {
  const wires = ['ac', 'ad'].map((id) => JSON.stringify({ id: id.repeat(32), kind: 1059, created_at: 1 })), x = await live({ receive: () => stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }) });
  vi.spyOn(x.core, 'storedKeyMessages').mockResolvedValue(wires.map((wire) => ({ id: (JSON.parse(wire) as { id: string }).id, wire })));
  vi.spyOn(x.core, 'acceptDeviceRecordEnvelope').mockResolvedValue({ kind: 'refused', reason: 'unsupported-inner' });
  const epoch = vi.spyOn(x.core, 'acceptDeviceEpochEnvelope').mockResolvedValue({ kind: 'accepted', added: 0, refold: 'ready' }), order: number[] = [];
  const said = vi.spyOn(x.core, 'storedKeysOffered').mockImplementation(async () => { order.push(epoch.mock.calls.length); });
  x.lane.start(); await until(() => said.mock.calls.length === 1); expect(epoch.mock.calls.map(([wire]) => wire)).toEqual(wires); expect(order).toEqual([2]);
  await x.lane.close();
});

describe('the family\'s facts read up to the present (spec 04 §5, facts before sending)', () => {
  const OTHER_RELAY = 'wss://second.example', both = { relayUrls: [RELAY, OTHER_RELAY] };
  /** Whether they count as read. */
  const isRead = (x: Awaited<ReturnType<typeof live>>) => (x.read.at(-1) ?? null) !== null;
  it('counts from the first relay that gave them to the end once the other has answered as well, or has failed', async () => {
    for (const other of ['agreed', 'skipped'] as const) {
      const x = await live(both), answers: ((verdict: CatchUpVerdict) => void)[] = [];
      x.catchUp.mockImplementation(() => new Promise<CatchUpVerdict>((resolve) => { answers.push(resolve); }));
      x.lane.start(); await until(() => answers.length === 1); expect(x.read).toEqual([null]);
      answers[0]!('agreed'); await until(() => answers.length === 2); await turn(); expect(isRead(x)).toBe(false);
      answers[1]!(other); await until(() => isRead(x)); expect(x.read.at(-1)).toBe(x.h.clock.nowSeconds()); await x.lane.close();
    }
  });
  it('counts after a minute when the other relay doesn\'t answer, and never while none has given them', async () => {
    const x = await live(both); let n = 0;
    x.catchUp.mockImplementation((_index, signal) => n++ === 0 ? Promise.resolve('agreed') : new Promise<CatchUpVerdict>((resolve) => { signal.addEventListener('abort', () => resolve('skipped'), { once: true }); }));
    x.lane.start(); await until(() => n === 2); await step(x, 59_000); expect(isRead(x)).toBe(false);
    await step(x, 1_500); await until(() => isRead(x));
    const none = await live(both); none.catchUp.mockResolvedValue('skipped');
    none.lane.start(); await until(() => none.caught.length === 1); await step(none, 59_000); expect(none.read).toEqual([null]);
    // It looks again after a minute, not after five.
    none.catchUp.mockResolvedValue('agreed'); await step(none, 1_500); await until(() => isRead(none));
  });
  it('stops counting when every relay is gone, and counts again once one is back and has been read', async () => {
    const x = await live(); x.lane.start(); await until(() => isRead(x) && factsOf(x).length === 1); factsOf(x)[0]!.callbacks.eose!();
    x.catchUp.mockResolvedValue('skipped'); factsOf(x)[0]!.end(stop({ kind: 'error', code: 'connection' })); await until(() => !isRead(x));
    await step(x, 1_000); await until(() => factsOf(x).length === 2); const passes = x.catchUp.mock.calls.length; x.catchUp.mockResolvedValue('agreed');
    factsOf(x)[1]!.callbacks.eose!(); await until(() => x.catchUp.mock.calls.length === passes + 1); await until(() => isRead(x));
  });
  it('doesn\'t count what was read under authors or tiers that have changed since: that relay is read again first', async () => {
    const x = await live(), open = x.core.openFiniteFactReceive.bind(x.core); let wider = false; const seen: boolean[] = [];
    vi.spyOn(x.core, 'openFiniteFactReceive').mockImplementation(async (input) => {
      const got = await open(input); if (got.kind !== 'ready' || !wider) return got;
      const { query } = got.operation, filter = { ...query.filter, authors: [...query.filter.authors, 'cc'.repeat(32)] };
      return { kind: 'ready', operation: { ...got.operation, query: { ...query, filter }, ingest: got.operation.ingest.bind(got.operation), cancel: got.operation.cancel.bind(got.operation) } } as never;
    });
    x.catchUp.mockImplementation(async () => { seen.push(isRead(x)); wider = true; return 'agreed'; });
    x.lane.start(); await until(() => isRead(x)); expect(seen).toEqual([false, false]);
  });
  it('is said again with every later round', async () => {
    const x = await live(); x.lane.start(); await until(() => isRead(x)); const first = x.read.at(-1)!;
    await step(x, 5 * 60_000 + 500); await until(() => x.read.at(-1)! > first);
  });
  it('counts a relay with much to read once its sweep has ended: 16 pages of 32 a round, a round a minute', async () => {
    const rows = 2_000, relay = pagedRelay(Array.from({ length: rows }, (_, n) => 1_000 + n)), x = await live({ paging: relay.paging }); x.catchUp.mockResolvedValue('partial');
    x.lane.start(); await until(() => x.caught.length === 1); let rounds = 1;
    while (!isRead(x) && rounds < 20) { await step(x, 60_500); rounds++; await until(() => x.caught.length === rounds); }
    // A page starts at the last fact of the one before, so it brings 31 new ones.
    expect(rounds).toBe(Math.ceil(rows / ((PAGE_LIMIT - 1) * PAGES_PER_PASS))); expect(isRead(x)).toBe(true);
  });
  describe('device by device, where a relay\'s sweep doesn\'t end', () => {
    /** A relay with these many facts of each device, one a second; `Infinity`: there is always one more below. It says what was asked for, page by page. */
    function byDevice(facts: Record<string, number>, saved: unknown = null) {
      const asked: string[] = []; let kept = saved; const top = 1_600_000_000, id = (author: string, at: number) => `${author.slice(0, 32)}${at.toString(16).padStart(32, '0')}`;
      const paging: NonNullable<LiveLanePorts['paging']> = {
        async page(_index, { since, until = Infinity, limit, authors }, observe) {
          asked.push(authors ? authors[0]! : 'all'); const rows: { author: string; at: number }[] = [];
          for (const [author, count] of Object.entries(facts)) if (!authors || authors.includes(author)) for (let at = Math.min(top, until), n = 0; n < limit && at >= since && top - at < count; at--, n++) rows.push({ author, at });
          observe(rows.sort((a, b) => b.at - a.at).slice(0, limit).map(({ author, at }) => JSON.stringify({ id: id(author, at), created_at: at }))); return 'read';
        },
        progress: { read: async () => kept, write: async (value) => { kept = JSON.parse(JSON.stringify(value)); } },
      };
      return { paging, asked, facts, saved: () => kept };
    }
    /** Rounds until the facts count as read, at most `most`; with what each round asked for. */
    const rounds = async (x: Awaited<ReturnType<typeof live>>, relay: ReturnType<typeof byDevice>, most = 40) => {
      const each: string[][] = []; x.lane.start();
      for (let n = 1; n <= most; n++) { await until(() => x.caught.length >= n); await turn(); await turn(); each.push(relay.asked.splice(0)); if (isRead(x)) break; await step(x, 60_500); }
      return each;
    };
    const family = async (facts: (d: { mum: string; dad: string; sam: string }) => Record<string, number>, saved: unknown = null) => {
      const relay = byDevice({}, saved), x = await live({ paging: relay.paging, realDevice: true }), d = x.h.s.fx.devices, keys = { mum: d.mumPhone.pubkey, dad: d.dadPhone.pubkey, sam: d.samPhone.pubkey };
      Object.assign(relay.facts, facts(keys)); x.catchUp.mockResolvedValue('partial'); return { relay, x, ...keys };
    };
    it('nobody waits for the one device whose facts have no end: after ten rounds of the whole and ten of its own, and it is named; from then on at once, also after the app was closed', async () => {
      const a = await family(({ dad, sam }) => ({ [dad]: 40, [sam]: Infinity })), each = await rounds(a.x, a.relay);
      expect(each.length).toBe(LONG_SWEEP_ROUNDS + LONG_SWEEP_ROUNDS - 1); expect(a.x.behind.at(-1)).toEqual([a.sam]);
      expect(each.slice(0, LONG_SWEEP_ROUNDS - 1).flat().every((what) => what === 'all')).toBe(true);
      const again = await family(({ dad, sam }) => ({ [dad]: 40, [sam]: Infinity }), a.relay.saved());
      expect((await rounds(again.x, again.relay)).length).toBe(1); expect(again.x.behind.at(-1)).toEqual([again.sam]);
    });
    it('waits for a device with much to read until its facts are read to the end, and then names it no more', async () => {
      const a = await family(({ dad, sam }) => ({ [dad]: 2_000, [sam]: Infinity })); const each = await rounds(a.x, a.relay, LONG_SWEEP_ROUNDS + 2);
      expect(isRead(a.x)).toBe(false); expect(each.at(-1)).toContain(a.dad);
      a.relay.facts[a.sam] = 0; for (let n = 0; n < 4 && !isRead(a.x); n++) { await step(a.x, 60_500); await turn(); }
      expect(isRead(a.x)).toBe(true); expect(a.x.behind.at(-1)).toEqual([]);
    });
    it('the one named is read on, and gets its turn once its facts have an end', async () => {
      const a = await family(({ dad, sam }) => ({ [dad]: 40, [sam]: Infinity })); await rounds(a.x, a.relay); expect(a.x.behind.at(-1)).toEqual([a.sam]);
      a.relay.facts[a.sam] = 100; const passes = a.x.caught.length; await step(a.x, 5 * 60_000 + 500); await until(() => a.x.caught.length > passes); await turn(); await turn(); expect(a.x.behind.at(-1)).toEqual([]);
      // It starts again: no new wait.
      a.relay.facts[a.sam] = Infinity; const saved = await family(({ dad, sam }) => ({ [dad]: 40, [sam]: Infinity }), a.relay.saved()); expect((await rounds(saved.x, saved.relay)).length).toBe(1);
    });
    it('what this device wrote itself never holds it up, and with no other device read nothing goes', async () => {
      const own = await family(({ mum, dad }) => ({ [mum]: Infinity, [dad]: 40 })), each = await rounds(own.x, own.relay);
      expect(each.length).toBe(LONG_SWEEP_ROUNDS); expect(own.x.behind.at(-1)).toEqual([]); expect(each.flat()).not.toContain(own.mum);
      const alone = await family(({ dad, sam }) => ({ [dad]: Infinity, [sam]: Infinity })); for (const device of Object.values(alone.x.h.s.fx.devices)) alone.relay.facts[device.pubkey] = Infinity; await rounds(alone.x, alone.relay, 24); expect(isRead(alone.x)).toBe(false);
    });
    it('a round costs the same however much the one device wrote', async () => {
      const pages = async (count: number) => { const a = await family(({ dad, sam }) => ({ [dad]: 40, [sam]: count })); return (await rounds(a.x, a.relay)).at(-1)!.length; };
      const [some, more] = [await pages(60_000), await pages(Infinity)]; expect(more).toBe(some); expect(more).toBeLessThan(2 * PAGES_PER_PASS + 10);
    });
  });
  it('doesn\'t count a sweep that ended before the gap', async () => {
    const relay = pagedRelay([10, 20]), x = await live({ paging: relay.paging }); x.catchUp.mockResolvedValue('unsupported');
    x.lane.start(); await until(() => isRead(x)); const scope = relay.saved().facts[RELAY]!['scope']; await x.lane.close();
    const again = pagedRelay([10, 20]), y = await live({ paging: again.paging }), swept = y.h.clock.nowSeconds() - 1_800;
    await again.paging.progress.write({ v: 1, device: DEVICE, facts: { [RELAY]: { since: 1, scope, swept } }, wraps: {} } as never);
    y.catchUp.mockResolvedValue('partial'); y.lane.start(); await until(() => isRead(y)); expect(again.windows.length).toBeGreaterThan(0);
    // One that ended just now does, once the live subscription has answered with what came since; it isn't swept again.
    const fresh = pagedRelay([10, 20]), z = await live({ paging: fresh.paging });
    await fresh.paging.progress.write({ v: 1, device: DEVICE, facts: { [RELAY]: { since: 1, scope, swept: z.h.clock.nowSeconds() - 60 } }, wraps: {} } as never);
    z.catchUp.mockResolvedValue('partial'); z.lane.start(); await until(() => z.caught.length === 1); await turn(); expect(isRead(z)).toBe(false);
    factsOf(z)[0]!.callbacks.eose!(); await until(() => isRead(z)); expect([fresh.windows.length, z.catchUp.mock.calls.length]).toEqual([0, 1]);
  });
});

it('a date in the future never moves the next question past now, for facts and for messages', async () => {
  const x = await live(); x.lane.start(); await until(() => x.subs.length === 2); const now = x.h.clock.nowSeconds();
  const facts = factsOf(x)[0]!, wraps = x.subs.find((sub) => sub !== facts)!, future = now + 30 * 24 * 3600;
  expect(await wraps.callbacks.batch(1, [JSON.stringify({ kind: 1059, created_at: future })])).toBe('ack');
  const fact = x.h.s.fx.sealWith(x.h.s.fx.devices.dadPhone, 'dad', 'family', { l: '9000', type: 'entry', item: 'ab'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'later' } } as never, 50, future);
  expect(await facts.callbacks.batch(1, [wireJson(fact)])).toBe('ack');
  for (const sub of [wraps, facts]) sub.end(stop({ kind: 'error', code: 'connection' })); await turn(); await step(x, 1_000); await until(() => x.subs.length === 4);
  for (const sub of x.subs.slice(2)) expect(sub.query.filter.since).toBeLessThanOrEqual(now);
});

describe('a second that holds more facts than a page (spec 05 §6)', () => {
  const quiet = () => stop({ kind: 'eose', hints: { finish: true, more: false, auth: false } }), AT = 1_600_000_000;
  const isRead = (x: Awaited<ReturnType<typeof live>>) => (x.read.at(-1) ?? null) !== null;
  /** `counts` facts of each device, all in one second, those of the first named first. `answers`: which questions the relay answers. */
  function oneSecond(saved: unknown = null) {
    const counts: Record<string, number> = {}, asked: { all: boolean; counters: boolean; since: number; until?: number }[] = [], got = new Set<string>(), rule: { devices: boolean; counters: boolean; /** By relay: the one device it refuses counters for. */ but?: readonly string[] } = { devices: true, counters: true }; let kept = saved;
    const paging: NonNullable<LiveLanePorts['paging']> = {
      async page(index, { since, until = Infinity, limit, authors, counters }, observe) {
        asked.push({ all: !authors, counters: counters !== undefined, since, ...(until === Infinity ? {} : { until }) });
        if (authors && !rule.devices || counters && (!rule.counters || rule.but?.[index] === authors?.[0])) return null;
        const rows = since <= AT && until >= AT ? Object.entries(counts).filter(([by]) => !authors || authors.includes(by)).flatMap(([by, count]) => Array.from({ length: count }, (_, n) => ({ by, c: n + 1 })).filter(({ c }) => !counters || counters.includes(c))) : [];
        const given = rows.slice(0, limit); for (const { by, c } of given) got.add(`${by} ${c}`);
        observe(given.map(({ by, c }) => JSON.stringify({ id: by.slice(0, 32) + c.toString(16).padStart(32, '0'), pubkey: by, created_at: AT, kind: 4460, tags: [['v', '0'.repeat(32)], ['c', String(c)]], content: '', sig: '' }))); return 'read';
      },
      progress: { read: async () => kept, write: async (value) => { kept = JSON.parse(JSON.stringify(value)); } },
    };
    return { paging, counts, asked, rule, has: (by: string) => [...got].filter((one) => one.startsWith(by)).length, saved: () => kept as { device: string; facts: Record<string, Record<string, unknown>> } };
  }
  async function world(o: { restoring?: true; saved?: unknown; relayUrls?: readonly string[] } = {}) {
    const relay = oneSecond(o.saved), x = await live({ paging: relay.paging, receive: quiet, realDevice: true, ...(o.relayUrls ? { relayUrls: o.relayUrls } : {}) }), d = x.h.s.fx.devices, through: { through: readonly string[]; part: readonly string[]; reading: readonly string[]; more: boolean }[] = [];
    if (o.restoring) Object.assign(x.ports, { receiveOnly: () => true, readThrough: (reading: never) => { through.push(reading); } });
    x.catchUp.mockResolvedValue('unsupported');
    return { relay, x, dad: d.dadPhone.pubkey, sam: d.samPhone.pubkey, through };
  }
  const pass = async (x: Awaited<ReturnType<typeof live>>) => { const before = x.caught.length; await x.h.clock.advance(60_500); await until(() => x.caught.length > before); };

  it('what another device wrote in it is never taken for read, for keys neither, until each device was asked for by itself', async () => {
    const { relay, x, dad, sam } = await world(); Object.assign(relay.counts, { [dad]: 45, [sam]: 3 }); relay.rule.devices = false;
    x.lane.start(); await until(() => x.caught.length === 1); for (let n = 0; n < 3; n++) await pass(x);
    expect([isRead(x), relay.has(sam), x.checks.every((check) => check.checkedAtSec === null)]).toEqual([false, 0, true]);
    relay.rule.devices = true; await pass(x); await until(() => isRead(x)); expect([relay.has(sam), relay.has(dad), x.part.at(-1)]).toEqual([3, 45, []]);
  });
  it('a device of which the rest of it can\'t be had counts as read for keys, and is named; closing the app doesn\'t change that', async () => {
    const a = await world(); Object.assign(a.relay.counts, { [a.dad]: 45, [a.sam]: 3, [a.x.ports.device!]: 45 }); a.relay.rule.counters = false; // what this device wrote itself is never missing
    a.x.lane.start(); await until(() => isRead(a.x)); expect([a.x.behind.at(-1), a.x.part.at(-1), a.relay.has(a.sam)]).toEqual([[], [a.dad], 3]);
    const b = await world({ saved: a.relay.saved() }); Object.assign(b.relay.counts, a.relay.counts); b.relay.rule.counters = false;
    b.x.lane.start(); await until(() => isRead(b.x)); expect([b.x.behind.at(-1), b.x.part.at(-1)]).toEqual([[], [b.dad]]);
    b.relay.rule.counters = true; await b.x.h.clock.advance(5 * 60_000 + 500); await until(() => b.x.part.at(-1)!.length === 0); expect(isRead(b.x)).toBe(true);
  });
  it('nothing is said to be missing any more once the relay agrees, once the devices or tiers have changed, or of a device that was removed', async () => {
    const a = await world(); a.relay.counts[a.dad] = 45; a.relay.rule.counters = false; a.x.catchUp.mockResolvedValue('partial');
    a.x.lane.start(); await until(() => isRead(a.x)); expect(a.x.part.at(-1)).toEqual([a.dad]);
    a.x.catchUp.mockResolvedValue('agreed'); await a.x.h.clock.advance(5 * 60_000 + 500); await until(() => a.x.caught.at(-1) === true); expect(a.x.part.at(-1)).toEqual([]);
    const more = { [a.dad]: [0] }, saved = (scope?: string) => ({ ...a.relay.saved(), facts: Object.fromEntries(Object.entries(a.relay.saved().facts).map(([relay, cursor]) => [relay, { ...cursor, owed: more, ...(scope ? { scope } : {}) }])) });
    const b = await world({ saved: saved() }); b.x.lane.start(); await until(() => isRead(b.x)); expect(b.x.part.at(-1)).toEqual([b.dad]);
    const c = await world({ saved: saved('ab'.repeat(16)) }); c.x.lane.start(); await until(() => isRead(c.x)); expect(c.x.part.at(-1)).toEqual([]);
    const d = await world({ saved: saved() }), snap = d.x.core.snapshot()!, binding = snap.ledger.devices.get(d.dad)!;
    vi.spyOn(d.x.core, 'snapshot').mockReturnValue({ ...snap, ledger: Object.create(snap.ledger, { devices: { value: new Map([...snap.ledger.devices, [d.dad, { ...binding, cut: 1 } as never]]) } }) });
    d.x.lane.start(); await until(() => isRead(d.x)); expect(d.x.part.at(-1)).toEqual([]);
  });
  it('nor is anything said to be missing that another relay gave', async () => {
    const { relay, x, dad } = await world({ relayUrls: ['wss://one.example', 'wss://two.example'] }); relay.counts[dad] = 45; relay.rule.counters = false; x.catchUp.mockImplementation(async (index) => (index === 0 ? 'unsupported' : 'agreed'));
    x.lane.start(); await until(() => isRead(x)); expect(x.part.at(-1)).toEqual([]);
    const b = await world({ relayUrls: ['wss://one.example', 'wss://two.example'] }); Object.assign(b.relay.counts, { [b.dad]: 45, [b.sam]: 45 }); b.relay.rule.but = [b.dad, b.sam];
    b.x.lane.start(); await until(() => isRead(b.x)); expect(b.x.part.at(-1)).toEqual([]);
  });
  it('a restore isn\'t told that such a relay was read through, but that it gave only part; one that gave it all is', async () => {
    const a = await world({ restoring: true }); a.relay.counts[a.dad] = 45; a.relay.rule.counters = false;
    a.x.lane.start(); await until(() => a.through.length > 0); expect(a.through.at(-1)).toMatchObject({ through: [], part: [expect.stringContaining('wss://')], more: false });
    const b = await world({ restoring: true }); b.relay.counts[b.dad] = 45;
    b.x.lane.start(); await until(() => b.through.length > 0); expect([b.through.at(-1), b.relay.has(b.dad)]).toMatchObject([{ through: [expect.stringContaining('wss://')], part: [] }, 45]);
  });
  it('nor is it told that before such a relay was read for the devices that hold now', async () => {
    const { relay, x, dad, through } = await world({ restoring: true }), open = x.core.openFiniteFactReceive.bind(x.core); let wider = false; relay.counts[dad] = 45; relay.rule.counters = false;
    vi.spyOn(x.core, 'openFiniteFactReceive').mockImplementation(async (input) => {
      const got = await open(input); if (got.kind !== 'ready' || !wider) return got;
      const { query } = got.operation, filter = { ...query.filter, authors: [...query.filter.authors, 'cc'.repeat(32)] };
      return { kind: 'ready', operation: { ...got.operation, query: { ...query, filter }, ingest: got.operation.ingest.bind(got.operation), cancel: got.operation.cancel.bind(got.operation) } } as never;
    });
    const page = relay.paging.page; relay.paging.page = async (index, window, ...rest) => { const how = await page(index, window, ...rest); if (window.counters) wider = true; return how; };
    x.lane.start(); await until(() => through.length > 1); expect(through.slice(0, 2)).toMatchObject([{ through: [], part: [], more: true }, { through: [], part: [expect.stringContaining('wss://')], more: false }]);
  });
  it('a cursor an older version saved is read again from the beginning, once', async () => {
    const first = await world(), open = first.x.core.openFiniteFactReceive.bind(first.x.core); let before = ''; first.relay.counts[first.dad] = 45;
    // What a cursor was read under, as an older version wrote it down: the devices and the tiers alone.
    vi.spyOn(first.x.core, 'openFiniteFactReceive').mockImplementation(async (input) => { const got = await open(input); if (got.kind === 'ready') { const { authors, '#v': tiers } = got.operation.query.filter; before = createHash('sha256').update(JSON.stringify([[...authors].sort(), [...tiers].sort()])).digest('hex').slice(0, 32); } return got; });
    first.x.lane.start(); await until(() => isRead(first.x));
    const saved = first.relay.saved(), old = JSON.parse(JSON.stringify(saved)) as typeof saved; for (const cursor of Object.values(old.facts)) { cursor['since'] = AT + 40 * 86_400; cursor['scope'] = before; }
    const b = await world({ saved: old }); b.relay.counts[b.dad] = 45; b.x.lane.start(); await until(() => isRead(b.x)); expect([b.relay.asked[0]!.since, b.relay.has(b.dad)]).toEqual([0, 45]);
    const c = await world({ saved }); c.x.lane.start(); await until(() => isRead(c.x)); expect(c.relay.asked[0]!.since).toBe(AT - 86_400);
  });
  it('a relay that named more than was fetched is compared again while that gets less, and counts as read only then', async () => {
    const x = await live(), left = [300, 172, 44], seen: boolean[] = [];
    x.catchUp.mockImplementation(async (_index, _signal, named) => { seen.push(isRead(x)); const count = left.shift(); if (count === undefined) return 'agreed'; named?.(count); return 'partial'; });
    x.lane.start(); await until(() => isRead(x)); expect([seen, x.caught]).toEqual([[false, false, false, false], [true]]);
  });
  it('and where it doesn\'t get less it is read by pages; where it still does after 8 times, it isn\'t read yet', async () => {
    const a = await world(); a.x.catchUp.mockImplementation(async (_index, _signal, named) => { named?.(200); return 'partial'; });
    a.x.lane.start(); await until(() => isRead(a.x)); expect([a.x.catchUp.mock.calls.length, a.relay.asked.length > 0]).toEqual([2, true]);
    const b = await world(); let count = 1_000_000; b.x.catchUp.mockImplementation(async (_index, _signal, named) => { named?.(--count); return 'partial'; });
    b.x.lane.start(); await until(() => b.x.caught.length === 1); expect([isRead(b.x), b.x.catchUp.mock.calls.length, b.relay.asked.length]).toEqual([false, 8, 0]);
    const c = await world({ restoring: true }); c.x.catchUp.mockImplementation(async (_index, _signal, named) => { if (c.through.length > 0) return 'agreed'; named?.(--count); return 'partial'; }); // a restore reads on at once
    c.x.lane.start(); await until(() => c.through.length > 0); expect(c.through[0]).toMatchObject({ through: [], part: [], reading: [expect.stringContaining('wss://')], more: true });
  });
});

describe('notices of removals (spec 05 §6)', () => {
  const ended = { kind: 'eose', hints: { finish: false, more: false, auth: false } } as const, isNotices = (query: SyncQuery) => query.filter.kinds[0] === 4470;
  const removalOf = (x: Awaited<ReturnType<typeof live>>, who: 'mum' | 'dad' = 'mum') => x.h.s.fx.signAs(who, { kind: 4469, created_at: x.h.clock.nowSeconds(), tags: [['p', x.h.s.fx.devices.samPhone.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' });
  const noticeOf = (x: Awaited<ReturnType<typeof live>>, at: number) => sealRemovalNotice(removalOf(x), x.h.s.fx.familyId, x.h.s.fx.devices.dadPhone, at, insecureSeededRng('lane notice'));

  it('has a standing subscription for them on each relay, with no start date, by every device of the record; what comes is kept', async () => {
    const x = await live(); x.lane.start(); await until(() => x.noticeSubs.length === 1); const [sub] = x.noticeSubs;
    expect(sub!.query).toEqual({ endpoint: RELAY, filter: { kinds: [4470], authors: x.core.noticeAuthors(0), limit: PAGE_LIMIT } }); expect(sub!.query.filter).not.toHaveProperty('since');
    expect(await sub!.callbacks.batch(1, [JSON.stringify({ kind: 1 }), wireJson(noticeOf(x, 5))])).toBe('ack'); expect(x.core.keptRemovals()).toMatchObject([{ device: x.h.s.fx.devices.samPhone.pubkey }]);
    // Opened again after it stopped, it still has no start date; and what becomes of it doesn't change how the relay is shown.
    const shown = x.relays.length; sub!.end(stop({ kind: 'refused', reason: 'restricted' })); await turn(); expect(x.relays).toHaveLength(shown); await x.h.clock.advance(1_000); await until(() => x.noticeSubs.length === 2); expect(x.noticeSubs[1]!.query.filter).not.toHaveProperty('since');
  });
  it('reads them on every relay before any fact, from the beginning, at every pass', async () => {
    const order: string[] = [], x = await live({ relayUrls: ['wss://a.example/', 'wss://b.example/'], async receive(query) { order.push(`${isNotices(query) ? 'notices' : query.filter.kinds[0]} ${query.endpoint}`); if (isNotices(query)) expect(query.filter).not.toHaveProperty('since'); return stop(ended); } });
    x.catchUp.mockImplementation(async (index) => { order.push(`facts ${index}`); return 'agreed'; }); x.lane.start(); await until(() => x.caught.length === 1);
    expect(order.map((what) => what.split(' ')[0])).toEqual(['notices', 'notices', 'facts', 'facts']);
    order.splice(0); x.lane.nudge!(); await until(() => x.caught.length === 2); expect(order.map((what) => what.split(' ')[0])).toEqual(['notices', 'notices', 'facts', 'facts']);
  });
  it('leaves a relay that gives no answer to two questions, fifteen seconds each, and asks it after the facts the next time', async () => {
    const order: string[] = [], x = await live({ async receive(query, _callbacks, signal) { if (!isNotices(query)) return stop(ended); order.push('notices'); return await new Promise((yes) => signal.addEventListener('abort', () => yes(stop({ kind: 'unavailable', reason: 'cancelled' })), { once: true })); } });
    x.catchUp.mockImplementation(async () => { order.push('facts'); return 'agreed'; }); x.lane.start(); await until(() => order.length === 1); await turn(); expect(order).toEqual(['notices']);
    await x.h.clock.advance(NOTICE_PAGE_MS); await until(() => order.length === 2); await turn(); expect(order).toEqual(['notices', 'notices']);
    await x.h.clock.advance(NOTICE_PAGE_MS); await until(() => x.caught.length === 1); expect(order).toEqual(['notices', 'notices', 'facts']);
    x.lane.nudge!(); await until(() => order.length === 5); expect(order.slice(3)).toEqual(['facts', 'notices']); await x.h.clock.advance(NOTICE_PAGE_MS); await until(() => x.caught.length === 2);
  });
  it('waits for its turn where another read has the pool\'s only place', async () => {
    let busy = 2; const x = await live({ async receive(query) { return isNotices(query) && busy-- > 0 ? stop({ kind: 'unavailable', reason: 'busy' }) : stop(ended); } });
    x.lane.start(); for (let n = 0; n < 4 && x.caught.length === 0; n++) { await turn(); await x.h.clock.advance(500); } await until(() => x.caught.length === 1); expect(busy).toBeLessThan(0);
  });
  it('sends one of its own again, once, that the relay took and has lost', async () => {
    let held: string[] = []; const x = await live({ realDevice: true, async receive(query, callbacks) { if (isNotices(query) && held.length) await callbacks.batch(1, held); return stop(ended); } }), again = vi.spyOn(x.core, 'offerNoticesAgain');
    await x.core.keepRemovals([{ event: removalOf(x), from: x.session.profile.device }]); const own = (await x.h.stores.mum.events()).find((row) => row.kind === 4470)!; held = [own.wire];
    x.lane.start(); await until(() => x.caught.length === 1); expect(again.mock.calls).toEqual([[RELAY, new Set([own.id])]]); x.lane.nudge!(); await until(() => x.caught.length === 2); expect(again).toHaveBeenCalledTimes(1);
  });
  it('offers a key message laid by here again as soon as a notice makes a removal hold (04 §5)', async () => {
    const x = await live(); x.lane.start(); await until(() => x.subs.length === 2 && x.noticeSubs.length === 1 && x.caught.length === 1); await turn();
    vi.spyOn(x.core, 'acceptDeviceRecordEnvelope').mockResolvedValue({ kind: 'refused', reason: 'unsupported-inner' });
    const epoch = vi.spyOn(x.core, 'acceptDeviceEpochEnvelope').mockResolvedValue({ kind: 'held', reason: 'missing-proof' }), laidBy = vi.spyOn(x.core, 'heldKeyMessages'), original = x.core.snapshot()!, snapshot = vi.spyOn(x.core, 'snapshot');
    await x.subs.find((sub) => sub.query.filter.kinds[0] === 1059)!.callbacks.batch(1, [JSON.stringify({ kind: 1059, created_at: 1 })]);
    // Changes that alter nothing about who is removed: offered eight times, then no more.
    for (let i = 0; i < 10; i++) { snapshot.mockReturnValue({ ...original }); x.lane.changed(); await turn(); await turn(); }
    snapshot.mockRestore(); x.lane.changed(); await turn(); await turn(); expect(epoch).toHaveBeenCalledTimes(8); laidBy.mockClear();
    expect(await x.noticeSubs[0]!.callbacks.batch(1, [wireJson(noticeOf(x, 5))])).toBe('ack'); x.lane.changed(); await until(() => epoch.mock.calls.length === 9); expect(laidBy).toHaveBeenCalled();
  });
  it('asks again, and subscribes again, as soon as another device is to be asked for', async () => {
    const x = await live(), more = ['ab'.repeat(32)]; x.lane.start(); await until(() => x.noticeSubs.length === 1 && x.caught.length === 1); const before = x.core.noticeAuthors(0);
    vi.spyOn(x.core, 'noticeAuthors').mockImplementation(() => [...before, ...more]); x.lane.changed(); await until(() => x.noticeSubs.length === 2 && x.caught.length === 2);
    expect(x.noticeSubs[1]!.query.filter).toMatchObject({ authors: [...before, ...more] });
  });
});

describe('whether everybody\'s notices are read, asked as things stand (spec 04 §5)', () => {
  const ended = { kind: 'eose', hints: { finish: false, more: false, auth: false } } as const, SECOND = 'wss://second.example', T = 'ab'.repeat(32), waitingKey = (n: number) => (n + 1).toString(16).padStart(64, '0');
  type Ask = { endpoint: string; authors: readonly string[] };
  /** Relays that hold no notices, but answer as `how` says; what they were asked is in `asked`. */
  async function reading(how: (ask: Ask, signal: AbortSignal) => FiniteFactReceiveSummary['stop'] | undefined | Promise<FiniteFactReceiveSummary['stop'] | undefined>, o: { relayUrls?: readonly string[]; saved?: unknown; device?: true; page?: NonNullable<LiveLanePorts['paging']>['page'] } = {}) {
    const asked: Ask[] = []; let kept: unknown = o.saved ?? null;
    const x = await live({ relayUrls: o.relayUrls ?? [RELAY], ...(o.device ? { realDevice: true } : {}), paging: { page: o.page ?? (async () => 'read'), progress: { read: async () => kept, write: async (value) => { kept = JSON.parse(JSON.stringify(value)); } } },
      async receive(query, _callbacks, signal) { if (query.filter.kinds[0] !== 4470) return stop(ended); const ask = { endpoint: query.endpoint, authors: (query.filter as { authors: readonly string[] }).authors }; asked.push(ask); return stop(await how(ask, signal) ?? ended); } });
    return { ...x, asked, saved: () => kept as { notices?: Record<string, Record<string, unknown>> }, says: () => x.lane.notices!(), isRead: () => x.lane.notices!().read };
  }
  const silent = (signal: AbortSignal) => new Promise<FiniteFactReceiveSummary['stop']>((yes) => signal.addEventListener('abort', () => yes({ kind: 'unavailable', reason: 'cancelled' }), { once: true }));
  /** The next look, a minute on. */
  const pass = async (x: Omit<Awaited<ReturnType<typeof live>>, 'read'>) => { const n = x.caught.length; await step(x, 60_500); for (let k = 0; k < 40 && x.caught.length <= n; k++) await step(x, 15_000); };

  it('holds once each device\'s came to an end on each relay; a device or a relay that came since is read first', async () => {
    let hold: ReturnType<typeof deferred<void>> | null = null; const x = await reading(async ({ endpoint }) => { if (hold && endpoint === SECOND) await hold.promise; return undefined; });
    expect(x.isRead()).toBe(false); x.lane.start(); await until(() => x.caught.length === 1); expect(x.says()).toEqual({ read: true, behind: [] });
    // At once, before the lane is told of anything.
    const before = x.core.noticeAuthors(), more = vi.spyOn(x.core, 'noticeAuthors').mockImplementation(() => [...before, T]); expect(x.isRead()).toBe(false);
    x.lane.changed(); await until(() => x.caught.length === 2); expect(x.isRead()).toBe(true); more.mockRestore();
    hold = deferred<void>(); await x.h.relays(x.core, [RELAY, SECOND]); expect(x.isRead()).toBe(false); x.lane.changed(); await until(() => x.asked.some(({ endpoint }) => endpoint === SECOND)); await turn(); expect(x.isRead()).toBe(false);
    hold.resolve(); await until(() => x.caught.length === 3); expect(x.isRead()).toBe(true);
    await x.lane.close(); expect(x.isRead()).toBe(false);
  });
  it('starts again once every relay was lost', async () => {
    let up = true; const x = await reading((_ask, signal) => up ? undefined : silent(signal)); x.lane.start(); await until(() => x.caught.length === 1 && factsOf(x).length === 1); expect(x.isRead()).toBe(true);
    up = false; factsOf(x)[0]!.end(stop({ kind: 'error', code: 'connection' })); await turn(); expect(x.isRead()).toBe(false);
  });
  it('one device\'s notice that no page can hold keeps nobody else\'s from being read; that device is named and gets no keys', async () => {
    let odd = ''; const x = await reading(({ authors }) => authors.includes(odd) ? { kind: 'error', code: 'protocol' } : undefined, { device: true }); odd = x.h.s.fx.devices.samPhone.pubkey;
    x.lane.start(); await until(() => x.caught.length === 1); expect(x.says()).toEqual({ read: true, behind: [odd] }); expect(x.behind.at(-1)).toEqual([odd]);
    expect(x.asked.slice(0, 2).map(({ authors }) => authors)).toEqual([x.core.noticeAuthors(0), [x.session.profile.device]]);
  });
  it('one whose notices have no end is known for that a day long, also after the app was closed before it came to any fact', async () => {
    let odd = ''; const how = ({ authors }: Ask) => authors.includes(odd) ? { kind: 'error', code: 'protocol' } as const : undefined, first = await reading(how, { device: true }), held = deferred<CatchUpVerdict>(); odd = first.h.s.fx.devices.samPhone.pubkey;
    first.catchUp.mockImplementation(() => held.promise); first.lane.start(); await until(() => first.catchUp.mock.calls.length === 1); expect(first.saved().notices).toEqual({ [RELAY]: { [odd]: { since: 0, rounds: 10, long: first.h.clock.nowSeconds() } } }); held.resolve('skipped'); await first.lane.close();
    const again = await reading(how, { device: true, saved: first.saved() }); again.lane.start(); await until(() => again.caught.length === 1); expect(again.says()).toEqual({ read: true, behind: [odd] }); expect(again.asked[0]!.authors).not.toContain(odd); expect(again.asked).toHaveLength(3);
  });
  it('waits for a relay that gives facts but takes no question for notices, ten passes long; then it is left out and named, and for a day at once, also after the app was closed', async () => {
    const no = () => ({ kind: 'refused', reason: 'blocked' }) as const, x = await reading(no); x.lane.start(); await until(() => x.caught.length === 1); const named = () => x.checks.at(-1) as { noNotices?: boolean };
    for (let n = 1; n < 10; n++) { expect([n, x.isRead(), named().noNotices]).toEqual([n, false, undefined]); await pass(x); }
    expect(x.caught).toHaveLength(10); expect(x.isRead()).toBe(true); expect(named().noNotices).toBe(true); expect(x.read.at(-1)).not.toBeNull(); await x.lane.close();
    const again = await reading(no, { saved: x.saved() }); again.lane.start(); await until(() => again.caught.length === 1); expect(again.isRead()).toBe(true); expect(again.checks.at(-1)).toMatchObject({ noNotices: true });
    // One that takes the question the next time counts again at once.
    const back = await reading(() => undefined, { saved: x.saved() }); back.lane.start(); expect(back.isRead()).toBe(false); await until(() => back.caught.length === 1); expect(back.isRead()).toBe(true); expect(back.checks.at(-1)).not.toHaveProperty('noNotices');
    // And it is waited for ten passes again, should it fail once more.
    expect(back.saved()).not.toHaveProperty('mute'); await back.lane.close(); const later = await reading(no, { saved: back.saved() }); later.lane.start(); await until(() => later.caught.length === 1); expect(later.isRead()).toBe(false);
  });
  it('leaves out at once one that gives neither facts nor notices, beside one that answers; with facts and no notices it is waited for there too', async () => {
    for (const facts of ['skipped', 'agreed'] as const) {
      const x = await reading(({ endpoint }) => endpoint === SECOND ? { kind: 'error', code: 'connection' } : undefined, { relayUrls: [RELAY, SECOND] }); x.catchUp.mockImplementation(async (index) => index === 1 ? facts : 'agreed');
      x.lane.start(); await until(() => x.caught.length === 1); expect(x.isRead()).toBe(facts === 'skipped'); expect(x.read.at(-1)).not.toBeNull();
    }
  });
  it('waits for one that fails while it hasn\'t been asked for facts yet, or is still giving them, however long that takes', async () => {
    const fails = ({ endpoint }: Ask) => endpoint === SECOND ? { kind: 'error', code: 'connection' } as const : undefined, o = { relayUrls: [RELAY, SECOND] };
    // The other relay's facts take long; this one's turn comes after.
    const held = deferred<CatchUpVerdict>(), x = await reading(fails, o), at = [RELAY, SECOND].sort().indexOf(RELAY); x.catchUp.mockImplementation((index) => index === at ? held.promise : Promise.resolve('skipped'));
    x.lane.start(); await until(() => x.catchUp.mock.calls.length === 1); expect(x.catchUp.mock.calls[0]![0]).toBe(at); await step(x, 90_000); expect(x.isRead()).toBe(false);
    held.resolve('agreed'); await until(() => x.caught.length === 1); expect(x.isRead()).toBe(true);
    // A page of facts came, and the next takes long.
    const next = deferred<null>(), y = await reading(fails, { ...o, page: async (_index, _span, observe) => { if (y.pages++ > 0) return next.promise; observe([JSON.stringify({ id: 'ab'.repeat(32), created_at: y.h.clock.nowSeconds() - 5 })]); return 'read'; } }).then((made) => Object.assign(made, { pages: 0 }));
    y.catchUp.mockImplementation(async (index) => index === at ? 'agreed' : 'unsupported'); y.lane.start(); await until(() => y.pages === 2); await step(y, 90_000); expect(y.isRead()).toBe(false); next.resolve(null); await until(() => y.caught.length === 1); expect(y.isRead()).toBe(false);
  });
  it('the rounds of one without an end add up over openings too short for ten of them', async () => {
    let saved: unknown = null, openings = 0, first = 0; const day = async (): Promise<boolean> => {
      let odd = ''; const x = await reading(async ({ authors }) => { if (!authors.includes(odd)) return undefined; await x.h.clock.advance(14_000); return { kind: 'error', code: 'protocol' }; }, { device: true, ...(saved ? { saved } : {}) }); odd = x.h.s.fx.devices.samPhone.pubkey;
      x.lane.start(); await until(() => x.caught.length === 1); saved = x.saved(); openings++; if (openings === 1) first = (x.saved().notices![RELAY]![odd] as { rounds: number }).rounds; const { read, behind } = x.says(); await x.lane.close(); return read && behind[0] === odd;
    };
    expect(await day()).toBe(false); expect(first).toBeGreaterThan(0); expect(first).toBeLessThan(10); while (openings < 5 && !(await day())); expect(openings).toBeGreaterThan(1); expect(openings).toBeLessThan(5);
  });
  it('one that is down for long isn\'t taken for one that gives no notices', async () => {
    const x = await reading(({ endpoint }) => endpoint === SECOND ? { kind: 'error', code: 'connection' } : undefined, { relayUrls: [RELAY, SECOND] }), at = [RELAY, SECOND].sort().indexOf(SECOND); x.catchUp.mockImplementation(async (index) => index === at ? 'skipped' : 'agreed');
    x.lane.start(); await until(() => x.caught.length === 1); for (let n = 0; n < 11; n++) await pass(x);
    expect(x.asked.filter(({ endpoint }) => endpoint === SECOND).length).toBeGreaterThan(10); expect(x.checks.some((check) => (check as { noNotices?: boolean }).noNotices)).toBe(false); expect(x.saved()).not.toHaveProperty('mute');
  });
  it('a relay the family dropped and took back is read again first', async () => {
    let hold: ReturnType<typeof deferred<void>> | null = null; const x = await reading(async ({ endpoint }) => { if (hold && endpoint === SECOND) await hold.promise; return undefined; }, { relayUrls: [RELAY, SECOND] });
    x.lane.start(); await until(() => x.caught.length === 1); expect(x.isRead()).toBe(true); await x.h.relays(x.core, [RELAY]); x.lane.changed(); await until(() => x.caught.length === 2); expect(x.isRead()).toBe(true);
    hold = deferred<void>(); const n = x.asked.length; await x.h.relays(x.core, [RELAY, SECOND]); x.lane.changed(); await until(() => x.asked.slice(n).some(({ endpoint }) => endpoint === SECOND)); await turn(); expect(x.isRead()).toBe(false);
    hold.resolve(); await until(() => x.caught.length === 3); expect(x.isRead()).toBe(true);
  });
  it('what a question brings that was put before every relay was lost doesn\'t count after', async () => {
    const later: ReturnType<typeof deferred<void>>[] = []; let first = true; const x = await reading(async () => { if (first) return undefined; const answer = deferred<void>(); later.push(answer); await answer.promise; return undefined; });
    x.lane.start(); await until(() => x.caught.length === 1 && factsOf(x).length === 1); expect(x.isRead()).toBe(true); first = false; x.lane.nudge!(); await until(() => later.length === 1);
    factsOf(x)[0]!.end(stop({ kind: 'error', code: 'connection' })); await until(() => !x.isRead()); later[0]!.resolve(); for (let n = 0; n < 5; n++) await turn(); expect(x.isRead()).toBe(false); for (const answer of later) answer.resolve(); first = true;
  });
  it('this device\'s own notices never hold it up', async () => {
    const x = await reading(() => undefined, { device: true }), all = x.core.noticeAuthors(), some = vi.spyOn(x.core, 'noticeAuthors').mockImplementation(() => all.filter((author) => author !== x.session.profile.device));
    x.lane.start(); await until(() => x.caught.length === 1); some.mockRestore(); expect(x.core.noticeAuthors()).toContain(x.session.profile.device); expect(x.says()).toEqual({ read: true, behind: [] });
  });
  it('one failed question lets nothing out: a pass later the notice is there, read before anything counts as read', async () => {
    let up = false; const x = await reading(() => up ? undefined : { kind: 'error', code: 'connection' }); x.lane.start(); await until(() => x.caught.length === 1); expect(x.isRead()).toBe(false); expect(x.read.at(-1)).not.toBeNull();
    up = true; await pass(x); expect(x.isRead()).toBe(true); expect(x.saved()).not.toHaveProperty('mute');
  });
  it('a relay not asked for want of a free place is still to be asked', async () => {
    const x = await reading(() => ({ kind: 'unavailable', reason: 'busy' })); x.lane.start(); for (let n = 0; n < 40 && x.caught.length === 0; n++) await step(x, 500);
    expect(x.caught).toHaveLength(1); expect(x.isRead()).toBe(false); for (let n = 0; n < 2; n++) await pass(x); expect(x.isRead()).toBe(false);
  });
  it('one that stops midway is asked again: what it hadn\'t given yet isn\'t taken for read', async () => {
    let n = 0; const x = await reading(({ authors }) => authors.length > 1 || n++ > 0 ? { kind: 'error', code: 'connection' } : undefined); x.lane.start(); await until(() => x.caught.length === 1);
    expect(x.isRead()).toBe(false); expect(x.asked.length).toBeGreaterThan(2);
  });
  it('the keys of waiting hellos are all read once since the opening, then a few in each pass', async () => {
    const x = await reading(() => undefined), base = x.core.noticeAuthors(), many = Array.from({ length: 40 }, (_, n) => waitingKey(n));
    vi.spyOn(x.core, 'noticeAuthors').mockImplementation((turn) => turn === undefined ? [...base, ...many] : [...base, ...many.slice(turn % 3 * 16, turn % 3 * 16 + 16)]);
    x.lane.start(); await until(() => x.caught.length === 1); expect(x.isRead()).toBe(true); const first = x.asked.splice(0); expect(new Set(first.flatMap(({ authors }) => authors)).size).toBe(base.length + 40); expect(first.map(({ authors }) => authors.length)).toEqual([base.length + 16, 16, 8]);
    x.lane.nudge!(); await until(() => x.caught.length === 2); expect(x.asked.map(({ authors }) => authors.length)).toEqual([base.length + 16]);
  });
  it('looks again after a minute, not after five, while they are not read', async () => {
    const x = await reading(() => ({ kind: 'unavailable', reason: 'busy' })); x.lane.start(); for (let n = 0; n < 40 && x.caught.length === 0; n++) await step(x, 500);
    expect(x.ports.factsRead).toBeTypeOf('function'); expect(x.isRead()).toBe(false); const before = x.asked.length; await step(x, 60_500); expect(x.asked.length).toBeGreaterThan(before);
  });
});
