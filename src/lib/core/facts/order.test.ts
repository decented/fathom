import { describe, expect, it } from 'vitest';
import { checkDeviceSequence, compareFacts, isCanonicalL, MAX_JUMP, maxL, nextL, sortFacts } from './order';

describe('Lamport values', () => {
  it('rejects non-canonical l', () => {
    for (const bad of ['01', '-1', '1e3', ' 5', '5 ', '', '+1', '1.0', '9'.repeat(79)]) {
      expect(isCanonicalL(bad)).toBe(false);
    }
    expect(isCanonicalL('0')).toBe(true);
    expect(isCanonicalL('9'.repeat(78))).toBe(true);
  });
  it('increments beyond 2^53 without losing precision', () => {
    expect(nextL('9007199254740993')).toBe('9007199254740994');
    expect(maxL('10', '9')).toBe('10');
  });
  it('stops at the 78-digit ceiling instead of producing a value the parser rejects', () => {
    expect(() => nextL('9'.repeat(78))).toThrow(/ceiling/);
    const ok = nextL('9'.repeat(77));
    expect(ok).toHaveLength(78);
    expect(isCanonicalL(ok)).toBe(true);
  });
  it('treats non-strings as non-canonical', () => {
    expect(isCanonicalL(5 as unknown as string)).toBe(false);
    expect(isCanonicalL(undefined as unknown as string)).toBe(false);
  });
});

describe('ordering', () => {
  it('orders by l numerically, then by id', () => {
    const facts = [
      { l: '10', id: 'b' },
      { l: '9', id: 'z' },
      { l: '10', id: 'a' },
    ];
    expect(sortFacts(facts).map((f) => `${f.l}${f.id}`)).toEqual(['9z', '10a', '10b']);
    expect(compareFacts({ l: '2', id: 'a' }, { l: '10', id: 'a' })).toBeLessThan(0);
  });
  it('returns 0 for identical l and id', () => {
    expect(compareFacts({ l: '7', id: 'a' }, { l: '7', id: 'a' })).toBe(0);
  });
  it('breaks ties by id, not by l as text', () => {
    expect(compareFacts({ l: '9', id: 'z' }, { l: '10', id: 'a' })).toBeLessThan(0);
    expect(compareFacts({ l: '10', id: 'a' }, { l: '10', id: 'b' })).toBeLessThan(0);
    expect(compareFacts({ l: '10', id: 'b' }, { l: '10', id: 'a' })).toBeGreaterThan(0);
  });
  it('does not modify its input array', () => {
    const facts = [
      { l: '3', id: 'b' },
      { l: '1', id: 'a' },
    ];
    const copy = [...facts];
    const sorted = sortFacts(facts);
    expect(facts).toEqual(copy);
    expect(sorted).not.toBe(facts);
    expect(sorted.map((f) => f.l)).toEqual(['1', '3']);
  });
});

describe('checkDeviceSequence', () => {
  const base = { prevL: null, bindingL: null, anchorL: null };
  it('requires strictly increasing l within a device', () => {
    expect(checkDeviceSequence({ ...base, l: '5', prevL: '4' })).toBe('ok');
    expect(checkDeviceSequence({ ...base, l: '4', prevL: '4' })).toBe('not-increasing');
    expect(checkDeviceSequence({ ...base, l: '3', prevL: '4' })).toBe('not-increasing');
  });
  it('limits the jump to 2^32 over the previous fact', () => {
    const prev = '100';
    const atLimit = (100n + MAX_JUMP).toString();
    const over = (100n + MAX_JUMP + 1n).toString();
    expect(checkDeviceSequence({ ...base, l: atLimit, prevL: prev })).toBe('ok');
    expect(checkDeviceSequence({ ...base, l: over, prevL: prev })).toBe('jump-too-large');
  });
  it('requires the first fact to be above its binding, within the jump limit', () => {
    expect(checkDeviceSequence({ ...base, l: '50', bindingL: '50' })).toBe('below-binding');
    expect(checkDeviceSequence({ ...base, l: '51', bindingL: '50' })).toBe('ok');
    expect(checkDeviceSequence({ ...base, l: (50n + MAX_JUMP + 1n).toString(), bindingL: '50' })).toBe('jump-too-large');
  });
  it('requires a later fact to stay above the binding too', () => {
    expect(checkDeviceSequence({ ...base, l: '60', prevL: '55', bindingL: '70' })).toBe('below-binding');
  });
  it('requires a self-bound first fact to exceed the anchor', () => {
    expect(checkDeviceSequence({ ...base, l: '20', anchorL: '20' })).toBe('below-anchor');
    expect(checkDeviceSequence({ ...base, l: '21', anchorL: '20' })).toBe('ok');
  });
  it('refuses non-canonical input', () => {
    expect(checkDeviceSequence({ ...base, l: '01', prevL: null })).toBe('not-canonical');
  });
  it('limits the jump of a self-bound first fact over the anchor', () => {
    expect(checkDeviceSequence({ ...base, l: '21', anchorL: '20' })).toBe('ok');
    expect(checkDeviceSequence({ ...base, l: (20n + MAX_JUMP).toString(), anchorL: '20' })).toBe('ok');
    expect(checkDeviceSequence({ ...base, l: (20n + MAX_JUMP + 1n).toString(), anchorL: '20' })).toBe('jump-too-large');
  });
  it('measures a self-bound first fact from 0 when there is no anchor', () => {
    expect(checkDeviceSequence({ ...base, l: '1' })).toBe('ok');
    expect(checkDeviceSequence({ ...base, l: '0' })).toBe('below-anchor');
    expect(checkDeviceSequence({ ...base, l: MAX_JUMP.toString() })).toBe('ok');
    expect(checkDeviceSequence({ ...base, l: (MAX_JUMP + 1n).toString() })).toBe('jump-too-large');
    expect(checkDeviceSequence({ ...base, l: '9'.repeat(78) })).toBe('jump-too-large');
  });
  it('refuses a non-canonical prevL, bindingL or anchorL', () => {
    expect(checkDeviceSequence({ ...base, l: '5', prevL: '04' })).toBe('not-canonical');
    expect(checkDeviceSequence({ ...base, l: '5', bindingL: '-1' })).toBe('not-canonical');
    expect(checkDeviceSequence({ ...base, l: '5', anchorL: '1e3' })).toBe('not-canonical');
  });
  it('measures the jump from prevL when both prevL and bindingL are present', () => {
    const prev = '1000';
    const binding = '10';
    expect(checkDeviceSequence({ ...base, l: (1000n + MAX_JUMP).toString(), prevL: prev, bindingL: binding })).toBe('ok');
    expect(checkDeviceSequence({ ...base, l: (1000n + MAX_JUMP + 1n).toString(), prevL: prev, bindingL: binding })).toBe(
      'jump-too-large',
    );
  });
  it('ignores the anchor when a binding exists', () => {
    expect(checkDeviceSequence({ ...base, l: '51', bindingL: '50', anchorL: '9999' })).toBe('ok');
  });
});
