import type { Waiting } from '../../app/scheduler';
import { finalRecoveryProblem, waitingReason } from '../settings/errors';
import type { MessageId } from '../t';

// What the app tells a person while it is finishing a restore (spec 01 §4 "Resuming, in detail": "Until recovery has finished, the app says it is finishing the restore and holds new
// saves"). A pure map from the scheduler's entry for the recovery (`RECOVERY_ID` in backup.ts) to the banner's words, like `flowView` for the family flows: no message is built in a
// script, only chosen.

export type FinishingView =
  /** Running, or about to run: nothing to wait for that can be named yet. */
  | { id: 'restore.finishing.running'; retry: false }
  /** Waiting on something outside Fathom (Signet, the network), named by `reason`; it carries on by itself unless `retry`. */
  | { id: 'restore.finishing.waiting'; reason: MessageId; retry: boolean }
  /** The recovery stopped and says why. `retry`: Try again may help. */
  | { id: 'restore.finishing.stopped'; retry: boolean }
  /** The record lists another live device of the person: Try again may help once that device is gone, and the restore can be given up (`abandonRestore`; spec 01 §4 "A refusal there offers giving up"). */
  | { id: 'restore.finishing.otherDevice'; retry: boolean; giveUp: true }
  /** Core says nothing will change by trying again (`stuck:*`, `cut-mismatch`, `child-tier-missing`, spec 02 §2): the reason is shown and the person asks again; it never runs on a timer. */
  | { id: 'restore.finishing.final'; reason: MessageId; retry: true }
  /** The recovery note cannot be read: Try again (it may turn out to be done already) or `stop`, which clears the note after a warning (`stopFinishingRestore` in backup.ts). */
  | { id: 'restore.finishing.corrupt'; retry: true; stop: true };

export function finishingView(w: Waiting | undefined): FinishingView {
  if (w === undefined) return { id: 'restore.finishing.running', retry: false };
  if (w.reason !== 'signer-refused') return { id: 'restore.finishing.waiting', reason: waitingReason(w.reason), retry: false };
  switch (w.detail) {
    case 'other-device':
      return { id: 'restore.finishing.otherDevice', retry: true, giveUp: true };
    case 'corrupt-setup':
      return { id: 'restore.finishing.corrupt', retry: true, stop: true };
    case 'signer-refused':
      return { id: 'restore.finishing.waiting', reason: waitingReason('signer-refused'), retry: true };
    default: {
      const final = w.detail === undefined ? null : finalRecoveryProblem(w.detail);
      return final === null ? { id: 'restore.finishing.stopped', retry: true } : { id: 'restore.finishing.final', reason: final, retry: true };
    }
  }
}
