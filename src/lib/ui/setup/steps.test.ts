import { describe, expect, it } from 'vitest';
import type { UnfinishedSetup } from '../../app/first-run';
import type { SessionState } from '../../app/runtime';
import type { Waiting } from '../../app/scheduler';
import { t } from '../t';
import { guardTarget, nameChosen, setupRoute, stepHref } from './steps';
import { workView } from './work-view';

const unfinished = (next: UnfinishedSetup['next']): UnfinishedSetup => ({ profileId: 'p', name: 'Alex', colour: 'blue', state: null, next });
const session = (waiting: Partial<Waiting>[] = []): SessionState =>
  ({
    readOnly: false, signer: 'connected', signerCleared: null, signerLink: null, signerTrouble: null, signerNeedsTap: false, editing: false, keyLost: false, finishingRestore: false,
    scheduler: { busy: false, current: null, offline: false, rounds: 1, lastRoundAt: 1, waiting: waiting.map((w) => ({ what: 'first-run', reason: 'signer-asleep', since: 1, ...w })) },
  }) as SessionState;

describe('stepHref and guardTarget (a reload lands on the saved step)', () => {
  it('each need has its screen', () => {
    expect(stepHref('allow-always')).toBe('/setup/working');
    expect(stepHref('work')).toBe('/setup/working');
    expect(stepHref('used-before')).toBe('/setup/used-before');
    expect(stepHref('setup')).toBe('/setup/style');
    expect(stepHref('restore')).toBe('/setup/restore');
    expect(stepHref('corrupt')).toBe('/');
  });

  it('a join has no name to show until the invitation, which carries it, is found', () => {
    expect(nameChosen('joinFinding')).toBe(false);
    // The found record's own name for the person is saved with this state (guardian-join.ts).
    expect(nameChosen('joinFound')).toBe(true);
    expect(nameChosen('signedIn')).toBe(false);
    expect(nameChosen('styled')).toBe(true);
  });

  it('routes are told apart, with or without a trailing slash', () => {
    expect(setupRoute('/setup')).toBe('welcome');
    expect(setupRoute('/setup/')).toBe('welcome');
    expect(setupRoute('/setup/style')).toBe('style');
    expect(setupRoute('/setup/forgotten')).toBe('other');
  });

  it('a step screen with no setup in focus goes to the picker or the welcome, never stays', () => {
    expect(guardTarget('/setup/style', null, true)).toBe('/');
    expect(guardTarget('/setup/working', null, false)).toBe('/setup');
    expect(guardTarget('/setup', null, false)).toBeNull();
    expect(guardTarget('/setup/sign-in', null, false)).toBeNull();
  });

  it('a step screen for the wrong step is sent to the right one', () => {
    expect(guardTarget('/setup/style', unfinished('used-before'), true)).toBe('/setup/used-before');
    expect(guardTarget('/setup/used-before', unfinished('setup'), true)).toBe('/setup/style');
    expect(guardTarget('/setup/who', unfinished('work'), true)).toBe('/setup/working');
    expect(guardTarget('/setup/style', unfinished('restore'), true)).toBe('/setup/restore');
    expect(guardTarget('/setup/style', unfinished('corrupt'), true)).toBe('/');
  });

  it('the right screen stays, and a setup in focus does not push the standalone screens', () => {
    expect(guardTarget('/setup/style', unfinished('setup'), true)).toBeNull();
    expect(guardTarget('/setup/who', unfinished('setup'), true)).toBeNull();
    expect(guardTarget('/setup/working', unfinished('allow-always'), true)).toBeNull();
    expect(guardTarget('/setup', unfinished('setup'), true)).toBeNull();
    expect(guardTarget('/setup/sign-in', unfinished('work'), true)).toBeNull();
    expect(guardTarget('/setup/restore', unfinished('restore'), true)).toBeNull();
  });
});

describe('workView names what the work waits for', () => {
  it('opens first, then works through the stages', () => {
    expect(workView('styled', null)).toEqual({ kind: 'opening' });
    expect(workView('styled', session())).toEqual({ kind: 'working', stage: 'setup.work.vault' });
    expect(workView('v1Signed', session())).toEqual({ kind: 'working', stage: 'setup.work.record' });
    expect(workView('selfBound', session())).toEqual({ kind: 'working', stage: 'setup.work.device' });
    expect(workView('paired', session())).toEqual({ kind: 'working', stage: 'setup.work.allowAlways' });
  });

  it('a sleeping, unreachable or offline signer is waiting, named', () => {
    expect(workView('v1Signed', session([{ reason: 'signer-asleep' }]))).toEqual({ kind: 'waiting', what: 'setup.wait.asleep' });
    expect(workView('v1Signed', session([{ reason: 'cant-reach-signer' }]))).toEqual({ kind: 'waiting', what: 'setup.wait.cantReach' });
    expect(workView('v1Signed', session([{ reason: 'offline' }]))).toEqual({ kind: 'waiting', what: 'setup.wait.offline' });
  });

  it('work that is only working, or waiting for a child profile in use, keeps the stage text and the slow hint; the person being asked is named, not a setup problem (wait ruling C6)', () => {
    expect(workView('v1Signed', session([{ reason: 'working' }]))).toEqual({ kind: 'working', stage: 'setup.work.record' });
    expect(workView('selfBound', session([{ reason: 'child-busy' }]))).toEqual({ kind: 'working', stage: 'setup.work.device' });
    expect(workView('v1Signed', session([{ reason: 'needs-answer' }]))).toEqual({ kind: 'waiting', what: 'setup.wait.needsAnswer' });
    expect(t('setup.wait.needsAnswer')).toBe(t('family.wait.needsAnswer'));
  });

  it('a refusal is the Allow-always fix, a plain refusal, or a setup problem with retry', () => {
    expect(workView('paired', session([{ reason: 'signer-refused', detail: 'allow-always-off' }]))).toEqual({ kind: 'allow-always-off' });
    expect(workView('paired', session([{ reason: 'signer-refused', detail: 'signer-refused' }]))).toEqual({ kind: 'refused', why: 'setup.refused.signer' });
    expect(workView('vaultCreated', session([{ reason: 'signer-refused', detail: 'setup-problem' }]))).toEqual({ kind: 'problem', why: 'setup.problem.generic', retry: true });
    expect(workView('vaultCreated', session([{ reason: 'signer-refused', detail: 'bad-signature' }]))).toEqual({ kind: 'problem', why: 'setup.problem.badSignature', retry: true });
  });

  it('unreadable progress offers only Remove, and other tasks waiting are not first run', () => {
    expect(workView('vaultCreated', session([{ reason: 'signer-refused', detail: 'corrupt-setup' }]))).toEqual({ kind: 'corrupt', why: 'setup.problem.corrupt' });
    expect(workView('styled', session([{ what: 'batch', reason: 'signer-asleep' }]))).toEqual({ kind: 'working', stage: 'setup.work.vault' });
  });
});
