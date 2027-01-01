import type { Snapshot } from '../../core';
import type { Waiting } from '../../app/scheduler';
import { finalRecoveryProblem, waitingReason } from '../settings/errors';
import { readRestoreWait, type RestoreWait } from '../../app/restore-wait';
import type { MessageId } from '../t';

// What the app tells a person while it is finishing a restore (spec 01 §4 "Resuming, in detail": "Until recovery has finished, the app says it is finishing the restore and holds new
// saves"). A pure map from the scheduler's entry for the recovery (`RECOVERY_ID` in backup.ts) to the banner's words, like `flowView` for the family flows: no message is built in a
// script, only chosen.

export type FinishingView =
  /** Running, or about to run: nothing to wait for that can be named yet. */
  | { id: 'restore.finishing.running'; retry: false }
  /** Waiting on something outside Fathom (Signet, the network), named by `reason`; it carries on by itself unless `retry`. */
  | { id: 'restore.finishing.waiting'; reason: MessageId; retry: boolean }
  /** The relays are read before the old device is cut (spec 02 §2): something is not read, or known to be missing. Try again, or go on without it after `warning` and a yes. */
  | { id: 'restore.finishing.relays' | 'restore.finishing.part' | 'restore.finishing.inbox' | 'restore.finishing.missing' | 'restore.finishing.unsure' | 'restore.finishing.later' | 'restore.finishing.keys' | 'restore.finishing.unseen'; params: Record<string, string | number>; retry: true; others: boolean; wait: RestoreWait; warning: MessageId }
  /** Nothing is signed yet: sync is off, and the person and the family's other adults won't see each other's entries until it is on (spec 02 §2). They go on after `warning` and a yes, or give the restore up. */
  | { id: 'restore.apart.managing' | 'restore.apart.other'; params: Record<string, string>; retry: false; others: false; wait: RestoreWait; warning: 'restore.apart.back'; giveUp: true }
  /** Nothing is signed yet: other devices stay removed (spec 02 §4), or some of what the old device wrote stays hidden. The person is told, and goes on. */
  | { id: 'restore.finishing.stay'; retry: false; staying: Extract<RestoreWait, { kind: 'stay' }> }
  /** The old device had set up a device for a child, who may still use it (spec 02 §2): it stays, or it is removed too. */
  | { id: 'restore.finishing.childPhone' | 'restore.finishing.childPhoneUnnamed'; retry: false; child: Extract<RestoreWait, { kind: 'child' }> }
  /** The recovery stopped and says why. `retry`: Try again may help. */
  | { id: 'restore.finishing.stopped'; retry: boolean }
  /** There is another device of the person (spec 02 §2), called `device`, which the family lists or hasn't confirmed yet: they no longer have it and it is removed too, after `restore.finishing.goneWarning`
   * and a yes, or the restore is given up (`abandonRestore`, spec 01 §4). `children`: whose devices it set up, which go with it. */
  | { id: 'restore.finishing.otherDevice' | 'restore.finishing.otherUnnamed' | 'restore.finishing.addedDevice' | 'restore.finishing.addedUnnamed'; params: Record<string, string>; retry: true; giveUp: true; gone: RestoreWait; children: string[] }
  /** The same once this device had bound itself: it counts for nobody while that one is there, and nothing is left to give up. */
  | { id: 'restore.finishing.inTheWay' | 'restore.finishing.inTheWayUnnamed'; params: Record<string, string>; retry: true; again: true; gone: RestoreWait; children: string[] }
  /** Core says nothing will change by trying again (`stuck:*`, `cut-mismatch`, `child-tier-missing`, spec 02 §2): the reason is shown and the person asks again; it never runs on a timer. */
  | { id: 'restore.finishing.final'; reason: MessageId; retry: true }
  /** The recovery note cannot be read: Try again (it may turn out to be done already) or `stop`, which clears the note after a warning (`stopFinishingRestore` in backup.ts). */
  | { id: 'restore.finishing.corrupt'; retry: true; stop: true };

export function finishingView(w: Waiting | undefined): FinishingView {
  if (w === undefined) return { id: 'restore.finishing.running', retry: false };
  if (w.reason !== 'signer-refused') return { id: 'restore.finishing.waiting', reason: waitingReason(w.reason), retry: false };
  const wait = readRestoreWait(w.detail);
  if (wait !== null) {
    if (wait.kind === 'device') {
      const unnamed = wait.label === '', of = { params: { device: wait.label }, retry: true as const, gone: wait, children: wait.children };
      if (wait.again) return { id: unnamed ? 'restore.finishing.inTheWayUnnamed' : 'restore.finishing.inTheWay', ...of, again: true };
      if (wait.unconfirmed) return { id: unnamed ? 'restore.finishing.addedUnnamed' : 'restore.finishing.addedDevice', ...of, giveUp: true };
      return { id: unnamed ? 'restore.finishing.otherUnnamed' : 'restore.finishing.otherDevice', ...of, giveUp: true };
    }
    if (wait.kind === 'child') return { id: wait.label === '' ? 'restore.finishing.childPhoneUnnamed' : 'restore.finishing.childPhone', retry: false, child: wait };
    if (wait.kind === 'stay') return { id: 'restore.finishing.stay', retry: false, staying: wait };
    if (wait.kind === 'apart') return { id: wait.managing ? 'restore.apart.managing' : 'restore.apart.other', params: { names: wait.names.join(', ') }, retry: false, others: false, wait, warning: 'restore.apart.back', giveUp: true };
    const base = { retry: true as const, others: wait.others, wait };
    if (wait.kind === 'later') return { id: 'restore.finishing.later', params: {}, ...base, warning: 'restore.finishing.laterWarning' };
    if (wait.kind === 'keys') return { id: 'restore.finishing.keys', params: {}, ...base, warning: 'restore.finishing.keysWarning' };
    if (wait.kind === 'unseen') return { id: 'restore.finishing.unseen', params: { names: wait.names.join(', ') }, ...base, warning: 'restore.finishing.unseenWarning' };
    if (wait.kind === 'missing') return { id: wait.count > 0 ? 'restore.finishing.missing' : 'restore.finishing.unsure', params: { count: wait.count }, ...base, warning: 'restore.finishing.missingWarning' };
    const inbox = wait.relays.every((x) => x === 'inbox');
    return { id: inbox ? 'restore.finishing.inbox' : wait.part ? 'restore.finishing.part' : 'restore.finishing.relays', params: { relays: wait.relays.join(', ') }, ...base, warning: wait.managing ? 'restore.finishing.relaysWarningManaging' : 'restore.finishing.relaysWarning' };
  }
  switch (w.detail) {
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

/**
 * Who is asked whether the restored device `me` belongs here (spec 02 §2): the managing guardian, where that is somebody else. Until their yes a device this restore removes can still read what the family writes
 * (04 §6). Null where nobody else is asked, or no device of the person is there that could.
 */
export function askedAboutDevice(snapshot: Snapshot | null, person: string | undefined, me: string | undefined): string | null {
  const record = snapshot?.records.at(-1);
  if (!snapshot || !record || record.storage.mode === 1 || person === undefined || (record.devices[person] ?? []).includes(me ?? '')) return null;
  const asked = record.handoverTo ?? record.managing;
  return asked !== person && [...snapshot.ledger.devices].some(([device, bound]) => device !== me && bound.person === person) ? record.guardians.find((g) => g.pubkey === asked)?.name ?? null : null;
}
