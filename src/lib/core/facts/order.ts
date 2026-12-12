import { L_RE } from './content';

export const MAX_JUMP = 2n ** 32n;

/** Orders map entries by key, for deterministic iteration and comparison keys. */
export const byKey = ([a]: [string, unknown], [b]: [string, unknown]): number => (a < b ? -1 : a > b ? 1 : 0);

export function isCanonicalL(l: string): boolean {
  return typeof l === 'string' && L_RE.test(l);
}

function big(l: string): bigint {
  if (!isCanonicalL(l)) throw new Error(`lamport: not canonical: ${JSON.stringify(l)}`);
  return BigInt(l);
}

/** Next Lamport value. Throws on a non-canonical input, or when the result would exceed 78 digits. */
export function nextL(highWater: string): string {
  const next = (big(highWater) + 1n).toString();
  if (!isCanonicalL(next)) throw new Error('lamport: ceiling reached');
  return next;
}

/** Larger of two Lamport values. Throws on a non-canonical input. */
export function maxL(a: string, b: string): string {
  return big(a) >= big(b) ? a : b;
}

/** Order by l (as integers), ties by id, lowest first. Throws on a non-canonical l. */
export function compareFacts(a: { l: string; id: string }, b: { l: string; id: string }): number {
  const la = big(a.l);
  const lb = big(b.l);
  if (la !== lb) return la < lb ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function sortFacts<T extends { l: string; id: string }>(facts: readonly T[]): T[] {
  return [...facts].sort(compareFacts);
}

export type SeqVerdict =
  | 'ok'
  | 'not-canonical'
  | 'not-increasing'
  | 'below-binding'
  | 'below-anchor'
  | 'jump-too-large';

/**
 * Per-device Lamport rules (spec 05 §3). Depends only on the facts, so every receiver agrees.
 * No fact may jump more than MAX_JUMP above its base: the previous fact, else the binding,
 * else (self-bound first fact) the anchor, with 0 as the base when there is no anchor.
 * anchorL is used only when there is neither a previous fact nor a binding.
 */
export function checkDeviceSequence(args: {
  l: string;
  prevL: string | null;
  bindingL: string | null;
  anchorL: string | null;
}): SeqVerdict {
  const all = [args.l, args.prevL, args.bindingL, args.anchorL].filter((x): x is string => x !== null);
  if (!all.every(isCanonicalL)) return 'not-canonical';
  const l = BigInt(args.l);
  if (args.prevL !== null) {
    const prev = BigInt(args.prevL);
    if (l <= prev) return 'not-increasing';
    if (args.bindingL !== null && l <= BigInt(args.bindingL)) return 'below-binding';
    if (l - prev > MAX_JUMP) return 'jump-too-large';
    return 'ok';
  }
  if (args.bindingL !== null) {
    const binding = BigInt(args.bindingL);
    if (l <= binding) return 'below-binding';
    if (l - binding > MAX_JUMP) return 'jump-too-large';
    return 'ok';
  }
  const anchor = args.anchorL !== null ? BigInt(args.anchorL) : 0n;
  if (l <= anchor) return 'below-anchor';
  if (l - anchor > MAX_JUMP) return 'jump-too-large';
  return 'ok';
}
