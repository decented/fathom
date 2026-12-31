import { equalBytes, HEX32, HEX64, toHex, utf8 } from '../bytes';
import { isPlainObject } from '../facts/content';
import { EPOCH_SET_MAX_BYTES, EPOCH_SET_MAX_EPOCHS, epochSetName, parseEpochSet, type EpochSet, type EpochSetContext, type EpochSetReceipt } from '../keys/epoch-set';
import { parseEpochId } from '../keys/vault';
import type { OpeningScope } from '../opening';
import { DeviceEpochEnvelopeError, type OpenedDeviceEpochEnvelope } from './device-epoch-envelope';
import type { EpochProtectedReads, EpochKeyPrimitives, freshEpochBaseline } from './device-epoch-state';

type Baseline = Awaited<ReturnType<typeof freshEpochBaseline>>;
export interface ComparedEpochs {
  /** Epochs whose key is new here or replaces another. */
  added: number;
  /** Epochs whose stored key gives way to the delivered one, and of those the ones that also lie in a row of their own (from a set-up). */
  replaced: string[]; rows: string[];
  /** What is stored now for each delivered epoch, as hex. */
  stored: ReadonlyMap<string, string>;
  previous: EpochSet | null;
  /** Caller owns these old bytes through any dispatched put/readback classification. */
  prior: Uint8Array | null;
}
/** A different key is stored and doesn't give way, or not yet (04 §5): the caller keeps the message. Any other conflict is with a key this device works out itself, or within its own store, and is final. */
export class EpochKeyRivalError extends DeviceEpochEnvelopeError { constructor() { super('key-conflict'); } }

/** All incoming conflicts precede candidate precedence and replay classification. No installation here. */
export async function compareEpochCandidates(args: {
  envelope: OpenedDeviceEpochEnvelope;
  context: EpochSetContext;
  baseline: Baseline;
  reads: EpochProtectedReads;
  keyPrimitives: EpochKeyPrimitives;
  scope: OpeningScope;
  /** Whether a stored key gives way to the delivered one (device-epoch-give-way.ts); without it none does. */
  givesWay?(epoch: string, stored: string): boolean;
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
    let added = 0, rival = false;
    const replaced: string[] = [], rows: string[] = [], known = new Map<string, string>();
    for (const [epoch, candidate] of envelope.keys) {
      scope.check(); let held: Uint8Array | null = null, raw: Uint8Array | null = null;
      try {
        held = baseline.keyFor(envelope.tierId, epoch);
        raw = await reads.get(args.keyPrimitives.epochKeyName(envelope.tierId, epoch)); scope.check();
        const set = previous && Object.hasOwn(previous.epochs, epoch) ? previous.epochs[epoch]! : null, stored = set ?? (raw === null ? null : toHex(raw)), next = toHex(candidate);
        if (stored !== null) known.set(epoch, stored);
        if (held !== null && !equalBytes(held, candidate) || raw !== null && !equalBytes(raw, candidate) || set !== null && set !== next) {
          // Only what was delivered, or came with the set-up, can give way: never a key this device works out from a root it holds.
          if (stored === null || held !== null && toHex(held) !== stored || raw !== null && toHex(raw) !== stored) throw new DeviceEpochEnvelopeError('key-conflict');
          if (args.givesWay?.(epoch, stored)) { replaced.push(epoch); if (raw !== null) rows.push(epoch); added++; } else rival = true;
        } else if (!baseline.hasDurable(envelope.tierId, epoch)) added++;
      } finally { held?.fill(0); raw?.fill(0); }
    }
    baseline.check(); scope.check();
    if (rival) throw new EpochKeyRivalError();
    const result = { added, replaced, rows, stored: known, previous, prior }; prior = null; return result;
  } finally { prior?.fill(0); }
}

/** The soft keys of the set that go to make room for the delivered ones (04 §5), in the order given: none while there is room, and too few where the firm ones alone are too many. */
export function epochsToDrop(previous: EpochSet | null, delivered: ReadonlyMap<string, unknown>, firstToGo: (keys: ReadonlyMap<string, string>) => readonly string[]): string[] {
  const kept = Object.entries(previous?.epochs ?? {}).filter(([epoch]) => !delivered.has(epoch)), over = kept.length + delivered.size - EPOCH_SET_MAX_EPOCHS;
  return over > 0 ? firstToGo(new Map(kept)).slice(0, over) : [];
}

/** Encodes one complete intended value; the owner alone may dispatch its actual protected put after current proof. */
export function mergedEpochCapsule(args: {
  previous: EpochSet | null; context: EpochSetContext;
  envelope: OpenedDeviceEpochEnvelope; receipt: EpochSetReceipt;
  /** Epochs that go for want of room (`epochsToDrop`). */
  drop?: ReadonlySet<string>;
}): Uint8Array {
  const epochs: Record<string, string> = Object.fromEntries(Object.entries(args.previous?.epochs ?? {}).filter(([epoch]) => !args.drop?.has(epoch)));
  for (const [epoch, key] of args.envelope.keys) epochs[epoch] = toHex(key);
  if (Object.keys(epochs).length > EPOCH_SET_MAX_EPOCHS) throw new DeviceEpochEnvelopeError('scope-too-large');
  const encoded = utf8(JSON.stringify({ v: 1, ...args.context, epochs, receipt: args.receipt }));
  if (encoded.length > EPOCH_SET_MAX_BYTES) { encoded.fill(0); throw new DeviceEpochEnvelopeError('scope-too-large'); }
  try { parseEpochSet(encoded, args.context, { HEX32, HEX64, isPlainObject, parseEpochId }); return encoded; }
  catch { encoded.fill(0); throw new DeviceEpochEnvelopeError('invalid-local-state'); }
}
