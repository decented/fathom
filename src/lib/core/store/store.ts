// The store port (spec 05 §4). The core talks to storage only through this; the memory store (tests, Node) and the
// IndexedDB store (src/lib/platform/idb) both implement it and both run the same contract tests.
import type { FactIdsHeld, FactMetadataPage, FactMetadataPageOptions } from './fact-metadata';

export interface EventRow {
  id: string;
  /** Canonical wire text, byte for byte as signed and synced (spec 05 §4 wire form). */
  wire: string;
  kind: number;
  author: string;
  /** The `v` tag, indexed (spec 05 §4 events). */
  v: string | null;
  /** The fact's counter, so batches still cover it after deletion (spec 03 §2). */
  c: number | null;
  authored: boolean;
  storedAt: number;
  /** Imported from an export file: never capped or aged out (spec 05 §6 step 3); kept when the row moves to `parked`. */
  imported?: boolean;
}

export interface ParkedRow {
  id: string;
  wire: string;
  author: string;
  reason: string;
  since: number;
  nextRetry: number | null;
  /** Imported from an export file: never capped or aged out (spec 05 §6 step 3); kept when the row moves to `events`. */
  imported?: boolean;
}

/** The durable queue identity; the payload namespaces remain independent even for equal hashes. */
export const outboxKeyOf = (key: Pick<OutboxRow, 'type' | 'ref'>): string => `${key.type}:${key.ref}`;

export interface OutboxRow {
  /** Canonical outboxKeyOf({type,ref}) in schema v2. */
  id: string;
  type: 'event' | 'blob';
  ref: string;
  relays: Record<string, { state: 'pending' | 'ok' | 'refused'; attempts: number; nextAt: number | null; note?: string }>;
  createdAt: number;
  /**
   * Event rows only: the SHA-256 (hex) of every blob the fact refers to. M4 sends the event only once each of these is
   * uploaded or marked device-only (spec 05 §5).
   */
  needs?: string[];
}

export interface BlobRow {
  sha256: string;
  /** Ciphertext (spec 05 §4 blobs). */
  bytes: Uint8Array;
  servers: Record<string, 'pending' | 'ok'>;
}

/** Upload receipts and ciphertext size without reading/copying the ciphertext payload. */
export interface BlobMetadata {
  sha256: string;
  size: number;
  servers: Record<string, 'pending' | 'ok'>;
}

/** Derives trusted metadata from the stored bytes, never a caller-supplied size. */
export function blobMetadataOf(row: BlobRow): BlobMetadata {
  if (!(row.bytes instanceof Uint8Array)) throw new TypeError('blob ciphertext must be a Uint8Array');
  return { sha256: row.sha256, size: row.bytes.byteLength, servers: { ...row.servers } };
}

/** Project held, requested blob metadata onto new queue receipts. A caller that
 * has already proven every requested blob is held also checks the result count. */
export function blobMetadataReceipts(metadata: unknown, requested: readonly string[]): Map<string, OutboxRow['relays']> {
  const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object'
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  const remaining = new Set(requested), byHash = new Map<string, OutboxRow['relays']>();
  if (!Array.isArray(metadata)) throw new Error('invalid blob metadata');
  for (const row of metadata as unknown[]) {
    if (!record(row)) throw new Error('invalid blob metadata');
    const { sha256: hash, size, servers } = row;
    if (typeof hash !== 'string' || !remaining.delete(hash) || typeof size !== 'number'
      || !Number.isSafeInteger(size) || size < 0 || !record(servers)) throw new Error('invalid blob metadata');
    const entries = Object.entries(servers);
    if (entries.some(([, state]) => state !== 'ok' && state !== 'pending')) throw new Error('invalid blob metadata');
    // Read each adapter-owned value once and define own properties for endpoint names.
    byHash.set(hash, Object.fromEntries(entries.map(([endpoint, state]) => [endpoint, { state: state as 'ok' | 'pending', attempts: 0, nextAt: null }])));
  }
  return byHash;
}

/** author is kept for M4's NIP-09 sends; c so batches still cover deleted facts (spec 03 §2, 05 §7). */
export interface DeletedRow {
  id: string;
  type: 'event' | 'blob';
  author: string | null;
  c: number | null;
  /** The erased fact's Lamport value, so sequence checks still see it (spec 05 §7). */
  l?: string | null;
  /** The tombstone or purge that caused the erasure; the row is lifted if it stops counting (spec 05 §7). */
  cause?: string | null;
  at: number;
}

/** The one string a barrier row is identified by (spec 05 §7: event ids and blob hashes are separate key spaces, so the type is part of the key). */
export const barrierKeyOf = (k: BarrierKey): string => `${k.type}:${k.id}`;

/** Which key space a barrier row is in (spec 05 §7: event ids and blob hashes are separate key spaces in `deleted`). */
export type BarrierType = DeletedRow['type'];

/** The key of a barrier row: its key space and its id or hash (spec 05 §7: separate key spaces, so a hash never bars an event). */
export interface BarrierKey {
  type: BarrierType;
  id: string;
}

/**
 * A device-local entry draft (spec 07 §7, 05 §4 `drafts`): opaque ciphertext the app encrypts under a device-local key
 * (Task 16). Never synced, never exported (07 §7) and never read by a rebuild, so it has no place in `Write`.
 */
export interface DraftRow {
  id: string;
  /** The nonce the app used to encrypt `data`. */
  iv: Uint8Array;
  /** Ciphertext. */
  data: Uint8Array;
  /** Wall-clock seconds of the last save: a display hint only (spec 03 §6). */
  updatedAt: number;
}

export interface Write {
  events?: { put?: EventRow[]; del?: string[] };
  parked?: { put?: ParkedRow[]; del?: string[] };
  outbox?: { put?: OutboxRow[]; del?: string[] };
  blobs?: { put?: BlobRow[]; del?: string[] };
  /**
   * `del` lifts a barrier row (spec 05 §7: the barrier follows its cause); a row put and deleted in one merged write ends as the later of the two.
   * A row is identified by its type and id together (spec 05 §7: event ids and blob hashes are separate key spaces).
   */
  deleted?: { put?: DeletedRow[]; del?: BarrierKey[] };
  /** null deletes the key. */
  meta?: Record<string, string | null>;
}

/** A bounded, key-only metadata namespace read; names follow UTF16 string order. */
export interface MetaNamePage { names: string[]; more: boolean }
export function checkMetaNameRead(prefix: string, limit: number): void {
  if (typeof prefix !== 'string' || prefix.length > 256 || !Number.isSafeInteger(limit) || limit < 1 || limit > 8192) throw new TypeError('invalid metadata name read');
}

export interface CommitOptions { readonly durability?: 'strict' }

/**
 * Whether a write has to be on disk before its commit reports done, whatever the caller asked for (spec 05 §5): one that holds a fact signed here and puts something in the queue. The fact may be on a relay a
 * moment later. If a power cut then took it off this device, the device could use its counter again before the fact comes back, and of two facts with one counter every phone refuses one for good.
 */
export const mustReachDisk = (w: Write): boolean => (w.outbox?.put?.length ?? 0) > 0 && (w.events?.put?.some((row) => row.authored) ?? false);

export interface Store {
  /** One transaction across every store; all or nothing (spec 05 §4 writes that belong together). */
  /** `durability: 'strict'` asks that the commit is on disk before it reports done, for what is about to go off the device on the strength of it. Others are left to the platform, except where `mustReachDisk`. */
  commit(w: Write, options?: CommitOptions): Promise<void>;
  events(): Promise<EventRow[]>;
  parked(): Promise<ParkedRow[]>;
  /** Bounded wire-derived metadata and typed barriers from one consistent state; never reads fact payloads. */
  factMetadataPage(options?: FactMetadataPageOptions): Promise<FactMetadataPage>;
  /** At most256 ID occurrences; held indexable facts without an EVENT barrier, using metadata/keys only. */
  factIdsHeld(ids: readonly string[]): Promise<FactIdsHeld>;
  outbox(): Promise<OutboxRow[]>;
  blob(sha256: string): Promise<BlobRow | null>;
  blobHashes(): Promise<string[]>;
  /** Sorted, held-only metadata for these hashes; never loads ciphertext bytes. */
  blobMetadata(hashes: readonly string[]): Promise<BlobMetadata[]>;
  /** Of `hashes`, the blobs held, found by key without reading any bytes (spec 05 §4 blobs). */
  blobsHeld(hashes: readonly string[]): Promise<Set<string>>;
  /** events, parked, outbox and blob hashes from ONE transaction / one consistent state, so a commit can't land between them. */
  readAll(): Promise<{ events: EventRow[]; parked: ParkedRow[]; outbox: OutboxRow[]; blobHashes: string[] }>;
  /** Of `ids`, the ones that are EVENT rows in `deleted` (the local barrier, spec 05 §7: a blob row with the same value does not count). */
  deletedIds(ids: readonly string[]): Promise<Set<string>>;
  /** Of `hashes`, the ones that are BLOB rows in `deleted` (spec 05 §7: separate key spaces; an event row with the same value does not count). */
  deletedBlobHashes(hashes: readonly string[]): Promise<Set<string>>;
  /** Every `deleted` row, or only those authored by `author` (spec 05 §7; batches still cover these counters, spec 03 §2). */
  deletedRows(author?: string): Promise<DeletedRow[]>;
  meta(key: string): Promise<string | null>;
  /** Whether any metadata string key starts with prefix; keys only, never values or payloads. */
  metaHasPrefix(prefix: string): Promise<boolean>;
  /** Up to limit (1..8192) sorted names starting with prefix; reads no values. Prefix/name cap256 UTF16 units;
   * an oversized encountered matching name rejects the whole read, including the truncation witness. */
  metaNames(prefix: string, limit: number): Promise<MetaNamePage>;
  /** Sorted local draft row ids, without reading any encrypted text or attachments. */
  draftIds(): Promise<string[]>;
  /** Draft rows by id in one snapshot. Test ids before loading payloads. Drafts are outside readAll, Write and export (07 §7). */
  drafts(include?: (id: string) => boolean): Promise<DraftRow[]>;
  /** Stores a draft, replacing any with the same id; its own transaction, since a draft belongs with no fact (spec 07 §7). */
  putDraft(row: DraftRow): Promise<void>;
  /** Removes the named draft row and any related rows in one transaction. Missing rows are harmless. */
  deleteDraft(id: string, related?: readonly string[]): Promise<void>;
  close(): Promise<void>;
}

/** Test seam: runs once per commit, after every write has been applied and before the transaction completes; a throw rolls back all of them. */
export interface StoreTestHooks {
  beforeComplete?(w: Write): void;
}

export const SCHEMA_VERSION = 3;

/**
 * Keys in `meta` (spec 05 §4 meta: counters 03 §2, Lamport high-water mark, schema version). `anchor`, `family`, `records`,
 * `recovery` and `signq` carry family data, so on disk they are sealed under the profile's `meta` key (spec 05 §4; `keys/meta-seal.ts`);
 * the session sees plaintext. The store itself only ever sees and returns strings.
 */
export const META = {
  counter: 'counter',
  highWater: 'lamport',
  anchor: 'anchor',
  familyId: 'family',
  records: 'records',
  mode: 'mode',
  latestRelaySec: 'relay-time',
  /** Seconds (decimal) when this device last saved a batch fact; drives `batchDue` (spec 03 §3). */
  lastBatchAt: 'last-batch-at',
  /** The sign queue's items (JSON object, key to item text), so pending batches survive a restart (spec 03 §3). */
  signQueue: 'signq',
  /**
   * Recovery's own facts, sealed but not stored (JSON: `{ wire, req, l }[]`), while the identity batch that must cover
   * them is pending (spec 02 §2 case 2, 03 §3: the retried template covers these exact ids). Never sent or exported.
   */
  recovery: 'recovery',
  /**
   * The meta lock (spec 05 §4 "Decrypt into memory"): the `meta` key NIP-44-encrypted from the device key to the person's identity,
   * as JSON `{ v: 1, from, ct }`. Kept in clear (it is ciphertext), like a root lock; only the identity's signer opens it (`keys/meta-seal.ts`).
   */
  metaLock: 'meta-lock',
  schema: 'schema',
} as const;

/** One database per person per device: `fathom-<first 16 hex of the device pubkey>` (spec 05 §4). */
export function dbName(devicePubkey: string): string {
  if (!/^[0-9a-f]{16,}$/.test(devicePubkey)) throw new Error('dbName: the device pubkey must be lowercase hex');
  return `fathom-${devicePubkey.slice(0, 16)}`;
}
