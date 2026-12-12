import { sha256 } from '@noble/hashes/sha2.js';

/** Wire-only helpers; not an inventory authority or network interface. */
export const U64_MAX = (1n << 64n) - 1n;
export type Bound = { time: bigint; prefix: Uint8Array };
export type Range = { bound: Bound } & (
  | { mode: 0 }
  | { mode: 1; fingerprint: Uint8Array }
  | { mode: 2; ids: Uint8Array[] }
);
export class InvalidFrame extends Error {}
export class TooManyRanges extends InvalidFrame {}

export function encodeInteger(value: bigint): Uint8Array {
  if (value < 0n || value > U64_MAX) throw new InvalidFrame();
  const digits: number[] = [Number(value % 128n)];
  for (value /= 128n; value !== 0n; value /= 128n) digits.push(Number(value % 128n) + 128);
  digits.reverse();
  return Uint8Array.from(digits);
}

export class Reader {
  offset = 0;
  constructor(readonly bytes: Uint8Array) {}
  take(count: number): Uint8Array {
    if (!Number.isSafeInteger(count) || count < 0 || count > this.bytes.length - this.offset) throw new InvalidFrame();
    const out = this.bytes.slice(this.offset, this.offset + count);
    this.offset += count;
    return out;
  }
  integer(): bigint {
    let value = 0n;
    for (let i = 0; i < 10; i++) {
      const byte = this.bytes[this.offset++];
      if (byte === undefined || (i === 0 && byte === 128)) throw new InvalidFrame();
      value = value * 128n + BigInt(byte % 128);
      if (value > U64_MAX) throw new InvalidFrame();
      if (byte < 128) return value;
    }
    throw new InvalidFrame();
  }
}

export function compareBound(a: Bound, b: Bound): number {
  if (a.time !== b.time) return a.time < b.time ? -1 : 1;
  // ID bytes have no meaning at infinity.
  if (a.time === U64_MAX) return 0;
  for (let i = 0; i < 32; i++) {
    const delta = (a.prefix[i] ?? 0) - (b.prefix[i] ?? 0);
    if (delta) return delta;
  }
  return 0;
}

/** Entire framing is validated before any reconciliation effects. */
export function decodeFrame(bytes: Uint8Array, chargeIds: (count: number) => void): Range[] {
  const reader = new Reader(bytes);
  if (reader.take(1)[0] !== 0x61) throw new InvalidFrame();
  const ranges: Range[] = [];
  let previous: Bound = { time: 0n, prefix: new Uint8Array() };
  while (reader.offset < bytes.length) {
    if (ranges.length === 1024) throw new TooManyRanges();
    const delta = reader.integer();
    const time = delta === 0n ? U64_MAX : previous.time + delta - 1n;
    if (time > U64_MAX || (delta !== 0n && time === U64_MAX)) throw new InvalidFrame();
    const length = reader.integer();
    if (length > 32n) throw new InvalidFrame();
    const bound = { time, prefix: reader.take(Number(length)) };
    if (compareBound(bound, previous) < 0) throw new InvalidFrame();
    const mode = reader.integer();
    if (mode === 0n) ranges.push({ bound, mode: 0 });
    else if (mode === 1n) ranges.push({ bound, mode: 1, fingerprint: reader.take(16) });
    else if (mode === 2n) {
      const count = reader.integer();
      if (count > BigInt(Math.floor((bytes.length - reader.offset) / 32))) throw new InvalidFrame();
      chargeIds(Number(count));
      const ids: Uint8Array[] = [];
      for (let i = 0; i < Number(count); i++) ids.push(reader.take(32));
      ranges.push({ bound, mode: 2, ids });
    } else throw new InvalidFrame();
    previous = bound;
  }
  return ranges;
}

export function encodeFrame(ranges: readonly Range[], maximum: number): Uint8Array {
  const parts: Uint8Array[] = [Uint8Array.of(0x61)];
  let size = 1;
  let previous: Bound = { time: 0n, prefix: new Uint8Array() };
  const append = (part: Uint8Array) => {
    size += part.length;
    if (size > maximum) throw new InvalidFrame();
    parts.push(part);
  };
  for (const range of ranges) {
    if (range.bound.prefix.length > 32 || compareBound(range.bound, previous) < 0) throw new InvalidFrame();
    append(encodeInteger(range.bound.time === U64_MAX ? 0n : range.bound.time - previous.time + 1n));
    append(encodeInteger(BigInt(range.bound.prefix.length)));
    append(range.bound.prefix);
    append(encodeInteger(BigInt(range.mode)));
    if (range.mode === 1) {
      if (range.fingerprint.length !== 16) throw new InvalidFrame();
      append(range.fingerprint);
    } else if (range.mode === 2) {
      append(encodeInteger(BigInt(range.ids.length)));
      for (const id of range.ids) {
        if (id.length !== 32) throw new InvalidFrame();
        append(id);
      }
    }
    previous = range.bound;
  }
  const frame = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { frame.set(part, offset); offset += part.length; }
  return frame;
}

/** IDs are little-endian integers; carry runs toward the last byte. */
export function fingerprint(ids: Iterable<Uint8Array>, count: number, visit: () => void): Uint8Array {
  const sum = new Uint8Array(32);
  let seen = 0;
  for (const id of ids) {
    visit();
    if (id.length !== 32) throw new InvalidFrame();
    seen++;
    let carry = 0;
    for (let i = 0; i < 32; i++) {
      const total = sum[i]! + id[i]! + carry;
      sum[i] = total % 256;
      carry = Math.floor(total / 256);
    }
  }
  if (seen !== count) throw new InvalidFrame();
  const encodedCount = encodeInteger(BigInt(count));
  const input = new Uint8Array(32 + encodedCount.length);
  input.set(sum); input.set(encodedCount, 32);
  return sha256(input).slice(0, 16);
}
