import { describe, expect, it } from 'vitest';
import type { KeyWait } from '../../core/keys/epoch-standing';
import { saveErrorMessage } from '../log/errors';
import { t } from '../t';
import { finalRecoveryProblem } from './errors';
import { flowView } from './flow-errors';

// The family flows' outcomes, worded (spec 14 §3, 15 §3).
describe('flowView', () => {
  it('says nothing for a flow that is not waiting, and for a decline', () => {
    expect(flowView(undefined)).toBeNull();
    expect(flowView({ reason: 'signer-refused', detail: 'declined' })).toBeNull();
  });

  it('names what a waiting flow is waiting for', () => {
    expect(flowView({ reason: 'signer-refused', detail: 'answer-not-saved' })).toEqual({ kind: 'problem', why: 'family.problem.answerNotSaved', retry: true, drop: false });
    expect(flowView({ reason: 'signer-asleep' })).toEqual({ kind: 'waiting', what: 'family.wait.asleep' });
    expect(flowView({ reason: 'offline' })).toEqual({ kind: 'waiting', what: 'family.wait.offline' });
    expect(flowView({ reason: 'cant-reach-signer' })).toEqual({ kind: 'waiting', what: 'family.wait.cantReach' });
  });

  it('offers "remove anyway" only after the unconfirmed-work refusal (spec 02 §4)', () => {
    expect(flowView({ reason: 'signer-refused', detail: 'unconfirmed-work' })).toMatchObject({ kind: 'problem', drop: true, retry: true });
    expect(flowView({ reason: 'signer-refused', detail: 'closing-batch-refused' })).toMatchObject({ kind: 'problem', drop: false });
  });

  it('an unknown detail is a generic problem that can be tried again', () => {
    expect(flowView({ reason: 'signer-refused', detail: 'something-new' })).toEqual({ kind: 'problem', why: 'family.problem.generic', retry: true, drop: false });
  });
});

describe('a child profile whose key the guardian does not hold, and a recovery that cannot go on (spec 15 §3, 02 §2)', () => {
  it('words the waiting reason the child pass reports', async () => {
    const { waitingReason } = await import('./errors');
    expect(flowView({ reason: 'no-escrow' })).toEqual({ kind: 'waiting', what: 'family.wait.noEscrow' });
    expect(waitingReason('no-escrow')).toBe('sync.waiting.noEscrow');
  });

  it('words each reason core marks final, and nothing else', () => {
    expect(finalRecoveryProblem('cut-mismatch')).toBe('recover.final.cutMismatch');
    expect(finalRecoveryProblem('recover: child-tier-missing')).toBe('recover.final.childTier');
    expect(finalRecoveryProblem('stuck:fold:not-authorised')).toBe('recover.final.stuck');
    expect(finalRecoveryProblem('no-family')).toBeNull();
    expect(flowView({ reason: 'signer-refused', detail: 'stuck:x' })).toMatchObject({ kind: 'problem', why: 'recover.final.stuck' });
  });
});

describe('what a flow that is working, or waiting for a child profile in use, says (wait ruling C1, C6)', () => {
  it('flowView words each of the new causes plainly and keeps them waiting, not a problem', () => {
    expect(flowView({ reason: 'child-busy' })).toEqual({ kind: 'waiting', what: 'family.wait.childBusy' });
    expect(flowView({ reason: 'working' })).toEqual({ kind: 'waiting', what: 'family.wait.working' });
    expect(t('family.wait.childBusy')).toBe("Waiting while a child's profile is in use on this device. This carries on by itself.");
    expect(t('family.wait.working')).toBe('Working on it. This carries on by itself.');
  });

  it('waitingReason words them for the Sync panel and the restore banner', async () => {
    const { waitingReason } = await import('./errors');
    const { waitingItem } = await import('./flow-errors');
    expect(waitingReason('child-busy')).toBe('sync.waiting.childBusy');
    expect(waitingReason('working')).toBe('sync.waiting.working');
    expect(t('sync.waiting.childBusy')).toBe("waiting while a child's profile is in use");
    expect(`${t(waitingItem('calendar-audience'))}: ${t(waitingReason('working'))}`).toBe('Some work: working on it');
  });

  it('no new wording names a relay, a host, a path or the signer', () => {
    for (const id of ['family.wait.childBusy', 'family.wait.working', 'sync.waiting.childBusy', 'sync.waiting.working', 'setup.wait.needsAnswer'] as const) expect(t(id), id).not.toMatch(/relay|server|host|\/|Signet/i);
  });
});

describe('beginProblem', () => {
  it('words each reason a flow refuses to begin, and falls back to a generic one', async () => {
    const { beginProblem } = await import('./flow-errors');
    expect(beginProblem('already-member')).toBe('family.begin.alreadyMember');
    expect(beginProblem('running')).toBe('family.begin.running');
    expect(beginProblem('too-many-devices')).toBe('family.begin.tooManyDevices');
    expect(beginProblem('anything else')).toBe('family.begin.generic');
  });

  it('words a press held by an unfinished restore as one that is gone once the restore is done, not as an editor that opens by itself', async () => {
    const { beginProblem } = await import('./flow-errors');
    expect(beginProblem('finishing-restore')).toBe('restore.finishing.held');
    expect(t('restore.finishing.held')).not.toMatch(/opens as soon as/);
  });
});

// A refusal for "the restore is still finishing" is true only while it is (the truth rule): when the restore ends the alert goes, and the Add a child press that was held is
// carried out as a fresh one (its alert says it goes ahead by itself).
describe('a press held by an unfinished restore', () => {
  it('keeps its alert while the restore is finishing, drops it when that ends, and leaves every other alert alone', async () => {
    const { HELD_ADD_CHILD, HELD_PRESS, whileHeld } = await import('./flow-errors');
    for (const held of [HELD_PRESS, HELD_ADD_CHILD] as const) {
      expect(whileHeld(held, true)).toBe(held);
      expect(whileHeld(held, false)).toBeNull();
    }
    expect(whileHeld('family.begin.generic', false)).toBe('family.begin.generic');
    expect(whileHeld('family.begin.generic', true)).toBe('family.begin.generic');
    expect(whileHeld(null, false)).toBeNull();
    expect(whileHeld({ id: HELD_PRESS }, false)).toBeNull();
    const other = { id: 'storage.form.tooFewRelays' as const };
    expect(whileHeld(other, false)).toBe(other);
  });

  it('carries the held press on once, and only when the restore is no longer finishing', async () => {
    const { dueHeld } = await import('./flow-errors');
    const press = { name: 'Sam' };
    expect(dueHeld(press, true)).toBeNull();
    expect(dueHeld(press, false)).toBe(press);
    expect(dueHeld(null, false)).toBeNull();
  });
});

describe('the sync panel words', () => {
  it('names every waiting reason and the family flows', async () => {
    const { waitingReason } = await import('./errors');
    const { waitingItem } = await import('./flow-errors');
    expect(waitingReason('signer-asleep')).toBe('sync.waiting.asleep');
    expect(waitingReason('no-guardian-link')).toBe('sync.waiting.noLink');
    expect(waitingItem('remove-child:abc')).toBe('sync.item.removeChild');
    expect(waitingItem('child-batch')).toBe('sync.item.other');
    expect(waitingItem('mystery')).toBe('sync.item.other');
    expect(waitingItem('restore-recover')).toBe('sync.item.restoreRecover');
  });
});

describe('a save there is no key for (spec 04 §6)', () => {
  const OWN = 'The newest keys are on another device of yours. Open Fathom there. If you no longer have it, remove it in Settings, Devices.';
  it('says whose keys it waits for, or who has to say yes', () => {
    const words = (waits?: KeyWait) => saveErrorMessage({ ok: false, reason: 'no-key', ...(waits ? { waits } : {}) });
    expect(words({ name: 'Dad', newPhone: { by: 'Mum' } })).toBe('You can write in Dad’s calendar again once Mum has said yes to Dad’s new phone.');
    expect(words({ name: 'Dad', newPhone: { by: null } })).toBe('You can write in Dad’s calendar again once you have said yes to Dad’s new phone.');
    expect(words({ name: 'Dad', newPhone: null })).toMatch(/waiting for new keys from Dad’s devices/);
    // Their own: another device of theirs has them. While the yes to a new phone is waited for, it says that.
    expect(words({ name: 'Dad', own: true, newPhone: null })).toBe(OWN); expect(words({ name: 'Dad', own: true, newPhone: { by: 'Mum' } })).toMatch(/once Mum has said yes/);
    expect(words()).toBe('That could not be saved. Try again.');
  });
});
