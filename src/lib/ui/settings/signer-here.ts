import type { ProfileRole } from '../../app/profiles';

/**
 * Whether to describe signer connections on this device (spec 14 §10). A child's profile opens no signer connection (spec 15 §3), but an adult or guardian
 * on the same device does. Roles do not identify the transport: the wording must distinguish relay connections from the direct Android connection.
 * Signing information is left out only when every profile on the device is a child's.
 */
export function signerHere(profile: { role: ProfileRole } | null, profiles: readonly { role: ProfileRole }[]): boolean {
  return profile?.role !== 'child' || profiles.some((p) => p.role !== 'child');
}
