import { afterEach, describe, expect, it, vi } from 'vitest';

// The build target helper (spec 14 §3): VITE_FATHOM_TARGET is read once, `web` is the default, and an unknown value is the web build.
async function load(value: string | undefined): Promise<typeof import('./target')> {
  vi.resetModules();
  if (value === undefined) vi.stubEnv('VITE_FATHOM_TARGET', '');
  else vi.stubEnv('VITE_FATHOM_TARGET', value);
  return import('./target');
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('build target', () => {
  it('defaults to web, with the service worker', async () => {
    const t = await load(undefined);
    expect([t.buildTarget, t.isWeb, t.isAndroid, t.isDesktop, t.usesServiceWorker]).toEqual(['web', true, false, false, true]);
  });
  it('android is the trial build and has no service worker', async () => {
    const t = await load('android');
    expect([t.buildTarget, t.isWeb, t.isAndroid, t.isDesktop, t.usesServiceWorker]).toEqual(['android', false, true, false, false]);
  });
  it('desktop is not android, and has no service worker', async () => {
    const t = await load('desktop');
    expect([t.buildTarget, t.isWeb, t.isAndroid, t.isDesktop, t.usesServiceWorker]).toEqual(['desktop', false, false, true, false]);
  });
  it('treats an unknown value as web', async () => {
    const t = await load('1');
    expect(t.buildTarget).toBe('web');
  });
});

describe('reload without a service worker', () => {
  async function press(target: string): Promise<{ asked: number; reloads: number }> {
    const seen = { asked: 0, reloads: 0 };
    vi.stubGlobal('navigator', { serviceWorker: { getRegistration: async () => (seen.asked++, undefined), addEventListener: () => undefined, removeEventListener: () => undefined } });
    vi.stubGlobal('location', { reload: () => void seen.reloads++ });
    await load(target);
    const { reloadToUpdate } = await import('../ui/shell/reload');
    await reloadToUpdate();
    return seen;
  }
  it('the apps reload without asking navigator.serviceWorker', async () => {
    expect(await press('desktop')).toEqual({ asked: 0, reloads: 1 });
    expect(await press('android')).toEqual({ asked: 0, reloads: 1 });
  });
  it('the web build still asks for the registration', async () => {
    expect(await press('web')).toEqual({ asked: 1, reloads: 1 });
  });
});
