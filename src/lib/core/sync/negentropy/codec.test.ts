import { describe, expect, it } from 'vitest';
import { fromHex, toHex } from '../../bytes';
import { compareBound, decodeFrame, encodeFrame, encodeInteger, fingerprint, InvalidFrame, Reader, U64_MAX } from './codec';
import vectors from './fixtures/primitives.json';

describe('independent integer/fingerprint vectors', () => {
  it('does not mistake additive fingerprints for proof of identical adversarial inventories', () => {
    const points=(offset:number)=>Array.from({length:1024},(_,i)=>fromHex((i*2+offset).toString(16).padStart(64,'0')));
    expect(toHex(fingerprint(points(0),1024,()=>{}))).toBe(toHex(fingerprint(points(1),1024,()=>{})));
  });
  for (const vector of vectors.integers) it(`encodes full-width ${vector.value}`, () => {
    expect(toHex(encodeInteger(BigInt(vector.value)))).toBe(vector.hex);
    const reader = new Reader(fromHex(vector.hex));
    expect(reader.integer()).toBe(BigInt(vector.value));
    expect(reader.offset).toBe(vector.hex.length / 2);
  });
  for (const [index, vector] of vectors.fingerprints.entries()) it(`matches Python modulo/SHA256 vector ${index}`, () => {
    const ids = vector.ids.map(id => fromHex(id));
    expect(toHex(fingerprint(ids, ids.length, () => {}))).toBe(vector.fingerprint);
    expect(toHex(fingerprint(ids.reverse(), ids.length, () => {}))).toBe(vector.fingerprint);
    const backing = ids.map(id => { const b = new Uint8Array(40); b.set(id, 5); return b.subarray(5, 37); });
    expect(toHex(fingerprint(backing, backing.length, () => {}))).toBe(vector.fingerprint);
  });
});

describe('strict bounded V1 frames', () => {
  for (const hex of ['80', '8000', '8001', '808100', '82808080808080808000', '8180808080808080808000']) it(`refuses integer ${hex}`, () => {
    expect(() => new Reader(fromHex(hex)).integer()).toThrow(InvalidFrame);
  });
  it('refuses encoder overflow and negative input', () => {
    expect(() => encodeInteger(-1n)).toThrow(); expect(() => encodeInteger(U64_MAX + 1n)).toThrow();
  });
  for (const hex of ['', '60', '62', '6100', '61000003', '610021', '61000001', '6100000201', '6180000000', '61000000010000', '6102200000000000000000000000000000000000000000000000000000000000000000010000']) it(`refuses malformed frame ${hex.slice(0, 24)}`, () => {
    expect(() => decodeFrame(fromHex(hex), () => {})).toThrow(InvalidFrame);
  });
  it('accepts implicit skips, zero-width ranges and bounded nonempty infinity prefix', () => {
    expect(decodeFrame(fromHex('61'), () => {})).toEqual([]);
    expect(decodeFrame(fromHex('610100000100000001ff00'), () => {})).toHaveLength(3);
  });
  it('supports the largest finite peer timestamp and infinity without Number coercion', () => {
    const frame = encodeFrame([{bound:{time:U64_MAX - 1n,prefix:new Uint8Array()},mode:0},{bound:{time:U64_MAX,prefix:new Uint8Array()},mode:0}], 4096);
    const ranges = decodeFrame(frame, () => {});
    expect(ranges.map(r => r.bound.time)).toEqual([U64_MAX - 1n, U64_MAX]);
  });
  it('rejects delta overflow after a finite uint64 boundary', () => {
    const prefix = `61${toHex(encodeInteger(U64_MAX))}0000`;
    expect(() => decodeFrame(fromHex(`${prefix}030000`), () => {})).toThrow();
  });
  it('pads prefix bounds and ignores infinity ID semantics', () => {
    expect(compareBound({time:1n,prefix:Uint8Array.of(5)}, {time:1n,prefix:Uint8Array.of(5,0,0)})).toBe(0);
    expect(compareBound({time:U64_MAX,prefix:Uint8Array.of(255)}, {time:U64_MAX,prefix:new Uint8Array()})).toBe(0);
  });
  it('charges duplicate ID occurrences before copying and refuses huge declared counts', () => {
    const counts: number[] = [];
    decodeFrame(fromHex(`6100000202${'aa'.repeat(64)}`), n => counts.push(n));
    expect(counts).toEqual([2]);
    expect(() => decodeFrame(fromHex('61000002ffffffff7f'), () => {})).toThrow();
  });
  it('caps ranges even when they are empty', () => {
    expect(() => decodeFrame(fromHex(`61${'010000'.repeat(1025)}`), () => {})).toThrow();
  });
});
