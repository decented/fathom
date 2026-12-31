import { fromHex, toHex, equalBytes } from '../../bytes';
import { compareBound, decodeFrame, encodeFrame, fingerprint, InvalidFrame, TooManyRanges, U64_MAX, type Bound, type Range } from './codec';

export type InventoryPoint = Readonly<{ createdAt: number; id: string }>;
export type ClientOptions = Readonly<{ maxItems?: number; frameBytes?: number; maxTurns?: number; maxBytes?: number; maxWork?: number }>;
export type Progress = Readonly<{ turns: number; bytes: number; work: number; idOccurrences: number; have: number; need: number }>;
export type Refusal = 'invalid-inventory' | 'invalid-options' | 'invalid-frame' | 'wrong-state' | 'cancelled';
export type BoundReason = 'items' | 'frame' | 'ranges' | 'turns' | 'bytes' | 'work' | 'id-occurrences' | 'differences';
export type Step =
  | Readonly<{ kind: 'continue'; frame: Uint8Array; haveIds: readonly string[]; needIds: readonly string[]; progress: Progress }>
  | Readonly<{ kind: 'finished'; agreement: 'peer-reported'; haveIds: readonly string[]; needIds: readonly string[]; progress: Progress }>
  | Readonly<{ kind: 'bounded'; reason: BoundReason; progress: Progress }>
  | Readonly<{ kind: 'refused'; reason: Refusal; progress: Progress }>;
export interface NegentropyClient { start(): Step; receive(frame: Uint8Array): Step; cancel(): void }
type Point = { time: bigint; prefix: Uint8Array; id: string };
class Limit extends Error { constructor(readonly reason: BoundReason) { super(); } }

/** `held`: ids this side has but cannot name (no time NIP-77 can carry); a peer that lists one is not asked for it. */
export function createNegentropyClient(input: readonly InventoryPoint[], options: ClientOptions = {}, held: ReadonlySet<string> = new Set()):
  | { kind: 'ready'; client: NegentropyClient }
  | { kind: 'refused'; reason: 'invalid-inventory' | 'invalid-options' | 'items' } {
  let points: Point[] = [];
  let limits: Required<ClientOptions>;
  let readingOptions = true;
  try {
    if (typeof options !== 'object' || options === null || Object.keys(options).some(k => !['maxItems', 'frameBytes', 'maxTurns', 'maxBytes', 'maxWork'].includes(k))) return { kind: 'refused', reason: 'invalid-options' };
    const { maxItems = 4096, frameBytes = 32768, maxTurns = 64, maxBytes = 4194304, maxWork = 1048576 } = options;
    limits = { maxItems, frameBytes, maxTurns, maxBytes, maxWork };
    const maxima = { maxItems: 16384, frameBytes: 32768, maxTurns: 64, maxBytes: 4194304, maxWork: 1048576 };
    for (const key of Object.keys(maxima) as (keyof ClientOptions)[]) {
      if (!Number.isSafeInteger(limits[key]) || limits[key] < (key === 'frameBytes' ? 4096 : 1) || limits[key] > maxima[key]) return { kind: 'refused', reason: 'invalid-options' };
    }
    readingOptions = false;
    if (!Array.isArray(input)) return { kind: 'refused', reason: 'invalid-inventory' };
    const count = input.length;
    if (!Number.isSafeInteger(count) || count < 0) return { kind: 'refused', reason: 'invalid-inventory' };
    if (count > limits.maxItems) return { kind: 'refused', reason: 'items' };
    const ids = new Set<string>();
    for (let index = 0; index < count; index++) {
      const item = input[index];
      const time = item?.createdAt, id = item?.id;
      if (!Number.isSafeInteger(time) || time < 0 || typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id) || ids.has(id)) return { kind: 'refused', reason: 'invalid-inventory' };
      ids.add(id);
      points.push({ time: BigInt(time), prefix: fromHex(id), id });
    }
  } catch { return { kind: 'refused', reason: readingOptions ? 'invalid-options' : 'invalid-inventory' }; }
  input = []; options = {};

  let state: 'new' | 'waiting' | 'terminal' = 'new';
  let terminal: Step | undefined;
  let turns = 0, bytes = 0, work = 0, idOccurrences = 0;
  const have = new Set<string>(), need = new Set<string>();
  const infinity: Bound = { time: U64_MAX, prefix: new Uint8Array() };
  const progress = (): Progress => Object.freeze({ turns, bytes, work, idOccurrences, have: have.size, need: need.size });
  const charge = (amount = 1) => { if (amount > limits.maxWork - work) throw new Limit('work'); work += amount; };
  const chargeIds = (amount: number) => { if (amount > 65536 - idOccurrences) throw new Limit('id-occurrences'); idOccurrences += amount; };
  const chargeBytes = (amount: number) => { if (amount > limits.maxBytes - bytes) throw new Limit('bytes'); bytes += amount; };
  const stop = (kind: 'refused' | 'bounded', reason: Refusal | BoundReason): Step => {
    state = 'terminal'; points = [];
    terminal = kind === 'refused'
      ? Object.freeze({ kind, reason: reason as Refusal, progress: progress() })
      : Object.freeze({ kind, reason: reason as BoundReason, progress: progress() });
    have.clear(); need.clear();
    return terminal;
  };
  const fail = (error: unknown): Step => error instanceof Limit ? stop('bounded', error.reason)
    : error instanceof TooManyRanges ? stop('bounded', 'ranges') : stop('refused', 'invalid-frame');
  const digest = (lower: number, upper: number) => fingerprint((function* () { for (let i = lower; i < upper; i++) yield points[i]!.prefix; })(), upper - lower, charge);
  const lowerBound = (bound: Bound, lower: number): number => {
    let upper = points.length;
    while (lower < upper) {
      charge();
      const middle = Math.floor((lower + upper) / 2);
      if (compareBound(points[middle]!, bound) < 0) lower = middle + 1;
      else upper = middle;
    }
    return lower;
  };
  const split = (lower: number, upper: number, bound: Bound): Range[] => {
    const count = upper - lower;
    if (count < 32) {
      chargeIds(count); charge(count);
      return [{ bound, mode: 2, ids: points.slice(lower, upper).map(p => p.prefix) }];
    }
    const ranges: Range[] = [];
    for (let bucket = 0; bucket < 16; bucket++) {
      const end = lower + Math.floor(count / 16) + (bucket < count % 16 ? 1 : 0);
      let next = bound;
      if (bucket !== 15) {
        const a = points[end - 1]!, b = points[end]!;
        charge(2);
        let prefix = 0;
        if (a.time === b.time) {
          while (prefix < 32 && a.prefix[prefix] === b.prefix[prefix]) { charge(); prefix++; }
          prefix++;
        }
        next = { time: b.time, prefix: b.prefix.slice(0, prefix) };
      }
      ranges.push({ bound: next, mode: 1, fingerprint: digest(lower, end) });
      lower = end;
    }
    return ranges;
  };
  const finishStep = (ranges: Range[], addedHave: Set<string>, addedNeed: Set<string>): Step => {
    let frame: Uint8Array | undefined;
    // Trailing skips convey no further work to the responder.
    while (ranges.at(-1)?.mode === 0) ranges.pop();
    // Never ask the caller to perform another exchange solely to discover that
    // the processed-response budget has already been consumed.
    if (ranges.length && turns === limits.maxTurns) return stop('bounded', 'turns');
    if (ranges.length) { frame = encodeFrame(ranges, limits.frameBytes); chargeBytes(frame.length); }
    for (const id of addedHave) have.add(id);
    for (const id of addedNeed) need.add(id);
    const common = { haveIds: Object.freeze([...addedHave]), needIds: Object.freeze([...addedNeed]), progress: progress() };
    if (frame) return Object.freeze({ kind: 'continue', frame, ...common });
    state = 'terminal'; points = [];
    const result = Object.freeze({ kind: 'finished' as const, agreement: 'peer-reported' as const, ...common });
    // Do not retain metadata-bearing successful output on the terminal client.
    have.clear(); need.clear();
    terminal = Object.freeze({ kind: 'refused', reason: 'wrong-state', progress: result.progress });
    return result;
  };
  const addDifference = (id: string, known: Set<string>, added: Set<string>) => {
    if (!known.has(id) && !added.has(id)) {
      if (known.size + added.size === 16384) throw new Limit('differences');
      added.add(id);
    }
  };
  const client: NegentropyClient = Object.freeze({
    start(): Step {
      if (state !== 'new') return terminal ?? stop('refused', 'wrong-state');
      state = 'waiting';
      try {
        points.sort((a, b) => { charge(); return compareBound(a, b); });
        const ranges = split(0, points.length, infinity);
        const frame = encodeFrame(ranges, limits.frameBytes); chargeBytes(frame.length);
        return Object.freeze({ kind: 'continue', frame, haveIds: Object.freeze([]), needIds: Object.freeze([]), progress: progress() });
      } catch (error) { return fail(error); }
    },
    receive(inputFrame: Uint8Array): Step {
      if (state !== 'waiting') return terminal ?? stop('refused', 'wrong-state');
      try {
        if (!(inputFrame instanceof Uint8Array)) throw new InvalidFrame();
        // Read the intrinsic byte length before allocating; subclass getters,
        // iterators, slice and species must not bypass the application cap.
        const length = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(inputFrame) as number;
        if (length > limits.frameBytes) throw new Limit('frame');
        if (turns === limits.maxTurns) throw new Limit('turns');
        turns++; chargeBytes(length);
        const owned = new Uint8Array(length);
        Uint8Array.prototype.set.call(owned, inputFrame);
        const ranges = decodeFrame(owned, chargeIds);
        const output: Range[] = [];
        const addedHave = new Set<string>(), addedNeed = new Set<string>();
        let lower = 0, estimatedSize = 1;
        let previous: Bound = { time: 0n, prefix: new Uint8Array() };
        for (const range of ranges) {
          charge();
          if (compareBound(previous, range.bound) === 0) continue;
          previous = range.bound;
          const upper = lowerBound(range.bound, lower);
          let next: Range[];
          if (range.mode === 0) next = [{ bound: range.bound, mode: 0 }];
          else if (range.mode === 1) next = equalBytes(digest(lower, upper), range.fingerprint)
            ? [{ bound: range.bound, mode: 0 }] : split(lower, upper, range.bound);
          else {
            const theirs = new Set(range.ids.map(id => toHex(id)));
            for (let i = lower; i < upper; i++) {
              charge(); const id = points[i]!.id;
              if (!theirs.delete(id)) addDifference(id, have, addedHave);
            }
            for (const id of theirs) { charge(); if (!held.has(id)) addDifference(id, need, addedNeed); }
            next = [{ bound: range.bound, mode: 0 }];
          }
          const estimate = next.reduce((sum, r) => sum + 45 + (r.mode === 1 ? 16 : r.mode === 2 ? 10 + r.ids.length * 32 : 0), 0);
          if (estimatedSize + estimate + 64 > limits.frameBytes || output.length + next.length >= 1024) {
            output.push({ bound: infinity, mode: 1, fingerprint: digest(lower, points.length) });
            break;
          }
          for (const item of next) {
            if (item.mode === 0 && output.at(-1)?.mode === 0) output[output.length - 1] = item;
            else output.push(item);
          }
          estimatedSize += estimate; lower = upper;
        }
        return finishStep(output, addedHave, addedNeed);
      } catch (error) { return fail(error); }
    },
    cancel(): void { if (state !== 'terminal') stop('refused', 'cancelled'); }
  });
  return { kind: 'ready', client };
}
