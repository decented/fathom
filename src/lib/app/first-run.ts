import { DeviceSetupProfileHeld, readOrdinaryProfile } from './device-setup-profile-gate';
import { hasDeviceSetupReservation } from './device-db';
import * as nip19 from 'nostr-tools/nip19';
import {
  buildRootLock,
  type Clock,
  createVault,
  type ClientKey,
  type DeviceKey,
  type Fathom,
  HEX32,
  HEX64,
  type IdentitySigner,
  itemKey,
  type Locks,
  META,
  newDeviceKey,
  newId,
  PALETTE,
  parseFamilyRecord,
  parseWire,
  type Rng,
  type SaveRequest,
  type Store,
  type VaultEntry,
  type VerifiedEvent,
  verifySignedEvent,
  wireJson,
  type KeyStore,
} from '../core';
import { type DeviceDb, type SetupPatch, setupSeq } from './device-db';
import { leavingConnection, logoutAndClose } from './leaving-connection';
import { clearSetupValues, readSetupAnswers, readSetupSigned, readSetupTemplate, type SetupVersion, startSessionPairing, writeDeviceKey, writeNip55Link, writeSetupAnswers, writeSetupSigned, writeSetupTemplate, writerLockName, writeSignerUri } from './key-names';
import { createProfile, type FirstRunState, type ProfileRow, removeProfile, updateProfile, updateSetup } from './profiles';
import { familyFact, nextRecord, signRecord, vaultConfigFact } from './records';
import type { PendingOutcome } from './runtime';
import type { SessionKeyStore, SessionSigner } from './runtime-ports';

// First run as a resumable state machine (spec 01 §4 "in detail" and "Resuming, in detail"; M2 plan decision 8, Task 8).
//
// The states, in order: paired -> signedIn -> asked -> styled -> vaultCreated -> rootLocked -> v1Signed -> anchored -> selfBound -> factsSaved ->
// v2Signed -> done; `usedBefore` is the way out for a person who has used Fathom before (final, see `answerUsedBefore`). The rule (spec 01 §4):
// a state is written to `profile.setup` BEFORE the side effect it names, together with the ids that effect needs. So a state on disk says
// "everything before it is done; its own effect may or may not have happened", and entering a state again CHECKS what exists (the KeyStore
// names, the stored lock, the signed record, the snapshot) and does only what is missing. Nothing here is done twice, and nothing is made
// twice: above all the vault, whose id is on disk before its root exists. Progress is written compare-and-set on `setup.seq`; record
// templates, signed records and the answers the registry row does not already carry (device label, platform, style) are not in
// `fathom-device` at all but sealed in the profile's KeyStore (05 §4, key-names.ts).

export type FirstRunStateName =
  | 'paired'
  | 'signedIn'
  | 'asked'
  | 'usedBefore'
  | 'styled'
  | 'vaultCreated'
  | 'rootLocked'
  | 'v1Signed'
  | 'anchored'
  | 'selfBound'
  | 'factsSaved'
  | 'v2Signed'
  | 'done'
  // The invited guardian's join (spec 01 §6, the two-step join; M4 task 11c; guardian-join.ts): find the record the invite points to, ask "Join?", make the vault,
  // reply to the managing guardian, wait for the version that lists the vault, then trust that version and bind this device.
  | JoinStateName;

/** The join's states, in order (guardian-join.ts). `joinFound` waits for the person's answer; every other one is work. */
export const JOIN_ORDER = ['joinFinding', 'joinFound', 'joinStyled', 'joinVault', 'joinLocked', 'joinHello', 'joinWaiting', 'joinAnchored', 'joinBound'] as const;
export type JoinStateName = (typeof JOIN_ORDER)[number];
export const isJoinState = (state: string): state is JoinStateName => (JOIN_ORDER as readonly string[]).includes(state);
const atJoin = (state: JoinStateName): number => JOIN_ORDER.indexOf(state);

/** The linear states. `usedBefore` is on no path of this order: it ends first run for a person who has used Fathom before. */
const ORDER: readonly FirstRunStateName[] = ['paired', 'signedIn', 'asked', 'styled', 'vaultCreated', 'rootLocked', 'v1Signed', 'anchored', 'selfBound', 'factsSaved', 'v2Signed', 'done'];
const KNOWN: readonly string[] = [...ORDER, 'usedBefore', ...JOIN_ORDER];
const at = (s: FirstRunStateName): number => ORDER.indexOf(s);

/** Spec 13 §2: the three style ids. (Kept here: src/lib/app does not import from src/lib/ui.) */
export const STYLE_IDS = ['captain', 'journal', 'worklog'] as const;
export type StyleId = (typeof STYLE_IDS)[number];

/** Spec 15 §2: "Just me" or "A family". The record is the same either way (01 §3: a solo adult is a family of one); `family` makes the profile a guardian's. */
export type SetupKind = 'solo' | 'family';

/** What the person answered at "choose a style" and "just me or a family" (spec 15 §2, 13 §3), plus what the device fact needs. */
export type SetupAnswers = {
  kind: SetupKind;
  style: StyleId;
  /** The name the family calls this person (spec 01 §3). Neither 01 §4 nor 15 §2 names the step that asks for it: it is taken here. */
  name: string;
  colour: string;
  /** The `device` fact's label and platform (spec 06 §4: up to 64 and 32 characters). */
  deviceLabel: string;
  platform: string;
};

/**
 * `profile.setup` (plan decision 4): the state and the ids, JSON-safe so the registry stores it as it is. It carries no record template and no
 * signed record (05 §4 "Plaintext is never written to disk": those are sealed in the KeyStore, key-names.ts); the root lock is ciphertext.
 */
export type FirstRunSetup = {
  v: 1;
  /** Compare-and-set counter (spec 01 §4 "Resuming, in detail"): every write is made against the `seq` last read and stores `seq + 1`. */
  seq: number;
  state: FirstRunStateName;
  /**
   * From `styled`. Only what the registry may hold (spec 05 §4: name, colour, role, ids): the device label, platform and style are sealed in
   * the KeyStore (`setup:template`, key-names.ts `writeSetupAnswers`), never on the row.
   */
  answers?: Omit<SetupAnswers, 'deviceLabel' | 'platform' | 'style'> & { familyId: string; settingsItem: string };
  /** From `vaultCreated`: the ids, written before the root exists; `rootFp` is added once it does. */
  vault?: { vaultId: string; tiers: { private: string; family: string }; rootFp?: string };
  /** From `rootLocked`: the root lock to the identity, as built (spec 04 §3: stored so the export carries it). A gift wrap: ciphertext. */
  rootLock?: string;
};
type SetupBody = Omit<FirstRunSetup, 'seq'>;

export type { SetupBody };

export class CorruptSetup extends Error {
  constructor(why: string) {
    super(`first run: the saved progress is unreadable (${why})`);
    this.name = 'CorruptSetup';
  }
}

/** The compare-and-set write lost to another writer (a changed answer, another tab); the work reads the row again. */
export class SetupConflict extends Error {
  constructor() {
    super('first run: the saved progress changed under this step');
    this.name = 'SetupConflict';
  }
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const inRange = (s: unknown, max: number): s is string => typeof s === 'string' && s.length >= 1 && s.length <= max;

/** The progress saved on a profile row, checked (it round-trips through the registry, so nothing is trusted). `null` for a profile with none. Throws `CorruptSetup`. */
export function readSetup(row: Pick<ProfileRow, 'setup'>): FirstRunSetup | null {
  if (hasDeviceSetupReservation(row)) throw new DeviceSetupProfileHeld('device-setup-pending');
  const raw = row.setup;
  if (raw === null) return null;
  const seq = setupSeq(raw);
  if (raw['v'] !== 1 || seq === null || seq < 0 || typeof raw['state'] !== 'string' || !KNOWN.includes(raw['state'])) throw new CorruptSetup('version, counter or state');
  const s = raw as unknown as FirstRunSetup;
  if (s.state === 'done' || s.state === 'usedBefore' || s.state === 'paired' || s.state === 'signedIn' || s.state === 'asked' || s.state === 'joinFinding') return { v: 1, seq, state: s.state };
  // The join's states carry the same answers, vault and lock as first run's, from the step that makes them (guardian-join.ts).
  const n = isJoinState(s.state) ? (atJoin(s.state) >= atJoin('joinLocked') ? at('rootLocked') : atJoin(s.state) >= atJoin('joinVault') ? at('vaultCreated') : at('styled')) : at(s.state);
  const a = s.answers;
  if (!isRecord(a) || (a.kind !== 'solo' && a.kind !== 'family') || !inRange(a.name, 40) || !(PALETTE as readonly unknown[]).includes(a.colour)) {
    throw new CorruptSetup('answers');
  }
  if (typeof a.familyId !== 'string' || !HEX32.test(a.familyId) || typeof a.settingsItem !== 'string' || !HEX32.test(a.settingsItem)) {
    throw new CorruptSetup('answers');
  }
  if (n >= at('vaultCreated')) {
    const v = s.vault;
    if (!isRecord(v) || typeof v.vaultId !== 'string' || !HEX32.test(v.vaultId) || !isRecord(v.tiers) || !HEX32.test(String(v.tiers.private)) || !HEX32.test(String(v.tiers.family))) throw new CorruptSetup('vault');
  }
  if (n >= at('rootLocked') && (typeof s.vault?.rootFp !== 'string' || !HEX64.test(s.vault.rootFp) || typeof s.rootLock !== 'string')) throw new CorruptSetup('root lock');
  return s;
}

/**
 * What the screen has to do next for a profile (spec 15 §2): fix "Allow always" (`allow-always`, the signer check is resumed by the work),
 * ask "used it before?", ask style and kind, run the work, restore (the person has used Fathom before), or nothing. For `allow-always` and
 * `work` the screen opens the profile and calls `session.wantFirstRun()`; `work` is the same call on every open until the state is `done`.
 */
export type FirstRunNeeds = 'allow-always' | 'used-before' | 'setup' | 'work' | 'restore' | 'join' | 'none';

/** Throws `CorruptSetup` for unreadable progress: use `unfinishedSetups` for the picker, which catches it and offers Remove. */
export function firstRunNeeds(row: Pick<ProfileRow, 'setup'>): FirstRunNeeds {
  if (hasDeviceSetupReservation(row)) return 'none';
  const s = readSetup(row);
  if (s === null || s.state === 'done') return 'none';
  if (s.state === 'paired') return 'allow-always';
  if (s.state === 'signedIn') return 'used-before';
  if (s.state === 'asked') return 'setup';
  if (s.state === 'usedBefore') return 'restore';
  if (isJoinState(s.state)) return 'join';
  return 'work';
}

const nameOf = (e: unknown): string => (e instanceof Error ? e.name : '');
const asState = (s: FirstRunSetup): FirstRunState => s;

/** Writes `body` as the next progress, against the `seq` read, and returns what is now stored. `conflict` if another writer got there first. */
export async function writeProgress(db: DeviceDb, id: string, expect: number | null, body: SetupBody, extra: Omit<SetupPatch, 'setup'> = {}) {
  const next: FirstRunSetup = { ...body, seq: (expect ?? -1) + 1 };
  const r = await updateSetup(db, id, expect, { ...extra, setup: asState(next) });
  return r.ok ? ({ ok: true, row: r.row, next } as const) : r;
}

// ---- phase 1: sign in (spec 01 §2; the first states: the device key, the pairing, `paired`, `signedIn`) -------------------------

/** A signer paired for this sign-in; `bunkerUri` is what reconnects it later without a new QR (spec 01 §2). */
export interface PairedSigner {
  signer: SessionSigner;
  bunkerUri: string;
}

/**
 * The ports sign-in needs (spec 14 §2: the app layer reaches the signer only through them). In the browser the composition root passes
 * `pairSigner` (with the relays and origin filled in, plan decision 9) and `checkAllowAlways` from src/lib/platform/browser/signer.ts.
 */
export interface SignInPorts {
  db: DeviceDb;
  rng: Rng;
  clock: Clock;
  /** The profile's KeyStore, locked (spec 14 §3). A profile that has no row yet is in grace mode. */
  keyStoreFor(profileId: string): SessionKeyStore;
  /** Deletes a profile's database (see `RemoveSetupPorts`); `cancel()` uses it so no ciphertext database is left behind. */
  deleteStore(devicePubkey: string): Promise<void>;
  /** Pairs with the person's signer using `client` as the NIP-46 client key (spec 01 §2); calls `onUri` with the `nostrconnect://` URI to show. Must not keep or zero `client.secretKey`. */
  pairSigner(args: { client: ClientKey; onUri: (uri: string) => void; signal?: AbortSignal }): Promise<PairedSigner>;
  /** One NIP-44 encrypt-then-decrypt to the person's own key (spec 01 §2 "Allow always"); rejects with `SignerRejected` when refused. */
  checkAllowAlways(signer: IdentitySigner): Promise<void>;
  /** Signs in through the Android signer on this phone (spec 01 §2, NIP-55): the first approval, on the signer's screen. It takes no key, because a NIP-55 profile has no session key. Absent in a build with none. */
  pairNip55?(args: { signal?: AbortSignal }): Promise<{ signer: SessionSigner }>;
  /**
   * Over NIP-55 only (spec 01 §2, review R7-02): asks the person "Signing in as {npub}. Is this you?" for the key My Signet answered with, and resolves their answer. My Signet keeps one grant
   * per app, so an unnamed first approval can come back with someone else's key; nothing is made until the person says yes. Absent in a build that cannot ask: a NIP-55 sign-in then fails closed.
   */
  confirmPerson?(args: { person: string; signal?: AbortSignal }): Promise<boolean>;
}

/** The person's answer to `confirmPerson`. Leaving the screen, a refusal to answer and a port that throws are all a no. */
async function answered(ask: () => Promise<boolean>, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted) return false;
  let asked: Promise<boolean>;
  try { asked = Promise.resolve(ask()); } catch { return false; } // a port that throws at once is a no, and the caller still gives the pairing up
  asked.catch(() => undefined); // a late failure after a give-up is not an unhandled rejection
  return new Promise<boolean>((resolve) => {
    if (signal?.aborted) return resolve(false);
    signal?.addEventListener('abort', () => resolve(false), { once: true });
    asked.then((yes) => resolve(yes === true && signal?.aborted !== true), () => resolve(false));
  });
}

/** The pure form of the "Allow always" check (spec 01 §2): one NIP-44 round trip to the person's own key. A different text back is `SignerRejected`. */
export async function allowAlwaysRoundTrip(signer: IdentitySigner): Promise<void> {
  const probe = 'fathom: allow-always check';
  const sealed = await signer.nip44.encrypt(signer.pubkey, probe);
  const opened = await signer.nip44.decrypt(signer.pubkey, sealed);
  if (opened !== probe) throw Object.assign(new Error('the signer returned a different text on decrypt'), { name: 'SignerRejected' });
}

export type PairingErrorName = 'TimeoutError' | 'SignerUnavailable' | 'AbortError' | 'SignerRejected' | 'Unknown';

/**
 * What the screen must say after a setup is removed (spec 17 S10, 02 §4): Fathom tries to end the connection itself (a best-effort `logout`, leaving-connection.ts), so the person is told to
 * disconnect it by hand in My Signet if it is still there (Settings, then Connections), where it is listed by the short npub of the client key (the signing session key).
 * Until then whoever holds the removed setup's session key can still ask My Signet for "Allow always" signatures.
 */
export type Disconnect = { clientPubkey: string; shortNpub: string };
export type RemoveSetupResult = { removed: true; /** Null when Fathom cannot say which connection is left: the generic reminder. */ disconnect: Disconnect | null } | { removed: false; reason: 'no-profile' | 'not-unfinished' | 'open-elsewhere' };

/** The short npub My Signet shows for a client key: `npub1` and the next 7 characters, an ellipsis, the last 8 (spec 15 §5, 02 §4). */
export function shortNpub(pubkeyHex: string): string {
  const npub = nip19.npubEncode(pubkeyHex);
  return `${npub.slice(0, 12)}…${npub.slice(-8)}`;
}

/**
 * - `allow-always-off`: the signer refused the NIP-44 round trip (spec 01 §2: "Allow always" is off). The screen explains the fix and calls `retry()`.
 * - `signer-unreachable`: the check got no answer in time; `retry()` asks again.
 * - `pairing-failed`: the person did not approve, or the connection failed. Nothing is left behind.
 * - `already-here`: this device already has a profile for this person (spec 01 §2: one family per person; a device can hold several people, not one person twice).
 * `retry` and `cancel` are on the results that keep the signer connection open. `cancel()` gives up: it closes the connection and removes the
 * setup (the profile row exists from the pairing, so a tab that is closed instead leaves it in the picker as an unfinished setup, spec 01 §4),
 * and returns what the screen must say about disconnecting in My Signet.
 */
export type SignInResult =
  | { ok: true; profile: ProfileRow }
  | { ok: false; reason: 'allow-always-off' | 'signer-unreachable'; error: PairingErrorName; retry(): Promise<SignInResult>; cancel(): Promise<RemoveSetupResult> }
  | { ok: false; reason: 'already-here'; cancel(): Promise<RemoveSetupResult> }
  | { ok: false; reason: 'pairing-failed'; error: PairingErrorName };

const pairingError = (e: unknown): PairingErrorName => {
  const n = nameOf(e);
  return n === 'TimeoutError' || n === 'SignerUnavailable' || n === 'AbortError' || n === 'SignerRejected' ? n : 'Unknown';
};

/**
 * Sign in on a fresh install or a new person (spec 01 §2, §4 step 1). The device key, the signing session key and the profile's KeyStore come first, because the
 * pairing uses the session key as the client key, and a pairing that succeeds must be resumable with it. The device key stays off the signer relays. The profile row comes as soon as the signer has said who the person is (it needs
 * `person`) and the bunker URI is stored, in state `paired`: spec 01 §4 "Resuming, in detail" ("The profile row is saved straight after
 * pairing, and the 'Allow always' check is itself a resumable step"). The check then moves it to `signedIn`; a tab that is closed before that
 * leaves a `paired` row for the picker (Continue runs the check again as part of the work, Remove deletes it), never an orphan. The row is
 * written before the bunker URI, so even a crash between them leaves a listed, removable setup rather than a paired key nobody can see.
 * A crash before the row leaves only an unreferenced device key in a KeyStore namespace nothing opens; the person pairs again.
 */
export async function signIn(ports: SignInPorts, opts: { onUri: (uri: string) => void; signal?: AbortSignal; /** The Android signer rather than a NIP-46 pairing. The same order and the same results, with no session key and nothing to disconnect by name. */ via?: 'nip55' }): Promise<SignInResult> {
  const profileId = newId(ports.rng);
  const ks = ports.keyStoreFor(profileId);
  if (!(await ks.unlockGrace())) {
    ks.lock();
    throw new Error('first run: a new profile\'s KeyStore did not open in grace mode');
  }
  const device = newDeviceKey(ports.rng);
  /** Nothing of this sign-in is kept: the whole KeyStore namespace goes (its device key included). */
  const dropKeys = async (): Promise<void> => {
    try {
      await ks.destroy();
    } finally {
      ks.lock();
    }
  };
  const devicePubkey = device.pubkey;
  let disconnect: Disconnect | null = null;
  let paired: { signer: SessionSigner; bunkerUri?: string };
  let client: ClientKey | null = null;
  try {
    // spec 01 §2: both keys must be in the KeyStore before pairing, so a pairing that succeeds can always be resumed with them.
    await writeDeviceKey(ks, device);
    if (opts.via === 'nip55') {
      if (ports.pairNip55 === undefined || ports.confirmPerson === undefined) throw Object.assign(new Error('this build has no Android signer'), { name: 'SignerUnavailable' });
      paired = await ports.pairNip55(opts.signal ? { signal: opts.signal } : {});
    } else {
      client = await startSessionPairing(ks, ports.rng);
      disconnect = { clientPubkey: client.pubkey, shortNpub: shortNpub(client.pubkey) };
      paired = await ports.pairSigner({ client, onUri: opts.onUri, ...(opts.signal ? { signal: opts.signal } : {}) });
    }
  } catch (e) {
    await dropKeys().catch(() => undefined);
    return { ok: false, reason: 'pairing-failed', error: pairingError(e) };
  } finally {
    device.secretKey.fill(0);
    client?.secretKey.fill(0);
  }
  /** Gives up: closes the connection, and removes the setup (row and keys) if the row was made. */
  const giveUp = async (): Promise<RemoveSetupResult> => {
    try {
      await logoutAndClose(paired.signer);
    } finally {
      await dropKeys().catch((e: unknown) => { if (nameOf(e) !== 'Destroyed') throw e; }); // a cancel tried again after it failed part-way: already gone
      await ports.deleteStore(devicePubkey);
      await removeProfile(ports.db, profileId);
    }
    return { removed: true, disconnect };
  };
  // One removal, whoever asks for it (the person's Cancel and the stopped check can meet); one that failed can be asked for again.
  let givingUp: Promise<RemoveSetupResult> | null = null;
  const cancel = (): Promise<RemoveSetupResult> => (givingUp ??= giveUp().catch((e: unknown) => {
    givingUp = null;
    throw e;
  }));

  const person = paired.signer.pubkey;
  if ((await ports.db.profiles()).some((p) => p.person === person)) return { ok: false, reason: 'already-here', cancel };

  // Over NIP-55 the first approval names no one (My Signet's one grant for the app may answer with another person's key), so the person confirms the key before any row, link or stored key
  // is made (spec 01 §2, review R7-02). A no is the give-up path: the connection closes, the keys and the database go. Nothing else of this sign-in exists yet.
  if (opts.via === 'nip55' && !(await answered(() => ports.confirmPerson!({ person, ...(opts.signal ? { signal: opts.signal } : {}) }), opts.signal))) {
    await cancel();
    return { ok: false, reason: 'pairing-failed', error: 'AbortError' };
  }

  // The row first, then the URI (spec 01 §4 "Resuming, in detail": the row is saved straight after pairing): a crash between the two leaves a
  // `paired` row the picker lists, whose Continue cannot reconnect (no stored URI) and whose Remove burns the setup, never a paired key nobody lists.
  await createProfile(
    ports.db,
    { rng: ports.rng, clock: ports.clock },
    // The name is a placeholder (the first 8 hex of the person's key) until the person chooses one at `styled`; the colour is the first palette entry.
    { id: profileId, person, device: devicePubkey, role: 'adult', name: person.slice(0, 8), colour: PALETTE[0], setup: asState({ v: 1, seq: 0, state: 'paired' }) },
  );
  try {
    if (paired.bunkerUri === undefined) await writeNip55Link(ks, person);
    else await writeSignerUri(ks, paired.bunkerUri);
  } catch (e) {
    await paired.signer.close?.();
    ks.lock();
    throw e; // the `paired` row stays: the picker lists it and Remove deletes it
  }

  const check = async (): Promise<SignInResult> => {
    try {
      // A signer that has gone quiet answers in five minutes or never (spec 14 §3), so the person's Cancel ends the wait itself; the cancel below closes the connection.
      const asking = ports.checkAllowAlways(paired.signer);
      await (opts.signal ? abortable(asking, opts.signal) : asking);
    } catch (e) {
      const error = pairingError(e);
      if (error === 'AbortError') {
        await cancel();
        return { ok: false, reason: 'pairing-failed', error };
      }
      // The button on the screen that follows is a person's tap. Over NIP-55 it may open My Signet, the only place "Allow always" can be chosen (01 §2).
      const retry = (): Promise<SignInResult> => {
        paired.signer.allowOneScreen?.();
        return check();
      };
      return { ok: false, reason: error === 'SignerRejected' ? 'allow-always-off' : 'signer-unreachable', error, retry, cancel };
    }
    // "Allow always" is confirmed: `paired` -> `signedIn`. A lost race (another tab continued this setup) is fine: the row is read again.
    const moved = await writeProgress(ports.db, profileId, 0, { v: 1, state: 'signedIn' });
    const profile = moved.ok ? moved.row : await ports.db.profile(profileId);
    // The session the runtime opens next reconnects with the stored URI (spec 01 §2); this connection has done its job.
    await paired.signer.close?.();
    ks.lock();
    if (!profile) throw new Error('first run: the profile was removed during sign-in');
    return { ok: true, profile };
  };
  return check();
}

// ---- phase 2: the person's answers (states `asked`, `usedBefore` and `styled`; no side effects beyond the profile row) ---------

const TRIES = 4;

/**
 * Spec 01 §4 step 2 / 04 §3: "Have you used Fathom before?" Only a definite no leads on (state `asked`). Spec 01 §4 "Resuming, in detail":
 * answering yes is final. It writes `usedBefore` (from `signedIn`, `asked` or `styled`, i.e. while no vault has been made) and no step of
 * first run runs again for this profile; the caller routes to restore or connect-to-relays (spec 15 §2). A "no" after a yes is refused.
 * A joining guardian is asked too at `joinFound` when a wrap was settled as junk (04 §3's exception, Ruling 1 of 10 November 2026): a yes there ends the
 * join the same way, before any vault; a no changes nothing here (it goes with "Join", guardian-join.ts `chooseJoin`).
 */
export async function answerUsedBefore(db: DeviceDb, profileId: string, usedBefore: boolean): Promise<{ route: 'restore' } | { route: 'continue' } | { route: 'wrong-state' }> {
  for (let i = 0; i < TRIES; i++) {
    const row = await db.profile(profileId);
    if (row && hasDeviceSetupReservation(row)) return { route: 'wrong-state' };
    const s = row ? readSetup(row) : null;
    if (!row || s === null) return { route: 'wrong-state' };
    if (s.state === 'usedBefore') return usedBefore ? { route: 'restore' } : { route: 'wrong-state' };
    if (s.state === 'joinFound' && !usedBefore) return { route: 'continue' };
    if (s.state !== 'joinFound' && (at(s.state) < at('signedIn') || at(s.state) >= at('vaultCreated'))) return { route: 'wrong-state' };
    if (!usedBefore && s.state !== 'signedIn') return { route: 'continue' };
    const w = await writeProgress(db, profileId, s.seq, { v: 1, state: usedBefore ? 'usedBefore' : 'asked' });
    if (w.ok) return usedBefore ? { route: 'restore' } : { route: 'continue' };
    if (w.reason === 'no-profile') return { route: 'wrong-state' };
  }
  return { route: 'wrong-state' };
}

export type ChooseSetupResult = { ok: true } | { ok: false; reason: 'wrong-state' | 'invalid' | 'keys-locked' };

/**
 * Spec 13 §3, 15 §2: the style, "just me or a family", the name and colour (01 §3), and the device's label. Allowed while the state is
 * `asked` or `styled` (the answers can change until the vault exists); it writes state `styled` and copies the name, colour and role to the
 * profile row for the picker (spec 05 §4), in one compare-and-set write: if the work has moved the state on meanwhile the answer is refused
 * as `wrong-state`, never lost to (or over) the work's own write (01 §4 "Resuming, in detail"). The device label, platform and style are not
 * on the row (05 §4: the registry keeps only name, colour, role and ids): they are sealed in the profile's KeyStore first, so the state on
 * disk always has its inputs. Then the caller registers the work (`session.wantFirstRun()`).
 */
export async function chooseSetup(ports: Pick<SignInPorts, 'db' | 'rng' | 'keyStoreFor'>, profileId: string, a: SetupAnswers): Promise<ChooseSetupResult> {
  const valid =
    (a.kind === 'solo' || a.kind === 'family') &&
    (STYLE_IDS as readonly string[]).includes(a.style) &&
    inRange(a.name, 40) &&
    (PALETTE as readonly string[]).includes(a.colour) &&
    inRange(a.deviceLabel, 64) &&
    inRange(a.platform, 32);
  if (!valid) return { ok: false, reason: 'invalid' };
  const initial = await ports.db.profile(profileId);
  if (!initial || hasDeviceSetupReservation(initial)) return { ok: false, reason: 'wrong-state' };
  const ks = ports.keyStoreFor(profileId);
  // Nothing is locked yet at first run (grace mode, spec 14 §3); a store that will not open is reported, never worked around.
  if (!(await ks.unlockGrace())) {
    ks.lock();
    return { ok: false, reason: 'keys-locked' };
  }
  try {
    for (let i = 0; i < TRIES; i++) {
      const row = await readOrdinaryProfile(ports.db, initial);
      const s = row ? readSetup(row) : null;
      if (!row || s === null || at(s.state) < at('asked') || at(s.state) > at('styled')) return { ok: false, reason: 'wrong-state' };
      await writeSetupAnswers(ks, { deviceLabel: a.deviceLabel, platform: a.platform, style: a.style });
      // The family id and the settings item are fixed here, once, so every later step can find them again (spec 01 §3: fixed for the family's life).
      const answers = { kind: a.kind, name: a.name, colour: a.colour, familyId: s.answers?.familyId ?? newId(ports.rng), settingsItem: s.answers?.settingsItem ?? newId(ports.rng) };
      const w = await writeProgress(ports.db, profileId, s.seq, { v: 1, state: 'styled', answers }, { name: a.name, colour: a.colour, role: a.kind === 'family' ? 'guardian' : 'adult' });
      if (w.ok) return { ok: true };
      if (w.reason === 'no-profile') return { ok: false, reason: 'wrong-state' };
    }
    return { ok: false, reason: 'wrong-state' };
  } catch (error) {
    if (error instanceof DeviceSetupProfileHeld) return { ok: false, reason: 'wrong-state' };
    throw error;
  } finally {
    ks.lock();
  }
}

// ---- unfinished setups: what the picker shows (spec 01 §4 "Resuming, in detail", plan Task 14) ---------------------------------

/** One unfinished setup for the profile picker: it is shown with Continue (`next` says where) and Remove (`removeSetup`). */
export interface UnfinishedSetup {
  profileId: string;
  name: string;
  colour: string;
  /** The saved state, or null when the progress is unreadable (`next` is `corrupt`: only Remove is offered). */
  state: FirstRunStateName | null;
  /** Where Continue goes: the same values as `firstRunNeeds`, or `corrupt`. */
  next: Exclude<FirstRunNeeds, 'none'> | 'corrupt';
}

/** The profiles whose first run is not `done`, oldest first. A profile with no setup at all (a child's) is not one; unreadable progress is, as `corrupt`. */
export async function unfinishedSetups(db: DeviceDb): Promise<UnfinishedSetup[]> {
  const out: UnfinishedSetup[] = [];
  for (const row of await db.profiles()) {
    try {
      const next = firstRunNeeds(row);
      if (next !== 'none') out.push({ profileId: row.id, name: row.name, colour: row.colour, state: readSetup(row)!.state, next });
    } catch (e) {
      if (!(e instanceof CorruptSetup)) throw e;
      out.push({ profileId: row.id, name: row.name, colour: row.colour, state: null, next: 'corrupt' });
    }
  }
  return out;
}

export interface RemoveSetupPorts {
  /** For the best-effort `logout` on the session key (spec 01 §2). Without it the row is only named. */
  reconnectSigner?(args: { client: ClientKey; bunkerUri: string; timeoutMs: number }): Promise<SessionSigner>;
  db: DeviceDb;
  /** The profile's KeyStore (any lock state): `destroy()` burns it. */
  keyStoreFor(profileId: string): SessionKeyStore;
  /** Deletes the profile's database (`fathom-<first 16 hex of the device pubkey>`, spec 05 §4); `deleteIdbStore` in the browser. The profile's session is closed first. */
  deleteStore(devicePubkey: string): Promise<void>;
  /** The Web Locks: Remove takes the profile's writer lock (spec 05 §4 one writer) and refuses while another tab holds it. */
  locks: Locks;
  /** Opens the profile's database, to see whether it holds family data when the saved progress cannot be read. Closed again before anything is deleted. */
  openStore(devicePubkey: string): Promise<Store>;
}

/** The kind of the root lock's gift wrap (spec 06 §5): the one event an unfinished setup legitimately has in its store. */
const KIND_ROOT_LOCK_WRAP = 1059;

/** Whether the store holds family data beyond a root lock: parked or other events, or an accepted family (spec 05 §4 sealed meta). Any failure to look counts as "yes". */
async function holdsFamilyBeyondRootLock(store: Store): Promise<boolean> {
  try {
    if ((await store.events()).some((e) => e.kind !== KIND_ROOT_LOCK_WRAP) || (await store.parked()).length > 0) return true;
    for (const key of [META.anchor, META.familyId, META.records]) if ((await store.meta(key)) !== null) return true;
    return false;
  } catch {
    return true;
  }
}

/** What the saved progress alone says about Remove: `refuse`, `allow`, or `look` (the store decides: is any family data in it?). */
type RemovalVerdict = 'refuse' | 'allow' | 'look';

/**
 * Remove's decision from the registry row alone (spec 01 §4 "Resuming, in detail"). A profile with no setup, or whose setup is `done`, is never
 * removed here. An unfinished setup that is still before the "used before" answer's way out is always removable. A setup the person said "used
 * Fathom before: yes" to (`usedBefore`), and progress that cannot be read, are removable only while no family data has arrived: never with a
 * registry family id, and otherwise only if the store holds none (`look`). Unreadable progress is never taken to mean "unfinished" on its own.
 */
function removalVerdict(row: Pick<ProfileRow, 'setup' | 'familyId'>): RemovalVerdict {
  if (hasDeviceSetupReservation(row)) return 'refuse';
  try {
    const s = readSetup(row);
    if (s === null || s.state === 'done') return 'refuse';
    if (s.state !== 'usedBefore') return 'allow';
  } catch (e) {
    if (!(e instanceof CorruptSetup)) throw e;
  }
  return row.familyId !== undefined ? 'refuse' : 'look';
}

/**
 * Whether Remove would be allowed for this row (the precheck the screens use to offer Remove exactly when `removeSetup` would go ahead). Pure:
 * `dataArrived` is what the profile's store says (see `holdsFamilyData`); it is read only for a setup whose answer is `usedBefore` or whose
 * progress cannot be read, so pass `false` for the others. It does not see another tab holding the profile open (`open-elsewhere`).
 */
export function canRemoveSetup(row: Pick<ProfileRow, 'setup' | 'familyId'>, dataArrived: boolean): boolean {
  const v = removalVerdict(row);
  return v === 'allow' || (v === 'look' && !dataArrived);
}

/** Whether Remove needs a look in the profile's store before it can be decided (see `canRemoveSetup`). */
export const removalNeedsStore = (row: Pick<ProfileRow, 'setup' | 'familyId'>): boolean => removalVerdict(row) === 'look';

/** Reads the profile's store for `canRemoveSetup`: true when it holds family data beyond a root lock, or cannot be read. Opens and closes the store; takes no lock. */
export async function holdsFamilyData(ports: Pick<RemoveSetupPorts, 'openStore'>, row: Pick<ProfileRow, 'device'>): Promise<boolean> {
  let store: Store;
  try {
    store = await ports.openStore(row.device);
  } catch {
    return true;
  }
  try {
    return await holdsFamilyBeyondRootLock(store);
  } finally {
    await store.close().catch(() => undefined);
  }
}

/**
 * Remove (spec 01 §4 "Resuming, in detail": "Remove deletes the profile's keys and says how to disconnect Fathom in My Signet (17 S10)"):
 * destroys the profile's KeyStore, then its database, then its registry row (the row last, so a crash leaves it to be removed again).
 * Only for an unfinished setup (`canRemoveSetup`); a finished profile is refused, and "unfinished" is never inferred from progress that cannot
 * be read. A setup the person answered "used before: yes" to can be removed until a restore has brought any family data in, and after that
 * only continued: it is refused once the registry has a family id or the store holds family data (05 §9: the anchor, the accepted records or
 * any fact; a root lock alone does not count). The same holds for unreadable progress. Remove takes the profile's writer lock first and
 * refuses with `open-elsewhere` while another tab holds it. The caller must have closed the profile's own session first. The result
 * carries what the screen tells the person about My Signet.
 */
export async function removeSetup(ports: RemoveSetupPorts, profileId: string): Promise<RemoveSetupResult> {
  const row = await ports.db.profile(profileId);
  if (!row) return { removed: false, reason: 'no-profile' };
  const verdict = removalVerdict(row);
  if (verdict === 'refuse') return { removed: false, reason: 'not-unfinished' };
  const held = await ports.locks.tryHold(writerLockName(row.device));
  if (held === null) return { removed: false, reason: 'open-elsewhere' };
  let disconnect: Disconnect | null;
  try {
    await readOrdinaryProfile(ports.db, row);
    if (verdict === 'look') {
      const store = await ports.openStore(row.device);
      try {
        if (await holdsFamilyBeyondRootLock(store)) return { removed: false, reason: 'not-unfinished' };
      } finally {
        await store.close();
      }
    }
    await readOrdinaryProfile(ports.db, row);
    disconnect = await leavingConnection(ports.keyStoreFor(profileId), row.device, ports.reconnectSigner);
    await ports.keyStoreFor(profileId).destroy().catch((e: unknown) => { if (nameOf(e) !== 'Destroyed') throw e; }); // a repeat after a crash: already gone
    await ports.deleteStore(row.device);
    await removeProfile(ports.db, profileId);
  } finally {
    held.release();
  }
  return { removed: true, disconnect };
}

// ---- phase 3: the work (states `paired` and `vaultCreated` to `done`), run as a pending body of the open session ----------------

/** What the retry loop is told (the same shape as the runtime's `PendingOutcome`, so a session can pass it straight on). */
export type FirstRunOutcome = PendingOutcome;

/** The open session's parts first run uses. The runtime builds this in `wantFirstRun`. */
export interface FirstRunHost {
  profile: Pick<ProfileRow, 'id' | 'person'>;
  /** The current session; throws once the session is closed. */
  fathom(): Fathom;
  /** The profile's store, to see whether it already holds family data (spec 01 §4: then no step creates a vault). */
  store: Store;
  keyStore: KeyStore;
  /** The profile's device key. Read, never kept or zeroed here. */
  device: DeviceKey;
  /** The person's signer through the session's lane (spec 15 §3: one request at a time). */
  signer: IdentitySigner & Pick<SessionSigner, 'checkAllowAlways'>;
}

/** The relays a join talks to before the family is set (spec 01 §6): a setup-scoped connection, under the origin's network lock, never the ordinary lanes. */
export interface JoinTransport {
  /** Every kind-1059 addressed to `person` on each relay (unauthenticated, paged back). `complete`: every relay answered to the end. `ceiling`: a relay's read
   * stopped at the page ceiling with more to read (not a failure: it does not clear by itself). */
  readWraps(input: { relays: readonly string[]; person: string; signal: AbortSignal }): Promise<{ wires: string[]; complete: boolean; ceiling: boolean }>;
  /** Publishes the invite reply to every relay; throws when no relay took it. */
  sendHello(input: { wire: string; relays: readonly string[]; signal: AbortSignal }): Promise<void>;
}

/** A monotonic clock's reading: `ms` since `boot`, an id of the page load it counts from (a reload starts a new one, from zero). A wall clock step never moves it. */
export interface Monotonic {
  boot: string;
  ms: number;
}

export interface FirstRunDeps {
  db: DeviceDb;
  clock: Clock;
  rng: Rng;
  /** The browser's persistent-storage request (spec 05 §4: Fathom asks at first run); best effort. */
  persistStorage?: () => Promise<boolean>;
  /** Told once about an error first run cannot classify, before the outcome `setup-problem` is returned (spec 01 §4: stop with a message, never a silent loop). */
  onError?: (error: unknown) => void;
  /** The invited guardian's join (guardian-join.ts): reads gift wraps addressed to the person's identity from the invite's relays, and sends the invite reply. */
  join?: JoinTransport;
  /** A monotonic clock (`RuntimePorts.monotonic`): the join's junk rule measures its 10 minutes on it within a page load (across loads, the wall clock's time,
   * clamped to 0 to 5 minutes: guardian-join.ts `Refusal`). Absent: no time is credited, so
   * no wrap is ever settled as junk (the conservative side). */
  monotonic?: () => Monotonic;
  /**
   * A test seam: called after each state is written (`after-persist:<state>`) and after each state's effect (`after-effect:<state>`), and
   * also `after-sign:v1` / `after-sign:v2` between a signature arriving and it being saved. A throw simulates a crash at that point.
   */
  checkpoint?: (point: string) => void | Promise<void>;
}

/** Control flow: end the run with this outcome. */
export class Stop extends Error {
  constructor(readonly outcome: FirstRunOutcome) {
    super('first run stopped');
  }
}

/** Spec 15 §3: waits for `p`, but rejects with an `AbortError` as soon as `signal` aborts (the session closed). The abandoned `p` is left to finish alone. */
export function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    p.catch(() => undefined);
    return Promise.reject(Object.assign(new Error('the session closed'), { name: 'AbortError' }));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(Object.assign(new Error('the session closed'), { name: 'AbortError' }));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

const parseEvent = (wire: string, what: string): VerifiedEvent => {
  let ev: VerifiedEvent | null;
  try {
    ev = verifySignedEvent(parseWire(wire));
  } catch {
    ev = null;
  }
  if (!ev) throw new CorruptSetup(what);
  return ev;
};

/**
 * Runs first run from the saved state to `done`, or until it must wait. The runtime calls it on every trigger (spec 03 §3) until it returns
 * `done`: an asleep, unreachable or timed-out signer leaves the state where it is (`waiting`, nothing counted); a refusal is `refused`,
 * shown once (spec 14 §3). `signal` is aborted when the session closes (spec 15 §3): the body stops waiting and writes nothing afterwards.
 * An error that is none of these is reported once through `deps.onError` and ends in `refused` with detail `setup-problem`, which the
 * scheduler holds until the person asks again (spec 01 §4 "Resuming, in detail": a setup problem, never a silent loop).
 */
export async function runFirstRun(host: FirstRunHost, deps: FirstRunDeps, signal: AbortSignal): Promise<FirstRunOutcome> {
  // A lost compare-and-set write (a changed answer, another tab) is not an error: the row is read again and the work carries on from it.
  for (let attempt = 0; attempt < TRIES; attempt++) {
    try {
      return await drive(host, deps, signal);
    } catch (e) {
      if (e instanceof Stop) return e.outcome;
      if (e instanceof SetupConflict) continue;
      if (e instanceof DeviceSetupProfileHeld) return { status: 'refused', detail: e.reason };
      const name = nameOf(e);
      // An IndexedDB `AbortError` (a transaction cut short, as when the page is going away) is waiting, like the session closing.
      if (signal.aborted || name === 'AbortError') return { status: 'waiting', cause: 'working' };
      if (name === 'TimeoutError' || name === 'SignerUnavailable') return { status: 'waiting', cause: 'signer' };
      // spec 14 §3: a refusal ("Allow always" off, a kind not allowed) is shown once and retried only when the person asks.
      if (name === 'SignerRejected') return { status: 'refused', detail: 'signer-refused' };
      if (name === 'BadSignature') return { status: 'refused', detail: 'bad-signature' };
      // Spec 15 §4: a wrapping image with bad bytes reads as a lost key.
      if (name === 'CorruptSetup' || name === 'Corrupt' || name === 'KeyLost') return { status: 'refused', detail: 'corrupt-setup' };
      try {
        deps.onError?.(e);
      } catch {
        // reporting must not turn a stop into a loop
      }
      return { status: 'refused', detail: 'setup-problem' };
    }
  }
  return { status: 'waiting', cause: 'working' };
}

const stop = (outcome: FirstRunOutcome): never => {
  throw new Stop(outcome);
};

/** Whether the profile's store already holds family data (spec 01 §4 "Resuming, in detail": then no step creates a vault; 05 §4 sealed meta). */
async function storeHoldsFamilyData(f: Fathom, store: Store): Promise<boolean> {
  if (f.snapshot() !== null) return true;
  if ((await store.events()).length > 0 || (await store.parked()).length > 0) return true;
  for (const key of [META.anchor, META.familyId, META.records]) if ((await store.meta(key)) !== null) return true;
  return false;
}

async function drive(host: FirstRunHost, deps: FirstRunDeps, signal: AbortSignal): Promise<FirstRunOutcome> {
  const { db, clock, rng } = deps;
  const person = host.profile.person;
  const id = host.profile.id;
  const ks = host.keyStore;
  {
    // The invited guardian's join has its own steps (spec 01 §6; guardian-join.ts, loaded only for it).
    const row = await db.profile(id);
    const state = row && !hasDeviceSetupReservation(row) ? readSetup(row)?.state : undefined;
    if (state !== undefined && isJoinState(state)) return (await import('./guardian-join')).driveJoin(host, deps, signal);
  }

  const live = (): Fathom => {
    if (signal.aborted) return stop({ status: 'waiting', cause: 'working' });
    const f = host.fathom();
    if (!f.writable) return stop({ status: 'waiting', cause: 'working' });
    return f;
  };
  const point = async (name: string): Promise<void> => {
    await deps.checkpoint?.(name);
  };

  const row = await db.profile(id);
  if (!row) return { status: 'refused', detail: 'no-profile' };
  if (hasDeviceSetupReservation(row)) return { status: 'refused', detail: 'device-setup-pending' };
  let s = readSetup(row);
  if (s === null) return { status: 'done' };
  await readOrdinaryProfile(db, { id, person, device: host.device.pubkey });
  /** The `seq` of the progress this run last read or wrote: every write is made against it (compare-and-set). */
  let seq = s.seq;

  /** Writes the state to the profile row, BEFORE its effect (spec 01 §4); `conflict` means the row changed since it was read. */
  const persist = async (body: SetupBody, extra: Omit<SetupPatch, 'setup'> = {}): Promise<FirstRunSetup> => {
    if (signal.aborted) return stop({ status: 'waiting', cause: 'working' });
    const w = await writeProgress(db, id, seq, body, extra);
    if (!w.ok) {
      if (w.reason === 'no-profile') return stop({ status: 'refused', detail: 'no-profile' });
      throw new SetupConflict();
    }
    seq = w.next.seq;
    return w.next;
  };
  const enter = async (body: SetupBody, extra: Omit<SetupPatch, 'setup'> = {}): Promise<FirstRunSetup> => {
    const next = await persist(body, extra);
    await point(`after-persist:${body.state}`);
    return next;
  };
  /** Asks the signer, never past a closed session. */
  const ask = <T>(p: Promise<T>): Promise<T> => abortable(p, signal);

  if (s.state === 'done') {
    // A crash between writing `done` and dropping the sealed setup values leaves them here: drop them now.
    await clearSetupValues(ks);
    return { status: 'done' };
  }
  if (s.state === 'paired') {
    // spec 01 §4 "Resuming, in detail": the "Allow always" check is itself a resumable step. A refusal says so, and the person retries after fixing it in My Signet.
    try {
      // A connection with its own check uses it, as the sign-in did: over NIP-55 the plain round trip could pass by showing a screen, with no grant (01 §2).
      await ask(host.signer.checkAllowAlways?.() ?? allowAlwaysRoundTrip(host.signer));
    } catch (e) {
      if (nameOf(e) === 'SignerRejected') return stop({ status: 'refused', detail: 'allow-always-off' });
      throw e;
    }
    await enter({ v: 1, state: 'signedIn' });
    return { status: 'done' };
  }
  if (s.state === 'usedBefore') return { status: 'refused', detail: 'used-before' };
  if (at(s.state) < at('styled')) return { status: 'refused', detail: 'needs-answers' };

  const record = (version: SetupVersion): string => (version === 'v1' ? 'record version 1' : 'record version 2');
  /** The signed record kept in the KeyStore, checked; `CorruptSetup` if it is not there when the state needs it. */
  const signedRecord = async (version: SetupVersion): Promise<VerifiedEvent> => {
    const wire = await readSetupSigned(ks, version);
    if (wire === null) throw new CorruptSetup(record(version));
    return parseEvent(wire, record(version));
  };
  /**
   * The saved template of a record version, checked against what the answers, the vault and the signed version 1 make it (spec 01 §4: a saved
   * template is asked for again as it is, so it is first compared with the one built deterministically: version, author, content shape).
   */
  const templateFor = async (version: SetupVersion, expected: string): Promise<{ createdAt: number; content: string }> => {
    const t = await readSetupTemplate(ks, version);
    if (t === null || t.content !== expected || t.createdAt > clock.nowSeconds() + 86_400) throw new CorruptSetup(`${record(version)} template`);
    return t;
  };

  /** The device label, platform and style, sealed in the KeyStore by `chooseSetup` (05 §4); read where they are used, checked like the row's answers. */
  const sealedAnswers = async (): Promise<{ deviceLabel: string; platform: string; style: StyleId }> => {
    const x = await readSetupAnswers(ks);
    if (x === null || !inRange(x.deviceLabel, 64) || !inRange(x.platform, 32) || !(STYLE_IDS as readonly string[]).includes(x.style)) throw new CorruptSetup('answers');
    return { deviceLabel: x.deviceLabel, platform: x.platform, style: x.style as StyleId };
  };

  while (s.state !== 'done') {
    if (signal.aborted) return { status: 'waiting', cause: 'working' };
    const a = s.answers!;
    switch (s.state) {
      case 'styled': {
        const f = live();
        // spec 01 §4 "Resuming, in detail": once the store holds any family data no step creates a vault. A restore that half finished here,
        // followed by a "no", lands on `usedBefore` and is routed to restore (final).
        if (await storeHoldsFamilyData(f, host.store)) {
          await persist({ v: 1, state: 'usedBefore' });
          return { status: 'refused', detail: 'family-exists' };
        }
        // Ask before creating the vault (05 §4). A browser prompt can stay open indefinitely.
        // The decision is optional and does not own the profile or block setup or lock.
        try {
          void deps.persistStorage?.().catch(() => undefined);
        } catch {
          // A platform may throw before returning a promise.
        }
        // The ids first, on disk; the root only after (04 §3: the vault is made here, once).
        s = await enter({ v: 1, state: 'vaultCreated', answers: a, vault: { vaultId: newId(rng), tiers: { private: newId(rng), family: newId(rng) } } });
        break;
      }

      case 'vaultCreated': {
        live();
        const vault = s.vault!;
        // Core's one creation path (spec 04 §3; plan Task 8 ruling): resumable with the ids saved above, so a repeat gets the same entry and the
        // same root however far the first call got.
        const { entry, root } = await createVault({ rng, keyStore: ks, owner: person, tierNames: ['private', 'family'], vaultId: vault.vaultId, tierIds: vault.tiers });
        await point('after-effect:vaultCreated');
        // spec 04 §3: the root is locked to the identity at once, and the lock is kept in the store so the export carries it.
        const lock = buildRootLock({ device: host.device, recipient: person, vaultId: vault.vaultId, root, rng, clock });
        s = await enter({ v: 1, state: 'rootLocked', answers: a, vault: { ...vault, rootFp: entry.rootFp }, rootLock: wireJson(lock) });
        break;
      }

      case 'rootLocked': {
        const f = live();
        // A repeat is dropped as a duplicate, which is fine: the lock is already there.
        const r = await f.receive([JSON.parse(s.rootLock!)]);
        const bad = r.dropped.find((d) => d.reason !== 'duplicate');
        if (bad) {
          if (bad.reason === 'not-writer') return stop({ status: 'waiting', cause: 'working' });
          throw new Error(`first run: the root lock was not stored (${bad.reason})`);
        }
        await point('after-effect:rootLocked');
        // The template goes into the sealed KeyStore value first, then the state is written (a state on disk means its inputs exist).
        await writeSetupTemplate(ks, 'v1', { createdAt: clock.nowSeconds(), content: recordV1(person, s) });
        s = await enter({ ...s, state: 'v1Signed' });
        break;
      }

      case 'v1Signed': {
        live();
        // spec 01 §4: no devices in version 1; silent in My Signet (01 §2). A timed-out signature is simply asked for again (Task 5 ruling).
        const t = await templateFor('v1', recordV1(person, s));
        const ev = await ask(signRecord(host.signer, t.content, t.createdAt));
        await point('after-sign:v1');
        await writeSetupSigned(ks, 'v1', wireJson(ev));
        s = await enter({ ...s, state: 'anchored' });
        break;
      }

      case 'anchored': {
        const f = live();
        const v1 = await signedRecord('v1');
        // The sealed version 1 is the person's own, signed record 1 (spec 01 §3, 05 §9): re-checked, as version 2 is, before it anchors anything.
        if (parseFamilyRecord(v1)?.version !== 1 || v1.pubkey !== person) throw new CorruptSetup('record version 1');
        let cur = f.snapshot();
        // spec 01 §3: for the first version a device sees, the trust anchor is the person's own signature. Idempotent: a repeat finds the same
        // family. A different family already here is never overwritten (01 §4 "Resuming, in detail"); it is the restore's.
        if (cur === null) {
          await f.setFamily({ anchor: person, familyId: a.familyId, records: [v1] });
          cur = f.snapshot();
        }
        // spec 05 §9: the registry is told of the family only once the store has accepted this very version 1 (setFamily itself returns nothing).
        if (cur === null) return stop({ status: 'refused', detail: 'record-not-accepted' });
        if (cur.records[0]?.eventId !== v1.id) return stop({ status: 'refused', detail: 'family-exists' });
        await point('after-effect:anchored');
        // spec 05 §4: the registry keeps the family id and the trust anchor's public key; written once the family is anchored here.
        s = await enter({ ...s, state: 'selfBound' }, { familyId: a.familyId, anchor: person });
        break;
      }

      case 'selfBound': {
        const f = live();
        // spec 02 §2 case 1: this device's `device` fact and the identity batch covering it, stored together. Already bound: carry on.
        if (!f.snapshot()?.ledger.devices.has(host.device.pubkey)) {
          const sealed = await sealedAnswers();
          const r = await ask(f.selfBind({ label: sealed.deviceLabel, platform: sealed.platform }));
          if (!r.ok && r.reason !== 'already-bound') {
            if (r.reason === 'waiting-for-signer') return stop({ status: 'waiting', cause: 'signer' });
            if (r.reason === 'not-writer') return stop({ status: 'waiting', cause: 'working' });
            return stop({ status: 'refused', detail: r.reason });
          }
        }
        await point('after-effect:selfBound');
        s = await enter({ ...s, state: 'factsSaved' });
        break;
      }

      case 'factsSaved': {
        const f = live();
        const snap = f.snapshot();
        const have = (type: 'vault.config' | 'family' | 'settings', item: string): boolean => snap?.model.items.has(itemKey(person, item, type)) === true;
        const vault = s.vault!;
        const v1 = await signedRecord('v1');
        // spec 01 §4 order: the `vault.config` fact, the `family` fact carrying version 1, the `settings` fact (style). One save, so the counters
        // rise in this order with nothing between (exchange: counters in commit order); only what is missing is saved.
        const reqs: SaveRequest[] = [];
        if (!have('vault.config', vault.vaultId)) {
          reqs.push(vaultConfigFact(vaultEntry(person, s), { private: [person], family: [person] }, vault.rootFp!, new Date(v1.created_at * 1000).toISOString()));
        }
        if (!have('family', a.familyId)) reqs.push(familyFact(v1));
        // spec 13 §3, 06 §4: the style is the person's `settings` fact, in their `private` tier.
        if (!have('settings', a.settingsItem)) reqs.push({ vaultOwner: person, tierName: 'private', content: { type: 'settings', item: a.settingsItem, op: 'create', set: { style: (await sealedAnswers()).style } } });
        if (reqs.length > 0) await saved(await f.saveMany(reqs));
        await point('after-effect:factsSaved');
        // spec 01 §4 / 02 §2: version 2 lists this device (the directory of device keys).
        await writeSetupTemplate(ks, 'v2', { createdAt: clock.nowSeconds(), content: recordV2(v1, person, host.device.pubkey) });
        s = await enter({ ...s, state: 'v2Signed' });
        break;
      }

      case 'v2Signed': {
        const f = live();
        // Version 2 reaches the device's model only through its `family` fact (the chain is read from the facts, spec 05 §3), so the
        // fact is also the check: once the chain has a second version, there is nothing left to sign or save.
        if ((f.snapshot()?.records.length ?? 0) < 2) {
          let ev: VerifiedEvent;
          if ((await readSetupSigned(ks, 'v2')) !== null) ev = await signedRecord('v2');
          else {
            const v1 = await signedRecord('v1');
            const t = await templateFor('v2', recordV2(v1, person, host.device.pubkey));
            ev = await ask(signRecord(host.signer, t.content, t.createdAt));
            await point('after-sign:v2');
            await writeSetupSigned(ks, 'v2', wireJson(ev));
          }
          if (parseFamilyRecord(ev)?.version !== 2 || ev.pubkey !== person) throw new CorruptSetup('record version 2');
          await saved(await f.saveMany([familyFact(ev)]));
        }
        await point('after-effect:v2Signed');
        s = await enter({ v: 1, state: 'done' });
        // Finished: the sealed record values have no further use (05 §4: nothing family-related is kept beyond what the store holds).
        await clearSetupValues(ks);
        break;
      }

      default:
        return { status: 'refused', detail: 'needs-answers' };
    }
  }
  return { status: 'done' };
}

/** A save that did not go through: waiting when only the writer lock is missing, otherwise a refusal with core's reason. */
async function saved(r: { ok: true } | { ok: false; reason: string; detail?: string }): Promise<void> {
  if (r.ok) return;
  if (r.reason === 'not-writer') return stop({ status: 'waiting', cause: 'working' });
  return stop({ status: 'refused', detail: r.detail ? `${r.reason}: ${r.detail}` : r.reason });
}

function vaultEntry(person: string, s: Pick<FirstRunSetup, 'vault'>): VaultEntry {
  const v = s.vault!;
  return { pubkey: person, vaultId: v.vaultId, rootFp: v.rootFp!, rootN: 1, tiers: { private: v.tiers.private, family: v.tiers.family } };
}

/** The content of record version 1 (spec 01 §4 step 4): deterministic from the answers, the vault and the person, so a saved template can be compared with it. */
function recordV1(person: string, s: FirstRunSetup): string {
  const a = s.answers!;
  return nextRecord(null, { familyId: a.familyId, managing: person, guardians: [{ pubkey: person, name: a.name, colour: a.colour }], vaults: [vaultEntry(person, s)] });
}

/** The content of record version 2 (spec 01 §4 / 02 §2): version 1 plus this device in the person's device list. */
function recordV2(v1: VerifiedEvent, person: string, device: string): string {
  return nextRecord(v1, { devices: { [person]: [device] } });
}
