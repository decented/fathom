import type { RelayAuthResult } from '../../core/sync/device-auth';
import { utf8 } from '../../core/bytes';
import { verifySignedEvent } from '../../core/events/event';
import { parseWire, wireJson } from '../../core/events/wire';
import { DEVICE_SETUP_ENVELOPE_MAX_BYTES } from '../../core/sync/device-setup-message';
import { SILENT_TIMEOUT_NOTE } from '../../core/sync/relay-size';
import { assembleDeviceSetupIndex, type DeviceSetupIndexPart } from '../../core/sync/device-setup-index';
import { FACT_IDS_MAX } from '../../core/sync/finite-receive-types';
import { systemClock } from '../../core/ports';
import { browserEndpointCodec } from './sync-endpoint';
import { webLocks } from './locks';
import { beginSetupNetworkWait } from './setup-network-status';
import { systemTimers } from './runtime-ports';
import { createBrowserSyncPool, type BrowserSyncTransport } from './sync-transport';
import type { OwnedFactTransport } from './sync-worker-publication-host';
import type { OutboxConfiguration } from '../../core/sync/outbox';
import { pageEntry, pageStop } from '../../app/catch-up-paging';

// Device-setup relay transports (spec 02 §3, 06 §5, 05 §5–6; M4 task 6). Loaded on first use by the composition in routes/+layout.svelte, never in the
// initial bundle. Each call runs in its own setup-scoped sync Worker pool (the same Worker protocol and pool code as the ordinary lanes, which are retired
// during private setup) under the origin's one network lock, `fathom-sync-network`, which the ordinary Runtime releases when setup starts (05 §6).

type Authenticate = (input: { endpoint: string; challenge: string }, signal: AbortSignal) => Promise<RelayAuthResult>;
type SetupView = BrowserSyncTransport & OwnedFactTransport;

/** Wraps a REQ asks the relay for at a time (as the ordinary live lane). */
const WRAP_LIMIT = 128;
/** A device-setup wrap is back-dated up to two days (NIP-59, `device-setup-message.ts`); the read starts that far (and ten minutes of clock slack) before the
 * ceremony started, so a hello published at any moment of it is inside the window. */
const WRAP_BACKDATE_SEC = 172_800 + 600;
/** Pages read back over that window on each (re)subscription before the standing subscription; more wraps than this to one device is a flood. */
const MAX_PAGES = 32;
/** Distinct wraps one ceremony offers at most; past it the collector reports `flooded` and offers nothing more. */
const SEEN_MAX = 4096;
/** Relays the hello collector watches at once: the pool's socket budget (`MAX_CONNECTIONS` in `relay-binding.ts`). The first this many of a QR's relays, in normalised order,
 * are the ones the source reads, so they are the ones whose acceptance makes a hello sent. */
const COLLECTOR_RELAYS_MAX = 4;
const BACKOFF_MS = [1_000, 5_000, 15_000] as const;
const NETWORK_LOCK = 'fathom-sync-network';
/** The lock wait shows as busy (05 §6, "another window is syncing") once it has lasted this long. */
const WAIT_SHOWN_MS = 250;

/** Waits `delay` ms, or until `signal` aborts. */
function pause(delay: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>(resolve => {
    const timer = setTimeout(done, delay);
    function done(): void { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
    signal.addEventListener('abort', done, { once: true });
  });
}

const noAuth: Authenticate = async () => ({ kind: 'unavailable', reason: 'unbound-device' });

/** The sync Worker admits one finite query pool-wide (a second is refused `busy`): a set-up call's finite reads of several relays take turns. */
function oneAtATime(): <T>(work: () => Promise<T>) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(work, work);
    chain = run.then(() => {}, () => {});
    return run;
  };
}

/** What one page of a set-up read delivered from one relay: how many wires, the oldest `created_at` among them, and how many ids that relay had not served
 * before in this read. */
interface PageTaken { count: number; oldest: number; newHere: number }
const pageTaken = (): PageTaken => ({ count: 0, oldest: Number.POSITIVE_INFINITY, newHere: 0 });
/** Folds delivered wires into `page`, counting an id as new when `here` (this relay's ids this read) did not hold it. */
function takePage(page: PageTaken, here: Set<string>, wires: readonly string[]): void {
  for (const wire of wires) {
    page.count++;
    const entry = pageEntry(wire);
    if (!entry) continue;
    page.oldest = Math.min(page.oldest, entry.at);
    if (!here.has(entry.id)) { here.add(entry.id); page.newHere++; }
  }
}
/**
 * Where a set-up read goes after a page (review G2-01): `failed` when the relay did not answer (or a bound cut the page before anything was taken), `end` only
 * when the relay answered (EOSE or its event limit) with an empty page, else `next`: the `until` of the next page. A page cut by the
 * Worker's queue (64 events, `bounded: queue-limit`) or by a relay capping `limit` is never the end. A page with something new is followed from its oldest
 * second (inclusive, so siblings in that second are read); one with nothing new goes one second further back, however short it was (a relay capping `limit`
 * can answer a crowded second with a short page of wires already held; more wraps in one second than a page carries can still be skipped there). A page
 * whose oldest wire is above the `until` asked for is a relay ignoring `until`, and a page of wires with no readable time is not empty: both `failed`.
 * A caller that stops at a ceiling is not `end`.
 */
function nextPage(summary: { stop: { kind: string; reason?: unknown } } | null, page: PageTaken, until: number | undefined): { kind: 'failed' } | { kind: 'end' } | { kind: 'next'; until: number } {
  const how = summary ? pageStop(summary.stop) : null;
  if (how === null || how === 'cut' && page.count === 0) return { kind: 'failed' };
  if (page.count === 0) return how === 'read' ? { kind: 'end' } : { kind: 'failed' };
  // Wires came and none could be read for its time: not an empty page, so not the end.
  if (!Number.isFinite(page.oldest)) return { kind: 'failed' };
  // A relay that answered wholly above the `until` it was asked ignores it, whether or not the wires are new: an honest relay never sends one above it, and
  // asking on would read to the caller's ceiling.
  if (until !== undefined && page.oldest > until) return { kind: 'failed' };
  if (page.newHere > 0) return { kind: 'next', until: page.oldest };
  // Nothing new, yet wires came: the read ends only on an empty page (above), so it goes one second further back.
  return { kind: 'next', until: page.oldest - 1 };
}

/** One set-up finite read's own bound (F4 of the task-6 review): a relay that has not finished a read by then is cancelled and the caller moves on, instead of
 * holding the pool's one finite slot (and every other relay's reads behind it) for the Worker's 90 s query deadline. */
const READ_DEADLINE_MS = 15_000;

/** Runs one finite read on `view` and returns its summary, or null when it failed, was cancelled or ran past `READ_DEADLINE_MS`. Resolves only after the
 * read has settled physically. */
async function boundedRead(view: SetupView, query: { endpoint: string; filter: Record<string, unknown> },
  callbacks: { batch(sequence: number, wires: readonly string[]): Promise<'ack'>; authenticate(challenge: string, signal: AbortSignal): Promise<RelayAuthResult> },
  signal: AbortSignal): Promise<{ stop: { kind: string; reason?: unknown } } | null> {
  const operation = view.receive!.call(view, query as never, callbacks, signal);
  const timer = setTimeout(() => { try { operation.cancel(); } catch { /* already settled */ } }, READ_DEADLINE_MS);
  try {
    const value = await operation.result.catch(() => null); await operation.settled.catch(() => {});
    return value as { stop: { kind: string; reason?: unknown } } | null;
  } finally { clearTimeout(timer); }
}

/** The scanned or record relays as a mode-2 configuration for the setup pool; refuses when none is a valid relay. */
function configurationOf(relays: readonly string[]): OutboxConfiguration {
  const normalized = browserEndpointCodec.normalize({ mode: 2, relays: [...relays], media: [] });
  if (!normalized.relays.length) throw Object.assign(new Error('no usable setup relay'), { name: 'NotSupportedError' });
  return { ...normalized, revision: 'device-setup:' + normalized.relays.map(relay => relay.id).join(' ') };
}

/** One setup-scoped pool for `body`: takes the origin network lock (waiting while another tab's writer holds it), starts the pool, and returns only after the
 * body, the view and the Worker have physically settled. */
async function withSetupPool<T>(relays: readonly string[], signal: AbortSignal, authenticate: Authenticate,
  body: (view: SetupView, configuration: OutboxConfiguration) => Promise<T>): Promise<T> {
  const configuration = configurationOf(relays);
  signal.throwIfAborted();
  // While another tab or window holds the network the wait is shown (05 §6 busy); it ends when the lock is ours or the wait is given up.
  let endWait: (() => void) | null = null;
  const shown = setTimeout(() => { endWait = beginSetupNetworkWait(); }, WAIT_SHOWN_MS);
  let held: Awaited<ReturnType<NonNullable<ReturnType<typeof webLocks>['hold']>>>;
  try { held = await webLocks(navigator.locks).hold!(NETWORK_LOCK, signal); }
  finally { clearTimeout(shown); (endWait as (() => void) | null)?.(); }
  try {
    signal.throwIfAborted();
    const pool = createBrowserSyncPool();
    try {
      // AUTH is answered only for the relays this call was given (the QR's, or the family's), whatever key signs it.
      const configured = new Set(configuration.relays.map(relay => relay.id));
      const scoped: Authenticate = async (input, authSignal) => configured.has(input.endpoint) ? authenticate(input, authSignal) : { kind: 'unavailable', reason: 'unconfigured-relay' };
      const view = pool.attach({ clock: systemClock, timers: systemTimers(window), active: () => !signal.aborted,
        configuration: () => signal.aborted ? null : configuration, authenticate: scoped }) as SetupView;
      try { return await body(view, configuration); }
      finally { await view.close(); }
    } finally { await pool.close(); }
  } finally { await held.release(); }
}

/**
 * The new device's hello (06 §5 (a)) to every relay the scanned QR names. The hello goes first on the unauthenticated identity-role connection (Worker
 * `publish-identity`), which never answers AUTH: before it is bound the new device needs no authentication. Where a relay demands AUTH (the identity
 * connection reports `authorization-unavailable`) and `authenticate` is given, the hello is sent again on the device-authenticated connection, answering
 * AUTH with the new device's own fresh key, never an identity key (02 §3; it tells the relay only what it learns once the device is bound). Resolves once
 * every relay answered and every publication settled physically; throws when no relay took it, so the transfer is held and can be tried again. Never a
 * delivery or readiness claim. `watched` is how many of the relays (in normalised order) the reader reads, so whose acceptance makes the hello sent: the device
 * set-up's source watches four (the default); the guardian join's reply is read by the managing guardian's identity inbox from every relay of the invite, so the join passes
 * the invite's relay count (review V-integrate I-01).
 */
export async function sendDeviceSetupHello(input: Readonly<{ wire: string; relays: readonly string[]; signal: AbortSignal; authenticate?: Authenticate; watched?: number }>): Promise<void> {
  const event = parseWire(input.wire) as { id?: unknown; kind?: unknown } | null;
  if (!event || typeof event.id !== 'string' || event.kind !== 1059) throw new TypeError('Invalid device setup hello');
  const eventId = event.id, authenticate = input.authenticate;
  const accepted = await withSetupPool(input.relays, input.signal, authenticate ?? noAuth, async (view, configuration) => {
    const identity = view.beginIdentityPublication;
    if (typeof identity !== 'function') return 0;
    const payload = { kind: 'event' as const, eventId, wire: input.wire };
    const helloTo = async (endpoint: typeof configuration.relays[number]) => {
      // Owned publications: the pool is not closed before each one has settled physically.
      const first = identity.call(view, { endpoint, payload }, input.signal);
      const outcome = await first.result.catch(() => null); await first.settled.catch(() => {});
      if (!authenticate || outcome?.kind !== 'unavailable' || outcome.reason !== 'authorization-unavailable' || input.signal.aborted) return outcome;
      const again = view.beginFactPublication({ endpoint, payload }, input.signal);
      const retried = await again.result.catch(() => null); await again.settled.catch(() => {});
      return retried;
    };
    // Every relay the QR names gets the hello (review G2-03, spec 02 §3 and 05 §6): through a queue of at most `SEND_CONCURRENCY` at a time, because the Worker takes four
    // publications and the pool four sockets, and past either a publication is refused `cancelled` at once. A relay refused so while the call is not cancelled (a socket
    // still retiring for an earlier relay) is asked again after the same waits as a setup packet's retries, at most `SEND_RETRY_MS.length` times, and never after
    // `SEND_STAGE_MS` (as a packet's stage; every relay's first attempt goes whatever the time, only retries stop), so the origin's network lock is not held for minutes on a refusing pool.
    // The hello counts as sent only when one of the relays the source watches took it (`COLLECTOR_RELAYS_MAX`, in the same normalised order): the others are asked,
    // but a hello only they took is one the source never reads, and the person must see the failed send (review V-g2 V-03).
    const relays = configuration.relays, outcomes: unknown[] = [], deadline = Date.now() + SEND_STAGE_MS;
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(SEND_CONCURRENCY, relays.length) }, async () => {
      while (next < relays.length && !input.signal.aborted) {
        const place = next++, endpoint = relays[place]!;
        const watched = place < (input.watched ?? COLLECTOR_RELAYS_MAX);
        for (let tries = 0; ; tries++) {
          const outcome = await helloTo(endpoint);
          if (outcome?.kind !== 'unavailable' || outcome.reason !== 'cancelled' || input.signal.aborted || tries >= SEND_RETRY_MS.length || Date.now() + SEND_RETRY_MS[tries]! > deadline) { if (watched) outcomes.push(outcome); break; }
          await pause(SEND_RETRY_MS[tries]!, input.signal);
          if (input.signal.aborted) { if (watched) outcomes.push(outcome); break; }
        }
      }
    }));
    return outcomes.filter(outcome => (outcome as { kind?: unknown } | null)?.kind === 'accepted').length;
  });
  if (!accepted) throw Object.assign(new Error('no relay took the device setup hello'), { name: 'NetworkError' });
}

/** What the source's hello collector reports to the ceremony: reading (at least one relay answering), every relay failing, or a flood (more distinct
 * wraps than one ceremony reads, so nothing more is offered and the ceremony must start again). */
export type DeviceSetupCollectorReport = 'reading' | 'failed' | 'flooded';

/** A wire's `created_at` when it parses as an event at all (for paging back: every wire a relay returned counts, admitted or not), else null. */
function createdAt(wire: string): number | null {
  try { const value = JSON.parse(wire) as { created_at?: unknown }; return Number.isSafeInteger(value?.created_at) ? value.created_at as number : null; }
  catch { return null; }
}

/** A wire's verified event id and `created_at` when it is within `maxBytes` (counted in UTF-8 bytes, 02 §3), its signature and id verify and it is the
 * canonical encoding of that event, else null. Event ids are content hashes, so the first verified copy of an id is the copy: a relay serving a corrupt copy
 * under a real id cannot shadow the real one (F2 of the task-6 review). Never retains the wire. */
function verified(wire: string, maxBytes: number): { id: string; at: number } | null {
  if (typeof wire !== 'string' || wire.length > maxBytes || utf8(wire).length > maxBytes) return null;
  try {
    const event = verifySignedEvent(parseWire(wire));
    return event && wireJson(event) === wire ? { id: event.id, at: event.created_at } : null;
  } catch { return null; }
}

/**
 * The existing device's hello collector (06 §5 (a), M4 task 6): while its setup QR is shown, gift wraps addressed to this (bound) device, `kinds:[1059]`,
 * `#p:[device]`, on the device-authenticated connection (AUTH signed by the retained Core's device key). On each (re)subscription it first pages back over
 * the ceremony's window (from its start less the wraps' back-dating), then holds a standing subscription for the same window, so a hello published during a
 * reconnect or a lock wait is still read. Each distinct wrap within the envelope's byte bound is handed to `accept` once (the ceremony judges it); after
 * 4,096 distinct wraps it reports `flooded` and offers nothing more. Runs until `signal` aborts; resolves only after every read and the Worker have settled.
 */
export async function collectDeviceSetupHellos(input: Readonly<{ relays: readonly string[]; device: string; authenticate: Authenticate;
  accept(wire: string): void | Promise<void>; signal: AbortSignal; report?(status: DeviceSetupCollectorReport): void }>): Promise<void> {
  const { device, signal } = input, accept = input.accept, authenticate = input.authenticate, report = input.report;
  if (!/^[0-9a-f]{64}$/.test(device)) throw new TypeError('Invalid device setup collector key');
  const since = Math.max(0, systemClock.nowSeconds() - WRAP_BACKDATE_SEC);
  const seen = new Set<string>(), failing = new Set<string>();
  let flooded = false, relayCount = 0, last: DeviceSetupCollectorReport | null = null;
  const tell = (status: DeviceSetupCollectorReport): void => {
    if (status === last || last === 'flooded') return;
    last = status; try { report?.(status); } catch { /* a display callback grants nothing */ }
  };
  const health = (endpoint: string, ok: boolean): void => {
    if (ok) failing.delete(endpoint); else failing.add(endpoint);
    tell(failing.size >= relayCount ? 'failed' : 'reading');
  };
  /** Offers each new wrap once, waiting for the ceremony's judgement of each; returns the oldest `created_at` of the batch and how many were new. */
  const offer = async (wires: readonly string[]): Promise<{ oldest: number; fresh: number }> => {
    let oldest = Number.POSITIVE_INFINITY, fresh = 0;
    for (const wire of wires) {
      const at = createdAt(wire);
      if (at !== null) oldest = Math.min(oldest, at);
      if (flooded) continue;
      const seenWire = verified(wire, DEVICE_SETUP_ENVELOPE_MAX_BYTES);
      if (!seenWire || seen.has(seenWire.id)) continue;
      if (seen.size >= SEEN_MAX) { flooded = true; tell('flooded'); continue; }
      seen.add(seenWire.id); fresh++;
      try { await accept(wire); } catch { /* the controller judges; a refusal grants nothing */ }
    }
    return { oldest, fresh };
  };
  const wait = (delay: number): Promise<void> => new Promise<void>(resolve => {
    const timer = setTimeout(done, delay);
    function done(): void { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
    signal.addEventListener('abort', done, { once: true });
  });
  try {
    await withSetupPool(input.relays, signal, authenticate, async (view, configuration) => {
      const live = view.live, receive = view.receive;
      if (typeof live !== 'function' || typeof receive !== 'function') return;
      // Each relay holds its live REQ on its own socket, so the collector watches at most the pool's four (`MAX_CONNECTIONS`, `relay-binding.ts`): a fifth would find no
      // free socket, answer `busy` and loop on its back-off for as long as the screen is open (review G2-03). The hello goes to every relay the QR names, so these are the first four.
      const watched = configuration.relays.slice(0, COLLECTOR_RELAYS_MAX);
      relayCount = watched.length;
      const finite = oneAtATime();
      await Promise.all(watched.map(async endpoint => {
        const auth = (challenge: string, authSignal: AbortSignal) => authenticate({ endpoint: endpoint.id, challenge }, authSignal);
        for (let failures = 0; !signal.aborted && !flooded;) {
          // Page back over the window, newest first, until the relay answers an empty page (`nextPage`, review G2-01).
          let until: number | undefined, paged = true;
          const here = new Set<string>();
          for (let page = 0; page < MAX_PAGES && !signal.aborted && !flooded; page++) {
            const taken = pageTaken();
            const filter = { kinds: [1059] as const, '#p': [device] as [string], limit: WRAP_LIMIT, since, ...(until === undefined ? {} : { until }) };
            const summary = await finite(() => boundedRead(view, { endpoint: endpoint.id, filter }, {
              batch: async (_sequence, wires) => { takePage(taken, here, wires); await offer(wires); return 'ack'; },
              authenticate: auth,
            }, signal));
            if (signal.aborted) return;
            const step = nextPage(summary, taken, until);
            if (step.kind === 'failed') { paged = false; break; }
            if (step.kind === 'end' || step.until < since) break;
            until = step.until;
          }
          if (signal.aborted || flooded) return;
          health(endpoint.id, paged);
          const operation = live.call(view, { endpoint: endpoint.id, filter: { kinds: [1059], '#p': [device], limit: WRAP_LIMIT, since } }, {
            batch: async (_sequence, wires) => { await offer(wires); return 'ack'; },
            authenticate: auth,
            eose: () => { failures = 0; health(endpoint.id, true); },
          }, signal);
          await operation.result.catch(() => null);
          await operation.settled.catch(() => {});
          if (signal.aborted) return;
          health(endpoint.id, false);
          await wait(BACKOFF_MS[Math.min(failures++, BACKOFF_MS.length - 1)]!);
        }
      }));
    });
  } catch (error) {
    // Closing the screen aborts the lock wait or the pool: that is the collector's normal end.
    if (!signal.aborted) throw error;
  }
}

/** Pages of identity wraps read back at most per relay by a join (spec 01 §6): 16 pages of 128. */
const JOIN_MAX_PAGES = 16;
/** The largest identity wrap Fathom sends (a family record envelope, bounded by the publish limit). */
const JOIN_WRAP_MAX_BYTES = 1024 * 1024;

/**
 * The invited guardian's read (spec 01 §6 step 5, 04 §3; M4 task 11c): every gift wrap addressed to the person's identity (`kinds:[1059]`, `#p:[person]`, no
 * time window) on each of the invite's relays, on the unauthenticated identity connection (never device AUTH: a relay must not link the identity to this device),
 * paged back from the newest. Returns the verified wires (each distinct id once), whether every relay answered to the end (04 §3: "can't reach a relay" never
 * counts as none), and, apart from that, whether a relay's read stopped at the page ceiling (`ceiling`: the relay answered every page and had more; Ruling 1 of
 * 10 November 2026: the join then ends `too-many-messages`, never `relays-unreachable`). Runs under the origin's network lock in its own setup pool, like the
 * other set-up calls; the family is not set yet, so no ordinary lane runs.
 */
export async function readIdentityWraps(input: Readonly<{ relays: readonly string[]; person: string; signal: AbortSignal }>): Promise<{ wires: string[]; complete: boolean; ceiling: boolean }> {
  const { person, signal } = input;
  if (!/^[0-9a-f]{64}$/.test(person)) throw new TypeError('Invalid identity');
  const found = new Map<string, string>();
  let complete = true, ceiling = false;
  await withSetupPool(input.relays, signal, noAuth, async (view, configuration) => {
    const reader = (view as unknown as { receiveIdentity?: (query: unknown, callbacks: unknown, signal: AbortSignal) => { result: Promise<{ stop: { kind: string } }>; settled: Promise<void>; cancel(): void } }).receiveIdentity;
    if (typeof reader !== 'function') { complete = false; return; }
    const finite = oneAtATime();
    for (const endpoint of configuration.relays) {
      // Complete only when the relay answered an empty page (`nextPage`, review G2-01): a cut or capped page, or the page ceiling, never is.
      let until: number | undefined, ended = false, failed = false;
      const here = new Set<string>();
      for (let page = 0; page < JOIN_MAX_PAGES && !signal.aborted; page++) {
        const taken = pageTaken();
        const filter = { kinds: [1059], '#p': [person], limit: WRAP_LIMIT, ...(until === undefined ? {} : { until }) };
        const summary = await finite(async () => {
          const operation = reader.call(view, { endpoint: endpoint.id, filter }, {
            batch: async (_sequence: number, wires: readonly string[]) => {
              takePage(taken, here, wires);
              for (const wire of wires) {
                const event = verified(wire, JOIN_WRAP_MAX_BYTES);
                if (event && !found.has(event.id)) found.set(event.id, wire);
              }
              return 'ack';
            },
          }, signal);
          const timer = setTimeout(() => { try { operation.cancel(); } catch { /* settled */ } }, READ_DEADLINE_MS);
          try { const value = await operation.result.catch(() => null); await operation.settled.catch(() => {}); return value; } finally { clearTimeout(timer); }
        });
        const step = nextPage(summary as { stop: { kind: string; reason?: unknown } } | null, taken, until);
        if (step.kind === 'failed') { failed = true; break; }
        if (step.kind === 'end') { ended = true; break; }
        until = step.until;
      }
      if (!ended) complete = false;
      // Every page was answered and still pointed further back: the ceiling, not a failure (an aborted read is neither).
      if (!ended && !failed && !signal.aborted) ceiling = true;
    }
  });
  return { wires: [...found.values()], complete: complete && !signal.aborted, ceiling: ceiling && !signal.aborted };
}

/** Publications in flight at once while a setup packet is sent (the Worker takes at most four, `relay-binding.ts`). */
const SEND_CONCURRENCY = 3;
/** Waits before each retry of one (relay, wire) that a relay did not take (rate-limited, or the connection failed). */
const SEND_RETRY_MS = [1_000, 2_000, 5_000, 10_000, 20_000] as const;
/** How long one stage of the send may take, retries included, before it is held and the person sends again. */
const SEND_STAGE_MS = 120_000;
/** Largest wire the new device's ingress takes (`device-setup-target-collection.ts`). */
const PACKET_WIRE_MAX_BYTES = 1024 * 1024;
/** Pages of wraps addressed to the new device read back at most (16,384 packet wires at 128 a page, and some room). */
const PACKET_MAX_PAGES = 160;
/** Bytes of wraps the new device keeps from one relay at most; past it that relay is read no further, so one that serves junk without end can't fill the memory. It is the
 * largest set-up one relay can honestly hold, rounded up: an adult's packet is at most 8 MiB, but a child's has the whole record chain (up to 32 MiB and 16,384 records)
 * in envelopes, each two layers of NIP-44, with the epoch keys and the index beside it (the sum is in the test). */
export const PACKET_RELAY_MAX_BYTES = 128 * 1024 * 1024;

/** How long the new device reads one relay in all, counted over that relay's own reads (they take turns with the others'); past it that relay is asked nothing more, so one
 * that answers each page just in time, with one more wrap, holds the packet back for minutes and not for all of `PACKET_MAX_PAGES`. An honest relay may be slow with a large
 * packet: ten minutes brings an adult's whole 8 MiB at 14 KiB/s, and the largest a child's can be, 126 MiB, at 215 KiB/s (under 2 Mbit/s). */
const PACKET_READ_MS = 600_000;

/** Which relays (normalised endpoint ids) took which wire (event id) so far, kept by the caller across "send again" for one ceremony: a wire that already
 * reached quorum is not sent again, and one that did not is sent again only to the relays that have not taken it. Event ids are content hashes. */
export type DeviceSetupDelivered = Map<string, Set<string>>;

/** A relay's answer worth trying again: it asked us to slow down, or the attempt never got an answer (connection failure, timeout, or the marker of a socket
 * dropped as dead after a silent timeout, which travels as a refusal but is no answer from the relay), or the pool had no connection free for it (`cancelled`, when the
 * caller has not cancelled: the socket it needs is still closing). A plain refusal is the relay's answer for that wire. */
function retryable(outcome: { kind?: unknown; note?: unknown; reason?: unknown } | null): boolean {
  if (!outcome) return true;
  if (outcome.kind === 'refused') return typeof outcome.note === 'string' && (outcome.note.startsWith('rate-limited:') || outcome.note === SILENT_TIMEOUT_NOTE);
  if (outcome.kind === 'unavailable') return outcome.reason !== 'closed';
  return outcome.kind === 'error';
}

/** Failures in a row after which a relay is no longer offered wires that have their quorum, nor, once the stage's time is up, any wire. */
const SEND_FAILURES_MAX = 2;
/** A connection failure or a timeout: the attempt ended with no answer from the relay. */
function unanswered(outcome: { kind?: unknown; code?: unknown; note?: unknown } | null): boolean {
  if (!outcome) return true;
  return outcome.kind === 'error' ? outcome.code === 'connection' || outcome.code === 'timeout' : outcome.kind === 'refused' && outcome.note === SILENT_TIMEOUT_NOTE;
}

/**
 * The existing device sends a setup packet over relays (02 §3, M4 task 6), to every relay the QR named, on the device-authenticated connection (AUTH with
 * its own device key): first the packet's facts (its `device`, `batch` and `vault.config` facts, each one this device may republish), published as
 * themselves, then its wraps to the new device (root deliveries, record envelopes), then the index naming every wire. Each stage must reach quorum (at least
 * two relays, or every relay when there are fewer) before the next goes, so the new device never finds an index whose facts are not there yet. Within a stage
 * every (relay, wire) is tried, wires short of quorum on relays that answer first, except that a relay whose attempts failed twice in a row in this call is
 * offered only wires still short of quorum, and nothing once `SEND_STAGE_MS` is up: a dead relay costs its connection timeout each time, and the others
 * already have the rest. A relay that is only slow gets every first attempt. One a relay did not
 * take for a retryable reason (`rate-limited:`, a failed connection, no connection free in the pool) is tried again with backoff while its
 * wire lacks quorum, for at most `SEND_STAGE_MS`, or past it when the pool had no connection free, since the relay was not asked then (the same five
 * retries at most); `duplicate:` counts as taken. `delivered`, kept by the caller, makes "send again" resend only what lacks
 * quorum. Throws when a stage misses quorum (the transfer is held and can be sent again). Resolves only after every publication has settled physically.
 * Never a delivery or readiness claim.
 */
export async function sendDeviceSetupData(input: Readonly<{ wires: readonly string[]; index: readonly string[]; relays: readonly string[]; signal: AbortSignal;
  authenticate: Authenticate; delivered?: DeviceSetupDelivered }>): Promise<void> {
  const facts: { id: string; wire: string }[] = [], wraps: { id: string; wire: string }[] = [], index: { id: string; wire: string }[] = [];
  const classify = (wire: string): { id: string; kind: unknown } => {
    const event = parseWire(wire) as { id?: unknown; kind?: unknown } | null;
    if (!event || typeof event.id !== 'string' || !/^[0-9a-f]{64}$/.test(event.id)) throw new TypeError('Invalid setup packet wire');
    return { id: event.id, kind: event.kind };
  };
  for (const wire of input.wires) {
    const event = classify(wire);
    if (event.kind === 4460) facts.push({ id: event.id, wire }); else if (event.kind === 1059) wraps.push({ id: event.id, wire }); else throw new TypeError('Invalid setup packet wire');
  }
  for (const wire of input.index) { const event = classify(wire); if (event.kind !== 1059) throw new TypeError('Invalid setup packet index'); index.push({ id: event.id, wire }); }
  if (!index.length) throw new TypeError('A setup packet needs its index');
  const signal = input.signal, delivered: DeviceSetupDelivered = input.delivered ?? new Map();
  await withSetupPool(input.relays, signal, input.authenticate, async (view, configuration) => {
    const endpoints = configuration.relays, quorum = Math.min(2, endpoints.length);
    const taken = (id: string): Set<string> => { let set = delivered.get(id); if (!set) delivered.set(id, set = new Set()); return set; };
    const wait = (delay: number): Promise<void> => new Promise<void>(resolve => {
      const timer = setTimeout(done, delay);
      function done(): void { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
      signal.addEventListener('abort', done, { once: true });
    });
    // How each relay is doing, over the whole call. `failures` in a row are of attempts one after the other: several sends lost with one dropped connection count once.
    // `answering`: the last attempt that ended got an answer. `flying`: attempts under way.
    type Relay = { failures: number; answering: boolean; flying: number };
    const relays = new Map<string, Relay>(endpoints.map(endpoint => [endpoint.id, { failures: 0, answering: false, flying: 0 }]));
    const stage = async (items: readonly { id: string; wire: string }[]): Promise<void> => {
      const deadline = Date.now() + SEND_STAGE_MS;
      // Every (relay, wire) not yet taken, for wires short of quorum; a wire at quorum from an earlier send is not sent again.
      type Item = { id: string; wire: string; taken: Set<string>; flying: number };
      type Pair = { endpoint: typeof endpoints[number]; relay: Relay; item: Item; tries: number; at: number };
      let queue: Pair[] = items.map((item): Item => ({ ...item, taken: taken(item.id), flying: 0 })).filter(item => item.taken.size < quorum)
        .flatMap(item => endpoints.filter(endpoint => !item.taken.has(endpoint.id)).map(endpoint => ({ endpoint, relay: relays.get(endpoint.id)!, item, tries: 0, at: 0 })));
      let active = 0;
      // Not to be sent after all: for a wire that reached quorum meanwhile, a retry, and a first attempt too on a relay that keeps failing; past the deadline, anything on such a relay (02 §3).
      const spent = ({ relay, item, tries }: Pair): boolean => {
        const failing = relay.failures >= SEND_FAILURES_MAX;
        return item.taken.size >= quorum ? tries > 0 || failing : failing && Date.now() > deadline;
      };
      // Of what is due, first the relays that answer (one not heard from yet gets one attempt at a time on the same footing), and on each the wires short of quorum.
      const nextPair = (): Pair | null => {
        const now = Date.now();
        let best = -1, bestRank = 0;
        for (let at = 0; at < queue.length; at++) {
          const { relay, item, at: due } = queue[at]!, short = item.taken.size < quorum;
          // A failing relay is not asked for a wire that the attempts under way may bring to quorum without it.
          if (relay.failures && short && item.taken.size + item.flying >= quorum) continue;
          const rank = due > now ? 4 : (relay.answering || !relay.failures && !relay.flying ? 0 : 2) + (short ? 0 : 1);
          if (best < 0 || rank < bestRank || rank === bestRank && due < queue[best]!.at) { best = at; bestRank = rank; }
          if (rank === 0 && due === 0) break;
        }
        return best < 0 ? null : queue.splice(best, 1)[0]!;
      };
      await Promise.all(Array.from({ length: Math.min(SEND_CONCURRENCY, queue.length) }, async () => {
        for (;;) {
          if (signal.aborted) return;
          const pair = nextPair();
          if (!pair) { if (!active) return; await wait(250); continue; }
          const { relay, item } = pair;
          // All of them at once: a dead relay may have thousands left, and each search for the next pair reads the whole queue.
          if (spent(pair)) { queue = queue.filter(each => !spent(each)); continue; }
          const delay = pair.at - Date.now();
          if (delay > 0) { queue.push(pair); await wait(Math.min(delay, 250)); continue; }
          active++; item.flying++; relay.flying++;
          const failuresBefore = relay.failures;
          let outcome: { kind?: unknown; code?: unknown; note?: unknown; reason?: unknown } | null;
          try {
            // Owned publications: the pool is not closed before each one has settled physically.
            const operation = view.beginFactPublication({ endpoint: pair.endpoint, payload: { kind: 'event', eventId: item.id, wire: item.wire } }, signal);
            outcome = await operation.result.catch(() => null); await operation.settled.catch(() => {});
          } finally { active--; item.flying--; relay.flying--; }
          if (unanswered(outcome)) { relay.answering = false; if (relay.failures === failuresBefore) relay.failures++; }
          else if (outcome?.kind === 'accepted' || outcome?.kind === 'refused') { relay.answering = true; relay.failures = 0; }
          if (outcome?.kind === 'accepted') { item.taken.add(pair.endpoint.id); continue; }
          if (signal.aborted || !retryable(outcome) || pair.tries >= SEND_RETRY_MS.length) continue;
          const at = Date.now() + SEND_RETRY_MS[pair.tries]!;
          // The pool had no connection free: the relay was never asked, so the stage's time does not end its tries (02 §3).
          if (at <= deadline || outcome?.kind === 'unavailable' && outcome.reason === 'cancelled') queue.push({ ...pair, tries: pair.tries + 1, at });
        }
      }));
      signal.throwIfAborted();
      if (items.some(item => taken(item.id).size < quorum)) throw Object.assign(new Error('the setup data did not reach enough relays'), { name: 'NetworkError' });
    };
    await stage(facts); await stage(wraps); await stage(index);
  });
}

/**
 * The new device collects its setup packet over relays (02 §3, M4 task 6), from every relay its QR names, on its device-authenticated connection (AUTH with
 * its own fresh device key): the wraps addressed to it (`kinds:[1059]`, `#p:[device]`, paged back), the packet's index among them (`open` reads an index
 * part from the existing device and nothing else), then the facts the index names that are not wraps, by id alone (`kinds:[4460]`, `ids`, 256 a request).
 * Only when every wire the index names was found does it hand them to `accept`, in the index's order; otherwise it hands over nothing (the person tries
 * again once the other device has sent). Wraps the index does not name (ordinary deliveries, junk) are never handed over. A relay is read no further once the
 * wraps kept from it pass `relayMaxBytes`, or its reads have taken `PACKET_READ_MS`; the others are still read. The index is looked at only once every relay's read has
 * ended: a packet is sent again when it has changed, and a relay that has only the older one must not decide. Resolves after every read and the Worker have settled.
 */
export async function collectDeviceSetupData(input: Readonly<{ relays: readonly string[]; device: string; authenticate: Authenticate; signal: AbortSignal;
  open(wire: string): DeviceSetupIndexPart | null; accept(wire: string): void }>, relayMaxBytes = PACKET_RELAY_MAX_BYTES): Promise<void> {
  const { device, signal } = input;
  if (!/^[0-9a-f]{64}$/.test(device)) throw new TypeError('Invalid device setup collector key');
  await withSetupPool(input.relays, signal, input.authenticate, async (view, configuration) => {
    const receive = view.receive;
    if (typeof receive !== 'function') return;
    const wraps = new Map<string, string>(), facts = new Map<string, string>(), finite = oneAtATime();
    /** Keeps each new verified wire. `from` counts the bytes kept from one relay: past the bound the rest of its page is not even verified. */
    const keep = (into: Map<string, string>, wires: readonly string[], from: { bytes: number }): void => {
      for (const wire of wires) {
        if (from.bytes > relayMaxBytes) return;
        const event = verified(wire, PACKET_WIRE_MAX_BYTES);
        if (event && !into.has(event.id)) { into.set(event.id, wire); from.bytes += utf8(wire).length; }
      }
    };
    /** Time each relay's own reads have taken. */
    const spent = new Map<string, number>(), inTime = (endpoint: string): boolean => (spent.get(endpoint) ?? 0) < PACKET_READ_MS;
    const read = async (endpoint: string, filter: Record<string, unknown>, into: Map<string, string>, from = { bytes: 0 }, here = new Set<string>()) => {
      const taken = pageTaken();
      const summary = await finite(async () => {
        const begun = performance.now();
        try {
          return await boundedRead(view, { endpoint, filter }, {
            batch: async (_sequence, wires) => { takePage(taken, here, wires); keep(into, wires, from); return 'ack'; },
            authenticate: (challenge, authSignal) => input.authenticate({ endpoint, challenge }, authSignal),
          }, signal);
        } finally { spent.set(endpoint, (spent.get(endpoint) ?? 0) + performance.now() - begun); }
      });
      return { ok: !!summary && (summary.stop.kind === 'eose' || summary.stop.kind === 'bounded'), step: nextPage(summary, taken, typeof filter.until === 'number' ? filter.until : undefined) };
    };
    await Promise.all(configuration.relays.map(async ({ id: endpoint }) => {
      // Paged until the relay answers an empty page (`nextPage`, review G2-01): a page cut at the Worker's queue or capped by the relay goes on.
      let until: number | undefined;
      const here = new Set<string>(), from = { bytes: 0 };
      for (let page = 0; page < PACKET_MAX_PAGES && from.bytes <= relayMaxBytes && inTime(endpoint) && !signal.aborted; page++) {
        const { step } = await read(endpoint, { kinds: [1059], '#p': [device], limit: WRAP_LIMIT, ...(until === undefined ? {} : { until }) }, wraps, from, here);
        if (step.kind !== 'next' || step.until < 0) break;
        until = step.until;
      }
    }));
    signal.throwIfAborted();
    const parts: DeviceSetupIndexPart[] = [];
    for (const wire of wraps.values()) { const part = input.open(wire); if (part) parts.push(part); }
    const ids = assembleDeviceSetupIndex(parts);
    if (!ids) return;
    const wanted = (): string[] => ids.filter(id => !wraps.has(id) && !facts.has(id));
    // Relay after relay, each asked only for the ids no earlier relay supplied a verified copy of; a relay whose read fails or stalls past its bound is
    // asked nothing more (the next relay is).
    for (const { id: endpoint } of configuration.relays) {
      for (let missing = wanted(); missing.length && inTime(endpoint) && !signal.aborted; ) {
        const chunk = missing.slice(0, FACT_IDS_MAX);
        if (!(await read(endpoint, { kinds: [4460], ids: chunk, limit: chunk.length }, facts)).ok) break;
        missing = missing.slice(FACT_IDS_MAX);
      }
    }
    signal.throwIfAborted();
    if (wanted().length) return;
    for (const id of ids) input.accept(wraps.get(id) ?? facts.get(id)!);
  });
}
