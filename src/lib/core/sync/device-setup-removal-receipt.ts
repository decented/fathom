import { sha256 } from '@noble/hashes/sha2.js';
import { equalBytes, fromHex, HEX32, HEX64, toHex, utf8 } from '../bytes';

export const DEVICE_SETUP_REMOVAL_RECEIPT_KEY = 'device-setup:removal';
export const DEVICE_SETUP_REMOVAL_RECEIPT_MAX_BYTES = 65536;
export interface DeviceSetupRemovalManifestRow { readonly name: string; readonly cipherSha256: string }
export type DeviceSetupRemovalReceiptStore = { readonly origin: 'absent'; readonly commitment: string }
  | { readonly origin: 'present'; readonly nativeVersion: 1 | 2 | 3; readonly imageSha256: string };
export interface DeviceSetupRemovalReceipt {
  readonly v: 1; readonly purpose: 'same-person-adult-device-setup-removal';
  readonly profile: string; readonly reservation: string; readonly person: string; readonly device: string; readonly ceremony: string;
  readonly bootstrapSha256: string; readonly keyManifestSha256: string; readonly rawIdentitySha256: string;
  readonly store: DeviceSetupRemovalReceiptStore;
}
export class DeviceSetupRemovalReceiptHeld extends Error {
  constructor(readonly reason: 'invalid-receipt' | 'invalid-manifest' | 'scope-too-large' | 'mismatch') { super('Device setup removal receipt: ' + reason); }
}
function held(reason: DeviceSetupRemovalReceiptHeld['reason']): never { throw new DeviceSetupRemovalReceiptHeld(reason); }
const fields = ['v', 'purpose', 'profile', 'reservation', 'person', 'device', 'ceremony', 'bootstrapSha256', 'keyManifestSha256', 'rawIdentitySha256', 'store'] as const;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const lengthOf = (value: Uint8Array): number => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(value) as number;
const offsetOf = (value: Uint8Array): number => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteOffset')!.get!.call(value) as number;
const bufferOf = (value: Uint8Array): ArrayBuffer => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'buffer')!.get!.call(value) as ArrayBuffer;
const bufferLength = (value: ArrayBuffer): number => Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!.call(value) as number;
const wipe = (bytes: Uint8Array): void => { Uint8Array.prototype.fill.call(bytes, 0); };
function hex(value: unknown, length: 32 | 64): value is string { return typeof value === 'string' && value.length === length && (length === 32 ? HEX32 : HEX64).test(value); }
function record(raw: unknown, names: readonly string[], check: () => void, reason: DeviceSetupRemovalReceiptHeld['reason']): Record<string, unknown> {
  check(); if (!raw || typeof raw !== 'object' || Array.isArray(raw)) held(reason);
  const prototype = Object.getPrototypeOf(raw); check(); if (prototype !== Object.prototype && prototype !== null) held(reason);
  let visits = 0, count = 0;
  for (const name in raw) { check(); if (++visits > names.length) held(reason); if (!Object.hasOwn(raw, name)) continue; if (++count > names.length || !names.includes(name)) held(reason); }
  if (count !== names.length) held(reason);
  const owned: Record<string, unknown> = Object.create(null);
  for (const name of names) { const descriptor = Object.getOwnPropertyDescriptor(raw, name); check(); if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) held(reason); owned[name] = descriptor.value; }
  return owned;
}
/** Distinct absent origin, never a supported native1 image or prior-probe authority. */
export function deviceSetupRemovalAbsentStoreCommitment(device: string): string {
  if (!hex(device, 64)) held('invalid-receipt');
  return toHex(sha256(utf8('fathom-device-setup-removal-absent-v1\u0000' + device)));
}
/** Own canonical schema only. Caller independently authenticates exact original context,
 * bootstrap/image/manifest/raw identity under retained actual writers and native ownership. */
export function captureDeviceSetupRemovalReceipt(raw: unknown, check: () => void): DeviceSetupRemovalReceipt {
  const owned = record(raw, fields, check, 'invalid-receipt');
  if (owned.v !== 1 || owned.purpose !== 'same-person-adult-device-setup-removal'
    || !['profile', 'reservation', 'ceremony'].every(name => hex(owned[name], 32))
    || !['person', 'device', 'bootstrapSha256', 'keyManifestSha256', 'rawIdentitySha256'].every(name => hex(owned[name], 64))
    || owned.person === owned.device) held('invalid-receipt');
  const supplied = owned.store; check();
  if (!supplied || typeof supplied !== 'object') held('invalid-receipt');
  const origin = Object.getOwnPropertyDescriptor(supplied, 'origin'); check();
  if (!origin?.enumerable || !Object.hasOwn(origin, 'value')) held('invalid-receipt');
  let store: Record<string, unknown>;
  if (origin.value === 'absent') {
    store = record(supplied, ['origin', 'commitment'], check, 'invalid-receipt');
    if (store.origin !== 'absent' || !hex(store.commitment, 64) || store.commitment !== deviceSetupRemovalAbsentStoreCommitment(owned.device as string)) held('invalid-receipt');
  } else if (origin.value === 'present') {
    store = record(supplied, ['origin', 'nativeVersion', 'imageSha256'], check, 'invalid-receipt');
    if (store.origin !== 'present' || ![1, 2, 3].includes(store.nativeVersion as number) || !hex(store.imageSha256, 64)) held('invalid-receipt');
  } else return held('invalid-receipt');
  owned.store = Object.freeze(store); check(); return Object.freeze(owned) as unknown as DeviceSetupRemovalReceipt;
}
/** Fixed-order null-prototype records never consult input/inherited toJSON hooks. */
function text(receipt: DeviceSetupRemovalReceipt, check: () => void): string { check(); const result = JSON.stringify(receipt); check(); return result; }
export function encodeDeviceSetupRemovalReceipt(raw: unknown, check: () => void): Uint8Array {
  const owned = captureDeviceSetupRemovalReceipt(raw, check), encoded = utf8(text(owned, check));
  try { check(); if (encoded.length > DEVICE_SETUP_REMOVAL_RECEIPT_MAX_BYTES) held('scope-too-large'); return encoded; }
  catch (error) { try { wipe(encoded); } catch { /* preserve first failure */ } throw error; }
}
/** Exact canonical UTF8/JSON only; copying precedes parser/provider work. Plaintext is
 * metadata without raw secrets. Native receipt authentication/decryption remains external. */
export function decodeDeviceSetupRemovalReceipt(raw: Uint8Array, check: () => void): DeviceSetupRemovalReceipt {
  let failed = false, failure: unknown, owned: Uint8Array | null = null, encoded: Uint8Array | null = null, result!: DeviceSetupRemovalReceipt;
  const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
  try {
    check(); if (!(raw instanceof Uint8Array) || Object.getPrototypeOf(raw) !== Uint8Array.prototype) held('invalid-receipt');
    const size = lengthOf(raw), buffer = bufferOf(raw); check();
    if (!(buffer instanceof ArrayBuffer) || offsetOf(raw) !== 0 || bufferLength(buffer) !== size) held('invalid-receipt');
    if (size < 1 || size > DEVICE_SETUP_REMOVAL_RECEIPT_MAX_BYTES) held('scope-too-large');
    owned = new Uint8Array(size); Uint8Array.prototype.set.call(owned, raw); check();
    let wire: string; try { wire = new TextDecoder('utf-8', { fatal: true }).decode(owned); } catch (error) { if (error instanceof TypeError) held('invalid-receipt'); throw error; }
    encoded = utf8(wire); check(); if (!equalBytes(encoded, owned)) held('invalid-receipt');
    let parsed: unknown; try { parsed = JSON.parse(wire); } catch (error) { if (error instanceof SyntaxError) held('invalid-receipt'); throw error; }
    result = captureDeviceSetupRemovalReceipt(parsed, check); if (text(result, check) !== wire) held('invalid-receipt'); check();
  } catch (error) { latch(error); }
  finally { for (const bytes of [owned, encoded]) if (bytes) { try { wipe(bytes); } catch (error) { latch(error); } } }
  if (failed) throw failure; check(); return result;
}
/** Equality against independently derived expected bindings, not an ownership grant. */
export function assertDeviceSetupRemovalReceipt(actual: unknown, expected: unknown, check: () => void): void {
  const left = captureDeviceSetupRemovalReceipt(actual, check), right = captureDeviceSetupRemovalReceipt(expected, check);
  if (text(left, check) !== text(right, check)) held('mismatch'); check();
}
/** Pre-receipt manifest commitment: UTF8 domain+NUL, uint32BE count, then each sorted
 * row's uint32BE UTF8-name length/name bytes/raw32 cipher digest. No aggregate wire. */
export function captureDeviceSetupRemovalManifest(raw: unknown, check: () => void): {
  readonly rows: readonly DeviceSetupRemovalManifestRow[]; readonly sha256: string;
} {
  check(); if (!Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype) held('invalid-manifest');
  const count = Object.getOwnPropertyDescriptor(raw, 'length')?.value as unknown; check();
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > 8191) held('invalid-manifest');
  const rows: DeviceSetupRemovalManifestRow[] = []; let units = DEVICE_SETUP_REMOVAL_RECEIPT_KEY.length, previous = '';
  for (let index = 0; index < count; index++) {
    const item = Object.getOwnPropertyDescriptor(raw, String(index)); check(); if (!item?.enumerable || !Object.hasOwn(item, 'value')) held('invalid-manifest');
    const pair = record(item.value, ['name', 'cipherSha256'], check, 'invalid-manifest'), name = pair.name, digest = pair.cipherSha256;
    if (typeof name !== 'string' || !name.length || name.length > 1024 || LONE_SURROGATE.test(name) || name === DEVICE_SETUP_REMOVAL_RECEIPT_KEY
      || index > 0 && name <= previous || (units += name.length) > 4 * 1024 * 1024 || !hex(digest, 64)) held('invalid-manifest');
    rows.push(Object.freeze({ name, cipherSha256: digest })); previous = name;
  }
  const owned = Object.freeze(rows); check(); const hash = sha256.create(), frame = new Uint8Array(4);
  let failed = false, failure: unknown, finalDigest: Uint8Array | null = null, result = '';
  const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
  try {
    const view = new DataView(frame.buffer);
    hash.update(utf8('fathom-device-setup-removal-key-manifest-v1\u0000')); view.setUint32(0, owned.length, false); hash.update(frame); check();
    for (const row of owned) {
      let name: Uint8Array | null = null, digest: Uint8Array | null = null;
      try { check(); name = utf8(row.name); digest = fromHex(row.cipherSha256, 32); view.setUint32(0, name.length, false); hash.update(frame).update(name).update(digest); check(); }
      catch (error) { latch(error); }
      finally { for (const bytes of [name, digest]) if (bytes) { try { wipe(bytes); } catch (error) { latch(error); } } }
      if (failed) throw failure;
    }
    finalDigest = hash.digest(); result = toHex(finalDigest); check();
  } catch (error) { latch(error); }
  finally {
    try { hash.destroy(); } catch (error) { latch(error); }
    for (const bytes of [finalDigest, frame]) if (bytes) { try { wipe(bytes); } catch (error) { latch(error); } }
  }
  if (failed) throw failure; check(); return Object.freeze({ rows: owned, sha256: result });
}
