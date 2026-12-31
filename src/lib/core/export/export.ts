import { sha256 } from '@noble/hashes/sha2.js';
import * as nip44 from 'nostr-tools/nip44';
import { concat, fromHex, fromUtf8, HEX32, HEX64, toHex, utf8 } from '../bytes';
import { type VerifiedEvent, verifySignedEvent } from '../events/event';
import { type DeviceKey, KIND_FACT, readFactTags } from '../events/fact-event';
import { KIND_REMOVAL_NOTICE } from '../events/notice-shape';
import { parseWire, wireJson } from '../events/wire';
import { isCanonicalL } from '../facts/order';
import { type FamilyRecord, KIND_FAMILY_RECORD, parseFamilyRecord } from '../family/record';
import { metaLockFrom, readSealedMeta } from '../keys/meta-seal';
import type { Clock, IdentitySigner, KeyStore, Rng, SignedEvent } from '../ports';
import { META, type Store } from '../store/store';
import { COVERAGE } from './coverage';
import { bodyWriter, buildContainer, chunkCount, chunkOpener, chunkSealer, EXPORT_FORMAT, headerHashOf, isNewerFormat, MAX_PREFIX_BYTES, newerContainer, parseContainer, plainSize, readChunk } from './format';
import { PACK_BLOB, PACK_EVENTS, PACK_MANIFEST, packReader, recordHead } from './pack';

export { EXPORT_FORMAT };

export interface Manifest {
  format: 1;
  app: string;
  created: number;
  person: string;
  familyId: string;
  counts: { kinds: Record<string, number>; tiers: Record<string, number> };
  coverage: { kinds: number[]; factTypes: string[] };
  events: number;
  blobs: number;
  /** spec 05 §9 Contents: the wire text of each family record event (4464) the exporting device trusts, sorted by id, so any guardian or adult can restore, not only the managing guardian. */
  records: string[];
  /**
   * spec 05 §9 Contents: the barrier rows of erased events (`deleted`, type `event`), sorted by id, so a restored device's
   * closing batches and sequence checks still see them (05 §7). Absent in a file reads as none.
   */
  deleted: ExportedDeleted[];
  /**
   * spec 05 §9 Contents: the barrier rows of erased blobs (`deleted`, type `blob`: hash and cause), sorted by hash, so a
   * restored device still refuses them (05 §7). Absent in a file reads as none; the format number stays 1, as it did when
   * `deleted` and `records` joined.
   */
  deletedBlobs: ExportedDeletedBlob[];
  /**
   * spec 15 §4 re-key: set only by `contentsFromStore`, for contents read from this device's own locked database. There
   * is no exporting device, so restore gives no exporter notice. Never written to a file, and `parseManifest` strips it
   * from one (a file is never local; spec 05 §9: the file is untrusted).
   */
  local?: true;
}

/** One barrier row of an erased blob as the export carries it (spec 05 §9 Contents): the hash and the tombstone or purge that caused it. */
export interface ExportedDeletedBlob {
  id: string;
  cause: string | null;
}

/** One barrier row of an erased event as the export carries it (spec 05 §9 Contents, 05 §7). */
export interface ExportedDeleted {
  id: string;
  author: string | null;
  c: number | null;
  l: string | null;
  cause: string | null;
}

/** Where an export file is written, piece by piece, in order. A piece is not reused after the call, so it may be kept. Core only ever holds one chunk (spec 05 §9). */
export interface ExportSink {
  write(bytes: Uint8Array): void | Promise<void>;
}

/** An export file that can be read anywhere: a picked file, a temporary file being read back, or bytes. A short read is a failure. */
export interface ExportSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

/** Bytes as a source. */
export function bytesSource(file: Uint8Array): ExportSource {
  return { size: file.length, read: (offset, length) => Promise.resolve(file.subarray(offset, offset + length)) };
}

export type BlobEntry = readonly [string, Uint8Array];
/** The blobs of some contents: how many, their names, and the blobs themselves, in hash order. A `Map` is one; `LazyBlobs` reads them one at a time. */
export type BlobEntries = { readonly size: number; keys(): Iterable<string> } & (Iterable<BlobEntry> | AsyncIterable<BlobEntry>);
/** Blobs read on demand, one at a time, each iteration from the start (spec 05 §9). Iterating throws if what is read no longer holds. */
export type LazyBlobs = { readonly size: number; keys(): Iterable<string> } & AsyncIterable<BlobEntry>;

export interface ExportContents<B extends BlobEntries = Map<string, Uint8Array>> {
  manifest: Manifest;
  events: string[];
  blobs: B;
  /** The manifest's record events, each verified (signature and id, kind 4464); invalid ones are dropped. Seeds only: the anchor decides which count (01 §3). */
  records: VerifiedEvent[];
  /**
   * Who identifies these contents on a resumed restore: SHA-256 hex of the file (`openExport`), or of the contents
   * themselves (`contentsFromStore`; spec 05 §9: an interrupted restore resumes from a marker kept in `meta`).
   */
  hash: string;
  /** The exporting device's key from the file's header (spec 02 §4 exporter notice); null for local contents, which have none. */
  from: string | null;
  /**
   * Local contents only (`contentsFromStore`, spec 05 §4, 15 §4): the locked profile's meta lock and its `records` value, both as stored
   * (the lock is ciphertext to the identity; the records are sealed under the key the lock holds); `device` is the device key the profile registry records, and the lock
   * is carried only if it says that device made it. `restore` has the signer open the lock,
   * then opens the records with that key. Absent when the profile has no meta lock.
   */
  localMeta?: { lock: string; records: string | null; device: string };
}

/** spec 05 §9: the export key goes to each guardian (a solo adult is a guardian of a family of one, 01 §3) and to the exporting person; never to a child, even when the child's own device made the export. */
function recipientsOf(record: FamilyRecord, person: string): string[] {
  const guardians = record.guardians.map((g) => g.pubkey);
  const isChild = record.children.some((c) => c.pubkey === person);
  return [...new Set(isChild ? guardians : [...guardians, person])];
}

const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function sortedCounts(m: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * The record events the device trusts, from `meta` `records`: the session keeps the accepted chain there, raw and byte for
 * byte (sealed at rest, so read through the profile's `meta` key), and rewrites it whenever the chain changes (spec 05 §9 Contents: the accepted chain, not only the versions given
 * at setup). Verified, kind 4464, and of this family.
 */
async function storedRecords(store: Store, keyStore: KeyStore, familyId: string): Promise<VerifiedEvent[]> {
  // spec 05 §4: `records` is sealed at rest under the profile's `meta` key; a sealed value that will not open throws (an export that quietly left out the chain would be worse than none).
  const text = await readSealedMeta(store, keyStore, META.records);
  if (text === null) return [];
  let wires: unknown;
  try {
    wires = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(wires)) return [];
  const out: VerifiedEvent[] = [];
  for (const w of wires) {
    if (typeof w !== 'string') continue;
    const ev = verifySignedEvent(parseWire(w));
    if (ev && ev.kind === KIND_FAMILY_RECORD && parseFamilyRecord(ev)?.familyId === familyId) out.push(ev);
  }
  return out;
}

/** What an export or a local read carries, gathered from a store the same way for both (spec 05 §9 Contents). */
interface Gathered {
  manifest: Manifest;
  /** Wire text of every event, sorted by id. */
  lines: string[];
  /** Blob names in ascending hash order; the bytes are read one at a time when needed (spec 05 §9). */
  blobHashes: string[];
  records: VerifiedEvent[];
}

/**
 * spec 05 §9 Contents: every event row (`events` and `parked`, wire text byte for byte), every blob, the barrier rows of
 * erased events and of erased blobs, and the accepted record chain (`records` if given, else `meta` `records`). Shared by
 * `writeExport` and `contentsFromStore` so the two cannot drift. Reads nothing else: no drafts (07 §7), no outbox, no
 * other `meta` key.
 * `liveBlobs`, the names the facts that open here still name, is given by a reader that has keys: it settles a blob held beside its own barrier row, which an older build could leave behind. One no fact names is treated as not held, so the file never bars
 * what it carries; one a fact still names keeps the blob and loses the row (§7's exception). Without it (a local read, which has no keys and so can't tell) blob and row are taken as they stand: dropping the blob could lose a photo a locked fact still names.
 */
async function gather(args: { store: Store; keyStore?: KeyStore; person: string; familyId: string; app: string; created: number | null; records?: readonly VerifiedEvent[]; liveBlobs?: ReadonlySet<string> }): Promise<Gathered> {
  const { store, person, familyId, app } = args;
  if (!args.records && !args.keyStore) throw new Error('export: the record chain is sealed in the store; give `records` or the profile\'s `keyStore`');
  const recordEvents = args.records ? [...args.records] : await storedRecords(store, args.keyStore!, familyId);
  const recordWires = [...new Map(recordEvents.map((e) => [e.id, e])).values()].sort(byId).map(wireJson);
  const all = await store.readAll();
  // An id is in `events` or `parked`, never both (05 §4); keep one if a bad store has both.
  const rows = new Map<string, { id: string; wire: string }>();
  // This device's notices of removals stay out (05 §9 Contents): the device that restores makes its own, of the removals in the facts, and asks the relays for everybody's.
  for (const r of [...all.events.filter((row) => row.kind !== KIND_REMOVAL_NOTICE), ...all.parked]) rows.set(r.id, { id: r.id, wire: r.wire });
  const sorted = [...rows.values()].sort(byId);

  // spec 05 §9 manifest: counts per kind from the rows, per tier from the `v` tag of the parsed wire.
  const kinds = new Map<string, number>();
  const tiers = new Map<string, number>();
  for (const r of sorted) {
    const ev = parseWire(r.wire) as SignedEvent | null;
    if (typeof ev !== 'object' || ev === null || typeof ev.kind !== 'number') continue;
    kinds.set(String(ev.kind), (kinds.get(String(ev.kind)) ?? 0) + 1);
    if (ev.kind !== KIND_FACT || !Array.isArray(ev.tags)) continue;
    const t = readFactTags(ev);
    if (t) tiers.set(t.tierId, (tiers.get(t.tierId) ?? 0) + 1);
  }

  // spec 05 §9 Contents: the barrier rows of erased events, and of erased blobs (hash, cause).
  const barrierRows = await store.deletedRows();
  const deleted: ExportedDeleted[] = barrierRows
    .filter((d) => d.type === 'event')
    .map((d) => ({ id: d.id, author: d.author, c: d.c, l: d.l ?? null, cause: d.cause ?? null }))
    .sort(byId);
  const live = args.liveBlobs;
  const barredBlobs = barrierRows.filter((d) => d.type === 'blob' && !live?.has(d.id));
  const deletedBlobs: ExportedDeletedBlob[] = barredBlobs
    .map((d) => ({ id: d.id, cause: d.cause ?? null }))
    .sort(byId);

  const notHeld = new Set(live ? barredBlobs.map((d) => d.id) : []);
  const hashes = [...new Set(all.blobHashes)].filter((h) => !notHeld.has(h)).sort();
  // `created` null (a local read, no clock): the latest `at` of a barrier row, when the barrier last stood, or 0.
  // Deterministic, so the same database gives the same contents hash and an interrupted re-key resumes (spec 05 §9).
  const created = args.created ?? barrierRows.reduce((m, d) => Math.max(m, d.at), 0);
  const manifest: Manifest = {
    format: EXPORT_FORMAT,
    app,
    created,
    person,
    familyId,
    counts: { kinds: sortedCounts(kinds), tiers: sortedCounts(tiers) },
    coverage: { kinds: [...COVERAGE.kinds], factTypes: [...COVERAGE.factTypes] },
    events: sorted.length,
    blobs: hashes.length,
    records: recordWires,
    deleted,
    deletedBlobs,
  };
  return { manifest, lines: sorted.map((r) => r.wire), blobHashes: hashes, records: recordEvents.filter((e, i, l) => l.findIndex((x) => x.id === e.id) === i) };
}

/** What the writer put in a file, to compare with what reads back. */
export interface ExportWritten {
  events: number;
  blobs: number;
  bytes: number;
  /** Blobs the store holds under a name their bytes don't match: treated as not held, and left out of the file and of `blobs` (spec 05 §9). */
  damaged: number;
}

interface WriteArgs {
  store: Store;
  keyStore?: KeyStore;
  device: DeviceKey;
  person: string;
  record: FamilyRecord;
  app: string;
  rng: Rng;
  clock: Clock;
  records?: readonly VerifiedEvent[];
  /** Every blob name that a fact opened by this session still names, whatever its status (`gather`). */
  liveBlobs: ReadonlySet<string>;
}

/** Whether a blob's bytes match its name, the hash they should have (spec 05 §9). */
export const blobMatches = (name: string, bytes: Uint8Array): boolean => toHex(sha256(bytes)) === name;

/** Bytes of `s` as UTF-8, without keeping them. */
function utf8Length(s: string): number {
  return utf8(s).length;
}

/**
 * The `.fathom` file (spec 05 §9), written to `sink` as it is made: every event the device holds exactly as stored (`events` and `parked`, wire text byte for byte, sorted by id)
 * and every blob, in a pack encrypted in chunks under a fresh export key that is NIP-44 wrapped from the device key to each recipient. The manifest carries the family record chain
 * the device trusts (spec 05 §9 Contents): `records` if given, else the verified family records in `meta` (see `storedRecords`; needs `keyStore`, since they are sealed).
 * One consistent read fixes what the file holds (`readAll`: the event text stays in memory while it is written, as it does for a rebuild). The manifest comes first and carries the blob count,
 * so every blob is read and hashed once before a byte is written, one at a time: one whose bytes don't match its name, on a second read too so that a passing misread doesn't count, is treated as not held, left out and counted as `damaged`, so one bad photo
 * doesn't stop backups for good and the count and the read-back stay honest. Then each blob is read again, hashed, encrypted and passed on before the next. A blob that has gone by its turn (erased
 * while this ran), or has stopped matching since the first read, throws: the manifest already promised it. The sink's partial file is the caller's to discard.
 */
export async function writeExportTo(args: WriteArgs & { sink: ExportSink }): Promise<ExportWritten> {
  const { store, device, person, record, app, rng, clock, sink } = args;
  const g = await gather({ store, keyStore: args.keyStore, person, familyId: record.familyId, app, created: clock.nowSeconds(), records: args.records, liveBlobs: args.liveBlobs });
  const { lines, blobHashes } = g;
  const whole: string[] = [];
  for (const sha of blobHashes) if (await blobIsSound(store, sha, 'export: a blob went while the file was being written')) whole.push(sha);
  const manifest: Manifest = { ...g.manifest, blobs: whole.length };

  const exportKey = rng.bytes(32);
  const nonce8 = rng.bytes(8);
  const keyHex = toHex(exportKey);
  const keys = recipientsOf(record, person).map((p) => ({ p, k: nip44.encrypt(keyHex, nip44.getConversationKey(device.secretKey, p), rng.bytes(32)) }));
  const header = { from: device.pubkey, nonce: toHex(nonce8), keys };
  let bytes = 0;
  const put = async (piece: Uint8Array): Promise<void> => {
    bytes += piece.length;
    await sink.write(piece);
  };
  const body = bodyWriter(chunkSealer(exportKey, nonce8, headerHashOf(header)), put);
  try {
    await put(buildContainer(header, new Uint8Array(0)));
    // spec 05 §9: the manifest, the events, then the blobs in ascending hash order.
    const manifestBytes = utf8(JSON.stringify(manifest));
    await body.push(recordHead(PACK_MANIFEST, manifestBytes.length));
    await body.push(manifestBytes);
    let eventBytes = 0;
    for (const l of lines) eventBytes += utf8Length(l) + 1;
    await body.push(recordHead(PACK_EVENTS, eventBytes));
    for (const l of lines) await body.push(utf8(`${l}\n`));
    for (const sha of whole) {
      const b = await store.blob(sha);
      if (!b) throw new Error('export: a blob went while the file was being written');
      if (!blobMatches(sha, b.bytes)) throw new Error('export: a blob changed while the file was being written');
      await body.push(recordHead(PACK_BLOB, b.bytes.length, sha));
      await body.push(b.bytes);
    }
    await body.finish();
  } finally {
    // spec 15 §3-§4: the export key is zeroed once the pack is sealed, or the write has failed (`openExportSource` does the same on the way in).
    exportKey.fill(0);
    nonce8.fill(0);
    body.discard();
  }
  return { events: lines.length, blobs: whole.length, bytes, damaged: blobHashes.length - whole.length };
}

/** `writeExportTo`, the file gathered in memory. For small files and tests, where `liveBlobs` defaults to none; the app writes to a sink. */
export async function writeExport(args: Omit<WriteArgs, 'liveBlobs'> & { liveBlobs?: ReadonlySet<string> }): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  await writeExportTo({ ...args, liveBlobs: args.liveBlobs ?? new Set(), sink: { write: (b) => void parts.push(b) } });
  return concat(...parts);
}

/** The header without decrypting anything (spec 05 §9); null if the file isn't a well-formed `.fathom` container. */
export function readExportHeader(file: Uint8Array): { from: string; keys: { p: string; k: string }[]; nonce: string } | null {
  const c = parseContainer(file);
  return c ? c.header : null;
}

/** `readExportHeader` for a file read through a source. */
export async function readExportHeaderFrom(source: ExportSource): Promise<{ from: string; keys: { p: string; k: string }[]; nonce: string } | null> {
  // A read that fails says nothing about the file, and is passed on: trying again may work (spec 05 §9).
  const prefix = await source.read(0, Math.min(source.size, MAX_PREFIX_BYTES));
  try {
    return readExportHeader(prefix);
  } catch {
    return null;
  }
}

/** Whether a file's header says it was made by a newer format than this version's (spec 05 §9). A read that fails answers no. */
export async function newerExport(source: ExportSource): Promise<boolean> {
  try {
    return newerContainer(await source.read(0, Math.min(source.size, MAX_PREFIX_BYTES)));
  } catch {
    return false;
  }
}

const isCount = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const hexOrNull = (x: unknown): boolean => x === null || (typeof x === 'string' && HEX64.test(x));

/** spec 05 §9: a barrier row exactly as written: those five fields, each well-formed (64-hex ids, a counter, a canonical `l`). */
function isExportedDeleted(x: unknown): x is ExportedDeleted {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  const d = x as Record<string, unknown>;
  if (Object.keys(d).length !== 5) return false;
  return (
    typeof d.id === 'string' && HEX64.test(d.id) && hexOrNull(d.author) && (d.c === null || isCount(d.c)) &&
    (d.l === null || (typeof d.l === 'string' && isCanonicalL(d.l))) && hexOrNull(d.cause)
  );
}
/** spec 05 §9: a blob barrier row exactly as written: a 64-hex hash and a 64-hex cause or null. */
function isExportedDeletedBlob(x: unknown): x is ExportedDeletedBlob {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  const d = x as Record<string, unknown>;
  return Object.keys(d).length === 2 && typeof d.id === 'string' && HEX64.test(d.id) && hexOrNull(d.cause);
}
const isCounts = (x: unknown): x is Record<string, number> => typeof x === 'object' && x !== null && !Array.isArray(x) && Object.values(x).every(isCount);

function parseManifest(text: string): Manifest | null {
  const m = parseWire(text) as Record<string, unknown> | null;
  if (typeof m !== 'object' || m === null || Array.isArray(m)) return null;
  const counts = m.counts as Record<string, unknown> | null;
  const coverage = m.coverage as Record<string, unknown> | null;
  if (m.format !== EXPORT_FORMAT || typeof m.app !== 'string' || !isCount(m.created)) return null;
  if (typeof m.person !== 'string' || !HEX64.test(m.person) || typeof m.familyId !== 'string') return null;
  if (typeof counts !== 'object' || counts === null || !isCounts(counts.kinds) || !isCounts(counts.tiers)) return null;
  if (typeof coverage !== 'object' || coverage === null || !Array.isArray(coverage.kinds) || !coverage.kinds.every(isCount)) return null;
  if (!Array.isArray(coverage.factTypes) || !coverage.factTypes.every((x) => typeof x === 'string')) return null;
  if (!isCount(m.events) || !isCount(m.blobs)) return null;
  // spec 05 §9 Contents: the trusted record chain. Absent reads as none; present, it must be a list of strings.
  if (m.records !== undefined && (!Array.isArray(m.records) || !m.records.every((x) => typeof x === 'string'))) return null;
  // spec 05 §9 Contents: the barrier rows. Absent reads as none; present, every row must be well-formed and the ids unique.
  if (m.deleted !== undefined && (!Array.isArray(m.deleted) || !m.deleted.every(isExportedDeleted) || new Set(m.deleted.map((d) => d.id)).size !== m.deleted.length)) return null;
  // spec 05 §9 Contents: the blob barrier rows. Absent reads as none; present, every row must be well-formed and the hashes unique.
  if (m.deletedBlobs !== undefined && (!Array.isArray(m.deletedBlobs) || !m.deletedBlobs.every(isExportedDeletedBlob) || new Set(m.deletedBlobs.map((d) => d.id)).size !== m.deletedBlobs.length)) return null;
  // spec 05 §9: a file is never local, so a `local` it carries is dropped (it would only silence the exporter notice).
  const { local: _local, ...rest } = m;
  return {
    ...rest,
    records: (m.records as string[] | undefined) ?? [],
    deleted: (m.deleted as ExportedDeleted[] | undefined) ?? [],
    deletedBlobs: (m.deletedBlobs as ExportedDeletedBlob[] | undefined) ?? [],
  } as unknown as Manifest;
}

/**
 * What `openExport` returns when the signer did not answer the export-key decrypt (refused, asleep, timed out or
 * unreachable): the file was never really tried, so this is not `null` (spec 05 §9 restore: a signer that doesn't answer
 * is "waiting", not "cannot open"; 03 §3).
 */
export interface ExportSignerError {
  signerError: true;
}

/** Error names that mean the signer did not answer, as root-lock.ts reads them; anything else is that decrypt's own fault. */
const SIGNER_ERRORS: ReadonlySet<string> = new Set(['SignerRejected', 'SignerUnavailable', 'TimeoutError', 'AbortError']);

/** Splits the events record into lines as it arrives (spec 05 §9): each line is decoded alone, so no single string ever holds them all. The rules are those of the joined text: UTF-8 throughout, every line ended by a newline, no empty line. */
function lineSplitter(onLine: (line: string) => void): { data(piece: Uint8Array): void; end(): void } {
  // A newline byte never sits inside a multi-byte sequence, so splitting first decodes the same text. Only the very first line may carry the byte-order mark a decoder removes.
  const later = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let first = true;
  let pieces: Uint8Array[] = [];
  const line = (bytes: Uint8Array): void => {
    const text = first ? fromUtf8(bytes) : later.decode(bytes);
    first = false;
    if (text === '') throw new Error('export: an empty event line');
    onLine(text);
  };
  return {
    data(piece) {
      let off = 0;
      while (off < piece.length) {
        const nl = piece.indexOf(10, off);
        if (nl < 0) {
          pieces.push(piece.slice(off));
          return;
        }
        const tail = piece.subarray(off, nl);
        line(pieces.length === 0 ? tail : concat(...pieces, tail));
        pieces = [];
        off = nl + 1;
      }
    },
    end() {
      if (pieces.length > 0) throw new Error('export: the last event line has no newline');
    },
  };
}

/** A `.fathom` file opened for reading (`openExportSource`). The export key stays in memory for the blobs; `close` zeroes it, and afterwards the blobs can't be read. */
export type OpenedExport = ExportContents<LazyBlobs> & { close(): void };

/**
 * Open a `.fathom` file with the key addressed to `signer.pubkey` (spec 05 §9 restore: the signer decrypts the export key, once).
 * The whole file is read once here, a chunk at a time: every chunk's tag and the pack's strict shape are checked, and the file's hash is taken, before anyone is given anything, so
 * a truncated, reordered or altered file is refused with nothing written. The manifest and the event lines are kept (the receive pipeline wants them together); blob bytes are not:
 * each iteration of `blobs` reads the file again, one chunk at a time, with the same checks, holding one blob. So the most it holds is the event text, the largest blob and one chunk.
 * Null on any failure (not a recipient, wrong signer, a damaged or truncated body, a malformed archive); never throws.
 * `{ signerError: true }` when the signer itself did not answer the export-key decrypt (`SignerRejected`,
 * `SignerUnavailable`, `TimeoutError` or `AbortError`): try again once it does.
 * The contents are untrusted: restore verifies every event and blob hash itself (Task 12).
 * `signal` stops the first read; `keepLines: false` checks the lines without keeping them (`events` comes back empty), for a read-back that only wants the counts.
 */
export async function openExportSource(source: ExportSource, signer: IdentitySigner, opts: { signal?: AbortSignal; keepLines?: boolean; onNewer?: () => void } = {}): Promise<OpenedExport | ExportSignerError | null> {
  // A read that fails says nothing about the file: it is passed on, because trying again may work. Whatever the bytes themselves fail is a file that can't be opened.
  let unread = false;
  const firstRead = async (offset: number, size: number): Promise<Uint8Array> => {
    try {
      return await source.read(offset, size);
    } catch (e) {
      unread = true;
      throw e;
    }
  };
  try {
    const prefix = await firstRead(0, Math.min(source.size, MAX_PREFIX_BYTES));
    const c = parseContainer(prefix);
    if (!c) return null;
    const entry = c.header.keys.find((k) => k.p === signer.pubkey);
    if (!entry) return null;
    let keyHex: string;
    try {
      keyHex = await signer.nip44.decrypt(c.header.from, entry.k);
    } catch (err) {
      if (err instanceof Error && SIGNER_ERRORS.has(err.name)) return { signerError: true };
      return null;
    }
    if (!HEX64.test(keyHex)) return null;
    const bodySize = source.size - c.bodyStart;
    const chunks = chunkCount(bodySize);
    if (chunks === null) return null;
    const total = plainSize(bodySize, chunks);
    // spec 05 §9 (restore decrypts the export key once): the export key's bytes are zeroed when the open fails, or by `close` (the nonce is read first, so a bad nonce cannot leave the key behind).
    const nonce8 = fromHex(c.header.nonce, 8);
    const exportKey = fromHex(keyHex, 32);
    const open = chunkOpener(exportKey, nonce8, c.headerHash);
    const read = (offset: number, size: number): Promise<Uint8Array> => firstRead(c.bodyStart + offset, size);
    let opened = false;
    try {
      const hasher = sha256.create();
      hasher.update(prefix.subarray(0, c.bodyStart));
      const manifestParts: Uint8Array[] = [];
      const keepLines = opts.keepLines !== false;
      const events: string[] = [];
      let lineCount = 0;
      const splitter = lineSplitter((l) => {
        lineCount += 1;
        if (keepLines) events.push(l);
      });
      const names: string[] = [];
      let type = 0;
      // spec 05 §9: the pack is read strictly (known types in order, lengths within the file, nothing left over).
      const reader = packReader(total, {
        record: (t, _length, hash) => {
          type = t;
          if (t === PACK_BLOB) names.push(hash);
        },
        data: (piece) => {
          if (type === PACK_MANIFEST) manifestParts.push(piece.slice());
          else if (type === PACK_EVENTS) splitter.data(piece);
        },
        end: () => {
          // Asked as soon as the manifest is in: a newer format may hold what the rest of this reader refuses.
          if (type === PACK_MANIFEST && isNewerFormat((parseWire(fromUtf8(concat(...manifestParts))) as { format?: unknown } | null)?.format)) {
            opts.onNewer?.();
            throw new Error('export: a newer format');
          }
          if (type === PACK_EVENTS) splitter.end();
        },
      });
      for (let i = 0; i < chunks; i++) {
        if (opts.signal?.aborted) return null;
        const { sealed, plain } = await readChunk(read, open, bodySize, chunks, i);
        hasher.update(sealed);
        reader.feed(plain);
      }
      reader.finish();
      const manifest = parseManifest(fromUtf8(concat(...manifestParts))); // fromUtf8 is a fatal decoder: invalid UTF-8 throws into the catch below
      if (!manifest || manifest.events !== lineCount || manifest.blobs !== names.length) return null;
      // Each record is checked here (signature, id, kind); whether it counts is the anchor's call (01 §3).
      const records: VerifiedEvent[] = [];
      for (const w of manifest.records) {
        const ev = verifySignedEvent(parseWire(w));
        if (ev && ev.kind === KIND_FAMILY_RECORD) records.push(ev);
      }
      let closed = false;
      const blobs: LazyBlobs = {
        size: names.length,
        keys: () => names,
        async *[Symbol.asyncIterator]() {
          const again = packReader(total, packBlobs((name, bytes) => void ready.push([name, bytes])));
          let ready: BlobEntry[] = [];
          for (let i = 0; i < chunks; i++) {
            if (closed) throw new Error('export: this file was closed');
            // A file that has changed since the first read: a tag that fails, or a short read, is this file no longer holding (restore says so as `cannot-open`). A read that fails is passed on as it is, because trying again may work.
            let failed = false;
            const reading = (offset: number, size: number): Promise<Uint8Array> => source.read(c.bodyStart + offset, size).catch((e: unknown) => {
              failed = true;
              throw e;
            });
            const { plain } = await readChunk(reading, open, bodySize, chunks, i).catch((e: unknown) => {
              if (failed) throw e;
              throw new Error(`export: the file stopped holding: ${e instanceof Error ? e.message : String(e)}`);
            });
            again.feed(plain);
            const out = ready;
            ready = [];
            yield* out;
          }
          again.finish();
        },
      };
      opened = true;
      return {
        manifest,
        events,
        blobs,
        records,
        hash: toHex(hasher.digest()),
        from: c.header.from,
        close() {
          closed = true;
          exportKey.fill(0);
          nonce8.fill(0);
        },
      };
    } finally {
      if (!opened) exportKey.fill(0);
    }
  } catch (e) {
    if (unread) throw e;
    return null;
  }
}

/** A pack handler that assembles each blob and hands it on; the manifest and events records are passed over. */
function packBlobs(done: (name: string, bytes: Uint8Array) => void): Parameters<typeof packReader>[1] {
  let name = '';
  let bytes: Uint8Array | null = null;
  let fill = 0;
  return {
    record: (type, length, hash) => {
      name = hash;
      bytes = type === PACK_BLOB ? new Uint8Array(length) : null;
      fill = 0;
    },
    data: (piece) => {
      if (bytes) bytes.set(piece, fill);
      fill += piece.length;
    },
    end: () => {
      if (bytes) done(name, bytes);
      bytes = null;
    },
  };
}

/** `openExportSource` over bytes, the blobs gathered into a map and the key zeroed. For small files and tests; the app opens a source. */
export async function openExport(file: Uint8Array, signer: IdentitySigner): Promise<ExportContents | ExportSignerError | null> {
  if (!(file instanceof Uint8Array)) return null;
  const opened = await openExportSource(bytesSource(file), signer);
  if (opened === null || 'signerError' in opened) return opened;
  try {
    const blobs = new Map<string, Uint8Array>();
    for await (const [name, bytes] of opened.blobs) blobs.set(name, bytes);
    const { close: _close, ...contents } = opened;
    return { ...contents, blobs };
  } catch {
    return null;
  } finally {
    opened.close();
  }
}

/**
 * Local contents (`contentsFromStoreLazily`). `leftOut`: the blobs the store holds under a name their bytes don't match, which are left out of everything else (spec 05 §9 Local contents). `heldHash`: `hash` over
 * every name held, left out or not, so two readings with the same `heldHash` differ, at most, in which blobs are damaged. It is `hash` when nothing is left out.
 */
export type LocalContents<B extends BlobEntries = LazyBlobs> = ExportContents<B> & { leftOut: string[]; heldHash: string };

/**
 * Whether a blob the store holds matches its name (spec 05 §9 Local contents). One that doesn't is read a second time, so a passing misread doesn't count, and is damaged only if it is still wrong.
 * A read that fails throws, and a blob that has gone throws: neither is ever damage.
 */
async function blobIsSound(store: Store, name: string, gone: string): Promise<boolean> {
  for (let read = 0; read < 2; read++) {
    const b = await store.blob(name);
    if (!b) throw new Error(gone);
    if (blobMatches(name, b.bytes)) return true;
  }
  return false;
}

/**
 * Contents for a restore (spec 05 §9) built from a locked profile's database without any of its keys (spec 15 §4 re-key:
 * the events, blobs and barrier rows are ciphertext or public, so they are readable as they stand). It reads exactly: every
 * event row (`events` and `parked`), every blob, the barrier rows of erased events and of erased blobs, and two `meta` values
 * as stored, unopened: the meta lock (only if it was made by `device`, the device key the profile registry records) and the sealed `records` (spec 05 §4 "Decrypt into memory"). It leaves out drafts (07 §7: never
 * exported), the outbox, and every other `meta` key.
 * The accepted record chain sits in `meta` sealed under a key in the profile's `KeyStore`, which a locked or `KeyLost` profile does not give.
 * So the manifest carries no records; `localMeta` carries the sealed chain and the meta lock, and `restore` has the signer open the lock
 * (one decrypt) and then the chain, so any guardian or adult keeps the whole chain (05 §9 Contents; 15 §4 "Nothing saved is lost"). The
 * caller gives the family id (the profile registry keeps it, 05 §4 `fathom-device`) and, to `restore`, the anchor: neither is read from here,
 * and the chain is only seeds that the anchor judges. The manifest is marked `local`, so restore gives no exporter notice (there is
 * no exporting device). Nothing is written. Throws if the database holds no family (nothing to re-key).
 * The result is deterministic for an unchanged database, so a re-key interrupted and rebuilt resumes (`hash`).
 * Every blob is read and hashed once here, one at a time: one whose bytes don't match its name, on a second read too, is treated as not held: left out of the names, the count and the hash, and counted
 * in `leftOut`, so one bad photo doesn't stop a re-key. A read that fails throws. A blob held beside its own barrier row is carried with the row: with no keys here, nothing can say whether a fact still names it (`gather`), and the new profile's own exports settle it. The blobs are read again from `store` one at a time as they are iterated, so the store must stay open while they are.
 */
export async function contentsFromStoreLazily(args: { store: Store; person: string; familyId: string; device: string; app?: string }): Promise<LocalContents> {
  const { store, person, familyId, device } = args;
  if (!HEX32.test(familyId)) throw new Error('contentsFromStore: the family id must be 32 lowercase hex');
  // Existence only: the value is sealed and is not opened here.
  if ((await store.meta(META.familyId)) === null) throw new Error('contentsFromStore: the database holds no family');
  const g = await gather({ store, person, familyId, app: args.app ?? 'fathom-local', created: null, records: [] });
  const names: string[] = [];
  const leftOut: string[] = [];
  for (const name of g.blobHashes) (await blobIsSound(store, name, 'contentsFromStore: a blob went while it was being read') ? names : leftOut).push(name);
  const manifest: Manifest = { ...g.manifest, local: true, blobs: names.length };
  const blobs: LazyBlobs = {
    size: names.length,
    keys: () => names,
    async *[Symbol.asyncIterator]() {
      for (const name of names) {
        const b = await store.blob(name);
        if (!b) throw new Error('contentsFromStore: a blob went while it was being read');
        yield [name, b.bytes] as const;
      }
    },
  };
  // spec 05 §4: the meta lock counts only if the device the registry records made it. Anyone who can write to the database can plant a lock
  // from a key of their own (NIP-44 to an identity needs only its pubkey) with a rolled-back chain sealed under it; they cannot make it from this device's key.
  const lock = await store.meta(META.metaLock);
  const localMeta = lock !== null && metaLockFrom(lock) === device ? { lock, records: await store.meta(META.records), device } : undefined;
  // spec 05 §9 Local contents: the hash covers only what the data determines (family id, person, record wires, barrier rows,
  // every event line, every kept blob's hash, the meta lock and sealed records as stored), never `format`, `app` or `coverage`, so an app update between a crash and the resume keeps it.
  const { familyId: fam, person: who, records, deleted, deletedBlobs } = manifest;
  // The bytes are those of one `JSON.stringify` of `{ familyId, person, records, deleted, deletedBlobs, events, blobs, localMeta? }`, fed in pieces so the event text never has to fit in one string.
  const str = JSON.stringify;
  const digest = (blobNames: readonly string[]): string => {
    const hasher = sha256.create();
    const feed = (text: string): void => void hasher.update(utf8(text));
    feed(`{"familyId":${str(fam)},"person":${str(who)},"records":${str(records)},"deleted":${str(deleted)},"deletedBlobs":${str(deletedBlobs)},"events":[`);
    g.lines.forEach((line, i) => feed(i === 0 ? str(line) : `,${str(line)}`));
    feed(`],"blobs":${str(blobNames)}${localMeta ? `,"localMeta":${str(localMeta)}` : ''}}`);
    return toHex(hasher.digest());
  };
  const hash = digest(names);
  return { manifest, events: g.lines, blobs, records: g.records, hash, heldHash: leftOut.length === 0 ? hash : digest(g.blobHashes), leftOut, from: null, ...(localMeta ? { localMeta } : {}) };
}

/**
 * What this profile holds, as a hash (spec 05 §9, automatic backup "on change"): the record chain, the barrier rows and the names of every event and blob. It changes when an export of the
 * store would hold something else. Nothing is read but keys and event text, and no blob's bytes.
 */
export async function contentsFingerprint(args: { store: Store; keyStore: KeyStore; person: string; familyId: string }): Promise<string> {
  const g = await gather({ store: args.store, keyStore: args.keyStore, person: args.person, familyId: args.familyId, app: '', created: 0 });
  const hasher = sha256.create();
  const { records, deleted, deletedBlobs } = g.manifest;
  hasher.update(utf8(JSON.stringify({ records, deleted, deletedBlobs, blobs: g.blobHashes })));
  for (const line of g.lines) hasher.update(utf8(line)).update(Uint8Array.of(10));
  return toHex(hasher.digest());
}

/** `contentsFromStoreLazily` with the blobs gathered into a map. For small databases and tests; the re-key reads them lazily. */
export async function contentsFromStore(args: { store: Store; person: string; familyId: string; device: string; app?: string }): Promise<LocalContents<Map<string, Uint8Array>>> {
  const lazy = await contentsFromStoreLazily(args);
  const blobs = new Map<string, Uint8Array>();
  for await (const [name, bytes] of lazy.blobs) blobs.set(name, bytes);
  return { ...lazy, blobs };
}
