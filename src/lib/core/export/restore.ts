import { sha256 } from '@noble/hashes/sha2.js';
import { toHex } from '../bytes';
import { type VerifiedEvent, type VerifyCache, verifySignedEvent } from '../events/event';
import { KIND_FACT } from '../events/fact-event';
import { KIND_REMOVAL_NOTICE } from '../events/notice-shape';
import type { FactContent } from '../facts/content';
import { mediaRefs } from '../facts/media';
import { type KeyLookup, type OpenResult, openFact } from '../events/seal';
import { parseWire } from '../events/wire';
import { type FamilyRecord, KIND_FAMILY_RECORD } from '../family/record';
import { storeRoot } from '../keys/keyring';
import { createMetaVault, metaLockFrom, openMetaLock, readSealedMeta } from '../keys/meta-seal';
import { RESTORE_MARKER } from '../pipeline/recovery-meta';
import { acceptRoot, KIND_GIFT_WRAP, openRootLock } from '../keys/root-lock';
import { parseEpochId, rootFingerprint, tierKey } from '../keys/vault';
import type { Snapshot } from '../pipeline/rebuild';
import type { IdentitySigner, KeyStore } from '../ports';
import { type Fathom, IMPORT_EXPORT_LINES, SESSION_COMMIT } from '../session';
import { META, type Store } from '../store/store';
import { type BlobEntries, type ExportContents, openExport } from './export';

/** spec 05 §6 / 06 §6: each root lock costs the signer three decryptions, so a call opens at most this many (junk wraps slow a restore, never stop it). */
export const DEFAULT_LOCK_BUDGET = 512;
/** Blobs are committed in groups of about this many bytes so that a large export never sits in one transaction. */
const BLOB_COMMIT_BYTES = 32 * 1024 * 1024;

export type RestoreWarning =
  /** The exporting device is not one the family knows (not bound in the model, not in the record's `devices`). The content is still verified fact by fact, so this is a notice, not a refusal. */
  | 'unknown-exporter'
  /** No family record chain from the anchor could be built from the export, so nothing could be folded; every fact is parked. */
  | 'no-family-record';

/**
 * What became of one opened root (spec 06 §6):
 *  - `current`: its fingerprint is the trusted record's `root_fp`; stored, can write.
 *  - `read-only`: the record lists another `root_fp`; stored under its own fingerprint for reading old facts only.
 *  - `bound`: the record has no `root_fp` for the vault, and the sending device is bound, not removed, to a root holder of it; stored.
 *  - `unbound`: no `root_fp` and the binding check failed (or there is no trusted record yet); NOT stored.
 */
export interface RootOutcome {
  vaultId: string;
  rootFp: string;
  from: string;
  outcome: 'current' | 'read-only' | 'bound' | 'unbound';
}

export type RestoreResult =
  | {
      ok: true;
      /** Events stored by this call (accepted by `receive`, whatever their final status). A resumed call does not count what an earlier call stored. */
      imported: number;
      /** Of those, how many the rebuilt model holds as parked rather than accepted. */
      parked: number;
      /** Event lines the import refused (bad signature or shape, duplicate, ...). */
      dropped: number;
      /** Gift wraps in the file addressed to someone other than the signer: stored as they came (spec 05 §9), never opened. */
      notForThisDevice: number;
      /** Roots stored in the key store: `current`, `read-only` and `bound` outcomes. */
      roots: number;
      /** Roots that needed the spec 06 §6 binding check (`bound` plus `unbound`). */
      needsBinding: number;
      /** One entry per distinct opened root in this call. */
      rootOutcomes: RootOutcome[];
      /**
       * Root locks addressed to the signer that are not yet settled: not opened yet (budget used up), nothing trusted to
       * judge them by, or judged `unbound` while keys were still arriving (re-judged on the next call; spec 06 §6). Call
       * `restore` again with the same file to continue. 0 means done.
       */
      remainingLocks: number;
      /** Blobs stored; blobs whose bytes did not hash to their name are not counted and not stored. */
      blobs: number;
      /** Blobs whose bytes did not hash to their name (spec 05 §9): skipped, and the rest restored. An older file may hold one; a file can't be blamed for what its device had. */
      damaged: number;
      /** Blobs the file carries and also bars (spec 05 §9; an older build could write one): not stored, not damaged. Stored + damaged + barred is every blob the file carries. */
      barred: number;
      warning?: RestoreWarning;
    }
  /**
   * The signer refused, timed out or could not be reached while opening a root lock (spec 05 §9: such a lock is never
   * counted as tried). The rest of the call still ran (events imported, opened roots judged); call again with the same
   * file once the signer answers. `remainingLocks` is null when the signer did not even answer the export key: the file
   * never opened, so the locks are not known yet, and nothing was written.
   */
  | { ok: false; reason: 'waiting-for-signer'; remainingLocks: number | null }
  | { ok: false; reason: 'cannot-open' | 'not-empty' | 'family-mismatch' };

/**
 * A reader over the candidate roots only (spec 04 §1-2): the epoch id names its root by the first 8 hex of the root's
 * fingerprint, so no family record is needed. It is used only to read `family` facts for the 4464s inside them; the
 * AEAD tag decides whether the key was right. Several roots can share the 8 hex (a junk root lock may be ground to the
 * prefix of a real one), so `open` tries every matching root in turn, never just the first (spec 05 §9, 04 §1).
 */
function rootReader(roots: readonly string[]): { open(ev: VerifiedEvent): OpenResult; close(): void } {
  const byFp8 = new Map<string, string[]>();
  for (const root of new Set(roots)) {
    const fp8 = rootFingerprint(root).slice(0, 8);
    byFp8.set(fp8, [...(byFp8.get(fp8) ?? []), root]);
  }
  const widest = Math.max(1, ...[...byFp8.values()].map((g) => g.length));
  const cache = new Map<string, Uint8Array>();
  let closed = false;
  /** The lookup that reads with the nth root of each fp8 group. */
  const lookupNth = (n: number): KeyLookup => (tierId, epoch) => {
    if (closed) return null;
    try {
      const parsed = parseEpochId(epoch);
      const root = parsed ? byFp8.get(parsed.fp8)?.[n] : undefined;
      if (!parsed || root === undefined) return null;
      const name = `${n}:${tierId}:${epoch}`;
      let key = cache.get(name);
      if (!key) {
        key = tierKey(root, epoch, tierId);
        cache.set(name, key);
      }
      return key.slice();
    } catch {
      return null;
    }
  };
  return {
    open(ev) {
      let first: OpenResult | null = null;
      for (let n = 0; n < widest; n++) {
        const r = openFact(ev, lookupNth(n));
        if (r.ok) return r;
        first ??= r;
      }
      return first!;
    },
    /** Zeroes every cached tier key; afterwards the reader opens nothing. */
    close(): void {
      closed = true;
      for (const k of cache.values()) k.fill(0);
      cache.clear();
    },
  };
}

const addressedTo = (raw: unknown, pubkey: string): boolean => {
  if (typeof raw !== 'object' || raw === null) return false;
  const tags = (raw as { tags?: unknown }).tags;
  return Array.isArray(tags) && tags.some((t) => Array.isArray(t) && t[0] === 'p' && t[1] === pubkey);
};

const rawField = (raw: unknown, key: string): unknown => (typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)[key] : undefined);

const strings = (x: unknown): x is string[] => Array.isArray(x) && x.every((y) => typeof y === 'string');

/** The resume marker: the file, the wraps settled for good, and the wraps opened but judged `unbound` so far (re-judged on the next call). */
function readMarker(text: string | null): { fileHash: string; triedWraps: string[]; unboundWraps: string[] } | null {
  if (text === null) return null;
  try {
    const m = JSON.parse(text) as unknown;
    if (typeof m !== 'object' || m === null) return null;
    const { fileHash, triedWraps, unboundWraps } = m as { fileHash?: unknown; triedWraps?: unknown; unboundWraps?: unknown };
    if (typeof fileHash !== 'string' || !strings(triedWraps) || (unboundWraps !== undefined && !strings(unboundWraps))) return null;
    return { fileHash, triedWraps, unboundWraps: unboundWraps ?? [] };
  } catch {
    return null;
  }
}

/** Whether a restore is still under way on this store: its resume marker is in `meta` (spec 02 §2: recovery waits for it). */
export async function restoreIncomplete(store: Pick<Store, 'meta'>): Promise<boolean> {
  return (await store.meta(RESTORE_MARKER)) !== null;
}

/** The record events already in `meta` (written by an earlier `setFamily`, so by an interrupted restore), parsed and verified. */
async function storedSeeds(store: Store, keyStore: KeyStore, verify: VerifyCache): Promise<VerifiedEvent[]> {
  // spec 05 §4: sealed at rest. These are only seeds, and the `family` facts give them again, so one that will not open is none.
  const text = await readSealedMeta(store, keyStore, META.records).catch(() => null);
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
    const ev = verifySignedEvent(parseWire(w), verify);
    if (ev && ev.kind === KIND_FAMILY_RECORD) out.push(ev);
  }
  return out;
}

/**
 * The record events in a locked profile's sealed `records` (spec 05 §4, 15 §4): the signer opens the meta lock (one decrypt), the key opens
 * the value, the key is zeroed. Seeds only, like every other (verified here, judged by the anchor). `signerError` when the signer did not
 * answer; an empty list for a lock or value that will not open (the `family` facts give the chain again, where they can be read).
 */
async function localSeeds(local: NonNullable<ExportContents<BlobEntries>['localMeta']>, signer: IdentitySigner, verify: VerifyCache): Promise<VerifiedEvent[] | 'signerError'> {
  // spec 05 §4: the lock must come from the device the caller named when it built the contents (`contentsFromStore`); any other is no lock.
  if (metaLockFrom(local.lock) !== local.device) return [];
  const key = await openMetaLock({ lock: local.lock, signer });
  if (key !== null && 'signerError' in key) return 'signerError';
  if (key === null || local.records === null) return [];
  const vault = createMetaVault(key, null);
  try {
    const wires: unknown = JSON.parse(vault.open(META.records, local.records));
    if (!Array.isArray(wires)) return [];
    const out: VerifiedEvent[] = [];
    for (const w of wires) {
      const ev = typeof w === 'string' ? verifySignedEvent(parseWire(w), verify) : null;
      if (ev && ev.kind === KIND_FAMILY_RECORD) out.push(ev);
    }
    return out;
  } catch {
    return [];
  } finally {
    vault.wipe();
    key.fill(0);
  }
}

/**
 * spec 06 §6 binding check on a root's sender, for a vault the record gives no `root_fp` for: the sending device is bound,
 * and not removed (`by === null`), to a root holder of that vault. Root holders: the owner of an adult's vault; a guardian
 * of the record for a child's vault. A vault the record does not list at all can only be the restoring `person`'s own
 * (the lock is addressed to them), so only a device bound to that person counts.
 */
function rootHolderSends(snap: Snapshot, record: FamilyRecord, vaultId: string, from: string, person: string): boolean {
  const dev = snap.model.devices.get(from);
  if (!dev || dev.by !== null) return false;
  const entry = record.vaults.find((v) => v.vaultId === vaultId);
  // spec 06 §6: an unlisted vault is the restoring person's own vault.
  if (!entry) return dev.person === person;
  const guardians = new Set(record.guardians.map((g) => g.pubkey));
  if (guardians.has(entry.pubkey)) return dev.person === entry.pubkey;
  return guardians.has(dev.person);
}

/**
 * A re-key's last look (spec 15 §4): a blob is stored again under the hash of its own bytes, or, with `null`, removed from the store it was imported into, because no sound copy is left. Goes through the session's write
 * lock, as the import does. Bytes that don't match the name throw: nothing but a sound blob is ever stored here.
 */
export async function settleRestoredBlob(fathom: Fathom, name: string, bytes: Uint8Array | null): Promise<void> {
  if (bytes === null) return fathom[SESSION_COMMIT]({ blobs: { del: [name] } });
  if (toHex(sha256(bytes)) !== name) throw new Error('restore: a blob does not match its name');
  return fathom[SESSION_COMMIT]({ blobs: { put: [{ sha256: name, bytes, servers: {} }] } });
}

/**
 * Restore a `.fathom` export into an empty store, or finish an interrupted or budget-limited restore of the same file
 * (spec 05 §9 restore; M1c Task 12). The file is untrusted: the family only ever hears about it through `receive` (full
 * verification of every event), and a blob is kept only if its bytes hash to its name.
 *
 * Order of work, and why. The family facts are encrypted, and a device that has just been restored holds no keys yet;
 * the keys are in the root locks inside the export, addressed to the person's identity. So:
 *  1. refuse a non-empty store unless it holds this file's resume marker (`meta` `restore`: file hash and the wrap ids
 *     already tried, written before the first store write; 05 §9 "resumes from a marker");
 *  2. open the root locks addressed to `signer.pubkey`, OLDEST FIRST (wrap `created_at`, then id), at most `budget` per
 *     call, so a flood of junk wraps slows a restore but cannot stop it (05 §6). Locks never opened come before locks
 *     judged `unbound` by an earlier call. The opened roots stay in MEMORY. A lock the signer could not answer (refused,
 *     timed out, unreachable) stops the opening and is never counted as tried (05 §9); the call then ends with
 *     `waiting-for-signer`;
 *  3. with those roots, open every `family` fact and collect the 4464 records embedded in them. Seeds for `setFamily` are
 *     the union of these, the manifest's records (05 §9 Contents: any guardian or adult can restore), the chain in a
 *     re-key's sealed `records` (the signer opens its meta lock first, one decrypt, 05 §4) and the records an earlier call already stored. They are only seeds: the session (`rebuild`, from the trust anchor) decides which count;
 *  4. `setFamily`, then store each root only once it is ACCEPTED (06 §6) against the trusted record: `current` roots at
 *     once (so the facts decrypt), then after the facts are in, `read-only` roots under their fingerprint and
 *     `needs-binding` roots only if the sending device is bound, not removed, to a root holder of the vault (for a vault
 *     the record doesn't list, the restoring person themselves);
 *  5. store the blobs whose hash matches and the barrier rows of erased events (05 §9 Contents), feed every event line
 *     through ONE `receive` call (one rebuild), then judge the
 *     remaining roots, rebuilding after each round that stored one (a stored root can bind the sender of another) until
 *     none is stored;
 *  6. record the settled and the `unbound` wraps in the marker, or clear it once every lock is settled. An `unbound`
 *     verdict is settled only when nothing can change it any more: every lock has been opened, and this call stored no
 *     event and no root (M1c final review L6). Until then it is re-judged on the next call.
 * A root lock that the signer cannot open, or an export that carries none, simply yields fewer keys: facts that cannot
 * be read stay parked and open later if the keys arrive.
 *
 * `file` or `contents`, not both. `contents` are the already-opened contents (`openExport`, or `contentsFromStore` for a
 * locked profile's own database, spec 15 §4 re-key): the export key is decrypted once and the contents are reused across
 * every resumed call (spec 05 §9: decrypt once). They are as untrusted as a file's. A `local` manifest means no exporting
 * device, so only the exporter notice is dropped; every check, the anchor rule and the barrier rules are unchanged.
 *
 * `store` is the store `fathom` runs on (it is needed to check emptiness and to write blobs, which `Fathom` has no API for).
 * Throws if `fathom` is read-only (another tab holds the writer lock).
 */
type RestoreArgs = ({ file: Uint8Array; contents?: undefined } | { contents: ExportContents<BlobEntries>; file?: undefined }) & {
  signer: IdentitySigner;
  fathom: Fathom;
  store: Store;
  anchor: string;
  familyId: string;
  keyStore: KeyStore;
  /** Most root locks to open (signer calls) in this call; default 512. */
  budget?: number;
};

export async function restore(args: RestoreArgs): Promise<RestoreResult> {
  // spec 15 §3-§4: the tier keys the root lookup cached are zeroed when the restore ends, however it ends.
  const lookups: { close(): void }[] = [];
  try {
    return await restoreWith(args, lookups);
  } finally {
    for (const l of lookups) l.close();
  }
}

async function restoreWith(args: RestoreArgs, lookups: { close(): void }[]): Promise<RestoreResult> {
  const { signer, fathom, store, anchor, familyId, keyStore } = args;
  const budget = Math.max(0, Math.floor(args.budget ?? DEFAULT_LOCK_BUDGET)) || 0;
  if (!fathom.writable) throw new Error('restore: this session is read-only (another tab holds the writer lock)');

  // spec 05 §9 restore: a restore goes onto a device that holds nothing yet, unless this file's own marker says it is resuming.
  // With `contents` the caller opened the file once (or built them locally), so the signer is asked for the export key at most once per restore, however many calls resume it (decided here).
  const fileHash = args.contents ? args.contents.hash : toHex(sha256(args.file));
  const held = await store.readAll();
  const marker = readMarker(await store.meta(RESTORE_MARKER));
  const resuming = marker !== null && marker.fileHash === fileHash;
  if ((held.events.length > 0 || held.parked.length > 0) && !resuming) return { ok: false, reason: 'not-empty' };

  const openedOrError = args.contents ?? (await openExport(args.file, signer));
  // spec 05 §9, 03 §3: a signer that didn't answer the export key is waiting, not a file that can't be opened. Nothing is written yet.
  if (openedOrError && 'signerError' in openedOrError) return { ok: false, reason: 'waiting-for-signer', remainingLocks: null };
  if (!openedOrError) return { ok: false, reason: 'cannot-open' };
  const opened = openedOrError;
  // spec 05 §9 manifest: the family id. The manifest is the file's own claim; the facts are verified against the anchor below.
  if (opened.manifest.familyId !== familyId) return { ok: false, reason: 'family-mismatch' };

  // spec 05 §4, 15 §4: a re-key's contents carry the meta lock. The signer opens it BEFORE anything is written or rebuilt, so the sealed
  // chain seeds the rebuild (the managing guardian's `family` tier is the only other place it sits). Asked only while this store holds no
  // chain yet: an earlier call of the same restore already stored it through `setFamily`, so a resumed call costs the signer nothing more.
  const verify: VerifyCache = new Set();
  let localRecords: VerifiedEvent[] = [];
  if (opened.localMeta && (await storedSeeds(store, keyStore, verify)).length === 0) {
    const r = await localSeeds(opened.localMeta, signer, verify);
    if (r === 'signerError') return { ok: false, reason: 'waiting-for-signer', remainingLocks: null };
    localRecords = r;
  }

  const tried = new Set<string>(resuming ? marker.triedWraps : []);
  const unbound = new Set<string>(resuming ? marker.unboundWraps : []);
  // spec 05 §9: the marker goes down before the first store write.
  const writeMarker = (): Promise<void> => fathom[SESSION_COMMIT]({ meta: { [RESTORE_MARKER]: JSON.stringify({ fileHash, triedWraps: [...tried], unboundWraps: [...unbound].filter((id) => !tried.has(id)) }) } });
  await writeMarker();

  // A notice of a removal is never imported (05 §9 Contents), and one in the file is nothing lost.
  const raws: unknown[] = opened.events.map((line) => parseWire(line)).filter((raw) => rawField(raw, 'kind') !== KIND_REMOVAL_NOTICE);

  // 2. Root locks addressed to the signer's identity, oldest first; wraps for someone else are counted, not opened.
  let notForThisDevice = 0;
  const candidates = new Map<string, VerifiedEvent>();
  const lines: unknown[] = []; // what goes to `receive`
  const heldIds = new Set<string>([...held.events.map((r) => r.id), ...held.parked.map((r) => r.id)]);
  for (const raw of raws) {
    const id = rawField(raw, 'id');
    if (typeof id === 'string' && heldIds.has(id)) continue; // stored by an earlier call (resume): nothing more to do
    if (rawField(raw, 'kind') !== KIND_GIFT_WRAP) {
      lines.push(raw);
      continue;
    }
    // spec 05 §9 Restore: every gift wrap is kept as stored, whoever it is addressed to; only the signer's are opened here.
    if (!addressedTo(raw, signer.pubkey)) notForThisDevice++;
    lines.push(raw); // the import verifies it again and stores it unopened (M4 opens wraps later)
  }
  // A resumed call still has to see its locks, stored or not: candidates come from every line of the file.
  for (const raw of raws) {
    if (rawField(raw, 'kind') !== KIND_GIFT_WRAP || !addressedTo(raw, signer.pubkey)) continue;
    const wrap = verifySignedEvent(raw, verify);
    if (wrap) candidates.set(wrap.id, wrap);
  }
  const oldest = (a: VerifiedEvent, b: VerifiedEvent): number => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const untried = [...candidates.values()].filter((w) => !tried.has(w.id));
  // Never-opened locks first, so re-judging `unbound` junk can never starve a real lock of the budget.
  const pending = [...untried.filter((w) => !unbound.has(w.id)).sort(oldest), ...untried.filter((w) => unbound.has(w.id)).sort(oldest)];
  const taking: VerifiedEvent[] = [];
  const locks: { wrapId: string; vaultId: string; root: string; from: string }[] = [];
  // Wraps that are bad are settled now: opening them again would only cost the signer. Wraps that opened are settled once judged.
  const settled = new Set<string>();
  let signerStopped = false;
  for (const wrap of pending.slice(0, budget)) {
    const lock = await openRootLock({ wrap, signer });
    // spec 05 §9: a lock the signer couldn't answer is never counted as tried; stop asking for this call.
    if (!lock.ok && 'signerError' in lock) {
      signerStopped = true;
      break;
    }
    taking.push(wrap);
    if (lock.ok) locks.push({ wrapId: wrap.id, vaultId: lock.vaultId, root: lock.root, from: lock.from });
    else settled.add(wrap.id);
  }

  // 3. Seeds: the manifest's records, those inside `family` facts the (in-memory) roots open, and what an earlier call stored.
  const seeds = new Map<string, VerifiedEvent>();
  for (const rec of opened.records) seeds.set(rec.id, rec);
  for (const rec of localRecords) seeds.set(rec.id, rec);
  const reader = rootReader(locks.map((l) => l.root));
  lookups.push(reader);
  if (locks.length > 0) {
    for (const raw of raws) {
      // The file is outside input: every event is verified before it is opened (M1c final review L3), and so is the embedded record.
      const ev = verifySignedEvent(raw, verify);
      if (!ev || ev.kind !== KIND_FACT) continue;
      const r = reader.open(ev);
      if (!r.ok || r.fact.content.type !== 'family') continue;
      const rec = verifySignedEvent(r.fact.content.set?.record, verify);
      if (rec && rec.kind === KIND_FAMILY_RECORD) seeds.set(rec.id, rec);
    }
  }
  for (const rec of await storedSeeds(store, keyStore, verify)) seeds.set(rec.id, rec);
  const setFamily = (): Promise<void> => fathom.setFamily({ anchor, familyId, records: [...seeds.values()] });

  // 4. The session decides which seeds count.
  await setFamily();

  // Roots are stored only once accepted (spec 06 §6). `current` ones now, so the facts below can be read.
  const stored = new Map<string, RootOutcome>(); // roots in the key store, by `${vaultId}:${fp}`
  const unstored = new Map<string, RootOutcome>();
  // spec 04 §4 / plan decision 3: every stored root also goes into the vault's `roots:<vault id>` index.
  const put = (vaultId: string, root: string): Promise<void> => storeRoot(keyStore, vaultId, root);
  let snap = fathom.snapshot();
  let record = snap?.records[snap.records.length - 1] ?? null;
  const rest: typeof locks = [];
  for (const l of locks) {
    if (record && acceptRoot(record, l.vaultId, l.root) === 'current') {
      const fp = rootFingerprint(l.root);
      if (!stored.has(`${l.vaultId}:${fp}`)) {
        await put(l.vaultId, l.root);
        stored.set(`${l.vaultId}:${fp}`, { vaultId: l.vaultId, rootFp: fp, from: l.from, outcome: 'current' });
      }
      settled.add(l.wrapId);
    } else rest.push(l);
  }

  // spec 05 §9 Restore: what the file carries, judged before any barrier row is kept. `eventIds` is every event in the file
  // (of any kind); `contents` is every fact in it this restore can open (the keys at hand: the roots just opened, and what
  // an earlier call already imported), so a forged file can't plant a barrier.
  const eventIds = new Set<string>(opened.records.map((r) => r.id));
  const contents = new Map<string, FactContent>();
  const earlier = fathom.snapshot()?.ledger.openedContent;
  for (const raw of raws) {
    const ev = verifySignedEvent(raw, verify);
    if (!ev) continue;
    eventIds.add(ev.id);
    if (ev.kind !== KIND_FACT) continue;
    const content = earlier?.get(ev.id) ?? (() => {
      const r = reader.open(ev);
      return r.ok ? r.fact.content : undefined;
    })();
    if (content) contents.set(ev.id, content);
  }
  // spec 05 §9 Restore: the hashes a fact in the file still names (§7's exception), so no blob row bars one of them.
  const namedInFile = new Set<string>();
  for (const c of contents.values()) for (const h of mediaRefs(c)) namedInFile.add(h);
  // spec 05 §9 Restore: a row is kept only if its cause is a tombstone or a purge in the file; for an event row a purge
  // must list the row's id. A cause that is not in the file, or that can't be opened here, keeps nothing.
  const causedBy = (cause: string | null, id: string, listed: boolean): boolean => {
    const c = cause === null ? undefined : contents.get(cause);
    if (!c) return false;
    if (c.type === 'purge') return !listed || (Array.isArray(c.set?.ids) && c.set.ids.includes(id));
    return c.op === 'tombstone';
  };
  // spec 05 §9 Restore: never an event row for an id that is itself an event in the file.
  // spec 05 §9 Local contents: contents read from this device's own database keep every barrier row as stored, a null cause included (the profile judged them when it wrote them).
  const local = opened.manifest.local === true;
  const barrier = local ? opened.manifest.deleted : opened.manifest.deleted.filter((d) => !eventIds.has(d.id) && causedBy(d.cause, d.id, true));
  // spec 05 §9 Restore, §7's exception: never a blob row for a hash that a fact in the file still names. (A purge lists
  // event ids, not hashes, so a blob row under a purge is judged by the purge being in the file.)
  const blobBarrier = local ? opened.manifest.deletedBlobs : opened.manifest.deletedBlobs.filter((d) => !namedInFile.has(d.id) && causedBy(d.cause, d.id, false));
  // spec 05 §9 Local contents: a re-key has no keys when it reads the old database, so it can't judge a blob held beside its own row (an older build could leave one): both come across as they stand, and the new profile's exports settle them. Skipping it here could lose a photo a fact still names.
  const barredBlobs = new Set(local ? [] : blobBarrier.map((d) => d.id));

  // 5a. Blobs: stored only under the hash of their own bytes.
  let blobCount = 0;
  let damaged = 0;
  let batch: { sha256: string; bytes: Uint8Array; servers: Record<string, 'pending' | 'ok'> }[] = [];
  let batchBytes = 0;
  const flush = async (): Promise<void> => {
    if (batch.length > 0) await fathom[SESSION_COMMIT]({ blobs: { put: batch } });
    batch = [];
    batchBytes = 0;
  };
  // A resumed call has stored what an earlier call could. Those blobs have passed the check below, so when none is left to store the file is not read through again.
  const names = [...opened.blobs.keys()];
  const heldBlobs = await store.blobsHeld(names);
  const toStore = names.filter((n) => !barredBlobs.has(n) && !heldBlobs.has(n));
  if (toStore.length === 0) blobCount = names.filter((n) => !barredBlobs.has(n)).length;
  else {
    try {
      for await (const [name, bytes] of opened.blobs) {
        // spec 05 §7: a blob the file itself bars (its item was erased) is not stored.
        if (barredBlobs.has(name)) continue;
        // spec 05 §9: a blob that doesn't match its name is skipped and counted. Tags, order, truncation, duplicates and trailing data were judged by the reader and still fail.
        if (toHex(sha256(bytes)) !== name) {
          damaged++;
          continue;
        }
        blobCount++;
        if (heldBlobs.has(name)) continue;
        batch.push({ sha256: name, bytes, servers: {} });
        batchBytes += bytes.length;
        if (batchBytes >= BLOB_COMMIT_BYTES) await flush();
      }
    } catch (e) {
      // A file that stopped holding after it was opened (changed or gone underneath): no chunk that failed its tag came out. What is stored stays, and the marker stands, as after a crash.
      if (e instanceof Error && /^(export|pack|contentsFromStore): /.test(e.message)) return { ok: false, reason: 'cannot-open' };
      throw e;
    }
    await flush();
  }

  // 5b. The barrier rows first (spec 05 §9 Contents, 05 §7), so a closing batch still covers the erased events' counters
  // (02 §2) and receive step 1 drops any copy of them or of the blobs. The time is the export's: when the barrier last stood.
  if (barrier.length > 0 || blobBarrier.length > 0) {
    const at = opened.manifest.created;
    await fathom[SESSION_COMMIT]({
      deleted: {
        put: [
          ...barrier.map((d) => ({ id: d.id, type: 'event' as const, author: d.author, c: d.c, l: d.l, cause: d.cause, at })),
          ...blobBarrier.map((d) => ({ id: d.id, type: 'blob' as const, author: null, c: null, l: null, cause: d.cause, at })),
        ],
      },
    });
  }

  // 5c. Every event line through ONE import, the session's `receive` keeping every wrap (spec 05 §6 steps 1-2: full
  // verification; 05 §9: every wrap kept), never bulk-inserted. One call, so one rebuild.
  const received = await fathom[IMPORT_EXPORT_LINES](lines);
  const imported = new Set(received.stored);
  const after = await store.readAll();
  let parked = 0;
  for (const row of after.parked) if (imported.has(row.id)) parked++;

  // 5d. The rest of the roots, judged against the trusted record and the rebuilt device bindings. A stored root can
  // open facts that bind the sender of another lock, so judging repeats after a rebuild while it stores something.
  const judgedUnbound = new Set<string>();
  let storedMore = false;
  let todo = rest;
  for (let round = 0; todo.length > 0; round++) {
    snap = fathom.snapshot();
    record = snap?.records[snap.records.length - 1] ?? null;
    const next: typeof rest = [];
    let storedNow = false;
    for (const l of todo) {
      const fp = rootFingerprint(l.root);
      const key = `${l.vaultId}:${fp}`;
      if (!snap || !record) {
        // Nothing is trusted yet, so nothing can be judged: not stored, and not settled (a later call can judge it).
        if (!unstored.has(key)) unstored.set(key, { vaultId: l.vaultId, rootFp: fp, from: l.from, outcome: 'unbound' });
        continue;
      }
      const verdict = acceptRoot(record, l.vaultId, l.root);
      const outcome: RootOutcome['outcome'] = verdict === 'needs-binding' ? (rootHolderSends(snap, record, l.vaultId, l.from, signer.pubkey) ? 'bound' : 'unbound') : verdict;
      if (outcome === 'unbound') {
        // spec 06 §6: not stored; judged again after the next rebuild, or on the next call (M1c final review L6).
        if (!unstored.has(key)) unstored.set(key, { vaultId: l.vaultId, rootFp: fp, from: l.from, outcome });
        next.push(l);
        continue;
      }
      settled.add(l.wrapId);
      if (stored.has(key)) continue;
      await put(l.vaultId, l.root);
      stored.set(key, { vaultId: l.vaultId, rootFp: fp, from: l.from, outcome });
      unstored.delete(key);
      storedNow = true;
    }
    if (!storedNow) {
      for (const l of next) judgedUnbound.add(l.wrapId);
      break;
    }
    storedMore = true;
    // A stored root only takes effect in a rebuild.
    await setFamily();
    todo = next;
  }
  // `receive` rebuilt after the `current` roots went in, unless it stored nothing (a resume).
  if (!storedMore && stored.size > 0 && received.stored.length === 0) await setFamily();
  // A key `unbound` this round that another call's root (or this one's) settled for good is not reported as unbound.
  for (const k of stored.keys()) unstored.delete(k);

  // 6. Progress. An `unbound` verdict is final only when nothing can change it any more: no lock is left unopened, the
  // signer answered every request, and this call stored no event and no root (so the next call would see the same).
  const changed = imported.size > 0 || stored.size > 0;
  const unopenedLeft = untried.some((w) => !unbound.has(w.id) && !taking.some((t) => t.id === w.id));
  const unboundFinal = !changed && !unopenedLeft && !signerStopped;
  for (const id of judgedUnbound) {
    if (unboundFinal) settled.add(id);
    else unbound.add(id);
  }
  for (const id of settled) tried.add(id);
  const remainingLocks = [...candidates.keys()].filter((id) => !tried.has(id)).length;
  if (remainingLocks === 0) await fathom[SESSION_COMMIT]({ meta: { [RESTORE_MARKER]: null } });
  else await writeMarker();
  if (signerStopped) return { ok: false, reason: 'waiting-for-signer', remainingLocks };

  let warning: RestoreWarning | undefined;
  snap = fathom.snapshot();
  record = snap?.records[snap.records.length - 1] ?? null;
  if (!snap || !record) warning = 'no-family-record';
  else if (!opened.manifest.local && opened.from !== null) {
    // spec 15 §4 re-key: local contents (read from this device's own locked database) have no exporting device, so no exporter notice.
    const from = opened.from;
    const known = snap.model.devices.has(from) || Object.values(record.devices).some((list) => list.includes(from));
    if (!known) warning = 'unknown-exporter';
  }

  const rootOutcomes = [...stored.values(), ...unstored.values()];
  return {
    ok: true,
    imported: imported.size,
    parked,
    dropped: received.dropped.length,
    notForThisDevice,
    roots: stored.size,
    needsBinding: rootOutcomes.filter((o) => o.outcome === 'bound' || o.outcome === 'unbound').length,
    rootOutcomes,
    remainingLocks,
    blobs: blobCount,
    damaged,
    barred: names.filter((n) => barredBlobs.has(n)).length,
    ...(warning ? { warning } : {}),
  };
}
