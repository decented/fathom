import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { fakeSigner } from '../../../test/fake-signer';
import { OpeningScope } from '../core/opening';
import { withExistingDeviceSetupStore } from '../platform/idb/device-setup-existing-store';
import { migrateDeviceSetupTargetSeed } from '../platform/idb/device-setup-seed-migration';
import { stageDeviceSetupInitialHello } from '../platform/idb/device-setup-hello-stage';
import { writerLockName } from './key-names';
import { initializeDeviceSetupTargetDialogue } from './device-setup-target';
import { resumeDeviceSetupTargetDialogue, type DeviceSetupTargetResumePorts } from './device-setup-target-resume';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function fixture() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('actual source did not issue');
  return { ...h, issued, control: { scope: h.targetScope, check() {}, onUri() {} } };
}
function continuation(h: Awaited<ReturnType<typeof fixture>>): DeviceSetupTargetResumePorts {
  return { db: h.db, locks: h.locks, clock: h.clock, rng: h.ports.rng, keyStoreFor: h.keyStoreFor,
    probeStore: h.ports.probeStore, claimStore: h.ports.claimStore, checkAllowAlways: h.ports.checkAllowAlways,
    withStore: (device, work, check) => withExistingDeviceSetupStore({ factory: h.factory, device, work, check }),
    migrateStore: (device, version, meta, migrated, check) => migrateDeviceSetupTargetSeed({ factory: h.factory, device, version, meta, migrated, check }),
    stageHello: (device, meta, event, queue, staged, check) => stageDeviceSetupInitialHello({ factory: h.factory, device, meta, event, queue, staged, check }),
    connectSigner: async () => Object.assign(fakeSigner({ key: h.s.fx.people.mum.key, clock: h.clock }), { close() {} }),
  };
}
function delayedRelease(h: Awaited<ReturnType<typeof fixture>>, device: () => string) {
  const entered = deferred(), release = deferred(), nativeHold = h.locks.tryHold.bind(h.locks);
  h.locks.tryHold = async name => {
    const held = await nativeHold(name); if (!held) return null;
    return { release() {
      if (name !== writerLockName(device())) return held.release();
      entered.resolve(); return release.promise.then(() => held.release());
    } };
  };
  return { entered, release, nativeHold };
}

it('initial dialogue physically drains an async profile release before any result escapes', async () => {
  const h = await fixture(), probe = h.ports.probeStore; let device = '';
  h.ports.probeStore = key => { device = key; return probe(key); };
  const delayed = delayedRelease(h, () => device); let settled = false;
  const running = initializeDeviceSetupTargetDialogue(h.ports, h.issued.qr, h.control).then(value => { settled = true; return value; });
  void running.catch(() => {});
  try {
    await delayed.entered.promise; await tick();
    expect(await delayed.nativeHold(writerLockName(device))).toBeNull();
    expect(settled).toBe(false);
  } finally { delayed.release.resolve(); await running.catch(() => {}); }
  const value = await running; expect(value.result).toMatchObject({ kind: 'pending', hello: 'staged', held: null }); expect(value.dialogue).not.toBeNull();
});
it('cold dialogue physically drains an async profile release before any result escapes', async () => {
  const h = await fixture(), initialized = await initializeDeviceSetupTargetDialogue(h.ports, h.issued.qr, h.control);
  if (initialized.result.kind !== 'pending' || !initialized.dialogue) throw Error('fixture initialization');
  const result = initialized.result, device = initialized.dialogue.device, delayed = delayedRelease(h, () => device), scope = new OpeningScope(); cleanup.push(() => scope.cancel());
  let settled = false;
  const running = resumeDeviceSetupTargetDialogue(continuation(h), result.profile, result.reservation, { scope, check() {} }).then(value => { settled = true; return value; });
  void running.catch(() => {});
  try {
    await delayed.entered.promise; await tick();
    expect(await delayed.nativeHold(writerLockName(device))).toBeNull();
    expect(settled).toBe(false);
  } finally { delayed.release.resolve(); await running.catch(() => {}); }
  expect((await running).dialogue).toEqual(initialized.dialogue);
});
it.each([false, true])('a late falsy profile release preserves staged metadata and suppresses words (cold=%s)', async cold => {
  const h = await fixture(); let device = '', profile = '', reservation = '';
  if (cold) {
    const first = await initializeDeviceSetupTargetDialogue(h.ports, h.issued.qr, h.control);
    if (first.result.kind !== 'pending' || !first.dialogue) throw Error('fixture initialization');
    device = first.dialogue.device; profile = first.result.profile; reservation = first.result.reservation;
  } else {
    const probe = h.ports.probeStore; h.ports.probeStore = key => { device = key; return probe(key); };
  }
  const nativeHold = h.locks.tryHold.bind(h.locks);
  h.locks.tryHold = async name => {
    const held = await nativeHold(name); if (!held) return null;
    return { release() { held.release(); if (name === writerLockName(device)) return Promise.reject(false); } };
  };
  const scope = new OpeningScope(); cleanup.push(() => scope.cancel());
  const value = cold ? await resumeDeviceSetupTargetDialogue(continuation(h), profile, reservation, { scope, check() {} })
    : await initializeDeviceSetupTargetDialogue(h.ports, h.issued.qr, h.control);
  expect(value.result).toMatchObject({ kind: 'pending', store: 'claimed', hello: 'staged', held: 'storage-error' }); expect(value.dialogue).toBeNull();
  if (value.result.kind === 'pending') expect((await h.db.profile(value.result.profile))!.deviceSetup).toBe(value.result.reservation);
});
it.each([false, true])('cancellation during actual writer release keeps the pending target and suppresses words (cold=%s)', async cold => {
  const h = await fixture(); let device = '', profile = '', reservation = '';
  if (cold) {
    const first = await initializeDeviceSetupTargetDialogue(h.ports, h.issued.qr, h.control);
    if (first.result.kind !== 'pending' || !first.dialogue) throw Error('fixture initialization');
    device = first.dialogue.device; profile = first.result.profile; reservation = first.result.reservation;
  } else {
    const probe = h.ports.probeStore; h.ports.probeStore = key => { device = key; return probe(key); };
  }
  const delayed = delayedRelease(h, () => device), scope = cold ? new OpeningScope() : h.targetScope; cleanup.push(() => scope.cancel());
  let settled = false;
  const running = (cold ? resumeDeviceSetupTargetDialogue(continuation(h), profile, reservation, { scope, check() {} })
    : initializeDeviceSetupTargetDialogue(h.ports, h.issued.qr, h.control)).then(value => { settled = true; return value; });
  void running.catch(() => {});
  try { await delayed.entered.promise; scope.cancel(); await tick(); expect(settled).toBe(false); }
  finally { delayed.release.resolve(); await running.catch(() => {}); }
  const value = await running; expect(value.result).toMatchObject({ kind: 'pending', hello: 'staged', held: 'cancelled' }); expect(value.dialogue).toBeNull();
});
