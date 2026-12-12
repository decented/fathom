import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getPublicKey } from 'nostr-tools/pure';
import { inProcessLocks, insecureSeededRng } from '../../core/ports';
import { newDeviceKey } from '../../core/events/fact-event';
import { createProfile } from '../../app/profiles';
import { writeDeviceKey } from '../../app/key-names';
import { createApp, type App } from './root';

// Who can be the existing device (02 §3): a session whose profile is a child's is refused before anything starts, for adult set-up and for a child's. This pins the `role === 'child'` clause in the
// root's source guard on its own: the same call, the same session machinery, and only the profile's role differs.
const cleanup: (() => void | Promise<void>)[] = [];
class Channel extends EventTarget { onmessage: ((event: MessageEvent) => void) | null = null; postMessage() {} close() {} }
beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('indexedDB', new IDBFactory()); vi.stubGlobal('BroadcastChannel', Channel); });
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
async function appFixture() {
  const inner = inProcessLocks();
  const locks = { request(name: string, options: unknown, callback?: unknown) {
    const run = (typeof options === 'function' ? options : callback) as (lock: Lock | null) => Promise<unknown>;
    return inner.withLock(name, () => run({ name, mode: 'exclusive' } as Lock));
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
async function open(app: App, role: 'adult' | 'child') {
  const rng = insecureSeededRng('root-source-role-' + role), device = newDeviceKey(rng), person = getPublicKey(new Uint8Array(32).fill(role === 'child' ? 0x44 : 0x33));
  cleanup.push(() => { device.secretKey.fill(0); });
  const row = await createProfile(app.db, { rng, clock: { nowSeconds: () => 1_800_000_000 } }, { person, device: device.pubkey, role, name: 'Synthetic', colour: 'blue' });
  const keys = app.keyStore(row.id); expect(await keys.unlockGrace()).toBe(true); await writeDeviceKey(keys, device); keys.lock();
  const opened = await app.runtime.openProfile(row); expect(opened.ok).toBe(true); if (!opened.ok) throw Error('synthetic profile did not open');
  await opened.session.ready(); return opened.session;
}
const outcome = <T>(job: Promise<T>) => job.then(value => ({ value }), error => ({ error }));
const UNAVAILABLE = { name: 'AbortError', message: 'source profile is unavailable' };

it('refuses to be the existing device when the open profile is a child\'s, and not when it is an adult\'s', async () => {
  const child = await appFixture().then(async app => { await open(app, 'child'); const entry = app.deviceSetup.source(); cleanup.push(() => entry.close().catch(() => {})); return outcome(entry.ready); });
  expect(child).toMatchObject({ error: UNAVAILABLE });
  const adult = await appFixture().then(async app => { await open(app, 'adult'); const entry = app.deviceSetup.source(); cleanup.push(() => entry.close().catch(() => {})); return outcome(entry.ready); });
  // Whatever else may stop a synthetic adult profile, it is not this clause.
  expect(adult).not.toMatchObject({ error: { message: UNAVAILABLE.message } });
});
it('and a child\'s profile cannot start a child\'s set-up either', async () => {
  const app = await appFixture(); await open(app, 'child');
  const entry = app.deviceSetup.childSource('ab'.repeat(32)); cleanup.push(() => entry.close().catch(() => {}));
  expect(await outcome(entry.ready)).toMatchObject({ error: UNAVAILABLE });
});
