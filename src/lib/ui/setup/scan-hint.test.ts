import { describe, expect, it } from 'vitest';
import { createScanHint, SCAN_STILL_NOTHING_MS, type ScanHintStage } from './scan-hint';

/** A clock the test moves by hand (spec 16 §1: no real timers in tests). */
function world() {
  let now = 0, next = 0; const pending = new Map<number, { at: number; fn: () => void }>(), seen: ScanHintStage[] = [];
  const timers = { schedule(ms: number, fn: () => void) { const id = next++; pending.set(id, { at: now + ms, fn }); return () => { pending.delete(id); }; } };
  const advance = (ms: number): void => { now += ms; for (const [id, timer] of [...pending]) if (timer.at <= now) { pending.delete(id); timer.fn(); } };
  const hint = createScanHint(timers, stage => seen.push(stage));
  return { hint, advance, seen, pending };
}

describe('the scan screen hint', () => {
  it('says nothing until the preview plays, then how to hold the code, then one more line after 30 seconds without a read', () => {
    const w = world();
    w.advance(120_000); expect(w.seen).toEqual([]);
    w.hint.playing(); expect(w.seen).toEqual(['hold']);
    w.advance(SCAN_STILL_NOTHING_MS - 1); expect(w.seen).toEqual(['hold']);
    w.advance(1); expect(w.seen).toEqual(['hold', 'still']);
    w.advance(600_000); expect(w.seen).toEqual(['hold', 'still']);
  });
  it('counts the 30 seconds from when the preview plays, not from when the scan began', () => {
    const w = world();
    w.advance(20_000); w.hint.playing(); w.advance(29_999); expect(w.seen).toEqual(['hold']); w.advance(1); expect(w.seen).toEqual(['hold', 'still']);
  });
  it('does not restart when the preview plays again', () => {
    const w = world();
    w.hint.playing(); w.advance(20_000); w.hint.playing(); w.advance(10_000); expect(w.seen).toEqual(['hold', 'still']);
  });
  it('leaves no timer and no line behind when the scan ends first, and starts afresh for the next scan', () => {
    const w = world();
    w.hint.playing(); w.advance(10_000); w.hint.reset(); expect(w.seen).toEqual(['hold', 'none']); expect(w.pending.size).toBe(0);
    w.advance(60_000); expect(w.seen).toEqual(['hold', 'none']);
    w.hint.playing(); w.advance(SCAN_STILL_NOTHING_MS); expect(w.seen).toEqual(['hold', 'none', 'hold', 'still']);
    w.hint.reset(); expect(w.seen.at(-1)).toBe('none'); expect(w.pending.size).toBe(0);
  });
});
