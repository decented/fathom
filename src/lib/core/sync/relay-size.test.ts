import { describe, expect, it } from 'vitest';
import { closedMarker, closedTooLargeNote, currentSizes, judgePublication, readRelaySizes, REFUSAL_TTL_SEC, sizeReason, SUSPECT_PREFIX, suspectReceipt, tooLargeFor, tooLargeReceipt, utf8Length,
  withoutClosedMarker, writeRelaySizes } from './relay-size';

const NOW = 1_800_000_000;
const pending = false;
describe('event size judgement (spec 05 §5, M4 task 12a)', () => {
  it('an acceptance raises what the relay is known to take and clears a lower refusal', () => {
    expect(judgePublication({ kind: 'accepted' }, 1000, undefined, pending, NOW)).toEqual({ outcome: { kind: 'accepted' }, size: { acceptedUpTo: 1000 } });
    expect(judgePublication({ kind: 'accepted' }, 500, { acceptedUpTo: 1000 }, pending, NOW).size).toEqual({ acceptedUpTo: 1000 });
    expect(judgePublication({ kind: 'accepted' }, 90_000, { acceptedUpTo: 1000, refusedAt: 80_000, refusedSec: NOW }, pending, NOW).size).toEqual({ acceptedUpTo: 90_000 });
    expect(judgePublication({ kind: 'accepted' }, 2000, { acceptedUpTo: 1000, refusedAt: 80_000, refusedSec: NOW }, pending, NOW).size)
      .toEqual({ acceptedUpTo: 2000, refusedAt: 80_000, refusedSec: NOW });
  });
  it('a first close mark is a connection failure remembered in the note; a second on the same row confirms it, whatever the relay took before', () => {
    const marker = { kind: 'refused' as const, note: closedTooLargeNote(70_000) };
    const first = judgePublication(marker, 70_000, undefined, pending, NOW);
    expect(first).toEqual({ outcome: { kind: 'error', code: 'connection' }, size: undefined, note: `${SUSPECT_PREFIX}70000 bytes` });
    expect(suspectReceipt({ state: 'pending', attempts: 1, nextAt: NOW + 5, note: first.note! })).toBe(true);
    const after = true;
    expect(judgePublication(marker, 70_000, undefined, after, NOW + 5)).toEqual({ outcome: marker, size: { refusedAt: 70_000, refusedSec: NOW + 5 } });
    expect(judgePublication(marker, 70_000, { acceptedUpTo: 1_000 }, after, NOW).size).toEqual({ acceptedUpTo: 1_000, refusedAt: 70_000, refusedSec: NOW });
    expect(judgePublication(marker, 70_000, { acceptedUpTo: 1_000, refusedAt: 65_000, refusedSec: NOW - 10 }, after, NOW).size)
      .toEqual({ acceptedUpTo: 1_000, refusedAt: 65_000, refusedSec: NOW });
    // A mark after another failure (the note is no longer the mark) starts again.
    expect(judgePublication(marker, 70_000, undefined, false, NOW).note).toBe(`${SUSPECT_PREFIX}70000 bytes`);
  });
  it('a close mark on a relay that accepted an event at least this large, for a small event, or outside the fact outbox, is a plain connection failure', () => {
    const marker = { kind: 'refused' as const, note: closedTooLargeNote(70_000) };
    const after = true;
    expect(judgePublication(marker, 70_000, { acceptedUpTo: 80_000 }, after, NOW)).toEqual({ outcome: { kind: 'error', code: 'connection' }, size: { acceptedUpTo: 80_000 } });
    expect(judgePublication(marker, 70_000, { acceptedUpTo: 70_000 }, after, NOW).outcome).toEqual({ kind: 'error', code: 'connection' });
    expect(judgePublication({ kind: 'refused', note: closedTooLargeNote(9_000) }, 9_000, undefined, after, NOW)).toEqual({ outcome: { kind: 'error', code: 'connection' }, size: undefined });
    expect(judgePublication(marker, 70_000, undefined, after, NOW, false)).toEqual({ outcome: { kind: 'error', code: 'connection' }, size: undefined });
  });
  it("a relay's own size refusal counts at once for an event of at least 16 KiB, recorded with the size and time; below that it is an ordinary refusal", () => {
    expect(judgePublication({ kind: 'refused', note: 'invalid: event too large: 120380' }, 120_380, undefined, pending, NOW))
      .toEqual({ outcome: { kind: 'refused', note: 'too-large: 120380 bytes (invalid: event too large: 120380)' }, size: { refusedAt: 120_380, refusedSec: NOW } });
    expect(judgePublication({ kind: 'refused', note: 'content is longer than 102400 bytes' }, 110_000, { acceptedUpTo: 200_000 }, pending, NOW).size).toEqual({ refusedAt: 110_000, refusedSec: NOW });
    // A small event whose refusal happens to use size words (a content field limit, a tag too long) teaches nothing about the relay's event size.
    expect(judgePublication({ kind: 'refused', note: 'invalid: tag value too long, exceeds max length' }, 2_000, undefined, pending, NOW))
      .toEqual({ outcome: { kind: 'refused', note: 'invalid: tag value too long, exceeds max length' }, size: undefined });
    expect(judgePublication({ kind: 'refused', note: 'blocked: pubkey is not in our web of trust' }, 60_000, undefined, pending, NOW))
      .toEqual({ outcome: { kind: 'refused', note: 'blocked: pubkey is not in our web of trust' }, size: undefined });
    expect(judgePublication({ kind: 'error', code: 'timeout' }, 60_000, { acceptedUpTo: 1 }, pending, NOW).outcome).toEqual({ kind: 'error', code: 'timeout' });
  });
  it('recognises size wording, confirmed receipts and the close marker, and neutralises the marker where it is not judged', () => {
    for (const note of ['invalid: event too large', 'error: message too big', 'content is longer than 102400 bytes', 'event exceeds max size', 'invalid: max_event_size']) expect(sizeReason(note)).toBe(true);
    for (const note of ['blocked: rate limited', 'auth-required: sign in', 'duplicate: have it', '']) expect(sizeReason(note)).toBe(false);
    expect(tooLargeReceipt({ state: 'refused', attempts: 1, nextAt: 5, note: closedTooLargeNote(9) })).toBe(true);
    // A relay's raw size wording on a stored receipt is not a confirmed size refusal.
    expect(tooLargeReceipt({ state: 'refused', attempts: 1, nextAt: 5, note: 'invalid: event too large' })).toBe(false);
    expect(tooLargeReceipt({ state: 'pending', attempts: 1, nextAt: 5, note: 'connection' })).toBe(false);
    expect(closedMarker({ kind: 'refused', note: closedTooLargeNote(9) })).toBe(true);
    expect(closedMarker({ kind: 'refused', note: 'too-large: 9 bytes (invalid: event too large)' })).toBe(false);
    expect(withoutClosedMarker({ kind: 'refused', note: closedTooLargeNote(9) })).toEqual({ kind: 'error', code: 'connection' });
    expect(withoutClosedMarker({ kind: 'refused', note: 'x' })).toEqual({ kind: 'refused', note: 'x' });
  });
  it('a learned refusal expires after 30 days; sizes of a relay that left the configuration are dropped', () => {
    const size = { acceptedUpTo: 10, refusedAt: 100, refusedSec: NOW };
    expect(tooLargeFor(size, 100, NOW)).toBe(true);
    expect(tooLargeFor(size, 99, NOW)).toBe(false);
    expect(tooLargeFor(size, 100, NOW + REFUSAL_TTL_SEC - 1)).toBe(true);
    expect(tooLargeFor(size, 100, NOW + REFUSAL_TTL_SEC)).toBe(false);
    expect(tooLargeFor(undefined, 1e9, NOW)).toBe(false);
    expect(currentSizes({ 'wss://a': size, 'wss://b': { acceptedUpTo: 5 } }, ['wss://a', 'wss://b'], NOW)).toEqual({ sizes: { 'wss://a': size, 'wss://b': { acceptedUpTo: 5 } }, stale: false });
    expect(currentSizes({ 'wss://a': size, 'wss://b': { acceptedUpTo: 5 } }, ['wss://a'], NOW)).toEqual({ sizes: { 'wss://a': size }, stale: true });
    expect(currentSizes({ 'wss://a': size }, ['wss://a'], NOW + REFUSAL_TTL_SEC)).toEqual({ sizes: { 'wss://a': { acceptedUpTo: 10 } }, stale: true });
    // An expired refusal does not hold back what a fresh acceptance or refusal records.
    expect(judgePublication({ kind: 'refused', note: 'invalid: event too large' }, 200_000, size, pending, NOW + REFUSAL_TTL_SEC).size)
      .toEqual({ acceptedUpTo: 10, refusedAt: 200_000, refusedSec: NOW + REFUSAL_TTL_SEC });
  });
  it('the learned sizes read back bounded and total, and only the kept relays are written', () => {
    expect(readRelaySizes(null)).toEqual({});
    expect(readRelaySizes('not json')).toEqual({});
    expect(readRelaySizes(JSON.stringify({ 'wss://a': { acceptedUpTo: 5, refusedAt: 'x' }, 'wss://b': { refusedAt: -1 }, 'wss://c': [], 'wss://d': { refusedAt: 9 } }))).toEqual({ 'wss://a': { acceptedUpTo: 5 } });
    const many = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`wss://r${i}`, { acceptedUpTo: i + 1 }]));
    expect(Object.keys(readRelaySizes(JSON.stringify(many)))).toHaveLength(64);
    expect(Object.keys(JSON.parse(writeRelaySizes(many, ['wss://r79', 'wss://r2', 'wss://gone'])))).toEqual(['wss://r79', 'wss://r2']);
    expect(utf8Length('aé€😀')).toBe(new TextEncoder().encode('aé€😀').byteLength);
  });
});
