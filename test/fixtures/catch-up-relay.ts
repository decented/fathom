import { setImmediate } from 'node:timers/promises';
import { epochId, fromHex, readFactTags, tierKey, wireJson, type VerifiedEvent } from '../../src/lib/core';
import { insecureSeededRng } from '../../src/lib/core/ports';
import type { Fathom } from '../../src/lib/core/session';
import type { Store } from '../../src/lib/core/store/store';
import type { scenario } from './scenario';
import { NOW, runtimeOutboxFixture, until } from './runtime-outbox';
import { encodeFrame, U64_MAX } from '../../src/lib/core/sync/negentropy/codec';
import { sealFact } from '../../src/lib/core/events/seal';
import type { DeviceKey } from '../../src/lib/core/events/fact-event';
import type { SyncQuery } from '../../src/lib/core/sync/finite-receive-types';
import { startFiniteFactsQuery } from '../../src/lib/platform/browser/finite-facts';
import type { FiniteFactReceiveCallbacks, FiniteFactReceiveSummary } from '../../src/lib/app/finite-receive';
import type { FactComparisonSummary, FactComparisonTransport } from '../../src/lib/app/fact-comparison';
import { createRuntimeOutboxCoordinator, type LiveLane, type LiveLanePorts, type CatchUpVerdict } from '../../src/lib/app/runtime-outbox';
import { createRuntimeLive } from '../../src/lib/app/runtime-live';

type Scenario = ReturnType<typeof scenario>;

/**
 * A fake relay for catch-up tests: a list of signed events, answered through the Worker's real `startFiniteFactsQuery` (so a page's batches, its queue and its
 * event limit are the real ones) and with one flat Negentropy reply naming every event it holds. Above it everything is real: the coordinator, the Core and its limits.
 * `delivery`: 'steady' (the default) is what a Worker sees of a healthy relay: the first frame starts a batch, the page has the batch a message away, and the frames that came
 * meanwhile make the next batch, never overrunning the queue, so a page comes as `[e1]`, then the rest. 'trickle' sends one frame a task (batches of one). 'burst' sends a whole
 * answer in one task (one batch, and past 64 rows the Worker's queue limit).
 */
export interface FakeRelayOptions { delivery?: 'steady' | 'trickle' | 'burst'; negentropy?: 'answers' | 'refuses';
  /** A question by counter (`#c`): answered unless this says that the relay turns it down, or overlooks that part of it. */
  counters?: 'refuses' | 'overlooks';
  /** The most events a page of this relay holds, whatever is asked for. */
  cap?: number;
  /** The ids of those it gives after all others of their second; without this the order in a second is by id. */
  late?: ReadonlySet<string> }
export function fakeRelay(events: VerifiedEvent[], nowMs: () => number, options: FakeRelayOptions = {}) {
  /** `notices`: the questions for notices of removals, kept apart from those a test of the catch-up counts. */
  const log = { notices: [] as Record<string, unknown>[], reqs: [] as Record<string, unknown>[], batches: [] as number[], comparisons: 0 };
  const matches = (event: VerifiedEvent, filter: Record<string, unknown>): boolean => {
    const has = (name: string, value: string): boolean => { const list = filter[name] as readonly string[] | undefined; return list === undefined || list.includes(value); };
    return has('ids', event.id) && has('authors', event.pubkey) && (filter['kinds'] as readonly number[]).includes(event.kind)
      && (filter['#v'] === undefined || event.tags.some(tag => tag[0] === 'v' && has('#v', tag[1]!)))
      && (filter['#c'] === undefined || options.counters === 'overlooks' || event.tags.some(tag => tag[0] === 'c' && has('#c', tag[1]!)))
      && (filter['#p'] === undefined || event.tags.some(tag => tag[0] === 'p' && has('#p', tag[1]!)))
      && (filter['since'] === undefined || event.created_at >= (filter['since'] as number)) && (filter['until'] === undefined || event.created_at <= (filter['until'] as number));
  };
  const receive = (query: SyncQuery, callbacks: FiniteFactReceiveCallbacks, signal: AbortSignal) => {
    let serial = 0, open = true, outstanding = 0, started = false;
    const delivery = options.delivery ?? 'steady';
    const operation = startFiniteFactsQuery(query, {
      async sendWire(frame) {
        const [verb, subscription, filter] = JSON.parse(frame) as [string, string, Record<string, unknown>];
        if (verb === 'CLOSE') { open = false; return; }
        if (verb !== 'REQ') return;
        ((filter['kinds'] as number[])[0] === 4470 ? log.notices : log.reqs).push(filter);
        const rows = events.filter(event => matches(event, filter)).sort((a, b) => b.created_at - a.created_at || Number(options.late?.has(a.id) ?? false) - Number(options.late?.has(b.id) ?? false) || (a.id < b.id ? -1 : 1)).slice(0, Math.min(options.cap ?? Infinity, filter['limit'] as number)), closed = filter['#c'] !== undefined && options.counters === 'refuses';
        // The answer goes out after the REQ's own send has returned, as a socket's frames do.
        void (async () => {
          await setImmediate();
          if (closed) { if (open) operation.receive(JSON.stringify(['CLOSED', subscription, 'unsupported: filter'])); return; }
          for (const event of rows) {
            if (!open) return;
            if (delivery !== 'burst') { while (outstanding >= 48 && open) await setImmediate(); if (!open) return; }
            outstanding++; operation.receive(JSON.stringify(['EVENT', subscription, JSON.parse(wireJson(event))]));
            if (delivery === 'trickle') await setImmediate();
            else if (delivery === 'steady' && !started) { started = true; for (let turn = 0; turn < 8; turn++) await Promise.resolve(); }
          }
          if (open) operation.receive(JSON.stringify(['EOSE', subscription]));
        })();
      },
      batch: async (sequence, wires) => { log.batches.push(wires.length); if (delivery === 'steady') await setImmediate(); const reply = await callbacks.batch(sequence, wires); outstanding -= wires.length; return reply; },
      authenticate: async () => ({ kind: 'unavailable', reason: 'test' }), nextSubscription: () => 'catch-up-' + ++serial,
      monotonicNowMs: nowMs, nowSeconds: () => Math.floor(nowMs() / 1000), timers: { schedule: () => () => {} }, yieldTask: async () => {},
    }, signal);
    return { result: operation.result, settled: operation.settled, cancel: () => operation.cancel() };
  };
  const negentropy: FactComparisonTransport['negentropy'] = (scope, _initial, callbacks, signal) => {
    const result = Promise.resolve().then(async (): Promise<FactComparisonSummary> => {
      log.comparisons++;
      if (options.negentropy === 'refuses') return { stop: { kind: 'refused', reason: 'restricted' }, sentFrames: 1, receivedFrames: 1, binaryBytes: 0 };
      const held = events.filter(event => matches(event, scope.filter as unknown as Record<string, unknown>)).map(event => fromHex(event.id, 32));
      const reply = await callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: held }], 32768), signal);
      if (reply.kind !== 'finished') return { stop: { kind: 'unavailable', reason: 'cancelled' }, sentFrames: 1, receivedFrames: 1, binaryBytes: 37 };
      return { stop: { kind: 'finished', agreement: 'peer-reported' }, sentFrames: 1, receivedFrames: 1, binaryBytes: 37 };
    });
    const settled = result.then(() => {}); void settled.catch(() => {});
    return { result, settled, cancel() {} };
  };
  const stay = (_query: SyncQuery, _callbacks: FiniteFactReceiveCallbacks, signal: AbortSignal) => {
    const end: FiniteFactReceiveSummary = { stop: { kind: 'unavailable', reason: 'cancelled' }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' };
    const result = new Promise<FiniteFactReceiveSummary>(resolve => { signal.addEventListener('abort', () => resolve(end), { once: true }); });
    return { result, settled: result.then(() => {}), cancel() {} };
  };
  return { events, log, transport: { negentropy, receive, live: stay } };
}

/** Real sealed facts by a device, one a second from `from`: what a family's other device wrote while this one was away. */
export function writtenFacts(world: { s: Pick<Scenario, 'fx'> }, count: number, from: number, options: { by?: DeviceKey; owner?: 'mum' | 'dad'; firstCounter?: number } = {}): VerifiedEvent[] {
  const fx = world.s.fx, owner = options.owner ?? 'dad', by = options.by ?? fx.devices[owner === 'dad' ? 'dadPhone' : 'mumPhone'], first = options.firstCounter ?? 100_000;
  const vault = fx.vaults[owner], tier = vault.tiers.family!, epoch = epochId(1, vault.root), key = tierKey(vault.root, epoch, tier), rng = insecureSeededRng('catch-up-written-' + from);
  return Array.from({ length: count }, (_, n) => sealFact({ key: by, tierId: tier, epochId: epoch, tierKey: key, counter: first + n, createdAt: from + n, rng,
    content: { v: 1, type: 'entry', item: (first + n).toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'written away' }, l: String(first + n) } }));
}

/** A pass ingests real facts through the real Core, so it is waited for by the wall clock, not by a count of turns. */
async function settles(check: () => boolean, ms = 1_500_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw Error('a catch-up pass did not end'); await setImmediate(); }
}

/** A store row for an event already held. */
export const heldRow = (event: VerifiedEvent) => { const tags = readFactTags(event); return { id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: false, storedAt: NOW }; };

/** The real coordinator and live lane over a fake relay: `pass()` runs one catch-up pass (a Sync now) and says how it ended. */
export async function catchUpRig(cleanup: (() => Promise<unknown>)[], relayEvents: (h: Awaited<ReturnType<typeof runtimeOutboxFixture>>) => VerifiedEvent[], options: FakeRelayOptions & { idle?: boolean; before?: (h: Awaited<ReturnType<typeof runtimeOutboxFixture>>) => Promise<void>; own?: { core: Fathom; store: Store; device: string } } = {}) {
  const h = await runtimeOutboxFixture(cleanup);
  await options.before?.(h);
  const tab = h.tab(), core = options.own?.core ?? (await tab.open()).fathom(), store = options.own?.store ?? h.stores.mum, slot = createRuntimeOutboxCoordinator();
  const relay = fakeRelay(relayEvents(h), () => h.clock.nowMs(), options);
  let saved: unknown = null, lane: LiveLane | null = null, body: LiveLanePorts | null = null, started = 0;
  const reads: (number | null)[] = [], passes: boolean[] = [], checks: { endpoint: string; checkedAtSec: number | null; paged: boolean }[] = [], verdicts: CatchUpVerdict[] = [];
  const lease = slot.lease({ current: () => core, clock: h.clock, timers: h.clock, env: tab.env, automatic: true, device: options.own?.device ?? h.s.fx.devices.mumPhone.pubkey,
    pagingProgress: { read: async () => { started++; return saved; }, write: async value => { saved = JSON.parse(JSON.stringify(value)); } },
    load: async () => ({ ...h.transport(), ...relay.transport }) as never,
    live(ports) {
      body = ports;
      if (options.idle) return { start() {}, changed() {}, close: async () => {} };
      lane = createRuntimeLive({ ...ports, catchUp: (index, signal) => ports.catchUp(index, signal).then(verdict => { verdicts.push(verdict); return verdict; }),
        factsRead: at => { reads.push(at); ports.factsRead?.(at); },
        caughtUp: (complete, relays) => { passes.push(complete); ports.caughtUp(complete, relays); },
        checked: (endpoint, check, targets) => { checks.push({ endpoint, ...check }); ports.checked?.(endpoint, check, targets); } });
      return lane;
    } });
  slot.select(lease); cleanup.push(() => lease.close().catch(() => {}));
  await until(() => body !== null);
  if (!options.idle) await settles(() => passes.length === 1);
  const held = async () => new Set((await store.events()).map(row => row.id));
  const parked = async () => new Set((await store.parked()).map(row => row.id));
  // A pass the clock started (its five minutes) ends first, so this one is the one reported.
  const pass = async (): Promise<boolean> => { await settles(() => started === passes.length); const count = passes.length; lane!.nudge!(); await settles(() => passes.length === count + 1); return passes.at(-1)!; };
  return { h, core, relay, body: body as unknown as LiveLanePorts, passes, reads, checks, verdicts, held, parked, pass, saved: () => saved as { facts: Record<string, Record<string, unknown>> } };
}
