import type { Fathom } from '../core';
import type { Held } from '../core/ports';
import type { FiniteFactReceive, SyncQuery } from '../core/sync/finite-receive-types';
import type { EndpointTarget, OutboxConfiguration } from '../core/sync/outbox';
import type { FiniteFactBatchReply, FiniteFactReceiveCallbacks, FiniteFactReceiveSummary, FiniteFactReceiveTransportOperation } from './finite-receive';
import type { OutboxTransport } from './outbox-driver';
import type { LiveLane, LiveLanePorts } from './runtime-outbox';
import type { LiveRelayState } from './sync-status';
import { openWhenFree } from './receive-turn';
import { MAX_PENDING_WRAPS, MAX_WRAP_ATTEMPTS, routeDeviceWrap, WRAP_OVERLAP_SEC, wrapBasis } from './wrap-router';
import { sha256 } from '@noble/hashes/sha2.js';
import { toHex, utf8 } from '../core/bytes';
import { FACT_PAGE_OVERLAP_SEC, keepRelays, NEG_RETRY_SEC, notePage, PAGES_PER_PASS, pageEntry, pageStop, PARTIAL_RESTART_SEC, readPagingProgress, sweep, PAGE_CEILING_SEC, type PageCursor, type PageRead, type PagingProgress } from './catch-up-paging';

/** The pool view's standing subscription (spec 05 §6 live): REQ kept open after EOSE, events in credit-bounded batches. */
export interface LiveSubscriptionTransport {
  live(query: SyncQuery, callbacks: FiniteFactReceiveCallbacks, signal: AbortSignal): FiniteFactReceiveTransportOperation;
}
/** The pool view's finite read, used here for the paged read of this device's gift wraps (spec 05 §6, task 12a) on the device-authenticated connection. */
interface PagedWrapTransport {
  receive(query: SyncQuery, callbacks: FiniteFactReceiveCallbacks, signal: AbortSignal): FiniteFactReceiveTransportOperation;
}

/** Spec 05 §6 (task 12a): the wraps this session's router already settled (a record, epoch, root or setup delivery taken), by id, per Core (a session): the paged
 * wrap read re-reads its 3-day overlap every pass and the live wrap REQ re-sends its window on each resubscription, and neither is offered again. Bounded,
 * oldest forgotten first. A wrap nothing could open (`none`) is not remembered: a later change (a setup starting) may open it. */
const routedWraps = new WeakMap<object, Set<string>>();
const MAX_ROUTED_WRAPS = 4096;
/** Spec 05 §6: catch-up passes begun, per Core (a session): each pass starts from the next relay, so a flooded relay can't starve those after it in a session too short for a whole
 * pass. Kept per Core and not per lane, since a phone's lane closes on hide and a new one starts on return. In memory only: a new session begins at the first relay. */
const catchUpTurns = new WeakMap<object, number>();
const wrapIdOf = (wire: string): string | null => pageEntry(wire)?.id ?? null;
/** Spec 05 §6 (task 12a): how far a relay's agreement must have moved on before its paging cursor is moved up to it. */
const AGREED_STEP_SEC = 3600;
/** Comparisons in a row that timed out after the relay had answered, before the relay is paged for a day like one without NIP-77. */
const SLOW_PASSES = 3;
/** Spec 05 §6 (decided here): live subscriptions on at most three relays, leaving the pool's fourth connection for publishing and catch-up elsewhere. */
export const LIVE_RELAYS = 3;
/**
 * The relays that get a live subscription: the first `LIVE_RELAYS` in the order the accepted family record lists them, so the family's own relay, listed first,
 * is always live. `configuration.relays` is sorted by endpoint id (a stable revision), so the record's order is read back through each target's aliases (the
 * spellings the record wrote); an endpoint written twice counts once, at its first place. `relay` is the target's index in `configuration.relays`, which
 * the receive pipeline and the catch-up address it by.
 */
export function liveTargets(relays: readonly EndpointTarget[], listed: readonly string[]): { target: EndpointTarget; relay: number }[] {
  const place = (target: EndpointTarget): number => { const at = target.aliases.map(alias => listed.indexOf(alias)).filter(index => index >= 0); return at.length ? Math.min(...at) : Infinity; };
  return relays.map((target, relay) => ({ target, relay, place: place(target) }))
    .sort((a, b) => a.place - b.place || a.relay - b.relay).slice(0, LIVE_RELAYS).map(({ target, relay }) => ({ target, relay }));
}
/** `since` overlap on every (re)subscription; duplicates are dropped by the receive pipeline, never ordered by created_at. */
export const LIVE_OVERLAP_SEC = 600;
export { WRAP_OVERLAP_SEC };
const FACT_LIMIT = 128, WRAP_LIMIT = 128;
const BACKOFF_MS = [1_000, 5_000, 15_000, 60_000] as const;
/** A subscription counts as healthy (its backoff resets) only once it has stayed open this long after EOSE. */
export const LIVE_HEALTHY_MS = 60_000;
/** Spec 05 §6: live delivers what is new; a back-dated fact (written offline, published later) arrives with the next periodic catch-up. */
export const CATCH_UP_EVERY_MS = 5 * 60_000;

/** Spec 05 §6 per-relay live state, worst last: what a relay shows when its two subscriptions differ. */
const WORSE: Record<LiveRelayState, number> = { connected: 0, waiting: 1, unreachable: 2, refused: 3 };
interface Subscription {
  readonly relay: number; readonly endpoint: string; readonly kind: 'facts' | 'wraps';
  since: number; failures: number; eose: boolean;
  /** Pending reset of `failures` once the subscription has stayed healthy LIVE_HEALTHY_MS after EOSE. */
  healthy: (() => void) | null;
  /** Immediate re-subscriptions since the last accepted batch; past three the backoff applies (no spin on a stuck event). */
  quick: number;
  controller: AbortController | null; operation: FiniteFactReceiveTransportOperation | null;
  /** The `since` this subscription's REQ (and so its Core receive scope) was opened with. */
  openSince: number; retry: (() => void) | null; settled: Promise<void>;
}

/** The two fields the page reads from a received wire before the pipeline: its kind (checked page-side) and created_at (the next `since`). */
const meta = (wire: string): { kind: unknown; createdAt: number | null; event: unknown } | null => {
  try {
    const event: unknown = JSON.parse(wire);
    if (!event || typeof event !== 'object') return null;
    const value = (event as { created_at?: unknown }).created_at;
    return { kind: (event as { kind?: unknown }).kind, createdAt: Number.isSafeInteger(value) ? value as number : null, event };
  } catch { return null; }
};

/** The live lane body: standing subscriptions for this device's family facts and its device-addressed gift wraps on each live relay,
 * and catch-up of every configured relay on the ingress lane when it starts (profile open, resume, record change, Sync now), followed by a pass of the
 * identity inbox (`ports.inbox`).
 * EOSE only marks a relay as connected; it never claims completeness. */
export function createRuntimeLive(ports: LiveLanePorts): LiveLane {
  const core = ports.core, subscriptions = new Set<Subscription>(), work = new Set<Promise<unknown>>();
  let closed = false, started = false, basis: string | null = null, generation = 0;
  let network: Held | null = null, transport: (OutboxTransport & Partial<LiveSubscriptionTransport>) | null = null;
  let configuration: OutboxConfiguration | null = null, catchingUp = false, again = false, periodic: (() => void) | null = null;
  /** A second look at the basis after a drive that found it unchanged (`changed`). */
  let recheck: (() => void) | null = null;
  const states = new Map<string, LiveRelayState>(), stopping = new AbortController();
  /** Device-addressed wraps not yet final (spec 04 §4: a delivery can come before the record, binding or config it needs), by wire; tried again after each change. */
  const pendingWraps = new Map<string, object>();
  // Remember each verdict's snapshot without retaining old private snapshots.
  const snapshotGenerations = new WeakMap<object, object>(), noSnapshot = {};
  function snapshotGeneration(): object {
    const snapshot = core.snapshot();
    if (snapshot === null) return noSnapshot;
    let token = snapshotGenerations.get(snapshot);
    if (!token) { token = {}; snapshotGenerations.set(snapshot, token); }
    return token;
  }
  let routing: Promise<void> = Promise.resolve();
  /** How often each held wrap has been offered under `attemptsBasis` (the record, vault configs and key access); past MAX_WRAP_ATTEMPTS it waits for a new basis. */
  const attempts = new Map<string, number>();
  let attemptsBasis = '', retrying = false, dirty = false;
  const report = (error: unknown): void => { try { ports.onError(error); } catch { /* A report grants no authority. */ } };
  const routed = routedWraps.get(core) ?? new Set<string>(); routedWraps.set(core, routed);
  const settled = (wire: string): boolean => { const id = wrapIdOf(wire); return id !== null && routed.has(id); };
  const alive = (): boolean => !closed && ports.current() === core;
  const own = <T>(promise: Promise<T>): Promise<T> => { const tracked = promise.then(() => {}, () => {}); work.add(tracked); void tracked.then(() => work.delete(tracked)); return promise; };
  const basisOf = (): string | null => {
    const snapshot = core.snapshot();
    return snapshot ? JSON.stringify([snapshot.ledger.record.eventId, core.keyAccessRevision]) : null;
  };
  /** Each subscription's own state, by `${kind} ${endpoint}`: a relay shows the worse of its two (05 §6), so the wraps subscription answering never makes a relay
   * whose facts subscription is down read connected. */
  const parts = new Map<string, LiveRelayState>();
  function relayState(endpoint: string, value: LiveRelayState, kind?: Subscription['kind']): void {
    if (closed) return;
    for (const which of kind ? [kind] : ['facts', 'wraps'] as const) parts.set(`${which} ${endpoint}`, value);
    const facts = parts.get(`facts ${endpoint}`) ?? 'waiting', wraps = parts.get(`wraps ${endpoint}`) ?? 'waiting';
    value = WORSE[facts] >= WORSE[wraps] ? facts : wraps;
    if (states.get(endpoint) === value) return;
    states.set(endpoint, value);
    try { ports.relays(new Map(states)); } catch (error) { report(error); }
  }
  /** One standing subscription; it re-subscribes itself after a stop with a bounded backoff. */
  function subscribe(sub: Subscription): void {
    if (!alive() || !transport?.live) return;
    const mine = generation, controller = new AbortController(); sub.controller = controller; sub.eose = false;
    const settled = (async () => {
      let query: SyncQuery;
      sub.openSince = Math.max(0, sub.since);
      if (sub.kind === 'facts') {
        const captured = await withReceive(sub, controller.signal, async capability => capability.query);
        if (!captured) { if (!controller.signal.aborted) relayState(sub.endpoint, 'waiting', sub.kind); return 'retry' as const; }
        query = captured;
      } else query = { endpoint: sub.endpoint, filter: { kinds: [1059], '#p': [ports.device], limit: WRAP_LIMIT, since: Math.max(0, sub.since) } };
      if (!alive() || mine !== generation || controller.signal.aborted) return 'stop' as const;
      const callbacks: FiniteFactReceiveCallbacks = {
        batch: (_sequence, wires) => ingest(sub, wires),
        authenticate: (challenge, signal) => core.authenticateRelay({ endpoint: sub.endpoint, challenge }, signal),
        eose: () => {
          sub.eose = true; relayState(sub.endpoint, 'connected', sub.kind);
          // EOSE alone does not reset the backoff (a relay that answers EOSE then fails would retry every second); staying open does.
          sub.healthy?.();
          sub.healthy = ports.timers.schedule(LIVE_HEALTHY_MS, () => { sub.healthy = null; if (sub.controller === controller && !controller.signal.aborted) sub.failures = 0; });
        },
      };
      const operation = transport!.live!(query, callbacks, controller.signal); sub.operation = operation;
      const summary: FiniteFactReceiveSummary = await operation.result;
      await operation.settled;
      sub.operation = null; sub.healthy?.(); sub.healthy = null;
      if (!alive() || mine !== generation || controller.signal.aborted) return 'stop' as const;
      const stop = summary.stop;
      if ((stop.kind === 'bounded' || stop.kind === 'unavailable' && stop.reason === 'stale-scope') && sub.quick++ < 3) return 'now' as const;
      if (stop.kind === 'refused' || stop.kind === 'unavailable' && stop.reason === 'auth-unavailable') relayState(sub.endpoint, 'refused', sub.kind);
      else if (stop.kind === 'error' || stop.kind === 'unavailable') relayState(sub.endpoint, 'unreachable', sub.kind);
      return 'retry' as const;
    })().then(next => {
      if (next === 'stop' || !alive() || mine !== generation) return;
      if (next === 'now') { subscribe(sub); return; }
      later(sub, mine);
    }, error => {
      sub.operation = null; sub.healthy?.(); sub.healthy = null;
      report(error); relayState(sub.endpoint, 'unreachable', sub.kind);
      // A failed subscribe is retried with the same backoff as a failed subscription.
      if (alive() && mine === generation && !controller.signal.aborted) later(sub, mine);
    });
    sub.settled = own(settled);
  }
  /** Re-subscribe after 1, 5, 15, then 60 s; the step resets only after a healthy spell (EOSE + LIVE_HEALTHY_MS). */
  function later(sub: Subscription, mine: number): void {
    const delay = BACKOFF_MS[Math.min(sub.failures++, BACKOFF_MS.length - 1)]!;
    sub.retry?.();
    sub.retry = ports.timers.schedule(delay, () => { sub.retry = null; if (alive() && mine === generation) subscribe(sub); });
  }
  /** The Core admits one finite receive at a time, shared with catch-up and explicit operations: this lane opens it only for the
   * moment it needs it (one at a time across its own subscriptions), waits while another holder has it, and lets a waiting
   * ingress operation (catch-up, repair, an explicit receive) go first. */
  let exclusive: Promise<unknown> = Promise.resolve();
  function withReceive<T>(sub: Subscription, signal: AbortSignal, use: (capability: FiniteFactReceive) => Promise<T>): Promise<T | null> {
    return withReceiveAt(sub.relay, sub.openSince, signal, use);
  }
  function withReceiveAt<T>(relay: number, since: number, signal: AbortSignal, use: (capability: FiniteFactReceive) => Promise<T>): Promise<T | null> {
    const run = exclusive.then(async () => {
      if (!alive() || signal.aborted) return null;
      const open = await openWhenFree(core, input => core.openFiniteFactReceive(input), { relayIndex: relay, limit: FACT_LIMIT, since, signal },
        ports.timers, { yieldTo: true });
      if (open?.kind !== 'ready') return null;
      try { return alive() && !signal.aborted ? await use(open.operation) : null; } finally { open.operation.cancel(); }
    });
    exclusive = run.catch(() => {});
    return run;
  }
  /** Received events go through the ordinary receive pipeline, in order, one batch at a time (the Worker holds the next batch until this answers). */
  async function ingest(sub: Subscription, wires: readonly string[]): Promise<FiniteFactBatchReply> {
    if (!alive()) return 'unavailable';
    try {
      if (sub.kind === 'facts') {
        // Page-side check: only facts go to the facts pipeline; anything else is dropped.
        const facts = wires.map(wire => ({ wire, seen: meta(wire) })).filter(({ seen }) => seen?.kind === 4460);
        const reply = !facts.length ? 'ack' : await withReceive(sub, sub.controller?.signal ?? stopping.signal, async capability => {
          for (const { wire, seen } of facts) {
            const result = await capability.ingest(wire);
            if (result.kind === 'refused' || result.scope !== 'live') return 'unavailable' as const; // scope changed: re-subscribe afresh
            if (seen!.createdAt !== null) sub.since = Math.max(sub.since, seen!.createdAt - LIVE_OVERLAP_SEC);
          }
          return 'ack' as const;
        });
        if (reply !== 'ack') return 'unavailable';
      } else {
        const events: unknown[] = [];
        for (const wire of wires) {
          const seen = meta(wire);
          if (seen?.kind !== 1059) continue; // Page-side check: only gift wraps reach `receive` from this subscription.
          events.push(seen.event); if (seen.createdAt !== null) sub.since = Math.max(sub.since, seen.createdAt - WRAP_OVERLAP_SEC);
        }
        // Wraps addressed to this device are kept by the ordinary pipeline, then opened by the 1059 router (record, epoch, root, setup).
        if (events.length) { await core.receive(events); await route(wires.filter(wire => meta(wire)?.kind === 1059)); }
      }
      if (!alive()) return 'unavailable';
      sub.quick = 0;
      try { ports.synced(); } catch (error) { report(error); }
      return 'ack';
    } catch (error) { report(error); return 'failed'; }
  }
  /** Opens each wrap through the router, one at a time across subscriptions (the Core admits one device envelope of each kind at a time). */
  function route(wires: readonly string[]): Promise<void> {
    const run = routing.then(async () => {
      for (const wire of wires) {
        if (!alive()) return;
        if (settled(wire)) { pendingWraps.delete(wire); attempts.delete(wire); continue; }
        try {
          const judged = snapshotGeneration();
          if (pendingWraps.has(wire)) pendingWraps.set(wire, judged);
          const outcome = await routeDeviceWrap(core, wire, stopping.signal, ports.deviceSetupWrap);
          if (outcome.kind === 'done' && outcome.as !== 'none') {
            const id = wrapIdOf(wire);
            if (id !== null) { routed.delete(id); routed.add(id); if (routed.size > MAX_ROUTED_WRAPS) routed.delete(routed.values().next().value!); }
          }
          if (outcome.kind === 'retry') {
            syncBasis(); pendingWraps.delete(wire); pendingWraps.set(wire, judged); attempts.set(wire, (attempts.get(wire) ?? 0) + 1);
            if (pendingWraps.size > MAX_PENDING_WRAPS) { const oldest = pendingWraps.keys().next().value!; pendingWraps.delete(oldest); attempts.delete(oldest); }
            // A change can arrive before this first verdict enters the pending
            // map. Another wrap's newer verdict must not hide that missed change.
            if (alive() && snapshotGeneration() !== judged) retryWraps();
          } else { pendingWraps.delete(wire); attempts.delete(wire); }
        } catch (error) { report(error); }
      }
    });
    routing = run.catch(() => {});
    return run;
  }
  /** After a change (a record, binding or key arrived): offer the held wraps again, until a round accepts none (each acceptance can unlock another).
   * One loop at a time: a change while it runs marks it dirty and it goes round once more for the newest snapshot. */
  function syncBasis(): void {
    const basis = wrapBasis(core.snapshot(), core.keyAccessRevision);
    if (basis !== attemptsBasis) { attemptsBasis = basis; attempts.clear(); }
  }
  function retryableWraps(): string[] {
    const token = snapshotGeneration();
    return [...pendingWraps].filter(([wire, judged]) => judged !== token && (attempts.get(wire) ?? 0) < MAX_WRAP_ATTEMPTS).map(([wire]) => wire);
  }
  function retryWraps(): void {
    syncBasis();
    // Only a new snapshot (a record, fact, binding or key arrived) can change a held wrap's verdict.
    if (!retryableWraps().length) return;
    if (retrying) { dirty = true; return; }
    retrying = true;
    void own((async () => {
      try {
        do {
          dirty = false;
          for (let round = 0; round < 4 && pendingWraps.size && alive(); round++) {
            const held = retryableWraps();
            if (!held.length) break;
            const before = pendingWraps.size;
            await route(held);
            if (pendingWraps.size >= before && held.every(wire => pendingWraps.has(wire))) break;
          }
          if (dirty) {
            syncBasis();
            dirty = retryableWraps().length > 0;
          }
        } while (dirty && alive());
      } finally { retrying = false; }
    })());
  }
  /** The family-fact filter (authors and tiers) the Core reads this relay under, as a digest: a cursor saved under another filter does not cover the facts this
   * one adds (a new member's device, a newly readable tier), so the sweep starts again from the family's start. Null when the Core does not open a read now. */
  function factScope(relay: number): Promise<string | null> {
    return withReceiveAt(relay, 0, stopping.signal, async capability => {
      const filter = capability.query.filter;
      return toHex(sha256(utf8(JSON.stringify([[...filter.authors].sort(), [...filter['#v']].sort()])))).slice(0, 32);
    });
  }
  /** Spec 05 §6 (task 12a): the paged read of family facts from one relay without NIP-77, on the ingress lane a page at a time, from its saved cursor. */
  async function pageFacts(index: number, cursor: PageCursor, taken: () => void): Promise<'ended' | 'more' | 'stopped' | null> {
    const paging = ports.paging; if (!paging) return null;
    const scope = await factScope(index);
    if (scope === null || !alive()) return null;
    if (cursor.scope !== scope) { cursor.since = 0; delete cursor.until; delete cursor.top; cursor.scope = scope; }
    const now = ports.clock.nowSeconds();
    return await sweep(cursor, FACT_PAGE_OVERLAP_SEC, now, async span => {
      if (!alive()) return null;
      const page: PageRead = { ids: [], oldest: null, newest: null };
      const stop = await paging.page(index, span, wires => notePage(page, wires), stopping.signal);
      if (stop === 'cut') page.cut = true;
      if (!alive() || stop !== 'read' && (stop !== 'cut' || page.ids.length === 0)) return null;
      taken();
      return page;
    }, PAGES_PER_PASS, now + PAGE_CEILING_SEC);
  }
  /** Spec 05 §6 (task 12a): the paged read of the gift wraps addressed to this device, on every relay (none compares them by NIP-77), beyond the live 3-day span. */
  async function pageWraps(endpoint: string, cursor: PageCursor): Promise<void> {
    const read = (transport as Partial<PagedWrapTransport> | null)?.receive;
    if (typeof read !== 'function' || !/^[0-9a-f]{64}$/.test(ports.device)) return;
    const now = ports.clock.nowSeconds();
    await sweep(cursor, WRAP_OVERLAP_SEC, now, async span => {
      if (!alive() || !transport) return null;
      const page: PageRead = { ids: [], oldest: null, newest: null };
      const query: SyncQuery = { endpoint, filter: { kinds: [1059], '#p': [ports.device], limit: span.limit, since: span.since, ...(span.until === undefined ? {} : { until: span.until }) } };
      const operation = read.call(transport, query, {
        batch: async (_sequence, wires) => { const reply = await takeWraps(wires); if (reply === 'ack') notePage(page, wires); return reply; },
        authenticate: (challenge, signal) => core.authenticateRelay({ endpoint, challenge }, signal),
      }, stopping.signal);
      const summary = await operation.result;
      await operation.settled;
      const stop = pageStop(summary.stop);
      if (stop === 'cut') page.cut = true;
      return alive() && (stop === 'read' || stop === 'cut' && page.ids.length > 0) ? page : null;
    }, PAGES_PER_PASS, now + PAGE_CEILING_SEC);
  }
  /** Wraps from a paged read go the way the live wrap REQ's do: kept by the ordinary pipeline, then opened by the 1059 router. */
  async function takeWraps(wires: readonly string[]): Promise<FiniteFactBatchReply> {
    if (!alive()) return 'unavailable';
    try {
      // A wrap this session already settled is neither kept again nor routed again; it still counts for the page.
      const kept = wires.filter(wire => meta(wire)?.kind === 1059 && !settled(wire));
      if (kept.length) { await core.receive(kept.map(wire => JSON.parse(wire) as unknown)); await route(kept); }
      return alive() ? 'ack' : 'unavailable';
    } catch (error) { report(error); return 'failed'; }
  }
  /** Spec 05 §6: after a partial comparison a finished sweep rests for an hour, so a relay's flood costs a bounded read. An unfinished sweep does not rest, nor one the
   * filter has changed under (a new device or a newly readable tier is a new sweep from the family's start, not a restart). */
  async function resting(index: number, cursor: PageCursor, now: number): Promise<boolean> {
    if (cursor.until !== undefined || cursor.swept === undefined || cursor.swept > now || now - cursor.swept >= PARTIAL_RESTART_SEC) return false;
    return cursor.scope === await factScope(index);
  }
  /** One relay's catch-up: Negentropy (unless it failed for want of NIP-77 within the last day), else the paged read; then this device's wraps. */
  async function catchUpRelay(index: number, endpoint: string, progress: PagingProgress | null, targets: readonly string[]): Promise<boolean> {
    const facts = progress ? progress.facts[endpoint] ??= { since: 0 } : null, now = ports.clock.nowSeconds();
    const comparing = !facts || facts.paged === undefined || !(now - facts.paged < NEG_RETRY_SEC);
    let agreed = false, paged = false, read: 'ended' | 'more' | 'stopped' | null = null, rested: number | null = null;
    try {
      // The filter the comparison runs under, taken before it: a binding the comparison brings in (a new device's authors, a newly readable tier) is not covered by
      // its agreement, so the cursor must not record it as covered.
      const scopeBefore = facts && comparing ? await factScope(index) : null;
      const verdict = comparing ? await ports.catchUp(index, stopping.signal) : 'unsupported';
      agreed = verdict === 'agreed';
      if (facts && verdict !== 'slow' && verdict !== 'skipped') delete facts.slow;
      if (facts && agreed) {
        delete facts.paged; delete facts.swept;
        // Agreement covers everything up to now under the Core's filter as it was when the comparison began: a later fallback to paging starts from here (less
        // the overlap), not from the family's start. Moved at most hourly, so an agreeing relay does not rewrite the sealed cursors every pass.
        if (scopeBefore !== null && alive() && (now - facts.since >= AGREED_STEP_SEC || facts.until !== undefined || facts.scope !== scopeBefore)) {
          facts.since = Math.max(facts.since, now); delete facts.until; delete facts.top; facts.scope = scopeBefore;
        }
      }
      // A relay that answers the comparison but times out on every pass would never be compared nor paged: after SLOW_PASSES in a row it is paged for a day.
      let paging = verdict === 'unsupported' || verdict === 'partial';
      if (facts && verdict === 'slow') {
        facts.slow = (facts.slow ?? 0) + 1;
        if (facts.slow >= SLOW_PASSES) { delete facts.slow; facts.paged = now; paging = true; }
      }
      if (facts && paging && alive()) {
        if (verdict === 'unsupported' && comparing) facts.paged = now;
        if (verdict === 'partial' && await resting(index, facts, now)) { paged = true; rested = facts.swept!; }
        else {
          let pages = 0;
          read = await pageFacts(index, facts, () => { pages++; });
          // The panel says a relay is paged only if it was: not when the Core refused the read (its policy), and after a partial comparison only if a page came.
          paged = read !== null && (verdict !== 'partial' || pages > 0);
          if (verdict === 'partial' && read === 'ended') facts.swept = ports.clock.nowSeconds();
        }
      }
    } catch (error) { report(error); agreed = false; }
    // Spec 05 §6 (task 12a): the panel's per-relay "last checked" (agreement, or a paged sweep that reached its end) and whether the relay is paged.
    if (alive() && (agreed || paged)) {
      try { ports.checked?.(endpoint, { checkedAtSec: agreed || read === 'ended' ? ports.clock.nowSeconds() : rested, paged: !agreed }, targets); } catch (error) { report(error); }
    }
    if (progress && alive()) { try { await pageWraps(endpoint, progress.wraps[endpoint] ??= { since: 0 }); } catch (error) { report(error); } }
    return agreed;
  }
  /** Catch-up on the ingress lane: Negentropy per configured relay through the existing comparison and missing-fact fetch, paging a relay without it. */
  function catchUp(): void {
    if (!alive() || !configuration) return;
    if (catchingUp) { again = true; return; }
    catchingUp = true; periodic?.(); periodic = null;
    const targets = configuration.relays.map(target => target.id), relays = targets.length, mine = generation;
    void own((async () => {
      let all = true;
      const paging = ports.paging;
      let progress: PagingProgress | null = null, saved = '';
      if (paging) {
        try { progress = keepRelays(readPagingProgress(await paging.progress.read(), ports.device), targets); }
        catch (error) { report(error); progress = keepRelays(readPagingProgress(null, ports.device), targets); }
        saved = JSON.stringify(progress);
      }
      const turn = catchUpTurns.get(core) ?? 0; catchUpTurns.set(core, turn + 1);
      for (let visited = 0; visited < relays && alive() && mine === generation; visited++) {
        const index = (turn + visited) % relays;
        if (!(await catchUpRelay(index, targets[index]!, progress, targets))) all = false;
        // Saved after each relay, so a reload resumes where this pass got to.
        const next = progress && JSON.stringify(keepRelays(progress, targets));
        if (paging && next && next !== saved && alive()) { try { await paging.progress.write(keepRelays(progress!, targets)); saved = next; } catch (error) { report(error); } }
      }
      if (alive() && mine === generation) { try { ports.caughtUp(all, relays); } catch (error) { report(error); } }
      // Spec 05 §6: then the identity inbox (wraps addressed to this person, opened through the signer oldest first), queued on the ingress lane in turn.
      if (alive() && mine === generation && ports.inbox) { try { await ports.inbox(stopping.signal); } catch (error) { report(error); } }
    })().finally(() => {
      catchingUp = false;
      if (again && alive()) { again = false; catchUp(); return; }
      // While the lane runs (visible and online), catch up again every five minutes: cheap when in sync (NIP-77), and it is
      // how back-dated facts arrive, since the live REQ's `since` only delivers what is new.
      if (alive() && !periodic) periodic = ports.timers.schedule(CATCH_UP_EVERY_MS, () => { periodic = null; if (alive()) catchUp(); });
    }));
  }
  function stopAll(): Promise<void> {
    generation++;
    const settled: Promise<void>[] = [];
    for (const sub of subscriptions) {
      sub.retry?.(); sub.retry = null; sub.healthy?.(); sub.healthy = null; sub.controller?.abort(); sub.operation?.cancel(); settled.push(sub.settled);
    }
    subscriptions.clear();
    return Promise.all(settled).then(() => {});
  }
  function startAll(): void {
    if (!alive() || !configuration) return;
    const now = ports.clock.nowSeconds();
    const storage = core.snapshot()?.ledger.record.storage;
    liveTargets(configuration.relays, storage?.mode === 2 ? storage.relays : []).forEach(({ target, relay }) => {
      relayState(target.id, 'waiting');
      for (const kind of ['facts', 'wraps'] as const) {
        const sub: Subscription = { relay, endpoint: target.id, kind, since: now - (kind === 'facts' ? LIVE_OVERLAP_SEC : WRAP_OVERLAP_SEC), failures: 0, eose: false, quick: 0, healthy: null,
          controller: null, operation: null, openSince: 0, retry: null, settled: Promise.resolve() };
        subscriptions.add(sub); subscribe(sub);
      }
    });
  }
  async function run(): Promise<void> {
    try {
      if (!alive()) return;
      basis = basisOf();
      const read = await core.outbox().read();
      if (!alive()) return;
      configuration = read.configuration;
      if (configuration.mode !== 2 || !configuration.relays.length || configuration.invalid.some(issue => issue.role === 'relay')) return;
      network = await ports.acquireNetwork();
      if (!alive()) return;
      // The view follows the body's current configuration, so a relay list change re-scopes it before new subscriptions start.
      transport = await ports.load(Object.freeze({ role: 'live' as const, clock: ports.clock, timers: ports.timers, active: alive,
        configuration: () => alive() ? configuration : null,
        authenticate: (input: { endpoint: string; challenge: string }, signal: AbortSignal) => core.authenticateRelay(input, signal) }));
      if (!alive()) return;
      if (typeof (transport as Partial<LiveSubscriptionTransport>).live !== 'function') return;
      startAll();
      // Catch-up needs the pool's Negentropy; without it the live `since` span is the only (bounded) catch-up.
      if (typeof (transport as { negentropy?: unknown }).negentropy === 'function') catchUp();
    } catch (error) { if (!closed) report(error); }
  }
  let closing: Promise<void> | null = null;
  const lane: LiveLane = {
    start() { if (started || closed) return; started = true; void own(run()); },
    /** Idempotent: re-subscribes only when the accepted record or key access changed (a new configuration or new readable tiers/authors). */
    changed() {
      if (!started || closed || !transport || !alive()) return;
      retryWraps();
      const next = basisOf();
      if (next === basis) {
        // The Core moves key access only after it has told its subscribers of the settle that caused it (a root installed, keys refreshed), so a drive from
        // that notification sees the old revision: looked at once more after this turn, or the facts subscription keeps the tiers it opened with.
        if (recheck === null) recheck = ports.timers.schedule(0, () => { recheck = null; if (!closed && basisOf() !== basis) lane.changed(); });
        return;
      }
      basis = next;
      void own((async () => {
        await stopAll();
        if (!alive()) return;
        const read = await core.outbox().read();
        if (!alive()) return;
        if (read.configuration.revision !== configuration?.revision) { configuration = read.configuration; states.clear(); parts.clear(); }
        startAll(); if (typeof (transport as { negentropy?: unknown } | null)?.negentropy === 'function') catchUp();
      })().catch(report));
    },
    nudge() { if (started && !closed && typeof (transport as { negentropy?: unknown } | null)?.negentropy === 'function') catchUp(); },
    // A person's press (01 §2): its own inbox pass goes onto the ingress lane first, asking about the freed wraps it already holds before any relay read, so a
    // slow relay cannot run the ask past the tap's 30 seconds; then the catch-up as Sync now, whose inbox pass reads the relays.
    pressed() {
      if (!started || closed) return;
      if (ports.inbox && alive()) void own(ports.inbox(stopping.signal, true).catch(report));
      if (typeof (transport as { negentropy?: unknown } | null)?.negentropy === 'function') catchUp();
    },
    close() {
      if (closing) return closing;
      closed = true; stopping.abort(); periodic?.(); periodic = null; recheck?.(); recheck = null;
      closing = (async () => {
        await stopAll();
        await Promise.allSettled([...work]);
        const current = transport; transport = null;
        if (current) { try { await current.close(); } catch (error) { report(error); } }
        const held = network; network = null;
        if (held) await held.release();
      })();
      return closing;
    },
  };
  return lane;
}
