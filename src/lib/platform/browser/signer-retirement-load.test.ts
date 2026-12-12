import { afterEach, expect, it, vi } from 'vitest';
import type { ClientKey } from '../../core/events/fact-event';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); vi.doUnmock('signet-login'); vi.resetModules(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
it('private retirement owns a real pending SDK import and refuses dispatch after it returns', async () => {
  const imported = deferred<void>(), entered = deferred<void>(), create = vi.fn();
  vi.resetModules(); vi.doMock('signet-login', async () => { entered.resolve(); await imported.promise; return { createBunkerSigner: create }; });
  const adapter = await import('./signer');
  cleanup.push(async () => { imported.resolve(); await adapter.retireOrdinarySignerConnections().catch(() => {}); });
  const device = { pubkey: 'a'.repeat(64), secretKey: new Uint8Array(32).fill(17) } as ClientKey, copies: Uint8Array[] = [];
  const slice = device.secretKey.slice.bind(device.secretKey);
  vi.spyOn(device.secretKey, 'slice').mockImplementation((...args) => { const copy = slice(...args); copies.push(copy); return copy; });
  let settled = false; const attempt = adapter.reconnectSigner({ client: device, bunkerUri: 'bunker://' + 'b'.repeat(64) }).then(value => ({ value }), error => ({ error })).finally(() => { settled = true; });
  await entered.promise; let done = false; const retired = adapter.retireOrdinarySignerConnections().then(() => { done = true; });
  await new Promise(resolve => setTimeout(resolve, 0)); expect(settled).toBe(true);
  expect(await attempt).toMatchObject({ error: { name: 'AbortError' } }); expect(done).toBe(false); expect(copies).toHaveLength(1); expect(copies[0]!.some(Boolean)).toBe(true);
  imported.resolve(); const observed = await retired.then(value => ({ value }), error => ({ error })); expect(create).not.toHaveBeenCalled(); expect(observed).toEqual({ value: undefined }); expect(copies[0]).toEqual(new Uint8Array(32)); expect(device.secretKey.some(Boolean)).toBe(true);
});
