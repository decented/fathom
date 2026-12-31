import * as nip19 from 'nostr-tools/nip19';
import type { MessageId } from '../t';
import { beginProblem } from './flow-errors';

export const NAME_MAX = 40;

/** A Signet ID as a person gives it: an `npub1…`, or 64 hex characters. */
export function signetIdOf(text: string): string | null {
  const s = text.trim();
  if (/^[0-9a-f]{64}$/.test(s)) return s;
  try {
    const d = nip19.decode(s);
    return d.type === 'npub' ? d.data : null;
  } catch {
    return null;
  }
}

/** Which field of the "Add a guardian" form is wrong, by the rule the flow itself checks (app/add-guardian.ts, which is loaded only when it starts). */
export const guardianErrors = (v: { guardian: string; name: string }): { key: boolean; name: boolean } =>
  ({ key: signetIdOf(v.guardian) === null, name: v.name.trim().length < 1 || v.name.trim().length > NAME_MAX });

/** Why a guardian can't be added, or invited again, now. */
export function guardianProblem(reason: string): MessageId {
  switch (reason) {
    case 'invalid': return 'family.guardian.invalid';
    case 'already-member': return 'family.guardian.member';
    case 'needs-sync': return 'family.guardian.needsSync';
    case 'child-root-missing': return 'family.guardian.childRootMissing';
    case 'no-first-version': return 'family.guardian.noFirstVersion';
    case 'chain-too-long': return 'family.guardian.chainTooLong';
    default: return beginProblem(reason);
  }
}
