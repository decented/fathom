import type { Clock, Fathom } from '../core';
import type { AttemptOutcome, EndpointTarget } from '../core/sync/outbox';
import { removalTargets, type RemovalEntry } from '../core/sync/removal-queue';
import type { OutboxSendInput } from './outbox-driver';
import type { Timers } from './runtime-ports';

/** What the removal half needs of the publish lane's pool view: an event send (device-authenticated) and an authenticated Blossom delete. */
export interface RemovalTransport {
  send(input: OutboxSendInput, signal: AbortSignal): Promise<AttemptOutcome>;
  /** `DELETE /<sha256>` on `endpoint` with the given Nostr authorization (BUD-02); absent when the pool cannot delete blobs. */
  deleteBlob?(input: { endpoint: EndpointTarget; sha256: string; authorization: string }, signal: AbortSignal): Promise<AttemptOutcome>;
}
export interface RemovalPublisherPorts {
  core: Fathom;
  /** The publish lane still owns this Core, the network lock and the transport. */
  live(): boolean;
  transport: RemovalTransport;
  clock: Clock;
  timers: Timers;
  onError(error: unknown): void;
}
export interface RemovalPublisher {
  trigger(): void;
  stop(): void;
  settled(): Promise<void>;
}

/** Local backoff after an attempt that was not made (offline, cancelled, no authorization). Receipts own every other retry. */
const UNAVAILABLE_BACKOFF_SEC = 60;

/**
 * The publish lane's removal half (spec 05 §7): sends the NIP-09 deletions this device signed when it erased events it authored, and the Blossom deletes for the
 * blobs it uploaded, to each family relay (and each relay a storage change left, while it is in repair) or media server in turn, one at a time, after the facts and wraps of the same lane. Each answer is merged into the
 * request's receipts; a request every target has answered leaves the queue. Best effort: an acceptance is a relay's or server's word, never proof of removal.
 */
export function createRemovalPublisher(ports: RemovalPublisherPorts): RemovalPublisher {
  const { core, clock, timers } = ports;
  let stopped = false, running: Promise<void> | null = null, again = false, wake: (() => void) | null = null;
  const stopping = new AbortController();
  const held = new Map<string, number>();
  const alive = (): boolean => !stopped && ports.live();
  const report = (error: unknown): void => { try { ports.onError(error); } catch { /* A report grants nothing. */ } };

  async function attempt(entry: RemovalEntry, target: EndpointTarget): Promise<AttemptOutcome> {
    const signal = stopping.signal;
    if (entry.kind === 'event') {
      const event = JSON.parse(entry.wire) as { id: string };
      return ports.transport.send({ endpoint: target, payload: { kind: 'event', eventId: event.id, wire: entry.wire } }, signal);
    }
    const remove = ports.transport.deleteBlob;
    if (typeof remove !== 'function') return { kind: 'unavailable', reason: 'closed' };
    const auth = await core.removals().authorizeBlobDelete(entry.id, target.id);
    if (auth.kind !== 'signed') return { kind: 'unavailable', reason: 'authorization-unavailable' };
    if (!alive()) return { kind: 'unavailable', reason: 'cancelled' };
    return remove.call(ports.transport, { endpoint: target, sha256: entry.id, authorization: auth.eventWire }, signal);
  }

  async function pass(): Promise<number | null> {
    if (!alive()) return null;
    const { configuration, entries } = await core.removals().read();
    if (!alive() || configuration.mode !== 2) return null;
    let next: number | null = null;
    const soon = (at: number): void => { next = next === null ? at : Math.min(next, at); };
    for (const entry of entries) {
      for (const id of removalTargets(entry, configuration)) {
        if (!alive()) return null;
        const target = [...configuration.relays, ...(configuration.previous ?? []), ...configuration.media].find((value) => value.id === id);
        const receipt = entry.relays[id], key = `${entry.kind}\0${entry.id}\0${id}`, now = clock.nowSeconds();
        if (!target || receipt?.state === 'ok' || receipt?.state === 'refused') continue;
        if (receipt?.nextAt != null && receipt.nextAt > now) { soon(receipt.nextAt); continue; }
        const until = held.get(key);
        if (until !== undefined && until > now) { soon(until); continue; }
        let outcome: AttemptOutcome;
        try { outcome = await attempt(entry, target); } catch { outcome = { kind: 'error', code: 'connection' }; }
        if (!alive()) return null;
        if (outcome.kind === 'unavailable') { held.set(key, clock.nowSeconds() + UNAVAILABLE_BACKOFF_SEC); soon(clock.nowSeconds() + UNAVAILABLE_BACKOFF_SEC); continue; }
        held.delete(key);
        await core.removals().complete({ kind: entry.kind, id: entry.id }, id, outcome);
        // A failed attempt has a receipt `nextAt` now: read it again in one more pass, which schedules the retry.
        if (outcome.kind !== 'accepted') again = true;
      }
    }
    return next;
  }

  function trigger(): void {
    if (stopped) return;
    if (running) { again = true; return; }
    wake?.(); wake = null;
    running = (async () => {
      let next: number | null = null;
      try {
        for (let passes = 0; passes < 3 && alive(); passes++) {
          again = false; next = await pass();
          if (!again) break;
        }
      } catch (error) { if (alive()) report(error); }
      finally {
        running = null;
        if (alive() && next !== null) {
          const delay = Math.max(1, next - clock.nowSeconds()) * 1000;
          wake = timers.schedule(Math.min(delay, 600_000), () => { wake = null; trigger(); });
        }
        // A trigger during the last bounded pass is not lost: it runs once more, after this run (review R5-09, the lost wake-up class of b9e8b08).
        if (alive() && again) { again = false; void Promise.resolve().then(trigger); }
      }
    })();
  }
  return {
    trigger,
    stop() { if (stopped) return; stopped = true; stopping.abort(); wake?.(); wake = null; },
    settled: () => running ?? Promise.resolve(),
  };
}
