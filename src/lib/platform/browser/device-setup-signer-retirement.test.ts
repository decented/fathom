import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { newClientKey } from '../../core/events/fact-event';
import { insecureSeededRng } from '../../core/ports';
const sdk = vi.hoisted(() => ({ createBunkerSigner: vi.fn() }));
vi.mock('signet-login', async original => ({ ...await original<typeof import('signet-login')>(), createBunkerSigner: sdk.createBunkerSigner }));
const release: (() => void)[] = [], cleanup: (() => void | Promise<void>)[] = [];
beforeEach(() => { vi.resetModules(); sdk.createBunkerSigner.mockReset(); });
afterEach(async () => { for (const unblock of release.splice(0)) unblock(); for (const close of cleanup.splice(0).reverse()) { try { await close(); } catch { /* intentional operation/cleanup failures */ } } vi.useRealTimers(); });
const uri = 'bunker://' + 'a'.repeat(64), peer = 'b'.repeat(64);
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const outcome = <T>(job: Promise<T>) => job.then(value => ({ value }), error => ({ error }));
const capture = (run: () => void) => { try { run(); return { complete: true }; } catch (error) { return { error }; } };
function inner() { return { pubkey: 'a'.repeat(64), bunkerUri: uri, close: vi.fn(async () => {}), signEvent: vi.fn(),
  nip44: { encrypt: vi.fn(async (_peer: string, text: string) => text), decrypt: vi.fn(async (_peer: string, text: string) => text) } };
}
async function fixture() {
  const adapter = await import('./device-setup-signer'), observer = await import('./device-setup-signer-retirement');
  const key = newClientKey(insecureSeededRng('private-root-retirement')); cleanup.push(() => { key.secretKey.fill(0); });
  const raw = inner(); sdk.createBunkerSigner.mockResolvedValue(raw);
  return { adapter, observer, key, raw, connect: (signal?: AbortSignal) => adapter.reconnectDeviceSetupSigner({ client: key, bunkerUri: uri, signal }) };
}
it('private SDK observation retains a live connection through actual close and copy wiping', async () => {
  const h = await fixture(), gate = deferred<void>(), entered = deferred<void>(); release.push(() => gate.resolve());
  h.raw.close.mockImplementation(async () => { entered.resolve(); await gate.promise; }); const signer = await h.connect(); cleanup.push(() => signer.close());
  const copy = sdk.createBunkerSigner.mock.calls[0]![0].clientSecretKey as Uint8Array;
  expect(capture(h.observer.checkDeviceSetupSignerRetirement)).toMatchObject({ error: { name: 'Busy' } });
  const closing = signer.close(); await entered.promise; expect(copy.some(Boolean)).toBe(true); expect(capture(h.observer.checkDeviceSetupSignerRetirement)).toMatchObject({ error: { name: 'Busy' } });
  gate.resolve(); await closing; expect(copy.every(byte => byte === 0)).toBe(true); expect(capture(h.observer.checkDeviceSetupSignerRetirement)).toEqual({ complete: true });
});
it.each([false, null, 0])('private actual close failure %s remains held after ordinary first-error handling and a later successful owner', async cause => {
  const h = await fixture(); h.raw.close.mockRejectedValue(cause); const signer = await h.connect(); cleanup.push(() => signer.close());
  expect(await outcome(signer.close())).toEqual({ error: cause }); expect(capture(h.observer.checkDeviceSetupSignerRetirement)).toEqual({ error: cause });
  const finish = h.observer.observeDeviceSetupSignerLifetime(); finish(); expect(capture(h.observer.checkDeviceSetupSignerRetirement)).toEqual({ error: cause });
});
it('an earlier request error cannot hide the exact actual cleanup failure from the root', async () => {
  const h = await fixture(), original = Object.assign(new Error('rejected'), { name: 'SignerRejected' }); h.raw.nip44.encrypt.mockRejectedValue(original); h.raw.close.mockRejectedValue(false);
  const signer = await h.connect(); cleanup.push(() => signer.close()); expect(await outcome(signer.nip44.encrypt(peer, 'plain'))).toMatchObject({ error: { name: 'SignerRejected' } });
  await outcome(signer.close()); expect(capture(h.observer.checkDeviceSetupSignerRetirement)).toEqual({ error: false });
});
it('a late SDK constructor and failed actual close stay observable behind public cancellation', async () => {
  const h = await fixture(), arrived = deferred<ReturnType<typeof inner>>(), entered = deferred<void>(), abort = new AbortController(); release.push(() => arrived.resolve(h.raw));
  h.raw.close.mockRejectedValue(null); sdk.createBunkerSigner.mockImplementation(() => { entered.resolve(); return arrived.promise; });
  const connecting = outcome(h.connect(abort.signal)); await entered.promise; abort.abort(); expect(capture(h.observer.checkDeviceSetupSignerRetirement)).toMatchObject({ error: { name: 'Busy' } });
  arrived.resolve(h.raw); expect(await connecting).toMatchObject({ error: { name: 'AbortError' } }); expect(capture(h.observer.checkDeviceSetupSignerRetirement)).toEqual({ error: null }); expect(h.raw.close).toHaveBeenCalledTimes(1);
  expect((sdk.createBunkerSigner.mock.calls[0]![0].clientSecretKey as Uint8Array).every(byte => byte === 0)).toBe(true);
});
it('a failed actual constructor without a connection retires its copy without a phantom cleanup hold', async () => {
  const h = await fixture(); sdk.createBunkerSigner.mockRejectedValue(0); await outcome(h.connect()); expect(capture(h.observer.checkDeviceSetupSignerRetirement)).toEqual({ complete: true });
  expect((sdk.createBunkerSigner.mock.calls[0]![0].clientSecretKey as Uint8Array).every(byte => byte === 0)).toBe(true);
});
it('a handled operation failure with successful actual close leaves no permanent cleanup hold', async () => {
  const h = await fixture(); h.raw.nip44.decrypt.mockRejectedValue(new Error('controlled operation failure')); const signer = await h.connect(); cleanup.push(() => signer.close());
  await outcome(signer.nip44.decrypt(peer, 'sealed')); await outcome(signer.close()); expect(h.raw.close).toHaveBeenCalledTimes(1); expect(capture(h.observer.checkDeviceSetupSignerRetirement)).toEqual({ complete: true });
});
