import { describe, expect, it } from 'vitest';
import { createScanNotice, SCAN_NOTICE_QUIET_MS, SCAN_NOTICE_SHOWN_MS } from './scan-notice';

/** A clock the test moves by hand (spec 16 §1: no real timers in tests). */
function world() {
  let now = 0, next = 0; const pending = new Map<number, { at: number; fn: () => void }>(), seen: boolean[] = [];
  const timers = { schedule(ms: number, fn: () => void) { const id = next++; pending.set(id, { at: now + ms, fn }); return () => { pending.delete(id); }; } };
  const advance = (ms: number): void => { now += ms; for (const [id, timer] of [...pending].sort((a, b) => a[1].at - b[1].at)) if (timer.at <= now) { pending.delete(id); timer.fn(); } };
  return { notice: createScanNotice(timers, visible => seen.push(visible)), advance, seen, pending };
}

describe('the line about a code the scan cannot use', () => {
  it('shows once when a code comes into view and clears by itself', () => {
    const w = world();
    w.advance(60_000); expect(w.seen).toEqual([]);
    w.notice.notify(); expect(w.seen).toEqual([true]);
    w.advance(SCAN_NOTICE_SHOWN_MS - 1); expect(w.seen).toEqual([true]);
    w.advance(1); expect(w.seen).toEqual([true, false]);
  });
  it('says nothing more while it is up, and nothing for a moment after it goes', () => {
    const w = world();
    w.notice.notify(); w.advance(1_000); w.notice.notify(); w.notice.notify(); expect(w.seen).toEqual([true]);
    w.advance(SCAN_NOTICE_SHOWN_MS); expect(w.seen).toEqual([true, false]);
    w.notice.notify(); expect(w.seen).toEqual([true, false]);
    w.advance(SCAN_NOTICE_QUIET_MS); w.notice.notify(); expect(w.seen).toEqual([true, false, true]);
  });
  it('a code that flickers in and out of view for a minute is shown a few times at most, never once a frame', () => {
    const w = world();
    for (let t = 0; t < 60_000; t += 200) { w.notice.notify(); w.advance(200); }
    expect(w.seen.filter(Boolean).length).toBeLessThanOrEqual(5);
  });
  it('clear removes the line and every timer, and the next scan starts afresh', () => {
    const w = world();
    w.notice.notify(); w.advance(1_000); w.notice.clear(); expect(w.seen).toEqual([true, false]); expect(w.pending.size).toBe(0);
    w.advance(60_000); expect(w.seen).toEqual([true, false]);
    w.notice.notify(); expect(w.seen).toEqual([true, false, true]);
    w.advance(SCAN_NOTICE_SHOWN_MS); w.notice.clear(); expect(w.pending.size).toBe(0); w.notice.notify(); expect(w.seen.at(-1)).toBe(true);
    w.notice.clear(); expect(w.pending.size).toBe(0);
  });
});
