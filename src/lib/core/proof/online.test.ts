import { describe, expect, it } from 'vitest';
import { BLOCK_358391 as B } from '../../../../test/fixtures/bitcoin-blocks';
import { bitcoinLeaf, otsBase64, pendingLeaf } from '../../../../test/fixtures/ots-build';
import { batch, disclosed, entry, proofFile, validBundle, world } from '../../../../test/fixtures/proof';
import { newId } from '../keys/vault';
import type { BlockAnswer } from './block-check';
import { hasBitcoinAnchor, mismatchedHeights, onlineHeadline, type OnlineCheck, plan, verdictOf } from './online';
import { type ProofReport, verifyProof } from './verify';

// The online check's reading of a real report: a file whose two items sit in one batch, with a timestamp that names block 358391 and commits to the batch id, set against what a
// fake explorer answered. (A proof that starts from a batch id cannot also end at the real block's root, so the answers carry a header root equal to the batch id; the real header
// and the real hello-world proof meet in block-check.test.ts.)

const HOST = 'mempool.space';
const stamped = (height = B.height, seed = 'online-a') => {
  const { file, batch1 } = validBundle(seed);
  const report = verifyProof(JSON.stringify({ ...file, timestamps: [{ batch: batch1.id, ots: otsBase64(bitcoinLeaf(height), batch1.id) }] }));
  expect(report.problems).toEqual([]);
  return { report, batch: batch1.id };
};
const block = (root: string, time: number = B.time): BlockAnswer => ({ kind: 'block', block: { root, time } });
const check = (answers: [number, BlockAnswer][], skipped: number[] = []): OnlineCheck => ({ host: HOST, answers: new Map(answers), skipped: new Set(skipped) });

describe('what one press asks about', () => {
  it('is each distinct height the items name, once, and nothing when no item names a block', () => {
    const { report } = stamped();
    expect(hasBitcoinAnchor(report)).toBe(true);
    expect(plan(report)).toEqual({ check: [B.height], rest: [] });
    const { file } = validBundle('online-none');
    const none = verifyProof(JSON.stringify(file));
    expect(hasBitcoinAnchor(none)).toBe(false);
    expect(plan(none)).toEqual({ check: [], rest: [] });
    const { file: f2, batch1 } = validBundle('online-pending');
    const pending = verifyProof(JSON.stringify({ ...f2, timestamps: [{ batch: batch1.id, ots: otsBase64(pendingLeaf(), batch1.id) }] }));
    expect(hasBitcoinAnchor(pending)).toBe(false);
  });
});

describe('verdicts', () => {
  it('a block whose merkle root is what the proof committed to is a match, with the block\'s time', () => {
    const { report, batch } = stamped();
    const online = check([[B.height, block(batch)]]);
    expect(verdictOf(report.items[0]!.anchor, online)).toEqual({ kind: 'match', time: B.time });
    expect(onlineHeadline(report, online)).toEqual({ kind: 'matching', n: 2, m: 2 });
    expect(mismatchedHeights(report, online)).toEqual([]);
  });

  it('a block with another merkle root is a mismatch, a problem, and the headline says the file has problems', () => {
    const { report } = stamped();
    const online = check([[B.height, block(B.root)]]);
    expect(verdictOf(report.items[0]!.anchor, online)).toEqual({ kind: 'mismatch', height: B.height });
    expect(mismatchedHeights(report, online)).toEqual([B.height]);
    expect(onlineHeadline(report, online)).toEqual({ kind: 'problems' });
  });

  it('a check that failed leaves the offline headline, and says nothing was checked', () => {
    const { report } = stamped();
    const online = check([[B.height, { kind: 'failed' }]]);
    expect(verdictOf(report.items[0]!.anchor, online)).toEqual({ kind: 'failed', height: B.height });
    expect(onlineHeadline(report, online)).toBeNull();
    expect(onlineHeadline(report, check([]))).toBeNull();
  });

  it('a height left unasked is skipped and keeps the offline headline', () => {
    const { report, batch } = stamped();
    const online = check([[B.height, block(batch)]], [B.height]);
    expect(verdictOf(report.items[0]!.anchor, online)).toEqual({ kind: 'skipped', height: B.height });
    expect(onlineHeadline(report, online)).toBeNull();
  });

  it('an anchor that names no block has no verdict, and a promise beside a block does not stop the block being checked', () => {
    const { file, batch1, a, b } = validBundle('online-one');
    const report = verifyProof(JSON.stringify({ ...file, timestamps: [{ batch: batch1.id, ots: otsBase64([0xff, ...pendingLeaf(), ...bitcoinLeaf(B.height)], batch1.id) }] }));
    expect(report.items.map((i) => i.item).sort()).toEqual([a, b].sort());
    expect(verdictOf({ kind: 'pending' }, check([]))).toBeNull();
    expect(verdictOf({ kind: 'none' }, check([]))).toBeNull();
    expect(onlineHeadline(report, check([[B.height, block(batch1.id)]]))).toEqual({ kind: 'matching', n: 2, m: 2 });
  });

  it('a file that already has problems keeps its headline, whatever the explorer says', () => {
    const { report, batch } = stamped();
    const bad: ProofReport = { ...report, headline: { kind: 'problems' }, problems: [{ kind: 'link' }] };
    expect(onlineHeadline(bad, check([[B.height, block(batch)]]))).toBeNull();
  });

  it('every claim at the height must be the block\'s root: two claims, one false, is a mismatch, whichever the file listed first', () => {
    const { file, batch1 } = validBundle('online-roots');
    const tree = [0xff, ...bitcoinLeaf(B.height), 0x08, ...bitcoinLeaf(B.height)];
    const report = verifyProof(JSON.stringify({ ...file, timestamps: [{ batch: batch1.id, ots: otsBase64(tree, batch1.id) }] }));
    const anchor = report.items[0]!.anchor;
    if (anchor.kind !== 'bitcoin') throw new Error('no anchor');
    expect(anchor.roots).toHaveLength(2);
    for (const root of anchor.roots) expect(verdictOf(anchor, check([[B.height, block(root)]]))).toEqual({ kind: 'mismatch', height: B.height });
  });
});

describe('an item with versions in different batches', () => {
  // One entry written three times, each in its own batch; the first and the last batch are stamped, at different blocks (100 and 300), so the item's own line is the last's and the version list holds the first's as well.
  const build = () => {
    const w = world('online-versions');
    const item = newId(w.rng);
    const f1 = entry(w, item, { title: 'One', text: 'one' });
    const b1 = batch(w, 1, null, 1, 2);
    const f2 = entry(w, item, { text: 'two' }, 'edit');
    const b2 = batch(w, 2, b1, 3, 3);
    const f3 = entry(w, item, { text: 'three' }, 'edit');
    const b3 = batch(w, 3, b2, 4, 4);
    const file = proofFile(w, { items: [{ item, type: 'entry', facts: disclosed(w, [f1, f2, f3]) }] }, [b1, b2, b3]);
    const report = verifyProof(JSON.stringify({ ...file, timestamps: [{ batch: b1.id, ots: otsBase64(bitcoinLeaf(100), b1.id) }, { batch: b3.id, ots: otsBase64(bitcoinLeaf(300), b3.id) }] }));
    expect(report.problems).toEqual([]);
    return { report, b1: b1.id, b3: b3.id };
  };

  it('asks about every block the item and its versions name, and a version\'s block is a verdict of its own', () => {
    const { report, b1, b3 } = build();
    expect(plan(report)).toEqual({ check: [100, 300], rest: [] });
    const online = check([[100, block(b1)], [300, block(b3)]]);
    expect(report.items[0]!.versions.map((v) => verdictOf(v.anchor, online)?.kind ?? null)).toEqual(['match', null, 'match']);
    expect(onlineHeadline(report, online)).toEqual({ kind: 'matching', n: 1, m: 1 });
  });

  it('a false claim in an earlier version is a problem of the file, so a red row always has a problem behind it, though the item\'s own block matched', () => {
    const { report, b3 } = build();
    const online = check([[100, block(B.root)], [300, block(b3)]]);
    expect(verdictOf(report.items[0]!.anchor, online)).toMatchObject({ kind: 'match' });
    expect(mismatchedHeights(report, online)).toEqual([100]);
    expect(onlineHeadline(report, online)).toEqual({ kind: 'problems' });
  });

  it('an earlier version\'s block that could not be checked leaves the headline to the item\'s own, which matched', () => {
    const { report, b3 } = build();
    const online = check([[100, { kind: 'failed' }], [300, block(b3)]]);
    expect(onlineHeadline(report, online)).toEqual({ kind: 'matching', n: 1, m: 1 });
  });
});

describe('a timestamp that names more than one block', () => {
  // One batch whose proof says two things: block 100 (true) and block 300 (false), or the other way round. The shown block is the lowest; the check asks about both.
  const two = (seed: string, heights: number[]) => {
    const { file, batch1 } = validBundle(seed);
    const tree = [...heights.slice(0, -1).flatMap((h) => [0xff, ...bitcoinLeaf(h)]), ...bitcoinLeaf(heights.at(-1)!)];
    const report = verifyProof(JSON.stringify({ ...file, timestamps: [{ batch: batch1.id, ots: otsBase64(tree, batch1.id) }] }));
    expect(report.problems).toEqual([]);
    return { report, batch: batch1.id };
  };

  it('asks about every distinct height, not only the lowest', () => {
    const { report } = two('online-two-heights', [300, 100, 200]);
    expect(plan(report)).toEqual({ check: [100, 200, 300], rest: [] });
  });

  it('a false claim at a higher height than a true one is a mismatch, a problem of the file, and the headline says so', () => {
    const { report, batch } = two('online-hidden-false', [100, 300]);
    const online = check([[100, block(batch)], [300, block(B.root)]]);
    expect(verdictOf(report.items[0]!.anchor, online)).toEqual({ kind: 'mismatch', height: 300 });
    expect(mismatchedHeights(report, online)).toEqual([300]);
    expect(onlineHeadline(report, online)).toEqual({ kind: 'problems' });
  });

  it('the same false claim is found whichever the file listed first', () => {
    const { report, batch } = two('online-hidden-false-2', [300, 100]);
    const online = check([[100, block(batch)], [300, block(B.root)]]);
    expect(verdictOf(report.items[0]!.anchor, online)).toEqual({ kind: 'mismatch', height: 300 });
    expect(mismatchedHeights(report, online)).toEqual([300]);
  });

  it('it is a match, with the shown block\'s time, only when every height matches', () => {
    const { report, batch } = two('online-both-true', [100, 300]);
    const online = check([[100, block(batch, 1111)], [300, block(batch, 2222)]]);
    expect(verdictOf(report.items[0]!.anchor, online)).toEqual({ kind: 'match', time: 1111 });
    expect(onlineHeadline(report, online)).toEqual({ kind: 'matching', n: 2, m: 2 });
  });

  it('a higher height that could not be checked, or was left unasked, keeps the item from reading as matched', () => {
    const { report, batch } = two('online-higher-unchecked', [100, 300]);
    const failed = check([[100, block(batch)], [300, { kind: 'failed' }]]);
    expect(verdictOf(report.items[0]!.anchor, failed)).toEqual({ kind: 'failed', height: 300 });
    expect(onlineHeadline(report, failed)).toBeNull();
    const skipped = check([[100, block(batch)]], [300]);
    expect(verdictOf(report.items[0]!.anchor, skipped)).toEqual({ kind: 'skipped', height: 300 });
    expect(onlineHeadline(report, skipped)).toBeNull();
    // A mismatch outranks a height left unasked.
    expect(verdictOf(report.items[0]!.anchor, check([[100, block(B.root)]], [300]))).toEqual({ kind: 'mismatch', height: 100 });
  });

  it('a press still asks about at most 64 distinct heights, lowest first, and the rest are named', () => {
    const heights = Array.from({ length: 70 }, (_, i) => 1000 + i);
    const { report } = two('online-70-heights', heights);
    const p = plan(report);
    expect(p.check).toEqual(heights.slice(0, 64));
    expect(p.rest).toEqual(heights.slice(64));
  });
});
