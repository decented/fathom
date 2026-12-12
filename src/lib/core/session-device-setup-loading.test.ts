import { expect, it, vi } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { sealedMeta } from '../../../test/sealed-meta';
import { fromHex } from './bytes';
import { readFactTags } from './events/fact-event';
import { wireJson } from './events/wire';
import { rootKeyName } from './keys/keyring';
import { rootFingerprint } from './keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from './ports';
import { openFathom } from './session';
import { memoryStore } from './store/memory';
import { dbName, META } from './store/store';

const loading = vi.hoisted(() => ({ entered: null as null | (() => void), release: null as null | Promise<void> }));
vi.mock('./sync/device-setup-source-owner', async original => {
  const implementation = await original<typeof import('./sync/device-setup-source-owner')>();
  loading.entered?.(); if (loading.release) await loading.release; return implementation;
});
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }

it('keeps source admission, close and the writer behind the actual cold setup module until settlement', async () => {
  const s = scenario(); s.standardFamily(); const device = s.fx.devices.mumPhone, store = memoryStore(), keys = memoryKeyStore(), locks = inProcessLocks();
  for (const vault of Object.values(s.fx.vaults)) await keys.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  await store.commit({ events: { put: s.events.map(event => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
    v: readFactTags(event)!.tierId, c: readFactTags(event)!.counter, authored: event.pubkey === device.pubkey, storedAt: 100 })) }, meta: await sealedMeta(keys, {
    [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  const rng = insecureSeededRng('save-loading'), core = await openFathom({ store, keyStore: keys, locks, rng, clock: fixedClock(1800000000), device,
    person: s.fx.people.mum.pubkey, signer: null }), entered = deferred(), release = deferred();
  loading.entered = entered.resolve; loading.release = release.promise;
  const protectedRead = vi.spyOn(keys, 'get'), meta = vi.spyOn(store, 'meta'), all = vi.spyOn(store, 'readAll'), commit = vi.spyOn(store, 'commit'), entropy = vi.spyOn(rng, 'bytes');
  let saveSettled = false, closeSettled = false, nextEntered = false;
  const save = core.issueDeviceSetupSource();
  void save.finally(() => { saveSettled = true; }).catch(() => {});
  await entered.promise; expect(await core.issueDeviceSetupSource()).toEqual({ kind: 'refused', reason: 'busy' }); const close = core.close().then(() => { closeSettled = true; });
  const next = locks.withLock('fathom-write-' + dbName(device.pubkey), async () => { nextEntered = true; });
  try {
    await new Promise(resolve => setImmediate(resolve)); expect(saveSettled).toBe(false); expect(closeSettled).toBe(false); expect(nextEntered).toBe(false);
    expect(protectedRead).not.toHaveBeenCalled(); expect(meta).not.toHaveBeenCalled(); expect(all).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled(); expect(entropy).not.toHaveBeenCalled();
  } finally { release.resolve(); }
  try {
    expect(await save).toEqual({ kind: 'refused', reason: 'closed' }); await close; await next;
    expect(protectedRead).not.toHaveBeenCalled(); expect(meta).not.toHaveBeenCalled(); expect(all).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled(); expect(entropy).not.toHaveBeenCalled();
  } finally { loading.entered = loading.release = null; vi.restoreAllMocks(); await core.close(); await store.close(); }
});
