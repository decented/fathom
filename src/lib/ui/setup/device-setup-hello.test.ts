import { describe, expect, it, vi } from 'vitest';
import { createHelloSend } from './device-setup-hello.svelte';

// The pending screen gates Receive (and the send-again button) on `pending`. It must hold through the 250 ms between busy retries, or a press in the gap is lost when the next try disables it again.
const busy = { kind: 'refused', reason: 'busy' };
function harness(results: Array<{ kind: string; reason?: string } | Error>, open = true) {
  const waits: Array<{ ms: number; run: () => void; cancelled: boolean }> = [];
  const timers = { schedule: (ms: number, run: () => void) => { const wait = { ms, run, cancelled: false }; waits.push(wait); return () => { wait.cancelled = true; }; } };
  const transferHello = vi.fn(async () => { const next = results.shift() ?? { kind: 'sent' }; if (next instanceof Error) throw next; return next; });
  const controller = { transferHello, initialState: open ? { dialogue: {} } : null, state: { phase: 'initial' } };
  const hello = createHelloSend(() => ({ controller: controller as never, profile: 'p', reservation: 'r', timers: timers as never }));
  const fire = async (): Promise<void> => { const wait = waits.at(-1)!; wait.run(); await Promise.resolve(); await Promise.resolve(); };
  return { hello, waits, transferHello, fire };
}

describe('the hello send on the pending screen', () => {
  it('stays pending through the 250 ms gap between busy retries, so Receive is not enabled there', async () => {
    const h = harness([busy, busy, { kind: 'sent' }]);
    await h.hello.send(20);
    expect(h.waits).toHaveLength(1); expect(h.waits[0]!.ms).toBe(250);
    expect(h.hello.busy).toBe(false); expect(h.hello.pending).toBe(true);
    await h.fire();
    expect(h.waits).toHaveLength(2); expect(h.hello.pending).toBe(true);
    await h.fire();
    expect(h.transferHello).toHaveBeenCalledTimes(3);
    expect(h.hello.pending).toBe(false); expect(h.hello.failed).toBe(false);
  });
  it('is not pending once the last retry gives up, and the failure shows with Receive enabled', async () => {
    const h = harness([busy, busy, busy]);
    await h.hello.send(2);
    expect(h.hello.pending).toBe(true);
    await h.fire();
    expect(h.transferHello).toHaveBeenCalledTimes(2); expect(h.waits).toHaveLength(1);
    expect(h.hello.pending).toBe(false); expect(h.hello.busy).toBe(false); expect(h.hello.failed).toBe(true);
  });
  it('is not pending after a send that throws, or one refused for another reason', async () => {
    const threw = harness([new Error('away')]); await threw.hello.send(20); expect(threw.hello.pending).toBe(false); expect(threw.hello.failed).toBe(true);
    const other = harness([{ kind: 'refused', reason: 'cancelled' }]); await other.hello.send(20); expect(other.hello.pending).toBe(false); expect(other.hello.failed).toBe(false);
  });
  it('gives up when the words are gone, and when the screen closes in a gap clears pending and cancels the wait', async () => {
    const gone = harness([busy], false); await gone.hello.send(20); expect(gone.waits).toHaveLength(0); expect(gone.hello.pending).toBe(false);
    const h = harness([busy, busy]);
    await h.hello.send(20); expect(h.hello.pending).toBe(true);
    h.hello.stop();
    expect(h.waits[0]!.cancelled).toBe(true); expect(h.hello.pending).toBe(false);
    await h.fire(); expect(h.transferHello).toHaveBeenCalledTimes(1); expect(h.hello.pending).toBe(false);
  });
  it('closing while a try is in flight leaves no retry and nothing pending', async () => {
    let release = (): void => {};
    const h = harness([]); h.transferHello.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(busy); }));
    const sending = h.hello.send(20); expect(h.hello.pending).toBe(true);
    h.hello.stop(); release(); await sending;
    expect(h.waits).toHaveLength(0); expect(h.hello.pending).toBe(false);
  });
});
