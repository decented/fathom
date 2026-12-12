import { equalBytes, fromHex } from '../../../src/lib/core/bytes';
import { compareBound, decodeFrame, encodeFrame, encodeInteger, fingerprint, U64_MAX, type Bound, type Range } from '../../../src/lib/core/sync/negentropy/codec';
import type { InventoryPoint } from '../../../src/lib/core/sync/negentropy/client';

// The responder half of NIP-77 for the relay fixture. The production engine (core/sync/negentropy/client.ts) is initiator-only, so this mirrors its splitting rules on the same pinned
// codec: it differs only in that an IdList range is answered with the responder's own IdList (that is how the initiator learns the difference) instead of a Skip.
// It is checked byte-for-byte against the recorded reference-implementation transcripts in relay.spec.ts.
interface Point { time: bigint; prefix: Uint8Array; id: string }
const INFINITY: Bound = { time: U64_MAX, prefix: new Uint8Array() };
const noop = (): void => {};

export interface NegentropyResponder { respond(frame: Uint8Array): Uint8Array }

/** Inventory ordering is (created_at, id bytes), as on the wire. */
export function createNegentropyResponder(inventory: readonly InventoryPoint[], frameBytes = 32768): NegentropyResponder {
  const points: Point[] = inventory.map(({ createdAt, id }) => ({ time: BigInt(createdAt), prefix: fromHex(id, 32), id }));
  points.sort((a, b) => compareBound(a, b));
  const digest = (lower: number, upper: number): Uint8Array => fingerprint((function* () { for (let i = lower; i < upper; i++) yield points[i]!.prefix; })(), upper - lower, noop);
  const lowerBound = (bound: Bound, from: number): number => {
    let lower = from, upper = points.length;
    while (lower < upper) {
      const middle = Math.floor((lower + upper) / 2);
      if (compareBound(points[middle]!, bound) < 0) lower = middle + 1; else upper = middle;
    }
    return lower;
  };
  /** The shortest bound that sorts after `points[index - 1]` and not after `points[index]`. */
  const boundBefore = (index: number): Bound => {
    const a = points[index - 1]!, b = points[index]!;
    let prefix = 0;
    if (a.time === b.time) { while (prefix < 32 && a.prefix[prefix] === b.prefix[prefix]) prefix++; prefix++; }
    return { time: b.time, prefix: b.prefix.slice(0, prefix) };
  };
  const idList = (lower: number, upper: number, bound: Bound): Range => ({ bound, mode: 2, ids: points.slice(lower, upper).map(p => p.prefix) });
  const split = (lower: number, upper: number, bound: Bound): Range[] => {
    const count = upper - lower;
    if (count < 32) return [idList(lower, upper, bound)];
    const ranges: Range[] = [];
    for (let bucket = 0; bucket < 16; bucket++) {
      const end = lower + Math.floor(count / 16) + (bucket < count % 16 ? 1 : 0);
      let next = bound;
      if (bucket !== 15) next = boundBefore(end);
      ranges.push({ bound: next, mode: 1, fingerprint: digest(lower, end) });
      lower = end;
    }
    return ranges;
  };
  const encodedSize = (range: Range, previous: bigint): number => {
    const delta = range.bound.time === U64_MAX ? 0n : range.bound.time - previous + 1n;
    return encodeInteger(delta).length + encodeInteger(BigInt(range.bound.prefix.length)).length + range.bound.prefix.length + 1
      + (range.mode === 1 ? 16 : range.mode === 2 ? encodeInteger(BigInt(range.ids.length)).length + range.ids.length * 32 : 0);
  };
  return {
    respond(frame) {
      const ranges = decodeFrame(frame, noop), output: Range[] = [], sizes: number[] = [];
      let lower = 0, size = 1;
      const add = (range: Range): void => {
        // Consecutive skips collapse into the later one.
        if (range.mode === 0 && output.at(-1)?.mode === 0) { output.pop(); size -= sizes.pop()!; }
        const bytes = encodedSize(range, output.at(-1)?.bound.time ?? 0n);
        output.push(range); sizes.push(bytes); size += bytes;
      };
      for (const range of ranges) {
        const upper = lowerBound(range.bound, lower);
        if (range.mode === 2 && size <= frameBytes - 200) {
          // The initiator listed its ids for this range; we answer with ours. A big range is answered in pieces: as many ids as fit, then a fingerprint of the rest.
          const room = Math.floor((frameBytes - size - 120) / 32);
          if (upper - lower > room && room > 0) {
            add(idList(lower, lower + room, boundBefore(lower + room)));
            add({ bound: INFINITY, mode: 1, fingerprint: digest(lower + room, points.length) });
            break;
          }
        }
        const next: Range[] = range.mode === 0 ? [{ bound: range.bound, mode: 0 }]
          : range.mode === 1 ? (equalBytes(digest(lower, upper), range.fingerprint) ? [{ bound: range.bound, mode: 0 }] : split(lower, upper, range.bound))
            : [idList(lower, upper, range.bound)];
        // Out of room (the reference stops with 200 bytes to spare): summarise everything left in one range and let the initiator ask again. The second test is a hard guard
        // so that an id list can never push the frame past its limit.
        const cost = next.reduce((sum, r, index) => sum + encodedSize(r, index ? next[index - 1]!.bound.time : output.at(-1)?.bound.time ?? 0n), 0);
        if (size > frameBytes - 200 || size + cost + 60 > frameBytes || output.length + next.length >= 1024) {
          add({ bound: INFINITY, mode: 1, fingerprint: digest(lower, points.length) });
          break;
        }
        for (const item of next) add(item);
        lower = upper;
      }
      while (output.at(-1)?.mode === 0) output.pop();
      return encodeFrame(output, frameBytes);
    },
  };
}
