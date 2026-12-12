import type { Clock } from '../../views';

// The device's "now" and zone for the Plan views (spec 14 §2: views take the clock as a parameter; this is the one place that reads it).

/** The clock, rounded down to the minute so a view derived from it is not recomputed more often than it can change. */
export function deviceClock(): Clock {
  return { nowSec: Math.floor(Date.now() / 60_000) * 60, tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' };
}
