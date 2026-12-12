import { expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../test/fake-signer';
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
import { META } from './store/store';

const loading = vi.hoisted(() => {
  let started!: () => void, release!: () => void;
  return { started: new Promise<void>(resolve => { started = resolve; }), wait: new Promise<void>(resolve => { release = resolve; }),
    enter: () => started(), release: () => release() };
});
vi.mock('./pipeline/recover', async load => { loading.enter(); await loading.wait; return load(); });

it('refuses recovery, child closing and self-binding after close during actual recovery-module loading, without creating signing work', async () => {
  const s = scenario(); s.standardFamily();
  const keys = memoryKeyStore(), store = memoryStore(), own = s.fx.vaults.mum;
  const root = fromHex(own.root, 32); try { await keys.put(rootKeyName(own.vaultId, rootFingerprint(own.root)), root); } finally { root.fill(0); }
  await store.commit({ events: { put: s.events.map(event => { const tags = readFactTags(event)!; return { id: event.id, wire: wireJson(event),
    kind: event.kind, author: event.pubkey, v: tags.tierId, c: tags.counter, authored: false, storedAt: 1 }; }) },
    meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  const signer = fakeSigner({ key: s.fx.people.mum.key }), sign = vi.spyOn(signer, 'signEvent');
  const f = await openFathom({ store, keyStore: keys, device: s.fx.devices.mumPhone, person: own.owner, signer,
    rng: insecureSeededRng('delayed-recovery-load'), clock: fixedClock(1800000000), locks: inProcessLocks() });
  try {
    const pending = [f.recover(signer), f.closeChildDevice(signer, s.fx.devices.samPhone.pubkey), f.selfBind({ label: 'Own device', platform: 'web' })];
    await loading.started; await f.close();
    const rows = vi.spyOn(store, 'readAll'), commit = vi.spyOn(store, 'commit');
    loading.release();
    expect(await Promise.all(pending)).toEqual(Array(3).fill({ ok: false, reason: 'not-writer' }));
    expect(sign).not.toHaveBeenCalled(); expect(rows).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  } finally { loading.release(); await f.close(); await store.close(); vi.restoreAllMocks(); }
});
