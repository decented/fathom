import { describe, expect, it } from 'vitest';
import { helloFailureMessage, helloThrew, heldReasonOf, latchedMessage, pendingHeldMessage, pendingHold, setupHeldMessage, targetHeldMessage } from './device-setup-held';

const away = Object.assign(new Error('away'), { name: 'KeychainUnavailable' }), wrapped = Object.assign(new Error('held'), { cause: away });

describe('the reason a set-up was held for', () => {
  it('is the refusal itself, or what the saved set-up was held for', () => {
    expect(heldReasonOf('busy', null)).toBe('busy');
    expect(heldReasonOf(null, { held: 'clock-rollback' })).toBe('clock-rollback');
    expect(heldReasonOf('busy', { held: 'clock-rollback' })).toBe('busy');
  });
  it('is nothing for a failure that carries no reason', () => {
    expect(heldReasonOf(new Error('x'), null)).toBeNull(); expect(heldReasonOf(null, null)).toBeNull(); expect(heldReasonOf(null, { held: null })).toBeNull();
  });
});

describe('the message for a reason', () => {
  it('has one for each reason a target can hold for, other than the code expiring, which has its own', () => {
    for (const reason of ['busy', 'clock-rollback', 'namespace-collision', 'signer-mismatch', 'profile-changed', 'invalid-local-state', 'storage-error']) expect(setupHeldMessage(reason), reason).not.toBeNull();
    const all = ['busy', 'clock-rollback', 'namespace-collision', 'signer-mismatch', 'profile-changed', 'invalid-local-state', 'storage-error'].map(reason => setupHeldMessage(reason));
    expect(new Set(all).size).toBe(all.length);
  });
  it('is the Continue wording only where Continue can help', () => {
    expect(setupHeldMessage('busy', 'continue')).toBe('setup.device.pending.heldBusy');
    expect(setupHeldMessage('namespace-collision', 'continue')).toBe('setup.device.heldExists');
    expect(setupHeldMessage('invalid-local-state', 'continue')).toBe('setup.device.heldLocal');
  });
  it('has one for a keychain that did not answer, naming the way on that the screen draws, and not the storage one', () => {
    expect(setupHeldMessage('keychain')).toBe('setup.device.heldKeychain'); expect(setupHeldMessage('keychain', 'continue')).toBe('setup.device.pending.heldKeychain');
    expect(setupHeldMessage('keychain', 'remove')).toBe('setup.device.pending.removeKeychain');
    expect(setupHeldMessage('keychain')).not.toBe(setupHeldMessage('storage-error'));
  });
  it('Remove has words for the keychain alone: any other reason falls to the Back wording', () => {
    expect(setupHeldMessage('busy', 'remove')).toBe(setupHeldMessage('busy'));
  });
  it('reads a keychain that did not answer from the error itself, plain or as the cause of a wrapper, and keeps every other reason as it was', () => {
    const away = Object.assign(new Error('away'), { name: 'KeychainUnavailable' });
    expect(heldReasonOf(away, null)).toBe('keychain'); expect(heldReasonOf(Object.assign(new Error('held'), { cause: away }), null)).toBe('keychain');
    expect(heldReasonOf(new AggregateError([new Error('work'), away]), null)).toBe('keychain');
    expect(heldReasonOf('expired', null)).toBe('expired'); expect(heldReasonOf(away, { held: 'busy' })).toBe('busy');
    expect(heldReasonOf(new Error('other'), null)).toBeNull(); expect(heldReasonOf(Object.assign(new Error('held'), { cause: new Error('other') }), null)).toBeNull();
    const loop: { cause?: unknown } = new Error('loop'); loop.cause = loop; expect(heldReasonOf(loop, null)).toBeNull();
  });
  it('says a family is too large the same on either screen, since Continue cannot help', () => {
    expect(setupHeldMessage('scope-too-large')).toBe('setup.device.heldTooLarge'); expect(setupHeldMessage('scope-too-large', 'continue')).toBe('setup.device.heldTooLarge');
  });
  it('is nothing for a reason it does not know, including an inherited name', () => {
    for (const reason of ['expired', 'cancelled', 'invalid-qr', 'toString', 'constructor', undefined, 4, null]) expect(setupHeldMessage(reason)).toBeNull();
  });
});

describe('what the new-device screen says when it holds', () => {
  const held = { failed: false, phase: 'held', error: null, pending: null };
  it('a step that threw, which sets `failed` on every real path: the keychain, plain or as the cause of its wrapper; anything else is the general pause', () => {
    for (const error of [away, wrapped]) expect(targetHeldMessage({ ...held, failed: true, error })).toBe('setup.device.heldKeychain');
    expect(targetHeldMessage({ ...held, failed: true, error: new Error('x') })).toBeNull();
    expect(targetHeldMessage({ ...held, failed: true, error: 'busy', pending: { held: 'busy' } })).toBeNull();
  });
  it('a step that met one of this device\'s bounds, whichever class of error it was wrapped in: too large, not the general pause', () => {
    const large = Object.assign(new Error('scope-too-large'), { reason: 'scope-too-large' }), step = Object.assign(new Error('held'), { cause: large });
    for (const error of [large, step, Object.assign(new Error('input'), { cause: step }), new AggregateError([new Error('cleanup'), step])]) {
      expect(targetHeldMessage({ ...held, failed: true, error })).toBe('setup.device.heldTooLarge');
      expect(targetHeldMessage({ ...held, failed: true, phase: 'closing', error })).toBeNull();
      expect(pendingHold({ failed: true, phase: 'held', error, initialError: null, initialPending: null })).toEqual({ keychainAway: false, reason: 'scope-too-large' });
      expect(latchedMessage(error, 'target')).toBe('setup.device.heldTooLarge'); expect(latchedMessage(error)).toBe('setup.device.heldReload');
    }
    expect(targetHeldMessage({ ...held, failed: true, error: new AggregateError([away, step]) })).toBe('setup.device.heldKeychain');
  });
  it('not once the person is leaving', () => {
    for (const phase of ['closing', 'closed']) expect(targetHeldMessage({ ...held, failed: true, phase, error: wrapped })).toBeNull();
  });
  it('a refusal says its own reason, and a named one comes before the keychain', () => {
    expect(targetHeldMessage({ ...held, error: 'clock-rollback' })).toBe('setup.device.heldClock');
    expect(targetHeldMessage({ ...held, pending: { held: 'busy' }, error: away })).toBe('setup.device.heldBusy');
    expect(targetHeldMessage({ ...held, error: away })).toBe('setup.device.heldKeychain');
  });
});

describe('why the paused screen holds', () => {
  const base = { failed: false, phase: 'held', error: null, initialError: null, initialPending: null };
  it('the route, or a step that threw, on the keychain', () => {
    expect(pendingHold({ ...base, error: wrapped })).toEqual({ keychainAway: true, reason: 'keychain' });
    expect(pendingHold({ ...base, failed: true, error: away })).toEqual({ keychainAway: true, reason: 'keychain' });
    expect(pendingHold({ ...base, initialError: away })).toEqual({ keychainAway: true, reason: 'keychain' });
  });
  it('never while the person is leaving', () => {
    for (const phase of ['closing', 'closed']) {
      expect(pendingHold({ ...base, phase, error: away }).keychainAway).toBe(false);
      expect(pendingHold({ ...base, phase, failed: true, error: wrapped })).toEqual({ keychainAway: false, reason: null });
    }
  });
  it('a reason the continuation named comes before the keychain, until this screen fails afresh', () => {
    expect(pendingHold({ ...base, error: away, initialPending: { held: 'busy' } }).reason).toBe('busy');
    expect(pendingHold({ ...base, error: away, initialError: 'clock-rollback' }).reason).toBe('clock-rollback');
    expect(pendingHold({ ...base, failed: true, error: away, initialPending: { held: 'busy' } }).reason).toBe('keychain');
    expect(pendingHold({ ...base, failed: true, error: new Error('x'), initialPending: { held: 'busy' } }).reason).toBeNull();
  });
  it('the hold line names the way the screen draws', () => {
    expect(pendingHeldMessage({ unsent: false, reason: 'keychain', offersContinue: true })).toBe('setup.device.pending.heldKeychain');
    expect(pendingHeldMessage({ unsent: false, reason: 'keychain', offersContinue: false })).toBe('setup.device.heldKeychain');
    expect(pendingHeldMessage({ unsent: false, reason: null, offersContinue: true })).toBe('setup.device.pending.held');
    expect(pendingHeldMessage({ unsent: false, reason: null, offersContinue: false })).toBe('setup.device.held');
    expect(pendingHeldMessage({ unsent: false, reason: 'expired', offersContinue: true })).toBe('setup.device.pending.lapsed');
    expect(pendingHeldMessage({ unsent: true, reason: 'keychain', offersContinue: true })).toBe('setup.device.pending.unsent');
  });
});

describe('a hello that failed', () => {
  it('is told as the keychain only when it was, and not as a failure once the person is leaving', () => {
    expect(helloThrew(wrapped, 'held')).toEqual({ failed: true, keychain: true });
    expect(helloThrew(new Error('x'), 'held')).toEqual({ failed: true, keychain: false });
    for (const phase of ['closing', 'closed']) expect(helloThrew(wrapped, phase)).toEqual({ failed: false, keychain: false });
  });
  it('one alert: the paused screen leaves the keychain to its hold line, the new-device screen says it here', () => {
    expect(helloFailureMessage(true, 'paused')).toBeNull();
    expect(helloFailureMessage(true, 'target')).toBe('setup.device.heldKeychain');
    for (const screen of ['paused', 'target'] as const) expect(helloFailureMessage(false, screen)).toBe('setup.device.target.helloFailed');
  });
});
