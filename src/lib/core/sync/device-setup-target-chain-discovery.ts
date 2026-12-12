import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import { parseWire, wireJson } from '../events/wire';
import { parseFamilyRecord, resolveFamilyRecord, type FamilyRecord } from '../family/record';
import { DEVICE_SETUP_CHAIN_MAX_BYTES, DEVICE_SETUP_CHAIN_MAX_RECORDS, verifyDeviceSetupChain, type DeviceSetupChain } from './device-setup-chain';
import { encodeDeviceSetupQr, parseDeviceSetupQr, type DeviceSetupQr } from './device-setup-qr';
import { RECORD_SOURCE_MAX_BYTES, wireBytes } from './record-wrap';

export class DeviceSetupTargetChainDiscoveryHeld extends Error {
  constructor(readonly reason: 'invalid-input' | 'scope-too-large' | 'incomplete' | 'ambiguous-wire') { super(reason); }
}
function held(reason: DeviceSetupTargetChainDiscoveryHeld['reason']): never { throw new DeviceSetupTargetChainDiscoveryHeld(reason); }

/** Reconstruct the original scanned chain from bounded captured record wires.
 * This is data authentication, never Store, root, signer or completion authority.
 * The caller retains the WHOLE captured image for the later independent negative
 * and rooted trial; records outside this scanned prefix are not discarded there.
 * Resolve once under the ordinary signed-record rule, then require the exact QR
 * pin and original whole-wire digest. Never search alternate favorable chains. */
export function discoverDeviceSetupTargetScannedChain(args: {
  qr: DeviceSetupQr; candidates: readonly string[]; check(): void;
}): DeviceSetupChain {
  const current = args.check; current();
  const suppliedQr = args.qr; current();
  const qr = parseDeviceSetupQr(encodeDeviceSetupQr(suppliedQr, current)); current();
  const input = args.candidates; current();
  if (!Array.isArray(input)) held('invalid-input');
  const length = Object.getOwnPropertyDescriptor(input, 'length'); current();
  if (!length || !Object.hasOwn(length, 'value') || !Number.isSafeInteger(length.value) || length.value < 1) held('invalid-input');
  const count = length.value as number;
  if (count > DEVICE_SETUP_CHAIN_MAX_RECORDS || qr.headVersion - qr.floorVersion + 1 > DEVICE_SETUP_CHAIN_MAX_RECORDS) held('scope-too-large');
  const wires: string[] = []; let bytes = 0;
  // Own the complete bounded input before any cryptographic selection. Count
  // every occurrence and actual UTF8 byte, including later duplicate/other data.
  for (let index = 0; index < count; index++) {
    current(); const property = Object.getOwnPropertyDescriptor(input, String(index)); current();
    if (!property || !Object.hasOwn(property, 'value') || typeof property.value !== 'string') held('invalid-input');
    const wire = property.value as string;
    if (wire.length > RECORD_SOURCE_MAX_BYTES) held('scope-too-large');
    const size = wireBytes(wire);
    if (size > RECORD_SOURCE_MAX_BYTES || (bytes += size) > DEVICE_SETUP_CHAIN_MAX_BYTES) held('scope-too-large');
    wires.push(wire);
  }
  const finalLength = Object.getOwnPropertyDescriptor(input, 'length'); current();
  if (!finalLength || !Object.hasOwn(finalLength, 'value') || finalLength.value !== count) held('invalid-input');
  const records: FamilyRecord[] = [], byId = new Map<string, string>();
  for (const wire of wires) {
    current(); let event: VerifiedEvent | null;
    try { event = verifySignedEvent(parseWire(wire)); }
    catch { current(); return held('invalid-input'); }
    current(); if (!event || event.kind !== 4464 || wireJson(event) !== wire) held('invalid-input');
    const record = parseFamilyRecord(event); current(); if (!record) held('invalid-input');
    const previous = byId.get(event.id);
    if (previous !== undefined) {
      if (previous !== wire) held('ambiguous-wire');
      continue;
    }
    byId.set(event.id, wire);
    if (record.familyId === qr.familyId && record.version >= qr.floorVersion && record.version <= qr.headVersion) records.push(record);
  }
  const floor = records.filter(record => record.version === qr.floorVersion && record.author === qr.anchor);
  if (!floor.length) held('incomplete');
  current(); const selected = resolveFamilyRecord(records, qr.anchor, qr.familyId, floor); current();
  if (selected.length !== qr.headVersion - qr.floorVersion + 1) held('incomplete');
  const chain = verifyDeviceSetupChain(selected.map(record => byId.get(record.eventId)!), qr, current);
  current(); return chain;
}
