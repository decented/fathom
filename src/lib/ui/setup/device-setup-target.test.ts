import type { DeviceSetupTargetHelloTransferPorts } from '../../app/device-setup-target-hello-transfer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DeviceSetupTargetPorts, KnownDeviceSetupTargetPending, DeviceSetupTargetDialogue } from '../../app/device-setup-target';
import type { DeviceSetupTargetResumePorts } from '../../app/device-setup-target-resume';
import type { DeviceSetupTargetHelloPorts } from '../../app/device-setup-target-hello';
import type { DeviceSetupQr } from '../../core/sync/device-setup-qr';

// Boundary doubles isolate the cross-facade owner. The separate Chromium witness
// must exercise actual camera pixels and native target initialization.
const boundary = vi.hoisted(() => ({ capture: vi.fn(), consume: vi.fn(), initialize: vi.fn(), resume: vi.fn(), hello: vi.fn(), transfer: vi.fn(), transferClose: vi.fn(), transferFactory: vi.fn(), transferEffect: { dispatched: true,settled: true,fulfilled: true }, dialogue: null as DeviceSetupTargetDialogue | null }));
vi.mock('../../platform/browser/device-setup-camera', () => ({ captureDeviceSetupCamera: boundary.capture, consumeDeviceSetupCameraScan: boundary.consume }));
vi.mock('../../app/device-setup-target', () => ({ initializeDeviceSetupTargetDialogue: async (...args: unknown[]) => ({ result: await boundary.initialize(...args), dialogue: boundary.dialogue }) }));
vi.mock('../../app/device-setup-target-hello-transfer',() => {
  class Held extends Error { constructor(readonly cause: unknown,readonly known: unknown) { super('held transfer'); } }
  return { DeviceSetupTargetHelloTransferHeld: Held,createDeviceSetupTargetHelloTransfer: (ports: unknown) => {
    boundary.transferFactory(ports);
    return { send: boundary.transfer,close: boundary.transferClose,get state() { return { known: Object.freeze({ ...boundary.transferEffect }) }; } };
  } };
});
vi.mock('../../app/device-setup-target-hello', () => ({ readDeviceSetupTargetHello: boundary.hello }));
vi.mock('../../app/device-setup-target-resume', () => ({ resumeDeviceSetupTargetDialogue: async (...args: unknown[]) => ({ result: await boundary.resume(...args), dialogue: boundary.dialogue }) }));
const qr: DeviceSetupQr = { v: 1, type: 'fathom-adult-device-setup', familyId: '01'.repeat(16), person: '02'.repeat(32),
  manager: '03'.repeat(32), device: '04'.repeat(32), code: '05'.repeat(16), issuedAt: 1000, expiresAt: 1600,
  anchor: '06'.repeat(32), floorVersion: 1, head: '07'.repeat(32), headVersion: 1, chainDigest: '08'.repeat(32), relays: ['wss://example.test'] };
const durable: KnownDeviceSetupTargetPending = Object.freeze({ kind: 'pending', profile: '11'.repeat(16), reservation: '12'.repeat(16), store: 'claimed', hello: 'staged', held: null });
const video = {} as HTMLVideoElement, token = Object.freeze({});
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const outcome = <T>(work: Promise<T>) => work.then(value => ({ value }), error => ({ error }));
async function make() {
  const { createDeviceSetupCameraTarget } = await import('./device-setup-target.svelte');
  const ports = {} as DeviceSetupTargetPorts, load = vi.fn(async () => ports);
  return { create: createDeviceSetupCameraTarget, controller: createDeviceSetupCameraTarget(load), ports, load };
}
beforeEach(() => {
  vi.resetModules(); boundary.capture.mockReset().mockResolvedValue(token);
  boundary.consume.mockReset().mockImplementation(value => { if (value !== token) throw Error('camera provenance'); return qr; });
  boundary.initialize.mockReset().mockResolvedValue(durable);
  boundary.transfer.mockReset().mockResolvedValue({ kind: 'finished',delivery: 'unverified',profile: durable.profile,reservation: durable.reservation,device: '21'.repeat(32),source: qr.device });
  boundary.transferClose.mockReset().mockResolvedValue(undefined); boundary.transferFactory.mockReset(); boundary.transferEffect = { dispatched: true,settled: true,fulfilled: true };
  boundary.hello.mockReset().mockResolvedValue({ kind: 'hello', profile: durable.profile, reservation: durable.reservation, device: '21'.repeat(32), source: qr.device, wire: 'original-outer' });
  boundary.resume.mockReset().mockResolvedValue({ ...durable, metadataKey: 'present', migrated: false });
  boundary.dialogue = Object.freeze({ profile: durable.profile, reservation: durable.reservation, person: qr.person,
    device: '21'.repeat(32), source: qr.device, expiresAt: qr.expiresAt, words: Object.freeze(['abandon','ability','able','about'] as const) });
});
afterEach(() => { vi.restoreAllMocks(); });

it('hands the screen\'s unusable-code listener to the camera owner, and nothing else of its own', async () => {
  const h = await make(), onUnusableCode = vi.fn();
  await h.controller.start({ video, onUnusableCode });
  expect(boundary.capture).toHaveBeenCalledTimes(1);
  const options = boundary.capture.mock.calls[0]![0] as { onUnusableCode?: () => void; kind?: unknown };
  expect(options.onUnusableCode).toBe(onUnusableCode); expect(options.kind).toBeUndefined();
  boundary.capture.mockClear(); await make().then(other => other.controller.start({ video }));
  expect('onUnusableCode' in (boundary.capture.mock.calls[0]![0] as object)).toBe(false);
});
it('consumes the exact camera token before loading ports and initializing the canonical payload', async () => {
  const h = await make(), scan = deferred<object>(); boundary.capture.mockReturnValue(scan.promise);
  const running = h.controller.start({ video }); await tick();
  expect(h.controller.state.phase).toBe('camera'); expect(h.load).not.toHaveBeenCalled(); expect(boundary.initialize).not.toHaveBeenCalled();
  scan.resolve(token); expect(await running).toEqual(durable);
  expect(boundary.consume).toHaveBeenCalledWith(token); expect(boundary.initialize.mock.calls[0]![0]).toBe(h.ports);
  expect(JSON.parse(boundary.initialize.mock.calls[0]![1])).toEqual(qr);
  expect(boundary.consume.mock.invocationCallOrder[0]!).toBeLessThan(h.load.mock.invocationCallOrder[0]!);
  expect(h.controller.state).toMatchObject({ phase: 'pending', uri: null, pending: durable });
  await h.controller.close();
});
it('reserves across facades before reading options and does not read the refused caller', async () => {
  const h = await make(), other = h.create(h.load), scan = deferred<object>(); boundary.capture.mockReturnValue(scan.promise);
  const read = vi.fn(() => video); let nested: Promise<unknown> | undefined;
  const running = h.controller.start({ get video() { nested = other.start({ get video() { return read(); } }); return video; } });
  void running.catch(() => {});
  await tick(); expect(read).not.toHaveBeenCalled(); expect(await nested).toEqual({ kind: 'refused', reason: 'busy' });
  scan.resolve(token); await running; await h.controller.close(); await other.close();
});
it('close drains a late camera result and never starts device or signer work after cancellation', async () => {
  const h = await make(), scan = deferred<object>(); boundary.capture.mockReturnValue(scan.promise);
  const running = h.controller.start({ video }), result = running.catch(error => error); await tick();
  let closed = false; const closing = h.controller.close().then(() => { closed = true; }); await tick();
  expect(closed).toBe(false); expect(h.controller.state.phase).toBe('closing');
  expect(boundary.capture.mock.calls[0]![0].signal.aborted).toBe(true);
  const other = h.create(h.load); expect(await other.start({ video })).toEqual({ kind: 'refused', reason: 'busy' });
  scan.resolve(token); expect(await result).toMatchObject({ name: 'AbortError' }); await closing;
  expect(h.load).not.toHaveBeenCalled(); expect(boundary.initialize).not.toHaveBeenCalled(); expect(h.controller.state.phase).toBe('closed'); await other.close();
});
it('retains the lane through a late root port loader and does not initialize its late result', async () => {
  const h = await make(), ports = deferred<DeviceSetupTargetPorts>(), entered = deferred<void>();
  const controller = h.create(async () => { entered.resolve(); return ports.promise; });
  const running = controller.start({ video }), result = running.catch(error => error); await entered.promise;
  let closed = false; const closing = controller.close().then(() => { closed = true; }); await tick(); expect(closed).toBe(false);
  expect(await h.controller.start({ video })).toEqual({ kind: 'refused', reason: 'busy' });
  ports.resolve(h.ports); expect(await result).toMatchObject({ name: 'AbortError' }); await closing;
  expect(boundary.initialize).not.toHaveBeenCalled(); await h.controller.close();
});
it('keeps a known durable profile when cancellation lands inside actual target initialization', async () => {
  const h = await make(), entered = deferred<void>(), result = deferred<KnownDeviceSetupTargetPending>();
  boundary.initialize.mockImplementation(async () => { entered.resolve(); return result.promise; });
  const running = h.controller.start({ video }); await entered.promise; const closing = h.controller.close();
  result.resolve(durable);
  expect(await running.then(value => ({ value }), error => ({ error }))).toEqual({ value: { ...durable, held: 'cancelled' } }); await closing;
  expect(Object.isFrozen(h.controller.state.pending)).toBe(true);
  expect(h.controller.state).toMatchObject({ phase: 'closed', pending: { ...durable, held: 'cancelled' } });
});
it('preserves an earlier known hold reason across later cancellation', async () => {
  const h = await make(); boundary.initialize.mockImplementation(async () => { void h.controller.close(); return { ...durable, held: 'expired' }; });
  expect(await outcome(h.controller.start({ video }))).toEqual({ value: { ...durable, held: 'expired' } }); await h.controller.close();
});
it('clears the pairing URI after physical completion without accepting a caller URI callback', async () => {
  const h = await make(), entered = deferred<void>(), release = deferred<void>();
  boundary.initialize.mockImplementation(async (_ports, _wire, control) => { control.onUri('nostrconnect://private-pairing'); entered.resolve(); await release.promise; return durable; });
  const running = h.controller.start({ video }); await entered.promise;
  expect(h.controller.state).toMatchObject({ phase: 'sign-in', uri: 'nostrconnect://private-pairing' });
  release.resolve(); await running; expect(h.controller.state.uri).toBeNull(); await h.controller.close();
});
it('retains a falsy getter failure, releases the lane and starts no camera', async () => {
  const h = await make(); expect(await outcome(h.controller.start({ get video(): HTMLVideoElement { throw false; } }))).toEqual({ error: false });
  expect(h.controller.state).toMatchObject({ phase: 'held', error: false }); expect(boundary.capture).not.toHaveBeenCalled();
  expect(await h.controller.start({ video })).toEqual(durable); await h.controller.close();
});
it('close before the options turn does not read getters or begin a cold acquisition', async () => {
  const h = await make(), read = vi.fn(() => video), running = h.controller.start({ get video() { return read(); } });
  const result = running.catch(error => error); await h.controller.close(); expect(await result).toMatchObject({ name: 'AbortError' });
  expect(read).not.toHaveBeenCalled(); expect(boundary.capture).not.toHaveBeenCalled();
});
it('does not lose a pending profile when an abort is queued at the initializer handoff', async () => {
  const h = await make(), abort = new AbortController();
  boundary.initialize.mockImplementation(async () => { queueMicrotask(() => abort.abort()); return durable; });
  expect(await outcome(h.controller.start({ video, signal: abort.signal }))).toEqual({ value: { ...durable, held: 'cancelled' } });
  expect(h.controller.state.pending?.profile).toBe(durable.profile); await h.controller.close();
});
it('a pending controller refuses a second start before reading its options', async () => {
  const h = await make(); await h.controller.start({ video }); const read = vi.fn(() => video);
  expect(await h.controller.start({ get video() { return read(); } })).toEqual({ kind: 'refused', reason: 'busy' }); expect(read).not.toHaveBeenCalled(); await h.controller.close();
});
it('closing an idle facade cannot cancel another facade\'s camera work', async () => {
  const h = await make(), other = h.create(h.load), scan = deferred<object>(); boundary.capture.mockReturnValue(scan.promise);
  const running = h.controller.start({ video }); await tick(); await other.close();
  expect(boundary.capture.mock.calls[0]![0].signal.aborted).toBe(false); scan.resolve(token); expect(await running).toEqual(durable); await h.controller.close();
});
it('uses the genuine signal state without invoking caller shadow getters or methods', async () => {
  const h = await make(), abort = new AbortController(), getter = vi.fn(() => { throw false; });
  Object.defineProperty(abort.signal, 'aborted', { get: getter });
  Object.defineProperty(abort.signal, 'addEventListener', { get: getter });
  Object.defineProperty(abort.signal, 'removeEventListener', { get: getter });
  expect(await h.controller.start({ video, signal: abort.signal })).toEqual(durable);
  expect(getter).not.toHaveBeenCalled(); await h.controller.close();
});
it('a synthetic abort event on an unrevoked signal does not cancel the owned camera', async () => {
  const h = await make(), abort = new AbortController(), scan = deferred<object>(); boundary.capture.mockReturnValue(scan.promise);
  const running = h.controller.start({ video, signal: abort.signal }); await tick();
  abort.signal.dispatchEvent(new Event('abort')); expect(boundary.capture.mock.calls[0]![0].signal.aborted).toBe(false);
  scan.resolve(token); expect(await running).toEqual(durable); await h.controller.close();
});
it('retains the first falsy failure when cleanup reports a later failure', async () => {
  const h = await make(), { OpeningScope } = await import('../../core/opening');
  vi.spyOn(OpeningScope.prototype, 'cancel').mockImplementationOnce(() => { throw Error('later cleanup'); });
  expect(await outcome(h.controller.start({ get video(): HTMLVideoElement { throw false; } }))).toEqual({ error: false });
  expect(h.controller.state).toMatchObject({ phase: 'held', error: false }); await h.controller.close();
});
it('a caller shadow getter cannot make an already cancelled signal appear live', async () => {
  const h = await make(), abort = new AbortController(); abort.abort(); Object.defineProperty(abort.signal, 'aborted', { value: false });
  const result = await h.controller.start({ video, signal: abort.signal }).then(value => ({ value }), error => ({ error }));
  expect(result).toMatchObject({ error: { name: 'AbortError' } });
  expect(boundary.capture).not.toHaveBeenCalled(); expect(h.load).not.toHaveBeenCalled(); expect(boundary.initialize).not.toHaveBeenCalled(); await h.controller.close();
});
it('retains a known durable profile when final cleanup fails with a falsy cause', async () => {
  const h = await make(), { OpeningScope } = await import('../../core/opening');
  vi.spyOn(OpeningScope.prototype, 'cancel').mockImplementationOnce(() => { throw false; });
  expect(await outcome(h.controller.start({ video }))).toEqual({ value: { ...durable, held: 'storage-error' } });
  expect(h.controller.state.error).toBe(false); expect(h.controller.state.pending?.profile).toBe(durable.profile); await h.controller.close();
});
it('checks genuine cancellation queued after cleanup at the public pending handoff', async () => {
  const h = await make(), abort = new AbortController(), { OpeningScope } = await import('../../core/opening');
  const original = OpeningScope.prototype.cancel;
  vi.spyOn(OpeningScope.prototype, 'cancel').mockImplementationOnce(function (this: InstanceType<typeof OpeningScope>) {
    original.call(this); queueMicrotask(() => abort.abort());
  });
  expect(await outcome(h.controller.start({ video, signal: abort.signal }))).toEqual({ value: { ...durable, held: 'cancelled' } });
  expect(h.controller.state.pending?.held).toBe('cancelled'); await h.controller.close();
});
it('does not expose words to a queued observer before the final cancellation guard', async () => {
  const h = await make(), abort = new AbortController(), { OpeningScope } = await import('../../core/opening');
  const original = OpeningScope.prototype.cancel; let seen = false, observed: unknown = Symbol('not observed');
  vi.spyOn(OpeningScope.prototype, 'cancel').mockImplementationOnce(function (this: InstanceType<typeof OpeningScope>) {
    original.call(this); queueMicrotask(() => { seen = true; observed = h.controller.state.dialogue; abort.abort(); });
  });
  const result = await outcome(h.controller.start({ video, signal: abort.signal }));
  expect(seen).toBe(true); expect(observed).toBeNull();
  expect(result).toEqual({ value: { ...durable, held: 'cancelled' } }); expect(h.controller.state.dialogue).toBeNull(); await h.controller.close();
});
it('publishes only the kernel dialogue for this actual pending context, then clears it on close', async () => {
  const h = await make(); expect(await h.controller.start({ video })).toEqual(durable);
  expect(h.controller.state.dialogue).toEqual(boundary.dialogue); expect(Object.isFrozen(h.controller.state.dialogue)).toBe(true);
  await h.controller.close(); expect(h.controller.state.dialogue).toBeNull();
});
it('holds a mismatched producer dialogue without losing its actual pending profile', async () => {
  const h = await make(); boundary.dialogue = Object.freeze({ ...boundary.dialogue!, reservation: 'ff'.repeat(16) });
  expect(await h.controller.start({ video })).toEqual({ ...durable, held: 'storage-error' });
  expect(h.controller.state.dialogue).toBeNull(); expect(h.controller.state.pending?.reservation).toBe(durable.reservation); await h.controller.close();
});

it('target close hides URI before abort callbacks and shares one reentrant completion', async () => {
  const h = await make(), entered = deferred<void>(), finish = deferred<void>(); let observed: string | null | undefined, nested: Promise<void> | undefined;
  boundary.initialize.mockImplementation(async (_ports, _wire, control) => { control.onUri('nostrconnect://private-before-close'); control.scope.signal.addEventListener('abort', () => { observed = h.controller.state.uri; nested = h.controller.close(); }); entered.resolve(); await finish.promise; return durable; });
  const running = h.controller.start({ video }), result = outcome(running); await entered.promise; const closing = h.controller.close();
  try { expect(observed).toBeNull(); expect(nested).toBe(closing); }
  finally { finish.resolve(); await result; await closing; await nested; }
});
it('target close publishes one completion before a cancellation getter reenters', async () => {
  const h = await make(), entered = deferred<void>(), finish = deferred<void>(), { OpeningScope } = await import('../../core/opening');
  boundary.initialize.mockImplementation(async () => { entered.resolve(); await finish.promise; return durable; });
  const running = h.controller.start({ video }), result = outcome(running); await entered.promise;
  const original = Object.getOwnPropertyDescriptor(OpeningScope.prototype, 'cancel')!; let nested: Promise<void> | undefined, reentered = false;
  Object.defineProperty(OpeningScope.prototype, 'cancel', { configurable: true, get() { if (!reentered) { reentered = true; nested = h.controller.close(); } return original.value as () => void; } });
  const closing = h.controller.close();
  try { expect(reentered).toBe(true); expect(nested).toBe(closing); expect(h.controller.close()).toBe(closing); }
  finally { Object.defineProperty(OpeningScope.prototype, 'cancel', original); finish.resolve(); await result; await closing; await nested; }
});

async function helloFixture() {
  const h = await make(), ports = {} as DeviceSetupTargetHelloPorts, load = vi.fn(async () => ports), controller = h.create(h.load, load);
  await controller.start({ video }); return { ...h, controller, helloPorts: ports, loadHello: load };
}
it('original hello uses only the fixed native loader and actual pending reference while preserving words', async () => {
  const h = await helloFixture(), dialogue = h.controller.state.dialogue, value = await h.controller.hello();
  expect(value).toMatchObject({ kind: 'hello', wire: 'original-outer' }); expect(boundary.hello).toHaveBeenCalledTimes(1);
  expect(boundary.hello.mock.calls[0]!.slice(0,3)).toEqual([h.helloPorts,durable.profile,durable.reservation]);
  expect(h.controller.state.dialogue).toBe(dialogue); expect(h.controller.state.uri).toBeNull(); expect(boundary.initialize).toHaveBeenCalledTimes(1); await h.controller.close();
});
it('hello without a real pending result refuses before caller options or fixed loader', async () => {
  const h = await make(), load = vi.fn(), controller = h.create(h.load, load), getter = vi.fn();
  expect(await controller.hello({ get signal() { return getter(); } })).toEqual({ kind: 'refused', reason: 'not-ready' }); expect(getter).not.toHaveBeenCalled(); expect(load).not.toHaveBeenCalled(); await controller.close();
});
it('hello eagerly reserves the shared lane before caller signal getters can reenter another camera', async () => {
  const h = await helloFixture(), other = h.create(h.load), getter = vi.fn(() => video); let nested: Promise<unknown> | undefined;
  const result = await outcome(h.controller.hello({ get signal() { nested = other.start({ get video() { return getter(); } }); return undefined; } }));
  try { expect(await nested).toEqual({ kind: 'refused', reason: 'busy' }); expect(getter).not.toHaveBeenCalled(); expect(result).toMatchObject({ value: { kind: 'hello' } }); }
  finally { await h.controller.close(); await other.close(); }
});
it('hello never invokes a caller payload or wire destination getter', async () => {
  const h = await helloFixture(), endpoint = vi.fn(() => 'wss://unused');
  await expect(h.controller.hello({ get endpoint() { return endpoint(); } } as {})).rejects.toBeInstanceOf(TypeError);
  expect(endpoint).not.toHaveBeenCalled(); expect(h.loadHello).not.toHaveBeenCalled(); await h.controller.close();
});
it('hello close owns a late loader and hides dialogue before physical retirement', async () => {
  const h = await helloFixture(), entered = deferred<void>(), finish = deferred<DeviceSetupTargetHelloPorts>();
  h.loadHello.mockImplementation(async () => { entered.resolve(); return finish.promise; }); const result = outcome(h.controller.hello()); await entered.promise;
  let settled = false; const closing = h.controller.close().then(() => { settled = true; }); await tick();
  try { expect(settled).toBe(false); expect(h.controller.state.dialogue).toBeNull(); expect(h.controller.state.phase).toBe('closing'); }
  finally { finish.resolve(h.helloPorts); }
  expect(await result).toMatchObject({ error: { name: 'AbortError' } }); await closing; expect(boundary.hello).not.toHaveBeenCalled();
});
it('hello close drains a late actual reader and never substitutes the known pending receipt', async () => {
  const h = await helloFixture(), entered = deferred<void>(), finish = deferred<void>(), value = await h.controller.hello();
  boundary.hello.mockImplementation(async () => { entered.resolve(); await finish.promise; return value; });
  const running = outcome(h.controller.hello()); await entered.promise; let settled = false; const closing = h.controller.close().then(() => { settled = true; }); await tick();
  try { expect(settled).toBe(false); expect(h.controller.state.dialogue).toBeNull(); }
  finally { finish.resolve(); }
  expect(await running).toMatchObject({ error: { name: 'AbortError' } }); await closing; expect(h.controller.state.pending).toEqual(durable);
});
it('hello checks genuine cancellation queued at actual reader handoff', async () => {
  const h = await helloFixture(), abort = new AbortController(), value = await h.controller.hello();
  boundary.hello.mockImplementation(async () => { queueMicrotask(() => abort.abort()); return value; });
  await expect(h.controller.hello({ signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' }); await h.controller.close();
});
it('hello uses genuine signal state and ignores an unrevoked synthetic abort event', async () => {
  const h = await helloFixture(), abort = new AbortController(), getter = vi.fn(() => { throw false; });
  Object.defineProperties(abort.signal, { aborted: { get: getter }, addEventListener: { get: getter }, removeEventListener: { get: getter } });
  boundary.hello.mockImplementation(async (_ports, _profile, _reservation, control) => { abort.signal.dispatchEvent(new Event('abort')); control.check(); return { kind: 'hello', profile: durable.profile, reservation: durable.reservation, wire: 'original-outer' }; });
  expect((await h.controller.hello({ signal: abort.signal })).kind).toBe('hello'); expect(getter).not.toHaveBeenCalled(); await h.controller.close();
});
it('hello denies data after cancellation during operation cleanup even when the known receipt survives', async () => {
  const h = await helloFixture(), abort = new AbortController(), { OpeningScope } = await import('../../core/opening'), cancel = OpeningScope.prototype.cancel;
  vi.spyOn(OpeningScope.prototype,'cancel').mockImplementationOnce(function(this: InstanceType<typeof OpeningScope>) { abort.abort(); cancel.call(this); });
  await expect(h.controller.hello({ signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' }); expect(h.controller.state.pending).toEqual(durable); await h.controller.close();
});
it('hello cleanup failure denies data and remains an exact physical close hold', async () => {
  const h = await helloFixture(), { OpeningScope } = await import('../../core/opening');
  vi.spyOn(OpeningScope.prototype,'cancel').mockImplementationOnce(() => { throw false; });
  expect(await outcome(h.controller.hello())).toEqual({ error: false }); expect(h.controller.state.dialogue).toBeNull(); expect(await outcome(h.controller.close())).toEqual({ error: false });
});
it.each([false,null,0,undefined])('hello preserves first reader failure %s across a later cleanup failure', async cause => {
  const h = await helloFixture(), { OpeningScope } = await import('../../core/opening'); boundary.hello.mockRejectedValueOnce(cause);
  vi.spyOn(OpeningScope.prototype,'cancel').mockImplementationOnce(() => { throw 'later-cleanup'; });
  expect(await outcome(h.controller.hello())).toEqual({ error: cause }); expect(await outcome(h.controller.close())).toEqual({ error: 'later-cleanup' });
});
it('hello on a closed target refuses without touching caller getters', async () => {
  const h = await helloFixture(), getter = vi.fn(); await h.controller.close();
  expect(await h.controller.hello({ get signal() { return getter(); } })).toEqual({ kind: 'refused', reason: 'cancelled' }); expect(getter).not.toHaveBeenCalled(); expect(h.loadHello).not.toHaveBeenCalled();
});
it('cold continuation hello uses the same actual marked reference and no new initial signer work', async () => {
  const { createDeviceSetupTargetContinuation } = await import('./device-setup-target.svelte'), ports = {} as DeviceSetupTargetResumePorts, helloPorts = {} as DeviceSetupTargetHelloPorts;
  const controller = createDeviceSetupTargetContinuation(async () => ports, async () => helloPorts); await controller.resume({ profile: durable.profile, reservation: durable.reservation });
  expect((await controller.hello()).kind).toBe('hello'); expect(boundary.resume).toHaveBeenCalledTimes(1); expect(boundary.initialize).not.toHaveBeenCalled(); expect(boundary.hello.mock.calls[0]!.slice(0,3)).toEqual([helloPorts,durable.profile,durable.reservation]); await controller.close();
});

async function transferFixture() {
  const h = await make(), ports = {} as DeviceSetupTargetHelloTransferPorts, load = vi.fn(async () => ports), controller = h.create(h.load,undefined,load);
  await controller.start({ video }); return { ...h,controller,transferPorts: ports,loadTransfer: load };
}
it('mounted transfer uses fixed ports and actual pending context while retaining unverified delivery', async () => {
  const h = await transferFixture(), dialogue = h.controller.state.dialogue;
  expect(await h.controller.transferHello()).toMatchObject({ kind: 'finished',delivery: 'unverified',profile: durable.profile,reservation: durable.reservation });
  expect(boundary.transferFactory).toHaveBeenCalledWith(h.transferPorts); expect(boundary.transfer).toHaveBeenCalledWith({ profile: durable.profile,reservation: durable.reservation,signal: expect.any(AbortSignal) });
  expect(boundary.transferClose).toHaveBeenCalledTimes(1); expect(h.controller.state.dialogue).toBe(dialogue); expect(boundary.initialize).toHaveBeenCalledTimes(1); await h.controller.close();
});
it('mounted transfer without host service refuses before any caller options getter', async () => {
  const h = await make(), getter = vi.fn(); await h.controller.start({ video });
  expect(await outcome(h.controller.transferHello({ get signal() { return getter(); } }))).toEqual({ value: { kind: 'refused',reason: 'not-ready' } }); expect(getter).not.toHaveBeenCalled(); expect(boundary.transferFactory).not.toHaveBeenCalled(); await h.controller.close();
});
it('mounted transfer forbids caller wire and backend getter overrides before loading its fixed owner', async () => {
  const h = await transferFixture(), getter = vi.fn();
  expect(await outcome(h.controller.transferHello({ get wire() { return getter(); } } as {}))).toMatchObject({ error: expect.any(TypeError) }); expect(getter).not.toHaveBeenCalled(); expect(h.loadTransfer).not.toHaveBeenCalled(); await h.controller.close();
});
it('mounted transfer reserves the private lane before caller getters can start another camera', async () => {
  const h = await transferFixture(), other = h.create(h.load), getter = vi.fn(() => video); let nested: Promise<unknown> | undefined;
  const result = await outcome(h.controller.transferHello({ get signal() { nested = other.start({ get video() { return getter(); } }); return undefined; } }));
  try { expect(await nested).toEqual({ kind: 'refused',reason: 'busy' }); expect(getter).not.toHaveBeenCalled(); expect(result).toMatchObject({ value: { kind: 'finished',delivery: 'unverified' } }); }
  finally { await h.controller.close(); await other.close(); }
});
it('mounted transfer close joins late physical send and child retirement before exposing ordinary completion', async () => {
  const h = await transferFixture(), entered = deferred<void>(), finish = deferred<void>(), closingChild = deferred<void>(), retired = deferred<void>(); let nested: Promise<void> | undefined;
  boundary.transfer.mockImplementation(async ({signal}) => { signal.addEventListener('abort',() => { nested = h.controller.close(); }); entered.resolve(); await finish.promise; return { kind: 'finished',delivery: 'unverified',profile: durable.profile,reservation: durable.reservation }; });
  boundary.transferClose.mockImplementation(async () => { closingChild.resolve(); await retired.promise; });
  const result = outcome(h.controller.transferHello()); await entered.promise; const closing = h.controller.close(); let settled = false; void closing.then(() => { settled = true; });
  try { expect(nested).toBe(closing); expect(h.controller.close()).toBe(closing); expect(h.controller.state.dialogue).toBeNull(); await tick(); expect(settled).toBe(false); finish.resolve(); await closingChild.promise; await tick(); expect(settled).toBe(false); }
  finally { finish.resolve(); retired.resolve(); }
  expect(await result).toMatchObject({ error: { cause: { name: 'AbortError' },known: { dispatched: true,settled: true,fulfilled: true } } }); await closing;
});
it('mounted transfer close retains a late host port loader and never dispatches its late result', async () => {
  const h = await transferFixture(), entered = deferred<void>(), finish = deferred<DeviceSetupTargetHelloTransferPorts>(); h.loadTransfer.mockImplementation(async () => { entered.resolve(); return finish.promise; });
  const result = outcome(h.controller.transferHello()); await entered.promise; let settled = false; const closing = h.controller.close().then(() => { settled = true; }); await tick();
  try { expect(settled).toBe(false); expect(h.controller.state.dialogue).toBeNull(); } finally { finish.resolve(h.transferPorts); }
  expect(await result).toMatchObject({ error: { name: 'AbortError' } }); await closing; expect(boundary.transferFactory).not.toHaveBeenCalled();
});
it.each([false,null,0,undefined])('mounted transfer preserves first effect failure %s across child close failure', async cause => {
  const h = await transferFixture(); boundary.transferEffect = { dispatched: true,settled: true,fulfilled: false }; boundary.transfer.mockRejectedValueOnce(cause); boundary.transferClose.mockRejectedValueOnce('later-child-close');
  expect(await outcome(h.controller.transferHello())).toMatchObject({ error: { cause,known: { dispatched: true,settled: true,fulfilled: false } } });
  expect(await outcome(h.controller.close())).toEqual({ error: 'later-child-close' });
});
it('mounted transfer cancellation during child cleanup denies successful data but retains actual local effects', async () => {
  const h = await transferFixture(), abort = new AbortController(); boundary.transferClose.mockImplementationOnce(async () => { abort.abort(); });
  expect(await outcome(h.controller.transferHello({ signal: abort.signal }))).toMatchObject({ error: { cause: { name: 'AbortError' },known: { dispatched: true,settled: true,fulfilled: true } } }); await h.controller.close();
});
it('mounted transfer checks genuine caller signal state without shadow methods or synthetic cancellation', async () => {
  const h = await transferFixture(), abort = new AbortController(), getter = vi.fn(() => { throw false; });
  Object.defineProperties(abort.signal,{ aborted: { get: getter },addEventListener: { get: getter },removeEventListener: { get: getter } });
  boundary.transfer.mockImplementation(async () => { abort.signal.dispatchEvent(new Event('abort')); return { kind: 'finished',delivery: 'unverified',profile: durable.profile,reservation: durable.reservation }; });
  const result = await outcome(h.controller.transferHello({ signal: abort.signal })); expect(result).toMatchObject({ value: { kind: 'finished' } }); expect(getter).not.toHaveBeenCalled(); await h.controller.close();
});
it('cold mounted transfer retains its actual marked reference without a new camera or signer command', async () => {
  const { createDeviceSetupTargetContinuation } = await import('./device-setup-target.svelte'), ports = {} as DeviceSetupTargetResumePorts, transfer = {} as DeviceSetupTargetHelloTransferPorts;
  const controller = createDeviceSetupTargetContinuation(async () => ports,undefined,async () => transfer); await controller.resume({ profile: durable.profile,reservation: durable.reservation });
  expect((await controller.transferHello()).kind).toBe('finished'); expect(boundary.resume).toHaveBeenCalledTimes(1); expect(boundary.initialize).not.toHaveBeenCalled(); expect(boundary.transferFactory).toHaveBeenCalledWith(transfer); await controller.close();
});
