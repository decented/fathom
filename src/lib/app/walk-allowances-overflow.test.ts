import { describe, expect, it } from 'vitest';
import { ALLOWANCES_MAX, FOLLOW_WALK_ALLOWANCE, followWalkAllowance } from './walk-allowances';

// Its own file: the allowances are module state for the whole run, and filling them to the bound would leave every other test in a file with the overflow allowance.
describe('past the bound on followed calendars\' allowances', () => {
  it('further follows share one overflow allowance, and no follow gets a fresh allowance once it has spent its own', () => {
    const early = followWalkAllowance('early');
    early.remaining = 0;
    for (let n = 0; n < ALLOWANCES_MAX + 20; n++) followWalkAllowance(`f${n}`);
    // The early follow's allowance stands: it was not dropped to make room, so asking again does not hand it a full one.
    expect(followWalkAllowance('early')).toBe(early);
    expect(followWalkAllowance('early').remaining).toBe(0);
    // The follows that did not fit share one allowance of the usual size, the same on every ask.
    const over = followWalkAllowance(`f${ALLOWANCES_MAX + 10}`);
    expect(over).toBe(followWalkAllowance(`f${ALLOWANCES_MAX + 11}`));
    expect(over).not.toBe(followWalkAllowance('f0'));
    expect(over.remaining).toBe(FOLLOW_WALK_ALLOWANCE);
    over.remaining = 0;
    expect(followWalkAllowance('another').remaining).toBe(0);
  });
});
