import { describe, expect, it } from 'vitest';
import { concat, toHex, utf8 } from '../bytes';
import { readPack, writePack } from './pack';

// spec 05 §9 Container: the pack inside the encryption, read strictly.
const H = (c: string) => c.repeat(64);
const blob = (c: string, data: string | Uint8Array) => ({ sha256: H(c), bytes: typeof data === 'string' ? utf8(data) : data });
const u64 = (hi: number, lo: number) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setUint32(0, hi);
  new DataView(b.buffer).setUint32(4, lo);
  return b;
};
const rec = (type: number, payload: Uint8Array, hash?: string) => concat(Uint8Array.of(type), hash ? Uint8Array.from(hash.match(/../g)!.map((x) => parseInt(x, 16))) : new Uint8Array(0), u64(0, payload.length), payload);
const M = rec(1, utf8('{"m":1}'));
const E = rec(2, utf8('a\nb\n'));
const B = (c: string, d = 'x') => rec(3, utf8(d), H(c));

describe('pack writer and reader (spec 05 §9)', () => {
  it('round-trips the manifest, events and blobs in ascending hash order', () => {
    const p = writePack(utf8('{"m":1}'), utf8('a\nb\n'), [blob('1', 'one'), blob('a', ''), blob('f', new Uint8Array(70_000).fill(7))]);
    const out = readPack(p)!;
    expect(out.manifest).toEqual(utf8('{"m":1}'));
    expect(out.events).toEqual(utf8('a\nb\n'));
    expect([...out.blobs.keys()]).toEqual([H('1'), H('a'), H('f')]);
    expect(out.blobs.get(H('1'))).toEqual(utf8('one'));
    expect(out.blobs.get(H('a'))!.length).toBe(0);
    expect(out.blobs.get(H('f'))!.length).toBe(70_000);
  });

  it('lays out type byte, hash, big-endian uint64 length, payload', () => {
    expect(writePack(utf8('{"m":1}'), utf8('a\nb\n'), [blob('a', 'x')])).toEqual(concat(M, E, B('a')));
    const empty = writePack(new Uint8Array(0), new Uint8Array(0), []);
    expect(empty).toEqual(Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0));
    expect(readPack(empty)).not.toBeNull();
  });

  it('is deterministic', () => {
    expect(writePack(utf8('m'), utf8('e'), [blob('3', 'q')])).toEqual(writePack(utf8('m'), utf8('e'), [blob('3', 'q')]));
  });

  it('the writer refuses blobs out of order or repeated', () => {
    expect(() => writePack(utf8('m'), utf8('e'), [blob('b', 'x'), blob('a', 'y')])).toThrow();
    expect(() => writePack(utf8('m'), utf8('e'), [blob('a', 'x'), blob('a', 'y')])).toThrow();
    expect(() => writePack(utf8('m'), utf8('e'), [{ sha256: 'xy', bytes: new Uint8Array(0) }])).toThrow();
  });

  it('has no entry limit: 70,000 tiny blobs round-trip', () => {
    const blobs = Array.from({ length: 70_000 }, (_, i) => ({ sha256: toHex(Uint8Array.of(i >> 24, (i >> 16) & 0xff, (i >> 8) & 0xff, i & 0xff)).padEnd(64, '0'), bytes: Uint8Array.of(i & 0xff) }));
    const out = readPack(writePack(utf8('m'), utf8('e'), blobs))!;
    expect(out.blobs.size).toBe(70_000);
    expect(out.blobs.get(blobs[69_999]!.sha256)).toEqual(Uint8Array.of(69_999 & 0xff));
  }, 30_000);

  it('refuses an unknown type, in any position', () => {
    for (const type of [0, 4, 255]) {
      expect(readPack(concat(rec(type, utf8('{}')), E)), `first ${type}`).toBeNull();
      expect(readPack(concat(M, rec(type, utf8('x')))), `second ${type}`).toBeNull();
      expect(readPack(concat(M, E, rec(type, utf8('x'), H('a')))), `blob slot ${type}`).toBeNull();
    }
  });

  it('refuses the wrong order, a repeat and a missing record', () => {
    expect(readPack(concat(E, M))).toBeNull();
    expect(readPack(concat(M, M, E))).toBeNull();
    expect(readPack(concat(M, E, E))).toBeNull();
    expect(readPack(concat(M, B('a'), E))).toBeNull();
    expect(readPack(concat(B('a'), M, E))).toBeNull();
    expect(readPack(M)).toBeNull();
    expect(readPack(E)).toBeNull();
    expect(readPack(new Uint8Array(0))).toBeNull();
    expect(readPack(concat(M, E, rec(1, utf8('{}'))))).toBeNull();
  });

  it('refuses blobs out of hash order or with a repeated hash', () => {
    expect(readPack(concat(M, E, B('a'), B('b')))).not.toBeNull();
    expect(readPack(concat(M, E, B('b'), B('a')))).toBeNull();
    expect(readPack(concat(M, E, B('a'), B('a', 'y')))).toBeNull();
    expect(readPack(concat(M, E, B('a'), B('c'), B('b')))).toBeNull();
  });

  it('refuses a length past the end, at every record', () => {
    const p = concat(M, E, B('a'));
    const blobAt = M.length + E.length;
    for (const at of [1, M.length + 1, blobAt + 33]) {
      const bad = p.slice();
      new DataView(bad.buffer).setUint32(at + 4, new DataView(bad.buffer).getUint32(at + 4) + 100);
      expect(readPack(bad), `length at ${at}`).toBeNull();
    }
    const last = p.slice();
    new DataView(last.buffer).setUint32(blobAt + 33 + 4, 2); // one byte more than remains
    expect(readPack(last)).toBeNull();
  });

  it('refuses a length above Number.MAX_SAFE_INTEGER, quickly', () => {
    const t0 = performance.now();
    for (const [hi, lo] of [[0x200000, 0], [0x200000, 5], [0xffffffff, 0xffffffff], [0x80000000, 0]] as const) {
      expect(readPack(concat(Uint8Array.of(1), u64(hi, lo), utf8('x'))), `${hi} ${lo}`).toBeNull();
    }
    // The largest safe length is still just a length past the end.
    expect(readPack(concat(Uint8Array.of(1), u64(0x1fffff, 0xffffffff), utf8('x')))).toBeNull();
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it('refuses trailing bytes, partial records and every truncation', () => {
    const p = concat(M, E, B('a'), B('b'));
    expect(readPack(p)).not.toBeNull();
    expect(readPack(concat(p, Uint8Array.of(0)))).toBeNull();
    expect(readPack(concat(p, Uint8Array.of(3)))).toBeNull();
    expect(readPack(concat(p, B('c').subarray(0, 20)))).toBeNull();
    const complete = new Set([M.length + E.length, M.length + E.length + B('a').length]); // shorter but whole packs
    for (let n = 0; n < p.length; n++) {
      if (complete.has(n)) continue;
      expect(readPack(p.subarray(0, n)), `prefix ${n}`).toBeNull();
    }
  });

  it('never throws or hangs on any flipped byte', () => {
    const p = concat(M, E, B('a'), B('b'));
    const t0 = performance.now();
    for (let i = 0; i < p.length; i++) {
      for (const v of [0, 0xff, p[i]! ^ 1]) {
        const b = p.slice();
        b[i] = v;
        const out = readPack(b);
        if (out) for (const k of out.blobs.keys()) expect(k).toMatch(/^[0-9a-f]{64}$/);
      }
    }
    expect(performance.now() - t0).toBeLessThan(5000);
  });
});
