import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { newClientKey, newDeviceKey } from '../core/events/fact-event';
import { OpeningScope } from '../core/opening';
import { insecureSeededRng, memoryKeyStore } from '../core/ports';
import { toHex, utf8 } from '../core/bytes';
import { DeviceSetupProtectedRead } from '../core/sync/device-setup-protected-read';
import { DeviceSetupReads } from '../core/sync/device-setup-store';
import { reconnectDeviceSetupSigner } from '../platform/browser/device-setup-signer';
import { createDeviceSetupPhaseSigner } from './device-setup-phase-signer';

// Real strict browser adapter and metered protected reader, with the
// Signet SDK's returned method promises controlled at its module boundary. These
// tests establish no family, native profile-writer or production SDK authority.
const lib = vi.hoisted(() => ({ createBunkerSigner: vi.fn() }));
vi.mock('signet-login', () => lib);
const person = 'a'.repeat(64), uri = 'bunker://' + person + '?relay=wss%3A%2F%2Frelay.primal.net';
const template = { kind: 4461, created_at: 1, tags: [] as string[][], content: 'phase' };
function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const cleanup: (() => void | Promise<void>)[] = [];
beforeEach(() => { lib.createBunkerSigner.mockReset(); });
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) { try { await close(); } catch { /* first causes are asserted by individual tests */ } }
  vi.restoreAllMocks();
});
function inner() {
  return { pubkey: person, bunkerUri: uri,
    signEvent: vi.fn(async (value: typeof template) => ({ ...value, pubkey: person, id: 'b'.repeat(64), sig: 'c'.repeat(128) })),
    nip44: { encrypt: vi.fn(async (_peer: string, text: string) => 'ct:' + text), decrypt: vi.fn(async (_peer: string, text: string) => text.slice(3)) },
    nip46: { ping: vi.fn(async () => {}) }, close: vi.fn(async () => {}) };
}
async function fixture(storedUri = uri) {
  const device = newDeviceKey(insecureSeededRng('phase-signer-owner')), session = newClientKey(insecureSeededRng('phase-signer-session')), scope = new OpeningScope(), keys = memoryKeyStore(), raw = inner();
  await keys.put('signer', utf8(storedUri)); await keys.put('session', utf8(toHex(session.secretKey))); lib.createBunkerSigner.mockResolvedValue(raw);
  const check = (): void => scope.check();
  const reads = new DeviceSetupReads({ meta: async () => null, metaNames: async () => ({ names: [], more: false }) }, scope, check);
  const reader = new DeviceSetupProtectedRead({ source: keys, reads, scope, check });
  let borrowedCopy: Uint8Array | null = null;
  const connect = vi.fn((args: Parameters<typeof reconnectDeviceSetupSigner>[0]) => { borrowedCopy = args.client.secretKey; return reconnectDeviceSetupSigner(args); });
  const owner = createDeviceSetupPhaseSigner({ person, device: device.pubkey, connect, scope, check });
  cleanup.push(() => { scope.cancel(); device.secretKey.fill(0); }, () => reader.close(), () => owner.close());
  return { owner, reader, reads, keys, device, session, scope, raw, connect, get borrowedCopy() { return borrowedCopy; } };
}

it('keeps an independent owned signer after the original readonly key scope retires', async () => {
  const h = await fixture(), original = h.session.secretKey.slice();
  const signer = await h.owner.open(h.reader, h.device), own = h.borrowedCopy!;
  const sdk = lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey as Uint8Array;
  expect(h.connect.mock.calls[0]![0].client.pubkey).toBe(h.session.pubkey); expect(h.connect.mock.calls[0]![0].client.pubkey).not.toBe(h.device.pubkey);
  expect(sdk).not.toBe(own); expect(own).toEqual(original); expect(sdk).toEqual(original);
  await h.reader.close(); h.device.secretKey.fill(0);
  expect(h.owner.signer()).toBe(signer); await signer.nip44.encrypt(person, 'proof');
  await h.owner.close(); expect(own).toEqual(new Uint8Array(32)); expect(sdk).toEqual(new Uint8Array(32));
  expect(h.raw.close).toHaveBeenCalledTimes(1); expect(() => h.owner.signer()).toThrow();
});

it('waits for an abandoned actual SDK request and close before wiping either retained copy', async () => {
  const h = await fixture(), request = deferred<Awaited<ReturnType<typeof h.raw.signEvent>>>(), closed = deferred<void>();
  h.raw.signEvent.mockImplementation(() => request.promise); h.raw.close.mockImplementation(() => closed.promise);
  cleanup.push(() => { request.resolve({ ...template, pubkey: person, id: 'b'.repeat(64), sig: 'c'.repeat(128) }); closed.resolve(); });
  const signer = await h.owner.open(h.reader, h.device), own = h.borrowedCopy!;
  const sdk = lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey as Uint8Array;
  const call = signer.signEvent(template).catch((error: unknown) => error); await tick(); h.scope.cancel();
  let retired = false; const closing = h.owner.close().catch((error: unknown) => error).finally(() => { retired = true; });
  expect(h.owner.close()).not.toBeNull(); await tick(); expect(retired).toBe(false);
  expect(own.some(Boolean)).toBe(true); expect(sdk.some(Boolean)).toBe(true);
  request.resolve({ ...template, pubkey: person, id: 'b'.repeat(64), sig: 'c'.repeat(128) }); await tick();
  expect(retired).toBe(false); closed.resolve();
  expect(await call).toMatchObject({ name: 'AbortError' }); expect(await closing).toMatchObject({ name: 'AbortError' });
  expect(own).toEqual(new Uint8Array(32)); expect(sdk).toEqual(new Uint8Array(32));
});

it('adopts and closes a late real strict-adapter connection after cancellation', async () => {
  const h = await fixture(), connected = deferred<ReturnType<typeof inner>>(), close = deferred<void>();
  lib.createBunkerSigner.mockReturnValue(connected.promise); h.raw.close.mockImplementation(() => close.promise);
  cleanup.push(() => { connected.resolve(h.raw); close.resolve(); });
  const opening = h.owner.open(h.reader, h.device).catch((error: unknown) => error);
  await vi.waitFor(() => expect(lib.createBunkerSigner).toHaveBeenCalledTimes(1));
  const own = h.borrowedCopy!, sdk = lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey as Uint8Array;
  h.scope.cancel(); let retired = false; const closing = h.owner.close().catch((error: unknown) => error).finally(() => { retired = true; });
  connected.resolve(h.raw); await tick(); expect(h.raw.close).toHaveBeenCalledTimes(1); expect(retired).toBe(false);
  expect(own.some(Boolean)).toBe(true); expect(sdk.some(Boolean)).toBe(true); close.resolve();
  expect(await opening).toMatchObject({ name: 'AbortError' }); await closing;
  expect(own).toEqual(new Uint8Array(32)); expect(sdk).toEqual(new Uint8Array(32));
});

it('a wrong actual signer identity closes its acquired connection before rejecting', async () => {
  const h = await fixture(), close = deferred<void>(); h.raw.pubkey = 'd'.repeat(64); h.raw.close.mockImplementation(() => close.promise);
  cleanup.push(() => close.resolve());
  let settled = false; const opening = h.owner.open(h.reader, h.device).catch((error: unknown) => { settled = true; return error; });
  await vi.waitFor(() => expect(h.raw.close).toHaveBeenCalledTimes(1)); expect(settled).toBe(false);
  close.resolve(); expect(await opening).toBeInstanceOf(TypeError); expect(h.borrowedCopy).toEqual(new Uint8Array(32));
});

it.each([false, null])('preserves an actual falsy close rejection %s through key wiping', async cause => {
  const h = await fixture(); h.raw.close.mockRejectedValue(cause); await h.owner.open(h.reader, h.device);
  const first = h.owner.close(); expect(h.owner.close()).toBe(first);
  expect(await first.then(value => ({ value }), error => ({ error }))).toEqual({ error: cause });
  expect(h.borrowedCopy).toEqual(new Uint8Array(32));
});

it.each(['not a URI', 'bunker://' + person + '\n', 'x'.repeat(8193)])('refuses malformed stored credentials without SDK dispatch', async stored => {
  const h = await fixture(stored); await expect(h.owner.open(h.reader, h.device)).rejects.toBeInstanceOf(TypeError);
  expect(h.connect).not.toHaveBeenCalled(); expect(lib.createBunkerSigner).not.toHaveBeenCalled();
});

it('already cancelled entry never calls its protected reader or SDK factory', async () => {
  const h = await fixture(), get = vi.spyOn(h.reader, 'get'); h.scope.cancel();
  await expect(h.owner.open(h.reader, h.device)).rejects.toMatchObject({ name: 'AbortError' });
  expect(get).not.toHaveBeenCalled(); expect(h.connect).not.toHaveBeenCalled();
});

it('retains a delayed protected-reader result through close and clears the late returned URI', async () => {
  const h = await fixture(), read = deferred<Uint8Array | null>(), late = utf8(uri);
  cleanup.push(() => read.resolve(late));
  const get = vi.spyOn(h.reader, 'get').mockImplementation(() => read.promise);
  const opening = h.owner.open(h.reader, h.device).catch((error: unknown) => error); await tick();
  expect(get).toHaveBeenCalledTimes(1); h.scope.cancel(); let retired = false;
  const closing = h.owner.close().catch((error: unknown) => error).finally(() => { retired = true; });
  await tick(); expect(retired).toBe(false); read.resolve(late); await opening; await closing;
  expect(late).toEqual(new Uint8Array(late.length)); expect(h.connect).not.toHaveBeenCalled();
});

for (const session of ['missing', 'unreadable'] as const) it(`a target whose session key is ${session} connects on nothing, never on the device key`, async () => {
  const h = await fixture(); if (session === 'missing') await h.keys.delete('session'); else await h.keys.put('session', utf8('nope'));
  await expect(h.owner.open(h.reader, h.device)).rejects.toBeInstanceOf(TypeError);
  expect(h.connect).not.toHaveBeenCalled(); expect(lib.createBunkerSigner).not.toHaveBeenCalled();
});
for (const spent of [8190, 8191]) it('the phase URI and session key use the same exact read ceiling after ' + spent + ' reads', async () => {
  const h = await fixture(), get = vi.spyOn(h.keys, 'get');
  for (let i = 0; i < spent; i++) await h.reads.read(() => null);
  if (spent === 8190) { await h.owner.open(h.reader, h.device); expect(get).toHaveBeenCalledTimes(2); }
  else {
    await expect(h.owner.open(h.reader, h.device)).rejects.toMatchObject({ reason: 'scope-too-large' });
    // `signer` is read before `session` reaches the limit.
    expect(get).toHaveBeenCalledTimes(1); expect(h.connect).not.toHaveBeenCalled();
  }
});
for (const extra of [0, 1]) it('the phase URI and session key charge their real bytes against the same 8MiB ceiling (extra=' + extra + ')', async () => {
  const h = await fixture(); h.reads.charge(8 * 1024 * 1024 - utf8(uri).length - 64 + extra);
  if (extra === 0) await h.owner.open(h.reader, h.device);
  else {
    await expect(h.owner.open(h.reader, h.device)).rejects.toMatchObject({ reason: 'scope-too-large' });
    expect(h.connect).not.toHaveBeenCalled();
  }
});

