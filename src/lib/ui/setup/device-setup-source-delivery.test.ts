import { describe, afterEach, expect, it, vi } from 'vitest';
import { nativeSourceFixture } from '../../../../test/fixtures/device-setup-native-source';
import { createDeviceSetupSourceDelivery, heldMessage, removalPending } from './device-setup-source-delivery.svelte';
import { DeviceSetupSourceTransferHeld, type DeviceSetupSourceTransferPorts } from '../../app/device-setup-source-transfer';
const cleanup: (() => void | Promise<void>)[] = [], unblock: (() => void)[] = [];
afterEach(async () => { for (const release of unblock.splice(0)) release(); vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), error => ({ error }));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function fixture(send: DeviceSetupSourceTransferPorts['send'] = async () => {}) {
  const h = await nativeSourceFixture(cleanup), abort = new AbortController(), ports = { open: h.openReader, clock: h.clock, send };
  const opened = vi.spyOn(h.factory, 'open');
  const controller = createDeviceSetupSourceDelivery(ports, h.bound.fact, abort.signal); cleanup.push(() => controller.close().catch(() => {}));
  return { ...h, abort, ports, controller, opened };
}
it('source delivery constructor is inert and fixes its native factory callback and exact selected fact before later host retarget', async () => {
  const send = vi.fn<DeviceSetupSourceTransferPorts['send']>(async () => {}), replacement = vi.fn(async () => {}), h = await fixture(send), opened = h.opened;
  expect(opened).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
  h.ports.open = async () => { throw Error('retargeted native factory'); }; h.ports.send = replacement;
  expect(await outcome(h.controller.send())).toMatchObject({ value: { kind: 'finished', delivery: 'unverified', fact: h.bound.fact } });
  expect(send).toHaveBeenCalledOnce(); expect(send.mock.calls[0]![0].wires).toEqual(h.expected.wires); expect(replacement).not.toHaveBeenCalled();
  expect(h.controller.state).toMatchObject({ phase: 'finished', known: { dispatched: true, settled: true, fulfilled: true } });
});
it('source delivery denies caller fact backend wire and endpoint selectors before getters or actual native opening', async () => {
  const send = vi.fn(async () => {}), h = await fixture(send), getter = vi.fn(), opened = vi.spyOn(h.factory, 'open');
  for (const name of ['fact', 'backend', 'wire', 'endpoint']) expect(await outcome(h.controller.send(Object.defineProperty({}, name, { enumerable: true, get: getter })))).toHaveProperty('error');
  expect(getter).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
});
it('source delivery constructor refuses accessor and extra backend authority without evaluating them', async () => {
  const h = await fixture(), getter = vi.fn(), opened = vi.spyOn(h.factory, 'open');
  expect(() => createDeviceSetupSourceDelivery({ ...h.ports, get send() { return getter(); } }, h.bound.fact, h.abort.signal)).toThrowError();
  expect(() => createDeviceSetupSourceDelivery({ ...h.ports, get endpoint() { return getter(); } } as never, h.bound.fact, h.abort.signal)).toThrowError();
  expect(getter).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled();
});
it('source delivery closed admission refuses before any command cancellation getter or native open', async () => {
  const h = await fixture(), getter = vi.fn(), opened = vi.spyOn(h.factory, 'open'); await h.controller.close();
  expect(await h.controller.send({ get signal() { return getter(); } })).toEqual({ kind: 'refused', reason: 'closed' }); expect(getter).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled();
});
it('source delivery reserves busy admission while its actual producer is pending without inspecting another command', async () => {
  const entered = deferred(), release = deferred(); unblock.push(release.resolve); const h = await fixture(async () => { entered.resolve(); await release.promise; }), getter = vi.fn();
  const first = outcome(h.controller.send()); await Promise.race([entered.promise, first.then(() => { throw Error('actual producer did not enter'); })]);
  try { expect(await h.controller.send({ get signal() { return getter(); } })).toEqual({ kind: 'refused', reason: 'busy' }); expect(getter).not.toHaveBeenCalled(); }
  finally { release.resolve(); }
  expect(await first).toMatchObject({ value: { kind: 'finished' } });
});
it('source delivery obeys genuine preaborted command cancellation before actual native opening', async () => {
  const h = await fixture(), child = new AbortController(), opened = vi.spyOn(h.factory, 'open'); child.abort();
  expect(await outcome(h.controller.send({ signal: child.signal }))).toMatchObject({ error: { cause: { name: 'AbortError' }, known: { dispatched: false } } }); expect(opened).not.toHaveBeenCalled(); expect(h.controller.state.result).toBeNull();
});
it('source delivery synthetic parent abort events do not cancel its actual native proof or physical producer', async () => {
  const h = await fixture(); h.abort.signal.dispatchEvent(new Event('abort'));
  expect(await outcome(h.controller.send())).toMatchObject({ value: { kind: 'finished', delivery: 'unverified' } });
});
it.each([false, null, 0, undefined])('source delivery preserves actual producer first falsy failure %s and known local effects without successful data', async cause => {
  const h = await fixture(async () => { throw cause; });
  expect(await outcome(h.controller.send())).toMatchObject({ error: { cause, known: { dispatched: true, settled: true, fulfilled: false } } });
  expect(h.controller.state).toMatchObject({ phase: 'held', result: null, known: { dispatched: true, settled: true, fulfilled: false } }); await h.controller.close();
});
it('source delivery cached close hides successful data and owns a late real producer after parent cancellation', async () => {
  const entered = deferred(), release = deferred(); unblock.push(release.resolve); let reentrant: Promise<void> | null = null;
  const h = await fixture(async input => { input.signal.addEventListener('abort', () => { reentrant = h.controller.close(); }, { once: true }); entered.resolve(); await release.promise; });
  const result = outcome(h.controller.send()); await Promise.race([entered.promise, result.then(() => { throw Error('actual producer did not enter'); })]);
  h.abort.abort(); const closing = h.controller.close(); let done = false; void closing.then(() => { done = true; }, () => { done = true; });
  try { expect(reentrant).toBe(closing); expect(h.controller.close()).toBe(closing); expect(h.controller.state.result).toBeNull(); await tick(); expect(done).toBe(false); }
  finally { release.resolve(); }
  expect(await result).toMatchObject({ error: { cause: { name: 'AbortError' }, known: { dispatched: true, settled: true, fulfilled: true } } }); await closing;
  expect(h.controller.state).toMatchObject({ phase: 'closed', result: null, known: { dispatched: true, settled: true, fulfilled: true } });
});
it('source delivery successful ciphertext data expires synchronously when its owner closes', async () => {
  const h = await fixture(); expect(await h.controller.send()).toMatchObject({ kind: 'finished' }); const closing = h.controller.close(); expect(h.controller.state.result).toBeNull(); await closing;
});

it.each(['parent', 'command'] as const)('source delivery final Promise handoff denies %s cancellation after actual success publication and native retirement', async kind => {
  const h = await nativeSourceFixture(cleanup), abort = new AbortController(), lifetime = kind === 'parent' ? abort : new AbortController(); let retired = 0, scheduled = false;
  const open: DeviceSetupSourceTransferPorts['open'] = async input => {
    const actual = await h.openReader(input);
    return Object.freeze({ readDeviceSetupSourcePacket: actual.readDeviceSetupSourcePacket,
      async close() { await actual.close(); retired++; } });
  };
  const controller = createDeviceSetupSourceDelivery({ open, clock: h.clock, send: async () => {} }, h.bound.fact, lifetime.signal); cleanup.push(() => controller.close().catch(() => {}));
  // Observe only the real immutable state publication. Delegate Object.freeze
  // unchanged and schedule a genuine parent abort; no proof/result is supplied.
  const freeze = Object.freeze;
  vi.spyOn(Object, 'freeze').mockImplementation(function <T>(value: T): Readonly<T> {
    const result = freeze(value);
    if (!scheduled && retired === 2 && value && typeof value === 'object' && Object.getOwnPropertyDescriptor(value, 'phase')?.value === 'finished') {
      scheduled = true; queueMicrotask(() => abort.abort());
    }
    return result;
  });
  const result = await outcome(controller.send(kind === 'command' ? { signal: abort.signal } : {}));
  expect(retired).toBe(2); expect(scheduled).toBe(true); expect(abort.signal.aborted).toBe(true);
  expect(result).toMatchObject({ error: { cause: { name: 'AbortError' }, known: { dispatched: true, settled: true, fulfilled: true } } });
  await controller.close(); expect(controller.state.result).toBeNull();
});
it('source delivery holds without dispatching, and says so, while a device removal is still being sent', async () => {
  const send = vi.fn(async () => {}), h = await fixture(send);
  h.ports.open = async () => ({ readDeviceSetupSourcePacket: async () => ({ kind: 'refused', reason: 'removal-pending' }), close: async () => {} }) as never;
  const controller = createDeviceSetupSourceDelivery(h.ports, h.bound.fact, h.abort.signal); cleanup.push(() => controller.close().catch(() => {}));
  const result = await outcome(controller.send());
  expect(send).not.toHaveBeenCalled(); expect(result).toHaveProperty('error'); expect(controller.state).toMatchObject({ phase: 'held', known: { dispatched: false } });
  expect(removalPending(controller.state.error)).toBe(true); expect(removalPending(new Error('x'))).toBe(false);
});
it('source delivery that failed can send again, with the same owner, and the second send reports finished', async () => {
  let tries = 0; const h = await fixture(async () => { if (++tries === 1) throw Error('no relay took it'); });
  expect(await outcome(h.controller.send())).toHaveProperty('error');
  expect(h.controller.state.phase).toBe('held');
  expect(await outcome(h.controller.send())).toMatchObject({ value: { kind: 'finished', delivery: 'unverified' } });
  expect(h.controller.state.phase).toBe('finished'); expect(tries).toBe(2);
});

describe('what a refused source says', () => {
  it('a source at its 64 set-ups says so, rather than to start again', () => {
    expect(heldMessage('capacity')).toBe('setup.device.source.capacity');
    expect(heldMessage('scope-too-large')).toBe('setup.device.source.tooLarge');
    expect(heldMessage('state-not-ready')).toBe('setup.device.held');
  });
  it('a clock that went backwards, a busy owner and a store that failed each say their own cause', () => {
    expect(heldMessage('clock-rollback')).toBe('setup.device.heldClock');
    expect(heldMessage('busy')).toBe('setup.device.heldBusy');
    expect(heldMessage('storage-error')).toBe('setup.device.heldStorage');
    expect(heldMessage(new DeviceSetupSourceTransferHeld({ reason: 'clock-rollback' }, { dispatched: false, settled: false, fulfilled: false }))).toBe('setup.device.heldClock');
    expect(heldMessage('invalid-local-state')).toBe('setup.device.source.localProblem');
  });
  it('a root that this device lacks is told as a problem that starting the step again won\'t change', () => {
    const refused = new DeviceSetupSourceTransferHeld(Object.freeze({ kind: 'refused', reason: 'no-root' }), { dispatched: false, settled: false, fulfilled: false });
    expect(heldMessage(refused)).toBe('setup.device.source.localProblem');
    expect(heldMessage(refused, true)).toBe('setup.device.source.localProblem');
    expect(heldMessage('no-root')).toBe('setup.device.source.localProblem');
  });
  it('a set-up whose device has finished or been removed says it has ended, rather than to start again', async () => {
    expect(heldMessage('ended')).toBe('setup.device.source.ended');
    expect(heldMessage(new DeviceSetupSourceTransferHeld(Object.freeze({ kind: 'ignored' }), { dispatched: false, settled: false, fulfilled: false }))).toBe('setup.device.source.ended');
  });
});
