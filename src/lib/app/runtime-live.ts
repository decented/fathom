import type { Fathom } from '../core';
import { removedHere } from '../core/bindings/signer-only';
import { KIND_REMOVAL_NOTICE } from '../core/events/notice-shape';
import type { Held } from '../core/ports';
import { FINITE_RECEIVE_MAX_AUTHORS, type FiniteFactReceive, type SyncQuery } from '../core/sync/finite-receive-types';
import type { EndpointTarget, OutboxConfiguration } from '../core/sync/outbox';
import type { FiniteFactBatchReply, FiniteFactReceiveCallbacks, FiniteFactReceiveSummary, FiniteFactReceiveTransportOperation } from './finite-receive';
import type { OutboxTransport } from './outbox-driver';
import type { CatchUpVerdict, LiveLane, LiveLanePorts, RestoreInbox } from './runtime-outbox';
import type { LiveRelayState } from './sync-status';
import { openWhenFree } from './receive-turn';
import { hasRemovedDevice } from './keys-waiting';
import { boundDevicesKey, MAX_PENDING_WRAPS, MAX_WRAP_ATTEMPTS, REFUSED_WRAPS_PER_PASS, routeDeviceWrap, WRAP_OVERLAP_SEC, wrapBasis } from './wrap-router';
import { sha256 } from '@noble/hashes/sha2.js';
import { toHex, utf8 } from '../core/bytes';
import { secondReader } from './crowded-second';
import { isLong, noteRound, readByAuthor } from './facts-by-author';
import { type Apart, type NoAnswer, type NoticeRelay, type NoticesRead, noEnd, noticesVerdict, passesNoNotices, readNotices } from './notice-reading';
import { FACT_PAGE_OVERLAP_SEC, keepRelays, MAX_REFUSED_WRAPS, NEG_RETRY_SEC, notePage, PAGE_LIMIT, PAGES_PER_PASS, pageEntry, pageStop, PARTIAL_RESTART_SEC, readPagingProgress, sweep, PAGE_CEILING_SEC, type PageCursor, type PageRead, type PagingProgress } from './catch-up-paging';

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
/** How often one relay is compared in a pass while each comparison names fewer facts than the one before. */
const COMPARISONS = 8;
/** Part of what a saved cursor was read under. Those of older versions lack it: they may be past a second they had only a page of, so such a relay is read from the beginning once more (05 §6). */
const SECONDS_READ = 'seconds';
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
/** Spec 05 §6: how long one page of notices may take, before the relay is left for this pass; and how often one is tried again while another read has the pool's only place. */
export const NOTICE_PAGE_MS = 15_000;
const BUSY_MS = 500, BUSY_TRIES = 20;
const BACKOFF_MS = [1_000, 5_000, 15_000, 60_000] as const;
/** A subscription counts as healthy (its backoff resets) only once it has stayed open this long after EOSE. */
export const LIVE_HEALTHY_MS = 60_000;
/** Spec 05 §6: live delivers what is new; a back-dated fact (written offline, published later) arrives with the next periodic catch-up. */
export const CATCH_UP_EVERY_MS = 5 * 60_000;
/** Spec 02 §2: while a restore waits for a relay it has not read through, the next look comes sooner. */
export const RESTORE_CATCH_UP_EVERY_MS = 30_000;
/** Spec 04 §5 "Facts before sending": how long the other relays have once one has given its facts to the end, and how soon the next look comes while none has. */
export const FACTS_READ_MS = 60_000;

/** Spec 05 §6 per-relay live state, worst last: what a relay shows when its two subscriptions differ. */
const WORSE: Record<LiveRelayState, number> = { connected: 0, waiting: 1, unreachable: 2, refused: 3 };
interface Subscription {
  readonly relay: number; readonly endpoint: string; readonly kind: 'facts' | 'wraps' | 'notices';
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
  /** Key deliveries this device could not take in because its own store is too large (spec 05 §6), by wrap id: kept apart from `pendingWraps`, since a changed snapshot rarely helps and each try reads the
   * whole store. Offered again at each catch-up; `refusedLoaded` once those an earlier session left have been read back. */
  const refusedWraps = new Map<string, string>();
  let refusedLoaded = false;
  /** Those of them that now wait for something else (a binding, a proof): no longer refused, but saved with the refused until they are settled, since the wrap cursor is past them. */
  const owedWraps = new Set<string>();
  function reportRefused(): void {
    const snapshot = core.snapshot();
    try { ports.keysRefused?.(refusedWraps.size === 0 ? null : snapshot && hasRemovedDevice(snapshot) ? 'too-large-removed' : 'too-large'); } catch (error) { report(error); }
  }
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
  /** How often each held wrap has been offered under `attemptsBasis` (the record, vault configs, key access and device bindings); past MAX_WRAP_ATTEMPTS it waits for a new basis. */
  const attempts = new Map<string, number>();
  let attemptsBasis = '', retrying = false, dirty = false;
  const report = (error: unknown): void => { try { ports.onError(error); } catch { /* A report grants no authority. */ } };
  const routed = routedWraps.get(core) ?? new Set<string>(); routedWraps.set(core, routed);
  const settled = (wire: string): boolean => { const id = wrapIdOf(wire); return id !== null && routed.has(id); };
  const alive = (): boolean => !closed && ports.current() === core;
  const own = <T>(promise: Promise<T>): Promise<T> => { const tracked = promise.then(() => {}, () => {}); work.add(tracked); void tracked.then(() => work.delete(tracked)); return promise; };
  const basisOf = (): string | null => {
    const snapshot = core.snapshot();
    return snapshot ? JSON.stringify([snapshot.ledger.record.eventId, core.keyAccessRevision, core.followedKeys(), core.noticeAuthors(0)]) : null;
  };
  /** Spec 02 §2: the inbox may have read a hello that names a new device, whose facts are then fetched straight away: a new pass, and subscriptions, under the wider filter. */
  const widen = (): void => { if (started && alive() && basisOf() !== basis) lane.changed(); };
  /** Each subscription's own state, by `${kind} ${endpoint}`: a relay shows the worse of its two (05 §6), so the wraps subscription answering never makes a relay
   * whose facts subscription is down read connected. */
  const parts = new Map<string, LiveRelayState>();
  function relayState(endpoint: string, value: LiveRelayState, kind?: Subscription['kind']): void {
    // A relay shows whether the family's facts and messages come through; its notices are read again with every catch-up, whatever becomes of their own subscription.
    if (closed || kind === 'notices') return;
    for (const which of kind ? [kind] : ['facts', 'wraps'] as const) parts.set(`${which} ${endpoint}`, value);
    if (factsRead && kind === 'facts' && [...parts].every(([key, state]) => !key.startsWith('facts ') || state === 'unreachable' || state === 'refused')) unread();
    const facts = parts.get(`facts ${endpoint}`) ?? 'waiting', wraps = parts.get(`wraps ${endpoint}`) ?? 'waiting';
    value = WORSE[facts] >= WORSE[wraps] ? facts : wraps;
    if (states.get(endpoint) === value) return;
    states.set(endpoint, value);
    try { ports.relays(new Map(states)); } catch (error) { report(error); }
  }
  /** Spec 04 §5 "Facts before sending": this device's own keys wait until the family's facts are read, so that a removal made meanwhile is known first. That takes one relay that gave them to
   * the end, under the authors and tiers that hold now, and of every other one an answer, a failure or FACTS_READ_MS. Asked afresh when the lane starts and when every facts subscription is down. */
  /** Per relay read to the end: the filter it was read under, and for one whose sweep still rests, the endpoint: what came since is on its live subscription, so it counts once that has answered. */
  const through = new Map<number, { scope: string; live: string | null; part: readonly string[] }>();
  let factsRead = false, renewed = false, unreadSince = 0, waited = false, patience: (() => void) | null = null;
  /** How often the facts were said to be read: a round that adds nothing hasn't read them. */
  let tells = 0;
  const tellRead = (atSec: number | null, behind: readonly string[] = [], part: readonly string[] = []): void => {
    if (atSec !== null) tells++;
    // Those whose notices have no end are named as well, as far as the record lists them: nobody else would get a key anyway.
    const listed = new Set(Object.values(core.snapshot()?.ledger.record.devices ?? {}).flat()), named = atSec === null ? [] : noticesNow().behind.filter(device => listed.has(device));
    const all = [...new Set([...behind, ...named])];
    try { ports.factsRead?.(atSec, all, part.filter(device => !all.includes(device))); } catch (error) { report(error); }
  };
  function unread(): void {
    factsRead = false; waited = false; unreadSince = ports.clock.nowSeconds(); through.clear(); patience?.();
    for (const relay of notices.values()) { relay.ended = new Set(); relay.says = 'new'; delete relay.since; delete relay.facts; for (const own of relay.apart.values()) own.cursor = { since: 0 }; }
    patience = ports.timers.schedule(FACTS_READ_MS, () => { patience = null; waited = true; void own(judgeRead().then(() => {}, report)); });
    tellRead(null);
  }
  /** Asked once every relay had its turn, or after FACTS_READ_MS. True when the ones read were read under a filter that no longer holds, so a new pass is due. */
  async function judgeRead(): Promise<boolean> {
    const mine = generation; let widened = false, part = null as readonly string[] | null;
    for (const [index, { scope, live, part: of }] of [...through]) {
      if (live !== null && parts.get(`facts ${live}`) !== 'connected') continue;
      const holds = await factScope(index).catch(() => null);
      if (!alive() || mine !== generation) return false;
      // What one relay couldn't give of a device's second, another may have given (05 §6).
      if (holds === scope) { part = part?.filter(device => of.includes(device)) ?? of; if (part.length === 0) break; } else if (holds !== null) { widened = true; through.delete(index); }
    }
    if (part) { factsRead = true; patience?.(); patience = null; tellRead(ports.clock.nowSeconds(), [], part); return false; }
    return widened && !factsRead;
  }
  /** Spec 05 §6: what each relay has given of the notices of removals. Nothing of how far they are read is saved: it is from the beginning each time. Who had no end there is (`noticesLoaded`: read back). */
  const notices = new Map<string, NoticeRelay>(), noticesAt = (endpoint: string): NoticeRelay => { let relay = notices.get(endpoint); if (!relay) notices.set(endpoint, relay = { apart: new Map() as Apart, ended: new Set(), says: 'new', whole: { since: 0 } }); return relay; };
  let noticesLoaded = false;
  /** The record version whose relays are read here, and whether nothing can be asked for at all. */
  let configured: string | null = null, blind = false;
  const recordNow = (): string | null => core.snapshot()?.ledger.record.eventId ?? null;
  /** Spec 04 §5: whether the notices are read, by the devices and relays that hold now. What this device wrote itself it has. */
  function noticesNow(): NoticesRead {
    if (blind) return { read: true, behind: [] };
    if (!alive() || !configuration || configured === null || configured !== recordNow()) return { read: false, behind: [] };
    return noticesVerdict(configuration.relays.map(({ id }) => notices.get(id)), core.noticeAuthors().filter(author => author !== ports.device), ports.clock.nowSeconds());
  }
  /** The relays that didn't answer the last time notices were asked for: asked after the facts of a pass, so that they hold up nothing. */
  const silent = new Set<string>();
  /** The relays whose copies of this device's own notices were looked over, once each while this lane runs. */
  const lookedOver = new Set<string>();
  const wait = (ms: number): Promise<void> => new Promise(yes => {
    const done = (): void => { clear(); stopping.signal.removeEventListener('abort', done); yes(); }, clear = ports.timers.schedule(ms, done);
    stopping.signal.addEventListener('abort', done, { once: true });
  });
  async function noticePage(endpoint: string, authors: readonly string[], span: { since: number; until?: number; limit: number }, own: Set<string>): Promise<PageRead | NoAnswer> {
    const read = (transport as Partial<PagedWrapTransport> | null)?.receive;
    if (typeof read !== 'function') return null;
    const query: SyncQuery = { endpoint, filter: { kinds: [KIND_REMOVAL_NOTICE], authors: [...authors], limit: span.limit, ...(span.since > 0 ? { since: span.since } : {}), ...(span.until === undefined ? {} : { until: span.until }) } };
    for (let tries = 0; alive() && transport; tries++) {
      const page: PageRead = { ids: [], oldest: null, newest: null }, limit = new AbortController(), end = (): void => limit.abort(), clear = ports.timers.schedule(NOTICE_PAGE_MS, end);
      stopping.signal.addEventListener('abort', end, { once: true });
      let stop: FiniteFactReceiveSummary['stop'];
      try {
        const operation = read.call(transport, query, {
          batch: async (_sequence, wires) => {
            if (!alive()) return 'unavailable';
            try { await takeNotices(wires, own); } catch (error) { report(error); return 'failed'; }
            notePage(page, wires); return 'ack';
          },
          authenticate: (challenge, signal) => core.authenticateRelay({ endpoint, challenge }, signal),
        }, limit.signal);
        stop = (await operation.result).stop; await operation.settled;
      } finally { clear(); stopping.signal.removeEventListener('abort', end); }
      if (stop.kind === 'unavailable' && stop.reason === 'busy') { if (tries < BUSY_TRIES) { await wait(BUSY_MS); continue; } return 'busy'; }
      const how = pageStop(stop);
      if (how === 'cut') page.cut = true;
      return alive() && (how === 'read' || how === 'cut' && page.ids.length > 0) ? page : null;
    }
    return null;
  }
  /** Notices, from a page or a subscription, to the Core, which keeps what they hold. `own` collects the ids of this device's. */
  async function takeNotices(wires: readonly string[], own?: Set<string>): Promise<void> {
    const events = wires.map(meta).filter(seen => seen?.kind === KIND_REMOVAL_NOTICE).map(seen => seen!.event);
    if (own) for (const event of events) { const { id, pubkey } = event as { id?: unknown; pubkey?: unknown }; if (pubkey === ports.device && typeof id === 'string') own.add(id); }
    if (events.length) await core.receiveNotices(events);
  }
  /** One relay's notices, all from the beginning (`readNotices`). Where this device's own were read to the end, one the relay took before and has lost is sent to it again. */
  async function noticesOf(endpoint: string, turn: number): Promise<void> {
    const mine = generation, relay = noticesAt(endpoint), opening = relay.ended, own = new Set<string>(), now = ports.clock.nowSeconds();
    // Every key of a waiting hello is asked for once since the opening; after that a few in each pass.
    const authors = core.noticeAuthors(turn), all = core.noticeAuthors(), rest = all.filter(author => !authors.includes(author) && !relay.ended.has(author) && !noEnd(relay.apart, author, now));
    for (const author of relay.apart.keys()) if (!all.includes(author)) relay.apart.delete(author);
    try {
      const { ended, answered, out } = await readNotices(relay.apart, { authors, rest, self: ports.device, doubted: silent.has(endpoint), now: () => ports.clock.nowSeconds(), alive: () => alive() && mine === generation, page: (authors, span) => noticePage(endpoint, authors, span, own) });
      // A gap since (every relay lost) empties what was read; this pass began before it.
      if (relay.ended === opening) for (const author of ended) relay.ended.add(author);
      if (answered) silent.delete(endpoint); else if (alive() && mine === generation) silent.add(endpoint);
      if (alive() && mine === generation && relay.ended === opening && out !== 'busy') { relay.says = out ?? 'answers'; if (out === undefined) { delete relay.whole.rounds; delete relay.whole.long; } }
      if (ended.has(ports.device) && !lookedOver.has(endpoint) && alive()) { lookedOver.add(endpoint); await core.offerNoticesAgain(endpoint, own); }
    } catch (error) { silent.add(endpoint); report(error); }
  }
  const pagedNow = new Map<string, boolean>();
  /** Spec 05 §6 (task 12a): the panel's per-relay "last checked" (null: not this time) and whether the relay is paged; and whether it passes on no notices, which another relay has to. */
  function tellChecked(endpoint: string, checkedAtSec: number | null, configured: readonly string[], paged = pagedNow.get(endpoint) ?? false): void {
    pagedNow.set(endpoint, paged);
    try { ports.checked?.(endpoint, { checkedAtSec, paged, ...(passesNoNotices(noticesAt(endpoint), ports.clock.nowSeconds()) ? { noNotices: true } : {}) }, configured); } catch (error) { report(error); }
  }
  /** A pass in which a relay gave facts but no notices is over for it. */
  function noteSilence(endpoint: string, configured: readonly string[]): void {
    const relay = noticesAt(endpoint);
    if (relay.says === 'fails' && relay.facts) { noteRound(relay.whole, false, ports.clock.nowSeconds()); if (alive() && passesNoNotices(relay, ports.clock.nowSeconds())) tellChecked(endpoint, null, configured); }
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
      } else if (sub.kind === 'notices') query = { endpoint: sub.endpoint, filter: { kinds: [KIND_REMOVAL_NOTICE], authors: core.noticeAuthors(0).slice(0, FINITE_RECEIVE_MAX_AUTHORS), limit: PAGE_LIMIT } }; // No start: one sent late is dated when it was written.
      else query = { endpoint: sub.endpoint, filter: { kinds: [1059], '#p': [ports.device], limit: WRAP_LIMIT, since: Math.max(0, sub.since) } };
      if (!alive() || mine !== generation || controller.signal.aborted) return 'stop' as const;
      const callbacks: FiniteFactReceiveCallbacks = {
        batch: (_sequence, wires) => ingest(sub, wires),
        authenticate: (challenge, signal) => core.authenticateRelay({ endpoint: sub.endpoint, challenge }, signal),
        eose: () => {
          sub.eose = true; relayState(sub.endpoint, 'connected', sub.kind);
          if (sub.kind === 'facts' && !factsRead) {
            if (typeof (transport as { negentropy?: unknown } | null)?.negentropy !== 'function') { factsRead = blind = true; tellRead(Number.MAX_SAFE_INTEGER); } // No catch-up at all: this is all it can ask.
            else if (!catchingUp) void own(judgeRead().then(() => { if (!factsRead && alive()) catchUp(); }, report));
          }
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
  /** An event's date is its sender's word: one ahead of now never moves the next `since` past now, or what comes in between would not be asked for. */
  const notAhead = (createdAt: number): number => Math.min(createdAt, ports.clock.nowSeconds());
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
            if (seen!.createdAt !== null) sub.since = Math.max(sub.since, notAhead(seen!.createdAt) - LIVE_OVERLAP_SEC);
          }
          return 'ack' as const;
        });
        if (reply !== 'ack') return 'unavailable';
      } else if (sub.kind === 'notices') await takeNotices(wires);
      else {
        const events: unknown[] = [];
        for (const wire of wires) {
          const seen = meta(wire);
          if (seen?.kind !== 1059) continue; // Page-side check: only gift wraps reach `receive` from this subscription.
          events.push(seen.event); if (seen.createdAt !== null) sub.since = Math.max(sub.since, notAhead(seen.createdAt) - WRAP_OVERLAP_SEC);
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
  function route(wires: readonly string[], refusedToo = false): Promise<void> {
    const run = routing.then(async () => {
      for (const wire of wires) {
        if (!alive()) return;
        const wrapId = wrapIdOf(wire);
        if (settled(wire)) { pendingWraps.delete(wire); attempts.delete(wire); if (wrapId !== null) owedWraps.delete(wrapId); continue; }
        const refused = wrapId !== null && refusedWraps.has(wrapId);
        // Read again from a relay meanwhile: its next try is the catch-up's.
        if (refused && !refusedToo) continue;
        try {
          const judged = snapshotGeneration();
          if (pendingWraps.has(wire)) pendingWraps.set(wire, judged);
          const outcome = await routeDeviceWrap(core, wire, stopping.signal, ports.deviceSetupWrap);
          if (outcome.kind === 'done' && outcome.as !== 'none') {
            const id = wrapIdOf(wire);
            if (id !== null) { routed.delete(id); routed.add(id); if (routed.size > MAX_ROUTED_WRAPS) routed.delete(routed.values().next().value!); }
          }
          if (outcome.kind === 'retry' && outcome.as === 'too-large') {
            pendingWraps.delete(wire); attempts.delete(wire);
            if (wrapId !== null) { refusedWraps.delete(wrapId); refusedWraps.set(wrapId, wire); if (refusedWraps.size > MAX_REFUSED_WRAPS) refusedWraps.delete(refusedWraps.keys().next().value!); }
            reportRefused(); continue;
          }
          // Busy says nothing about its size: it stays among the refused.
          if (refused) { if (outcome.kind === 'retry' && outcome.as === 'busy') continue; refusedWraps.delete(wrapId!); }
          if (outcome.kind !== 'retry' && wrapId !== null) owedWraps.delete(wrapId);
          else if (refused && owedWraps.size < MAX_REFUSED_WRAPS) owedWraps.add(wrapId!);
          if (outcome.kind === 'retry') {
            syncBasis(); pendingWraps.delete(wire); pendingWraps.set(wire, judged); attempts.set(wire, outcome.until === 'change' ? MAX_WRAP_ATTEMPTS : (attempts.get(wire) ?? 0) + 1);
            if (pendingWraps.size > MAX_PENDING_WRAPS) { const oldest = pendingWraps.keys().next().value!; pendingWraps.delete(oldest); attempts.delete(oldest); }
            if (outcome.until === 'change') tellHeld();
            // A change can arrive before this first verdict enters the pending
            // map. Another wrap's newer verdict must not hide that missed change.
            if (alive() && snapshotGeneration() !== judged) retryWraps();
          } else { pendingWraps.delete(wire); attempts.delete(wire); if (toldHeld > 0) tellHeld(); }
        } catch (error) { report(error); }
      }
    });
    routing = run.catch(() => {});
    return run;
  }
  /** Offers the refused deliveries again: all of them while they are taken in, and no more than `REFUSED_WRAPS_PER_PASS` that are refused again (the next pass starts with the others). */
  async function retryRefused(saved: readonly string[]): Promise<void> {
    if (!refusedLoaded && typeof core.heldWraps === 'function') {
      const wanted = saved.filter(id => !refusedWraps.has(id) && !routed.has(id));
      if (wanted.length) for (const { id, wire } of await core.heldWraps(wanted)) refusedWraps.set(id, wire);
      refusedLoaded = true;
    }
    let left = REFUSED_WRAPS_PER_PASS;
    for (const [id, wire] of [...refusedWraps]) {
      if (!alive() || left === 0) break;
      await route([wire], true);
      if (refusedWraps.has(id)) left--;
    }
    if (alive()) reportRefused();
  }
  /** After a change (a record, binding or key arrived): offer the held wraps again, until a round accepts none (each acceptance can unlock another).
   * One loop at a time: a change while it runs marks it dirty and it goes round once more for the newest snapshot. */
  function syncBasis(): void {
    // The bindings too: a delivery whose sender is not bound here yet waits for that fact, which may come after eight other changes.
    const snapshot = core.snapshot(), basis = JSON.stringify([wrapBasis(snapshot, core.keyAccessRevision), snapshot && boundDevicesKey(snapshot)]);
    if (basis !== attemptsBasis) { attemptsBasis = basis; attempts.clear(); }
  }
  function retryableWraps(): string[] {
    const token = snapshotGeneration();
    return [...pendingWraps].filter(([wire, judged]) => judged !== token && (attempts.get(wire) ?? 0) < MAX_WRAP_ATTEMPTS).map(([wire]) => wire);
  }
  /** The key messages held beside a different key join the others whenever the basis has changed, and at the start: they outlive a reopening, and the relays' copies (04 §5). */
  let heldBasis: string | null = null;
  /** Whose keys lie here unused beside different ones, for the screens. */
  let toldHeld = 0;
  function tellHeld(): void {
    if (typeof core.heldKeyDevices === 'function' && ports.keysHeld) void own(core.heldKeyDevices().then(devices => { toldHeld = devices.length; if (alive()) ports.keysHeld!(devices); }, report));
  }
  function takeHeld(): void {
    syncBasis();
    if (heldBasis === attemptsBasis || typeof core.heldKeyMessages !== 'function') return;
    heldBasis = attemptsBasis; tellHeld();
    void own(core.heldKeyMessages().then(held => {
      let more = false;
      for (const { wire } of held) if (!pendingWraps.has(wire) && !settled(wire)) { pendingWraps.set(wire, {}); more = true; }
      if (more && alive()) retryWraps();
    }, report));
  }
  /** The key messages stored here, once more after the update that notes who brought each key (04 §5): each goes through the router like one that has just come. A stop in between starts them again. */
  async function offerStored(): Promise<void> {
    if (typeof core.storedKeyMessages !== 'function') return;
    const stored = await core.storedKeyMessages(); if (stored === null) return;
    for (const { wire } of stored) { if (!alive()) return; await route([wire]); }
    if (alive()) await core.storedKeysOffered();
  }
  function retryWraps(): void {
    syncBasis(); takeHeld();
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
      return toHex(sha256(utf8(JSON.stringify([SECONDS_READ, [...filter.authors].sort(), [...filter['#v']].sort()])))).slice(0, 32);
    });
  }
  const secondOf = (index: number) => secondReader({ page: (question, observe) => ports.paging!.page(index, question, observe, stopping.signal), core: () => alive() ? core : null,
    devices: () => withReceiveAt(index, 0, stopping.signal, async ({ query: { filter } }) => filter.authors.filter(author => author !== ports.device)) });
  /** The devices still in the family of which this cursor says that not all could be had. */
  const partOf = (...cursors: readonly (PageCursor | null | undefined)[]): string[] => {
    const ledger = core.snapshot()?.ledger;
    return cursors.flatMap(cursor => Object.keys(cursor?.owed ?? {})).filter(author => !ledger || !removedHere(ledger, author)).sort();
  };
  /** Spec 04 §5: a relay whose ordinary sweep is long is also read device by device, so one device's facts hold up nobody but itself. True once every other device's are read there. */
  async function readDevices(index: number, endpoint: string, progress: PagingProgress): Promise<boolean> {
    const paging = ports.paging, facts = progress.facts[endpoint]; if (!paging || !facts) return false;
    const whole = await factScope(index), cursors = (progress.authors ??= {})[endpoint] ??= { tiers: '', read: {} };
    const behind = await readByAuthor(cursors, {
      filter: () => withReceiveAt(index, 0, stopping.signal, async ({ query: { filter } }) => ({ authors: filter.authors, tiers: toHex(sha256(utf8(JSON.stringify([SECONDS_READ, ...[...filter['#v']].sort()])))).slice(0, 32) })),
      async page(author, span) {
        const page: PageRead = { ids: [], oldest: null, newest: null };
        const stop = await paging.page(index, { ...span, authors: [author] }, wires => notePage(page, wires), stopping.signal);
        if (stop === 'cut') page.cut = true;
        return alive() && (stop === 'read' || stop === 'cut' && page.ids.length > 0) ? page : null;
      },
      second: secondOf(index),
      counts(author) {
        const ledger = core.snapshot()?.ledger;
        return !!ledger && Object.values(ledger.record.devices).some(devices => devices.includes(author)) && !removedHere(ledger, author);
      },
      self: ports.device, since: whole !== null && facts.scope === whole ? facts.since : 0, now: () => ports.clock.nowSeconds(), alive,
    }, PAGE_CEILING_SEC);
    if (!behind || !alive()) return false;
    factsRead = true; patience?.(); patience = null; tellRead(ports.clock.nowSeconds(), behind, partOf(...Object.values(cursors.read)).filter(author => !behind.includes(author)));
    return true;
  }
  /** Spec 05 §6 (task 12a): the paged read of family facts from one relay without NIP-77, on the ingress lane a page at a time, from its saved cursor. */
  async function pageFacts(index: number, cursor: PageCursor, taken: () => void): Promise<'ended' | 'more' | 'stopped' | null> {
    const paging = ports.paging; if (!paging) return null;
    const scope = await factScope(index);
    if (scope === null || !alive()) return null;
    if (cursor.scope !== scope) { cursor.since = 0; delete cursor.until; delete cursor.top; delete cursor.owed; cursor.scope = scope; }
    const now = ports.clock.nowSeconds();
    return await sweep(cursor, FACT_PAGE_OVERLAP_SEC, now, async span => {
      if (!alive()) return null;
      const page: PageRead = { ids: [], oldest: null, newest: null };
      const stop = await paging.page(index, span, wires => notePage(page, wires), stopping.signal);
      if (stop === 'cut') page.cut = true;
      if (!alive() || stop !== 'read' && (stop !== 'cut' || page.ids.length === 0)) return null;
      taken();
      return page;
    }, PAGES_PER_PASS, now + PAGE_CEILING_SEC, secondOf(index));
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
    // After a gap the live subscription has only the last LIVE_OVERLAP_SEC before it: an older sweep leaves some unread.
    if (!factsRead && cursor.swept < unreadSince - LIVE_OVERLAP_SEC) return false;
    return cursor.scope === await factScope(index);
  }
  /** One relay's catch-up: Negentropy (unless it failed for want of NIP-77 within the last day), else the paged read; then this device's wraps. */
  async function catchUpRelay(index: number, endpoint: string, progress: PagingProgress | null, targets: readonly string[], restoring: boolean, told: (how: 'through' | 'more' | 'unread', scope: string | null, rested: boolean, part: readonly string[]) => void): Promise<boolean> {
    const facts = progress ? progress.facts[endpoint] ??= { since: 0 } : null, now = ports.clock.nowSeconds();
    const comparing = !facts || facts.paged === undefined || !(now - facts.paged < NEG_RETRY_SEC);
    const scope = await factScope(index).catch(() => null);
    noticesAt(endpoint).since ??= now;
    const gives = (): void => { gave = true; if (alive()) noticesAt(endpoint).facts = true; };
    let agreed = false, answered = false, paged = false, gave = false, read: 'ended' | 'more' | 'stopped' | null = null, rested: number | null = null;
    try {
      // The filter the comparison runs under, taken before it: a binding the comparison brings in (a new device's authors, a newly readable tier) is not covered by
      // its agreement, so the cursor must not record it as covered.
      let scopeBefore: string | null = null, named = 0, before = Infinity, more = false;
      const compare = async (): Promise<CatchUpVerdict> => { scopeBefore = facts ? await factScope(index) : null; named = 0; return ports.catchUp(index, stopping.signal, count => { named = count; }); };
      let verdict: CatchUpVerdict = comparing ? await compare() : 'unsupported';
      // One that named more than was fetched is compared again while that number falls; where it doesn't, the rest are rows this device throws away each time.
      for (let round = 1; named > 0 && named < before && alive() && !more; round++) if (round === COMPARISONS) more = true; else { before = named; verdict = await compare(); }
      agreed = verdict === 'agreed' && !more; answered = verdict !== 'skipped'; if (answered && verdict !== 'unsupported') gives();
      if (facts && verdict !== 'slow' && verdict !== 'skipped') delete facts.slow;
      if (facts && agreed) {
        delete facts.paged; delete facts.swept; delete facts.owed;
        // Agreement covers everything up to now under the Core's filter as it was when the comparison began: a later fallback to paging starts from here (less
        // the overlap), not from the family's start. Moved at most hourly, so an agreeing relay does not rewrite the sealed cursors every pass.
        if (scopeBefore !== null && alive() && (now - facts.since >= AGREED_STEP_SEC || facts.until !== undefined || facts.scope !== scopeBefore)) {
          facts.since = Math.max(facts.since, now); delete facts.until; delete facts.top; facts.scope = scopeBefore;
        }
      }
      // A relay that answers the comparison but times out on every pass would never be compared nor paged: after SLOW_PASSES in a row it is paged for a day.
      let paging = !more && (verdict === 'unsupported' || verdict === 'partial');
      if (more) read = 'more';
      if (facts && verdict === 'slow') {
        facts.slow = (facts.slow ?? 0) + 1;
        if (facts.slow >= SLOW_PASSES) { delete facts.slow; facts.paged = now; paging = true; }
      }
      if (facts && paging && alive()) {
        if (verdict === 'unsupported' && comparing) facts.paged = now;
        // Before a restore's cut a rest counts only while the live facts subscription really is open: this device answers no AUTH for that one (05 §6).
        if (verdict === 'partial' && (!restoring || parts.get(`facts ${endpoint}`) === 'connected') && await resting(index, facts, now)) { paged = true; rested = facts.swept!; }
        else {
          let pages = 0;
          read = await pageFacts(index, facts, () => { pages++; gives(); });
          // The panel says a relay is paged only if it was: not when the Core refused the read (its policy), and after a partial comparison only if a page came.
          paged = read !== null && (verdict !== 'partial' || pages > 0);
          if (verdict === 'partial' && read === 'ended') facts.swept = ports.clock.nowSeconds();
        }
      }
    } catch (error) { report(error); agreed = false; }
    // A sweep that rests ended under this filter within the hour, and the live subscription has what came since.
    const whole = agreed || read === 'ended' || rested !== null;
    if (alive()) noticesAt(endpoint).facts = gave || whole;
    if (facts && scope !== null && (whole || answered)) noteRound(facts, whole, ports.clock.nowSeconds());
    told(scope === null ? 'unread' : whole ? 'through' : read === 'more' ? 'more' : 'unread', scope, !agreed && read !== 'ended', partOf(facts));
    // Spec 05 §6 (task 12a): the panel's per-relay "last checked" (agreement, or a paged sweep that reached its end) and whether the relay is paged.
    if (alive() && (agreed || paged)) {
      tellChecked(endpoint, agreed || read === 'ended' ? ports.clock.nowSeconds() : rested, targets, !agreed);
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
      let all = true; renewed = false;
      const paging = ports.paging;
      let progress: PagingProgress | null = null, saved = '';
      if (paging) {
        try { progress = keepRelays(readPagingProgress(await paging.progress.read(), ports.device), targets); }
        catch (error) { report(error); progress = keepRelays(readPagingProgress(null, ports.device), targets); }
        saved = JSON.stringify(progress);
      }
      for (const endpoint of notices.keys()) if (!targets.includes(endpoint)) notices.delete(endpoint);
      if (progress && !noticesLoaded) for (const [endpoint, devices] of Object.entries(progress.notices ?? {})) { const { apart } = noticesAt(endpoint); for (const [author, { rounds = 0, long }] of Object.entries(devices)) if (!apart.has(author)) apart.set(author, { cursor: { since: 0 }, rounds, ...(long === undefined ? {} : { long }) }); }
      if (progress && !noticesLoaded) for (const [endpoint, { rounds, long }] of Object.entries(progress.mute ?? {})) Object.assign(noticesAt(endpoint).whole, { ...(rounds === undefined ? {} : { rounds }), ...(long === undefined ? {} : { long }) });
      noticesLoaded = true;
      // Until the refused messages an earlier session left are read back, what is saved of them stands.
      const saving = (): PagingProgress => {
        const next = keepRelays(progress!, targets), without = targets.map(endpoint => [endpoint, Object.fromEntries([...notices.get(endpoint)?.apart ?? []].map(([author, { rounds, long }]) => [author, { since: 0, rounds, ...(long === undefined ? {} : { long }) }]))] as const).filter(([, devices]) => Object.keys(devices).length > 0);
        if (without.length) next.notices = Object.fromEntries(without); else delete next.notices;
        const mute = targets.flatMap(endpoint => { const whole = notices.get(endpoint)?.whole; return whole?.rounds || whole?.long !== undefined ? [[endpoint, { ...whole }] as const] : []; });
        if (mute.length) next.mute = Object.fromEntries(mute); else delete next.mute;
        if (refusedLoaded) { const kept = [...new Set([...owedWraps, ...refusedWraps.keys()])].slice(-MAX_REFUSED_WRAPS); if (kept.length) next.refused = kept; else delete next.refused; }
        return next;
      };
      const save = async (): Promise<void> => {
        const next = progress && JSON.stringify(saving());
        if (paging && next && next !== saved && alive()) { try { await paging.progress.write(saving()); saved = next; } catch (error) { report(error); } }
      };
      // Spec 05 §6: the notices of removals first, on every relay, before any message or fact.
      const turn = catchUpTurns.get(core) ?? 0, order = targets.map((_, n) => targets[(turn + n) % relays]!), last = order.filter(endpoint => silent.has(endpoint));
      catchUpTurns.set(core, turn + 1);
      const askFor = async (endpoints: readonly string[]): Promise<void> => { for (const endpoint of endpoints) if (alive() && mine === generation) { await noticesOf(endpoint, turn); if (endpoints === last) noteSilence(endpoint, targets); await save(); } };
      await askFor(order.filter(endpoint => !last.includes(endpoint)));
      // With none to offer the pass goes straight on to its first relay, with no turn in between.
      const left = progress?.refused ?? [];
      if (left.length === 0 && refusedWraps.size === 0) { refusedLoaded = true; reportRefused(); }
      else try { await retryRefused(left); } catch (error) { report(error); }
      const restoring = ports.receiveOnly?.() === true, record = core.snapshot()?.ledger.record.eventId ?? '';
      const scopes = new Map<number, { scope: string; all: boolean }>(), reading: string[] = [];
      const toldBefore = tells;
      for (let visited = 0; visited < relays && alive() && mine === generation; visited++) {
        const index = (turn + visited) % relays;
        if (!(await catchUpRelay(index, targets[index]!, progress, targets, restoring, (how, scope, rested, of) => {
          if (how === 'through') { through.set(index, { scope: scope!, live: rested ? targets[index]! : null, part: of }); scopes.set(index, { scope: scope!, all: of.length === 0 }); } else { through.delete(index); if (how === 'more') reading.push(targets[index]!); }
        }))) all = false;
        if (!last.includes(targets[index]!)) noteSilence(targets[index]!, targets);
        if (waited && !factsRead) await judgeRead();
        // Saved after each relay, so a reload resumes where this pass got to.
        await save();
      }
      await askFor(last);
      if (alive() && mine === generation && await judgeRead()) again = true;
      if (progress && !restoring) for (const [index, endpoint] of targets.entries()) {
        const long = isLong(progress.facts[endpoint], ports.clock.nowSeconds());
        if (!long && progress.authors) delete progress.authors[endpoint];
        if (long && tells === toldBefore && !again && alive() && mine === generation) { try { await readDevices(index, endpoint, progress); } catch (error) { report(error); } }
      }
      if (progress?.authors && !Object.keys(progress.authors).length) delete progress.authors;
      await save();
      renewed = tells !== toldBefore;
      if (alive() && mine === generation) { try { ports.caughtUp(all, relays); } catch (error) { report(error); } }
      // Spec 05 §6: then the identity inbox (wraps addressed to this person, opened through the signer oldest first), queued on the ingress lane in turn.
      let pass: boolean | RestoreInbox = !ports.inbox;
      if (alive() && mine === generation && ports.inbox) { try { pass = await ports.inbox(stopping.signal); } catch (error) { report(error); } widen(); }
      if (restoring && alive() && mine === generation) {
        // Spec 02 §2: a relay counts only under the authors and tiers that hold now: what this pass brought (a record, a device, a key) can widen them, and then it is asked again.
        // One that gives the facts but not the messages to the person's identity is read through all the same, and named: those only matter when a key is missing (`readBeforeCut`).
        const inbox = typeof pass === 'boolean' ? pass : pass.opened, unread = typeof pass === 'boolean' ? [] : [...pass.unread, ...pass.reading], through: string[] = [], part: string[] = [];
        let widened = false;
        for (const [index, { scope, all }] of scopes) {
          if (await factScope(index).catch(() => null) === scope) (all ? through : part).push(targets[index]!); else widened = true; }
        const more = widened || reading.length > 0 || inbox === 'more' || typeof pass !== 'boolean' && pass.reading.length > 0;
        if (more) again = true;
        if (alive() && mine === generation) { try { ports.readThrough?.({ record, through, reading, inbox: inbox === true, more, hidden: unread, part }); } catch (error) { report(error); } }
      }
    })().finally(() => {
      catchingUp = false;
      if (again && alive()) { again = false; catchUp(); return; }
      // While the lane runs (visible and online), catch up again every five minutes: cheap when in sync (NIP-77), and it is
      // how back-dated facts arrive, since the live REQ's `since` only delivers what is new.
      if (alive() && !periodic) periodic = ports.timers.schedule(ports.receiveOnly?.() === true ? RESTORE_CATCH_UP_EVERY_MS : factsRead && renewed && noticesNow().read ? CATCH_UP_EVERY_MS : FACTS_READ_MS, () => { periodic = null; if (alive()) catchUp(); });
    }));
  }
  /** The settles of every `stopAll` so far: a later one finds no subscriptions left to wait for while an earlier one's are still settling. */
  let retired: Promise<void> = Promise.resolve();
  function stopAll(): Promise<void> {
    generation++;
    const settled: Promise<void>[] = [];
    for (const sub of subscriptions) {
      sub.retry?.(); sub.retry = null; sub.healthy?.(); sub.healthy = null; sub.controller?.abort(); sub.operation?.cancel(); settled.push(sub.settled);
    }
    subscriptions.clear();
    return retired = Promise.all([retired.catch(() => {}), ...settled]).then(() => {});
  }
  function startAll(): void {
    if (!alive() || !configuration) return;
    const now = ports.clock.nowSeconds();
    const storage = core.snapshot()?.ledger.record.storage;
    liveTargets(configuration.relays, storage?.mode === 2 ? storage.relays : []).forEach(({ target, relay }) => {
      relayState(target.id, 'waiting');
      for (const kind of ['notices', 'facts', 'wraps'] as const) {
        const sub: Subscription = { relay, endpoint: target.id, kind, since: kind === 'notices' ? 0 : now - (kind === 'facts' ? LIVE_OVERLAP_SEC : WRAP_OVERLAP_SEC), failures: 0, eose: false, quick: 0, healthy: null,
          controller: null, operation: null, openSince: 0, retry: null, settled: Promise.resolve() };
        subscriptions.add(sub); subscribe(sub);
      }
    });
  }
  async function run(): Promise<void> {
    try {
      if (!alive()) return;
      basis = basisOf();
      const version = recordNow(), read = await core.outbox().read();
      if (!alive()) return;
      configuration = read.configuration; configured = version;
      if (configuration.mode !== 2 || !configuration.relays.length || configuration.invalid.some(issue => issue.role === 'relay')) return;
      network = await ports.acquireNetwork();
      if (!alive()) return;
      // The view follows the body's current configuration, so a relay list change re-scopes it before new subscriptions start.
      transport = await ports.load(Object.freeze({ role: 'live' as const, clock: ports.clock, timers: ports.timers, active: alive,
        configuration: () => alive() ? configuration : null,
        authenticate: (input: { endpoint: string; challenge: string }, signal: AbortSignal) => core.authenticateRelay(input, signal) }));
      if (!alive()) return;
      // Nothing can be asked over it, so there is nothing to wait for either (the app's own pool always can).
      if (typeof (transport as Partial<LiveSubscriptionTransport>).live !== 'function') { factsRead = blind = true; tellRead(Number.MAX_SAFE_INTEGER); return; }
      startAll();
      blind = typeof (transport as Partial<PagedWrapTransport>).receive !== 'function';
      // Catch-up needs the pool's Negentropy; without it the live `since` span is the only (bounded) catch-up.
      if (typeof (transport as { negentropy?: unknown }).negentropy === 'function') catchUp();
    } catch (error) { if (!closed) report(error); }
  }
  let closing: Promise<void> | null = null;
  const lane: LiveLane = {
    start() { if (started || closed) return; started = true; unread(); takeHeld(); void own(offerStored().catch(report)); void own(run()); },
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
        const stopped = stopAll(), mine = generation;
        // Only the newest change starts again: one that came while this one waited has a newer basis, and two sets would be left open.
        const newest = (): boolean => alive() && mine === generation;
        await stopped;
        if (!newest()) return;
        const version = recordNow(), read = await core.outbox().read();
        if (!newest()) return;
        configured = version;
        if (read.configuration.revision !== configuration?.revision) { configuration = read.configuration; states.clear(); parts.clear(); through.clear(); }
        startAll(); if (typeof (transport as { negentropy?: unknown } | null)?.negentropy === 'function') catchUp();
      })().catch(report));
    },
    notices: noticesNow,
    nudge() { if (started && !closed && typeof (transport as { negentropy?: unknown } | null)?.negentropy === 'function') catchUp(); },
    // A person's press (01 §2): its own inbox pass goes onto the ingress lane first, asking about the freed wraps it already holds before any relay read, so a
    // slow relay cannot run the ask past the tap's 30 seconds; then the catch-up as Sync now, whose inbox pass reads the relays.
    pressed() {
      if (!started || closed) return;
      if (ports.inbox && alive()) void own(ports.inbox(stopping.signal, true).then(widen, report));
      if (typeof (transport as { negentropy?: unknown } | null)?.negentropy === 'function') catchUp();
    },
    close() {
      if (closing) return closing;
      closed = true; stopping.abort(); patience?.(); patience = null; periodic?.(); periodic = null; recheck?.(); recheck = null;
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
