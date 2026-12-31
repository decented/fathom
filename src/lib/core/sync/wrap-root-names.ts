import type { DeviceKey } from '../events/fact-event';
import { MetaSealError } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import { decodeRecordFanoutProof, recordFanoutProofName } from './record-fanout-evidence';
import { RecordFanoutError } from './record-wrap';
import { decodeRerootProof, rerootNamingKey, rerootProofName } from './reroot-publication-evidence';
import { decodeHistoryProof, historyNamingKey, historyProofName } from './record-history-evidence';
import { retainedRecordNamingKey } from './retained-origin-scope';

/** What a gift wrap this device staged names, read from its local origin: a record envelope names the record version it carries, a root hello a vault and the root
 * it asks the managing guardian to list. A root lock to a guardian's identity (a re-root's, to the owner or another guardian) says whose it is; it names no root for the
 * hold, being what the hold waits for. Anything else (a re-root's device deliveries, epoch deliveries, imported or received rows) names nothing. */
export type WrapRootNames = { kind: 'identity-lock'; recipient: string } | { kind: 'record' | 'record-history'; recordId: string } | { kind: 'hello'; vaultId: string; rootFp: string } | null;

/**
 * Reads the local origins of `wrapIds` (spec 05 §5 "Gift-wrap publication", 04 §6 step 4): a wrap that names a root this device re-rooted to waits, like a fact naming
 * it, until that root's locks and deliveries reach quorum. `meta` is the session's sealed-meta read (it opens sealed names). An origin that does not open or decode
 * names nothing. Local reads only.
 */
export async function wrapRootNames(device: DeviceKey, wrapIds: readonly string[], meta: (name: string) => Promise<string | null>): Promise<Map<string, WrapRootNames>> {
  const scope = new OpeningScope(), check = (): void => {}, names = new Map<string, WrapRootNames>();
  try {
    const recordKey = retainedRecordNamingKey(device, scope, check);
    const rerootKey = rerootNamingKey(device.secretKey); scope.defer(() => { rerootKey.fill(0); });
    const historyKey = historyNamingKey(device.secretKey); scope.defer(() => { historyKey.fill(0); });
    for (const id of wrapIds) {
      let named: WrapRootNames = null;
      try {
        const recordName = recordFanoutProofName(recordKey, id), record = await meta(recordName);
        if (record !== null) {
          const proof = decodeRecordFanoutProof(record, recordKey, recordName);
          if (proof.wrapId === id) named = { kind: 'record', recordId: proof.tuple[3] };
        } else {
          const rerootName = rerootProofName(rerootKey, id), reroot = await meta(rerootName);
          if (reroot !== null) {
            const proof = decodeRerootProof(reroot, rerootKey, rerootName);
            if (proof.wrapId === id && proof.tuple[7] === 'root-hello') named = { kind: 'hello', vaultId: proof.tuple[3], rootFp: proof.tuple[4] };
            else if (proof.wrapId === id && (proof.tuple[7] === 'owner-identity' || proof.tuple[7] === 'guardian-identity')) named = { kind: 'identity-lock', recipient: proof.tuple[8] };
          }
        }
      } catch (error) {
        if (!(error instanceof MetaSealError || error instanceof RecordFanoutError)) throw error;
      }
      if (named === null) {
        try {
          const name = historyProofName(historyKey, id), value = await meta(name);
          if (value !== null) {
            const proof = decodeHistoryProof(value, historyKey, name);
            if (proof.wrapId === id) named = { kind: 'record-history', recordId: proof.recordId };
          }
        } catch (error) { if (!(error instanceof MetaSealError || error instanceof RecordFanoutError)) throw error; }
      }
      names.set(id, named);
    }
  } finally { scope.cancel(); }
  return names;
}
