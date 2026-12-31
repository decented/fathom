import {
  type ClientKey,
  type DeviceKey,
  type FamilyRecord,
  type Fathom,
  HEX64,
  KIND_FACT,
  buildRootLock,
  itemKey,
  type KeyStore,
  PALETTE,
  parseGuardianLink,
  parseFamilyRecord,
  type VerifiedEvent,
  rootKeyName,
  type SaveRequest,
  type Snapshot,
  type Store,
  type VaultEntry,
  toHex,
  verifySignedEvent,
  wireJson,
  createVault,
} from '../core';
import {
  type ChildPorts,
  childDeviceFact,
  type ChildProfileProgress,
  guardianHasLock,
  haltFlow,
  hasDeviceFact,
  liveFathom,
  prepareChildKeys,
  readChildProfileProgress,
  readRecordSlot,
  releaseGuardianLock,
  requireGuardianLock,
  type RecordSlot,
  runChildProfile,
  runGuarded,
  saved,
  signAndSaveVersion,
  Stop,
  stop,
  trackedFlow,
  unlistedChildProfile,
  ask,
  writeChildProfileProgress,
} from './child-profile';
import { publishOwn } from './exchange';
import { childTierMembers } from './child-tiers';
import { clearFlow, type MakingFlow, noteFlow } from './family-making';
import { ADD_CHILD_NAME, EDIT_MEMBER_NAME, childLocksName, childProfileKeyName, childProfileProgressName, CorruptValue, ensureClientLinksKey, readSealedJson, writerLockName, writeSealedJson } from './key-names';
import { type ProfileRow, removeProfile, syncLabels, updateProfile } from './profiles';
import { childrenOnWire, guardianLinkTemplate, latestRecordEvent, nextRecord, type RecordChild, vaultConfigFact } from './records';
import type { PendingOutcome } from './runtime';
import type { SessionHost, SessionSigner } from './runtime-ports';

// The family: adding a child (spec 01 §5; M2 plan Task 9). Mode 1, run by the managing guardian's full profile. In order: the person confirms (spec 01 §2); a short
// session to the child's persona signs one guardian link (kind 4465) per guardian, each checked; the child's vault is made (04 §3); one record version adds the
// child, its vault and (profile now) its device; BEFORE that `family` fact is saved the guardian's own root lock to the child's vault is stored (spec 01 §5 step 3), so a
// re-key finds the root however far this got; the `family` fact is saved; then the core call `storeChildRootLocks` locks the root to every guardian's identity
// and to the child's own and keeps the wraps in the database (so the export carries them and a re-key keeps them), never published; then the child's
// `vault.config` (under `keepers`, written by the guardian's device) and, for a profile now, the child's `device` fact; the new facts reach the exchange; a child profile on this device follows (child-profile.ts). The flow is a resumable state machine like first run (01 §4
// "Resuming, in detail"): its progress is sealed in the guardian's KeyStore and written BEFORE each effect that cannot be repeated, it holds the ids and the
// signed events it needs, and entering a state again checks what exists, so no second vault, link or record version is ever made. Requests to the signers for a
// clean run with a profile and one guardian: one `connect` to the child persona, one 4465, one 4464 (plus the guardian's ordinary batch later, 03 §3).

export type { Confirm, Confirmation } from './confirm';
export type { ChildPorts } from './child-profile';

/** The ports the family flows need: the child-profile ports and the child-persona pairing. */
export interface FamilyPorts extends ChildPorts {
  /**
   * Pairs a short NIP-46 session to the child's persona with `clientKey` as the client key and the child ceiling (`sign_event:4465` only, spec 01 §2, plan Task 5
   * ruling): `pairSigner({ scope: 'child' })` in the browser. Must not keep or zero `clientKey.secretKey`. The caller closes the signer.
   */
  pairChildSigner(args: { clientKey: ClientKey; onUri: (uri: string) => void; signal: AbortSignal }): Promise<SessionSigner>;
  /** The `nostrconnect://` URI of the child-persona session, for the screen to show as a QR or open with Signet. */
  onChildUri?: (uri: string) => void;
  /** Required here: a family flow's error that does not stop it (a storage switch's relay note that cannot be written) is always reported. */
  onError: (error: unknown) => void;
}

export interface AddChildInput {
  /** The name the family uses (spec 01 §3: 1-40 characters). */
  name: string;
  /** Birth month, `YYYY-MM` (spec 01 §3). */
  birth: string;
  colour: string;
  /**
   * `sign`: pair a short session to the child's persona and sign one 4465 per guardian. `skip`: the guardian's keys are on a Heartwood without the phone-served
   * route (spec 01 §5 step 2, 02 §3): no link is signed, the child's work stays "not yet confirmed" (still saved, shown and exported) and `childLinkStates` says so.
   */
  links: 'sign' | 'skip';
  /** The child's persona public key (64 hex). Required with `skip` (the guardian enters the child's Signet ID); with `sign` it is checked against the session's key. */
  persona?: string;
  /** Make a child profile on this device now (spec 15 §2, 01 §5 step 4): the `device` fact's label (up to 64 characters) and platform (up to 32). */
  profile?: { label: string; platform: string };
}

/**
 * `started`: the answers are saved; the confirmation is next. `confirmed`: the child's profile key and device key are next (profile now). `keyed`: the guardian
 * links are next. `linked`: the vault and its root locks are next. `vaulted`: the record version is next. `recorded`: the `family` fact is saved; the child's
 * `vault.config` and `device` facts are next. `saved`: the child profile (if any) is next. (A state on disk says everything before it is done.)
 */
export type AddChildState = 'started' | 'confirmed' | 'keyed' | 'linked' | 'vaulted' | 'recorded' | 'saved';
const STATES: readonly AddChildState[] = ['started', 'confirmed', 'keyed', 'linked', 'vaulted', 'recorded', 'saved'];
const at = (s: AddChildState): number => STATES.indexOf(s);

/** The sealed progress of adding a child (the managing guardian's KeyStore, `addchild`). */
export interface AddChildProgress {
  v: 1;
  state: AddChildState;
  name: string;
  birth: string;
  colour: string;
  links: 'sign' | 'skip';
  persona: string | null;
  profile: { label: string; platform: string } | null;
  /** Chosen before anything is made, so a repeat gets the same vault (spec 04 §3; plan Task 8 ruling) and the same profile. */
  vaultId: string;
  own: string;
  keepers: string;
  childProfileId: string | null;
  /** The child's identity key: the persona's, from the pairing or entered. */
  child: string | null;
  /** The child's device public key, with a profile now. */
  device: string | null;
  /** The guardians a yes named (spec 01 §2): a link is signed to no other. An older progress has none, and there the guardians with a link time were named. */
  named: string[];
  /** Per guardian, the `created_at` of their link template (asked for again as it was) and the signed link (the event's wire text). */
  linkTimes: Record<string, number>;
  linkWires: Record<string, string>;
  rootFp: string | null;
  /**
   * The guardian's own root lock to the child's vault, as built (a gift wrap: ciphertext), from `vaulted`. It is stored before any record lists the vault
   * (spec 01 §5 step 3), so a re-key that opens the guardian's locks finds the root however far this flow got. Null before it is built.
   */
  ownLock: string | null;
  record: RecordSlot | null;
  /**
   * Whether the guardian's lock was already mandatory (`lockRequired`) just before this add marked it so (a profile now only), written before the mark is made so a
   * crash cannot lose it. A cancel puts the mark back to this when no child profile is held on the device (spec 15 §3). Null until then: the add has not touched the mark.
   */
  lockBefore: boolean | null;
  /** Who the family record listed when the add began, so a child it lists later is known to have been added meanwhile. Null for one begun by an earlier version of Fathom. */
  known: string[] | null;
  /** The add was given up because another device had added the child: the run that ends it says so, also after a stop. */
  elsewhere: boolean;
  /** The add was given up (a no, a cancel, or a record that lists the child elsewhere): kept before anything of it is destroyed, so whatever finds it only finishes the clearing. */
  givenUp: boolean;
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const BIRTH_RE = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const strMap = (x: unknown): x is Record<string, string> => isObject(x) && Object.values(x).every((v) => typeof v === 'string');
const numMap = (x: unknown): x is Record<string, number> => isObject(x) && Object.values(x).every((v) => Number.isSafeInteger(v));

/** The saved progress, checked. Null when none. Throws `Corrupt` for a value that is not what was written. */
export async function readAddChild(ks: KeyStore): Promise<AddChildProgress | null> {
  const o = await readSealedJson(ks, ADD_CHILD_NAME);
  if (o === null) return null;
  const bad = (): never => {
    throw new CorruptValue(ADD_CHILD_NAME);
  };
  if (o['v'] !== 1 || typeof o['state'] !== 'string' || !(STATES as readonly string[]).includes(o['state'])) bad();
  const hex32 = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{32}$/.test(x);
  const hex64OrNull = (x: unknown): boolean => x === null || (typeof x === 'string' && HEX64.test(x));
  if (typeof o['name'] !== 'string' || typeof o['birth'] !== 'string' || typeof o['colour'] !== 'string' || (o['links'] !== 'sign' && o['links'] !== 'skip')) bad();
  if (!hex64OrNull(o['persona']) || !hex64OrNull(o['child']) || !hex64OrNull(o['device'])) bad();
  if (!hex32(o['vaultId']) || !hex32(o['own']) || !hex32(o['keepers']) || !(o['childProfileId'] === null || hex32(o['childProfileId']))) bad();
  const prof = o['profile'];
  if (!(prof === null || (isObject(prof) && typeof prof['label'] === 'string' && typeof prof['platform'] === 'string'))) bad();
  if (!numMap(o['linkTimes']) || !strMap(o['linkWires']) || !(o['rootFp'] === null || (typeof o['rootFp'] === 'string' && HEX64.test(o['rootFp'])))) bad();
  if (!(o['ownLock'] === undefined || o['ownLock'] === null || typeof o['ownLock'] === 'string')) bad();
  if (!(o['lockBefore'] === undefined || o['lockBefore'] === null || typeof o['lockBefore'] === 'boolean')) bad();
  if (!(o['named'] === undefined || (Array.isArray(o['named']) && o['named'].every((g) => typeof g === 'string' && HEX64.test(g))))) bad();
  if (!(o['known'] === undefined || o['known'] === null || (Array.isArray(o['known']) && o['known'].every((g) => typeof g === 'string' && HEX64.test(g))))) bad();
  if (!(o['elsewhere'] === undefined || typeof o['elsewhere'] === 'boolean')) bad();
  if (!(o['givenUp'] === undefined || typeof o['givenUp'] === 'boolean')) bad();
  const rec = o['record'];
  if (!(rec === null || (isObject(rec) && Number.isSafeInteger(rec['createdAt']) && typeof rec['content'] === 'string' && Number.isSafeInteger(rec['version']) && (rec['wire'] === null || typeof rec['wire'] === 'string')))) bad();
  return { ...(o as unknown as AddChildProgress), ownLock: (o['ownLock'] as string | null | undefined) ?? null, lockBefore: (o['lockBefore'] as boolean | null | undefined) ?? null, givenUp: o['givenUp'] === true,
    known: (o['known'] as string[] | null | undefined) ?? null, elsewhere: o['elsewhere'] === true,
    named: (o['named'] as string[] | undefined) ?? Object.keys(o['linkTimes'] as Record<string, number>) };
}

const writeAddChild = (ks: KeyStore, p: AddChildProgress): Promise<void> => writeSealedJson(ks, ADD_CHILD_NAME, { ...p });

/** The plain device setting's view of the progress (family-making.ts): the state and the ids, never the name (spec 15 §3). */
const makingOf = (p: AddChildProgress): MakingFlow => ({ kind: 'add-child', step: p.state, vault: p.vaultId, child: p.child, profile: p.childProfileId, device: p.device, alone: false });

/** What the screen shows while an add-a-child is unfinished (resume with `session.addHostPending` and `runAddChild`). Null when none. */
export interface AddChildStatus {
  state: AddChildState;
  name: string;
  /** The guardian links are skipped (Heartwood without the phone-served route): the child's work will stay "not yet confirmed". */
  linksSkipped: boolean;
  profile: boolean;
  /** The child profile it makes, and the vault: whether the accepted record lists that vault decides whether it can still be given up. */
  profileId: string | null;
  vault: string;
}

export async function addChildStatus(ks: KeyStore): Promise<AddChildStatus | null> {
  const p = await readAddChild(ks);
  return p === null ? null : { state: p.state, name: p.name, linksSkipped: p.links === 'skip', profile: p.profile !== null, profileId: p.childProfileId, vault: p.vaultId };
}

export type BeginAddChildResult =
  | { ok: true }
  | { ok: false; reason: 'no-family' | 'not-managing-guardian' | 'invalid' | 'already-member' | 'vault-exists' | 'too-many-children' | 'running' | 'needs-guardian-lock' };

/**
 * Starts adding a child (spec 01 §5): checks the answers (name 1-40 characters, birth `YYYY-MM`, a palette colour), that this session is the managing
 * guardian's (only they sign the family record, 01 §3) and that the family record lists neither the child nor a vault for the child (04 §3), then saves the
 * progress. Register `runAddChild` with `session.addHostPending` next. One add-a-child runs at a time.
 */
export async function beginAddChild(
  host: Pick<SessionHost, 'profile' | 'fathom' | 'keyStore'>,
  ports: Pick<ChildPorts, 'rng' | 'db'>,
  input: AddChildInput,
): Promise<BeginAddChildResult> {
  const snap = host.fathom().snapshot();
  const rec = snap?.records.at(-1);
  if (!rec) return { ok: false, reason: 'no-family' };
  if (rec.managing !== host.profile.person) return { ok: false, reason: 'not-managing-guardian' };
  const name = input.name.trim();
  const valid =
    name.length >= 1 &&
    name.length <= 40 &&
    BIRTH_RE.test(input.birth) &&
    (PALETTE as readonly string[]).includes(input.colour) &&
    (input.links === 'sign' || (input.links === 'skip' && input.persona !== undefined)) &&
    (input.persona === undefined || HEX64.test(input.persona)) &&
    (input.profile === undefined || (input.profile.label.length >= 1 && input.profile.label.length <= 64 && input.profile.platform.length >= 1 && input.profile.platform.length <= 32));
  if (!valid) return { ok: false, reason: 'invalid' };
  if (input.persona !== undefined && listsPerson(rec, input.persona)) return { ok: false, reason: 'already-member' };
  if (rec.children.length >= 16 || rec.vaults.length >= 32) return { ok: false, reason: 'too-many-children' };
  // spec 15 §3 "Making a child profile": a child profile on this device needs the guardian's app lock first; nothing is saved until it is set. The UI asks for one and begins again.
  if (input.profile !== undefined && !(await guardianHasLock(ports.db, host.profile.id))) return { ok: false, reason: 'needs-guardian-lock' };
  if ((await readAddChild(host.keyStore)) !== null) return { ok: false, reason: 'running' };
  const id = (): string => Array.from(ports.rng.bytes(16), (b) => b.toString(16).padStart(2, '0')).join('');
  const started: AddChildProgress = {
    v: 1,
    state: 'started',
    name,
    birth: input.birth,
    colour: input.colour,
    links: input.links,
    persona: input.persona ?? null,
    profile: input.profile ? { label: input.profile.label, platform: input.profile.platform } : null,
    vaultId: id(),
    own: id(),
    keepers: id(),
    childProfileId: input.profile ? id() : null,
    child: input.persona ?? null,
    device: null,
    named: [],
    linkTimes: {},
    linkWires: {},
    rootFp: null,
    ownLock: null,
    record: null,
    lockBefore: null,
    known: [...new Set([...rec.guardians, ...rec.children, ...rec.vaults].map((x) => x.pubkey))],
    elsewhere: false,
    givenUp: false,
  };
  // spec 15 §3 "Family flows under way": the plain setting first, then the sealed progress, so a re-key that cannot open the KeyStore still sees the flow.
  starting(host.keyStore);
  try {
    await noteFlow(ports.db, host.profile.id, makingOf(started));
    await writeAddChild(host.keyStore, started);
  } finally {
    starting(host.keyStore);
  }
  return { ok: true };
}

/** How often an add began and ended saving its first progress in this session: odd while one is, so its note has nothing behind it yet. */
const starts = new WeakMap<object, number>();
const starting = (ks: object): void => void starts.set(ks, (starts.get(ks) ?? 0) + 1);

/**
 * Clears the note of an add-a-child with no progress behind it: a stop at the very end of an add leaves one, and the child pass leaves the child's profile alone while it is there (spec 15
 * §3). For the tab that writes, when it looks at what is under way; never the note of an add that is only just being saved.
 */
export async function settleAddNote(host: Pick<SessionHost, 'keyStore' | 'profile' | 'fathom'>, db: ChildPorts['db']): Promise<void> {
  const before = starts.get(host.keyStore) ?? 0;
  if (!host.fathom().writable || before % 2 === 1 || (await readAddChild(host.keyStore)) !== null || (starts.get(host.keyStore) ?? 0) !== before) return;
  await clearFlow(db, host.profile.id, { kind: 'add-child' });
}

/** Whether the record already lists this person (as a guardian or a child) or a vault for them (spec 01 §5 step 3, 04 §3). */
function listsPerson(rec: FamilyRecord, person: string): boolean {
  return rec.guardians.some((g) => g.pubkey === person) || rec.children.some((c) => c.pubkey === person) || rec.vaults.some((v) => v.pubkey === person);
}

/** Whether this record lists the vault this add made (or is to make) for the child: the family has the child then, and the add can only be finished. */
const listsThisAdd = (rec: FamilyRecord, p: AddChildProgress): boolean => rec.vaults.some((v) => v.vaultId === p.vaultId && v.pubkey === p.child);

export type CancelAddChildResult = { ok: true } | { ok: false; reason: 'too-late' | 'read-only' };

/**
 * Gives up an add-a-child that has made nothing the family could see: until the accepted record lists its vault for the child (`too-late` then). Burns the child
 * profile, if one was begun, with its KeyStore and escrow, and clears the progress. The child's persona stays connected in My Signet until disconnected there. Only in the
 * tab that writes (`read-only` in another): that one may be running the add, which `haltFlow` can't stop from here, and only it can tell what was accepted.
 */
export async function cancelAddChild(host: Pick<SessionHost, 'keyStore' | 'profile' | 'fathom'>, ports: ForgetPorts): Promise<CancelAddChildResult> {
  // A run that is waiting on the child's signer is stopped, and has ended, before anything is cleared: it can never write its progress back, or make a
  // vault, a record or a device key for a child that was given up (M2 Task 9 review M2). A new run waits until this is over.
  const resume = await haltFlow(host.keyStore, ADD_CHILD_FLOW);
  const giveUp = async (p: AddChildProgress): Promise<CancelAddChildResult> => {
    try {
      await forgetAddChild(host, ports, p);
    } catch (e) {
      if (!(e instanceof Stop)) throw e; // it is given up already; the next run finishes the clearing
    }
    return { ok: true };
  };
  try {
    const p = await readAddChild(host.keyStore);
    if (p === null) return { ok: true };
    const f = host.fathom();
    if (!f.writable) return { ok: false, reason: 'read-only' };
    if (p.givenUp) return await giveUp(p);
    // The run has ended, so a save it had under way is in the record by now if it went through. The record decides, not the step: an accepted version can have been replaced since (01 §5).
    if (p.rootFp !== null) {
      const rec = f.snapshot()?.records.at(-1);
      if (rec === undefined || listsThisAdd(rec, p)) return { ok: false, reason: 'too-late' };
    }
    return await giveUp(p);
  } finally {
    resume();
  }
}

type ForgetPorts = Pick<ChildPorts, 'keyStoreFor' | 'db' | 'locks' | 'openStore' | 'deleteStore'>;

/** Whether the child has written anything in the profile, unsaved drafts included (its database is readable without its key, spec 05 §4). */
async function childWrote(ports: Pick<ChildPorts, 'openStore'>, device: string): Promise<boolean> {
  const store = await ports.openStore(device);
  try {
    return (await store.draftIds()).length > 0 || (await store.events()).some((e) => e.authored && e.author === device && e.kind === KIND_FACT);
  } finally {
    await store.close().catch(() => undefined);
  }
}

/** Leaves nothing of an add that no record lists: the child profile with its keys and database, the mark it made on the guardian's lock, its progress and its noted flow. A vault root already made stays in the KeyStore, and its lock to the guardian in the database: no record names the vault. */
async function forgetAddChild(host: Pick<SessionHost, 'keyStore' | 'profile'>, ports: ForgetPorts, p: AddChildProgress): Promise<void> {
  // First of all, so a stop in between can't leave a progress that goes on with a device whose key is gone. Every step below can be repeated.
  if (!p.givenUp) await writeAddChild(host.keyStore, { ...p, givenUp: true });
  if (p.childProfileId !== null) {
    // Its row and database are made only once a record listed the child; that record can have been replaced since. They go as in a removal (`driveRemove`).
    const row = await ports.db.profile(p.childProfileId);
    const held = row === null ? null : await ports.locks.tryHold(writerLockName(row.device));
    if (row !== null && held === null) return stop({ status: 'waiting', cause: 'child-busy' });
    let kept = false;
    try {
      // The child can have opened the profile and written in it before the record was replaced. That is never deleted here: the profile stays, with its key, and goes only by a removal the
      // guardian confirms (`runRemoveChildProfile`). Otherwise the database goes first, so that a stop in between leaves either all of the profile or nothing that was written.
      kept = row !== null && (await childWrote(ports, row.device));
      if (kept) await updateProfile(ports.db, p.childProfileId, { unlisted: true });
      else {
        if (row !== null) await ports.deleteStore(row.device);
        try {
          await ports.keyStoreFor(p.childProfileId).destroy();
        } catch (e) {
          if (!(e instanceof Error && e.name === 'Destroyed')) throw e;
        }
        if (row !== null) await removeProfile(ports.db, row.id);
      }
    } finally {
      held?.release();
    }
    if (!kept) await host.keyStore.delete(childProfileKeyName(p.childProfileId));
    await host.keyStore.delete(childProfileProgressName(p.childProfileId));
    await clearFlow(ports.db, host.profile.id, { kind: 'child-profile', profile: p.childProfileId });
  }
  // Before the progress goes, so a crash here leaves a cancel that can be made again.
  if (p.lockBefore === false) await releaseGuardianLock(ports.db, host.profile.id, 'this-add');
  await host.keyStore.delete(ADD_CHILD_NAME);
  await clearFlow(ports.db, host.profile.id, { kind: 'add-child' });
}

/** The add-a-child that is making this child profile, if one is: `accepted` once the record lists what it added, with only the profile left to finish. */
export async function addMaking(host: Pick<SessionHost, 'keyStore' | 'fathom'>, profileId: string): Promise<'under-way' | 'accepted' | null> {
  const p = await readAddChild(host.keyStore);
  if (p === null || p.childProfileId !== profileId) return null;
  const rec = host.fathom().snapshot()?.records.at(-1);
  return p.state === 'saved' && !p.givenUp && rec !== undefined && listsThisAdd(rec, p) ? 'accepted' : 'under-way';
}

/** Ends an accepted add whose profile here will not open: the child is in the family, and "Set up again" makes the profile (`beginSetUpAgain`), so nothing of the add is left to do. */
export async function endAcceptedAdd(host: Pick<SessionHost, 'keyStore' | 'profile'>, db: ChildPorts['db'], profileId: string): Promise<void> {
  if ((await readAddChild(host.keyStore))?.childProfileId !== profileId) return;
  await host.keyStore.delete(ADD_CHILD_NAME);
  await clearFlow(db, host.profile.id, { kind: 'add-child' });
}

/** The id the running add-a-child is tracked under, so cancelling it stops it first (`haltFlow`). */
export const ADD_CHILD_FLOW = 'add-child';

/**
 * Children this guardian cannot confirm the work of, because the record holds no 4465 link from the child to them (spec 02 §3 "Heartwood families": until the child
 * has their own phone, their work stays "not yet confirmed" (still saved, shown and exported)). The UI says so (spec 15 §3: a child with no link shows as waiting
 * for a guardian link). Pure: from the accepted record.
 */
export function childLinkStates(record: FamilyRecord, guardian: string): { person: string; name: string; linked: boolean }[] {
  return record.children.map((c) => ({ person: c.pubkey, name: c.name, linked: c.links.some((l) => l.guardian === guardian) }));
}

// ---- the work -----------------------------------------------------------------------------------------------------------------------------

/**
 * Runs adding a child from its saved progress to the end, or until it must wait (a signer asleep or unreachable, the session closing, a read-only tab);
 * `signal` aborts when the session closes. A decline at the confirmation ends it as `refused` with detail `declined` and clears the progress. Returns the
 * same outcomes as first run (`PendingOutcome`), so it registers with `session.addHostPending('add-child', (host, signal) => runAddChild(host, ports, signal))`.
 */
export function runAddChild(host: SessionHost, ports: FamilyPorts, signal: AbortSignal): Promise<PendingOutcome> {
  return trackedFlow(host.keyStore, ADD_CHILD_FLOW, signal, (s) => runGuarded(() => drive(host, ports, s), ports, s));
}

async function drive(host: SessionHost, ports: FamilyPorts, signal: AbortSignal): Promise<PendingOutcome> {
  const { db, rng, clock } = ports;
  const ks = host.keyStore;
  const first = await readAddChild(ks);
  if (first === null) {
    await clearFlow(db, host.profile.id, { kind: 'add-child' }); // finished: a crash between the progress and the setting left it behind
    return { status: 'done' };
  }
  if (first.givenUp) {
    liveFathom(host, signal); // only the tab that writes: in another, this progress may be gone and a new add begun
    await forgetAddChild(host, ports, first);
    return first.elsewhere ? { status: 'refused', detail: 'added-elsewhere' } : { status: 'done' };
  }
  let p: AddChildProgress = first;
  const person = host.profile.person;
  const enter = async (patch: Partial<AddChildProgress>): Promise<void> => {
    if (signal.aborted) return stop({ status: 'waiting', cause: 'working' });
    p = { ...p, ...patch };
    await noteFlow(db, host.profile.id, makingOf(p));
    await writeAddChild(ks, p);
    await ports.checkpoint?.(`after-persist:add-child:${p.state}`);
  };
  const keep = async (patch: Partial<AddChildProgress>): Promise<void> => {
    if (signal.aborted) return stop({ status: 'waiting', cause: 'working' });
    p = { ...p, ...patch };
    if (patch.child !== undefined || patch.device !== undefined) await noteFlow(db, host.profile.id, makingOf(p));
    await writeAddChild(ks, p);
  };
  const effect = (name: string): Promise<void> | void => ports.checkpoint?.(`after-effect:add-child:${name}`);
  const recordOf = (): { f: ReturnType<typeof liveFathom>; snap: Snapshot; rec: FamilyRecord } => {
    const f = liveFathom(host, signal);
    const snap = f.snapshot();
    const rec = snap?.records.at(-1);
    if (!snap || !rec) return stop({ status: 'refused', detail: 'no-family-record' });
    return { f, snap, rec };
  };

  /** Another device has added this child since the add began (spec 01 §5 step 3): the add is over, with nothing of it left. */
  const addedElsewhere = async (): Promise<never> => {
    await forgetAddChild(host, ports, { ...p, elsewhere: true });
    return stop({ status: 'refused', detail: 'added-elsewhere' });
  };
  const confirmed = (rec: FamilyRecord): Promise<boolean> =>
    ask(ports.confirm({ kind: 'add-child', name: p.name, birth: p.birth, colour: p.colour, guardians: rec.guardians.map((g) => g.name), links: p.links, profile: p.profile !== null }, signal), signal);
  /**
   * The guardians of `rec` who still need a link, each named in a yes (spec 01 §2, §3). The record can list one who came after the question: the person is asked again, with every
   * guardian named, and a no gives the add up. The yes is kept before anything is asked of the child's signer, so one that has to be tried again does not ask the person again.
   */
  const toLink = async (rec: FamilyRecord): Promise<string[]> => {
    const guardians = rec.guardians.map((g) => g.pubkey), missing = guardians.filter((g) => p.linkWires[g] === undefined);
    if (missing.some((g) => !p.named.includes(g))) {
      if (!(await confirmed(rec))) {
        if (signal.aborted) return stop({ status: 'waiting', cause: 'working' });
        await forgetAddChild(host, ports, p);
        return stop({ status: 'refused', detail: 'declined' });
      }
      await keep({ named: [...new Set([...p.named, ...guardians])] });
    }
    return missing;
  };

  if (p.state === 'started') {
    const { rec } = recordOf();
    // spec 01 §2: a record version after first run and every guardian link is confirmed in Fathom first, naming the change.
    const ok = await confirmed(rec);
    if (!ok) {
      // A dialog dismissed because the session closed answers "no" too: that is not the person declining (the confirmation contract, confirm.ts).
      if (signal.aborted) return stop({ status: 'waiting', cause: 'working' });
      await ks.delete(ADD_CHILD_NAME);
      await clearFlow(db, host.profile.id, { kind: 'add-child' });
      return stop({ status: 'refused', detail: 'declined' });
    }
    await enter({ state: 'confirmed', named: rec.guardians.map((g) => g.pubkey) });
  }

  if (p.state === 'confirmed') {
    // spec 15 §3 "Making a child profile": the guardian's lock first, before any child key is made or escrowed (a profile now only; a child with no profile here has no keys).
    if (p.childProfileId !== null) {
      // What the mark was is kept BEFORE it is made, so a cancel or a failed add can put it back (`cancelAddChild`).
      if (p.lockBefore === null) await keep({ lockBefore: (await db.profile(host.profile.id))?.lockRequired === true });
      await requireGuardianLock(db, host.profile.id, ports);
    }
    // spec 15 §3: the child's profile key is escrowed and its device key made first, so the record version can list the device.
    const device = p.childProfileId !== null ? await prepareChildKeys(ks, ports, p.childProfileId) : null;
    await effect('keyed');
    await enter({ state: 'keyed', device });
  }

  if (p.state === 'keyed') {
    const { rec } = recordOf();
    if (p.links === 'skip') {
      await enter({ state: 'linked', child: p.persona });
    } else {
      // Known from the answers or from an earlier try, and not in the family then: their Signet is not asked again.
      if (p.child !== null && listsPerson(rec, p.child)) return addedElsewhere();
      const want = await toLink(rec);
      if (p.child === null || want.length > 0) {
        const child = await signLinks(host, ports, signal, { p, keep, want, familyId: rec.familyId, rec }).catch((e: unknown) => {
          if (e instanceof Stop && e.outcome.status === 'refused' && e.outcome.detail === 'added-elsewhere') return addedElsewhere();
          throw e;
        });
        await effect('linked');
        await enter({ state: 'linked', child });
      } else {
        await enter({ state: 'linked' });
      }
    }
  }

  if (p.state === 'linked') {
    const { rec } = recordOf();
    const child = p.child!;
    // spec 01 §5 step 3, 04 §3: a vault is made for a child the current record lists no vault for.
    if (listsPerson(rec, child)) return addedElsewhere();
    // spec 04 §3: the ids were chosen first and saved; a repeat gets the same entry and the same root.
    const { entry, root } = await createVault({ rng, keyStore: ks, owner: child, tierNames: ['own', 'keepers'], vaultId: p.vaultId, tierIds: { own: p.own, keepers: p.keepers } });
    await keep({ rootFp: entry.rootFp });
    await effect('vaultCreated');
    // spec 01 §5 step 3: the guardian's own root lock is built now and kept in the progress, and stored before any record lists the vault (next state). The locks to the other
    // guardians and the child are made once the record lists the child (state `recorded`): the core call checks the accepted record (spec 04 §3).
    const own = buildRootLock({ device: host.device, recipient: person, vaultId: p.vaultId, root, rng, clock });
    await enter({ state: 'vaulted', ownLock: wireJson(own) });
  }

  if (p.state === 'vaulted') {
    const { rec: base } = recordOf();
    const child = p.child!;
    // This add's own version, accepted before a stop: known by its vault, since another device can have added the same child.
    const accepted = listsThisAdd(base, p);
    if (!accepted && listsPerson(base, child)) return addedElsewhere();
    // The accepted record can list a guardian who came after the links were signed (spec 01 §3: one link per guardian).
    const missing = accepted || p.links === 'skip' ? [] : await toLink(base);
    if (missing.length > 0) await signLinks(host, ports, signal, { p, keep, want: missing, familyId: base.familyId, rec: base });
    const lf = liveFathom(host, signal);
    // spec 01 §5 step 3, 15 §4: the root lock to the guardian's own identity goes into the database BEFORE the `family` fact lists the child's vault. Otherwise a stop between
    // the record and the other locks, then a forgotten lock, would let the re-key destroy the only copy of the vault's root. A wrap to the person is admitted by the normal
    // receive path; a repeat is a duplicate.
    let own = p.ownLock;
    if (own === null) {
      // Progress written before the lock was kept in it: built again from the root this device holds.
      const bytes = await ks.get(rootKeyName(p.vaultId, p.rootFp!));
      if (bytes === null || bytes.length !== 32) return stop({ status: 'refused', detail: 'no-root' });
      const root = toHex(bytes);
      bytes.fill(0);
      own = wireJson(buildRootLock({ device: host.device, recipient: person, vaultId: p.vaultId, root, rng, clock }));
      await keep({ ownLock: own });
    }
    const got = await lf.receive([JSON.parse(own) as unknown]);
    const bad = got.dropped.find((d) => d.reason !== 'duplicate');
    if (bad) return bad.reason === 'not-writer' ? stop({ status: 'waiting', cause: 'working' }) : stop({ status: 'refused', detail: `own-root-lock: ${bad.reason}` });
    await effect('ownLocked');
    const wires = Object.values(p.linkWires);
    // Nothing to sign once the record lists this add, even when its own version is not in the chain: another device can have built the next one on it before a third replaced it.
    if (!accepted) await signAndSaveVersion(
      host,
      ports,
      signal,
      {
        get: () => p.record,
        async put(s) {
          await keep({ record: s });
        },
      },
      (prev, rec) => {
        const entry: VaultEntry = { pubkey: child, vaultId: p.vaultId, rootFp: p.rootFp!, rootN: 1, tiers: { own: p.own, keepers: p.keepers } };
        const added: RecordChild = { pubkey: child, name: p.name, colour: p.colour, birth: p.birth, links: wires.map((w) => JSON.parse(w) as unknown) };
        return nextRecord(prev, {
          children: [...childrenOnWire(prev), added],
          vaults: [...rec.vaults, entry],
          ...(p.device !== null ? { devices: { ...rec.devices, [child]: [p.device] } } : {}),
        });
      },
      'add-child',
      base.eventId,
    );
    await effect('recorded');
    await enter({ state: 'recorded', record: null });
  }

  // The accepted version was replaced by another that does not list this add (spec 01 §3), before the locks and facts were done or while the child's profile was being made: back to
  // where the version is built again, a new guardian is asked about, or the add ends as already in the family. The run ends here, so one run goes back once at most.
  if ((p.state === 'recorded' || p.state === 'saved') && !listsThisAdd(recordOf().rec, p)) {
    await enter({ state: 'vaulted', record: null });
    return stop({ status: 'waiting', cause: 'working' });
  }

  if (p.state === 'recorded') {
    const { f, snap, rec } = recordOf();
    await finishChild({ db, clock, profile: host.profile, fathom: f, store: host.store, ks, snap, rec, vaultId: p.vaultId, child: p.child!, device: p.device, deviceFact: p.profile, effect });
    await enter({ state: 'saved' });
  }

  if (p.state === 'saved') {
    if (p.childProfileId !== null && p.device !== null && p.profile !== null) {
      const id = p.childProfileId;
      // The child profile is its own resumable flow (child-profile.ts). Started here once; a finished one has cleared its progress and has its row.
      if ((await readChildProfileProgress(ks, id)) === null && (await db.profile(id)) === null) {
        const init: ChildProfileProgress = { v: 1, state: 'listed', profileId: id, child: p.child!, label: p.profile.label, platform: p.profile.platform, device: p.device, confirmed: true, record: null };
        await noteFlow(db, host.profile.id, { kind: 'child-profile', step: init.state, vault: null, child: init.child, profile: id, device: init.device, alone: false });
        await writeChildProfileProgress(ks, init);
      }
      const out = await runChildProfile(host, ports, id, signal);
      if (out.status !== 'done') return out;
    }
    // The record can have been replaced while the rest was done: looked at once more, with nothing awaited between this and the end.
    if (!listsThisAdd(recordOf().rec, p)) {
      await enter({ state: 'vaulted', record: null });
      return stop({ status: 'waiting', cause: 'working' });
    }
    await ks.delete(ADD_CHILD_NAME);
    await clearFlow(db, host.profile.id, { kind: 'add-child' });
    return { status: 'done' };
  }
  return { status: 'done' };
}

/**
 * The end of adding a child, from the accepted record that lists the child's vault (state `recorded`, spec 01 §5 step 3-4; also what a re-key rebuilds for an add-a-child it
 * found half-way, spec 15 §3 "Family flows under way"). Every step checks what exists, so it is safe to run again: the root locks to every guardian's identity and to the child's own
 * (core builds them from the root this KeyStore holds and keeps them in the database, once per child, 04 §3, 05 §9); the child's `vault.config` (under `keepers`, written by the
 * guardian's device, 06 §6); with a profile now, the child's `device` fact (02 §3); the new facts reach the exchange before any profile is handed the record (Task 6 ruling); the
 * picker's labels follow the record; the person adding a child is a guardian now (01 §3); an older profile of the child's here that the family doesn't know is marked (01 §5). Throws `Stop` for a refusal or a wait.
 */
export async function finishChild(a: {
  db: ChildPorts['db'];
  clock: ChildPorts['clock'];
  profile: ProfileRow;
  fathom: Fathom;
  store: Store;
  ks: KeyStore;
  snap: Snapshot;
  rec: FamilyRecord;
  vaultId: string;
  child: string;
  /** The child profile's device key, with a profile now. */
  device: string | null;
  /** The label and platform of the child's `device` fact; null for a child with no profile here. */
  deviceFact: { label: string; platform: string } | null;
  effect?: (name: string) => Promise<void> | void;
}): Promise<void> {
  const { db, fathom: f, snap, rec, child } = a;
  const locked = await f.storeChildRootLocks({ vaultId: a.vaultId, child });
  if (!locked.ok) return stop(locked.reason === 'not-writer' ? { status: 'waiting', cause: 'working' } : { status: 'refused', detail: `child-root-locks: ${locked.reason}` });
  await a.ks.delete(childLocksName(a.vaultId)); // an earlier build kept them here (see `migrateChildLocks`)
  // Spec 01 §5 step 3 in a family that syncs: the locks above stay local, so each other guardian's identity also gets the child's root through the publish lane
  // (`storeGuardianRootLocks`, as for a guardian added to a family with children, 01 §6 step 3; once per guardian, vault and root).
  if (rec.storage.mode === 2) {
    for (const g of rec.guardians) {
      if (g.pubkey === a.profile.person) continue;
      const shared = await f.storeGuardianRootLocks({ expectedRecord: rec.eventId, guardian: g.pubkey });
      // Only a moment to wait stops the flow; a device not (yet) bound live, as during a re-key, leaves it to the child root lock sweep, which the publish lane
      // runs on this device once it is bound live again (`ensureGuardianRootLocks`).
      if (!shared.ok && (shared.reason === 'not-writer' || shared.reason === 'stale-record')) return stop({ status: 'waiting', cause: 'working' });
    }
  }
  await a.effect?.('rootLocked');
  const entry = rec.vaults.find((v) => v.pubkey === child);
  const recordEvent = latestRecordEvent(snap);
  if (!entry || !recordEvent) return stop({ status: 'refused', detail: 'record-not-accepted' });
  const guardians = rec.guardians.map((g) => g.pubkey);
  const reqs: SaveRequest[] = [];
  // spec 06 §6: the child's `vault.config` is under `keepers` (04 §1), written by the guardian's device; spec 02 §3: the guardian's full profile writes the child's `device` fact.
  if (!snap.model.items.has(itemKey(child, a.vaultId, 'vault.config'))) {
    // Any whole number can be signed as the record's time (spec 05 §3); one that is no date gives way to this device's clock.
    const signedAt = new Date(recordEvent.created_at * 1000);
    const created = Number.isNaN(signedAt.getTime()) ? new Date(a.clock.nowSeconds() * 1000) : signedAt;
    reqs.push(vaultConfigFact(entry, { own: [child, ...guardians], keepers: guardians }, entry.rootFp, created.toISOString()));
  }
  if (a.device !== null && a.deviceFact !== null && !hasDeviceFact(snap, child, a.device)) reqs.push(childDeviceFact(child, a.device, a.deviceFact.label, a.deviceFact.platform));
  if (reqs.length > 0) saved(await f.saveMany(reqs));
  // Settings saved for a record since replaced can lack a guardian the one that won lists.
  for (const guardian of guardians) {
    const now = f.snapshot(), all = now === null ? { reqs: [], expected: [] } : childTierMembers(now, guardian);
    const mine = all.reqs.filter((r) => r.vaultOwner === child), expected = all.expected.filter((e) => e.vaultOwner === child);
    if (mine.length > 0) saved(await f.saveMany(mine, { expectedItems: expected }));
  }
  // Task 6 ruling: the carrier `family` fact reaches the exchange before any profile is handed the record directly.
  await publishOwn(db, a.profile, f, a.store);
  await syncLabels(db, rec);
  // The person adding a child is now a guardian (spec 01 §3); the session registers the child pass from the next open.
  await updateProfile(db, a.profile.id, { role: 'guardian' });
  await a.effect?.('factsSaved');
  // A profile of the child's that was here before the record lost them is one the family no longer knows (01 §5): nothing it holds can be confirmed any more, so it is marked, and goes only by a removal that names it.
  const now = f.snapshot()!;
  for (const row of await db.profiles()) {
    if (row.role === 'child' && row.person === child && row.device !== a.device && (row.familyId === undefined || row.familyId === rec.familyId) && unlistedChildProfile(now, { ...row, unlisted: true })) await updateProfile(db, row.id, { unlisted: true });
  }
  await a.effect?.('oldMarked');
}

/**
 * The guardian-link session (spec 01 §5 step 2): pairs a short session to the child's persona with the guardian device's stable client key (child ceiling,
 * `sign_event:4465` only), checks it is the child asked for, saves each link template before asking, has the child's signer sign one 4465 per guardian,
 * checks each (`parseGuardianLink`, the signature, the exact template) and keeps it. Returns the child's key. Closes the session whatever happens.
 */
async function signLinks(
  host: SessionHost,
  ports: FamilyPorts,
  signal: AbortSignal,
  a: { p: AddChildProgress; keep: (patch: Partial<AddChildProgress>) => Promise<void>; want: string[]; familyId: string; rec: FamilyRecord },
): Promise<string> {
  const { p, keep, want, familyId, rec } = a;
  const expected = p.persona ?? p.child;
  return signChildLinks(host, ports, signal, {
    expected, want, familyId, times: p.linkTimes, wires: p.linkWires,
    // spec 01 §5: the persona the guardian approved must be the one asked for, and must not already be in the family.
    vet: (child) => {
      if ((p.persona !== null && p.persona !== child) || (p.child !== null && p.child !== child)) return stop({ status: 'refused', detail: 'wrong-persona' });
      // Not in the family when the add began: the right Signet answered, and another device was quicker.
      if (listsPerson(rec, child)) return stop({ status: 'refused', detail: p.known !== null && !p.known.includes(child) ? 'added-elsewhere' : 'already-member' });
    },
    keepTimes: (child, linkTimes) => keep({ child, linkTimes }),
    keepWires: (linkWires) => keep({ linkWires }),
  });
}

/**
 * One guardian-link session to a child's persona (spec 01 §5 step 2, §6 step 2): pairs a short session with the guardian device's stable client key (the child
 * ceiling, `sign_event:4465` only), lets `vet` refuse the persona that answered (it throws `Stop`), saves the link templates' times before asking (`keepTimes`), has
 * the child's signer sign one 4465 per guardian in `want` not yet in `wires`, checks each (`parseGuardianLink`, the signature, the exact template) and keeps it
 * (`keepWires`, after each). Returns the child's key. Closes the session whatever happens. `times` and `wires` are keyed by guardian.
 */
export async function signChildLinks(
  host: SessionHost,
  ports: Pick<FamilyPorts, 'pairChildSigner' | 'onChildUri' | 'rng' | 'clock' | 'checkpoint'>,
  signal: AbortSignal,
  a: {
    expected: string | null; want: readonly string[]; familyId: string; times: Readonly<Record<string, number>>; wires: Readonly<Record<string, string>>;
    vet: (child: string) => void; keepTimes: (child: string, times: Record<string, number>) => Promise<void>; keepWires: (wires: Record<string, string>) => Promise<void>;
  },
): Promise<string> {
  const { want, familyId } = a;
  const clientKey = await ensureClientLinksKey(host.keyStore, ports.rng);
  let signer: SessionSigner;
  const pairing = ports.pairChildSigner({ clientKey, onUri: (uri) => ports.onChildUri?.(uri), signal });
  try {
    signer = await ask(pairing, signal);
  } catch (e) {
    void pairing.then((late) => late.close?.(), () => undefined); // a session that finishes pairing after the flow gave up is closed at once
    throw e;
  } finally {
    clientKey.secretKey.fill(0);
  }
  try {
    const child = signer.pubkey;
    if (a.expected !== null && a.expected !== child) return stop({ status: 'refused', detail: 'wrong-persona' });
    a.vet(child);
    // The templates (and the child's key) first, so a signature that arrives late or twice is for the same event (spec 01 §4).
    const times = { ...a.times };
    for (const g of want) times[g] ??= ports.clock.nowSeconds();
    await a.keepTimes(child, times);
    const wires = { ...a.wires };
    for (const g of want) {
      if (wires[g] !== undefined) continue;
      const tpl = guardianLinkTemplate({ guardian: g, familyId, createdAt: times[g]! });
      const ev = verifySignedEvent(await ask(signer.signEvent(tpl), signal));
      await ports.checkpoint?.('after-sign:link');
      const link = ev === null ? null : parseGuardianLink(ev, familyId);
      // The exact event asked for, signed by the child's persona, naming this guardian (spec 01 §3 guardian link).
      if (ev === null || link === null || link.child !== child || link.guardian !== g || ev.created_at !== tpl.created_at || JSON.stringify(ev.tags) !== JSON.stringify(tpl.tags)) {
        throw Object.assign(new Error('the child\'s signer returned a guardian link that cannot be used'), { name: 'BadSignature' });
      }
      wires[g] = wireJson(ev);
      await a.keepWires(wires);
    }
    return child;
  } finally {
    try {
      await signer.close?.();
    } catch {
      // the links are signed and kept; a session that will not close cleanly is ended by the signer
    }
  }
}



// ---- member names and colours (spec 01 §3, 15 §5) ---------------------------------------------------------------------------

/** Only these display fields may change; identity keys, birth months, links and vaults stay as signed. */
export interface EditMemberInput { person: string; name: string; colour: string }
export interface MemberEditProgress extends EditMemberInput { v: 1; base: string | null; record: RecordSlot | null }
export const MEMBER_EDIT_FLOW = 'edit-member';
const validMemberEdit = (x: EditMemberInput): boolean => HEX64.test(x.person) && x.name.trim().length >= 1 && x.name.trim().length <= 40 && (PALETTE as readonly string[]).includes(x.colour);
const memberOf = (rec: FamilyRecord, person: string) => [...rec.guardians, ...rec.children].find((m) => m.pubkey === person);
// Only the managing guardian signs records. A pending handover must finish before another change (01 §3).
export const canEditMembers = (rec: FamilyRecord, person: string): boolean => rec.managing === person && rec.handoverTo === null && rec.guardians.some((g) => g.pubkey === person);

/** Next record content, retaining child link events verbatim and all identity and vault fields. */
export function memberEditContent(prev: VerifiedEvent, input: EditMemberInput): string {
  const rec = parseFamilyRecord(prev);
  if (!rec || !validMemberEdit(input) || !memberOf(rec, input.person)) throw Object.assign(new Error('invalid member edit'), { name: 'BadRecord' });
  const patch = { name: input.name.trim(), colour: input.colour };
  return nextRecord(prev, {
    guardians: rec.guardians.map((g) => g.pubkey === input.person ? { ...g, ...patch } : g),
    children: childrenOnWire(prev).map((c) => c.pubkey === input.person ? { ...c, ...patch } : c),
  });
}

/** Sealed progress, so a lock, reload or signer timeout repeats the same signed template. */
export async function readMemberEdit(ks: KeyStore): Promise<MemberEditProgress | null> {
  const raw = await readSealedJson(ks, EDIT_MEMBER_NAME);
  if (raw === null) return null;
  if (raw['v'] !== 1 || typeof raw['person'] !== 'string' || typeof raw['name'] !== 'string' || typeof raw['colour'] !== 'string' || !validMemberEdit(raw as unknown as EditMemberInput)) throw new CorruptValue(EDIT_MEMBER_NAME);
  const base = raw['base'] ?? null;
  if (base !== null && (typeof base !== 'string' || !HEX64.test(base))) throw new CorruptValue(EDIT_MEMBER_NAME);
  return { v: 1, person: raw['person'], name: raw['name'], colour: raw['colour'], base, record: readRecordSlot(raw['record']) };
}

export type BeginEditMemberResult = { ok: true; changed: boolean } | { ok: false; reason: 'no-family' | 'not-managing-guardian' | 'invalid' | 'no-member' | 'running' | 'read-only' };

/** Start one edit, with authorization from the accepted record, before saving any progress or asking the signer. */
export async function beginEditMember(host: Pick<SessionHost, 'profile' | 'fathom' | 'keyStore'>, input: EditMemberInput): Promise<BeginEditMemberResult> {
  if (!host.fathom().writable) return { ok: false, reason: 'read-only' };
  const rec = host.fathom().snapshot()?.records.at(-1);
  if (!rec) return { ok: false, reason: 'no-family' };
  if (!canEditMembers(rec, host.profile.person)) return { ok: false, reason: 'not-managing-guardian' };
  if (!validMemberEdit(input)) return { ok: false, reason: 'invalid' };
  const m = memberOf(rec, input.person);
  if (!m) return { ok: false, reason: 'no-member' };
  if ((await readMemberEdit(host.keyStore)) !== null) return { ok: false, reason: 'running' };
  const name = input.name.trim();
  if (m.name === name && m.colour === input.colour) return { ok: true, changed: false };
  await writeSealedJson(host.keyStore, EDIT_MEMBER_NAME, { v: 1, person: input.person, name, colour: input.colour, base: null, record: null });
  return { ok: true, changed: true };
}

/** Cancel before signing. A kept template may have reached the signer already and must be finished. */
export async function cancelMemberEdit(host: Pick<SessionHost, 'keyStore' | 'fathom'>): Promise<boolean> {
  if (!host.fathom().writable) return false;
  const resume = await haltFlow(host.keyStore, MEMBER_EDIT_FLOW);
  try {
    const p = await readMemberEdit(host.keyStore);
    if (p !== null && p.record !== null) return false;
    await host.keyStore.delete(EDIT_MEMBER_NAME);
    return true;
  } finally { resume(); }
}

/** Confirm the named change in Fathom before signing; the existing record flow checks the signer and durably saves the family fact. */
export function runEditMember(host: SessionHost, ports: Pick<ChildPorts, 'clock' | 'confirm' | 'checkpoint' | 'onError' | 'db'>, signal: AbortSignal): Promise<PendingOutcome> {
  return trackedFlow(host.keyStore, MEMBER_EDIT_FLOW, signal, (s) => runGuarded(async () => {
    let p = await readMemberEdit(host.keyStore);
    if (p === null) return { status: 'done' };
    const snap = liveFathom(host, s).snapshot();
    const rec = snap?.records.at(-1);
    if (!rec) return { status: 'refused', detail: 'no-family-record' };
    if (!canEditMembers(rec, host.profile.person)) return { status: 'refused', detail: 'not-managing-guardian' };
    const m = memberOf(rec, p.person);
    if (!m) return { status: 'refused', detail: 'no-member' };
    if (m.name === p.name && m.colour === p.colour) {
      await syncLabels(ports.db, rec);
      await host.keyStore.delete(EDIT_MEMBER_NAME);
      return { status: 'done' };
    }
    // A record that moved on needs a fresh confirmation, with the current names and colours shown.
    if (p.record === null || p.record.version !== rec.version + 1 || p.base !== rec.eventId) {
      if (!(await ask(ports.confirm({ kind: 'edit-member', person: p.person, name: m.name, colour: m.colour, nextName: p.name, nextColour: p.colour }, s), s))) {
        if (s.aborted) return { status: 'waiting', cause: 'working' };
        await host.keyStore.delete(EDIT_MEMBER_NAME);
        return { status: 'done' };
      }
      // The snapshot may have changed while the dialog was open. Never apply an unseen change to another record version.
      if (liveFathom(host, s).snapshot()?.records.at(-1)?.eventId !== rec.eventId) return { status: 'waiting', cause: 'working' };
      p = { ...p, base: rec.eventId, record: null };
    }
    const signed = await signAndSaveVersion(host, ports, s, {
      get: () => p!.record,
      put: async (record) => {
        p = { ...p!, record };
        await writeSealedJson(host.keyStore, EDIT_MEMBER_NAME, { ...p });
        // A same-version base replacement can change members, devices or vaults while the signer is answering. Keep the returned signature but never
        // save its stale whole-record content over that accepted base. A fresh confirmation builds against the exact winning event on the next run.
        if (liveFathom(host, s).snapshot()?.records.at(-1)?.eventId !== p.base) stop({ status: 'waiting', cause: 'working' });
      },
    }, (prev) => memberEditContent(prev, p!), MEMBER_EDIT_FLOW, p.base!);
    const after = liveFathom(host, s).snapshot();
    const accepted = after?.records.at(-1);
    const current = accepted ? memberOf(accepted, p.person) : undefined;
    // Saving the carrier can succeed while a competing signed record wins the same-version tie. Keep the approved slot until the change is accepted; the next
    // run sees the newer base and asks again before rebuilding. Never report success and forget a name/colour change that did not take effect.
    if (!after?.records.some((r) => r.eventId === signed.id) || !accepted || current?.name !== p.name || current.colour !== p.colour) return { status: 'waiting', cause: 'working' };
    await syncLabels(ports.db, accepted);
    await host.keyStore.delete(EDIT_MEMBER_NAME);
    return { status: 'done' };
  }, ports, s));
}
