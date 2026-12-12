import * as nip44 from 'nostr-tools/nip44';
import { trustStored, verifySignedEvent, type VerifiedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import type { OpeningScope } from '../opening';
import { RECORD_OUTER_MAX_BYTES, RECORD_SOURCE_MAX_BYTES, wireBytes } from './record-wrap';
import { DEVICE_SETUP_ENVELOPE_MAX_BYTES } from './device-setup-message';

/**
 * The two layers every wrap to a device key shares (06 §1): who signed the seal, and the inner event when it is one this key can read. Null when this key can
 * never read the wrap: no receiver of this device can act on it either. Learns who sent it and nothing more; each kind's own opener still applies its rules.
 */
export function openDeviceWrapSender(wire: string, device: DeviceKey, scope: OpeningScope, check: () => void): { readonly sealSigned: () => boolean; readonly sender: string; readonly inner: VerifiedEvent | null } | null {
  const OUTER_MAX_BYTES = Math.max(RECORD_OUTER_MAX_BYTES, DEVICE_SETUP_ENVELOPE_MAX_BYTES);
  const current = (): void => { scope.check(); check(); scope.check(); };
  // Parsed and its id recomputed. A signature costs milliseconds and a store may hold thousands of strangers' wraps, so the caller asks only for what it will rely on.
  const layer = (text: string, maximum: number): VerifiedEvent | null => {
    if (typeof text !== 'string' || text.length > maximum || wireBytes(text) > maximum) return null;
    return trustStored(parseWire(text));
  };
  const decrypt = (peer: string, content: string): string => {
    const key = nip44.getConversationKey(device.secretKey, peer), release = scope.defer(() => { key.fill(0); });
    try { current(); return nip44.decrypt(content, key); } finally { key.fill(0); release(); }
  };
  let seal: VerifiedEvent | null;
  const sealSigned = (): boolean => verifySignedEvent(seal) !== null;
  try {
    // The outer layer is this device's own stored row (05 §4): its id is recomputed, its signature is not. The layers inside are checked.
    const outer = layer(wire, OUTER_MAX_BYTES); current();
    if (!outer || outer.kind !== 1059 || outer.tags.length !== 1 || outer.tags[0]![0] !== 'p' || outer.tags[0]![1] !== device.pubkey) return null;
    seal = layer(decrypt(outer.pubkey, outer.content), OUTER_MAX_BYTES); current();
    if (!seal || seal.kind !== 13 || seal.tags.length !== 0) return null;
  } catch { current(); return null; }
  try {
    const inner = layer(decrypt(seal.pubkey, seal.content), RECORD_SOURCE_MAX_BYTES); current();
    return Object.freeze({ sender: seal.pubkey, inner: inner && wireJson(inner).length <= RECORD_SOURCE_MAX_BYTES ? inner : null, sealSigned });
  } catch { current(); return Object.freeze({ sender: seal.pubkey, inner: null, sealSigned }); }
}
