import { describe, expect, it } from 'vitest';
import { canCancelAdd, pairingShown } from './add-child-view';

// Spec 01 §5: the child's Signet approves the guardian links by a code on the screen, and an add that can't go on has a way out.

describe('the pairing code of an add-a-child', () => {
  const uri = 'nostrconnect://aa';
  const sam = { childUri: uri, hidden: false, codeFor: 'child', adding: 'Sam', linking: null } as const;
  it('shows whenever there is one and its add is under way, whatever state the add is in', () => {
    expect(pairingShown(sam)).toEqual({ child: 'Sam', codeFor: 'child' });
    expect(pairingShown({ ...sam, childUri: null })).toBeNull();
    expect(pairingShown({ ...sam, adding: null })).toBeNull();
    expect(pairingShown({ ...sam, hidden: true })).toBeNull();
  });
  it('names the child of the flow that asked, when a child and a guardian are both being added', () => {
    expect(pairingShown({ ...sam, linking: 'Ada' })).toEqual({ child: 'Sam', codeFor: 'child' });
    expect(pairingShown({ ...sam, linking: 'Ada', codeFor: 'guardian' })).toEqual({ child: 'Ada', codeFor: 'guardian' });
    expect(pairingShown({ ...sam, codeFor: 'guardian' })).toBeNull();
  });
});

describe('giving up an add-a-child', () => {
  it('is offered until the child is in the family record', () => {
    expect((['started', 'confirmed', 'keyed', 'linked', 'vaulted', 'recorded', 'saved'] as const).filter((s) => canCancelAdd(s, true))).toEqual(['started', 'confirmed', 'keyed', 'linked', 'vaulted']);
    expect((['recorded', 'saved'] as const).every((s) => canCancelAdd(s, false))).toBe(true);
  });
});
