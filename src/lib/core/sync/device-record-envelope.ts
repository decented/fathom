import * as nip44 from 'nostr-tools/nip44';
import { deepFreeze, HEX32 } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import { isPlainObject } from '../facts/content';
import { parseFamilyRecord, type FamilyRecord } from '../family/record';
import type { OpeningScope } from '../opening';
import type { DeviceRecordEnvelopeRefusal } from './device-record-envelope-types';
import { assertRecordSender, RECORD_OUTER_MAX_BYTES, RECORD_SOURCE_MAX_BYTES, wireBytes } from './record-wrap';

export class DeviceRecordEnvelopeError extends Error {
  constructor(readonly reason: DeviceRecordEnvelopeRefusal) { super(reason); }
}
function invalid(): never { throw new DeviceRecordEnvelopeError('invalid-envelope'); }
export interface OpenedDeviceRecordEnvelope {
  outer: VerifiedEvent;
  wire: string;
  record: VerifiedEvent;
  parsed: FamilyRecord | null;
  familyId: string;
  newer: boolean;
}

/** Purpose-specific SIGNED family-record inner, not a generic NIP59 unsigned rumor. No authority adoption here. */
export function openDeviceRecordEnvelope(wire: string, device: DeviceKey, scope: OpeningScope): OpenedDeviceRecordEnvelope {
  const layer = (text: string, maximum: number): VerifiedEvent => {
    scope.check();
    if (typeof text !== 'string' || text.length > maximum || wireBytes(text) > maximum) invalid();
    const event = verifySignedEvent(parseWire(text));
    if (!event) invalid();
    const canonical = wireJson(event);
    if (canonical.length > maximum || wireBytes(canonical) > maximum) invalid();
    scope.check(); return event;
  };
  const decrypt = (peer: string, content: string): string => {
    scope.check();
    if (content.length > RECORD_OUTER_MAX_BYTES) invalid();
    const key = nip44.getConversationKey(device.secretKey, peer);
    const release = scope.defer(() => { key.fill(0); });
    try { scope.check(); const text = nip44.decrypt(content, key); scope.check(); return text; }
    finally { key.fill(0); release(); }
  };
  try {
    const outer = layer(wire, RECORD_OUTER_MAX_BYTES);
    if (outer.kind !== 1059) invalid();
    if (outer.tags.length !== 1 || outer.tags[0]!.length !== 2 || outer.tags[0]![0] !== 'p' || outer.tags[0]![1] !== device.pubkey) throw new DeviceRecordEnvelopeError('not-addressed-to-device');
    try { assertRecordSender(device); } catch { throw new DeviceRecordEnvelopeError('invalid-local-state'); }
    scope.check();
    const seal = layer(decrypt(outer.pubkey, outer.content), RECORD_OUTER_MAX_BYTES);
    if (seal.kind !== 13 || seal.tags.length !== 0) invalid();
    const record = layer(decrypt(seal.pubkey, seal.content), RECORD_SOURCE_MAX_BYTES);
    if (record.kind !== 4464) throw new DeviceRecordEnvelopeError('unsupported-inner');
    scope.check();
    return openedRecordEnvelope(outer, record);
  } catch (error) {
    scope.check();
    if (error instanceof DeviceRecordEnvelopeError) throw error;
    return invalid();
  }
}

/** The envelope's record, read: the same for a device-addressed envelope (opened with the device key) and an identity-addressed one (opened through the
 * signer, spec 05 §6). No authority adoption here. Throws `invalid-envelope` for a record body that is not a family record. */
export function openedRecordEnvelope(outer: VerifiedEvent, record: VerifiedEvent): OpenedDeviceRecordEnvelope {
  try {
    if (record.kind !== 4464) throw new DeviceRecordEnvelopeError('unsupported-inner');
    const body: unknown = JSON.parse(record.content);
    if (!isPlainObject(body) || typeof body.family_id !== 'string' || body.family_id.length !== 32 || !HEX32.test(body.family_id)
      || typeof body.v !== 'number' || !Number.isSafeInteger(body.v) || body.v < 1) invalid();
    const newer = body.v > 1, parsed = newer ? null : parseFamilyRecord(record);
    if (!newer && !parsed) invalid();
    return { outer: deepFreeze(outer), wire: wireJson(outer), record: deepFreeze(record), parsed, familyId: body.family_id, newer };
  } catch (error) {
    if (error instanceof DeviceRecordEnvelopeError) throw error;
    return invalid();
  }
}
