import { hasDeviceSetupReservation } from './device-db';
import { readOrdinaryProfile } from './device-setup-profile-gate';
import {
  type BlobEntries,
  type DeletedRow,
  contentsFromStoreLazily,
  deviceItemId,
  type ClientKey,
  type DeviceKey,
  type ExportContents,
  type LocalContents,
  type Clock,
  type Fathom,
  type FamilyRecord,
  HEX32,
  fromHex,
  blobMatches,
  HEX64,
  type IdentitySigner,
  itemKey,
  type Locks,
  memoryKeyStore,
  META,
  metaKeyName,
  newDeviceKey,
  newId,
  openFathom,
  openRootLock,
  parseWire,
  readFactHeader,
  readFactTags,
  readSealedMeta,
  restore,
  type Rng,
  rootFingerprint,
  rootKeyName,
  settleRestoredBlob,
  type Snapshot,
  type Store,
  storeRoot,
  toHex,
  verifySignedEvent,
  type WillCut,
} from '../core';
import { createMetaVault, PCAL_FOLLOW_META_PREFIX } from '../core/keys/meta-seal';
import { childDevicesBoundBy, childrenLeft, pendingCuts, type PendingCut, readSeenKids, seenToo, staysInUse, toTell, unreadChildren } from './child-devices';
import type { StaysRemovedList } from './confirm';
import { signStaying, stayingRemoved } from './stays-removed';
import { type ChildProfileProgress, profileOf, readChildProfileProgress, Stop, signAndSaveVersion, unlistedChildProfile, vaultFor, writeChildProfileProgress } from './child-profile';
import { CHUNK_BYTES, publishOwn, replayState, takeFor, replayTo } from './exchange';
import { addedAs, type Apart, apartFrom, kidsNamed, namedKid, nobodysRoot, otherLiveDevices, readBeforeCut, readRecoverNote, UNLISTED_NAMED } from './backup';
import { removalNamedDevices, removedHere } from '../core/bindings/signer-only';
import { cannotKeep } from './child-writing';
import { groundOf } from './device-removal';
import { currentRootOf } from './tier-rotation';
import { type KidsNamed, readRestoreWait } from './restore-wait';
import { readRelays, type ReadingPorts, type RelaysRead } from './rekey-reading';
import { carriedSettingKeys, communitiesKey, type DeviceDb, profileSettingKeys, replayKey, restoreRecoverKey, restoreSeenKey } from './device-db';
import { finishChild } from './family';
import { heldDevices, type MakingFlow, readFamilyMaking, settingUpDevices, writeFamilyMaking } from './family-making';
import { abortable, CorruptSetup, type Disconnect, type PairedSigner, type PairingErrorName, shortNpub, type SignInPorts } from './first-run';
import { leavingConnection, logoutAndClose } from './leaving-connection';
import { childProfileKeyName, readDeviceKey, readSignerConnection, REKEY_LIST_NAME, type SignerConnection, startSessionPairing, usingClientKey, writeDeviceKey, writerLockName, writeSignerUri } from './key-names';
import { listingContent, sealedSlot } from './list-device';
import { createProfile, type ProfileRow, recordRole, removeProfile, updateProfile, updateSetup } from './profiles';
import { acceptedRecordChain } from './records';
import { RECONNECT_MS } from './runtime';
import type { RuntimePorts, SessionHost, SessionKeyStore, SessionSigner } from './runtime-ports';
import { nextRootFirst } from './roots-after-restore';
import { createSignerLane, type LaneProxy } from './signer-lane';
import { REKEY_STEPS, type RekeyProgress, type RekeyStep, type SkippedChild, type SkippedWhy, type VaultRoot, findRekey, rekeyOf } from './rekey-state';

// Forgotten lock: the re-key (spec 15 §4 "On a device with no other of the person's devices"; M2 plan decision 11, Task 10).
//
// The locked profile's database is readable without its keys (everything in it is ciphertext or public, 05 §4), so the person signs in again with Signet on
// this device and a NEW profile (a new device key) takes over everything the old one held:
//   pairing     the new device key, the new profile row (a restore-like setup, below) and the signer, which must be the old profile's person;
//   importing   `contentsFromStore` of the old database, which leaves out a blob whose bytes don't match its name (read twice; counted, and the person is told), then `restore` of those
//               contents into the new store until no root lock is left (05 §9 Local contents);
//   recovering  `recover` naming the old device key (02 §2 "Recovery also removes the key it replaces"): a closing batch over the old chain's remaining facts, the
//               identity's removal of the old device key whether the record lists it or not, self-binding (02 §4); then, for the managing guardian, the record version
//               that lists the new device and keeps the old key listed as removed (the recovery is the confirmation). Another member's new device is listed by the managing
//               guardian's profile, which asks in Fathom (list-device.ts). In mode 2 the relays are read first (rekey-reading.ts).
//               Another live device of the person that the record lists is asked about, and never where this device was removed itself;
//   exchanging  the rows the old profile had not taken yet, the new profile's own facts, and a replay to every other profile on the device (05 §4);
//   escrowing   a managing guardian keeps each child profile's key again (15 §3): the child's PIN is asked once through a port, none for a child in grace mode;
//   cleaning    only now the old KeyStore namespace, the old database and the old row go; then the new profile's setup is `done`.
//
// Resuming (spec 01 §4 "Resuming, in detail", as first run does it): progress is `profile.setup` of the NEW row, written compare-and-set; the step on disk names
// the effect not yet confirmed, and entering a step again checks what exists and does only what is missing. The setup has the shape of a restore in progress
// (state `usedBefore`, 01 §4: the person has used Fathom before; `readSetup` ignores the extra `rekey` field), so the first-run screens neither open the profile nor
// offer to remove it (it has a family id from the start). When the re-key is over its setup is `done` (plan Task 20). `firstRunNeeds` says `restore` for it: the
// screens that route by it (Tasks 14 and 20) look at `rekeyOf(row)` first, to Continue (`rekeyProfile` again) or Cancel (`cancelRekey`).
//
// How the old profile is protected until the end (the answer to "is anything lost if this stops anywhere"):
//  - nothing writes it: its database is only read (`contentsFromStore`), its KeyStore is only looked at when it is in grace mode (the add-a-child check), and its row is
//    untouched until `cleaning`; it keeps its writer lock for the whole run, and between runs the shell refuses to open it while `rekeyUnderWay` (spec 15 §4 "While a
//    re-key is under way the old profile can't be opened");
//  - `cleaning` is reached only after the import was checked (every event id and barrier row of the old database, and every blob whose bytes match its name, is in the new store and
//    reads back whole there; a read that fails is never damage and stops it; the accepted record chain is whole, and every root the record says this person holds is in the new KeyStore), recovery returned ok with the old key removed by the identity and the
//    new device bound, the exchange rows are carried and replayed, and the child keys are re-kept or reported;
//  - the contents hash is recorded before the import; an old database that changed since is refused as `old-changed` at the import and again at the cleaning, never
//    destroyed unless the person confirms `finishRekeyAnyway` at the cleaning (spec 15 §4 "If the old database changed anyway, the re-key stops and is started again": before recovery has stored anything it can be cancelled and begun again);
//    the hash covers the blobs kept, so a blob that goes bad between a crash and the resume is such a change at the import: the attempt is given up and begun again, leaving it out and saying so. At
//    the cleaning a change only in which blobs are damaged is not one: `mendBlobs` settles each blob and the re-key finishes, so no blob going bad on either side is a dead end. When more of them
//    than the person has agreed to, and more than `MANY_DAMAGED`, can't be carried, it asks first, deleting nothing until it is answered: carry on without them, or try again, which keeps the old database;
//  - the three deletions run in one order (KeyStore, database, row), each harmless to repeat, so a crash in between is finished by the next run.

// The registry-side helpers live in rekey-state.ts (no restore or signer code); re-exported here for callers of the whole flow.
export { REKEY_STEPS, type RekeyStep, type SkippedWhy, type SkippedChild, type RekeyProgress, type VaultRoot, rekeyOf, type UnfinishedRekey, unfinishedRekeys, findRekey, rekeyUnderWay, type RekeyCause, rekeyRoute } from './rekey-state';
const at = (s: RekeyStep): number => REKEY_STEPS.indexOf(s);
export type RekeySetup = { v: 1; seq: number; state: 'usedBefore'; rekey: RekeyProgress };

const seqOf = (row: Pick<ProfileRow, 'setup'>): number => {
  const n = row.setup?.['seq'];
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new CorruptSetup('re-key counter');
  return n;
};

// ---- ports and results ---------------------------------------------------------------------------------------------------------------------

/** What the screen is told for a child profile whose lock the guardian must open (the PIN is asked once; none for a child in grace mode). */
export interface ChildPinRequest {
  child: { id: string; name: string; lock: 'pin' | 'passphrase' };
  /** True when the last answer did not open the profile. */
  wrong: boolean;
}

export interface RekeyPorts extends Omit<ReadingPorts, 'locks' | 'clock' | 'onError'>, Pick<RuntimePorts, 'outboxEndpoints'> {
  db: DeviceDb;
  locks: Locks;
  clock: Clock;
  rng: Rng;
  /** A profile's KeyStore, locked (spec 14 §3). */
  keyStoreFor(profileId: string): SessionKeyStore;
  openStore(devicePubkey: string): Promise<Store>;
  /** Deletes a profile's database (`deleteIdbStore` in the browser). */
  deleteStore(devicePubkey: string): Promise<void>;
  /** Pairs with the person's signer using `client` as the NIP-46 client key (spec 01 §2). Must not keep or zero `client.secretKey`. */
  pairSigner: SignInPorts['pairSigner'];
  /** Reconnects with the stored `bunker://` URI and its session key (spec 01 §2); `timeoutMs` bounds the handshake. */
  reconnectSigner(args: { client: ClientKey; bunkerUri: string; timeoutMs: number }): Promise<SessionSigner>;
  /** One NIP-44 round trip to the person's own key; rejects with `SignerRejected` when "Allow always" is off (spec 01 §2). */
  checkAllowAlways(signer: IdentitySigner): Promise<void>;
  /**
   * The child's PIN or passphrase, typed by the guardian: ask once per locked child profile (and again only after a wrong answer). `null` means the guardian does not
   * know it: that child stays without an escrowed key and is reported. Absent: no PIN is known.
   */
  askChildPin?(request: ChildPinRequest, signal: AbortSignal): Promise<string | null>;
  /**
   * A guardian with child profiles needs an app lock before any child key is kept (spec 15 §3 "Making a child profile"): the new lock, or null for none. `weak` is true when
   * the last answer was too weak. Absent, or null: the escrow step waits (`needs-lock`).
   */
  chooseLock?(request: { weak: boolean }, signal: AbortSignal): Promise<{ secret: string; kind: 'pin' | 'passphrase' } | null>;
  /** A test seam: called after each step is on disk (`after-persist:<step>`), after each effect (`after-effect:<step>`) and at a few points inside a step. A throw simulates a crash there. */
  checkpoint?(point: string): void | Promise<void>;
  /** Told once about an error the flow cannot classify, before `setup-problem` is returned (never a silent loop, spec 01 §4). */
  onError?(error: unknown): void;
}

export interface RekeyOptions {
  /** Shows the `nostrconnect://` URI of a new pairing. */
  onUri: (uri: string) => void;
  /** Aborted when the page goes away: the run stops waiting and writes nothing more (spec 15 §3 Sessions). */
  signal?: AbortSignal;
  /** The new device's label and platform (the `device` fact, spec 06 §4). */
  deviceLabel?: string;
  platform?: string;
  /**
   * The new profile's own app lock, once this re-key has set one (a guardian with child profiles gets one before any child key is kept, spec 15 §3): a run that resumes
   * after that point opens the new KeyStore with it. Without it the run stops as `needs-pin`.
   */
  pin?: string;
  /**
   * The person has seen the `family-unreadable` warning and goes on: the old profile's `family-making` setting is set aside (spec 15 §3 "Family flows under way"). Only read when a
   * re-key begins; one under way reads the value as none.
   */
  setAsideFamily?: boolean;
  /** The person has seen the `many-damaged` or `too-many-damaged` question for this many blobs and carries on without them. Any other count asks again. Read only when the import begins and at the cleaning's last look. */
  acceptDamaged?: number;
  /** The person has seen the `stay-removed` question for these devices and this many hidden items, and goes on (spec 02 §2, §4). Anything more asks again. */
  acceptStay?: { devices: readonly string[]; hidden: number; lost?: number; /** The person was told that this device had been removed (`removedHere`). */ removedHere?: boolean };
  /** The person's answer to the `child-device` question: the child still uses this device, or it is removed with the old one (spec 02 §2). Kept with the progress. */
  childAnswer?: { device: string; remove: boolean; /** As the question said (`hidden`). */ hidden?: number };
  /** The person's yes to the `own-device` question: they no longer have this device of theirs, and it is removed with the old one (spec 02 §2). `hidden`: how many items the question said would be hidden; where it is
   * more by now, it is asked again. Kept with the progress. */
  goneDevice?: { device: string; hidden?: number; /** The question named relays that weren't read. */ unread?: true };
  /** The person's yes to going on without these relays, as the `relays` question named them (spec 02 §2). Kept with the progress; another one is asked about again. */
  acceptUnread?: readonly string[];
  /** The person's yes to going on without these roots, as the `keys` question named them (spec 02 §2, 04 §6). Kept with the progress; another root is asked about again. */
  acceptKeys?: readonly VaultRoot[];
  /** The person's yes to going on without what these children's vaults hold, as the `unseen` question named them (spec 02 §2). Kept with the progress. */
  acceptUnseen?: readonly string[];
  /** The person's yes to the `apart` question (spec 02 §2). Kept with the progress. */
  acceptApart?: true;
}

export interface UnescrowedChild {
  id: string;
  name: string;
  why: SkippedWhy;
}

export type RekeyResult =
  | {
      ok: true;
      profile: ProfileRow;
      unescrowed: UnescrowedChild[];
      draftsLost: boolean;
      /** Photos and recordings that couldn't be carried over, because their bytes in the old database no longer matched their names (spec 15 §4). The screen says how many. */
      damaged: number;
      /** What was done with the add-a-child and child-profile flows the old profile had under way (spec 15 §3 "Family flows under way"): finished, cleanly undone, or left on the device (`kept`). */
      family: { resumed: number; undone: number; kept?: number };
      /** Child devices the recovery left because this guardian has no link from the child: the count of facts a removal would cut (02 §2); Settings → Devices removes them after a confirmation. */
      cuts: PendingCut[];
      /** Facts the recovery cut for another reason (a hole in a chain, 03 §3), as core reported them. */
      willCut: WillCut[];
      /** The children's devices removed on the person's word, which don't learn of it: the child is to be told (02 §2). */
      tell: StaysRemovedList;
    }
  | { ok: false; reason: 'child-profile' | 'no-profile' | 'no-family' | 'setup-unfinished' | 'open-elsewhere' | 'no-rekey' }
  /**
   * The old profile's record of the add-a-child and child-profile flows under way cannot be read (spec 15 §3 "Family flows under way"). Nothing is made or stored. The screen warns
   * ("an unfinished family step couldn't be read and will be set aside") and, on the person's go-ahead, calls again with `setAsideFamily`.
   */
  | { ok: false; reason: 'family-unreadable' }
  /**
   * More blobs than `MANY_DAMAGED` can't be read (spec 15 §4): a reader bug must not be able to wipe a family's photos as damage. Nothing is imported yet, and the re-key can be given up (`cancelRekey`, everything stays as it
   * was), or the person carries on without them (`acceptDamaged: count`). Until they answer, every run comes back here.
   */
  | { ok: false; reason: 'many-damaged'; count: number }
  /**
   * Past the point of giving up, more blobs than the person has agreed to, and more than `MANY_DAMAGED`, can't be carried over (spec 15 §4). Nothing has been written or deleted. Trying again looks again and keeps the old database; the person
   * carries on without them with `acceptDamaged: count`, which loses them for good. Giving up isn't offered: the old key has gone. Until they answer, every run comes back here.
   */
  | { ok: false; reason: 'too-many-damaged'; step: RekeyStep; count: number }
  /** Nothing is signed yet. Going on leaves these devices removed (spec 02 §4), and `hidden` items the old device wrote after its own removal stay hidden: the person is told and goes on with `acceptStay`.
   * `added`: devices of the person that the record doesn't list or nothing binds here, which are removed with the old one (spec 02 §2 "Another device"), the last ones added by name; `more`: the rest. */
  | { ok: false; reason: 'stay-removed'; step: RekeyStep; stay: StaysRemovedList; hidden: number; added?: StaysRemovedList; more?: string[]; kids?: KidsNamed; /** Items of the devices that go which can't be kept, because something before them isn't here. */ lost?: number; /** This device was removed itself, so one of `added` can be the one in use: that is said before the yes. */ removedHere?: true }
  /** Nothing is signed yet. A replaced device had set up this one, called `label`, for the child `name`, who may still use it: the person says so with `childAnswer` (spec 02 §2). `here`: it was set up on this
   * device, by the profile whose lock is forgotten. One after the other. */
  | { ok: false; reason: 'child-device'; step: RekeyStep; device: string; label: string; name: string; here: boolean; /** How many of its latest items a removal hides, since something before them isn't here. */ hidden?: number; /** A relay wasn't read, so all that was written on it since the old profile was last open may be hidden. */ unread?: true }
  /** Nothing is signed yet. The record lists another device of the person, `device`, called `label`: they no longer have it and say so with `goneDevice`, and it is removed too, or they still have it and give this up (spec 02 §2 "Another
   * device"). Never asked where this device was removed itself (`refused`, `removed-here`). `children`: whose devices it set up. `hidden` as above; `unread`: the relays that weren't read. One after the other. */
  | { ok: false; reason: 'own-device'; step: RekeyStep; device: string; label: string; children: string[]; hidden?: number; unread?: string[] }
  /** Nothing is signed yet. These relays couldn't be read to the end (`inbox`: the messages to the person's identity; `part`: they gave all they can, and not everything), so what was written elsewhere since this profile was last open
   * may be hidden by what comes next. The person tries again, or goes on with `acceptUnread` (spec 02 §2). */
  | { ok: false; reason: 'relays'; step: RekeyStep; relays: string[]; part?: true }
  /** Nothing is signed yet. These roots aren't here, and the relays and the messages to the person have been read, or they said yes to going on without them. One of their own vault: the newest, which no device in use has
   * shown to have (04 §6 "A root nobody stands behind"). One of a child's, with the name: the family record names it, or only the vault's configuration and nobody has shown to have it. `noSync`: sync is off, so no relay was asked. The person tries again, or goes on without them with `acceptKeys` (spec 02 §2). */
  | { ok: false; reason: 'keys'; step: RekeyStep; roots: (VaultRoot & { child?: string })[]; noSync?: true }
  /** Nothing is signed yet. Nothing in these children's vaults can be read here, and a device that goes wrote there, so it may have set up a device for one of them that can't be asked about (spec 02 §2 "A child's
   * device that can't be seen yet"). The person goes on with `acceptUnseen`; such a device is asked about once it shows. */
  | { ok: false; reason: 'unseen'; step: RekeyStep; children: string[]; names: string[] }
  /** Nothing is signed yet. Sync is off and there is another adult: until it is on they and the person don't see each other's entries (spec 02 §2 "Two adults without sync"). The person goes on with `acceptApart`. */
  | ({ ok: false; reason: 'apart'; step: RekeyStep } & Apart)
  /** The signer is not this profile's person (spec 15 §4: the same person). The new keys are gone; the person disconnects the new key in My Signet. */
  | { ok: false; reason: 'different-identity'; disconnect: Disconnect }
  | { ok: false; reason: 'pairing-failed'; error: PairingErrorName }
  /** "Allow always" is off in the signer (spec 01 §2): fix it and call again; the pairing is kept. */
  | { ok: false; reason: 'allow-always-off' }
  /** The signer is asleep, unreachable, timed out or the run was aborted: nothing is lost, call again (spec 03 §3). */
  | { ok: false; reason: 'waiting'; step: RekeyStep }
  /** The new profile has an app lock (set by this re-key, see `chooseLock`) and the run was not given it (`opts.pin`), or it was wrong. */
  | { ok: false; reason: 'needs-pin'; wrong: boolean }
  /** A guardian with child profiles must set an app lock first (see `chooseLock`). */
  | { ok: false; reason: 'needs-lock'; step: RekeyStep }
  /** Shown once; call again to try again. The old profile is untouched. */
  | { ok: false; reason: 'refused'; step: RekeyStep; detail: string; /** Nothing will change by trying again (core's `final`, spec 02 §2 "never looping silently"): the screen shows the reason and retries only when the person asks. */ final?: true };

// ---- control flow --------------------------------------------------------------------------------------------------------------------------

class Halt extends Error {
  constructor(readonly result: RekeyResult) {
    super('re-key stopped');
  }
}
class Conflict extends Error {
  constructor() {
    super('re-key: the saved progress changed under this step');
    this.name = 'SetupConflict';
  }
}
const halt = (result: RekeyResult): never => {
  throw new Halt(result);
};
const nameOf = (e: unknown): string => (e instanceof Error ? e.name : '');
/** A repeat after a crash finds the keys gone: `Destroyed` is said only once they are (14 §4). */
const destroyOnce = (ks: { destroy(): Promise<void> }): Promise<void> => ks.destroy().catch((e: unknown) => { if (nameOf(e) !== 'Destroyed') throw e; });
const TRIES = 4;
/** A bound on the restore loop; the same locks left three calls running is `locks-stuck`, not a loop (spec 05 §9: junk wraps slow a restore, never stop it). */
const RESTORE_CALLS = 10_000;
/** More blobs left out than this is more than ordinary damage (spec 15 §4), so the person is asked, or at the last look the re-key stops. */
export const MANY_DAMAGED = 5;

interface Ctx {
  /** `finishRekeyAnyway`: the person confirmed that the old profile's stray changes are discarded; honoured only by `stepCleaning` (spec 15 §4). */
  anyway: boolean;
  ports: RekeyPorts;
  opts: RekeyOptions;
  signal: AbortSignal;
  id: string;
  row: ProfileRow;
  p: RekeyProgress;
  kc: SessionKeyStore;
  device: DeviceKey;
  signer: SessionSigner | null;
  proxy: LaneProxy | null;
  store: Store | null;
  fathom: Fathom | null;
  reading: RelaysRead | null;
  /** The relays this run hasn't read to the end, and goes on without. */
  unread: string[];
  /** None of the family's relays was read to the end in this run, so nothing here would show that this device was removed. */
  blind: boolean;
  /** How often more of an old device came in while My Signet was asked. */
  moves: number;
  /** The devices the recovery itself named as not asked about yet (`unasked`), in this run. */
  named: Set<string>;
}
/** After this many the relays aren't read on: the person was told that nothing written on those devices from now on counts, so one that never stops writing goes all the same. */
const MOVES = 5;

const cp = async (c: Ctx, point: string): Promise<void> => {
  await c.ports.checkpoint?.(point);
};

async function refresh(c: Ctx): Promise<void> {
  const row = await c.ports.db.profile(c.id);
  if (!row) return halt({ ok: false, reason: 'no-profile' });
  await readOrdinaryProfile(c.ports.db, c.row);
  const p = rekeyOf(row);
  if (!p) throw new CorruptSetup('re-key progress');
  c.row = row;
  c.p = p;
}

/** Writes the next progress against the `seq` read (compare-and-set); `Conflict` if another writer got there first. */
async function move(c: Ctx, next: Partial<RekeyProgress> & { step: RekeyStep }): Promise<void> {
  const p: RekeyProgress = { ...c.p, ...next };
  const setup: RekeySetup = { v: 1, seq: seqOf(c.row) + 1, state: 'usedBefore', rekey: p };
  const r = await updateSetup(c.ports.db, c.id, seqOf(c.row), { setup });
  if (!r.ok) {
    if (r.reason === 'conflict') throw new Conflict();
    return halt({ ok: false, reason: 'no-profile' });
  }
  c.row = r.row;
  c.p = p;
}

const ask = <T>(c: Ctx, p: Promise<T>): Promise<T> => abortable(p, c.signal);

// ---- the entry point -----------------------------------------------------------------------------------------------------------------------

/**
 * Re-keys a profile whose lock was forgotten, or whose sealed data will not open (spec 15 §4), or resumes the re-key already under way for it. `ports` carries the signer
 * pairing (`pairSigner`, `reconnectSigner`, `checkAllowAlways`); the signer must be the profile's own person. Every call goes as far as it can: a result of
 * `waiting`, `needs-lock` or `refused` leaves everything where it was, and the same call again carries on. Never opens the old profile's KeyStore (except to look at an
 * add-a-child that is unfinished, in grace mode only) and never writes its database; at the very end it destroys the old KeyStore namespace and deletes the database.
 */
export function rekeyProfile(oldProfile: Pick<ProfileRow, 'id'>, ports: RekeyPorts, opts: RekeyOptions): Promise<RekeyResult> {
  return go(oldProfile, ports, opts, false);
}

/**
 * "Finish anyway" (spec 15 §4): at the final step, when the old profile changed since it was imported (`refused`, step `cleaning`, detail `old-changed`), the person who
 * has been warned that its stray changes are discarded finishes the re-key (a change only in which blobs are damaged doesn't stop it, so it never comes here; stray blobs are carried, because that loses nothing): the old KeyStore, database and row are deleted in the normal order and the new setup is `done`.
 * Only the cleaning step: a re-key at an earlier step is refused (`not-at-cleaning`, nothing touched), since the import has not yet been checked there; at the cleaning
 * every other check (bound, old key removed, new device listed, record chain, roots of the person's own and children's vaults) still runs, and only the comparison with the
 * old database's NEW contents is skipped. The blobs are settled as on any run (`mendBlobs`). `confirmed` must be `true`, set by the screen after the warning (a call without it is refused, nothing touched).
 */
export function finishRekeyAnyway(oldProfile: Pick<ProfileRow, 'id'>, ports: RekeyPorts, opts: RekeyOptions & { confirmed: true }): Promise<RekeyResult> {
  return go(oldProfile, ports, opts, true);
}

async function go(oldProfile: Pick<ProfileRow, 'id'>, ports: RekeyPorts, opts: RekeyOptions & { confirmed?: boolean }, anyway: boolean): Promise<RekeyResult> {
  const signal = opts.signal ?? new AbortController().signal;
  const db = ports.db;
  const old = await db.profile(oldProfile.id);
  if (old && hasDeviceSetupReservation(old)) return { ok: false, reason: 'setup-unfinished' };
  // spec 05 §4 one writer: the old profile is not open anywhere while it is re-keyed. Its writer lock is taken BEFORE a re-key under way is looked for, so two tabs cannot
  // both find none and begin two (M2 Task 10 review 4). With the old row gone (the cleaning is being finished) there is nothing to lock; the new profile's own lock decides.
  const held = old ? await ports.locks.tryHold(writerLockName(old.device)) : null;
  if (old && held === null) return { ok: false, reason: 'open-elsewhere' };
  try {
    if (old) await readOrdinaryProfile(db, old);
    const existing = await findRekey(db, oldProfile.id);
    if (existing && hasDeviceSetupReservation(existing)) return { ok: false, reason: 'setup-unfinished' };
    if (anyway) {
      if (!existing) return { ok: false, reason: 'no-rekey' };
      const step = rekeyOf(existing)!.step;
      if (step !== 'cleaning') return { ok: false, reason: 'refused', step, detail: 'not-at-cleaning' };
      if (opts.confirmed !== true) return { ok: false, reason: 'refused', step, detail: 'not-confirmed' };
    }
    if (!existing) {
      if (!old) return { ok: false, reason: 'no-profile' };
      // spec 15 §3: a child's forgotten lock is reset by a guardian, not re-keyed.
      if (old.role === 'child') return { ok: false, reason: 'child-profile' };
      // spec 05 §4: the registry keeps the family id and the trust anchor's public key; without them there is nothing to re-key (the database holds no family).
      if (old.familyId === undefined || old.anchor === undefined) return { ok: false, reason: 'no-family' };
      if (old.setup !== null && old.setup['state'] !== 'done') return { ok: false, reason: 'setup-unfinished' };
    }
    let restoreFrom: string | undefined;
    if (!existing) {
      // A restored profile whose recovery has not finished carries that to-do into the re-key (spec 15 §4, 05 §4): an unreadable note stops it (nothing is made) rather than being dropped.
      const note = readRecoverNote(await db.setting(restoreRecoverKey(old!.id)));
      if (note === 'corrupt') return { ok: false, reason: 'refused', step: 'pairing', detail: 'restore-note' };
      restoreFrom = note?.from;
    }
    // spec 15 §3 "Family flows under way": read before anything is stored. An unreadable value is shown with a warning and then set aside (`oldFlows` reads it as none), so the re-key never stops half-way.
    if (!existing && opts.setAsideFamily !== true && (await readFamilyMaking(db, old!.id)) === null) return { ok: false, reason: 'family-unreadable' };
    if (old) await readOrdinaryProfile(db, old);
    const row = existing ?? (await begin(ports, old!, restoreFrom));
    return await run(ports, opts, signal, row, anyway);
  } finally {
    held?.release();
  }
}

/** The new profile: a new KeyStore namespace in grace mode with a new device key, and its row, which carries what the registry keeps of the old (name, colour, role, ids). */
async function begin(ports: RekeyPorts, old: ProfileRow, restoreFrom: string | undefined): Promise<ProfileRow> {
  const id = newId(ports.rng);
  const ks = ports.keyStoreFor(id);
  if (!(await ks.unlockGrace())) {
    ks.lock();
    throw new Error('re-key: a new profile\'s KeyStore did not open in grace mode');
  }
  const device = newDeviceKey(ports.rng);
  try {
    // spec 01 §2: the device key is in the KeyStore before pairing, so a pairing that succeeds can always be resumed with it.
    await readOrdinaryProfile(ports.db, old);
    await writeDeviceKey(ks, device);
    const setup: RekeySetup = { v: 1, seq: 0, state: 'usedBefore', rekey: { step: 'pairing', oldId: old.id, oldDevice: old.device, ...(restoreFrom !== undefined ? { restoreFrom } : {}) } };
    const created = await createProfile(ports.db, { rng: ports.rng, clock: ports.clock }, {
      id,
      person: old.person,
      device: device.pubkey,
      role: old.role,
      name: old.name,
      colour: old.colour,
      // spec 15 §3: the guardian's lock stays mandatory; the lock itself is new (the old one is forgotten).
      lock: 'none',
      lockRequired: old.lockRequired,
      setup,
      familyId: old.familyId!,
      anchor: old.anchor!,
    });
    // spec 05 §4: `restore-recover:<profile id>` is carried by a re-key. The new row is not opened as a profile until it is done, so the note holds no saves meanwhile; the recovery step
    // clears it once the exporting device is removed, and a crash after that but before the clear leaves a recovery that finishes at once on the first open.
    if (restoreFrom !== undefined) {
      const raw = await ports.db.setting(restoreRecoverKey(old.id));
      if (raw !== null) await ports.db.putSetting(restoreRecoverKey(id), raw);
    }
    return created;
  } finally {
    device.secretKey.fill(0);
    ks.lock();
  }
}

async function run(ports: RekeyPorts, opts: RekeyOptions, signal: AbortSignal, row: ProfileRow, anyway: boolean): Promise<RekeyResult> {
  row = await readOrdinaryProfile(ports.db, row);
  const kc = ports.keyStoreFor(row.id);
  // The new profile starts in grace mode; a guardian's re-key sets its lock before it keeps any child key (spec 15 §3), and a later run opens it with that PIN.
  let unlocked: boolean;
  try {
    // Grace first, whatever the row says: a crash between setting the lock and writing it on the row leaves a protected KeyStore under a row that says `none`.
    const grace = await kc.unlockGrace();
    await readOrdinaryProfile(ports.db, row);
    const viaPin = !grace && opts.pin !== undefined && (await unlockPin(kc, opts.pin));
    unlocked = grace || viaPin;
    // The row heals: it said `none` while the KeyStore holds a PIN.
    if (viaPin && row.lock === 'none') await updateProfile(ports.db, row.id, { lock: /^[0-9]+$/.test(opts.pin!) ? 'pin' : 'passphrase' });
  } catch (e) {
    kc.lock();
    return classify(ports, signal, rekeyOf(row)!.step, e);
  }
  if (!unlocked) {
    kc.lock();
    return { ok: false, reason: 'needs-pin', wrong: opts.pin !== undefined };
  }
  let device: DeviceKey | null = null;
  const c: Ctx = { anyway, ports, opts, signal, id: row.id, row, p: rekeyOf(row)!, kc, device: null as unknown as DeviceKey, signer: null, proxy: null, store: null, fathom: null, reading: null, unread: [], blind: false, moves: 0, named: new Set() };
  let lane: ReturnType<typeof createSignerLane> | null = null;
  const onAbort = (): void => c.proxy?.abort();
  try {
    device = await readDeviceKey(kc);
    if (device === null || device.pubkey !== row.device) return { ok: false, reason: 'refused', step: c.p.step, detail: 'no-device-key' };
    c.device = device;
    lane = createSignerLane(() => c.signer);
    signal.addEventListener('abort', onAbort, { once: true });
    for (let attempt = 0; ; attempt++) {
      try {
        return await drive(c, lane);
      } catch (e) {
        if (e instanceof Halt) return e.result;
        // A lost compare-and-set write (another tab) is not an error: the row is read again.
        if (e instanceof Conflict && attempt < TRIES) continue;
        return classify(ports, signal, c.p.step, e);
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    c.proxy?.abort();
    lane?.close();
    try {
      await c.reading?.close();
    } catch {
      // closing is best effort
    }
    try {
      await c.fathom?.close();
      await c.store?.close();
    } catch {
      // closing is best effort; the progress is on disk
    }
    try {
      await c.signer?.close?.();
    } catch {
      // the signer is gone either way
    }
    device?.secretKey.fill(0);
    kc.lock();
  }
}

/** Turns an error that ended a step into a result (spec 14 §3, as first run and the family flows do). */
function classify(ports: Pick<RekeyPorts, 'onError'>, signal: AbortSignal, step: RekeyStep, e: unknown): RekeyResult {
  const name = nameOf(e);
  if (signal.aborted || name === 'AbortError' || name === 'TimeoutError' || name === 'SignerUnavailable') return { ok: false, reason: 'waiting', step };
  if (name === 'SignerRejected') return { ok: false, reason: 'refused', step, detail: 'signer-refused' };
  if (name === 'BadSignature') return { ok: false, reason: 'refused', step, detail: 'bad-signature' };
  if (name === 'CorruptSetup' || name === 'Corrupt') return { ok: false, reason: 'refused', step, detail: 'corrupt-setup' };
  try {
    ports.onError?.(e);
  } catch {
    // reporting must not turn a stop into a loop
  }
  return { ok: false, reason: 'refused', step, detail: 'setup-problem' };
}

// ---- the steps -----------------------------------------------------------------------------------------------------------------------------

async function drive(c: Ctx, lane: ReturnType<typeof createSignerLane>): Promise<RekeyResult> {
  for (let n = 0; n < 1000; n++) {
    await refresh(c);
    await cp(c, `after-persist:${c.p.step}`);
    if (c.p.step === 'pairing') {
      await stepPairing(c);
      await cp(c, 'after-effect:pairing');
      await move(c, { step: 'importing' });
      continue;
    }
    // From here the new store is open. Only importing and recovering need the signer: a run that only has to finish (exchange, escrow, cleaning) needs no answer from it.
    await ensureOpen(c, lane);
    switch (c.p.step) {
      case 'importing':
        await ensureSigner(c);
        await stepImporting(c);
        await cp(c, 'after-effect:importing');
        await move(c, { step: 'recovering', imported: F(c).snapshot()!.records.at(-1)!.eventId });
        break;
      case 'recovering':
        await ensureSigner(c);
        await stepRecovering(c);
        await cp(c, 'after-effect:recovering');
        await move(c, { step: 'exchanging' });
        break;
      case 'exchanging':
        await stepExchanging(c);
        await cp(c, 'after-effect:exchanging');
        await move(c, { step: 'escrowing' });
        break;
      case 'escrowing':
        await stepEscrowing(c);
        await stepFamilyFlows(c);
        await cp(c, 'after-effect:escrowing');
        await move(c, { step: 'cleaning' });
        break;
      case 'cleaning':
        return await stepCleaning(c);
      default:
        throw new CorruptSetup('re-key step');
    }
  }
  return halt({ ok: false, reason: 'refused', step: c.p.step, detail: 'setup-problem' });
}

/** The signer: reconnected with the stored URI and its session key, else paired with a new session key (a QR). Always the old profile's person (spec 15 §4). */
async function connect(c: Ctx): Promise<void> {
  let connection: SignerConnection = { kind: 'none' };
  try {
    connection = await readSignerConnection(c.kc);
  } catch (e) {
    if (nameOf(e) !== 'Corrupt') throw e;
  }
  let signer: SessionSigner;
  if (connection.kind === 'connected') {
    const { bunkerUri } = connection;
    signer = await ask(c, usingClientKey(connection.client, (client) => c.ports.reconnectSigner({ client, bunkerUri, timeoutMs: RECONNECT_MS })));
  } else {
    let paired: PairedSigner;
    const client = await startSessionPairing(c.kc, c.ports.rng);
    try {
      paired = await c.ports.pairSigner({ client, onUri: c.opts.onUri, signal: c.signal });
    } catch (e) {
      const name = nameOf(e);
      if (c.signal.aborted || name === 'AbortError') throw e;
      const error: PairingErrorName = name === 'TimeoutError' || name === 'SignerUnavailable' || name === 'SignerRejected' ? name : 'Unknown';
      return halt({ ok: false, reason: 'pairing-failed', error });
    } finally {
      client.secretKey.fill(0);
    }
    signer = paired.signer;
    if (signer.pubkey !== c.row.person) {
      // spec 15 §4: not the same person. The new keys go, and the person disconnects the new key in My Signet (17 S10) unless the logout got there.
      await logoutAndClose(signer);
      await abandon(c);
      return halt({ ok: false, reason: 'different-identity', disconnect: { clientPubkey: client.pubkey, shortNpub: shortNpub(client.pubkey) } });
    }
    c.signer = signer;
    await writeSignerUri(c.kc, paired.bunkerUri);
    await cp(c, 'after-effect:signer-uri');
  }
  if (signer.pubkey !== c.row.person) {
    await signer.close?.();
    return halt({ ok: false, reason: 'refused', step: c.p.step, detail: 'different-identity' });
  }
  c.signer = signer;
}

/** Drops a re-key that has stored nothing in the family's name: the new KeyStore, database and row. The old profile is untouched. */
async function abandon(c: Ctx): Promise<void> {
  await destroyOnce(c.kc);
  await c.ports.deleteStore(c.device.pubkey);
  await removeProfile(c.ports.db, c.id);
}

async function stepPairing(c: Ctx): Promise<void> {
  await connect(c);
  // spec 01 §2: the re-key asks the signer for dozens of decryptions, which only "Allow always" makes silent; checked once, as first run does.
  try {
    await ask(c, c.ports.checkAllowAlways(c.signer!));
  } catch (e) {
    if (nameOf(e) === 'SignerRejected') return halt({ ok: false, reason: 'allow-always-off' });
    throw e;
  }
}

async function ensureSigner(c: Ctx): Promise<void> {
  if (c.signer === null) await connect(c);
}

async function ensureOpen(c: Ctx, lane: ReturnType<typeof createSignerLane>): Promise<void> {
  if (c.fathom !== null) return;
  c.proxy = lane.proxy(c.row.person);
  c.store = await c.ports.openStore(c.device.pubkey);
  // The signer goes through the lane, one request at a time. `restoring`: a relay is read, and a root to the person's identity is taken, before this device is bound, as on a restored one (05 §6, 04 §3).
  c.fathom = await openFathom({ checkProfileOpening: async () => { await readOrdinaryProfile(c.ports.db, c.row); }, store: c.store, keyStore: c.kc, locks: c.ports.locks, clock: c.ports.clock, rng: c.ports.rng, device: c.device, person: c.row.person, signer: c.proxy, restoring: () => true, ...(c.ports.outboxEndpoints ? { outboxEndpoints: c.ports.outboxEndpoints } : {}) });
  if (!c.fathom.writable) return halt({ ok: false, reason: 'open-elsewhere' });
  // From the recovery on, as on any opening afterwards (runtime.ts): a child's device that nobody was asked about is sent nothing.
  c.fathom.holdUnseen(readSeenKids(await c.ports.db.setting(restoreSeenKey(c.id))));
}

const F = (c: Ctx): Fathom => c.fathom!;
const hostOf = (c: Ctx): SessionHost => ({ profile: c.row, fathom: () => F(c), store: c.store!, keyStore: c.kc, device: c.device, signer: c.proxy! });
const waiting = (c: Ctx): never => halt({ ok: false, reason: 'waiting', step: c.p.step });
const refused = (c: Ctx, detail: string): never => halt({ ok: false, reason: 'refused', step: c.p.step, detail });

/** The barrier rows the new store wrote itself, in their two key spaces (05 §7): those that didn't come across from the old database. */
function newlyErased(rows: readonly DeletedRow[], contents: ExportContents<BlobEntries>): { events: Set<string>; blobs: Set<string> } {
  const oldEvents = new Set(contents.manifest.deleted.map((d) => d.id));
  const oldBlobs = new Set(contents.manifest.deletedBlobs.map((d) => d.id));
  return {
    events: new Set(rows.filter((r) => r.type === 'event' && !oldEvents.has(r.id)).map((r) => r.id)),
    blobs: new Set(rows.filter((r) => r.type === 'blob' && !oldBlobs.has(r.id)).map((r) => r.id)),
  };
}

/**
 * What of `contents` the new store does not hold (spec 15 §4: "nothing saved is lost", everything that could still be read): event ids, blobs, and the barrier rows of both key spaces (05 §7). `contents` holds
 * only the blobs that match their names; each of those is read back from the new store, one at a time, and one whose bytes don't match is not held. A read that fails throws, and stops the re-key.
 */
async function missing(store: Store, contents: ExportContents<BlobEntries>): Promise<{ events: string[]; blobs: string[]; barrier: string[] }> {
  const all = await store.readAll();
  const haveEvents = new Set([...all.events.map((r) => r.id), ...all.parked.map((r) => r.id)]);
  const haveBlobs = new Set(all.blobHashes);
  // The two key spaces are never matched across (05 §7): an erased event is a barrier row of type `event`, an erased blob one of type `blob`.
  const rows = await store.deletedRows();
  const haveBarrierEvents = new Set(rows.filter((r) => r.type === 'event').map((r) => r.id));
  const haveBarrierBlobs = new Set(rows.filter((r) => r.type === 'blob').map((r) => r.id));
  // What the new profile erased itself while the re-key ran (a tombstone through the exchange, a settled hold, 05 §7) isn't missing. A row that came across from the old database forgives nothing: the old database held the item, and it must have come too.
  const erasedHere = newlyErased(rows, contents);
  const events: string[] = [];
  for (const line of contents.events) {
    const id = (JSON.parse(line) as { id?: unknown }).id;
    if (typeof id !== 'string' || (!haveEvents.has(id) && !erasedHere.events.has(id))) events.push(typeof id === 'string' ? id : '?');
  }
  const blobs: string[] = [];
  for (const h of contents.blobs.keys()) {
    if (erasedHere.blobs.has(h)) continue;
    const b = haveBlobs.has(h) ? await store.blob(h) : null;
    if (!b || !blobMatches(h, b.bytes)) blobs.push(h);
  }
  const barrier = [...contents.manifest.deleted.filter((d) => !haveBarrierEvents.has(d.id)).map((d) => d.id), ...contents.manifest.deletedBlobs.filter((d) => !haveBarrierBlobs.has(d.id)).map((d) => d.id)];
  return { events, blobs, barrier };
}

const gapDetail = (gap: { events: string[]; blobs: string[]; barrier: string[] }): string => `incomplete-import: ${gap.events.length} events, ${gap.blobs.length} blobs, ${gap.barrier.length} barrier rows`;

/**
 * The last look at the import, before the old profile can be given up (spec 15 §4 "Before anything old is deleted, every event, blob, barrier row and record version of the
 * old profile must be in the new one, and every root the record says the person holds must be in the new KeyStore"). Null when whole; otherwise the refusal's detail.
 */
async function importGap(c: Ctx, contents: ExportContents<BlobEntries> | null): Promise<string | null> {
  const store = c.store!;
  // `null`: finish anyway skips only the comparison with the old database's changed contents; the record chain and the roots below are checked all the same.
  const gap = contents === null ? { events: [], blobs: [], barrier: [] } : await missing(store, contents);
  if (gap.events.length > 0 || gap.blobs.length > 0 || gap.barrier.length > 0) return gapDetail(gap);
  const snap = F(c).snapshot();
  if (snap === null) return 'no-family-record';
  // The record versions: every one the accepted chain names is kept in the new store's sealed chain, and the chain is not empty.
  const chain = await acceptedRecordChain(store, c.kc, snap);
  if (snap.records.length === 0 || chain.length !== snap.records.length) return 'incomplete-record-chain';
  // And every version of the OLD profile's chain (read through its meta lock when the import began, below) is in the new store's chain.
  const have = new Set(chain.map((e) => e.id));
  for (const id of (await sealedRecordIds(store, c.kc)) ?? []) have.add(id);
  if ((c.p.recordVersions ?? []).some((id) => !have.has(id))) return 'incomplete-record-chain';
  // A root that isn't here can be in a message that waits on a relay, and the person can go on without it: both are seen to in `stepRecovering`, before the first signature.
  if (c.p.step === 'importing') return null;
  return (await rootGaps(c, snap)).length > 0 ? 'missing-root' : null;
}

type RootGap = VaultRoot & { vaultId: string; child?: string };

/**
 * The roots that aren't here and that the record says the person holds (spec 04 §3): of their own vault and, as a guardian, of each child's (the roots arrive as locks to the identity, opened by `restore`). One that
 * they agreed to go on without is none (spec 02 §2 "A root nobody has"), nor is that of a child of whom they were told that nothing can be read here. Of a version that only a relay brought, a root can still be on its way: the new profile waits for it once it is open, as a restored one does.
 */
async function rootGaps(c: Ctx, snap: Snapshot): Promise<RootGap[]> {
  const record = snap.records.find((r) => r.eventId === c.p.imported) ?? snap.records[snap.records.length - 1]!;
  const guardian = recordRole(record, c.row.person) === 'guardian';
  const children = new Map(record.children.map((x) => [x.pubkey, x.name])), gaps: RootGap[] = [];
  for (const v of record.vaults) {
    const child = children.get(v.pubkey);
    if (v.pubkey !== c.row.person && !(guardian && child !== undefined) || hasRoot(c.p.keys, v.pubkey, v.rootFp) || c.p.unseen?.includes(v.pubkey)) continue;
    const bytes = await c.kc.get(rootKeyName(v.vaultId, v.rootFp));
    const whole = bytes !== null && bytes.length === 32 && rootFingerprint(toHex(bytes)) === v.rootFp;
    bytes?.fill(0);
    if (!whole) gaps.push({ owner: v.pubkey, root: v.rootFp, vaultId: v.vaultId, ...(v.pubkey === c.row.person ? {} : { child: child! }) });
  }
  return gaps;
}

/** NIP-59 gift wrap: how a message to a person lies in the store. */
const KIND_GIFT_WRAP = 1059;

/**
 * The current roots of the children's vaults that only the vaults' configuration names, that aren't here, and that nobody who counts has shown to have (spec 04 §6 "A root nobody stands behind"): no device in use, apart
 * from those this sign-in removes (`leaving`), named it, and no guardian's wrote under it. Where one did, that one has it, and it can still come. A child's device never has a root, only the keys somebody made for it.
 */
async function childrensNobodys(c: Ctx, snap: Snapshot, leaving: readonly string[]): Promise<RootGap[]> {
  const f = F(c), record = snap.records.at(-1)!, { ledger } = snap, guardians = new Set(record.guardians.map((g) => g.pubkey)), gaps: RootGap[] = [];
  if (!guardians.has(c.row.person)) return gaps;
  for (const { pubkey: owner, name: child } of record.children) {
    const entry = record.vaults.find((v) => v.pubkey === owner), root = entry && currentRootOf(snap, entry);
    if (!entry || root === undefined || root === entry.rootFp || hasRoot(c.p.keys, owner, root) || c.p.unseen?.includes(owner) || await f.holdsRoot(entry.vaultId, root)) continue;
    const tiers = new Set(Object.values(entry.tiers)), counts = (d: string): boolean => !leaving.includes(d) && guardians.has(ledger.devices.get(d)?.person ?? '') && !removedHere(ledger, d);
    const wroteUnder = async (fp: string): Promise<boolean> => {
      const { events, parked } = await c.store!.readAll();
      return [...events, ...parked].some((row) => {
        const event = counts(row.author) ? verifySignedEvent(parseWire(row.wire)) : null, tags = event && readFactTags(event);
        return tags !== null && tiers.has(tags.tierId) && readFactHeader(event!.content).epochId.endsWith(`-${fp.slice(0, 8)}`);
      });
    };
    const on = await groundOf(f, snap, entry, { replaced: leaving, wroteUnder });
    if (on !== null && on !== 'wait') gaps.push({ owner, root, vaultId: entry.vaultId, child });
  }
  return gaps;
}

const hasRoot = (roots: readonly VaultRoot[] | undefined, owner: string, root: string): boolean => roots?.some((r) => r.owner === owner && r.root === root) === true;

/** Keeps again what of these roots a message to the person carries that came across from the old profile (05 §5): then only the copy went wrong, and the next try has them. What a relay brought since is the inbox's. */
async function rootsFromMessages(c: Ctx, gaps: readonly { vaultId: string; root: string }[]): Promise<boolean> {
  let found = false;
  for (const row of await c.store!.events()) {
    const wrap = row.kind === KIND_GIFT_WRAP && row.imported ? verifySignedEvent(parseWire(row.wire)) : null;
    if (!wrap?.tags.some((t) => t[0] === 'p' && t[1] === c.row.person)) continue;
    const lock = await ask(c, openRootLock({ wrap, signer: c.proxy! }));
    if (!lock.ok && 'signerError' in lock) return waiting(c);
    if (!lock.ok || !gaps.some((g) => g.vaultId === lock.vaultId && g.root === rootFingerprint(lock.root))) continue;
    await storeRoot(c.kc, lock.vaultId, lock.root);
    found = true;
  }
  return found;
}

/** Whether a root that isn't here was looked for as far as it can be: each relay and the messages to the person were read to the end, or the person agreed to go on without. Without sync there is nowhere to look. */
function lookedFor(c: Ctx, snap: Snapshot): boolean {
  if (snap.records.at(-1)!.storage.mode !== 2) return true;
  const agreed = new Set(c.p.without ?? []), reading = c.reading?.now() ?? null;
  if (!c.unread.every((x) => agreed.has(x))) return false;
  return reading === null || reading.through.length === 0 || (reading.inbox || agreed.has('inbox')) && reading.hidden.every((x) => agreed.has(x));
}

/** The record versions in a store's sealed `records` (the accepted chain, byte for byte, spec 05 §4), as event ids; null when there is none or it will not open. */
async function sealedRecordIds(store: Pick<Store, 'meta'>, keyStore: Parameters<typeof readSealedMeta>[1]): Promise<string[] | null> {
  let text: string | null;
  try {
    text = await readSealedMeta(store, keyStore, META.records);
  } catch {
    return null;
  }
  return text === null ? null : recordIdsOf(text);
}

function recordIdsOf(text: string): string[] {
  let wires: unknown;
  try {
    wires = JSON.parse(text);
  } catch {
    return [];
  }
  const out: string[] = [];
  if (Array.isArray(wires)) {
    for (const w of wires) {
      const ev = typeof w === 'string' ? verifySignedEvent(parseWire(w)) : null;
      if (ev) out.push(ev.id);
    }
  }
  return out;
}

/** What the OLD profile's sealed meta gives a re-key: its record chain's versions, and the read keys of its private calendar follows (`pcal-follow:<follow id>`, plain text by name). */
interface OldMeta {
  versions: string[];
  follows: Map<string, string>;
}

/** The most `pcal-follow:` names read from the old store (the store's page limit); a profile follows nowhere near this many. */
const PCAL_FOLLOW_LIMIT = 8192;

/**
 * What the OLD profile's sealed meta holds that the new profile needs (spec 15 §4: "every ... record version of the old profile must be in the new one"; spec 09 B.8: its private
 * calendar follows' read keys). Read the way `restore` reads them: the signer opens the old profile's meta lock (ONE decrypt; the lock is `{"v":1,"from","ct"}` and holds
 * `{"v":1,"type":"meta","key"}`, spec 05 §4), and the key opens the sealed `records` value of the contents and each sealed `pcal-follow:` value of the old store. A lock or value that does
 * not open gives none (the `family` facts give the chain again, as in `restore`; a follow whose key does not open is followed again by pasting its code); a signer that does not answer waits.
 * The lock is not opened at all when there is neither a chain nor a follow key to read.
 */
async function readOldMeta(c: Ctx, contents: ExportContents<BlobEntries>, oldStore: Store): Promise<OldMeta> {
  const none: OldMeta = { versions: [], follows: new Map() };
  const local = contents.localMeta;
  if (!local) return none;
  const names = (await oldStore.metaNames(PCAL_FOLLOW_META_PREFIX, PCAL_FOLLOW_LIMIT)).names.filter((n) => n.startsWith(PCAL_FOLLOW_META_PREFIX));
  if (local.records === null && names.length === 0) return none;
  let key: Uint8Array | null = null;
  try {
    const lock = JSON.parse(local.lock) as { from?: unknown; ct?: unknown };
    if (typeof lock.from !== 'string' || typeof lock.ct !== 'string') return none;
    const plain = JSON.parse(await ask(c, c.proxy!.nip44.decrypt(lock.from, lock.ct))) as { type?: unknown; key?: unknown };
    if (plain.type !== 'meta' || typeof plain.key !== 'string' || !HEX64.test(plain.key)) return none;
    key = fromHex(plain.key, 32);
    const out: OldMeta = { versions: [], follows: new Map() };
    if (local.records !== null) {
      const ks = memoryKeyStore();
      await ks.put(metaKeyName, key);
      const text = await readSealedMeta({ meta: async (name: string) => (name === META.records ? local.records : null) }, ks, META.records).catch(() => null);
      out.versions = text === null ? [] : recordIdsOf(text);
    }
    const vault = createMetaVault(key, null);
    try {
      for (const name of names) {
        const raw = await oldStore.meta(name);
        if (raw === null) continue;
        try {
          out.follows.set(name.slice(PCAL_FOLLOW_META_PREFIX.length), vault.open(name, raw));
        } catch {
          // A value that does not open under this key is left behind: the follow shows nothing new until its code is pasted again.
        }
      }
    } finally {
      vault.wipe();
    }
    return out;
  } catch (e) {
    const name = nameOf(e);
    if (c.signal.aborted || name === 'AbortError' || name === 'TimeoutError' || name === 'SignerUnavailable' || name === 'SignerRejected') throw e;
    return none;
  } finally {
    key?.fill(0);
  }
}

/** The old profile's private calendar read keys into the new profile's store (spec 09 B.8), under the new meta key. A follow the new store already holds is kept as it is, so a run that comes back writes each once. */
async function carryFollowKeys(c: Ctx, follows: ReadonlyMap<string, string>): Promise<void> {
  for (const [id, value] of follows) {
    if ((await F(c).privateCalendarKeys(id)) !== null) continue;
    if (!(await F(c).setPrivateCalendarKeys(id, value))) return refused(c, 'follow-keys');
  }
}

/** The old database as contents (spec 15 §4: readable without its keys; nothing is written). Task 3b hand-off: the same `person` on every call (the new row's is the old profile's). */
/** The old database's contents (spec 05 §9 Local contents), given to `use` while its store is open, because the blobs are read one at a time as they are iterated. */
async function withOldContents<T>(c: Ctx, use: (contents: LocalContents, oldStore: Store) => Promise<T>): Promise<T> {
  const oldStore = await c.ports.openStore(c.p.oldDevice);
  try {
    let contents: LocalContents;
    try {
      contents = await contentsFromStoreLazily({ store: oldStore, person: c.row.person, familyId: c.row.familyId!, device: c.p.oldDevice });
    } catch (e) {
      if (e instanceof Error && /holds no family/.test(e.message)) return refused(c, 'no-family');
      throw e;
    }
    return await use(contents, oldStore);
  } finally {
    await oldStore.close().catch(() => undefined);
  }
}

/** `importing`: the old database's contents into the new store, root locks opened until none is left (spec 05 §9 Local contents; Task 3b hand-offs). */
async function stepImporting(c: Ctx): Promise<void> {
  const store = c.store!;
  await withOldContents(c, (contents, oldStore) => importOldContents(c, store, contents, oldStore));
}

async function importOldContents(c: Ctx, store: Store, contents: LocalContents, oldStore: Store): Promise<void> {
  // The hash goes down before the import begins: what is imported is fixed, and a changed old database is refused rather than half taken. So does the count of what is left out, which stays what the person is told.
  if (c.p.contentsHash === undefined) {
    // spec 15 §4: nothing is written until the person has answered, so a crash or a reload comes back to the question.
    const left = contents.leftOut.length;
    if (left > MANY_DAMAGED && c.opts.acceptDamaged !== left) return halt({ ok: false, reason: 'many-damaged', count: left });
    await move(c, { step: 'importing', contentsHash: contents.hash, ...(left > 0 ? { damaged: left, heldHash: contents.heldHash } : {}) });
  }
  else if (c.p.contentsHash !== contents.hash) return refused(c, 'old-changed');
  await cp(c, 'after-persist:contents-hash');

  let left = -1;
  let same = 0;
  for (let i = 0; i < RESTORE_CALLS; i++) {
    const r = await ask(c, restore({ contents, signer: c.proxy!, fathom: F(c), store, anchor: c.row.anchor!, familyId: c.row.familyId!, keyStore: c.kc }));
    await cp(c, 'after-restore-call');
    if (!r.ok) {
      if (r.reason === 'waiting-for-signer') return waiting(c);
      // `not-empty`: no restore of these contents is under way, and the store holds events: an earlier run finished (its marker is cleared with the last lock).
      if (r.reason === 'not-empty') break;
      return refused(c, `restore: ${r.reason}`);
    }
    // Task 3b hand-off: every blob in the contents was stored under the hash of its own bytes. A damaged one is already left out of the contents, so one that fails here passed the first look and read wrong since: it refuses.
    if (r.blobs !== contents.blobs.size) return refused(c, 'blob-mismatch');
    if (r.warning === 'no-family-record') return refused(c, 'no-family-record');
    if (r.remainingLocks === 0) break;
    same = r.remainingLocks === left ? same + 1 : 0;
    left = r.remainingLocks;
    if (same >= 2) return refused(c, 'locks-stuck');
  }
  // The old chain's versions are fixed once, before the check, and kept in the progress for the check at the cleaning (which needs no signer). The same one opening of the old meta
  // lock gives the private calendar read keys: they are written to the new store BEFORE `recordVersions` is recorded, so a run that stops between the two comes back to this block and
  // writes the keys it has not (each name once), and a run past it never needs the lock again.
  if (c.p.recordVersions === undefined) {
    const old = await readOldMeta(c, contents, oldStore);
    await carryFollowKeys(c, old.follows);
    await cp(c, 'after-effect:pcal-keys');
    await move(c, { step: 'importing', recordVersions: old.versions });
  }
  const gap = await importGap(c, contents);
  if (gap !== null) return refused(c, gap);
}

/** Whether the ledger counts the device as removed by the identity (spec 02 §4). */
const removedByIdentity = (snap: NonNullable<ReturnType<Fathom['snapshot']>>, device: string): boolean => snap.ledger.devices.get(device)?.by === 'identity';

/**
 * The keys this re-key's recovery replaces (spec 02 §2, 15 §4): the old profile's device key, and, for a restored profile whose recovery had not finished, the device its file came from.
 * Core takes only keys the ledger binds to the person; a restored device that never bound has nothing to remove, so it is not named (it would be refused as `invalid-replaces` on every try).
 */
function replacedKeys(c: Ctx, snap: ReturnType<Fathom['snapshot']>): string[] {
  const bound = (d: string): boolean => snap?.ledger.devices.get(d)?.person === c.row.person;
  const out: string[] = [];
  if (c.p.restoreFrom === undefined || bound(c.p.oldDevice)) out.push(c.p.oldDevice);
  if (c.p.restoreFrom !== undefined && c.p.restoreFrom !== c.p.oldDevice && bound(c.p.restoreFrom)) out.push(c.p.restoreFrom);
  return out;
}

/** Every replaced key is removed by the identity (it is never assumed from the new device being bound). */
const allRemoved = (c: Ctx, snap: NonNullable<ReturnType<Fathom['snapshot']>>): boolean => replacedKeys(c, snap).every((d) => removedByIdentity(snap, d));

/** How long a relay may take before the person is asked, as in a restore (backup.ts `READING_SAID_AFTER_SEC`), and before one they agreed to go on without is left for this run. */
const READ_WITHIN_SEC = 120;
/**
 * The relays are read to the end before anything is asked or signed (spec 02 §2 "The relays are read before the cut"): what the old profile holds ends where it was last open, and only they can show that this
 * device was removed since, or what the devices that go have written. Where that can't be done the person is asked, if any other device could go. Returns those that weren't read.
 */
async function readFirst(c: Ctx): Promise<string[]> {
  const person = c.row.person, snap = F(c).snapshot(), clock = c.ports.clock;
  if (snap?.records.at(-1)?.storage.mode !== 2 || snap.ledger.devices.get(c.device.pubkey)?.person === person || c.moves >= MOVES) return c.unread;
  const reading = (c.reading ??= readRelays({ fathom: F(c), keyStore: c.kc, device: c.device.pubkey, connected: () => c.signer !== null }, c.ports)), begun = clock.nowSeconds();
  for (;;) {
    if (c.signal.aborted) return waiting(c);
    const without = c.p.without ?? [], sec = reading.able() ? clock.nowSeconds() - begun : Infinity;
    // One the person agreed to go on without gets a pass all the same: it may answer by now.
    if (without.length > 0 && reading.passes() === 0 && sec < READ_WITHIN_SEC) { await ask(c, reading.next()); continue; }
    // What is missing is counted for each device where it is asked about, not here.
    const wait = await readBeforeCut({ restoreReading: () => reading.now() }, hostOf(c), c.ports, { from: c.p.oldDevice, label: '', platform: '', without, missing: Number.MAX_SAFE_INTEGER, unsure: true, ...(c.p.gone ? { gone: c.p.gone } : {}) }, { sec, passes: reading.passes() });
    if (wait?.status === 'waiting') { await ask(c, reading.next()); continue; }
    const found = wait?.status === 'refused' ? readRestoreWait(wait.detail) : null, relays = found?.kind === 'relays' ? found.relays : [];
    if (relays.length > 0) {
      if (relays.every((x) => c.opts.acceptUnread?.includes(x))) { await move(c, { step: 'recovering', without: [...new Set([...without, ...relays])] }); continue; }
      const at = F(c).snapshot()!, mine = [c.p.oldDevice, ...(c.p.restoreFrom !== undefined ? [c.p.restoreFrom] : [])], here = new Set((await c.ports.db.profiles()).map((p) => p.device));
      // A root that isn't here may be on that relay, and it isn't asked about before the person has agreed to do without it.
      if ((await rootGaps(c, at)).length > 0 || (await childrensNobodys(c, at, [...mine, ...(c.p.gone ?? [])])).length > 0 || mine.length > 1 || otherLiveDevices(at, person, [...mine, c.device.pubkey]).length > 0 || childDevicesBoundBy(at, mine, here).length > 0 || await nobodysRoot(hostOf(c), at, [...mine, ...(c.p.gone ?? [])]) !== null) return halt({ ok: false, reason: 'relays', step: c.p.step, relays, ...(found?.kind === 'relays' && found.part ? { part: true as const } : {}) });
    }
    const through = reading.now()?.through ?? [];
    c.blind = through.length === 0;
    return (c.unread = [...new Set([...relays, ...without])].filter((x) => x !== 'inbox' && !through.includes(x)));
  }
}

/**
 * `recovering`: the closing batch, the identity's removal of the OLD device key (named to `recover`, so it goes whether or not the record lists it, spec 02 §2 "Recovery
 * also removes the key it replaces") and, for a restored profile that had not finished its recovery, of the device the file came from, self-binding, until it returns ok; then the
 * record version that lists the new device (managing guardian only).
 */
async function stepRecovering(c: Ctx): Promise<void> {
  const person = c.row.person;
  const unread = await readFirst(c);
  const before = F(c).snapshot(), deleted = await c.store!.deletedRows();
  /** How many items of a device can't be kept when it goes (spec 03 §3), and how many the person was told of. A yes covers what was said, so more than that is asked about again. */
  const lost = (d: string): number => { const of = before?.ledger.devices.get(d)?.person; return before === null || of === undefined ? 0 : cannotKeep(before, deleted, d, of); }, toldHidden = (d: string): number => c.p.toldHidden?.find((x) => x.device === d)?.count ?? 0;
  const told = (ds: readonly string[]): Pick<RekeyProgress, 'toldHidden'> => { const now = [...(c.p.toldHidden ?? []).filter((x) => !ds.includes(x.device)), ...ds.map((device) => ({ device, count: lost(device) })).filter((x) => x.count > 0)]; return now.length > 0 || c.p.toldHidden ? { toldHidden: now } : {}; };
  // spec 02 §2 "A guardian's recovery also removes the child devices the replaced device set up": the child devices bound by a replaced key and held by no profile on this
  // device. A re-key of a forgotten lock replaces THIS device's key, and the child profiles it made go on living here (their escrow is kept again below), so they are not named;
  // the devices of a lost device an unfinished restore came from are.
  const own = replacedKeys(c, before);
  // spec 15 §3 "Family flows under way": a child device whose set-up is under way (its `device` fact is written, its profile not yet made) is kept, never removed by the recovery.
  const here = new Set((await c.ports.db.profiles()).map((p) => p.device));
  for (const d of settingUpDevices(await oldFlows(c))) here.add(d);
  const except = [c.p.oldDevice, c.device.pubkey, ...(c.p.restoreFrom !== undefined ? [c.p.restoreFrom] : [])];
  const open = before !== null && before.ledger.devices.get(c.device.pubkey)?.person !== person;
  // With those the recovery named itself: it removes a device that only removed itself as well, so that one is asked about like any other the record lists.
  const inRecord = before?.records.at(-1)?.devices[person] ?? [], others = open ? otherLiveDevices(before, person, except) : [];
  if (open) for (const d of c.named) if (!except.includes(d) && !others.some((o) => o.device === d) && (before.ledger.devices.get(d)?.person ?? person) === person) others.push({ device: d, listed: inRecord.includes(d) });
  const bound = (d: string): boolean => before?.ledger.devices.get(d)?.person === person;
  // spec 02 §2 "Another device": the recovery would remove it. One that the record lists and that counts here is asked about, by itself. One the record doesn't list, or that nothing binds here, is told below.
  const listed = others.filter((d) => d.listed && bound(d.device)).map((d) => d.device), agreed = c.p.gone ?? [];
  // Never where this very device was removed: then the other one is most likely the one in use, and a yes would remove it. A removal that isn't in force yet counts too, whoever signed it, and so does one that
  // came after a yes: here it is better to refuse once too often. The way back is on the other device (15 §1).
  const removed = before !== null && removalNamedDevices(before.ledger).has(c.p.oldDevice);
  if (listed.length > 0 && removed) return refused(c, 'removed-here');
  const noted = c.p.restoreFrom === undefined ? null : readRecoverNote(await c.ports.db.setting(restoreRecoverKey(c.id))), said = noted === 'corrupt' ? null : noted;
  // spec 02 §2 "Two adults without sync": by now the newest record is known. First of all, since somebody may give the attempt up for it. What they said in a restore this re-key takes over stands.
  const apart = open && !c.p.apart && !said?.apart ? apartFrom(before.records.at(-1)!, person) : null;
  if (apart !== null) {
    if (c.opts.acceptApart !== true) return halt({ ok: false, reason: 'apart', step: c.p.step, ...apart });
    await move(c, { step: 'recovering', apart: true });
  }
  const next = listed.find((d) => !agreed.includes(d) || lost(d) > toldHidden(d));
  if (next !== undefined) {
    // What would show that this device was removed can be on the relays alone: where none was read, only a yes to the question that says so counts.
    if (c.opts.goneDevice?.device === next && (!c.blind || unread.length === 0 || c.opts.goneDevice.unread === true) && lost(next) <= (c.opts.goneDevice.hidden ?? 0)) { await move(c, { step: 'recovering', gone: [...new Set([...agreed, next])], ...told([next]) }); return stepRecovering(c); }
    const record = before!.records.at(-1)!, theirs = new Set((record.storage.mode === 2 ? [] : childDevicesBoundBy(before, [next], here)).map((d) => before!.ledger.devices.get(d)!.person)), hidden = lost(next);
    return halt({ ok: false, reason: 'own-device', step: c.p.step, device: next, label: addedAs(before!, person, next), children: record.children.filter((k) => theirs.has(k.pubkey) && k.links.some((l) => l.guardian === person)).map((k) => k.name), ...(hidden > 0 ? { hidden } : {}), ...(unread.length > 0 ? { unread } : {}) });
  }
  const unsure = others.map((d) => d.device).filter((d) => !listed.includes(d)), gone = [...new Set([...(c.p.added ?? []), ...unsure])], leaving = [...new Set([...own, ...agreed.filter(bound), ...gone.filter(bound)])];
  // spec 02 §2: with relays a child's device can be the child's own phone, so the person is asked about each. What they said in a restore this re-key takes over stands.
  if (said?.keys !== undefined && c.p.keys === undefined) await move(c, { step: 'recovering', keys: [{ owner: person, root: said.keys }] });
  // spec 02 §2 "A child's device that can't be seen yet": said once of each child, before the questions about those that can be seen.
  const toldOf = new Set([...(said?.unseen ?? []), ...(c.p.unseen ?? [])]), dark = open ? unreadChildren(before, leaving).filter((k) => !toldOf.has(k.pubkey)) : [];
  // Nothing is asked about a root where only the copy went wrong, here and below: that is put right, and the next try goes on from there.
  const copyMended = async (): Promise<boolean> => { const gaps = [...await rootGaps(c, before!), ...await childrensNobodys(c, before!, leaving)]; return gaps.length > 0 && rootsFromMessages(c, gaps); };
  if (dark.length > 0 && await copyMended()) return refused(c, 'missing-root');
  if (dark.some((k) => !c.opts.acceptUnseen?.includes(k.pubkey))) return halt({ ok: false, reason: 'unseen', step: c.p.step, children: dark.map((k) => k.pubkey), names: dark.map((k) => k.name) });
  if (toldOf.size + dark.length > (c.p.unseen?.length ?? 0)) await move(c, { step: 'recovering', unseen: [...toldOf, ...dark.map((k) => k.pubkey)] });
  let kidsKept = [...new Set([...(said?.kidsKept ?? []), ...(c.p.kidsKept ?? [])])], kidsGone = [...new Set([...(said?.kidsGone ?? []), ...(c.p.kidsGone ?? [])])];
  const relays = before?.records.at(-1)?.storage.mode === 2, left = () => (before === null ? null : childrenLeft(before, person, leaving, here, { kept: kidsKept, gone: kidsGone.filter((d) => !relays || lost(d) <= toldHidden(d)) }, UNLISTED_NAMED));
  let kids = left();
  if (kids !== null && before !== null && before.ledger.devices.get(c.device.pubkey)?.person !== person) {
    const answer = c.opts.childAnswer;
    if (answer && kids.ask.includes(answer.device) && !(answer.remove && lost(answer.device) > (answer.hidden ?? 0))) {
      if (answer.remove) kidsGone = [...new Set([...kidsGone, answer.device])]; else kidsKept = [...kidsKept, answer.device];
      await move(c, { step: 'recovering', ...(kidsKept.length > 0 ? { kidsKept } : {}), ...(kidsGone.length > 0 ? { kidsGone } : {}), ...(answer.remove ? told([answer.device]) : {}) });
      kids = left()!;
    }
    const next = kids.ask[0];
    if (next !== undefined) {
      const { name: label, child: name } = namedKid(before, next), hidden = lost(next);
      return halt({ ok: false, reason: 'child-device', step: c.p.step, device: next, label, name, here: before.ledger.facts.get(before.ledger.devices.get(next)!.bindingFactId)?.author === c.p.oldDevice, ...(hidden > 0 ? { hidden } : {}), ...(unread.length > 0 ? { unread: true as const } : {}) });
    }
  }
  const goes = kids?.goes ?? [], tell = kids?.tell ?? [];
  const args = { label: c.opts.deviceLabel ?? 'This device', platform: c.opts.platform ?? 'web', replaces: [...leaving, ...goes], asked: [...except, ...agreed, ...gone], leaves: (kids?.all ?? []).filter((d) => !goes.includes(d)) };
  // Every re-key run is a person's press (Begin, Continue, Try again: ui/backup/rekey-flow.svelte.ts), and this profile's core is not the session's, which the
  // signer task re-arms: a refusal from an earlier run is asked again here, with templates built anew (03 §3; review G1-01).
  await ask(c, F(c).retryRefusedSigning(c.proxy!, true));
  const unsigned = async (saved: boolean): Promise<void> => {
    const why = await ask(c, signStaying(F(c), c.p.stay ?? [], person, c.proxy!, saved));
    if (why === 'waiting-for-signer') return waiting(c);
    if (why !== null) return refused(c, why === 'signer-refused' ? why : 'removal-not-signed');
  };
  if (before && before.ledger.devices.get(c.device.pubkey)?.person !== person) {
    // spec 02 §4: what the replaced devices had removed stays removed. The person is told first, then it is signed and kept before the recovery asks for anything.
    const { now, question } = stayingRemoved(before, args.replaces, person, c.device.pubkey, { stay: c.p.stay ?? [], hidden: c.p.hidden ?? 0 }), yes = c.opts.acceptStay;
    // As a restore does (backup.ts `UNLISTED_NAMED`): once the number of the rest was told, one that turns up after that goes with them.
    const named = c.p.added ?? [], /* A yes from before this device's own removal was known doesn't count: all of them are named again. */ warn = removed && c.p.removedSaid !== true && unsure.length > 0, fresh = warn ? unsure : named.length > UNLISTED_NAMED ? [] : unsure.filter((d) => !named.includes(d) || lost(d) > toldHidden(d)), lostHere = relays ? [...fresh, ...tell].reduce((sum, d) => sum + lost(d), 0) : 0;
    if ((question !== null || fresh.length > 0 || tell.length > 0) && !(yes && (question === null || question.hidden <= yes.hidden && question.names.every((d) => yes.devices.includes(d.device))) && [...fresh, ...tell].every((d) => yes.devices.includes(d)) && lostHere <= (yes.lost ?? 0) && (!warn || yes.removedHere === true))) {
      const more = fresh.slice(UNLISTED_NAMED);
      return halt({ ok: false, reason: 'stay-removed', step: c.p.step, stay: question?.names ?? [], hidden: question?.hidden ?? 0, ...(fresh.length > 0 ? { added: fresh.slice(0, UNLISTED_NAMED).map((device) => ({ name: addedAs(before, person, device), device })) } : {}), ...(more.length > 0 ? { more } : {}), ...(tell.length > 0 ? { kids: kidsNamed(before, tell, kids!.lived) } : {}), ...(lostHere > 0 ? { lost: lostHere } : {}), ...(removed && fresh.length > 0 ? { removedHere: true as const } : {}) });
    }
    kidsGone = [...new Set([...kidsGone, ...tell])];
    if (warn || JSON.stringify([now.stay, now.hidden, gone, kidsGone]) !== JSON.stringify([c.p.stay ?? [], c.p.hidden ?? 0, c.p.added ?? [], c.p.kidsGone ?? []])) await move(c, { step: 'recovering', stay: now.stay, hidden: now.hidden, ...(gone.length > 0 ? { added: gone } : {}), ...(kidsGone.length > 0 ? { kidsGone } : {}), ...told([...fresh, ...tell]), ...(warn ? { removedSaid: true as const } : {}) });
    // spec 02 §2 "A root nobody has": by now it is known which of the person's devices go, so none that may have that root is left. Asked as a restore asks it, and before the first signature.
    if (await copyMended()) return refused(c, 'missing-root');
    // A child's is asked about in the same question: one that the record names, or its vault's current one that nobody has. One of their own vault with no older root here isn't: nothing could be signed under any.
    const none = await nobodysRoot(hostOf(c), before, leaving), roots = [
      ...(none !== null && !hasRoot(c.p.keys, person, none.root) ? [{ owner: person, root: none.root }] : []),
      ...[...await rootGaps(c, before), ...await childrensNobodys(c, before, leaving)].filter((g) => g.owner !== person).map(({ owner, root, child }) => ({ owner, root, ...(child === undefined ? {} : { child }) }))];
    if (roots.length > 0) {
      if (!lookedFor(c, before)) return refused(c, 'missing-root');
      if (!roots.every((r) => hasRoot(c.opts.acceptKeys, r.owner, r.root))) return halt({ ok: false, reason: 'keys', step: c.p.step, roots, ...(relays ? {} : { noSync: true as const }) });
      await move(c, { step: 'recovering', keys: [...(c.p.keys ?? []), ...roots.map(({ owner, root }) => ({ owner, root }))] });
    }
    // The old profile goes only where every other root is here (spec 15 §4), and from the first signature on there is no way back to it.
    if ((await rootGaps(c, before)).length > 0) return refused(c, 'missing-root');
    await unsigned(false);
    // Kept before the save that removes the old devices, with what a restore on the old profile had kept: any other child's device that one of them turns out to have set up is asked about, and gets nothing from here
    // until then. The profiles on this device are known: what it replaces set them up, and they stay.
    const key = restoreSeenKey(c.id), { db } = c.ports, had = readSeenKids(await db.setting(key)) ?? readSeenKids(await db.setting(restoreSeenKey(c.p.oldId))), seen = seenToo(had, { makers: leaving, known: [...staysInUse(before, person, kids!), ...here] });
    await db.putSetting(key, JSON.stringify(seen));
    F(c).holdUnseen(seen);
  }
  // Worked out anew each time, as in a restore: the root can have come, or a device in use can have shown that it has it.
  const agreedOwn = c.p.keys?.some((r) => r.owner === person) === true, none = agreedOwn ? await nobodysRoot(hostOf(c), F(c).snapshot()!, leaving) : null, under = none !== null && hasRoot(c.p.keys, person, none.root) ? none.under : undefined;
  let r = await ask(c, F(c).recover(c.proxy!, { ...args, ...(c.p.stay && c.p.stay.length > 0 ? { stay: c.p.stay.map((d) => d.device) } : {}), ...(under === undefined ? {} : { under }) }));
  // A restored profile that had never bound, with no other device listed or named: this is the person's first device (02 §2 case 1), which binds itself.
  if (!r.ok && r.reason === 'nothing-to-recover' && c.p.restoreFrom !== undefined) {
    const s = await ask(c, F(c).selfBind({ label: args.label, platform: args.platform }));
    r = s.ok || s.reason === 'already-bound' ? { ok: true, removed: [] } : { ok: false, reason: s.reason, ...(s.final === true ? { final: true as const } : {}) };
  }
  if (r.ok) {
    const snap = F(c).snapshot();
    if (snap?.ledger.devices.get(c.device.pubkey)?.person !== person) return refused(c, 'not-bound');
    // The replaced keys are removed by the identity (spec 02 §2, 15 §4); never assumed from the bound new one.
    if (!allRemoved(c, snap) || agreed.some((d) => snap.ledger.devices.get(d)?.person === person && !removedByIdentity(snap, d))) return refused(c, 'old-not-removed');
    await cp(c, 'after-recovered');
    if (r.willCut !== undefined && r.willCut.length > 0 && c.p.willCut === undefined) await move(c, { step: 'recovering', willCut: r.willCut });
    // This device can save in the vaults now, so those removals are stored where every phone can read them.
    await unsigned(true);
    await listNewDevice(c, replacedKeys(c, snap), agreedOwn);
    // The recovery a restore had left to do is done by this one: its note is not needed any more.
    if (c.p.restoreFrom !== undefined) await c.ports.db.putSetting(restoreRecoverKey(c.id), null);
    return;
  }
  // One that turned up since the look above: it is told, or refuses, before anything more is signed.
  if (r.unasked) {
    // Once for each: one named again was asked about in vain, and going round for it would never end.
    if (r.unasked.every((d) => c.named.has(d))) return refused(c, 'recover: unasked');
    for (const d of r.unasked) c.named.add(d);
    return stepRecovering(c);
  }
  // spec 02 §2 "The cut moves on": more of what goes came in while My Signet was asked, so it is covered first.
  if (r.moved && c.moves < 2 * MOVES) {
    if (++c.moves === MOVES) await c.reading?.close();
    return stepRecovering(c);
  }
  if (r.reason === 'waiting-for-signer') return waiting(c);
  if (r.reason === 'signer-refused') return halt({ ok: false, reason: 'refused', step: c.p.step, detail: 'signer-refused' });
  // spec 02 §2 "never looping silently": a result core marks `final` (`stuck:*`, `cut-mismatch`, `child-tier-missing`) will not change by itself; the screen shows the reason and the person asks again.
  return halt({ ok: false, reason: 'refused', step: c.p.step, detail: `recover: ${r.reason}`, ...(r.final === true ? { final: true as const } : {}) });
}

/**
 * spec 02 §2: the managing guardian signs the record version that lists the new device, keeping the replaced key listed as removed (01 §3), as the last step of the
 * recovery; the recovery itself is the confirmation. Any other member's new device is listed by the managing guardian's profile (list-device.ts). The signed template is
 * kept sealed in the new KeyStore before the signer is asked, so a stop in between signs the same event.
 */
async function listNewDevice(c: Ctx, keep: readonly string[], rootFirst: boolean): Promise<void> {
  const person = c.row.person;
  const record = F(c).snapshot()?.records.at(-1);
  if (!record) return refused(c, 'no-family-record');
  if (record.managing !== person) return;
  if ((record.devices[person] ?? []).includes(c.device.pubkey)) {
    await c.kc.delete(REKEY_LIST_NAME);
    return;
  }
  const host = hostOf(c);
  // That version is written in this person's own vault: where its newest root is one they went on without, the next one comes first, as in a restore (spec 02 §2).
  const first = rootFirst ? await ask(c, nextRootFirst(host, { clock: c.ports.clock, rng: c.ports.rng, ...(c.ports.onError ? { onError: c.ports.onError } : {}) }, c.signal)) : null;
  if (first !== null) return first.status === 'refused' ? refused(c, first.detail ?? 'refused') : waiting(c);
  const slot = await sealedSlot(c.kc, REKEY_LIST_NAME);
  try {
    await signAndSaveVersion(host, c.ports, c.signal, slot, (prev, rec) => listingContent(prev, rec, person, c.device.pubkey, keep), 'rekey-list');
  } catch (e) {
    if (e instanceof Stop) {
      const o = e.outcome;
      return o.status === 'waiting' ? waiting(c) : refused(c, o.status === 'refused' ? (o.detail ?? 'refused') : 'refused');
    }
    throw e;
  }
  await slot.clear();
}

/** `exchanging`: carry the rows the old profile had not taken, publish this profile's own facts, and replay to every other profile (spec 05 §4). */
async function stepExchanging(c: Ctx): Promise<void> {
  const { db } = c.ports;
  const fathom = F(c);
  const store = c.store!;
  // Rows the old profile had not taken (its cursor is behind the head) would be skipped: this profile's cursor starts at the head. They are held for it and judged as
  // any held row is, by the accepted record (05 §4). The old row's cursor pins them in the exchange until the old row goes.
  const old = await db.profile(c.p.oldId);
  if (old && c.p.carried !== true) {
    const seqs = new Set(await db.held(old.id));
    for (let after = old.cursor; ; ) {
      const rows = await db.after(after, 200, CHUNK_BYTES);
      if (rows.length === 0) break;
      for (const r of rows) if (r.seq <= c.row.cursor && r.by !== old.id && (r.to === undefined || r.to === old.id)) seqs.add(r.seq);
      after = rows[rows.length - 1]!.seq;
    }
    if (seqs.size > 0) await db.advance(c.id, { hold: [...seqs].sort((a, b) => a - b) });
    await move(c, { step: 'exchanging', carried: true });
  }
  await cp(c, 'after-effect:carried');
  // The facts this profile authored while recovering (its `device` fact, the closing batch carrier, the removal): appended with `published` moving in one transaction.
  const fresh = (): Promise<ProfileRow> => db.profile(c.id).then((r) => r!);
  await publishOwn(db, await fresh(), fathom, store);
  await cp(c, 'after-effect:published');
  await takeFor(db, await fresh(), fathom);
  await cp(c, 'after-effect:taken');
  for (const target of (await db.profiles()).filter((p) => p.id !== c.id && p.id !== c.p.oldId)) {
    // An earlier replay to this target (from the old profile) is not this one: its marker says `done` and would send nothing (05 §4 "records when it has finished").
    const m = await replayState(db, target.id);
    // Another profile's replay still running to this target is not ours to replace: its own source finishes it (a `done` marker we would write would end it early).
    if (m?.state === 'running' && m.source !== c.id && m.source !== c.p.oldId) continue;
    if (m !== null && m.source !== c.id) await db.putSetting(replayKey(target.id), null);
    let r = await replayTo(db, { target, source: await fresh(), sourceFathom: fathom, sourceStore: store });
    for (let i = 0; !r.ok && r.reason === 'source-behind' && i < 3; i++) r = await replayTo(db, { target, source: await fresh(), sourceFathom: fathom, sourceStore: store });
    if (!r.ok) {
      // 05 §4: a replay comes from a guardian or the target's own person. A target this person cannot serve is left to its own sources.
      if (r.reason === 'not-a-source') continue;
      if (r.reason === 'read-only' || r.reason === 'source-behind') return waiting(c);
      return refused(c, `replay: ${r.reason}`);
    }
    await cp(c, 'after-effect:replayed');
  }
}

/** The child profiles whose keys the managing guardian keeps (spec 15 §3): those on this device whose person the accepted record lists as a child. */
async function escrowChildren(c: Ctx): Promise<{ record: FamilyRecord; children: ProfileRow[] } | null> {
  const snap = F(c).snapshot(), record = snap?.records.at(-1) ?? null;
  if (!snap || !record || record.managing !== c.row.person || recordRole(record, c.row.person) !== 'guardian') return null;
  const children = (await c.ports.db.profiles()).filter((p) => p.role === 'child' && recordRole(record, p.person) === 'child' && !unlistedChildProfile(snap, p)); // what a given-up add left needs no key
  return { record, children };
}

/** `escrowing`: a managing guardian opens each child profile with its PIN (asked once) or in grace mode and keeps its key again (spec 15 §3, 15 §4). */
async function stepEscrowing(c: Ctx): Promise<void> {
  const found = await escrowChildren(c);
  if (found === null) return;
  const handled = (id: string): boolean => (c.p.escrowed ?? []).includes(id) || (c.p.skipped ?? []).some((s) => s.id === id);
  if (found.children.every((ch) => handled(ch.id))) return;
  await ensureGuardianLock(c);
  for (const child of found.children) {
    if (handled(child.id)) continue;
    const escrowed = c.p.escrowed ?? [];
    const skipped = c.p.skipped ?? [];
    // Kept by an earlier pass of this step (a crash before it was written down).
    const have = await c.kc.get(childProfileKeyName(child.id));
    if (have !== null) {
      have.fill(0);
      await move(c, { step: 'escrowing', escrowed: [...escrowed, child.id] });
      continue;
    }
    const r = await escrowChild(c, child);
    await cp(c, 'after-effect:escrowed-child');
    if (r === 'done') await move(c, { step: 'escrowing', escrowed: [...escrowed, child.id] });
    else await move(c, { step: 'escrowing', skipped: [...skipped, { id: child.id, why: r }] });
  }
}

// ---- family flows under way (spec 15 §3 "Family flows under way") --------------------------------------------------------------------------------

/** The flows the old profile had under way. A value that cannot be read was shown with a warning at the start and set aside (`go`), so it is `[]` here (spec 15 §3). */
async function oldFlows(c: Ctx): Promise<MakingFlow[]> {
  return (await readFamilyMaking(c.ports.db, c.p.oldId)) ?? [];
}

/** What became of a child profile part the record lists: carried on (`flow`), or left as it is, with no key kept for it (`left`; "Set up again" mends it, 15 §3). A listed part is never undone. */
type ChildPart = { flow: MakingFlow } | 'left';

/**
 * A child profile that no flow can finish any more. Without a registry row its KeyStore is burned (it was made in grace mode and nothing but the flow's escrow ever held a copy of its
 * key); a repeat after a crash finds it gone. With one it is kept, and marked where the family does not know it.
 */
async function undoChildProfile(c: Ctx, profile: string | null): Promise<'undone' | 'kept'> {
  if (profile === null) return 'undone';
  // Its row was made once a record had listed the child, and that record has been replaced: the child can have written in it, so it stays, marked as a given-up add leaves one (01 §5).
  // One whose device the family knows from its `device` fact is an ordinary profile, and gets no mark.
  const row = await c.ports.db.profile(profile), snap = F(c).snapshot();
  if (row !== null) {
    if (snap !== null && unlistedChildProfile(snap, { ...row, unlisted: true })) await updateProfile(c.ports.db, profile, { unlisted: true });
    return 'kept';
  }
  try {
    await c.ports.keyStoreFor(profile).destroy();
  } catch (e) {
    if (nameOf(e) !== 'Destroyed') throw e;
  }
  return 'undone';
}

/**
 * The child profile part of a flow the record already lists a device for (spec 15 §3 "Family flows under way": always finished, never undone): its key is kept again in this profile's
 * KeyStore (grace mode: nothing else ever held a PIN), and its sealed progress is written at the state the evidence shows, for the new profile's open to finish (`runChildProfile`, which
 * checks what exists at every step). Where the key cannot be kept, the row is made and the child is reported as one whose key was not kept (`left`).
 */
async function resumeChildProfile(c: Ctx, a: { profile: string; child: string; device: string; name: string }): Promise<ChildPart> {
  const { db } = c.ports;
  const row = await db.profile(a.profile);
  const have = await c.kc.get(childProfileKeyName(a.profile));
  if (have !== null) have.fill(0);
  else if (row !== null) return 'left'; // a profile that exists whose key could not be kept (a PIN nobody gave): reported as not kept, "Set up again" mends it (15 §3)
  else {
    await ensureGuardianLock(c); // spec 15 §3: the guardian's lock comes before any child key is kept
    const kept = await escrowChildProfile(c.ports, c.kc, a.profile, null);
    await cp(c, 'after-effect:family-escrow');
    if (kept !== 'done') {
      // spec 15 §3 "Family flows under way": a flow whose child device the record lists is always finished, never undone, so the device's key is not burned. What cannot be done is the key kept here:
      // the profile's row is made (so the picker has it and "Set up again" can mend it) and the child is reported with the others whose key could not be kept.
      const why: SkippedWhy = kept === 'wrong-pin' ? 'unknown-pin' : 'key-lost';
      const skipped = c.p.skipped ?? [];
      if (!skipped.some((x) => x.id === a.profile)) await move(c, { step: 'escrowing', skipped: [...skipped, { id: a.profile, why }] });
      const rec = F(c).snapshot()?.records.at(-1);
      const member = rec?.children.find((m) => m.pubkey === a.child);
      if (!rec || !member) return refused(c, 'no-family-record');
      await createProfile(db, { rng: c.ports.rng, clock: c.ports.clock }, { id: a.profile, person: a.child, device: a.device, role: 'child', name: member.name, colour: member.colour, lock: why === 'unknown-pin' ? 'pin' : 'none', setup: null, familyId: rec.familyId, anchor: rec.managing, ...vaultFor(rec, a.child) });
      return 'left';
    }
  }
  const state = row !== null ? 'rowed' : 'listed';
  if ((await readChildProfileProgress(c.kc, a.profile)) === null) {
    const fields = F(c).snapshot()?.model.items.get(itemKey(a.child, deviceItemId(a.device), 'device'))?.result.state?.fields;
    const label = typeof fields?.['label'] === 'string' ? fields['label'] : a.name.slice(0, 64); // the child profile's label is the child's name (child-profile.ts), not this guardian device's
    const platform = typeof fields?.['platform'] === 'string' ? fields['platform'] : (c.opts.platform ?? 'web');
    const progress: ChildProfileProgress = { v: 1, state, profileId: a.profile, child: a.child, label, platform, device: a.device, confirmed: true, record: null };
    await writeChildProfileProgress(c.kc, progress);
  }
  return { flow: { kind: 'child-profile', step: state, vault: null, child: a.child, profile: a.profile, device: a.device, alone: true } };
}

/**
 * `escrowing`, after the children's keys: the add-a-child and child-profile flows the old profile had under way, read from its plain device setting `family-making:<old id>` (the
 * sealed progress needs the old KeyStore, which is never opened), are finished or cleanly undone, deciding by what the accepted record and the recovered roots show, not by the
 * step the setting names (every flow checks what exists, 01 §4):
 *  - the record lists the child's vault (or, for a child profile, the child's device): the flow is carried on. What the add-a-child still had to do is done now from the record and
 *    the roots (`finishChild`: root locks to every guardian and the child, `vault.config`, the child's `device` fact, the exchange), and a child profile that was part of it is left
 *    for this profile's open to finish: its key is kept again here and its sealed progress is written (`runChildProfile` makes the row, the epoch keys and the replay);
 *    A flow whose device or vault the record lists is always finished, never undone: where a child profile's key cannot be kept, its row is made and the child is reported ("Set up again");
 *  - otherwise nothing of it reached the family: a child profile that has a row stays, and is counted as kept; one without has its KeyStore, if one was made, burned; and the flow ends (a vault with no record entry settles as stale on
 *    restore, 05 §9).
 * The result is the new profile's own `family-making` setting. A refusal or a wait stops the step; a repeat decides the same way.
 */
async function stepFamilyFlows(c: Ctx): Promise<void> {
  const { db } = c.ports;
  const flows = await oldFlows(c);
  if (flows.length === 0) return;
  const snap = F(c).snapshot();
  const record = snap?.records.at(-1);
  if (!snap || !record) return refused(c, 'no-family-record');
  const out: MakingFlow[] = [];
  let resumed = 0;
  let undone = 0;
  let kept = 0;
  // An add-a-child that reached its child profile has both flows in the setting; the profile is dealt with once.
  const handled = new Set<string>();
  /** Each profile is counted once, as undone or as kept. An add with no profile is undone. */
  const undo = async (profile: string | null): Promise<void> => {
    if (profile !== null) handled.add(profile);
    if ((await undoChildProfile(c, profile)) === 'kept') kept++;
    else undone++;
  };
  const count = (part: ChildPart): void => {
    if (part !== 'left') {
      resumed++;
      out.push(part.flow);
    }
  };
  // Set-ups-again whose old profile is gone already: the new one is all that is left to make. (With the old one still here, nothing is lost: the guardian starts it again.)
  const agains: MakingFlow[] = [];
  for (const f of flows) if (f.kind === 'remove-child' && f.again !== undefined && f.profile !== null && (await db.profile(f.profile)) === null) agains.push(f);
  try {
    for (const f of flows) {
      if (f.kind === 'add-child') {
        const entry = f.vault === null ? undefined : record.vaults.find((v) => v.vaultId === f.vault);
        const member = entry === undefined ? undefined : record.children.find((m) => m.pubkey === entry.pubkey);
        if (entry === undefined || member === undefined) {
          await undo(f.profile);
          continue;
        }
        const listed = f.profile !== null && f.device !== null && (record.devices[member.pubkey] ?? []).includes(f.device);
        const now = F(c).snapshot()!;
        await finishChild({
          db,
          clock: c.ports.clock,
          profile: (await db.profile(c.id))!,
          fathom: F(c),
          store: c.store!,
          ks: c.kc,
          snap: now,
          rec: record,
          vaultId: entry.vaultId,
          child: member.pubkey,
          device: listed ? f.device : null,
          deviceFact: listed ? { label: member.name.slice(0, 64), platform: c.opts.platform ?? 'web' } : null, // the child profile's label, not the guardian device's
        });
        await cp(c, 'after-effect:family-finished');
        resumed++;
        if (listed) {
          handled.add(f.profile!);
          const part = await resumeChildProfile(c, { profile: f.profile!, child: member.pubkey, device: f.device!, name: member.name });
          if (typeof part !== 'string') out.push(part.flow);
        } else {
          // The vault part is finished (counted above); a profile part the record does not list never reached the family and is undone, and reported as such.
          if (f.profile !== null) await undo(f.profile);
        }
      } else if (f.kind === 'child-profile') {
        if (f.profile !== null && handled.has(f.profile)) continue;
        const member = f.child === null ? undefined : record.children.find((m) => m.pubkey === f.child);
        const listed = member !== undefined && f.device !== null && f.profile !== null && (record.devices[member.pubkey] ?? []).includes(f.device);
        if (!listed) {
          if (agains.some((a) => a.again === f.profile)) continue; // made anew, undone or kept below
          await undo(f.profile);
          continue;
        }
        handled.add(f.profile!);
        count(await resumeChildProfile(c, { profile: f.profile!, child: member!.pubkey, device: f.device!, name: member!.name }));
      }
      // Any other removal under way (`remove-child`) is not carried: its sealed progress was in the old KeyStore, and the profile it was removing is still here, so the guardian starts it again.
    }
    for (const f of agains) {
      const member = record.children.find((m) => m.pubkey === f.child);
      if (handled.has(f.again!)) continue;
      const keyed = flows.some((x) => x.kind === 'child-profile' && x.profile === f.again);
      // Not made anew: the child is not in the family, or has a profile here already, which can be the new one itself. What was begun is undone, or kept and marked, as for any other flow.
      if (member === undefined || (await profileOf(db, snap, member.pubkey)) !== null) {
        if (keyed) await undo(f.again!);
        continue;
      }
      // Keys made for the new profile are under the old escrow, which is never opened: they go, and the request begins again with an id of its own.
      if (keyed) await undoChildProfile(c, f.again!);
      await ensureGuardianLock(c);
      const id = keyed ? newId(c.ports.rng) : f.again!;
      await writeChildProfileProgress(c.kc, { v: 1, state: 'begun', profileId: id, child: member.pubkey, label: member.name.slice(0, 64), platform: c.opts.platform ?? 'web', device: null, confirmed: false, record: null });
      count({ flow: { kind: 'child-profile', step: 'begun', vault: null, child: member.pubkey, profile: id, device: null, alone: true } });
    }
  } catch (e) {
    if (e instanceof Stop) {
      const o = e.outcome;
      return o.status === 'waiting' ? waiting(c) : refused(c, o.status === 'refused' ? (o.detail ?? 'refused') : 'refused');
    }
    throw e;
  }
  await writeFamilyMaking(db, c.id, out);
  await move(c, { step: 'escrowing', family: { resumed, undone, ...(kept > 0 ? { kept } : {}) } });
}

/** spec 15 §3: the guardian's own app lock comes before any child key is kept; a re-keyed guardian starts without one. */
async function ensureGuardianLock(c: Ctx): Promise<void> {
  const row = (await c.ports.db.profile(c.id))!;
  if (row.lock !== 'none') return;
  if (!row.lockRequired) await updateProfile(c.ports.db, c.id, { lockRequired: true });
  let weak = false;
  for (;;) {
    const choose = c.ports.chooseLock;
    const choice = choose ? await ask(c, choose({ weak }, c.signal)) : null;
    if (choice === null) return halt({ ok: false, reason: 'needs-lock', step: c.p.step });
    if (c.kc.setPin === undefined) throw new Error('re-key: this KeyStore cannot set a lock');
    try {
      await c.kc.setPin(choice.secret, choice.kind);
    } catch (e) {
      if (nameOf(e) === 'WeakPin') {
        weak = true;
        continue;
      }
      throw e;
    }
    await cp(c, 'after-effect:lock-set');
    await updateProfile(c.ports.db, c.id, { lock: choice.kind });
    return;
  }
}

/** Opens one child profile (grace mode, else with the PIN the guardian types) and keeps its profile key in this guardian's KeyStore. */
async function escrowChild(c: Ctx, child: ProfileRow): Promise<'done' | SkippedWhy> {
  const cks = c.ports.keyStoreFor(child.id);
  let key: Uint8Array | null = null;
  try {
    // spec 15 §4: look before unlocking, because grace mode would make a key for a profile that has none. Nothing sealed, or the key gone: nothing to keep.
    const state = cks.keyState ? await cks.keyState() : undefined;
    if (state === 'lost' || state === 'new') return 'key-lost';
    // A row that says `pin` over a KeyStore that is in grace mode (a crash while the PIN was being dropped) opens in grace mode; one that says `none` over a protected one does not.
    let open = (child.lock === 'none' || state === 'grace') && state !== 'protected' ? await cks.unlockGrace() : false;
    let wrong = false;
    while (!open) {
      const ask_ = c.ports.askChildPin;
      const pin = ask_ ? await ask(c, ask_({ child: { id: child.id, name: child.name, lock: child.lock === 'passphrase' ? 'passphrase' : 'pin' }, wrong }, c.signal)) : null;
      if (pin === null) return 'unknown-pin';
      open = await unlockPin(cks, pin);
      wrong = !open;
    }
    if (cks.profileKeyCopy === undefined) throw new Error('re-key: this KeyStore cannot give a profile key');
    key = cks.profileKeyCopy();
    await c.kc.put(childProfileKeyName(child.id), key);
    return 'done';
  } catch (e) {
    // spec 15 §4: keystore-kit's record of the child's key is gone: only the child's own re-key mends it; the guardian cannot keep what is not there.
    if (nameOf(e) === 'KeyLost') return 'key-lost';
    throw e;
  } finally {
    key?.fill(0);
    cks.lock();
  }
}

/** A PIN unlock; a race with another tab's lock change (`Busy`, spec 14 §3) is tried again, never counted as a wrong PIN. */
async function unlockPin(ks: SessionKeyStore, pin: string): Promise<boolean> {
  for (let tries = 0; ; tries++) {
    try {
      return await ks.unlockPin(pin);
    } catch (e) {
      if (nameOf(e) !== 'Busy' || tries >= 5) throw e;
    }
  }
}

/** The per-profile device settings of the old profile that the new one takes over (spec 15 §4 "The per-profile device settings are carried over": the export settings; `restore-recover` was copied at the start and `family-making` is rebuilt by the family step); a value the new profile already has is kept. */
async function carrySettings(c: Ctx): Promise<void> {
  const { db } = c.ports;
  for (const key of carriedSettingKeys) {
    const v = await db.setting(key(c.p.oldId));
    if (v !== null && (await db.setting(key(c.id))) === null) await db.putSetting(key(c.id), key === communitiesKey ? withoutReadTimes(v) : v);
  }
}

/** The followed communities are carried, but their cache is not (it is refetchable), so a carried follow has not been read: its read time and failed mark are cleared and the first Calendar open reads it. */
export function withoutReadTimes(value: string): string {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { follows?: unknown }).follows)) return value;
    for (const f of (parsed as { follows: unknown[] }).follows) if (f && typeof f === 'object') Object.assign(f, { readAt: null, failed: false });
    return JSON.stringify(parsed);
  } catch {
    return value;
  }
}

/** What the new store holds under a name. A wrong read is read again, so a passing misread doesn't count. A read that fails throws. */
async function newCopyOf(store: Store, name: string): Promise<'sound' | 'wrong' | 'absent'> {
  for (let read = 0; read < 2; read++) {
    const b = await store.blob(name);
    if (b === null) return 'absent';
    if (blobMatches(name, b.bytes)) return 'sound';
  }
  return 'wrong';
}

/**
 * The last look at the blobs (spec 15 §4: a re-key doesn't end in a dead end because a blob went bad, and it never destroys the only good copy). Every blob ends sound in the new store, or not there at all. Sound in the new
 * store: kept, whatever the old copy has become. Wrong or missing there with a sound old copy: copied and read back; on Finish anyway that takes a stray blob too, which loses nothing. Wrong in both, or wrong there with no
 * old copy, each on two reads: removed and counted. A blob the new store erased itself stays erased. A read that fails throws. The look comes first and changes nothing: more than `MANY_DAMAGED`, and more than the person has
 * agreed to, asks (`too-many-damaged`), with nothing written and nothing deleted, and `acceptDamaged` for that same count answers it. The way back is to try again, which keeps the old database; giving up isn't offered, because
 * the old key has gone. The count, and the names of those wrong here with no old copy (once removed, they are in no other list), go down before the first effect, so a crash can't under-count and the next run counts them again.
 * Each effect is harmless to repeat, so a crash anywhere here is finished by the next run. Returns how many couldn't be carried over.
 */
async function mendBlobs(c: Ctx, contents: LocalContents, oldStore: Store): Promise<number> {
  const store = c.store!;
  const erased = newlyErased(await store.deletedRows(), contents).blobs;
  const sound = new Set(contents.blobs.keys());
  const toCopy: string[] = [];
  const toRemove: string[] = [];
  const known = c.p.lostHere ?? [];
  let lost = 0;
  for (const name of new Set([...sound, ...contents.leftOut, ...(await store.blobHashes()), ...known])) {
    if (erased.has(name)) continue;
    const here = await newCopyOf(store, name);
    if (here === 'sound') continue;
    if (sound.has(name)) {
      toCopy.push(name);
      continue;
    }
    lost++;
    if (here === 'wrong') toRemove.push(name);
  }
  const agreed = c.p.damaged ?? 0;
  if (lost > MANY_DAMAGED && lost > agreed && c.opts.acceptDamaged !== lost) return halt({ ok: false, reason: 'too-many-damaged', step: c.p.step, count: lost });
  const leftOut = new Set(contents.leftOut);
  const lostHere = [...new Set([...known, ...toRemove.filter((name) => !leftOut.has(name))])].sort();
  if (lost > agreed || lostHere.length > known.length) await move(c, { step: 'cleaning', damaged: Math.max(agreed, lost), ...(lostHere.length > 0 ? { lostHere } : {}) });
  await cp(c, 'after-persist:blobs-counted');
  for (const name of toCopy) {
    const old = await oldStore.blob(name);
    if (old === null || !blobMatches(name, old.bytes)) return refused(c, 'blob-mismatch');
    await settleRestoredBlob(F(c), name, old.bytes);
    const back = await store.blob(name);
    if (back === null || !blobMatches(name, back.bytes)) return refused(c, gapDetail({ events: [], blobs: [name], barrier: [] }));
    await cp(c, 'after-effect:blob-mended');
  }
  for (const name of toRemove) {
    await settleRestoredBlob(F(c), name, null);
    await cp(c, 'after-effect:blob-mended');
  }
  return lost;
}

/** `cleaning`: the old KeyStore namespace, the old database and the old row, in that order, each harmless to repeat; then this profile's setup is `done`. */
async function stepCleaning(c: Ctx): Promise<RekeyResult> {
  const { ports } = c;
  // The last look before anything is destroyed (spec 15 §4): this device is bound to the person and the old key is removed by the identity (recovery returned ok), the record
  // lists the new device when the person manages the family, and the old database is still what was imported and is all in the new profile. Written down before the first deletion.
  if (c.p.destroying !== true) {
    const snap = F(c).snapshot();
    if (snap?.ledger.devices.get(c.device.pubkey)?.person !== c.row.person) return refused(c, 'not-bound');
    if (!allRemoved(c, snap)) return refused(c, 'old-not-removed');
    const record = snap.records.at(-1);
    if (record?.managing === c.row.person && !(record.devices[c.row.person] ?? []).includes(c.device.pubkey)) return refused(c, 'not-listed');
    const lost = await withOldContents(c, async (contents, oldStore) => {
      // spec 15 §4: a change only in which blobs are damaged is not a stray change, and nothing is asked. Any other change stops, and the person who confirmed "Finish anyway" has it discarded, apart from stray blobs; blobs are settled the same way on both paths.
      const sameNames = contents.heldHash === (c.p.heldHash ?? c.p.contentsHash);
      if (!sameNames && !c.anyway) return refused(c, 'old-changed');
      const count = await mendBlobs(c, contents, oldStore);
      const gap = await importGap(c, sameNames ? contents : null);
      if (gap !== null) return refused(c, gap);
      return count;
    });
    await carrySettings(c);
    // Drafts are device-local and sealed under the old profile's key: they are not carried, and the person is told (spec 15 §4, 05 §4).
    const oldStore = await ports.openStore(c.p.oldDevice);
    let drafts: number;
    try {
      drafts = (await oldStore.draftIds()).length;
    } finally {
      await oldStore.close().catch(() => undefined);
    }
    // The count goes down with `destroying`, so what the person is told is settled before the first deletion.
    const { damaged: _before, lostHere: _named, ...rest } = c.p;
    c.p = rest;
    await move(c, { step: 'cleaning', destroying: true, draftsLost: drafts > 0, ...(lost > 0 ? { damaged: lost } : {}) });
    await cp(c, 'after-persist:destroying');
  }
  await destroyOnce(ports.keyStoreFor(c.p.oldId));
  await cp(c, 'after-effect:old-keys');
  await ports.deleteStore(c.p.oldDevice);
  await cp(c, 'after-effect:old-store');
  await removeProfile(ports.db, c.p.oldId);
  for (const key of profileSettingKeys) await ports.db.putSetting(key(c.p.oldId), null);
  await cp(c, 'after-effect:old-row');
  const skipped = c.p.skipped ?? [];
  // Plan Task 20: the profile's setup is `done` after a successful re-key; its progress goes with it.
  const r = await updateSetup(ports.db, c.id, seqOf(c.row), { setup: { v: 1, seq: seqOf(c.row) + 1, state: 'done' } });
  if (!r.ok) {
    if (r.reason === 'conflict') throw new Conflict();
    return { ok: false, reason: 'no-profile' };
  }
  const names = new Map((await ports.db.profiles()).map((p) => [p.id, p.name]));
  const after = F(c).snapshot(), cuts = pendingCuts(after, c.row.person, await heldDevices(ports.db, c.id));
  return {
    ok: true,
    profile: r.row,
    unescrowed: skipped.map((s) => ({ id: s.id, name: names.get(s.id) ?? '', why: s.why })),
    draftsLost: c.p.draftsLost === true,
    damaged: c.p.damaged ?? 0,
    family: c.p.family ?? { resumed: 0, undone: 0 },
    cuts,
    willCut: c.p.willCut ?? [],
    tell: toTell(after, c.p.kidsGone ?? []).map((d) => namedKid(after!, d)),
  };
}

// ---- cancelling, and keeping a child's key later --------------------------------------------------------------------------------------------

export type CancelRekeyResult = { ok: true; /** Null when Fathom cannot say which connection is left: the generic reminder. */ disconnect: Disconnect | null } | { ok: false; reason: 'no-rekey' | 'too-late' | 'open-elsewhere' };

/**
 * Whether a re-key can still be given up: nothing is stored or queued in the family's name yet. That is every step before `recovering`, and `recovering` itself while
 * the new store holds no fact this device authored and recovery has queued nothing to sign (a recovery that stopped on `nothing-to-recover`, `own-root-missing`,
 * `signer-not-allowed`: it refuses before it queues anything). From `exchanging` on the old key is removed in the family's record, so the re-key only goes forward.
 */
export async function canCancelRekey(ports: Pick<RekeyPorts, 'db' | 'openStore'>, profileId: string): Promise<boolean> {
  const row = await ports.db.profile(profileId);
  if (row && hasDeviceSetupReservation(row)) return false;
  const p = row ? rekeyOf(row) : null;
  if (!row || !p) return false;
  if (at(p.step) < at('recovering')) return true;
  if (at(p.step) > at('recovering')) return false;
  const store = await ports.openStore(row.device);
  try {
    if ((await store.events()).some((e) => e.authored)) return false;
    return (await store.meta(META.signQueue)) === null && (await store.meta(META.recovery)) === null;
  } finally {
    await store.close().catch(() => undefined);
  }
}

/**
 * Gives up a re-key that has stored nothing in the family's name yet (`canCancelRekey`): the new KeyStore, database and row go; the old profile is untouched. Returns what
 * the screen tells the person about My Signet (the new session key's connection stays there until it is disconnected by hand, 17 S10).
 */
export async function cancelRekey(ports: Pick<RekeyPorts, 'db' | 'locks' | 'keyStoreFor' | 'deleteStore' | 'openStore'> & Partial<Pick<RekeyPorts, 'reconnectSigner'>>, profileId: string): Promise<CancelRekeyResult> {
  const row = await ports.db.profile(profileId);
  if (row && hasDeviceSetupReservation(row)) return { ok: false, reason: 'no-rekey' };
  const p = row ? rekeyOf(row) : null;
  if (!row || !p) return { ok: false, reason: 'no-rekey' };
  // A run of `rekeyProfile` holds the OLD profile's writer lock for as long as it goes (and the new one's through its session), so a cancel takes both: it never destroys the keys
  // and database under a pairing that is writing them (M2 Task 10 review 5). The answer is read again under the locks.
  const oldHeld = await ports.locks.tryHold(writerLockName(p.oldDevice));
  if (oldHeld === null) return { ok: false, reason: 'open-elsewhere' };
  let disconnect: Disconnect | null;
  try {
    const held = await ports.locks.tryHold(writerLockName(row.device));
    if (held === null) return { ok: false, reason: 'open-elsewhere' };
    try {
      if (!(await canCancelRekey(ports, profileId))) return { ok: false, reason: 'too-late' };
      await readOrdinaryProfile(ports.db, row);
      disconnect = await leavingConnection(ports.keyStoreFor(row.id), row.device, ports.reconnectSigner);
      await destroyOnce(ports.keyStoreFor(row.id));
      await ports.deleteStore(row.device);
      await removeProfile(ports.db, row.id);
    } finally {
      held.release();
    }
  } finally {
    oldHeld.release();
  }
  return { ok: true, disconnect };
}

/** The child profiles on this device the guardian's KeyStore holds no key for (so the guardian cannot reset or remove them, 15 §3): after a re-key, those it could not keep. */
export async function unescrowedChildren(db: DeviceDb, guardianKs: SessionKeyStore): Promise<ProfileRow[]> {
  const out: ProfileRow[] = [];
  for (const p of (await db.profiles()).filter((x) => x.role === 'child')) {
    const k = await guardianKs.get(childProfileKeyName(p.id));
    if (k === null) out.push(p);
    else k.fill(0);
  }
  return out;
}

/**
 * Keeps one child profile's key in a guardian's KeyStore, from the child's own PIN (or none in grace mode), outside a re-key: for a child the guardian could not keep
 * at the re-key and learns the PIN of later (Settings). `pin: null` opens in grace mode.
 */
export async function escrowChildProfile(
  ports: Pick<RekeyPorts, 'keyStoreFor'>,
  guardianKs: SessionKeyStore,
  childId: string,
  pin: string | null,
): Promise<'done' | 'wrong-pin' | 'key-lost' | 'unsupported'> {
  const cks = ports.keyStoreFor(childId);
  let key: Uint8Array | null = null;
  try {
    // spec 15 §4: look before unlocking, because grace mode would make a key for a profile that has none (as `escrowChild` does).
    const state = cks.keyState ? await cks.keyState() : undefined;
    if (state === 'lost' || state === 'new') return 'key-lost';
    const open = pin === null ? await cks.unlockGrace() : await unlockPin(cks, pin);
    if (!open) return 'wrong-pin';
    if (cks.profileKeyCopy === undefined) return 'unsupported';
    key = cks.profileKeyCopy();
    await guardianKs.put(childProfileKeyName(childId), key);
    return 'done';
  } catch (e) {
    if (nameOf(e) === 'KeyLost') return 'key-lost';
    throw e;
  } finally {
    key?.fill(0);
    cks.lock();
  }
}
