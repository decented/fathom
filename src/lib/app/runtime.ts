import type { KeysWaiting } from './keys-waiting';
import type { InboxPress } from './identity-inbox';
import type { FactRepairOptions, ExplicitFactRepairOperation } from './fact-repair';
import type { MediaRepairOptions, ExplicitMediaRepairOperation } from './media-repair';
import type { FactComparisonOptions, ExplicitFactComparisonOperation } from './fact-comparison';
import type { MissingFactFetchOptions, ExplicitMissingFactFetchOperation } from './missing-facts';
import type { ExplicitFiniteReceiveOperation } from './finite-receive';
import {
  BATCH_EVERY_SEC,
  type DeviceKey,
  type Fathom,
  type FamilyRecord,
  itemKey,
  type KeyStore,
  farewellRecord,
  syncAgain,
  linkedGuardians,
  META,
  type BatchAnswer,
  type Snapshot,
  type Store,
} from '../core';
import { DeviceSetupProfileHeld, readOrdinaryProfile } from './device-setup-profile-gate';
import { restoreRecoverKey, restoreSeenKey, type DeviceDb } from './device-db';
import { rekeyUnderWay } from './rekey-state';
import { createDrafts, type Drafts } from './drafts';
import { mediaConsentVersion } from './media-consent-record';
import { createMediaFetchLedger, missingBlobs } from './media-fetch-missing';
import { abortable, type FirstRunDeps, runFirstRun } from './first-run';
import { type ExchangeRunner, prune, pruneBarrier, publishOwn, startExchange, takeFor } from './exchange';
import { childSessionLockName, giveHostedEpochKeys, handRecord, type HostedGive, keyWillNotOpen, readChildDeviceKey, releaseGuardianLock, unlistedChildProfile, vaultFor } from './child-profile';
import { readFamilyMaking } from './family-making';
import { createSyncStatus, keysAreOpen, type SyncStatusSource, type SyncStatusState } from './sync-status';
import { audienceSourceKey, audienceSourceUnchanged } from './audience-access';
import { migrateChildLocks } from './child-locks';
import { type DeviceOffers, hasDevicesToList, type ListDevicePorts, readDeclinedHellos, runListDevices } from './list-device';
import { npubShort } from '../views/people';
import { calendarShareMark, heldShareCount, localToday } from './calendar-share-mark';
import { sessionFactToWrite } from './session-fact';
import { type PairAgainPorts, type PairAgainResult, runPairAgain, stagedSlots } from './pair-again';
import { CATCH_UP_PROGRESS_NAME, childProfileKeyName, DEVICE_REMOVAL_NAME, IDENTITY_INBOX_NAME, readDeviceKey, readSealedJson, readSessionKey, readSignerConnection, SIGNER_KEY_NAME, type SignerConnection, usingClientKey, writeSealedJson, writerLockName } from './key-names';
import { adoptedRole, healLockRow, type ProfileRow, recordRole, syncLabels, updateProfile } from './profiles';
import type { FamilySync, OpenProfileOptions, RuntimePorts, SessionHost, SessionKeyStore, SessionSigner, SignerTrouble, Timers } from './runtime-ports';
import { OpeningScope, openingAborted } from '../core/opening';
import { loadFathom } from './fathom-loader';
export type { OpenProfileOptions } from './runtime-ports';
import { createScheduler, type Scheduler, type SchedulerState, type SchedulerTask, type TaskResult, type Trigger, type WaitReason } from './scheduler';
import { createSignerLane } from './signer-lane';
import type { LookOperation } from './look-for-sync';
import type { RestoreReading } from './runtime-outbox';
import { createRuntimeOutboxCoordinator, lazyLiveLane, type RuntimeOutboxCoordinator, type RuntimeOutboxLease } from './runtime-outbox';
import type { OutboxMediaPolicy } from '../core/sync/outbox-session';

const outboxLeases = new WeakMap<ProfileSession, RuntimeOutboxLease>();
/** Spec 05 §6 (M4 task 8): looks for blobs to fetch; asked once a session's lease is selected, since the first scheduler round can come before that. */
const mediaKicks = new WeakMap<ProfileSession, () => void>();
const runtimeOutboxes = new WeakMap<Runtime, RuntimeOutboxCoordinator>();
/** Private Root composition boundary; retains the Core but retires ordinary network. */
export function retireRuntimeOutbox(runtime: Runtime): Promise<void> {
  const network = runtimeOutboxes.get(runtime);
  if (!network) return Promise.reject(openingAborted());
  return network.stop();
}
/** Private Root composition boundary: the private ceremony closed without renewing this Runtime, so its lanes restart. */
export function resumeRuntimeOutbox(runtime: Runtime): void {
  runtimeOutboxes.get(runtime)?.resume();
}

// Sessions, switching and read-only tabs (spec 05 §4, 15 §3, 01 §2; M2 plan Task 7). One profile is open at a time; opening
// another closes the first, which drops every reference to its snapshot and locks its KeyStore (15 §3: switching clears memory).

/** Spec 05 §4 "retries `tryHold` every 5 s while visible": how often a read-only tab asks whether it can write. */
export const WRITER_RETRY_MS = 5_000;
/** Spec 01 §2: a signer reconnect that takes longer than this is "can't reach your signer right now"; the next trigger tries again. */
export const RECONNECT_MS = 20_000;
/** Spec 15 §3 "briefly": the longest a child's session stays open waiting for the guardian's signer. */
export const CHILD_BUDGET_MS = 15_000;
/** Spec 15 §3 Sessions: a read-only tab refreshes its view at most this often after the writer's commit notice. */
export const REFRESH_MS = 2_000;
/** Wait ruling §7 C10: a signer request has to be out this long before a label that is read from the lane says the signer. */
const LIVE_SIGNER_AFTER_MS = 1_000;
/** Spec 15 §3 child pass: a child whose only news is exchange rows is reopened at most this often (seconds). */
export const CHILD_DRAIN_EVERY_SEC = 60;
/** Spec 14 §3 `Busy`: a PIN unlock that raced another tab is retried, never reported as a wrong PIN. */
const BUSY_RETRIES = 5;
const BUSY_DELAY_MS = 100;
/** Spec 03 §3: the sign queue sends a request again only after its 5-minute window (core's sign queue). */
const QUEUE_WINDOW_SEC = 300;

export type OpenFailure = 'device-setup-pending' | 'needs-pin' | 'wrong-pin' | 'key-lost' | 'no-device-key' | 'corrupt';
/** `unnamedLock`: a PIN or passphrase opened a store whose row says it has no lock, and the row could not be put right (another tab held the change too long). The shell locks it in the background all the same. */
export type OpenResult = { ok: true; session: ProfileSession; unnamedLock?: true } | { ok: false; reason: OpenFailure };

/** Spec 01 §2: a failed reconnect is "can't reach your signer right now" (`unreachable`), never "signed out". */
/** How many of the messages waiting for the person one press has opened (spec 05 §5): each asks their signer. */
const MESSAGES_PER_PRESS = 16;
export type SignerState = 'connected' | 'unreachable' | 'none';

export interface SessionState {
  /** Another tab holds the writer lock (spec 05 §4). */
  readOnly: boolean;
  signer: SignerState;
  /** Why no connection is in use, on an adult's profile whose slots have been read: corrupt, the signer answered with a different key, or `paired-again-needed` (a trial profile on its device key, a lost session key, a link on a relay this build does not allow, a pairing that did not finish, or any of these in an earlier session). Null: connected, not read yet, or a child. Nothing is sent until a new pairing replaces it (spec 01 §2). */
  signerCleared: 'corrupt' | 'different-signer' | 'paired-again-needed' | null;
  /** The stored connection, once read, when it is the Android signer on this phone (01 §2). What the app says differs for it: there is no relay, and My Signet's settings are not where its grant is chosen. */
  signerLink: 'nip55' | null;
  /** What more is known about a signer out of reach (`SignerTrouble`): over NIP-55 any of them, over NIP-46 only `refused` (the signer answered and refused the reconnect); null otherwise, and when nothing more is known. */
  signerTrouble: SignerTrouble | null;
  /** Over NIP-55 (01 §2): work waits because My Signet gave no silent answer, and only a person's tap may open its screen. The app offers the button; `retry` is the tap. */
  signerNeedsTap: boolean;
  /** An editor is open; a read-only tab does not become the writer meanwhile (spec 05 §4 "never mid-entry"). */
  editing: boolean;
  /** A reopen (promotion, a read-only tab's refresh) found sealed family data that will not open: the profile needs the re-key (spec 15 §4), as `key-lost` at open. */
  keyLost: boolean;
  /**
   * A restored profile's recovery has not finished (the device setting `restore-recover:<profile id>` is still set): this device is not bound to the person yet, so core would refuse
   * every save. The app says it is finishing the restore and holds new saves (spec 01 §4 "Resuming, in detail"); drafts are kept. Set at open, from the setting.
   */
  finishingRestore: boolean;
  /** The family's keys are held back or refused here, or this device's own wait for what the family wrote (spec 04 §5): the header doesn't say it is up to date. */
  keysPending?: boolean;
  scheduler: SchedulerState;
}

/**
 * What a waiting body waits for (wait ruling, spec 15 §6 "every waiting state names what it is waiting for"): `signer`, a request was sent and not answered, or the ask timed out or
 * the signer was unavailable; `child-busy`, a child's session or writer lock is held elsewhere on this device; `working`, nothing outside Fathom (the session closing, a record that
 * moved and is redone, a screen that owns the profile, a step's own local part).
 */
export type WaitCause = 'signer' | 'child-busy' | 'working';

/** What a registered retry returns (selfBind, recover, first run): done, waiting (and for what), or refused (shown once). The cause is required: every waiting return states its own. */
export type PendingOutcome = { status: 'done' } | { status: 'waiting'; cause: WaitCause } | { status: 'refused'; detail?: string };

export type ReleaseNip55Result = { ok: true } | { ok: false; reason: 'not-writer' | 'closed' | 'not-needed' | 'cant-tell' };

/** A relay the farewell to a switch back to mode 1 may still contact, and the second (seconds) when its 30 days end. */
export interface LeftRelay { address: string; until: number }

export interface ProfileSession {
  readonly profile: ProfileRow;
  readonly closed: boolean;
  /** The current session. It changes when a read-only tab becomes the writer, so read it afresh each time. Throws once closed. */
  fathom(): Fathom;
  snapshot(): Snapshot | null;
  /** Lazy local queue metadata; viewing this never starts network or signer work. */
  syncStatus(): SyncStatusState;
  subscribeSyncStatus(listener: (status: SyncStatusState) => void): () => void;
  refreshSyncStatus(): void;
  /** The relays this profile's device may still contact to tell them about its switch back to mode 1 (spec 05 §1; Core `farewellRelays`), each with the day its 30 days end. Empty on any other device or profile, and once none is owed. Read-only. */
  leftRelays(): readonly LeftRelay[];
  /** Told when `leftRelays()` may have changed because the sealed notes were read again (the snapshot's own changes come through `subscribeSnapshot`). */
  subscribeLeftRelays(fn: () => void): () => void;
  /** Publish now (spec 05 §6). The publish lane already runs on its own in mode 2; this clears a stop and nudges it. */
  requestOutbox(): void;
  /** This device's signing session public key, from its KeyStore; null when it has no usable connection (spec 02 §4). */
  signingSessionKey(): Promise<string | null>;
  /** Pairs this open profile with its signer again (spec 01 §2). Non-blocking: nothing else waits on it. */
  pairAgain(ports: PairAgainPorts, signal?: AbortSignal, o?: { /** The person puts a new link in the place of one that is there but doesn't answer, as when My Signet was on a device they are removing: the old one stays until the new one is in. Not over NIP-55, whose link is this phone's own. */ replace?: boolean }): Promise<PairAgainResult>;
  /**
   * The person's deliberate move away from a My Signet that has gone (spec 01 §2), after a confirmation. It tries the link once more, and clears it only if that still can't reach the signer, so a good link can't be deleted by it. Only the link goes: no key, no data. `pairAgain` is then open.
   */
  releaseNip55Link(): Promise<ReleaseNip55Result>;
  /** For a device set-up this device is the source of: resolves once what is already in the write queue has landed, and no `device.session` or `batch` save starts until the returned function is called, which asks for the round that saves them. Rejects, holding nothing, when the wait fails or the session has closed (spec 02 §1, §3, 03 §3). */
  holdSessionFact(): Promise<() => void>;
  /** A device removal's staging found a rotation's keys waiting: the Sync line and the removal screen show it until the publish lane's next report (04 §6). */
  raiseKeysWaiting(why: KeysWaiting): void;
  /** One explicitly requested bounded facts page. No automatic retry or completeness claim. */
  receiveFacts(): ExplicitFiniteReceiveOperation;
  /** Explicit held ID/time disclosure for one comparison; never fetches or publishes. */
  compareFacts(options: FactComparisonOptions): ExplicitFactComparisonOperation;
  /** Spec 05 §1 "Look for it now": with sync off in the newest version, one look on the relays of the last version with sync on. Only a person's press calls it. */
  lookForSync(): LookOperation;
  /** One explicit metadata comparison and bounded selected fact receive. */
  fetchMissingFacts(options: MissingFactFetchOptions): ExplicitMissingFactFetchOperation;
  /** Separate explicit metadata and outgoing fact ciphertext permission. `relay`: which configured relay, in canonical order; omitted, the first. */
  repairFacts(options: FactRepairOptions, relay?: number): ExplicitFactRepairOperation;
  /** One separately requested held media ciphertext repair; the family record's media consent remains necessary. */
  repairMedia(options: MediaRepairOptions): ExplicitMediaRepairOperation;
  /** Whether the accepted family record's media servers allow uploads ('record') or not ('unknown'); no profile can change it (spec 05 §1). */
  mediaConsentState(): 'unknown' | 'record';
  /** Spec 05 §6 (M4 task 8): told the hashes of blobs fetched from the family's media servers and stored on this device, so a view showing "on another device" can open them. */
  subscribeBlobs(fn: (hashes: readonly string[]) => void): () => void;
  /** Stop this session's publish lane until requestOutbox() or a mode change; retain Core and await actual network retirement. */
  stopOutbox(): Promise<void>;
  /**
   * This profile's drafts (spec 07 §7; M2 Task 16): sealed under the `drafts` KeyStore value, written only by the writer tab. The session writes
   * the open editors' drafts when the page is hidden and when it closes, and deletes the draft of an entry that has been erased.
   */
  readonly drafts: Drafts;
  /** Device-local model readiness. A child session never exposes its host keys to the settings UI. */
  modelReady(digest: string, revision: string, confirm?: boolean): Promise<boolean>;
  /** Snapshot changes, across the read-only to writer swap. */
  subscribeSnapshot(fn: (s: Snapshot | null) => void): () => void;
  state(): SessionState;
  subscribe(fn: (s: SessionState) => void): () => void;
  /** The connected signer, null while there is none (spec 01 §2). */
  signer(): SessionSigner | null;
  /** An editor opens (spec 05 §4): until the returned function is called, a read-only tab stays read-only. */
  beginEditing(): () => void;
  /** The person asked to try again now (spec 03 §3: a refusal is retried only then). Over NIP-55 this tap may also open My Signet's screen, once (01 §2). Only a person's press calls this: `recheckPending` is for everything automatic. */
  retry(): void;
  /** The person has the messages sealed for them opened that wait here though nothing is missing (spec 05 §5): at most sixteen a press, those that waited then. My Signet may ask. */
  openMessages(): void;
  /** A timer, not a person, checks one piece of pending work again, even from a refusal that is only "not yet" (the join's invitation not being there). It sets no mark, so nothing it leads to can open My Signet (01 §2); it leaves the button as it is, and every other refusal stays refused (03 §3). */
  recheckPending(id: string): void;
  /** The person's own action is about to need a signature, such as a confirmation they just gave: over NIP-55 it may open My Signet's screen, once (01 §2). Starts nothing, and does nothing over NIP-46. */
  allowSignerScreen(): void;
  /**
   * A confirmation is open for the person (the UI's confirm port): until the returned function is called, work the signer lane turns away while it is held with
   * no request out reports `needs-answer` instead of `signer-asleep` (review R5-04: the lane is held across a step's confirmation, and the signer is idle).
   */
  askingPerson(): () => void;
  /**
   * Registers work to retry on every trigger until it is done: first run (Task 8), self-binding, recovery (spec 02 §2). Runs when the signer is connected unless `needsSigner` is false.
   * `run` is given a signal that `close()` aborts (spec 15 §3 closing clears memory): a body that waits on anything outside the signer lane
   * (a UI confirmation, a port) MUST stop waiting when it fires and must not write afterwards. A body that ignores it is abandoned after
   * `CLOSE_WAIT_MS`, with the session's store closed and its KeyStore locked, so it can only fail.
   */
  addPending(id: string, run: (signal: AbortSignal) => Promise<PendingOutcome>, opts?: { /** A function is asked each round, and that work still runs beside the round, since it may wait for the person. */ needsSigner?: boolean | (() => boolean) }): () => void;
  /**
   * `addPending` for work that needs the session's own parts (family.ts `runAddChild`, child-profile.ts `runRemoveChildProfile`): the body is
   * given the session's Fathom, store, unlocked KeyStore, device key and lane signer (a guardian's or adult's session only; a child's has no
   * signer, so the body is refused with detail `child-profile`). The same signal rules as `addPending` apply: it aborts when the session closes.
   */
  addHostPending(id: string, run: (host: SessionHost, signal: AbortSignal) => Promise<PendingOutcome>, opts?: { needsSigner?: boolean | (() => boolean) }): () => void;
  /**
   * Runs a short operation with the session's parts (see `SessionHost`): `beginAddChild`, `cancelAddChild`, `addChildStatus`, `resetChildPin`, and the like, which check the
   * family and save a flow's first progress before the work is registered. Throws once the session is closed, and for a child's session (it has no signer and holds
   * no child's keys). The host's device key is the session's own: do not keep it.
   */
  withHost<T>(fn: (host: SessionHost) => Promise<T>): Promise<T>;
  wantSelfBind(args: { label: string; platform: string }): () => void;
  /**
   * Registers first run (spec 01 §4; `runFirstRun` in first-run.ts) as pending work, from the state saved on the profile, and asks for a
   * round. Call it after the person's answers are saved (`chooseSetup`), and again on every open of a profile whose `firstRunNeeds` is `work`.
   * `checkpoint` is a test seam (see `FirstRunDeps`). Registering again replaces the earlier registration.
   */
  wantFirstRun(opts?: { checkpoint?: FirstRunDeps['checkpoint'] }): () => void;
  wantRecover(args: { label?: string; platform?: string; replaces?: readonly string[] }): () => void;
  /** What the relays' catch-up has read while a restore is finishing (spec 02 §2); null until a pass has ended under the current record. */
  restoreReading(): RestoreReading | null;
  subscribeRestoreReading(fn: () => void): () => void;
  /** Sets `SessionState.finishingRestore` (`resumeRecovery` in backup.ts: true while the recovery note is set, false once it is cleared). */
  setFinishingRestore(on: boolean): void;
  /**
   * Registers the managing guardian's watch for members' devices that the record does not list (spec 02 §2, list-device.ts): when one appears, the person is asked
   * (`ports.confirm`, kind `list-device`) and one record version lists it. Idle (no signer, no reconnect) while there is nothing to list; a profile that is not the
   * managing guardian's, and a child's, never acts. Returns the function that removes it.
   */
  wantListDevices(ports: ListDevicePorts): () => void;
  /**
   * Registers the managing guardian's watch for invite replies that checked out (spec 01 §6, the two-step join; add-guardian.ts): the person is asked (`ports.confirm`,
   * kind `guardian-vault`) and one record version adds the guardian's vault. Idle while nothing is offered. Returns the function that removes it.
   */
  wantListGuardianVaults(ports: ListDevicePorts): () => void;
  /** Resolves when the signer reconnect attempt and the exchange's first run have finished. */
  ready(): Promise<void>;
  /** Resolves when the scheduler, the work it handed to the signer (so: not while a request waits for a sleeping signer) and the exchange are idle (tests and clean closes). */
  settled(): Promise<void>;
  close(): Promise<void>;
}

const nameOf = (e: unknown): string => (e instanceof Error ? e.name : '');

function named(name: string, message: string): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}

/** What a pending body's `abortable(...)` turns into when the session closed under it (see `whenAborted`). */
const ABORTED = Symbol('aborted');
/** Spec 15 §3: an `AbortError` from `abortable` means the session closed; anything else is the body's own error and goes on. */
function whenAborted(e: unknown): typeof ABORTED {
  if (nameOf(e) === 'AbortError') return ABORTED;
  throw e;
}

/** How long after an opening the question about a self-bound device waits for the identity inbox at most (spec 02 §2). */
const INBOX_WAIT_MS = 120_000;
const delay = (timers: Timers, ms: number): Promise<void> => new Promise((resolve) => void timers.schedule(ms, resolve));

/** The Web Lock `openFathom` holds while a session may write (core/session.ts: `fathom-db-<database name>`; spec 05 §4 one writer). */
export { writerLockName };

/** Spec 13 §3: the person's style is a field of their `settings` fact; children start in `captain` and adults choose at first run. */
function styleOf(profile: ProfileRow, snap: Snapshot | null): unknown {
  if (snap) {
    for (const key of [...snap.model.items.keys()].sort()) {
      const it = snap.model.items.get(key)!;
      if (it.type !== 'settings' || it.vaultOwner !== profile.person) continue;
      const st = it.result.state;
      if (st && !st.tombstoned && typeof st.fields['style'] === 'string') return st.fields['style'];
    }
  }
  return profile.role === 'child' ? 'captain' : undefined;
}

/**
 * Opens the KeyStore: by biometric, by the PIN passed in, or by grace. `'ok-pin'` is a PIN that opened a store under a row saying `none` (the caller puts the row right).
 * A PIN given is always tried when the store is not open in grace mode: a PIN can land under a row that says `none` (a write that threw after it landed, a kill
 * between the store and the row), and a row's word must never be a reason to refuse the right PIN. Grace goes first for such a row, as the re-key does, so a stale PIN
 * handed to an unprotected profile is simply not used.
 */
async function unlock(ks: SessionKeyStore, profile: ProfileRow, opts: OpenProfileOptions, timers: Timers, scope: OpeningScope, db: Pick<DeviceDb, 'profile'>): Promise<'ok' | 'ok-pin' | OpenFailure> {
  try {
    if (opts.biometric === true) {
      // A mandatory lock is PIN only (15 §3, §4), on the row as it now is: a screen can hold an older one, and a copy whose drop failed must still not open it.
      if ((await scope.wait(() => db.profile(profile.id)))?.lockRequired === true) return 'needs-pin';
      if ((await scope.wait(() => ks.unlockBiometric?.())) !== true) return 'needs-pin';
      // The prompt can sit up while another tab's add-child makes the lock mandatory: read the row again after the finger. If it is now mandatory, lock the store again
      // (which zeroes the key the finger opened) and send the person to the PIN. Only the finger is refused; the PIN's wrap is untouched. A throw here is locked by the caller's lease.
      if ((await scope.wait(() => db.profile(profile.id)))?.lockRequired === true) {
        ks.lock();
        return 'needs-pin';
      }
      return 'ok';
    }
    if (opts.pin !== undefined && profile.lock === 'none' && (await scope.wait(() => ks.unlockGrace()))) return 'ok';
    if (opts.pin !== undefined) {
      for (let tries = 0; ; tries++) {
        try {
          return (await scope.wait(() => ks.unlockPin(opts.pin!))) ? (profile.lock === 'none' ? 'ok-pin' : 'ok') : 'wrong-pin';
        } catch (e) {
          if (nameOf(e) !== 'Busy' || tries >= BUSY_RETRIES) throw e;
          await scope.wait(() => new Promise<void>((resolve) => {
            const cancel = timers.schedule(BUSY_DELAY_MS, () => { release(); resolve(); });
            const release = scope.defer(cancel);
          }));
        }
      }
    }
    return (await scope.wait(() => ks.unlockGrace())) ? 'ok' : 'needs-pin';
  } catch (e) {
    if (nameOf(e) === 'KeyLost') return 'key-lost';
    throw e;
  }
}

/** The child batch pass's memory per child (spec 15 §3): when it need not open the child's session again. */
interface ChildWatch {
  published: number;
  /** Seconds: look again then even if nothing was published (the 24-hour cadence, or the sign queue's window). */
  recheckAt: number;
  waiting: TaskResult['waiting'];
  /** Seconds when the child's session was last opened (the once-a-minute floor for exchange rows alone). */
  openedAt: number;
  /** The batch was not asked for because the signer lane was taken: look again as soon as it is free. */
  laneWait: boolean;
  /** The signer's "freshly answering" mark id (`answeringMark`) when the child was last opened, null when none stood (batch 25 C6): a child is opened at most once for each mark by that rule. */
  mark: number | null;
  /** The guardian's audience source (`audienceSourceKey`) when the child was last looked at: a different one means a new audience's keys may be owed, so the child is looked at again (ruling G1). */
  source: string | null;
}

interface ChildOutcome {
  waiting: TaskResult['waiting'];
  recheckAt: number;
  laneWait: boolean;
}

/**
 * Opens a profile (spec 15 §3, 01 §2, 05 §4): unlocks its KeyStore (grace, or the PIN passed in), loads the `device` key, opens its
 * database and calls `openFathom`; reconnects the signer lazily; starts the exchange (publish what it missed, take what is waiting);
 * and starts the scheduler. Resolves with a named failure when the KeyStore does not open or holds no usable device key.
 */
/** How long `close()` waits for work in flight before it abandons it (review N1; spec 15 §3 closing clears memory), on the injected clock. */
export const CLOSE_WAIT_MS = 5000;

export async function openProfile(profile: ProfileRow, ports: RuntimePorts, opts: OpenProfileOptions = {}): Promise<OpenResult> {
  const network = createRuntimeOutboxCoordinator();
  const result = await openProfileOwned(profile, ports, opts, network);
  if (result.ok) { network.select(outboxLeases.get(result.session)!); mediaKicks.get(result.session)?.(); }
  return result;
}

async function openProfileOwned(profile: ProfileRow, ports: RuntimePorts, opts: OpenProfileOptions, network: RuntimeOutboxCoordinator): Promise<OpenResult> {
  const opening = new OpeningScope(opts.signal);
  opening.check();
  const { db, locks, clock, timers, rng, env, draftNonce } = ports;
  let closed = false;
  let signalClosed!: () => void;
  const closedSignal = new Promise<void>((resolve) => (signalClosed = resolve));
  // After close, a task still unwinding (its signer wait aborted, its store closed) fails for a reason nobody can act on: not reported.
  const reportNow = (e: unknown): void => {
    try {
      ports.onError?.(e);
    } catch {
      // The reporter's own failure never breaks a session.
    }
  };
  const report = (e: unknown): void => {
    if (!closed) reportNow(e);
  };

  const identity = { id: profile.id, person: profile.person, device: profile.device };
  let sessionCore: Awaited<ReturnType<typeof loadFathom>>;
  try {
    const observe = ports.observeOpeningRetirement; opening.check();
    if (observe) { observe(opening.retired()); opening.check(); }
    profile = await opening.wait(() => readOrdinaryProfile(db, identity));
    // No key namespace is touched until the actual engine chunk is available.
    sessionCore = await opening.wait(() => loadFathom(() => opening.check()));
  }
  catch (error) {
    opening.cancel();
    if (error instanceof DeviceSetupProfileHeld) return { ok: false, reason: error.reason === 'device-setup-pending' ? error.reason : 'corrupt' };
    throw error;
  }

  let ks: SessionKeyStore;
  try {
    ks = ports.keyStoreFor(profile.id);
  } catch (error) {
    opening.cancel();
    throw error;
  }
  // This lease ends synchronously on abort. Detached old catches must never lock a later cached-keystore session.
  opening.defer(() => ks.lock());
  try {
  let unlocked: 'ok' | 'ok-pin' | OpenFailure;
  let rowNamesLock = true;
  try {
    unlocked = await unlock(ks, profile, opts, timers, opening, ports.db);
    // The row said `none` while the store held a PIN, and the PIN opened it: the row heals (as the re-key's does), so the lock screen is asked for next time.
    if (unlocked === 'ok-pin') rowNamesLock = await opening.wait(() => healLockRow(ports, profile.id, opts.pin!, {
      unlockPin: (pin) => opening.wait(() => ks.unlockPin(pin)),
      ...(ks.keyState ? { keyState: () => opening.wait(() => ks.keyState!()) } : {}),
    }));
  } catch (e) {
    opening.cancel();
    throw e;
  }
  if (unlocked !== 'ok' && unlocked !== 'ok-pin') {
    opening.cancel();
    return { ok: false, reason: unlocked };
  }
  // spec 15 §3: a lock marked mandatory with no child profile on the device and no family flow under way (an earlier build left it so after a cancelled add-a-child) is the
  // person's own choice again. Only the mark clears: the PIN or passphrase is not touched.
  if (profile.role !== 'child' && profile.lockRequired) {
    try {
      await opening.wait(() => releaseGuardianLock(db, profile.id));
    } catch {
      opening.check(); // a failed heal leaves the mark as it was, and the profile opens
    }
  }
  let device: DeviceKey | null;
  try {
    device = await opening.acquire(() => readDeviceKey(ks), (value) => { value?.secretKey.fill(0); });
  } catch {
    opening.check();
    opening.cancel();
    return { ok: false, reason: 'corrupt' };
  }
  if (device === null || device.pubkey !== profile.device) {
    device?.secretKey.fill(0);
    opening.cancel();
    return { ok: false, reason: device === null ? 'no-device-key' : 'corrupt' };
  }
  const key: DeviceKey = device;
  // Spec 01 §4 "Resuming, in detail": until a restored profile's recovery has finished, saves are held. A setting that cannot be read holds them too (the recovery re-reads it).
  let finishingRestore = false;
  /** Whether that is known from the note, not assumed because it could not be read: only then may this device, still unbound, answer a relay's AUTH (05 §6). */
  let restoreNoted = false;
  if (profile.role !== 'child') {
    try {
      finishingRestore = (await opening.wait(() => db.setting(restoreRecoverKey(profile.id)))) !== null;
      restoreNoted = finishingRestore;
    } catch {
      opening.check();
      finishingRestore = true;
    }
  }
  let store: Store;
  try {
    store = await opening.acquire(() => ports.openStore(profile.device), (value) => value.close());
  } catch (e) {
    key.secretKey.fill(0);
    opening.cancel();
    throw e;
  }

  // ---- session state -----------------------------------------------------------------------------------------------
  let fathom: Fathom | null = null;
  const retireMedia = () => { const actual = networkLease?.retireMediaRepair(); if (actual) void actual.catch(() => {}); };
  // Spec 05 §1 (M4 task 8): the family record that names media servers is the confirmed media warning, on every device. A family declines by naming none.
  const recordConsentOn = ports.recordMediaConsent !== false;
  const recordConsent = (record?: FamilyRecord): boolean => {
    if (!recordConsentOn || closed || finishingRestore || fathom === null) return false;
    if (mediaConsentVersion(fathom.snapshot()?.records ?? []) === null) return false;
    return record === undefined || fathom?.snapshot()?.records.at(-1)?.eventId === record.eventId;
  };
  const mediaPolicy = {
    revision() { return 'media-record'; },
    decide(input: Parameters<OutboxMediaPolicy['decide']>[0]): 'upload' | 'unknown' { return recordConsent(input.record) ? 'upload' : 'unknown'; },
  };
  // Spec 05 §1: the relays storage changes left stay in repair for 30 days. The notes are sealed in the profile's KeyStore; they are read (lazily) at open and
  // whenever the accepted record changes, and handed to the Core as repair-only relays.
  let oldRelayNotes: readonly { record: string; relays: string[]; until: number }[] = [], oldRelayKey = '[]', oldRelayRead: Promise<void> = Promise.resolve();
  let cancelOldRelayExpiry: (() => void) | null = null;
  const oldRelayListeners = new Set<() => void>();
  const oldRelays = {
    current() {
      const now = clock.nowSeconds();
      return oldRelayNotes.filter((note) => note.until > now).map((note) => ({ record: note.record, relays: [...note.relays] }));
    },
    subscribe(fn: () => void) { oldRelayListeners.add(fn); return () => { oldRelayListeners.delete(fn); }; },
  };
  function refreshOldRelays(): void {
    oldRelayRead = oldRelayRead.then(async () => {
      if (closed) return;
      const notes = await (await import('./old-relays')).readOldRelays(ks, clock.nowSeconds());
      const key = JSON.stringify(notes);
      if (closed) return;
      armOldRelayExpiry(notes);
      if (key === oldRelayKey) return;
      oldRelayKey = key; oldRelayNotes = notes;
      for (const fn of [...oldRelayListeners]) { try { fn(); } catch (error) { report(error); } }
      // spec 05 §1 (2 -> 1): a note for the version that switched back to mode 1 starts the farewell.
      networkLease?.changed();
    }).catch(report);
  }
  /** When the first change's 30 days end, read the notes again, so the lanes re-scope and the Worker closes the old sockets then (at most a day between checks). */
  function armOldRelayExpiry(notes: readonly { until: number }[]): void {
    cancelOldRelayExpiry?.(); cancelOldRelayExpiry = null;
    const now = clock.nowSeconds(), next = Math.min(...notes.map((note) => note.until).filter((until) => until > now));
    if (!Number.isFinite(next)) return;
    cancelOldRelayExpiry = timers.schedule(Math.min((next - now) * 1000, 86_400_000), () => { cancelOldRelayExpiry = null; if (!closed) refreshOldRelays(); });
  }
  /** Spec 05 §1: the version that turned sync on again for which what was written in between is being queued, or has been. */
  let queuedFor: string | null = null;
  function queueWhenOnAgain(core: Fathom): void {
    const on = core.writable ? syncAgain(core.snapshot()?.records ?? []) : null;
    if (on === null || on === queuedFor) return;
    queuedFor = on;
    void import('./queue-in-between').then((module) => module.queueInBetween(core, ks, on, () => !closed && fathom === core)).then((done) => { if (!done && queuedFor === on) queuedFor = null; }, (error) => { if (queuedFor === on) queuedFor = null; if (!closed) report(error); });
  }
  let networkLease: RuntimeOutboxLease | null = null;
  /** The record version whose farewell (2 -> 1) has been answered by every old relay, this open. */
  let farewellDoneFor: string | null = null;
  /** Devices a `devices` hello offers for listing, waiting for the person's confirmation in Fathom (spec 02 §2; `list-device.ts`). Lives as long as this open. */
  const deviceOffers: DeviceOffers = new Map();
  /** Guardians' vaults an invite reply offers (spec 01 §6, the two-step join, M4 task 11c; `add-guardian.ts`), waiting for the person's confirmation. Lives as long as this open. */
  const guardianOffers: import('./add-guardian').GuardianOffers = new Map();
  // Spec 05 §6 (M4 task 8): a received entry that names a blob this device lacks has it fetched from the family's media servers on the media lane.
  const blobListeners = new Set<(hashes: readonly string[]) => void>();
  const fetchLedger = createMediaFetchLedger(() => clock.nowSeconds()), FETCH_LANE = 'lane';
  let kicking = false, kickAgain = false;
  function kickMediaFetch(): void {
    if (kicking) { kickAgain = true; return; }
    const lease = networkLease, core = fathom;
    if (closed || finishingRestore || readOnly || !lease || !core || !core.writable || !env.visible() || !env.online() || fetchLedger.waiting(FETCH_LANE)) return;
    const snapshot = core.snapshot();
    if (!snapshot || snapshot.ledger.record.storage.mode !== 2 || snapshot.ledger.record.storage.media.length === 0) return;
    kicking = true;
    void (async () => {
      try {
        const wanted = await missingBlobs(snapshot, store, (hash) => fetchLedger.waiting(hash), 1);
        // A Runtime with no endpoint codec or no sync transport has nowhere to fetch from.
        if (closed || fathom !== core || wanted.length === 0 || !ports.outboxEndpoints || !ports.loadOutboxTransport) return;
        const result = await lease.fetchMedia();
        // A pass that could not store (a full disk) or load its transport backs the whole lane off like a blob no server had, so passes do not follow each other at once.
        if (result.kind === 'refused' && result.reason === 'storage-error') fetchLedger.failed(FETCH_LANE); else if (result.kind === 'finished') fetchLedger.done(FETCH_LANE);
        // More are missing than one pass takes: carry on at once.
        if (result.kind === 'finished' && result.fetched > 0 && result.remaining > 0) kickAgain = true;
      } catch (e) { report(e); }
      finally {
        kicking = false;
        if (kickAgain) { kickAgain = false; kickMediaFetch(); }
      }
    })();
  }
  let offNetworkStatus = () => {};
  let readOnly = false;
  let exchange: ExchangeRunner | null = null;
  let detachSnapshot: (() => void) | null = null;
  const syncStatus = createSyncStatus(() => clock.nowSeconds());
  syncStatus.visible(env.visible());
  const snapListeners = new Set<(s: Snapshot | null) => void>();
  const stateListeners = new Set<(s: SessionState) => void>();

  let current: SessionSigner | null = null;
  /** When the person last paired the signer in this session (`pairAgain`), in seconds. */
  let pairedAt: number | null = null;
  /** When the person last pressed to ask the signer in this session (`retry`), in seconds: the identity inbox gives each wrap that waited on the signer before it
   * one more try (05 §6, 01 §2). */
  let pressedAt: number | null = null;
  /** The person's last press to have the messages waiting for them opened, and how many it still has to give (`openMessages`). */
  let waitingFor: InboxPress | null = null;
  let signerState: SignerState = 'none';
  let keysPending = false;
  let signerCleared: SessionState['signerCleared'] = null;
  let flight: Promise<void> | null = null;
  /** How many `pairAgain` calls have not ended: while any has not, nothing reads the slots, so no second connection starts beside them. A count, so that an attempt ending never clears a later one's hold. */
  let pairing = 0;
  /** The one attempt of `pairAgain` that may touch the slots (spec 01 §2). `stop` ends it, `giveUp` is there once it waits on the person, `finished` settles when it has let go of the slots. */
  let pairAttempt: { stop: AbortController; giveUp: (() => Promise<void>) | null; finished: Promise<void> } | null = null;
  /** The latest `pairAgain` call: one still waiting for an earlier attempt to end steps aside for a later call. */
  let pairCall = 0;
  /** The public half of the session key the connection in use was paired with: what `device.session` should say (02 §1). */
  let sessionPubkey: string | null = null;
  /**
   * A device set-up's code on the source lasts only as long as the snapshot it was issued on (device-setup-source-leases.ts, `live`; session.ts revokes on every adoption), so a save that lands during
   * the ceremony ends it and the person is told to press Back. A person's first set-up often starts just after opening, when this device's own `device.session` fact and its first batch fact are being
   * written, and a signer can answer a batch at any moment, so those two saves stand aside for the ceremony (02 §3): the set-up waits for what is already in the write queue, never for the signer, and
   * both are saved by the round that ends the hold. Not covered, so each can still end a ceremony with the general pause: a removal's rotation, the commits of a restore still finishing, and a child's
   * set-up (`childSource`), which takes no hold.
   */
  let sessionFactHolds = 0;
  let rootsSeen: Snapshot | null = null; // what the last look for a replaced root saw
  let rootsAnswered = '', owedSeen: Snapshot | null = null; // the removed devices of this person whose removal new roots answer, and what the last look for that saw
  let owedRemovals = ''; // the unfinished removals already registered as pending work
  let sessionFactSave: Promise<unknown> = Promise.resolve();
  /** A hold has ended since the batch task last looked: a result it left behind may be `held`, which is out of date, so the next round asks again. */
  let batchHoldEnded = false;
  // 15 §3 Sessions: one signer lane per session, shared by the person's own requests and every child pass.
  let signerLink: SessionState['signerLink'] = null;
  let signerTrouble: SignerTrouble | null = null;
  let wantsTap = false;
  const setWantsTap = (on: boolean): void => {
    if (wantsTap === on) return;
    wantsTap = on;
    emit();
  };
  // Answers the signer has given in this session, a yes or a refusal: a detached step's run that saw one has heard from the signer (`runDetached`).
  let answers = 0;
  // Wait ruling C5: the ids of `addPending` work whose entry is not what its task returned. `live`: the work runs, or was turned away because another holds the lane, so its reason is
  // read from the lane whenever the state is published. `ended`: its run ended marked, and what it shows is the result that run ended with. Any other way a task returns takes its id out.
  const shown = new Map<string, 'live' | 'ended'>();
  // Wait ruling §7 C10: signer requests have to be out for `LIVE_SIGNER_AFTER_MS` without a break (the count of requests out, queued ones included, stays above 0) before a label that is read from the lane says the signer, so one the signer answers at once flips nothing.
  // `outLong` is that: set by a timer on the injected `timers`, armed when the count of requests out goes above 0 and cleared when it returns to 0.
  let outLong = false;
  let cancelOutTimer: (() => void) | null = null;
  // The `what` and reason of the waiting entries in the state last published, in order: the lane's tell publishes only when what a label would say has changed.
  let publishedWaiting = '[]';
  const waitingKey = (s: SchedulerState): string => JSON.stringify(s.waiting.map((w) => [w.what, w.reason]));
  // Batch 25 (C7, C8): `markSeen` is the last "freshly answering" mark id the lane saw an answer under; `keptWaiting` says a late answer was kept and a look at the children is still owed once the page is visible.
  let markSeen: number | null = null;
  let keptWaiting = false;
  let keptCount = 0; // late answers the lane has kept: a pass that saw one arrive during it leaves `keptWaiting` standing
  const lane = createSignerLane(() => current, {
    noAnswer: () => { if (signerLink === 'nip55') setWantsTap(true); },
    answered: () => {
      answers++;
      setWantsTap(false);
      // A new mark: one round of kind `change` (never an outside event: it clears no `endedSilent` mark), so the work waiting is asked within it even when the page stays visible behind the screen.
      const mark = current?.answeringMark?.();
      if (typeof mark === 'number' && mark !== markSeen) {
        markSeen = mark;
        scheduler.trigger('change');
      }
    },
    kept: () => {
      keptCount++;
      keptWaiting = true;
      scheduler.trigger('change');
    },
    // A label that is read from the lane moves with it. Publishing the state asks for no round and no request (wait ruling C5 iv, vi).
    requestsChanged: () => {
      try {
        if (lane.requestOut()) {
          if (cancelOutTimer === null && !outLong && !closed) {
            cancelOutTimer = timers.schedule(LIVE_SIGNER_AFTER_MS, () => {
              cancelOutTimer = null;
              try {
                if (closed || !lane.requestOut()) return;
                outLong = true;
                publishIfChanged();
              } catch (e) {
                report(e);
              }
            });
          }
        } else {
          cancelOutTimer?.();
          cancelOutTimer = null;
          outLong = false;
        }
        publishIfChanged();
      } catch (e) {
        report(e);
      }
    },
  });
  // A child never holds a signer connection (spec 15 §3); everyone else gets the stand-in.
  const proxy = profile.role === 'child' ? null : lane.proxy(profile.person);
  let editors = 0;
  let upgradeWaiting = false;
  let promoting = false;
  let reopening: Promise<void> | null = null;
  let keyLost = false;
  /** The writer has committed since this read-only view was opened (15 §3 read-only tabs). */
  let stale = false;
  let cancelRefresh: (() => void) | null = null;
  const childClosers = new Set<() => Promise<unknown>>();
  const watched = new Map<string, ChildWatch>();
  /** Ruling G2: the audience source (`audienceSourceKey`) of the give the child pass last lost for each child (aborted or skipped), until one is made. */
  const lostGives = new Map<string, string | null>();
  /** A give was lost this pass and has not had its one further round yet. */
  let giveRetry = false;
  /** Children owed one further look because their last give was cut by the 15 s budget: that look is cached with the new source (the minute's cadence follows), so the gate needs this to take the one further look. Emptied when the look is taken. */
  const owedLook = new Set<string>();
  /** Children whose current look completed its give: if the look then throws, the look is still cached with the new source, so the child is not opened again on every round. */
  const gaveThisLook = new Set<string>();

  const F = (): Fathom => {
    if (closed || fathom === null) throw new Error('this profile session is closed');
    return fathom;
  };
  /** The session is still the person's to use: open, and its KeyStore not locked (15 §3: a child pass ends if the guardian closes or locks). */
  const live = (): boolean => !closed && !ks.isLocked();
  /** Whether `p` settled within `ms` on the injected clock (true), or the time ran out first (false). A rejection of `p` is passed on. */
  const within = (ms: number, p: Promise<unknown>): Promise<boolean> =>
    new Promise<boolean>((resolve, reject) => {
      const cancel = timers.schedule(ms, () => resolve(false));
      p.then(
        () => {
          cancel();
          resolve(true);
        },
        (e: unknown) => {
          cancel();
          reject(e);
        },
      );
    });
  const scheduler: Scheduler = createScheduler({ clock, timers, env, onError: report });
  // Spec 07 §7, 05 §4: only the writer tab writes drafts (and makes the drafts key).
  const drafts: Drafts = createDrafts({ store, keyStore: ks, rng, ...(draftNonce ? { nonce: () => draftNonce.call(ports) } : {}), clock, timers, writable: () => !readOnly, onError: report });

  /** The scheduler's state with the entries of `shown` ids read as they are now (wait ruling C5 iii): never the batch's or a child's, which are not `addPending` work. */
  const schedulerNow = (): SchedulerState => {
    const raw = scheduler.state();
    if (shown.size === 0) return raw;
    const waiting = raw.waiting.flatMap((w) => {
      const how = shown.get(w.what);
      if (how === undefined) return [w];
      if (how === 'live') return [{ ...w, reason: liveReason() }];
      // Its mark was cleared by an outside event and its task has not yet returned in that round: the run's result is no longer the answer, and the raw entry may be an old
      // placeholder, so it is read from the lane like a running one (a reading of wait ruling C5 iii, which says nothing of this moment).
      if (!endedSilent.has(w.what)) return [{ ...w, reason: liveReason() }];
      const result = endedSilent.get(w.what) ?? null;
      return result === null ? [{ ...w, reason: 'working' as const }] : result.waiting.map((x) => ({ ...x, since: w.since }));
    });
    return { ...raw, waiting };
  };
  const stateNow = (): SessionState => ({ readOnly, signer: signerState, signerCleared, signerLink, signerTrouble, signerNeedsTap: wantsTap && current !== null, editing: editors > 0, keyLost, finishingRestore, keysPending, scheduler: schedulerNow() });
  const emit = (): void => {
    if (closed) return;
    const s = stateNow();
    publishedWaiting = waitingKey(s.scheduler);
    for (const fn of [...stateListeners]) {
      try {
        fn(s);
      } catch (e) {
        report(e);
      }
    }
  };
  scheduler.subscribe(emit);
  /** Publishes the state only when a waiting entry's words would differ from the last state's: the lane's count of requests moves far more often than a label does. */
  function publishIfChanged(): void {
    if (closed) return;
    if (waitingKey(schedulerNow()) !== publishedWaiting) emit();
  }

  // Spec 13 §3, plan Task 12: set the active person's style explicitly on every switch, and again when the setting changes.
  const applyStyle = (snap: Snapshot | null): void => {
    if (!closed) ports.style.set(styleOf(profile, snap));
  };
  const emitSnapshot = (snap: Snapshot | null): void => {
    networkLease?.changed();
    kickMediaFetch();
    for (const fn of [...snapListeners]) {
      try {
        fn(snap);
      } catch (e) {
        report(e);
      }
    }
  };

  let wasGuardian = false;
  // Spec 02 §2: a new device that bound itself is asked about only once the identity inbox has been read since this opening, or after `INBOX_WAIT_MS`. Only where the inbox runs at all.
  let inboxRead = false, cancelInboxWait: (() => void) | null = null;
  const inboxUnread = (): boolean => !inboxRead && !!ports.loadOutboxTransport && ports.liveSync !== false && fathom?.snapshot()?.ledger.record.storage.mode === 2;
  const devicesWaiting = (snap: Snapshot | null, declined: ReadonlySet<string>): boolean => hasDevicesToList(snap, profile.person, declined, deviceOffers, inboxUnread());
  const endInboxWait = (): void => {
    if (inboxRead || closed) return;
    inboxRead = true; cancelInboxWait?.(); cancelInboxWait = null;
    try {
      const listNow = devicesWaiting(fathom?.snapshot() ?? null, devicesDeclined);
      if (listNow && !hadDevicesToList) scheduler.trigger('change');
      hadDevicesToList = listNow;
    } catch (e) { report(e); }
  };
  // Whether the last snapshot had a device for this person to list (`hasDevicesToList`), and the session's declined devices: the edge below wakes the scheduler once, not on every snapshot.
  let hadDevicesToList = false;
  let devicesDeclined: ReadonlySet<string> = new Set();
  /** The hello each device was followed for (spec 02 §2), by device: a no given meanwhile answers it. */
  const followedHellos = new Map<string, string>();
  let labelsRecord: string | null = null;
  let labelsSync = Promise.resolve();
  // A profile made by add-a-device (device-setup-target.ts) is registered before it holds a family, so its row has no family id or trust anchor; the picker's labels and a forgotten-lock re-key
  // (rekey.ts) need both. Once the profile is ordinary (no first-run progress, no setup reservation) and holds a family, the row takes them from the accepted chain (its first version is
  // signed by the trust anchor, 01 §3), as a restore writes them last.
  let adopted = profile.familyId !== undefined || profile.setup != null || profile.deviceSetup !== undefined;
  const queueLabels = (snap: Snapshot | null): void => {
    const record = snap?.records.at(-1), anchor = snap?.records[0]?.author;
    if (record === undefined || anchor === undefined || record.eventId === labelsRecord) return;
    labelsRecord = record.eventId;
    // Include the initial accepted snapshot: subscriptions only announce later changes (also after a read-only refresh swaps the core).
    labelsSync = labelsSync.then(async () => {
      if (closed) return;
      if (!adopted) {
        // A failed write is tried again at the next snapshot (the same record is not skipped), not only after the record changes.
        // Review R11-00: the camera set-up registers the row `adult`; a guardian takes the role a restore gives (spec 02 §3: the person's own further device).
        const taken = adoptedRole(profile.role, record, profile.person), role = taken === null ? {} : { role: taken };
        try { await updateProfile(ports.db, profile.id, { familyId: record.familyId, anchor, ...role }); adopted = true; } catch (e) { labelsRecord = null; throw e; }
      }
      if (!closed) await syncLabels(ports.db, record);
    }).catch(report);
  };
  const statusSources = new WeakMap<Fathom, SyncStatusSource>();
  function attachSyncStatus(f: Fathom): void {
    let source = statusSources.get(f);
    if (!source) {
      source = {
        recordId: () => f.snapshot()?.records.at(-1)?.eventId ?? null,
        readOnly: () => !f.writable,
        read: () => f.outbox().read(),
        mediaHolds: revision => profile.role !== 'child' && f === fathom ? networkLease?.mediaHolds(revision) ?? [] : [],
        lastBatchAt: () => store.meta(META.lastBatchAt),
        subscribe: (listener) => f.outbox().subscribe(listener),
      };
      statusSources.set(f, source);
    }
    syncStatus.attach(source);
  }
  let calendarMarkSeen: string | null = null;
  function attach(f: Fathom): void {
    detachSnapshot?.();
    attachSyncStatus(f);
    const first = f.snapshot()?.records.at(-1);
    queueLabels(f.snapshot());
    wasGuardian = first !== undefined && recordRole(first, profile.person) === 'guardian';
    hadDevicesToList = devicesWaiting(f.snapshot(), devicesDeclined);
    let recordSeen = first?.eventId ?? null;
    refreshOldRelays(); queueWhenOnAgain(f);
    const offSnapshot = f.subscribe((snap) => {
      if (closed) return;
      const recordNow = snap?.records.at(-1)?.eventId ?? null;
      if (recordNow !== recordSeen) { recordSeen = recordNow; refreshOldRelays(); queueWhenOnAgain(f); }
      // Spec 15 §3 child pass: a record that makes this person a guardian (adding a first child) starts the pass now, not at the next open.
      const rec = snap?.records.at(-1);
      queueLabels(snap);
      const guardianNow = rec !== undefined && recordRole(rec, profile.person) === 'guardian';
      if (guardianNow && !wasGuardian) scheduler.trigger('change');
      wasGuardian = guardianNow;
      // Spec 02 §2: another adult's device fact that reaches the managing guardian asks the "List this device?" question within a moment, not at the next 30 s tick. Only the edge, never every snapshot.
      try {
        const listNow = devicesWaiting(snap, devicesDeclined);
        if (listNow && !hadDevicesToList) scheduler.trigger('change');
        hadDevicesToList = listNow;
      } catch (e) { report(e); } // a fault in this check never stops the style or the views below
      // Spec 09 B.4: the private-calendar-publish task runs on `change` when a share, a named calendar or an event or override changes (an edge, never every snapshot).
      if (profile.role !== 'child') {
        try { const mark = calendarShareMark(snap, profile.person); if (mark !== calendarMarkSeen) { const first = calendarMarkSeen === null; calendarMarkSeen = mark; if (!first && mark !== '') scheduler.trigger('change'); } }
        catch (e) { report(e); }
      }
      applyStyle(snap);
      emitSnapshot(snap);
      // 15 §3 read-only tabs: the writer tells the profile's other tabs about each commit.
      if (f.writable) ports.writerChannel.post({ type: 'commit', profile: profile.id });
    });
    // Spec 05 §7 + 07 §7: a draft for an item that has been erased goes with it. `onErased` runs inside the write lock, so this waits on nothing.
    const live = (owner: string, id: string, type: 'entry' | 'cal.event' = 'entry'): boolean => {
      const snap = f.snapshot();
      if (snap === null) return true; // nothing known (closed, or no family yet): not a reason to drop a draft
      const st = snap.model.items.get(itemKey(owner, id, type))?.result.state;
      return st != null && !st.tombstoned;
    };
    const offErased = f.onErased((erased) => {
      void drafts.erased(erased, live).catch(report);
    });
    // Spec 07 §7 "again when the profile opens": `onErased` is not called for the erasure in the opening commit and a crash can lose a callback, so
    // the deletion barrier itself is checked (as the exchange does, `pruneBarrier`): event ids and blob hashes, kept apart.
    if (f.writable) {
      void store
        .deletedRows()
        .then((rows) => {
          if (closed) return;
          return drafts.erased({ events: rows.filter((r) => r.type === 'event').map((r) => r.id), blobs: rows.filter((r) => r.type === 'blob').map((r) => r.id) }, live);
        })
        .catch(report);
    }
    detachSnapshot = () => {
      offSnapshot();
      offErased();
    };
    applyStyle(f.snapshot());
  }

  /** Swaps in a new session (promotion, or a read-only tab's refresh): attach it, tell subscribers its snapshot (core's `subscribe` never calls at once, review L6), close the old. */
  function swapIn(next: Fathom): void {
    const old = fathom;
    retireMedia();
    fathom = next;
    networkLease?.changed();
    attach(next);
    emitSnapshot(next.snapshot());
    void old?.close().catch(report);
  }

  const openSession = async (signal?: AbortSignal): Promise<Fathom> => {
    const opened = await sessionCore.openFathom({ ...(ports.observeOpeningRetirement ? { observeOpeningRetirement: ports.observeOpeningRetirement } : {}), store, keyStore: ks, locks, clock, rng, device: key, person: profile.person, signer: proxy, onError: report, localProfiles: () => db.profiles(), batchSaveHeld: () => sessionFactHolds > 0, restoring: () => restoreNoted && !closed,
      checkProfileOpening: async () => { if (closed) throw openingAborted(); await readOrdinaryProfile(db, identity); if (closed) throw openingAborted(); }, pause: (ms) => delay(timers, ms), outboxMediaPolicy: mediaPolicy, outboxRepairRelays: oldRelays, ...(ports.outboxEndpoints ? { outboxEndpoints: ports.outboxEndpoints } : {}), ...(signal ? { signal } : {}) });
    // Spec 02 §4: what an unfinished removal says stays removed is sent nothing, from before anything is sent.
    try {
      const progress = await readSealedJson(ks, DEVICE_REMOVAL_NAME).catch((e: unknown) => { report(e); return {}; });
      if (progress !== null) opened.holdBack((await (await import('./device-removal')).staying(ks, opened.snapshot(), key.pubkey, profile.person)).map((d) => d.device));
    } catch (e) { report(e); }
    // Nor is a child's device that one replaced by a restore here had set up and that nobody has been asked about (02 §2).
    try { const seen = await db.setting(restoreSeenKey(profile.id)); if (seen !== null) opened.holdUnseen((await import('./child-devices')).readSeenKids(seen)); } catch (e) { report(e); }
    return opened;
  };

  // ---- the signer (spec 01 §2) -------------------------------------------------------------------------------------
  // One reconnect at a time. A failure leaves `current` null and the state `unreachable`: never signed out. Stored credentials are cleared
  // only when they are corrupt or the signer answers with a different key. Closing the session does not wait for a handshake.
  // The guard: `readSignerConnection` is the only way to a connection, and it comes first, so a profile with no session key opens no signer socket and the device key stays off the signer relays (05 §10).
  /** The session key's public half if it reads, for a reminder; a value that does not read names nothing. */
  async function readableSessionPubkey(): Promise<string | null> {
    try {
      const client = await readSessionKey(ks);
      client?.secretKey.fill(0);
      return client?.pubkey ?? null;
    } catch (e) {
      if (nameOf(e) === 'Corrupt') return null;
      throw e;
    }
  }
  /** What a failed NIP-55 connect says. A missing or untrusted signer is `SignerUnavailable` with nothing more; any other failure is a fault here, and never reads as a signer gone. */
  function troubleOf(e: unknown): SignerTrouble | null {
    const { name, trouble } = (e ?? {}) as { name?: unknown; trouble?: unknown };
    if (trouble === 'refused' || trouble === 'other-key' || trouble === 'fault') return trouble;
    return name === 'SignerUnavailable' ? null : 'fault';
  }
  /** What a failed NIP-46 reconnect says: a signer that answered and refused (`SignerRejected`, its own error answer) is not one that did not answer (a timeout, a closed socket), and not a fault inside the library, which `mapSignerError` also files as `SignerRejected` (its own `empty-`/`invalid-` messages, a thrown `TypeError`, a closed handle). Only a real answer is `refused` (spec 01 §2). */
  function refusalOf(e: unknown): SignerTrouble | null {
    if ((e as { name?: unknown } | null)?.name !== 'SignerRejected') return null;
    const cause = (e as { cause?: unknown }).cause;
    if (!(cause instanceof Error) || cause instanceof TypeError || /^(empty|invalid)-|^this signer /.test(cause.message)) return null;
    return 'refused';
  }
  /** Stops using a stored connection (spec 01 §2): the reminder for its row first, so it cannot be lost, then the slot. */
  async function clearConnection(oldClient: string | null, why: NonNullable<SessionState['signerCleared']>): Promise<void> {
    if (oldClient !== null) await ports.rememberDisconnect?.(npubShort(oldClient));
    await ks.delete(SIGNER_KEY_NAME);
    signerLink = null;
    signerTrouble = null;
    signerState = 'none';
    signerCleared = why;
  }
  function ensureSigner(): Promise<void> {
    if (proxy === null || current !== null || closed || pairing > 0) return Promise.resolve();
    flight ??= (async () => {
      try {
        let connection: SignerConnection;
        try {
          connection = await readSignerConnection(ks);
        } catch (e) {
          if (nameOf(e) !== 'Corrupt') throw e;
          await clearConnection(await readableSessionPubkey(), 'corrupt');
          return;
        }
        if (connection.kind === 'none') {
          // Nothing stored on an adult's open profile: a pairing that did not finish, or a clearing in an earlier session. The person is asked, in this session as in that one.
          signerState = 'none';
          signerCleared ??= 'paired-again-needed';
          return;
        }
        if (connection.kind === 'pair-again') {
          // Only a missing value can be a trial profile's, whose row in My Signet is its device key's; a lost key's has no such row and the slots can't tell them apart, so the reminder says "if it is still there". Nothing else names a key: the guard never reads a device key as a client key, it only reminds.
          await clearConnection(connection.why === 'no-session' ? profile.device : connection.oldClient, 'paired-again-needed');
          return;
        }
        let attempt: Promise<SessionSigner>;
        let clientPubkey: string | null;
        if (connection.kind === 'nip55') {
          signerLink = 'nip55';
          // The Android signer on this phone (spec 01 §2): no relay and no session key, so no reminder is named here and no `device.session` fact follows. Fathom never clears this link by itself: whatever a connection learns, the link stays, and only the person's confirmed action changes it (`releaseNip55Link`). A link that names someone else has no business opening, so it doesn't.
          if (connection.person !== profile.person) {
            signerState = 'unreachable';
            signerTrouble = 'other-key';
            return;
          }
          if (ports.connectNip55 === undefined) {
            signerState = 'unreachable';
            return;
          }
          clientPubkey = null;
          attempt = ports.connectNip55({ person: connection.person });
        } else {
          const { bunkerUri } = connection;
          clientPubkey = connection.client.pubkey;
          attempt = usingClientKey(connection.client, (client) => ports.reconnectSigner({ client, bunkerUri, timeoutMs: RECONNECT_MS }));
        }
        const nip55 = connection.kind === 'nip55';
        const won = await Promise.race([attempt.then((s) => ({ s, trouble: null }), (e: unknown) => ({ s: null, trouble: nip55 ? troubleOf(e) : refusalOf(e) })), closedSignal.then(() => ({ s: null, trouble: null }))]);
        const s = won.s;
        if (s === null) {
          if (closed) void attempt.then((late) => late.close?.(), () => undefined); // a handshake that finishes after the close is closed at once
          else {
            signerState = 'unreachable';
            signerTrouble = won.trouble;
          }
          return;
        }
        if (closed) {
          await s.close?.();
          return;
        }
        if (s.pubkey !== profile.person) {
          await s.close?.();
          if (nip55) {
            signerState = 'unreachable';
            signerTrouble = 'other-key';
          } else await clearConnection(clientPubkey, 'different-signer');
          return;
        }
        current = s;
        sessionPubkey = clientPubkey;
        signerState = 'connected';
        signerCleared = null;
        signerTrouble = null;
        // A signer connecting is an outside event (03 §3): every step may ask it. `current` goes back to null only at close, so no step's end can lead here again.
        endedSilent.clear();
      } catch (e) {
        report(e);
        signerState = 'unreachable';
        signerTrouble = signerLink === 'nip55' ? 'fault' : null;
      } finally {
        flight = null;
        emit();
      }
    })();
    return flight;
  }

  // ---- the scheduler's tasks ---------------------------------------------------------------------------------------
  const idle: TaskResult = { waiting: [] };
  // Review R5-04: confirmations open for the person (`askingPerson`). While one is open and the lane is held with no signer request out, the holder is waiting
  // on the person, not on the signer, and what the lane turns away says so.
  let personAsked = 0;
  const onPerson = (): boolean => personAsked > 0 && lane.busy() && !lane.requestOut();
  const laneHeld = (result: TaskResult): TaskResult => onPerson() ? { ...result, waiting: result.waiting.map((x) => x.reason === 'signer-asleep' ? { ...x, reason: 'needs-answer' } : x) } : result;
  const asleep = (what: string): TaskResult => ({ waiting: [{ what, reason: 'signer-asleep' }] });
  /**
   * Wait ruling C5 iii and §7 C10: what work that runs, or was turned away by the lane, waits on now. Requests that have been out, queued ones included, for `LIVE_SIGNER_AFTER_MS` without a break are the signer; with none out,
   * a confirmation the person has open is the person; otherwise (and for a request that is still young) nothing outside.
   */
  const liveReason = (): WaitReason => (lane.requestOut() ? (outLong ? 'signer-asleep' : 'working') : onPerson() ? 'needs-answer' : 'working');
  const liveResult = (what: string): TaskResult => ({ waiting: [{ what, reason: liveReason() }] });
  /** What a body's `cause` reads as in the scheduler's state (wait ruling W2, C1). */
  const WAIT_REASON: Record<WaitCause, WaitReason> = { signer: 'signer-asleep', 'child-busy': 'child-busy', working: 'working' };
  /** No connection stored, or none usable: only the person can mend this (spec 01 §2). Before the first read of the slots nothing is known, so nothing is said. */
  const needsSigner = (what: string): TaskResult => (signerCleared === null ? idle : { waiting: [{ what, reason: 'needs-signer' }] });

  const fromItem = (what: string, item: BatchAnswer | null): TaskResult => {
    // `held`: signed, its save standing aside for a device set-up, and the end of the hold asks for the round that saves it. Nothing waits on the signer or the person.
    if (item === null || item.state === 'signed' || item.state === 'held') return idle;
    // Spec 03 §3: a refusal is shown once and retried only when the person asks; a timeout or silence leaves the request waiting.
    if (item.state === 'rejected') return { waiting: [{ what, reason: 'signer-refused' }], blocked: true };
    return { waiting: [{ what, reason: 'signer-asleep' }] };
  };

  // Spec 15 §3 Sessions "background work never waits on that lane": work that asks the signer runs detached. The task that starts it answers at
  // once with "waiting for the signer"; when the work is over, its result is picked up by the next round, which the end of the work asks for.
  interface Detached {
    running: boolean;
    /** A person pressed while this work's ask was out: it is not marked when it ends, and asks again in the round its end asks for (03 §3, 01 §2 one tap, one screen). */
    pressed: boolean;
    done: TaskResult | null;
    /** The `addPending` registration this work ran for: a result answers that registration only. */
    owner?: object;
  }
  const detached = new Map<string, Detached>();
  const jobs = new Set<Promise<void>>();
  // Aborted by `close()` (spec 15 §3 closing clears memory): every detached job and pending body gets this signal and must stop waiting on it.
  const abortJobs = new AbortController();

  /** Whether a finished result is waiting for this round to take (and is not a refusal that the person has just asked to retry). */
  const pickUp = (d: Detached | undefined, ctx: { trigger: Trigger }): boolean => d?.done != null && !(ctx.trigger === 'manual' && d.done.blocked === true);

  // Spec 03 §3, decided 5 November 2026: a step that has had its ask with no answer is not asked again until something outside the signing work
  // happens. `endedSilent` holds those steps' ids (the mark). Only `outsideEvent` and the signer connecting clear it (`ensureSigner`,
  // `pairAgain`'s attach, `reopen` as the writer); a `change` or `lane` round leaves a marked step alone, so nothing a step does when it ends
  // (freeing the lane, changing local data, registering again) can get it, or another step, asked again. A new id has no mark; the same id
  // registered again keeps its mark. docs/m5-nip55.md "Silent asks are bounded". The map keeps what the marked run ended with (`null` when its body threw), which an
  // `addPending` id shows while it stays marked (wait ruling C5 i); the mark is the key.
  const endedSilent = new Map<string, TaskResult | null>();
  const OUTSIDE: ReadonlySet<Trigger> = new Set<Trigger>(['open', 'visible', 'online', 'focus', 'tick']);
  /** Run at the start of every round (the signer task is its first slot). A press while an ask is out is for that ask: the work is marked pressed and the other marks stay. */
  function outsideEvent(trigger: Trigger): void {
    if (trigger === 'manual') {
      const out = [...detached.values()].filter((d) => d.running);
      if (out.length > 0) {
        for (const d of out) d.pressed = true;
        return;
      }
      endedSilent.clear();
    } else if (OUTSIDE.has(trigger)) endedSilent.clear();
  }
  /**
   * `tracked` is `addPending` work (wait ruling C5): its placeholder is read from the lane when the state is published (`shown`), and a marked run shows the result it ended with.
   * The batch is not tracked: it keeps its own placeholder, `laneHeld` and all. That is structural, not pinned by a test (review 38 finding 6): `tracked` defaults to false, only
   * `addPending` passes true, and `schedulerNow` rewrites only the ids in `shown`. Passing true for the batch, or adding 'batch' to `shown`, would make its row read `working` during its local work.
   */
  function runDetached(id: string, ctx: { trigger: Trigger }, placeholder: TaskResult, body: (signal: AbortSignal) => Promise<TaskResult>, owner?: object, unasked?: () => boolean, tracked = false): TaskResult {
    /** What this task returns is a placeholder to read live (`live`), or a result of its own (`null`). */
    const show = (how: 'live' | null): void => {
      if (!tracked) return;
      if (how === null) shown.delete(id);
      else shown.set(id, how);
    };
    let d = detached.get(id);
    if (d?.done) {
      const result = d.done;
      d.done = null;
      detached.delete(id);
      // The person asked again between the work ending and this round: a refusal does not swallow the retry.
      if (!(ctx.trigger === 'manual' && result.blocked === true)) {
        show(null);
        return result;
      }
      d = undefined;
    }
    if (d?.running) {
      show('live');
      return tracked ? placeholder : laneHeld(placeholder); // a press is noted by `outsideEvent`; nothing else asks again for it
    }
    if (endedSilent.has(id)) {
      // The result of the marked run is the answer, not a fixed signer reason. The batch returns its placeholder, as it always did.
      if (!tracked) return placeholder;
      show(null);
      return endedSilent.get(id) ?? { waiting: [{ what: id, reason: 'working' }] };
    }
    const release = lane.begin();
    if (release === null) {
      show('live');
      return tracked ? placeholder : laneHeld(placeholder); // the lane is taken; `onFree` asks for a round. A tracked label is read from the lane when published, so it needs no `laneHeld`.
    }
    const mine: Detached = { running: true, pressed: false, done: null, ...(owner ? { owner } : {}) };
    detached.set(id, mine);
    const heard = answers;
    const job: Promise<void> = (async () => {
      let differs = false;
      try {
        mine.done = await body(abortJobs.signal);
        // Wait ruling C4: a result is still waiting when it names something waiting and is neither a refusal nor over, whatever the cause. Nothing compares a result with the placeholder.
        differs = mine.done !== null && !(mine.done.waiting.length > 0 && mine.done.blocked !== true && mine.done.done !== true);
      } catch (e) {
        report(e);
      } finally {
        mine.running = false;
        // Marked unless a person pressed during the ask, or the run has a result and either heard from the signer or is over (finished
        // for good, or a refusal, which waits for a press). A result alone is not enough: a body may write local data after no answer.
        const over = mine.done?.done === true || mine.done?.blocked === true;
        // A run that asked the signer nothing (a batch standing aside for a device set-up, 02 §3) is no silent ask: the round the hold's end asks for must find it unmarked.
        if (mine.pressed || unasked?.() === true || (differs && (answers !== heard || over))) endedSilent.delete(id);
        else {
          endedSilent.set(id, mine.done);
          if (tracked) shown.set(id, 'ended');
        }
        // The order is not load-bearing: the round that `release()` starts runs the signer task first and waits on it before it reaches any step.
        release();
        // The lane has just been let go: what a label reads from it is published now, with no round (wait ruling C5 iv). A fault in publishing is reported, and the rest of the job still runs.
        try { emit(); } catch (e) { report(e); }
      }
      if (closed) return;
      if (!differs) {
        mine.done = null;
        if (detached.get(id) === mine) detached.delete(id);
      }
      // A result for the next round to take, or a pressed step to ask again with its screen. Neither clears a mark.
      if (differs || mine.pressed) scheduler.trigger('change');
    })().finally(() => jobs.delete(job));
    jobs.add(job);
    show('live');
    return placeholder;
  }
  lane.onFree(() => scheduler.trigger('lane'));

  const signerTask: SchedulerTask = {
    id: 'signer',
    priority: -10,
    async run(ctx) {
      // A person's press with no ask out (03 §3: a refusal is retried only when the person asks): the refused recovery, close-child and self-binding items are
      // forgotten before any step runs, so those flows build them anew and ask again (review G1-01), and so is this device's own refused batch, which a removal waits for. A timer never does this.
      const pressed = ctx.trigger === 'manual' && ![...detached.values()].some((d) => d.running);
      // The first slot of every round, so an outside event is noted before any step is reached.
      outsideEvent(ctx.trigger);
      if (pressed && proxy !== null && live() && fathom !== null && fathom.writable) await fathom.retryRefusedSigning(proxy, finishingRestore).catch(report);
      // Only the writer tab talks to the signer (spec 05 §4); a read-only tab has nothing to sign.
      if (proxy === null || !live() || current !== null || fathom === null || !fathom.writable) return idle;
      if (!env.online()) return signerState === 'none' ? needsSigner('signer') : { waiting: [{ what: 'signer', reason: 'offline' }] };
      await ensureSigner();
      if (signerState === 'unreachable') return { waiting: [{ what: 'signer', reason: 'cant-reach-signer' }] };
      return current === null ? needsSigner('signer') : idle;
    },
  };

  // Spec 03 §3: when the cadence says a batch is due, ask at the next trigger. The core queue keeps the template and its 5-minute window,
  // so a trigger inside the window asks nothing again (never stack) and a refusal is not retried until `retry()`.
  const batchTask: SchedulerTask = {
    id: 'batch',
    priority: 10,
    async run(ctx) {
      const f = fathom;
      if (!live() || f === null || !f.writable || proxy === null) return idle;
      const running = detached.get('batch');
      if (running?.running) return asleep('batch');
      // A result from before a hold ended may say `held`, which is out of date, and picking it up would end this round without asking. Once per hold that ended: nothing here repeats by itself.
      const stale = batchHoldEnded;
      batchHoldEnded = false;
      if (stale) detached.delete('batch');
      // The result of work that ended since the last round is picked up first (a refusal the person has just asked to retry is not).
      if (stale || !pickUp(running, ctx)) {
        if (!(await f.batchDue())) return idle;
        if (!env.online()) return { waiting: [{ what: 'batch', reason: 'offline' }] };
        await ensureSigner();
        if (current === null) return signerState === 'unreachable' ? { waiting: [{ what: 'batch', reason: 'cant-reach-signer' }] } : needsSigner('batch');
        if (!live()) return idle;
      }
      let stoodAside = false;
      return runDetached('batch', ctx, asleep('batch'), async () => {
        const item = ctx.trigger === 'manual' ? await f.retryBatch() : await f.requestBatch();
        stoodAside = item?.state === 'held';
        return fromItem('batch', item);
      }, undefined, () => stoodAside);
    },
  };

  /** Spec 15 §3: a child pass looks again after at most this long when only exchange rows have arrived (decided here). */
  const looksAfterRows = (seen: ChildWatch, now: number): boolean => now - seen.openedAt >= CHILD_DRAIN_EVERY_SEC;

  /**
   * One child's brief session (spec 15 §3 "opens that child's session briefly with the guardian's signer, asks for the batch, saves it and
   * closes the session"; spec 05 §4 quiet profiles). Holds in memory, until the `finally`: the child's profile key (zeroed at once), the
   * child's unlocked KeyStore, its device key, and the child's whole snapshot and key ring. The 15 s budget runs from before the keys are
   * opened and cancels acquisitions and the signer wait; known keys and nested core opening resources are wiped synchronously on cancellation.
   * A late acquisition is disposed without reviving the pass. The signer lane keeps a request the budget gave up on as out, so nothing is stacked on it (03 §3).
   */
  async function childSession(child: ProfileRow, trigger: Trigger, previousRecheckAt?: number): Promise<ChildOutcome | null> {
    const scope = new OpeningScope(abortJobs.signal);
    try { ports.observeOpeningRetirement?.(scope.retired()); } catch (error) { scope.cancel(); throw error; }
    let budgetHit = false;
    let attemptedSource: Snapshot | null = null;
    let gaveHere = false;
    /** Ruling G2: record a lost give under the audience source it was decided from. True when this loss earns its one further round; the same give lost again earns none, so rounds cannot loop. */
    const recordLoss = (key: string | null): boolean => {
      const again = lostGives.has(child.id) && lostGives.get(child.id) === key;
      lostGives.set(child.id, key);
      if (!again) giveRetry = true;
      return !again;
    };
    let batchWaitingSince: number | null = null;
    // Batch 25 (C3): the ask began while the signer was freshly answering, so a budget cut must not push the child's next look later than it was.
    let askedUnderMark = false;
    const cproxy = lane.proxy(profile.person);
    scope.defer(() => cproxy.abort());
    const cancelBudget = timers.schedule(CHILD_BUDGET_MS, () => {
      budgetHit = true;
      scope.cancel();
    });
    const closing: Promise<unknown>[] = [];
    let leaseClosing: Promise<void> | null = null;
    const releaseLease = (value: { release(): void } | null): void | Promise<void> => {
      if (value === null) return;
      // Run after synchronous scope cleanup has started all core/store closes.
      leaseClosing = Promise.resolve().then(async () => {
        await Promise.allSettled(closing);
        value.release();
      });
      return leaseClosing;
    };
    const closeStore = (value: Store): Promise<void> => {
      const done = value.close();
      closing.push(done);
      return done;
    };
    const closeCore = (value: Fathom): Promise<void> => {
      const wasWritable = value.writable;
      const done = value.close().finally(() => {
        // Other tabs can promote once this child's writer lease has gone.
        if (wasWritable) ports.writerChannel.post({ type: 'writer-closed', profile: child.id });
      });
      closing.push(done);
      return done;
    };
    const closeAll = (): Promise<unknown> => {
      // Cancel known keys/handles now, even while an acquisition never settles.
      scope.cancel();
      return Promise.allSettled([...closing, ...(leaseClosing ? [leaseClosing] : [])]);
    };
    childClosers.add(closeAll);
    const check = (): void => {
      if (!live() || !env.visible()) scope.cancel();
      scope.check();
    };
    // An exchange helper may outlive our wait on an uncooperative read. Guard
    // each later database dispatch as well; a dispatched transaction is not undone.
    const childDb = new Proxy(db, {
      get(target, name) {
        const value: unknown = Reflect.get(target, name);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          check();
          return (value as (...args: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    // Helpers retain some get() arrays across later awaits. Adopt those bytes
    // into this pass before returning them, and guard every later write dispatch.
    const checkedKeys = (source: KeyStore): KeyStore => ({
      get(name) {
        check();
        return scope.acquire(() => source.get(name), (value) => { value?.fill(0); });
      },
      put(name, value) { check(); return source.put(name, value); },
      delete(name) { check(); return source.delete(name); },
    });
    const guardianKeys = checkedKeys(ks);
    const budgetOnly = (): ChildOutcome => ({
      waiting: batchWaitingSince === null ? [] : [{ what: 'child-batch', reason: 'signer-asleep', profile: child.id }],
      recheckAt: batchWaitingSince === null ? clock.nowSeconds() + CHILD_DRAIN_EVERY_SEC
        : askedUnderMark && previousRecheckAt !== undefined ? Math.max(Math.min(previousRecheckAt, batchWaitingSince + QUEUE_WINDOW_SEC), clock.nowSeconds() + 1)
        : Math.max(batchWaitingSince + QUEUE_WINDOW_SEC, clock.nowSeconds() + 1),
      laneWait: false,
    });
    const keyLost = (): ChildOutcome => ({ waiting: [{ what: 'child-batch', reason: 'key-lost', profile: child.id }], recheckAt: Infinity, laneWait: false });
    /** The child's session opened and the pass can go no further (it is not the writer, or its head is not one this guardian attests): looked at again after
     * the minute, like rows alone (15 §3), not on every round, since each open rebuilds the child's whole model. */
    const stopped = (): ChildOutcome => ({ waiting: [], recheckAt: clock.nowSeconds() + CHILD_DRAIN_EVERY_SEC, laneWait: false });
    try {
      check();
      await scope.wait(() => readOrdinaryProfile(db, child));
      check();
      // Plain progress can defer quiet work, never authorize it. Read it before
      // the lease so even a delayed metadata read cannot block provisioning.
      const making = await scope.wait(() => readFamilyMaking(childDb, profile.id));
      check();
      if (making === null || making.some((flow) => flow.profile === child.id)) return null;
      // Explicit child operations share this lease through their final key lock;
      // a core writer-probe handoff alone cannot protect a cached KeyStore.
      const lease = await scope.acquire(() => locks.tryHold(childSessionLockName(child.id)), releaseLease);
      if (lease === null) return null;
      check();
      // Keep the probe lease through key acquisition, then let core take its own
      // writer lease. A late probe is released without opening any keys.
      let probeReleased = false;
      const releaseProbe = (value: { release(): void } | null): void => {
        if (probeReleased) return;
        probeReleased = true;
        value?.release();
      };
      const probe = await scope.acquire(() => locks.tryHold(writerLockName(child.device)), releaseProbe);
      if (probe === null) return null;
      check();
      const profileKey = await scope.acquire(() => ks.get(childProfileKeyName(child.id)), (value) => { value?.fill(0); });
      check();
      if (profileKey === null) return { waiting: [{ what: 'child-batch', reason: 'no-escrow', profile: child.id }], recheckAt: Infinity, laneWait: false };
      // The browser returns this same cached object from openChildKeyStore. Its
      // lock epoch invalidates a pending unlock. Lock it once on cancellation;
      // never relock it from an old late completion after a new session owns it.
      const provisionalKs = ports.keyStoreFor(child.id);
      scope.defer(() => provisionalKs.lock());
      let childKs: SessionKeyStore;
      try {
        childKs = await scope.acquire(() => ports.openChildKeyStore({ child, profileKey }), (value) => {
          if (value !== provisionalKs) value.lock();
        });
      } catch (e) {
        check();
        if (!keyWillNotOpen(e)) throw e;
        return keyLost();
      }
      profileKey.fill(0);
      check();
      const childKeys = checkedKeys(childKs);
      const dk = await scope.acquire(() => readChildDeviceKey(childKeys), (value) => { value?.secretKey.fill(0); });
      check();
      if (dk === null || dk.pubkey !== child.device) return keyLost();
      const childStore = await scope.acquire(() => ports.openStore(child.device), closeStore);
      check();
      releaseProbe(probe);
      let f: Fathom;
      try {
        f = await scope.acquire(() => sessionCore.openFathom({ ...(ports.observeOpeningRetirement ? { observeOpeningRetirement: ports.observeOpeningRetirement } : {}), checkProfileOpening: async () => { await readOrdinaryProfile(db, child); }, store: childStore, keyStore: childKs, locks, clock, rng, device: dk, person: child.person, signer: cproxy, onError: report, pause: (ms) => delay(timers, ms), signal: scope.signal }), closeCore);
      } catch (e) {
        check();
        if (nameOf(e) !== 'MetaSealError') throw e;
        return keyLost();
      }
      check();
      if (!f.writable) return stopped();

      // Local owner/root-held audience grants reach a quiet child before rows are
      // judged. The child's own refreshed ring is the only audience capability.
      const source = F().snapshot();
      const sourceRecord = source?.records.at(-1);
      if (sourceRecord?.guardians.some((member) => member.pubkey === profile.person)) await scope.wait(() => handRecord({ snap: source, store, keyStore: ks }, f, child));
      check();
      const targetRecord = f.snapshot()?.records.at(-1);
      if (!source || !sourceRecord || !targetRecord || targetRecord.familyId !== sourceRecord.familyId
        || !sourceRecord.guardians.some((member) => member.pubkey === profile.person)
        || !sourceRecord.children.some((member) => member.pubkey === child.person)) return stopped();
      if (!source.records.some((record) => record.eventId === targetRecord.eventId)) {
        // Preserve the existing actionable setup diagnosis without granting keys
        // or draining a profile whose accepted head this guardian cannot attest.
        if (!linkedGuardians(targetRecord, child.person).has(profile.person)) return {
          waiting: [{ what: 'child-batch', reason: 'no-guardian-link', profile: child.id }], recheckAt: Infinity, laneWait: false,
        };
        return stopped();
      }
      {
        // Ruling F8 (04 §6): nothing to a profile whose device a removal names (withheld: the pass gives nothing and carries on, as below), and what the profile
        // holds is recorded as this device's delivery evidence before anything is written. A skipped give (the records not committed: moved, closed or failed;
        // or a re-check before a put stopped it) returns as the source-changed path does, so the look is not cached and the next round tries again. Ruling G2:
        // that next round is asked for here, once (`giveLost`), because nothing else would bring it before the next tick or the next open.
        const giveLost = (): null => {
          // The same give lost again (the audience source is as it was) waits for the ordinary triggers: no loop.
          recordLoss(audienceSourceKey(source, profile.person));
          return null;
        };
        let gave: HostedGive;
        attemptedSource = source;
        try {
          gave = await scope.wait(() => giveHostedEpochKeys(guardianKeys, childKeys, source, sourceRecord, child.person, { device: child.device, by: profile.device, guardian: F() }, {
            audienceOwner: profile.person, requireChildRoot: false, signal: scope.signal,
            sourceCurrent: () => !scope.signal.aborted && live() && env.visible() && audienceSourceUnchanged(source, F().snapshot(), profile.person),
          }));
        } catch (e) {
          if (nameOf(e) === 'AbortError' && !scope.signal.aborted) return giveLost();
          throw e;
        }
        if (gave.kind === 'skipped') return giveLost();
        lostGives.delete(child.id);
        gaveHere = true;
        gaveThisLook.add(child.id);
        check();
        await scope.wait(() => f.refreshKeys());
        check();
      }

      // Spec 05 §4 on open: erased ids are cleared out of the exchange, then the quiet profile's rows are taken so the child does not hold the exchange back.
      await scope.wait(() => pruneBarrier(childDb, childStore));
      check();
      await scope.wait(() => takeFor(childDb, child, f, scope.signal));
      check();
      let waiting: TaskResult['waiting'] = [];
      let item: BatchAnswer | null = null;
      let noLink = false;
      let laneWait = false;
      if (await scope.wait(() => f.batchDue())) {
        const rec = f.snapshot()?.records.at(-1);
        check();
        if (rec !== undefined && !linkedGuardians(rec, child.person).has(profile.person)) {
          // Spec 15 §3 child pass: no 4465 link to this guardian means no batch of the child's can be signed here; a setup gap, not a signer fault.
          noLink = true;
          waiting = [{ what: 'child-batch', reason: 'no-guardian-link', profile: child.id }];
        } else if (!env.online()) waiting = [{ what: 'child-batch', reason: 'offline', profile: child.id }];
        else if (current === null) waiting = [{ what: 'child-batch', reason: signerCleared !== null ? 'needs-signer' : 'cant-reach-signer', profile: child.id }];
        else {
          // 15 §3 Sessions: ask only while the lane is free; otherwise the batch is recorded as waiting and the lane's `onFree` brings the child back.
          const release = lane.begin();
          if (release === null) {
            laneWait = true;
            waiting = [{ what: 'child-batch', reason: onPerson() ? 'needs-answer' : 'signer-asleep', profile: child.id }];
          } else {
            try {
              // Spec 03 §3 / 02 §2: a refused batch is dropped and built again only when the person asked.
              batchWaitingSince = clock.nowSeconds();
              askedUnderMark = typeof current?.answeringMark?.() === 'number';
              item = await scope.wait(() => trigger === 'manual' ? f.retryBatch() : f.requestBatch());
              batchWaitingSince = null;
            } finally {
              release();
            }
            waiting = fromItem('child-batch', item).waiting.map((w) => ({ ...w, profile: child.id }));
          }
        }
      }
      check();
      // The batch fact is a new fact of the child's: hand it to the exchange now, or the family would not see it before the child next opens.
      // Then take once more, so the child's cursor passes its own new rows and the exchange is not held back by them (spec 05 §4).
      await scope.wait(() => publishOwn(childDb, child, f, childStore));
      check();
      await scope.wait(() => takeFor(childDb, child, f, scope.signal));
      check();
      // Spec 15 §3 child pass: prune again after the last take, by barrier (the pass's own erasures land here) and by cursors.
      await scope.wait(() => pruneBarrier(childDb, childStore));
      await scope.wait(() => prune(childDb));
      check();
      const raw = await scope.wait(() => childStore.meta(META.lastBatchAt));
      check();
      const last = raw !== null && /^\d{1,16}$/.test(raw) ? Number(raw) : null;
      const now = clock.nowSeconds();
      let recheckAt = last !== null ? last + BATCH_EVERY_SEC : Infinity;
      if (item?.state === 'rejected' || noLink) recheckAt = Infinity; // a refusal waits for the person; a missing link for a new family record
      else if (laneWait) recheckAt = now + CHILD_DRAIN_EVERY_SEC;
      // A request already out is sent again only when its window is over (03 §3), so that is when to look again: not a window from every look.
      else if (waiting.length > 0) recheckAt = item?.state === 'requested' && item.requestedAt !== null ? Math.max(item.requestedAt + QUEUE_WINDOW_SEC, now + 1) : now + QUEUE_WINDOW_SEC;
      return { waiting, recheckAt, laneWait };
    } catch (e) {
      if (scope.signal.aborted) {
        if (!(budgetHit && live() && env.visible())) return null;
        // A give the 15 s budget cut is a lost give (ruling G2): its look is cached for the minute by `budgetOnly`, so the new source must not look completed. It gets one
        // further look, on the one further round, and a second cut of the same give falls back to the minute. A cut before any give began (the child's session still
        // opening) is not a lost give: it waits for the minute, as it always did.
        if (attemptedSource !== null && !gaveHere && recordLoss(audienceSourceKey(attemptedSource, profile.person))) owedLook.add(child.id);
        return budgetOnly();
      }
      throw e;
    } finally {
      cancelBudget();
      await closeAll();
      childClosers.delete(closeAll);
    }
  }

  // Spec 15 §3: whenever a guardian's full profile is unlocked and in front, every child profile on the device gets its rows taken and, with a
  // batch due or waiting, a batch asked for. Only the writer tab does it.
  let locksMigrated = false;
  const childTask: SchedulerTask = {
    id: 'child-batches',
    priority: 20,
    async run(ctx) {
      const f = fathom;
      if (!live() || f === null || !f.writable || proxy === null || !env.visible() || f.snapshot() === null) return idle;
      // A device set-up's code is out (`holdSessionFact`): a child's batch saved now would come back into this profile through the local exchange and end the ceremony, so the whole pass waits, `migrateChildLocks` with it. Releasing the hold asks for a round, which runs it. Rows another profile's tab puts on the exchange are not held (02 §3).
      if (sessionFactHolds > 0) return idle;
      // The record decides who is a guardian (spec 01 §3), not the registry row: an adult who has just added a child is one now, before the profile is reopened.
      const rec = f.snapshot()?.records.at(-1);
      if (rec === undefined || recordRole(rec, profile.person) !== 'guardian') return idle;
      if (!locksMigrated) {
        locksMigrated = true;
        try {
          await migrateChildLocks(f, ks);
        } catch (e) {
          locksMigrated = false;
          report(e);
        }
      }
      const out: TaskResult['waiting'][number][] = [];
      giveRetry = false;
      let wholePass = true;
      const keptBefore = keptCount;
      for (const child of (await db.profiles()).filter((p) => p.role === 'child' && p.id !== profile.id)) {
        if (!live() || !env.visible()) { wholePass = false; break; }
        // The mark stays for good: a version that lists the device can itself be replaced (01 §5). Whether the family has the profile for now is noted beside it, for the screens that can't ask.
        // The vault a listed profile is for is kept with it, and one the record shows to be from before the child was added again elsewhere is marked, for later and for those screens.
        if (child.familyId === undefined || child.familyId === rec.familyId) {
          const { vault, vaultVersion } = vaultFor(rec, child.person);
          if (vault !== undefined && (child.vaultVersion === undefined || (child.vault !== vault && rec.version >= child.vaultVersion)) && (rec.devices[child.person] ?? []).includes(child.device)) await updateProfile(db, child.id, { vault, vaultVersion });
          else if (!child.unlisted && unlistedChildProfile(f.snapshot()!, child)) await updateProfile(db, child.id, { unlisted: true });
        }
        if (child.unlisted && (child.familyId === undefined || child.familyId === rec.familyId)) {
          const inFamily = !unlistedChildProfile(f.snapshot()!, child);
          if (inFamily !== (child.inFamily === true)) await updateProfile(db, child.id, { inFamily });
        }
        // Registry family metadata can skip a clearly unrelated retained profile;
        // the opened child's accepted record below remains authoritative.
        if ((child.familyId !== undefined && child.familyId !== rec.familyId)
          || !rec.children.some((member) => member.pubkey === child.person)) continue;
        // What a given-up add left gets no keys of the child's vault, also when the child has been added again since (01 §5).
        if (unlistedChildProfile(f.snapshot()!, child)) continue;
        const seen = watched.get(child.id);
        const now = clock.nowSeconds();
        // Opening a child's session rebuilds its whole model, so look only when something can have changed: the cadence (24 hours, or the sign
        // queue's window), the lane coming free, the person asking, or unread rows / new facts of the child's, at most once a minute (15 §3).
        const moved = seen !== undefined && ((await db.head()) > child.cursor || child.published !== seen.published);
        // Batch 25 (C6, C8): while the signer is freshly answering, a child whose batch waits on the signer is opened once for each mark (the silent ask under it goes at most once for each template, C1); and while a kept late answer awaits a visible round, every such child is.
        const freshId = current?.answeringMark?.(), markNow = typeof freshId === 'number' ? freshId : null;
        const waitsOnSigner = seen !== undefined && seen.waiting.some((x) => x.what === 'child-batch' && (x.reason === 'signer-asleep' || x.reason === 'needs-answer'));
        const fresh = seen !== undefined && waitsOnSigner && ((markNow !== null && seen.mark !== markNow) || (keptWaiting && lane.hasKept()));
        // Ruling G1: a new audience (or any change of the guardian's audience source) is owed to the child at the next round, not after a minute or at the next open.
        const sourceNow = audienceSourceKey(f.snapshot(), profile.person);
        const look = ctx.trigger === 'manual' || !seen || seen.source !== sourceNow || owedLook.has(child.id) || now >= seen.recheckAt || (seen.laneWait && !lane.busy()) || (moved && looksAfterRows(seen, now)) || fresh;
        if (!look) {
          // Turned away by the lane and the lane is taken again (another step got it first when it freed): asks to be told when it frees (`begin` refused notes
          // that), so the child is looked at then, not at the next tick.
          if (seen.laneWait && lane.busy()) lane.begin();
          // What the lane turned it away for is said as it stands now (R5-04): a confirmation opened or answered since is not left to the next look.
          out.push(...(seen.laneWait ? seen.waiting.map((x) => x.reason === 'signer-asleep' || x.reason === 'needs-answer' ? { ...x, reason: onPerson() ? 'needs-answer' as const : 'signer-asleep' as const } : x) : seen.waiting));
          continue;
        }
        owedLook.delete(child.id);
        gaveThisLook.delete(child.id);
        try {
          const r = await childSession(child, ctx.trigger, seen?.recheckAt);
          if (r === null) continue;
          // Keeping an escrow key need not add exchange rows: keep checking a
          // no-escrow profile on ordinary rounds instead of caching it forever.
          if (r.waiting.some((wait) => wait.reason === 'no-escrow')) {
            out.push(...r.waiting);
            continue;
          }
          const after = await db.profile(child.id);
          if (!live()) { wholePass = false; break; }
          watched.set(child.id, { published: after?.published ?? child.published, recheckAt: r.recheckAt, waiting: r.waiting, openedAt: now, laneWait: r.laneWait, mark: markNow, source: sourceNow });
          out.push(...r.waiting);
        } catch (e) {
          report(e);
          // A look that threw after its give is cached with the new source (the rows rule and the minute bring the next look), or a persistent throw would open the child, and report, on every round.
          if (seen !== undefined && gaveThisLook.has(child.id) && live()) watched.set(child.id, { ...seen, source: sourceNow, openedAt: now });
        }
      }
      // A kept answer is owed one whole visible pass, not a look on every round: one that no look could take is left to its window end. One that landed during this pass, after its child's turn, is owed the next pass.
      if (wholePass && env.visible() && keptCount === keptBefore) keptWaiting = false;
      // Ruling G2: a give lost in this pass gets exactly one further round while the profile is still open and in front (`giveLost` allows one for each give).
      if (giveRetry) {
        giveRetry = false;
        if (live() && env.visible()) scheduler.trigger('change');
      }
      return { waiting: out };
    },
  };

  // ---- retries of pending work (spec 02 §2: selfBind, recover; plan Task 8: first run) -------------------------------------------
  function addPending(id: string, run: (signal: AbortSignal) => Promise<PendingOutcome>, o: { needsSigner?: boolean | (() => boolean); recurring?: { when(): boolean }; unasked?: () => boolean; /** Ask for one more round when a taken empty result comes in a round whose due-check is true (a late arrival; see below). Only the list-device step, which also zeroes `wakes` when a run asks the person. */ rewake?: { wakes: number } } = {}): () => void {
    const outcome = (out: PendingOutcome): TaskResult => {
      // A recurring task stays registered when its work is done: the next device to list will need it again.
      if (out.status === 'done') return o.recurring ? { waiting: [] } : { waiting: [], done: true };
      // The body says what it waits for; the reason is that cause, with no lane adjustment (`laneHeld` stays on the placeholders of running work, wait ruling C5 v).
      if (out.status === 'waiting') return { waiting: [{ what: id, reason: WAIT_REASON[out.cause] }] };
      return { waiting: [{ what: id, reason: 'signer-refused', ...(out.detail !== undefined ? { detail: out.detail } : {}) }], blocked: true };
    };
    // Registering a flow's id again replaces its slot, and a new piece of work can be waiting (a second storage change, offered once the first is accepted while
    // its run is still seeding). The last run's result ends that run's registration only: the new one waits for the run to end, then runs its own.
    const registration = {};
    return scheduler.register({
      id,
      priority: 0,
      async run(ctx) {
        // Every way out of this task but the run's own placeholders is a result of its own: the id is no longer read from the lane (`shown`, wait ruling C5 ii).
        if (!live() || fathom === null || !fathom.writable) { shown.delete(id); return idle; }
        if (o.recurring && !o.recurring.when()) {
          if (o.rewake) o.rewake.wakes = 0;
          // A recurring run that ended with nothing to show (its `done` is an empty wait) leaves no result to take: left in `detached` it would be taken, not run, by the round a
          // later device brings, and that device would wait for the next one (the tick).
          const stale = detached.get(id);
          if (stale && !stale.running && stale.owner === registration && stale.done !== null && stale.done.waiting.length === 0 && stale.done.blocked !== true) detached.delete(id);
          shown.delete(id);
          return idle;
        }
        if (o.needsSigner === false) {
          const out = await run(abortJobs.signal);
          shown.delete(id);
          return outcome(out);
        }
        let d = detached.get(id);
        if (d && d.owner !== registration) {
          if (d.running) {
            // Another registration's run of this id is still going: the work behind it may be on the signer, on the person, or neither.
            shown.set(id, 'live');
            return liveResult(id);
          }
          detached.delete(id);
          d = undefined;
        }
        if (!d?.running && !pickUp(d, ctx) && !(typeof o.needsSigner === 'function' && !o.needsSigner())) {
          if (!env.online()) { shown.delete(id); return { waiting: [{ what: id, reason: 'offline' }] }; }
          await ensureSigner();
          if (current === null) { shown.delete(id); return { waiting: [{ what: id, reason: signerCleared !== null ? 'needs-signer' : 'cant-reach-signer' }] }; }
        }
        // A round that only takes a finished result runs no body. A recurring step that asks for `rewake` whose run ended with nothing left, while another device arrived after its last look at the record (no edge:
        // the kept answer still said "something to list"), would leave that device to the next tick: one more `change` round runs it. Only an empty finished result counts, so a run
        // that ended waiting (or refused) is never asked again by this.
        const taking = o.rewake !== undefined && o.recurring !== undefined && d?.done != null && d.done.waiting.length === 0 && d.done.blocked !== true;
        const result = runDetached(id, ctx, liveResult(id), async (signal) => outcome(await run(signal)), registration, o.unasked, true);
        // The due-check was true when this round began (above), so a taken empty result means a device is still to list. At most three in a row (a run that ends empty with the check still true
        // would otherwise go round for ever): the count is zeroed when the list is seen empty (above) or a run asks the person, so only runs that ask nothing count; the tick is the backstop after the cap.
        if (taking && o.rewake!.wakes++ < 3) scheduler.trigger('change');
        return result;
      },
    });
  }

  // ---- two tabs (spec 05 §4) ---------------------------------------------------------------------------------------
  let cancelRetry: (() => void) | null = null;
  const offChannel = ports.writerChannel.subscribe((m) => {
    if (m.profile !== profile.id) return;
    if (m.type === 'writer-closed') void tryPromote();
    else onCommit();
  });

  function armRetry(): void {
    cancelRetry?.();
    cancelRetry = null;
    if (closed || !readOnly || !env.visible()) return;
    cancelRetry = timers.schedule(WRITER_RETRY_MS, () => {
      cancelRetry = null;
      void tryPromote().finally(armRetry);
    });
  }

  // Spec 15 §3 read-only tabs: the writer said it committed. A visible read-only tab with no editor open reopens its view, at most every 2 s
  // (trailing edge); a hidden one marks itself stale and reopens when shown; an open editor defers it like a promotion.
  function onCommit(): void {
    if (closed || !readOnly) return;
    stale = true;
    scheduleRefresh();
  }

  function scheduleRefresh(): void {
    if (closed || !readOnly || !stale || cancelRefresh !== null || !env.visible() || editors > 0) return;
    cancelRefresh = timers.schedule(REFRESH_MS, () => {
      cancelRefresh = null;
      void tryPromote();
    });
  }

  // Opens a new session and swaps it in: as the writer when the lock is free (promotion, spec 05 §4), otherwise as a fresh read-only view.
  // An editor open at any point defers the swap.
  async function reopen(): Promise<void> {
    stale = false;
    const previous = fathom;
    syncStatus.detach();
    let next: Fathom;
    try { next = await openSession(); }
    catch (error) {
      if (!closed && previous !== null && fathom === previous) attachSyncStatus(previous);
      throw error;
    }
    if (closed || editors > 0) {
      upgradeWaiting = editors > 0;
      stale ||= editors > 0;
      await next.close();
      if (!closed && previous !== null && fathom === previous) attachSyncStatus(previous);
      return;
    }
    upgradeWaiting = false;
    swapIn(next);
    if (next.writable) {
      readOnly = false;
      exchange = startExchange(db, profile, next, store, report);
      cancelRetry?.();
      cancelRetry = null;
      void ensureSigner();
      emit();
      endedSilent.clear(); // read-only to writable is an outside event (03 §3)
      scheduler.trigger('change');
    } else emit();
  }

  // Spec 05 §4: the read-only tab reopens as the writer when it can, never mid-entry. `writable` is fixed when a session opens, so
  // promotion asks the lock first (cheap); with the lock still held elsewhere, only a stale view (the writer committed) is reopened.
  async function tryPromote(): Promise<void> {
    if (closed || !readOnly || promoting) return;
    if (editors > 0) {
      upgradeWaiting = true;
      return;
    }
    upgradeWaiting = false; // This eligible attempt consumes the pending request; an editor can rearm it.
    promoting = true;
    const run = (async () => {
      try {
        // spec 15 §4 "While a re-key is under way the old profile can't be opened" (M2 final review L5): a tab of the old profile that was asleep while the re-key began must not
        // become its writer between two runs of the re-key (which holds the writer lock only while a run goes) and write the old database the re-key is copying.
        if (await rekeyUnderWay(db, profile)) return;
        const probe = await locks.tryHold(writerLockName(profile.device));
        if (probe === null && !stale) return;
        probe?.release();
        if (closed || editors > 0) {
          upgradeWaiting = editors > 0;
          return;
        }
        await reopen();
      } catch (e) {
        // Spec 15 §4: sealed data that will not open is the re-key's, not an error to report.
        if (nameOf(e) === 'MetaSealError') {
          keyLost = true;
          emit();
        } else report(e);
      } finally {
        promoting = false;
        // Closing an editor can request promotion while a discarded core is still closing.
        // Consume that request once after cleanup; a busy lock or failure cannot spin on it.
        if (!closed && readOnly && editors === 0 && upgradeWaiting) {
          upgradeWaiting = false;
          void tryPromote();
        } else if (stale) scheduleRefresh(); // a commit announced while the view was being reopened
      }
    })();
    reopening = run;
    await run;
  }

  const closeChildren = (): Promise<unknown> => Promise.all([...childClosers].map((c) => c()));

  const offEnv = env.subscribe((e) => {
    if (e === 'visible' || e === 'hidden') syncStatus.visible(e === 'visible');
    if (e === 'visible') {
      void tryPromote();
      armRetry();
      scheduleRefresh();
    } else if (e === 'hidden') {
      // Spec 07 §7: an entry in progress is saved when the app is backgrounded.
      void drafts.flush().catch(report);
      cancelRetry?.();
      cancelRetry = null;
      cancelRefresh?.();
      cancelRefresh = null;
      // Spec 15 §3 child pass: a hidden page ends a child session at once.
      void closeChildren();
    }
  });

  // ---- start -------------------------------------------------------------------------------------------------------
  opening.defer(() => {
    closed = true;
    cancelOldRelayExpiry?.(); cancelOldRelayExpiry = null;
    cancelInboxWait?.(); cancelInboxWait = null;
    cancelOutTimer?.(); cancelOutTimer = null;
    retireMedia();
    offNetworkStatus();
    void networkLease?.close().catch(reportNow);
    syncStatus.close();
    signalClosed();
    offChannel();
    offEnv();
    scheduler.stop();
    lane.close();
    proxy?.abort();
    abortJobs.abort();
    detachSnapshot?.();
    snapListeners.clear();
    blobListeners.clear();
    stateListeners.clear();
    ports.style.set(undefined);
  });
  try {
    fathom = await opening.acquire(() => openSession(opening.signal), (value) => value.close());
  } catch (e) {
    offChannel();
    offEnv();
    scheduler.stop();
    lane.close();
    key.secretKey.fill(0);
    opening.check();
    opening.cancel();
    // Spec 15 §4: sealed family data that will not open (a lost or changed `meta` key, an unsealed value) is fixed by the re-key, like a lost profile key.
    if (e instanceof DeviceSetupProfileHeld) return { ok: false, reason: e.reason === 'device-setup-pending' ? e.reason : 'corrupt' };
    if (nameOf(e) === 'MetaSealError') return { ok: false, reason: 'key-lost' };
    throw e;
  }
  opening.check();
  readOnly = !fathom.writable;
  attach(fathom);
  opening.check(); // A style subscriber may synchronously invalidate the opening while it attaches.
  scheduler.register(signerTask);
  scheduler.register(batchTask);
  if (profile.role !== 'child') scheduler.register(childTask);
  // Spec 04 §6 (M4 tasks 10, 11c): a guardian's device rotates the tiers of its own vault (and its linked children's `own`) a removed device of a child or of
  // another adult held keys for, whoever removed it, as soon as it sees the removal
  // (mode 2 only; the work is read from the ledger, so nothing is lost across a reload). Registered on a read-only tab too, and idle while it is one: a tab
  // promoted to the writer (`reopen`) owes the same work.
  if (profile.role !== 'child') scheduler.register({ id: 'removal-rotation', priority: 10, run: async () => {
    const core = fathom;
    if (closed || finishingRestore || core === null || !core.writable) return { waiting: [] };
    // Spec 09 B.6 (M-11): a removed device of this person's could read every share it held keys for; those shares are marked compromised (in any mode).
    if (heldShareCount(core.snapshot(), profile.person) > 0) { const { markCompromisedOnDeviceRemoval } = await import('./calendar-shares'); if (!closed && fathom === core) await markCompromisedOnDeviceRemoval(core); }
    if (closed || fathom !== core) return { waiting: [] };
    // Device root locks left out for a device a removal then named (04 §6) are stored once the removal turns out void (local rows; they travel in mode 2 only).
    await core.restageWithheldRerootLocks();
    if (closed || fathom !== core || core.snapshot()?.ledger.record.storage.mode !== 2) return { waiting: [] };
    const { rotateForRemovals } = await import('./tier-rotation');
    if (!closed && fathom === core) await rotateForRemovals(core, { device: profile.device, now: clock.nowSeconds(), read: networkLease?.familyRead().read ?? true });
    return { waiting: [] };
  } });
  // Spec 04 §6: a removal made here looks again whenever something comes in, since another device can have named a root in place of its own. One that made no new roots, as after a restore or a new sign-in, is
  // taken up as well: looked for only where this person's identity has removed a device of theirs, until every vault is found to have its new root.
  if (profile.role !== 'child') scheduler.register({ id: 'removal-roots', priority: 10, run: async ({ trigger }) => {
    const core = fathom, snap = core?.snapshot() ?? null;
    if (closed || finishingRestore || !core?.writable || proxy === null || snap === null) return { waiting: [] };
    const synced = snap.ledger.record.storage.mode === 2, ports = { clock, rng, onError: report };
    if (synced && snap !== rootsSeen) {
      const { settleRemoval } = await import('./settle-removal');
      if (!closed && fathom === core) { await settleRemoval(session, ports); rootsSeen = snap; }
    }
    const gone = [...snap.ledger.devices].filter(([device, b]) => b.person === profile.person && device !== profile.device && snap.ledger.identityCuts(device, b.person).length > 0).map(([device]) => device).join();
    // Some of what it waits for is the time or the reading of the family's facts, so a tick looks again too.
    if (gone !== '' && gone !== rootsAnswered && (snap !== owedSeen || trigger === 'tick') && !closed && fathom === core) {
      owedSeen = snap;
      const { makeOwedRoots } = await import('./roots-after-restore');
      if (!closed && fathom === core && await makeOwedRoots(session, ports, !synced || (networkLease?.familyRead().read ?? false))) rootsAnswered = gone;
    }
    return { waiting: [] };
  } });
  // Spec 02 §4: a child's device this device removed is finished once the guardian's own removal of it is stored, a reload later too.
  if (profile.role !== 'child') scheduler.register({ id: 'child-removal-signature', priority: 10, run: async () => {
    const core = fathom;
    if (closed || finishingRestore || !live() || core === null || !core.writable || proxy === null) return { waiting: [] };
    const { finishChildRemovals, unsignedChildRemovals } = await import('./child-devices'), snap = core.snapshot();
    if (closed || fathom !== core || snap === null) return { waiting: [] };
    const owed = unsignedChildRemovals(snap, profile.device, profile.person).join();
    if (owed !== '' && owed !== owedRemovals) { owedRemovals = owed; session.addHostPending('child-removal-signature', finishChildRemovals); }
    return { waiting: [] };
  } });
  // Spec 02 §1 (M5 task 10a): this device says which session key is its own, whenever it is bound and live and the fold differs: first run, set-up, a new pairing, a restore and a re-key are all this one rule. Runs after the signer task, on every round, because a device may be bound only later in a session. A save that fails (a signer-only profile has no keys) is tried again next round.
  scheduler.register({ id: 'session-fact', priority: 10, run: async () => {
    const core = fathom;
    if (proxy === null || finishingRestore || !live() || core === null || !core.writable || sessionPubkey === null || sessionFactHolds > 0) return { waiting: [] };
    const snap = core.snapshot();
    const request = snap === null ? null : sessionFactToWrite(snap, profile.person, profile.device, sessionPubkey);
    if (request !== null) {
      sessionFactSave = core.saveMany([request]).catch(report);
      await sessionFactSave;
    }
    return { waiting: [] };
  } });
  // Spec 09 B.4: private shared calendars. On the publisher device only, for shares that are on (and the stopped meta of one that ended): diff and enqueue, never
  // waiting on the network; the publish lane sends. Triggers: open, change and tick.
  if (profile.role !== 'child') scheduler.register({ id: 'private-calendar-publish', priority: 20, run: async ({ trigger }) => {
    const core = fathom;
    if (closed || finishingRestore || core === null || !core.writable || (trigger !== 'open' && trigger !== 'change' && trigger !== 'tick' && trigger !== 'manual')) return { waiting: [] };
    if (heldShareCount(core.snapshot(), profile.person) === 0) return { waiting: [] };
    const { publishRound, onCalendarReadBack } = await import('./calendar-publisher');
    if (closed || fathom !== core) return { waiting: [] };
    onCalendarReadBack(core, () => { if (!closed) scheduler.trigger('change'); });
    await publishRound({ f: core, device: profile.device, rng, nowSec: () => clock.nowSeconds(), today: () => localToday(clock.nowSeconds()) });
    return { waiting: [] };
  } });
  // Spec 05 §6: the weekly repair pass is checked on each scheduler round; the lease runs it only when due.
  scheduler.register({ id: 'sync-repair', priority: 10, run: async () => { networkLease?.repairIfDue(); return { waiting: [] }; } });
  // Spec 05 §6 (M4 task 8): the media fetch is tried again on each round (every 30 s while visible, on foreground and on reconnect); blobs no server had wait out their own retry.
  scheduler.register({ id: 'media-fetch', priority: 10, run: async ({ trigger }) => {
    // Back online, in the foreground or by hand: the network is not what it was when a server last had nothing, so waiting blobs are tried again now.
    if (trigger === 'visible' || trigger === 'online' || trigger === 'manual') fetchLedger.clear();
    kickMediaFetch(); return { waiting: [] };
  } });
  // Spec 05 §4: only the writer runs the exchange (publish what was missed, take what is waiting); a read-only tab's calls would be refused.
  if (!readOnly) exchange = startExchange(db, profile, fathom, store, report);
  else armRetry();
  const firstReconnect = readOnly ? Promise.resolve() : ensureSigner();
  scheduler.trigger('open');

  // Asked once: whether there is a sync transport doesn't change while a profile is open, and nothing looks at the port while the app is hidden or offline.
  const syncs = !!ports.loadOutboxTransport;
  if (syncs && ports.liveSync !== false && proxy !== null) cancelInboxWait = timers.schedule(INBOX_WAIT_MS, endInboxWait);
  networkLease = network.lease({
    current: () => closed ? null : fathom,
    // Spec 01 §4 "Resuming, in detail": while a restore is finishing the network only receives, so what the lost device sent is taken in before it is cut (02 §2).
    receiveOnly: () => finishingRestore,
    retireMedia,
    mediaFetch: {
      // Read when a pass starts (a Runtime without an endpoint codec or a sync transport fetches nothing), never at open.
      codec: () => ports.outboxEndpoints, mediaPolicy,
      missing: (core: Fathom, limit: number) => { const snapshot = core.snapshot(); return snapshot ? missingBlobs(snapshot, store, (hash) => fetchLedger.waiting(hash), limit) : Promise.resolve([]); },
      arrived: (hashes: readonly string[]) => { for (const fn of [...blobListeners]) { try { fn(hashes); } catch (e) { report(e); } } },
      failed: (hash: string) => fetchLedger.failed(hash), done: (hash: string) => fetchLedger.done(hash),
    },
    mediaChoice: core => !closed && !finishingRestore && fathom === core && recordConsent() && !closed && !finishingRestore && fathom === core,
    // Spec 05 §6: a Runtime with a sync transport runs its lanes on its own in mode 2, including the live subscription and its catch-up.
    clock, timers, env, automatic: syncs, device: profile.device, ...(ports.monotonic ? { monotonic: () => ports.monotonic!().ms } : {}),
    ...(syncs && ports.liveSync !== false ? { live: lazyLiveLane } : {}),
    // Spec 05 §6 (task 12a): the paged catch-up's per-relay cursors, so a reload resumes where the last pass got to.
    pagingProgress: { read: () => readSealedJson(ks, CATCH_UP_PROGRESS_NAME).catch(() => null), write: (value: { v: number }) => writeSealedJson(ks, CATCH_UP_PROGRESS_NAME, { ...value }) },
    // Spec 05 §6 identity inbox: a guardian's profile with a signer only (the inbox checks the guardian; a child's profile has no signer of its own, and its identity cannot open wraps).
    ...(proxy === null ? {} : {
      inboxRead: endInboxWait,
      identityProgress: {
        read: () => readSealedJson(ks, IDENTITY_INBOX_NAME).catch(() => null),
        write: (value: { v: number }) => writeSealedJson(ks, IDENTITY_INBOX_NAME, { ...value }),
      },
      // Spec 05 §6: the inbox counts a try only against a signer that was asked; one the person pairs again releases the wraps a signer refusal parked, and a
      // press releases each wrap that waited on the signer before it (backing off or parked) for one more try.
      identitySigner: { connected: () => current !== null, pairedAt: () => pairedAt, pressedAt: () => pressedAt, waitingFor: () => waitingFor },
      identityHooks: (core: Fathom) => ({
        declined: (device: string) => devicesDeclined.has(device) || deviceOffers.get(device)?.declined === true,
        async rootHello(hello: { vaultId: string; rootFp: string; n: number }, signal: AbortSignal): Promise<'done' | 'retry' | 'signer'> {
          if (closed || fathom !== core) return 'retry';
          const { listHelloRoot } = await import('./root-hello');
          if (closed || fathom !== core) return 'retry';
          const outcome = await listHelloRoot({ profile, fathom: F, store, keyStore: ks, device: key, signer: proxy }, { clock, onError: report }, signal, hello);
          if (outcome.status === 'done') return 'done';
          // The signer refused or did not answer: the pass ends (counted against the hello). Anything else waiting (the record moved on, not the writer) or refused
          // (a refusal that may never change) is a counted retry: the inbox backs off and parks the hello after 8 tries (spec 05 §6).
          if (outcome.signer) return 'signer';
          if (outcome.status === 'refused') report(new Error(`root hello not listed: ${outcome.detail ?? 'refused'}`));
          return 'retry';
        },
        async dropRootHello(hello: { vaultId: string; rootFp: string; n: number }): Promise<void> {
          const { dropRootHello } = await import('./root-hello');
          if (!closed && fathom === core) await dropRootHello({ keyStore: ks }, hello);
        },
        // Spec 06 §5 (d), M4 task 6: a `devices` hello from a member's device after a camera flow; the managing guardian's device lists the new key.
        async setup(inner: string, from: string, signal: AbortSignal) {
          const later = { on: { on: 'record' as const } };
          if (closed || fathom !== core) return later;
          // Spec 06 §5 (b), M4 task 11c: an invited guardian's reply; checked against this device's open invites, and offered to the person (never signed here).
          const { readGuardianHello, judgeGuardianHello } = await import('./add-guardian');
          const guardian = readGuardianHello(inner, from);
          if (guardian) {
            if (closed || fathom !== core) return later;
            const outcome = await judgeGuardianHello({ profile, fathom: F, store, keyStore: ks, device: key, signer: proxy }, clock, timers, signal, guardian, guardianOffers, () => scheduler.trigger('change'));
            return outcome === 'done' ? 'done' as const : outcome === 'signer' ? 'signer' as const : later;
          }
          const { listHelloDevice, readDevicesHello } = await import('./device-hello');
          const hello = readDevicesHello(inner, from);
          if (!hello) return 'none' as const;
          if (closed || fathom !== core) return later;
          // Spec 02 §2: a hello that stands is an offer the person confirms in Fathom (the list-device flow), never signed here.
          // Spec 02 §2, 06 §5: its facts may bind the device while the hello still waits, and the person is asked then. A no to that is the answer to this hello too.
          if (devicesDeclined.has(hello.add) && followedHellos.get(hello.add) === hello.id) { core.endHello(hello.add); return 'done' as const; }
          // A no from before the app was last closed answers it as well, unless the record lists the device by now (a yes on another device of this person): then its evidence is still of use.
          if ((await readDeclinedHellos({ keyStore: ks })).includes(hello.id) && !core.snapshot()?.records.at(-1)?.devices[hello.member]?.includes(hello.add)) { if (followedHellos.get(hello.add) === hello.id) core.endHello(hello.add); return 'done' as const; }
          if (closed || fathom !== core) return later;
          const outcome = await listHelloDevice({ profile, fathom: F, store, keyStore: ks, device: key, signer: proxy }, report, signal, hello, deviceOffers, () => scheduler.trigger('change'));
          // Only the new device itself can end its own: anyone may name its key in a message of another form.
          if (outcome.status === 'done') { if (hello.selfBinding) core.endHello(hello.add); return 'done' as const; }
          // Spec 02 §2: the removals it waits for are in the new device's own facts, which are fetched now, though the record doesn't list it; also once it waits for the person's answer alone, until something
          // here binds the device. The Core judges the hello again.
          const offer = deviceOffers.get(hello.add), declined = devicesDeclined.has(hello.add) || offer?.id === hello.id && offer.declined;
          if (outcome.on?.on === 'removals' && hello.selfBinding && !declined && !closed && fathom === core) {
            followedHellos.set(hello.add, hello.id);
            core.followHello({ member: hello.member, device: hello.add, ...hello.selfBinding });
          }
          return outcome.on ? { on: outcome.on } : later;
        },
      }),
    }),
    // Spec 05 §1 (2 -> 1, M4 task 11b): the version that switched back to mode 1 is published once more to the relays it left, from the device that switched (it alone
    // has the note), while that version is the accepted head and its 30 days run; then nothing else is sent. Done is kept in memory: within a session the lane stops once each
    // relay has answered each row (accepted or refused), but a row a relay refused is sent again at the next open, until the 30 days end, because the outbox skips
    // only rows a relay accepted; after a reload one pass finds every accepted row done and the lane stops again.
    farewell: {
      wanted() {
        const snap = closed || finishingRestore ? null : fathom?.snapshot() ?? null, head = snap?.records.at(-1);
        if (!snap || !head || !farewellRecord(snap.records) || farewellDoneFor === head.eventId) return false;
        // The core's own farewell configuration: a note whose relays all normalise away owes nothing.
        return fathom !== null && fathom.farewellOwed();
      },
      done(done: boolean) {
        const head = fathom?.snapshot()?.records.at(-1)?.eventId ?? null;
        if (done && head !== null) farewellDoneFor = head;
      },
    },
    observe(actual) { const observe = ports.observeNetworkRetirement; observe?.call(undefined, actual); },
    acquireNetwork() {
      if (closed || fathom === null) return Promise.reject(openingAborted());
      const core = fathom, locks = ports.locks;
      if (closed || fathom !== core) return Promise.reject(openingAborted());
      const method = locks.tryHold;
      if (closed || fathom !== core) return Promise.reject(openingAborted());
      return method.call(locks, 'fathom-sync-network');
    },
    ...(ports.locks.hold ? { holdNetwork(signal: AbortSignal) {
      if (closed) return Promise.reject(openingAborted());
      const locks = ports.locks, method = locks.hold!;
      return method.call(locks, 'fathom-sync-network', signal);
    } } : {}),
    load(attachment) {
      if (closed || fathom === null) return Promise.reject(openingAborted());
      const core = fathom;
      const load = ports.loadOutboxTransport;
      if (closed || fathom !== core) return Promise.reject(openingAborted());
      if (!load) return Promise.reject(named('NotSupportedError', 'outbox transport unavailable'));
      return load.call(undefined, attachment);
    },
    onError: reportNow,
  });
  offNetworkStatus = networkLease.subscribe((transport) => {
    syncStatus.transport(transport);
    const pending = keysAreOpen(transport);
    if (pending !== keysPending) { keysPending = pending; emit(); }
  });
  const familySync: FamilySync = {
    clock,
    familyRead: () => networkLease?.familyRead() ?? { read: false, behind: [], part: [] },
    receive: (options, observe) => networkLease!.receive(options, observe),
    schedule: (ms, fn) => timers.schedule(ms, fn),
    recheck: () => { if (!closed) scheduler.trigger('change'); },
  };
  const session: ProfileSession = {
    async modelReady(digest, revision, confirm = false) {
      if (closed || !/^[a-f0-9]{64}$/.test(digest) || !/^[a-f0-9]{64}$/.test(revision)) return false;
      const name = 'model-ready-' + digest;
      if (confirm && !readOnly) await writeSealedJson(ks, name, {device:key.pubkey, revision});
      const value = await readSealedJson(ks, name);
      return !closed && value?.device === key.pubkey && value?.revision === revision;
    },
    profile,
    get closed() {
      return closed;
    },
    fathom: F,
    snapshot: () => (closed || fathom === null ? null : fathom.snapshot()),
    syncStatus: syncStatus.state,
    subscribeSyncStatus: syncStatus.subscribe,
    refreshSyncStatus: syncStatus.refresh,
    leftRelays() {
      const core = closed ? null : fathom;
      const head = core?.snapshot()?.ledger.record.eventId;
      const addresses = core && head ? core.farewellRelays() : [];
      // The same note the Core read (`oldRelays.current()`): its 30 days end at `until`, and that end is what stops the contact.
      const note = addresses.length > 0 ? oldRelayNotes.find((value) => value.record === head && value.until > clock.nowSeconds()) : undefined;
      return note ? addresses.map((address) => ({ address, until: note.until })) : [];
    },
    subscribeLeftRelays: (fn) => oldRelays.subscribe(fn),
    // "Sync now" also runs one scheduler round, now: a `change` is not an outside event (it clears no mark, retries no refusal), so a question the press makes due (a device to list) is asked at once. What the pass brings home wakes the scheduler itself (snapshot edge in `attach`, a hello's offer).
    requestOutbox() { if (!closed) { networkLease!.request(); fetchLedger.clear(); kickMediaFetch(); scheduler.trigger('change'); } },
    raiseKeysWaiting(why) { if (!closed) networkLease!.raiseKeysWaiting(why); },
    receiveFacts() { return networkLease!.receive(); },
    compareFacts(options) { return networkLease!.compare(options); },
    lookForSync() {
      const said = (reason: 'offline' | 'not-now'): LookOperation => ({ result: Promise.resolve({ kind: 'refused', reason }), settled: Promise.resolve(), cancel() {} });
      if (closed || readOnly || finishingRestore) return said('not-now');
      return ports.env.online() ? networkLease!.look(ports.outboxEndpoints) : said('offline');
    },
    fetchMissingFacts(options) { return networkLease!.fetchMissing(options); },
    repairFacts(options, relay) { return networkLease!.repair(options, relay); },
    repairMedia(options) { return networkLease!.repairMedia(options); },
    mediaConsentState: () => recordConsent() ? 'record' : 'unknown',
    subscribeBlobs(fn) { blobListeners.add(fn); return () => { blobListeners.delete(fn); }; },
    stopOutbox() { return networkLease!.stop(); },
    drafts,
    subscribeSnapshot(fn) {
      snapListeners.add(fn);
      return () => {
        snapListeners.delete(fn);
      };
    },
    state: stateNow,
    subscribe(fn) {
      stateListeners.add(fn);
      return () => {
        stateListeners.delete(fn);
      };
    },
    signer: () => current,
    beginEditing() {
      editors++;
      cancelRefresh?.();
      cancelRefresh = null;
      emit();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        editors--;
        emit();
        if (editors === 0 && (upgradeWaiting || stale)) void tryPromote();
      };
    },
    // Every caller is a person's press (03 §3; ui/signer-presses.test.ts lists them), so it may also open My Signet's screen, once, for what is waiting (01 §2).
    retry: () => {
      current?.allowOneScreen?.();
      setWantsTap(false);
      scheduler.trigger('manual');
      // The identity inbox is not a scheduler task: the press frees the wraps waiting on the signer and starts a pass now, inside the tap's 30 seconds (01 §2).
      if (!closed) { pressedAt = clock.nowSeconds(); networkLease?.catchUpNow(); }
    },
    openMessages: () => {
      if (closed) return;
      current?.allowOneScreen?.();
      pressedAt = clock.nowSeconds(); waitingFor = { at: pressedAt, left: MESSAGES_PER_PRESS };
      networkLease?.catchUpNow();
    },
    recheckPending: (id) => {
      const d = detached.get(id);
      // A refusal the last round has yet to take would answer this round in place of the check.
      if (d?.done?.blocked === true) detached.delete(id);
      scheduler.unblock(id);
      scheduler.trigger('change');
    },
    allowSignerScreen: () => current?.allowOneScreen?.(),
    askingPerson: () => {
      personAsked++;
      scheduler.trigger('change');
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        personAsked--;
        if (!closed) scheduler.trigger('change');
      };
    },
    restoreReading: () => (closed ? null : networkLease!.restoreReading()),
    subscribeRestoreReading: (fn) => networkLease!.subscribeRestoreReading(fn),
    setFinishingRestore(on) {
      restoreNoted = on;
      if (finishingRestore === on) return;
      finishingRestore = on;
      if (on) retireMedia();
      networkLease?.changed();
      emit();
      // The work held meanwhile (rotations, this device's session, calendars) is owed now.
      if (!on) scheduler.trigger('change');
    },
    addPending,
    addHostPending: (id, run, o) => {
      const off = addPending(
        id,
        async (signal) => {
          // A child's profile has no signer of its own (spec 15 §3); the work here is an adult's or a guardian's.
          if (proxy === null) return { status: 'refused', detail: 'child-profile' };
          return run({ profile, fathom: F, store, keyStore: ks, device: key, signer: proxy, ...(syncs ? { sync: familySync } : {}) }, signal);
        },
        o,
      );
      scheduler.trigger('change');
      return off;
    },
    async withHost(fn) {
      if (closed) throw new Error('this profile session is closed');
      if (proxy === null) throw new Error('a child profile has no family operations');
      return fn({ profile, fathom: F, store, keyStore: ks, device: key, signer: proxy, ...(syncs ? { sync: familySync } : {}) });
    },
    wantSelfBind: (args) =>
      addPending('self-bind', async (signal) => {
        // Spec 15 §3 (Task 7 hand-off): every pending body honours the AbortSignal that `close()` aborts; a closed session is waiting, not an error.
        const r = await abortable(F().selfBind(args), signal).catch(whenAborted);
        if (r === ABORTED) return { status: 'waiting', cause: 'working' };
        if (r.ok || r.reason === 'already-bound') return { status: 'done' };
        // `waiting-for-signer`: the batch item is left without a signature. `not-writer` happens only while the session closes (a read-only tab never runs a body).
        if (r.reason === 'waiting-for-signer') return { status: 'waiting', cause: 'signer' };
        if (r.reason === 'not-writer') return { status: 'waiting', cause: 'working' };
        return { status: 'refused', detail: r.reason };
      }),
    wantFirstRun: (opts = {}) => {
      const off = addPending('first-run', async (signal) => {
        // A child's profile has no signer of its own (spec 15 §3), and first run is an adult's or a guardian's.
        if (proxy === null) return { status: 'refused', detail: 'child-profile' };
        const persist = ports.persistStorage;
        return runFirstRun(
          { profile, fathom: F, store, keyStore: ks, device: key, signer: proxy },
          { db, clock, rng, onError: report, ...(persist ? { persistStorage: () => persist.call(ports) } : {}), ...(opts.checkpoint ? { checkpoint: opts.checkpoint } : {}),
            ...(ports.joinTransport ? { join: ports.joinTransport } : {}), ...(ports.monotonic ? { monotonic: () => ports.monotonic!() } : {}) },
          signal,
        );
      });
      scheduler.trigger('change');
      return off;
    },
    wantListDevices: (lp) => {
      const declined = new Set<string>();
      devicesDeclined = declined;
      // A run that asks the person has made progress (a prompt was shown): it zeroes the count of rewakes, so only runs that end empty without asking can reach the cap.
      const rewake = { wakes: 0 };
      const asking: ListDevicePorts = { ...lp, confirm: (...args) => { rewake.wakes = 0; return lp.confirm(...args); } };
      // A run that ends with nothing left to list (a decline, a device that no longer stands, a listing signed) asked the signer nothing without an answer: it is no silent ask, so the next `change` round (a second device arriving) finds the step unmarked.
      let finished = false;
      const off = addPending(
        'list-device',
        async (signal) => {
          if (proxy === null) return { status: 'done' };
          finished = false;
          // A no ends the fetching for a device only a hello named (02 §2), whichever way the question came, and at once: the next question can stay open for days.
          const outcome = await runListDevices({ profile, fathom: F, store, keyStore: ks, device: key, signer: proxy }, asking, signal, declined, deviceOffers,
            { messageOf: (device) => followedHellos.get(device), ended: (device) => fathom?.endHello(device) }, inboxUnread);
          // A decline changes no snapshot: read the kept answer again, so the next device to arrive is a new edge (above, in `attach`).
          hadDevicesToList = devicesWaiting(fathom?.snapshot() ?? null, declined);
          finished = outcome.status === 'done';
          return outcome;
        },
        { unasked: () => finished, rewake, recurring: { when: () => proxy !== null && devicesWaiting(fathom?.snapshot() ?? null, declined) } },
      );
      scheduler.trigger('change');
      return off;
    },
    wantListGuardianVaults: (lp) => {
      const off = addPending(
        'list-guardian-vault',
        async (signal) => {
          if (proxy === null) return { status: 'done' };
          const { runListGuardianVaults } = await import('./add-guardian');
          return runListGuardianVaults({ profile, fathom: F, store, keyStore: ks, device: key, signer: proxy }, lp, signal, guardianOffers);
        },
        { recurring: { when: () => proxy !== null && [...guardianOffers.values()].some((offer) => !offer.declined) && (fathom?.snapshot()?.records.at(-1)?.managing ?? null) === profile.person } },
      );
      scheduler.trigger('change');
      return off;
    },
    async signingSessionKey() {
      if (proxy === null || !live()) return null;
      if (sessionPubkey !== null) return sessionPubkey;
      const read = await readSignerConnection(ks).catch(() => null);
      if (read?.kind !== 'connected') return null;
      read.client.secretKey.fill(0);
      return read.client.pubkey;
    },
    async holdSessionFact() {
      sessionFactHolds++;
      let held = true;
      const release = (): void => {
        if (!held) return;
        held = false;
        sessionFactHolds--;
        batchHoldEnded = true;
        if (!closed) scheduler.trigger('change');
      };
      // The count is up before anything is awaited, so whatever reaches the write lock from now on stands aside; this waits for what is already queued, or a save landing after the first look would end the ceremony.
      // A hold that fails lets itself go: the caller has nothing to release.
      try {
        await sessionFactSave;
        // `fathom` is null only once this session has closed, and then there is no ceremony to hold for.
        if (closed || fathom === null) throw Object.assign(new Error('the session has closed'), { name: 'AbortError' });
        await fathom.writeQueuePassed();
      } catch (error) {
        release();
        throw error;
      }
      return release;
    },
    async pairAgain(pairPorts, signal, o) {
      if (proxy === null || readOnly) return { ok: false, reason: 'not-writer' };
      if (closed || !live()) return { ok: false, reason: 'closed' };
      const call = ++pairCall;
      pairing++;
      let letGo = (): void => undefined;
      let stopped = false;
      const attempt: NonNullable<typeof pairAttempt> = { stop: new AbortController(), giveUp: null, finished: new Promise<void>((resolve) => { letGo = resolve; }) };
      const finish = (): void => {
        if (stopped) return;
        stopped = true;
        pairing--;
        if (pairAttempt === attempt) pairAttempt = null;
        letGo();
      };
      try {
        // One attempt at a time (spec 01 §2): a new one ends the one before and waits until it has let go of the slots, so `signer` present still means `session` is the key it was paired with.
        for (let running = pairAttempt; running !== null; running = pairAttempt) {
          running.stop.abort();
          void running.giveUp?.();
          await running.finished;
        }
        await flight;
        if (call !== pairCall || signal?.aborted === true) { finish(); return { ok: false, reason: 'pairing-failed', error: 'AbortError' }; }
        if (closed || !live()) { finish(); return { ok: false, reason: 'closed' }; }
        // Only a state that asks for it: a good link out of reach (`unreachable`) has `signerCleared` null, and a pairing would delete it.
        const replace = o?.replace === true && signerCleared === null && signerLink !== 'nip55';
        if (!replace && (current !== null || signerCleared === null)) { finish(); return { ok: false, reason: 'not-needed' }; }
        pairAttempt = attempt;
        const settled = (r: PairAgainResult): PairAgainResult => {
          // Waiting on the person: the attempt holds a connection, and the slots stay this attempt's until it ends.
          if (r.ok || !('retry' in r)) { finish(); return r; }
          const giveUp = (): Promise<void> => r.cancel().finally(finish);
          attempt.giveUp = giveUp;
          return { ...r, retry: () => r.retry().then(settled, (e: unknown) => { finish(); throw e; }), cancel: giveUp };
        };
        return settled(await runPairAgain({
          ks: replace ? stagedSlots(ks) : ks,
          rng,
          person: profile.person,
          stillOpen: live,
          attach: (s, clientPubkey) => {
            if (current !== null && current !== s) void Promise.resolve(current.close?.()).catch(() => undefined);
            current = s;
            pairedAt = clock.nowSeconds();
            sessionPubkey = clientPubkey;
            signerState = 'connected';
            signerCleared = null;
            signerTrouble = null; // of the link this one took the place of
            emit();
            endedSilent.clear(); // a signer connected by the person is an outside event (03 §3)
            scheduler.trigger('change');
          },
        }, pairPorts, signal ? AbortSignal.any([signal, attempt.stop.signal]) : attempt.stop.signal));
      } catch (e) {
        finish();
        throw e;
      }
    },
    async releaseNip55Link() {
      if (proxy === null || readOnly) return { ok: false, reason: 'not-writer' };
      if (closed || !live()) return { ok: false, reason: 'closed' };
      // A try of the link begun before the person confirmed says nothing about now: this one is theirs.
      await flight;
      await ensureSigner();
      if (closed || !live()) return { ok: false, reason: 'closed' };
      if (current !== null || signerState !== 'unreachable') return { ok: false, reason: 'not-needed' };
      // A fault tells nothing about My Signet: it isn't a signer that has gone, so it is no ground for letting go of the link.
      if (signerTrouble === 'fault') return { ok: false, reason: 'cant-tell' };
      const connection = await readSignerConnection(ks).catch(() => null);
      // Read again after the await: a try of the link may have started in it.
      if (connection?.kind !== 'nip55' || current !== null || flight !== null) return { ok: false, reason: 'not-needed' };
      await clearConnection(null, 'paired-again-needed');
      emit();
      scheduler.trigger('change');
      return { ok: true };
    },
    wantRecover: (args) =>
      addPending('recover', async (signal) => {
        if (signal.aborted) return { status: 'waiting', cause: 'working' };
        // No connected signer: the gate of `addPending` normally turns this away first, and it is the signer's state.
        if (proxy === null || current === null) return { status: 'waiting', cause: 'signer' };
        // Through the lane's stand-in, not the raw signer, so recovery's requests are one at a time with the rest (15 §3 Sessions).
        const r = await abortable(F().recover(proxy, args), signal).catch(whenAborted);
        if (r === ABORTED) return { status: 'waiting', cause: 'working' };
        if (r.ok) return { status: 'done' };
        if (r.reason === 'waiting-for-signer') return { status: 'waiting', cause: 'signer' };
        if (r.reason === 'not-writer') return { status: 'waiting', cause: 'working' };
        return { status: 'refused', detail: r.reason };
      }),
    async ready() {
      await firstReconnect;
      await exchange?.settled();
    },
    async settled() {
      // Rounds, the work they handed to the signer lane and the exchange, until all are quiet together.
      for (;;) {
        await scheduler.settled();
        if (jobs.size > 0) {
          await Promise.all([...jobs]);
          continue;
        }
        await exchange?.settled();
        if (!scheduler.state().busy && jobs.size === 0) return;
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      cancelOldRelayExpiry?.(); cancelOldRelayExpiry = null;
      cancelInboxWait?.(); cancelInboxWait = null;
      offNetworkStatus();
      // Start actual retirement before any foreign cancellation/draft callbacks.
      const networkDone = networkLease!.close().catch(reportNow);
      syncStatus.close();
      signalClosed();
      // Spec 07 §7: the open editors' drafts are read now, before anything else is torn down, and written before the store closes.
      const draftsDone = drafts.close().catch(reportNow);
      // Spec 15 §3 switching clears memory: stop everything that could touch the snapshot, then drop every reference to it.
      offChannel();
      offEnv();
      cancelRetry?.();
      cancelRetry = null;
      cancelRefresh?.();
      cancelRefresh = null;
      cancelOutTimer?.();
      cancelOutTimer = null;
      scheduler.stop();
      proxy?.abort();
      lane.close();
      pairAttempt?.stop.abort();
      void pairAttempt?.giveUp?.();
      const wasWriter = !readOnly;
      const f = fathom;
      fathom = null;
      detachSnapshot?.();
      detachSnapshot = null;
      snapListeners.clear();
      stateListeners.clear();
      watched.clear();
      lostGives.clear();
      owedLook.clear();
      gaveThisLook.clear();
      // Review N1; spec 15 §3 "locking drops keys": the guardian's keys go first, not after the wait. Work still in flight already checks
      // `live()` and fails closed on a locked KeyStore, so nothing waits on a blocked open (an IndexedDB open can wait for ever) with keys held.
      abortJobs.abort();
      const kids = closeChildren();
      key.secretKey.fill(0);
      ks.lock();
      let storeClosing: Promise<void> | null = null;
      const closeStore = (): Promise<void> => (storeClosing ??= store.close());
      try {
        // Review H1: end every child pass and let the round unwind (each of its steps checks `closed`), so nothing is still opening a
        // child's KeyStore or database when the session's own stores close; a pass that registered while this ran is closed again.
        const unwind = async (): Promise<void> => {
          await networkDone;
          await kids;
          for (;;) {
            await scheduler.settled();
            if (jobs.size === 0) break;
            await Promise.all([...jobs]);
          }
          await closeChildren();
          await reopening;
          await draftsDone;
          await exchange?.stop();
          await f?.close();
          await closeStore();
        };
        // Spec 15 §3 closing clears memory, without waiting for ever: after CLOSE_WAIT_MS what is left is abandoned. It holds a closed
        // store and a locked KeyStore (and every request of the lane is rejected), so it can only fail.
        if (!(await within(CLOSE_WAIT_MS, unwind()))) {
          jobs.clear();
          detached.clear();
          // Each of these is safe to repeat; none is waited for, since the work that stalled the wait may hold them up as well.
          void Promise.allSettled([exchange?.stop(), f?.close(), closeStore()]);
        }
        exchange = null;
      } finally {
        const s = current;
        current = null;
        signerState = 'none';
        try {
          await s?.close?.();
        } catch (e) {
          reportNow(e);
        }
        ports.style.set(undefined);
        // Spec 05 §4: tell the other tabs after the lock is given back, so a read-only tab can take over at once.
        if (wasWriter) ports.writerChannel.post({ type: 'writer-closed', profile: profile.id });
      }
    },
  };
  outboxLeases.set(session, networkLease);
  mediaKicks.set(session, kickMediaFetch);
  opening.finish();
  return { ok: true, session, ...(rowNamesLock ? {} : { unnamedLock: true as const }) };
  } catch (error) {
    opening.cancel();
    throw error;
  }
}

export interface Runtime {
  current(): ProfileSession | null;
  /** Closes the current profile first (spec 15 §3 switching clears memory), then opens this one. */
  openProfile(profile: ProfileRow, opts?: OpenProfileOptions): Promise<OpenResult>;
  closeProfile(): Promise<void>;
  subscribe(fn: (s: ProfileSession | null) => void): () => void;
}

/** The one active profile of a tab; calls run one at a time, so a switch never overlaps another. */
export function createRuntime(ports: RuntimePorts): Runtime {
  const network = createRuntimeOutboxCoordinator();
  let active: ProfileSession | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let intent = 0;
  let pending: AbortController | null = null;
  const listeners = new Set<(s: ProfileSession | null) => void>();
  const set = (s: ProfileSession | null): void => {
    active = s;
    network.select(s === null ? null : outboxLeases.get(s)!);
    if (s !== null) mediaKicks.get(s)?.();
    for (const fn of [...listeners]) fn(s);
  };
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn);
    queue = run.catch(() => undefined);
    return run;
  };
  const closeNow = async (): Promise<void> => {
    const s = active;
    if (s === null) return;
    set(null);
    await s.close();
  };
  const runtime: Runtime = {
    current: () => active,
    openProfile: (profile, opts = {}) => {
      opts = { ...opts };
      if (opts.signal?.aborted) return Promise.reject(openingAborted());
      pending?.abort();
      const own = new AbortController();
      pending = own;
      const generation = ++intent;
      const abort = (): void => own.abort();
      opts.signal?.addEventListener('abort', abort, { once: true });
      return serial(async () => {
        if (own.signal.aborted || generation !== intent) throw openingAborted();
        await closeNow();
        if (own.signal.aborted || generation !== intent) throw openingAborted();
        const r = await openProfileOwned(profile, ports, { ...opts, signal: own.signal }, network);
        if (own.signal.aborted || generation !== intent) {
          if (r.ok) await r.session.close();
          throw openingAborted();
        }
        if (r.ok) set(r.session);
        return r;
      }).finally(() => {
        opts.signal?.removeEventListener('abort', abort);
        if (pending === own) pending = null;
      });
    },
    closeProfile: () => {
      ++intent;
      pending?.abort();
      pending = null;
      return serial(closeNow);
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
  runtimeOutboxes.set(runtime, network);
  return runtime;
}
