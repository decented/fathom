import type { ProfileRow } from './profiles';

// The device-level store port (spec 05 §4 `fathom-device`): the profile registry, device settings and the exchange between
// profiles on one device. Pure: the IndexedDB and BroadcastChannel adapter is src/lib/platform/browser/device-db.ts, and
// `memoryDeviceDb` (device-db-memory.ts) serves tests and Node. Both run the same contract (device-db.contract.ts).

/** An event in the exchange (spec 05 §4 wire form): the canonical JSON text, byte for byte as signed. */
export interface NewEventRow {
  kind: 'event';
  /** The event id. Event ids and blob hashes are separate key spaces (spec 05 §7): `deleteIds` never matches across kinds. */
  id: string;
  wire: string;
  /** The `v` tag: the tier whose readers may take this row (spec 05 §4 exchange: facts under a tier its person reads). */
  tier: string;
  /** The appending profile; it never takes its own rows back. */
  by: string;
  /** Set on a replay (spec 05 §4 "a new profile starts by taking a replay"): only that profile takes it. */
  to?: string;
}

/** A media blob in the exchange: ciphertext, addressed by its SHA-256. */
export interface NewBlobRow {
  kind: 'blob';
  /** The SHA-256 (hex) of `bytes`. */
  id: string;
  bytes: Uint8Array;
  /** The tier of the fact that cites the blob: a blob goes only to the readers of that fact, so a child never holds a sibling's photo (spec 05 §4, §7 a media reference belongs to one item). */
  tier: string;
  by: string;
  to?: string;
}

export type NewExchangeRow = NewEventRow | NewBlobRow;
export type ExchangeRow = NewExchangeRow & { seq: number };

/** The device settings that belong to one profile (spec 05 §4): when its held rows were last judged, and its replay's marker. `removeProfile` deletes both. */
export const heldJudgedKey = (profile: string): string => `held-judged:${profile}`;
export const replayKey = (target: string): string => `replay:${target}`;

/**
 * The export settings of one profile (spec 05 §4, 15 §2; read by the export reminder, Task 18, written by the export, Task 20): when it last exported (decimal seconds),
 * '1' when it turned the reminder off, when it last said "not now" (decimal seconds), and the browser download nobody has answered for yet (JSON, `ui/backup/export-made.ts`). A re-key carries them to the new profile id (spec 15 §4 "The per-profile device
 * settings are carried over").
 */
export const lastExportKey = (profileId: string): string => `last-export-at:${profileId}`;
export const reminderOffKey = (profileId: string): string => `export-reminder-off:${profileId}`;
export const reminderDismissedKey = (profileId: string): string => `export-reminder-dismissed-at:${profileId}`;
/** The pending id of a restored profile's recovery in the scheduler (it shows in `scheduler.waiting` while it waits); backup.ts registers it, the frame words it. */
export const RESTORE_RECOVER_ID = 'restore-recover';
/**
 * A restored profile's recovery still to do (spec 05 §9, 02 §2; M2 Task 20): written when a file restore has imported everything and the profile's setup is `done`,
 * cleared when the recovery (closing batch, removal of the replaced key, self-binding) has finished. The open session registers the recovery again while it is set,
 * so a reload or a sleeping signer never loses it. JSON: `{ from, label, platform }`.
 */
export const restoreRecoverKey = (profileId: string): string => `restore-recover:${profileId}`;
/** The children's devices a finished restore removed on the person's word, until they have seen that nothing tells the device itself (spec 02 §2): a JSON list of device keys. */
export const restoreTellKey = (profileId: string): string => `restore-tell:${profileId}`;
/** What a restore on this device knew of the children's devices that the replaced ones had set up (spec 02 §2 "A child's device that can't be seen yet"), child-devices.ts `SeenKids`. */
export const restoreSeenKey = (profileId: string): string => `restore-seen:${profileId}`;
/**
 * A guardian's allowance for one child profile to change their own lock (spec 15 §3, 05 §4): '1' when allowed, no setting when not. `removeProfile` deletes it with the
 * child's profile, so a profile id that is gone leaves nothing behind.
 */
export const childLockSelfKey = (childProfileId: string): string => `child-lock-self:${childProfileId}`;
/** Per-profile browser notification consent/default lead and opaque delivery hashes; device-local, carried over by re-key and removed with the profile. */
export const notificationPreferencesKey = (profileId: string): string => `notification-preferences:${profileId}`;
export const notificationDeliveredKey = (profileId: string): string => `notification-delivered:${profileId}`;
export const notificationSettingKeys: ReadonlyArray<(profileId: string) => string> = [notificationPreferencesKey, notificationDeliveredKey];
/**
 * Settings, Devices: the counts of items cut from a retired device that the person has dismissed with Done (ui/settings/holes.ts), JSON `{ <device key>: <count> }`. A re-key
 * carries it to the new profile; a device's line shows again only when its count grows.
 */
export const holesDoneKey = (profileId: string): string => `retired-holes-done:${profileId}`;
/**
 * Followed community calendars of one profile (C2; spec 09 §13): JSON `{ v: 1, follows, copies }`, device-local and never synced or exported. A re-key carries it to the new
 * profile id; `removeProfile` and device removal delete it. The cache of the last good signed events (refetchable, so NOT carried by a re-key) lives apart under `communityCacheKey`.
 */
export const communitiesKey = (profileId: string): string => `communities:${profileId}`;
export const communityCacheKey = (profileId: string): string => `community-cache:${profileId}`;
/**
 * Named calendars hidden on the Calendar screen of one profile (spec 09 §14, app/calendar-layers.ts): JSON `{ v: 1, hidden: [<calendar item id>, ...] }`, absent when every calendar
 * is shown. A view choice only, device-local, never synced or exported. A re-key carries it to the new profile id; `removeProfile` and device removal delete it.
 */
export const exportAskedKey = (profileId: string): string => `export-asked:${profileId}`;
export const calendarLayersKey = (profileId: string): string => `calendar-layers:${profileId}`;
/**
 * Timestamping (M7 finish, D1/D4): an adult profile's opt-in and its local queue of batches waiting for a Bitcoin attestation, one JSON value (app/stamp.ts); absent
 * means off. Device-local, never synced; turning it off deletes it. A re-key carries it to the new profile id; `removeProfile` deletes it.
 */
export const timestampsKey = (profileId: string): string => `timestamps:${profileId}`;
export const exportSettingKeys: ReadonlyArray<(profileId: string) => string> = [lastExportKey, reminderOffKey, reminderDismissedKey, exportAskedKey];
/**
 * A guardian profile's family flows under way (spec 05 §4, 15 §3 "Family flows under way"): a plain device setting, JSON `{ v: 1, flows: [...] }` with each flow's kind, step and ids,
 * never names (family-making.ts). It is plain because a re-key of a profile whose lock is forgotten has no keys to read the sealed progress with, and reads this instead.
 * `removeProfile` deletes it with the profile.
 */
export const familyMakingKey = (guardianProfileId: string): string => `family-making:${guardianProfileId}`;
/**
 * Every per-profile device setting a re-key deals with (spec 15 §4 "The per-profile device settings are carried over"; 05 §4), each for the old profile id: the export settings are
 * copied to the new id at the cleaning (`carriedSettingKeys`); `restore-recover` is copied when the re-key begins and cleared by its recovery; `family-making` is rebuilt for the
 * new id by the re-key's family step (rekey.ts), not copied. All of them are deleted for the old id. `child-lock-self` belongs to a child profile, whose id a guardian's re-key does
 * not change; `held-judged` and `replay` are the exchange's bookkeeping, per source and target.
 */
export const carriedSettingKeys: ReadonlyArray<(profileId: string) => string> = [...exportSettingKeys, ...notificationSettingKeys, holesDoneKey, communitiesKey, calendarLayersKey, timestampsKey, restoreTellKey, restoreSeenKey];
export const profileSettingKeys: ReadonlyArray<(profileId: string) => string> = [...carriedSettingKeys, restoreRecoverKey, familyMakingKey, communityCacheKey];
/** The per-profile settings `removeProfile` deletes with the profile (spec 05 §4: profile ids are never reused, so they would only linger); both adapters loop over this list. */
export const removedWithProfileKeys: ReadonlyArray<(profileId: string) => string> = [heldJudgedKey, replayKey, childLockSelfKey, ...profileSettingKeys];

/** What a row weighs for the byte bounds (spec 05 §4 "chunks bounded by bytes"): a blob's bytes, an event's wire text. */
export const rowBytes = (r: NewExchangeRow): number => (r.kind === 'blob' ? r.bytes.length : r.wire.length);

/**
 * How many of the leading `sizes` fit in `maxBytes` (spec 05 §4): always at least one when there is any, so a single large
 * blob goes alone, and never more than the cap otherwise. Shared by every adapter so they bound identically.
 */
export function withinBytes(sizes: readonly number[], maxBytes: number): number {
  let total = 0;
  for (let i = 0; i < sizes.length; i++) {
    total += sizes[i]!;
    if (total > maxBytes) return Math.max(1, i);
  }
  return sizes.length;
}

/** The exchange's size (spec 05 §4 "Settings shows the exchange's size"): rows, bytes and the oldest `seq` held, null when empty. */
export interface ExchangeSize {
  rows: number;
  bytes: number;
  oldest: number | null;
}

/**
 * What `advance` moves. `cursor` and `published` never go backwards. `hold` marks exchange rows held back for the profile and
 * `release` ends that (spec 05 §4 held rows); they are written in the same transaction as the cursor, so a crash leaves a
 * row either passed-and-held or not passed.
 */
export interface ProfileAdvance {
  cursor?: number;
  published?: number;
  hold?: readonly number[];
  release?: readonly number[];
}

/**
 * What a profile may change after creation. `cursor` and `published` move only through `advance`, which never goes backwards; `setup` only
 * through `updateSetup` (spec 01 §4 "Resuming, in detail": first-run progress is compare-and-set, and a plain patch must not bypass it).
 */
export type ProfilePatch = Partial<Pick<ProfileRow, 'role' | 'name' | 'colour' | 'lock' | 'lockRequired' | 'unlisted' | 'inFamily' | 'vault' | 'vaultVersion' | 'familyId' | 'anchor' | 'replaced'>>;

/** A compare-and-set write of first-run progress (spec 01 §4 "Resuming, in detail"): the new `setup` is required, the rest of the patch is optional. */
export type SetupPatch = ProfilePatch & { setup: NonNullable<ProfileRow['setup']> };

/** `conflict`: the stored `setup.seq` was not the one expected, and nothing was written. `no-profile`: there is no such row. */
export type UpdateSetupResult = { ok: true; row: ProfileRow } | { ok: false; reason: 'conflict' | 'no-profile' };

/** The `seq` a stored `setup` carries (first-run progress, spec 01 §4), or null when it has none. */
export const setupSeq = (setup: ProfileRow['setup']): number | null => {
  const n = setup?.['seq'];
  return typeof n === 'number' && Number.isSafeInteger(n) ? n : null;
};

/** The erased ids of one settle (spec 05 §7): event ids and blob hashes are separate key spaces and are never matched across. */
export interface ErasedRowIds {
  events: readonly string[];
  blobs: readonly string[];
}

export class DuplicateProfile extends Error {
  constructor(id: string) {
    super(`a profile with id ${id} already exists`);
    this.name = 'DuplicateProfile';
  }
}

export type ProfileInsert = Omit<ProfileRow, 'cursor' | 'published' | 'deviceSetup'>;
export class DeviceSetupProfileConflict extends Error {
  constructor(readonly reason: 'marker-owned' | 'invalid-reservation' | 'invalid-patch' | 'person-present' | 'target-reserved' | 'device-present' | 'target-device-reserved' | 'target-removing') {
    super(reason); this.name = 'DeviceSetupProfileConflict';
  }
}
export const hasDeviceSetupReservation = (row: object): boolean => Object.hasOwn(row, 'deviceSetup');
export function assertNoDeviceSetupMarker(value: object): void {
  if (hasDeviceSetupReservation(value)) throw new DeviceSetupProfileConflict('marker-owned');
}
/** Own the admitted patch before any provider/transaction callback; immutable identity fields
 * cannot be smuggled through a runtime cast to bypass same-person reservation admission. */
export function captureProfilePatch<T extends ProfilePatch>(input: T, setup = false): T {
  assertNoDeviceSetupMarker(input);
  const patch = { ...input }; assertNoDeviceSetupMarker(patch);
  if (setup && Object.hasOwn(patch, 'setup')) {
    const owned = patch as T & Partial<SetupPatch>;
    owned.setup = { ...owned.setup };
  }
  return patch;
}

/** Picker label copies are stamped by the accepted family record; newer versions win and same-version ties use the lower signed event id (01 §3). */
export interface FamilyLabels {
  familyId: string;
  version: number;
  eventId: string;
  members: readonly { person: string; name: string; colour: string }[];
}
export const familyLabelsKey = (familyId: string): string => `family-labels:${familyId}`;


export interface DeviceDb {
  /** Every profile, oldest first (by `createdAt`, then id). */
  profiles(): Promise<ProfileRow[]>;
  profile(id: string): Promise<ProfileRow | null>;
  /**
   * Adds a profile. Its `cursor` is the exchange head read in the same transaction (spec 05 §4: history comes from a
   * replay, and rows already past every other cursor may be gone), `published` is 0. Throws `DuplicateProfile`.
   * The profiles `row.replaced` names leave the list in the same write, with what `removeProfile` deletes, so no stop leaves both or neither (spec 01 §7).
   */
  addProfile(row: ProfileInsert): Promise<ProfileRow>;
  /** Atomically exclude every current same-person row and add this row WITH its opaque target
   * reservation. Ordinary addProfile rejects a same-person target reservation in its own tx.
   * The target factory must first verify the actual signer identity and own a fresh namespace. */
  reserveDeviceSetupProfile(row: ProfileInsert, reservation: string): Promise<ProfileRow>;
  /** Merges the patch into the stored row in one transaction (so it can't undo a concurrent `advance`); null when there is no such profile. */
  updateProfile(id: string, patch: ProfilePatch): Promise<ProfileRow | null>;
  /** Atomically compare the family's persisted record stamp, copy labels to its matching profiles and keep the stamp. Stale records change nothing. */
  syncFamilyLabels(update: FamilyLabels): Promise<number>;
  /**
   * Merges the patch into the stored row, in one transaction, only if the stored `setup.seq` equals `expectSeq` (null: the row has no
   * setup, or one without a `seq`). Spec 01 §4 "Resuming, in detail": first-run progress is written compare-and-set, so an answer changed
   * by one step is never overwritten by another that read the row before. Nothing is written on a conflict.
   */
  updateSetup(id: string, expectSeq: number | null, patch: SetupPatch): Promise<UpdateSetupResult>;
  /** Raises `cursor` and/or `published` to at least the given values and applies `hold`/`release`, in one transaction; never lowers either. */
  advance(id: string, to: ProfileAdvance): Promise<void>;
  /** The `seq`s held back for the profile (spec 05 §4: a tier its accepted record doesn't list), ascending. Each pins pruning. */
  held(profile: string): Promise<number[]>;
  /** Removes a profile, its held rows and all its profile settings; its cursor then stops holding rows back (spec 05 §4). Harmless when there is none. */
  removeProfile(id: string): Promise<void>;

  /** Device settings (spec 05 §4), opaque strings by key. */
  setting(key: string): Promise<string | null>;
  /** null deletes the key. */
  putSetting(key: string, value: string | null): Promise<void>;

  /**
   * Appends rows to the exchange, in array order, in ONE transaction: each gets the next `seq` (strictly increasing, never
   * reused, even after a delete). With `published`, the profile's `published` is compared and advanced in the same
   * transaction (spec 05 §4: a crash can't leave rows appended but `published` behind, so a reopen never appends twice).
   * Returns null, appending nothing, when `published.from` is not the stored value (another writer got there first) or
   * the profile is gone. Announces the new head to `onAppend` listeners (this instance directly, other tabs by channel).
   */
  append(rows: readonly NewExchangeRow[], published?: { profile: string; from: number; to: number }): Promise<ExchangeRow[] | null>;
  /**
   * Rows with `seq` greater than the argument, oldest first, at most `limit` and (spec 05 §4 byte-bounded chunks) at most
   * `maxBytes` of `rowBytes` in all, except that a first row larger than that comes alone. Adapters read a blob's bytes
   * only for the rows they return.
   */
  after(seq: number, limit?: number, maxBytes?: number): Promise<ExchangeRow[]>;
  /**
   * The rows at these `seq`s, in the order given, bounded like `after`. `consumed` is how many leading `seqs` were looked
   * at (rows that no longer exist are counted and not returned), so the caller continues from `seqs.slice(consumed)`.
   */
  rowsAt(seqs: readonly number[], maxBytes?: number): Promise<{ rows: ExchangeRow[]; consumed: number }>;
  /** Whether a blob row with this hash, in this tier and with this `to` (absent means a row for everyone), is in the exchange (spec 05 §7 one row per hash and tier). */
  hasBlob(hash: string, tier: string, to?: string): Promise<boolean>;
  /** Row count, bytes and oldest `seq` of the exchange, read from row metadata (no blob bytes). */
  exchangeSize(): Promise<ExchangeSize>;
  /** The highest `seq` ever assigned (0 when none), kept even after the rows are deleted. */
  head(): Promise<number>;
  /**
   * Deletes every row with `seq` at most the first argument, except the `seq`s in `except` (spec 05 §4: a held row pins only
   * itself); a deleted blob row takes its bytes with it. Returns how many rows went.
   */
  deleteThrough(seq: number, except?: ReadonlySet<number>): Promise<number>;
  /** Deletes the event rows with these ids and the blob rows with these hashes, each in its own key space (spec 05 §7), and any hold on them. */
  deleteIds(ids: ErasedRowIds): Promise<number>;
  /** Called with the new head after rows are appended, by this instance or another tab. Returns the unsubscribe. */
  onAppend(fn: (head: number) => void): () => void;
  close(): Promise<void>;
}
