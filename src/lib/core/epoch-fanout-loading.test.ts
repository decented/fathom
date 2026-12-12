import { expect, it, vi } from 'vitest';
import { openFathom } from './session';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from './ports';
import { memoryStore } from './store/memory';

const loading = vi.hoisted(() => {
  let enter!: () => void, release!: () => void;
  return { started: new Promise<void>(resolve => { enter = resolve; }), wait: new Promise<void>(resolve => { release = resolve; }),
    enter: () => enter(), release: () => release() };
});
vi.mock('./sync/epoch-fanout', async load => { loading.enter(); await loading.wait; return load(); });

it('retains public admission through actual delayed module loading and starts no retired producer after close', async () => {
  const store = memoryStore(), keys = memoryKeyStore();
  const { newDeviceKey } = await import('./events/fact-event');
  const rng = insecureSeededRng('delayed-epoch-stage-module'), device = newDeviceKey(rng);
  const f = await openFathom({ store, keyStore: keys, device, person: device.pubkey, signer: null, locks: inProcessLocks(), rng, clock: fixedClock(1800000000) });
  try {
    const running = f.ensureFamilyEpochFanout({ expectedRecord: '11'.repeat(32) }); await loading.started; await f.close();
    const rows = vi.spyOn(store, 'readAll'), commit = vi.spyOn(store, 'commit'), get = vi.spyOn(keys, 'get');
    expect(await f.ensureFamilyEpochFanout({ get expectedRecord(): string { throw Error('busy precedes getters'); } })).toEqual({ kind: 'refused', reason: 'busy' });
    loading.release(); expect(await running).toEqual({ kind: 'refused', reason: 'closed' });
    expect(rows).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled(); expect(get).not.toHaveBeenCalled();
    expect(await f.ensureFamilyEpochFanout({ expectedRecord: '11'.repeat(32) })).toEqual({ kind: 'refused', reason: 'closed' });
  } finally { loading.release(); await f.close(); await store.close(); vi.restoreAllMocks(); }
});
