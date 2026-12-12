import { describe, expect, it } from 'vitest';
import { shuffled } from './shuffle';

describe('shuffled', () => {
  it('is a seeded permutation that reaches past index 255', () => {
    const xs = Array.from({ length: 600 }, (_, i) => i);
    const a = shuffled(xs, 'x');
    expect([...a].sort((p, q) => p - q)).toEqual(xs);
    expect(shuffled(xs, 'x')).toEqual(a);
    expect(shuffled(xs, 'y')).not.toEqual(a);
    // The last element can land anywhere, not only in the first 256 places.
    expect(Array.from({ length: 20 }, (_, i) => shuffled(xs, `s${i}`).indexOf(599)).some((p) => p > 255)).toBe(true);
  });
});
