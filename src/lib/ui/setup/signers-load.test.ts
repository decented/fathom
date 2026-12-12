import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClientKey } from '../../core/events/fact-event';

const device = (): ClientKey => ({ pubkey: 'a'.repeat(64), secretKey: new Uint8Array(32).fill(7) }) as ClientKey;
const bunkerUri = `bunker://${'b'.repeat(64)}`;
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.doUnmock('../../platform/browser/signer');
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function fixture() {
  vi.resetModules(); vi.stubEnv('VITE_FATHOM_TEST_SIGNER', '');
  const loading = deferred<void>(), entered = deferred<void>();
  const pairSigner = vi.fn(), pairBunker = vi.fn(), reconnectSigner = vi.fn(), checkAllowAlways = vi.fn();
  const load = vi.fn(async () => { entered.resolve(); await loading.promise; return { pairSigner, pairBunker, reconnectSigner, checkAllowAlways }; });
  vi.doMock('../../platform/browser/signer', load);
  const facade = await import('./signers');
  return { facade, loading, entered, load, pairSigner, pairBunker, reconnectSigner, checkAllowAlways };
}

describe('ordinary signer adapter loading', () => {
  it('keeps the adapter cold until first use and shares the factory load', async () => {
    const f = await fixture();
    expect(f.load).not.toHaveBeenCalled();
    const first = f.facade.signers(), second = f.facade.signers();
    expect(first).toBe(second);
    await f.entered.promise; f.loading.resolve();
    const factory = await first;
    const key = device(), hooks = { client: key, relays: ['wss://example.test'], origin: 'https://fathom.test', onUri: vi.fn() };
    await factory.pair(hooks);
    await factory.pairBunker({ client: key, bunkerUri });
    await factory.reconnect({ client: key, bunkerUri, timeoutMs: 4 });
    const identity = { pubkey: 'c'.repeat(64) } as Parameters<typeof factory.checkAllowAlways>[0];
    await factory.checkAllowAlways(identity);
    expect(f.load).toHaveBeenCalledTimes(1);
    expect(f.pairSigner).toHaveBeenCalledWith(hooks);
    expect(f.pairBunker).toHaveBeenCalledWith({ client: key, bunkerUri });
    expect(f.reconnectSigner).toHaveBeenCalledWith({ client: key, bunkerUri, timeoutMs: 4 });
    expect(f.checkAllowAlways).toHaveBeenCalledWith(identity);
  });

  it.each(['reconnect', 'identity', 'child'] as const)('%s owns borrowed key bytes before loading and wipes only its copy after dispatch settles', async kind => {
    const f = await fixture(), key = device(), expected = key.secretKey.slice();
    const copies: Uint8Array[] = [], slice = key.secretKey.slice.bind(key.secretKey);
    vi.spyOn(key.secretKey, 'slice').mockImplementation(() => { const copy = slice(); copies.push(copy); return copy; });
    const operation = deferred<never>();
    let received: ClientKey | undefined;
    const dispatch = vi.fn((args: { client: ClientKey }) => { received = args.client; return operation.promise; });
    f.pairSigner.mockImplementation(dispatch); f.reconnectSigner.mockImplementation(dispatch);
    const run = kind === 'reconnect'
      ? f.facade.reconnectSigner({ client: key, bunkerUri, timeoutMs: 33 })
      : f.facade.pairSigner({ client: key, relays: ['wss://example.test'], origin: 'https://fathom.test', onUri: vi.fn(), scope: kind });
    const outcome = run.catch((error: unknown) => error);
    expect(copies).toHaveLength(1); expect(copies[0]).toEqual(expected);
    key.secretKey.fill(0);
    await f.entered.promise; f.loading.resolve();
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    expect(received?.secretKey).toBe(copies[0]); expect(received?.secretKey).toEqual(expected);
    expect(dispatch.mock.calls[0]?.[0]).toMatchObject(kind === 'reconnect' ? { timeoutMs: 33, bunkerUri } : { scope: kind });
    operation.reject(null);
    expect(await outcome).toBeNull();
    expect(copies[0]).toEqual(new Uint8Array(32));
  });

  it('wipes the borrowed-key copy after successful adapter dispatch without changing the original', async () => {
    const f = await fixture(), key = device(), expected = key.secretKey.slice();
    let received: ClientKey | undefined;
    const signer = { pubkey: 'b'.repeat(64) };
    f.reconnectSigner.mockImplementation(async (args: { client: ClientKey }) => { received = args.client; return signer; });
    const run = f.facade.reconnectSigner({ client: key, bunkerUri, timeoutMs: 10 });
    await f.entered.promise; f.loading.resolve();
    expect(await run).toBe(signer);
    expect(received?.secretKey).toEqual(new Uint8Array(32)); expect(key.secretKey).toEqual(expected);
  });

  it('pre-aborted pairing does not copy keys or load the adapter', async () => {
    const f = await fixture(), key = device(), abort = new AbortController(); abort.abort();
    f.loading.resolve();
    const copy = vi.spyOn(key.secretKey, 'slice');
    await expect(f.facade.pairSigner({ client: key, relays: [], origin: '', onUri: vi.fn(), signal: abort.signal })).rejects.toHaveProperty('name', 'AbortError');
    expect(copy).not.toHaveBeenCalled(); expect(f.load).not.toHaveBeenCalled();
  });

  it('abort during loading prevents pairing and wipes the temporary key', async () => {
    const f = await fixture(), key = device(), abort = new AbortController();
    let copy: Uint8Array | undefined;
    const slice = key.secretKey.slice.bind(key.secretKey);
    vi.spyOn(key.secretKey, 'slice').mockImplementation(() => copy = slice());
    const run = f.facade.pairSigner({ client: key, relays: [], origin: '', onUri: vi.fn(), signal: abort.signal });
    const outcome = run.then(value => ({ value }), (error: unknown) => ({ error }));
    await f.entered.promise; abort.abort(); f.loading.resolve();
    expect(await outcome).toMatchObject({ error: { name: 'AbortError' } }); expect(f.pairSigner).not.toHaveBeenCalled();
    expect(copy).toEqual(new Uint8Array(32)); expect(key.secretKey).toEqual(new Uint8Array(32).fill(7));
  });

  it('failed adapter fetch is retryable SignerUnavailable, retains its cause and wipes the copy', async () => {
    const f = await fixture(), key = device(), cause = new TypeError('chunk unavailable');
    let copy: Uint8Array | undefined;
    const slice = key.secretKey.slice.bind(key.secretKey);
    vi.spyOn(key.secretKey, 'slice').mockImplementation(() => copy = slice());
    const run = f.facade.reconnectSigner({ client: key, bunkerUri, timeoutMs: 10 });
    const outcome = run.catch((error: unknown) => error);
    await f.entered.promise; f.loading.reject(cause);
    const error = await outcome as Error;
    expect(error.name).toBe('SignerUnavailable');
    // Vitest wraps a rejected async module factory as the actual import error.
    expect(error.cause).toBeInstanceOf(Error);
    expect((error.cause as Error).cause).toBe(cause);
    expect(copy).toEqual(new Uint8Array(32)); expect(f.reconnectSigner).not.toHaveBeenCalled();
  });

  it('shares a pending factory but drops a failed attempt so Retry can load again', async () => {
    const f = await fixture(), first = f.facade.signers(), observed = first.catch((error: unknown) => error);
    await f.entered.promise; f.loading.reject(new TypeError('temporary fetch failure')); await observed;
    const next = f.facade.signers(), nextObserved = next.catch((error: unknown) => error);
    expect(next).not.toBe(first); expect(f.facade.signers()).toBe(next);
    await nextObserved;
  });
});

describe('a connection with its own "Allow always" check (spec 01 §2)', () => {
  it('uses it, and any other connection gets the plain round trip', async () => {
    const f = await fixture();
    f.loading.resolve();
    const factory = await f.facade.signers();
    const own = vi.fn(async () => undefined), withCheck = { pubkey: 'c'.repeat(64), checkAllowAlways: own } as unknown as Parameters<typeof factory.checkAllowAlways>[0];
    await factory.checkAllowAlways(withCheck);
    expect(own).toHaveBeenCalledOnce();
    expect(f.checkAllowAlways).not.toHaveBeenCalled();
    const plain = { pubkey: 'c'.repeat(64) } as Parameters<typeof factory.checkAllowAlways>[0];
    await factory.checkAllowAlways(plain);
    expect(f.checkAllowAlways).toHaveBeenCalledWith(plain);
  });

  it('the runtime port stops at an abort, and a factory with no Android signer is unavailable', async () => {
    const f = await fixture();
    const stop = new AbortController();
    stop.abort();
    const load = vi.fn(async () => { throw new Error('not reached'); });
    await expect(f.facade.connectNip55Signer({ person: 'c'.repeat(64), signal: stop.signal }, load)).rejects.toMatchObject({ name: 'AbortError' });
    expect(load).not.toHaveBeenCalled();
    await expect(f.facade.connectNip55Signer({ person: 'c'.repeat(64) }, async () => ({}) as never)).rejects.toMatchObject({ name: 'SignerUnavailable' });
  });
});
