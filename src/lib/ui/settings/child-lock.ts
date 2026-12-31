import { childLockSelfKey, type DeviceDb } from '../../app/device-db';
import type { ProfileRow } from '../../app/profiles';

export { childLockSelfKey };

// "A child's own lock" (spec 15 §3, 05 §4): a child changes their own lock only when a guardian has allowed it for that child. It is a device setting per child
// profile, `child-lock-self:<profile id>`, off by default (no setting). A guardian can always set or reset a child's lock whatever this says.

/** Whether a guardian has let this child change their own lock. Anything but the saved "on" counts as off. */
export async function childMayChangeLock(db: Pick<DeviceDb, 'setting'>, childProfileId: string): Promise<boolean> {
  return (await db.setting(childLockSelfKey(childProfileId))) === '1';
}

/** A guardian lets the child change their own lock, or takes that back (the setting is removed: off is the default). */
export async function allowChildLockChange(db: Pick<DeviceDb, 'putSetting'>, childProfileId: string, allowed: boolean): Promise<void> {
  await db.putSetting(childLockSelfKey(childProfileId), allowed ? '1' : null);
}

/** Whether a guardian of this child's family has a finished profile on this device: only there can a child's lock be set or reset (spec 15 §3). */
export function guardianOnThisDevice(child: Pick<ProfileRow, 'familyId'>, profiles: readonly Pick<ProfileRow, 'id' | 'role' | 'familyId'>[], unfinished: readonly { profileId: string }[]): boolean {
  return profiles.some((p) => p.role === 'guardian' && p.familyId === child.familyId && !unfinished.some((u) => u.profileId === p.id));
}
