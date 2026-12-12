import { onDestroy } from 'svelte';
import type { Clock } from '../../views';
import { shell } from '../shell/shell.svelte';
import { deviceClock } from './browser';

// The Plan screens' clock (spec 14 §2: views take the clock as a parameter), refreshed once a minute through the runtime's timers, so
// "overdue" and "today" are right past midnight on a screen left open. Call while a component initialises.

const MINUTE_MS = 60_000;

export interface LiveClock {
  readonly value: Clock;
}

export function liveClock(): LiveClock {
  let value = $state(deviceClock());
  let cancel: () => void = () => undefined;
  let stopped = false;
  const arm = (): void => {
    // Aim at the next minute boundary, since `deviceClock` rounds down to the minute.
    const wait = MINUTE_MS - (Date.now() % MINUTE_MS) + 50;
    cancel = shell.after(wait, () => {
      if (stopped) return;
      value = deviceClock();
      arm();
    });
  };
  arm();
  onDestroy(() => {
    stopped = true;
    cancel();
  });
  return {
    get value() {
      return value;
    },
  };
}
