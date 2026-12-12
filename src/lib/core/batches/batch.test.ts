import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { concat, fromHex, toHex } from '../bytes';
import { KIND_BATCH, batchCovers, batchHash, buildBatchTemplate, cutAncestry, parseBatch, positionOf, verifyBatch, verifyChain } from './batch';

const fx = makeFixtureFamily();
const DEV = fx.devices.samPhone.pubkey;
const SAM = new Set([fx.people.sam.pubkey]);
const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => (from + i).toString(16).padStart(64, '0'));

const fact = (c: number, author = DEV) => ({ id: ids(c, c)[0]!, author, counter: c });

function batch(n: number, prev: string | null, range: [number, number], signer: 'sam' | 'mum' = 'sam', salt = '11'.repeat(16), device = DEV) {
  const t = buildBatchTemplate({ device, n, prev, range, factIds: ids(range[0], range[1]), saltHex: salt, createdAt: 1_700_000_000 + n });
  return parseBatch(fx.signAs(signer, t))!;
}

describe('batch format', () => {
  it('hashes salt ‖ id as raw bytes', () => {
    const salt = '22'.repeat(16);
    const id = 'ab'.repeat(32);
    expect(batchHash(salt, id)).toBe(toHex(sha256(concat(fromHex(salt), fromHex(id)))));
  });
  it('builds and parses a first batch without prev', () => {
    const b = batch(1, null, [1, 3]);
    expect(b).toMatchObject({ device: DEV, n: 1, prev: null, range: [1, 3], signer: fx.people.sam.pubkey });
    expect(b.event.tags.map((t) => t[0])).toEqual(['device', 'n', 'range']);
    expect(batchCovers(b, fact(2))).toBe(true);
    expect(batchCovers(b, fact(4))).toBe(false);
  });
  it('covers only the right device, counter range and index', () => {
    const b = batch(1, null, [1, 3]);
    expect(batchCovers(b, fact(2, fx.devices.tabletSam.pubkey))).toBe(false); // foreign device, matching hash
    expect(batchCovers(b, { ...fact(2), counter: 4 })).toBe(false); // outside the range
    expect(batchCovers(b, { ...fact(2), counter: 0 })).toBe(false);
    expect(batchCovers(b, { ...fact(2), counter: 3 })).toBe(false); // right hash, wrong index
    expect(batchCovers(b, { ...fact(2), id: 'zz' })).toBe(false); // non-hex id never throws
    const late = batch(2, b.eventId, [4, 5]);
    expect(batchCovers(late, fact(5))).toBe(true);
    expect(batchCovers(late, fact(3))).toBe(false);
  });
  it('builder validates like the parser', () => {
    const base = { device: DEV, n: 1, prev: null, range: [1, 1] as [number, number], factIds: ids(1, 1), saltHex: '11'.repeat(16), createdAt: 1 };
    expect(() => buildBatchTemplate({ ...base, device: 'ab' })).toThrow();
    expect(() => buildBatchTemplate({ ...base, saltHex: '11' })).toThrow();
    expect(() => buildBatchTemplate({ ...base, n: 0 })).toThrow();
    expect(() => buildBatchTemplate({ ...base, n: 1_000_000_000, prev: 'ab'.repeat(32) })).toThrow();
    expect(() => buildBatchTemplate({ ...base, n: 2, prev: 'xy' })).toThrow();
    expect(() => buildBatchTemplate({ ...base, range: [0, 0] })).toThrow();
    expect(() => buildBatchTemplate({ ...base, n: 2 })).toThrow(/prev/);
  });
  it('refuses malformed batches', () => {
    const good = buildBatchTemplate({ device: DEV, n: 1, prev: null, range: [1, 2], factIds: ids(1, 2), saltHex: '11'.repeat(16), createdAt: 1 });
    expect(parseBatch(fx.signAs('sam', { ...good, tags: [...good.tags, ['x', '1']] }))).toBeNull();
    expect(parseBatch(fx.signAs('sam', { ...good, content: JSON.stringify({ v: 1, salt: '11'.repeat(16), h: [] }) }))).toBeNull();
    expect(parseBatch(fx.signAs('sam', { ...good, kind: 1 }))).toBeNull();
    const sign = (t: { kind: number; created_at: number; tags: string[][]; content: string }) => parseBatch(fx.signAs('sam', t));
    const second = buildBatchTemplate({ device: DEV, n: 2, prev: 'cd'.repeat(32), range: [3, 4], factIds: ids(3, 4), saltHex: '11'.repeat(16), createdAt: 1 });
    expect(sign(second)).not.toBeNull();
    expect(sign({ ...good, tags: [good.tags[1]!, good.tags[0]!, good.tags[2]!] })).toBeNull(); // wrong tag order
    expect(sign({ ...second, tags: second.tags.filter((t) => t[0] !== 'prev') })).toBeNull(); // missing prev for n > 1
    expect(sign({ ...good, content: JSON.stringify({ v: 1, salt: '11'.repeat(16), h: ['zz'.repeat(32), 'ab'.repeat(32)] }) })).toBeNull(); // non-hex hash
    expect(sign({ ...good, content: JSON.stringify({ v: 1, salt: '11'.repeat(16), h: ['ab'.repeat(32), 'ab'.repeat(32)] }) })).toBeNull(); // duplicate hashes
    expect(sign({ ...good, content: 'not json' })).toBeNull();
    expect(sign({ ...good, content: JSON.stringify({ ...JSON.parse(good.content), extra: 1 }) })).toBeNull(); // extra key
    expect(sign({ ...good, kind: KIND_BATCH })).not.toBeNull();
    expect(() => buildBatchTemplate({ device: DEV, n: 1, prev: null, range: [1, 301], factIds: ids(1, 301), saltHex: '11'.repeat(16), createdAt: 1 })).toThrow(/300/);
  });
});

describe('verifyBatch and verifyChain', () => {
  const b1 = batch(1, null, [1, 3]);
  const b2 = batch(2, b1.eventId, [4, 5]);
  const b3 = batch(3, b2.eventId, [6, 6]);

  it('checks signer, prev and range', () => {
    expect(verifyBatch(b1, SAM, null)).toBe('ok');
    expect(verifyBatch(b2, SAM, b1)).toBe('ok');
    expect(verifyBatch(batch(1, null, [1, 1], 'mum'), SAM, null)).toBe('bad-signer');
    expect(verifyBatch(b2, SAM, null)).toBe('bad-prev');
    expect(verifyBatch(batch(2, b1.eventId, [5, 6]), SAM, b1)).toBe('bad-range');
  });

  it('builds the chain in n order, whatever the input order', () => {
    const r = verifyChain(DEV, [b3, b1, b2], SAM);
    expect(r.valid.map((b) => b.n)).toEqual([1, 2, 3]);
    expect(r).toMatchObject({ gapAt: null, forks: [] });
    expect(positionOf(r.valid, fact(5))).toBe(2);
    expect(positionOf(r.valid, fact(9))).toBeNull();
    expect(positionOf(r.valid, fact(5, fx.devices.tabletSam.pubkey))).toBeNull();
  });

  it('a missing n is a gap', () => {
    expect(verifyChain(DEV, [b1, b3], SAM)).toMatchObject({ gapAt: 2, forks: [] });
    expect(verifyChain(DEV, [b1, b3], SAM).valid).toEqual([b1]);
  });

  it('a lone batch at a huge n costs nothing and does not extend the chain', () => {
    const far = batch(999_999_999, 'ee'.repeat(32), [6, 6]);
    const r = verifyChain(DEV, [b1, b2, b3, far], SAM);
    expect(r.valid.map((b) => b.n)).toEqual([1, 2, 3]);
    expect(r.forks).toEqual([]);
    expect(r.gapAt).toBe(4); // the chain is complete up to 3; the stray batch past the gap is reported as one
    expect(verifyChain(DEV, [b1, b2, b3], SAM)).toMatchObject({ gapAt: null });
  });

  it('a bad-signer batch in a chain is not valid there', () => {
    const m2 = batch(2, b1.eventId, [4, 5], 'mum');
    const r = verifyChain(DEV, [b1, m2], SAM);
    expect(r).toMatchObject({ gapAt: 2, forks: [] });
    expect(r.valid.map((b) => b.n)).toEqual([1]);
  });

  it('ignores other devices batches', () => {
    const other = fx.devices.tabletSam.pubkey;
    const o1 = batch(1, null, [1, 3], 'sam', '11'.repeat(16), other);
    const o2 = batch(2, o1.eventId, [4, 5], 'sam', '11'.repeat(16), other);
    const r = verifyChain(DEV, [b1, o1, b2, o2, b3], SAM);
    expect(r.valid.map((b) => b.eventId)).toEqual([b1.eventId, b2.eventId, b3.eventId]);
    expect(r).toMatchObject({ gapAt: null, forks: [] });
    expect(verifyChain(other, [b1, o1, b2, o2, b3], SAM).valid.map((b) => b.eventId)).toEqual([o1.eventId, o2.eventId]);
  });

  it('at a fork the branch that continues wins, even with the higher id; the chain is not truncated', () => {
    const b2b = batch(2, b1.eventId, [4, 5], 'sam', '33'.repeat(16));
    const [lo, hi] = [b2, b2b].sort((x, y) => (x.eventId < y.eventId ? -1 : 1)) as [typeof b2, typeof b2];
    const cont = batch(3, hi.eventId, [6, 6]);
    const r = verifyChain(DEV, [b1, lo, hi, cont], SAM);
    expect(r.forks).toEqual([2]);
    expect(r.valid.map((b) => b.eventId)).toEqual([b1.eventId, hi.eventId, cont.eventId]);
    expect(r.gapAt).toBeNull();
  });

  it('with no continuation on either branch the lower id wins and the fork is reported', () => {
    const b2b = batch(2, b1.eventId, [4, 5], 'sam', '33'.repeat(16));
    const r = verifyChain(DEV, [b1, b2, b2b], SAM);
    expect(r.forks).toEqual([2]);
    expect(r.valid[1]!.eventId).toBe([b2.eventId, b2b.eventId].sort()[0]);
  });

  it('reports forks further along the chosen branch', () => {
    const b3b = batch(3, b2.eventId, [6, 6], 'sam', '44'.repeat(16));
    const r = verifyChain(DEV, [b1, b2, b3, b3b], SAM);
    expect(r.forks).toEqual([3]);
    expect(r.valid).toHaveLength(3);
  });
});

describe('cutAncestry (spec 02 §4)', () => {
  it('walks prev from the named batch to n = 1, even when a longer fork exists', () => {
    const b1 = batch(1, null, [1, 2]);
    const b2 = batch(2, b1.eventId, [3, 3]);
    const f2 = batch(2, b1.eventId, [3, 4], 'sam', '33'.repeat(16));
    const f3 = batch(3, f2.eventId, [5, 5], 'sam', '33'.repeat(16));
    const all = [f3, b2, f2, b1];
    expect(verifyChain(DEV, all, SAM).valid.map((b) => b.eventId)).toEqual([b1.eventId, f2.eventId, f3.eventId]);
    expect(cutAncestry(DEV, all, SAM, 2, b2.eventId)?.map((b) => b.eventId)).toEqual([b1.eventId, b2.eventId]);
    expect(cutAncestry(DEV, all, SAM, 1, b1.eventId)?.map((b) => b.eventId)).toEqual([b1.eventId]);
  });
  it('is null when the named batch is missing, sits at another n, or its path is broken or badly signed', () => {
    const b1 = batch(1, null, [1, 2]);
    const b2 = batch(2, b1.eventId, [3, 3]);
    expect(cutAncestry(DEV, [b2], SAM, 2, b2.eventId)).toBeNull(); // prev not held
    expect(cutAncestry(DEV, [b1, b2], SAM, 3, b2.eventId)).toBeNull(); // wrong n
    expect(cutAncestry(DEV, [b1], SAM, 2, b2.eventId)).toBeNull(); // named batch not held
    expect(cutAncestry(fx.devices.tabletSam.pubkey, [b1, b2], SAM, 2, b2.eventId)).toBeNull(); // another device
    const bad = batch(1, null, [1, 2], 'mum');
    const onBad = batch(2, bad.eventId, [3, 3]);
    expect(cutAncestry(DEV, [bad, onBad], SAM, 2, onBad.eventId)).toBeNull(); // an ancestor by a signer not allowed
  });
});
