import { sha256 } from '@noble/hashes/sha2.js';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { HEX64, toHex, utf8 } from '../bytes';
import { trustStored, verifySignedEvent } from '../events/event';
import { type DeviceKey, KIND_FACT, readFactTags } from '../events/fact-event';
import { KIND_REMOVAL_NOTICE, noticeShape } from '../events/notice-shape';
import { parseWire, wireJson } from '../events/wire';
import { mediaRefs } from '../facts/media';
import { markOf } from '../model/present';
import { pendingFactAuthority } from './pending-fact-authority';
import type { FamilyRecord } from '../family/record';
import type { LedgerFact } from '../model/ledger';
import type { Snapshot } from '../pipeline/rebuild';
import { blobMetadataReceipts, outboxKeyOf, type BlobMetadata, type EventRow, type OutboxRow, type Store } from '../store/store';
import { planOutboxV2 } from '../store/outbox-migration';
import { decodeRerootLocksMarker, rerootLocksMarkerName } from './reroot-locks-marker';
import { wrapRootNames, type WrapRootNames } from './wrap-root-names';
import { OpeningScope } from '../opening';
import { MAX_UPLOAD_CIPHERTEXT_BYTES, MIN_UPLOAD_CIPHERTEXT_BYTES } from './upload-limits';
import type { BlobUploadAuthOperation, BlobUploadAuthResult, BlobUploadAuthUnavailable } from './blob-upload-auth-types';
import type { FactRepairRefusal, PrepareFactRepairOptions, PrepareFactRepairResult } from './fact-repair-types';
import type { CapturedFactRepairOptions } from './fact-repair';
import type { PrepareMediaRepairOptions, PrepareMediaRepairResult } from './media-repair-types';
import type { CapturedMediaRepairOptions } from './media-repair';
import type { InspectEpochPublicationOptions, InspectEpochPublicationResult, InspectRecordPublicationOptions, InspectRecordPublicationResult, RetireSupersededOptions, RetireSupersededResult } from './record-publication-types';
import { createEpochPublicationInspection, createRecordPublicationInspection, type RecordPublicationContext } from './record-publication-entry';
import type { PrepareRecordPublicationResult, RecordPublicationOperation, RecordPublicationRelay, RecordPublicationToken } from './record-publication-capability-types';
import { createRecordPublicationCapabilities } from './record-publication-capability';
import { currentSizes, judgePublication, readRelaySizes, RELAY_SIZES_META, silentReceipt, suspectReceipt, tooLargeFor, utf8Length, writeRelaySizes, type RelaySize } from './relay-size';
import {
  isAttemptErrorCode, type AttemptOutcome, type AttemptToken, type DispatchCandidate, type EndpointCodec, type EndpointReceipt,
  type EndpointTarget, type MediaAvailability, type OutboxConfiguration, type OutboxSessionPort, type PlanRow,
  type PreparedAttempt, type SourceEligibility, type StorageTransitionTargets, type TrustedOutboxSnapshot, farewellRecord, outboxQuorum, previousRelay, recordTransitionTargets, reduceEndpoint, transitionTargets,
} from './outbox';

/** A trusted local consent policy. A configured media URL alone is never consent. */
export interface OutboxMediaPolicy {
  revision(): string;
  decide(input: { hash: string; record: FamilyRecord; references: readonly LedgerFact[] }): 'upload' | 'child-media-declined' | 'unknown';
  subscribe?(fn: () => void): () => void;
}

/**
 * The relays storage changes left in the last 30 days (spec 05 §1), as the app keeps them (sealed, with the time of each change). Core only reads them: they add the
 * repair-only `previous` relays to the configuration, never live, catch-up or ordinary publication targets.
 */
export interface OutboxRepairRelays {
  /** Each record version that changed storage in the last 30 days and the relays it left (canonical addresses), oldest first. */
  current(): readonly { record: string; relays: readonly string[] }[];
  subscribe?(fn: () => void): () => void;
}

/** The sync Worker's relay allowlist holds at most 16 relays: the relays a storage change left share it with the configured ones (the newest changes win). */
export const MAX_PREVIOUS_RELAYS = 16;

export interface SeedOutboxHistoryOptions {
  expectedRecord: string;
  /** New rows across both namespaces: default 128, maximum 1024. */
  maxRows?: number;
  signal?: AbortSignal;
}
export type SeedOutboxHistoryResult =
  | {
      kind: 'committed' | 'unchanged';
      scope: 'accepted-facts-and-referenced-blobs';
      recordId: string;
      inserted: { events: number; blobs: number };
      /** More missing rows in this locked inventory, not a remote-publication claim. */
      more: boolean;
      unclassifiedWraps: number;
      missingBlobs: number;
    }
  | { kind: 'refused'; reason: 'not-writer' | 'closed' | 'no-family' | 'not-mode2' | 'stale-record' | 'aborted' | 'invalid-options' | 'invalid-existing-queue' | 'storage-error' };

/** Owner-module maintenance; transport consumers retain the narrower public port. */
export interface SessionOutbox extends OutboxSessionPort {
  /** Private closed current-head record lane; absent from the public Worker port. */
  prepareRecordPublication(options: InspectRecordPublicationOptions): Promise<PrepareRecordPublicationResult>;
  beginRecordPublication(token: RecordPublicationToken, relay: RecordPublicationRelay): RecordPublicationOperation;
  releaseRecordPublication(token: RecordPublicationToken): void;
  /** Private current-head proof only; no scheduler or transport permission. */
  inspectRecordPublication(options: InspectRecordPublicationOptions): Promise<InspectRecordPublicationResult>;
  /** Independently proved current owner-family inventory; shares the record reservation. */
  inspectEpochPublication(options: InspectEpochPublicationOptions): Promise<InspectEpochPublicationResult>;
  prepareEpochPublication(options: InspectEpochPublicationOptions): Promise<PrepareRecordPublicationResult>;
  beginEpochPublication(token: RecordPublicationToken, relay: RecordPublicationRelay): RecordPublicationOperation;
  releaseEpochPublication(token: RecordPublicationToken): void;
  /** A re-root wrap this device stored (identity root lock, device root delivery, root hello), re-proved against its sealed local origin. */
  prepareRerootPublication(options: InspectRecordPublicationOptions): Promise<PrepareRecordPublicationResult>;
  /** Repair (spec 05 §6): the same proof and the same bytes for a root lock to a guardian's identity the relay has accepted before, since it may have pruned it. */
  prepareRootLockRepair(options: InspectRecordPublicationOptions): Promise<PrepareRecordPublicationResult>;
  /** The queued gift wraps that are root locks to a current guardian's identity (their ids), read from their local origins: what repair offers again. */
  identityRootLocks(): Promise<readonly string[]>;
  beginRerootPublication(token: RecordPublicationToken, relay: RecordPublicationRelay): RecordPublicationOperation;
  releaseRerootPublication(token: RecordPublicationToken): void;
  /** A `devices` hello this device stored (spec 06 §5 (d)), re-proved against its sealed local origin; sent on the identity channel. */
  prepareHelloPublication(options: InspectRecordPublicationOptions): Promise<PrepareRecordPublicationResult>;
  beginHelloPublication(token: RecordPublicationToken, relay: RecordPublicationRelay): RecordPublicationOperation;
  releaseHelloPublication(token: RecordPublicationToken): void;
  /** Accepted predecessor proof copies, only for the current unexpired farewell. */
  prepareHistoryPublication(options: InspectRecordPublicationOptions): Promise<PrepareRecordPublicationResult>;
  beginHistoryPublication(token: RecordPublicationToken, relay: RecordPublicationRelay): RecordPublicationOperation;
  releaseHistoryPublication(token: RecordPublicationToken): void;
  seedHistory(options: SeedOutboxHistoryOptions): Promise<SeedOutboxHistoryResult>;
  prepareFactRepair(options: PrepareFactRepairOptions): Promise<PrepareFactRepairResult>;
  prepareMediaRepair(options: PrepareMediaRepairOptions): Promise<PrepareMediaRepairResult>;
  /** Spec 05 §6: this device's notices of removals that `endpoint` took once and doesn't have any more (`held`: those just read there to the end) go back to waiting for it. How many. */
  offerNoticesAgain(endpoint: string, held: ReadonlySet<string>): Promise<number>;
  /** Private session maintenance notification; no snapshot/scheduler side effects. */
  notifyLocalCommit(): void;
  /** `storeRerootLocks` committed a re-root marker: forget the cached misses (spec 05 §5, the hold on facts and wraps naming a new root). */
  rerootMarkerWritten(): void;
  authenticateBlobUpload(token: AttemptToken, signal?: AbortSignal): Promise<BlobUploadAuthResult>;
  beginBlobUploadAuthentication(token: AttemptToken, signal?: AbortSignal): BlobUploadAuthOperation;
}

/** The gift-wrap publication lane's view (spec 05 §5–6, M4 task 5): one current proof and one dispatch per staged wrap and relay. */
export type WrapPublicationPort = Pick<SessionOutbox, 'prepareRecordPublication' | 'beginRecordPublication' | 'releaseRecordPublication'
  | 'prepareEpochPublication' | 'beginEpochPublication' | 'releaseEpochPublication'
  | 'prepareRerootPublication' | 'beginRerootPublication' | 'releaseRerootPublication' | 'prepareRootLockRepair' | 'identityRootLocks'
  | 'prepareHelloPublication' | 'beginHelloPublication' | 'releaseHelloPublication'
  | 'prepareHistoryPublication' | 'beginHistoryPublication' | 'releaseHistoryPublication'> & {
  /** Retires this device's staged wraps proven superseded (an older record's envelopes, a replaced re-root's, imported rows): queue row and sealed origin in one commit. */
  retireSuperseded(options: RetireSupersededOptions): Promise<RetireSupersededResult>;
};

export interface SessionOutboxDeps {
  /** Actual raw/key/source ownership, absent for unsupported standalone ports. */
  recordPublication?: RecordPublicationContext;
  store: Store;
  snapshot(): Snapshot | null;
  open(): boolean;
  writable(): boolean;
  nowSec(): number;
  locked<T>(fn: () => Promise<T>): Promise<T>;
  subscribe(fn: () => void): () => void;
  codec?: EndpointCodec;
  mediaPolicy?: OutboxMediaPolicy;
  repairRelays?: OutboxRepairRelays;
  /** Actual session identity/key only; callers never supply a signing context. */
  uploadAuth?: { person: string; device: DeviceKey };
  onError?(error: unknown): void;
}

interface Loaded {
  public: TrustedOutboxSnapshot;
  rows: Map<string, OutboxRow>;
  events: Map<string, EventRow>;
  metadata: Map<string, BlobMetadata>;
  references: ReadonlyMap<string, readonly LedgerFact[]>;
  /** Spec 05 §5: what each relay has taken and refused by event size (device-local meta), for the configured relays and those in repair, as they stand now. */
  sizes: Record<string, RelaySize>;
  /** The stored sizes also hold a relay that left the configuration or an expired refusal: the next write drops them. */
  sizesStale: boolean;
}
/** Spec 05 §5: the relays whose learned sizes are kept, the configured ones first, then those a storage change left (still in repair). */
const sizeRelays = (configuration: OutboxConfiguration): string[] => [...configuration.relays, ...configuration.previous ?? []].map((target) => target.id);
interface TokenState {
  generation: number;
  endpointGeneration: number;
  candidate: DispatchCandidate;
  configuration: string;
  rowBase: string;
  source: string;
  activeAuth: Set<OpeningScope>;
  /** Prepared by explicit fact repair, which may visit a relay a storage change left (spec 05 §1). */
  repair?: true;
  /** The relay has answered this attempt (it took the event, or refused it or closed on it): set once its receipt waits for the lock. */
  answered?: true;
  uploadAuthorization?: { kind: 'failed' } | {
    kind: 'signed'; issuedAt: number; latestObservedAt: number; expiresAt: number; serverHost: string; eventId: string; eventWire: string;
  };
}
interface LoadHooks { assertCurrent(): void; waitRead<T>(start: () => Promise<T>): Promise<T> }
class UploadAuthError extends Error {
  constructor(readonly reason: BlobUploadAuthUnavailable) { super(reason); }
}
class FactRepairError extends Error {
  constructor(readonly reason: FactRepairRefusal) { super(reason); }
}
function authFail(reason: BlobUploadAuthUnavailable): never { throw new UploadAuthError(reason); }
const unavailable = (reason: BlobUploadAuthUnavailable): BlobUploadAuthResult => ({ kind: 'unavailable', reason });
const validAuthHost = (host: unknown): host is string => typeof host === 'string' && host.length >= 1 && host.length <= 253
  && !/[^a-z0-9.-]/.test(host)
  && host.split('.').every((label) => label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label));

const digest = (value: string): string => toHex(sha256(utf8(value)));
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const emptyConfiguration = (revision: string): OutboxConfiguration => ({ mode: 1, revision, relays: [], media: [], invalid: [] });
const cloneTarget = (target: EndpointTarget): EndpointTarget => ({ ...target, aliases: [...target.aliases] });
const cloneRow = (row: OutboxRow): OutboxRow => ({ ...row, relays: Object.fromEntries(Object.entries(row.relays).sort(([a], [b]) => compare(a, b)).map(([key, value]) => [key, { ...value }])), ...(row.needs === undefined ? {} : { needs: [...row.needs] }) });
const rowBase = (row: OutboxRow): string => JSON.stringify([row.id, row.type, row.ref, row.createdAt, row.needs ?? null]);

/**
 * The relays storage changes left (spec 05 §1), canonical, minus those the record still names; a change is kept only while its record version is in this chain. A
 * relay the codec refuses, a failing provider or one past the cap is left out: losing an old relay's repair never blocks sync.
 */
function previousRelays(snapshot: Snapshot, codec: EndpointCodec, provider: OutboxRepairRelays | undefined, current: ReadonlySet<string>)
  : { previous: EndpointTarget[]; transitions: StorageTransitionTargets[] } {
  const none = { previous: [], transitions: [] };
  if (!provider) return none;
  let notes: readonly { record: string; relays: readonly string[] }[];
  try { notes = JSON.parse(JSON.stringify(provider.current())) as typeof notes; } catch { return none; }
  if (!Array.isArray(notes)) return none;
  const held = new Set(snapshot.records.map((value) => value.eventId));
  const previous = new Map<string, EndpointTarget>(), transitions: StorageTransitionTargets[] = [];
  // Newest first, so the cap keeps the latest changes.
  for (const note of [...notes].reverse()) {
    if (!note || typeof note.record !== 'string' || !HEX64.test(note.record) || !held.has(note.record) || !Array.isArray(note.relays)) continue;
    const raw = note.relays.filter((value: unknown): value is string => typeof value === 'string').slice(0, MAX_PREVIOUS_RELAYS);
    let targets: readonly EndpointTarget[];
    try { targets = codec.normalize({ mode: 2, relays: raw, media: [] }).relays; } catch { continue; }
    const ids: string[] = [];
    for (const target of targets) {
      if (!target.id || target.id !== target.url || current.has(target.id)) continue;
      if (!previous.has(target.id)) { if (previous.size + current.size >= MAX_PREVIOUS_RELAYS) continue; previous.set(target.id, cloneTarget(target)); }
      ids.push(target.id);
    }
    if (ids.length) transitions.push({ record: note.record, relays: [...new Set(ids)].sort(compare) });
  }
  return { previous: [...previous.values()].sort((a, b) => compare(a.id, b.id)), transitions: transitions.sort((a, b) => compare(a.record, b.record)) };
}

/**
 * spec 05 §1, 2 -> 1 (M4 task 11b): the version that switched the family back to mode 1 is published to the relays it left, once, so other devices learn that sync
 * stopped; nothing else is sent. Only the switching device has the note (and so the old relays), only while it is in its 30 days, and only while that version is the
 * accepted head. A later mode-1 version ends it: the devices that missed the switch learn it some other way (05 §1: "data already sent stays where it was sent").
 */
function farewellConfiguration(snapshot: Snapshot, deps: Pick<SessionOutboxDeps, 'codec' | 'repairRelays'>): OutboxConfiguration | null {
  if (!deps.codec || !farewellRecord(snapshot.records)) return null;
  const head = snapshot.ledger.record.eventId;
  const left = previousRelays(snapshot, deps.codec, deps.repairRelays, new Set());
  const transitions = left.transitions.filter((value) => value.record === head);
  const ids = new Set(transitions.flatMap((value) => value.relays));
  const previous = left.previous.filter((target) => ids.has(target.id));
  if (previous.length === 0) return null;
  const values = { mode: 1 as const, relays: [], media: [], invalid: [], previous, transitions, farewell: true as const };
  return { ...values, revision: digest(JSON.stringify([head, 'farewell', values])) };
}

/** Validate the codec's coverage against the signed record; omitted invalid URLs must not become a no-media policy. */
export function sessionOutboxConfiguration(snapshot: Snapshot | null, deps: Pick<SessionOutboxDeps, 'codec' | 'mediaPolicy' | 'repairRelays'>): OutboxConfiguration {
  if (!snapshot) return emptyConfiguration('no-family');
  const record = snapshot.ledger.record;
  const storage = record.storage;
  if (storage.mode === 1) return farewellConfiguration(snapshot, deps) ?? emptyConfiguration(record.eventId);
  let policy: string;
  try { policy = deps.mediaPolicy?.revision() ?? 'no-public-media-consent'; }
  catch { return { ...emptyConfiguration(record.eventId), mode: storage.mode, invalid: [{ role: 'media', raw: '', reason: 'media-policy-error' }, { role: 'relay', raw: '', reason: 'media-policy-error' }] }; }
  if (!deps.codec) return { ...emptyConfiguration(digest(JSON.stringify([record.eventId, policy, 'no-codec']))), mode: storage.mode,
    invalid: [{ role: 'relay', raw: '', reason: 'endpoint-codec-unavailable' }, { role: 'media', raw: '', reason: 'endpoint-codec-unavailable' }] };
  try {
    const normalized = deps.codec.normalize(JSON.parse(JSON.stringify(storage)) as typeof storage);
    const raw = { relay: storage.mode === 2 ? storage.relays : [storage.relay], media: storage.mode === 2 ? storage.media : [storage.media] };
    if (normalized.mode !== storage.mode) throw new Error('endpoint codec mode mismatch');
    for (const role of ['relay', 'media'] as const) {
      const targets = role === 'relay' ? normalized.relays : normalized.media;
      const covered = new Set<string>();
      const ids = new Set<string>();
      for (const target of targets) {
        if (!target.id || target.id !== target.url || ids.has(target.id) || target.aliases.length === 0) throw new Error('invalid endpoint codec target');
        ids.add(target.id);
        for (const alias of target.aliases) {
          if (!raw[role].includes(alias) || covered.has(alias)) throw new Error('invalid endpoint codec alias');
          covered.add(alias);
        }
      }
      for (const issue of normalized.invalid.filter((value) => value.role === role)) {
        if (!raw[role].includes(issue.raw) || covered.has(issue.raw)) throw new Error('invalid endpoint codec diagnostic');
        covered.add(issue.raw);
      }
      if (raw[role].some((value) => !covered.has(value))) throw new Error('endpoint codec omitted a configured address');
    }
    const values = { mode: normalized.mode, relays: normalized.relays.map(cloneTarget).sort((a, b) => compare(a.id, b.id)), media: normalized.media.map(cloneTarget).sort((a, b) => compare(a.id, b.id)), invalid: normalized.invalid.map((value) => ({ ...value })) };
    const left = storage.mode === 2 && !values.invalid.some((value) => value.role === 'relay') ? previousRelays(snapshot, deps.codec, deps.repairRelays, new Set(values.relays.map((target) => target.id))) : null;
    // No relay was left behind: the revision is exactly what it was before old-relay repair existed.
    if (!left || left.previous.length === 0) return { ...values, revision: digest(JSON.stringify([record.eventId, policy, values])) };
    const full = { ...values, previous: left.previous, transitions: left.transitions };
    return { ...full, revision: digest(JSON.stringify([record.eventId, policy, full])) };
  } catch {
    return { ...emptyConfiguration(digest(JSON.stringify([record.eventId, policy, 'invalid-codec']))), mode: storage.mode,
      invalid: [{ role: 'relay', raw: '', reason: 'invalid-endpoint-codec' }, { role: 'media', raw: '', reason: 'invalid-endpoint-codec' }] };
  }
}

/** Alias spellings represent one endpoint. A genuine stored acceptance remains sticky; aliases never add quorum. */
/** Spec 05 §5: whether this row's last attempt on the relay (under any of its addresses) ended in a first, unconfirmed close mark. */
function suspectFor(receipts: Readonly<Record<string, EndpointReceipt>>, target: EndpointTarget): boolean {
  return [...new Set([target.id, ...target.aliases])].some((key) => suspectReceipt(receipts[key]));
}
/** Spec 05 §5: whether this row's last attempt on the relay timed out on a socket that heard nothing, which the pool dropped as dead (`SILENT_TIMEOUT_NOTE`): the
 * next socket is then the reconnect that would otherwise hurry the event the relay never answers (review V-platform). */
function silentFor(receipts: Readonly<Record<string, EndpointReceipt>>, target: EndpointTarget): boolean {
  return [...new Set([target.id, ...target.aliases])].some((key) => silentReceipt(receipts[key]));
}
function receiptFor(receipts: Readonly<Record<string, EndpointReceipt>>, target: EndpointTarget, readMediaRetryReason = false): EndpointReceipt {
  const values = [...new Set([target.id, ...target.aliases])].flatMap((key) => receipts[key] ? [reduceEndpoint(receipts[key], { kind: 'result', outcome: { kind: 'unavailable', reason: 'closed' }, nowSec: 0 })] : []);
  if (values.some((value) => value.state === 'ok')) return { state: 'ok', attempts: 0, nextAt: null };
  const refused = values.find((value) => value.state === 'refused');
  const nextAt = values.every((value) => value.nextAt === null) ? null : Math.max(...values.map((value) => value.nextAt ?? 0));
  const retryNote = readMediaRetryReason && !refused ? values.find((value) => value.nextAt === nextAt)?.note : undefined;
  const note = refused?.note ?? (isAttemptErrorCode(retryNote, true) ? retryNote : undefined);
  return { state: refused ? 'refused' : 'pending', attempts: Math.max(0, ...values.map((value) => value.attempts)),
    nextAt, ...(note === undefined ? {} : { note }) };
}

/**
 * Whether an event may be sent: a fact that counts here, or validly waits. `carriedOut` holds the ids of queued purges by which this device has erased something (the causes in its barrier, 05 §7). Such a purge names
 * nothing that is still held, so the model no longer counts it, but it's what makes the other devices erase: it's sent all the same.
 */
export function eventProof(row: EventRow | undefined, snapshot: Snapshot | null, barred: ReadonlySet<string>, carriedOut: ReadonlySet<string> = new Set()): SourceEligibility {
  if (!row) return { kind: 'blocked', reason: 'missing-source' };
  if (barred.has(row.id)) return { kind: 'blocked', reason: 'barred' };
  // A notice of a removal is only ever a row of this device's own: it is made here, and none that is received is stored (02 §4). It isn't opened for this.
  if (row.kind === KIND_REMOVAL_NOTICE) {
    const event = snapshot ? trustStored(parseWire(row.wire)) : null;
    return event && event.id === row.id && event.pubkey === row.author && wireJson(event) === row.wire && noticeShape(event) ? { kind: 'notice' } : { kind: 'blocked', reason: 'invalid-source' };
  }
  if (row.kind !== KIND_FACT) return { kind: 'blocked', reason: row.kind === 1059 ? 'unknown-wrap-provenance' : 'not-publishable' };
  const status = snapshot?.model.status.get(row.id), done = carriedOut.has(row.id) && status?.kind === 'refused' && status.reason === 'purge-nothing-purgeable';
  if (!snapshot?.ledger.facts.has(row.id) || status?.kind !== 'accepted' && !done) return { kind: 'blocked', reason: 'not-ledger-accepted' };
  const folded = done || snapshot.model.acceptedFactIds.has(row.id);
  if (!folded && !pendingFactAuthority(snapshot, row.id)) return { kind: 'blocked', reason: 'not-item-authorized' };
  try {
    const event = trustStored(parseWire(row.wire));
    const tags = event && readFactTags(event);
    if (!event || !tags || event.id !== row.id || event.kind !== row.kind || event.pubkey !== row.author || tags.tierId !== row.v || tags.counter !== row.c || wireJson(event) !== row.wire) return { kind: 'blocked', reason: 'invalid-source' };
    return { kind: 'fact', proof: folded ? 'folded' : 'valid-pending' };
  } catch { return { kind: 'blocked', reason: 'invalid-source' }; }
}

/**
 * What has to leave before each of these purges (spec 05 §5), by the purge's id: the private changes in which its device kept the words of a share that the purge ends (05 §7, core/model/kept.ts). Told from the
 * facts held, not from the save, so it stands after a restart, in a queue made anew, and for a later purge that names the same share: a change of the same item by the same device, whose mark names what a purge
 * of that device's names, with a private `create` between the two, as a take-back writes them. Not one that the purge names itself, nor an ordinary one: that was written on a private `create`.
 */
export function keptBefore(snapshot: Snapshot, purges: readonly LedgerFact[]): Map<string, LedgerFact[]> {
  interface Item { purges: LedgerFact[]; named: Set<string>; kept: LedgerFact[]; creates: number[] }
  const items = new Map<string, Item>(), key = (f: LedgerFact, item: unknown): string => `${f.vaultOwner}|${f.author}|${String(item)}`;
  const idsOf = (f: LedgerFact): unknown[] => { const ids = f.content.set?.ids; return Array.isArray(ids) ? ids : []; };
  for (const p of purges) { const k = key(p, p.content.set?.item), has = items.get(k); if (has) has.purges.push(p); else items.set(k, { purges: [p], named: new Set(), kept: [], creates: [] }); }
  if (items.size === 0) return new Map();
  for (const f of snapshot.ledger.facts.values()) {
    if (f.content.type === 'purge') { const named = items.get(key(f, f.content.set?.item))?.named; if (named) for (const id of idsOf(f)) named.add(String(id)); continue; }
    if (f.tierName !== 'private') continue;
    const item = items.get(key(f, f.content.item)); if (!item) continue;
    if (f.content.op === 'create') item.creates.push(f.counter);
    else { const on = markOf(f); if (on !== null && snapshot.ledger.facts.get(on)?.tierName !== 'private') item.kept.push(f); }
  }
  return new Map([...items.values()].flatMap((item) => item.purges.map((p) => {
    const ids = new Set(idsOf(p));
    return [p.id, item.kept.filter((f) => item.named.has(markOf(f)!) && !ids.has(f.id) && item.creates.some((c) => f.counter < c && c < p.counter))] as const;
  })));
}

/** The vault roots a fact names as current (spec 04 §6): a `vault.config`'s roots marked `current: true`, or an accepted record version's `root_fp`s. */
export function namedRoots(content: LedgerFact['content'], snapshot: Snapshot): (readonly [string, string])[] {
  const set = content.set;
  if (!set) return [];
  if (content.type === 'vault.config') {
    const roots = set['roots'];
    if (roots === null || typeof roots !== 'object' || Array.isArray(roots)) return [];
    return Object.entries(roots).filter(([fp, info]) => HEX64.test(fp) && info !== null && typeof info === 'object' && (info as Record<string, unknown>)['current'] === true)
      .map(([fp]) => [content.item, fp] as const);
  }
  if (content.type === 'family') {
    const embedded = set['record'], id = embedded !== null && typeof embedded === 'object' ? (embedded as { id?: unknown }).id : undefined;
    const record = typeof id === 'string' ? snapshot.records.find((value) => value.eventId === id) : undefined;
    return record ? record.vaults.map((entry) => [entry.vaultId, entry.rootFp] as const) : [];
  }
  return [];
}

function copyOutcome(value: AttemptOutcome, upload: boolean): AttemptOutcome | null {
  switch (value.kind) {
    case 'accepted': return { kind: 'accepted' };
    case 'refused': return typeof value.note === 'string' ? { kind: 'refused', note: value.note.slice(0, 1024) } : null;
    case 'error': return isAttemptErrorCode(value.code, upload) ? { kind: 'error', code: value.code } : null;
    case 'unavailable': return ['offline', 'cancelled', 'closed', 'signer-unreachable', 'authorization-unavailable'].includes(value.reason) ? { kind: 'unavailable', reason: value.reason } : null;
  }
}

/** Session-owned transport preparation. The caller supplies the existing core writer lock; no network runs here. */
export function createSessionOutbox(deps: SessionOutboxDeps): SessionOutbox {
  let generation = 0, sequence = 0, foreground = -1;
  let preparingRepair = false;
  const endpointGenerations = new Map<string, number>();
  const connections = new Map<string, string>();
  const tokens = new Map<AttemptToken, TokenState>();
  // Spec 05 §5: answers retired from `tokens` whose receipt still waits for the lock. A fresh socket's reset can keep the one that rode it (`keep`).
  const completing = new Map<AttemptToken, TokenState>();
  const listeners = new Set<() => void>();
  const live = (): boolean => deps.open() && deps.writable();
  let wrapReleases = 0;
  const emit = (): void => { for (const fn of [...listeners]) { try { fn(); } catch { /* a listener never breaks persistence */ } } };
  const endpointGeneration = (endpoint: string): number => endpointGenerations.get(endpoint) ?? 0;
  const report = (error: unknown): void => { try { deps.onError?.(error); } catch { /* best effort */ } };
  const retire = (entries: readonly (readonly [AttemptToken, TokenState])[]): void => {
    // Remove ALL affected entries before any abort observer can reenter the owner.
    for (const [token, state] of entries) if (tokens.get(token) === state) tokens.delete(token);
    for (const [, state] of entries) {
      delete state.uploadAuthorization;
      for (const scope of state.activeAuth) { try { scope.cancel(); } catch { /* retire every other scope too */ } }
      state.activeAuth.clear();
    }
  };

  const recordCapabilities = createRecordPublicationCapabilities({ ...deps, context: deps.recordPublication,
    generation: () => generation, endpointGeneration, configuration: () => sessionOutboxConfiguration(deps.snapshot(), deps),
    tokenCount: () => tokens.size,
    // A fact the driver deferred while a wrap held its relay is planned again: the queue revision changes with each release.
    released: () => { wrapReleases++; emit(); },
    endpointBusy: endpoint => [...tokens.values()].some(value => value.candidate.key.type === 'event' && value.candidate.endpoint === endpoint),
    queueBase: rowBase,
    readQueue: recordCapabilitiesQueue,
    due(row, evidence, check, again) {
      const configuration = sessionOutboxConfiguration(deps.snapshot(), deps); check();
      // spec 05 §1: a relay a storage change left is a target only for that change's record version and those before it, which the proof itself checks (`recordTransitionTargets`).
      const target = configuration.relays.find(target => target.id === evidence.endpoint) ?? previousRelay(configuration, evidence.endpoint);
      if (!target || configuration.revision !== evidence.configurationRevision) return 'invalid-configuration';
      const receipt = receiptFor(row.relays, target), now = deps.nowSec(); check();
      if (!Number.isFinite(now)) return 'invalid-clock';
      if (receipt.state === 'ok') {
        // Repair (spec 05 §6) offers one kind of wrap again, a root lock to a guardian's identity; the proof has already refused one to a child's.
        const lock = evidence.purpose === 're-root' && evidence.transportRole === 'identity' && deps.snapshot()?.ledger.record.guardians.some(guardian => guardian.pubkey === evidence.recipient);
        check(); return again && lock ? null : 'already-accepted';
      }
      return receipt.nextAt !== null && receipt.nextAt > now && receipt.nextAt <= now + 600 ? 'retry-not-due' : null;
    },
    async complete(evidence, base, outcome, scope, check) {
      check(); const row = await recordCapabilitiesQueue(evidence.wrapId, scope, check); check();
      if (rowBase(row) !== base || outcome.kind === 'unavailable') return 'ignored';
      const configuration = sessionOutboxConfiguration(deps.snapshot(), deps); check();
      const target = configuration.relays.find(target => target.id === evidence.endpoint) ?? previousRelay(configuration, evidence.endpoint);
      if (!target || configuration.revision !== evidence.configurationRevision) return 'ignored';
      const now = deps.nowSec(); check(); if (!Number.isFinite(now)) throw Error('Invalid record receipt time');
      const store = deps.recordPublication!.rawStore, read = store.deletedRows; check();
      // spec 05 §5: a socket closed after a wrap went out is not confirmed as a size refusal here; it stays a connection failure. A relay's own size refusal
      // and an acceptance are learned for the relay (an accepted wrap shows the relay takes events that large), so later rows skip or use it.
      const readMeta = store.meta; check();
      const stored = readRelaySizes(await scope.wait(() => readMeta.call(store, RELAY_SIZES_META))); check();
      const keep = sizeRelays(configuration), { sizes, stale } = currentSizes(stored, keep, Math.floor(now));
      const verdict = judgePublication(outcome, utf8Length(evidence.wire), sizes[target.id], false, Math.floor(now), false);
      const learned = stale || JSON.stringify(verdict.size ?? null) !== JSON.stringify(sizes[target.id] ?? null)
        ? writeRelaySizes({ ...sizes, ...(verdict.size ? { [target.id]: verdict.size } : {}) }, keep) : null;
      const next = cloneRow(row); next.relays[target.id] = reduceEndpoint(receiptFor(row.relays, target), { kind: 'result', outcome: verdict.outcome, nowSec: now }); check();
      const barriers = await scope.wait(() => read.call(store)); check();
      const guarded = new Set([evidence.recordId, evidence.wrapId, evidence.senderBinding, ...(evidence.recipientBinding === null ? [] : [evidence.recipientBinding]),
        ...('sourceEvents' in evidence ? evidence.sourceEvents : [])]);
      if (!Array.isArray(barriers) || barriers.length > 16384) return 'ignored';
      for (const row of barriers) {
        const type = row.type, id = row.id; check();
        if ((type !== 'event' && type !== 'blob') || typeof id !== 'string' || id.length !== 64 || !HEX64.test(id)) return 'ignored';
        if (type === 'event' && guarded.has(id)) return 'ignored';
      }
      const commit = store.commit; check();
      // A dispatched native transaction is owned through its actual settlement.
      await commit.call(store, { outbox: { put: [next] }, ...(learned === null ? {} : { meta: { [RELAY_SIZES_META]: learned } }) }); emit(); return 'applied';
    },
  });
  // The same fixed read composition is used by completion; no caller supplies a queue.
  async function recordCapabilitiesQueue(wrapId: string, scope: OpeningScope, check: () => void): Promise<OutboxRow> {
    check(); const store = deps.recordPublication!.rawStore, read = store.outbox; check();
    const rows = await scope.wait(() => read.call(store)); check();
    if (!Array.isArray(rows) || rows.length > 16384) throw Error('Invalid record queue inventory');
    const selected = rows.filter(row => { const id = row.id; check(); return id === outboxKeyOf({ type: 'event', ref: wrapId }); }); check();
    if (selected.length !== 1) throw Error('Missing record queue');
    const source = selected[0]!;
    if (!source.relays || typeof source.relays !== 'object' || Reflect.ownKeys(source.relays).length > 16384
      || source.needs !== undefined && (!Array.isArray(source.needs) || source.needs.length > 16384)) throw Error('Invalid record queue');
    const row = cloneRow(source); check(); planOutboxV2('2', [row]); check();
    if (row.type !== 'event' || row.ref !== wrapId || row.needs?.length) throw Error('Retargeted record queue');
    return row;
  }

  // Spec 04 §6 step 4, 05 §5 "Gift-wrap publication": a fact this device wrote that names a root this device re-rooted to (the `vault.config` successor note, the
  // record version), and a wrap this device staged that names it (the record version's envelopes, a root hello), is not published until every queued lock and
  // delivery of that root has reached quorum, so a device lost partway never leaves the family pointed at a root that exists nowhere else. Derived from stored rows
  // on every read (a restart keeps the hold); a wrap whose queue row is gone (retired) holds nothing. Markers are immutable once written, so the ones found are
  // cached by vault and root, and so are misses until `storeRerootLocks` writes a marker (`rerootMarkerWritten`). What each staged wrap names comes from its
  // local origin, which never changes while its queue row exists; it is read only while some root is waiting.
  const rerootMarkers = new Map<string, readonly string[] | null>();
  let markerGeneration = 0;
  const wrapNames = new Map<string, WrapRootNames>();
  const ownDevice = deps.recordPublication?.device.pubkey ?? deps.uploadAuth?.device.pubkey ?? null;
  async function holdRootNamingFacts(planRows: PlanRow[], snapshot: Snapshot | null, configuration: OutboxConfiguration, events: ReadonlyMap<string, EventRow>,
    read: <T>(start: () => Promise<T>) => Promise<T>): Promise<void> {
    if (!snapshot || ownDevice === null || configuration.mode !== 2 || configuration.relays.length === 0 || configuration.invalid.some((value) => value.role === 'relay')) return;
    const queued = new Map(planRows.filter((value) => value.row.type === 'event').map((value) => [value.row.ref, value.row]));
    const relayIds = configuration.relays.map((target) => target.id);
    const meta = (name: string): Promise<string | null> => read(() => { const source = deps.store; const method = source.meta; return method.call(source, name); });
    // One answer per vault and root in this read: history names the same roots many times.
    const waiting = new Map<string, boolean>();
    async function awaiting(vaultId: string, rootFp: string): Promise<boolean> {
      const name = rerootLocksMarkerName(vaultId, rootFp);
      const known = waiting.get(name);
      if (known !== undefined) return known;
      let wraps = rerootMarkers.get(name);
      if (wraps === undefined) {
        const generationBefore = markerGeneration, value = await meta(name);
        wraps = value === null ? null : decodeRerootLocksMarker(value);
        // A miss read before a marker write is not cached (the write may have landed after this read began).
        if (wraps !== null || generationBefore === markerGeneration) rerootMarkers.set(name, wraps);
      }
      const held = wraps !== null && wraps.some((id) => { const row = queued.get(id); return row !== undefined && !outboxQuorum(row.relays, relayIds).sent; });
      waiting.set(name, held);
      return held;
    }
    const pending = new Set<string>();
    for (const planned of planRows) {
      if (planned.row.type !== 'event' || planned.source.kind !== 'fact' || events.get(planned.row.ref)?.author !== ownDevice) continue;
      const fact = snapshot.ledger.facts.get(planned.row.ref);
      let held = false;
      for (const [vaultId, rootFp] of fact ? namedRoots(fact.content, snapshot) : []) {
        if (await awaiting(vaultId, rootFp)) { pending.add(`${vaultId}:${rootFp}`); held = true; }
      }
      if (held) planned.source = { kind: 'blocked', reason: 'awaiting-root-delivery' };
    }
    // Wraps: only while a root is waiting. A re-root names its root in a fact this device wrote (the successor note) or signed (the record version) and holds
    // that fact too, so a waiting root always shows here first.
    const context = deps.recordPublication;
    if (!pending.size || !context) return;
    const staged = planRows.filter((value) => value.row.type === 'event' && value.source.kind === 'blocked' && value.source.reason === 'unknown-wrap-provenance'
      && events.get(value.row.ref)?.kind === 1059);
    const unknown = staged.map((value) => value.row.ref).filter((id) => !wrapNames.has(id));
    if (unknown.length) for (const [id, named] of await wrapRootNames(context.device, unknown, meta)) wrapNames.set(id, named);
    for (const planned of staged) {
      const named = wrapNames.get(planned.row.ref) ?? null;
      const roots = named?.kind === 'hello' ? [`${named.vaultId}:${named.rootFp}`]
        : named?.kind === 'record' ? (snapshot.records.find((value) => value.eventId === named.recordId)?.vaults ?? []).map((entry) => `${entry.vaultId}:${entry.rootFp}`) : [];
      if (roots.some((root) => pending.has(root))) planned.source = { kind: 'blocked', reason: 'awaiting-root-delivery' };
    }
    // Rows no longer queued (retired, published and dropped) need no cached origin.
    for (const id of [...wrapNames.keys()]) if (!queued.has(id)) wrapNames.delete(id);
  }

  /** spec 05 §5: a purge waits until what its take-back kept has reached quorum, as an event waits for its photo. What was kept and can't be sent any more, of a deleted item say, holds nothing up. */
  function holdPurges(planRows: PlanRow[], snapshot: Snapshot | null, configuration: OutboxConfiguration, proofs: ReadonlyMap<string, SourceEligibility>): void {
    if (!snapshot || configuration.mode !== 2 || configuration.relays.length === 0) return;
    const relays = configuration.relays.map((target) => target.id), taken = (row: OutboxRow | undefined): boolean => outboxQuorum(row?.relays ?? {}, relays).sent;
    const purges = planRows.flatMap((value) => {
      const fact = value.source.kind === 'fact' && value.row.type === 'event' ? snapshot.ledger.facts.get(value.row.ref) : undefined; return fact?.content.type === 'purge' && !taken(value.row) ? [{ value, fact }] : [];
    });
    if (purges.length === 0) return;
    const queued = new Map(planRows.map((value) => [value.row.id, value.row])), kept = keptBefore(snapshot, purges.map((p) => p.fact));
    const waits = (fact: LedgerFact): boolean => proofs.get(fact.id)?.kind === 'fact' && !taken(queued.get(outboxKeyOf({ type: 'event', ref: fact.id })));
    for (const { value, fact } of purges) if (kept.get(fact.id)?.some(waits)) value.source = { kind: 'blocked', reason: 'awaiting-kept-words' };
  }

  /**
   * spec 05 §1: the record version that changed `storage` is also published to the relays it left, as its `family` fact and its envelopes (a record wrap this device
   * staged names the record it carries); an envelope of a version before that one goes there too. Marks those rows with the previous relays; the receipts already held for them are read like any other.
   */
  async function addTransitionTargets(planRows: PlanRow[], snapshot: Snapshot | null, configuration: OutboxConfiguration, events: ReadonlyMap<string, EventRow>,
    read: <T>(start: () => Promise<T>) => Promise<T>): Promise<void> {
    if (!snapshot || !configuration.transitions?.length) return;
    const recordOf = new Map<string, string>(), copies = new Set<string>();
    for (const planned of planRows) {
      if (planned.row.type !== 'event') continue;
      const fact = snapshot.ledger.facts.get(planned.row.ref);
      const embedded = fact?.content.type === 'family' ? fact.content.set?.['record'] : undefined;
      const id = embedded !== null && typeof embedded === 'object' ? (embedded as { id?: unknown }).id : undefined;
      if (typeof id === 'string') recordOf.set(planned.row.ref, id);
    }
    const context = deps.recordPublication;
    if (context) {
      const meta = (name: string): Promise<string | null> => read(() => { const source = deps.store; const method = source.meta; return method.call(source, name); });
      const wraps = planRows.filter((value) => value.row.type === 'event' && events.get(value.row.ref)?.kind === 1059).map((value) => value.row.ref);
      const unknown = wraps.filter((id) => !wrapNames.has(id));
      if (unknown.length) for (const [id, named] of await wrapRootNames(context.device, unknown, meta)) wrapNames.set(id, named);
      for (const id of wraps) { const named = wrapNames.get(id); if ((named?.kind === 'record' || named?.kind === 'record-history')) recordOf.set(id, named.recordId); if (named?.kind === 'record') copies.add(id); }
    }
    for (const planned of planRows) {
      const record = recordOf.get(planned.row.ref);
      const extra = record === undefined ? [] : copies.has(planned.row.ref) ? recordTransitionTargets(configuration, snapshot.records, record) : transitionTargets(configuration, record);
      if (!extra.length) continue;
      for (const target of extra) planned.row.relays[target.id] = receiptFor(planned.row.relays, target);
      planned.extra = extra;
    }
  }

  async function load(hooks?: LoadHooks): Promise<Loaded> {
    const read = <T>(start: () => Promise<T>): Promise<T> => { hooks?.assertCurrent(); return hooks ? hooks.waitRead(start) : start(); };
    hooks?.assertCurrent();
    const snapshot = deps.snapshot();
    const configuration = sessionOutboxConfiguration(snapshot, deps);
    const all = await read(() => {
      const source = deps.store; hooks?.assertCurrent(); const method = source.readAll; hooks?.assertCurrent(); return method.call(source);
    }); hooks?.assertCurrent();
    const barriers = await read(() => {
      const source = deps.store; hooks?.assertCurrent(); const method = source.deletedRows; hooks?.assertCurrent(); return method.call(source);
    }); hooks?.assertCurrent();
    const eventBarred = new Set(barriers.filter((value) => value.type === 'event').map((value) => value.id));
    const blobBarred = new Set(barriers.filter((value) => value.type === 'blob').map((value) => value.id));
    const events = new Map(all.events.map((row) => [row.id, row]));
    const queuedEvents = new Set(all.outbox.flatMap((row) => row.type === 'event' ? [row.ref] : []));
    const carriedOut = new Set(barriers.flatMap((value) => value.type === 'event' && value.cause && queuedEvents.has(value.cause) ? [value.cause] : []));
    const proofs = new Map<string, SourceEligibility>();
    const references = new Map<string, LedgerFact[]>();
    for (const row of all.events) {
      const proof = eventProof(row, snapshot, eventBarred, carriedOut);
      proofs.set(row.id, proof);
      if (proof.kind !== 'fact') continue;
      const fact = snapshot!.ledger.facts.get(row.id)!;
      for (const hash of mediaRefs(fact.content)) references.set(hash, [...(references.get(hash) ?? []), fact]);
    }
    const needed = new Set<string>();
    for (const row of all.outbox) {
      if (row.type === 'blob') needed.add(row.ref);
      for (const hash of row.needs ?? []) needed.add(hash);
      const fact = snapshot?.ledger.facts.get(row.ref);
      if (row.type === 'event' && fact) for (const hash of mediaRefs(fact.content)) needed.add(hash);
    }
    const metadataRows = await read(() => {
      const source = deps.store; hooks?.assertCurrent(); const method = source.blobMetadata; hooks?.assertCurrent(); return method.call(source, [...needed]);
    }); hooks?.assertCurrent();
    const metadata = new Map(metadataRows.map((value) => [value.sha256, value]));
    const nowSec = Math.floor(deps.nowSec());
    const { sizes, stale: sizesStale } = currentSizes(readRelaySizes(await read(() => {
      const source = deps.store; hooks?.assertCurrent(); const method = source.meta; hooks?.assertCurrent(); return method.call(source, RELAY_SIZES_META);
    })), sizeRelays(configuration), nowSec); hooks?.assertCurrent();
    const held = new Set(all.blobHashes);
    const blobQueues = new Map(all.outbox.filter((row) => row.type === 'blob' && row.id === outboxKeyOf(row)).map((row) => [row.ref, row]));
    function media(hash: string): MediaAvailability {
      if (blobBarred.has(hash)) return { kind: 'blocked', reason: 'barred' };
      const refs = references.get(hash) ?? [];
      if (refs.length === 0) return { kind: 'blocked', reason: 'no-authorized-reference' };
      if (configuration.invalid.some((value) => value.role === 'media')) return { kind: 'blocked', reason: 'invalid-configuration' };
      const local = held.has(hash), meta = metadata.get(hash);
      if (local && !meta) return { kind: 'blocked', reason: 'missing-blob-metadata' };
      // spec 05 §5: with nowhere to upload it there is nothing to wait for, also where the photo is only on another device of the family.
      if (configuration.mode === 2 && snapshot!.ledger.record.storage.mode === 2 && snapshot!.ledger.record.storage.media.length === 0) return { kind: 'device-only', reason: 'no-media-servers', localBytes: local };
      let policy: ReturnType<OutboxMediaPolicy['decide']> = 'unknown';
      try { policy = deps.mediaPolicy?.decide({ hash, record: snapshot!.ledger.record, references: refs }) ?? 'unknown'; } catch { return { kind: 'blocked', reason: 'media-policy-error' }; }
      if (policy === 'child-media-declined') return { kind: 'device-only', reason: 'child-media-declined', localBytes: local };
      if (policy !== 'upload') return { kind: 'blocked', reason: 'consent-unknown' };
      const accepted = configuration.media.filter((target) => [...new Set([target.id, ...target.aliases])].some((alias) => meta?.servers[alias] === 'ok')
        || receiptFor(blobQueues.get(hash)?.relays ?? {}, target).state === 'ok').map((target) => target.id);
      return { kind: 'uploadable', localBytes: local, accepted };
    }
    const rows = new Map(all.outbox.map((row) => [row.id, cloneRow(row)]));
    const planRows: PlanRow[] = [...rows.values()].sort((a, b) => compare(a.id, b.id)).map((original) => {
      const targets = original.type === 'event' ? configuration.relays : configuration.media;
      const row = cloneRow(original);
      // Write-side normalization keeps its original receipt semantics.
      for (const target of targets) row.relays[target.id] = receiptFor(original.relays, target, row.type === 'blob');
      const dependencies = new Map<string, MediaAvailability>();
      if (row.type === 'event') {
        const fact = snapshot?.ledger.facts.get(row.ref);
        for (const hash of new Set([...(row.needs ?? []), ...(fact ? mediaRefs(fact.content) : [])])) dependencies.set(hash, media(hash));
      }
      const source = row.type === 'event' ? proofs.get(row.ref) ?? { kind: 'blocked' as const, reason: 'missing-source' }
        : references.has(row.ref) ? { kind: 'fact' as const, proof: 'folded' as const } : { kind: 'blocked' as const, reason: 'no-authorized-reference' };
      // spec 05 §5: the relays this event is too large for: the relay refused an event at least this large for size within the last 30 days (this row's own
      // size refusal set that). The learned sizes are the one source: an expired refusal, a larger acceptance or the relay leaving the configuration clears it.
      let tooLarge: string[] = [];
      if (row.type === 'event') {
        const wire = events.get(row.ref)?.wire;
        let bytes: number | null = null;
        // The relays a storage change left (§1) are sent some rows too, and refuse for size like any other.
        tooLarge = sizeRelays(configuration).filter((id) => {
          if (wire === undefined || sizes[id]?.refusedAt === undefined) return false;
          bytes ??= utf8Length(wire);
          return tooLargeFor(sizes[id], bytes, nowSec);
        });
      }
      return { row, source, dependencies, ...(row.type === 'blob' ? { media: media(row.ref) } : {}), ...(tooLarge.length ? { tooLarge } : {}) };
    });
    await addTransitionTargets(planRows, snapshot, configuration, events, read);
    await holdRootNamingFacts(planRows, snapshot, configuration, events, read);
    holdPurges(planRows, snapshot, configuration, proofs);
    const revision = digest(JSON.stringify([configuration.revision, wrapReleases, planRows.map((value) => [value.row, value.source, [...value.dependencies], value.media, value.extra?.map((target) => target.id) ?? null, value.tooLarge ?? null])]));
    return { public: { revision, configuration, rows: planRows }, rows, events, metadata, references, sizes, sizesStale };
  }

  /** `repair`: explicit fact repair, which also visits the relays a storage change left (spec 05 §1); the publish lane sends only the rows marked for them. */
  function eligible(loaded: Loaded, candidate: DispatchCandidate, repair = false): { row: OutboxRow; plan: PlanRow; target: EndpointTarget } | string {
    const key = outboxKeyOf(candidate.key);
    const row = loaded.rows.get(key), plan = loaded.public.rows.find((value) => value.row.id === key);
    const config = loaded.public.configuration;
    if (!row || !plan || row.type !== candidate.key.type || row.ref !== candidate.key.ref) return 'missing-queue-row';
    if (row.id !== outboxKeyOf(row) || !/^[0-9a-f]{64}$/.test(row.ref)) return 'invalid-queue-key';
    // spec 05 §1 (2 -> 1): in a farewell only the rows marked for the relays the switch left go, and only there.
    if (config.mode !== 2 && !(config.farewell && row.type === 'event' && plan.extra?.some((value) => value.id === candidate.endpoint))) return 'unsupported-storage-mode';
    const role = row.type === 'event' ? 'relay' : 'media';
    if (config.invalid.some((value) => value.role === role)) return 'invalid-configuration';
    const target = (row.type === 'event' ? config.relays : config.media).find((value) => value.id === candidate.endpoint)
      ?? (row.type === 'event' ? plan.extra?.find((value) => value.id === candidate.endpoint) ?? (repair ? previousRelay(config, candidate.endpoint) : null) : null);
    if (!target) return 'unconfigured-endpoint';
    if (plan.tooLarge?.includes(target.id)) return 'too-large';
    if (plan.source.kind !== 'fact' && plan.source.kind !== 'notice') return plan.source.kind === 'blocked' ? plan.source.reason : 'not-publishable';
    if (row.type === 'blob') {
      if (plan.media?.kind !== 'uploadable') return plan.media?.kind === 'blocked' ? plan.media.reason : plan.media && !plan.media.localBytes ? 'missing-bytes' : 'device-only-media';
      if (!plan.media.localBytes) return 'missing-bytes';
    } else for (const availability of plan.dependencies.values()) {
      if (availability.kind === 'device-only') continue;
      if (availability.kind !== 'uploadable') return 'media-not-ready';
      const receipts = Object.fromEntries(availability.accepted.map((id) => [id, { state: 'ok' as const, attempts: 0, nextAt: null }]));
      if (!outboxQuorum(receipts, config.media.map((value) => value.id)).sent) return 'media-not-ready';
    }
    return { row, plan, target };
  }

  // The existing result-only entry retains its logical cancellation, admission
  // and caller-signal behavior. Only this private hook observes its real scope.
  async function authenticateBlobUpload(token: AttemptToken, signal?: AbortSignal,
    observe?: (scope: OpeningScope, assertFinal: () => void) => void): Promise<BlobUploadAuthResult> {
      if (!deps.open()) return unavailable('closed');
      if (!deps.writable()) return unavailable('not-writer');
      const state = tokens.get(token);
      if (!state) return unavailable('invalid-token');
      if (state.candidate.key.type !== 'blob') return unavailable('not-blob-attempt');
      if (state.activeAuth.size >= 4) return unavailable('auth-unavailable');
      // Admission is synchronous and invokes no caller callback before the actual scope is registered.
      const scope = new OpeningScope(); state.activeAuth.add(scope);
      let detachSignal: (() => void) | undefined;
      let pinned: Snapshot | null = null;
      let finalReferences: readonly LedgerFact[] | null = null;
      const assertCurrent = (checkCancellation = true): { snapshot: Snapshot; context: NonNullable<SessionOutboxDeps['uploadAuth']> } => {
        if (!deps.open()) authFail('closed');
        if (!deps.writable()) authFail('not-writer');
        if (tokens.get(token) !== state || state.generation !== generation || state.endpointGeneration !== endpointGeneration(state.candidate.endpoint)) authFail('stale-attempt');
        if (checkCancellation && scope.signal.aborted) authFail('cancelled');
        const snapshot = deps.snapshot(), context = deps.uploadAuth;
        if (!context) authFail('auth-unavailable');
        if (!snapshot || pinned !== null && snapshot !== pinned) authFail('stale-attempt');
        const binding = snapshot.ledger.devices.get(context.device.pubkey);
        if (![...snapshot.ledger.record.guardians, ...snapshot.ledger.record.children].some((person) => person.pubkey === context.person)
          || !binding || binding.person !== context.person || binding.cut !== null || binding.cuts.length !== 0 || snapshot.ledger.conflicts.has(context.device.pubkey)) authFail('unbound-device');
        const configuration = sessionOutboxConfiguration(snapshot, deps);
        if (state.configuration !== configuration.revision || configuration.mode !== 2) authFail('stale-attempt');
        // Codec/policy callbacks can revoke synchronously as well as across awaited reads.
        if (tokens.get(token) !== state || state.generation !== generation || state.endpointGeneration !== endpointGeneration(state.candidate.endpoint)
          || deps.snapshot() !== snapshot) authFail('stale-attempt');
        if (!deps.open()) authFail('closed');
        if (!deps.writable()) authFail('not-writer');
        if (checkCancellation && scope.signal.aborted) authFail('cancelled');
        return { snapshot, context };
      };
      try {
        observe?.(scope, () => {
          const current = assertCurrent(false);
          if (finalReferences === null || !deps.mediaPolicy) authFail('not-uploadable');
          const decision = deps.mediaPolicy.decide({ hash: state.source, record: current.snapshot.ledger.record, references: finalReferences });
          assertCurrent(false); // Policy is a callback and may revoke synchronously.
          if (decision !== 'upload') authFail('not-uploadable');
          // Native listener cleanup and physical retirement can outlive the
          // earlier signing check. A produced credential must still be live.
          const now = deps.nowSec(); assertCurrent(false);
          if (!Number.isFinite(now) || now <= 0) authFail('invalid-clock');
          const observed = Math.floor(now);
          if (!Number.isSafeInteger(observed) || observed < 1 || !Number.isSafeInteger(observed + 900)) authFail('invalid-clock');
          const cached = state.uploadAuthorization;
          if (cached?.kind !== 'signed') authFail('stale-attempt');
          if (observed < cached.latestObservedAt) authFail('clock-rollback');
          cached.latestObservedAt = observed;
          if (observed >= cached.expiresAt) authFail('authorization-expired');
        });
        if (signal !== undefined) {
          try {
            const add = signal.addEventListener, remove = signal.removeEventListener;
            if (typeof signal.aborted !== 'boolean' || typeof add !== 'function' || typeof remove !== 'function') authFail('invalid-signal');
            const abort = (): void => { scope.cancel(); };
            detachSignal = () => remove.call(signal, 'abort', abort);
            add.call(signal, 'abort', abort, { once: true });
            if (signal.aborted) scope.cancel();
          } catch { authFail('invalid-signal'); }
        }
        assertCurrent();
        return await scope.wait(() => deps.locked(async (): Promise<BlobUploadAuthResult> => {
          const start = assertCurrent(); pinned = start.snapshot;
          try { if (getPublicKey(start.context.device.secretKey) !== start.context.device.pubkey) authFail('auth-unavailable'); }
          catch { authFail('auth-unavailable'); }
          assertCurrent();
          const loaded = await load({ assertCurrent, waitRead: (read) => scope.wait(read) }); assertCurrent();
          finalReferences = loaded.references.get(state.source) ?? [];
          const row = loaded.rows.get(outboxKeyOf(state.candidate.key));
          if (!row || rowBase(row) !== state.rowBase || state.source !== row.ref || row.type !== 'blob') authFail('stale-attempt');
          const valid = eligible(loaded, state.candidate);
          if (typeof valid === 'string') authFail('not-uploadable');
          let serverHost: unknown;
          try { serverHost = deps.codec?.mediaAuthHost?.(valid.target.id); }
          catch { authFail('unsupported-server'); }
          if (!validAuthHost(serverHost)) authFail('unsupported-server');
          assertCurrent();
          const now = deps.nowSec();
          if (typeof now !== 'number' || !Number.isFinite(now) || now <= 0) authFail('invalid-clock');
          const observed = Math.floor(now);
          if (!Number.isSafeInteger(observed) || observed < 1 || !Number.isSafeInteger(observed + 900)) authFail('invalid-clock');
          assertCurrent();
          const cached = state.uploadAuthorization;
          if (cached?.kind === 'failed') authFail('signing-failed');
          if (cached) {
            if (cached.serverHost !== serverHost) authFail('stale-attempt');
            if (observed < cached.latestObservedAt) authFail('clock-rollback');
            cached.latestObservedAt = observed;
            if (observed >= cached.expiresAt) authFail('authorization-expired');
            assertCurrent();
            return { kind: 'signed', eventId: cached.eventId, eventWire: cached.eventWire, expiresAt: cached.expiresAt };
          }
          assertCurrent();
          state.uploadAuthorization = { kind: 'failed' }; // at most one signing attempt per actual prepared token
          let event;
          try {
            event = verifySignedEvent(finalizeEvent({ kind: 24242, content: 'Upload encrypted blob', created_at: observed - 1,
              tags: [['t', 'upload'], ['x', state.source], ['server', serverHost], ['expiration', String(observed + 900)]] }, start.context.device.secretKey));
            if (!event || event.pubkey !== start.context.device.pubkey) authFail('signing-failed');
          } catch { authFail('signing-failed'); }
          const eventWire = wireJson(event), expiresAt = observed + 900;
          // A produced credential is fixed even if this caller aborts during the final guard.
          // Retirement is synchronous and must never be undone by a re-entrant signer.
          if (tokens.get(token) === state && state.generation === generation && state.endpointGeneration === endpointGeneration(state.candidate.endpoint)) {
            state.uploadAuthorization = { kind: 'signed', issuedAt: observed, latestObservedAt: observed, expiresAt, serverHost, eventId: event.id, eventWire };
          }
          assertCurrent();
          return { kind: 'signed', eventId: event.id, eventWire, expiresAt };
        }));
      } catch (error) {
        try { assertCurrent(); }
        catch (blocked) { if (blocked instanceof UploadAuthError) return unavailable(blocked.reason); }
        if (error instanceof UploadAuthError) return unavailable(error.reason);
        report(error); return unavailable('storage-error');
      } finally {
        state.activeAuth.delete(scope);
        try { detachSignal?.(); } catch { /* a malformed signal cannot change a known result */ }
        try { scope.cancel(); } catch { /* cleanup never retires the actual completion token */ }
      }
  }

  const ownedAuthentication = new Set<object>();
  const nativeAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
  const nativeAdd = AbortSignal.prototype.addEventListener, nativeRemove = AbortSignal.prototype.removeEventListener;
  const noAuthentication = (reason: BlobUploadAuthUnavailable): BlobUploadAuthOperation => Object.freeze({
    result: Promise.resolve(unavailable(reason)), settled: Promise.resolve(),
  });

  function beginBlobUploadAuthentication(token: AttemptToken, signal?: AbortSignal): BlobUploadAuthOperation {
    // Separate physical capacity never borrows a logically freed legacy slot.
    // Reserve before signal getters or methods and before native construction.
    if (ownedAuthentication.size >= 4) return noAuthentication('auth-unavailable');
    const reservation = {}; ownedAuthentication.add(reservation);
    let fixedSignal: AbortSignal | undefined;
    if (signal !== undefined) {
      try {
        nativeAborted.call(signal); // Genuine native signal, without caller getters.
        const actualSignal = signal;
        fixedSignal = Object.freeze({
          get aborted() { return nativeAborted.call(actualSignal); },
          addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
            if (listener !== null) nativeAdd.call(actualSignal, type, listener, options);
          },
          removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) {
            if (listener !== null) nativeRemove.call(actualSignal, type, listener, options);
          },
        }) as unknown as AbortSignal;
      } catch {
        ownedAuthentication.delete(reservation); return noAuthentication('invalid-signal');
      }
    }
    let retirement: Promise<void> = Promise.resolve(), assertFinal = () => {};
    const actual = authenticateBlobUpload(token, fixedSignal, (scope, check) => {
      retirement = scope.retired(); assertFinal = check;
    });
    const result = actual.then(async value => {
      if (value.kind !== 'signed') return value;
      // Successful data follows real retirement. Logical refusals/cancellation
      // above remain prompt while settled separately owns outstanding work.
      await retirement;
      assertFinal();
      if (signal !== undefined && nativeAborted.call(signal)) return unavailable('cancelled');
      return value;
    }).catch(error => {
      if (error instanceof UploadAuthError) return unavailable(error.reason);
      report(error); return unavailable('storage-error');
    });
    const settled = Promise.allSettled([actual, result, retirement]).then(outcomes => {
      const failed = outcomes.find(outcome => outcome.status === 'rejected');
      assertFinal = () => {};
      if (failed?.status === 'rejected') throw failed.reason;
      ownedAuthentication.delete(reservation);
    });
    // Result-only observation must not create an unhandled cleanup rejection;
    // callers still receive the original rejecting physical promise.
    void settled.catch(() => {});
    return Object.freeze({ result, settled });
  }

  async function prepareRepair(input: unknown, media: boolean): Promise<PrepareFactRepairResult> {
    if (preparingRepair) return { kind: 'refused', reason: 'busy' };
    preparingRepair = true; // Before caller selectors, provider callbacks or the cold import.
    const calledGeneration = generation;
    let snapshot: Snapshot | null = null, selectedEndpointGeneration: number | null = null;
    function refuse(reason: FactRepairRefusal): never { throw new FactRepairError(reason); }
    const fence = (): void => { if (calledGeneration !== generation) refuse('stale-scope'); };
    const current = (options?: CapturedFactRepairOptions | CapturedMediaRepairOptions): void => {
      fence(); const open = deps.open; fence(); if (!open.call(deps)) refuse('closed'); fence();
      const writable = deps.writable; fence(); if (!writable.call(deps)) refuse('not-writer'); fence();
      const readSnapshot = deps.snapshot; fence(); const now = readSnapshot.call(deps); fence();
      if (!now) refuse('no-family');
      if (snapshot !== null && snapshot !== now) refuse('stale-scope');
      snapshot = now;
      const record = now.ledger.record, identity = deps.uploadAuth;
      if (record.storage.mode !== 2) refuse('not-mode2');
      if (!identity || ![...record.guardians, ...record.children].some(person => person.pubkey === identity.person)) refuse('not-member');
      const binding = now.ledger.devices.get(identity.device.pubkey);
      if (!binding || binding.person !== identity.person || binding.cut !== null || binding.cuts.length !== 0 || now.ledger.conflicts.has(identity.device.pubkey)) refuse('unbound-device');
      if (options) {
        if (record.eventId !== options.expectedRecord) refuse('stale-record');
        const config = sessionOutboxConfiguration(now, deps); fence();
        if (config.invalid.some(value => value.role === (media ? 'media' : 'relay'))) refuse('invalid-configuration');
        if (config.revision !== options.configurationRevision) refuse('stale-configuration');
        if (!(media ? config.media : config.relays).some(value => value.id === options.endpoint) && (media || !previousRelay(config, options.endpoint))) refuse('unconfigured-endpoint');
        selectedEndpointGeneration ??= endpointGeneration(options.endpoint);
        if (selectedEndpointGeneration !== endpointGeneration(options.endpoint)) refuse('stale-scope');
      }
      if (!deps.open()) refuse('closed');
      if (!deps.writable()) refuse('not-writer');
      if (calledGeneration !== generation || deps.snapshot() !== now) refuse('stale-scope');
    };
    try {
      current(); const execute = media ? (await import('./media-repair')).prepareMediaRepair : (await import('./fact-repair')).prepareFactRepair; current();
      return await execute(input, {
        current, locked: work => deps.locked(work),
        async prepare(options: CapturedFactRepairOptions | CapturedMediaRepairOptions, check: () => void): Promise<PrepareFactRepairResult> {
          check(); const loaded = await load({ assertCurrent: check, waitRead: start => start() }); check();
          if (loaded.public.configuration.revision !== options.configurationRevision) refuse('stale-configuration');
          const type = media ? 'blob' : 'event', ref = media ? (options as CapturedMediaRepairOptions).sha256 : (options as CapturedFactRepairOptions).eventId;
          const key = outboxKeyOf({ type, ref });
          const row = loaded.rows.get(key);
          if (!row) return { kind: 'blocked', reason: 'missing-queue-row' };
          const candidate: DispatchCandidate = { key: { type, ref }, endpoint: options.endpoint,
            order: { createdAt: row.createdAt, type, ref, endpoint: options.endpoint } };
          const valid = eligible(loaded, candidate, !media); check();
          if (typeof valid === 'string') return { kind: 'blocked', reason: valid };
          if ([...tokens.values()].some(value => value.candidate.key.type === type && value.candidate.endpoint === options.endpoint)
            || type === 'event' && recordCapabilities.endpoint() === options.endpoint) return { kind: 'blocked', reason: 'attempt-in-flight' };
          if (tokens.size + recordCapabilities.reserved() >= 64) return { kind: 'blocked', reason: 'attempt-limit' };
          // Only explicit repair bypasses historical receipts and retry
          // timing. No durable queue or receipt changes during preparation.
          let payload: PreparedAttempt['payload'];
          if (media) {
            const size = loaded.metadata.get(ref)?.size; check();
            if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < MIN_UPLOAD_CIPHERTEXT_BYTES || size > MAX_UPLOAD_CIPHERTEXT_BYTES) return { kind: 'blocked', reason: 'invalid-blob-size' };
            const source = deps.store; check(); const readBlob = source.blob; check();
            const blob = await readBlob.call(source, ref); check();
            const bytes = blob?.bytes; check(); const length = bytes?.byteLength; check();
            if (!(bytes instanceof Uint8Array) || length !== size) return { kind: 'blocked', reason: 'invalid-blob' };
            const actualHash = toHex(sha256(bytes)); check();
            if (actualHash !== ref) return { kind: 'blocked', reason: 'invalid-blob' };
            const copy = Uint8Array.prototype.slice.call(bytes) as Uint8Array; check();
            payload = { kind: 'blob', sha256: ref, bytes: copy };
          } else {
            const wire = loaded.events.get(ref)!.wire;
            if (wire.length > 1_048_576 || utf8(wire).byteLength > 1_048_576) return { kind: 'blocked', reason: 'wire-too-large' };
            payload = { kind: 'event', eventId: ref, wire };
          }
          const token: AttemptToken = Object.freeze({ id: `outbox-${++sequence}` }); check();
          tokens.set(token, { generation, endpointGeneration: endpointGeneration(options.endpoint), candidate,
            configuration: options.configurationRevision, rowBase: rowBase(row), source: payload.kind === 'event' ? payload.wire : payload.sha256, activeAuth: new Set(),
            ...(media ? {} : { repair: true as const }) });
          const attempt: PreparedAttempt = Object.freeze({ token, key: Object.freeze({ ...candidate.key }),
            endpoint: Object.freeze({ ...valid.target, aliases: Object.freeze([...valid.target.aliases]) }),
            configurationRevision: options.configurationRevision, payload: Object.freeze(payload) });
          return { kind: 'ready', attempt };
        },
        release(attempt) { const state = tokens.get(attempt.token); if (state) retire([[attempt.token, state]]); },
      });
    } catch (error) {
      if (error instanceof FactRepairError) return { kind: 'refused', reason: error.reason };
      report(error); return { kind: 'refused', reason: 'storage-error' };
    } finally { preparingRepair = false; }
  }

  const port: SessionOutbox = {
    prepareRecordPublication: options => recordCapabilities.prepare(options),
    beginRecordPublication: (token, relay) => recordCapabilities.begin(token, relay),
    releaseRecordPublication: recordCapabilities.release,
    inspectRecordPublication: createRecordPublicationInspection({ ...deps, context: deps.recordPublication,
      generation: () => generation, configuration: () => sessionOutboxConfiguration(deps.snapshot(), deps) }),
    prepareEpochPublication: options => recordCapabilities.prepare(options, 'owner-family-epochs'),
    beginEpochPublication: (token, relay) => recordCapabilities.begin(token, relay, 'owner-family-epochs'),
    releaseEpochPublication: recordCapabilities.release,
    prepareRerootPublication: options => recordCapabilities.prepare(options, 're-root'),
    prepareRootLockRepair: options => recordCapabilities.prepare(options, 're-root', true),
    async identityRootLocks() {
      const context = deps.recordPublication;
      if (!live() || !context) return [];
      const loaded = await load(), snapshot = deps.snapshot();
      if (!live() || !snapshot) return [];
      const ids = [...loaded.rows.values()].filter((row) => row.type === 'event' && loaded.events.get(row.ref)?.kind === 1059).map((row) => row.ref);
      const unknown = ids.filter((id) => !wrapNames.has(id));
      if (unknown.length) for (const [id, named] of await wrapRootNames(context.device, unknown, (name) => deps.store.meta(name))) wrapNames.set(id, named);
      const guardians = new Set(snapshot.ledger.record.guardians.map((guardian) => guardian.pubkey));
      return ids.filter((id) => { const named = wrapNames.get(id); return named?.kind === 'identity-lock' && guardians.has(named.recipient); });
    },
    beginRerootPublication: (token, relay) => recordCapabilities.begin(token, relay, 're-root'),
    releaseRerootPublication: recordCapabilities.release,
    prepareHelloPublication: options => recordCapabilities.prepare(options, 'devices-hello'),
    beginHelloPublication: (token, relay) => recordCapabilities.begin(token, relay, 'devices-hello'),
    releaseHelloPublication: recordCapabilities.release,
    prepareHistoryPublication: options => recordCapabilities.prepare(options, 'record-history'),
    beginHistoryPublication: (token, relay) => recordCapabilities.begin(token, relay, 'record-history'),
    releaseHistoryPublication: recordCapabilities.release,
    inspectEpochPublication: createEpochPublicationInspection({ ...deps, context: deps.recordPublication,
      generation: () => generation, configuration: () => sessionOutboxConfiguration(deps.snapshot(), deps) }),
    prepareFactRepair: input => prepareRepair(input, false),
    prepareMediaRepair: input => prepareRepair(input, true),
    offerNoticesAgain: (endpoint, held) => deps.locked(async () => {
      if (!deps.open() || !deps.writable()) return 0;
      const loaded = await load(), target = loaded.public.configuration.relays.find((relay) => relay.id === endpoint), put: OutboxRow[] = [];
      if (!target || !deps.open()) return 0;
      for (const row of loaded.rows.values()) {
        if (row.type !== 'event' || held.has(row.ref) || loaded.events.get(row.ref)?.kind !== KIND_REMOVAL_NOTICE || receiptFor(row.relays, target).state !== 'ok') continue;
        const next = cloneRow(row); for (const key of [target.id, ...target.aliases]) delete next.relays[key];
        put.push(next);
      }
      if (put.length > 0) { await deps.store.commit({ outbox: { put } }); emit(); }
      return put.length;
    }),
    notifyLocalCommit: emit,
    rerootMarkerWritten() { markerGeneration++; for (const [name, wraps] of [...rerootMarkers]) if (wraps === null) rerootMarkers.delete(name); },
    authenticateBlobUpload: (token, signal) => authenticateBlobUpload(token, signal),
    beginBlobUploadAuthentication,
    read: () => deps.locked(async () => deps.open() ? (await load()).public : { revision: 'closed', configuration: emptyConfiguration('closed'), rows: [] }),
    async seedHistory(input) {
      type Refusal = Extract<SeedOutboxHistoryResult, { kind: 'refused' }>;
      const refuse = (reason: Refusal['reason']): Refusal => ({ kind: 'refused', reason });
      // Freeze caller-controlled values before queuing on the writer lock.
      let expectedRecord: string, maxRows: number, signal: AbortSignal | undefined;
      try {
        if (input === null || typeof input !== 'object') return refuse('invalid-options');
        expectedRecord = input.expectedRecord;
        const requestedMaxRows = input.maxRows;
        maxRows = requestedMaxRows === undefined ? 128 : requestedMaxRows;
        signal = input.signal;
        if (typeof expectedRecord !== 'string' || !HEX64.test(expectedRecord) || !Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 1024
          || signal !== undefined && (signal === null || typeof signal !== 'object' || typeof signal.aborted !== 'boolean')) return refuse('invalid-options');
      } catch { return refuse('invalid-options'); }
      const check = (): Refusal | null => {
        try { if (signal?.aborted) return refuse('aborted'); }
        catch { return refuse('invalid-options'); }
        if (!deps.open()) return refuse('closed');
        if (!deps.writable()) return refuse('not-writer');
        const record = deps.snapshot()?.records.at(-1);
        if (!record) return refuse('no-family');
        if (record.eventId !== expectedRecord) return refuse('stale-record');
        if (record.storage.mode !== 2) return refuse('not-mode2');
        return null;
      };
      const before = check();
      if (before) return before;
      try {
        return await deps.locked(async (): Promise<SeedOutboxHistoryResult> => {
          let blocked = check();
          if (blocked) return blocked;
          const snapshot = deps.snapshot()!;
          const all = await deps.store.readAll();
          if ((blocked = check())) return blocked;
          try { planOutboxV2('2', all.outbox); }
          catch { return refuse('invalid-existing-queue'); }
          const barriers = await deps.store.deletedRows();
          if ((blocked = check())) return blocked;
          const eventBarred = new Set(barriers.filter((value) => value.type === 'event').map((value) => value.id));
          const blobBarred = new Set(barriers.filter((value) => value.type === 'blob').map((value) => value.id));
          const held = new Set(all.blobHashes), existing = new Set(all.outbox.map((value) => value.id));
          const referenced = new Set<string>(), candidates: OutboxRow[] = [];
          const now = deps.nowSec();
          if (!Number.isFinite(now)) throw new Error('invalid history queue clock');
          for (const row of all.events) {
            const proof = eventProof(row, snapshot, eventBarred).kind;
            if (proof === 'blocked') continue;
            const needs = proof === 'notice' ? [] : [...new Set(mediaRefs(snapshot.ledger.facts.get(row.id)!.content))].sort();
            for (const hash of needs) referenced.add(hash);
            const id = outboxKeyOf({ type: 'event', ref: row.id });
            if (!existing.has(id)) candidates.push({ id, type: 'event', ref: row.id, relays: {}, createdAt: now, ...(needs.length ? { needs } : {}) });
          }
          const requested = [...referenced].filter((hash) => held.has(hash) && !blobBarred.has(hash)).sort();
          const metadata = requested.length ? await deps.store.blobMetadata(requested) : [];
          if ((blocked = check())) return blocked;
          const byHash = blobMetadataReceipts(metadata, requested);
          if (byHash.size !== requested.length) throw new Error('missing history blob metadata');
          for (const hash of requested) {
            const id = outboxKeyOf({ type: 'blob', ref: hash });
            if (existing.has(id)) continue;
            candidates.push({ id, type: 'blob', ref: hash, relays: byHash.get(hash)!, createdAt: now });
          }
          candidates.sort((a, b) => compare(a.id, b.id));
          const put = candidates.slice(0, maxRows);
          const result = {
            kind: put.length ? 'committed' as const : 'unchanged' as const,
            scope: 'accepted-facts-and-referenced-blobs' as const, recordId: expectedRecord,
            inserted: { events: put.filter((row) => row.type === 'event').length, blobs: put.filter((row) => row.type === 'blob').length },
            more: candidates.length > put.length,
            unclassifiedWraps: all.events.filter((row) => row.kind === 1059).length,
            missingBlobs: [...referenced].filter((hash) => !held.has(hash) && !blobBarred.has(hash)).length,
          };
          if ((blocked = check())) return blocked;
          if (put.length) {
            // A dispatched atomic commit cannot be rolled back by later abort.
            await deps.store.commit({ outbox: { put } });
            emit();
          }
          return result;
        });
      } catch (error) {
        const blocked = check();
        if (blocked) return blocked;
        report(error);
        return refuse('storage-error');
      }
    },
    async prepare(input, revision) {
      const candidate: DispatchCandidate = { key: { ...input.key }, endpoint: input.endpoint, order: { ...input.order } };
      const calledGeneration = generation, calledEndpointGeneration = endpointGeneration(candidate.endpoint);
      return deps.locked(async () => {
        if (!live()) return { kind: 'closed' };
        const loaded = await load();
        if (!live()) return { kind: 'closed' };
        if (calledGeneration !== generation || calledEndpointGeneration !== endpointGeneration(candidate.endpoint) || revision !== loaded.public.configuration.revision || revision !== sessionOutboxConfiguration(deps.snapshot(), deps).revision) return { kind: 'stale' };
        const valid = eligible(loaded, candidate);
        if (typeof valid === 'string') return { kind: 'blocked', reason: valid };
        if ([...tokens.values()].some((value) => value.candidate.key.type === candidate.key.type && value.candidate.endpoint === candidate.endpoint)
          || candidate.key.type === 'event' && recordCapabilities.endpoint() === candidate.endpoint) return { kind: 'blocked', reason: 'attempt-in-flight' };
        if (tokens.size + recordCapabilities.reserved() >= 64) return { kind: 'blocked', reason: 'attempt-limit' };
        const { row, target } = valid;
        const receipt = receiptFor(row.relays, target), now = deps.nowSec();
        if (receipt.state === 'ok') return { kind: 'stale' };
        // A future clock outlier gets one immediate probe instead of sliding a fresh ten-minute wait on every read.
        if (receipt.nextAt !== null && receipt.nextAt > now && receipt.nextAt <= now + 600) return { kind: 'blocked', reason: 'retry-not-due' };
        let payload: PreparedAttempt['payload'];
        if (row.type === 'event') payload = { kind: 'event', eventId: row.ref, wire: loaded.events.get(row.ref)!.wire };
        else {
          // Adapter-derived size comes from the same metadata-only inventory, never plaintext reference.size.
          const size = loaded.metadata.get(row.ref)?.size;
          if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < MIN_UPLOAD_CIPHERTEXT_BYTES || size > MAX_UPLOAD_CIPHERTEXT_BYTES) return { kind: 'blocked', reason: 'invalid-blob-size' };
          const blob = await deps.store.blob(row.ref);
          if (!live()) return { kind: 'closed' };
          if (calledGeneration !== generation || calledEndpointGeneration !== endpointGeneration(candidate.endpoint) || revision !== sessionOutboxConfiguration(deps.snapshot(), deps).revision) return { kind: 'stale' };
          if (!blob || blob.bytes.byteLength !== size || blob.bytes.byteLength < MIN_UPLOAD_CIPHERTEXT_BYTES || blob.bytes.byteLength > MAX_UPLOAD_CIPHERTEXT_BYTES
            || toHex(sha256(blob.bytes)) !== row.ref) return { kind: 'blocked', reason: 'invalid-blob' };
          payload = { kind: 'blob', sha256: row.ref, bytes: blob.bytes.slice() };
        }
        const token: AttemptToken = Object.freeze({ id: `outbox-${++sequence}` });
        tokens.set(token, { generation, endpointGeneration: endpointGeneration(candidate.endpoint), candidate, configuration: revision, rowBase: rowBase(row), source: payload.kind === 'event' ? payload.wire : payload.sha256, activeAuth: new Set() });
        return { kind: 'ready', attempt: { token, key: { ...candidate.key }, endpoint: cloneTarget(target), configurationRevision: revision, payload } };
      });
    },
    async complete(token, value) {
      const state = tokens.get(token);
      if (!state) return { kind: 'ignored' };
      retire([[token, state]]); // single-use even if persistence fails; cancel reads, never this ACK transaction
      const outcome = copyOutcome(value, state.candidate.key.type === 'blob');
      if (!outcome) return { kind: 'ignored' };
      completing.set(token, state);
      if (outcome.kind === 'accepted' || outcome.kind === 'refused') state.answered = true;
      try {
        return await deps.locked(async () => {
          if (!live()) return { kind: 'closed' };
          const loaded = await load();
          if (!live()) return { kind: 'closed' };
          if (state.generation !== generation || state.endpointGeneration !== endpointGeneration(state.candidate.endpoint) || state.configuration !== loaded.public.configuration.revision || state.configuration !== sessionOutboxConfiguration(deps.snapshot(), deps).revision) return { kind: 'ignored' };
          const valid = eligible(loaded, state.candidate, state.repair === true);
          if (typeof valid === 'string' || rowBase(valid.row) !== state.rowBase) return { kind: 'ignored' };
          const { row, target } = valid;
          if (row.type === 'event' && loaded.events.get(row.ref)?.wire !== state.source) return { kind: 'ignored' };
          // spec 05 §5: an event's answer is judged by its size: a size refusal (the relay's words, or a second close mark on this row) is a refusal there,
          // and what the relay took or refused is learned for later rows. A first close mark is a connection failure whose note remembers it.
          let judged = outcome, size: string | null = null, mark: string | undefined;
          const now = deps.nowSec();
          if (row.type === 'event') {
            const learned = loaded.sizes[target.id], verdict = judgePublication(outcome, utf8Length(state.source), learned, suspectFor(row.relays, target), Math.floor(now));
            judged = verdict.outcome; mark = verdict.note;
            if (loaded.sizesStale || JSON.stringify(verdict.size ?? null) !== JSON.stringify(learned ?? null)) {
              size = writeRelaySizes({ ...loaded.sizes, ...(verdict.size ? { [target.id]: verdict.size } : {}) }, sizeRelays(loaded.public.configuration));
            }
          }
          const next = cloneRow(row);
          next.relays[target.id] = reduceEndpoint(receiptFor(row.relays, target), { kind: 'result', outcome: judged, nowSec: now });
          if (mark !== undefined && judged.kind !== 'unavailable') next.relays[target.id] = { ...next.relays[target.id]!, note: mark };
          // Nor is an upload slot that was busy an answer: no server was asked, so there is nothing to back off from.
          if (judged.kind === 'unavailable' || judged.kind === 'error' && judged.code === 'upload-slot-busy') return { kind: 'ignored' };
          if (row.type === 'blob' && outcome.kind === 'accepted') {
            const blob = await deps.store.blob(row.ref);
            if (!live() || state.generation !== generation || state.endpointGeneration !== endpointGeneration(target.id) || state.configuration !== sessionOutboxConfiguration(deps.snapshot(), deps).revision) return { kind: 'ignored' };
            if (!blob || toHex(sha256(blob.bytes)) !== row.ref) return { kind: 'ignored' };
            await deps.store.commit({ outbox: { put: [next] }, blobs: { put: [{ ...blob, servers: { ...blob.servers, [target.id]: 'ok' } }] } });
          } else await deps.store.commit({ outbox: { put: [next] }, ...(size === null ? {} : { meta: { [RELAY_SIZES_META]: size } }) });
          emit();
          return { kind: 'applied' };
        });
      } catch (error) { report(error); return { kind: 'storage-error' }; }
      finally { if (completing.get(token) === state) completing.delete(token); }
    },
    async reset(input) {
      let endpoint: string | null = null;
      if (input.kind === 'foreground') {
        if (!Number.isSafeInteger(input.generation) || input.generation <= foreground) return;
        foreground = input.generation;
        port.invalidate();
      } else if (input.kind === 'connected') {
        if (connections.get(input.endpoint) === input.connectionId) return;
        connections.set(input.endpoint, input.connectionId);
        endpoint = input.endpoint;
        endpointGenerations.set(endpoint, endpointGeneration(endpoint) + 1);
        recordCapabilities.revokeDeviceEndpoint(endpoint);
        // Spec 05 §5: the attempt that rides the fresh socket (`keep`) is not superseded by it; it moves to the new endpoint generation so its answer is recorded,
        // also when that answer has come already and waits for the lock behind this reset (`completing`).
        const kept = input.keep === undefined ? undefined : tokens.get(input.keep) ?? completing.get(input.keep);
        const keep = kept && kept.candidate.endpoint === endpoint && kept.candidate.key.type === 'event' && kept.generation === generation ? input.keep : undefined;
        if (keep) kept!.endpointGeneration = endpointGeneration(endpoint);
        // Spec 05 §5: what a relay has answered stands whatever socket comes next. An answer on the way to its receipt is not superseded by a fresh socket that another
        // event's send opened, or a close mark would be lost and the relay sent the oversized event once more. A connection failure is about the old socket, so it is.
        for (const state of completing.values()) if (state.answered && state.candidate.endpoint === endpoint && state.candidate.key.type === 'event' && state.generation === generation) state.endpointGeneration = endpointGeneration(endpoint);
        retire([...tokens].filter(([token, state]) => state.candidate.endpoint === endpoint && token !== keep));
      }
      const calledGeneration = generation;
      await deps.locked(async () => {
        if (!live() || calledGeneration !== generation) return;
        const loaded = await load();
        if (!live() || calledGeneration !== generation) return;
        const puts: OutboxRow[] = [];
        const extras = new Map(loaded.public.rows.map(value => [value.row.id, value.extra ?? []] as const));
        for (const row of loaded.rows.values()) {
          // Spec 05 §5: a wrap's back-off is reset when the app comes to the foreground, like any row's. A device connection leaves 1059 receipts as they are
          // (docs/m4-record-publication-capabilities.md: identity wraps ride their own socket).
          const wrap = row.type === 'event' && loaded.events.get(row.ref)?.kind === 1059;
          if (endpoint !== null && wrap) continue;
          const next = cloneRow(row);
          // A relay a storage change left (spec 05 §1) is reset like a current one for the rows marked for it.
          const left = row.type === 'event' ? (extras.get(row.id) ?? []).filter(value => !loaded.public.configuration.relays.some(current => current.id === value.id)) : [];
          for (const target of row.type === 'event' ? [...loaded.public.configuration.relays, ...left] : loaded.public.configuration.media) {
            if (endpoint !== null && endpoint !== target.id) continue;
            const current = receiptFor(row.relays, target);
            // A wrap row with no attempt there has nothing to reset and keeps no receipt (a pending device-setup wrap must stay receipt-free).
            if (wrap && current.attempts === 0) continue;
            // spec 05 §5: a row whose last attempt there ended in a close mark keeps its backoff: resending it at once would close the fresh socket again.
            // So does an event whose last attempt there timed out on a socket dropped as dead: a fresh socket does not hurry it (the foreground still does).
            // Neither Sync now nor a fresh socket (the live subscription's, or one Sync now opened) overrules a relay that asked for the wait.
            const kept = suspectFor(row.relays, target) || endpoint !== null && row.type === 'event' && silentFor(row.relays, target)
              || input.kind !== 'foreground' && current.state === 'refused' && current.note?.startsWith('rate-limited:') === true;
            if (current.state !== 'ok' && !kept) next.relays[target.id] = reduceEndpoint(current, { kind: 'reset', nowSec: deps.nowSec() });
          }
          if (JSON.stringify(next) !== JSON.stringify(row)) puts.push(next);
        }
        // A relay that left the configuration, or a refusal past 30 days, is dropped from the learned sizes here too.
        const sizes = loaded.sizesStale ? { [RELAY_SIZES_META]: writeRelaySizes(loaded.sizes, sizeRelays(loaded.public.configuration)) } : null;
        if (puts.length > 0 || sizes) { await deps.store.commit({ ...(puts.length > 0 ? { outbox: { put: puts } } : {}), ...(sizes ? { meta: sizes } : {}) }); emit(); }
      });
    },
    release(token) { const state = tokens.get(token); if (state) retire([[token, state]]); },
    invalidate() { generation++; recordCapabilities.revoke(); retire([...tokens]); },
    subscribe(fn) {
      listeners.add(fn);
      const off = deps.subscribe(fn), offPolicy = deps.mediaPolicy?.subscribe?.(fn), offRepair = deps.repairRelays?.subscribe?.(fn);
      return () => { listeners.delete(fn); off(); offPolicy?.(); offRepair?.(); };
    },
  };
  return port;
}
