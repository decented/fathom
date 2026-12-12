import type { Waiting } from '../../app/scheduler';
import type { MessageId } from '../t';

// The words the first page needs for a scheduler entry (spec 14 §3, 15 §3, §6): the sync panel's reason for a wait and a final recovery's reason. A pure map: no message is built
// in a script, only chosen. The family screens' own words (`flowView`, `beginProblem`, `waitingItem`) are in ./flow-errors, which loads with those screens.

/**
 * What a recovery that core marks `final` says (spec 02 §2 "never looping silently": a round that made no progress and will not by itself): `stuck:<why>`, `cut-mismatch` and
 * `child-tier-missing`. Fathom shows the reason and tries again only when the person asks. Null for a reason that is not one of these.
 */
export function finalRecoveryProblem(reason: string): MessageId | null {
  const r = reason.replace(/^recover: /, '');
  if (r === 'cut-mismatch') return 'recover.final.cutMismatch';
  if (r === 'child-tier-missing') return 'recover.final.childTier';
  if (r.startsWith('stuck:')) return 'recover.final.stuck';
  return null;
}

/** The sync panel's words for what a scheduler entry is waiting on (spec 15 §6: "every waiting state names what it is waiting for in plain words"). */
export function waitingReason(reason: Waiting['reason']): MessageId {
  switch (reason) {
    case 'offline':
      return 'sync.waiting.offline';
    case 'cant-reach-signer':
      return 'sync.waiting.cantReach';
    case 'needs-signer':
      return 'sync.waiting.needsSigner';
    case 'signer-asleep':
      return 'sync.waiting.asleep';
    case 'needs-answer':
      return 'sync.waiting.needsAnswer';
    case 'child-busy':
      return 'sync.waiting.childBusy';
    case 'working':
      return 'sync.waiting.working';
    case 'signer-refused':
      return 'sync.waiting.refused';
    case 'no-guardian-link':
      return 'sync.waiting.noLink';
    case 'key-lost':
      return 'sync.waiting.keyLost';
    case 'no-escrow':
      return 'sync.waiting.noEscrow';
  }
}
