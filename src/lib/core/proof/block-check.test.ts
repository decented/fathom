import { describe, expect, it } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { fromBase64, fromHex, toHex } from '../bytes';
import { BLOCK_358391 as B } from '../../../../test/fixtures/bitcoin-blocks';
import * as fx from '../../../../test/fixtures/ots-vectors';
import { claimsOf, HEADER_BYTES, heightsToCheck, isHeight, MAX_CHECK_HEIGHTS, MAX_HEIGHT, readBlock, readHash, rootsMatch } from './block-check';
import { explorerOrderHex, parseOts } from './ots';

// The pure online-check core against a real block header (test/fixtures/bitcoin-blocks.ts: block 358391, fetched once from two explorers and worked out again with hashlib), and
// hostile answers. The real OpenTimestamps `hello-world` proof attests this block, so its message is paired with this header's root.

const flip = (hex: string, at: number): string => hex.slice(0, at) + (hex[at] === '0' ? '1' : '0') + hex.slice(at + 1);

describe('block 358391, a real header', () => {
  it('hashes to the block hash, reads the merkle root in header order and the time', () => {
    const r = readBlock(B.hash, B.header);
    expect(r).toEqual({ ok: true, block: { root: B.root, time: B.time } });
  });

  it('the fixture agrees with an independent double SHA-256 and the explorers\' reversed root', () => {
    const header = fromHex(B.header, HEADER_BYTES);
    expect(toHex(sha256(sha256(header)).reverse())).toBe(B.hash);
    expect(toHex(header.slice(36, 68).reverse())).toBe(B.rootExplorerOrder);
  });

  it('the real hello-world proof\'s Bitcoin attestation commits to this header\'s merkle root', () => {
    const parsed = parseOts(fromBase64(fx.helloWorld));
    if (!parsed.ok) throw new Error('fixture did not parse');
    const a = parsed.proof.attestations[0]!;
    expect(a).toMatchObject({ kind: 'bitcoin', height: B.height });
    if (a.kind !== 'bitcoin') return;
    const r = readBlock(B.hash, B.header);
    if (!r.ok) throw new Error('header refused');
    expect(rootsMatch(r.block, [toHex(a.message)])).toBe(true);
    expect(explorerOrderHex(a.message)).toBe(B.rootExplorerOrder);
  });

  it('takes the line ending a text answer may carry, and nothing else', () => {
    expect(readBlock(`${B.hash}\n`, `${B.header}\n`).ok).toBe(true);
    expect(readBlock(` ${B.hash}`, B.header).ok).toBe(true);
    expect(readHash(`${B.hash}\n`)).toBe(B.hash);
    expect(readHash(`${B.hash}\n${B.hash}`)).toBeNull();
  });
});

describe('hostile answers', () => {
  it('refuses a block hash that is not 64 lowercase hex', () => {
    for (const bad of ['', 'zz', B.hash.slice(1), `${B.hash}0`, B.hash.toUpperCase(), `0x${B.hash.slice(2)}`, `${B.hash}\u0000`, '<html>', null, undefined, 5, {}, [B.hash]]) {
      expect(readBlock(bad, B.header), String(bad)).toEqual({ ok: false, error: 'bad-hash' });
    }
  });

  it('refuses a header that is not 160 lowercase hex: bad characters, wrong length, upper case, or not text', () => {
    for (const bad of ['', 'xyz', B.header.slice(2), `${B.header}00`, B.header.slice(0, 158), B.header.toUpperCase(), `${B.header.slice(0, 10)}g${B.header.slice(11)}`, `${B.header}\n${B.header}`, null, undefined, 80, {}]) {
      expect(readBlock(B.hash, bad), String(bad)).toEqual({ ok: false, error: 'bad-header' });
    }
  });

  it('refuses a header that does not hash to the hash given, wherever one bit of it differs', () => {
    expect(readBlock(B.hash, flip(B.header, 80))).toEqual({ ok: false, error: 'hash-mismatch' }); // a merkle root bit
    expect(readBlock(B.hash, flip(B.header, 150))).toEqual({ ok: false, error: 'hash-mismatch' }); // a nonce bit
    expect(readBlock(flip(B.hash, 10), B.header)).toEqual({ ok: false, error: 'hash-mismatch' });
    expect(readBlock(B.hash.split('').reverse().join(''), B.header)).toEqual({ ok: false, error: 'hash-mismatch' }); // the hash printed in the wrong byte order
  });

  it('a header with a different merkle root that hashes to its own hash reads fine and then does not match the proof', () => {
    // An explorer (or an attacker in front of one) can serve a self-consistent header for another block: it hashes to its own hash, so only the root comparison catches it.
    const header = fromHex(B.header, HEADER_BYTES);
    header[40] = header[40]! ^ 0xff;
    const other = toHex(header);
    const hash = toHex(sha256(sha256(header)).reverse());
    const r = readBlock(hash, other);
    if (!r.ok) throw new Error('self-consistent header refused');
    expect(r.block.root).not.toBe(B.root);
    expect(rootsMatch(r.block, [B.root])).toBe(false);
  });

  it('reads the time as an unsigned little-endian 32-bit number, so a high bit is not a negative date', () => {
    const header = fromHex(B.header, HEADER_BYTES);
    header.set([0xff, 0xff, 0xff, 0xff], 68);
    const r = readBlock(toHex(sha256(sha256(header)).reverse()), toHex(header));
    expect(r).toMatchObject({ ok: true, block: { time: 0xffffffff } });
  });
});

describe('rootsMatch', () => {
  const block = { root: B.root, time: B.time };
  it('needs every claim at a height to be the block\'s root, and at least one claim', () => {
    expect(rootsMatch(block, [B.root])).toBe(true);
    expect(rootsMatch(block, [B.root, B.root])).toBe(true);
    expect(rootsMatch(block, [B.root, flip(B.root, 3)])).toBe(false);
    expect(rootsMatch(block, [])).toBe(false);
  });
  it('compares in header order: the explorers\' order does not match', () => {
    expect(rootsMatch(block, [B.rootExplorerOrder])).toBe(false);
  });
  it('refuses claims that are not 64 lowercase hex', () => {
    expect(rootsMatch({ root: 'AB', time: 0 }, ['AB'])).toBe(false);
    expect(rootsMatch(block, [B.root.toUpperCase()])).toBe(false);
  });
});

describe('heights', () => {
  it('only a non-negative integer up to 2^32 - 1 is a height', () => {
    for (const ok of [0, 1, 358391, MAX_HEIGHT]) expect(isHeight(ok), String(ok)).toBe(true);
    for (const bad of [-1, 1.5, NaN, Infinity, -Infinity, MAX_HEIGHT + 1, Number.MAX_SAFE_INTEGER + 2, '5', null, undefined, {}, [5], 1e21, -0.0000001]) expect(isHeight(bad), String(bad)).toBe(false);
  });

  it('asks for each distinct valid height once, lowest first, and drops what is not a height', () => {
    expect(heightsToCheck([358391, 100, 358391, 100, 7])).toEqual({ check: [7, 100, 358391], rest: [] });
    expect(heightsToCheck([1.5, -3, NaN, '9', null, 12, '12', 12]).check).toEqual([12]);
    expect(heightsToCheck([])).toEqual({ check: [], rest: [] });
  });

  it('asks about at most 64 in one press and reports the rest', () => {
    const many = Array.from({ length: 70 }, (_, i) => 1000 + i);
    const r = heightsToCheck(many.reverse());
    expect(r.check).toHaveLength(MAX_CHECK_HEIGHTS);
    expect(r.check[0]).toBe(1000);
    expect(r.rest).toEqual([1064, 1065, 1066, 1067, 1068, 1069]);
    expect(heightsToCheck(Array.from({ length: 64 }, (_, i) => i)).rest).toEqual([]);
  });
});

describe('claimsOf', () => {
  it('is the shown claim, then the higher ones, lowest first, and nothing else', () => {
    expect(claimsOf({ height: 5, roots: ['a'] })).toEqual([{ height: 5, roots: ['a'] }]);
    expect(claimsOf({ height: 5, roots: ['a'], higher: [{ height: 9, roots: ['b'] }] })).toEqual([{ height: 5, roots: ['a'] }, { height: 9, roots: ['b'] }]);
  });
});
