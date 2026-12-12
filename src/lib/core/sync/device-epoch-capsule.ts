import { equalBytes, HEX32, HEX64, toHex, utf8 } from '../bytes';
import { isPlainObject } from '../facts/content';
import { EPOCH_SET_MAX_BYTES, EPOCH_SET_MAX_EPOCHS, epochSetName, parseEpochSet, type EpochSet, type EpochSetContext, type EpochSetReceipt } from '../keys/epoch-set';
import { parseEpochId } from '../keys/vault';
import type { OpeningScope } from '../opening';
import { DeviceEpochEnvelopeError, type OpenedDeviceEpochEnvelope } from './device-epoch-envelope';
import type { EpochProtectedReads, EpochKeyPrimitives, freshEpochBaseline } from './device-epoch-state';

type Baseline = Awaited<ReturnType<typeof freshEpochBaseline>>;
export interface ComparedEpochs {
  added: number;
  previous: EpochSet | null;
  /** Caller owns these old bytes through any dispatched put/readback classification. */
  prior: Uint8Array | null;
}
/** All incoming conflicts precede candidate precedence and replay classification. No installation here. */
export async function compareEpochCandidates(args: {
  envelope: OpenedDeviceEpochEnvelope;
  context: EpochSetContext;
  baseline: Baseline;
  reads: EpochProtectedReads;
  keyPrimitives: EpochKeyPrimitives;
  scope: OpeningScope;
}): Promise<ComparedEpochs> {
  const { envelope, baseline, reads, scope } = args;
  let prior: Uint8Array | null = null;
  try {
    prior = await reads.get(epochSetName(envelope.tierId)); scope.check();
    let previous: EpochSet | null = null;
    if (prior !== null) {
      try { previous = parseEpochSet(prior, args.context, { HEX32, HEX64, isPlainObject, parseEpochId }); }
      catch { throw new DeviceEpochEnvelopeError('invalid-local-state'); }
    }
    let added = 0;
    for (const [epoch, candidate] of envelope.keys) {
      scope.check(); let held: Uint8Array | null = null, raw: Uint8Array | null = null;
      try {
        held = baseline.keyFor(envelope.tierId, epoch);
        raw = await reads.get(args.keyPrimitives.epochKeyName(envelope.tierId, epoch)); scope.check();
        if (held !== null && !equalBytes(held, candidate) || raw !== null && !equalBytes(raw, candidate)
          || previous && Object.hasOwn(previous.epochs, epoch) && previous.epochs[epoch] !== toHex(candidate)) throw new DeviceEpochEnvelopeError('key-conflict');
        if (!baseline.hasDurable(envelope.tierId, epoch)) added++;
      } finally { held?.fill(0); raw?.fill(0); }
    }
    baseline.check(); scope.check();
    const result = { added, previous, prior }; prior = null; return result;
  } finally { prior?.fill(0); }
}

/** Encodes one complete intended value; the owner alone may dispatch its actual protected put after current proof. */
export function mergedEpochCapsule(args: {
  previous: EpochSet | null; context: EpochSetContext;
  envelope: OpenedDeviceEpochEnvelope; receipt: EpochSetReceipt;
}): Uint8Array {
  const epochs: Record<string, string> = { ...args.previous?.epochs };
  for (const [epoch, key] of args.envelope.keys) epochs[epoch] = toHex(key);
  if (Object.keys(epochs).length > EPOCH_SET_MAX_EPOCHS) throw new DeviceEpochEnvelopeError('scope-too-large');
  const encoded = utf8(JSON.stringify({ v: 1, ...args.context, epochs, receipt: args.receipt }));
  if (encoded.length > EPOCH_SET_MAX_BYTES) { encoded.fill(0); throw new DeviceEpochEnvelopeError('scope-too-large'); }
  try { parseEpochSet(encoded, args.context, { HEX32, HEX64, isPlainObject, parseEpochId }); return encoded; }
  catch { encoded.fill(0); throw new DeviceEpochEnvelopeError('invalid-local-state'); }
}
