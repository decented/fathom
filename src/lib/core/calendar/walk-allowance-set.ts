import type { WalkAllowance } from './types';

/**
 * A bounded set of walk allowances, one per key (`ExpansionOptions.walkAllowance`). A key's allowance is made the first time it is asked for and then is that key's for the whole
 * run, however many other keys are asked for: nothing is dropped to make room, because a dropped key would start again with a full allowance and so spend more than it was given.
 * Once `max` keys are held, any further key shares one overflow allowance of the same size (which is never replaced either).
 */
export interface AllowanceSet {
  /** The allowance of `key`. */
  get(key: string): WalkAllowance;
  /** Forget every key and the overflow, as a fresh run does (for tests). */
  clear(): void;
}
export function allowanceSet(each: number, max: number): AllowanceSet {
  const keyed = new Map<string, WalkAllowance>();
  let overflow: WalkAllowance | undefined;
  return {
    get(key) {
      const held = keyed.get(key);
      if (held !== undefined) return held;
      if (keyed.size >= max) return overflow ??= { remaining: each };
      const made = { remaining: each };
      keyed.set(key, made);
      return made;
    },
    clear() { keyed.clear(); overflow = undefined; },
  };
}
