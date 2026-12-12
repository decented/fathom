import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HIDDEN_LIMIT_SECONDS, watchHidden } from './hidden-pause';

function world(initial: 'visible' | 'hidden' = 'visible', limit: { limited?: () => boolean; ends?: () => boolean } = {}) {
  const doc = Object.assign(new EventTarget(), { visibilityState: initial as DocumentVisibilityState });
  let now = 1000; const scheduled: { ms: number; fn: () => void; cancelled: boolean }[] = []; const log: string[] = [];
  const ports = { document: doc as never, clock: { nowSeconds: () => { if (now < 0) throw new Error('no clock'); return now; } },
    timers: { schedule(ms: number, fn: () => void) { const item = { ms, fn, cancelled: false }; scheduled.push(item); return () => { item.cancelled = true; }; } } };
  const watch = watchHidden(ports, { paused: (hidden) => log.push(hidden ? 'paused' : 'resumed'), ended: () => { if (limit.ends && !limit.ends()) return false; log.push('ended'); return true; }, ...(limit.limited ? { limited: limit.limited } : {}) });
  const set = (state: DocumentVisibilityState): void => { doc.visibilityState = state; doc.dispatchEvent(new Event('visibilitychange')); };
  return { set, log, scheduled, stop: watch.stop, arm: watch.arm, at: (value: number) => { now = value; } };
}

describe('a set-up screen while its page is hidden (02 §3)', () => {
  it('pauses when hidden and carries on when back within two minutes, and nothing ends', () => {
    const w = world();
    w.set('hidden'); expect(w.log).toEqual(['paused']);
    expect(w.scheduled[0]!.ms).toBe(HIDDEN_LIMIT_SECONDS * 1000);
    w.at(1000 + HIDDEN_LIMIT_SECONDS); w.set('visible');
    expect(w.log).toEqual(['paused', 'resumed']);
    expect(w.scheduled[0]!.cancelled).toBe(true);
  });
  it('ends when the time passes while still hidden', () => {
    const w = world();
    w.set('hidden'); w.scheduled[0]!.fn();
    expect(w.log).toEqual(['paused', 'ended']);
    w.at(5000); w.set('visible');
    expect(w.log).toEqual(['paused', 'ended', 'resumed']);
  });
  it('the clock decides on return, since background timers may not have run', () => {
    const w = world();
    w.set('hidden'); w.at(1000 + HIDDEN_LIMIT_SECONDS + 1); w.set('visible');
    expect(w.log).toEqual(['paused', 'ended', 'resumed']);
  });
  it('a clock that went backwards or cannot be read counts as too long', () => {
    for (const value of [999, -1]) {
      const w = world();
      w.set('hidden'); w.at(value); w.set('visible');
      expect(w.log).toEqual(['paused', 'ended', 'resumed']);
    }
  });
  it('a screen that opens hidden starts paused, and each time away has its own two minutes', () => {
    const w = world('hidden');
    expect(w.log).toEqual(['paused']);
    w.at(1100); w.set('visible');
    w.at(2000); w.set('hidden'); w.at(2100); w.set('visible');
    expect(w.log).toEqual(['paused', 'resumed', 'paused', 'resumed']);
  });
  it('stops watching when stopped, and a timer that fires after the page came back does nothing', () => {
    const w = world();
    w.set('hidden'); w.set('visible'); w.scheduled[0]!.fn();
    expect(w.log).toEqual(['paused', 'resumed']);
    w.stop(); w.set('hidden');
    expect(w.log).toEqual(['paused', 'resumed']);
  });
});

describe('the sign-in step is not limited (02 §3)', () => {
  it('sequence A: a pause in sign-in outlasts the window; the words then have their own limit, and past it the step ends', () => {
    let words = false; const w = world('visible', { limited: () => words, ends: () => words });
    w.set('hidden'); expect(w.scheduled).toHaveLength(0);
    // Hidden past two minutes in sign-in: nothing is running and nothing ended.
    w.at(1000 + HIDDEN_LIMIT_SECONDS + 500); w.arm(); expect(w.scheduled).toHaveLength(0); w.set('visible');
    expect(w.log).toEqual(['paused', 'resumed']);
    // Sign-in finishes, the words show, and the person hides again for too long.
    words = true; w.arm(); expect(w.scheduled).toHaveLength(0);
    w.at(5000); w.set('hidden'); expect(w.scheduled).toHaveLength(1);
    w.at(5000 + HIDDEN_LIMIT_SECONDS + 1); w.set('visible');
    expect(w.log).toEqual(['paused', 'resumed', 'paused', 'ended', 'resumed']);
  });
  it('sequence A, by the timer: past the limit while still hidden it ends, and only once', () => {
    let words = false; const w = world('visible', { limited: () => words, ends: () => words });
    w.set('hidden'); w.at(1500); words = true; w.arm(); w.arm(); expect(w.scheduled).toHaveLength(1);
    w.scheduled[0]!.fn(); w.scheduled[0]!.fn();
    expect(w.log).toEqual(['paused', 'ended']);
  });
  it('sequence B: approved at 1:50, so the words are 10 seconds old at 2:00 and the step carries on', () => {
    let words = false; const w = world('visible', { limited: () => words, ends: () => words });
    w.set('hidden'); w.at(1000 + 110); words = true; w.arm();
    expect(w.scheduled[0]!.ms).toBe(HIDDEN_LIMIT_SECONDS * 1000);
    w.at(1000 + 120); w.set('visible');
    expect(w.log).toEqual(['paused', 'resumed']); expect(w.scheduled[0]!.cancelled).toBe(true);
  });
  it('sequence B, still hidden: the limit runs from when the words appeared, not from the hide', () => {
    let words = false; const w = world('visible', { limited: () => words, ends: () => words });
    w.set('hidden'); w.at(1000 + 110); words = true; w.arm();
    w.at(1110 + HIDDEN_LIMIT_SECONDS); w.set('visible');
    expect(w.log).toEqual(['paused', 'resumed']);
    w.at(3000); w.set('hidden'); w.at(3000 + HIDDEN_LIMIT_SECONDS + 1); w.set('visible');
    expect(w.log).toEqual(['paused', 'resumed', 'paused', 'ended', 'resumed']);
  });
  it('a limit that does not end leaves it watching: what comes next can still end', () => {
    let ends = false, limited = true; const w = world('visible', { limited: () => limited, ends: () => ends });
    w.set('hidden'); w.scheduled[0]!.fn(); expect(w.log).toEqual(['paused']);
    w.arm(); expect(w.scheduled).toHaveLength(2);
    limited = true; ends = true; w.scheduled[1]!.fn();
    expect(w.log).toEqual(['paused', 'ended']);
  });
  it('a screen that says it did not end (a finished send) is not told it ended, then or on return', () => {
    const w = world('visible', { ends: () => false });
    w.set('hidden'); w.scheduled[0]!.fn(); w.at(9000); w.set('visible');
    expect(w.log).toEqual(['paused', 'resumed']);
  });
});

describe('a child session is not paused (15 §3, tested in child-profile.test.ts)', () => {
  it('it still ends at once when hidden', () => {
    expect(readFileSync(new URL('../../app/child-profile.ts', import.meta.url), 'utf8')).not.toContain('hidden-pause');
    expect(readFileSync(new URL('../../app/child-profile.ts', import.meta.url), 'utf8')).toMatch(/if \(e === 'hidden'\) ctl\.abort\(\);/);
  });
});
