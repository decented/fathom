import { deepFreeze } from '../bytes';
import { createEpochRetryEvidence, EPOCH_RETRY_MAX_SEALED_CHARS, type EpochRetryTuple } from './epoch-fanout-evidence';
import { captureRetainedOriginCut, captureRetainedOriginDevice, invalidRetainedOrigin, readRetainedMetadata, withRetainedOriginScope } from './retained-origin-scope';
import type { RetainedRecordOriginDeps, RetainedRecordRows } from './retained-record-origin';
export interface RetainedEpochOrigin { kind: 'local-epoch-origin'; tuple: EpochRetryTuple; wrapId: string; wire: string }
/** Actual sealed local origin under the original tuple. The surrounding owner
 * independently establishes current authority/readiness and holds its writer. */
export async function readRetainedEpochOrigin(deps: RetainedRecordOriginDeps, held: RetainedRecordRows): Promise<RetainedEpochOrigin | null> {
  return withRetainedOriginScope(deps, async (scope, current) => {
    const cut = captureRetainedOriginCut(held, current);
    const inputDevice = deps.device; current(); const device = captureRetainedOriginDevice(inputDevice, scope, current);
    const vault = deps.vault; current(); const store = deps.store; current();
    const evidence = createEpochRetryEvidence({ device, vault, scope, check: current }); current();
    const name = evidence.proofName(cut.row.id); current();
    const proof = await readRetainedMetadata(store, name, EPOCH_RETRY_MAX_SEALED_CHARS, scope, current);
    if (proof === null) return null;
    const opened = evidence.openProof(name, proof); current();
    const intent = await readRetainedMetadata(store, opened.intentName, EPOCH_RETRY_MAX_SEALED_CHARS, scope, current);
    if (intent === null) invalidRetainedOrigin();
    const checked = evidence.verifyExisting(opened.tuple, { intent, proof, row: cut.row, queue: cut.queue, barriers: cut.barriers }); current();
    return deepFreeze({ kind: 'local-epoch-origin', tuple: opened.tuple, wrapId: checked.event.id, wire: checked.wire });
  });
}
