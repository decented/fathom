import { DeviceSetupProfileConflict, hasDeviceSetupReservation, type ProfileInsert, type ProfilePatch } from './device-db';
import type { ProfileRow } from './profiles';
import { dbName } from '../core/store/store';

// Runtime identity/marker admission belongs to the transaction owner. The browser loads
// this policy with its profile-write module, after capturing inputs and before starting IDB.
export function assertProfilePatch(patch: ProfilePatch, setup: boolean): void {
  for (const key of Object.keys(patch)) if (!['role', 'name', 'colour', 'lock', 'lockRequired', 'unlisted', 'inFamily', 'vault', 'vaultVersion', 'familyId', 'anchor', 'replaced'].includes(key) && !(setup && key === 'setup')) {
    throw new DeviceSetupProfileConflict('invalid-patch');
  }
}
export function captureDeviceSetupReservation(value: unknown): string {
  if (typeof value !== 'string' || value.length !== 32 || !/^[0-9a-f]{32}$/.test(value)) throw new DeviceSetupProfileConflict('invalid-reservation');
  return value;
}
/** Called only on the profiles snapshot inside the adapter's actual write transaction. */
export function assertDeviceSetupProfileAdmission(existing: readonly ProfileRow[], row: ProfileInsert, target: boolean): void {
  const databaseOf = (device: string): string => {
    if (typeof device !== 'string') throw new TypeError('Invalid profile device namespace');
    return dbName(device);
  };
  let database = target ? databaseOf(row.device) : undefined;
  for (const profile of existing) {
    const reserved = hasDeviceSetupReservation(profile);
    if (profile.person === row.person) {
      if (target) throw new DeviceSetupProfileConflict('person-present');
      if (reserved) throw new DeviceSetupProfileConflict('target-reserved');
    }
    if (target || reserved) {
      database ??= databaseOf(row.device);
      if (databaseOf(profile.device) === database) throw new DeviceSetupProfileConflict(target ? 'device-present' : 'target-device-reserved');
    }
  }
}

/** The rows that leave the list in the write that adds `row` (`ProfileRow.replaced`), and those that stay. A set-up in progress is never one of them. */
export function replacedRows(existing: readonly ProfileRow[], row: ProfileInsert): { gone: ProfileRow[]; rest: ProfileRow[] } {
  const named = (p: ProfileRow): boolean => (row.replaced ?? []).some((r) => r.id === p.id && r.device === p.device);
  const gone = existing.filter(named);
  if (gone.some(hasDeviceSetupReservation)) throw new DeviceSetupProfileConflict('target-reserved');
  return { gone, rest: existing.filter((p) => !named(p)) };
}

/** A durable removal intent is owned by the separate authenticated removal flow. */
export function assertNoDeviceSetupRemoval(row: ProfileRow | undefined): void {
  if (row && Object.hasOwn(row, 'deviceSetup') && typeof row.deviceSetup === 'string' && row.deviceSetup.startsWith('rm1:')) {
    throw new DeviceSetupProfileConflict('target-removing');
  }
}
