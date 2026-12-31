import { execFileSync } from 'node:child_process';
import type { Page } from '@playwright/test';
import { buildOnce, playwrightRunId } from './build-once';

// The Android build's own page, in the desktop browser: the screens only that build has (what another app shares) with the phone's side stood in for in the page. It says nothing about
// the Kotlin plugins or a screen reader on a phone; those need a device (test/android-device). Built once per Playwright run, beside the webServer's build.
const BUILD_DIR = 'build-android-page', STATE = 'build-android-page-once';

/** The folder holding an Android build with the in-page test signer. */
export function buildAndroidPage(): string {
  buildOnce(STATE, playwrightRunId(), () => {
    execFileSync('node', ['node_modules/vite/bin/vite.js', 'build'], {
      env: { ...process.env, VITE_FATHOM_TEST_SIGNER: '1', VITE_FATHOM_TARGET: 'android', FATHOM_BUILD_DIR: BUILD_DIR },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  });
  return BUILD_DIR;
}

export interface SharedItem { mime: string; text?: string; bytes?: string }
interface PhoneWindow { androidBridge: unknown; Capacitor: unknown; phone: { share(): void; give(item: SharedItem): void; fail(): void } }

/** Stands in for the phone's plugins, before any page script: a vault that keeps its sealed images, and one shared item that arrives when the test says. Call before the first `goto`. */
export async function withPhone(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const win = window as unknown as PhoneWindow;
    const images = new Map<string, { revision: string; slots: Record<string, string>; grace: unknown }>();
    let shared: string | null = null, changed: (() => void) | null = null;
    let settle: { yes: (item: unknown) => void; no: (why: Error) => void } | null = null;
    const revision = () => crypto.randomUUID().replaceAll('-', '');
    type Args = Record<string, unknown>;
    const plugins: Record<string, Record<string, (args: Args) => unknown>> = {
      FathomVault: {
        load: ({ namespace }) => images.get(String(namespace)) ?? { revision: '0', slots: {}, grace: null },
        commit: ({ namespace, slots, grace }) => { const image = { revision: revision(), slots: slots as Record<string, string>, grace }; images.set(String(namespace), image); return { revision: image.revision }; },
        destroy: ({ namespace }) => void images.delete(String(namespace)),
        biometricStatus: () => ({ status: 'unavailable' }), biometricEnrolBegin: () => undefined, biometricEnrolFinish: () => undefined, biometricUnwrap: () => undefined, biometricCancel: () => undefined, biometricForget: () => undefined,
      },
      FathomBack: { setBackEnabled: () => undefined },
      FathomScreen: { setSecure: () => undefined },
      FathomSigner: { status: () => ({ status: 'absent' }) },
      FathomReminders: {
        status: () => ({ notifications: 'denied', exactAlarms: false, exactAlarmsSettable: false }), requestNotifications: () => ({ notifications: 'denied', exactAlarms: false, exactAlarmsSettable: false }),
        replaceAll: () => ({ scheduled: 0, waiting: 0, exactAlarms: false }), clear: () => undefined, keepProfiles: () => undefined, openSettings: () => undefined, takeOpenPath: () => ({ path: null }),
      },
      FathomCapture: {
        open: () => undefined, close: () => undefined, discard: () => { shared = null; },
        pending: () => (shared === null ? {} : { id: shared }),
        take: () => { shared = null; return new Promise((yes, no) => { settle = { yes, no }; }); },
      },
    };
    win.androidBridge = {};
    win.Capacitor = {
      PluginHeaders: Object.entries(plugins).map(([name, methods]) => ({ name, methods: [...Object.keys(methods).map((method) => ({ name: method, rtype: 'promise' })), { name: 'addListener', rtype: 'callback' }, { name: 'removeListener', rtype: 'promise' }] })),
      nativePromise: async (plugin: string, method: string, args: Args) => (method === 'removeListener' ? undefined : plugins[plugin]![method]!(args ?? {})),
      nativeCallback: (plugin: string, _method: string, _args: Args, callback: () => void) => { if (plugin === 'FathomCapture') changed = callback; return Promise.resolve('listener'); },
    };
    win.phone = {
      share: () => { shared = crypto.randomUUID(); changed?.(); },
      give: (item) => settle?.yes(item),
      fail: () => settle?.no(new Error('gone')),
    };
  });
}

export const phone = {
  share: (page: Page) => page.evaluate(() => (window as unknown as PhoneWindow).phone.share()),
  give: (page: Page, item: SharedItem) => page.evaluate((shared) => (window as unknown as PhoneWindow).phone.give(shared), item),
  fail: (page: Page) => page.evaluate(() => (window as unknown as PhoneWindow).phone.fail()),
};
