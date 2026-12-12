import { afterEach, expect, it, vi } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { fromHex, toHex, utf8 } from '../bytes';
import { assertDeviceSetupRemovalReceipt, captureDeviceSetupRemovalManifest, captureDeviceSetupRemovalReceipt, decodeDeviceSetupRemovalReceipt,
  deviceSetupRemovalAbsentStoreCommitment, DEVICE_SETUP_REMOVAL_RECEIPT_KEY, DEVICE_SETUP_REMOVAL_RECEIPT_MAX_BYTES, encodeDeviceSetupRemovalReceipt,
  type DeviceSetupRemovalManifestRow, type DeviceSetupRemovalReceipt } from './device-setup-removal-receipt';
import { deviceSetupAbsentStoreCommitment } from '../../platform/idb/device-setup-removal-store';
import { DEVICE_SETUP_REMOVAL_RECEIPT_KEY as nativeReceiptName, DEVICE_SETUP_REMOVAL_RECEIPT_MAX_CIPHER } from '../../platform/browser/device-setup-native-key-proof';

const device = 'ab'.repeat(32), person = 'cd'.repeat(32);
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function receipt(version?: 1 | 2 | 3): DeviceSetupRemovalReceipt {
  return { v: 1, purpose: 'same-person-adult-device-setup-removal', profile: '12'.repeat(16), reservation: '34'.repeat(16), person, device, ceremony: '56'.repeat(16),
    bootstrapSha256: '78'.repeat(32), keyManifestSha256: '9a'.repeat(32), rawIdentitySha256: 'bc'.repeat(32),
    store: version ? { origin: 'present', nativeVersion: version, imageSha256: 'de'.repeat(32) } : { origin: 'absent', commitment: deviceSetupRemovalAbsentStoreCommitment(device) } };
}
const rows = () => [{ name: 'device', cipherSha256: '00'.repeat(32) }, { name: 'signer', cipherSha256: '11'.repeat(32) }];
function hashPrototype() { const hash = sha256.create(), prototype = Object.getPrototypeOf(hash); hash.destroy(); return prototype as Pick<ReturnType<typeof sha256.create>, 'update' | 'destroy'>; }
function referenceManifest(input: readonly DeviceSetupRemovalManifestRow[]) {
  const parts = [utf8('fathom-device-setup-removal-key-manifest-v1\u0000')];
  const frame = (n: number) => { const bytes = new Uint8Array(4); new DataView(bytes.buffer).setUint32(0, n, false); return bytes; };
  parts.push(frame(input.length));
  for (const row of input) { const name = utf8(row.name); parts.push(frame(name.length), name, fromHex(row.cipherSha256, 32)); }
  const wire = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0)); let at = 0; for (const part of parts) { wire.set(part, at); at += part.length; }
  return toHex(sha256(wire));
}
for (const version of [undefined, 1, 2, 3] as const) it('roundtrips owned canonical receipt with Store origin ' + String(version), () => {
  const raw = receipt(version), encoded = encodeDeviceSetupRemovalReceipt(raw, () => {}), before = new Uint8Array(encoded), decoded = decodeDeviceSetupRemovalReceipt(encoded, () => {});
  expect(decoded).toEqual(raw); expect(Object.isFrozen(decoded)).toBe(true); expect(Object.getPrototypeOf(decoded)).toBeNull(); expect(Object.isFrozen(decoded.store)).toBe(true); expect(Object.getPrototypeOf(decoded.store)).toBeNull();
  assertDeviceSetupRemovalReceipt(decoded, raw, () => {}); expect(encoded).toEqual(before); expect(new TextDecoder().decode(encoded)).toBe(JSON.stringify(raw));
});
it('shares exact reserved name/budget/absent-origin commitment with native caps', () => {
  expect(DEVICE_SETUP_REMOVAL_RECEIPT_KEY).toBe(nativeReceiptName); expect(DEVICE_SETUP_REMOVAL_RECEIPT_MAX_BYTES + 28).toBe(DEVICE_SETUP_REMOVAL_RECEIPT_MAX_CIPHER);
  expect(deviceSetupRemovalAbsentStoreCommitment(device)).toBe(deviceSetupAbsentStoreCommitment(device)); expect(deviceSetupRemovalAbsentStoreCommitment(device)).toBe(toHex(sha256(utf8('fathom-device-setup-removal-absent-v1\u0000' + device))));
  expect(deviceSetupRemovalAbsentStoreCommitment(person)).not.toBe(deviceSetupRemovalAbsentStoreCommitment(device));
});
for (const field of ['profile', 'reservation', 'ceremony', 'person', 'device', 'bootstrapSha256', 'keyManifestSha256', 'rawIdentitySha256'] as const) it('checks exact independent expected binding ' + field, () => {
  const raw = receipt(3), changed = { ...raw, [field]: ['profile', 'reservation', 'ceremony'].includes(field) ? 'ef'.repeat(16) : 'ef'.repeat(32) };
  expect(() => assertDeviceSetupRemovalReceipt(raw, changed, () => {})).toThrowError(expect.objectContaining({ reason: 'mismatch' }));
});
it('distinguishes present native version, whole image and absent origin', () => {
  expect(() => assertDeviceSetupRemovalReceipt(receipt(1), receipt(2), () => {})).toThrowError(expect.objectContaining({ reason: 'mismatch' }));
  expect(() => assertDeviceSetupRemovalReceipt(receipt(1), receipt(), () => {})).toThrowError(expect.objectContaining({ reason: 'mismatch' }));
  expect(() => assertDeviceSetupRemovalReceipt(receipt(1), { ...receipt(1), store: { origin: 'present', nativeVersion: 1, imageSha256: '00'.repeat(32) } }, () => {})).toThrowError(expect.objectContaining({ reason: 'mismatch' }));
});
it('never invents a native1 image or accepts a false absent commitment', () => {
  const raw = receipt(); expect(() => captureDeviceSetupRemovalReceipt({ ...raw, store: { origin: 'absent', commitment: '00'.repeat(32) } }, () => {})).toThrow();
  for (const nativeVersion of [0, -0, 4, 5, '1', NaN]) expect(() => captureDeviceSetupRemovalReceipt({ ...raw, store: { origin: 'present', nativeVersion, imageSha256: '00'.repeat(32) } }, () => {})).toThrow();
});
for (const field of ['profile', 'reservation', 'ceremony', 'person', 'device', 'bootstrapSha256', 'keyManifestSha256', 'rawIdentitySha256'] as const) it('rejects invalid exact hex framing in ' + field, () => {
  const raw = receipt(); for (const ending of ['\n', '\r', '\u2028', '\u2029']) expect(() => captureDeviceSetupRemovalReceipt({ ...raw, [field]: raw[field] + ending }, () => {})).toThrow();
  expect(() => captureDeviceSetupRemovalReceipt({ ...raw, [field]: 'AB'.repeat(raw[field].length / 2) }, () => {})).toThrow();
});
it('rejects same person/device and unknown visible fields before canonical encoding', () => {
  expect(() => captureDeviceSetupRemovalReceipt({ ...receipt(3), person: device }, () => {})).toThrow(); expect(() => captureDeviceSetupRemovalReceipt({ ...receipt(), extra: true }, () => {})).toThrow();
  expect(() => captureDeviceSetupRemovalReceipt({ ...receipt(), store: { origin: 'absent', commitment: deviceSetupRemovalAbsentStoreCommitment(device), nativeVersion: 0 } }, () => {})).toThrow();
});
it('owns nested context before serialization callbacks and invokes no source getters', () => {
  const raw = receipt(3), expected = JSON.stringify(raw), stringify = JSON.stringify;
  vi.spyOn(JSON, 'stringify').mockImplementation((value: unknown) => { (raw as { profile: string }).profile = 'ef'.repeat(16); (raw.store as { imageSha256: string }).imageSha256 = '00'.repeat(32); return stringify(value); });
  expect(new TextDecoder().decode(encodeDeviceSetupRemovalReceipt(raw, () => {}))).toBe(expected);
});
for (const target of ['root', 'origin'] as const) it('does not invoke an untrusted ' + target + ' getter', () => {
  const raw = receipt(), initial = target === 'root' ? raw.profile : raw.store.origin, getter = vi.fn(() => initial);
  Object.defineProperty(target === 'root' ? raw : raw.store, target === 'root' ? 'profile' : 'origin', { enumerable: true, get: getter });
  expect(() => captureDeviceSetupRemovalReceipt(raw, () => {})).toThrow(); expect(getter).not.toHaveBeenCalled();
});
it('does not invoke hidden or inherited object toJSON hooks', () => {
  const raw = receipt(), expected = JSON.stringify(raw), getter = vi.fn(() => { throw new Error('hidden'); }), previous = Object.getOwnPropertyDescriptor(Object.prototype, 'toJSON'); let calls = 0;
  Object.defineProperty(raw, 'toJSON', { get: getter });
  try { Object.defineProperty(Object.prototype, 'toJSON', { configurable: true, value() { calls++; return 'hooked'; } }); expect(new TextDecoder().decode(encodeDeviceSetupRemovalReceipt(raw, () => {}))).toBe(expected); }
  finally { if (previous) Object.defineProperty(Object.prototype, 'toJSON', previous); else Reflect.deleteProperty(Object.prototype, 'toJSON'); }
  expect(calls).toBe(0); expect(getter).not.toHaveBeenCalled();
});
for (const alteration of ['leading-space', 'trailing-space', 'duplicate', 'numeric-alias', 'root-order', 'nested-order', 'unknown-field', 'escaped-hex'] as const) it('rejects noncanonical receipt wire ' + alteration, () => {
  const raw = receipt(3), canonical = JSON.stringify(raw); let wire: string;
  if (alteration === 'leading-space') wire = ' ' + canonical; else if (alteration === 'trailing-space') wire = canonical + '\n';
  else if (alteration === 'duplicate') wire = canonical.replace('"v":1', '"v":1,"v":1'); else if (alteration === 'numeric-alias') wire = canonical.replace('"v":1', '"v":1e0');
  else if (alteration === 'root-order') { const { v, ...rest } = raw; wire = JSON.stringify({ ...rest, v }); }
  else if (alteration === 'nested-order') wire = JSON.stringify({ ...raw, store: { imageSha256: 'de'.repeat(32), origin: 'present', nativeVersion: 3 } });
  else if (alteration === 'unknown-field') wire = JSON.stringify({ ...raw, unknown: true }); else wire = canonical.replace('abab', '\\u0061bab');
  expect(wire).not.toBe(canonical); expect(() => decodeDeviceSetupRemovalReceipt(utf8(wire), () => {})).toThrowError(expect.objectContaining({ reason: 'invalid-receipt' }));
});
it('rejects BOM, malformed UTF8 and non-object JSON without altering caller bytes', () => {
  const canonical = encodeDeviceSetupRemovalReceipt(receipt(), () => {}), bom = new Uint8Array(canonical.length + 3); bom.set([0xef, 0xbb, 0xbf]); bom.set(canonical, 3);
  for (const bytes of [bom, new Uint8Array([0xc0, 0x80]), utf8('[]'), utf8('null'), utf8('1')]) { const before = new Uint8Array(bytes); expect(() => decodeDeviceSetupRemovalReceipt(bytes, () => {})).toThrow(); expect(bytes).toEqual(before); }
});
for (const size of [0, 65537]) it('refuses receipt input byte budget before decoder ' + size, () => {
  const decode = vi.spyOn(TextDecoder.prototype, 'decode'); expect(() => decodeDeviceSetupRemovalReceipt(new Uint8Array(size), () => {})).toThrowError(expect.objectContaining({ reason: 'scope-too-large' })); expect(decode).not.toHaveBeenCalled();
});
it('refuses a hidden-backing plaintext view before decoder work', () => {
  const canonical = encodeDeviceSetupRemovalReceipt(receipt(), () => {}), backing = new Uint8Array(canonical.length + 2); backing.set(canonical, 1); const decode = vi.spyOn(TextDecoder.prototype, 'decode');
  expect(() => decodeDeviceSetupRemovalReceipt(backing.subarray(1, -1), () => {})).toThrowError(expect.objectContaining({ reason: 'invalid-receipt' })); expect(decode).not.toHaveBeenCalled();
});
it('copies actual bytes before decoder callbacks and wipes the private decoded copy', () => {
  const bytes = encodeDeviceSetupRemovalReceipt(receipt(), () => {}), actual = TextDecoder.prototype.decode; let owned!: Uint8Array;
  vi.spyOn(TextDecoder.prototype, 'decode').mockImplementation(function (this: TextDecoder, input, options) { owned = input as Uint8Array; bytes.fill(0); return actual.call(this, input, options); });
  let failure: unknown, decoded: DeviceSetupRemovalReceipt | undefined; try { decoded = decodeDeviceSetupRemovalReceipt(bytes, () => {}); } catch (error) { failure = error; }
  expect(failure).toBeUndefined(); expect(decoded).toEqual(receipt()); expect(owned).toEqual(new Uint8Array(owned.length)); expect(bytes).toEqual(new Uint8Array(bytes.length));
});
for (const reason of [false, 0, '', undefined]) it('preserves the first falsy cancellation from capture/parser: ' + String(reason), () => {
  const bytes = encodeDeviceSetupRemovalReceipt(receipt(), () => {}); let caught: unknown = Symbol('not thrown');
  try { decodeDeviceSetupRemovalReceipt(bytes, () => { throw reason; }); } catch (error) { caught = error; } expect(caught).toBe(reason);
});
it('commits sorted names and raw cipher digests with exact binary length framing', () => {
  const input = rows(), result = captureDeviceSetupRemovalManifest(input, () => {}); expect(result.sha256).toBe(referenceManifest(input)); expect(result.rows).toEqual(input);
  expect(Object.isFrozen(result)).toBe(true); expect(Object.isFrozen(result.rows)).toBe(true); expect(result.rows.every(Object.isFrozen)).toBe(true);
  expect(captureDeviceSetupRemovalManifest([{ name: 'a\u0000b', cipherSha256: '00'.repeat(32) }], () => {}).sha256).toBe(referenceManifest([{ name: 'a\u0000b', cipherSha256: '00'.repeat(32) }]));
});
it('uses actual UTF8 byte lengths for multibyte and surrogate-pair manifest names', () => {
  const input = [{ name: 'é', cipherSha256: '00'.repeat(32) }, { name: '😀', cipherSha256: '11'.repeat(32) }]; expect(captureDeviceSetupRemovalManifest(input, () => {}).sha256).toBe(referenceManifest(input));
});
it('binds count, every name and every cipher digest independently', () => {
  const input = rows(), expected = captureDeviceSetupRemovalManifest(input, () => {}).sha256;
  for (const changed of [[input[0]!], [{ ...input[0]!, name: 'different' }, input[1]!], [input[0]!, { ...input[1]!, cipherSha256: '22'.repeat(32) }]]) expect(captureDeviceSetupRemovalManifest(changed, () => {}).sha256).not.toBe(expected);
});
it('owns the entire manifest before hash callbacks can mutate caller records', () => {
  const input = rows(), expected = referenceManifest(input), prototype = hashPrototype(), update = prototype.update;
  vi.spyOn(prototype, 'update').mockImplementation(function (this: ReturnType<typeof sha256.create>, data: Uint8Array) { input[0]!.name = 'changed'; input[1]!.cipherSha256 = '33'.repeat(32); return update.call(this, data); });
  const result = captureDeviceSetupRemovalManifest(input, () => {}); expect(result.rows).toEqual(rows()); expect(result.sha256).toBe(expected);
});
for (const input of [[], [rows()[0]!, rows()[0]!], rows().reverse(), [{ name: '', cipherSha256: '00'.repeat(32) }], [{ name: '\ud800', cipherSha256: '00'.repeat(32) }], [{ name: 'x'.repeat(1025), cipherSha256: '00'.repeat(32) }], [{ name: 'device', cipherSha256: '00'.repeat(32) + '\n' }]]) it('refuses invalid manifest shape/order/bounds before hashing', () => {
  const update = vi.spyOn(hashPrototype(), 'update'); expect(() => captureDeviceSetupRemovalManifest(input, () => {})).toThrowError(expect.objectContaining({ reason: 'invalid-manifest' })); expect(update).not.toHaveBeenCalled();
});
it('excludes the protected receipt itself and reserves the8192nd postimage row', () => {
  expect(() => captureDeviceSetupRemovalManifest([{ name: DEVICE_SETUP_REMOVAL_RECEIPT_KEY, cipherSha256: '00'.repeat(32) }], () => {})).toThrow();
  const over = Array.from({ length: 8192 }, (_, index) => ({ name: index.toString(16).padStart(4, '0'), cipherSha256: '00'.repeat(32) })), update = vi.spyOn(hashPrototype(), 'update');
  expect(() => captureDeviceSetupRemovalManifest(over, () => {})).toThrow(); expect(update).not.toHaveBeenCalled();
});
it('reserves the receipt name within the complete postimage name budget before hashing', () => {
  const input = Array.from({ length: 4096 }, (_, index) => ({ name: index.toString(16).padStart(4, '0') + 'x'.repeat(1020), cipherSha256: '00'.repeat(32) }));
  input[input.length - 1]!.name = input[input.length - 1]!.name.slice(0, 1024 - DEVICE_SETUP_REMOVAL_RECEIPT_KEY.length);
  const stringify = vi.spyOn(JSON, 'stringify'), encode = vi.spyOn(TextEncoder.prototype, 'encode'); expect(captureDeviceSetupRemovalManifest(input, () => {}).rows).toHaveLength(4096);
  expect(stringify).not.toHaveBeenCalled(); expect(encode.mock.calls.every(([value]) => typeof value === 'string' && value.length <= 1024)).toBe(true);
  input[input.length - 1]!.name += 'x'; const update = vi.spyOn(hashPrototype(), 'update'); expect(() => captureDeviceSetupRemovalManifest(input, () => {})).toThrow(); expect(update).not.toHaveBeenCalled();
});
it('rejects caller getters, holes and inherited enumeration floods before hashing', () => {
  const getter = vi.fn(() => 'device'), item = { cipherSha256: '00'.repeat(32) }; Object.defineProperty(item, 'name', { enumerable: true, get: getter });
  expect(() => captureDeviceSetupRemovalManifest([item], () => {})).toThrow(); expect(getter).not.toHaveBeenCalled(); expect(() => captureDeviceSetupRemovalManifest(new Array(2), () => {})).toThrow();
  const inherited: Record<string, unknown> = Object.create(null), raw = Object.assign(Object.create(null), rows()[0]); for (let index = 0; index < 8193; index++) inherited['foreign' + index] = true;
  const proxy = new Proxy(raw, { ownKeys(target) { Object.setPrototypeOf(target, inherited); return Reflect.ownKeys(target); } }); let checks = 0;
  expect(() => captureDeviceSetupRemovalManifest([proxy], () => { checks++; })).toThrow(); expect(checks).toBeLessThan(32);
});
it('preserves first falsy hash cancellation through actual hash cleanup failure', () => {
  const prototype = hashPrototype(), update = prototype.update, destroy = prototype.destroy; let ready = false, caught: unknown = Symbol('not thrown');
  vi.spyOn(prototype, 'update').mockImplementation(function (this: ReturnType<typeof sha256.create>, data: Uint8Array) { ready = true; return update.call(this, data); });
  vi.spyOn(prototype, 'destroy').mockImplementation(function (this: ReturnType<typeof sha256.create>) { destroy.call(this); throw new Error('cleanup failed'); });
  try { captureDeviceSetupRemovalManifest(rows(), () => { if (ready) throw 0; }); } catch (error) { caught = error; } expect(caught).toBe(0);
});
for (const operation of ['decode', 'parse'] as const) it('preserves a falsy actual ' + operation + ' failure before cleanup', () => {
  const bytes = encodeDeviceSetupRemovalReceipt(receipt(), () => {}), reason = operation === 'decode' ? false : 0; let caught: unknown = Symbol('not thrown');
  const mocked = operation === 'decode' ? vi.spyOn(TextDecoder.prototype, 'decode') : vi.spyOn(JSON, 'parse'); mocked.mockImplementation(() => { throw reason; });
  try { decodeDeviceSetupRemovalReceipt(bytes, () => {}); } catch (error) { caught = error; } finally { mocked.mockRestore(); } expect(caught).toBe(reason);
});
it('streams a large manifest without any aggregate typed-byte allocation', () => {
  const input = Array.from({ length: 2048 }, (_, index) => ({ name: index.toString(16).padStart(4, '0') + 'x'.repeat(1020), cipherSha256: '00'.repeat(32) }));
  const actual = Uint8Array, large: number[] = [];
  vi.stubGlobal('Uint8Array', new Proxy(actual, { construct(target, args, newTarget) {
    const size = typeof args[0] === 'number' ? args[0] : args[0] instanceof ArrayBuffer ? args[0].byteLength : 0;
    if (size > 4096) large.push(size); return Reflect.construct(target, args, newTarget);
  } }));
  expect(captureDeviceSetupRemovalManifest(input, () => {}).rows).toHaveLength(2048); expect(large).toEqual([]);
});
it('owns the canonical root and nested Store without freezing or mutating caller records', () => {
  const raw = receipt(3), before = receipt(3), captured = captureDeviceSetupRemovalReceipt(raw, () => {});
  expect(() => { (raw as { profile: string }).profile = 'ef'.repeat(16); (raw.store as { imageSha256: string }).imageSha256 = '00'.repeat(32); }).not.toThrow(); expect(captured).toEqual(before);
});
it('destroys actual hash state when cancellation happens before digest settlement', () => {
  const prototype = hashPrototype(), update = prototype.update, held: { value: ReturnType<typeof sha256.create> | null } = { value: null }; let ready = false, caught: unknown;
  vi.spyOn(prototype, 'update').mockImplementation(function (this: ReturnType<typeof sha256.create>, data: Uint8Array) { held.value = this; ready = true; return update.call(this, data); });
  try { captureDeviceSetupRemovalManifest(rows(), () => { if (ready) throw false; }); } catch (error) { caught = error; }
  expect(caught).toBe(false); expect(held.value).not.toBeNull(); expect(() => held.value!.update(new Uint8Array([1]))).toThrow();
});
