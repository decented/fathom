import { deepFreeze } from '../bytes';
import { createEpochRetryEvidence, EPOCH_RETRY_MAX_SEALED_CHARS } from './epoch-fanout-evidence';
import { recordFanoutProofName } from './record-fanout-evidence';
import { readRetainedEpochOrigin, type RetainedEpochOrigin } from './retained-epoch-origin';
import { readRetainedRecordOrigin, type RetainedRecordOrigin, type RetainedRecordOriginDeps, type RetainedRecordRows } from './retained-record-origin';
import { captureRetainedOriginCut, captureRetainedOriginDevice, invalidRetainedOrigin, readRetainedMetadata, retainedRecordNamingKey, withRetainedOriginScope } from './retained-origin-scope';
export type RetainedWrapOrigin = { kind: 'local-wrap-origin'; purpose: 'family-record'; origin: RetainedRecordOrigin }
  | { kind: 'local-wrap-origin'; purpose: 'owner-family-epochs'; origin: RetainedEpochOrigin };
/** Probe both addressable namespaces before choosing. Stored sealed ciphertext is
 * privately cached; this never turns plaintext/schema validation into origin.
 * No current publication/recipient/readiness or generic root/legacy grant follows. */
export async function readRetainedWrapOrigin(deps: RetainedRecordOriginDeps, held: RetainedRecordRows): Promise<RetainedWrapOrigin | null> {
  return withRetainedOriginScope(deps, async (scope, current) => {
    const cut = captureRetainedOriginCut(held, current);
    const inputDevice = deps.device; current(); const device = captureRetainedOriginDevice(inputDevice, scope, current);
    const vault = deps.vault; current(); const store = deps.store; current();
    const recordKey = retainedRecordNamingKey(device, scope, current);
    const epochs = createEpochRetryEvidence({ device, vault, scope, check: current }); current();
    const recordName = recordFanoutProofName(recordKey, cut.row.id); current(); const epochName = epochs.proofName(cut.row.id); current();
    const recordProof = await readRetainedMetadata(store, recordName, 5503, scope, current);
    const epochProof = await readRetainedMetadata(store, epochName, EPOCH_RETRY_MAX_SEALED_CHARS, scope, current);
    if (recordProof !== null && epochProof !== null) invalidRetainedOrigin();
    if (recordProof === null && epochProof === null) return null;
    const cache = new Map<string, string | null>([[recordName, recordProof], [epochName, epochProof]]);
    const admitted = { meta: async (name: string): Promise<string | null> => {
      current(); if (cache.has(name)) return cache.get(name)!;
      const value = await readRetainedMetadata(store, name, EPOCH_RETRY_MAX_SEALED_CHARS, scope, current); cache.set(name, value); return value;
    } };
    const child = { store: admitted, device, vault, signal: scope.signal, check: current };
    if (recordProof !== null) {
      const origin = await readRetainedRecordOrigin(child, cut); current(); if (!origin) invalidRetainedOrigin();
      return deepFreeze({ kind: 'local-wrap-origin', purpose: 'family-record', origin });
    }
    const origin = await readRetainedEpochOrigin(child, cut); current(); if (!origin) invalidRetainedOrigin();
    return deepFreeze({ kind: 'local-wrap-origin', purpose: 'owner-family-epochs', origin });
  });
}
