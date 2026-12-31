import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { inProcessLocks } from '../../core/ports';
import { readFileSync } from 'node:fs';

// Child device set-up has had no trial in the desktop app (02 §3): it stays refused there, while adult set-up is open. The Android app offers both.
vi.mock('../../platform/android/bridge', () => ({
  androidKeyStoreFactory: () => Object.assign(() => ({}), { deviceSetupStrings: () => ({ length: 0 }) }),
}));
class Channel extends EventTarget { onmessage: ((event: MessageEvent) => void) | null = null; postMessage() {} close() {} }

async function nativeApp(target: 'android' | 'desktop') {
  vi.stubEnv('VITE_FATHOM_TARGET', target); vi.resetModules();
  const factory = new IDBFactory(), locks = inProcessLocks();
  vi.stubGlobal('indexedDB', factory); vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('BroadcastChannel', Channel);
  const nativeLocks = { request(name: string, options: unknown, callback?: unknown) {
    const run = (typeof options === 'function' ? options : callback) as (lock: Lock | null) => Promise<unknown>;
    return locks.withLock(name, () => run({ name, mode: 'exclusive' } as Lock));
  } } as unknown as LockManager;
  const slots = new Map<string, string>();
  const strings = { get length() { return slots.size; }, getItem: (key: string) => slots.get(key) ?? null, setItem: (key: string, value: string) => { slots.set(key, value); }, removeItem: (key: string) => { slots.delete(key); }, clear: () => slots.clear(), key: (index: number) => [...slots.keys()][index] ?? null };
  const win = Object.assign(new EventTarget(), { indexedDB: factory, localStorage: strings, AbortSignal, BroadcastChannel: Channel, setTimeout, clearTimeout, setInterval, clearInterval,
    navigator: { locks: nativeLocks, onLine: false, userAgent: 'guard-test', storage: { persist: async () => false } }, document: Object.assign(new EventTarget(), { visibilityState: 'visible' }), location: { hostname: 'localhost', origin: 'https://localhost' } });
  vi.stubGlobal('window', win);
  const { createApp } = await import('./root');
  return createApp(win as never, {});
}
beforeEach(() => { vi.resetModules(); });
afterEach(async () => {
  try { await (await import('../../app/native-reminder-queue')).settledNativeReminderWork(); }
  finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); }
});

it('refuses a child device set-up in the desktop app, both ways', async () => {
  const app = await nativeApp('desktop');
  try {
    expect(() => app.deviceSetup.childSource('ab'.repeat(32))).toThrowError(expect.objectContaining({ name: 'NotSupported' }));
    expect(() => app.deviceSetup.childCamera()).toThrowError(expect.objectContaining({ name: 'NotSupported' }));
  } finally { await app.dispose(); }
});

// The adult flows used to throw NotSupported at once on the desktop; each now starts, one at a time (the setup lifecycle runs one). Each entry's own `ready` is awaited: a flow that rejects at once is
// not "started". The three target flows resolve to their controller; the source has no open profile in this app, so it reaches its own check for one and says so, which is past the guard.
for (const flow of ['camera', 'pending', 'initialContinuation', 'source'] as const) it(`no longer refuses an adult device set-up in the desktop app: ${flow} starts`, async () => {
  const app = await nativeApp('desktop');
  try {
    const entry = app.deviceSetup[flow](), outcome = await Promise.resolve(entry.ready).then(value => ({ value }), (error: unknown) => ({ error }));
    if (flow === 'source') expect(outcome).toMatchObject({ error: { name: 'AbortError', message: 'source profile is unavailable' } });
    else expect(outcome).toMatchObject({ value: { state: { phase: expect.any(String) } } });
    expect(outcome).not.toMatchObject({ error: { name: 'NotSupported' } });
    await entry.close().catch(() => {});
    expect(typeof app.deviceSetup.sourceDeliveryAvailable()).toBe('boolean');
  } finally { await app.dispose().catch(() => {}); }
});

it('offers the Android app the adult and child routes, and the desktop app the adult ones; the desktop app offers being the new device where it has a camera to read with', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  for (const route of ['../../../routes/settings/child-device-setup/+page.svelte', '../../../routes/setup/child-device/+page.svelte']) {
    const text = read(route);
    expect(text).toMatch(/VITE_FATHOM_TARGET !== 'desktop' && shell\.ready/);
    expect(text).not.toContain('TrialNotice');
    expect(text).toMatch(/VITE_FATHOM_TARGET === 'desktop'\}\{#await import\('\$lib\/ui\/desktop\/DesktopNote\.svelte'\) then \{ default: DesktopNote \}\}<DesktopNote which="childDeviceSetup"/);
  }
  // The existing-device route starts on every target, once the family syncs (mode 2) and while its record has room for another device (01 §3); the new-device route starts wherever a camera can read the code (not the desktop app on Windows or macOS, which says so).
  const source = read('../../../routes/settings/device-setup/+page.svelte');
  expect(source).toMatch(/\$effect\(\(\) => \{ if \(shell\.ready && mode === 2 && !full && !begun\)/); expect(source).not.toMatch(/DesktopNote|desktop/);
  const target = read('../../../routes/setup/device/+page.svelte');
  expect(target).toMatch(/\$effect\(\(\) => \{ if \(canScan && shell\.ready && !begun\)/); expect(target).toMatch(/VITE_FATHOM_TARGET === 'desktop' && !canScan\}[^]*DesktopNote which="noCamera"/);
  expect(read('../../../lib/ui/settings/SettingsIndex.svelte')).not.toMatch(/VITE_FATHOM_TARGET !== 'desktop'/);
  const setup = read('../../../routes/setup/+page.svelte');
  expect(setup).toMatch(/VITE_FATHOM_TARGET !== 'desktop'\}<li><a class="button" href="\/setup\/child-device"/);
  // The camera link and its explanation belong inside the same capability check, whatever the markup's line breaks and styling.
  const scan = setup.match(/\{#if canScanSetupCode\(navigator\.userAgent\)\}([\s\S]*?)\{\/if\}/)?.[1] ?? '';
  expect(scan).toMatch(/<a\b[^>]*\bhref="\/setup\/device"[^>]*>/);
  expect(scan).toContain('aria-describedby="add-device-help"');
  expect(scan).toContain('id="add-device-help"');
  expect(setup.replace(scan, '')).not.toContain('href="/setup/device"');
});
