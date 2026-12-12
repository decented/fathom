import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getPublicKey } from 'nostr-tools/pure';
import { fixedClock, insecureSeededRng } from '../../core/ports';
import type { DeviceKey } from '../../core/events/fact-event';
import type { RelayAuthResult } from '../../core/sync/device-auth';

// Real controller and device key generation; camera/transport are stand-ins.
// The module gates model imports settling after close, without production hooks.
const modules = ['../../platform/browser/device-setup-camera', '../../core/events/fact-event', '../../core/sync/child-device-setup', '../../core/sync/device-setup-auth'];
beforeEach(() => { vi.resetModules(); });
afterEach(() => { for (const name of modules) vi.doUnmock(name); vi.resetModules(); });
const observed = <T>(job: Promise<T>): Promise<T> => { void job.catch(() => {}); return job; };
const turn = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const zero = (key: DeviceKey): boolean => key.secretKey.every(value => value === 0);

async function fixture(delay: 'start' | 'receive' | 'auth') {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const witness = { entered: false, key: null as DeviceKey | null, authCalls: 0 };
  const sender = getPublicKey(new Uint8Array(32).fill(1));
  vi.doMock('../../platform/browser/device-setup-camera', () => ({
    captureDeviceSetupCamera: async () => ({}),
    consumeDeviceSetupCameraScan: () => ({ code: 'ab'.repeat(16), device: sender, relays: ['wss://one.example'], issuedAt: 900, expiresAt: 1500 }),
  }));
  vi.doMock('../../core/events/fact-event', async () => {
    if (delay === 'start') { witness.entered = true; await gate; }
    const actual = await vi.importActual<typeof import('../../core/events/fact-event')>('../../core/events/fact-event');
    return { ...actual, newDeviceKey: (...args: Parameters<typeof actual.newDeviceKey>) => {
      const key = actual.newDeviceKey(...args); witness.key = key; return key;
    } };
  });
  vi.doMock('../../core/sync/child-device-setup', async () => {
    if (delay === 'receive') { witness.entered = true; await gate; }
    return vi.importActual<typeof import('../../core/sync/child-device-setup')>('../../core/sync/child-device-setup');
  });
  vi.doMock('../../core/sync/device-setup-auth', async () => {
    if (delay === 'auth') { witness.entered = true; await gate; }
    const actual = await vi.importActual<typeof import('../../core/sync/device-setup-auth')>('../../core/sync/device-setup-auth');
    return { ...actual, deviceSetupAuth: (...args: Parameters<typeof actual.deviceSetupAuth>) => {
      witness.authCalls++; return actual.deviceSetupAuth(...args);
    } };
  });
  let auth: Promise<RelayAuthResult> | null = null;
  const send = vi.fn(async (input: { authenticate(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult>; signal: AbortSignal }) => {
    if (delay === 'auth') { auth = observed(input.authenticate({ endpoint: 'wss://one.example', challenge: 'test-auth' }, input.signal)); await auth; }
  });
  const collect = vi.fn(async () => {});
  const { createChildDeviceSetupTarget } = await import('./child-device-setup-target.svelte');
  const target = createChildDeviceSetupTarget({ send: send as never, collect: collect as never,
    install: { rng: insecureSeededRng('child-import-' + delay), clock: fixedClock(1000) } as never });
  return { target, send, collect, witness, release, auth: () => auth };
}

it('drains a start import without allocating a device key after close', async () => {
  const h = await fixture('start');
  const starting = observed(h.target.start({ video: {} as HTMLVideoElement }));
  let closing: Promise<void> | undefined, retired = false, early: boolean | undefined;
  let results: PromiseSettledResult<void>[] = [];
  try {
    await vi.waitFor(() => expect(h.witness.entered).toBe(true), { timeout: 10_000 });
    expect(h.witness.key === null).toBe(true);
    closing = observed(h.target.close().then(() => { retired = true; }));
    await turn(); early = retired;
  } finally {
    h.release();
    results = await Promise.allSettled([starting, ...(closing ? [closing] : [])]);
    await h.target.close();
  }
  expect(results.map(value => value.status)).toEqual(['fulfilled', 'fulfilled']);
  expect(early).toBe(false); expect(retired).toBe(true);
  expect(h.witness.key === null).toBe(true); expect(h.send).not.toHaveBeenCalled();
  expect(h.target.state).toMatchObject({ phase: 'closed', words: null });
});

it('retains the device key through a receive import and admits no collection after close', async () => {
  const h = await fixture('receive');
  let receiving: Promise<void> | undefined, closing: Promise<void> | undefined;
  let retired = false, early: boolean | undefined, borrowed: DeviceKey | null = null;
  let results: PromiseSettledResult<void>[] = [];
  try {
    await h.target.start({ video: {} as HTMLVideoElement });
    expect(h.witness.entered).toBe(false);
    borrowed = h.witness.key; expect(borrowed !== null).toBe(true);
    receiving = observed(h.target.receive());
    await vi.waitFor(() => expect(h.witness.entered).toBe(true), { timeout: 10_000 });
    closing = observed(h.target.close().then(() => { retired = true; }));
    await turn(); early = retired;
    expect(zero(borrowed!)).toBe(false);
  } finally {
    h.release();
    results = await Promise.allSettled([...(receiving ? [receiving] : []), ...(closing ? [closing] : [])]);
    await h.target.close();
  }
  expect(results.map(value => value.status)).toEqual(['fulfilled', 'fulfilled']);
  expect(early).toBe(false); expect(retired).toBe(true);
  expect(h.collect).not.toHaveBeenCalled(); expect(zero(borrowed!)).toBe(true);
  expect(h.target.state).toMatchObject({ phase: 'closed', words: null });
});

it('owns a delayed AUTH import until it retires without signing after close', async () => {
  const h = await fixture('auth');
  const starting = observed(h.target.start({ video: {} as HTMLVideoElement }));
  let closing: Promise<void> | undefined, retired = false, early: boolean | undefined, borrowed: DeviceKey | null = null;
  let results: PromiseSettledResult<void>[] = [];
  try {
    await vi.waitFor(() => expect(h.witness.entered).toBe(true), { timeout: 10_000 });
    borrowed = h.witness.key; expect(borrowed !== null).toBe(true);
    closing = observed(h.target.close().then(() => { retired = true; }));
    await turn(); early = retired;
    expect(zero(borrowed!)).toBe(false);
  } finally {
    h.release();
    results = await Promise.allSettled([starting, ...(closing ? [closing] : [])]);
    await h.target.close();
  }
  expect(results.map(value => value.status)).toEqual(['fulfilled', 'fulfilled']);
  expect(early).toBe(false); expect(retired).toBe(true);
  expect(await h.auth()).toEqual({ kind: 'unavailable', reason: 'closed' });
  expect(h.witness.authCalls).toBe(0); expect(zero(borrowed!)).toBe(true);
});
