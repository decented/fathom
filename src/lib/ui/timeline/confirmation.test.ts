import { describe, expect, it } from 'vitest';
import { confirmationWords } from './confirmation';

// Spec 10 §1: the four states are said in words, never by a colour or a mark alone.
describe('confirmationWords', () => {
  it('says each state', () => {
    expect(confirmationWords('not-yet-confirmed')).toBe('Not yet confirmed');
    expect(confirmationWords('confirmed')).toBe('Confirmed');
    expect(confirmationWords('timestamp-pending')).toBe('Confirmed, timestamp pending');
    expect(confirmationWords({ kind: 'anchored', height: 358391 })).toBe('Anchored in Bitcoin block 358391');
  });
});
