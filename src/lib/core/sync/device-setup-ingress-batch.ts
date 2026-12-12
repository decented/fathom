import { wireBytes } from './record-wrap';
import { DEVICE_SETUP_OPEN_MAX_BYTES } from './device-setup-metadata';

export class DeviceSetupIngressBatchHeld extends Error {
  constructor(readonly reason: 'invalid-input' | 'scope-too-large') { super('Device setup ingress batch: ' + reason); }
}
function held(reason: DeviceSetupIngressBatchHeld['reason']): never { throw new DeviceSetupIngressBatchHeld(reason); }

/** Own every occurrence before the first native/provider/crypto callback. This
 * admits bounded ciphertext data only; canonical signatures, complete family
 * ownership, roots and ordinary readiness remain independent proofs. Duplicate
 * and foreign occurrences consume the same input bound before later selection. */
export function captureDeviceSetupIngressBatch(raw: readonly string[], check: () => void): Readonly<{ wires: readonly string[]; bytes: number }> {
  check(); if (!Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype) held('invalid-input'); check();
  const length = Object.getOwnPropertyDescriptor(raw, 'length'); check();
  if (!length || !Object.hasOwn(length, 'value') || !Number.isSafeInteger(length.value) || length.value < 1) held('invalid-input');
  const count = length.value as number; if (count > 16384) held('scope-too-large');
  const names = Object.getOwnPropertyNames(raw); check();
  if (names.length !== count + 1 || Object.getOwnPropertySymbols(raw).length) held('invalid-input');
  const wires: string[] = []; let bytes = 0;
  for (let index = 0; index < count; index++) {
    check(); const field = Object.getOwnPropertyDescriptor(raw, String(index)); check();
    if (!field?.enumerable || !Object.hasOwn(field, 'value') || typeof field.value !== 'string' || !field.value.length) held('invalid-input');
    const wire = field.value as string;
    if (wire.length > 1024 * 1024) held('scope-too-large');
    const size = wireBytes(wire); check();
    if (size > 1024 * 1024 || size > DEVICE_SETUP_OPEN_MAX_BYTES - bytes) held('scope-too-large');
    bytes += size; wires.push(wire);
  }
  check(); const final = Object.getOwnPropertyDescriptor(raw, 'length'); check();
  if (!final || !Object.hasOwn(final, 'value') || final.value !== count) held('invalid-input');
  return Object.freeze({ wires: Object.freeze(wires), bytes });
}
