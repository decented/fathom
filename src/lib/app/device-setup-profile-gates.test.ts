import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../test/fixtures/family';
import { fakeClock, fakeSigner } from '../../../test/fake-signer';
import { fakeEnv, sessionKeys } from '../../../test/fakes/runtime-fakes';
import { inProcessLocks, memoryKeyStore, memoryStore } from '../core';
import { insecureSeededRng } from '../core/ports';
import { dbName } from '../core/store/store';
import { memoryDeviceDb } from './device-db-memory';
import { DeviceSetupProfileHeld } from './device-setup-profile-gate';
import { answerUsedBefore, canRemoveSetup, chooseSetup, firstRunNeeds, readSetup, removeSetup, runFirstRun, type SetupAnswers } from './first-run';
import { abandonRestore, restoreFromFile } from './backup';
import { cancelRekey, canCancelRekey, rekeyProfile } from './rekey';
import { openProfile } from './runtime';
import { writeDeviceKey } from './key-names';

function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
async function fixture(marked = true) {
  const f = makeFixtureFamily(), db = memoryDeviceDb(), clock = fakeClock(1800000000000), locks = inProcessLocks(), rng = insecureSeededRng('profile-marker-gates');
  const device = f.devices.mumPhone, person = f.people.mum.pubkey;
  const input = { id: 'ab'.repeat(16), person, device: device.pubkey, role: 'adult' as const, name: 'Ada', colour: 'teal', lock: 'none' as const, lockRequired: false, setup: { v: 1, seq: 0, state: 'done' }, createdAt: 1 };
  const row = marked ? await db.reserveDeviceSetupProfile(input, '11'.repeat(16)) : await db.addProfile(input);
  const blocked = vi.fn((): never => { throw new Error('protected dispatch reached'); });
  const ports = { db, locks, clock, rng, keyStoreFor: blocked, openStore: blocked, deleteStore: blocked, pairSigner: blocked, reconnectSigner: blocked, checkAllowAlways: blocked,
    timers: clock, env: fakeEnv(), style: { set: vi.fn() }, writerChannel: { post: vi.fn(), subscribe: () => () => {} }, openChildKeyStore: blocked };
  return { f, db, clock, rng, locks, device, person, row, input, ports, blocked };
}
const answers: SetupAnswers = { kind: 'solo', style: 'journal', name: 'Ada', colour: 'teal', deviceLabel: 'Laptop', platform: 'web' };

for (const marker of ['11'.repeat(16), undefined, null, '', 'malformed']) it(`holds current own marker ${String(marker)} before ordinary runtime or first-run effects`, async () => {
  const h = await fixture(), current = { ...h.row, deviceSetup: marker };
  vi.spyOn(h.db, 'profile').mockResolvedValue(current as typeof h.row);
  const { deviceSetup: _marker, ...stale } = h.row;
  const hold = vi.spyOn(h.locks, 'tryHold');
  expect(await openProfile(stale, h.ports)).toEqual({ ok: false, reason: 'device-setup-pending' });
  expect(() => readSetup(current)).toThrow(DeviceSetupProfileHeld); expect(firstRunNeeds(current)).toBe('none');
  expect(await answerUsedBefore(h.db, h.row.id, false)).toEqual({ route: 'wrong-state' });
  expect(await chooseSetup(h.ports, h.row.id, answers)).toEqual({ ok: false, reason: 'wrong-state' });
  expect(canRemoveSetup(current, false)).toBe(false);
  expect(await removeSetup(h.ports, h.row.id)).toEqual({ removed: false, reason: 'not-unfinished' });
  const keys = memoryKeyStore(), put = vi.spyOn(keys, 'put'), get = vi.spyOn(keys, 'get'), drop = vi.spyOn(keys, 'delete');
  expect(await runFirstRun({ profile: stale, device: h.device, store: memoryStore(), keyStore: keys, fathom: h.blocked,
    signer: fakeSigner({ key: h.f.people.mum.key, clock: h.clock }) }, { db: h.db, rng: h.rng, clock: h.clock }, new AbortController().signal)).toEqual({ status: 'refused', detail: 'device-setup-pending' });
  expect(h.blocked).not.toHaveBeenCalled(); expect(hold).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled(); expect(get).not.toHaveBeenCalled(); expect(drop).not.toHaveBeenCalled();
});

it('holds target restore, abandonment, rekey and cancellation before key lookup, pairing, stores or locks', async () => {
  const h = await fixture(), hold = vi.spyOn(h.locks, 'tryHold');
  expect(await restoreFromFile(h.row, new Uint8Array(0), h.ports, { confirmAnchor: h.blocked })).toEqual({ ok: false, reason: 'not-restorable' });
  expect(await abandonRestore(h.ports, h.row.id)).toEqual({ ok: false, reason: 'not-restoring' });
  expect(await rekeyProfile(h.row, h.ports, { onUri: h.blocked })).toEqual({ ok: false, reason: 'setup-unfinished' });
  expect(await canCancelRekey(h.ports, h.row.id)).toBe(false);
  expect(await cancelRekey(h.ports, h.row.id)).toEqual({ ok: false, reason: 'no-rekey' });
  expect(h.blocked).not.toHaveBeenCalled(); expect(hold).not.toHaveBeenCalled();
});

it('refuses missing or replaced picker identity before acquiring any KeyStore', async () => {
  const h = await fixture(false); await h.db.removeProfile(h.row.id);
  expect(await openProfile(h.row, h.ports)).toEqual({ ok: false, reason: 'corrupt' });
  await h.db.addProfile({ ...h.input, person: '3'.repeat(64) });
  expect(await openProfile(h.row, h.ports)).toEqual({ ok: false, reason: 'corrupt' }); expect(h.blocked).not.toHaveBeenCalled();
});

it('holds a marked resumed new rekey row before looking up its keys or pairing', async () => {
  const h = await fixture(false);
  const resumed = { ...h.row, id: 'cd'.repeat(16), deviceSetup: '11'.repeat(16), setup: { v: 1, seq: 0, state: 'usedBefore', rekey: { oldId: h.row.id, oldDevice: h.row.device, step: 'pairing' } } };
  // Legacy inconsistent registry fixture: the reservation API itself cannot create this
  // same-person pair. Resumption still must not grant the marked new row authority.
  vi.spyOn(h.db, 'profiles').mockResolvedValue([h.row, resumed]);
  expect(await rekeyProfile(h.row, h.ports, { onUri: h.blocked })).toEqual({ ok: false, reason: 'setup-unfinished' });
  expect(h.blocked).not.toHaveBeenCalled();
});

it('rechecks first-run choice after awaited unlock and refuses a newly reserved target before sealed answer writes', async () => {
  const h = await fixture(false); await h.db.updateSetup(h.row.id, 0, { setup: { v: 1, seq: 1, state: 'asked' } });
  const inner = memoryKeyStore(), keys = sessionKeys(inner), unlock = keys.unlockGrace.bind(keys);
  vi.spyOn(keys, 'unlockGrace').mockImplementation(async () => {
    const ok = await unlock(); await h.db.removeProfile(h.row.id); await h.db.reserveDeviceSetupProfile(h.input, '22'.repeat(16)); return ok;
  });
  const put = vi.spyOn(inner, 'put');
  expect(await chooseSetup({ ...h.ports, keyStoreFor: () => keys }, h.row.id, answers)).toEqual({ ok: false, reason: 'wrong-state' });
  expect(put).not.toHaveBeenCalled(); expect(keys.isLocked()).toBe(true);
});

it('rechecks actual current registry inside the native writer after a late device-key read replaces an ordinary row with a target', async () => {
  const h = await fixture(false), inner = memoryKeyStore(), store = memoryStore(); await writeDeviceKey(inner, h.device);
  const rawGet = inner.get.bind(inner); vi.spyOn(inner, 'get').mockImplementation(async name => {
    const bytes = await rawGet(name);
    if (name === 'device') { await h.db.removeProfile(h.row.id); await h.db.reserveDeviceSetupProfile(h.input, '22'.repeat(16)); }
    return bytes;
  });
  const keys = sessionKeys(inner), meta = vi.spyOn(store, 'meta'), prefix = vi.spyOn(store, 'metaHasPrefix'), commit = vi.spyOn(store, 'commit');
  expect(await openProfile(h.row, { ...h.ports, keyStoreFor: () => keys, openStore: async () => store })).toEqual({ ok: false, reason: 'device-setup-pending' });
  expect(prefix).not.toHaveBeenCalled(); expect(meta).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled(); expect(keys.isLocked()).toBe(true);
});

it('retains physical native ownership through an actual delayed registry preflight after logical cancellation', async () => {
  const h = await fixture(false), inner = memoryKeyStore(), store = memoryStore(); await writeDeviceKey(inner, h.device);
  const keys = sessionKeys(inner), entered = deferred(), release = deferred(), controller = new AbortController(), profile = h.db.profile.bind(h.db);
  let reads = 0; vi.spyOn(h.db, 'profile').mockImplementation(async id => { if (++reads === 2) { entered.resolve(); await release.promise; } return profile(id); });
  const prefix = vi.spyOn(store, 'metaHasPrefix'), meta = vi.spyOn(store, 'meta');
  const pending = openProfile(h.row, { ...h.ports, keyStoreFor: () => keys, openStore: async () => store }, { signal: controller.signal }); void pending.catch(() => {});
  await entered.promise; controller.abort(); let next = false;
  const writer = h.locks.withLock('fathom-write-' + dbName(h.device.pubkey), async () => { next = true; });
  try { await setImmediate(); expect(next).toBe(false); expect(prefix).not.toHaveBeenCalled(); expect(meta).not.toHaveBeenCalled(); }
  finally { release.resolve(); }
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' }); await writer;
  expect(prefix).not.toHaveBeenCalled(); expect(meta).not.toHaveBeenCalled(); expect(keys.isLocked()).toBe(true);
});
