import { expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../test/fixtures/family';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from './ports';
import { openFathom } from './session';
import { memoryStore } from './store/memory';
import { dbName } from './store/store';
import { DEVICE_SETUP_INDEX_META_NAME } from './keys/meta-seal';

const loading = vi.hoisted(() => ({ entered: null as null | (() => void), release: null as null | Promise<void> }));
vi.mock('./sync/device-setup-open-gate', async original => {
  const implementation = await original<typeof import('./sync/device-setup-open-gate')>();
  loading.entered?.(); if (loading.release) await loading.release; return implementation;
});
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }

it('owns actual cold opening-gate module settlement inside the native writer before any ordinary or protected dispatch', async () => {
  const f = makeFixtureFamily(), device = f.devices.mumPhone, store = memoryStore(), keys = memoryKeyStore(), locks = inProcessLocks();
  // A reserved name selects the actual cold path; cancellation must prevent decoding it.
  await store.commit({ meta: { [DEVICE_SETUP_INDEX_META_NAME]: 'not opened after cancellation' } });
  const entered = deferred(), release = deferred(), controller = new AbortController();
  loading.entered = entered.resolve; loading.release = release.promise;
  const get = vi.spyOn(keys, 'get'), meta = vi.spyOn(store, 'meta'), all = vi.spyOn(store, 'readAll'), outbox = vi.spyOn(store, 'outbox'), commit = vi.spyOn(store, 'commit');
  const opening = openFathom({ store, keyStore: keys, locks, rng: insecureSeededRng('opening-cold-gate'), clock: fixedClock(1800000000),
    device, person: f.people.mum.pubkey, signer: null, signal: controller.signal }); void opening.catch(() => {});
  await entered.promise; controller.abort(); let next = false;
  const writer = locks.withLock('fathom-write-' + dbName(device.pubkey), async () => { next = true; });
  try {
    await new Promise(resolve => setImmediate(resolve)); expect(next).toBe(false);
    expect(get).not.toHaveBeenCalled(); expect(meta).not.toHaveBeenCalled(); expect(all).not.toHaveBeenCalled(); expect(outbox).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  } finally { release.resolve(); }
  try {
    await expect(opening).rejects.toMatchObject({ name: 'AbortError' }); await writer;
    expect(get).not.toHaveBeenCalled(); expect(meta).not.toHaveBeenCalled(); expect(all).not.toHaveBeenCalled(); expect(outbox).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  } finally { loading.entered = loading.release = null; vi.restoreAllMocks(); await store.close(); }
});
