import * as nip44 from 'nostr-tools/nip44';
import { fromHex, HEX32, HEX64 } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import { isPlainObject } from '../facts/content';
import { EPOCH_MESSAGE_MAX_EPOCHS } from '../keys/epoch-set';
import { parseEpochId } from '../keys/vault';
import type { OpeningScope } from '../opening';
import { assertRecordSender, wireBytes } from './record-wrap';
import type { DeviceEpochEnvelopeRefusal } from './device-epoch-envelope-types';

export const EPOCH_ENVELOPE_MAX_BYTES = 262_144;
export const EPOCH_INNER_MAX_BYTES = 131_072;
export const EPOCH_PAYLOAD_MAX_BYTES = 65_536;
export const EPOCH_DELIVERY_MAX_KEYS = EPOCH_MESSAGE_MAX_EPOCHS;
export class DeviceEpochEnvelopeError extends Error {
  constructor(readonly reason: DeviceEpochEnvelopeRefusal) { super(`device epoch envelope: ${reason}`); }
}
function refuse(reason: DeviceEpochEnvelopeRefusal): never { throw new DeviceEpochEnvelopeError(reason); }
export interface OpenedDeviceEpochEnvelope {
  outer: VerifiedEvent;
  wire: string;
  inner: VerifiedEvent;
  sender: string;
  recipientBinding: string;
  vaultId: string;
  tierId: string;
  /** Invocation-owned candidates only. Opening never installs or grants authority. */
  keys: ReadonlyMap<string, Uint8Array>;
}

/** Purpose-specific signed device epoch capsule, with a third NIP44 content layer. No binding authority here. */
export function openDeviceEpochEnvelope(wire: string, device: DeviceKey, scope: OpeningScope): OpenedDeviceEpochEnvelope {
  const layer = (text: string, maximum: number): VerifiedEvent => {
    scope.check();
    if (typeof text !== 'string' || text.length > maximum || wireBytes(text) > maximum) refuse('invalid-envelope');
    const event = verifySignedEvent(parseWire(text));
    if (!event) refuse('invalid-envelope');
    const canonical = wireJson(event);
    if (canonical.length > maximum || wireBytes(canonical) > maximum) refuse('invalid-envelope');
    scope.check(); return event;
  };
  const decrypt = (peer: string, content: string): string => {
    scope.check();
    if (content.length > EPOCH_ENVELOPE_MAX_BYTES) refuse('invalid-envelope');
    const key = nip44.getConversationKey(device.secretKey, peer), release = scope.defer(() => { key.fill(0); });
    try { scope.check(); const text = nip44.decrypt(content, key); scope.check(); return text; }
    finally { key.fill(0); release(); }
  };
  try {
    const outer = layer(wire, EPOCH_ENVELOPE_MAX_BYTES);
    if (outer.kind !== 1059) refuse('invalid-envelope');
    if (outer.tags.length !== 1 || outer.tags[0]!.length !== 2 || outer.tags[0]![0] !== 'p' || outer.tags[0]![1] !== device.pubkey) refuse('not-addressed-to-device');
    try { assertRecordSender(device); } catch { refuse('invalid-local-state'); }
    scope.check();
    const seal = layer(decrypt(outer.pubkey, outer.content), EPOCH_ENVELOPE_MAX_BYTES);
    if (seal.kind !== 13 || seal.tags.length !== 0) refuse('invalid-envelope');
    const inner = layer(decrypt(seal.pubkey, seal.content), EPOCH_INNER_MAX_BYTES);
    if (inner.kind !== 4462) refuse('unsupported-inner');
    if (inner.pubkey !== seal.pubkey) refuse('invalid-envelope');
    if (inner.tags.length !== 2 || inner.tags[0]!.length !== 2 || inner.tags[1]!.length !== 2
      || inner.tags[0]![0] !== 'p' || inner.tags[1]![0] !== 'e' || !HEX64.test(inner.tags[1]![1]!)) refuse('invalid-envelope');
    if (inner.tags[0]![1] !== device.pubkey) refuse('not-addressed-to-device');
    const text = decrypt(inner.pubkey, inner.content);
    if (text.length > EPOCH_PAYLOAD_MAX_BYTES || wireBytes(text) > EPOCH_PAYLOAD_MAX_BYTES) refuse('scope-too-large');
    const body: unknown = JSON.parse(text);
    if (!isPlainObject(body)) refuse('invalid-envelope');
    if (body.v !== 1 || body.type !== 'epochs' || Object.keys(body).length !== 4
      || !['v', 'type', 'vault', 'tiers'].every(name => Object.hasOwn(body, name))) refuse('unsupported-scope');
    if (typeof body.vault !== 'string' || body.vault.length !== 32 || !HEX32.test(body.vault) || !isPlainObject(body.tiers)) refuse('invalid-envelope');
    const tiers = Object.entries(body.tiers);
    if (tiers.length !== 1) refuse('unsupported-scope');
    const [tierId, values] = tiers[0]!;
    if (tierId.length !== 32 || !HEX32.test(tierId) || !isPlainObject(values)) refuse('invalid-envelope');
    const entries = Object.entries(values);
    if (entries.length > EPOCH_DELIVERY_MAX_KEYS) refuse('scope-too-large');
    if (entries.length === 0) refuse('invalid-envelope');
    if (!entries.every(([epoch, hex]) => parseEpochId(epoch) !== null && typeof hex === 'string' && hex.length === 64 && HEX64.test(hex))) refuse('invalid-envelope');
    const keys = new Map<string, Uint8Array>();
    for (const [epoch, hex] of entries) {
      const key = fromHex(hex as string, 32); scope.defer(() => { key.fill(0); }); scope.check(); keys.set(epoch, key);
    }
    scope.check();
    return { outer, wire: wireJson(outer), inner, sender: inner.pubkey, recipientBinding: inner.tags[1]![1]!, vaultId: body.vault, tierId, keys };
  } catch (error) {
    scope.check();
    if (error instanceof DeviceEpochEnvelopeError) throw error;
    return refuse('invalid-envelope');
  }
}
