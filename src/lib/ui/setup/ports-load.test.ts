import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SetupPortsDeps } from './ports';

afterEach(() => { vi.doUnmock('./signers'); vi.resetModules(); });

async function fixture() {
  vi.resetModules();
  let loaded!: (value: never) => void, failed!: (error: unknown) => void, entered!: () => void;
  const loading = new Promise<never>((resolve, reject) => { loaded = resolve; failed = reject; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const signers = vi.fn(() => { entered(); return loading; });
  vi.doMock('./signers', () => ({ signers }));
  const { setupPorts } = await import('./ports');
  const stop = new Error('rng reached'), rng = { bytes: vi.fn(() => { throw stop; }) }, keyStoreFor = vi.fn();
  const ports = setupPorts({ rng, keyStoreFor } as unknown as SetupPortsDeps);
  return { ports, signers, loaded: () => loaded({} as never), failed, started, rng, keyStoreFor, stop };
}

describe('ordinary first-run cancellation before signer factory completion', () => {
  it('already cancelled entry does not load signers or create any profile keys', async () => {
    const f = await fixture(), abort = new AbortController(); abort.abort();
    f.loaded();
    expect(await f.ports.signIn({ kind: 'qr' }, { onUri: vi.fn(), onChecking: vi.fn(), signal: abort.signal }))
      .toEqual({ ok: false, reason: 'pairing-failed', error: 'AbortError' });
    expect(f.signers).not.toHaveBeenCalled(); expect(f.rng.bytes).not.toHaveBeenCalled(); expect(f.keyStoreFor).not.toHaveBeenCalled();
  });

  it('cancellation while loading returns the normal aborted result before RNG or keystore access', async () => {
    const f = await fixture(), abort = new AbortController();
    const run = f.ports.signIn({ kind: 'bunker', uri: 'bunker://unused' }, { onUri: vi.fn(), onChecking: vi.fn(), signal: abort.signal });
    const outcome = run.then(value => ({ value }), error => ({ error }));
    await f.started; abort.abort(); f.loaded();
    expect(await outcome).toEqual({ value: { ok: false, reason: 'pairing-failed', error: 'AbortError' } });
    expect(f.rng.bytes).not.toHaveBeenCalled(); expect(f.keyStoreFor).not.toHaveBeenCalled();
  });

  it('a live factory completion reaches the actual first-run allocation', async () => {
    const f = await fixture();
    const run = f.ports.signIn({ kind: 'qr' }, { onUri: vi.fn(), onChecking: vi.fn() });
    await f.started; f.loaded();
    await expect(run).rejects.toBe(f.stop); expect(f.rng.bytes).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('a failed factory load uses the normal screen result without allocation (cancelled=%s)', async cancelled => {
    const f = await fixture(), abort = new AbortController();
    const run = f.ports.signIn({ kind: 'qr' }, { onUri: vi.fn(), onChecking: vi.fn(), signal: abort.signal });
    const outcome = run.then(value => ({ value }), error => ({ error }));
    await f.started; if (cancelled) abort.abort(); f.failed(new TypeError('adapter unavailable'));
    expect(await outcome).toEqual({ value: { ok: false, reason: 'pairing-failed', error: cancelled ? 'AbortError' : 'SignerUnavailable' } });
    expect(f.rng.bytes).not.toHaveBeenCalled(); expect(f.keyStoreFor).not.toHaveBeenCalled();
  });
});
