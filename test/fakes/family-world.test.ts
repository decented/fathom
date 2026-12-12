import { setImmediate } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { until } from './family-world';

it('waits for actual asynchronous readiness beyond a fixed promise-poll count', async () => {
  let ready = false;
  const physical = (async () => { for (let turn = 0; turn < 250; turn++) await setImmediate(); ready = true; })();
  try { await until(() => ready, 'actual asynchronous fixture readiness'); expect(ready).toBe(true); }
  finally { await physical; }
});
