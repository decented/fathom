import { type Batch, batchCovers, cutAncestry, parseBatch, verifyChain } from '../batches/batch';
import { fromBase64, fromHex, fromUtf8, HEX64, toHex } from '../bytes';
import { decryptWithFactKey, readFactHeader } from '../crypto/fact-cipher';
import { decryptMedia } from '../crypto/media';
import { type VerifiedEvent, type VerifyCache, verifySignedEvent } from '../events/event';
import { KIND_FACT, readFactTags } from '../events/fact-event';
import { type FactContent, parseFactContent } from '../facts/content';
import { applySet, type FoldInput, foldItem } from '../facts/fold';
import { parseGuardianLink } from '../family/record';
import { type BlockClaim, claimsOf } from './block-check';
import { byL, cutN, deviceItem, PROOF_CUT_RE } from './util';
import { type Attestation, MAX_WORK_BYTES, readProof, startsFromBatch } from './ots';
import { PROOF_FORMAT, PROOF_ITEM_TYPES, PROOF_LIMITS, PROOF_MAX_BYTES, PROOF_VERSION, type ProofItemType } from './format';

// The verify core (spec 10 §5): every check the verify screen makes, over the bytes of a `.fathom-proof` file, with no network and no profile. Pure and total: a hostile
// file gives a report with problems, never an exception. Sizes and counts are bounded before any signature is checked (PROOF_LIMITS).
//
// Who a device belongs to (spec 03 §1, §3): a device key is tied to the file's person only by a batch (4461) that verifies, is signed by the person or by a guardian
// with a guardian link (4465) from the person, and whose own signed `device` tag names that key. The file's grouping of batches under device entries is never trusted:
// every batch is regrouped by its signed tag, and one filed under another entry is a problem. A device with no such batch is not linked to the person.
//
// The order of the checks matters, because confirmation, cuts and removals depend on each other:
//   1. guardian links give the allowed batch signers;
//   2. every batch is pooled and regrouped by its signed device; each device's chain is walked (gaps and forks reported; the longest valid continuation is followed,
//      ties to the lower event id, spec 10 §2);
//   3. every removal cut in any readable binding version applies, whoever wrote it (fail-closed: a cut only takes trust away, spec 02 §4);
//   4. a fact is confirmed when its salted hash is at its counter's place in its device's chain, and, for a removed device, in every cut's ancestry (03 §3-4);
//   5. only then is each binding version judged: a device's label is shown only from confirmed binding versions, and a removal that is neither confirmed nor carried by
//      an identity removal (4469) of an allowed signer for this device and this cut is a problem (it still applies);
//   6. item facts are sorted into three states: confirmed; not yet confirmed (from a linked device, in no batch yet: allowed, spec 10 §4); not linked to the person (a
//      problem). An item's current form is the app's own fold (spec 06 §3: `l` order, edits, tombstones) over its disclosed facts from linked devices that are confirmed or
//      not yet confirmed; nothing else can change the text or remove the item, and the devices' own dates are never used to choose between versions.
// Mode-3 statements: none exist yet; one that is present can't be checked by this version and is reported as a problem, never ignored.
// Timestamps (spec 10 §5): each `timestamps[]` entry is read offline with the proof reader (ots.ts). It counts for a batch only when the batch is in the file and on a followed
// chain of a device tied to the person, the proof parses within the reader's bounds, and its starting digest is that batch's id (the header is compared before anything is replayed).
// A proof that does not commit to its batch, or does not parse, is a problem. Proofs are read when a version they could confirm is met (an included item's batch first, then the
// rest for problems), at most MAX_PROOFS_PER_BATCH distinct proofs for a batch and MAX_PROOF_WORK_PER_FILE bytes of replay in all (checked before each proof, so the total never passes it); past either a proof is not read and counts
// for nothing (the budget being spent is a problem, so the file never reads as clean when it was not all read). Nothing is checked against Bitcoin here: a Bitcoin attestation is
// the proof's claim of a block, so a version says "Bitcoin block {n}, not checked against Bitcoin", and the headline "checks out" does not exist in this version (the verdict
// has no such kind, so it cannot be reached).

/** Most distinct proofs read for one batch (the same bound as the timeline, views/anchors.ts). */
export const MAX_PROOFS_PER_BATCH = 4;
/**
 * Most replay work, in bytes the proofs' operations read (ots.ts `work`), for one file. One proof may ask for up to 4 MiB (MAX_WORK_BYTES), and a real one a few kilobytes, so this
 * lets thousands of real proofs through and stops a hostile file at a fraction of a second of hashing on top of its signatures. A proof that cannot be read is charged the most
 * it could have cost.
 */
export const MAX_PROOF_WORK_PER_FILE = 64 * 1024 * 1024;

/**
 * What a version's confirming batch has in the proofs counted for it: nothing, a calendar's promise, or a Bitcoin block the proof names (the lowest when several do, which is the one
 * the screen shows; only a 32-byte message counts, as in the timeline). Offline nothing here is checked against Bitcoin. `roots` are the distinct messages (64 hex, header order, sorted)
 * the attestations at `height` commit to, kept for the online check (block-check.ts), which needs every one of them to be the block's merkle root: ties between claims for the same height
 * are not left to the order of the file. `higher` holds the same for every other height the proofs attest (distinct, lowest first; absent when there is none): the online check asks
 * about each of them, so a false claim at a higher height is not hidden behind a true one at the lowest (spec 10 §5).
 */
export type BitcoinAnchor = { kind: 'bitcoin'; height: number; roots: string[]; higher?: BlockClaim[] };
export type AnchorState = { kind: 'none' } | { kind: 'pending' } | BitcoinAnchor;

const NO_ANCHOR: AnchorState = { kind: 'none' };

/** An anchor from its claims (a height with the roots claimed at it, any order, repeats joined): the lowest height is the one shown, the others are `higher`. */
function bitcoinAnchor(claims: Iterable<BlockClaim>): BitcoinAnchor {
  const byHeight = new Map<number, Set<string>>();
  for (const c of claims) {
    const roots = byHeight.get(c.height) ?? new Set<string>();
    for (const r of c.roots) roots.add(r);
    byHeight.set(c.height, roots);
  }
  const [first, ...rest] = [...byHeight].sort((x, y) => x[0] - y[0]).map(([height, roots]) => ({ height, roots: [...roots].sort() }));
  return rest.length === 0 ? { kind: 'bitcoin', ...first! } : { kind: 'bitcoin', ...first!, higher: rest };
}

/** What the attestations of the proofs counted for a batch say, as the timeline reads them (views/anchors.ts anchorOf). An unknown notary promises nothing. */
function anchorOf(attestations: readonly Attestation[]): AnchorState {
  const claims: { height: number; roots: string[] }[] = [];
  let pending = false;
  for (const a of attestations) {
    if (a.kind === 'bitcoin' && a.message.length === 32) claims.push({ height: a.height, roots: [toHex(a.message)] });
    else if (a.kind === 'pending') pending = true;
  }
  return claims.length > 0 ? bitcoinAnchor(claims) : pending ? { kind: 'pending' } : NO_ANCHOR;
}

/** The better of two anchors: a Bitcoin block (the lowest shown; the claims of both are joined, per height), else a promise, else nothing. */
function betterAnchor(a: AnchorState, b: AnchorState): AnchorState {
  if (a.kind === 'bitcoin' && b.kind === 'bitcoin') return bitcoinAnchor([...claimsOf(a), ...claimsOf(b)]);
  if (a.kind === 'bitcoin') return a;
  if (b.kind === 'bitcoin') return b;
  return a.kind === 'pending' ? a : b;
}

export type ProofProblem =
  | { kind: 'unreadable' }
  | { kind: 'too-large' }
  | { kind: 'newer' }
  | { kind: 'limits' }
  | { kind: 'empty' }
  /** No batch in the file is signed by the person (or a guardian they linked) for a device: nothing in it is tied to them. */
  | { kind: 'no-batch' }
  | { kind: 'signature'; device?: string; item?: string }
  | { kind: 'batch-shape'; device: string }
  | { kind: 'batch-signer'; device: string; n: number }
  /** A batch whose signed `device` tag names another device than the entry it is filed under. */
  | { kind: 'misfiled'; device: string }
  | { kind: 'gap'; device: string; n: number }
  | { kind: 'fork'; device: string; n: number }
  | { kind: 'link' }
  | { kind: 'binding'; device: string }
  /** A removal of this device that nothing in the file confirms. Its cut still applies. */
  | { kind: 'removal'; device: string }
  | { kind: 'statement'; device: string }
  /** A version signed by a device no batch of the person's ties to them. */
  | { kind: 'not-linked'; device: string; item: string }
  | { kind: 'not-in-batch'; item: string }
  | { kind: 'beyond-cut'; item: string }
  | { kind: 'key'; item: string }
  | { kind: 'mismatch'; item: string }
  | { kind: 'duplicate'; item: string }
  /** Some versions of a disclosed item are withheld, so its current form can't be worked out. */
  | { kind: 'part-withheld'; item: string }
  | { kind: 'media'; item: string }
  /** A media file in a disclosed item that none of its versions names. */
  | { kind: 'media-unnamed'; item: string }
  /** A `timestamp` entry for a batch that isn't in the file, or isn't in the right form. */
  | { kind: 'timestamp'; batch: string }
  /** A timestamp whose proof does not start from its batch's id. */
  | { kind: 'timestamp-batch'; batch: string }
  /** A timestamp whose proof can't be read within the reader's bounds. */
  | { kind: 'timestamp-unreadable'; batch: string }
  /** Some timestamps were not read: the file asks for more replay work than this screen does. */
  | { kind: 'timestamps-over' };

/** There is no "checks out": nothing here is checked against Bitcoin. `bitcoin`: n of the m items carry a proof that names a Bitcoin block, not checked against Bitcoin. */
export type ProofHeadline = { kind: 'bitcoin'; n: number; m: number } | { kind: 'problems' };

export interface VersionText {
  op: string;
  title?: string;
  text?: string;
  summary?: string;
  date?: string;
  status?: string;
  turns?: { from: string; text: string }[];
}

/**
 * A version's state. `confirmed`: in a valid batch of its own (linked) device. `pending`: from a linked device, not in any of its batches yet (spec 10 §4: allowed,
 * not a problem). `unlinked`: from a device no batch of the person's ties to them (a problem). `refused`: a batch places a different fact at its counter, or its
 * device was removed before it (a problem).
 */
export type VersionState = 'confirmed' | 'pending' | 'unlinked' | 'refused';

export interface ReportVersion {
  id: string;
  /** The signed `created_at`: a display hint (spec 03 §6), never used to order or choose. */
  createdAt: number;
  /** The device key that signed it. */
  device: string;
  state: VersionState;
  /** The n of the batch that covers it, when confirmed. */
  batchN: number | null;
  /** Who signed that batch: the person's key or a linked guardian's. */
  signer: string | null;
  /** Who signed the batches that tie the device that signed this version to the person (the person first, then guardians); empty when it isn't linked. */
  linkedBy: string[];
  anchor: AnchorState;
  /** This version's own change, which opened under its key and the signed ciphertext's commitment; null when withheld, when it did not open, or when not linked. */
  shown: VersionText | null;
}

/** `named`: a disclosed version from a linked device names the file with this key. `withheld`: the item's text is withheld, so nothing here ties the file to it. `unnamed`: the item's text is shown and doesn't name it (a problem). */
export type MediaTie = 'named' | 'withheld' | 'unnamed';

export interface ReportMedia {
  sha256: string;
  /** The file opened with its key and its hash matched. */
  opens: boolean;
  tie: MediaTie;
  type: 'photo' | 'audio' | 'video' | null;
  mime: string | null;
  /** The decrypted bytes of a photo named by a disclosed version, for showing; null otherwise. */
  photo: Uint8Array | null;
}

export interface ReportItem {
  item: string;
  type: ProofItemType;
  /** Which of its versions carry no key: none, some (a problem) or all. */
  withheld: 'none' | 'part' | 'all';
  /** Every version is confirmed. */
  confirmed: boolean;
  /** That of its latest version (what the item says now), as the timeline reads an item. */
  anchor: AnchorState;
  /** The earliest signed time among its versions, for ordering the list only. */
  at: number;
  /** The current form: the fold of its disclosed versions from linked devices. Null when withheld, or when no create is among them. */
  current: VersionText | null;
  /** Oldest first by `l` when every version is disclosed; in the file's order otherwise. */
  versions: ReportVersion[];
  media: ReportMedia[];
  /** A check on this item failed (its problems are in the report's list). */
  failed: boolean;
}

export interface ReportDevice {
  device: string;
  /** A batch of the person's (or a linked guardian's) in the file names this device. */
  attributed: boolean;
  /** A confirmed binding version names the device; only then are its label and platform shown. */
  labelConfirmed: boolean;
  label: string | null;
  platform: string | null;
  /** Length of the valid chain followed. */
  length: number;
  gaps: number[];
  forks: number[];
  /** The earliest removal cut's position, when the device was removed. */
  cut: number | null;
  /** A removal of this device is written by a linked device whose batches don't cover it yet: not a problem, and its cut still applies. */
  removalPending: boolean;
  /** Who signed the valid batches that tie this device to the person: the person first, then linked guardians (sorted). Empty when it isn't linked. */
  linkedBy: string[];
}

export interface ProofReport {
  headline: ProofHeadline;
  problems: ProofProblem[];
  person: string | null;
  name: string | null;
  made: number | null;
  devices: ReportDevice[];
  /** Guardians with a valid link from the person who signed a batch here. */
  guardians: string[];
  items: ReportItem[];
}

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x);
const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const str = (x: unknown, max: number): string | undefined => (typeof x === 'string' && x.length <= max ? x : undefined);

function failed(problem: ProofProblem): ProofReport {
  return { headline: { kind: 'problems' }, problems: [problem], person: null, name: null, made: null, devices: [], guardians: [], items: [] };
}

/** Cheap shape bounds before a signature is checked: few short tags and bounded content (the signature check itself is the expensive part). */
function bounded(raw: unknown, maxContent: number): boolean {
  if (!isObj(raw)) return false;
  const { tags, content } = raw;
  if (typeof content !== 'string' || content.length > maxContent) return false;
  if (!Array.isArray(tags) || tags.length > PROOF_LIMITS.tags) return false;
  return tags.every((t) => Array.isArray(t) && t.length <= 4 && t.every((s) => typeof s === 'string' && s.length <= PROOF_LIMITS.tagLength));
}

function verified(raw: unknown, maxContent: number, cache: VerifyCache): VerifiedEvent | null {
  return bounded(raw, maxContent) ? verifySignedEvent(raw, cache) : null;
}

/** Opens a fact with its disclosed per-fact key under the AAD of spec 04 §2. Null: the key does not open it (the commitment check runs first). */
function openWithKey(ev: VerifiedEvent, tierId: string, keyHex: unknown): FactContent | null {
  if (typeof keyHex !== 'string' || !HEX64.test(keyHex)) return null;
  try {
    const header = readFactHeader(ev.content);
    const key = fromHex(keyHex, 32);
    try {
      return parseFactContent(decryptWithFactKey(ev.content, key, { kind: KIND_FACT, tierId, epochId: header.epochId, devicePubkey: ev.pubkey }));
    } finally {
      key.fill(0);
    }
  } catch {
    return null;
  }
}

const TEXT_MAX = 100_000;

/** The readable fields of a version's change, or of an item's folded fields. */
function textOf(op: string, set: unknown): VersionText {
  const s: Obj = isObj(set) ? set : {};
  const out: VersionText = { op };
  const title = str(s.title, 200);
  if (title !== undefined) out.title = title;
  const text = str(s.text, TEXT_MAX) ?? str(s.description, TEXT_MAX) ?? str(s.notes, TEXT_MAX);
  if (text !== undefined) out.text = text;
  const summary = str(s.summary, 2_000);
  if (summary !== undefined) out.summary = summary;
  const date = str(s.date, 10);
  if (date !== undefined) out.date = date;
  const status = str(s.status, 16);
  if (status !== undefined) out.status = status;
  if (Array.isArray(s.turns)) {
    const turns: { from: string; text: string }[] = [];
    for (const t of s.turns.slice(0, 200)) {
      if (!isObj(t)) continue;
      const from = str(t.from, 16);
      const said = str(t.text, 10_000);
      if (from !== undefined && said !== undefined) turns.push({ from, text: said });
    }
    if (turns.length > 0) out.turns = turns;
  }
  return out;
}

type MediaRef = { sha256: string; key: string; type: ReportMedia['type']; mime: string | null };

/** Every media reference of a disclosed entry, posters included (spec 07 §5): sha256, key, type and mime. */
function mediaRefsOf(c: FactContent): MediaRef[] {
  if (c.type !== 'entry' || !isObj(c.set) || !Array.isArray(c.set.media)) return [];
  const out: MediaRef[] = [];
  const add = (m: unknown, depth: number): void => {
    if (!isObj(m) || depth > 1) return;
    if (typeof m.sha256 === 'string' && typeof m.key === 'string') {
      const type = m.type === 'photo' || m.type === 'audio' || m.type === 'video' ? m.type : null;
      out.push({ sha256: m.sha256, key: m.key, type, mime: str(m.mime, 100) ?? null });
    }
    add(m.poster, depth + 1);
  };
  for (const m of c.set.media.slice(0, 20)) add(m, 0);
  return out;
}

/** spec 02 §4: an identity removal (4469): content "", tags exactly `p` (the device), `cut`, `app` = `fathom`. Its signer and cut, or null. */
function identityRemoval(raw: unknown, device: string, cache: VerifyCache): { signer: string; cut: string } | null {
  const ev = verified(raw, 0, cache);
  if (!ev || ev.kind !== 4469 || ev.content !== '' || ev.tags.length !== 3) return null;
  const [p, cut, app] = ev.tags;
  if (!p || p.length !== 2 || p[0] !== 'p' || p[1] !== device) return null;
  if (!cut || cut.length !== 2 || cut[0] !== 'cut' || !PROOF_CUT_RE.test(cut[1]!)) return null;
  if (!app || app.length !== 2 || app[0] !== 'app' || app[1] !== 'fathom') return null;
  return { signer: ev.pubkey, cut: cut[1]! };
}

/** The batch of a valid chain (contiguous ranges, oldest first) whose range holds `counter`, by binary search. */
function placedIn(chain: readonly Batch[], counter: number): Batch | null {
  let lo = 0;
  let hi = chain.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const b = chain[mid]!;
    if (counter < b.range[0]) hi = mid - 1;
    else if (counter > b.range[1]) lo = mid + 1;
    else return b;
  }
  return null;
}

interface DeviceState {
  device: string;
  /** The valid chain followed (longest valid continuation). */
  chain: Batch[];
  /** Per removal cut, the batches within it (the cut's ancestry). Empty when the device has no removal. */
  cutChains: Batch[][];
  report: ReportDevice;
}

/** Where a fact stands against its device's chain (spec 03 §3-4, 02 §4). */
type Placement = { kind: 'confirmed'; batch: Batch } | { kind: 'pending' } | { kind: 'unlinked' } | { kind: 'substitute' } | { kind: 'beyond' };

function place(dev: DeviceState | undefined, ref: { id: string; author: string; counter: number }): Placement {
  if (!dev || !dev.report.attributed) return { kind: 'unlinked' };
  const removed = dev.cutChains.length > 0;
  let first: Batch | null = null;
  let all = true;
  for (const chain of removed ? dev.cutChains : [dev.chain]) {
    const b = placedIn(chain, ref.counter);
    // A counter a valid batch covers whose hash isn't there: this is not the fact the batch confirmed.
    if (b && !batchCovers(b, ref)) return { kind: 'substitute' };
    if (!b) all = false;
    else first ??= b;
  }
  if (all && first) return { kind: 'confirmed', batch: first };
  // spec 02 §4, 03 §4: from a removed device only what its cut's ancestry covers counts; everything else from it is dropped.
  return removed ? { kind: 'beyond' } : { kind: 'pending' };
}

/** The report for a file refused for its size before it is read (spec 10 §4: at most 100 MB). */
export function proofTooLarge(): ProofReport {
  return failed({ kind: 'too-large' });
}

/** Verify the bytes (or text) of a `.fathom-proof` file. Never throws. */
export function verifyProof(input: Uint8Array | string): ProofReport {
  try {
    return verifyUnsafe(input);
  } catch {
    return failed({ kind: 'unreadable' });
  }
}

interface BindingVersion {
  /** The bound device. */
  device: string;
  ref: { id: string; author: string; counter: number };
  content: FactContent;
}

function verifyUnsafe(input: Uint8Array | string): ProofReport {
  if (input.length > PROOF_MAX_BYTES) return failed({ kind: 'too-large' });
  let text: string;
  try {
    text = typeof input === 'string' ? input : fromUtf8(input);
  } catch {
    return failed({ kind: 'unreadable' });
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return failed({ kind: 'unreadable' });
  }
  if (!isObj(doc) || doc.format !== PROOF_FORMAT || !isInt(doc.version)) return failed({ kind: 'unreadable' });
  if (doc.version > PROOF_VERSION) return failed({ kind: 'newer' });
  if (doc.version !== PROOF_VERSION) return failed({ kind: 'unreadable' });
  const { person, name, made, devices, links, timestamps, items } = doc;
  if (typeof person !== 'string' || !HEX64.test(person)) return failed({ kind: 'unreadable' });
  if (typeof name !== 'string' || name.length > PROOF_LIMITS.name || !isInt(made)) return failed({ kind: 'unreadable' });
  if (!Array.isArray(devices) || !Array.isArray(links) || !Array.isArray(timestamps) || !Array.isArray(items)) return failed({ kind: 'unreadable' });
  // Counts first, before any signature is checked.
  if (devices.length > PROOF_LIMITS.devices || links.length > PROOF_LIMITS.links || timestamps.length > PROOF_LIMITS.timestamps || items.length > PROOF_LIMITS.items) return failed({ kind: 'limits' });
  let batchCount = 0;
  const entryDevices = new Set<string>();
  for (const d of devices) {
    if (!isObj(d) || typeof d.device !== 'string' || !HEX64.test(d.device) || !Array.isArray(d.binding) || !Array.isArray(d.batches)) return failed({ kind: 'unreadable' });
    if (entryDevices.has(d.device)) return failed({ kind: 'unreadable' });
    entryDevices.add(d.device);
    if (d.binding.length > PROOF_LIMITS.bindingVersions) return failed({ kind: 'limits' });
    batchCount += d.batches.length;
  }
  if (batchCount > PROOF_LIMITS.batches) return failed({ kind: 'limits' });
  let factCount = 0;
  let mediaCount = 0;
  for (const it of items) {
    if (!isObj(it) || typeof it.item !== 'string' || !/^[0-9a-f]{32}$/.test(it.item) || !PROOF_ITEM_TYPES.includes(it.type as ProofItemType) || !Array.isArray(it.facts) || it.facts.length === 0) {
      return failed({ kind: 'unreadable' });
    }
    if (it.media !== undefined && !Array.isArray(it.media)) return failed({ kind: 'unreadable' });
    if (it.facts.length > PROOF_LIMITS.factsPerItem) return failed({ kind: 'limits' });
    factCount += it.facts.length;
    mediaCount += Array.isArray(it.media) ? it.media.length : 0;
  }
  if (factCount > PROOF_LIMITS.facts || mediaCount > PROOF_LIMITS.media) return failed({ kind: 'limits' });

  const problems: ProofProblem[] = [];
  const seen = new Set<string>();
  const problem = (p: ProofProblem): void => {
    const key = JSON.stringify(p);
    if (!seen.has(key)) (seen.add(key), problems.push(p));
  };
  const cache: VerifyCache = new Set();
  // One fact counts once in the whole file (bindings included), so a batched fact can't be shown as several items or versions.
  const factSeen = new Set<string>();

  // 1. Guardian links: signed by the person, naming the guardian (spec 03 §1, 01 §3). The family id is the link's own tag.
  const guardians = new Set<string>();
  for (const raw of links) {
    const fam = isObj(raw) && Array.isArray(raw.tags) && Array.isArray(raw.tags[2]) ? raw.tags[2][1] : undefined;
    const link = bounded(raw, 0) && typeof fam === 'string' ? parseGuardianLink(raw, fam, cache) : null;
    if (!link || link.child !== person) {
      problem({ kind: 'link' });
      continue;
    }
    guardians.add(link.guardian);
  }
  const allowed = new Set<string>([person, ...guardians]);

  // 2. Batches: every batch of every entry, regrouped by its own signed `device` tag.
  const byDevice = new Map<string, Batch[]>();
  const allBatchIds = new Set<string>();
  let extraDevices = 0;
  for (const d of devices as Obj[]) {
    const entry = d.device as string;
    for (const raw of d.batches as unknown[]) {
      const ev = verified(raw, PROOF_LIMITS.batchContent, cache);
      if (!ev) {
        problem({ kind: 'signature', device: entry });
        continue;
      }
      const b = parseBatch(ev);
      if (!b) {
        problem({ kind: 'batch-shape', device: entry });
        continue;
      }
      if (b.device !== entry) problem({ kind: 'misfiled', device: entry });
      if (allBatchIds.has(b.eventId)) continue;
      allBatchIds.add(b.eventId);
      if (!allowed.has(b.signer)) problem({ kind: 'batch-signer', device: b.device, n: b.n });
      const list = byDevice.get(b.device);
      if (list) list.push(b);
      else {
        // Regrouping can name devices no entry does; the device bound holds for them too.
        if (!entryDevices.has(b.device) && entryDevices.size + ++extraDevices > PROOF_LIMITS.devices) return failed({ kind: 'limits' });
        byDevice.set(b.device, [b]);
      }
    }
  }

  // Bindings: every version of each device's `device` fact that opens with its key. Cuts are gathered from all of them, whoever wrote them.
  const bindings: BindingVersion[] = [];
  const cuts = new Map<string, Set<string>>();
  const removals: { version: BindingVersion; cut: string; carried: unknown }[] = [];
  const hasCreate = new Set<string>();
  for (const d of devices as Obj[]) {
    const device = d.device as string;
    for (const v of d.binding as unknown[]) {
      const ev = isObj(v) ? verified(v.event, PROOF_LIMITS.factContent, cache) : null;
      const tags = ev && ev.kind === KIND_FACT ? readFactTags(ev) : null;
      if (!ev || !tags) {
        problem({ kind: 'signature', device });
        continue;
      }
      if (factSeen.has(ev.id)) {
        problem({ kind: 'binding', device });
        continue;
      }
      factSeen.add(ev.id);
      const c = openWithKey(ev, tags.tierId, (v as Obj).key);
      if (!c || c.type !== 'device' || c.item !== deviceItem(device) || !isObj(c.set)) {
        problem({ kind: 'binding', device });
        continue;
      }
      const version: BindingVersion = { device, ref: { id: ev.id, author: ev.pubkey, counter: tags.counter }, content: c };
      bindings.push(version);
      if (c.op === 'create' && c.set.device === device) hasCreate.add(device);
      const removal = c.set.removal;
      if (isObj(removal) && typeof removal.cut === 'string' && PROOF_CUT_RE.test(removal.cut)) {
        if (!cuts.has(device)) cuts.set(device, new Set());
        cuts.get(device)!.add(removal.cut);
        removals.push({ version, cut: removal.cut, carried: removal.event });
      } else if (removal !== undefined && removal !== null) problem({ kind: 'binding', device });
      // Mode 3 (spec 02 §7): no statements exist yet and this version can't check one, so one that is present is a problem, never ignored.
      if ((c.set.statement !== undefined && c.set.statement !== null) || (c.set.cosign !== undefined && c.set.cosign !== null)) problem({ kind: 'statement', device });
    }
  }

  // Chains and cuts, per device: every device an entry names and every device a batch names.
  const state = new Map<string, DeviceState>();
  const signedBy = new Set<string>();
  for (const device of [...entryDevices, ...[...byDevice.keys()].filter((k) => !entryDevices.has(k))]) {
    const parsed = byDevice.get(device) ?? [];
    const chain = verifyChain(device, parsed, allowed);
    for (const b of chain.valid) signedBy.add(b.signer);
    const linkedBy = [...new Set(chain.valid.map((b) => b.signer))].sort((a, b) => (a === person ? -1 : b === person ? 1 : a < b ? -1 : a > b ? 1 : 0));
    const report: ReportDevice = { device, attributed: chain.valid.length > 0, labelConfirmed: false, label: null, platform: null, length: chain.valid.length, gaps: [], forks: chain.forks, cut: null, removalPending: false, linkedBy };
    if (chain.gapAt !== null && parsed.length > 0) report.gaps = [chain.gapAt];
    const badSignerAt = new Set(problems.flatMap((p) => (p.kind === 'batch-signer' && p.device === device ? [p.n] : [])));
    // spec 10 §2: a missing batch shows as a gap, a substitute as a fork; every fork is reported.
    if (chain.gapAt !== null && parsed.length > 0 && !badSignerAt.has(chain.gapAt)) problem({ kind: 'gap', device, n: chain.gapAt });
    for (const n of chain.forks) problem({ kind: 'fork', device, n });
    // spec 02 §4: a cut names a batch and its ancestry; while the named batch isn't held, everything at n or later is beyond it. Every cut must hold.
    const cutChains: Batch[][] = [];
    for (const cut of cuts.get(device) ?? []) {
      const n = cutN(cut);
      report.cut = report.cut === null ? n : Math.min(report.cut, n);
      if (n === 0) {
        cutChains.push([]);
        continue;
      }
      const ancestry = cutAncestry(device, parsed, allowed, n, cut.slice(cut.indexOf(':') + 1));
      cutChains.push(ancestry ?? chain.valid.filter((b) => b.n < n));
    }
    state.set(device, { device, chain: chain.valid, cutChains, report });
  }
  // spec 03 §1: nothing in a file with no batch of the person's is tied to them.
  if (![...state.values()].some((s) => s.report.attributed)) problem({ kind: 'no-batch' });

  // Binding versions now that every chain and cut is known: a label only from confirmed versions; a removal must be confirmed or carried by an allowed identity removal.
  const confirmedBinding = (v: BindingVersion): boolean => place(state.get(v.ref.author), v.ref).kind === 'confirmed';
  // A removal written by a linked device that hasn't batched it yet is as trustworthy as a version not yet confirmed (spec 10 §4): its cut applies and it is no problem.
  // One from a device nothing ties to the person (or one removed before it) is a problem. Per cut, a confirmed removal outranks a not-yet-confirmed one.
  const settled = new Map<string, 'confirmed' | 'pending'>();
  for (const r of removals) {
    const carried = r.carried === undefined ? null : identityRemoval(r.carried, r.version.device, cache);
    const override = carried !== null && allowed.has(carried.signer) && carried.cut === r.cut;
    const kind = override ? 'confirmed' : place(state.get(r.version.ref.author), r.version.ref).kind;
    const key = `${r.version.device}|${r.cut}`;
    if (kind === 'confirmed') settled.set(key, 'confirmed');
    else if (kind === 'pending') {
      if (settled.get(key) !== 'confirmed') settled.set(key, 'pending');
    }
    else problem({ kind: 'removal', device: r.version.device });
  }
  for (const [key, how] of settled) if (how === 'pending') state.get(key.slice(0, key.indexOf('|')))!.report.removalPending = true;
  for (const s of state.values()) {
    const own = bindings
      .filter((v) => v.device === s.device && confirmedBinding(v))
      .sort((a, b) => byL({ l: a.content.l, id: a.ref.id }, { l: b.content.l, id: b.ref.id }));
    let fields: Obj = {};
    for (const v of own) {
      if (v.content.op === 'create' && v.content.set?.device === s.device) s.report.labelConfirmed = true;
      fields = applySet(v.content.op === 'create' ? {} : fields, v.content.set ?? {});
    }
    if (s.report.labelConfirmed) {
      s.report.label = str(fields.label, 64) ?? null;
      s.report.platform = str(fields.platform, 32) ?? null;
    }
  }

  // Timestamps (spec 03 §5, 06 §4): present for a batch in this file; never checked against Bitcoin here.
  // The batches a proof can count for: those on a chain followed (or a removal's ancestry) of a device tied to the person, which are the only ones that place a fact.
  const attributedBatches = new Set<string>();
  for (const s of state.values()) {
    if (!s.report.attributed) continue;
    for (const b of s.chain) attributedBatches.add(b.eventId);
    for (const c of s.cutChains) for (const b of c) attributedBatches.add(b.eventId);
  }
  // Form and header only, here: which proof texts start from their batch's id (at most 4 distinct per batch). Reading them is done where a version needs it (`anchorOfBatch`).
  const candidates = new Map<string, string[]>();
  for (const ts of timestamps) {
    const ok = isObj(ts) && typeof ts.batch === 'string' && allBatchIds.has(ts.batch) && typeof ts.ots === 'string' && ts.ots.length > 0 && ts.ots.length <= PROOF_LIMITS.ots && ts.ots.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(ts.ots);
    if (!ok) {
      problem({ kind: 'timestamp', batch: isObj(ts) && typeof ts.batch === 'string' && HEX64.test(ts.batch) ? ts.batch : '' });
      continue;
    }
    const batch = ts.batch as string;
    const ots = ts.ots as string;
    // A proof that does not open with this batch's id is not about it, and costs no replay.
    if (!startsFromBatch(ots, batch)) {
      problem({ kind: 'timestamp-batch', batch });
      continue;
    }
    // Only a batch that places a fact can have a proof count, so a proof for any other is not read at all.
    if (!attributedBatches.has(batch)) continue;
    const list = candidates.get(batch) ?? [];
    if (list.length < MAX_PROOFS_PER_BATCH && !list.includes(ots)) list.push(ots);
    candidates.set(batch, list);
  }
  // What a batch's proofs say, read once, when a version it confirms is met (or at the end, for the problems of the rest) and while the file's replay budget lasts.
  const anchored = new Map<string, AnchorState>();
  let work = 0;
  let overBudget = false;
  const anchorOfBatch = (batch: string): AnchorState => {
    const had = anchored.get(batch);
    if (had) return had;
    let best: AnchorState = NO_ANCHOR;
    for (const ots of candidates.get(batch) ?? []) {
      // One budget for the whole file, checked before each proof: a proof may cost up to MAX_WORK_BYTES, so none is read unless that much is still unspent, and the total never passes the limit.
      if (work + MAX_WORK_BYTES > MAX_PROOF_WORK_PER_FILE) {
        overBudget = true;
        break;
      }
      const reading = readProof(ots, batch);
      work += reading.ok ? reading.work : MAX_WORK_BYTES;
      if (!reading.ok) problem({ kind: 'timestamp-unreadable', batch });
      else if (!reading.commits) problem({ kind: 'timestamp-batch', batch });
      else best = betterAnchor(best, anchorOf(reading.attestations));
    }
    anchored.set(batch, best);
    return best;
  };

  // Items.
  const reportItems: ReportItem[] = [];
  const itemSeen = new Set<string>();
  const itemAuthors = new Set<string>();
  for (const it of items as Obj[]) {
    const item = it.item as string;
    const type = it.type as ProofItemType;
    if (itemSeen.has(`${type}:${item}`)) return failed({ kind: 'unreadable' });
    itemSeen.add(`${type}:${item}`);
    let itemFailed = false;
    const fail = (p: ProofProblem): void => {
      itemFailed = true;
      problem(p);
    };
    const versions: (ReportVersion & { l: string | null; counter: number; fold: FoldInput | null; refs: MediaRef[] })[] = [];
    let keyed = 0;
    for (const f of it.facts as unknown[]) {
      const ev = isObj(f) ? verified(f.event, PROOF_LIMITS.factContent, cache) : null;
      const tags = ev && ev.kind === KIND_FACT ? readFactTags(ev) : null;
      if (!ev || !tags) {
        fail({ kind: 'signature', item });
        continue;
      }
      if (factSeen.has(ev.id)) {
        fail({ kind: 'duplicate', item });
        continue;
      }
      factSeen.add(ev.id);
      itemAuthors.add(ev.pubkey);
      // spec 03 §3: the fact's salted hash at its counter's place in a batch of its device.
      const placed = place(state.get(ev.pubkey), { id: ev.id, author: ev.pubkey, counter: tags.counter });
      let vstate: VersionState;
      if (placed.kind === 'unlinked') {
        vstate = 'unlinked';
        fail({ kind: 'not-linked', device: ev.pubkey, item });
      } else if (placed.kind === 'substitute') {
        vstate = 'refused';
        fail({ kind: 'not-in-batch', item });
      } else if (placed.kind === 'beyond') {
        vstate = 'refused';
        fail({ kind: 'beyond-cut', item });
      } else vstate = placed.kind;
      const batch = placed.kind === 'confirmed' ? placed.batch : null;
      const key = isObj(f) ? (f as Obj).key : undefined;
      let shown: VersionText | null = null;
      let l: string | null = null;
      let fold: FoldInput | null = null;
      let refs: MediaRef[] = [];
      if (key !== undefined) {
        keyed++;
        const opened = openWithKey(ev, tags.tierId, key);
        if (!opened) fail({ kind: 'key', item });
        else if (opened.item !== item || opened.type !== type) fail({ kind: 'mismatch', item });
        else {
          l = opened.l;
          // A version from a device not linked to the person is never shown as matching what was signed.
          if (vstate !== 'unlinked') shown = textOf(opened.op, opened.set);
          if (vstate === 'confirmed' || vstate === 'pending') {
            fold = { id: ev.id, author: ev.pubkey, content: opened };
            refs = mediaRefsOf(opened);
          }
        }
      }
      versions.push({
        id: ev.id, createdAt: ev.created_at, device: ev.pubkey, state: vstate, batchN: batch?.n ?? null, signer: batch?.signer ?? null,
        linkedBy: state.get(ev.pubkey)?.report.linkedBy ?? [], anchor: batch ? anchorOfBatch(batch.eventId) : NO_ANCHOR, shown, l, counter: tags.counter, fold, refs,
      });
    }
    const withheld: ReportItem['withheld'] = keyed === versions.length ? 'none' : keyed === 0 ? 'all' : 'part';
    if (versions.length > 0 && withheld === 'part') fail({ kind: 'part-withheld', item });
    // Order: by `l`, then event id, when every version's `l` is known (spec 05 §3). A withheld version hides its `l`, so then the order is the one the file's own structure
    // gives and no file order enters it: versions in no batch (newer than any in one) last, then by confirming batch counter, then the fact's counter on its device,
    // then event id. On one device that is the order they were written in; across devices it is arbitrary but fixed. The last of them is the item's "latest".
    if (versions.length > 0 && versions.every((v) => v.l !== null)) versions.sort((a, b) => byL({ l: a.l!, id: a.id }, { l: b.l!, id: b.id }));
    else if (versions.length > 1) versions.sort((a, b) => Number(a.batchN === null) - Number(b.batchN === null) || (a.batchN ?? 0) - (b.batchN ?? 0) || a.counter - b.counter || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    // The current form (spec 06 §3): the app's fold over disclosed facts from linked devices, any of them free to act (this screen has no family to judge authority by).
    let current: VersionText | null = null;
    if (withheld === 'none') {
      const folded = foldItem(versions.flatMap((v) => (v.fold ? [v.fold] : [])), () => ({ ok: true })).state;
      if (folded) current = textOf(folded.tombstoned ? 'tombstone' : folded.done ? 'tick' : 'current', folded.fields);
    }
    // Media (spec 10 §4): each file opens with its key and its hash matches; it is tied to the item when a disclosed version from a linked device names it with that key.
    const media: ReportMedia[] = [];
    const named = versions.flatMap((v) => v.refs);
    for (const m of Array.isArray(it.media) ? (it.media as unknown[]) : []) {
      if (!isObj(m) || typeof m.sha256 !== 'string' || !HEX64.test(m.sha256) || typeof m.key !== 'string' || !HEX64.test(m.key) || typeof m.data !== 'string' || media.some((x) => x.sha256 === m.sha256)) {
        fail({ kind: 'media', item });
        continue;
      }
      const ref = named.find((r) => r.sha256 === m.sha256 && r.key === m.key);
      let plain: Uint8Array | null = null;
      try {
        plain = decryptMedia(fromBase64(m.data), m.key, m.sha256);
      } catch {
        fail({ kind: 'media', item });
      }
      const tie: MediaTie = ref ? 'named' : withheld === 'none' ? 'unnamed' : 'withheld';
      if (tie === 'unnamed') fail({ kind: 'media-unnamed', item });
      const photo = plain !== null && ref?.type === 'photo' && ref.mime !== null && ref.mime.startsWith('image/') ? plain : null;
      media.push({ sha256: m.sha256, opens: plain !== null, tie, type: ref?.type ?? null, mime: ref?.mime ?? null, photo });
    }
    const confirmed = versions.length > 0 && versions.every((v) => v.state === 'confirmed');
    reportItems.push({
      item,
      type,
      withheld,
      confirmed,
      // The latest version's own batch, as the timeline does; only a confirmed version has one.
      anchor: versions.length > 0 ? versions[versions.length - 1]!.anchor : NO_ANCHOR,
      at: versions.reduce((m, v) => Math.min(m, v.createdAt), Number.MAX_SAFE_INTEGER),
      current,
      versions: versions.map(({ id, createdAt, device, state: s, batchN, signer, linkedBy, anchor, shown }) => ({ id, createdAt, device, state: s, batchN, signer, linkedBy, anchor, shown })),
      media,
      failed: itemFailed,
    });
  }
  // A device whose facts are in the file needs a binding that names it.
  for (const device of itemAuthors) if (state.get(device)?.report.attributed && !hasCreate.has(device)) problem({ kind: 'binding', device });
  if (reportItems.length === 0) problem({ kind: 'empty' });
  // The proofs of batches no included item sits in are still read (a hostile one is still a problem), after the ones that count, while the budget lasts.
  for (const batch of candidates.keys()) anchorOfBatch(batch);
  if (overBudget) problem({ kind: 'timestamps-over' });
  reportItems.sort((a, b) => a.at - b.at || (a.item < b.item ? -1 : a.item > b.item ? 1 : 0));

  // spec 10 §5 headline: problems, or how many items carry a Bitcoin timestamp that was not checked against Bitcoin. Nothing offline can say more, so there is no third kind.
  const headline: ProofHeadline = problems.length > 0 ? { kind: 'problems' } : { kind: 'bitcoin', n: reportItems.filter((i) => i.anchor.kind === 'bitcoin').length, m: reportItems.length };
  return {
    headline,
    problems,
    person,
    name,
    made,
    devices: [...state.values()].map((s) => s.report),
    guardians: [...guardians].filter((g) => signedBy.has(g)).sort(),
    items: reportItems,
  };
}
