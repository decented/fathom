import { describe, expect, it } from 'vitest';
import { EVENTS, finishAfter, FLOWS, wayOn } from '../../../test/fakes/child-world';

// Every flow that makes or removes a child's profile (spec 01 §5, 02 §4, 15 §3), stopped after each step it saves, opened again and finished. Each time: nothing Sam wrote is gone without
// having been named, the guardian has a way on, and Sam can save.

describe.each(Object.entries(FLOWS))('%s', (_name, flow) => {
  it('stopped after any step it saves, it finishes with nothing lost unnamed, a way on, and Sam able to save', async () => {
    const points: string[] = [], clean = await flow.world();
    const run = await flow.begin(clean);
    clean.w.control.checkpoint = (at) => { if (!points.includes(at)) points.push(at); };
    expect(await clean.untilDone(run)).toEqual({ status: 'done' });
    clean.w.control.checkpoint = null;
    await wayOn(clean); clean.nothingLostUnnamed(); await clean.s.close();
    expect(points.length).toBeGreaterThan(5);
    for (const point of points) {
      const c = await flow.world(), go = await flow.begin(c);
      await c.stopAt(point, go);
      await c.reopen();
      try {
        // Sam uses what is still here before the guardian comes back to it; one that is only half made may not take it yet.
        for (const row of await c.rows()) await c.write(row, 'in between');
        expect(await c.untilDone(go)).toEqual({ status: 'done' });
        await wayOn(c); c.nothingLostUnnamed();
      } catch (e) {
        throw new Error(`stopped at ${point}: ${(e as Error).message}`, { cause: e });
      }
      await c.s.close();
    }
  }, 400_000);
});

// The same, with another of the guardian's devices changing the record at that moment (01 §3): Sam lost, added there, or back as an older version had them.
describe.each(Object.entries(FLOWS))('%s, and meanwhile', (_name, flow) => {
  it.each(Object.entries(EVENTS))('%s, after any step it saves: nothing is lost unnamed, there is a way on, Sam can save, and nothing is left under way', async (_event, happens) => {
    const points: string[] = [], clean = await flow.world(), run = await flow.begin(clean);
    clean.w.control.checkpoint = (at) => { if (at.startsWith('after-persist:') && !points.includes(at)) points.push(at); };
    expect(await clean.untilDone(run)).toEqual({ status: 'done' });
    await clean.s.close();
    expect(points.length).toBeGreaterThan(1);
    const wrong: string[] = [];
    for (const point of [...points, 'its end']) {
      const c = await flow.world(), go = await flow.begin(c);
      if (point === 'its end') expect(await c.untilDone(go)).toEqual({ status: 'done' });
      else await c.stopAt(point, go);
      await c.reopen();
      try {
        c.nothingLostUnnamed();
        await happens(c);
        for (const row of await c.rows()) await c.write(row, 'in between');
        await finishAfter(c, go);
        await wayOn(c, 'any'); c.nothingLostUnnamed();
      } catch (e) {
        wrong.push(`${point}: ${(e as Error).message.split('\n').slice(0, 9).join(' ')}`);
      }
      await c.s.close();
    }
    expect(wrong).toEqual([]);
  }, 400_000);
});
