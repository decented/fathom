import type { Waiting } from '../../app/scheduler';
import type { MessageId } from '../t';
import { finalRecoveryProblem } from './errors';

// How the family flows' waiting and refused outcomes are worded (spec 14 §3, 15 §3; family.ts / child-profile.ts `PendingOutcome.detail`). A pure map from the
// scheduler's entry for the flow, like `workView` for first run: no message is built in a script, only chosen. Apart from ./errors, whose `waitingReason` and
// `finalRecoveryProblem` the first page uses: the words of the family screens (and the messages they name) load with those screens.

export type FlowView =
  /** Waiting on something outside Fathom, named. It carries on by itself. */
  | { kind: 'waiting'; what: MessageId }
  /** The flow stopped and says why. `retry`: Try again may help. `drop`: the closing batch cannot be had, so the guardian may remove without it (02 §4). */
  | { kind: 'problem'; why: MessageId; retry: boolean; drop: boolean };

const PROBLEMS: Readonly<Record<string, { why: MessageId; retry: boolean }>> = {
  'signer-refused': { why: 'family.problem.signerRefused', retry: true },
  'closing-batch-refused': { why: 'family.problem.closingBatchRefused', retry: true },
  // A child's own device: its row says it with the child's name and the number of items, and offers both ways on (ChildWritingRefused.svelte).
  'child-writing-refused': { why: 'family.problem.closingBatchRefused', retry: true },
  'removal-batch-refused': { why: 'family.problem.removalBatchRefused', retry: true },
  'removal-not-signed': { why: 'family.problem.removalNotSigned', retry: true },
  'stay-not-signed': { why: 'family.problem.removalNotSigned', retry: true }, // the Devices page names the device instead (StayUnconfirmed.svelte)
  'removal-void': { why: 'devices.remove.void', retry: false },
  'not-own-device': { why: 'devices.remove.notOwn', retry: false },
  'removal-unread': { why: 'devices.remove.unread', retry: false },
  'remover-removed': { why: 'devices.remove.removerRemoved', retry: false },
  'missing-keys': { why: 'devices.remove.missingKeys', retry: false },
  'bad-signature': { why: 'family.problem.badSignature', retry: true },
  'wrong-persona': { why: 'family.problem.wrongPersona', retry: false },
  'already-member': { why: 'family.problem.alreadyMember', retry: false },
  'needs-guardian-lock': { why: 'family.problem.needsLock', retry: false },
  'corrupt-setup': { why: 'family.problem.corrupt', retry: false },
  'not-managing-guardian': { why: 'family.problem.notManaging', retry: false },
  'too-many-devices': { why: 'family.begin.tooManyDevices', retry: false },
  'answer-not-saved': { why: 'family.problem.answerNotSaved', retry: true },
  'no-family-record': { why: 'family.problem.noRecord', retry: true },
  'unconfirmed-work': { why: 'family.problem.unconfirmedWork', retry: true },
  'child-busy': { why: 'family.problem.childBusy', retry: true },
  'child-key-lost': { why: 'family.problem.childKeyLost', retry: false },
  'child-no-device-key': { why: 'family.problem.childKeyLost', retry: false },
  'no-escrow': { why: 'family.problem.childKeyLost', retry: false },
  'child-link-gone': { why: 'family.problem.childLinkGone', retry: false },
  'seed: invalid-existing-queue': { why: 'storage.seedProblem', retry: true },
  'seed: storage-error': { why: 'storage.seedProblem', retry: true },
  'seed: no-progress': { why: 'storage.seedProblem', retry: true },
};

/** What a flow's scheduler entry says; null when it is not waiting, and for a decline (the person said no; nothing to explain). */
export function flowView(w: Pick<Waiting, 'reason' | 'detail'> | undefined): FlowView | null {
  if (!w) return null;
  switch (w.reason) {
    case 'offline':
      return { kind: 'waiting', what: 'family.wait.offline' };
    case 'cant-reach-signer':
      return { kind: 'waiting', what: 'family.wait.cantReach' };
    case 'needs-signer':
      return { kind: 'waiting', what: 'family.wait.needsSigner' };
    case 'signer-asleep':
      return { kind: 'waiting', what: 'family.wait.asleep' };
    case 'needs-answer':
      return { kind: 'waiting', what: 'family.wait.needsAnswer' };
    case 'child-busy':
      return { kind: 'waiting', what: 'family.wait.childBusy' };
    case 'working':
      return { kind: 'waiting', what: 'family.wait.working' };
    case 'no-guardian-link':
    case 'key-lost':
      return { kind: 'waiting', what: 'family.wait.other' };
    case 'no-escrow':
      return { kind: 'waiting', what: 'family.wait.noEscrow' };
    case 'signer-refused': {
      if (w.detail === 'declined' || w.detail === 'set-up-again-declined' || w.detail === 'set-up-again-kept' || w.detail === 'added-elsewhere') return null; // the last two are told on their own (`familyHost.notMade`, `addedElsewhere`)
      const known = w.detail === undefined ? undefined : PROBLEMS[w.detail];
      const final = w.detail === undefined ? null : finalRecoveryProblem(w.detail);
      return { kind: 'problem', why: known?.why ?? final ?? 'family.problem.generic', retry: known?.retry ?? true, drop: w.detail === 'unconfirmed-work' };
    }
  }
}

/**
 * The words for a press the app refused because the restore is still finishing (`finishing-restore`). It is true only while the restore is finishing: the screens show it
 * through `whileHeld`, so it goes when that ends, and nothing is carried out for the person (only the Add a child form carries its press on, `HELD_ADD_CHILD`).
 */
export const HELD_PRESS = 'restore.finishing.held' satisfies MessageId;
/** The Add a child form's own words: its held press goes ahead by itself once the restore has finished. */
export const HELD_ADD_CHILD = 'restore.finishing.addChild' satisfies MessageId;

/** The alert a screen may still show: one worded for a held press is dropped once the restore is no longer finishing, and any other alert stays. */
export function whileHeld<P extends MessageId | { id: MessageId }>(problem: P | null, finishing: boolean): P | null {
  if (problem === null || finishing) return problem;
  const id = typeof problem === 'string' ? problem : problem.id;
  return id === HELD_PRESS || id === HELD_ADD_CHILD ? null : problem;
}

/** The press the Add a child form kept while the restore was finishing, once it is due: the restore has finished (or been stopped), so the press goes ahead as a fresh one. */
export function dueHeld<T>(held: T | null, finishing: boolean): T | null {
  return finishing ? null : held;
}

/** What a flow that refused to begin says (family.ts `BeginAddChildResult`, child-profile.ts `BeginChildProfileResult`, `BeginRemoveResult`); `needs-guardian-lock` is handled by the screen, which asks for the lock. */
export function beginProblem(reason: string): MessageId {
  switch (reason) {
    case 'not-managing-guardian':
    case 'not-a-guardian':
      return 'family.begin.notManaging';
    case 'invalid':
      return 'family.begin.invalid';
    case 'already-member':
    case 'vault-exists':
      return 'family.begin.alreadyMember';
    case 'too-many-children':
      return 'family.begin.tooMany';
    case 'too-many-devices':
      return 'family.begin.tooManyDevices';
    case 'running':
      return 'family.begin.running';
    case 'read-only':
      return 'sync.readOnly';
    case 'finishing-restore':
      return HELD_PRESS;
    case 'already-on-device':
      return 'family.begin.alreadyHere';
    case 'no-escrow':
      return 'family.begin.noEscrow';
    default:
      return 'family.begin.generic';
  }
}

export type ItemMessage = 'sync.item.batch' | 'sync.item.selfBind' | 'sync.item.recover' | 'sync.item.firstRun' | 'sync.item.addChild' | 'sync.item.removeChild' | 'sync.item.childProfile' | 'sync.item.restoreRecover' | 'sync.item.other';

/**
 * What a scheduler task is, for the sync panel: the batches, the device binding, recovery, first run and the family flows. A child's batch is worded by the
 * screen with the child's name (`sync.item.childBatch`), so it is not here.
 */
export function waitingItem(what: string): ItemMessage {
  if (what === 'batch') return 'sync.item.batch';
  if (what === 'self-bind') return 'sync.item.selfBind';
  if (what === 'recover') return 'sync.item.recover';
  if (what === 'first-run') return 'sync.item.firstRun';
  if (what === 'restore-recover') return 'sync.item.restoreRecover';
  if (what === 'add-child') return 'sync.item.addChild';
  if (what.startsWith('remove-child:')) return 'sync.item.removeChild';
  if (what.startsWith('child-profile:')) return 'sync.item.childProfile';
  return 'sync.item.other';
}
