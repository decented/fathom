import { hasDeviceSetupReservation } from './device-db';
import { readOrdinaryProfile } from './device-setup-profile-gate';
import * as nip44 from 'nostr-tools/nip44';
import {
  type BlobEntries,
  bytesSource,
  type Clock,
  type ClientKey,
  type DeviceKey,
  type ExportContents,
  type ExportSink,
  type ExportSource,
  type ExportWritten,
  type Fathom,
  type FamilyRecord,
  HEX32,
  HEX64,
  type IdentitySigner,
  type Locks,
  META,
  mediaRefs,
  newerExport,
  openExportSource,
  type OpenedExport,
  openFathom,
  parseBatch,
  readFactHeader,
  readFactTags,
  parseFamilyRecord,
  readExportHeader,
  readExportHeaderFrom,
  restore,
  restoreIncomplete,
  type Rng,
  type Snapshot,
  type Store,
  writeExportTo,
} from '../core';
import { removedHere } from '../core/bindings/signer-only';
import { deviceItemId } from '../core/facts/fields';
import { boundItself, liveDevices } from '../core/pipeline/standing-cut';
import { holdsRootOf } from '../core/keys/device-root';
import { rootsMissing } from './identity-inbox';
import { verifySignedEvent } from '../core/events/event';
import { KIND_REMOVAL_NOTICE } from '../core/events/notice-shape';
import { leavingConnection } from './leaving-connection';
import { abortable, CorruptSetup, type Disconnect, readSetup, shortNpub } from './first-run';
import { ask, signAndSaveVersion, Stop } from './child-profile';
import { addChildStatus } from './family';
import { childDevicesBoundBy, childrenLeft, type ChildrenLeft, readSeenKids, readTell, seenToo, staysInUse, toTell, unreadChildren } from './child-devices';
import { signStaying, stayingRemoved } from './stays-removed';
import { type DeviceDb, lastExportKey, RESTORE_RECOVER_ID, restoreRecoverKey, restoreSeenKey, restoreTellKey, setupSeq } from './device-db';
import { CATCH_UP_PROGRESS_NAME, readDeviceKey, readSignerConnection, REKEY_LIST_NAME, usingClientKey, writerLockName } from './key-names';
import { listingContent, sealedSlot } from './list-device';
import { type ProfileRow, recordRole, removeProfile, restoredRole, syncLabels, updateSetup } from './profiles';
export { restoredRole } from './profiles';
import { readStanding, rekeyOf } from './rekey-state';
import { type KidsNamed, type RestoreWait, WAIT_PREFIX } from './restore-wait';
import { devices } from '../views/people';
import { groundOf } from './device-removal';
import { nextRootFirst } from './roots-after-restore';
import { currentRootOf, newestEpochOf } from './tier-rotation';
export type { RestoreWait } from './restore-wait';
import { RECONNECT_MS, type PendingOutcome, type ProfileSession } from './runtime';
import type { SessionHost, SessionKeyStore, SessionSigner } from './runtime-ports';
import type { RestoreReading } from './runtime-outbox';
import { createSignerLane } from './signer-lane';

// Export, restore and the recovery that follows a restore (spec 05 §9; 02 §2; 01 §4 "Resuming, in detail"; M2 plan Task 20).
//
// Export (`makeExportTo`): the file is written to a target as it is made, from the open session's store with the accepted record chain from `meta`, then read back from the
// target (the header, the recipients, every chunk, the pack and its counts) before anyone is told it is saved. It is refused while an add-a-child is unfinished (its vault's root locks are stored only once the record lists the vault).
//
// Restore (`restoreFromFile`): the profile is the one the sign-in made and the person called "used before: yes" (state `usedBefore`, no family data). The export key is
// decrypted ONCE per run (`openExportSource`) and held, with the manifest and event lines, for every resumed `restore` call, which read the blobs from the file one at a time; it is zeroed when the
// run ends (05 §9: decrypt once; after a reload the file is picked and opened again, because the opened contents are never kept on disk). The trust anchor never comes from the file alone (05 §9, plan decision 10): it is the person's own
// identity when the file's family record names them as managing guardian; otherwise the screen shows the managing guardian the file names (name and short npub) and the
// restore goes on only once the person confirms.
//   Progress is `setup.restore` on the (still `usedBefore`) row, written compare-and-set: `importing` before the first store write (the file's hash, family id, anchor
//   and the exporting device), `imported` once every root lock is settled. The registry row's `familyId` and `anchor` are NOT written until the end: a row with a family id
//   cannot be removed (first-run.ts `removalVerdict`), and Remove stays offered until a restore has brought family data in (01 §4), which `removeSetup` judges from the store.
//   At the end, with the new device bound to nobody yet, the exporting device is kept for recovery in the device settings (`restoreRecoverKey`), and the profile's setup becomes `done`
//   (with its family id, anchor, role, name and colour) in one write.
// While the note is set the session says it is finishing the restore and the app holds new saves (`SessionState.finishingRestore`; 01 §4 "Resuming, in detail").
// Recovery (`resumeRecovery`): the open session registers it as pending work, so the scheduler retries it on every trigger until it is ok (03 §3): the closing batch over
//   the exporting device's remaining facts, the identity's removal of that device, the self-binding, and, for the managing guardian, the record version that lists the new
//   device (02 §2: the recovery is the confirmation). Any other member's new device is listed by the managing guardian's profile (list-device.ts). Another live device of
//   the person, listed or not, is asked about right before core's recovery, which removes every one: they still have it, and give the restore up while nothing is authored (`abandonRestore`),
//   or don't, and it is removed too. Where the record comes to list one afterwards that the identity hasn't removed, this device counts for nobody until it is: the recovery is taken up again (`recoverAgain`).

/** spec 05 §9 / plan Task 20: a browser or the Android app keeps the file it is building until the save, so a library bigger than this is warned about there. */
export const EXPORT_WARN_BYTES = 500 * 1024 * 1024;

const nameOf = (e: unknown): string => (e instanceof Error ? e.name : '');
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

// ---- export ----------------------------------------------------------------------------------------------------------------------------

export interface ExportDeps {
  clock: Clock;
  rng: Rng;
  /** Written in the manifest, e.g. `fathom 0.0.0` (the app layer cannot read the build's version). */
  app: string;
}

export type ExportRefusal =
  /** A child's profile never exports: the file's header goes to guardians and adults only (05 §9). */
  | 'child'
  /** An add-a-child is unfinished (01 §5; plan Task 9 re-check). */
  | 'add-child-unfinished'
  | 'no-family'
  /** The file was built but did not read back as an export of this device for this person. */
  | 'unverified'
  | 'failed';

export type ExportResult = { ok: true; bytes: Uint8Array; large: boolean; damaged: number } | { ok: false; reason: ExportRefusal };

/** Whether `bytes` read back as an export this device made for this person (05 §9 "reads the result back and verifies it"): a well-formed header, the right exporter, a key for the person. */
export function verifyExport(bytes: Uint8Array, device: string, person: string): boolean {
  const header = readExportHeader(bytes);
  if (header === null || header.from !== device || !header.keys.some((k) => k.p === person)) return false;
  // The body follows the header: a file the length of its own header carries nothing.
  return bytes.length > 8 + 4 + JSON.stringify(header).length;
}

/** The device opening what it wrapped for the person: the wrap opens with the same shared secret, so no signer is asked. */
function deviceOpener(device: DeviceKey, person: string): IdentitySigner {
  return {
    pubkey: person,
    signEvent: () => Promise.reject(new Error('read-back signs nothing')),
    nip44: {
      encrypt: () => Promise.reject(new Error('read-back encrypts nothing')),
      decrypt: (_peer, ciphertext) => Promise.resolve(nip44.decrypt(ciphertext, nip44.getConversationKey(device.secretKey, person))),
    },
  };
}

/**
 * The whole read-back (05 §9 "reads the result back and verifies it"), a chunk at a time, keeping nothing: the export key is opened with the device's own key, every chunk is
 * decrypted (a truncated or garbled body fails its authentication tag), and the pack is read strictly. The counts it found, or null. The header must name this device and carry a key for the person.
 */
async function readBackCounts(source: ExportSource, device: DeviceKey, person: string): Promise<{ events: number; blobs: number } | null> {
  const header = await readExportHeaderFrom(source);
  if (header === null || header.from !== device.pubkey || !header.keys.some((k) => k.p === person)) return null;
  const opened = await openExportSource(source, deviceOpener(device, person), { keepLines: false });
  if (opened === null || 'signerError' in opened) return null;
  opened.close();
  return { events: opened.manifest.events, blobs: opened.blobs.size };
}

/** The read-back of bytes, against what the store holds: the events and blobs read back are as many as it has. For tests only: it is false for a store holding a damaged blob, which the file leaves out (the app uses `readBackWritten`). */
export async function readBackExport(bytes: Uint8Array, store: Store, device: DeviceKey, person: string): Promise<boolean> {
  const found = await readBackCounts(bytesSource(bytes), device, person);
  if (found === null) return false;
  const all = await store.readAll();
  const ids = new Set([...all.events.filter((r) => r.kind !== KIND_REMOVAL_NOTICE), ...all.parked].map((r) => r.id));
  return found.events === ids.size && found.blobs === all.blobHashes.length;
}

/** The read-back of a file just written, against what the writer says it put in: what the store has received since belongs to the next file. */
export async function readBackWritten(source: ExportSource, written: Pick<ExportWritten, 'events' | 'blobs' | 'bytes'>, device: DeviceKey, person: string): Promise<boolean> {
  if (source.size !== written.bytes) return false;
  const found = await readBackCounts(source, device, person);
  return found !== null && found.events === written.events && found.blobs === written.blobs;
}

/**
 * Approximate contents of this profile for the large-file warning (05 §9). The device's
 * storage estimate covers other profiles too and may be unavailable. Use the derived sizes
 * here only. The export still reads and verifies each attachment from the actual bytes.
 */
export async function measureContents(store: Store): Promise<number> {
  const all = await store.readAll();
  let bytes = 0;
  const seen = new Set<string>();
  const encoder = new TextEncoder();
  for (const rows of [all.events, all.parked]) {
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      bytes += encoder.encode(r.wire).byteLength + 1;
    }
  }
  // Bound the number of outstanding requests in the IndexedDB transaction.
  const batch = 256;
  for (let start = 0; start < all.blobHashes.length; start += batch) {
    const hashes = all.blobHashes.slice(start, start + batch).sort();
    const sizes = await store.blobMetadata(hashes).catch(() => []);
    if (sizes.length === hashes.length && sizes.every((row, i) => row.sha256 === hashes[i] && Number.isSafeInteger(row.size) && row.size >= 0)) {
      for (const row of sizes) bytes += row.size;
    } else {
      // A missing or damaged index must not prevent a backup. Read this batch one blob at a time.
      for (const hash of hashes) bytes += (await store.blob(hash))?.bytes.byteLength ?? 0;
    }
  }
  return bytes;
}

/** Where an export is written (05 §9): the sink, and the file as written for the read-back. */
export interface ExportTarget {
  sink: ExportSink;
  written(): Promise<ExportSource>;
  /** The whole file is kept in memory until it is saved: the over-500 MB warning applies. */
  inMemory: boolean;
}

export type ExportToResult = { ok: true; bytes: number; large: boolean; written: ExportWritten } | { ok: false; reason: ExportRefusal | 'cancelled' };

/** Why this profile can't export now, if it can't; nothing is written and no target is opened. */
export async function exportRefusal(host: SessionHost): Promise<ExportRefusal | null> {
  if (host.profile.role === 'child') return 'child';
  if ((await addChildStatus(host.keyStore)) !== null) return 'add-child-unfinished';
  return host.fathom().snapshot()?.records.at(-1) ? null : 'no-family';
}

/** The blob names that a fact this session opened still names, whatever its status (spec 05 §7's exception), as the erasure counts them. */
function liveBlobNames(host: SessionHost): Set<string> {
  const names = new Set<string>();
  for (const content of host.fathom().snapshot()?.ledger.openedContent.values() ?? []) for (const name of mediaRefs(content)) names.add(name);
  return names;
}

/**
 * Writes and checks the export of the open profile (spec 05 §9). `open` gives the target only once the profile may export (on the desktop that opens the save dialog), or null when the
 * person cancels. `large` says the file is over 500 MB and is being held in memory, which the screen warns about. A file that fails is the target's to discard.
 */
export async function makeExportTo(host: SessionHost, deps: ExportDeps, open: () => Promise<ExportTarget | null>): Promise<ExportToResult> {
  const refusal = await exportRefusal(host);
  if (refusal !== null) return { ok: false, reason: refusal };
  const record = host.fathom().snapshot()?.records.at(-1);
  if (!record) return { ok: false, reason: 'no-family' };
  const target = await open();
  if (target === null) return { ok: false, reason: 'cancelled' };
  let written: ExportWritten;
  try {
    written = await writeExportTo({ store: host.store, keyStore: host.keyStore, device: host.device, person: host.profile.person, record, app: deps.app, rng: deps.rng, clock: deps.clock, liveBlobs: liveBlobNames(host), sink: target.sink });
  } catch {
    return { ok: false, reason: 'failed' };
  }
  if (!(await target.written().then((source) => readBackWritten(source, written, host.device, host.profile.person)).catch(() => false))) return { ok: false, reason: 'unverified' };
  return { ok: true, bytes: written.bytes, large: target.inMemory && written.bytes > EXPORT_WARN_BYTES, written };
}

/** `makeExportTo` with the file gathered in memory. Nothing is written to disk here. */
export async function makeExport(host: SessionHost, deps: ExportDeps): Promise<ExportResult> {
  const parts: Uint8Array[] = [];
  const whole = (): Uint8Array => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  };
  const made = await makeExportTo(host, deps, () => Promise.resolve({ sink: { write: (b) => void parts.push(b) }, written: () => Promise.resolve(bytesSource(whole())), inMemory: true }));
  if (!made.ok) return made.reason === 'cancelled' ? { ok: false, reason: 'failed' } : { ok: false, reason: made.reason };
  return { ok: true, bytes: whole(), large: made.large, damaged: made.written.damaged };
}

/** Records that the profile has exported now (spec 05 §4 `last-export-at:<profile id>`, read by Today's reminder and the Backup screen). */
export async function noteExported(db: Pick<DeviceDb, 'putSetting'>, clock: Clock, profileId: string): Promise<boolean> {
  try {
    await db.putSetting(lastExportKey(profileId), String(Math.max(0, Math.floor(clock.nowSeconds()))));
    return true;
  } catch {
    // The verified file has already been committed. Only the local reminder may be out of date.
    return false;
  }
}

// ---- restore: progress on the row ------------------------------------------------------------------------------------------------------

export interface RestoreProgress {
  phase: 'importing' | 'imported';
  /** The opened file's hash (`ExportContents.hash`): the restore's own resume marker in the store names the same file. */
  hash: string;
  familyId: string;
  /** The anchor the person confirmed (or their own key). */
  anchor: string;
  /** The exporting device's key (`replaces` for the recovery). */
  from: string;
  /** Blobs in the file that didn't match their names (05 §9), once every event is in: kept here so a reload before the end can still say so. */
  damaged?: number;
  /** The person agreed that they and the other adults don't see each other's entries until sync is on (`confirmApart`). */
  apart?: true;
}

/** The restore progress on a profile row, checked; null for a row with none. Throws `CorruptSetup` for a field that is not what was written. */
export function restoreOf(row: Pick<ProfileRow, 'setup'>): RestoreProgress | null {
  const raw = row.setup;
  if (raw === null || raw === undefined || raw['restore'] === undefined) return null;
  const r = raw['restore'];
  if (raw['state'] !== 'usedBefore' || !isObject(r)) throw new CorruptSetup('restore progress');
  if ((r['phase'] !== 'importing' && r['phase'] !== 'imported') || typeof r['hash'] !== 'string' || !HEX64.test(r['hash'])) throw new CorruptSetup('restore progress');
  if (typeof r['familyId'] !== 'string' || !HEX32.test(r['familyId']) || typeof r['anchor'] !== 'string' || !HEX64.test(r['anchor']) || typeof r['from'] !== 'string' || !HEX64.test(r['from'])) {
    throw new CorruptSetup('restore progress');
  }
  const damaged = r['damaged'];
  if (damaged !== undefined && (typeof damaged !== 'number' || !Number.isSafeInteger(damaged) || damaged <= 0)) throw new CorruptSetup('restore progress');
  return { phase: r['phase'], hash: r['hash'], familyId: r['familyId'], anchor: r['anchor'], from: r['from'], ...(damaged !== undefined ? { damaged } : {}), ...(r['apart'] === true ? { apart: true as const } : {}) };
}

// ---- restore ---------------------------------------------------------------------------------------------------------------------------

/** The managing guardian a file names, shown to the person when it is not them (spec 05 §9). */
export interface AnchorChoice {
  managing: string;
  /** The name the file's record gives them, or null if it lists none. */
  name: string | null;
  shortNpub: string;
}

export interface RestoreProgressInfo {
  phase: 'opening' | 'importing' | 'finishing';
  /** Event lines in the file, and blobs. */
  total: number;
  blobs: number;
  /** Events and blobs stored by this run so far. */
  imported: number;
  /** Root locks not yet settled; null until the first call has answered. */
  remainingLocks: number | null;
}

export interface RestorePorts {
  db: DeviceDb;
  locks: Locks;
  clock: Clock;
  rng: Rng;
  keyStoreFor(profileId: string): SessionKeyStore;
  openStore(devicePubkey: string): Promise<Store>;
  deleteStore(devicePubkey: string): Promise<void>;
  /** Reconnects with the stored `bunker://` URI and its session key (spec 01 §2); `timeoutMs` bounds the handshake. */
  reconnectSigner(args: { client: ClientKey; bunkerUri: string; timeoutMs: number }): Promise<SessionSigner>;
  /** Connects a stored NIP-55 link, the Android signer on this phone (spec 01 §2). Absent in a build with none. */
  connectNip55?(args: { person: string }): Promise<SessionSigner>;
  /** A test seam: called at a few points (`after-restore-call`, `after-persist:imported`, ...); a throw simulates a crash there. */
  checkpoint?(point: string): void | Promise<void>;
  onError?(error: unknown): void;
}

/** What the person is shown before anything of a backup is stored (spec 05 §9). `at`: the date the file carries, or (`from: 'newest'`) its newest entry's, in seconds; null when neither can be read. */
export interface BackupShown { at: number | null; from: 'file' | 'newest'; /** The file's family keeps its data on this device only: later work is not looked for on any relay. */ deviceOnly: boolean }

/** The other adults of a family that has sync off, whose sight of the person's entries, and the person's of theirs, ends with a new device key (spec 02 §2 "Two adults without sync"). `managing`: whether the person manages the family. */
export interface Apart { names: string[]; managing: boolean }
/** Null with sync, where the new device is sent keys and sends its own, and where there is no other adult. */
export function apartFrom(record: Pick<FamilyRecord, 'storage' | 'guardians' | 'managing'>, person: string): Apart | null {
  const names = record.guardians.filter((g) => g.pubkey !== person).map((g) => g.name);
  return record.storage.mode !== 1 || names.length === 0 ? null : { names, managing: record.managing === person };
}

export interface RestoreHooks {
  /** Shown before the first store write: how old the backup is, and that work after it may be affected. Resolves false when the person stops. Absent: nothing is shown. */
  confirmBackup?(shown: BackupShown, signal: AbortSignal): Promise<boolean>;
  /** Asked before the first store write where the file's family has sync off and another adult: who no longer sees what. Resolves false when the person stops. Absent: asked before the first signature instead. */
  confirmApart?(apart: Apart, signal: AbortSignal): Promise<boolean>;
  /** Asked when the managing guardian the file names is not the person; resolves false when the person declines (or the signal aborts). */
  confirmAnchor(choice: AnchorChoice, signal: AbortSignal): Promise<boolean>;
  onProgress?(p: RestoreProgressInfo): void;
  signal?: AbortSignal;
  /** The new device's label and platform (the `device` fact, spec 06 §4). */
  deviceLabel?: string;
  platform?: string;
  /** Most root locks opened per `restore` call (default: core's). */
  budget?: number;
}

export type RestoreReason =
  /** The profile is the new row of a forgotten-lock re-key: it is continued on the re-key screen, never restored into (plan Task 20). */
  | 'rekey-under-way'
  | 'no-profile'
  /** Its setup is not "used before: yes" (it is finished, or still being set up). */
  | 'not-restorable'
  | 'open-elsewhere'
  | 'no-signer'
  | 'cannot-open'
  | 'not-empty'
  | 'family-mismatch'
  | 'no-family-record'
  /** The person is not a guardian or adult of the family in the file. */
  | 'not-a-member'
  /** The person did not confirm the managing guardian the file names. */
  | 'declined'
  /** The person saw how old the backup is and stopped; nothing was stored. */
  | 'stopped'
  /** The record lists another live device of the person: the add-a-device flow is used (02 §2). */
  /** The signer is asleep, unreachable or timed out, or the run was aborted: nothing is lost, call again (spec 03 §3). */
  | 'waiting'
  /** The signer is not the profile's person. */
  | 'different-identity'
  | 'refused';

/** `damaged`: photos and recordings in the file that couldn't be restored (05 §9); the person is told how many. */
export type RestoreOutcome = { ok: true; profile: ProfileRow; damaged: number } | { ok: false; reason: RestoreReason; detail?: string };

class Halt extends Error {
  constructor(readonly outcome: RestoreOutcome) {
    super('restore stopped');
  }
}
const halt = (reason: RestoreReason, detail?: string): never => {
  throw new Halt({ ok: false, reason, ...(detail !== undefined ? { detail } : {}) });
};

/** A read of the file itself that threw (the drive went away, a share dropped): not a damaged file and not a program fault. The person is told to try again, or to copy the file elsewhere (spec 05 §9). */
class ReadFailed extends Error {
  override name = 'ReadFailed';
}

/** The file as the restore reads it: an error thrown by a read (other than the run being aborted) is a `ReadFailed`, whichever step was reading. */
function guardedSource(src: ExportSource): ExportSource {
  return {
    size: src.size,
    read: async (offset, length) => {
      try {
        return await src.read(offset, length);
      } catch (e) {
        const n = nameOf(e);
        if (n === 'AbortError' || n === 'TimeoutError') throw e;
        throw new ReadFailed('the file could not be read', { cause: e });
      }
    },
  };
}

/** A bound on the restore loop; the same locks left three calls running is `locks-stuck` (05 §9: junk wraps slow a restore, never stop it). */
const RESTORE_CALLS = 10_000;

/** The file's family record(s) the restore reads the anchor and the role from: verified events of the manifest's family, parsed, newest version first. Seeds only: the anchor decides which count. */
function seedRecords(contents: Pick<ExportContents<BlobEntries>, 'manifest' | 'records'>): FamilyRecord[] {
  const out: FamilyRecord[] = [];
  for (const ev of contents.records) {
    const rec = parseFamilyRecord(ev);
    if (rec && rec.familyId === contents.manifest.familyId) out.push(rec);
  }
  return out.sort((a, b) => b.version - a.version || (a.eventId < b.eventId ? -1 : 1));
}

/** Which anchor the file asks the person to accept (05 §9, decision 10): their own key when a record of the file names them managing guardian, else the managing guardian of the newest record. */
export function anchorOf(seeds: readonly FamilyRecord[], person: string): { anchor: string; self: boolean } | null {
  if (seeds.length === 0) return null;
  if (seeds.some((r) => r.managing === person)) return { anchor: person, self: true };
  return { anchor: seeds[0]!.managing, self: false };
}

/**
 * Restores the export `file` into the profile `rowRef` (state `usedBefore`, no family data yet), from where an earlier run stopped, until the profile's setup is `done`
 * or it must wait. See the header comment. Every call goes as far as it can: `waiting` and `refused` leave everything where it was, and the same call again (the person
 * picks the file again after a reload) carries on. Never writes the registry row's family id before the end. Takes the profile's writer lock for the run.
 */
export async function restoreFromFile(rowRef: Pick<ProfileRow, 'id'>, file: Uint8Array | ExportSource, ports: RestorePorts, hooks: RestoreHooks): Promise<RestoreOutcome> {
  const signal = hooks.signal ?? new AbortController().signal;
  try {
    return await go(rowRef.id, file instanceof Uint8Array ? bytesSource(file) : guardedSource(file), ports, hooks, signal);
  } catch (e) {
    if (e instanceof Halt) return e.outcome;
    const name = nameOf(e);
    if (name === 'ReadFailed') {
      reportOnce(ports, e);
      return { ok: false, reason: 'refused', detail: 'read-failed' };
    }
    if (signal.aborted || name === 'AbortError' || name === 'TimeoutError' || name === 'SignerUnavailable') return { ok: false, reason: 'waiting' };
    if (name === 'SignerRejected') return { ok: false, reason: 'refused', detail: 'signer-refused' };
    // Spec 15 §4: a wrapping image with bad bytes reads as a lost key.
    if (name === 'CorruptSetup' || name === 'Corrupt' || name === 'KeyLost') return { ok: false, reason: 'refused', detail: 'corrupt-setup' };
    reportOnce(ports, e);
    return { ok: false, reason: 'refused', detail: 'setup-problem' };
  }
}

function reportOnce(ports: Pick<RestorePorts, 'onError'>, e: unknown): void {
  try {
    ports.onError?.(e);
  } catch {
    // reporting must not turn a stop into a loop
  }
}

/** A route can close while the native or relay signer is still connecting. Retire a signer whose connection wins after that close. */
async function restoreSigner(start: () => Promise<SessionSigner>, signal: AbortSignal): Promise<SessionSigner> {
  signal.throwIfAborted();
  const attempt = start();
  try {
    const signer = await abortable(attempt, signal);
    signal.throwIfAborted();
    return signer;
  } catch (error) {
    if (signal.aborted) void attempt.then(late => late.close?.()).catch(() => undefined);
    throw error;
  }
}

async function go(id: string, file: ExportSource, ports: RestorePorts, hooks: RestoreHooks, signal: AbortSignal): Promise<RestoreOutcome> {
  const { db } = ports;
  const row = await db.profile(id);
  if (!row) return { ok: false, reason: 'no-profile' };
  if (hasDeviceSetupReservation(row)) return { ok: false, reason: 'not-restorable' };
  // plan Task 20: a row that is the new profile of a re-key never takes a file restore.
  if (rekeyOf(row) !== null) return { ok: false, reason: 'rekey-under-way' };
  if (readSetup(row)?.state !== 'usedBefore') return { ok: false, reason: 'not-restorable' };
  // The file is needed until every event is in (phase `imported` uses nothing from it, so a file lost in that small window does not strand the person).
  const importing = restoreOf(row)?.phase !== 'imported';
  // spec 05 §9: a read that fails is not a damaged file. It is said as a stop that can be tried again, and nothing is destroyed.
  let header: ReturnType<typeof readExportHeader>;
  try {
    header = await readExportHeaderFrom(file);
  } catch (e) {
    if (importing) {
      reportOnce(ports, e);
      return { ok: false, reason: 'refused', detail: 'read-failed' };
    }
    header = null;
  }
  if (header === null && importing) return { ok: false, reason: 'cannot-open', ...((await newerExport(file)) ? { detail: 'newer' } : {}) };

  // spec 05 §4 one writer: `openFathom` below takes the profile's writer lock, and a session that cannot (another tab holds it) is `open-elsewhere`.
  const kc = ports.keyStoreFor(row.id);
  let device: DeviceKey | null = null;
  let signer: SessionSigner | null = null;
  let store: Store | null = null;
  let fathom: Fathom | null = null;
  let lane: ReturnType<typeof createSignerLane> | null = null;
  try {
    // A new profile from sign-in is in grace mode; a profile that has a lock cannot be restored into (it has had a first run's lock set).
    if (!(await kc.unlockGrace())) return { ok: false, reason: 'refused', detail: 'locked' };
    await readOrdinaryProfile(db, row);
    device = await readDeviceKey(kc);
    if (device === null || device.pubkey !== row.device) return { ok: false, reason: 'refused', detail: 'no-device-key' };
    const connection = await readSignerConnection(kc);
    if (connection.kind === 'nip55') {
      if (connection.person !== row.person) return { ok: false, reason: 'different-identity' };
      const connect = ports.connectNip55;
      if (connect === undefined) return { ok: false, reason: 'no-signer' };
      try {
        signer = await restoreSigner(async () => {
          await readOrdinaryProfile(db, row);
          signal.throwIfAborted();
          return connect({ person: connection.person });
        }, signal);
      } catch (e) {
        if ((e as { trouble?: unknown } | null)?.trouble === 'other-key') return { ok: false, reason: 'different-identity' };
        throw e;
      }
    } else {
      if (connection.kind !== 'connected') return { ok: false, reason: 'no-signer' };
      signer = await restoreSigner(() => usingClientKey(connection.client, async (client) => {
        await readOrdinaryProfile(db, row);
        signal.throwIfAborted();
        return ports.reconnectSigner({ client, bunkerUri: connection.bunkerUri, timeoutMs: RECONNECT_MS });
      }), signal);
    }
    signal.throwIfAborted();
    if (signer.pubkey !== row.person) return { ok: false, reason: 'different-identity' };
    // The person chose this file, so opening it may open My Signet (01 §2).
    signer.allowOneScreen?.();
    const current = signer;
    lane = createSignerLane(() => current);
    const proxy = lane.proxy(row.person);
    const onAbort = (): void => proxy.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      store = await ports.openStore(device.pubkey);
      fathom = await openFathom({ checkProfileOpening: async () => { await readOrdinaryProfile(db, row); }, store, keyStore: kc, locks: ports.locks, clock: ports.clock, rng: ports.rng, device, person: row.person, signer: null });
      if (!fathom.writable) return { ok: false, reason: 'open-elsewhere' };
      return await run({ ports, hooks, signal, id, row, file, header, proxy, store, fathom, kc, device });
    } finally {
      signal.removeEventListener('abort', onAbort);
      proxy.abort();
    }
  } finally {
    lane?.close();
    try {
      await fathom?.close();
      await store?.close();
    } catch {
      // closing is best effort; the progress is on disk
    }
    try {
      await signer?.close?.();
    } catch {
      // the signer is gone either way
    }
    device?.secretKey.fill(0);
    kc.lock();
  }
}

interface Run {
  ports: RestorePorts;
  hooks: RestoreHooks;
  signal: AbortSignal;
  id: string;
  row: ProfileRow;
  file: ExportSource;
  header: ReturnType<typeof readExportHeader>;
  proxy: IdentitySigner;
  store: Store;
  fathom: Fathom;
  kc: SessionKeyStore;
  device: DeviceKey;
}

/** Writes the restore progress compare-and-set against the `seq` last read. */
async function writeProgress(r: Run, restoreProgress: RestoreProgress): Promise<ProfileRow> {
  const fresh = (await r.ports.db.profile(r.id))!;
  const seq = setupSeq(fresh.setup);
  if (seq === null) throw new CorruptSetup('restore counter');
  const res = await updateSetup(r.ports.db, r.id, seq, { setup: { v: 1, seq: seq + 1, state: 'usedBefore', restore: { ...restoreProgress } } });
  if (!res.ok) {
    if (res.reason === 'conflict') throw Object.assign(new Error('restore: the saved progress changed under this step'), { name: 'SetupConflict' });
    return halt('no-profile');
  }
  return res.row;
}

async function run(r: Run): Promise<RestoreOutcome> {
  const { ports, hooks, signal } = r;
  let progress = restoreOf(r.row);
  const report = (p: Omit<RestoreProgressInfo, 'total' | 'blobs'> & { total?: number; blobs?: number }): void => hooks.onProgress?.({ total: 0, blobs: 0, ...p });

  if (progress?.phase !== 'imported') {
    report({ phase: 'opening', imported: 0, remainingLocks: null });
    // spec 05 §9: decrypt once. The signer is asked for the export key here and nowhere else in this run.
    // The whole file is read and checked here; if the wait is abandoned, what comes back late is closed so the key does not linger.
    let newer = false;
    const opening = openExportSource(r.file, r.proxy, { signal, onNewer: () => (newer = true) });
    const opened = await ask(opening, signal).catch((e: unknown) => {
      void opening.then((late) => { if (late && 'close' in late) late.close(); }, () => undefined);
      throw e;
    });
    if (opened && 'signerError' in opened) return halt('waiting');
    if (!opened) return halt('cannot-open', newer ? 'newer' : undefined);
    try {
      progress = await importOpened(r, opened, progress, report);
    } finally {
      opened.close();
    }
  }
  report({ phase: 'finishing', imported: 0, remainingLocks: 0 });
  return finish(r, progress!);
}

/** How many of the file's blobs a finished import didn't store: names neither held nor barred, the same as its last call counted (spec 05 §9). */
async function unrestorable(store: Store, contents: OpenedExport): Promise<number> {
  const names = [...contents.blobs.keys()];
  const held = await store.blobsHeld(names);
  const barred = new Set((await store.deletedRows()).filter((d) => d.type === 'blob').map((d) => d.id));
  return names.filter((n) => !held.has(n) && !barred.has(n)).length;
}

/** The backup's date for the person: the manifest's, else the newest entry's (spec 05 §9). */
export function backupShown(contents: Pick<OpenedExport, 'manifest' | 'events'>, latest: Pick<FamilyRecord, 'storage'>): BackupShown {
  const deviceOnly = latest.storage.mode === 1;
  if (contents.manifest.created > 0) return { at: contents.manifest.created, from: 'file', deviceOnly };
  let at: number | null = null;
  for (const line of contents.events) {
    try {
      const made = (JSON.parse(typeof line === 'string' ? line : (line as { wire: string }).wire) as { created_at?: unknown }).created_at;
      if (typeof made === 'number' && Number.isSafeInteger(made)) at = Math.max(at ?? 0, made);
    } catch { /* A line that can't be read has no date; the restore itself judges it. */ }
  }
  return { at, from: 'newest', deviceOnly };
}

/** The file opened (spec 05 §9): checks whose it is, then restores it call by call until every root lock is settled. Stops by `halt`; gives the progress at `imported`. */
async function importOpened(r: Run, contents: OpenedExport, begun: RestoreProgress | null, report: (p: Omit<RestoreProgressInfo, 'total' | 'blobs'> & { total?: number; blobs?: number }) => void): Promise<RestoreProgress> {
  const { ports, hooks, signal } = r;
  let progress = begun;
  {
    const total = contents.events.length;
    const blobs = contents.blobs.size;
    if (progress !== null && progress.hash !== contents.hash) {
      // An earlier run began another file: this one cannot be restored over it (core's marker would say the same: the store is not empty).
      return halt('not-empty');
    }
    const familyId = contents.manifest.familyId;
    const seeds = seedRecords(contents);
    const latest = seeds[0];
    if (!latest) return halt('no-family-record');
    if (recordRole(latest, r.row.person) !== 'guardian') return halt('not-a-member');
    if (progress === null && hooks.confirmBackup && !(await ask(hooks.confirmBackup(backupShown(contents, latest), signal), signal))) return halt('stopped');
    const apart = progress === null ? apartFrom(latest, r.row.person) : null;
    if (apart !== null && hooks.confirmApart && !(await ask(hooks.confirmApart(apart, signal), signal))) return halt('stopped');
    let anchor: string;
    if (progress !== null) anchor = progress.anchor; // already confirmed by this person on an earlier run of this very file
    else {
      const pick = anchorOf(seeds, r.row.person)!;
      if (!pick.self) {
        // spec 05 §9: the trust anchor never comes from the file alone.
        const name = seeds.flatMap((s) => s.guardians).find((g) => g.pubkey === pick.anchor)?.name ?? null;
        const yes = await ask(hooks.confirmAnchor({ managing: pick.anchor, name, shortNpub: shortNpub(pick.anchor) }, signal), signal);
        if (!yes) return halt('declined');
      }
      anchor = pick.anchor;
    }
    if (r.row.familyId !== undefined && r.row.familyId !== familyId) return halt('family-mismatch');
    const from = contents.from ?? r.header?.from;
    if (from === undefined) return halt('cannot-open');
    if (progress === null) {
      // Written before the first store write: a reload finds which file this restore is of and who was confirmed.
      progress = { phase: 'importing', hash: contents.hash, familyId, anchor, from, ...(apart !== null && hooks.confirmApart ? { apart: true as const } : {}) };
      r.row = await writeProgress(r, progress);
    }
    await ports.checkpoint?.('after-persist:importing');
    // spec 05 §6 (task 12a): the paged catch-up's cursors describe what the store held before; the restored store starts its catch-up afresh.
    await r.kc.delete(CATCH_UP_PROGRESS_NAME);

    let imported = 0;
    let damaged = 0;
    let left = -1;
    let same = 0, settled = false;
    for (let i = 0; i < RESTORE_CALLS; i++) {
      report({ phase: 'importing', total, blobs, imported, remainingLocks: left < 0 ? null : left });
      const res = await ask(
        restore({ contents, signer: r.proxy, fathom: r.fathom, store: r.store, anchor, familyId, keyStore: r.kc, ...(hooks.budget !== undefined ? { budget: hooks.budget } : {}) }),
        signal,
      );
      await ports.checkpoint?.('after-restore-call');
      if (!res.ok) {
        if (res.reason === 'waiting-for-signer') return halt('waiting');
        // spec 05 §9: an earlier run of this very file finished, its marker cleared with the last lock, and stopped before it could say so. `progress` was already this file's when this run began, and it goes down before the first store write, so all that's in the store came from it.
        if (res.reason === 'not-empty' && begun !== null && !(await restoreIncomplete(r.store))) {
          damaged = await unrestorable(r.store, contents);
          settled = true;
          break;
        }
        return halt(res.reason);
      }
      imported += res.imported + res.blobs;
      // spec 05 §9: a blob whose bytes don't match its name is skipped and counted; each call reads the file through while one is missing, so the last call's count is the whole of it.
      damaged = res.damaged;
      // Every blob the file carries is stored, damaged or barred (an older build could write a file that bars a blob it carries; the barred one is simply left out). Anything else is a file that did not read through.
      if (res.blobs + res.damaged + res.barred !== blobs) return halt('cannot-open');
      if (res.warning === 'no-family-record') return halt('no-family-record');
      if (res.remainingLocks === 0) { settled = true; break; }
      same = res.remainingLocks === left ? same + 1 : 0;
      left = res.remainingLocks;
      if (same >= 2) return halt('refused', 'locks-stuck');
    }
    // The calls ran out with locks still untried: never taken for every lock settled (that would end the setup with unopened locks, and no way back to it).
    if (!settled) return halt('refused', 'locks-stuck');
    report({ phase: 'importing', total, blobs, imported, remainingLocks: 0 });
    progress = { ...progress, phase: 'imported', ...(damaged > 0 ? { damaged } : {}) };
    r.row = await writeProgress(r, progress);
    await ports.checkpoint?.('after-persist:imported');
  }
  return progress;
}


/** Another device of the person, and whether the record lists it. */
export interface OtherDevice { device: string; listed: boolean }
/**
 * The other devices of the person that a recovery would remove (spec 02 §2 "Another device"), minus `except` (the exporting device and this one): those the newest record lists that nothing has removed,
 * bound here or not, then any other that counts here, the one added last first. The family hasn't confirmed those yet.
 */
export function otherLiveDevices(snap: Snapshot, person: string, except: readonly string[]): OtherDevice[] {
  const inRecord = snap.records.at(-1)?.devices[person] ?? [];
  const listed = inRecord.filter((d) => snap.ledger.devices.get(d)?.by == null && snap.ledger.identityCuts(d, person).length === 0), others = liveDevices(snap, person).filter((d) => !inRecord.includes(d));
  return [...listed.map((device) => ({ device, listed: true })), ...others.map((device) => ({ device, listed: false }))].filter((d) => !except.includes(d.device));
}
/** The unlisted devices asked about by name, the last ones added; of any more only the number is told, once, and those that turn up after that go with them unasked (spec 02 §2). */
export const UNLISTED_NAMED = 8;

/** The end of a restore: the recovery's to-do note, and the profile's setup `done` with its family id, anchor, role, name and colour in one write. */
async function finish(r: Run, p: RestoreProgress): Promise<RestoreOutcome> {
  const { ports } = r;
  const snap: Snapshot | null = r.fathom.snapshot();
  const record = snap?.records.at(-1);
  if (!snap || !record) return halt('no-family-record');
  const person = r.row.person;
  if (recordRole(record, person) !== 'guardian') return halt('not-a-member');
  // Another live device of the person is asked about before the recovery, once the relays are read (`recoverRestored`, spec 02 §2): this file may be older than its removal.
  const label = r.hooks.deviceLabel ?? 'This device';
  const platform = r.hooks.platform ?? 'web';
  // The recovery is noted BEFORE the setup is `done`, so a crash between the two leaves a restore to finish, never a done profile that forgot its recovery.
  await ports.db.putSetting(restoreRecoverKey(r.id), JSON.stringify({ from: p.from, label, platform, ...(p.apart ? { apart: true } : {}) }));
  await ports.checkpoint?.('after-persist:recover-note');
  const fresh = (await ports.db.profile(r.id))!;
  const seq = setupSeq(fresh.setup);
  if (seq === null) throw new CorruptSetup('restore counter');
  const me = [...record.guardians, ...record.children].find((m) => m.pubkey === person)!;
  const res = await updateSetup(ports.db, r.id, seq, {
    familyId: p.familyId,
    anchor: p.anchor,
    role: restoredRole(record),
    name: me.name,
    colour: me.colour,
    // plan Task 20: the profile's setup is `done` after a successful restore.
    setup: { v: 1, seq: seq + 1, state: 'done' },
  });
  if (!res.ok) {
    if (res.reason === 'conflict') throw Object.assign(new Error('restore: the saved progress changed under this step'), { name: 'SetupConflict' });
    return halt('no-profile');
  }
  await syncLabels(ports.db, record);
  await ports.checkpoint?.('after-persist:done');
  return { ok: true, profile: (await ports.db.profile(r.id)) ?? res.row, damaged: p.damaged ?? 0 };
}

// ---- giving a restore up ---------------------------------------------------------------------------------------------------------------

export type AbandonRestoreResult = { ok: true; /** Null when Fathom cannot say which connection is left: the generic reminder. */ disconnect: Disconnect | null } | { ok: false; reason: 'no-profile' | 'not-restoring' | 'too-late' | 'open-elsewhere' };

/**
 * Gives up a restore that asks about another device of the person (or any restore that has authored nothing yet), also from the finishing-restore banner of the open profile once its session is closed: the profile's keys, database and row go, and the person is told to disconnect
 * Fathom in My Signet (17 S10). Refused once the profile has done anything in the family's name (`too-late`), and for a profile whose setup is not "used before: yes".
 * Spec 01 §4 says a setup that has had family data brought in "can only be continued"; this is the one way out of a restore that can never go on (02 §2: the record lists another
 * live device), and it touches nothing the family can see.
 */
export async function abandonRestore(ports: Pick<RestorePorts, 'db' | 'locks' | 'keyStoreFor' | 'openStore' | 'deleteStore'> & Partial<Pick<RestorePorts, 'reconnectSigner'>>, profileId: string): Promise<AbandonRestoreResult> {
  const row = await ports.db.profile(profileId);
  if (!row) return { ok: false, reason: 'no-profile' };
  if (hasDeviceSetupReservation(row)) return { ok: false, reason: 'not-restoring' };
  // A restore is under way while the setup is `usedBefore`, and while a finished one still has its recovery to run (the note `restoreRecoverKey`): spec 01 §4, the
  // question about another device just before recovery offers giving up. The recovery's own work is the line (`too-late` below): nothing authored, nothing queued, no recovery state.
  const state = readSetup(row)?.state;
  const finishing = state === 'done' && (await ports.db.setting(restoreRecoverKey(profileId))) !== null;
  if ((state !== 'usedBefore' && !finishing) || rekeyOf(row) !== null) return { ok: false, reason: 'not-restoring' };
  const held = await ports.locks.tryHold(writerLockName(row.device));
  if (held === null) return { ok: false, reason: 'open-elsewhere' };
  let disconnect: Disconnect | null;
  try {
    await readOrdinaryProfile(ports.db, row);
    const store = await ports.openStore(row.device);
    try {
      if ((await store.events()).some((e) => e.authored) || (await store.meta(META.signQueue)) !== null || (await store.meta(META.recovery)) !== null) return { ok: false, reason: 'too-late' };
    } finally {
      await store.close().catch(() => undefined);
    }
    await readOrdinaryProfile(ports.db, row);
    disconnect = await leavingConnection(ports.keyStoreFor(profileId), row.device, ports.reconnectSigner);
    await ports.keyStoreFor(profileId).destroy().catch((e: unknown) => { if (nameOf(e) !== 'Destroyed') throw e; }); // a repeat after a crash: already gone
    await ports.deleteStore(row.device);
    await removeProfile(ports.db, profileId);
  } finally {
    held.release();
  }
  return { ok: true, disconnect };
}

// ---- recovery after a restore (spec 02 §2, 03 §3) -------------------------------------------------------------------------------------------------

export interface RecoveryPorts {
  db: DeviceDb;
  clock: Clock;
  /** For the next root of the person's own vault, where the restore makes it itself (`nextRootFirst`). */
  rng?: Rng;
  checkpoint?(point: string): void | Promise<void>;
  onError?(error: unknown): void;
}

export interface RecoverNote {
  from: string;
  label: string;
  platform: string;
  /** What the person agreed to go on without (spec 02 §2 "The relays are read before the cut"), optional and only on this device: the relays (their addresses, or `inbox` for the messages to
   * their identity), how many missing items they were told of, that a record or an unlisted device was missing, and that what still arrives may be cut. Kept, so closing the app doesn't undo it. */
  without?: string[];
  missing?: number;
  unsure?: true;
  later?: true;
  /** The root of their own vault that nobody has shown to have, which the person agreed to go on without (04 §6). */
  keys?: string;
  /** The person's other devices they said they no longer have: the recovery removes them too. */
  gone?: string[];
  /** What stays removed through this recovery, and how many items the old device wrote after its own removal, as the person was told (stays-removed.ts). Kept, since once they are signed the ledger
   * doesn't show any longer that they would come back. */
  stay?: { device: string; person: string; cut: string }[];
  hidden?: number;
  /** The children's devices that a replaced device had set up: those the child still uses, and those that go with it, as the person said or was told (spec 02 §2). */
  kidsKept?: string[];
  kidsGone?: string[];
  /** The children of whose vault nothing can be read, as the person was told: a device may have been set up for one of them that can't be seen yet. */
  unseen?: string[];
  /** With sync off, the person agreed that they and the other adults don't see each other's entries until it is on (spec 02 §2 "Two adults without sync"). */
  apart?: true;
}

/** The recovery's to-do note as saved (`restoreRecoverKey`): null when there is none, `'corrupt'` when there is one that is not what `finish` wrote (never read as "no recovery to do"). */
export function readRecoverNote(raw: string | null): RecoverNote | 'corrupt' | null {
  if (raw === null) return null;
  try {
    const n = JSON.parse(raw) as unknown;
    if (!isObject(n) || typeof n['from'] !== 'string' || !HEX64.test(n['from']) || typeof n['label'] !== 'string' || typeof n['platform'] !== 'string') return 'corrupt';
    const without = Array.isArray(n['without']) ? n['without'].filter((x): x is string => typeof x === 'string') : [];
    const missing = typeof n['missing'] === 'number' && Number.isSafeInteger(n['missing']) && n['missing'] > 0 ? n['missing'] : 0;
    const keys = (x: unknown): string[] => (Array.isArray(x) ? x.filter((d): d is string => typeof d === 'string' && HEX64.test(d)) : []);
    const gone = keys(n['gone']), kidsKept = keys(n['kidsKept']), kidsGone = keys(n['kidsGone']), unseen = keys(n['unseen']);
    const stay = readStanding(n['stay']), hidden = typeof n['hidden'] === 'number' && Number.isSafeInteger(n['hidden']) && n['hidden'] > 0 ? n['hidden'] : 0;
    return { from: n['from'], label: n['label'], platform: n['platform'], ...(gone.length > 0 ? { gone } : {}), ...(kidsKept.length > 0 ? { kidsKept } : {}), ...(kidsGone.length > 0 ? { kidsGone } : {}), ...(unseen.length > 0 ? { unseen } : {}), ...(stay.length > 0 ? { stay } : {}), ...(hidden > 0 ? { hidden } : {}), ...(without.length > 0 ? { without } : {}), ...(missing > 0 ? { missing } : {}),
      ...(n['unsure'] === true ? { unsure: true as const } : {}), ...(n['later'] === true ? { later: true as const } : {}), ...(n['apart'] === true ? { apart: true as const } : {}), ...(typeof n['keys'] === 'string' && HEX64.test(n['keys']) ? { keys: n['keys'] } : {}) };
  } catch {
    return 'corrupt';
  }
}


/** Spec 02 §2: after this long with no catch-up pass ended (a silent relay, no network, another window holding it), the wait is said and going on is offered. */
const READING_SAID_AFTER_SEC = 120;
/** Passes read back to back before a relay with ever more pages is named as not finished; it is read on all the same. */
const READING_PASSES = 20;
/** How often the cut is moved on for what arrived while the signer was asked, before the person is asked. */
const MOVES_BEFORE_ASKING = 5;

const refusedFor = (wait: RestoreWait): PendingOutcome => ({ status: 'refused', detail: WAIT_PREFIX + JSON.stringify(wait) });
/** Whether the record lists a device beside this one and the old one that isn't removed here: a phone that may still hold what a relay lost. */
export const othersListed = (snap: Snapshot, except: readonly string[]): boolean => Object.values(snap.records.at(-1)?.devices ?? {}).some((list) => list.some((d) => !except.includes(d) && !removedHere(snap.ledger, d)));

/** The devices of the person this recovery removes: the exporting one, and those the person said they no longer have. */
const lostDevices = (note: RecoverNote): string[] => [...new Set([note.from, ...(note.gone ?? [])])];
/** The children's devices those had set up, by what the person has said (spec 02 §2); `more`: devices of the person that go too. */
async function childrenOf(db: DeviceDb, snap: Snapshot, person: string, note: RecoverNote, more: readonly string[] = []): Promise<ChildrenLeft & { own: string[] }> {
  const own = [...new Set([...lostDevices(note), ...more])].filter((d) => snap.ledger.devices.get(d)?.person === person);
  return { own, ...childrenLeft(snap, person, own, new Set((await db.profiles()).map((p) => p.device)), { kept: note.kidsKept, gone: note.kidsGone }, UNLISTED_NAMED) };
}
/** A child's device as the person is told of it: what it was called when it was set up, and whose it is. */
export function namedKid(snap: Snapshot, device: string): { name: string; device: string; child: string } {
  const person = snap.ledger.devices.get(device)?.person ?? '';
  return { name: addedAs(snap, person, device), device, child: snap.records.at(-1)?.children.find((c) => c.pubkey === person)?.name ?? '' };
}
/** Those told of before the first signature: the last eight by name, or every profile that lived on the old device. */
export const kidsNamed = (snap: Snapshot, tell: readonly string[], lived: boolean): KidsNamed => ({ named: (lived ? tell : tell.slice(0, UNLISTED_NAMED)).map((d) => namedKid(snap, d)), more: lived ? [] : tell.slice(UNLISTED_NAMED), lived });

/**
 * Signs that something the old devices saved isn't here (spec 02 §2). A device counts its facts from 1 without gaps (03 §3), so a counter below the highest one held, or named by a batch of its
 * own, that is neither a fact nor a deleted row is a missing item. What was dropped from the end leaves no sign. `unsure`: a family record later than the accepted ones is held without the one
 * before it, or an old device isn't listed, so no relay is asked for it (05 §6).
 */
export async function missingFrom(host: Pick<SessionHost, 'store'>, snap: Snapshot, devices: readonly string[]): Promise<{ count: number; unsure: boolean }> {
  const all = await host.store.readAll(), deleted = await host.store.deletedRows();
  const counters = new Map(devices.map((d) => [d, new Set<number>()])), top = new Map(devices.map((d) => [d, 0]));
  const note = (d: string, c: number | null | undefined): void => { if (c != null) { counters.get(d)?.add(c); if (counters.has(d)) top.set(d, Math.max(top.get(d)!, c)); } };
  for (const row of all.events) note(row.author, row.c);
  // A parked fact (say, one this device has no key for yet) is held and counted too: its counter is in its clear tags.
  for (const row of all.parked) if (counters.has(row.author)) { const event = verifySignedEvent(JSON.parse(row.wire) as unknown); note(row.author, event && readFactTags(event)?.counter); }
  for (const row of deleted) if (row.type === 'event' && row.author) note(row.author, row.c);
  const head = snap.records.at(-1)!;
  let unsure = false;
  for (const content of snap.ledger.openedContent.values()) {
    if (content.type !== 'batch' && content.type !== 'family') continue;
    const wire = content.set?.[content.type === 'batch' ? 'batch' : 'record'];
    const event = wire === undefined ? null : verifySignedEvent(wire);
    if (event === null) continue;
    if (content.type === 'batch') { const b = parseBatch(event); if (b && counters.has(b.device)) top.set(b.device, Math.max(top.get(b.device)!, b.range[1])); }
    else { const later = parseFamilyRecord(event); if (later && later.familyId === head.familyId && later.version > head.version) unsure = true; }
  }
  let count = 0;
  for (const d of devices) count += top.get(d)! - counters.get(d)!.size;
  const listed = new Set(Object.values(head.devices).flat());
  return { count, unsure: unsure || devices.some((d) => !listed.has(d)) };
}

/**
 * Whether something that was read can't be opened for want of a root this person's own messages would carry (04 §3): the accepted record or a vault's note names one this device lacks, or an old
 * device wrote under one. The other guardian's entries don't count: their key comes to this device from the other phone once the record lists it (05 §6), never in a message to the person.
 */
async function rootNeeded(host: Pick<SessionHost, 'fathom' | 'profile' | 'device' | 'store'>, snap: Snapshot, devices: readonly string[]): Promise<boolean> {
  const f = host.fathom(), record = snap.ledger.record;
  if (await rootsMissing(f, snap, host.device.pubkey)) return true;
  const mine = new Set(record.vaults.filter((v) => holdsRootOf(record, v, host.profile.person)).flatMap((v) => Object.values(v.tiers)));
  return (await host.store.readAll()).parked.some((row) => {
    if (!devices.includes(row.author) || row.reason !== 'no-key') return false;
    const event = verifySignedEvent(JSON.parse(row.wire) as unknown), tier = event && readFactTags(event)?.tierId;
    return !!tier && mine.has(tier);
  });
}

/**
 * The current root of the person's own vault where it isn't here and nobody who counts stands behind it, with the epoch the recovery is stored under instead: the newest of the newest root here (spec 04 §6 "A
 * root nobody stands behind"). The devices this restore or new sign-in removes (`replaced`) don't count. A device of the person's in use that wrote under the root does, also where that can't be opened here: then it has the root, and it is waited for.
 */
export async function nobodysRoot(host: Pick<SessionHost, 'fathom' | 'profile' | 'store'>, snap: Snapshot, replaced: readonly string[]): Promise<{ root: string; under: string } | null> {
  const f = host.fathom(), { person } = host.profile, { ledger } = snap, entry = snap.records.at(-1)?.vaults.find((v) => v.pubkey === person), tier = entry?.tiers['family'];
  if (!entry || tier === undefined) return null;
  const root = currentRootOf(snap, entry), tiers = new Set(Object.values(entry.tiers)), listed = new Set(ledger.record.devices[person] ?? []);
  if (await f.holdsRoot(entry.vaultId, root, true)) return null;
  // Only the person's own devices can have a root of theirs. A child's never does, whatever it wrote here.
  const inUse = (d: string): boolean => !replaced.includes(d) && (ledger.devices.get(d)?.person ?? (listed.has(d) ? person : null)) === person && !removedHere(ledger, d);
  const wroteUnder = async (fp: string): Promise<boolean> => {
    const { events, parked } = await host.store.readAll();
    return [...events, ...parked].some((row) => {
      const event = inUse(row.author) ? verifySignedEvent(JSON.parse(row.wire) as unknown) : null, tags = event && readFactTags(event);
      return tags !== null && tiers.has(tags.tierId) && readFactHeader(event!.content).epochId.endsWith(`-${fp.slice(0, 8)}`);
    });
  };
  const on = await groundOf(f, snap, entry, { replaced, wroteUnder });
  return on === null || on === 'wait' ? null : { root, under: newestEpochOf(snap, entry, tier, on.fp) };
}

/** What a device was called when it was added, also where nothing binds it here; `''` for no name. */
export function addedAs(snap: Snapshot, person: string, device: string): string {
  const row = devices(snap, person).find((d) => d.device === device);
  if (row) return row.label ?? '';
  for (const c of snap.ledger.openedContent.values()) if (c.type === 'device' && c.op === 'create' && c.item === deviceItemId(device) && typeof c.set?.['label'] === 'string') return c.set['label'];
  return '';
}

/** The question about another device of the person (spec 02 §2): what it is called, and the children whose devices it set up, which the recovery removes with it. */
async function askedAbout(db: DeviceDb, snap: Snapshot, person: string, me: string, { device, listed }: OtherDevice, except: readonly string[]): Promise<RestoreWait> {
  const record = snap.records.at(-1)!, here = new Set((await db.profiles()).map((p) => p.device)), theirs = new Set((record.storage.mode === 2 ? [] : childDevicesBoundBy(snap, [device], here)).map((d) => snap.ledger.devices.get(d)!.person));
  // A child without a link to this guardian is asked about on its own afterwards (child-devices.ts). With relays each child's device has its own question.
  const children = record.children.filter((c) => theirs.has(c.pubkey) && c.links.some((l) => l.guardian === person)).map((c) => c.name);
  return { kind: 'device', device, label: addedAs(snap, person, device), children, ...(listed ? {} : { unconfirmed: true as const }), ...(boundItself(snap, me) ? { again: true as const } : {}), others: othersListed(snap, except) };
}

/** Whether a root that isn't here was looked for as far as it can be (04 §6): the messages to the person were read to the end, and no relay that gives the facts keeps those back. One that couldn't be read at all, which
 * they agreed to do without, isn't waited for. */
export const rootLookedFor = (reading: RestoreReading | null, agreed: ReadonlySet<string>): boolean => reading?.inbox === true && reading.through.length > 0 && !reading.hidden.some((x) => reading.through.includes(x) || !agreed.has(x));

/**
 * Before a restored device's recovery (spec 02 §2, mode 2): null once the relays are read through, or the person has agreed to go on without what is named; else what it waits for. `nobodys`, for a restore
 * alone (04 §6): the newest root of the person's own vault where nobody stands behind it. A new sign-in reads the same way, and asks about it itself once the other devices are answered for (rekey.ts).
 */
export async function readBeforeCut(session: Pick<ProfileSession, 'restoreReading'>, host: Pick<SessionHost, 'fathom' | 'profile' | 'device' | 'store'>, ports: Pick<RecoveryPorts, 'db'>, note: RecoverNote, waited: { sec: number; passes: number }, nobodys?: (snap: Snapshot) => Promise<{ root: string } | null>): Promise<PendingOutcome | null> {
  const f = host.fathom(), snap = f.snapshot(), person = host.profile.person, record = snap?.records.at(-1);
  if (!snap || !record || record.storage.mode !== 2 || snap.ledger.devices.get(host.device.pubkey)?.person === person || boundItself(snap, host.device.pubkey)) return null;
  const others = othersListed(snap, [...lostDevices(note), host.device.pubkey]);
  const { configuration } = await f.outbox().read();
  const agreed = new Set(note.without ?? []), reading = session.restoreReading();
  const wanted = [...configuration.relays.map((x) => x.id), ...configuration.invalid.filter((x) => x.role === 'relay').map((x) => x.raw)];
  const left = wanted.filter((x) => !agreed.has(x) && !(reading?.through.includes(x) ?? false));
  // A child's device counts here once the person has said that it goes: until then nothing of it is cut.
  const { own, goes } = await childrenOf(ports.db, snap, person, note), devices = [...own, ...goes.filter((d) => note.kidsGone?.includes(d))];
  // The messages to the person's identity bring one thing the recovery needs: a root. They are waited for only when what was read can't be opened without one.
  const hidden = left.length === 0 && !wanted.every((x) => agreed.has(x)) && await rootNeeded(host, snap, devices) ? (reading?.hidden ?? []).filter((x) => !agreed.has(x)) : null;
  const signer = hidden !== null && hidden.length === 0 && reading?.inbox !== true && !agreed.has('inbox');
  if (left.length > 0 || hidden !== null && hidden.length > 0 || signer) {
    const long = waited.sec >= READING_SAID_AFTER_SEC;
    if (reading === null ? !long : reading.more && waited.passes < READING_PASSES) return { status: 'waiting', cause: 'working' };
    if (signer && !long) return { status: 'waiting', cause: 'signer' };
    // Another phone's repair can't help where the relay has it all and can't give it.
    const part = left.length > 0 && left.every((x) => reading?.part.includes(x));
    return refusedFor({ kind: 'relays', relays: left.length > 0 ? left : signer ? ['inbox'] : hidden!, managing: record.managing === person, others: others && !part, ...(part ? { part } : {}) });
  }
  const missing = devices.length === 0 ? { count: 0, unsure: false } : await missingFrom(host, snap, devices);
  if (missing.count > (note.missing ?? 0) || (missing.unsure && note.unsure !== true)) return refusedFor({ kind: 'missing', ...missing, others });
  if (nobodys === undefined || !rootLookedFor(reading, agreed)) return null;
  const none = await nobodys(snap);
  return none === null || none.root === note.keys ? null : refusedFor({ kind: 'keys', root: none.root, others: false });
}

/**
 * The person's clear yes to going on without what the banner named (`wait`, as it was shown; spec 02 §2). Saved in the recovery note, so it outlives the app; it covers only that: another relay,
 * or more missing items, is asked about again. For a child's device it is the answer: it stays, or goes where the wait says `remove`. Returns whether it was saved.
 */
export async function goOnWithRestore(session: ProfileSession, ports: Pick<RecoveryPorts, 'db'>, wait: RestoreWait): Promise<boolean> {
  if (session.closed || session.profile.role === 'child') return false;
  const key = restoreRecoverKey(session.profile.id), note = readRecoverNote(await ports.db.setting(key));
  if (note === null || note === 'corrupt') return false;
  const next: RecoverNote = { ...note };
  if (wait.kind === 'relays') next.without = [...new Set([...(note.without ?? []), ...wait.relays])];
  else if (wait.kind === 'missing') { next.missing = Math.max(note.missing ?? 0, wait.count); if (wait.unsure) next.unsure = true; }
  else if (wait.kind === 'device') next.gone = [...new Set([...(note.gone ?? []), wait.device])];
  else if (wait.kind === 'stay') { next.stay = wait.stay; next.hidden = wait.hidden; if (wait.more) next.gone = [...new Set([...(note.gone ?? []), ...wait.more])]; if (wait.kids) next.kidsGone = [...new Set([...(note.kidsGone ?? []), ...wait.kids.named.map((d) => d.device), ...wait.kids.more])]; }
  else if (wait.kind === 'child') { const at = wait.remove ? 'kidsGone' : 'kidsKept'; next[at] = [...new Set([...(note[at] ?? []), wait.device])]; }
  else if (wait.kind === 'keys') next.keys = wait.root;
  else if (wait.kind === 'unseen') next.unseen = [...new Set([...(note.unseen ?? []), ...wait.children])];
  else if (wait.kind === 'apart') next.apart = true;
  else next.later = true;
  await ports.db.putSetting(key, JSON.stringify(next));
  session.retry();
  return true;
}

/** The pending id of the recovery in the scheduler (it shows in `scheduler.waiting` while it waits for the signer). */
export const RECOVERY_ID = RESTORE_RECOVER_ID;

/** The person's answer about a child's device that showed after the restore (`unseenKids`): the child still uses it, so it gets keys from here like any other. Where it goes instead, it is removed (`removeChildDevice`). */
export async function keepUnseenKid(session: ProfileSession, ports: Pick<RecoveryPorts, 'db'>, device: string): Promise<void> {
  const key = restoreSeenKey(session.profile.id), seen = readSeenKids(await ports.db.setting(key));
  if (seen === null || session.closed) return;
  const now = seenToo(seen, { makers: [], known: [device] });
  await ports.db.putSetting(key, JSON.stringify(now));
  await session.withHost(async (host) => host.fathom().holdUnseen(now));
}

/**
 * If this profile was restored from a file and its recovery has not finished (the device setting `restoreRecoverKey` is set), registers the recovery as pending work of the
 * session: the scheduler runs it on every trigger until it is ok. Returns whether it was registered; `onDone` is called when the recovery has finished (the managing guardian's profile
 * starts offering to list members' new devices only then: until the recovery has listed this device itself, a dialog asking to confirm one's own device would be noise, 02 §2).
 * Call it on every open of an adult's or guardian's profile.
 */
export async function resumeRecovery(session: ProfileSession, ports: RecoveryPorts, onDone?: () => void): Promise<boolean> {
  if (session.closed || session.profile.role === 'child') return false;
  const note = readRecoverNote(await ports.db.setting(restoreRecoverKey(session.profile.id)));
  if (note === null) {
    session.setFinishingRestore(false);
    return false;
  }
  // Until the note is cleared the app says it is finishing the restore and holds new saves (spec 01 §4 "Resuming, in detail"); the runtime set that at open from the same setting.
  session.setFinishingRestore(true);
  if (note === 'corrupt') {
    // A note that cannot be read is an error shown to the person, never silence (the profile would stay unbound for ever with no recovery registered). It does not hold the
    // profile for good (spec 01 §4 "Resuming, in detail"): each round checks whether the recovery is in fact done (this device bound, the file's device gone) and clears the note
    // if so; otherwise the banner offers Try again and `stopFinishingRestore`. The note is read again each round, so giving up clears this registration too.
    session.addHostPending(RECOVERY_ID, async (host) => {
      const raw = await ports.db.setting(restoreRecoverKey(session.profile.id));
      if (raw !== null && !corruptNoteMoot(host, raw)) return { status: 'refused', detail: 'corrupt-setup' };
      if (raw !== null) await ports.db.putSetting(restoreRecoverKey(session.profile.id), null);
      session.setFinishingRestore(false);
      onDone?.();
      return { status: 'done' };
    }, { needsSigner: false }); // looking at the ledger and the note needs no signer
    return true;
  }
  const begun = ports.clock.nowSeconds(), waited = { sec: 0, passes: 0 };
  let moves = 0;
  // Each pass of the catch-up is looked at as it ends, also while the wait is on the screen: a relay that comes back needs no press.
  const off = session.subscribeRestoreReading(() => { waited.passes++; if (!session.closed) session.recheckPending(RECOVERY_ID); });
  session.addHostPending(RECOVERY_ID, async (host, signal) => {
    // Read again each round: the person may have agreed to go on without something.
    const saved = readRecoverNote(await ports.db.setting(restoreRecoverKey(session.profile.id))), now = saved === null || saved === 'corrupt' ? note : saved;
    waited.sec = ports.clock.nowSeconds() - begun;
    const wait = await readBeforeCut(session, host, ports, now, waited, (snap) => nobodysRoot(host, snap, lostDevices(now)));
    if (wait !== null) return wait;
    if (moves >= MOVES_BEFORE_ASKING && now.later !== true) {
      moves = 0; // Try again looks again as often.
      const snap = host.fathom().snapshot();
      return refusedFor({ kind: 'later', others: snap !== null && othersListed(snap, [...lostDevices(now), host.device.pubkey]) });
    }
    const outcome = await recoverRestored(host, ports, now, signal, () => { moves++; });
    if (outcome.status === 'done') {
      off();
      session.setFinishingRestore(false);
      onDone?.();
    }
    return outcome;
  });
  return true;
}

/**
 * Spec 02 §2 "After the recovery": this device bound itself, and counts for nobody while the record lists another device of the person that the identity hasn't removed (the managing guardian said yes to
 * it meanwhile), whether that one counts here or not. The recovery is then taken up again: it asks about that device, and removes it. `watchAfterRecovery` looks whenever this device counts for nobody. Returns whether it was.
 */
export async function recoverAgain(session: ProfileSession, ports: RecoveryPorts): Promise<boolean> {
  const snap = session.closed || session.profile.role === 'child' ? null : session.snapshot(), { person, device: me, id } = session.profile;
  if (snap === null || snap.ledger.devices.has(me) || snap.ledger.conflicts.has(me) || !boundItself(snap, me) || !otherLiveDevices(snap, person, [me]).some((d) => d.listed)) return false;
  if ((await ports.db.setting(restoreRecoverKey(id))) !== null || session.closed) return false;
  // The device it replaced: only a recovery has the identity remove one.
  const old = [...snap.ledger.devices].find(([, b]) => b.person === person && b.by === 'identity');
  if (old === undefined) return false;
  await ports.db.putSetting(restoreRecoverKey(id), JSON.stringify({ from: old[0], label: 'This device', platform: 'web', apart: true })); // Its keys are new already: that question is past.
  return resumeRecovery(session, ports);
}

/** The exporting device's key out of a note that is otherwise unreadable, when that part of it can still be read. */
function corruptFrom(raw: string): string | null {
  try {
    const n = JSON.parse(raw) as unknown;
    return isObject(n) && typeof n['from'] === 'string' && HEX64.test(n['from']) ? n['from'] : null;
  } catch {
    return null;
  }
}

/**
 * Whether the recovery that an unreadable note stood for is in fact done (spec 02 §2): the ledger binds this device to the person and the exporting device is not live. When the
 * note still names that device it is checked; when it does not, no other device of the person may be live, in the record or bound in the ledger. False while the
 * snapshot is not there to look at. The managing guardian's listing of this device is not waited for: with the note gone, list-device.ts offers it (02 §2).
 */
export function corruptNoteMoot(host: SessionHost, raw: string): boolean {
  const snap = host.fathom().snapshot();
  const person = host.profile.person;
  if (!snap || snap.ledger.devices.get(host.device.pubkey)?.person !== person) return false;
  const from = corruptFrom(raw), live = [...otherLiveDevices(snap, person, []).map((d) => d.device), ...liveDevices(snap, person)].filter((d) => d !== host.device.pubkey);
  // Where nothing names the file's device, no other device of the person may be live, listed or not.
  return from === null ? live.length === 0 : !live.includes(from);
}

/**
 * The way out of a recovery note that cannot be read (spec 01 §4 "Resuming, in detail"): the person gives up finishing, which clears the note so the profile is no longer held. Only
 * an unreadable note can be given up this way (a readable one still says what to finish). The registered round then finds the note gone and ends. Returns whether the note was cleared.
 */
export async function stopFinishingRestore(session: ProfileSession, ports: Pick<RecoveryPorts, 'db'>): Promise<boolean> {
  if (session.closed || session.profile.role === 'child') return false;
  const key = restoreRecoverKey(session.profile.id);
  if (readRecoverNote(await ports.db.setting(key)) !== 'corrupt') return false;
  await ports.db.putSetting(key, null);
  session.setFinishingRestore(false);
  session.retry();
  return true;
}

/** What the recovery waits for, or stops at, while a removal that has to stay isn't signed or saved. */
const unsignedStaying = (why: NonNullable<Awaited<ReturnType<typeof signStaying>>>): PendingOutcome => why === 'waiting-for-signer' ? { status: 'waiting', cause: 'signer' } : why === 'not-writer' ? { status: 'waiting', cause: 'working' }
  : { status: 'refused', detail: why === 'signer-refused' ? why : 'removal-not-signed' };

/**
 * One try at the recovery of a restored profile (02 §2: closing batch over the exporting device's remaining facts, the identity's removal of that key, self-binding), then, for
 * the managing guardian, the record version that lists the new device. Done clears the note. `waiting` while the signer is asleep, `refused` for a refusal shown once.
 */
export async function recoverRestored(host: SessionHost, ports: RecoveryPorts, note: RecoverNote, signal: AbortSignal, onMoved?: () => void): Promise<PendingOutcome> {
  try {
    const f = host.fathom();
    if (signal.aborted) return { status: 'waiting', cause: 'working' };
    const person = host.profile.person;
    const snap = f.snapshot();
    if (!snap || snap.records.length === 0) return { status: 'refused', detail: 'no-family-record' };
    if (snap.ledger.devices.get(host.device.pubkey)?.person !== person) {
      // spec 02 §2 "Another device": core's recovery removes every live device of the person, which would cut a phone still in use. So each one beside the exporting device is asked about first,
      // here, on what the relays hold by now, one at a time: the person still has it (this restore is given up), or doesn't, and it goes with the recovery. The listed ones come first, then the last
      // ones added, up to `UNLISTED_NAMED`; of the rest the number is told, before the first signature.
      // A file made while sync was on says nothing of it: the relays' newest record does, and it is asked before anything is signed.
      const apart = note.apart ? null : apartFrom(snap.records.at(-1)!, person);
      if (apart !== null) return refusedFor({ kind: 'apart', ...apart, others: false });
      const me = host.device.pubkey, inRecord = (at: Snapshot): readonly string[] => at.records.at(-1)!.devices[person] ?? [];
      const askNext = async (at: Snapshot, others: readonly OtherDevice[]): Promise<PendingOutcome | null> => {
        const next = others.find((d) => d.listed) ?? (agreed(at) < UNLISTED_NAMED ? others[0] : undefined);
        return next === undefined ? null : refusedFor(await askedAbout(ports.db, at, person, me, next, [...lostDevices(note), next.device, me]));
      };
      /** The unlisted ones the person has agreed to so far: more than are named once the number of the rest was told. */
      const agreed = (at: Snapshot): number => (note.gone ?? []).filter((d) => !inRecord(at).includes(d)).length;
      // Once the person has agreed that what still arrives may be cut, core says below which of the unlisted ones would count all the same.
      const others = otherLiveDevices(snap, person, [...lostDevices(note), me]).filter((d) => d.listed || note.later !== true), asking = await askNext(snap, others);
      if (asking !== null) return asking;
      if (others.length > 0 && agreed(snap) > UNLISTED_NAMED) await ports.db.putSetting(restoreRecoverKey(host.profile.id), JSON.stringify(note = { ...note, gone: [...(note.gone ?? []), ...others.splice(0).map((d) => d.device)] }));
      const rest = others.map((d) => d.device);
      // spec 02 §2 "Recovery also removes the key it replaces": the key must be this person's own (core refuses another's as `invalid-replaces`).
      const own = lostDevices(note).filter((d) => snap.ledger.devices.get(d)?.person === person);
      // spec 02 §4: what the replaced devices had removed stays removed. The person is told first, then it is signed and kept before the recovery asks for anything, so none of it counts in between.
      // spec 02 §2 "A guardian's recovery also removes the child devices the replaced device set up": with relays the person is asked about each child's device, which can be the child's own phone; what goes
      // without a question is told at the stop below. Once what still arrives may be cut, core says which of the unconfirmed ones would count all the same.
      // Where nothing of a child's vault can be read here, a device that the old one set up there can't be asked about: the person is told so once, and is asked when it shows.
      const dark = unreadChildren(snap, lostDevices(note)).filter((c) => !(note.unseen ?? []).includes(c.pubkey));
      if (dark.length > 0) return refusedFor({ kind: 'unseen', children: dark.map((c) => c.pubkey), names: dark.map((c) => c.name), others: false });
      const kids = await childrenOf(ports.db, snap, person, note, rest), asksKid = (at: Snapshot, device: string): PendingOutcome => { const { name: label, child: name } = namedKid(at, device); return refusedFor({ kind: 'child', device, label, name, others: false }); };
      if (kids.ask[0] !== undefined) return asksKid(snap, kids.ask[0]);
      const tell = note.later === true && !kids.lived ? [] : kids.tell, goes = kids.goes.filter((d) => tell.includes(d) || !kids.tell.includes(d));
      const { now, question } = stayingRemoved(snap, [...kids.own, ...goes], person, me, { stay: note.stay ?? [], hidden: note.hidden ?? 0 });
      if (question !== null || rest.length > 0 || tell.length > 0) return refusedFor({ kind: 'stay', names: [], ...now, ...question, ...(rest.length > 0 ? { more: rest } : {}), ...(tell.length > 0 ? { kids: kidsNamed(snap, tell, kids.lived) } : {}), others: false });
      if (JSON.stringify(now.stay) !== JSON.stringify(note.stay ?? [])) await ports.db.putSetting(restoreRecoverKey(host.profile.id), JSON.stringify(note = { ...note, stay: now.stay }));
      const unsigned = await abortable(signStaying(f, now.stay, person, host.signer, false), signal);
      if (unsigned !== null) return unsignedStaying(unsigned);
      if (now.stay.length > 0) await ports.checkpoint?.('after-effect:staying-signed');
      // Looked at again after the signer's answer. Core removes those this guardian has a link for, in this recovery; the others are left (reported as `willCut`) and removed after the person confirms
      // (child-devices.ts, Settings → Devices). One that nobody has been asked about or told of, core names (`unasked`).
      const again = f.snapshot() ?? snap, replaces = (await childrenOf(ports.db, again, person, note)).own, leaves = kids.all.filter((d) => !kids.goes.includes(d));
      replaces.push(...childDevicesBoundBy(again, replaces, new Set()).filter((d) => goes.includes(d)));
      // Worked out anew each time: a device in use can have shown since that it has that root, and the root can have come.
      const none = note.keys === undefined ? null : await nobodysRoot(host, again, lostDevices(note)), under = none?.root === note.keys ? none?.under : undefined;
      // Kept before the save that removes the old devices: every other device of a child's that one of them turns out to have set up is asked about, and gets nothing from here until then (`unseenKids`).
      const seenKey = restoreSeenKey(host.profile.id), had = readSeenKids(await ports.db.setting(seenKey)), seen = seenToo(had, { makers: own, known: staysInUse(again, person, await childrenOf(ports.db, again, person, note, rest)) });
      if (JSON.stringify(seen) !== JSON.stringify(had)) await ports.db.putSetting(seenKey, JSON.stringify(seen));
      f.holdUnseen(seen);
      let r = await abortable(f.recover(host.signer, { label: note.label, platform: note.platform, replaces, asked: lostDevices(note), leaves, ...(now.stay.length > 0 ? { stay: now.stay.map((d) => d.device) } : {}), ...(note.later === true ? { dropLater: true } : {}), ...(under === undefined ? {} : { under }) }), signal);
      // Nothing to remove and nothing listed: this is the person's first device (02 §2 case 1), which binds itself.
      if (!r.ok && r.reason === 'nothing-to-recover') {
        const s = await abortable(f.selfBind({ label: note.label, platform: note.platform }), signal);
        r = s.ok || s.reason === 'already-bound' ? { ok: true, removed: [] } : { ok: false, reason: s.reason, ...(s.final === true ? { final: true as const } : {}) };
      }
      if (!r.ok) {
        // One that turned up since the look above: asked about before anything more is signed.
        const at = f.snapshot() ?? snap;
        const child = (d: string): boolean => (at.ledger.devices.get(d)?.person ?? person) !== person && !inRecord(at).includes(d), theirs = (r.unasked ?? []).filter(child), mine = (r.unasked ?? []).filter((d) => !child(d));
        if (mine.length > 0) {
          const asked = await askNext(at, mine.map((device) => ({ device, listed: inRecord(at).includes(device) })));
          if (asked !== null || agreed(at) <= UNLISTED_NAMED) return asked ?? refusedFor({ kind: 'stay', names: [], ...now, more: mine, others: false });
          await ports.db.putSetting(restoreRecoverKey(host.profile.id), JSON.stringify(note = { ...note, gone: [...(note.gone ?? []), ...mine] }));
        }
        if (theirs.length > 0) {
          const late = await childrenOf(ports.db, at, person, note), ask = late.ask.find((d) => theirs.includes(d)), told = late.tell.filter((d) => theirs.includes(d));
          if (ask !== undefined) return asksKid(at, ask);
          if (told.length > 0) return refusedFor({ kind: 'stay', names: [], ...now, kids: kidsNamed(at, told, late.lived), others: false });
          await ports.db.putSetting(restoreRecoverKey(host.profile.id), JSON.stringify({ ...note, kidsGone: [...(note.kidsGone ?? []), ...theirs] }));
        }
        if (r.moved === true) { onMoved?.(); return { status: 'waiting', cause: 'working' }; }
        if (r.reason === 'waiting-for-signer') return { status: 'waiting', cause: 'signer' };
        if (r.reason === 'not-writer') return { status: 'waiting', cause: 'working' };
        // spec 02 §2 "never looping silently": a `final` reason (`stuck:*`, `cut-mismatch`, `child-tier-missing`) is a refusal shown once and asked again only by the person (the scheduler
        // does not retry a refusal on a timer, 03 §3); the detail is core's reason, which the banner words (ui/backup/finishing.ts).
        return { status: 'refused', detail: r.reason === 'signer-refused' ? 'signer-refused' : r.reason };
      }
      // spec 02 §2 "listed or not": the exporting device's key is checked to be removed by the identity (it is never assumed from the new device being bound). A key the ledger does
      // not bind to the person cannot be removed (core refuses it), so there is nothing to check for one.
      if (own.some((d) => f.snapshot()?.ledger.devices.get(d)?.by !== 'identity')) return { status: 'refused', detail: 'old-not-removed' };
      await ports.checkpoint?.('after-effect:recovered');
    }
    const after = f.snapshot();
    if (after?.ledger.devices.get(host.device.pubkey)?.person !== person) return { status: 'refused', detail: 'not-bound' };
    // This device can save in the vaults now, so those removals are stored where every phone can read them.
    const unsaved = await abortable(signStaying(f, note.stay ?? [], person, host.signer, true), signal);
    if (unsaved !== null) return unsignedStaying(unsaved);
    const outcome = await listNewDevice(host, ports, note, signal);
    if (outcome !== null) return outcome;
    // A child's phone that was removed on the person's word doesn't learn of it, so they are told to say so (settings/CutsBanner.svelte), until they have seen it.
    const tell = toTell(f.snapshot(), note.kidsGone ?? []), key = restoreTellKey(host.profile.id);
    if (tell.length > 0) await ports.db.putSetting(key, JSON.stringify([...new Set([...readTell(await ports.db.setting(key)), ...tell])]));
    await ports.db.putSetting(restoreRecoverKey(host.profile.id), null);
    await ports.checkpoint?.('after-effect:recovery-done');
    return { status: 'done' };
  } catch (e) {
    if (e instanceof Stop) return e.outcome;
    const name = nameOf(e);
    if (signal.aborted || name === 'AbortError') return { status: 'waiting', cause: 'working' };
    if (name === 'TimeoutError' || name === 'SignerUnavailable') return { status: 'waiting', cause: 'signer' };
    if (name === 'SignerRejected') return { status: 'refused', detail: 'signer-refused' };
    try {
      ports.onError?.(e);
    } catch {
      // reporting must not turn a stop into a loop
    }
    return { status: 'refused', detail: 'setup-problem' };
  }
}

/**
 * spec 02 §2: the managing guardian signs the record version that lists the new device, keeping the replaced key listed as removed (01 §3); the recovery is the confirmation.
 * Another member's new device is listed by the managing guardian's profile (list-device.ts). Null when listed or not this person's to list.
 */
async function listNewDevice(host: SessionHost, ports: RecoveryPorts, note: RecoverNote, signal: AbortSignal): Promise<PendingOutcome | null> {
  const person = host.profile.person;
  const record = host.fathom().snapshot()?.records.at(-1);
  if (!record) return { status: 'refused', detail: 'no-family-record' };
  if (record.managing !== person) return null;
  if ((record.devices[person] ?? []).includes(host.device.pubkey)) {
    await host.keyStore.delete(REKEY_LIST_NAME);
    return null;
  }
  // That version is written in this person's own vault: where its newest root is one they went on without, the next one comes first.
  const first = note.keys === undefined || ports.rng === undefined ? null : await nextRootFirst(host, { clock: ports.clock, rng: ports.rng, ...(ports.onError ? { onError: ports.onError } : {}) }, signal);
  if (first !== null) return first;
  const slot = await sealedSlot(host.keyStore, REKEY_LIST_NAME);
  const keep = host.fathom().snapshot()?.ledger.devices.get(note.from)?.person === person ? [note.from] : [];
  await signAndSaveVersion(host, ports, signal, slot, (prev, rec) => listingContent(prev, rec, person, host.device.pubkey, keep), 'restore-list');
  await slot.clear();
  return null;
}
