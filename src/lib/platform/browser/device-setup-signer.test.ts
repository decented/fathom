import type { ClientKey } from '../../core/events/fact-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { newClientKey } from '../../core/events/fact-event';
import { insecureSeededRng } from '../../core/ports';
const lib = vi.hoisted(() => ({ createBunkerSigner: vi.fn(), createBunkerSignerFromNostrConnect: vi.fn() }));
vi.mock('signet-login', async original => {
  const actual = await original<typeof import('signet-login')>();
  return { buildNostrConnectUri: actual.buildNostrConnectUri, ...lib };
});
import { pairDeviceSetupSigner, reconnectDeviceSetupSigner } from './device-setup-signer';
import { checkAllowAlways, SIGNER_PERMS, SIGNER_TIMEOUT_MS } from './signer';

const person = 'a'.repeat(64), peer = 'b'.repeat(64), uri = 'bunker://' + person + '?relay=wss%3A%2F%2Frelay.primal.net&secret=original';
const bareUri = 'bunker://' + person + '?relay=wss%3A%2F%2Frelay.primal.net'; // the stored link without its pairing secret: a reconnect never resends it (01 §2)
const cleanups: (() => void | Promise<void>)[] = [];
beforeEach(() => { lib.createBunkerSigner.mockReset(); lib.createBunkerSignerFromNostrConnect.mockReset(); });
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) { try { await close(); } catch { /* tested first failures */ } } vi.restoreAllMocks(); vi.useRealTimers(); });
function deferred<T = void>() { let resolve!: (value: T | PromiseLike<T>) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
async function turn(): Promise<void> {
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
  else await new Promise<void>(resolve => setTimeout(resolve, 0));
}
function inner() {
  return { pubkey: person, bunkerUri: uri, signEvent: vi.fn(async (template: unknown) => template),
    nip44: { encrypt: vi.fn(async (_peer: string, text: string) => 'ct:' + text), decrypt: vi.fn(async (_peer: string, text: string) => text.slice(3)) },
    nip46: { ping: vi.fn(async () => {}) }, close: vi.fn(async () => {}) };
}
function device() { const value = newClientKey(insecureSeededRng('owned-camera-signer')); cleanups.push(() => { Uint8Array.prototype.fill.call(value.secretKey, 0); }); return value; }
async function connected(signal?: AbortSignal, actual = inner()) {
  const key = device(); lib.createBunkerSigner.mockResolvedValue(actual);
  const signer = await reconnectDeviceSetupSigner({ client: key, bunkerUri: uri, signal }); cleanups.push(() => signer.close());
  const copy = lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey as Uint8Array; return { signer, actual, key, copy };
}
it('reconnects with an independent exact device copy and no fresh pairing/display metadata', async () => {
  const h = await connected(); expect(lib.createBunkerSigner).toHaveBeenCalledTimes(1); expect(lib.createBunkerSignerFromNostrConnect).not.toHaveBeenCalled();
  expect(lib.createBunkerSigner.mock.calls[0]![0]).toEqual({ uri: bareUri, clientSecretKey: h.key.secretKey, timeoutMs: SIGNER_TIMEOUT_MS, requestTimeoutMs: SIGNER_TIMEOUT_MS });
  expect(h.copy).not.toBe(h.key.secretKey); expect(h.signer.pubkey).toBe(person); expect(h.signer.scope).toBe('identity');
  await checkAllowAlways(h.signer); expect(h.actual.nip44.encrypt).toHaveBeenCalledTimes(1); expect(h.actual.nip44.decrypt).toHaveBeenCalledTimes(1);
  await h.signer.close(); expect([...h.copy]).toEqual(Array(32).fill(0)); expect(h.key.secretKey.some(Boolean)).toBe(true); expect(h.actual.close).toHaveBeenCalledTimes(1);
});
it('a reconnect never resends the pairing secret: the stored link goes without `secret`, with the same relays and signer key', async () => {
  for (const link of [`bunker://${person}?relay=wss%3A%2F%2Frelay.primal.net&relay=wss%3A%2F%2Frelay.damus.io&secret=pairing-secret`, `bunker://${person}?secret=pairing-secret&relay=wss%3A%2F%2Frelay.primal.net&relay=wss%3A%2F%2Frelay.damus.io`]) {
    lib.createBunkerSigner.mockReset(); lib.createBunkerSigner.mockResolvedValue(inner());
    const signer = await reconnectDeviceSetupSigner({ client: device(), bunkerUri: link }); cleanups.push(() => signer.close());
    const sent = lib.createBunkerSigner.mock.calls[0]![0].uri as string;
    expect(sent).not.toContain('secret'); expect(sent.startsWith(`bunker://${person}?`)).toBe(true);
    expect(new URL(sent).searchParams.getAll('relay')).toEqual(['wss://relay.primal.net', 'wss://relay.damus.io']);
  }
});
it('pin: the camera pairing link still carries its secret', async () => {
  const onUri = vi.fn(); lib.createBunkerSignerFromNostrConnect.mockResolvedValue(inner());
  const result = await pairDeviceSetupSigner({ client: device(), relays: ['wss://relay.example'], origin: 'https://fathom.example', onUri }); cleanups.push(() => result.signer.close());
  expect(new URL(onUri.mock.calls[0]![0]).searchParams.get('secret')).toMatch(/^[0-9a-f]{32}$/); expect(lib.createBunkerSignerFromNostrConnect.mock.calls[0]![0].uri).toBe(onUri.mock.calls[0]![0]);
});
it('pairs with the actual URI builder, owned relays and exact adult permission ceiling', async () => {
  const actual = inner(), key = device(), relays = ['wss://relay.example'], onUri = vi.fn(); lib.createBunkerSignerFromNostrConnect.mockResolvedValue(actual);
  const result = await pairDeviceSetupSigner({ client: key, relays, origin: 'https://fathom.example', onUri }); cleanups.push(() => result.signer.close());
  expect(result.bunkerUri).toBe(uri); const shown = new URL(onUri.mock.calls[0]![0]); expect(shown.protocol).toBe('nostrconnect:'); expect(shown.hostname).toBe(key.pubkey);
  expect(shown.searchParams.get('perms')?.split(',')).toEqual(SIGNER_PERMS); expect(shown.searchParams.get('relay')).toBe(relays[0]);
  expect(lib.createBunkerSigner).not.toHaveBeenCalled(); expect(lib.createBunkerSignerFromNostrConnect.mock.calls[0]![0].clientSecretKey).not.toBe(key.secretKey);
});
it('captures relay descriptors without invoking a borrowed map or retaining later mutations', async () => {
  const actual = inner(), key = device(), relays = ['wss://original.example'], map = vi.fn(() => relays); Object.defineProperty(relays, 'map', { value: map });
  lib.createBunkerSignerFromNostrConnect.mockResolvedValue(actual); const onUri = vi.fn();
  const running = pairDeviceSetupSigner({ client: key, relays, origin: 'https://fathom.example', onUri }); relays[0] = 'wss://changed.example'; relays.push('wss://extra.example');
  const result = await running; cleanups.push(() => result.signer.close()); expect(map).not.toHaveBeenCalled(); expect(new URL(onUri.mock.calls[0]![0]).searchParams.getAll('relay')).toEqual(['wss://original.example']);
});
it('stops after onUri cancellation before the actual constructor and leaves the caller key owned', async () => {
  const key = device(), abort = new AbortController();
  await expect(pairDeviceSetupSigner({ client: key, relays: ['wss://relay.example'], origin: 'https://fathom.example', signal: abort.signal, onUri() { abort.abort(); } })).rejects.toMatchObject({ name: 'AbortError' });
  expect(lib.createBunkerSignerFromNostrConnect).not.toHaveBeenCalled(); expect(key.secretKey.some(Boolean)).toBe(true);
});
for (const change of ['abort', 'timeout'] as const) it(`retains a ${change} connection attempt through actual late connection and delayed close`, async () => {
  if (change === 'timeout') vi.useFakeTimers();
  const key = device(), attempt = deferred<ReturnType<typeof inner>>(), closing = deferred(), entered = deferred(), actual = inner(), abort = new AbortController();
  actual.close.mockImplementation(async () => { entered.resolve(); await closing.promise; }); lib.createBunkerSigner.mockReturnValue(attempt.promise);
  let settled = false; const running = reconnectDeviceSetupSigner({ client: key, bunkerUri: uri, signal: abort.signal }); const outcome = running.then(value => value, error => error); void outcome.then(() => { settled = true; });
  await vi.waitFor(() => expect(lib.createBunkerSigner).toHaveBeenCalledTimes(1)); const copy = lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey as Uint8Array;
  try {
    if (change === 'abort') abort.abort(); else await vi.advanceTimersByTimeAsync(SIGNER_TIMEOUT_MS);
    await turn();
    expect(settled).toBe(false); expect(copy).toEqual(key.secretKey); attempt.resolve(actual); await entered.promise;
    expect(settled).toBe(false); expect(copy).toEqual(key.secretKey);
  } finally { attempt.resolve(actual); closing.resolve(); }
  expect(await outcome).toMatchObject({ name: change === 'abort' ? 'AbortError' : 'TimeoutError' }); expect([...copy]).toEqual(Array(32).fill(0)); expect(key.secretKey.some(Boolean)).toBe(true);
});
for (const request of ['encrypt', 'decrypt', 'sign', 'ping'] as const) it(`retains ${request} timeout through actual request and actual close`, async () => {
  vi.useFakeTimers(); const raw = deferred<any>(), closing = deferred(), actual = inner(); actual.close.mockImplementation(() => closing.promise);
  if (request === 'encrypt') actual.nip44.encrypt.mockImplementation(() => raw.promise);
  if (request === 'decrypt') actual.nip44.decrypt.mockImplementation(() => raw.promise);
  if (request === 'sign') actual.signEvent.mockImplementation(() => raw.promise);
  if (request === 'ping') actual.nip46.ping.mockImplementation(() => raw.promise);
  const h = await connected(undefined, actual); let settled = false;
  const running = request === 'encrypt' ? h.signer.nip44.encrypt(peer, 'text') : request === 'decrypt' ? h.signer.nip44.decrypt(peer, 'ciphertext')
    : request === 'sign' ? h.signer.signEvent({ kind: 4464, created_at: 1, tags: [], content: '' }) : h.signer.ping();
  const outcome = running.then(value => value, error => error); void outcome.then(() => { settled = true; });
  try {
    await vi.advanceTimersByTimeAsync(SIGNER_TIMEOUT_MS); expect(actual.close).toHaveBeenCalledTimes(1); expect(settled).toBe(false); expect(h.copy).toEqual(h.key.secretKey);
    raw.resolve(request === 'ping' ? undefined : 'late'); await turn(); expect(settled).toBe(false);
  } finally { raw.resolve('late'); closing.resolve(); }
  expect(await outcome).toMatchObject({ name: 'TimeoutError' }); await expect(h.signer.close()).rejects.toMatchObject({ name: 'TimeoutError' }); expect([...h.copy]).toEqual(Array(32).fill(0));
});
it('explicit close drains an abandoned actual request before wiping and rejects its late response', async () => {
  const raw = deferred<string>(), actual = inner(); actual.nip44.encrypt.mockImplementation(() => raw.promise); const h = await connected(undefined, actual);
  const running = h.signer.nip44.encrypt(peer, 'text'), outcome = running.then(value => value, error => error); await vi.waitFor(() => expect(actual.nip44.encrypt).toHaveBeenCalledTimes(1));
  const closing = h.signer.close(), closed = closing.then(() => null, error => error); let settled = false; void closed.then(() => { settled = true; });
  try { await turn(); expect(settled).toBe(false); expect(h.copy).toEqual(h.key.secretKey); }
  finally { raw.resolve('late'); }
  expect(await outcome).toMatchObject({ name: 'SignerUnavailable' }); expect(await closed).toMatchObject({ name: 'SignerUnavailable' }); expect([...h.copy]).toEqual(Array(32).fill(0));
});
it('owns the signing template and nested tags synchronously before deferred SDK dispatch', async () => {
  const h = await connected(), template = { kind: 4464, created_at: 1, tags: [['p', peer]], content: 'original' }, pending = h.signer.signEvent(template);
  template.content = 'changed'; template.tags[0]![1] = person; await pending;
  expect(h.actual.signEvent).toHaveBeenCalledWith({ kind: 4464, created_at: 1, tags: [['p', peer]], content: 'original' });
});
for (const request of ['sign', 'encrypt', 'decrypt', 'ping'] as const) it(`fences a ${request} method getter abort before actual provider dispatch`, async () => {
  const abort = new AbortController(), h = await connected(abort.signal), dispatch = vi.fn(async () => 'forbidden');
  const target = request === 'sign' ? h.actual : request === 'ping' ? h.actual.nip46 : h.actual.nip44, name = request === 'sign' ? 'signEvent' : request;
  Object.defineProperty(target, name, { configurable: true, get() { abort.abort(); return dispatch; } });
  const running = request === 'sign' ? h.signer.signEvent({ kind: 4464, created_at: 1, tags: [], content: '' }) : request === 'ping' ? h.signer.ping()
    : request === 'encrypt' ? h.signer.nip44.encrypt(peer, 'text') : h.signer.nip44.decrypt(peer, 'ciphertext');
  await expect(running).rejects.toMatchObject({ name: 'AbortError' }); expect(dispatch).not.toHaveBeenCalled();
});
for (const port of ['nip44', 'nip46'] as const) it(`stops at a ${port} capability getter abort without looking up its method`, async () => {
  const abort = new AbortController(), h = await connected(abort.signal), method = vi.fn(() => vi.fn(async () => 'forbidden'));
  const capability = port === 'nip44' ? { get encrypt() { return method(); } } : { get ping() { return method(); } };
  Object.defineProperty(h.actual, port, { get() { abort.abort(); return capability; } });
  await expect(port === 'nip44' ? h.signer.nip44.encrypt(peer, 'text') : h.signer.ping()).rejects.toMatchObject({ name: 'AbortError' }); expect(method).not.toHaveBeenCalled();
});
for (const request of ['sign', 'encrypt', 'decrypt', 'ping'] as const) it(`fences a ${request} method getter close before actual provider dispatch`, async () => {
  const h = await connected(), dispatch = vi.fn(async () => 'forbidden');
  const target = request === 'sign' ? h.actual : request === 'ping' ? h.actual.nip46 : h.actual.nip44, name = request === 'sign' ? 'signEvent' : request;
  Object.defineProperty(target, name, { configurable: true, get() { void h.signer.close().catch(() => {}); return dispatch; } });
  const running = request === 'sign' ? h.signer.signEvent({ kind: 4464, created_at: 1, tags: [], content: '' }) : request === 'ping' ? h.signer.ping()
    : request === 'encrypt' ? h.signer.nip44.encrypt(peer, 'text') : h.signer.nip44.decrypt(peer, 'ciphertext');
  await expect(running).rejects.toMatchObject({ name: 'SignerUnavailable' }); expect(dispatch).not.toHaveBeenCalled();
});
for (const path of ['reconnect', 'pair'] as const) it(`closes an adopted ${path} connection before rejecting queued getter cancellation`, async () => {
  const key = device(), abort = new AbortController(), actual = inner(), entered = deferred(), release = deferred();
  Object.defineProperty(actual, 'bunkerUri', { get() { queueMicrotask(() => abort.abort()); return uri; } });
  actual.close.mockImplementation(async () => { entered.resolve(); await release.promise; });
  lib.createBunkerSigner.mockResolvedValue(actual); lib.createBunkerSignerFromNostrConnect.mockResolvedValue(actual);
  const running = path === 'reconnect' ? reconnectDeviceSetupSigner({ client: key, bunkerUri: uri, signal: abort.signal })
    : pairDeviceSetupSigner({ client: key, relays: ['wss://relay.example'], origin: 'https://fathom.example', signal: abort.signal, onUri() {} });
  let settled = false; const outcome = running.then(value => value, error => error); void outcome.then(() => { settled = true; });
  const adopted = outcome.then(value => {
    if (value && typeof value === 'object') { const signer = 'signer' in value ? value.signer : 'close' in value ? value : null; if (signer && typeof signer.close === 'function') cleanups.push(() => signer.close()); }
    return 'settled';
  });
  const handoff = await Promise.race([entered.promise.then(() => 'closing'), adopted]);
  const copy = (path === 'reconnect' ? lib.createBunkerSigner : lib.createBunkerSignerFromNostrConnect).mock.calls[0]![0].clientSecretKey as Uint8Array;
  try { expect(handoff).toBe('closing'); expect(settled).toBe(false); expect(copy).toEqual(key.secretKey); } finally { release.resolve(); }
  expect(await outcome).toMatchObject({ name: 'AbortError' }); expect(actual.close).toHaveBeenCalledTimes(1); expect([...copy]).toEqual(Array(32).fill(0));
});
it('retains abort through the actual request settling while its initiated close remains delayed', async () => {
  const abort = new AbortController(), actual = inner(), raw = deferred<string>(), close = deferred(), entered = deferred();
  actual.nip44.encrypt.mockImplementation(() => raw.promise); actual.close.mockImplementation(async () => { entered.resolve(); await close.promise; });
  const h = await connected(abort.signal, actual), running = h.signer.nip44.encrypt(peer, 'text'), outcome = running.then(value => value, error => error); let settled = false; void outcome.then(() => { settled = true; });
  await vi.waitFor(() => expect(actual.nip44.encrypt).toHaveBeenCalledTimes(1));
  try { abort.abort(); await entered.promise; raw.resolve('late'); await turn(); expect(settled).toBe(false); expect(h.copy).toEqual(h.key.secretKey); }
  finally { raw.resolve('late'); close.resolve(); }
  expect(await outcome).toMatchObject({ name: 'AbortError' }); await expect(h.signer.close()).rejects.toMatchObject({ name: 'AbortError' }); expect([...h.copy]).toEqual(Array(32).fill(0));
});
it('retains a first mapped falsy request cause through a different close failure', async () => {
  const actual = inner(); actual.nip46.ping.mockRejectedValue(false); actual.close.mockRejectedValue(new Error('later close'));
  const h = await connected(undefined, actual), reason = await h.signer.ping().then(() => null, error => error);
  expect(reason).toMatchObject({ name: 'SignerRejected', cause: false }); await expect(h.signer.close()).rejects.toBe(reason); expect([...h.copy]).toEqual(Array(32).fill(0));
});
it('retains a first falsy adoption getter cause through actual delayed failing close', async () => {
  const actual = inner(), key = device(), entered = deferred(), release = deferred(); Object.defineProperty(actual, 'pubkey', { get() { throw false; } });
  actual.close.mockImplementation(async () => { entered.resolve(); await release.promise; throw new Error('later close'); }); lib.createBunkerSigner.mockResolvedValue(actual);
  const outcome = reconnectDeviceSetupSigner({ client: key, bunkerUri: uri }).then(value => value, error => error); let settled = false; void outcome.then(() => { settled = true; });
  await entered.promise; const copy = lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey as Uint8Array;
  try { expect(settled).toBe(false); expect(copy).toEqual(key.secretKey); } finally { release.resolve(); }
  expect(await outcome).toBe(false); expect([...copy]).toEqual(Array(32).fill(0));
});
it('owns and wipes bytes intrinsically without invoking caller slice or fill methods', async () => {
  const key = device(), original = new Uint8Array(key.secretKey), slice = vi.fn(() => { throw Error('borrowed slice'); }), fill = vi.fn(() => { throw Error('borrowed fill'); });
  Object.assign(key.secretKey, { slice, fill }); lib.createBunkerSigner.mockResolvedValue(inner());
  const signer = await reconnectDeviceSetupSigner({ client: key, bunkerUri: uri }); cleanups.push(() => signer.close()); await signer.close();
  expect(slice).not.toHaveBeenCalled(); expect(fill).not.toHaveBeenCalled(); expect(new Uint8Array(key.secretKey)).toEqual(original);
});
it('idempotent close shares actual cleanup and preserves a first falsy native close cause', async () => {
  const actual = inner(); actual.close.mockRejectedValue(0); const h = await connected(undefined, actual), first = h.signer.close(), second = h.signer.close();
  expect(first).toBe(second); await expect(first).rejects.toBe(0); await expect(second).rejects.toBe(0); expect(actual.close).toHaveBeenCalledTimes(1); expect([...h.copy]).toEqual(Array(32).fill(0));
});
it('does not start an already-aborted constructor or change caller-owned bytes', async () => {
  const key = device(), abort = new AbortController(), original = new Uint8Array(key.secretKey); abort.abort();
  await expect(reconnectDeviceSetupSigner({ client: key, bunkerUri: uri, signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' }); expect(lib.createBunkerSigner).not.toHaveBeenCalled(); expect(key.secretKey).toEqual(original);
});
for (const fault of ['short', 'long', 'zero-scalar', 'mismatch'] as const) it(`refuses ${fault} device material before actual constructor dispatch`, async () => {
  const key = device(), input = { pubkey: fault === 'mismatch' ? peer : key.pubkey, secretKey: fault === 'short' ? new Uint8Array(31) : fault === 'long' ? new Uint8Array(33) : fault === 'zero-scalar' ? new Uint8Array(32) : key.secretKey }, original = new Uint8Array(input.secretKey);
  await expect(reconnectDeviceSetupSigner({ client: input as ClientKey, bunkerUri: uri })).rejects.toBeDefined(); expect(lib.createBunkerSigner).not.toHaveBeenCalled(); expect(input.secretKey).toEqual(original);
});
for (const invalid of ['nope', 'bunker://' + person + '?relay=bad\nrelay', 'bunker://' + person + '?x=' + 'x'.repeat(8192)]) it('refuses a malformed or oversized URI before actual constructor dispatch', async () => {
  await expect(reconnectDeviceSetupSigner({ client: device(), bunkerUri: invalid })).rejects.toBeInstanceOf(TypeError); expect(lib.createBunkerSigner).not.toHaveBeenCalled();
});
for (const fault of ['hole', 'getter', 'large'] as const) it(`refuses ${fault} relays without invoking getters or starting actual pairing`, async () => {
  const key = device(), relays = fault === 'hole' ? Array<string>(1) : fault === 'large' ? Array<string>(17).fill('wss://relay.example') : ['wss://relay.example'], getter = vi.fn(() => 'wss://foreign.example');
  if (fault === 'getter') Object.defineProperty(relays, '0', { get: getter });
  await expect(pairDeviceSetupSigner({ client: key, relays, origin: 'https://fathom.example', onUri() {} })).rejects.toBeInstanceOf(TypeError);
  expect(getter).not.toHaveBeenCalled(); expect(lib.createBunkerSignerFromNostrConnect).not.toHaveBeenCalled();
});
for (const fault of ['1059', 'extra', 'large', 'tag-hole', 'getter'] as const) it(`refuses ${fault} signing templates without actual sign dispatch`, async () => {
  const h = await connected(), getter = vi.fn(() => 'forbidden'), template = { kind: fault === '1059' ? 1059 : 4464, created_at: 1, tags: fault === 'tag-hole' ? [Array<string>(1)] : [], content: fault === 'large' ? 'x'.repeat(65537) : '' };
  if (fault === 'extra') Object.assign(template, { pubkey: person }); if (fault === 'getter') Object.defineProperty(template, 'content', { enumerable: true, get: getter });
  await expect(h.signer.signEvent(template)).rejects.toBeInstanceOf(TypeError); expect(h.actual.signEvent).not.toHaveBeenCalled(); expect(getter).not.toHaveBeenCalled();
  await expect(h.signer.close()).rejects.toBeInstanceOf(TypeError); expect([...h.copy]).toEqual(Array(32).fill(0));
});
it('retains timeout as first reason when the actual constructor rejects falsy after cancellation', async () => {
  vi.useFakeTimers(); const key = device(), attempt = deferred<ReturnType<typeof inner>>(); lib.createBunkerSigner.mockReturnValue(attempt.promise);
  const running = reconnectDeviceSetupSigner({ client: key, bunkerUri: uri }), outcome = running.then(value => value, error => error);
  await vi.waitFor(() => expect(lib.createBunkerSigner).toHaveBeenCalledTimes(1)); const copy = lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey as Uint8Array;
  await vi.advanceTimersByTimeAsync(SIGNER_TIMEOUT_MS); attempt.reject(false); expect(await outcome).toMatchObject({ name: 'TimeoutError' }); expect([...copy]).toEqual(Array(32).fill(0));
});
