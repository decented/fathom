import { describe, expect, it } from 'vitest';
import { failureHeld, failureParts, keychainDidNotAnswer } from './device-setup-failure';
import { createDeviceSetupSourceOwner } from './device-setup-source-owner';

const named = (name: string): Error => Object.assign(new Error(name), { name });
class Held extends Error { constructor(readonly reason: string) { super(reason); } }

describe('what a failed set-up step is made of', () => {
  it('is the error itself, or every error inside an AggregateError, however deep', () => {
    const plain = new Error('x'), inner = named('KeychainUnavailable');
    expect(failureParts(plain)).toEqual([plain]); expect(failureParts('text')).toEqual(['text']);
    expect(failureParts(new AggregateError([plain, new AggregateError([inner], 'inner')], 'outer'))).toEqual([plain, inner]);
  });
  it('stops looking after a few levels, and a cycle cannot hang it', () => {
    const loop: AggregateError = new AggregateError([], 'loop'); loop.errors.push(loop);
    expect(failureParts(loop).length).toBeGreaterThan(0);
    expect(keychainDidNotAnswer(loop)).toBe(false);
  });
  it('finds a keychain that did not answer by its name, plain or inside the cleanup failure, and nothing else', () => {
    expect(keychainDidNotAnswer(named('KeychainUnavailable'))).toBe(true);
    expect(keychainDidNotAnswer(new AggregateError([named('KeychainUnavailable'), named('KeychainUnavailable')], 'cleanup'))).toBe(true);
    expect(keychainDidNotAnswer(new AggregateError([new Error('x'), new AggregateError([named('KeychainUnavailable')], 'in')], 'cleanup'))).toBe(true);
    for (const other of [named('KeychainMismatch'), named('QuotaExceededError'), new Error('KeychainUnavailable'), new AggregateError([named('Busy')], 'x'), 'KeychainUnavailable', null, undefined, { name: 'KeychainUnavailable' }]) expect(keychainDidNotAnswer(other)).toBe(false);
  });
  it('finds a keychain that did not answer as the cause of a step\'s wrapper too, a few levels deep, and a cycle of causes cannot hang it', () => {
    const away = named('KeychainUnavailable'), wrap = (cause: unknown): Error => Object.assign(new Error('held'), { cause });
    expect(keychainDidNotAnswer(wrap(away))).toBe(true); expect(keychainDidNotAnswer(wrap(wrap(away)))).toBe(true);
    expect(keychainDidNotAnswer(new AggregateError([new Error('x'), wrap(away)], 'cleanup'))).toBe(true);
    expect(keychainDidNotAnswer(wrap(new Error('other')))).toBe(false); expect(keychainDidNotAnswer(wrap(wrap(wrap(wrap(wrap(wrap(away)))))))).toBe(false);
    const loop = new Error('loop') as Error & { cause?: unknown }; loop.cause = loop; expect(keychainDidNotAnswer(loop)).toBe(false);
  });
  it('finds the held reason the work gave, even when the cleanup failed beside it', () => {
    const held = new Held('expired');
    expect(failureHeld(held, Held)).toBe(held); expect(failureHeld(new AggregateError([held, named('KeychainUnavailable')], 'cleanup'), Held)).toBe(held);
    expect(failureHeld(new Error('x'), Held)).toBeUndefined(); expect(failureHeld(new AggregateError([new Error('x')], 'y'), Held)).toBeUndefined();
  });
});

describe('the existing device: what a failed proof is told as', () => {
  const owner = createDeviceSetupSourceOwner(() => null);
  it('keychain for a keychain that did not answer, plain or inside the cleanup failure; storage-error for the rest, as before', () => {
    expect(owner.refusal(named('KeychainUnavailable'))).toBe('keychain');
    expect(owner.refusal(new AggregateError([named('KeychainUnavailable'), named('KeychainUnavailable')], 'cleanup'))).toBe('keychain');
    expect(owner.refusal(new Error('x'))).toBe('storage-error'); expect(owner.refusal(named('QuotaExceededError'))).toBe('storage-error'); expect(owner.refusal(named('KeychainMismatch'))).toBe('storage-error');
  });
});
