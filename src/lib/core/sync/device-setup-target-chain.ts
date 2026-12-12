import { captureDeviceSetupChain, DEVICE_SETUP_CHAIN_MAX_BYTES, DEVICE_SETUP_CHAIN_MAX_RECORDS, extendDeviceSetupChain, verifyDeviceSetupChain, type DeviceSetupChain } from './device-setup-chain';
import type { DeviceSetupQr } from './device-setup-qr';
import { RECORD_SOURCE_MAX_BYTES, wireBytes } from './record-wrap';

export class DeviceSetupTargetChainError extends Error {
  constructor(readonly reason: 'invalid-local-state' | 'scope-too-large' | 'prefix-changed') { super(reason); }
}
function fail(reason: DeviceSetupTargetChainError['reason']): never { throw new DeviceSetupTargetChainError(reason); }

function own(input: readonly string[], check: () => void): readonly string[] {
  check(); if (!Array.isArray(input)) fail('invalid-local-state');
  const count = input.length; check();
  if (!Number.isSafeInteger(count) || count < 1) fail('invalid-local-state');
  if (count > DEVICE_SETUP_CHAIN_MAX_RECORDS) fail('scope-too-large');
  const wires: string[] = []; let bytes = 0;
  for (let index = 0; index < count; index++) {
    check(); const property = Object.getOwnPropertyDescriptor(input, String(index)); check();
    if (!property || !Object.hasOwn(property, 'value') || typeof property.value !== 'string') fail('invalid-local-state');
    if (property.value.length > RECORD_SOURCE_MAX_BYTES) fail('scope-too-large');
    const size = wireBytes(property.value); if (size > RECORD_SOURCE_MAX_BYTES || (bytes += size) > DEVICE_SETUP_CHAIN_MAX_BYTES) fail('scope-too-large');
    wires.push(property.value);
  }
  check(); if (input.length !== count) fail('invalid-local-state'); return Object.freeze(wires);
}

/** Read-only selected-prefix admission. The app must authenticate any retained durable proof
 * before supplying it; a chain, even fully signed, grants no root write or completion authority. */
export function captureDeviceSetupTargetChain(args: {
  original: readonly string[]; durable?: readonly string[]; qr: DeviceSetupQr; check(): void;
}): DeviceSetupChain {
  const current = args.check, original = own(args.original, current), supplied = args.durable; current();
  const retained = supplied === undefined ? null : own(supplied, current);
  const scanned = verifyDeviceSetupChain(original, args.qr, current); current(); if (!retained) return scanned;
  if (retained.length < scanned.wires.length || scanned.wires.some((wire, index) => retained[index] !== wire)) fail('prefix-changed');
  // Both complete arrays were owned/bounded before QR verification. Exact byte
  // equality adds no untrusted wire to the fresh immutable scanned chain.
  if (retained.length === scanned.wires.length) { current(); return scanned; }
  const chain = captureDeviceSetupChain(retained, scanned.pin.anchor, scanned.pin.familyId, current);
  const selected = extendDeviceSetupChain(scanned, retained.slice(scanned.wires.length), current);
  if (selected.wires.length !== chain.wires.length || selected.wires.some((wire, index) => chain.wires[index] !== wire)) fail('prefix-changed');
  current(); return chain;
}
