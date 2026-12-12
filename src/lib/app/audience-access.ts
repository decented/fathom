import { HEX32, HEX64, itemKey, type Snapshot } from '../core';
import { isPlainObject } from '../core/facts/content';
import { parseEpochId } from '../core/keys/vault';
import { readership, tierIn, type EpochAccess } from './readership';
import { copyFollowAllowance } from './walk-allowances';

export interface AudiencePolicy {
  owner: string;
  vaultId: string;
  tierId: string;
  /** Current family guardians plus explicitly selected current children. */
  members: string[];
  epochs: { id: string; rootFp: string }[];
}

/** A delayed grant must still use the exact accepted record and owner config
 * captured before opening another profile. Same-version winners and config-only
 * changes both invalidate it before any further key write. */
export function audienceSourceUnchanged(before: Snapshot, after: Snapshot | null, owner: string): boolean {
  const record = before.records.at(-1);
  const vault = record?.vaults.find((v) => v.pubkey === owner);
  if (!after || !record || !vault || after.records.at(-1)?.eventId !== record.eventId) return false;
  const a = configFactIds(before, owner, vault.vaultId); const b = configFactIds(after, owner, vault.vaultId);
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The accepted facts that make up the owner's private `vault.config`, sorted; null when there is none. */
function configFactIds(snap: Snapshot, owner: string, vaultId: string): string[] | null {
  const ids = snap.model.items.get(itemKey(owner, vaultId, 'vault.config'))?.result.state?.factIds ?? null;
  return ids === null ? null : [...ids].sort();
}

/** The same identity `audienceSourceUnchanged` compares, as one value: the accepted family record and the facts of the owner's `vault.config`. Two snapshots with
 * the same key leave the owner's audiences, and so what a child profile is owed, as they were; null when the owner has no vault in the accepted record. */
export function audienceSourceKey(snap: Snapshot | null, owner: string): string | null {
  const record = snap?.records.at(-1);
  const vault = record?.vaults.find((v) => v.pubkey === owner);
  if (!snap || !record || !vault) return null;
  return JSON.stringify([record.eventId, configFactIds(snap, owner, vault.vaultId)]);
}

/** Only an accepted owner-authored private vault.config supplies audience membership.
 * The actual signed-record tier mapping decides ownership/class; convenience fields do not. */
export function audiencePolicy(snap: Snapshot, tierId: string): AudiencePolicy | null {
  const record = snap.records.at(-1);
  if (!record || !HEX32.test(tierId)) return null;
  const place = tierIn(record, tierId);
  if (!place || ['own', 'keepers', 'private', 'family'].includes(place.name) || !record.guardians.some((g) => g.pubkey === place.owner)) return null;
  const vault = record.vaults.find((v) => v.pubkey === place.owner);
  if (!vault) return null;
  const state = snap.model.items.get(itemKey(place.owner, vault.vaultId, 'vault.config'))?.result.state;
  if (!state || state.tombstoned || state.fields.vault !== vault.vaultId || !isPlainObject(state.fields.tiers)) return null;
  const tier = state.fields.tiers[tierId];
  if (!isPlainObject(tier) || !Array.isArray(tier.members) || !tier.members.every((m) => typeof m === 'string' && HEX64.test(m)) || !Array.isArray(tier.epochs)) return null;
  const children = new Set(record.children.map((c) => c.pubkey));
  const members = [...new Set([...record.guardians.map((g) => g.pubkey), ...tier.members.filter((m): m is string => typeof m === 'string' && children.has(m))])].sort();
  const epochs: AudiencePolicy['epochs'] = [];
  for (const epoch of tier.epochs) {
    if (!isPlainObject(epoch) || typeof epoch.id !== 'string' || typeof epoch.root_fp !== 'string' || !HEX64.test(epoch.root_fp)) return null;
    const parsed = parseEpochId(epoch.id);
    if (!parsed || parsed.fp8 !== epoch.root_fp.slice(0, 8)) return null;
    epochs.push({ id: epoch.id, rootFp: epoch.root_fp });
  }
  return { owner: place.owner, vaultId: vault.vaultId, tierId, members, epochs };
}

/** Projection access must be supplied by the actual viewer's session. A guardian's
 * full snapshot/capability cannot impersonate a child, even when it has every root. */
export function canReadAudience(snap: Snapshot, viewer: string, tierId: string, epochId: string, access: EpochAccess): boolean {
  const record = snap.records.at(-1);
  const place = record ? tierIn(record, tierId) : null;
  if (!record || !place || ['own', 'keepers', 'private', 'family'].includes(place.name) || access.person !== viewer) return false;
  return readership(record, viewer, tierId, epochId, access) === 'reads' && access.canReadEpoch(tierId, epochId);
}

/** Composition-root adapter shared by calendar, Today, guidance and reminder views. `profile` is the open profile (its copy links say which follow a copy came from), or null for a caller that draws no copies. */
export function calendarAccess(snap: Snapshot, access: EpochAccess, profile: string | null): import('../views/calendar').CalendarAccess {
  return {
    canReadAudience(query) {
      const record = snap.records.at(-1);
      const place = record ? tierIn(record, query.tierId) : null;
      return query.epochId !== undefined && place?.owner === query.owner && canReadAudience(snap, query.viewer, query.tierId, query.epochId, access);
    },
    audienceMembers(query) {
      if (query.viewer !== access.person) return null;
      const policy = audiencePolicy(snap, query.tierId);
      return policy?.owner === query.owner ? policy.members : null;
    },
    // A copy's walks are spent from its follow's allowance when this profile's copy links name the follow; else from its bucket's (views/calendar.ts).
    copyWalkAllowance: (copy) => profile === null ? undefined : copyFollowAllowance(profile, copy),
  };
}
