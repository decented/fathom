import { createFanoutEntry, type FanoutEntryDeps } from './fanout-entry';
import type { EnsureRecordFanoutOptions, RecordFanoutRefusal, RecordFanoutResult } from './record-fanout-types';

export type RecordFanoutEntryDeps = FanoutEntryDeps<RecordFanoutRefusal>;
/** Record staging shares admission fencing while preserving its aborted caller result. */
export function createRecordFanoutEntry(deps: RecordFanoutEntryDeps): (input: EnsureRecordFanoutOptions) => Promise<RecordFanoutResult> {
  return createFanoutEntry(deps, 'aborted');
}
