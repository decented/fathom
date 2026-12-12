import { hasDeviceSetupReservation, type DeviceDb } from './device-db';
import type { ProfileRow } from './profiles';

export class DeviceSetupProfileHeld extends Error {
  constructor(readonly reason: 'device-setup-pending' | 'profile-changed') {
    super(reason); this.name = 'DeviceSetupProfileHeld';
  }
}
export type ProfileIdentity = Pick<ProfileRow, 'id' | 'person' | 'device'>;
/** Registry presence is a hold, including malformed values; no setup/completed flag overrides it. */
export function assertOrdinaryProfile(row: ProfileRow | null, expected: ProfileIdentity): asserts row is ProfileRow {
  if (!row || row.id !== expected.id || row.person !== expected.person || row.device !== expected.device) throw new DeviceSetupProfileHeld('profile-changed');
  if (hasDeviceSetupReservation(row)) throw new DeviceSetupProfileHeld('device-setup-pending');
}
export async function readOrdinaryProfile(db: Pick<DeviceDb, 'profile'>, expected: ProfileIdentity): Promise<ProfileRow> {
  const row = await db.profile(expected.id); assertOrdinaryProfile(row, expected); return row;
}
