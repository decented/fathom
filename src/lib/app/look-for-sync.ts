import { type Clock, type Fathom, syncBefore } from '../core';
import { readsIdentity } from '../views/storage';
import type { Held } from '../core/ports';
import type { IdentityWrapToken } from '../core/session';
import type { AcceptDeviceRecordEnvelopeResult } from '../core/sync/device-record-envelope-types';
import type { SyncQuery } from '../core/sync/finite-receive-types';
import type { EndpointCodec, OutboxConfiguration } from '../core/sync/outbox';
import { notePage, PAGE_CEILING_SEC, pageEntry, type PageRead, pageStop, sweep } from './catch-up-paging';
import type { FiniteFactReceiveCallbacks, FiniteFactReceiveSummary, FiniteFactReceiveTransportOperation, IdentityReadTransport } from './finite-receive';
import type { RuntimeAction } from './lazy-runtime-action';
import type { OutboxTransport, OutboxTransportAttachment } from './outbox-driver';
import type { Timers } from './runtime-ports';

// "Look for it now" (spec 05 §1, decided 25 December 2026). A phone that took the version that turned sync off reads no relay any more, so it can't learn by itself that sync is on again. One press
// is one look: the relays of the last accepted version with sync on are asked for the messages to this device's key, and each is handed to the receiver of the family record and to nothing else:
// keys, roots and hellos stay on the relay for the ordinary lanes. An adult's device that the record doesn't list has no copies of its own, so there the messages to the person's identity are read
// too, opened through the signer, and only a family record among them is taken. Nothing is sent but the answer to a relay that asks who reads. Loaded at the press.

/** A relay that hasn't answered a question by then counts as not reached. */
export const LOOK_RELAY_MS = 30_000;
/** The whole reading ends by then; a relay whose turn hasn't come counts as not reached. */
export const LOOK_MS = 180_000;
/** At most this many pages of `PAGE_LIMIT` messages from a relay. */
export const LOOK_PAGES = 64;
/** At most this many messages to the identity are opened for one press: each costs the signer two or three decrypts. */
export const LOOK_OPENINGS = 16;
/** A signer that hasn't answered by then ends the opening. */
export const LOOK_SIGNER_MS = 60_000;
/** How long a cancelled question may take to end before the next relay's turn. */
const SETTLE_MS = 5_000;

export type LookResult =
  | {
    readonly kind: 'looked';
    /** As the newest version this device now holds has it. */
    readonly sync: 'on' | 'off';
    /** The relays not read to the end: what lies there isn't known. */
    readonly unread: readonly string[];
    /** A newer version was found that this device can't take: one before it is missing, or it is of a newer Fathom. */
    readonly gap: boolean;
    /** Messages to the identity were left for the next press. */
    readonly more: boolean;
    /** The signer didn't open the messages to the identity. */
    readonly signer?: true;
  }
  | { readonly kind: 'stopped' }
  | { readonly kind: 'refused'; readonly reason: 'offline' | 'not-now' };
export interface LookOperation { readonly result: Promise<LookResult>; readonly settled: Promise<void>; cancel(): void }

export type LookTransport = OutboxTransport & Partial<IdentityReadTransport> & {
  /** The pool's finite read, asked for gift wraps (runtime-live.ts does the same). */
  receive?(query: SyncQuery, callbacks: FiniteFactReceiveCallbacks, signal: AbortSignal): FiniteFactReceiveTransportOperation;
};
export interface LookPorts {
  /** The open Core while this look may act; null once it may not. */
  current(): Fathom | null;
  device: string;
  codec: EndpointCodec | undefined;
  clock: Clock;
  timers: Timers;
  acquireNetwork(): Promise<Held>;
  load(attachment: OutboxTransportAttachment): Promise<LookTransport>;
  retiring(): void;
  onError(error: unknown): void;
}

/** The messages to the identity opened while the profile stays open, so that a press goes on where the last one stopped: a family record that still waits for a version before it, or null for one that
 * is dealt with (taken, known already, something else, or not to be opened). */
const openedBefore = new WeakMap<Fathom, Map<string, IdentityWrapToken | null>>();
/** Hands one message found to the receiver of the family record; null where it holds none. */
type Offer = (core: Fathom, expectedRecord: string) => Promise<AcceptDeviceRecordEnvelopeResult | null>;
/** Not now: the same message may be taken at the next try. */
const AGAIN = new Set(['busy', 'stale-record']);
/** This device couldn't judge or keep it. */
const KEPT_OUT = new Set(['scope-too-large', 'storage-error', 'not-writer', 'closed', 'cancelled']);

export function createLook(ports: LookPorts): RuntimeAction<LookResult> {
  const stopping = new AbortController(), late = new AbortController();
  const ended = AbortSignal.any([stopping.signal, late.signal]);
  let answer!: (value: LookResult) => void, finish!: () => void, started = false;
  const result = new Promise<LookResult>((yes) => { answer = yes; }), settled = new Promise<void>((yes) => { finish = yes; });
  const live = (): Fathom | null => (stopping.signal.aborted ? null : ports.current());
  const report = (error: unknown): void => { try { ports.onError(error); } catch { /* A report changes nothing. */ } };
  /** `work`, or null once `signal` ends or the time is up. */
  function within<T>(work: Promise<T>, signal: AbortSignal, ms: number): Promise<T | null> {
    return new Promise<T | null>((yes, no) => {
      const end = (): void => { clear(); signal.removeEventListener('abort', end); yes(null); };
      const clear = ports.timers.schedule(ms, end);
      signal.addEventListener('abort', end, { once: true }); if (signal.aborted) end();
      work.then((value) => { clear(); signal.removeEventListener('abort', end); yes(value); }, (error: unknown) => { clear(); signal.removeEventListener('abort', end); no(error as Error); });
    });
  }

  /** One key's messages on one relay, newest first; whether they were read to the end. */
  async function read(endpoint: string, key: string, wires: Map<string, string>, ask: (query: SyncQuery, batch: (sequence: number, wires: readonly string[]) => Promise<'ack'>, signal: AbortSignal) => FiniteFactReceiveTransportOperation): Promise<'ended' | 'more' | 'stopped'> {
    const now = ports.clock.nowSeconds();
    return sweep({ since: 0 }, 0, now, async (span) => {
      if (!live() || ended.aborted) return null;
      const page: PageRead = { ids: [], oldest: null, newest: null }, turn = new AbortController();
      const operation = ask({ endpoint, filter: { kinds: [1059], '#p': [key], limit: span.limit, since: span.since, ...(span.until === undefined ? {} : { until: span.until }) } }, (_sequence, batch) => {
        for (const wire of batch) { const entry = pageEntry(wire); if (entry) wires.set(entry.id, wire); }
        notePage(page, batch);
        return Promise.resolve('ack');
      }, AbortSignal.any([ended, turn.signal]));
      let summary: FiniteFactReceiveSummary | null = null;
      try { summary = await within(operation.result, ended, LOOK_RELAY_MS); } finally {
        if (summary === null) { turn.abort(); operation.cancel(); }
        await within(operation.settled, stopping.signal, SETTLE_MS).catch(report);
      }
      const stop = summary === null ? null : pageStop(summary.stop);
      if (stop === 'cut') page.cut = true;
      return stop === 'read' || stop === 'cut' && page.ids.length > 0 ? page : null;
    }, LOOK_PAGES, now + PAGE_CEILING_SEC);
  }

  /** A newer version was found that this device can't take, whatever else is found. */
  let gap = false;
  /** Offers what was found until a round takes nothing more: a version is taken only after the one before it, and a relay answers newest first. What still waits comes back. */
  async function take(found: Offer[]): Promise<Offer[]> {
    let left = found;
    for (let moved = true; moved && left.length > 0;) {
      moved = false;
      const next: Offer[] = [];
      for (const offer of left) {
        const core = live(), record = core?.snapshot()?.ledger.record.eventId;
        if (!core || record === undefined) return [];
        const said = await offer(core, record);
        if (said === null) continue;
        if (said.kind === 'accepted') moved = true;
        else if (said.kind === 'held' && said.reason === 'missing-record') next.push(offer);
        else if (said.kind === 'held') gap = true;
        else if (said.kind === 'refused' && AGAIN.has(said.reason)) { next.push(offer); if (core.snapshot()?.ledger.record.eventId !== record) moved = true; }
        else if (said.kind === 'refused' && KEPT_OUT.has(said.reason)) gap = true;
      }
      left = next;
    }
    return left;
  }

  async function run(): Promise<LookResult> {
    const core = live(), snapshot = core?.snapshot() ?? null, before = snapshot && syncBefore(snapshot.records);
    if (!core?.writable || !snapshot || !before || !ports.codec) return { kind: 'refused', reason: 'not-now' };
    const relays = ports.codec.normalize({ mode: 2, relays: [...before.relays], media: [] }).relays.filter((target) => target.id === target.url);
    if (relays.length === 0) return { kind: 'refused', reason: 'not-now' };
    const configuration: OutboxConfiguration = Object.freeze({ mode: 2, revision: snapshot.ledger.record.eventId, relays, media: [], invalid: [] });
    const person = core.person, asIdentity = readsIdentity(snapshot, person, ports.device), device = new Map<string, string>(), identity = new Map<string, string>(), unread = new Set(relays.map((target) => target.id));
    let more = false, signer = false;

    const clear = ports.timers.schedule(LOOK_MS, () => late.abort());
    let network: Held | null = null, transport: LookTransport | null = null;
    try {
      const waiting = ports.acquireNetwork(); void waiting.then((held) => { network ??= held; }, () => undefined);
      network = await within(waiting, ended, LOOK_MS);
      if (network !== null && live()) transport = await ports.load(Object.freeze({ clock: ports.clock, timers: ports.timers, active: () => live() !== null, configuration: () => (live() ? configuration : null),
        // Only the reads below answer a relay that asks who reads.
        authenticate: () => Promise.resolve({ kind: 'unavailable' as const, reason: 'cancelled' as const }) }));
      const pool = transport as LookTransport | null, receive = pool?.receive, receiveIdentity = pool?.receiveIdentity;
      for (const { id } of relays) {
        if (!live() || ended.aborted || typeof receive !== 'function') break;
        try {
          let how = await read(id, ports.device, device, (query, batch, signal) => receive.call(pool, query, { batch, authenticate: (challenge, asked) => core.authenticateRelay({ endpoint: id, challenge, looking: true }, asked) }, signal));
          if (asIdentity && how === 'ended') {
            how = typeof receiveIdentity === 'function' ? await read(id, person, identity, (query, batch, signal) => receiveIdentity.call(pool, query, { batch }, signal)) : 'stopped';
          }
          if (how === 'ended') unread.delete(id);
        } catch (error) { report(error); }
      }
    } finally {
      clear();
      // The relays are left before anything is opened: My Signet's screen may hide Fathom.
      try { await transport?.close(); } finally { await (network as Held | null)?.release(); }
    }
    if (!live()) return { kind: 'stopped' };

    let left = await take([...device.values()].reverse().map((wire): Offer => (now, expectedRecord) => now.acceptDeviceRecordEnvelope(wire, { expectedRecord, signal: stopping.signal })));
    if (identity.size > 0 && isOff(live())) {
      const known = openedBefore.get(core) ?? new Map<string, IdentityWrapToken | null>(); openedBefore.set(core, known);
      const unopened = [...identity].filter(([id]) => !known.has(id));
      if (unopened.length > LOOK_OPENINGS) more = true;
      for (const [id, wire] of unopened.slice(0, LOOK_OPENINGS)) {
        if (!live()) return { kind: 'stopped' };
        const opened = await within(core.openIdentityWrap(wire), stopping.signal, LOOK_SIGNER_MS);
        if (opened === null || opened.kind === 'busy' || opened.kind === 'signer-unavailable') { signer = true; break; }
        known.set(id, opened.kind === 'opened' && opened.what === 'record' ? opened.token : null);
      }
      const records = [...identity.keys()].reverse().flatMap((id): Offer[] => {
        const token = known.get(id);
        return token ? [async (now, expectedRecord) => {
          const said = await now.acceptIdentityWrap(token, { expectedRecord, signal: stopping.signal }), result = said.kind === 'record' ? said.result : null;
          if (said.kind === 'none' || result?.kind === 'accepted' || result?.kind === 'unchanged') known.set(id, null);
          return result;
        }] : [];
      });
      left = await take([...left, ...records]);
    }
    // The version before one that waits may be among the messages not opened yet.
    if (left.length > 0 && !more && !signer) gap = true;
    const after = live();
    if (!after) return { kind: 'stopped' };
    return { kind: 'looked', sync: isOff(after) ? 'off' : 'on', unread: [...unread], gap, more, ...(signer ? { signer } : {}) };
  }
  const isOff = (core: Fathom | null): boolean => core?.snapshot()?.ledger.record.storage.mode === 1;

  return Object.freeze({
    operation: Object.freeze({ result, settled, cancel: () => ports.retiring() }),
    start() {
      if (started || stopping.signal.aborted) return;
      started = true;
      void run().catch((error: unknown): LookResult => { if (!stopping.signal.aborted) report(error); return { kind: 'stopped' }; }).then((value) => { answer(value); finish(); });
    },
    changed() { /* The versions it takes itself change the record. */ },
    close() {
      if (!stopping.signal.aborted) { stopping.abort(); if (!started) { answer({ kind: 'stopped' }); finish(); } }
      return settled;
    },
  });
}
