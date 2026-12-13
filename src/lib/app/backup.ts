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
  openExportSource,
  type OpenedExport,
  openFathom,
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
import { leavingConnection } from './leaving-connection';
import { abortable, CorruptSetup, type Disconnect, readSetup, shortNpub } from './first-run';
import { ask, signAndSaveVersion, Stop } from './child-profile';
import { addChildStatus } from './family';
import { childDevicesBoundBy } from './child-devices';
import { type DeviceDb, lastExportKey, RESTORE_RECOVER_ID, restoreRecoverKey, setupSeq } from './device-db';
import { CATCH_UP_PROGRESS_NAME, readDeviceKey, readSignerConnection, REKEY_LIST_NAME, usingClientKey, writerLockName } from './key-names';
import { listingContent, sealedSlot } from './list-device';
import { type ProfileRow, recordRole, removeProfile, restoredRole, syncLabels, updateSetup } from './profiles';
export { restoredRole } from './profiles';
import { rekeyOf } from './rekey-state';
import { RECONNECT_MS, type PendingOutcome, type ProfileSession } from './runtime';
import type { SessionHost, SessionKeyStore, SessionSigner } from './runtime-ports';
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
//   At the end, with the new device bound to nobody yet, the `other-device` refusal is applied (02 §2: a re-key or restore is refused while the record lists another live
//   device of the person), then the exporting device is kept for recovery in the device settings (`restoreRecoverKey`), and the profile's setup becomes `done`
//   (with its family id, anchor, role, name and colour) in one write.
//   The refusal cannot be applied before the first write: a device the identity removed stays listed in the record for history (01 §3) and only the ledger, built from the sealed
//   facts, says which listed devices are still live. So a restore that stops here has family data in; it can be given up (`abandonRestore`) while nothing is authored.
// While the note is set the session says it is finishing the restore and the app holds new saves (`SessionState.finishingRestore`; 01 §4 "Resuming, in detail").
// Recovery (`resumeRecovery`): the open session registers it as pending work, so the scheduler retries it on every trigger until it is ok (03 §3): the closing batch over
//   the exporting device's remaining facts, the identity's removal of that device, the self-binding, and, for the managing guardian, the record version that lists the new
//   device (02 §2: the recovery is the confirmation). Any other member's new device is listed by the managing guardian's profile (list-device.ts). The other-device refusal is applied
//   again right before core's recovery, which removes every live device the record lists for the person.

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
  const ids = new Set([...all.events, ...all.parked].map((r) => r.id));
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
  return { phase: r['phase'], hash: r['hash'], familyId: r['familyId'], anchor: r['anchor'], from: r['from'], ...(damaged !== undefined ? { damaged } : {}) };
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

export interface RestoreHooks {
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
  /** The record lists another live device of the person: the add-a-device flow is used (02 §2). */
  | 'other-device'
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
  if (header === null && importing) return { ok: false, reason: 'cannot-open' };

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
    const opening = openExportSource(r.file, r.proxy, { signal });
    const opened = await ask(opening, signal).catch((e: unknown) => {
      void opening.then((late) => { if (late && 'close' in late) late.close(); }, () => undefined);
      throw e;
    });
    if (opened && 'signerError' in opened) return halt('waiting');
    if (!opened) return halt('cannot-open');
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
      progress = { phase: 'importing', hash: contents.hash, familyId, anchor, from };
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


/** The other devices the newest record lists for the person that the ledger has not removed (spec 02 §2: they are live), minus `except` (the exporting device and this one). */
export function otherLiveDevices(snap: Snapshot, person: string, except: readonly string[]): string[] {
  const record = snap.records.at(-1);
  return (record?.devices[person] ?? []).filter((d) => !except.includes(d) && snap.ledger.devices.get(d)?.by == null);
}

/** The end of a restore: the refusal, the recovery's to-do note, and the profile's setup `done` with its family id, anchor, role, name and colour in one write. */
async function finish(r: Run, p: RestoreProgress): Promise<RestoreOutcome> {
  const { ports } = r;
  const snap: Snapshot | null = r.fathom.snapshot();
  const record = snap?.records.at(-1);
  if (!snap || !record) return halt('no-family-record');
  const person = r.row.person;
  if (recordRole(record, person) !== 'guardian') return halt('not-a-member');
  // spec 02 §2: a restore is refused while the record lists another live device of the person (the add-a-device flow, 01 §6, is used instead).
  if (otherLiveDevices(snap, person, [p.from, r.device.pubkey]).length > 0) return halt('other-device');
  const label = r.hooks.deviceLabel ?? 'This device';
  const platform = r.hooks.platform ?? 'web';
  // The recovery is noted BEFORE the setup is `done`, so a crash between the two leaves a restore to finish, never a done profile that forgot its recovery.
  await ports.db.putSetting(restoreRecoverKey(r.id), JSON.stringify({ from: p.from, label, platform }));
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
 * Gives up a restore that stopped on `other-device` (or any restore that has authored nothing yet), also from the finishing-restore banner of the open profile once its session is closed: the profile's keys, database and row go, and the person is told to disconnect
 * Fathom in My Signet (17 S10). Refused once the profile has done anything in the family's name (`too-late`), and for a profile whose setup is not "used before: yes".
 * Spec 01 §4 says a setup that has had family data brought in "can only be continued"; this is the one way out of a restore that can never go on (02 §2: the record lists another
 * live device), and it touches nothing the family can see.
 */
export async function abandonRestore(ports: Pick<RestorePorts, 'db' | 'locks' | 'keyStoreFor' | 'openStore' | 'deleteStore'> & Partial<Pick<RestorePorts, 'reconnectSigner'>>, profileId: string): Promise<AbandonRestoreResult> {
  const row = await ports.db.profile(profileId);
  if (!row) return { ok: false, reason: 'no-profile' };
  if (hasDeviceSetupReservation(row)) return { ok: false, reason: 'not-restoring' };
  // A restore is under way while the setup is `usedBefore`, and while a finished one still has its recovery to run (the note `restoreRecoverKey`): spec 01 §4, a refusal at the
  // other-device check just before recovery offers giving up. The recovery's own work is the line (`too-late` below): nothing authored, nothing queued, no recovery state.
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
  checkpoint?(point: string): void | Promise<void>;
  onError?(error: unknown): void;
}

export interface RecoverNote {
  from: string;
  label: string;
  platform: string;
}

/** The recovery's to-do note as saved (`restoreRecoverKey`): null when there is none, `'corrupt'` when there is one that is not what `finish` wrote (never read as "no recovery to do"). */
export function readRecoverNote(raw: string | null): RecoverNote | 'corrupt' | null {
  if (raw === null) return null;
  try {
    const n = JSON.parse(raw) as unknown;
    if (!isObject(n) || typeof n['from'] !== 'string' || !HEX64.test(n['from']) || typeof n['label'] !== 'string' || typeof n['platform'] !== 'string') return 'corrupt';
    return { from: n['from'], label: n['label'], platform: n['platform'] };
  } catch {
    return 'corrupt';
  }
}

/** The pending id of the recovery in the scheduler (it shows in `scheduler.waiting` while it waits for the signer). */
export const RECOVERY_ID = RESTORE_RECOVER_ID;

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
  session.addHostPending(RECOVERY_ID, async (host, signal) => {
    const outcome = await recoverRestored(host, ports, note, signal);
    if (outcome.status === 'done') {
      session.setFinishingRestore(false);
      onDone?.();
    }
    return outcome;
  });
  return true;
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
  const others = otherLiveDevices(snap, person, [host.device.pubkey]);
  const from = corruptFrom(raw);
  if (from === null) {
    // Nothing names the file's device, so no device of the person may be live: the record's list is not enough, the ledger may bind one the record does not list yet.
    const ledgerLive = [...snap.ledger.devices].some(([d, e]) => d !== host.device.pubkey && e.person === person && e.by == null);
    return others.length === 0 && !ledgerLive;
  }
  const entry = snap.ledger.devices.get(from);
  return !others.includes(from) && !(entry?.person === person && entry.by == null);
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

/**
 * One try at the recovery of a restored profile (02 §2: closing batch over the exporting device's remaining facts, the identity's removal of that key, self-binding), then, for
 * the managing guardian, the record version that lists the new device. Done clears the note. `waiting` while the signer is asleep, `refused` for a refusal shown once.
 */
export async function recoverRestored(host: SessionHost, ports: RecoveryPorts, note: RecoverNote, signal: AbortSignal): Promise<PendingOutcome> {
  try {
    const f = host.fathom();
    if (signal.aborted) return { status: 'waiting', cause: 'working' };
    const person = host.profile.person;
    const snap = f.snapshot();
    if (!snap || snap.records.length === 0) return { status: 'refused', detail: 'no-family-record' };
    if (snap.ledger.devices.get(host.device.pubkey)?.person !== person) {
      // spec 02 §2: a restore is refused while the record lists another live device of the person, and again right before the recovery (01 §4 "Resuming, in detail"): the record
      // may have changed since the restore finished, and core's recovery removes every live device the record lists for the person, which would cut that phone.
      if (otherLiveDevices(snap, person, [note.from, host.device.pubkey]).length > 0) return { status: 'refused', detail: 'other-device' };
      // spec 02 §2 "Recovery also removes the key it replaces": the key must be this person's own (core refuses another's as `invalid-replaces`).
      const own = snap.ledger.devices.get(note.from)?.person === person ? [note.from] : [];
      // spec 02 §2 "A guardian's recovery also removes the child devices the replaced device set up": the child profiles that lived on the exporting device. Core removes those this
      // guardian has a link for, in this recovery; the others are left (reported as `willCut`) and removed after the person confirms (child-devices.ts, Settings → Devices).
      const here = new Set((await ports.db.profiles()).map((p) => p.device));
      const replaces = [...own, ...childDevicesBoundBy(snap, own, here)];
      let r = await abortable(f.recover(host.signer, { label: note.label, platform: note.platform, replaces }), signal);
      // Nothing to remove and nothing listed: this is the person's first device (02 §2 case 1), which binds itself.
      if (!r.ok && r.reason === 'nothing-to-recover') {
        const s = await abortable(f.selfBind({ label: note.label, platform: note.platform }), signal);
        r = s.ok || s.reason === 'already-bound' ? { ok: true, removed: [] } : { ok: false, reason: s.reason, ...(s.final === true ? { final: true as const } : {}) };
      }
      if (!r.ok) {
        if (r.reason === 'waiting-for-signer') return { status: 'waiting', cause: 'signer' };
        if (r.reason === 'not-writer') return { status: 'waiting', cause: 'working' };
        // spec 02 §2 "never looping silently": a `final` reason (`stuck:*`, `cut-mismatch`, `child-tier-missing`) is a refusal shown once and asked again only by the person (the scheduler
        // does not retry a refusal on a timer, 03 §3); the detail is core's reason, which the banner words (ui/backup/finishing.ts).
        return { status: 'refused', detail: r.reason === 'signer-refused' ? 'signer-refused' : r.reason };
      }
      // spec 02 §2 "listed or not": the exporting device's key is checked to be removed by the identity (it is never assumed from the new device being bound). A key the ledger does
      // not bind to the person cannot be removed (core refuses it), so there is nothing to check for one.
      if (own.length > 0 && f.snapshot()?.ledger.devices.get(note.from)?.by !== 'identity') return { status: 'refused', detail: 'old-not-removed' };
      await ports.checkpoint?.('after-effect:recovered');
    }
    const after = f.snapshot();
    if (after?.ledger.devices.get(host.device.pubkey)?.person !== person) return { status: 'refused', detail: 'not-bound' };
    const outcome = await listNewDevice(host, ports, note, signal);
    if (outcome !== null) return outcome;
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
  const slot = await sealedSlot(host.keyStore, REKEY_LIST_NAME);
  const keep = host.fathom().snapshot()?.ledger.devices.get(note.from)?.person === person ? [note.from] : [];
  await signAndSaveVersion(host, ports, signal, slot, (prev, rec) => listingContent(prev, rec, person, host.device.pubkey, keep), 'restore-list');
  await slot.clear();
  return null;
}
