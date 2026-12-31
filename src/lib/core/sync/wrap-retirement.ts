import type { DeviceKey } from '../events/fact-event';
import { MetaSealError, type MetaVault } from '../keys/meta-seal';
import type { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { Store } from '../store/store';
import { decodeRecordFanoutProof, recordFanoutProofName } from './record-fanout-evidence';
import { RecordFanoutError } from './record-wrap';
import { rerootRootCurrency } from './reroot-currency';
import { rerootRecipientGone } from './reroot-publication';
import { decodeRerootProof, REROOT_PROOF_MAX_SEALED_CHARS, rerootNamingKey, rerootProofName } from './reroot-publication-evidence';
import { readRetainedMetadata, retainedRecordNamingKey } from './retained-origin-scope';
import { decodeHelloProof, helloMarkerName, helloNamingKey, helloProofName } from './hello-publication-evidence';
import { helloSuperseded } from './hello-publication';
import { decodeHistoryProof, historyMarkerName, historyNamingKey, historyProofName } from './record-history-evidence';
import { historySuperseded } from './record-history';
import { olderRecordCopy } from './record-versions';
import { outboxQuorum, recordTransitionTargets, type OutboxConfiguration } from './outbox';

export interface WrapRetirementDeps {
  rawStore: Store; vault: MetaVault; device: DeviceKey; person: string;
  snapshot(): Snapshot | null; configs(): ReadonlyMap<string, unknown>; configuration(): OutboxConfiguration;
  scope: OpeningScope; check(): void;
}
/** Sealed proof values are bounded by the same 4096-character plaintext limit (record and re-root proofs alike). */
const PROOF_MAX_SEALED_CHARS = REROOT_PROOF_MAX_SEALED_CHARS;

/**
 * Retires this device's staged gift wraps that are proven superseded (spec 05 §5 "Gift-wrap publication", M4 task 5): their queue rows and sealed local origins go
 * in one commit; the wrap rows stay (local, and in the export). Retirement needs concrete supersession, never merely authority that is unprovable now:
 *  - a record envelope this device staged for an older record version, once the relays have it (its sealed intent stays, so it isn't made again), or once nobody is owed it any more: whoever it
 *    is for is no longer in the family, no longer listed, or removed (`olderRecordCopy`). One not sent yet stays: the newest version is taken in only after it (05 §5);
 *  - a re-root wrap whose root a later re-root replaced, or a root hello whose root the record already lists (`rerootRootCurrency`);
 *  - a re-root lock or delivery whose recipient is gone for good: a guardian removed from the family, a device removed or bound again (`rerootRecipientGone`);
 *  - a `devices` hello whose device the record now lists, whose device is no longer bound live to the member, or addressed to a managing guardian who is no
 *    longer the one to act (`helloSuperseded`); its marker goes too, so a new hello can be stored for a new managing guardian;
 *  - an imported wrap row with a queue row (no local origin can ever prove an imported row).
 * History copies also retire when their head/ancestry or binding is no longer current. A cut can later be voided without changing its binding fact: remove the
 * proof AND its marker in the same commit, so restored current authority can stage a fresh copy. Missing/contested bindings alone do not retire a copy.
 * A wrap with no origin this function can read (a device-setup wrap, an owner-family epoch delivery) or whose origin does not decode is left alone.
 * The caller holds the writer lock. Returns how many queue rows were retired.
 */
export async function retireSupersededWraps(deps: WrapRetirementDeps): Promise<number> {
  const { rawStore: store, vault, scope, check } = deps;
  const snapshot = deps.snapshot(); check();
  if (!snapshot) return 0;
  const record = snapshot.ledger.record, configs = deps.configs(), configuration = deps.configuration();
  const all = await scope.wait(() => store.readAll()); check();
  const events = new Map(all.events.map(row => [row.id, row]));
  const recordKey = retainedRecordNamingKey(deps.device, scope, check);
  const rerootKey = rerootNamingKey(deps.device.secretKey); scope.defer(() => { rerootKey.fill(0); });
  const helloKey = helloNamingKey(deps.device.secretKey); scope.defer(() => { helloKey.fill(0); });
  const historyKey = historyNamingKey(deps.device.secretKey); scope.defer(() => { historyKey.fill(0); });
  const del: string[] = [], meta: Record<string, null> = {};
  for (const queue of all.outbox) {
    check();
    if (queue.type !== 'event') continue;
    const row = events.get(queue.ref);
    if (!row || row.kind !== 1059) continue;
    const rerootName = rerootProofName(rerootKey, row.id), recordName = recordFanoutProofName(recordKey, row.id);
    const sealedReroot = await readRetainedMetadata(store, rerootName, PROOF_MAX_SEALED_CHARS, scope, check);
    const sealedRecord = await readRetainedMetadata(store, recordName, PROOF_MAX_SEALED_CHARS, scope, check);
    const helloName = helloProofName(helloKey, row.id);
    const sealedHello = await readRetainedMetadata(store, helloName, PROOF_MAX_SEALED_CHARS, scope, check);
    const historyName = historyProofName(historyKey, row.id);
    const sealedHistory = await readRetainedMetadata(store, historyName, PROOF_MAX_SEALED_CHARS, scope, check);
    const recordProof = (): ReturnType<typeof decodeRecordFanoutProof> | null => {
      if (sealedRecord === null) return null;
      const proof = decodeRecordFanoutProof(vault.open(recordName, sealedRecord), recordKey, recordName);
      return proof.wrapId === row.id ? proof : null;
    };
    const historyProof = (): ReturnType<typeof decodeHistoryProof> | null => {
      if (sealedHistory === null) return null;
      const proof = decodeHistoryProof(vault.open(historyName, sealedHistory), historyKey, historyName);
      return proof.wrapId === row.id ? proof : null;
    };
    try {
      if (row.imported === true) {
        // Decoded before anything is marked: a proof that does not decode throws here and leaves the row, its proof and its marker as they are, never split.
        const history = historyProof(), fanout = recordProof();
        del.push(queue.id);
        if (sealedReroot !== null) meta[rerootName] = null;
        if (sealedHistory !== null) {
          meta[historyName] = null;
          if (history) meta[historyMarkerName(historyKey, history)] = null;
        }
        if (sealedRecord !== null) { meta[recordName] = null; if (fanout) meta[fanout.intentName] = null; }
        continue;
      }
      if (sealedHistory !== null) {
        const proof = historyProof();
        if (!proof) continue;
        if (proof.wrapId !== row.id || proof.familyId !== record.familyId || proof.person !== deps.person || proof.senderDevice !== deps.device.pubkey) continue;
        if (historySuperseded(snapshot, proof)) {
          del.push(queue.id); meta[historyName] = null;
          meta[historyMarkerName(historyKey, proof)] = null;
        }
        continue;
      }
      if (sealedHello !== null) {
        const proof = decodeHelloProof(vault.open(helloName, sealedHello), helloKey, helloName);
        const [kind, , familyId, member, sender, , add] = proof.tuple;
        if (proof.wrapId !== row.id || familyId !== record.familyId || member !== deps.person || sender !== deps.device.pubkey) continue;
        if (helloSuperseded(snapshot, proof)) {
          del.push(queue.id); meta[helloName] = null;
          // A chain copy's marker stays (guardian-chain.ts: each version goes to each guardian identity once from this device; only the invitee's retry clears it).
          if (kind === 'devices-hello') meta[helloMarkerName(helloKey, member, add)] = null;
        }
        continue;
      }
      if (sealedReroot !== null) {
        const proof = decodeRerootProof(vault.open(rerootName, sealedReroot), rerootKey, rerootName);
        const [, , familyId, vaultId, rootFp, person, sender, role] = proof.tuple;
        if (proof.wrapId !== row.id || familyId !== record.familyId || person !== deps.person || sender !== deps.device.pubkey) continue;
        if (rerootRootCurrency(record, configs, vaultId, rootFp, role) === 'superseded' || rerootRecipientGone(snapshot, proof)) { del.push(queue.id); meta[rerootName] = null; }
        continue;
      }
      const proof = recordProof();
      if (proof && proof.tuple[2] === record.familyId && proof.tuple[3] !== record.eventId && proof.tuple[4] === deps.person && proof.tuple[5] === deps.device.pubkey) {
        if (olderRecordCopy(snapshot, proof.tuple, proof.senderBinding, proof.recipientBinding) === 'gone') { del.push(queue.id); meta[recordName] = null; meta[proof.intentName] = null; }
        else {
          const left = recordTransitionTargets(configuration, snapshot.records, proof.tuple[3]), sent = (targets: readonly { id: string }[]): boolean => outboxQuorum(queue.relays, targets.map(target => target.id)).sent;
          if (sent(configuration.relays) && (left.length === 0 || sent(left))) { del.push(queue.id); meta[recordName] = null; }
        }
      }
    } catch (error) {
      // An origin that does not open or decode proves nothing either way: the wrap stays as it is.
      if (!(error instanceof MetaSealError || error instanceof RecordFanoutError)) throw error;
    }
  }
  check();
  if (!del.length) return 0;
  await scope.wait(() => store.commit({ outbox: { del }, meta }));
  return del.length;
}
