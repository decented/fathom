/**
 * One queue for every call to the native reminder alarms in this page (spec 14 §4): hand-overs of any session, `clear`, and the start-up sweep run in the order they were asked,
 * so a late call of an old session can never land after a newer list, and a forgotten profile's `clear` is never overtaken by a hand-over still in line.
 *
 * Each call gets {@link NATIVE_CALL_TIMEOUT_MS} from the moment it starts. A call that has not settled by then fails for its caller and the queue moves on, so one stuck native call (a stuck worker or
 * storage) cannot hold up a removal or any later hand-over for the rest of the page's life. Order still holds, because the native side runs its calls first in, first out; a call that settles after
 * its timeout is ignored.
 *
 * The timer comes in through a port (this layer reaches for no runtime globals): the Android platform module hands it over when it loads. Without one (the app's own unit tests) calls are not timed.
 */
import type { Timers } from './runtime-ports';

let tail: Promise<unknown> = Promise.resolve();
let timers: Timers | null = null;
let startGate: (() => Promise<unknown>) | null = null;

/** Sets the timers the queue's per-call timeout runs on; `null` turns the timeout off. */
export function useNativeReminderTimers(next: Timers | null): void { timers = next; }
/**
 * Sets the gate for the page's first call: a native call that settles once the native worker has got past its start-up registration (the plugin's `load` queues that ahead of every call of the page).
 * The first call waits for it, at most {@link NATIVE_START_WAIT_MS}, before it starts and before its own ten seconds begin, so the time it spends queued behind the registration is not counted against it.
 * The gate is used once; a gate that fails or throws holds nothing up. `null` removes it.
 */
export function useNativeReminderStart(next: (() => Promise<unknown>) | null): void { startGate = next; }

export const NATIVE_CALL_TIMEOUT_MS = 10_000;
/** The longest the first call waits for the native side to reach it past the start-up registration; after that it starts anyway and gets its own {@link NATIVE_CALL_TIMEOUT_MS}. */
export const NATIVE_START_WAIT_MS = 30_000;

/** What a caller sees when its native call did not settle in time. */
export class NativeReminderTimeout extends Error {
  constructor() { super('The native reminder call did not finish in time'); this.name = 'NativeReminderTimeout'; }
}

/** Runs `work` after everything queued before it, whether that succeeded, failed or timed out. The returned promise carries `work`'s own result or failure, or a {@link NativeReminderTimeout}. */
export function serialNativeReminderWork<T>(work: () => Promise<T>): Promise<T> {
  const waitForStart = (): Promise<void> => {
    const gate = startGate; startGate = null;
    if (!gate) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const cancel = timers ? timers.schedule(NATIVE_START_WAIT_MS, resolve) : () => undefined;
      const done = (): void => { cancel(); resolve(); };
      try { gate().then(done, done); } catch { done(); }
    });
  };
  const guarded = async (): Promise<T> => { await waitForStart(); return timed(); };
  const timed = (): Promise<T> => new Promise<T>((resolve, reject) => {
    const cancel = timers ? timers.schedule(NATIVE_CALL_TIMEOUT_MS, () => reject(new NativeReminderTimeout())) : () => undefined;
    const settle = <V>(done: (value: V) => void) => (value: V) => { cancel(); done(value); };
    try { work().then(settle(resolve), settle(reject)); } catch (error) { settle(reject)(error); }
  });
  const run = tail.then(guarded, guarded);
  tail = run.then(() => undefined, () => undefined);
  return run;
}

/** Resolves once everything queued so far has finished. */
export const settledNativeReminderWork = (): Promise<void> => tail.then(() => undefined);
