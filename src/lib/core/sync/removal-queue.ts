import { currentSizes, judgePublication, readRelaySizes, RELAY_SIZES_META, utf8Length, withoutClosedMarker, writeRelaySizes } from './relay-size';
import { finalizeEvent } from 'nostr-tools/pure';
import { HEX64 } from '../bytes';
import { verifySignedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import type { DeletedRow, OutboxRow, Store } from '../store/store';
import { reduceEndpoint, type AttemptOutcome, type EndpointCodec, type EndpointReceipt, type OutboxConfiguration } from './outbox';

// Removing erased items from relays and media servers (spec 05 §7): public relays honour a NIP-09 deletion only from the event's author, and Blossom servers a
// delete only from an uploader, so each device asks for the events it authored and the blobs it uploaded. The requests are made when this device erases (the
// tombstone or purge has settled, spec 05 §7 conditions 1–3), in the same commit as the erasure, and kept in `meta` until every target has answered. Best effort:
// a relay or server may ignore them or keep a copy, and nothing here claims removal.

/** `meta` names of the pending requests: `removal:nip09:<kind-5 event id>` and `removal:blob:<sha256>`. Never exported or synced. */
export const REMOVAL_PREFIX = 'removal:';
const EVENT_PREFIX = 'removal:nip09:';
const BLOB_PREFIX = 'removal:blob:';
/** A request no target has answered is given up after this long (best effort, spec 05 §7). */
export const REMOVAL_KEEP_SECONDS = 30 * 86_400;
/** One kind-5 event names at most this many erased events, so a large purge stays under relay size limits. */
export const NIP09_MAX_IDS = 100;
/** At most this many requests are read in one pass. */
const READ_LIMIT = 512;
/** A Blossom delete authorization lasts this long (seconds). */
const DELETE_AUTH_SECONDS = 300;

export type RemovalKey = { kind: 'event' | 'blob'; id: string };
export type RemovalEntry =
  /** A signed NIP-09 deletion (kind 5) naming events this device authored. */
  | { kind: 'event'; id: string; wire: string; at: number; relays: Record<string, EndpointReceipt> }
  /** A blob this device uploaded to `servers`. */
  | { kind: 'blob'; id: string; servers: string[]; at: number; relays: Record<string, EndpointReceipt> };

const nameOf = (key: RemovalKey): string => (key.kind === 'event' ? EVENT_PREFIX : BLOB_PREFIX) + key.id;
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function receipts(value: unknown): Record<string, EndpointReceipt> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: Record<string, EndpointReceipt> = {};
  for (const [endpoint, raw] of Object.entries(value as Record<string, unknown>)) {
    const r = raw as Partial<EndpointReceipt> | null;
    if (!r || !['pending', 'ok', 'refused'].includes(r.state as string) || !Number.isSafeInteger(r.attempts) || !(r.nextAt === null || Number.isFinite(r.nextAt))) return null;
    out[endpoint] = { state: r.state!, attempts: r.attempts!, nextAt: r.nextAt!, ...(typeof r.note === 'string' ? { note: r.note } : {}) };
  }
  return out;
}

/** Reads one stored request; null when it does not parse, or is a deletion not signed by `devicePubkey`, this device's key (it is then dropped). */
export function parseRemoval(name: string, value: string | null, devicePubkey: string): RemovalEntry | null {
  if (value === null) return null;
  try {
    const raw = JSON.parse(value) as Record<string, unknown>;
    if (raw === null || typeof raw !== 'object' || raw['v'] !== 1 || !Number.isSafeInteger(raw['at'])) return null;
    const relays = receipts(raw['relays']);
    if (!relays) return null;
    if (name.startsWith(EVENT_PREFIX)) {
      const id = name.slice(EVENT_PREFIX.length), wire = raw['wire'];
      const event = typeof wire === 'string' ? verifySignedEvent(parseWire(wire)) : null;
      if (!event || event.id !== id || event.kind !== 5 || event.pubkey !== devicePubkey || !HEX64.test(id)) return null;
      return { kind: 'event', id, wire: wire as string, at: raw['at'] as number, relays };
    }
    if (name.startsWith(BLOB_PREFIX)) {
      const id = name.slice(BLOB_PREFIX.length), servers = raw['servers'];
      if (!HEX64.test(id) || !Array.isArray(servers) || servers.length > 16 || !servers.every((s) => typeof s === 'string' && s.length <= 4096)) return null;
      return { kind: 'blob', id, servers: servers as string[], at: raw['at'] as number, relays };
    }
    return null;
  } catch { return null; }
}

const encode = (entry: RemovalEntry): string => JSON.stringify(entry.kind === 'event'
  ? { v: 1, wire: entry.wire, at: entry.at, relays: entry.relays }
  : { v: 1, servers: entry.servers, at: entry.at, relays: entry.relays });

/**
 * The requests an erasure makes (spec 05 §7), as `meta` entries to commit with it. `erased` are the barrier rows the erasure puts; `outbox` the queue as it stood
 * before the erasure removed the rows (their receipts are the evidence of which media servers this device uploaded a blob to). Signs one kind-5 event per
 * `NIP09_MAX_IDS` events this device authored, with its device key; a blob is listed only when one of its uploads was accepted.
 */
export function removalRequests(args: { erased: readonly DeletedRow[]; outbox: readonly OutboxRow[]; device: DeviceKey; now: number }): Record<string, string> {
  const { erased, outbox, device, now } = args;
  const meta: Record<string, string> = {};
  const own = [...new Set(erased.filter((row) => row.type === 'event' && row.author === device.pubkey && HEX64.test(row.id)).map((row) => row.id))].sort(compare);
  for (let i = 0; i < own.length; i += NIP09_MAX_IDS) {
    const ids = own.slice(i, i + NIP09_MAX_IDS);
    const event = finalizeEvent({ kind: 5, created_at: now, content: '', tags: [...ids.map((id) => ['e', id]), ['k', '4460']] }, device.secretKey);
    const entry: RemovalEntry = { kind: 'event', id: event.id, wire: wireJson(event), at: now, relays: {} };
    meta[nameOf(entry)] = encode(entry);
  }
  const queued = new Map(outbox.filter((row) => row.type === 'blob').map((row) => [row.ref, row]));
  for (const row of erased) {
    if (row.type !== 'blob' || !HEX64.test(row.id)) continue;
    const servers = Object.entries(queued.get(row.id)?.relays ?? {}).filter(([, receipt]) => receipt?.state === 'ok').map(([server]) => server).sort(compare);
    if (servers.length === 0) continue;
    const entry: RemovalEntry = { kind: 'blob', id: row.id, servers: servers.slice(0, 16), at: now, relays: {} };
    meta[nameOf(entry)] = encode(entry);
  }
  return meta;
}

/**
 * Where a request goes under `configuration`: a NIP-09 deletion to every family relay and to the relays a storage change left while they are in repair (spec 05 §1:
 * they still hold the events), a blob delete to each family media server it was uploaded to.
 */
export function removalTargets(entry: RemovalEntry, configuration: OutboxConfiguration): string[] {
  if (configuration.mode !== 2) return [];
  if (entry.kind === 'event') {
    if (configuration.invalid.some((issue) => issue.role === 'relay')) return [];
    const ids = configuration.relays.map((target) => target.id);
    for (const target of configuration.previous ?? []) if (!ids.includes(target.id)) ids.push(target.id);
    return ids;
  }
  if (configuration.invalid.some((issue) => issue.role === 'media')) return [];
  return configuration.media.filter((target) => entry.servers.includes(target.id) || target.aliases.some((alias) => entry.servers.includes(alias))).map((target) => target.id);
}

/**
 * Every target has answered (accepted, or refused for good). A request with no valid target (an invalid configuration, or none of a blob's servers configured any
 * more) is never finished: it waits, and only the 30-day expiry drops it.
 */
function finished(entry: RemovalEntry, configuration: OutboxConfiguration): boolean {
  const targets = removalTargets(entry, configuration);
  return targets.length > 0 && targets.every((target) => entry.relays[target]?.state === 'ok' || entry.relays[target]?.state === 'refused');
}

export type BlobDeleteAuthorization = { kind: 'signed'; eventWire: string; expiresAt: number } | { kind: 'unavailable'; reason: 'closed' | 'not-writer' | 'not-queued' | 'unsupported-server' | 'signing-failed' };

export interface RemovalQueue {
  /** The pending requests (and the configuration they are judged under). Under the writer lock it drops those that are answered, expired or unreadable. */
  read(): Promise<{ configuration: OutboxConfiguration; entries: RemovalEntry[] }>;
  /** Merges one target's answer; a request every target has answered is dropped. */
  complete(key: RemovalKey, endpoint: string, outcome: AttemptOutcome): Promise<'applied' | 'ignored' | 'closed'>;
  /** A Blossom delete authorization (kind 24242, `t` delete) for a queued blob, signed with this device key, the uploader's (spec 05 §7). */
  authorizeBlobDelete(sha256: string, endpoint: string): Promise<BlobDeleteAuthorization>;
}

export interface RemovalQueueDeps {
  store: Store;
  device: DeviceKey;
  open(): boolean;
  writable(): boolean;
  nowSec(): number;
  locked<T>(fn: () => Promise<T>): Promise<T>;
  configuration(): OutboxConfiguration;
  codec?: EndpointCodec;
}

export function createRemovalQueue(deps: RemovalQueueDeps): RemovalQueue {
  const live = (): boolean => deps.open() && deps.writable();
  async function entries(): Promise<{ held: RemovalEntry[]; drop: string[] }> {
    const { names } = await deps.store.metaNames(REMOVAL_PREFIX, READ_LIMIT);
    const held: RemovalEntry[] = [], drop: string[] = [];
    for (const name of names) {
      const entry = parseRemoval(name, await deps.store.meta(name), deps.device.pubkey);
      if (entry) held.push(entry); else drop.push(name);
    }
    return { held, drop };
  }
  return {
    async read() {
      return deps.locked(async () => {
        const configuration = deps.configuration();
        if (!live()) return { configuration, entries: [] };
        const { held, drop } = await entries(), now = deps.nowSec(), kept: RemovalEntry[] = [];
        for (const entry of held) {
          if (entry.at + REMOVAL_KEEP_SECONDS <= now || finished(entry, configuration)) drop.push(nameOf(entry)); else kept.push(entry);
        }
        if (drop.length > 0 && live()) await deps.store.commit({ meta: Object.fromEntries(drop.map((name) => [name, null])) });
        return { configuration, entries: kept };
      });
    },
    async complete(key, endpoint, outcome) {
      if (outcome.kind === 'unavailable') return 'ignored';
      return deps.locked(async () => {
        if (!live()) return 'closed';
        const name = nameOf(key), entry = parseRemoval(name, await deps.store.meta(name), deps.device.pubkey), configuration = deps.configuration();
        if (!entry || !removalTargets(entry, configuration).includes(endpoint)) return 'ignored';
        // spec 05 §5: a close after a deletion is a connection failure (never a size refusal); an accepted deletion shows the relay takes events that large.
        let learned: string | null = null;
        if (entry.kind === 'event') {
          const keep = [...configuration.relays, ...configuration.previous ?? []].map((target) => target.id), now = Math.floor(deps.nowSec());
          const { sizes, stale } = currentSizes(readRelaySizes(await deps.store.meta(RELAY_SIZES_META)), keep, now);
          const verdict = judgePublication(outcome, utf8Length(entry.wire), sizes[endpoint], false, now, false);
          outcome = verdict.outcome;
          if (stale || JSON.stringify(verdict.size ?? null) !== JSON.stringify(sizes[endpoint] ?? null)) learned = writeRelaySizes({ ...sizes, ...(verdict.size ? { [endpoint]: verdict.size } : {}) }, keep);
        }
        const next: RemovalEntry = { ...entry, relays: { ...entry.relays, [endpoint]: reduceEndpoint(entry.relays[endpoint], { kind: 'result', outcome: withoutClosedMarker(outcome), nowSec: deps.nowSec() }) } };
        if (!live()) return 'closed';
        await deps.store.commit({ meta: { [name]: finished(next, configuration) ? null : encode(next), ...(learned === null ? {} : { [RELAY_SIZES_META]: learned }) } });
        return 'applied';
      });
    },
    async authorizeBlobDelete(sha256, endpoint) {
      return deps.locked(async () => {
        if (!deps.open()) return { kind: 'unavailable', reason: 'closed' };
        if (!deps.writable()) return { kind: 'unavailable', reason: 'not-writer' };
        const key: RemovalKey = { kind: 'blob', id: sha256 };
        const entry = HEX64.test(sha256) ? parseRemoval(nameOf(key), await deps.store.meta(nameOf(key)), deps.device.pubkey) : null;
        if (!entry || !removalTargets(entry, deps.configuration()).includes(endpoint)) return { kind: 'unavailable', reason: 'not-queued' };
        let host: string | null = null;
        try { host = deps.codec?.mediaAuthHost?.(endpoint) ?? null; } catch { host = null; }
        if (host === null) return { kind: 'unavailable', reason: 'unsupported-server' };
        const now = Math.floor(deps.nowSec());
        try {
          const event = verifySignedEvent(finalizeEvent({ kind: 24242, content: 'Delete encrypted blob', created_at: now - 1,
            tags: [['t', 'delete'], ['x', sha256], ['server', host], ['expiration', String(now + DELETE_AUTH_SECONDS)]] }, deps.device.secretKey));
          if (!event || event.pubkey !== deps.device.pubkey) return { kind: 'unavailable', reason: 'signing-failed' };
          return { kind: 'signed', eventWire: wireJson(event), expiresAt: now + DELETE_AUTH_SECONDS };
        } catch { return { kind: 'unavailable', reason: 'signing-failed' }; }
      });
    },
  };
}
