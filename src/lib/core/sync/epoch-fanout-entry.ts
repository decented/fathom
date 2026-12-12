import { createFanoutEntry, type FanoutEntryDeps } from './fanout-entry';
import type { EnsureFamilyEpochFanoutOptions, FamilyEpochFanoutRefusal, FamilyEpochFanoutResult } from './epoch-fanout-types';

export type EpochFanoutEntryDeps = FanoutEntryDeps<FamilyEpochFanoutRefusal>;
/** Owner-family epoch staging retains its established caller cancellation reason. */
export function createEpochFanoutEntry(deps: EpochFanoutEntryDeps): (input: EnsureFamilyEpochFanoutOptions) => Promise<FamilyEpochFanoutResult> {
  return createFanoutEntry(deps, 'cancelled');
}
