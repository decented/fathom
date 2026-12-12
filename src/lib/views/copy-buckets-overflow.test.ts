import { describe, expect, it } from 'vitest';
import { COPY_BUCKETS_MAX, COPY_WALK_ALLOWANCE, copyWalkAllowance } from './calendar';

// Its own file: the buckets are module state for the whole run, and filling them to the bound would leave every other test in a file with the overflow allowance.
describe('past the bound on buckets of copies', () => {
  it('further buckets share one overflow allowance, and no bucket gets a fresh allowance once it has spent its own', () => {
    const early = copyWalkAllowance('early');
    early.remaining = 0;
    for (let n = 0; n < COPY_BUCKETS_MAX + 20; n++) copyWalkAllowance(`b${n}`);
    expect(copyWalkAllowance('early')).toBe(early);
    expect(copyWalkAllowance('early').remaining).toBe(0);
    const over = copyWalkAllowance(`b${COPY_BUCKETS_MAX + 10}`);
    expect(over).toBe(copyWalkAllowance(`b${COPY_BUCKETS_MAX + 11}`));
    expect(over).not.toBe(copyWalkAllowance('b0'));
    expect(over.remaining).toBe(COPY_WALK_ALLOWANCE);
    over.remaining = 0;
    expect(copyWalkAllowance('another').remaining).toBe(0);
  });
});
