import { HEX32, HEX64, type WillCut } from '../core';
import type { DeviceDb } from './device-db';
import { CorruptSetup } from './first-run';
import type { ProfileRow } from './profiles';

// What the registry says about a re-key under way (spec 15 §4; M2 plan Task 10, Task 20). Kept apart from rekey.ts, which carries the restore pipeline and the
// signer, so the shell (which only asks "is a re-key under way for this profile?") does not pull the export and restore code into the initial bundle.

/** The steps, in order. The one on disk is the effect not yet confirmed done. */
export const REKEY_STEPS = ['pairing', 'importing', 'recovering', 'exchanging', 'escrowing', 'cleaning'] as const;
export type RekeyStep = (typeof REKEY_STEPS)[number];

export type SkippedWhy = 'unknown-pin' | 'key-lost';
export interface SkippedChild {
  id: string;
  why: SkippedWhy;
}

/** A root of one person's vault, by its fingerprint. */
export interface VaultRoot {
  owner: string;
  root: string;
}

/** What the new profile's `setup.rekey` holds: ids and flags only, nothing sealed (05 §4: the registry keeps names, ids and progress). */
export interface RekeyProgress {
  step: RekeyStep;
  /** The locked profile this one replaces: its row id, and its device pubkey (names its database, `fathom-<first 16 hex>`). */
  oldId: string;
  oldDevice: string;
  /**
   * Set when the old profile was a restored one whose recovery had not finished (its `restore-recover:<id>` note was still set): the device the file came from. Its key is replaced too
   * (spec 15 §4), and the old device key, which was never bound, is not (core refuses an unbound key as `invalid-replaces`).
   */
  restoreFrom?: string;
  /** From `importing`: the hash of the contents read from the old database, written before the import begins (it fixes what is imported). */
  contentsHash?: string;
  /** From `importing`, with the hash: the blobs that couldn't be carried over because their bytes don't match their names (spec 15 §4); absent when none. It is also what the person has agreed to: at the cleaning, going down before the first effect, it stands at no less than the count last agreed. Settled, to the true count, with `destroying`. The screen says how many. */
  damaged?: number;
  /** From the cleaning's last look: the blobs wrong in the new store with no old copy, named before they are removed, because once removed nothing else says they were there and the count must not lose them. Gone with `destroying`. */
  lostHere?: string[];
  /** With `damaged`: the hash over every name held, left out or not. Absent when nothing is left out, when it is `contentsHash`. The same value later means only which blobs are damaged has changed. */
  heldHash?: string;
  /** From `exchanging`: the old profile's exchange rows are held for this profile. */
  carried?: boolean;
  /** From `cleaning`: the last look at the old database is done and the deletions have begun (written before the first of them, so a resume goes on with them). */
  destroying?: boolean;
  /** From `cleaning`: the old profile held unsent drafts, which are not carried (device-local, sealed under the old key, 05 §4); the screen says so (spec 15 §4). */
  draftsLost?: boolean;
  /** From `escrowing`: the child profiles whose key is kept again, and those that could not be (reported to the person). */
  escrowed?: string[];
  skipped?: SkippedChild[];
  /** From `importing`: the ids of the record versions in the old profile's sealed chain (spec 15 §4: every one must be in the new profile's chain before anything old goes). */
  recordVersions?: string[];
  /** From `escrowing`: what the family step did with the add-a-child and child-profile flows the old profile had under way (spec 15 §3 "Family flows under way"). */
  family?: { resumed: number; undone: number; /** Child profiles nothing can finish that stay on the device. Absent for none, and in a progress an earlier version saved. */ kept?: number };
  /** From `recovering`: facts the recovery leaves to be cut (core's `willCut`: a child's device without this guardian's link, or a hole in a chain), told to the person once it is done (02 §2). */
  willCut?: WillCut[];
  /** From `recovering`: what stays removed through the recovery, and how many items the old device wrote after its own removal, as the person was told (stays-removed.ts, 02 §4). */
  stay?: { device: string; person: string; cut: string }[];
  hidden?: number;
  /** From `recovering`: the person's devices, unlisted or bound to nobody, that are removed with the old one, as they were told (02 §2 "Another device"). */
  added?: string[];
  /** From `recovering`: the children's devices the replaced ones had set up: those the child still uses, and those that go with them, as the person said or was told (02 §2). */
  kidsKept?: string[];
  kidsGone?: string[];
  /** From `recovering`: the person's other devices that the record lists and they said they no longer have (02 §2 "Another device"). */
  gone?: string[];
  /** From `recovering`: the person was told that this device had been removed itself, before they said yes to the devices of theirs that `added` names (02 §2 "Another device"). */
  removedSaid?: true;
  /** From `recovering`: how many items of a device that goes the person was told can't be kept, by device; none where none was told. */
  toldHidden?: { device: string; count: number }[];
  /** From `recovering`: the relays the person agreed to go on without (02 §2 "The relays are read before the cut"). */
  without?: string[];
  /** From `recovering`: the roots that aren't here and the person agreed to go on without, each with whose vault it is: their own, or a child's (02 §2 "A root nobody has"). */
  keys?: VaultRoot[];
  /** From `recovering`: the children in whose vault nothing can be read here, of whom the person was told that a device of theirs can't be seen yet (02 §2). */
  unseen?: string[];
  /** From `recovering`: with sync off, the person agreed that they and the other adults don't see each other's entries until it is on (02 §2). */
  apart?: true;
  /** From `recovering`: the newest record version the import brought. A later one, read from a relay, can name a root that is still on its way: that is no gap in the import (15 §4). */
  imported?: string;
}

/** The devices of a saved `stay`, those that are what was written. */
export const readStanding = (x: unknown): { device: string; person: string; cut: string }[] => (Array.isArray(x) ? x : []).flatMap((d: unknown) =>
  isObject(d) && typeof d['device'] === 'string' && HEX64.test(d['device']) && typeof d['person'] === 'string' && HEX64.test(d['person']) && typeof d['cut'] === 'string' ? [{ device: d['device'], person: d['person'], cut: d['cut'] }] : []);

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const strings = (x: unknown): x is string[] => Array.isArray(x) && x.every((s) => typeof s === 'string');

/** The re-key progress on a profile row, checked; null for a row that is not a re-key. Throws `CorruptSetup` for a `rekey` field that is not what was written. */
export function rekeyOf(row: Pick<ProfileRow, 'setup'>): RekeyProgress | null {
  const raw = row.setup;
  if (raw === null || raw === undefined || raw['rekey'] === undefined) return null;
  const r = raw['rekey'];
  if (raw['state'] !== 'usedBefore' || !isObject(r)) throw new CorruptSetup('re-key progress');
  if (!(REKEY_STEPS as readonly unknown[]).includes(r['step']) || typeof r['oldId'] !== 'string' || !HEX32.test(r['oldId']) || typeof r['oldDevice'] !== 'string' || !HEX64.test(r['oldDevice'])) {
    throw new CorruptSetup('re-key progress');
  }
  const out: RekeyProgress = { step: r['step'] as RekeyStep, oldId: r['oldId'], oldDevice: r['oldDevice'] };
  if (r['restoreFrom'] !== undefined) {
    if (typeof r['restoreFrom'] !== 'string' || !HEX64.test(r['restoreFrom'])) throw new CorruptSetup('re-key progress');
    out.restoreFrom = r['restoreFrom'];
  }
  if (r['contentsHash'] !== undefined) {
    if (typeof r['contentsHash'] !== 'string' || !HEX64.test(r['contentsHash'])) throw new CorruptSetup('re-key progress');
    out.contentsHash = r['contentsHash'];
  }
  if (r['damaged'] !== undefined) {
    const d = r['damaged'];
    if (typeof d !== 'number' || !Number.isSafeInteger(d) || d <= 0) throw new CorruptSetup('re-key progress');
    out.damaged = d;
  }
  if (r['lostHere'] !== undefined) {
    if (!strings(r['lostHere']) || !r['lostHere'].every((x) => HEX64.test(x))) throw new CorruptSetup('re-key progress');
    out.lostHere = r['lostHere'];
  }
  if (r['heldHash'] !== undefined) {
    if (typeof r['heldHash'] !== 'string' || !HEX64.test(r['heldHash'])) throw new CorruptSetup('re-key progress');
    out.heldHash = r['heldHash'];
  }
  if (r['carried'] !== undefined) {
    if (typeof r['carried'] !== 'boolean') throw new CorruptSetup('re-key progress');
    out.carried = r['carried'];
  }
  if (r['destroying'] !== undefined) {
    if (typeof r['destroying'] !== 'boolean') throw new CorruptSetup('re-key progress');
    out.destroying = r['destroying'];
  }
  if (r['draftsLost'] !== undefined) {
    if (typeof r['draftsLost'] !== 'boolean') throw new CorruptSetup('re-key progress');
    out.draftsLost = r['draftsLost'];
  }
  if (r['escrowed'] !== undefined) {
    if (!strings(r['escrowed'])) throw new CorruptSetup('re-key progress');
    out.escrowed = r['escrowed'];
  }
  if (r['recordVersions'] !== undefined) {
    if (!strings(r['recordVersions']) || !r['recordVersions'].every((x) => HEX64.test(x))) throw new CorruptSetup('re-key progress');
    out.recordVersions = r['recordVersions'];
  }
  if (r['willCut'] !== undefined) {
    const w = r['willCut'];
    const good = (x: unknown): x is WillCut => isObject(x) && typeof x['device'] === 'string' && HEX64.test(x['device']) && Number.isSafeInteger(x['count']) && (x['why'] === 'unlinked-child' || x['why'] === 'no-key' || x['why'] === 'chain-hole' || x['why'] === 'removed-before');
    if (!Array.isArray(w) || !w.every(good)) throw new CorruptSetup('re-key progress');
    out.willCut = w.map((x) => ({ device: x.device, count: x.count, why: x.why }));
  }
  if (r['stay'] !== undefined) {
    out.stay = readStanding(r['stay']);
    if (!Array.isArray(r['stay']) || out.stay.length !== r['stay'].length) throw new CorruptSetup('re-key progress');
  }
  for (const field of ['added', 'kidsKept', 'kidsGone', 'gone'] as const) {
    const list = r[field];
    if (list === undefined) continue;
    if (!strings(list) || !list.every((x) => HEX64.test(x))) throw new CorruptSetup('re-key progress');
    out[field] = list;
  }
  if (r['removedSaid'] !== undefined) {
    if (r['removedSaid'] !== true) throw new CorruptSetup('re-key progress');
    out.removedSaid = true;
  }
  if (r['toldHidden'] !== undefined) {
    const told = r['toldHidden'];
    if (!Array.isArray(told) || !told.every((x) => isObject(x) && typeof x['device'] === 'string' && HEX64.test(x['device']) && Number.isSafeInteger(x['count']))) throw new CorruptSetup('re-key progress');
    out.toldHidden = told.map((x: { device: string; count: number }) => ({ device: x.device, count: x.count }));
  }
  if (r['without'] !== undefined) {
    if (!strings(r['without'])) throw new CorruptSetup('re-key progress');
    out.without = r['without'];
  }
  if (r['imported'] !== undefined) {
    if (typeof r['imported'] !== 'string' || !HEX64.test(r['imported'])) throw new CorruptSetup('re-key progress');
    out.imported = r['imported'];
  }
  if (r['keys'] !== undefined) {
    const k = r['keys'];
    if (!Array.isArray(k) || !k.every((x) => isObject(x) && typeof x['owner'] === 'string' && HEX64.test(x['owner']) && typeof x['root'] === 'string' && HEX64.test(x['root']))) throw new CorruptSetup('re-key progress');
    out.keys = k.map((x: VaultRoot) => ({ owner: x.owner, root: x.root }));
  }
  if (r['unseen'] !== undefined) {
    if (!strings(r['unseen']) || !r['unseen'].every((x) => HEX64.test(x))) throw new CorruptSetup('re-key progress');
    out.unseen = r['unseen'];
  }
  if (r['apart'] !== undefined) {
    if (r['apart'] !== true) throw new CorruptSetup('re-key progress');
    out.apart = true;
  }
  if (r['hidden'] !== undefined) {
    if (!Number.isSafeInteger(r['hidden'])) throw new CorruptSetup('re-key progress');
    out.hidden = r['hidden'] as number;
  }
  if (r['family'] !== undefined) {
    const f = r['family'];
    if (!isObject(f) || !Number.isSafeInteger(f['resumed']) || !Number.isSafeInteger(f['undone']) || !(f['kept'] === undefined || Number.isSafeInteger(f['kept']))) throw new CorruptSetup('re-key progress');
    out.family = { resumed: f['resumed'] as number, undone: f['undone'] as number, ...(f['kept'] === undefined ? {} : { kept: f['kept'] as number }) };
  }
  if (r['skipped'] !== undefined) {
    const s = r['skipped'];
    if (!Array.isArray(s) || !s.every((x) => isObject(x) && typeof x['id'] === 'string' && (x['why'] === 'unknown-pin' || x['why'] === 'key-lost'))) throw new CorruptSetup('re-key progress');
    out.skipped = s.map((x) => ({ id: (x as SkippedChild).id, why: (x as SkippedChild).why }));
  }
  return out;
}

/** The unfinished re-keys on this device, for the picker (Continue; Cancel where `canCancelRekey`). Unreadable progress is skipped here and shown by `unfinishedSetups`. */
export interface UnfinishedRekey {
  profileId: string;
  oldId: string;
  step: RekeyStep;
}
export async function unfinishedRekeys(db: DeviceDb): Promise<UnfinishedRekey[]> {
  const out: UnfinishedRekey[] = [];
  for (const row of await db.profiles()) {
    let p: RekeyProgress | null = null;
    try {
      p = rekeyOf(row);
    } catch (e) {
      if (!(e instanceof CorruptSetup)) throw e;
    }
    if (p) out.push({ profileId: row.id, oldId: p.oldId, step: p.step });
  }
  return out;
}

/** The re-key under way for a locked profile, if any (the new row). */
export async function findRekey(db: Pick<DeviceDb, 'profiles'>, oldId: string): Promise<ProfileRow | null> {
  for (const row of await db.profiles()) {
    try {
      if (rekeyOf(row)?.oldId === oldId) return row;
    } catch (e) {
      if (!(e instanceof CorruptSetup)) throw e;
    }
  }
  return null;
}

/** Whether a re-key is under way for this profile: the shell must not open it meanwhile (spec 15 §4 "While a re-key is under way the old profile can't be opened"). */
export async function rekeyUnderWay(db: Pick<DeviceDb, 'profiles'>, row: Pick<ProfileRow, 'id'>): Promise<boolean> {
  return (await findRekey(db, row.id)) !== null;
}

/**
 * Where a failure to open, or "I forgot my lock", goes (spec 15 §4): `KeyLost` and `MetaSealError` both come out of `openProfile` as `key-lost`, and a forgotten PIN is
 * the same flow, for an adult or a guardian; a child's forgotten lock is reset by a guardian (15 §3), not here.
 */
export type RekeyCause = 'forgot-lock' | 'key-lost' | 'meta-seal' | 'needs-pin' | 'wrong-pin' | 'no-device-key' | 'corrupt';
export function rekeyRoute(row: Pick<ProfileRow, 'role'>, cause: RekeyCause): 'rekey' | 'guardian-resets' | 'no' {
  if (cause === 'forgot-lock' || cause === 'key-lost' || cause === 'meta-seal') return row.role === 'child' ? 'guardian-resets' : 'rekey';
  return 'no';
}
