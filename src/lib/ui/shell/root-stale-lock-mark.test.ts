import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getPublicKey } from 'nostr-tools/pure';
import { inProcessLocks, insecureSeededRng } from '../../core/ports';
import { newDeviceKey } from '../../core/events/fact-event';
import { createProfile, updateProfile } from '../../app/profiles';
import { writeDeviceKey } from '../../app/key-names';
import { biometricControls } from '../settings/applock';
import { createApp } from './root';

// A guardian's lock that an earlier build left marked mandatory (spec 15 §3), with no child profile and no family flow under way. Opening it clears the mark in the
// registry, and the open screen has to be told: This device (AppLock) reads the shell's profile row, so a row read before the open would keep saying "cannot be turned
// off" and offer no biometrics until a reload (phone run, 11 November 2026). The real App: the controller, the runtime and the device database.
const cleanup: (() => void | Promise<void>)[] = [];
class Channel extends EventTarget { onmessage: ((event: MessageEvent) => void) | null = null; postMessage() {} close() {} }
beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('indexedDB', new IDBFactory()); vi.stubGlobal('BroadcastChannel', Channel); });
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function appFixture() {
  const locks = { request(name: string, options: unknown, callback?: unknown) {
    const run = (typeof options === 'function' ? options : callback) as (lock: Lock | null) => Promise<unknown>;
    return inProcessLocks().withLock(name, () => run({ name, mode: 'exclusive' } as Lock));
  } } as unknown as LockManager;
  const values = new Map<string, string>();
  const localStorage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const win = Object.assign(new EventTarget(), { indexedDB, localStorage, AbortSignal, BroadcastChannel: Channel, setTimeout, clearTimeout,
    navigator: { locks, onLine: false, userAgent: 'synthetic', storage: { persist: async () => false } },
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }), location: { hostname: 'fathom.test', origin: 'https://fathom.test' } }) as unknown as Window & typeof globalThis;
  const app = await createApp(win, {});
  cleanup.push(async () => { app.controller.stop(); await app.dispose().catch(() => {}); });
  return app;
}

it('opening a guardian whose lock was left mandatory with no child leaves This device showing it not mandatory, with biometrics offered, without a reload', async () => {
  const app = await appFixture();
  const rng = insecureSeededRng('stale-lock-mark'), device = newDeviceKey(rng), person = getPublicKey(new Uint8Array(32).fill(0x34));
  cleanup.push(() => { device.secretKey.fill(0); });
  const created = await createProfile(app.db, { rng, clock: { nowSeconds: () => 1_800_000_000 } }, { person, device: device.pubkey, role: 'guardian', name: 'Synthetic', colour: 'blue' });
  const keys = app.keyStore(created.id); expect(await keys.unlockGrace()).toBe(true); await writeDeviceKey(keys, device);
  await keys.setPin('123456', 'pin'); keys.lock();
  await updateProfile(app.db, created.id, { lock: 'pin', lockRequired: true }); // what the earlier build left
  expect((await app.db.profiles()).some(p => p.role === 'child')).toBe(false);

  await app.controller.start();
  await app.controller.choose(created.id);
  expect(app.controller.state.screen).toBe('lock');
  expect(app.controller.state.profile?.lockRequired).toBe(true); // the lock screen, as the row stood
  await app.controller.unlock('123456');
  expect(app.controller.state.screen).toBe('open');

  expect((await app.db.profile(created.id))?.lockRequired).toBe(false); // the stored mark has cleared
  // What AppLock.svelte derives from the shell's profile row, and what it draws from it.
  const row = app.controller.state.profile!;
  const view = biometricControls({ locked: row.lock !== 'none', child: row.role === 'child', childMayChange: false, required: row.lockRequired === true, available: true, on: false });
  expect(row.lockRequired).toBe(false);
  expect(view.sayRefused).toBe(false);
  expect(view.turnOn).toBe(true);
});
