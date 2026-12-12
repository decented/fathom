import { describe, expect, it } from 'vitest';
import { captureFiniteFactOptions, captureRequestedFactIds } from './requested-fact-ids';

const id = (n: number) => n.toString(16).padStart(64, '0');
describe('bounded requested fact IDs capture', () => {
  it('preserves undefined, normalizes owned operational duplicates and accepts exactly256 occurrences', () => {
    expect(captureRequestedFactIds(undefined)).toBeUndefined();
    const source = [id(2), id(1), id(2)], result = captureRequestedFactIds(source);
    expect(result).toEqual([id(1), id(2)]); expect(Object.isFrozen(result)).toBe(true);
    source.fill(id(9)); expect(result).toEqual([id(1), id(2)]);
    expect(captureRequestedFactIds(Array(256).fill(id(1)))).toEqual([id(1)]);
    expect(captureRequestedFactIds(Array.from({ length: 256 }, (_, n) => id(n)))).toHaveLength(256);
    expect(() => captureRequestedFactIds([id(1), id(1)], true)).toThrow('invalid requested fact IDs');
  });
  it.each([null, {}, id(1), [], Array(1), Array(257).fill(id(1)), ['a'.repeat(63)], ['A'.repeat(64)], ['g'.repeat(64)], [1], [undefined]])('rejects malformed input %j', input => {
    expect(() => captureRequestedFactIds(input)).toThrow('invalid requested fact IDs');
  });
  it('reads length and each indexed value once without invoking an array iterator', () => {
    const source = [id(1), id(2)]; source[Symbol.iterator] = () => { throw Error('caller iterator'); };
    let lengths = 0, values = 0;
    const proxy = new Proxy(source, { get(target, key, receiver) { if (key === 'length') lengths++; if (key === '0' || key === '1') values++; return Reflect.get(target, key, receiver); } });
    expect(captureRequestedFactIds(proxy)).toEqual([id(1), id(2)]); expect(lengths).toBe(1); expect(values).toBe(2);
  });
  it('refuses sparse inherited indices and bounds work before touching element getters', () => {
    const sparse = Array(1); Object.setPrototypeOf(sparse, { 0: id(1) });
    expect(() => captureRequestedFactIds(sparse)).toThrow('invalid requested fact IDs');
    const oversized = Array(257); Object.defineProperty(oversized, 0, { get() { throw Error('must not be read'); } });
    expect(() => captureRequestedFactIds(oversized)).toThrow('invalid requested fact IDs');
  });
  it.each(['\n', '\r', '\u2028', '\u2029'])('requires exactly64 characters including a trailing line terminator %j', suffix => {
    for (const strict of [false, true]) expect(() => captureRequestedFactIds([id(1) + suffix], strict)).toThrow('invalid requested fact IDs');
  });
  it('owns ids as soon as that option is read, before later option getters mutate it', () => {
    const source = [id(1)]; let reads = 0;
    const result = captureFiniteFactOptions({ get ids() { reads++; return source; }, get limit() { source[0] = id(2); return 3; } });
    expect(result).toEqual({ ids: [id(1)], limit: 3 }); expect(reads).toBe(1); expect(Object.isFrozen(result.ids)).toBe(true);
    expect(captureFiniteFactOptions({ ids: undefined })).toEqual({});
  });
  it.each([null, [], { filter: {} }, { authors: [] }, { endpoint: 'wss://elsewhere' }, { ids: [] }])('refuses closed option input %j', input => {
    expect(() => captureFiniteFactOptions(input)).toThrow();
  });
});
