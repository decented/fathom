import {
  buildRootLock, createVault, type FamilyRecord, HEX32, HEX64, type IdentitySigner, itemKey, type KeyStore, META, newId, parseFamilyRecord, parseWire, PALETTE, resolveFamilyRecord, type SaveRequest,
  type VaultEntry, type VerifiedEvent, verifySignedEvent, wireJson,
} from '../core';
import { buildGuardianHelloParts, guardianJoinPlaintext, rewrapGuardianHello } from '../core/family/guardian-join';
import { openIdentityWrap } from '../core/sync/identity-wrap';
import { hasDeviceSetupReservation, type DeviceDb } from './device-db';
import {
  allowAlwaysRoundTrip, CorruptSetup, type FirstRunDeps, type FirstRunHost, type FirstRunOutcome, type FirstRunSetup, isJoinState, readSetup, type SetupBody, SetupConflict,
  STYLE_IDS, type StyleId, Stop, writeProgress,
} from './first-run';
import { decodeGuardianInvite, encodeGuardianInvite, type GuardianInvite, GUARDIAN_INVITE_VALID_SEC, JOIN_CHAIN_MAX } from './guardian-invite-link';
import { readSealedJson, readSetupAnswers, writeSealedJson, writeSetupAnswers } from './key-names';
import type { SetupPatch } from './device-db';
import { vaultConfigFact } from './records';
import type { SessionKeyStore } from './runtime-ports';
import { noteJoinStage, type JoinStageSink } from './join-trace';

// The invited guardian's join (spec 01 §6 steps 5–6; M4 task 11c, the two-step join approved by the owner on 31 October 2026), as first run's states after
// sign-in (first-run.ts `JOIN_ORDER`), each written before its effect and resumed from the saved state:
//
//   joinFinding  read the gift wraps addressed to the person's identity on the invite's relays (a setup-scoped connection: the family is not set, so no ordinary
//                lane runs), open them through the signer, and keep the newest family record signed by the invite's managing guardian, for the invite's family,
//                that names the person as a guardian. The vault rule (04 §3): every relay answered, every root lock to the identity opened or settled as junk
//                (Ruling 1 of 10 November 2026, below), none for a vault the record does not name as someone else's (conservative: such a lock may be the
//                person's own vault from before; then this is not a first vault).
//   joinFound    "{managing guardian} added you to their family. Join?" with the style (13 §3); the name and colour are the record's. If any wrap was refused
//                and never opened (junk or not, on the relays still or not), or what was refused can't be read, "Have you used Fathom before?" first (04 §3's
//                exception): a yes ends the join as `usedBefore`.
//   joinStyled   the vault's ids are fixed;           joinVault   the vault is made (04 §3) and its root locked to the identity;
//   joinLocked   the lock is stored (so the export carries it) and the reply is built: `{ kind: "guardian", code, vault, proof }` (06 §5 (b)), the proof made by
//                the person's signer (NIP-44 to the managing guardian over the join tuple);
//   joinHello    the reply is sent to the invite's relays;
//   joinWaiting  the wraps are read again until the versions kept make the family's chain from the invite's pinned version 1 up to a version from the managing
//                guardian that lists exactly this vault (`wholeChain`); every so often the reply is sent again in a fresh wrap (the managing guardian then wraps
//                the chain to the identity again, 01 §6);
//   joinAnchored that chain is the device's first (trust anchor: the invite's anchor, version 1's author, 01 §3);
//   joinBound    this device binds itself (02 §2 case 1, a first device) and saves its `vault.config` and `settings` facts; then `done`.
// Then the ordinary lanes run: the self-binding `devices` hello goes to the managing guardian (devices-hello.ts), who lists the device and delivers the family's
// keys to it (attested-devices.ts).

const INVITE_NAME = 'join:invite';
const RECORD_NAME = 'join:record';
/** The wraps opened through the signer, and the vaults of the root locks among them: kept for the join's lifetime, never evicted (Ruling 1). */
const OPENED_NAME = 'join:opened';
/** Per wrap the signer refused after a passing own-key round trip (Ruling 1): the refusals counted, the monotonic time credited between them, whether it is junk,
 * and whether Try again gave it one more ask. */
const REFUSED_NAME = 'join:refused';
const HELLO_NAME = 'join:hello';
/** The record versions of the invite's family kept so far (the managing guardian's device sends a copy of each to a joining guardian, sync/guardian-chain.ts). */
const CHAIN_NAME = 'join:chain';
/** Wraps the join remembers at most, opened, junk and refused together (Ruling 1): past it the join ends `too-many-messages`, never `relays-unreachable`. */
const SETTLED_MAX = 4096;
/** While waiting for the version that lists the vault, the reply is sent again (a fresh wrap of the same reply) at most this often (seconds): wraps on public
 * relays can be pruned, and the managing guardian wraps the chain to the identity again when it arrives (spec 01 §6). */
export const JOIN_RESEND_SEC = 600;
/** Wraps opened in one read at most, the own-key round trip after a refusal counted among them; the rest wait for the next read. */
const OPEN_PER_RUN = 48;
/** Signer refusals in a row that end a read's asking (then the round trip): a signer that refuses everything is not asked for every wrap. */
const REFUSED_IN_ROW = 3;
/** Refused wraps not yet junk asked again in one run at most, after every other wrap (Ruling 1). */
const RETRIED_PER_RUN = 3;
/** A refused wrap is junk at its third counted refusal, once at least `JUNK_SPAN_MS` of monotonic time is credited between its counted refusals (Ruling 1;
 * `Refusal`): a burst within seconds never classes one, and neither does a wall clock stepped forward (V-join-junk F4). */
const JUNK_REFUSALS = 3;
const JUNK_SPAN_MS = 600_000;
/** Across page loads, a load's first counted refusal is credited the wall-clock time since the last one, at most this (session decision on Ruling 1 point 2). */
const LOAD_CREDIT_MAX_MS = 300_000;
/** Versions by an author not (yet) known to sign the family's chain, kept at most (the lowest versions first): a version signed after a hand-over can arrive before
 * the version naming its signer. Junk lands here, so it can never crowd out the chain. */
const UNPLACED_MAX = 16;

export async function readJoinInvite(ks: KeyStore): Promise<GuardianInvite | null> {
  const raw = await readSealedJson(ks, INVITE_NAME);
  return raw && typeof raw['invite'] === 'string' ? decodeGuardianInvite(raw['invite']) : null;
}
/** The record the join holds (found, or the one that lists the vault), checked. */
async function readJoinRecord(ks: KeyStore): Promise<VerifiedEvent | null> {
  const raw = await readSealedJson(ks, RECORD_NAME);
  if (!raw || typeof raw['wire'] !== 'string') return null;
  try { return verifySignedEvent(parseWire(raw['wire'])); } catch { return null; }
}

type Parsed = { event: VerifiedEvent; record: FamilyRecord };
const byVersionThenId = (x: Parsed, y: Parsed): number => x.record.version - y.record.version || (x.event.id < y.event.id ? -1 : 1);

/** The invite's version 1 among `parsed`: exactly the pinned event (its id), version 1, signed by the invite's anchor, of the invite's family. */
const pinnedFirst = (parsed: readonly Parsed[], invite: GuardianInvite): Parsed | undefined =>
  parsed.find((value) => value.event.id === invite.first && value.record.version === 1 && value.record.author === invite.anchor && value.record.familyId === invite.familyId);

/**
 * Which of `kept` and `found` a joining device keeps (spec 01 §3; M4 task 11c): versions of the invite's family from 1 to `JOIN_CHAIN_MAX`; of version 1 only the
 * invite's pinned event; later versions only from an author who can sign the chain (the anchor, the invite's managing guardian, or one a kept version hands over
 * to), one per version and author (the lower event id, as the record rules break a tie); the versions the pinned chain resolves are kept as resolved (one per
 * version), and the version after its head only from the signer the head names. Versions by any other author wait among at most `UNPLACED_MAX`. So a flood of
 * versions signed by anyone else never fills what is kept, and versions that arrive out of order are not lost.
 */
export function keepJoinVersions(kept: readonly VerifiedEvent[], found: readonly VerifiedEvent[], invite: GuardianInvite): VerifiedEvent[] {
  const all = new Map<string, Parsed>();
  for (const event of [...kept, ...found]) {
    if (all.has(event.id)) continue;
    const record = parseFamilyRecord(event);
    if (!record || record.familyId !== invite.familyId || record.version < 1 || record.version > JOIN_CHAIN_MAX) continue;
    if (record.version === 1 && (event.id !== invite.first || record.author !== invite.anchor)) continue;
    all.set(event.id, { event, record });
  }
  // The authors who can sign the chain: the anchor, the managing guardian the invite names, and whoever a version by one of them hands over to.
  const signers = new Set([invite.anchor, invite.managing]);
  for (let grew = true; grew;) {
    grew = false;
    for (const { record } of all.values()) if (signers.has(record.author) && record.handoverTo && !signers.has(record.handoverTo)) { signers.add(record.handoverTo); grew = true; }
  }
  const placed = new Map<string, Parsed>(), unplaced: Parsed[] = [];
  for (const value of [...all.values()].sort(byVersionThenId)) {
    if (!signers.has(value.record.author)) { unplaced.push(value); continue; }
    const key = `${value.record.version}:${value.record.author}`;
    if (!placed.has(key)) placed.set(key, value);
  }
  // What the pinned chain resolves stands for its versions; the next version is kept only from the signer the head names.
  const candidates = [...placed.values()];
  const first = pinnedFirst(candidates, invite);
  let out = candidates, waiting = unplaced;
  if (first) {
    const chain = resolveFamilyRecord(candidates.map((value) => value.record), invite.anchor, invite.familyId, [first.record]);
    const head = chain.at(-1)!, onChain = new Set(chain.map((record) => record.eventId)), next = head.handoverTo ?? head.managing;
    const stands = ({ event, record }: Parsed): boolean => onChain.has(event.id) || record.version > head.version + 1 || record.version === head.version + 1 && record.author === next;
    out = candidates.filter(stands);
    waiting = unplaced.filter(stands);
  }
  return [...out.sort(byVersionThenId), ...waiting.slice(0, UNPLACED_MAX)].map((value) => value.event);
}

/** Adds `found` to the versions kept for the invite's family (`keepJoinVersions`) and returns all of them. */
async function keepChain(ks: KeyStore, invite: GuardianInvite, found: readonly VerifiedEvent[]): Promise<VerifiedEvent[]> {
  const raw = await readSealedJson(ks, CHAIN_NAME).catch(() => null), held: VerifiedEvent[] = [];
  for (const wire of raw && Array.isArray(raw['wires']) ? raw['wires'] as unknown[] : []) {
    if (typeof wire !== 'string') continue;
    let event: VerifiedEvent | null; try { event = verifySignedEvent(parseWire(wire)); } catch { event = null; }
    if (event) held.push(event);
  }
  const kept = keepJoinVersions(held, found, invite);
  if (kept.length !== held.length || kept.some((event, index) => event.id !== held[index]!.id)) {
    await writeSealedJson(ks, CHAIN_NAME, { wires: kept.map((event) => wireJson(event)) });
  }
  return kept;
}

/**
 * The family's whole accepted chain from the invite's pinned version 1, if the versions found make one whose head is signed by the invite's managing guardian and
 * lists `lists`: a device trusts a self-bound binding only by judging the version its `device` fact names and every later one (02 §2), so a joining device starts
 * from version 1, never from the version that names it (01 §3: the accepted chain never starts lower later). The anchor is the invite's (version 1's author: the
 * managing guardian, unless a hand-over came since); a version 1 with another id is never the start, whoever sent it. Null while a version is missing.
 */
export function wholeChain(all: readonly VerifiedEvent[], invite: GuardianInvite, lists: (record: FamilyRecord) => boolean): { anchor: string; events: VerifiedEvent[] } | null {
  const chain = chainFromFirst(all, invite);
  // The newest version of the resolved chain that lists the vault, signed by the invite's managing guardian: the chain up to it is what this device trusts.
  let end = -1;
  for (let index = chain.length - 1; index >= 0; index--) if (chain[index]!.record.author === invite.managing && chain[index]!.record.managing === invite.managing && lists(chain[index]!.record)) { end = index; break; }
  if (end < 0) return null;
  return { anchor: invite.anchor, events: chain.slice(0, end + 1).map((value) => value.event) };
}

/** The versions among `all` on the family's chain resolved from the invite's pinned version 1 (01 §3), in order; none while that version has not arrived. A version
 * that does not chain from it (a higher version kept while one below is missing, or one signed by an author the chain never hands over to) is not on it. */
function chainFromFirst(all: readonly VerifiedEvent[], invite: GuardianInvite): Parsed[] {
  const parsed = all.flatMap((event) => { const record = parseFamilyRecord(event); return record && record.familyId === invite.familyId ? [{ event, record }] : []; });
  const first = pinnedFirst(parsed, invite);
  if (!first) return [];
  const chain = resolveFamilyRecord(parsed.filter((value) => value.record.version !== 1 || value === first).map((value) => value.record), invite.anchor, invite.familyId, [first.record]);
  if (chain[0]?.eventId !== invite.first) return [];
  const byId = new Map(parsed.map((value) => [value.event.id, value]));
  return chain.map((record) => byId.get(record.eventId)!);
}

/** The wraps already opened through the signer, and the vaults of the root locks among them (for the vault rule). */
async function readOpened(ks: KeyStore): Promise<{ ids: Set<string>; locks: Set<string> }> {
  const raw = await readSealedJson(ks, OPENED_NAME).catch(() => null);
  const list = (key: string, re: RegExp): string[] => raw && Array.isArray(raw[key]) ? (raw[key] as unknown[]).filter((id): id is string => typeof id === 'string' && re.test(id)) : [];
  return { ids: new Set(list('ids', HEX64)), locks: new Set(list('locks', HEX32)) };
}

/**
 * A wrap the signer refused, counted only after a passing own-key round trip (Ruling 1). `span` is the time credited between its counted refusals. Within a
 * page load it is the monotonic clock's (`FirstRunDeps.monotonic`: `boot`, the reading `at`), so no step of the wall clock (an NTP correction, the person
 * setting it) moves it (V-join-junk F4). A reload restarts that clock, so a load's first counted refusal is credited the wall-clock time since the last one
 * (`wall`, seconds), clamped to 0 to `LOAD_CREDIT_MAX_MS` (session decision on Ruling 1 point 2): a step back credits nothing, a step forward at most 5
 * minutes, a burst of reloads only the seconds that passed. `seq` orders the counted refusals (the least recent is asked again first). `junk` never clears.
 * `again`: Try again gave this junk wrap one more ask, not yet made; it is asked, but withholds nothing (V-join-junk F5).
 */
type Refusal = { n: number; span: number; boot: string; at: number; wall: number; seq: number; junk: boolean; again: boolean };
/** A refused wrap that withholds every verdict but `has-vault` (04 §3): one not settled as junk. */
const withholds = (r: Refusal | undefined): boolean => r !== undefined && !r.junk;
/** The refused wraps (`join:refused`), and `lost`: the value, or an entry of it, could not be read (now, or before: it is kept in the value once seen). */
type Refused = { wraps: Map<string, Refusal>; lost: boolean };
const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
function parseRefusal(value: unknown): [string, Refusal] | null {
  if (typeof value !== 'object' || value === null) return null;
  const { id, n, span, boot, at, wall, seq, junk, again } = value as Record<string, unknown>;
  if (typeof id !== 'string' || !HEX64.test(id) || typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || !isTime(span) || typeof boot !== 'string' || !isTime(at)
    || !isTime(wall) || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0 || typeof junk !== 'boolean' || typeof again !== 'boolean') return null;
  return [id, { n, span, boot, at, wall, seq, junk, again: junk && again }];
}
/**
 * Reads `join:refused`. An unreadable value counts as none for asking, so its wraps are asked again (and withhold again), and it is `lost`: then "Have you
 * used Fathom before?" is asked, since a wrap it named may be a lock no relay returns any more (V-join-junk F2). Fails closed both ways.
 */
async function readRefused(ks: KeyStore): Promise<Refused> {
  let raw: Record<string, unknown> | null;
  try { raw = await readSealedJson(ks, REFUSED_NAME); } catch { return { wraps: new Map(), lost: true }; }
  const wraps = new Map<string, Refusal>();
  if (raw === null) return { wraps, lost: false };
  let lost = raw['lost'] === true || !Array.isArray(raw['wraps']);
  for (const value of Array.isArray(raw['wraps']) ? raw['wraps'] as unknown[] : []) {
    const entry = parseRefusal(value);
    if (entry) wraps.set(entry[0], entry[1]); else lost = true;
  }
  return { wraps, lost };
}
/** Writes `join:refused`; `lost` stays in the value, so a rewrite never drops what an unreadable value hid. */
const writeRefused = (ks: KeyStore, refused: Refused): Promise<void> => writeSealedJson(ks, REFUSED_NAME, {
  wraps: [...refused.wraps].map(([id, r]) => ({ id, n: r.n, span: r.span, boot: r.boot, at: r.at, wall: r.wall, seq: r.seq, junk: r.junk, again: r.again })), ...(refused.lost ? { lost: true } : {}),
});
/**
 * 04 §3's exception (Ruling 1; V-join-junk F1, F2): "Have you used Fathom before?" is asked whenever a wrap was refused and never opened, junk or not, whether
 * a relay still returns it or not (an opened wrap leaves `join:refused`), and whenever what was refused can't be read. A refused wrap no relay returns any
 * more stops withholding, but it may have been the person's old root lock.
 */
const askBefore = (refused: Refused): boolean => refused.lost || refused.wraps.size > 0;

/** What the join screen shows: the managing guardian's name in the record found, if any, and whether "Have you used Fathom before?" must be asked first
 * (`askBefore`: a wrap was refused and never opened, so a lock may be among them: 04 §3's exception, Ruling 1). */
export async function joinSummary(ks: KeyStore): Promise<{ managing: string | null; askUsedBefore: boolean }> {
  const event = await readJoinRecord(ks), record = event ? parseFamilyRecord(event) : null;
  return { managing: record?.guardians.find((g) => g.pubkey === record.managing)?.name ?? null, askUsedBefore: askBefore(await readRefused(ks)) };
}

/**
 * Try again, the person's own press on the join screen (never a timer, Ruling 1): each wrap settled as junk gets one more ask, at most 3 a run after every
 * wrap that withholds. It stays junk: its count and credited time are kept, so a refusal after a passing round trip leaves it junk at once; one that opens is
 * settled as opened. Until asked it withholds nothing, so the hold never grows with the junk (V-join-junk F5), and "Have you used Fathom before?" is asked
 * regardless. Opened wraps are kept.
 */
export async function askJunkAgain(ks: KeyStore): Promise<void> {
  const refused = await readRefused(ks);
  if (![...refused.wraps.values()].some((r) => r.junk && !r.again)) return;
  for (const r of refused.wraps.values()) if (r.junk) r.again = true;
  await writeRefused(ks, refused);
}

type JoinPorts = { db: DeviceDb; keyStoreFor(profileId: string): SessionKeyStore };
const TRIES = 4;

/** After sign-in from an invite (state `signedIn`): keeps the invite sealed and moves to `joinFinding`. */
export async function beginJoin(ports: JoinPorts, profileId: string, invite: GuardianInvite): Promise<{ ok: true } | { ok: false; reason: 'wrong-state' | 'keys-locked' }> {
  const ks = ports.keyStoreFor(profileId);
  if (!(await ks.unlockGrace())) { ks.lock(); return { ok: false, reason: 'keys-locked' }; }
  try {
    for (let i = 0; i < TRIES; i++) {
      const row = await ports.db.profile(profileId);
      if (!row || hasDeviceSetupReservation(row)) return { ok: false, reason: 'wrong-state' };
      const s = readSetup(row);
      if (s?.state === 'joinFinding') return { ok: true };
      if (s?.state !== 'signedIn') return { ok: false, reason: 'wrong-state' };
      await writeSealedJson(ks, INVITE_NAME, { invite: encodeGuardianInvite(invite) });
      const w = await writeProgress(ports.db, profileId, s.seq, { v: 1, state: 'joinFinding' });
      if (w.ok) return { ok: true };
      if (w.reason === 'no-profile') return { ok: false, reason: 'wrong-state' };
    }
    return { ok: false, reason: 'wrong-state' };
  } finally { ks.lock(); }
}

/**
 * "Join?" answered yes, with the style (13 §3) and this device's label: `joinFound` -> `joinStyled`. When a wrap was refused and never opened (`askBefore`), only with
 * "Have you used Fathom before?" answered no (`usedBefore: false`; a yes goes to first-run.ts `answerUsedBefore`). The label, platform and style are sealed (05 §4). The
 * profile is open (its join found the record), so this runs with the open session's KeyStore (`withHost`); the caller then asks the work to run again.
 */
export async function chooseJoin(db: DeviceDb, ks: KeyStore, profileId: string, a: { style: StyleId; deviceLabel: string; platform: string; usedBefore?: false }, trace?: JoinStageSink): Promise<{ ok: true } | { ok: false; reason: 'wrong-state' | 'invalid' | 'used-before-unanswered' }> {
  if (!(STYLE_IDS as readonly string[]).includes(a.style) || !a.deviceLabel || a.deviceLabel.length > 64 || !a.platform || a.platform.length > 32) return { ok: false, reason: 'invalid' };
  {
    for (let i = 0; i < TRIES; i++) {
      noteJoinStage(trace, 'PROFILE_READ', 'ENTER');
      const row = await db.profile(profileId);
      noteJoinStage(trace, 'PROFILE_READ', 'RETURN');
      if (!row || hasDeviceSetupReservation(row)) return { ok: false, reason: 'wrong-state' };
      const s = readSetup(row);
      if (s?.state === 'joinStyled') return { ok: true };
      if (s?.state !== 'joinFound') return { ok: false, reason: 'wrong-state' };
      // 04 §3's exception (Ruling 1): with a wrap refused and never opened, or what was refused unreadable, no vault is made until the person answered
      // "Have you used Fathom before?" no.
      if (a.usedBefore !== false && askBefore(await readRefused(ks))) return { ok: false, reason: 'used-before-unanswered' };
      noteJoinStage(trace, 'ANSWERS_WRITE', 'ENTER');
      await writeSetupAnswers(ks, { deviceLabel: a.deviceLabel, platform: a.platform, style: a.style });
      noteJoinStage(trace, 'ANSWERS_WRITE', 'RETURN');
      noteJoinStage(trace, 'PROGRESS_CAS', 'ENTER');
      const w = await writeProgress(db, profileId, s.seq, { ...s, state: 'joinStyled' });
      noteJoinStage(trace, 'PROGRESS_CAS', 'RETURN');
      if (w.ok) return { ok: true };
      if (w.reason === 'no-profile') return { ok: false, reason: 'wrong-state' };
    }
    return { ok: false, reason: 'wrong-state' };
  }
}

const stop = (outcome: FirstRunOutcome): never => { throw new Stop(outcome); };
const nameOf = (e: unknown): string => (e instanceof Error ? e.name : '');

/** The newest record in `found` signed by the invite's managing guardian, for its family, naming `person` as a guardian, and passing `also`. */
function newest(found: readonly VerifiedEvent[], invite: GuardianInvite, person: string, also: (record: FamilyRecord) => boolean): VerifiedEvent | null {
  let best: { event: VerifiedEvent; record: FamilyRecord } | null = null;
  for (const event of found) {
    const record = parseFamilyRecord(event);
    if (!record || event.pubkey !== invite.managing || record.managing !== invite.managing || record.familyId !== invite.familyId) continue;
    if (!record.guardians.some((g) => g.pubkey === person) || !also(record)) continue;
    if (!best || record.version > best.record.version || record.version === best.record.version && event.id < best.event.id) best = { event, record };
  }
  return best?.event ?? null;
}

/** What one `driveJoin` call has asked of the signer (Ruling 1): the wraps asked, so none is asked twice in a call; the refused wraps not junk asked again, and
 * the junk wraps Try again re-armed asked again (each at most `RETRIED_PER_RUN`); whether the own-key round trip ran. */
type JoinRun = { asked: Set<string>; retried: number; rearmed: number; probed: boolean };
const newRun = (): JoinRun => ({ asked: new Set(), retried: 0, rearmed: 0, probed: false });

/** `ceiling`: a relay's read stopped at its page ceiling (`JoinTransport.readWraps`), so wraps older than what it returned were not seen. */
type InviteRead = { kept: VerifiedEvent[]; locks: string[]; complete: boolean; more: boolean; withheld: boolean; tooMany: boolean; ceiling: boolean };

/**
 * Reads the person's identity wraps from the invite's relays and opens those not opened before (bounded), through the signer. Returns the record versions kept
 * (`keepChain`, with those found this read) and the vault ids of the root locks found; the ids opened are remembered (sealed), so no wrap costs the signer twice.
 *
 * Wraps the signer refuses (Ruling 1 of 10 November 2026, spec 01 §6(a)): new wraps are asked first, newest first; then at most `RETRIED_PER_RUN` refused
 * wraps not yet junk, the least recently counted first; then at most `RETRIED_PER_RUN` junk wraps Try again re-armed, in the same order. After the read's last
 * decrypt, if any wrap was refused, one own-key NIP-44 round trip (`allowAlwaysRoundTrip`): if it fails, times out or finds the signer unavailable, nothing is
 * counted and the run ends waiting (the signer is the problem, not the wrap); if it passes, each refusal counts against its wrap, which is junk at its third
 * counted refusal once `JUNK_SPAN_MS` of monotonic time is credited between its counted refusals (`Refusal`). A junk wrap is never asked again unless re-armed,
 * and never withholds. Any refused wrap not junk in this read withholds every verdict but `has-vault` (`withheld`). A signer failure that is not a refusal is
 * the signer's: never counted, and the run ends waiting. `tooMany`: the wraps remembered reached `SETTLED_MAX` with a new one to ask, or (while finding,
 * `finding`) a relay's read stopped at its page ceiling, so not every wrap can be seen: nothing is asked then. While waiting, the ceiling is only reported
 * (`ceiling`): the wraps read are still asked, since the version waited for may be among them.
 */
async function readInvite(host: FirstRunHost, deps: FirstRunDeps, signal: AbortSignal, invite: GuardianInvite, run: JoinRun, finding: boolean): Promise<InviteRead> {
  if (!deps.join) return stop({ status: 'refused', detail: 'no-transport' });
  const read = await deps.join.readWraps({ relays: invite.relays, person: host.profile.person, signal });
  if (signal.aborted) stop({ status: 'waiting', cause: 'working' });
  const ks = host.keyStore, { ids: opened, locks } = await readOpened(ks), refusedRead = await readRefused(ks), refused = refusedRead.wraps;
  if (finding && read.ceiling) return { kept: await keepChain(ks, invite, []), locks: [...locks], complete: false, more: true, withheld: false, tooMany: true, ceiling: true };
  let refusedChanged = false, openedChanged = false;
  // A wrap opened after a refusal is settled as opened (a stop between the two writes below can leave both).
  for (const id of [...refused.keys()]) if (opened.has(id)) { refused.delete(id); refusedChanged = true; }
  const fresh: VerifiedEvent[] = [], retry: VerifiedEvent[] = [], rearmed: VerifiedEvent[] = [], present = new Set<string>();
  for (const wire of read.wires) {
    let wrap: VerifiedEvent | null;
    try { wrap = verifySignedEvent(parseWire(wire)); } catch { wrap = null; }
    if (!wrap || wrap.kind !== 1059 || present.has(wrap.id)) continue;
    present.add(wrap.id);
    if (opened.has(wrap.id) || run.asked.has(wrap.id)) continue;
    const r = refused.get(wrap.id);
    if (!r) fresh.push(wrap); else if (!r.junk) retry.push(wrap); else if (r.again) rearmed.push(wrap);
  }
  const leastRecent = (x: VerifiedEvent, y: VerifiedEvent): number => refused.get(x.id)!.seq - refused.get(y.id)!.seq || (x.id < y.id ? -1 : 1);
  retry.sort(leastRecent);
  rearmed.sort(leastRecent);
  const records: VerifiedEvent[] = [], refusals: string[] = [];
  let count = 0, row = 0, halted = false, tooMany = false;
  // The error name the signer itself gave for the wrap being opened: `SignerRejected` is that wrap's (an adapter answers a payload it cannot decrypt with it);
  // anything else (asleep, unreachable, timed out) is the signer's.
  let failure = '';
  const signer: IdentitySigner = { pubkey: host.signer.pubkey, signEvent: (t) => host.signer.signEvent(t), nip44: {
    encrypt: (peer, text) => host.signer.nip44.encrypt(peer, text),
    decrypt: (peer, text) => host.signer.nip44.decrypt(peer, text).catch((error: unknown) => { failure = nameOf(error); throw error; }),
  } };
  asking: for (const [list, budget] of [[fresh, null], [retry, 'retried'], [rearmed, 'rearmed']] as const) {
    const again = budget !== null;
    for (const wrap of list) {
      if (budget !== null && run[budget] >= RETRIED_PER_RUN) break;
      // The round trip a refusal needs counts against the read's asks.
      if (count + (refusals.length > 0 && !run.probed ? 1 : 0) >= OPEN_PER_RUN) break asking;
      // Every wrap asked is remembered: past `SETTLED_MAX` the join cannot remember another.
      if (!again && opened.size + refused.size + refusals.filter((id) => !refused.has(id)).length >= SETTLED_MAX) { tooMany = true; break asking; }
      count++;
      if (budget !== null) run[budget]++;
      failure = '';
      const result = await openIdentityWrap({ wrap, signer });
      if (signal.aborted) stop({ status: 'waiting', cause: 'working' });
      run.asked.add(wrap.id);
      if (!result.ok && 'signerError' in result) {
        if (failure !== 'SignerRejected') { halted = true; break asking; }
        refusals.push(wrap.id);
        if (++row >= REFUSED_IN_ROW) break asking;
        continue;
      }
      row = 0;
      if (result.ok && result.kind === 'record') records.push(result.record);
      if (result.ok && result.kind === 'root-lock') locks.add(result.vaultId);
      opened.add(wrap.id);
      openedChanged = true;
      if (refused.delete(wrap.id)) refusedChanged = true;
    }
  }
  // New wraps not asked (the read's asks ran out, or refusals in a row ended them): nothing is concluded yet.
  const more = fresh.some((wrap) => !run.asked.has(wrap.id));
  // One own-key round trip after the read's last decrypt covers every refusal before it (a round trip already made this run covers none made after it).
  let counted = false;
  if (refusals.length > 0 && !halted && !run.probed) {
    run.probed = true;
    let passed = true;
    try { await allowAlwaysRoundTrip(host.signer); } catch { passed = false; }
    if (signal.aborted) stop({ status: 'waiting', cause: 'working' });
    if (!passed) halted = true;
    else {
      const at = deps.monotonic?.() ?? null, wall = deps.clock.nowSeconds();
      let seq = 0;
      for (const r of refused.values()) seq = Math.max(seq, r.seq);
      for (const id of refusals) {
        const r = refused.get(id) ?? { n: 0, span: 0, boot: '', at: 0, wall: 0, seq: 0, junk: false, again: false };
        // Within a page load the monotonic time is credited; across loads the wall-clock time, clamped to 0 to 5 minutes (`Refusal`). Without a monotonic
        // clock nothing is.
        if (r.n > 0 && at !== null) {
          r.span += r.boot === at.boot ? Math.max(0, at.ms - r.at) : Math.min(LOAD_CREDIT_MAX_MS, Math.max(0, (wall - r.wall) * 1000));
        }
        r.n++;
        r.boot = at?.boot ?? '';
        r.at = at?.ms ?? 0;
        r.wall = Math.max(0, wall);
        r.seq = ++seq;
        r.junk ||= r.n >= JUNK_REFUSALS && r.span >= JUNK_SPAN_MS;
        r.again = false;
        refused.set(id, r);
      }
      counted = refusedChanged = true;
    }
  }
  // A refused wrap not junk withholds the verdict (04 §3: a lock that could not be opened never counts as none), asked this run or not; a re-armed junk wrap
  // refused and not yet counted withholds nothing.
  const withheld = (!counted && refusals.some((id) => !refused.get(id)?.junk)) || [...present].some((id) => !opened.has(id) && withholds(refused.get(id)));
  // Spec 01 §4 (persist before the effect): the versions the wraps carried are kept before the wraps count as opened, so a stop between the two writes loses
  // nothing. Each sealed value is written only when it changed.
  const kept = await keepChain(ks, invite, records);
  if (openedChanged) await writeSealedJson(ks, OPENED_NAME, { ids: [...opened], locks: [...locks] });
  if (refusedChanged) await writeRefused(ks, refusedRead);
  if (halted) stop({ status: 'waiting', cause: 'signer' });
  return { kept, locks: [...locks], complete: read.complete, more, withheld, tooMany, ceiling: read.ceiling };
}

/**
 * The retry (spec 01 §6): the same reply in a fresh wrap, at most every `JOIN_RESEND_SEC` while the version listing the vault has not arrived. The managing
 * guardian's device then wraps the record's chain to this identity again (add-guardian.ts). A send that fails is tried at the next check.
 */
async function resendHello(host: FirstRunHost, deps: FirstRunDeps, signal: AbortSignal, invite: GuardianInvite): Promise<void> {
  const raw = await readSealedJson(host.keyStore, HELLO_NAME);
  if (!raw || typeof raw['inner'] !== 'string' || !deps.join) return;
  const sent = typeof raw['sent'] === 'number' ? raw['sent'] : 0, now = deps.clock.nowSeconds();
  if (now >= sent && now - sent < JOIN_RESEND_SEC) return;
  // The invite is good for 7 days from its issue, which this device does not know: counted from the first send (never earlier than the issue), so no longer.
  // Nothing tells the invitee that the invite was declined; a finished join leaves this state, so nothing is sent then.
  const first = typeof raw['first'] === 'number' ? raw['first'] : sent;
  if (now >= first && now - first > GUARDIAN_INVITE_VALID_SEC) return;
  let inner: VerifiedEvent | null;
  try { inner = verifySignedEvent(parseWire(raw['inner'])); } catch { inner = null; }
  if (!inner) throw new CorruptSetup('reply');
  const wrap = rewrapGuardianHello({ device: host.device, recipient: invite.managing, inner, rng: deps.rng, clock: deps.clock });
  try { await deps.join.sendHello({ wire: wireJson(wrap), relays: invite.relays, signal }); } catch { return; }
  await writeSealedJson(host.keyStore, HELLO_NAME, { ...raw, sent: now });
}

/** The join's driver (called by `runFirstRun` for a join state; its outcome classification applies to every throw here). */
export async function driveJoin(host: FirstRunHost, deps: FirstRunDeps, signal: AbortSignal): Promise<FirstRunOutcome> {
  const { db, clock, rng } = deps;
  const person = host.profile.person, id = host.profile.id, ks = host.keyStore;
  const row = await db.profile(id);
  if (!row) return { status: 'refused', detail: 'no-profile' };
  let s = readSetup(row);
  if (s === null || !isJoinState(s.state)) return { status: 'done' };
  let seq = s.seq;
  const enter = async (body: SetupBody, extra: Omit<SetupPatch, 'setup'> = {}): Promise<FirstRunSetup> => {
    if (signal.aborted) return stop({ status: 'waiting', cause: 'working' });
    const w = await writeProgress(db, id, seq, body, extra);
    if (!w.ok) { if (w.reason === 'no-profile') return stop({ status: 'refused', detail: 'no-profile' }); throw new SetupConflict(); }
    seq = w.next.seq;
    await deps.checkpoint?.(`after-persist:${body.state}`);
    return w.next;
  };
  const live = () => {
    if (signal.aborted) return stop({ status: 'waiting', cause: 'working' });
    const f = host.fathom();
    if (!f.writable) return stop({ status: 'waiting', cause: 'working' });
    return f;
  };
  const invite = await readJoinInvite(ks);
  if (!invite) throw new CorruptSetup('invite');
  const vaultEntry = (setup: FirstRunSetup): VaultEntry => {
    const v = setup.vault!;
    return { pubkey: person, vaultId: v.vaultId, rootFp: v.rootFp!, rootN: 1, tiers: { private: v.tiers.private, family: v.tiers.family } };
  };

  while (s.state !== 'done') {
    if (signal.aborted) return { status: 'waiting', cause: 'working' };
    switch (s.state) {
      case 'joinFinding': {
        live();
        let found: VerifiedEvent | null = await readJoinRecord(ks);
        const run = newRun();
        for (let round = 0; round < 4 && !found; round++) {
          // Every version is kept (opened wraps are not opened again): the join anchors on the whole chain later (`wholeChain`).
          const read = await readInvite(host, deps, signal, invite, run, true), kept = read.kept;
          // Spec 04 §3: a vault is made only after a definite "none": every relay answered, every wrap to the identity was opened, and no root lock is for a vault
          // the person may already own. The record is the newest kept version naming the person on the chain from the invite's pinned version 1 (from any run: a
          // version opened in an earlier run is not opened again), so a lock for a vault it names as someone else's (a child's root, 01 §6 step 3) is not taken
          // for an earlier vault of theirs, and a version that does not chain from version 1 never vouches for a lock.
          const record = newest(chainFromFirst(kept, invite).map((value) => value.event), invite, person, () => true);
          const hasVault = record !== null && parseFamilyRecord(record)!.vaults.some((v) => v.pubkey === person);
          // Ruling 1: more wraps than the join can remember or read never conclude "none"; it says so (`too-many-messages`, never `relays-unreachable`).
          if (read.tooMany) return { status: 'refused', detail: hasVault ? 'has-vault' : 'too-many-messages' };
          // A wrap the signer refused may be the lock that makes this "used before" (04 §3): only `has-vault` is concluded. The round trip passed, so the screen
          // says the invitation is still being looked for (not the signer), and checks again on its own; a later run asks the wrap again.
          if (read.withheld) return { status: 'refused', detail: hasVault ? 'has-vault' : 'unopened-message' };
          // Wraps are read newest first, so the record can open before an older lock to the identity: nothing is concluded until every wrap was opened.
          if (record && read.more) continue;
          if (record) {
            const parsed = parseFamilyRecord(record)!;
            const others = new Set(parsed.vaults.filter((v) => v.pubkey !== person).map((v) => v.vaultId));
            if (parsed.vaults.some((v) => v.pubkey === person)) return { status: 'refused', detail: 'has-vault' };
            if (read.locks.some((vault) => !others.has(vault))) return { status: 'refused', detail: 'used-before' };
            if (!read.complete) return { status: 'refused', detail: 'relays-unreachable' };
            found = record;
            await writeSealedJson(ks, RECORD_NAME, { wire: wireJson(record) });
          } else if (!read.more) {
            // Every wrap opened and no version names the person: a root lock means they used Fathom before; otherwise the invite was not found (yet).
            return { status: 'refused', detail: read.locks.length > 0 ? 'used-before' : read.complete ? 'invite-not-found' : 'relays-unreachable' };
          }
        }
        if (!found) return { status: 'waiting', cause: 'working' };
        const record = parseFamilyRecord(found)!, me = record.guardians.find((g) => g.pubkey === person)!;
        const colour = (PALETTE as readonly string[]).includes(me.colour) ? me.colour : PALETTE[0];
        s = await enter({ v: 1, state: 'joinFound', answers: { kind: 'family', name: me.name, colour, familyId: record.familyId, settingsItem: newId(rng) } },
          { name: me.name, colour, role: 'guardian' });
        break;
      }
      case 'joinFound':
        // The person answers "Join?" on the screen (`chooseJoin`).
        return { status: 'refused', detail: 'needs-answers' };
      case 'joinStyled': {
        const f = live();
        // Spec 01 §4 "Resuming, in detail": no vault is made once the store holds family data.
        if (f.snapshot() !== null || (await host.store.meta(META.anchor)) !== null) return { status: 'refused', detail: 'family-exists' };
        s = await enter({ ...s, state: 'joinVault', vault: { vaultId: newId(rng), tiers: { private: newId(rng), family: newId(rng) } } });
        break;
      }
      case 'joinVault': {
        live();
        const vault = s.vault!;
        const { entry, root } = await createVault({ rng, keyStore: ks, owner: person, tierNames: ['private', 'family'], vaultId: vault.vaultId, tierIds: vault.tiers });
        await deps.checkpoint?.('after-effect:joinVault');
        const lock = buildRootLock({ device: host.device, recipient: person, vaultId: vault.vaultId, root, rng, clock });
        s = await enter({ ...s, state: 'joinLocked', vault: { ...vault, rootFp: entry.rootFp }, rootLock: wireJson(lock) });
        break;
      }
      case 'joinLocked': {
        const f = live();
        const r = await f.receive([JSON.parse(s.rootLock!)]);
        const bad = r.dropped.find((d) => d.reason !== 'duplicate');
        if (bad) {
          if (bad.reason === 'not-writer') return { status: 'waiting', cause: 'working' };
          throw new Error(`join: the root lock was not stored (${bad.reason})`);
        }
        // Spec 06 §5 (b), the two-step join: the vault and the proof that only this person's identity could make, for this family, code, vault and device.
        const vault = { vaultId: s.vault!.vaultId, tiers: { private: s.vault!.tiers.private, family: s.vault!.tiers.family }, rootFp: s.vault!.rootFp! };
        const proof = await host.signer.nip44.encrypt(invite.managing, guardianJoinPlaintext(invite.familyId, invite.code, vault, host.device.pubkey));
        if (signal.aborted) return { status: 'waiting', cause: 'working' };
        const hello = buildGuardianHelloParts({ device: host.device, recipient: invite.managing, code: invite.code, vault, proof, rng, clock });
        await writeSealedJson(ks, HELLO_NAME, { wire: wireJson(hello.wrap), inner: wireJson(hello.inner), sent: clock.nowSeconds(), first: clock.nowSeconds() });
        s = await enter({ ...s, state: 'joinHello' });
        break;
      }
      case 'joinHello': {
        live();
        const raw = await readSealedJson(ks, HELLO_NAME);
        if (!raw || typeof raw['wire'] !== 'string') throw new CorruptSetup('reply');
        if (!deps.join) return { status: 'refused', detail: 'no-transport' };
        try { await deps.join.sendHello({ wire: raw['wire'], relays: invite.relays, signal }); }
        catch (error) { if (signal.aborted || nameOf(error) === 'AbortError') return { status: 'waiting', cause: 'working' }; return { status: 'refused', detail: 'reply-not-sent' }; }
        await deps.checkpoint?.('after-effect:joinHello');
        s = await enter({ ...s, state: 'joinWaiting' });
        break;
      }
      case 'joinWaiting': {
        live();
        const v = s.vault!;
        const lists = (record: FamilyRecord): boolean => record.vaults.some((entry) => entry.pubkey === person && entry.vaultId === v.vaultId && entry.rootFp === v.rootFp && entry.rootN === 1);
        let chain = wholeChain(await keepChain(ks, invite, []), invite, lists);
        const run = newRun();
        let last: InviteRead | null = null;
        for (let round = 0; round < 4 && !chain; round++) {
          // No verdict is made here, so a refused wrap withholds nothing; it is still asked after every other wrap and counted (Ruling 1).
          const read = last = await readInvite(host, deps, signal, invite, run, false);
          chain = wholeChain(read.kept, invite, lists);
          if (!chain && read.tooMany) return { status: 'refused', detail: 'too-many-messages' };
          if (!chain && !read.more) break;
        }
        if (!chain) {
          await resendHello(host, deps, signal, invite);
          // Every wrap the read returned was asked, and a relay's read stopped at its page ceiling (V-join-junk F3): the version waited for may lie past it for
          // good, since a record wrap's time is set up to 2 days back (core/sync/record-wrap.ts), so more wraps than the ceiling newer than that time hide it.
          // Said, never held silently (Ruling 1 points 5 and 7).
          return { status: 'refused', detail: last?.ceiling === true && !last.more ? 'too-many-messages' : 'waiting-for-managing' };
        }
        await writeSealedJson(ks, RECORD_NAME, { wire: wireJson(chain.events.at(-1)!), anchor: chain.anchor, chain: chain.events.map((event) => wireJson(event)) });
        s = await enter({ ...s, state: 'joinAnchored' });
        break;
      }
      case 'joinAnchored': {
        const f = live();
        const raw = await readSealedJson(ks, RECORD_NAME);
        const anchor = raw?.['anchor'], wires = raw?.['chain'];
        if (typeof anchor !== 'string' || !HEX64.test(anchor) || !Array.isArray(wires) || wires.length === 0) throw new CorruptSetup('record');
        // Only the invite's anchor (01 §3): the chain was resolved from its pinned version 1.
        if (anchor !== invite.anchor) return { status: 'refused', detail: 'record-not-accepted' };
        const events = wires.map((wire) => { try { return typeof wire === 'string' ? verifySignedEvent(parseWire(wire)) : null; } catch { return null; } });
        if (events.some((event) => event === null)) throw new CorruptSetup('record');
        // Spec 01 §3: the whole chain from the family's first version, anchored on its author; its head is the invite's managing guardian's and lists this vault.
        if (f.snapshot() === null) await f.setFamily({ anchor, familyId: invite.familyId, records: events as VerifiedEvent[] });
        const snap = f.snapshot();
        if (!snap || snap.ledger.record.familyId !== invite.familyId || !snap.ledger.record.vaults.some((entry) => entry.pubkey === person && entry.vaultId === s!.vault!.vaultId)) {
          return { status: 'refused', detail: 'record-not-accepted' };
        }
        if (snap.records[0]?.version !== 1 || snap.records[0].eventId !== invite.first) return { status: 'refused', detail: 'record-not-accepted' };
        s = await enter({ ...s, state: 'joinBound' }, { familyId: invite.familyId, anchor });
        break;
      }
      case 'joinBound': {
        const f = live();
        const sealed = await readSetupAnswers(ks);
        if (!sealed || !(STYLE_IDS as readonly string[]).includes(sealed.style)) throw new CorruptSetup('answers');
        // Spec 02 §2 case 1: a first device binds itself (its `device` fact and the identity batch covering it, stored together).
        if (!f.snapshot()?.ledger.devices.has(host.device.pubkey)) {
          const r = await f.selfBind({ label: sealed.deviceLabel, platform: sealed.platform });
          if (!r.ok && r.reason !== 'already-bound') {
            if (r.reason === 'waiting-for-signer') return { status: 'waiting', cause: 'signer' };
            if (r.reason === 'not-writer') return { status: 'waiting', cause: 'working' };
            return { status: 'refused', detail: r.reason };
          }
        }
        const snap = f.snapshot(), entry = vaultEntry(s);
        const have = (type: 'vault.config' | 'settings', item: string): boolean => snap?.model.items.has(itemKey(person, item, type)) === true;
        const reqs: SaveRequest[] = [];
        if (!have('vault.config', entry.vaultId)) reqs.push(vaultConfigFact(entry, { private: [person], family: [person] }, entry.rootFp, new Date(clock.nowSeconds() * 1000).toISOString()));
        if (!have('settings', s.answers!.settingsItem)) reqs.push({ vaultOwner: person, tierName: 'private', content: { type: 'settings', item: s.answers!.settingsItem, op: 'create', set: { style: sealed.style } } });
        if (reqs.length > 0) {
          const saved = await f.saveMany(reqs);
          if (!saved.ok) return saved.reason === 'not-writer' ? { status: 'waiting', cause: 'working' } : { status: 'refused', detail: saved.reason };
        }
        await deps.checkpoint?.('after-effect:joinBound');
        s = await enter({ v: 1, state: 'done' });
        for (const name of [INVITE_NAME, RECORD_NAME, OPENED_NAME, REFUSED_NAME, HELLO_NAME, CHAIN_NAME]) await ks.delete(name);
        break;
      }
      default:
        return { status: 'refused', detail: 'needs-answers' };
    }
  }
  return { status: 'done' };
}
