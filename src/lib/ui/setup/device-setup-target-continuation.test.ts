import { beforeEach, expect, it, vi } from 'vitest';
import type { DeviceSetupTargetResumePorts } from '../../app/device-setup-target-resume';
import type { DeviceSetupTargetPorts, DeviceSetupTargetDialogue } from '../../app/device-setup-target';
const boundary = vi.hoisted(() => ({ capture: vi.fn(), consume: vi.fn(), initialize: vi.fn(), resume: vi.fn(), dialogue: null as DeviceSetupTargetDialogue | null }));
vi.mock('../../platform/browser/device-setup-camera', () => ({ captureDeviceSetupCamera: boundary.capture, consumeDeviceSetupCameraScan: boundary.consume }));
vi.mock('../../app/device-setup-target', () => ({ initializeDeviceSetupTargetDialogue: async (...args: unknown[]) => ({ result: await boundary.initialize(...args), dialogue: boundary.dialogue }) }));
vi.mock('../../app/device-setup-target-resume', () => ({ resumeDeviceSetupTargetDialogue: async (...args: unknown[]) => ({ result: await boundary.resume(...args), dialogue: boundary.dialogue }) }));
const profile = '11'.repeat(16), reservation = '12'.repeat(16);
const pending = Object.freeze({ kind: 'pending' as const, profile, reservation, store: 'claimed' as const, hello: 'staged' as const, held: null, metadataKey: 'present' as const, migrated: false });
const video = {} as HTMLVideoElement;
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const outcome = <T>(work: Promise<T>) => work.then(value => ({ value }), error => ({ error }));
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
async function fixture() {
  const api = await import('./device-setup-target.svelte');
  const ports = {} as DeviceSetupTargetResumePorts, load = vi.fn(async () => ports);
  return { ...api, ports, load, controller: api.createDeviceSetupTargetContinuation(load) };
}
beforeEach(() => {
  vi.resetModules(); boundary.capture.mockReset(); boundary.consume.mockReset(); boundary.initialize.mockReset();
  boundary.resume.mockReset().mockResolvedValue(pending);
  boundary.dialogue = Object.freeze({ profile, reservation, person: '13'.repeat(32), device: '14'.repeat(32), source: '15'.repeat(32), expiresAt: 1600,
    words: Object.freeze(['abandon','ability','able','about'] as const) });
});
it('reconstructs an existing pending target without camera capture or caller words', async () => {
  const h = await fixture(); expect(await h.controller.resume({ profile, reservation })).toEqual(pending);
  expect(boundary.capture).not.toHaveBeenCalled(); expect(boundary.consume).not.toHaveBeenCalled(); expect(boundary.initialize).not.toHaveBeenCalled();
  expect(boundary.resume.mock.calls[0]!.slice(0, 3)).toEqual([h.ports, profile, reservation]);
  expect(h.controller.state).toMatchObject({ phase: 'pending', pending, dialogue: boundary.dialogue, uri: null });
  await h.controller.close(); expect(h.controller.state.dialogue).toBeNull();
});
it('does not read extra payload, signer, identity, device, words or camera options', async () => {
  const h = await fixture(), read = vi.fn(() => { throw false; });
  const options = { profile, reservation };
  for (const key of ['qr','person','device','words','onUri','video','bunkerUri']) Object.defineProperty(options, key, { get: read });
  expect(await h.controller.resume(options)).toEqual(pending); expect(read).not.toHaveBeenCalled(); await h.controller.close();
});
it('reserves across cold and camera facades before reading the busy caller', async () => {
  const h = await fixture(), entered = deferred<void>(), release = deferred<DeviceSetupTargetResumePorts>();
  const cold = h.createDeviceSetupTargetContinuation(async () => { entered.resolve(); return release.promise; });
  const running = cold.resume({ profile, reservation }), observed = outcome(running); await entered.promise;
  const camera = h.createDeviceSetupCameraTarget(async () => ({} as DeviceSetupTargetPorts)), read = vi.fn(() => video);
  const attempted = camera.start({ get video() { return read(); } }); void attempted.catch(() => {}); await tick();
  expect(read).not.toHaveBeenCalled(); expect(await outcome(attempted)).toEqual({ value: { kind: 'refused', reason: 'busy' } });
  let closed = false; const closing = cold.close().then(() => { closed = true; }); await tick(); expect(closed).toBe(false);
  release.resolve(h.ports); expect(await observed).toMatchObject({ error: { name: 'AbortError' } }); await closing;
  expect(boundary.resume).not.toHaveBeenCalled(); await camera.close(); await h.controller.close();
});
it('a camera acquisition blocks cold continuation before its profile getter', async () => {
  const h = await fixture(), cameraEntered = deferred<void>(), release = deferred<object>();
  boundary.capture.mockImplementation(() => { cameraEntered.resolve(); return release.promise; });
  const camera = h.createDeviceSetupCameraTarget(async () => ({} as DeviceSetupTargetPorts)), running = camera.start({ video }), observed = outcome(running); await cameraEntered.promise;
  const read = vi.fn(() => profile), attempted = h.controller.resume({ get profile() { return read(); }, reservation }); void attempted.catch(() => {}); await tick();
  expect(read).not.toHaveBeenCalled(); expect(await outcome(attempted)).toEqual({ value: { kind: 'refused', reason: 'busy' } });
  const closing = camera.close(); release.resolve({}); expect(await observed).toMatchObject({ error: { name: 'AbortError' } }); await closing;
  expect(h.load).not.toHaveBeenCalled(); await h.controller.close();
});
it('keeps late known cold durability through close and suppresses every word', async () => {
  const h = await fixture(), entered = deferred<void>(), release = deferred<typeof pending>();
  boundary.resume.mockImplementation(() => { entered.resolve(); return release.promise; });
  const running = h.controller.resume({ profile, reservation }); await entered.promise; const closing = h.controller.close();
  release.resolve(pending); expect(await outcome(running)).toEqual({ value: { ...pending, held: 'cancelled' } }); await closing;
  expect(h.controller.state).toMatchObject({ phase: 'closed', dialogue: null, pending: { ...pending, held: 'cancelled' } });
});
it('holds mismatched dialogue context while preserving the actual pending profile', async () => {
  const h = await fixture(); boundary.dialogue = Object.freeze({ ...boundary.dialogue!, profile: 'ff'.repeat(16) });
  expect(await h.controller.resume({ profile, reservation })).toEqual({ ...pending, held: 'storage-error' });
  expect(h.controller.state.dialogue).toBeNull(); expect(h.controller.state.pending?.profile).toBe(profile); await h.controller.close();
});
it('never displays a producer dialogue attached to a held result', async () => {
  const h = await fixture(); boundary.resume.mockResolvedValue({ ...pending, held: 'expired' });
  expect(await h.controller.resume({ profile, reservation })).toEqual({ ...pending, held: 'expired' });
  expect(h.controller.state.dialogue).toBeNull(); await h.controller.close();
});
it('does not load ports for an invalid pending reference or an already cancelled signal', async () => {
  const h = await fixture(); expect(await outcome(h.controller.resume({ profile: 'rm1:unsupported', reservation }))).toMatchObject({ error: { name: 'TypeError' } });
  expect(h.load).not.toHaveBeenCalled(); const abort = new AbortController(); abort.abort();
  expect(await outcome(h.controller.resume({ profile, reservation, signal: abort.signal }))).toMatchObject({ error: { name: 'AbortError' } });
  expect(h.load).not.toHaveBeenCalled(); expect(boundary.resume).not.toHaveBeenCalled(); await h.controller.close();
});
