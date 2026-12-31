import { describe, expect, it } from 'vitest';
import { exportProblem, keepsFileWhole, rekeyProblem, restoreProblem, sizeParts, stopsForGood } from './outcomes';
import { WAIT_PREFIX } from '../../app/restore-wait';
import { finishingView } from './finishing';

describe('what the screens say (plan Task 20)', () => {
  it('names every export refusal', () => {
    expect(exportProblem('add-child-unfinished')).toBe('backup.problem.addChild');
    expect(exportProblem('unverified')).toBe('backup.problem.unverified');
  });

  it('words not-empty, family-mismatch and cannot-open plainly (05 §9)', () => {
    expect(restoreProblem({ ok: false, reason: 'not-empty' })).toBe('setup.restore.problem.notEmpty');
    expect(restoreProblem({ ok: false, reason: 'family-mismatch' })).toBe('setup.restore.problem.familyMismatch');
    expect(restoreProblem({ ok: false, reason: 'cannot-open' })).toBe('setup.restore.problem.cannotOpen');
    expect(restoreProblem({ ok: false, reason: 'cannot-open', detail: 'newer' })).toBe('setup.restore.problem.newer');
    expect(restoreProblem({ ok: false, reason: 'refused', detail: 'signer-refused' })).toBe('setup.restore.problem.signerRefused');
    expect(restoreProblem({ ok: false, reason: 'refused', detail: 'setup-problem' })).toBe('setup.restore.problem.generic');
    expect(restoreProblem({ ok: false, reason: 'refused', detail: 'read-failed' })).toBe('setup.restore.problem.readFailed');
  });

  it('a restore that stopped for good can be given up (01 §4): a file that cannot be opened, a family that does not match, no trusted record, locks that stay shut; not one that only waits', () => {
    for (const reason of ['cannot-open', 'family-mismatch', 'not-a-member', 'no-family-record'] as const) expect(stopsForGood({ ok: false, reason }), reason).toBe(true);
    expect(stopsForGood({ ok: false, reason: 'refused', detail: 'locks-stuck' })).toBe(true);
    for (const reason of ['waiting', 'declined', 'not-empty', 'open-elsewhere', 'different-identity', 'no-signer'] as const) expect(stopsForGood({ ok: false, reason }), reason).toBe(false);
    expect(stopsForGood({ ok: false, reason: 'refused', detail: 'signer-refused' })).toBe(false);
  });

  it('words the finishing-a-restore banner by what the recovery waits for (01 §4 "Resuming, in detail")', () => {
    const w = (reason: 'signer-asleep' | 'signer-refused' | 'offline' | 'working' | 'child-busy', detail?: string) => ({ what: 'restore-recover', reason, since: 0, ...(detail !== undefined ? { detail } : {}) });
    expect(finishingView(undefined)).toEqual({ id: 'restore.finishing.running', retry: false });
    expect(finishingView(w('signer-asleep'))).toEqual({ id: 'restore.finishing.waiting', reason: 'sync.waiting.asleep', retry: false });
    expect(finishingView(w('offline'))).toEqual({ id: 'restore.finishing.waiting', reason: 'sync.waiting.offline', retry: false });
    expect(finishingView(w('working'))).toEqual({ id: 'restore.finishing.waiting', reason: 'sync.waiting.working', retry: false });
    expect(finishingView(w('child-busy'))).toEqual({ id: 'restore.finishing.waiting', reason: 'sync.waiting.childBusy', retry: false });
    expect(finishingView(w('signer-refused', 'signer-refused'))).toEqual({ id: 'restore.finishing.waiting', reason: 'sync.waiting.refused', retry: true });
    const gone = { kind: 'device', device: 'd'.repeat(64), label: 'Old laptop', children: ['Sam'], others: true }, asked = (x: object) => finishingView(w('signer-refused', `${WAIT_PREFIX}${JSON.stringify(x)}`));
    expect(asked(gone)).toEqual({ id: 'restore.finishing.otherDevice', params: { device: 'Old laptop' }, retry: true, giveUp: true, gone, children: ['Sam'] });
    expect(asked({ ...gone, label: '' })).toMatchObject({ id: 'restore.finishing.otherUnnamed' });
    expect(finishingView(w('signer-refused', 'corrupt-setup'))).toEqual({ id: 'restore.finishing.corrupt', retry: true, stop: true });
    expect(finishingView(w('signer-refused', 'old-not-removed'))).toEqual({ id: 'restore.finishing.stopped', retry: true });
  });

  it('offers "Finish anyway" only for the old profile changing at the last step (15 §4)', () => {
    expect(rekeyProblem({ ok: false, reason: 'refused', step: 'cleaning', detail: 'old-changed' })).toMatchObject({ anyway: true });
    expect(rekeyProblem({ ok: false, reason: 'refused', step: 'importing', detail: 'old-changed' })).toMatchObject({ anyway: false, cancellable: true });
    expect(rekeyProblem({ ok: false, reason: 'refused', step: 'cleaning', detail: 'not-bound' })).toMatchObject({ anyway: false });
    // spec 02 §2: a recovery core marks `final` shows its reason (and is retried only when the person asks).
    expect(rekeyProblem({ ok: false, reason: 'refused', step: 'recovering', detail: 'recover: cut-mismatch', final: true }).id).toBe('recover.final.cutMismatch');
    expect(rekeyProblem({ ok: false, reason: 'refused', step: 'recovering', detail: 'recover: stuck:fold:x', final: true }).id).toBe('recover.final.stuck');
    expect(rekeyProblem({ ok: false, reason: 'refused', step: 'recovering', detail: 'recover: no-family' }).id).toBe('lock.rekey.stopped');
    expect(rekeyProblem({ ok: false, reason: 'waiting', step: 'recovering' }).id).toBe('lock.rekey.waiting');
  });

  it('sizes', () => {
    expect(sizeParts(500)).toEqual({ id: 'backup.sizeKb', n: '1' });
    expect(sizeParts(3 * 1024 * 1024)).toEqual({ id: 'backup.sizeMb', n: '3.0' });
    expect(sizeParts(600 * 1024 * 1024)).toEqual({ id: 'backup.sizeMb', n: '600' });
    expect(sizeParts(2 * 1024 ** 3)).toEqual({ id: 'backup.sizeGb', n: '2.0' });
  });

  it('warns of a large export only where the whole file is kept until it is saved', () => {
    expect(keepsFileWhole('web')).toBe(true);
    expect(keepsFileWhole('android')).toBe(true);
    expect(keepsFileWhole(undefined)).toBe(true);
    expect(keepsFileWhole('desktop')).toBe(false);
  });
});
