import { describe, expect, it } from 'vitest';
import { fakeEnv } from '../../../test/fakes/runtime-fakes';
import { fakeClock } from '../../../test/fake-signer';
import { createScheduler, type SchedulerTask, TICK_MS, type Trigger } from './scheduler';

// Spec 03 §3 (triggers, "never stack", a refusal retried only when asked) and 02 §2 (retries), in isolation from the runtime.

const flush = async (): Promise<void> => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

function setup(env = fakeEnv()) {
  const clock = fakeClock();
  const s = createScheduler({ clock, timers: clock, env, onError: (e) => errors.push(e) });
  const errors: unknown[] = [];
  return { clock, env, s, errors };
}

/** A task whose run is held until the test releases it, and which logs the trigger of every run. */
function gated(id: string) {
  const runs: Trigger[] = [];
  const open: ((r: Awaited<ReturnType<SchedulerTask['run']>>) => void)[] = [];
  const task: SchedulerTask = {
    id,
    run: (ctx) => {
      runs.push(ctx.trigger);
      return new Promise((resolve) => open.push(resolve));
    },
  };
  return { task, runs, release: (r: Awaited<ReturnType<SchedulerTask['run']>> = { waiting: [] }) => open.shift()?.(r) };
}

describe('scheduler triggers (spec 03 §3)', () => {
  it('runs on open, on visible, online and focus, and every 30 s while visible, and not while hidden', async () => {
    const { s, env, clock } = setup();
    const runs: Trigger[] = [];
    s.register({ id: 'a', run: async (c) => (runs.push(c.trigger), { waiting: [] }) });
    s.trigger('open');
    await s.settled();
    await clock.advance(TICK_MS);
    await s.settled();
    env.emit('focus');
    await s.settled();
    env.emit('online');
    await s.settled();
    env.set({ visible: false });
    await clock.advance(TICK_MS * 3);
    await s.settled();
    const hiddenRuns = runs.length;
    env.set({ visible: true });
    await s.settled();
    await clock.advance(TICK_MS);
    await s.settled();
    expect(runs).toEqual(['open', 'tick', 'focus', 'online', 'visible', 'tick']);
    expect(hiddenRuns).toBe(4);
    s.stop();
  });

  it('a lane trigger that arrives during a round never hides the reason for the next one', async () => {
    const { s } = setup();
    const a = gated('a');
    s.register(a.task);
    s.trigger('open');
    await flush();
    s.trigger('tick');
    s.trigger('lane');
    a.release();
    await flush();
    expect(a.runs).toEqual(['open', 'tick']);
    a.release();
    await flush();
    s.trigger('lane');
    await flush();
    expect(a.runs).toEqual(['open', 'tick', 'lane']); // alone it is a round of its own
    a.release();
    await s.settled();
  });

  it('a change that arrives during a round never hides an outside event for the next one either (03 §3: only an outside event asks a quiet step again)', async () => {
    const { s } = setup();
    const a = gated('a');
    s.register(a.task);
    s.trigger('open');
    await flush();
    s.trigger('tick');
    s.trigger('change');
    s.trigger('lane');
    a.release();
    await flush();
    expect(a.runs).toEqual(['open', 'tick']);
    s.trigger('change');
    s.trigger('focus');
    a.release();
    await flush();
    expect(a.runs).toEqual(['open', 'tick', 'focus']);
    s.trigger('lane');
    s.trigger('change');
    a.release();
    await flush();
    expect(a.runs).toEqual(['open', 'tick', 'focus', 'lane']); // neither is an outside event: the round is one of them
    a.release();
    await s.settled();
  });

  it('never stacks: triggers during a round merge into one more round, and tasks run one at a time', async () => {
    const { s } = setup();
    const a = gated('a');
    const b = gated('b');
    s.register(a.task);
    s.register(b.task);
    s.trigger('open');
    await flush();
    for (let i = 0; i < 20; i++) s.trigger('focus');
    await flush();
    expect(a.runs).toEqual(['open']);
    expect(b.runs).toEqual([]); // b waits for a: one request on the signer at a time
    expect(s.state()).toMatchObject({ busy: true, current: 'a' });
    a.release();
    await flush();
    expect(b.runs).toEqual(['open']);
    b.release();
    await flush();
    // The twenty triggers made exactly one further round.
    expect(a.runs).toEqual(['open', 'focus']);
    a.release();
    await flush();
    b.release();
    await s.settled();
    expect(a.runs).toHaveLength(2);
    expect(b.runs).toHaveLength(2);
    expect(s.state().busy).toBe(false);
    s.stop();
  });

  it('runs a lower priority first', async () => {
    const { s } = setup();
    const order: string[] = [];
    const t = (id: string, priority: number): SchedulerTask => ({ id, priority, run: async () => (order.push(id), { waiting: [] }) });
    s.register(t('batch', 10));
    s.register(t('signer', -10));
    s.register(t('pending', 0));
    s.trigger('open');
    await s.settled();
    expect(order).toEqual(['signer', 'pending', 'batch']);
    s.stop();
  });
});

describe('the waiting state (spec 03 §3, 14 §3)', () => {
  it('is observable, keeps when a task started waiting, and clears when it stops', async () => {
    const { s, clock } = setup();
    let result: 'wait' | 'ok' = 'wait';
    s.register({ id: 'batch', run: async () => (result === 'wait' ? { waiting: [{ what: 'batch', reason: 'signer-asleep' }] } : { waiting: [] }) });
    const seen: number[] = [];
    s.subscribe((st) => seen.push(st.waiting.length));
    s.trigger('open');
    await s.settled();
    const since = clock.nowSeconds();
    expect(s.state().waiting).toEqual([{ what: 'batch', reason: 'signer-asleep', since }]);
    await clock.advance(60_000);
    s.trigger('focus');
    await s.settled();
    // Still waiting: the start time stays at the first round.
    expect(s.state().waiting[0]!.since).toBe(since);
    result = 'ok';
    s.trigger('focus');
    await s.settled();
    expect(s.state().waiting).toEqual([]);
    expect(seen).toContain(1);
    expect(seen.at(-1)).toBe(0);
    s.stop();
  });

  it('unblock lets one blocked task run again on an ordinary trigger, and leaves every other refusal alone', async () => {
    const { s } = setup();
    const runs: Record<string, number> = { named: 0, other: 0 };
    const refusing = (id: string): SchedulerTask => ({ id, run: async () => { runs[id]!++; return { waiting: [{ what: id, reason: 'signer-refused' }], blocked: true }; } });
    s.register(refusing('named'));
    s.register(refusing('other'));
    s.trigger('open');
    await s.settled();
    expect(runs).toEqual({ named: 1, other: 1 });
    s.trigger('change');
    await s.settled();
    expect(runs).toEqual({ named: 1, other: 1 });
    s.unblock('named');
    s.trigger('change');
    await s.settled();
    expect(runs).toEqual({ named: 2, other: 1 });
    s.stop();
  });

  it('reports offline from the environment', async () => {
    const { s, env } = setup(fakeEnv({ online: false }));
    expect(s.state().offline).toBe(true);
    env.set({ online: true });
    await s.settled();
    expect(s.state().offline).toBe(false);
    s.stop();
  });

  it('does not retry a blocked task until the person asks (a refusal is shown once)', async () => {
    const { s } = setup();
    let runs = 0;
    s.register({ id: 'batch', run: async () => (runs++, { waiting: [{ what: 'batch', reason: 'signer-refused' }], blocked: true }) });
    s.trigger('open');
    await s.settled();
    s.trigger('focus');
    await s.settled();
    s.trigger('tick');
    await s.settled();
    expect(runs).toBe(1);
    s.trigger('manual');
    await s.settled();
    expect(runs).toBe(2);
    s.stop();
  });

  it('forgets a one-shot task when it is done, and reports a throwing task without stopping the round', async () => {
    const { s, errors } = setup();
    let tries = 0;
    s.register({ id: 'once', run: async () => (++tries < 3 ? { waiting: [{ what: 'once', reason: 'signer-asleep' }] } : { waiting: [], done: true }) });
    s.register({ id: 'bad', priority: -1, run: () => Promise.reject(new Error('boom')) });
    let after = 0;
    s.register({ id: 'after', priority: 5, run: async () => (after++, { waiting: [] }) });
    for (let i = 0; i < 4; i++) {
      s.trigger('focus');
      await s.settled();
    }
    expect(tries).toBe(3);
    expect(after).toBe(4);
    expect(errors).toHaveLength(4);
    expect(s.state().waiting).toEqual([]);
    s.stop();
  });

  it('stop ends the timers and the listeners', async () => {
    const { s, env, clock } = setup();
    let runs = 0;
    s.register({ id: 'a', run: async () => (runs++, { waiting: [] }) });
    s.stop();
    env.emit('focus');
    await clock.advance(TICK_MS * 4);
    s.trigger('open');
    await flush();
    expect(runs).toBe(0);
    expect(env.listeners()).toBe(0);
  });
});
