import type { ClientKey } from '../../core/events/fact-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionSigner } from '../../app/runtime-ports';
import type { SignerFactory } from '../setup/signers';
import { createPhysicalRetirement } from './physical-retirement';
import { createSetupLifecycle } from './setup-lifecycle';
const adapter = vi.hoisted(() => ({ load: vi.fn(), retire: vi.fn() }));
vi.mock('../setup/signers', () => ({ signers: adapter.load }));
vi.mock('../../platform/browser/signer', () => ({ retireOrdinarySignerConnections: adapter.retire }));
import { createOrdinarySigners } from './ordinary-signers';
const release: (() => void)[] = [], cleanup: (() => void | Promise<void>)[] = [];
beforeEach(() => { adapter.load.mockReset(); adapter.retire.mockReset().mockResolvedValue(undefined); });
afterEach(async () => { for (const unblock of release.splice(0)) unblock(); for (const close of cleanup.splice(0).reverse()) await close(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
const outcome = <T>(job: Promise<T>) => job.then(value => ({ value }), error => ({ error }));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const args = () => ({ client: { pubkey: 'a'.repeat(64), secretKey: new Uint8Array(32).fill(7) } as ClientKey, bunkerUri: 'bunker://' + 'b'.repeat(64), timeoutMs: 30 });
function fixture(raw: SessionSigner) {
  const work = createPhysicalRetirement(), resources = createPhysicalRetirement();
  const life = createSetupLifecycle({ work, resources, stopOrdinary() {}, retireSigners: () => owned.retire(), renewOrdinary() {} });
  const owned = createOrdinarySigners(life, resources), reconnect = vi.fn(async () => raw);
  adapter.load.mockResolvedValue({ reconnect, pair: vi.fn(async () => ({ signer: raw, bunkerUri: args().bunkerUri })), pairBunker: vi.fn(), checkAllowAlways: vi.fn() } satisfies SignerFactory);
  return { life, work, resources, owned, reconnect };
}
function signer(close: () => Promise<void> = async () => {}): SessionSigner {
  return { pubkey: 'b'.repeat(64), signEvent: vi.fn(), nip44: { encrypt: vi.fn(async () => 'sealed'), decrypt: vi.fn(async () => 'plain') }, close };
}
it('root signer ownership keeps actual requests through a prompt logical close and target entry', async () => {
  const response = deferred<string>(), raw = signer(); release.push(() => response.resolve('sealed'));
  raw.nip44.encrypt = vi.fn(() => response.promise); const h = fixture(raw), factory = await h.owned.factory(h.life.epoch()), connected = await factory.reconnect(args());
  const job = connected.nip44.encrypt('peer', 'plain'); await connected.close?.(); let ready = false;
  const entry = h.life.target(async () => ({ close: async () => {} })); cleanup.push(() => entry.close().catch(() => {})); const controller = entry.ready.then(() => { ready = true; });
  await tick(); expect(ready).toBe(false); response.resolve('sealed'); expect(await job).toBe('sealed'); await controller; await entry.close();
});
it('a logout reaches the actual signer through the root wrapper, and a signer with none has nothing to end (spec 01 §2)', async () => {
  const logout = vi.fn(async () => {}), raw = Object.assign(signer(), { logout }), h = fixture(raw);
  const connected = await (await h.owned.factory(h.life.epoch())).reconnect(args());
  await connected.logout!();
  expect(logout).toHaveBeenCalledOnce();
  await connected.close!();
  const bare = fixture(signer()), plain = await (await bare.owned.factory(bare.life.epoch())).reconnect(args());
  await expect(plain.logout!()).resolves.toBeUndefined();
  await plain.close!();
});

it('repeated public signer close stays prompt while the root retains actual first close', async () => {
  const actual = deferred<void>(), close = vi.fn(() => actual.promise); release.push(() => actual.resolve()); const h = fixture(signer(close));
  const connected = await (await h.owned.factory(h.life.epoch())).reconnect(args()); const first = connected.close!(); await connected.close!();
  let retired = false; const retirement = h.owned.retire().then(() => { retired = true; }); await tick(); expect(retired).toBe(false); expect(close).toHaveBeenCalledTimes(1);
  actual.resolve(); await first; await retirement; await h.resources.drain();
});
it.each([false, null, 0])('actual signer close failure %s remains the original private hold', async cause => {
  const h = fixture(signer(async () => { throw cause; })), connected = await (await h.owned.factory(h.life.epoch())).reconnect(args());
  expect(await outcome(Promise.resolve(connected.close!()))).toEqual({ error: cause }); expect(await outcome(h.resources.drain())).toEqual({ error: cause });
  const create = vi.fn(async () => ({ close: async () => {} })), entry = h.life.target(create); cleanup.push(() => entry.close().catch(() => {}));
  expect(await outcome(entry.ready)).toEqual({ error: cause }); expect(create).not.toHaveBeenCalled(); await outcome(entry.close());
});
it('a late pairing result is adopted and physically closed before cancellation or private readiness escapes', async () => {
  const acquired = deferred<SessionSigner>(), actualClose = deferred<void>(), closing = deferred<void>();
  const raw = signer(() => { closing.resolve(); return actualClose.promise; }); release.push(() => { acquired.resolve(raw); actualClose.resolve(); });
  const h = fixture(raw), factory = await h.owned.factory(h.life.epoch()); h.reconnect.mockImplementation(() => acquired.promise);
  const pairing = outcome(factory.reconnect(args())), entry = h.life.target(async () => ({ close: async () => {} })); cleanup.push(() => entry.close().catch(() => {}));
  let ready = false; const controller = entry.ready.then(() => { ready = true; }); acquired.resolve(raw); await closing.promise; await tick(); expect(ready).toBe(false);
  actualClose.resolve(); expect(await pairing).toMatchObject({ error: { name: 'AbortError' } }); await controller; await entry.close();
});
it('actual signer method getters cannot reenter private admission during dispatch', async () => {
  const raw = signer(), h = fixture(raw), create = vi.fn(async () => ({ close: async () => {} }));
  const lookup = vi.fn(() => { expect(() => h.life.target(create)).toThrowError(); return async () => 'sealed'; }); Object.defineProperty(raw.nip44, 'encrypt', { get: lookup });
  const connected = await (await h.owned.factory(h.life.epoch())).reconnect(args()); expect(await connected.nip44.encrypt('peer', 'plain')).toBe('sealed');
  expect(lookup).toHaveBeenCalledTimes(1); expect(create).not.toHaveBeenCalled(); await connected.close?.(); await h.resources.drain();
});
it('an old factory refuses dispatch after target retirement and a later ordinary epoch', async () => {
  const h = fixture(signer()), factory = await h.owned.factory(h.life.epoch()), entry = h.life.target(async () => ({ close: async () => {} }));
  await entry.ready; await entry.close(); expect(await outcome(factory.reconnect(args()))).toMatchObject({ error: { name: 'AbortError' } }); expect(h.reconnect).not.toHaveBeenCalled();
});
it('the Android signer goes through the same root ownership: its connection and its own "Allow always" check (spec 01 §2)', async () => {
  const check = vi.fn(async () => {}), close = vi.fn(async () => {}), raw = Object.assign(signer(close), { checkAllowAlways: check }), h = fixture(raw);
  const nip55 = { status: vi.fn(async () => 'ok' as const), pair: vi.fn(async () => ({ signer: raw })), connect: vi.fn(async () => raw) };
  adapter.load.mockResolvedValue({ ...(await adapter.load()), nip55 });
  const factory = await h.owned.factory(h.life.epoch());
  expect(await factory.nip55!.status()).toBe('ok');
  const connected = await factory.nip55!.connect({ person: raw.pubkey });
  expect(nip55.connect).toHaveBeenCalledWith({ person: raw.pubkey });
  await connected.checkAllowAlways!();
  expect(check).toHaveBeenCalledOnce();
  const paired = await factory.nip55!.pair({});
  expect(paired.signer.pubkey).toBe(raw.pubkey);
  await connected.close!(); await paired.signer.close!();
  expect(close).toHaveBeenCalledTimes(2);
});
it('a person\'s tap reaches the actual Android signer through the root wrapper, and a NIP-46 connection has no such thing (spec 01 §2)', async () => {
  let tapped = false;
  const raw = Object.assign(signer(), { allowOneScreen() { tapped = true; }, screenAllowed: () => tapped }), h = fixture(raw);
  const connected = await (await h.owned.factory(h.life.epoch())).reconnect(args());
  expect(connected.screenAllowed!()).toBe(false);
  connected.allowOneScreen!();
  expect(tapped).toBe(true);
  expect(connected.screenAllowed!()).toBe(true);
  // "No answer without a screen" has to reach the lane through the wrapper, or the button never shows.
  raw.nip44.encrypt = vi.fn(async () => { throw Object.assign(new Error('no answer'), { name: 'SignerUnavailable', deferred: true }); });
  await expect(connected.nip44.encrypt('peer', 'x')).rejects.toMatchObject({ name: 'SignerUnavailable', deferred: true });
  await connected.close!();
  const plain = fixture(signer()), nip46 = await (await plain.owned.factory(plain.life.epoch())).reconnect(args());
  expect(nip46.allowOneScreen).toBeUndefined();
  expect(nip46.screenAllowed).toBeUndefined();
  await nip46.close!();
});
it('a factory with no Android signer offers none, and a NIP-46 connection has no check of its own', async () => {
  const raw = signer(), h = fixture(raw), factory = await h.owned.factory(h.life.epoch());
  expect(factory.nip55).toBeUndefined();
  const connected = await factory.reconnect(args());
  expect(connected.checkAllowAlways).toBeUndefined();
  await connected.close!();
});
it('T9: the Android signer\'s "freshly answering" mark reaches the lane through the root wrapper (batch 25 C5), and a NIP-46 connection has none', async () => {
  let id: number | null = 7;
  const raw = Object.assign(signer(), { answeringMark: () => id }), h = fixture(raw);
  const connected = await (await h.owned.factory(h.life.epoch())).reconnect(args());
  expect(connected.answeringMark?.()).toBe(7);
  id = null;
  expect(connected.answeringMark?.()).toBeNull();
  await connected.close!();
  const plain = fixture(signer()), nip46 = await (await plain.owned.factory(plain.life.epoch())).reconnect(args());
  expect(nip46.answeringMark).toBeUndefined();
  await nip46.close!();
});
