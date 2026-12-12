import { type Clock, type FamilyRecord, HEX32, HEX64, newId, PALETTE, type Rng } from '../core';
import type { DeviceDb, ProfilePatch, SetupPatch, UpdateSetupResult } from './device-db';

// The profile registry (spec 05 §4 `fathom-device`, 15 §3; M2 plan decision 4): one row per person on this device.

export type ProfileRole = 'adult' | 'guardian' | 'child';
export type ProfileLock = 'none' | 'pin' | 'passphrase';

/** First-run progress (spec 01 §4; plan decision 8). Task 8 narrows this; the registry stores it as it is. */
export type FirstRunState = Readonly<Record<string, unknown>>;

export interface ProfileRow {
  /** Random 16-byte hex; names the profile's KeyStore namespace `fathom-<id>` (plan decision 2). */
  id: string;
  /** The person's identity pubkey (the key the family record lists them under). */
  person: string;
  /** The profile's device pubkey: its database is `fathom-<first 16 hex>` (spec 05 §4). */
  device: string;
  role: ProfileRole;
  /** Name and colour copied from the family record for the profile picker (spec 05 §4, 15 §3). */
  name: string;
  colour: string;
  lock: ProfileLock;
  /** A guardian's profile is locked by rule once a child profile exists (spec 15 §3). */
  lockRequired: boolean;
  setup: FirstRunState | null;
  /** The family id (spec 05 §4: the registry keeps it for the picker and a forgotten-lock re-key). Set when first run anchors the family (M2 Task 8). */
  familyId?: string;
  /** The trust anchor's public key (spec 05 §4, 01 §3: the person's own key for a family they set up). Set with `familyId`. */
  anchor?: string;
  /** The last exchange row this profile has taken (spec 05 §4). */
  cursor: number;
  /** The highest own counter appended to the exchange (spec 05 §4; plan decision 5). */
  published: number;
  createdAt: number;
  /** Opaque target setup reservation. Only its dedicated registry owner may install/clear it;
   * every ordinary flow holds while the property exists, including malformed legacy values. */
  deviceSetup?: string;
}

export interface NewProfile {
  /** Optional: first run makes the id before the row, because the profile's KeyStore (`fathom-<id>`) must exist before sign-in (M2 Task 8). Random 16-byte hex. */
  id?: string;
  person: string;
  device: string;
  role: ProfileRole;
  name: string;
  colour: string;
  lock?: ProfileLock;
  lockRequired?: boolean;
  setup?: FirstRunState | null;
  familyId?: string;
  anchor?: string;
}

const ROLES: readonly string[] = ['adult', 'guardian', 'child'];
const LOCKS: readonly string[] = ['none', 'pin', 'passphrase'];

/** spec 01 §3: names are 1-40 characters and colours come from the palette; the registry holds copies of both. */
function checkLabel(name: string, colour: string): void {
  if (name.length < 1 || name.length > 40) throw new Error('profile: the name must be 1-40 characters');
  if (!(PALETTE as readonly string[]).includes(colour)) throw new Error('profile: the colour must be from the palette');
}

export async function createProfile(db: DeviceDb, deps: { rng: Rng; clock: Clock }, input: NewProfile): Promise<ProfileRow> {
  if (!HEX64.test(input.person) || !HEX64.test(input.device)) throw new Error('profile: person and device must be 64 lowercase hex');
  if (!ROLES.includes(input.role)) throw new Error('profile: unknown role');
  const lock = input.lock ?? 'none';
  if (!LOCKS.includes(lock)) throw new Error('profile: unknown lock');
  checkLabel(input.name, input.colour);
  if (input.familyId !== undefined && !HEX32.test(input.familyId)) throw new Error('profile: the family id must be 32 lowercase hex');
  if (input.anchor !== undefined && !HEX64.test(input.anchor)) throw new Error('profile: the anchor must be 64 lowercase hex');
  if (input.id !== undefined && !HEX32.test(input.id)) throw new Error('profile: the id must be 32 lowercase hex');
  return db.addProfile({
    id: input.id ?? newId(deps.rng),
    person: input.person,
    device: input.device,
    role: input.role,
    name: input.name,
    colour: input.colour,
    lock,
    lockRequired: input.lockRequired ?? false,
    setup: input.setup ?? null,
    ...(input.familyId !== undefined ? { familyId: input.familyId } : {}),
    ...(input.anchor !== undefined ? { anchor: input.anchor } : {}),
    createdAt: deps.clock.nowSeconds(),
  });
}

/** The same checks `updateProfile` and `updateSetup` make before a patch reaches the registry. Null when there is no such profile. */
async function checkPatch(db: DeviceDb, id: string, patch: ProfilePatch): Promise<boolean> {
  if (patch.role !== undefined && !ROLES.includes(patch.role)) throw new Error('profile: unknown role');
  if (patch.lock !== undefined && !LOCKS.includes(patch.lock)) throw new Error('profile: unknown lock');
  if (patch.familyId !== undefined && !HEX32.test(patch.familyId)) throw new Error('profile: the family id must be 32 lowercase hex');
  if (patch.anchor !== undefined && !HEX64.test(patch.anchor)) throw new Error('profile: the anchor must be 64 lowercase hex');
  if (patch.name !== undefined || patch.colour !== undefined) {
    const current = await db.profile(id);
    if (!current) return false;
    checkLabel(patch.name ?? current.name, patch.colour ?? current.colour);
  }
  return true;
}

export async function updateProfile(db: DeviceDb, id: string, patch: ProfilePatch): Promise<ProfileRow | null> {
  // spec 01 §4 "Resuming, in detail": first-run progress is only written through `updateSetup` (compare-and-set), whatever the caller's types say.
  if ('setup' in patch) throw new Error('profile: first-run progress is written with updateSetup');
  if (!(await checkPatch(db, id, patch))) return null;
  return db.updateProfile(id, patch);
}

/**
 * First-run progress, written compare-and-set (spec 01 §4 "Resuming, in detail": progress is written compare-and-set, so a changed answer is
 * never lost to a concurrent step). `expectSeq` is the `seq` the writer last read from `setup` (null for a row with no setup); the write
 * happens only if the stored `setup.seq` is still that. The patch may carry the picker's copies (name, colour, role) and the registry ids.
 */
export async function updateSetup(db: DeviceDb, id: string, expectSeq: number | null, patch: SetupPatch): Promise<UpdateSetupResult> {
  if (!(await checkPatch(db, id, patch))) return { ok: false, reason: 'no-profile' };
  return db.updateSetup(id, expectSeq, patch);
}

/**
 * Removes a profile (spec 15 §3: a guardian can remove a child's profile on this device). Its cursor then stops
 * holding exchange rows back (spec 05 §4: a row goes once every profile's cursor has passed it), so this is also how a
 * profile that will never open again stops the exchange growing. The caller deletes its database and keys.
 */
export function removeProfile(db: DeviceDb, id: string): Promise<void> {
  return db.removeProfile(id);
}

/** What the role rules read of a family record: who its guardians and children are (the shell passes its members). */
type FamilyShape = { readonly guardians: readonly { readonly pubkey: string }[]; readonly children: readonly { readonly pubkey: string }[] };

/** The profile role the record gives a person: a guardian or a child, null when the record doesn't list them (spec 01 §3). */
export function recordRole(record: FamilyShape, person: string): 'guardian' | 'child' | null {
  if (record.guardians.some((g) => g.pubkey === person)) return 'guardian';
  if (record.children.some((c) => c.pubkey === person)) return 'child';
  return null;
}

/**
 * The profile role a restored person gets: a solo adult is the only guardian of a family of one with no children (01 §3); a family with a child or a second guardian is a guardian's profile,
 * as first run sets it. The record lists both as guardians, so the family's shape is what tells them apart. A further device added by camera takes it too (runtime.ts).
 */
export function restoredRole(record: FamilyShape): 'guardian' | 'adult' {
  return record.children.length > 0 || record.guardians.length > 1 ? 'guardian' : 'adult';
}

/**
 * Review R11-00: the role a row the camera set-up registered (`adult`) takes once its family is known: `guardian` when the record lists the person as a guardian
 * and the family's shape makes that a guardian's profile (`restoredRole`), else null (no change: a child's row, a solo adult, a person the record lists as a
 * child or not at all). The runtime writes it (`openProfileOwned`) and the shell shows it at once (`ShellController`), both from here.
 */
export function adoptedRole(role: ProfileRow['role'], record: FamilyShape, person: string): 'guardian' | null {
  return role === 'adult' && recordRole(record, person) === 'guardian' && restoredRole(record) === 'guardian' ? 'guardian' : null;
}

/** Copies each profile's name and colour from the accepted record for the picker (spec 05 §4); returns how many changed. */
export async function syncLabels(db: DeviceDb, record: FamilyRecord): Promise<number> {
  return db.syncFamilyLabels({ familyId: record.familyId, version: record.version, eventId: record.eventId, members: [...record.guardians, ...record.children].map((m) => ({ person: m.pubkey, name: m.name, colour: m.colour })) });
}

/** Device settings (spec 05 §4, 15 §3): the inactivity timeout before the profile picker returns is 15 minutes unless a guardian sets it. */
export const DEFAULT_INACTIVITY_MINUTES = 15;
const INACTIVITY_KEY = 'inactivity-minutes';

export async function inactivityMinutes(db: DeviceDb): Promise<number> {
  const raw = await db.setting(INACTIVITY_KEY);
  const n = raw === null ? NaN : Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 1440 ? n : DEFAULT_INACTIVITY_MINUTES;
}

export async function setInactivityMinutes(db: DeviceDb, minutes: number): Promise<void> {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error('profile: inactivity must be 1-1440 minutes');
  await db.putSetting(INACTIVITY_KEY, String(minutes));
}
