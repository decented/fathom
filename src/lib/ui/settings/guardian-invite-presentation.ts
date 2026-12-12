import { encodeGuardianInvite, guardianInviteLink, type GuardianInvite } from '../../app/guardian-invite-link';
import type { BuildTarget } from '../../platform/target';

// App origins belong to this device. Share the existing typed invitation payload directly; the join decoder already accepts it, with the same pinned anchor and one-time code.
export function guardianInvitePresentation(invite: GuardianInvite, target: BuildTarget, origin: string): { kind: 'code' | 'link'; value: string } {
  return target === 'web' ? { kind: 'link', value: guardianInviteLink(origin, invite) } : { kind: 'code', value: encodeGuardianInvite(invite) };
}
