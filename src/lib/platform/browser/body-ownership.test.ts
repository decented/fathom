import { describe, expect, it } from 'vitest';
import { takeUploadBody, validUploadBuffer } from './body-ownership';

describe('exclusive upload body ownership', () => {
  it('detaches a whole caller buffer and preserves exact bytes without an IPC clone', () => {
    const bytes = new Uint8Array([1, 2, 3]), alias = new Uint8Array(bytes.buffer);
    const owned = takeUploadBody(bytes);
    expect(bytes.byteLength).toBe(0); expect(alias.byteLength).toBe(0);
    expect([...new Uint8Array(owned)]).toEqual([1, 2, 3]);
    const received = structuredClone({ body: owned }, { transfer: [owned] });
    expect(owned.byteLength).toBe(0); expect([...new Uint8Array(received.body)]).toEqual([1, 2, 3]);
  });
  it('copies only a subrange and preserves unrelated backing sentinels', () => {
    const backing = new Uint8Array([99, 1, 2, 3, 88]), selected = backing.subarray(1, 4);
    const owned = takeUploadBody(selected);
    expect([...backing]).toEqual([99, 1, 2, 3, 88]);
    backing.fill(0); expect([...new Uint8Array(owned)]).toEqual([1, 2, 3]); expect(owned.byteLength).toBe(3);
  });
  it('rejects empty, detached, shared and resizable bodies without claiming ciphertext format validity', () => {
    expect(() => takeUploadBody(new Uint8Array())).toThrow();
    const bytes = new Uint8Array([1]); structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
    expect(() => takeUploadBody(bytes)).toThrow();
    expect(() => takeUploadBody(new Uint8Array(new SharedArrayBuffer(1)))).toThrow();
    const resizable = Reflect.construct(ArrayBuffer, [1, { maxByteLength: 2 }]) as ArrayBuffer;
    expect(() => takeUploadBody(new Uint8Array(resizable))).toThrow(); expect(validUploadBuffer(resizable)).toBe(false);
    expect([...new Uint8Array(takeUploadBody(new Uint8Array([7])))]).toEqual([7]);
  });
});
