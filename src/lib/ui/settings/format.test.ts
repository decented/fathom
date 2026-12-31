import { describe, expect, it } from 'vitest';
import { dayLabel, sizeLabel } from './format';

describe('sizes and days in Settings', () => {
  it('counts bytes in words, with the right plural', () => {
    expect(sizeLabel(0)).toBe('0 bytes');
    expect(sizeLabel(1)).toBe('1 byte');
    expect(sizeLabel(999)).toBe('999 bytes');
    expect(sizeLabel(1_200_000)).toBe('1.2 MB');
  });
  it('writes a day out, as the other dates are', () => {
    expect(dayLabel(Date.UTC(2026, 11, 29, 12) / 1000)).toBe('29 December 2026');
  });
});
