import { afterEach, expect, it, vi } from 'vitest';
import { rootKeyName, rootsIndexName } from '../keys/keyring';
import { rootFingerprint } from '../keys/vault';
import { toHex, utf8 } from '../bytes';
import { OpeningScope } from '../opening';
import { inProcessLocks, memoryKeyStore, type KeyStore } from '../ports';
import { memoryStore } from '../store/memory';
import { DeviceSetupProtectedRead } from './device-setup-protected-read';
import { DeviceSetupReads } from './device-setup-store';
import { inspectDeviceSetupTargetRootOverlap } from './device-setup-target-overlap';
import { writeDeviceSetupTargetRootPrefix } from './device-setup-target-root-write';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
function harness() {
  const roots = [1, 2, 3].map((value, index) => { const bytes = new Uint8Array(32).fill(value); return { vault: (index === 2 ? '22' : '11').repeat(16), fp: rootFingerprint(toHex(bytes)), bytes }; });
  const raw = memoryKeyStore(), store = memoryStore(), scope = new OpeningScope(), physical = new OpeningScope(), reads = new DeviceSetupReads(store, physical, () => {});
  const trace: { operation: 'get' | 'put'; name: string }[] = [];
  const keys: KeyStore = { async get(name) { trace.push({ operation: 'get', name }); return raw.get(name); }, async put(name, bytes) { trace.push({ operation: 'put', name }); await raw.put(name, bytes); }, delete: name => raw.delete(name) };
  const indexes = new Map<string, string[]>(); for (const root of roots) { let values = indexes.get(root.vault); if (!values) indexes.set(root.vault, values = []); values.push(root.fp); }
  const run = (keyStore = keys, logical = scope) => writeDeviceSetupTargetRootPrefix({ frontier: roots, keyStore, reads, scope: logical, check() {} });
  const probe = async () => { const reader = new DeviceSetupProtectedRead({ source: raw, reads, scope: physical, check() {} }); try { return await inspectDeviceSetupTargetRootOverlap({ frontier: roots, reader, scope: physical, check() {} }); } finally { await reader.close(); } };
  cleanup.push(async () => { scope.cancel(); physical.cancel(); await reads.drain(); store.close(); for (const root of roots) root.bytes.fill(0); });
  return { roots, raw, reads, keys, scope, indexes, trace, run, probe };
}
it('admits every current/historical tuple before any put and writes every complete index before missing raw roots', async () => {
  const h = harness(), result = await h.run(), first = h.trace.findIndex(entry => entry.operation === 'put');
  for (const root of h.roots) expect(h.trace.slice(0, first)).toContainEqual({ operation: 'get', name: rootKeyName(root.vault, root.fp) });
  expect(h.trace.filter(entry => entry.operation === 'put').map(entry => entry.name)).toEqual([...h.indexes.keys()].map(rootsIndexName).concat(h.roots.map(root => rootKeyName(root.vault, root.fp))));
  expect(result).toEqual({ attemptedWrites: 5, acknowledgedWrites: 5 }); expect((await h.probe()).every(root => root.indexed && root.present)).toBe(true);
});
it('reuses an exact complete prefix with no protected put', async () => {
  const h = harness(); await h.run(); h.trace.length = 0; expect(await h.run()).toEqual({ attemptedWrites: 0, acknowledgedWrites: 0 }); expect(h.trace.some(row => row.operation === 'put')).toBe(false);
});
it('refuses a conflict at the last tuple before creating any discoverability prefix', async () => {
  const h = harness(), last = h.roots.at(-1)!; await h.raw.put(rootKeyName(last.vault, last.fp), new Uint8Array(32).fill(42));
  await expect(h.run()).rejects.toMatchObject({ attemptedWrites: 0, acknowledgedWrites: 0, cause: { reason: 'key-conflict' } }); expect(h.trace.some(row => row.operation === 'put')).toBe(false);
  for (const vault of h.indexes.keys()) expect(await h.raw.get(rootsIndexName(vault))).toBeNull();
});
it('preserves unknown indexed history rather than overwriting it with the candidate frontier', async () => {
  const h = harness(), name = rootsIndexName(h.roots[0]!.vault), bytes = utf8(JSON.stringify(['42'.repeat(32)])); await h.raw.put(name, bytes);
  await expect(h.run()).rejects.toMatchObject({ attemptedWrites: 0, cause: { reason: 'history-not-ready' } }); expect(await h.raw.get(name)).toEqual(bytes); expect(h.trace.some(row => row.operation === 'put')).toBe(false);
});
for (const mode of ['index-only', 'raw-only'] as const) it(`completes only the missing half of an exact ${mode} prefix`, async () => {
  const h = harness();
  if (mode === 'index-only') for (const [vault, values] of h.indexes) await h.raw.put(rootsIndexName(vault), utf8(JSON.stringify(values)));
  else for (const root of h.roots) await h.raw.put(rootKeyName(root.vault, root.fp), root.bytes);
  await h.run(); const names = h.trace.filter(row => row.operation === 'put').map(row => row.name);
  expect(names).toEqual(mode === 'index-only' ? h.roots.map(root => rootKeyName(root.vault, root.fp)) : [...h.indexes.keys()].map(rootsIndexName));
  expect((await h.probe()).every(root => root.indexed && root.present)).toBe(true);
});
it('stops on an index put rejection even when the provider already persisted its exact after-effect', async () => {
  const h = harness(), failure = Error('index after-effect'), keys = { ...h.keys, async put(name: string, bytes: Uint8Array) { await h.keys.put(name, bytes); throw failure; } };
  await expect(h.run(keys)).rejects.toMatchObject({ cause: failure, attemptedWrites: 1, acknowledgedWrites: 0 });
  const state = await h.probe(); expect(state.some(root => root.indexed)).toBe(true); expect(state.every(root => !root.present)).toBe(true); expect(h.trace.filter(row => row.operation === 'put')).toHaveLength(1);
});
it('keeps partial exact roots after a falsy rejected root put and never retries or rolls them back', async () => {
  const h = harness(), keys = { ...h.keys, async put(name: string, bytes: Uint8Array) { await h.keys.put(name, bytes); if (name.startsWith('root:')) throw 0; } };
  await expect(h.run(keys)).rejects.toMatchObject({ cause: 0, attemptedWrites: 3, acknowledgedWrites: 2 });
  const state = await h.probe(); expect(state.every(root => root.indexed)).toBe(true); expect(state.filter(root => root.present)).toHaveLength(1); expect(h.trace.filter(row => row.operation === 'put')).toHaveLength(3);
});
it('refuses a changed index before overwrite even when it is a compatible expected subset', async () => {
  const h = harness(), name = rootsIndexName(h.roots[0]!.vault), changed = utf8(JSON.stringify([h.roots[0]!.fp])); let reads = 0;
  const keys = { ...h.keys, async get(key: string) { if (key === name && ++reads === 3) await h.raw.put(name, changed); return h.keys.get(key); } };
  await expect(h.run(keys)).rejects.toMatchObject({ attemptedWrites: 0, acknowledgedWrites: 0 }); expect(reads).toBe(3); expect(await h.raw.get(name)).toEqual(changed); expect(h.trace.some(row => row.operation === 'put')).toBe(false);
});
it('retains actual put inputs and caller writer through physical settlement after logical cancellation', async () => {
  const h = harness(), entered = deferred(), finish = deferred(), locks = inProcessLocks(); let borrowed: Uint8Array | null = null, settled = false;
  const keys = { ...h.keys, async put(name: string, bytes: Uint8Array) { borrowed = bytes; entered.resolve(); await finish.promise; await h.raw.put(name, bytes); } };
  const running = locks.withLock('native-writer', () => h.run(keys)); void running.then(() => { settled = true; }, () => { settled = true; }); await entered.promise; h.scope.cancel();
  try { expect(settled).toBe(false); expect(await locks.tryHold('native-writer')).toBeNull(); expect(borrowed!.some(value => value !== 0)).toBe(true); } finally { finish.resolve(); }
  await expect(running).rejects.toMatchObject({ attemptedWrites: 1, acknowledgedWrites: 1, cause: { name: 'AbortError' } }); expect(borrowed!.every(value => value === 0)).toBe(true);
  expect((await h.probe()).some(root => root.indexed)).toBe(true); expect((await h.probe()).every(root => !root.present)).toBe(true);
});
it('checks logical cancellation after the actual final drain while preserving all acknowledged writes', async () => {
  const h = harness(), drain = h.reads.drain.bind(h.reads); let calls = 0;
  const spy = vi.spyOn(h.reads, 'drain').mockImplementation(async () => { await drain(); if (++calls === 2) h.scope.cancel(); });
  try { await expect(h.run()).rejects.toMatchObject({ attemptedWrites: 5, acknowledgedWrites: 5, cause: { name: 'AbortError' } }); expect(calls).toBe(2); }
  finally { spy.mockRestore(); }
  expect((await h.probe()).every(root => root.indexed && root.present)).toBe(true);
});
