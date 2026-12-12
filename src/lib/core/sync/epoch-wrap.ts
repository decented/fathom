import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';
import { HEX32, HEX64, toHex } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { parseEpochId } from '../keys/vault';
import type { OpeningScope } from '../opening';
import type { Clock, Rng } from '../ports';
import { EPOCH_DELIVERY_MAX_KEYS, EPOCH_ENVELOPE_MAX_BYTES, EPOCH_INNER_MAX_BYTES, EPOCH_PAYLOAD_MAX_BYTES } from './device-epoch-envelope';
import type { SourceEpochInventory } from './epoch-fanout-inventory';
import { assertRecordSender, wireBytes } from './record-wrap';

const JITTER_SECONDS = 2 * 24 * 60 * 60;
export class EpochWrapError extends Error {
  constructor(readonly reason: 'invalid-local-state' | 'scope-too-large' | 'storage-error') { super(reason); }
}
function fail(reason: EpochWrapError['reason']): never { throw new EpochWrapError(reason); }
function wipe(bytes: Uint8Array): void { try { Uint8Array.prototype.fill.call(bytes, 0); } catch { /* Detached buffers have no addressable bytes. */ } }

/** Private wire construction only. The future staging owner must prove source and recipient authority first.
 * Owns temporary byte copies; cannot wipe immutable strings or the crypto dependencies' internal allocations.
 */
export function buildEpochWrap(args: {
  inventory: SourceEpochInventory; chunkIndex: number; device: DeviceKey;
  recipient: string; recipientBinding: string;
  rng: Rng; clock: Clock; scope: OpeningScope; check(): void;
}): { event: VerifiedEvent; wire: string; bytes: number } {
  const { scope, rng, clock } = args;
  const owned: { bytes: Uint8Array; release(): void }[] = [];
  const own = (bytes: Uint8Array): Uint8Array => {
    const release = scope.defer(() => wipe(bytes)); owned.push({ bytes, release }); scope.check(); return bytes;
  };
  const current = (): void => { scope.check(); args.check(); scope.check(); };
  const bounded = (text: string, maximum: number): string => {
    if (text.length > maximum || wireBytes(text) > maximum) fail('scope-too-large');
    return text;
  };
  // Lookup itself can re-enter the owner. Recheck before invoking the returned method as well as after it.
  const draw = (size: number): Uint8Array => {
    current(); const method = rng.bytes; current();
    let value: unknown;
    try { value = method.call(rng, size); } catch { current(); return fail('storage-error'); }
    if (value instanceof Uint8Array) own(value);
    current();
    if (!(value instanceof Uint8Array) || value.length !== size) fail('storage-error');
    const bytes = own(new Uint8Array(value)); wipe(value); return bytes;
  };
  const now = (): number => {
    current(); const method = clock.nowSeconds; current();
    let value: unknown;
    try { value = method.call(clock); } catch { current(); return fail('storage-error'); }
    current();
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail('storage-error');
    return value;
  };
  const jitter = (): number => {
    const time = now(), bytes = draw(4), n = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
    return Math.max(0, time - n % JITTER_SECONDS);
  };
  try {
    scope.check();
    // Capture the chosen chunk and the held signing pair before the first owner/port callback.
    const { inventory, chunkIndex, recipient, recipientBinding } = args;
    const { vault, tier, device: source, proofEpoch } = inventory.plan;
    if (!HEX32.test(vault) || !HEX32.test(tier) || !HEX64.test(source) || !HEX64.test(recipient) || !HEX64.test(recipientBinding)
      || recipient === source || !HEX64.test(inventory.digest) || inventory.keys.size > 256
      || !Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= inventory.chunks.length || inventory.chunks.length > 5) fail('invalid-local-state');
    const chunk = inventory.chunks[chunkIndex]!;
    if (chunk.length < 1 || chunk.length > EPOCH_DELIVERY_MAX_KEYS || chunk[0] !== proofEpoch) fail('invalid-local-state');
    if (!(args.device.secretKey instanceof Uint8Array) || args.device.secretKey.length !== 32 || args.device.pubkey !== source) fail('invalid-local-state');
    const device: DeviceKey = { pubkey: source, secretKey: own(new Uint8Array(args.device.secretKey)) };
    const keys = new Map<string, Uint8Array>();
    for (let index = 0; index < chunk.length; index++) {
      const epoch = chunk[index]!, key = inventory.keys.get(epoch);
      if (!parseEpochId(epoch) || keys.has(epoch) || !(key instanceof Uint8Array) || key.length !== 32) fail('invalid-local-state');
      keys.set(epoch, own(new Uint8Array(key)));
    }
    current();
    try { assertRecordSender(device); } catch { fail('invalid-local-state'); }
    current();
    const payload = bounded(JSON.stringify({ v: 1, type: 'epochs', vault, tiers: { [tier]: Object.fromEntries([...keys].map(([epoch, key]) => [epoch, toHex(key)])) } }), EPOCH_PAYLOAD_MAX_BYTES);
    const conversation = own(nip44.getConversationKey(device.secretKey, recipient)); current();
    const created_at = now(), innerNonce = draw(32);
    const content = nip44.encrypt(payload, conversation, innerNonce); current();
    const inner = finalizeEvent({ kind: 4462, created_at, tags: [['p', recipient], ['e', recipientBinding]], content }, device.secretKey); current();
    const innerWire = bounded(wireJson(inner), EPOCH_INNER_MAX_BYTES);
    const sealTime = jitter(), sealNonce = draw(32);
    const sealedContent = nip44.encrypt(innerWire, conversation, sealNonce); current();
    const seal = finalizeEvent({ kind: 13, created_at: sealTime, tags: [], content: sealedContent }, device.secretKey); current();
    const sealWire = bounded(wireJson(seal), EPOCH_ENVELOPE_MAX_BYTES);
    let ephemeral: Uint8Array | null = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = draw(32);
      try { getPublicKey(candidate); ephemeral = candidate; break; }
      catch { wipe(candidate); }
    }
    if (!ephemeral) fail('storage-error');
    const outerConversation = own(nip44.getConversationKey(ephemeral, recipient)); current();
    const outerTime = jitter(), outerNonce = draw(32);
    const outerContent = nip44.encrypt(sealWire, outerConversation, outerNonce); current();
    const outer = finalizeEvent({ kind: 1059, created_at: outerTime, tags: [['p', recipient]], content: outerContent }, ephemeral); current();
    const event = verifySignedEvent(outer);
    if (!event) fail('invalid-local-state');
    const wire = bounded(wireJson(event), EPOCH_ENVELOPE_MAX_BYTES), bytes = wireBytes(wire);
    current(); return { event, wire, bytes };
  } finally {
    for (const value of owned) { wipe(value.bytes); value.release(); }
  }
}
