import type { ExportRefusal, RestoreOutcome } from '../../app/backup';
import type { RekeyResult } from '../../app/rekey';
import { finalRecoveryProblem } from '../settings/errors';
import type { MessageId } from '../t';

// What the export, restore and re-key screens say (plan Task 20): each refusal the app layer returns is worded here as one message id, so the screens hold no strings and the
// mapping is tested. Types only from the app layer: the export, restore and re-key code is never imported by value into the initial bundle.

export function exportProblem(reason: ExportRefusal): MessageId {
  switch (reason) {
    case 'child':
      return 'backup.problem.child';
    case 'add-child-unfinished':
      return 'backup.problem.addChild';
    case 'no-family':
      return 'backup.problem.noFamily';
    case 'unverified':
      return 'backup.problem.unverified';
    case 'failed':
      return 'backup.problem.failed';
  }
}

/** Whether this build keeps the whole file until it is saved, so a very large export is worth a warning first. The desktop app writes it to disk as it is made. */
export const keepsFileWhole = (target: string | undefined): boolean => target !== 'desktop';

export type RestoreFailure = Extract<RestoreOutcome, { ok: false }>;

/** The plain message for a restore that did not finish (spec 05 §9: not-empty, family-mismatch and cannot-open are named; the rest are Fathom's own stops). */
export function restoreProblem(o: RestoreFailure): MessageId {
  switch (o.reason) {
    case 'not-empty':
      return 'setup.restore.problem.notEmpty';
    case 'family-mismatch':
      return 'setup.restore.problem.familyMismatch';
    case 'cannot-open':
      return o.detail === 'newer' ? 'setup.restore.problem.newer' : 'setup.restore.problem.cannotOpen';
    case 'no-family-record':
      return 'setup.restore.problem.noRecord';
    case 'not-a-member':
      return 'setup.restore.problem.notMember';
    case 'stopped':
      return 'setup.restore.problem.stopped';
    case 'declined':
      return 'setup.restore.problem.declined';
    case 'waiting':
      return 'setup.restore.problem.waiting';
    case 'different-identity':
      return 'setup.restore.problem.differentIdentity';
    case 'open-elsewhere':
      return 'setup.restore.problem.openElsewhere';
    case 'no-signer':
      return 'setup.restore.problem.noSigner';
    case 'rekey-under-way':
      return 'setup.restore.rekey';
    case 'no-profile':
    case 'not-restorable':
      return 'setup.restore.problem.notRestorable';
    case 'refused':
      return o.detail === 'signer-refused' ? 'setup.restore.problem.signerRefused' : o.detail === 'read-failed' ? 'setup.restore.problem.readFailed' : 'setup.restore.problem.generic';
  }
}

/**
 * Whether a restore that stopped can never go on (spec 01 §4 "Resuming, in detail"): a file that cannot be opened or is damaged, a family that does not
 * match, a record that does not name the person or no trusted record, and root locks that stay shut. The screen then offers to give the restore up (`abandonRestore`).
 */
export function stopsForGood(f: RestoreFailure): boolean {
  switch (f.reason) {
    case 'cannot-open':
    case 'family-mismatch':
    case 'not-a-member':
    case 'no-family-record':
      return true;
    case 'refused':
      return f.detail === 'locks-stuck';
    default:
      return false;
  }
}

export type RekeyFailure = Exclude<RekeyResult, { ok: true }>;

/** The plain message for a re-key that stopped. `anyway` is "Finish anyway" (spec 15 §4): the old profile changed after it was copied, at the last step. */
export function rekeyProblem(r: RekeyFailure): { id: MessageId; anyway: boolean; cancellable: boolean } {
  const plain = (id: MessageId, cancellable = false): { id: MessageId; anyway: boolean; cancellable: boolean } => ({ id, anyway: false, cancellable });
  switch (r.reason) {
    case 'child-profile':
      return plain('lock.rekey.childBody');
    case 'no-profile':
      return plain('lock.rekey.missing');
    case 'no-family':
    case 'setup-unfinished':
      return plain('lock.rekey.nothingToMove');
    case 'open-elsewhere':
      return plain('lock.rekey.openElsewhere');
    case 'family-unreadable':
      return plain('lock.rekey.familyUnreadable');
    case 'no-rekey':
      return plain('lock.rekey.noRekey');
    case 'different-identity':
      return plain('lock.rekey.differentIdentity');
    case 'pairing-failed':
      return plain('lock.rekey.pairingFailed');
    case 'allow-always-off':
      return plain('setup.allow.why');
    case 'waiting':
      return plain('lock.rekey.waiting');
    case 'needs-pin':
      return plain(r.wrong ? 'lock.wrongPin' : 'lock.rekey.needsPin');
    case 'needs-lock':
      return plain('lock.rekey.needsLock');
    // These two say how many, so the screen writes them itself. Neither has deleted anything: the first can still be given up; the second can't, because the old key has gone.
    // Nothing is signed yet: the screen names what stays removed.
    case 'stay-removed':
    case 'child-device':
    case 'own-device':
    case 'relays':
    case 'keys':
    case 'unseen':
      return plain('lock.rekey.stay', true);
    case 'many-damaged':
      return plain('lock.rekey.stopped', true);
    case 'too-many-damaged':
      return plain('lock.rekey.stopped');
    case 'refused':
      switch (r.detail) {
        case 'old-changed':
          // At the last step the person may finish anyway, after the warning; earlier, the attempt is cancelled and begun again.
          return r.step === 'cleaning' ? { id: 'lock.rekey.changed', anyway: true, cancellable: false } : plain('lock.rekey.changedEarly', true);
        case 'removed-here':
          return plain('lock.rekey.removedHere', true);
        case 'other-unread':
          return plain('lock.rekey.otherUnread', true);
        case 'signer-refused':
          return plain('lock.rekey.signerRefused');
        default: {
          // spec 02 §2: a recovery core marks `final` is shown with its reason; the person's Try again is the only retry.
          const final = r.final === true ? finalRecoveryProblem(r.detail) : null;
          return plain(final ?? 'lock.rekey.stopped');
        }
      }
  }
}

/** A size as one of the size messages and its number (the units are messages, so a translation can change them). */
export function sizeParts(bytes: number): { id: 'backup.sizeKb' | 'backup.sizeMb' | 'backup.sizeGb'; n: string } {
  const kb = bytes / 1024;
  if (kb < 1024) return { id: 'backup.sizeKb', n: String(Math.max(1, Math.round(kb))) };
  const mb = kb / 1024;
  if (mb < 1024) return { id: 'backup.sizeMb', n: mb < 10 ? mb.toFixed(1) : String(Math.round(mb)) };
  return { id: 'backup.sizeGb', n: (mb / 1024).toFixed(1) };
}
