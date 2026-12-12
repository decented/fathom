import { DEVICE_SETUP_INDEX_META_NAME } from '../keys/meta-seal';
import type { KeyStore } from '../ports';
import { captureDeviceSetupTargetCompleted, checkDeviceSetupTargetCompletedIndex } from './device-setup-target-completed';
import type { createDeviceSetupMetadata } from './device-setup-metadata';
import type { DeviceSetupTargetReservation } from './device-setup-target-pending';
import { prepareDeviceSetupMetadataWrite, type DeviceSetupReads, type DeviceSetupStoredMetadata } from './device-setup-store';

/** Actual protected state/I/O ownership must span admission retirement/drain and this exact
 * Store callback promise. The readonly view retires before commit; no writable key escapes. */
export interface DeviceSetupTargetRetirementAdmission {
  inspect(scope: KeyStore): Promise<void>;
  commit(check: () => void): Promise<void>;
  check(): void;
}

/** Proposal only, never completed authority or marker clearing. The actual owner authenticates
 * every raw floor, protected context and fresh full rooted + ordinary trials, and re-proves
 * after all sealing callbacks/key-port retirement before exact compare-clear and commit. */
export function prepareDeviceSetupTargetRetirement(args: {
  loaded: DeviceSetupStoredMetadata; reads: DeviceSetupReads; expected: DeviceSetupTargetReservation;
  codec: ReturnType<typeof createDeviceSetupMetadata>; check(): void;
}) {
  const current = (): void => { args.check(); args.reads.check(); };
  current(); const loaded = args.loaded, codec = args.codec; current();
  if (loaded.journals.length !== 1) throw Error('Invalid completed retirement');
  const completed = captureDeviceSetupTargetCompleted({ stored: loaded.journals[0]!, expected: args.expected, codec, check: current });
  checkDeviceSetupTargetCompletedIndex(loaded.index, completed, codec, current);
  const index = codec.captureIndex({ ...loaded.index, entries: [] }); current();
  const meta: Record<string, string | null> = Object.create(null), journal = completed.journal;
  const journalName = codec.journalName; current(); meta[journalName.call(codec, journal.ceremony, 'target')] = null; current();
  const proofName = codec.proofName; current();
  for (const proof of journal.proofs) for (let chunk = 0; chunk < proof.chunks; chunk++) {
    current(); const name = proofName.call(codec, journal.ceremony, 'target', proof, chunk); current();
    if (Object.hasOwn(meta, name) || Object.keys(meta).length >= 8191) throw Error('Invalid completed retirement'); meta[name] = null;
  }
  const seal = codec.sealIndex; current(); meta[DEVICE_SETUP_INDEX_META_NAME] = seal.call(codec, index); current();
  const prepared = prepareDeviceSetupMetadataWrite({ loaded, index, journals: [], meta, reads: args.reads, codec }); current();
  return Object.freeze({ completed, index, prepared });
}
