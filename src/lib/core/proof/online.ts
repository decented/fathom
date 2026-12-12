import { type BlockAnswer, type BlockClaim, claimsOf, heightsToCheck, rootsMatch } from './block-check';
import type { AnchorState, BitcoinAnchor, ProofReport } from './verify';

// What the online block check says about a read evidence file (spec 10 §5; docs/m7-timestamps.md "The online check"): which heights one press asks about, and, once an explorer has
// answered, what each item's timestamp comes to and what the headline says. Pure: the answers come in as data (platform/browser/block-fetch.ts fetches them).
//
// The wording rule (decided 7 December 2026): the hash and the header come from the same explorer, so a match says the proof agrees with that explorer's copy of the chain, never that Bitcoin
// was checked independently, and there is no "checks out" headline. A mismatch is a problem. A check that could not be made leaves the item's offline line as it was.

/** What one explorer answered for a press: the block for each height asked, and the heights left unasked (more than a press may). */
export interface OnlineCheck {
  host: string;
  answers: ReadonlyMap<number, BlockAnswer>;
  skipped: ReadonlySet<number>;
}

export type OnlineVerdict =
  /** Every claim at every height this timestamp names is the block's merkle root; `time` is the time of the block at the lowest height (the one the screen shows), seconds since 1970. */
  | { kind: 'match'; time: number }
  /** The explorer's block at `height` has a merkle root that a claim does not name (the lowest such height). */
  | { kind: 'mismatch'; height: number }
  /** The explorer could not be asked about `height`, or answered something that doesn't hold together (the lowest such height, when nothing mismatched or was skipped). */
  | { kind: 'failed'; height: number }
  /** More blocks than one press checks: the block at `height` was not asked (the lowest such height, when nothing mismatched). */
  | { kind: 'skipped'; height: number };

/** Every Bitcoin anchor the screen can show: each item's, and each version's own (the version list shows a version's block as well), each distinct anchor once. */
function bitcoinAnchors(report: ProofReport): BitcoinAnchor[] {
  const out = new Set<BitcoinAnchor>();
  for (const item of report.items) for (const a of [item.anchor, ...item.versions.map((v) => v.anchor)]) if (a.kind === 'bitcoin') out.add(a);
  return [...out];
}

/** The heights one press asks about: each distinct valid height any timestamp's proofs attest (the shown one and the higher ones), once, at most 64 (lowest first), with the rest named so the screen can say they were left. */
export function plan(report: ProofReport): { check: number[]; rest: number[] } {
  return heightsToCheck(bitcoinAnchors(report).flatMap((a) => claimsOf(a).map((c) => c.height)));
}

/** Whether the button is offered: some item's timestamp names a Bitcoin block. */
export const hasBitcoinAnchor = (report: ProofReport): boolean => report.items.some((i) => i.anchor.kind === 'bitcoin');

/** What the answers say about one claim: a match with the block's time, or why not. */
function claimVerdict(claim: BlockClaim, online: OnlineCheck): { kind: 'match'; time: number } | { kind: 'mismatch' | 'failed' | 'skipped' } {
  if (online.skipped.has(claim.height)) return { kind: 'skipped' };
  const answer = online.answers.get(claim.height);
  if (!answer || answer.kind !== 'block') return { kind: 'failed' };
  return rootsMatch(answer.block, claim.roots) ? { kind: 'match', time: answer.block.time } : { kind: 'mismatch' };
}

const verdicts = new WeakMap<OnlineCheck, WeakMap<BitcoinAnchor, OnlineVerdict>>();

/**
 * What the answers say about one anchor, over every height its proofs attest (not only the lowest, which is the one shown): a mismatch at any of them is a mismatch, whichever the
 * file listed first; else a height left unasked is skipped, else one that could not be checked is failed; only when all of them match is it a match. Null for an anchor that names no block
 * (nothing to check). Kept per anchor and answer, because the screen asks twice for each row and a hostile file may name thousands of heights.
 */
export function verdictOf(anchor: AnchorState, online: OnlineCheck): OnlineVerdict | null {
  if (anchor.kind !== 'bitcoin') return null;
  let byAnchor = verdicts.get(online);
  if (!byAnchor) verdicts.set(online, (byAnchor = new WeakMap()));
  const had = byAnchor.get(anchor);
  if (had) return had;
  const claims = claimsOf(anchor);
  const results = claims.map((c) => ({ height: c.height, v: claimVerdict(c, online) }));
  const first = (kind: 'mismatch' | 'skipped' | 'failed'): OnlineVerdict | null => {
    const r = results.find((x) => x.v.kind === kind);
    return r ? { kind, height: r.height } : null;
  };
  const shown = results[0]!.v;
  const verdict: OnlineVerdict = first('mismatch') ?? first('skipped') ?? first('failed') ?? { kind: 'match', time: shown.kind === 'match' ? shown.time : 0 };
  byAnchor.set(anchor, verdict);
  return verdict;
}

/** The blocks some timestamp in the file (an item's, or one of its versions') names wrongly, at any height its proofs attest, lowest first, each once. These are problems of the file, so a row shown as a mismatch always has one. */
export function mismatchedHeights(report: ProofReport, online: OnlineCheck): number[] {
  const out = new Set<number>();
  for (const a of bitcoinAnchors(report)) for (const c of claimsOf(a)) if (claimVerdict(c, online).kind === 'mismatch') out.add(c.height);
  return [...out].sort((x, y) => x - y);
}

/**
 * The headline once an explorer has answered, or null to keep the offline one. A file that already has problems keeps its headline. A mismatch makes the file "has problems". Otherwise,
 * only when every block the items' latest versions name was asked and answered and matched does the headline count them ("{n} of {m} items have a Bitcoin timestamp matching {host}"); a check that
 * could not be made, or was cut off, leaves the offline headline, which counts nothing as checked.
 */
export function onlineHeadline(report: ProofReport, online: OnlineCheck): { kind: 'matching'; n: number; m: number } | { kind: 'problems' } | null {
  if (report.headline.kind === 'problems') return null;
  if (mismatchedHeights(report, online).length > 0) return { kind: 'problems' };
  const verdicts = report.items.map((i) => verdictOf(i.anchor, online));
  if (verdicts.some((v) => v !== null && v.kind !== 'match')) return null;
  return { kind: 'matching', n: verdicts.filter((v) => v !== null).length, m: report.items.length };
}
