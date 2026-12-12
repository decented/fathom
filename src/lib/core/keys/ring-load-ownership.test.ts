import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { fromHex } from '../bytes';
import { memoryKeyStore } from '../ports';
import { loadKeyRing, rootKeyName } from './keyring';
import * as privateLoader from './ring-load';
import { rootFingerprint } from './vault';

const f = makeFixtureFamily(), vault = f.vaults.mum;
afterEach(() => { vi.restoreAllMocks(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

describe('lazy ring initialization retains cancellation ownership through handoff', () => {
  it('disposes a fully built ring that returns after logical cancellation, including its loaded root bytes', async () => {
    const store = memoryKeyStore(), secret = fromHex(vault.root, 32); await store.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), secret); secret.fill(0);
    const get = store.get.bind(store), exposed: Uint8Array[] = [];
    store.get = async name => { const bytes = await get(name); if (bytes) exposed.push(bytes); return bytes; };
    const entered = deferred<Awaited<ReturnType<typeof loadKeyRing>>>(), release = deferred<void>(), original = privateLoader.loadRing;
    vi.spyOn(privateLoader, 'loadRing').mockImplementationOnce(async (...args) => { const ring = await original(...args); entered.resolve(ring); await release.promise; return ring; });
    const abort = new AbortController(), loading = loadKeyRing({ records: [f.record], keyStore: store, record: f.record, vaultConfigs: new Map(), signal: abort.signal });
    const cancelled = expect(loading).rejects.toMatchObject({ name: 'AbortError' }), ring = await entered.promise, close = vi.spyOn(ring, 'close');
    expect(ring.hasRoot(vault.vaultId)).toBe(true); abort.abort(); await cancelled;
    expect(exposed.length).toBeGreaterThan(0); expect(exposed.every(bytes => bytes.every(byte => byte === 0))).toBe(true);
    release.resolve(); await setImmediate(); expect(close).toHaveBeenCalledOnce(); expect(ring.hasRoot(vault.vaultId)).toBe(false);
  });
  it('checks after actual provider method lookup before dispatch', async () => {
    const store = memoryKeyStore(), abort = new AbortController(), dispatch = vi.fn(async () => null);
    Object.defineProperty(store, 'get', { configurable: true, get() { abort.abort(); return dispatch; } });
    await expect(loadKeyRing({ records: [f.record], keyStore: store, record: f.record, vaultConfigs: new Map(), signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(dispatch).not.toHaveBeenCalled();
  });
});
