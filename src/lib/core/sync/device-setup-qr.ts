import { HEX32, HEX64, fromHex, fromUtf8, toHex, utf8 } from '../bytes';

export const DEVICE_SETUP_QR_MAX_BYTES = 8192;
export const DEVICE_SETUP_QR_MAX_RELAYS = 16;
export const DEVICE_SETUP_QR_RELAY_MAX_BYTES = 512;
export const DEVICE_SETUP_CODE_SECONDS = 600;

/** The adult same-person code (01 §10) and a guardian's code for a child's device (01 §7, M4 task 10): the same fields; for a child's code `person` is the
 * child and `device` the guardian's device. Each set-up reads only its own type, so a child's code never enters the adult ceremony or the reverse. */
export type DeviceSetupQrType = 'fathom-adult-device-setup' | 'fathom-child-device-setup';
export interface DeviceSetupQr {
  readonly v: 1; readonly type: DeviceSetupQrType;
  readonly familyId: string; readonly person: string; readonly manager: string; readonly device: string;
  readonly code: string; readonly issuedAt: number; readonly expiresAt: number;
  readonly anchor: string; readonly floorVersion: number; readonly head: string; readonly headVersion: number;
  readonly chainDigest: string; readonly relays: readonly string[];
}
export class DeviceSetupQrError extends Error {
  constructor(readonly reason: 'invalid-qr' | 'scope-too-large') { super('device setup QR: ' + reason); }
}
function fail(reason: DeviceSetupQrError['reason']): never { throw new DeviceSetupQrError(reason); }
const FIELDS = ['v', 'type', 'familyId', 'person', 'manager', 'device', 'code', 'issuedAt', 'expiresAt', 'anchor', 'floorVersion', 'head', 'headVersion', 'chainDigest', 'relays'] as const;
const hex = (value: unknown, length: 32 | 64): value is string => typeof value === 'string' && value.length === length && (length === 32 ? HEX32 : HEX64).test(value);
const integer = (value: unknown, minimum: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
const bytes = (value: string): number => { const encoded = utf8(value); try { return encoded.length; } finally { encoded.fill(0); } };

/** Own plain data without invoking input getters, iteration or toJSON. The source owner fences proxy traps. */
function capture(input: unknown, check: () => void, kind: DeviceSetupQrType | null): DeviceSetupQr {
  check();
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('invalid-qr');
  const prototype: unknown = Object.getPrototypeOf(input); check();
  if (prototype !== Object.prototype && prototype !== null) fail('invalid-qr');
  let count = 0;
  for (const name in input) {
    check(); const own = Object.hasOwn(input, name); check();
    if (own && (++count > FIELDS.length || !(FIELDS as readonly string[]).includes(name))) fail('invalid-qr');
  }
  const field = (object: object, name: string): unknown => {
    check(); const descriptor = Object.getOwnPropertyDescriptor(object, name); check();
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) fail('invalid-qr');
    return descriptor.value;
  };
  const v = field(input, 'v'), type = field(input, 'type'), familyId = field(input, 'familyId'), person = field(input, 'person');
  const manager = field(input, 'manager'), device = field(input, 'device'), code = field(input, 'code');
  const issuedAt = field(input, 'issuedAt'), expiresAt = field(input, 'expiresAt'), anchor = field(input, 'anchor');
  const floorVersion = field(input, 'floorVersion'), head = field(input, 'head'), headVersion = field(input, 'headVersion');
  const chainDigest = field(input, 'chainDigest'), rawRelays = field(input, 'relays');
  if (v !== 1 || (kind === null ? type !== 'fathom-adult-device-setup' && type !== 'fathom-child-device-setup' : type !== kind) || !hex(familyId, 32) || !hex(code, 32)
    || !hex(person, 64) || !hex(manager, 64) || !hex(device, 64) || !hex(anchor, 64) || !hex(head, 64) || !hex(chainDigest, 64)
    || device === person || device === manager
    || !integer(issuedAt, 0) || !integer(expiresAt, 0) || expiresAt - issuedAt !== DEVICE_SETUP_CODE_SECONDS
    || !integer(floorVersion, 1) || !integer(headVersion, floorVersion) || !Array.isArray(rawRelays)) fail('invalid-qr');
  const relayPrototype: unknown = Object.getPrototypeOf(rawRelays); check();
  if (relayPrototype !== Array.prototype) fail('invalid-qr');
  const length = field(rawRelays, 'length');
  if (!integer(length, 0)) fail('invalid-qr'); if (length > DEVICE_SETUP_QR_MAX_RELAYS) fail('scope-too-large');
  const relays: string[] = [];
  for (let index = 0; index < length; index++) {
    const relay = field(rawRelays, String(index));
    if (typeof relay !== 'string') fail('invalid-qr');
    if (relay.length > DEVICE_SETUP_QR_RELAY_MAX_BYTES || bytes(relay) > DEVICE_SETUP_QR_RELAY_MAX_BYTES) fail('scope-too-large');
    // Hints only: final WHATWG normalization and any transport authority remain at the platform/session boundary.
    if (/[\u0000-\u0020\u007f]/.test(relay) || !/^wss:\/\/[^/?#@\s]+(?:[/?][^#]*)?$/.test(relay)) fail('invalid-qr');
    relays.push(relay);
  }
  for (const name in rawRelays) {
    check(); const own = Object.hasOwn(rawRelays, name); check();
    if (own && (!/^(0|[1-9]\d*)$/.test(name) || Number(name) >= length)) fail('invalid-qr');
  }
  if (field(rawRelays, 'length') !== length) fail('invalid-qr');
  check(); return Object.freeze({ v, type: type as DeviceSetupQrType, familyId, person, manager, device, code, issuedAt, expiresAt,
    anchor, floorVersion, head, headVersion, chainDigest, relays: Object.freeze(relays) });
}

/** Private formatting only. It cannot establish camera origin, signed-chain trust, expiry or confirmation authority. */
export function encodeDeviceSetupQr(input: DeviceSetupQr, check: () => void): string {
  const owned = capture(input, check, null), wire = JSON.stringify(owned); check();
  if (wire.length > DEVICE_SETUP_QR_MAX_BYTES || bytes(wire) > DEVICE_SETUP_QR_MAX_BYTES) fail('scope-too-large');
  check(); return wire;
}

/** Accept only the canonical JSON generated for a camera frame; no URI, backend or ambiguous duplicate-key form. */
export function parseDeviceSetupQr(wire: string, kind: DeviceSetupQrType = 'fathom-adult-device-setup'): DeviceSetupQr {
  if (typeof wire !== 'string') fail('invalid-qr');
  if (wire.length > DEVICE_SETUP_QR_MAX_BYTES || bytes(wire) > DEVICE_SETUP_QR_MAX_BYTES) fail('scope-too-large');
  try {
    const owned = capture(JSON.parse(wire), () => {}, kind);
    if (encodeDeviceSetupQr(owned, () => {}) !== wire) fail('invalid-qr');
    return owned;
  } catch (error) { if (error instanceof DeviceSetupQrError) throw error; return fail('invalid-qr'); }
}

/** A guardian's code for a child's device (01 §7, M4 task 10); refuses an adult's code. */
export const parseChildDeviceSetupQr = (wire: string): DeviceSetupQr => parseDeviceSetupQr(wire, 'fathom-child-device-setup');

// What the camera sees (02 §3). The canonical JSON `wire` above is what every journal, transcript, proof and check word uses and it does not change;
// only the picture is made smaller, because a laptop webcam cannot read a dense code off a phone. `compactDeviceSetupQr` turns a wire into the text
// that is drawn and `expandDeviceSetupQr` turns scanned text back into the same wire, so `parseDeviceSetupQr` stays the one gate.
//
// Layout (all fixed order): format version 1 (1 byte); type (1 byte: 1 adult, 2 child); familyId (16 raw bytes); person, manager, device (32 each);
// code (16, it is 32 hex characters); issuedAt, expiresAt (unsigned varints); anchor (32); floorVersion (varint); head (32); headVersion (varint);
// chainDigest (32); relay count (varint), then per relay a varint byte length and its UTF-8. `v` is implied by the format version. The bytes are
// written as Base45 (RFC 9285), whose alphabet is the QR alphanumeric set, so the code is drawn in alphanumeric mode (5.5 bits a character).
const COMPACT_FORMAT = 1;
const COMPACT_TYPES: readonly DeviceSetupQrType[] = ['fathom-adult-device-setup', 'fathom-child-device-setup'];
const BASE45 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
const VARINT_MAX_BYTES = 8;

function base45Encode(data: Uint8Array): string {
  let out = '';
  for (let at = 0; at + 1 < data.length; at += 2) {
    const n = data[at]! * 256 + data[at + 1]!;
    out += BASE45[n % 45]! + BASE45[Math.floor(n / 45) % 45]! + BASE45[Math.floor(n / 2025)]!;
  }
  if (data.length % 2) { const n = data[data.length - 1]!; out += BASE45[n % 45]! + BASE45[Math.floor(n / 45)]!; }
  return out;
}
function base45Decode(text: string): Uint8Array {
  if (text.length % 3 === 1) fail('invalid-qr');
  const out = new Uint8Array(Math.floor(text.length / 3) * 2 + (text.length % 3 ? 1 : 0));
  let at = 0;
  const digit = (index: number): number => { const value = BASE45.indexOf(text[index]!); if (value < 0) fail('invalid-qr'); return value; };
  for (let i = 0; i + 2 < text.length; i += 3) {
    const n = digit(i) + digit(i + 1) * 45 + digit(i + 2) * 2025;
    if (n > 0xffff) fail('invalid-qr');
    out[at++] = n >> 8; out[at++] = n & 0xff;
  }
  if (text.length % 3) { const n = digit(text.length - 2) + digit(text.length - 1) * 45; if (n > 0xff) fail('invalid-qr'); out[at++] = n; }
  return out;
}
function varintBytes(value: number): number[] {
  if (!Number.isSafeInteger(value) || value < 0) fail('invalid-qr');
  const out: number[] = [];
  let rest = value;
  while (rest >= 0x80) { out.push((rest % 0x80) | 0x80); rest = Math.floor(rest / 0x80); }
  out.push(rest); return out;
}
/** The shortest form only: no trailing zero group, at most 8 bytes, and never above Number.MAX_SAFE_INTEGER. */
function readVarint(data: Uint8Array, cursor: { at: number }): number {
  let value = 0, scale = 1;
  for (let count = 1; ; count++) {
    if (cursor.at >= data.length || count > VARINT_MAX_BYTES) fail('invalid-qr');
    const byte = data[cursor.at++]!;
    value += (byte & 0x7f) * scale;
    if (!Number.isSafeInteger(value)) fail('invalid-qr');
    if (!(byte & 0x80)) { if (byte === 0 && count > 1) fail('invalid-qr'); return value; }
    scale *= 0x80;
  }
}
const take = (data: Uint8Array, cursor: { at: number }, length: number): Uint8Array => {
  if (cursor.at + length > data.length) fail('invalid-qr');
  const part = data.subarray(cursor.at, cursor.at + length); cursor.at += length; return part;
};

/** The text drawn as the code for a canonical `wire`. Refuses a wire that is not exactly what `encodeDeviceSetupQr` produces. */
export function compactDeviceSetupQr(wire: string): string {
  if (typeof wire !== 'string') fail('invalid-qr');
  if (wire.length > DEVICE_SETUP_QR_MAX_BYTES || bytes(wire) > DEVICE_SETUP_QR_MAX_BYTES) fail('scope-too-large');
  let owned: DeviceSetupQr;
  try {
    owned = capture(JSON.parse(wire), () => {}, null);
    if (JSON.stringify(owned) !== wire) fail('invalid-qr');
  } catch (error) { if (error instanceof DeviceSetupQrError) throw error; return fail('invalid-qr'); }
  const parts: number[] = [COMPACT_FORMAT, COMPACT_TYPES.indexOf(owned.type) + 1];
  const push = (data: Uint8Array): void => { for (const byte of data) parts.push(byte); };
  const hexBytes = (value: string, length: number): void => { const raw = fromHex(value, length); try { push(raw); } finally { raw.fill(0); } };
  hexBytes(owned.familyId, 16); hexBytes(owned.person, 32); hexBytes(owned.manager, 32); hexBytes(owned.device, 32); hexBytes(owned.code, 16);
  parts.push(...varintBytes(owned.issuedAt), ...varintBytes(owned.expiresAt));
  hexBytes(owned.anchor, 32); parts.push(...varintBytes(owned.floorVersion)); hexBytes(owned.head, 32); parts.push(...varintBytes(owned.headVersion));
  hexBytes(owned.chainDigest, 32);
  parts.push(...varintBytes(owned.relays.length));
  for (const relay of owned.relays) {
    const raw = utf8(relay);
    // JSON carries a lone surrogate faithfully but its UTF-8 cannot: it would come back as U+FFFD and the scanned wire would differ from the issued one. Refuse rather than draw a different relay.
    try { if (fromUtf8(raw) !== relay) fail('invalid-qr'); } catch (error) { if (error instanceof DeviceSetupQrError) throw error; fail('invalid-qr'); }
    parts.push(...varintBytes(raw.length)); push(raw);
  }
  return base45Encode(Uint8Array.from(parts));
}

/** The canonical JSON wire for scanned `text`, to be given to `parseDeviceSetupQr` as before. Accepts exactly one form: the one
 * `compactDeviceSetupQr` writes. Anything else (other text, a wrong version or type, truncation, trailing bytes, non-minimal numbers or
 * Base45 groups, relay bytes that are not UTF-8) is refused as `invalid-qr`; text over the byte bound is refused as `scope-too-large`. */
export function expandDeviceSetupQr(text: string): string {
  if (typeof text !== 'string') fail('invalid-qr');
  if (text.length > DEVICE_SETUP_QR_MAX_BYTES) fail('scope-too-large');
  const data = base45Decode(text), cursor = { at: 0 };
  if (take(data, cursor, 1)[0] !== COMPACT_FORMAT) fail('invalid-qr');
  const type = COMPACT_TYPES[take(data, cursor, 1)[0]! - 1];
  if (!type) fail('invalid-qr');
  const hexField = (length: number): string => toHex(take(data, cursor, length));
  const familyId = hexField(16), person = hexField(32), manager = hexField(32), device = hexField(32), code = hexField(16);
  const issuedAt = readVarint(data, cursor), expiresAt = readVarint(data, cursor);
  const anchor = hexField(32), floorVersion = readVarint(data, cursor), head = hexField(32), headVersion = readVarint(data, cursor);
  const chainDigest = hexField(32);
  const count = readVarint(data, cursor);
  if (count > DEVICE_SETUP_QR_MAX_RELAYS) fail('scope-too-large');
  const relays: string[] = [], decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  for (let index = 0; index < count; index++) {
    const length = readVarint(data, cursor);
    if (length > DEVICE_SETUP_QR_RELAY_MAX_BYTES) fail('scope-too-large');
    try { relays.push(decoder.decode(take(data, cursor, length))); } catch (error) { if (error instanceof DeviceSetupQrError) throw error; fail('invalid-qr'); }
  }
  if (cursor.at !== data.length) fail('invalid-qr');
  // The same checks as any code (`capture`), then the one canonical rendering; the final comparison leaves no second spelling of the same code.
  const wire = encodeDeviceSetupQr({ v: 1, type, familyId, person, manager, device, code, issuedAt, expiresAt, anchor, floorVersion, head, headVersion, chainDigest, relays }, () => {});
  if (compactDeviceSetupQr(wire) !== text) fail('invalid-qr');
  return wire;
}
