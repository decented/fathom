import type { Clock } from '../../core/ports';

/** What this device's clock says of a set-up code whose words are on the screen: still in its 10 minutes, past them, or not to be trusted (it went backwards, or can't be read). */
export type CodeTime = 'live' | 'ran-out' | 'clock';
/** One screen's look at the clock, once a second. It never trusts a reading earlier than one it has had (02 §3). */
export function createCodeClock(clock: Clock): { read(expiresAt: number): CodeTime } {
  let highWater: number | null = null;
  return { read(expiresAt) {
    let now: number; try { now = clock.nowSeconds(); } catch { return 'clock'; }
    if (!Number.isSafeInteger(now) || highWater !== null && now < highWater) return 'clock';
    if (now >= expiresAt) return 'ran-out';
    highWater = now; return 'live';
  } };
}
