import { joined, type KeyLookup, standsForSeveral } from '../events/seal';
import { equalBytes } from '../bytes';
import type { EpochSetContext } from '../keys/epoch-set';
import { compareEpochCandidates } from './device-epoch-capsule';
import { DeviceEpochEnvelopeError } from './device-epoch-envelope';
import { proveDeviceEpoch, type EpochProof, type EpochProofArgs } from './device-epoch-proof';
import type { EpochBaseline, EpochKeyPrimitives, EpochProtectedReads } from './device-epoch-state';
import { EpochConfigurationHold, EpochTrialHold } from './epoch-trial';

/** As many rounds as an ordinary rebuild gives the configurations to settle (session.ts `MAX_CONFIG_ROUNDS`). */
export const EPOCH_SETTLE_ROUNDS = 4;

/** What a newly read configuration can bring to light about this device's own keys. It names no fault of the delivery, so the delivery is held, not refused. */
const LOCAL = new Set(['key-conflict', 'invalid-local-state', 'scope-too-large']);

/**
 * The private trial of a delivery whose keys make another `vault.config` readable than the accepted one (spec 04 §5). Such a configuration can name roots this device holds, and so
 * facts that remove the sender. So:
 * 1. The trial runs from the accepted configurations with the keys an ordinary rebuild would have once the delivered ones are stored, and again with the configurations it folds,
 *    until they stay the same. Not after `EPOCH_SETTLE_ROUNDS`: held. The sender, the recipient and the tier are judged on the settled state, as for any other delivery.
 * 2. The settled state is then judged once more with every key any round could read, also those a later configuration no longer names. This can only stop the delivery:
 *    a removal seen on the way still counts, and a configuration that only such a key opens holds it.
 * Nothing here is accepted or kept. All rounds share the invocation's bounded protected reads.
 */
export async function settleDeviceEpoch(args: {
  trial: Omit<EpochProofArgs, 'baseline' | 'vaultConfigs'>;
  context: EpochSetContext;
  reads: EpochProtectedReads;
  keyPrimitives: EpochKeyPrimitives;
  accepted: ReadonlyMap<string, unknown>;
  /** The baseline of the accepted configurations; `load` gives the one of any others. */
  baseline: EpochBaseline;
  load(configs: ReadonlyMap<string, unknown>): Promise<EpochBaseline>;
  givesWay(epoch: string, stored: string): boolean;
  check(): void;
}): Promise<EpochProof> {
  const { trial, check } = args, seen: EpochBaseline[] = [args.baseline];
  let configs = args.accepted, proof: EpochProof | null = null, conflict = false;
  // A fault met while the keys are looked up comes before what the trial made of it.
  const prove = (baseline: KeyLookup): EpochProof => {
    const sound = (): void => { for (const each of seen) each.check(); if (conflict) throw new DeviceEpochEnvelopeError('key-conflict'); check(); };
    let result: EpochProof;
    try { result = proveDeviceEpoch({ ...trial, baseline, vaultConfigs: configs }); } catch (error) { sound(); throw new Verdict(error); }
    sound(); return result;
  };
  const everSeen: KeyLookup = Object.assign((tier: string, epoch: string): Uint8Array | null => {
    let found: Uint8Array | null = null;
    for (const each of seen) {
      const key = each.keyFor(tier, epoch);
      if (!found) found = key; else if (key) { if (!equalBytes(found, key) && !standsForSeveral(each.keyFor, tier, epoch)) conflict = true; key.fill(0); }
    }
    return found;
  }, { all: (tier: string, epoch: string) => joined(seen.map((each) => each.keyFor))(tier, epoch) });
  try {
    for (let round = 0; round < EPOCH_SETTLE_ROUNDS && !proof; round++) {
      let baseline = args.baseline;
      if (round > 0) {
        baseline = await args.load(configs); check(); seen.push(baseline);
        // The roots these configurations name must agree with the delivered keys, or no key ring could be loaded once those are stored.
        const compared = await compareEpochCandidates({ keyPrimitives: args.keyPrimitives, envelope: trial.envelope, context: args.context, baseline, reads: args.reads, scope: trial.scope, givesWay: args.givesWay });
        compared.prior?.fill(0); check();
      }
      try { proof = prove(baseline.ordinaryKeyFor); }
      catch (error) {
        if (!(error instanceof Verdict && error.cause instanceof EpochConfigurationHold)) throw error;
        configs = error.cause.configs;
      }
    }
    if (!proof) throw new EpochTrialHold('missing-proof');
    const all = prove(everSeen);
    if (all.source.bindingFactId !== proof.source.bindingFactId) throw new EpochTrialHold('missing-proof');
    return proof;
  } catch (error) {
    if (error instanceof Verdict) throw error.cause;
    if (error instanceof DeviceEpochEnvelopeError && LOCAL.has(error.reason)) throw new EpochTrialHold('missing-proof');
    throw error;
  }
}

/** What a round's trial itself said, told apart from a fault in this device's own keys. */
class Verdict extends Error { constructor(override readonly cause: unknown) { super('verdict'); } }
