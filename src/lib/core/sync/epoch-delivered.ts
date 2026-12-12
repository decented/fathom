import type { DeviceKey } from '../events/fact-event';
import { EPOCH_FANOUT_PROOF_META_PREFIX, EPOCH_HANDOVER_RECORD_META_PREFIX, MetaSealError, type MetaVault } from '../keys/meta-seal';
import type { OpeningScope } from '../opening';
import type { Store } from '../store/store';
import { createEpochRetryEvidence, EPOCH_RETRY_MAX_SEALED_CHARS, EpochFanoutEvidenceError } from './epoch-fanout-evidence';
import { epochHandoverRecords, EpochHandoverError } from './epoch-handover';

/** At most this many names of each namespace, staged-epoch proofs and hand-over records, are read in one go (the metadata name read's bound, 8,192, per namespace). */
export const EPOCH_DELIVERED_MAX_ROWS = 8192;

/** tier id → recipient device → the epoch ids this device delivered (or staged for delivery) of that tier to that device. */
export type DeliveredEpochs = ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;

/**
 * One read of the evidence as the session hands it out (`Fathom.deliveredEpochs`): the epochs, and the session's epoch staging generation observed before the
 * read began (`Fathom.epochStagingGeneration`). A judgement drawn from the read is only as good as that generation (04 §6): a staging commit after it may
 * have added a proof the read did not see.
 */
export type DeliveredEpochsRead = DeliveredEpochs & { readonly stagingGeneration: number };

/**
 * The epochs this device delivered, by tier and recipient device, from two kinds of its own sealed local evidence, each found by its own namespace (a key-only
 * name read, then one value read each), not by scanning the kind-1059 rows, so the wraps this device received (which are never pruned) cost nothing:
 *  - the retry evidence of the fan-out (`epoch-fanout:p1:`, M4 task 6 and 10): every proof it wrote when it staged an epoch wrap. Staged counts as delivered:
 *    once staged, a wrap may already have reached a relay. A proof that does not open under this device's naming key names nothing;
 *  - the hand-over records (`epoch-handover:p1:`, sync/epoch-handover.ts): the epoch ids each child set-up packet put into its wraps for the new device
 *    (ruling F7), and the epoch ids a child profile hosted on this device holds after each give to it (`Fathom.recordEpochHandover`, ruling F8), in the same
 *    format and purpose label. What a packet hands over, or a hosted profile holds, counts as delivered. A record that does not open or parse names nothing and
 *    is skipped, as a proof is: records are never deleted, so one bad value must not switch the rule off for good. A listed record whose value then reads back
 *    absent fails the read. A hosted profile's record can name a device a removal already names (a profile given keys before its removal or before ruling F8):
 *    that record commits after the snapshot that named it, which is safe only because its commit raises the staging generation (the generation is then the
 *    guarantee, not a backstop: read27 change 5).
 * Epoch wraps are never retired and records never deleted, so the evidence lasts. Used by the rotation rule for a device that delivered a tier's current epoch
 * to a device a removal later names (04 §6, M4 task 10). Local reads only; no writes, no grant, and no lock: a staging or hand-over commit is one transaction, so
 * each proof or record is read whole; one committed after the names were listed may be missing, which the session's staging generation, observed before the
 * read, tells the caller (`DeliveredEpochsRead`; both hand-over commits raise it too). More than `EPOCH_DELIVERED_MAX_ROWS` names in either namespace fail the
 * read; the caller carries on without evidence.
 */
export async function readDeliveredEpochs(deps: { store: Store; vault: MetaVault; device: DeviceKey; scope: OpeningScope; check(): void }): Promise<DeliveredEpochs> {
  const { store, scope, check } = deps;
  check();
  const page = await scope.wait(() => store.metaNames(EPOCH_FANOUT_PROOF_META_PREFIX, EPOCH_DELIVERED_MAX_ROWS)); check();
  if (page.more) throw new EpochFanoutEvidenceError();
  const evidence = createEpochRetryEvidence({ device: deps.device, vault: deps.vault, scope, check });
  const out = new Map<string, Map<string, Set<string>>>();
  for (const name of page.names) {
    let tuple;
    try {
      const sealed = await scope.wait(() => store.meta(name)); check();
      if (typeof sealed !== 'string' || sealed.length > EPOCH_RETRY_MAX_SEALED_CHARS) continue;
      tuple = evidence.openProof(name, sealed).tuple;
    } catch (error) { check(); if (error instanceof EpochFanoutEvidenceError || error instanceof MetaSealError) continue; throw error; }
    if (tuple.sourceDevice !== deps.device.pubkey) continue;
    const byDevice = out.get(tuple.tierId) ?? new Map<string, Set<string>>();
    const epochs = byDevice.get(tuple.recipientDevice) ?? new Set<string>();
    for (const epoch of tuple.epochs) epochs.add(epoch);
    byDevice.set(tuple.recipientDevice, epochs); out.set(tuple.tierId, byDevice);
  }
  // The hand-over records, under their own namespace and their own bound (ruling F7, read25 change 4).
  const handed = await scope.wait(() => store.metaNames(EPOCH_HANDOVER_RECORD_META_PREFIX, EPOCH_DELIVERED_MAX_ROWS)); check();
  if (handed.more) throw new EpochHandoverError();
  const records = epochHandoverRecords({ device: deps.device, vault: deps.vault });
  try {
    for (const name of handed.names) {
      const sealed = await scope.wait(() => store.meta(name)); check();
      // Listed, then absent: records are never deleted, so the read cannot be trusted.
      if (sealed === null) throw new EpochHandoverError();
      let record;
      try { record = records.open(name, sealed); }
      catch (error) { check(); if (error instanceof EpochHandoverError || error instanceof MetaSealError) continue; throw error; }
      const byDevice = out.get(record.tierId) ?? new Map<string, Set<string>>();
      const epochs = byDevice.get(record.recipientDevice) ?? new Set<string>();
      for (const epoch of record.epochs) epochs.add(epoch);
      byDevice.set(record.recipientDevice, epochs); out.set(record.tierId, byDevice);
    }
  } finally { records.wipe(); }
  return out;
}
