import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ClientKey } from '../../core/events/fact-event';

// Actual ordinary adapter with controlled SDK method promises. This proves its
// physical SDK lifetime primitive, not root admission/key-allocation joining.
const lib = vi.hoisted(() => ({ createBunkerSigner: vi.fn(), createBunkerSignerFromNostrConnect: vi.fn() }));
vi.mock('signet-login', () => ({ ...lib, buildNostrConnectUri: () => 'nostrconnect://controlled' }));
let adapter: typeof import('./signer');
const cleanup: (() => void | Promise<void>)[] = [];
beforeEach(async () => { vi.resetModules(); lib.createBunkerSigner.mockReset(); lib.createBunkerSignerFromNostrConnect.mockReset(); adapter = await import('./signer'); });
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  await adapter.retireOrdinarySignerConnections().catch(() => {});
  vi.restoreAllMocks(); vi.clearAllTimers(); vi.useRealTimers();
});
const person = 'b'.repeat(64), uri = 'bunker://' + person + '?relay=wss%3A%2F%2Fexample.test';
const template = { kind: 4461, created_at: 1, tags: [] as string[][], content: 'ordinary' };
const signed = { ...template, pubkey: person, id: 'c'.repeat(64), sig: 'd'.repeat(128) };
const device = (): ClientKey => ({ pubkey: 'a'.repeat(64), secretKey: new Uint8Array(32).fill(17) }) as ClientKey;
function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const outcome = <T>(p: Promise<T>) => p.then(value => ({ value }), error => ({ error }));
function rawSigner() {
  return { pubkey: person, bunkerUri: uri, signEvent: vi.fn(async () => signed),
    nip44: { encrypt: vi.fn(async (_peer: string, text: string) => 'ct:' + text), decrypt: vi.fn(async (_peer: string, text: string) => text.slice(3)) },
    nip46: { ping: vi.fn(async () => {}) }, close: vi.fn(async () => {}) };
}
async function connected() {
  const raw = rawSigner(), key = device(); lib.createBunkerSigner.mockResolvedValue(raw);
  const signer = await adapter.reconnectSigner({ client: key, bunkerUri: uri }); cleanup.push(() => signer.close().catch(() => {}));
  return { raw, signer, key, copy: lib.createBunkerSigner.mock.calls.at(-1)![0].clientSecretKey as Uint8Array };
}

it('private retirement closes a live ordinary connection and wipes only its independent copy', async () => {
  const h = await connected(), original = h.key.secretKey.slice();
  expect(h.copy).not.toBe(h.key.secretKey); const retired = adapter.retireOrdinarySignerConnections();
  await tick(); expect(h.raw.close).toHaveBeenCalledTimes(1); await retired;
  expect(h.raw.close).toHaveBeenCalledTimes(1); expect(h.copy).toEqual(new Uint8Array(32)); expect(h.key.secretKey).toEqual(original);
  expect(await outcome(h.signer.ping())).toMatchObject({ error: { name: 'SignerUnavailable' } });
});

it('ordinary close stays prompt while private retirement waits for an abandoned actual SDK request', async () => {
  const h = await connected(), request = deferred<typeof signed>(); cleanup.push(() => request.resolve(signed));
  h.raw.signEvent.mockImplementation(() => request.promise);
  const call = outcome(h.signer.signEvent(template)); let closed = false; const closing = h.signer.close().then(() => { closed = true; });
  await tick(); expect(closed).toBe(true); await closing;
  expect(h.raw.close).toHaveBeenCalledTimes(1); expect(h.copy.some(Boolean)).toBe(true);
  let done = false; const retired = adapter.retireOrdinarySignerConnections().then(() => { done = true; });
  await tick(); expect(done).toBe(false); request.resolve(signed); await call; await retired;
  expect(h.copy).toEqual(new Uint8Array(32));
});

it('actual close settlement is retained through ordinary repeated close and private handoff', async () => {
  const h = await connected(), close = deferred<void>(); cleanup.push(() => close.resolve()); h.raw.close.mockImplementation(() => close.promise);
  const closing = h.signer.close(); let repeated = false; void h.signer.close().then(() => { repeated = true; });
  await tick(); expect(repeated).toBe(true);
  let done = false; const retired = adapter.retireOrdinarySignerConnections().then(() => { done = true; });
  await tick(); expect(done).toBe(false); expect(h.copy.some(Boolean)).toBe(true);
  close.resolve(); await closing; await retired; expect(h.raw.close).toHaveBeenCalledTimes(1); expect(h.copy).toEqual(new Uint8Array(32));
});

it('a five-minute constructor ceiling returns promptly but retains its actual late connection and close', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const late = deferred<ReturnType<typeof rawSigner>>(), close = deferred<void>(), raw = rawSigner(); raw.close.mockImplementation(() => close.promise);
  cleanup.push(() => { late.resolve(raw); close.resolve(); }); lib.createBunkerSigner.mockReturnValue(late.promise);
  const attempt = outcome(adapter.reconnectSigner({ client: device(), bunkerUri: uri }));
  await vi.waitFor(() => expect(lib.createBunkerSigner).toHaveBeenCalledTimes(1));
  const copy = lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey as Uint8Array;
  await vi.advanceTimersByTimeAsync(adapter.SIGNER_TIMEOUT_MS); expect(await attempt).toMatchObject({ error: { name: 'TimeoutError' } });
  let done = false; const retired = adapter.retireOrdinarySignerConnections().then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(0); expect(done).toBe(false); expect(copy.some(Boolean)).toBe(true);
  late.resolve(raw); await vi.waitFor(() => expect(raw.close).toHaveBeenCalledTimes(1)); expect(done).toBe(false); expect(copy.some(Boolean)).toBe(true);
  close.resolve(); await retired; expect(copy).toEqual(new Uint8Array(32));
});

it('private retirement aborts the logical reconnect but owns its actual constructor until late cleanup', async () => {
  const late = deferred<ReturnType<typeof rawSigner>>(), close = deferred<void>(), raw = rawSigner(); raw.close.mockImplementation(() => close.promise);
  cleanup.push(() => { late.resolve(raw); close.resolve(); }); lib.createBunkerSigner.mockReturnValue(late.promise);
  let logical = false; const attempt = outcome(adapter.reconnectSigner({ client: device(), bunkerUri: uri })).finally(() => { logical = true; });
  await vi.waitFor(() => expect(lib.createBunkerSigner).toHaveBeenCalledTimes(1));
  let done = false; const retired = adapter.retireOrdinarySignerConnections().then(() => { done = true; });
  await tick(); expect(logical).toBe(true);
  expect(await attempt).toMatchObject({ error: { name: 'AbortError' } }); expect(done).toBe(false);
  late.resolve(raw); await vi.waitFor(() => expect(raw.close).toHaveBeenCalledTimes(1)); expect(done).toBe(false);
  close.resolve(); await retired; expect(lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey).toEqual(new Uint8Array(32));
});

it('a request ceiling does not erase the real request from the later private retirement', async () => {
  const h = await connected(), request = deferred<typeof signed>(); cleanup.push(() => request.resolve(signed));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); h.raw.signEvent.mockImplementation(() => request.promise);
  const call = outcome(h.signer.signEvent(template)); await vi.advanceTimersByTimeAsync(adapter.SIGNER_TIMEOUT_MS);
  expect(await call).toMatchObject({ error: { name: 'TimeoutError' } }); await h.signer.close(); expect(h.copy.some(Boolean)).toBe(true);
  let done = false; const retired = adapter.retireOrdinarySignerConnections().then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(0); expect(done).toBe(false); request.resolve(signed); await retired; expect(h.copy).toEqual(new Uint8Array(32));
});

it.each([false, null, 0])('an actual close failure %s remains a private hold after ordinary cleanup and on Retry', async cause => {
  const h = await connected(); h.raw.close.mockRejectedValue(cause);
  expect(await outcome(h.signer.close())).toEqual({ error: cause }); expect(h.copy).toEqual(new Uint8Array(32));
  expect(await outcome(adapter.retireOrdinarySignerConnections())).toEqual({ error: cause });
  expect(await outcome(adapter.retireOrdinarySignerConnections())).toEqual({ error: cause }); expect(h.raw.close).toHaveBeenCalledTimes(1);
});

it('method getter reentrancy cannot dispatch new SDK work after private retirement started', async () => {
  const h = await connected(), send = vi.fn(async () => signed); let retired: Promise<void> | null = null;
  Object.defineProperty(h.raw, 'signEvent', { get() { retired = adapter.retireOrdinarySignerConnections(); return send; } });
  expect(await outcome(h.signer.signEvent(template))).toMatchObject({ error: { name: 'SignerUnavailable' } });
  await retired; expect(send).not.toHaveBeenCalled(); expect(h.raw.close).toHaveBeenCalledTimes(1); expect(h.copy).toEqual(new Uint8Array(32));
});

it('private handoff waits for every independent ordinary connection without wiping a borrowed key', async () => {
  const first = await connected(), second = await connected(), gate = deferred<void>(); cleanup.push(() => gate.resolve());
  second.raw.close.mockImplementation(() => gate.promise); let done = false;
  const retired = adapter.retireOrdinarySignerConnections().then(() => { done = true; });
  await tick(); expect(first.copy).toEqual(new Uint8Array(32)); expect(second.copy.some(Boolean)).toBe(true); expect(done).toBe(false);
  gate.resolve(); await retired; expect(second.copy).toEqual(new Uint8Array(32)); expect(first.key.secretKey.some(Boolean)).toBe(true); expect(second.key.secretKey.some(Boolean)).toBe(true);
});

it.each(['pubkey', 'bunkerUri'] as const)('a %s getter that starts retirement cannot orphan its acquired actual connection', async field => {
  const raw = rawSigner(), gate = deferred<void>(); cleanup.push(() => gate.resolve()); raw.close.mockImplementation(() => gate.promise);
  let retired: Promise<void> | null = null;
  Object.defineProperty(raw, field, { get() { retired ??= adapter.retireOrdinarySignerConnections(); return field === 'pubkey' ? person : uri; } });
  lib.createBunkerSigner.mockResolvedValue(raw);
  expect(await outcome(adapter.reconnectSigner({ client: device(), bunkerUri: uri }))).toMatchObject({ error: { name: 'AbortError' } });
  await vi.waitFor(() => expect(raw.close).toHaveBeenCalledTimes(1)); expect(lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey.some(Boolean)).toBe(true);
  gate.resolve(); await retired; expect(lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey).toEqual(new Uint8Array(32));
});

it.each([false, null])('an actual late-close failure %s survives an earlier logical constructor abort', async cause => {
  const late = deferred<ReturnType<typeof rawSigner>>(), raw = rawSigner(); cleanup.push(() => late.resolve(raw)); raw.close.mockRejectedValue(cause);
  lib.createBunkerSigner.mockReturnValue(late.promise);
  const attempt = outcome(adapter.reconnectSigner({ client: device(), bunkerUri: uri })); await vi.waitFor(() => expect(lib.createBunkerSigner).toHaveBeenCalledTimes(1));
  const retired = outcome(adapter.retireOrdinarySignerConnections()); expect(await attempt).toMatchObject({ error: { name: 'AbortError' } });
  late.resolve(raw); expect(await retired).toEqual({ error: cause }); expect(raw.close).toHaveBeenCalledTimes(1); expect(lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey).toEqual(new Uint8Array(32));
});
