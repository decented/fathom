import type { Fathom } from '../core';
import type { Held } from '../core/ports';
import type { Clock } from '../core/ports';
import type { EndpointCodec, EndpointTarget, OutboxConfiguration } from '../core/sync/outbox';
import { sessionOutboxConfiguration, type OutboxMediaPolicy } from '../core/sync/outbox-session';
import type { BlobFetchTransport } from './blob-fetch';
import { MEDIA_FETCH_PASS, type WantedBlob } from './media-fetch-missing';
import type { OutboxTransportAttachment } from './outbox-driver';
import type { Timers } from './runtime-ports';

// Spec 05 §6 (M4 task 8): the media lane's fetch pass. A received entry that names a blob this device lacks has it read from the family's media servers, in the
// order the family record lists them, and handed to the Core (`receiveBlobs`: the deletion barrier first, then the hash). One blob at a time; a pass takes at most
// `MEDIA_FETCH_PASS` blobs and reports how many are still missing. Retrieval needs no credential, so no signer, token or consent is involved here; the lane
// is the same lock, Worker and connection budget the uploads use.

export type MediaFetchRefusal = 'closed' | 'cancelled' | 'permission-required' | 'storage-error' | 'no-family' | 'stale-scope' | 'not-mode2' | 'invalid-configuration' | 'no-servers';
export type MediaFetchResult =
  | { readonly kind: 'refused'; readonly reason: MediaFetchRefusal }
  | { readonly kind: 'finished'; readonly fetched: number; readonly failed: readonly string[]; readonly remaining: number };

export interface RuntimeMediaFetchPorts {
  current(): Fathom | null;
  active(): boolean;
  clock(): Clock;
  timers(): Timers;
  codec: EndpointCodec;
  mediaPolicy: OutboxMediaPolicy;
  acquireNetwork?(): Promise<Held>;
  load(attachment: OutboxTransportAttachment): Promise<Partial<BlobFetchTransport> & { close(): Promise<void> }>;
  /** Referenced blobs this device lacks (not erased, not waiting out a retry), newest first, at most `limit`. */
  missing(core: Fathom, limit: number): Promise<WantedBlob[]>;
  /** Blobs stored by this pass (a view may be showing a placeholder for them). */
  arrived(hashes: readonly string[]): void;
  failed(sha256: string): void;
  done(sha256: string): void;
  retiring(): void;
  onError?(cause: unknown): void;
}
/** How long a media server that stalled is asked last. */
export const MEDIA_SERVER_STALL_SEC = 300;
/** When each media server last stalled (by endpoint id), per open Core and in memory, so it outlives the pass that found out: a server that takes a request and then says
 * nothing costs its whole limit each time. Unlike a blob's retry wait, coming back to the foreground doesn't clear it, or a device only opened briefly would start with
 * the stalled server every time. */
const stalls = new WeakMap<Fathom, Map<string, number>>();
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); void promise.catch(() => {});
  return { promise, resolve, reject };
}

/** The configured servers in the order the family record lists them. */
export function serversInRecordOrder(listed: readonly string[], configured: readonly EndpointTarget[]): EndpointTarget[] {
  const out: EndpointTarget[] = [];
  for (const address of listed) {
    const target = configured.find((each) => each.id === address || each.aliases.includes(address));
    if (target && !out.includes(target)) out.push(target);
  }
  return out;
}

/** Inert until the coordinator has installed its slot and observer. */
export function createRuntimeMediaFetch(ports: RuntimeMediaFetchPorts) {
  const answer = deferred<MediaFetchResult>(), done = deferred<void>(), cancellation = new AbortController();
  let started = false, closed = false, answered = false, failed = false, failure: unknown;
  let transport: (Partial<BlobFetchTransport> & { close(): Promise<void> }) | null = null, closingTransport: Promise<void> | null = null, network: Held | null = null;
  const respond = (value: MediaFetchResult): void => { if (!answered) { answered = true; answer.resolve(value); } };
  const refuse = (reason: MediaFetchRefusal): void => respond({ kind: 'refused', reason });
  function hold(cause: unknown): void {
    if (!failed) { failed = true; failure = cause; }
    try { ports.onError?.call(undefined, cause); } catch { /* Reporting grants no authority. */ }
  }
  const live = (): boolean => !closed && !failed && ports.active() && !closed && !failed;
  function closeTransport(): Promise<void> {
    if (closingTransport) return closingTransport; if (!transport) return Promise.resolve();
    const actual = deferred<void>(); closingTransport = actual.promise;
    void Promise.resolve().then(() => transport!.close()).then(actual.resolve, (cause) => { hold(cause); actual.reject(cause); });
    return actual.promise;
  }
  function close(): Promise<void> {
    if (!closed) { closed = true; refuse('cancelled'); try { cancellation.abort(); } catch (cause) { hold(cause); } void closeTransport().catch(() => {}); if (!started) done.resolve(); }
    return done.promise;
  }
  function retiring(): void { if (closed) return; try { ports.retiring(); } catch (cause) { hold(cause); } finally { void close(); } }
  const changed = (): void => { if (started && !closed && !live()) retiring(); };

  async function run(): Promise<void> {
    let fetched = 0, remaining = 0;
    const missed: string[] = [];
    try {
      const core = ports.current(); if (!live()) { refuse('cancelled'); return; }
      if (!core) { refuse('closed'); return; }
      const view = core.snapshot(); if (!live()) { refuse('cancelled'); return; }
      if (!view) { refuse('no-family'); return; }
      const storage = view.ledger.record.storage;
      if (storage.mode !== 2) { refuse('not-mode2'); return; }
      const configuration: OutboxConfiguration = sessionOutboxConfiguration(view, { codec: ports.codec, mediaPolicy: ports.mediaPolicy });
      if (configuration.media.length === 0 || configuration.invalid.some((value) => value.role === 'media')) { refuse(configuration.invalid.length ? 'invalid-configuration' : 'no-servers'); return; }
      const servers = serversInRecordOrder(storage.media, configuration.media);
      if (servers.length === 0) { refuse('no-servers'); return; }
      let wanted = await ports.missing(core, MEDIA_FETCH_PASS + 1); if (!live()) { refuse('cancelled'); return; }
      if (wanted.length === 0) { respond({ kind: 'finished', fetched: 0, failed: [], remaining: 0 }); return; }
      if (wanted.length > MEDIA_FETCH_PASS) wanted = wanted.slice(0, MEDIA_FETCH_PASS);
      const acquire = ports.acquireNetwork;
      if (acquire) { network = await acquire.call(undefined); if (!live()) { refuse('cancelled'); return; } }
      const clock = ports.clock(), timers = ports.timers();
      const actual = Object.freeze({ ...configuration, relays: Object.freeze([]), media: Object.freeze(servers), invalid: Object.freeze([]) });
      const attachment: OutboxTransportAttachment = Object.freeze({ clock, timers, active: () => live(), configuration: () => live() ? actual : null,
        authenticate: async () => ({ kind: 'unavailable' as const, reason: 'cancelled' as const }) });
      transport = await ports.load(attachment); if (!live()) { refuse('cancelled'); return; }
      const fetchBlob = transport.fetchBlob;
      if (typeof fetchBlob !== 'function') { refuse('storage-error'); return; }
      // A server that could not be reached, or that timed out twice, is not asked again in this pass. One timeout can be about the one file, which would hide the older files only
      // that server has; so a server that hangs costs a pass its limit twice at most (30 s of silence each time, 840 s if it keeps sending), however many blobs are wanted.
      const down = new Set<EndpointTarget>(), stalledOnce = new Set<EndpointTarget>();
      // One that stalled earlier in this pass or in the last five minutes is asked last, so only for a blob no other server gave: it may be the only one that has it. A clock
      // set back since then ends the wait.
      const stalled = stalls.get(core) ?? new Map<string, number>(); stalls.set(core, stalled);
      const now = clock.nowSeconds(), resting = new Set(servers.filter((each) => { const at = stalled.get(each.id); return at !== undefined && now >= at && now - at < MEDIA_SERVER_STALL_SEC; }));
      blobs: for (const blob of wanted) {
        for (const server of [...servers.filter((each) => !resting.has(each)), ...servers.filter((each) => resting.has(each))]) {
          if (!live()) { refuse('cancelled'); return; }
          if (down.has(server)) continue;
          const outcome = await fetchBlob.call(transport, { endpoint: { id: server.id, url: server.url }, sha256: blob.sha256, declaredSize: blob.size }, cancellation.signal);
          if (!live()) { refuse('cancelled'); return; }
          if (outcome.kind === 'unavailable') { refuse('cancelled'); return; }
          if (outcome.kind === 'error' && (outcome.code === 'connection' || outcome.code === 'timeout' && stalledOnce.has(server))) down.add(server);
          if (outcome.kind === 'error' && outcome.code === 'timeout') { stalledOnce.add(server); resting.add(server); stalled.set(server.id, clock.nowSeconds()); }
          else if (outcome.kind !== 'error') { stalled.delete(server.id); resting.delete(server); }
          if (outcome.kind !== 'fetched') continue;
          // The Core checks the barrier, then the hash again, and stores the bytes: the Worker's check is not trusted. A storage failure (a full disk) waits out the
          // blob's retry like a missing one, so the same download is not started again at once; the pass ends and the error is reported.
          let stored: Awaited<ReturnType<Fathom['receiveBlobs']>>;
          try { stored = await core.receiveBlobs([{ sha256: blob.sha256, bytes: new Uint8Array(outcome.body), server: server.id }]); }
          catch (cause) { ports.failed(blob.sha256); throw cause; }
          if (!live()) { refuse('cancelled'); return; }
          if (stored.dropped.some((each) => each.reason === 'not-writer')) { refuse('stale-scope'); return; }
          if (stored.stored.includes(blob.sha256)) { fetched++; ports.done(blob.sha256); ports.arrived([blob.sha256]); continue blobs; }
          // Erased since the entry was received: nothing is wanted. A hash mismatch is this server's fault: try the next.
          if (stored.dropped.some((each) => each.sha256 === blob.sha256 && each.reason === 'deleted')) continue blobs;
        }
        missed.push(blob.sha256); ports.failed(blob.sha256);
      }
      remaining = (await ports.missing(core, 1)).length;
      respond({ kind: 'finished', fetched, failed: missed, remaining });
    } catch (cause) {
      // A transport that would not load, a storage failure or a cancellation is this pass's end, reported but not sticky: only a physical release that fails holds the lane.
      if (!(closed && cause instanceof Error && cause.name === 'AbortError')) { try { ports.onError?.call(undefined, cause); } catch { /* Reporting grants no authority. */ } }
      refuse(closed ? 'cancelled' : 'storage-error');
    } finally {
      void close();
      try { await closeTransport(); } catch { /* Preserve the first exact physical failure. */ }
      if (!failed && network) { try { const release = network.release; await release.call(network); network = null; } catch (cause) { hold(cause); } }
      if (failed) done.reject(failure); else done.resolve();
    }
  }
  const operation = Object.freeze({ result: answer.promise, settled: done.promise, cancel: retiring });
  return Object.freeze({ operation, start() { if (started || closed) return; started = true; void run(); }, changed, close });
}
