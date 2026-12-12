import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canScanSetupCode, deviceInfo } from './device-info';

describe('deviceInfo', () => {
  it.each([
    ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', 'Chrome on Linux'],
    ['Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36', 'Chrome on Android'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1', 'Safari on iOS'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0', 'Edge on Windows'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0', 'Firefox on Linux'],
    ['', 'Web browser'],
  ])('%s', (ua, label) => {
    const d = deviceInfo(ua);
    expect(d.label).toBe(label);
    expect(d.platform).toBe('web');
    expect(d.label.length).toBeLessThanOrEqual(64);
  });
});

describe('deviceInfo in the apps (the device list names what the device is, not "Web browser")', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const webview = 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.0.0 Mobile Safari/537.36';
  it.each([
    ['X11; Linux x86_64', 'Linux desktop app'],
    ['Windows NT 10.0; Win64; x64', 'Windows desktop app'],
    ['Macintosh; Intel Mac OS X 10_15_7', 'macOS desktop app'],
  ])('the desktop app on %s', (system, label) => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    const d = deviceInfo(`Mozilla/5.0 (${system}) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15`);
    expect(d).toEqual({ label, platform: 'desktop' });
  });
  it('the desktop app with an unknown system still says desktop app', () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    expect(deviceInfo('')).toEqual({ label: 'Desktop app', platform: 'desktop' });
  });
  it('the Android app is Android, whatever its WebView says', () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'android');
    expect(deviceInfo(webview)).toEqual({ label: 'Android', platform: 'android' });
  });
  it('a browser on the web target is still a web browser, even on Android', () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'web');
    expect(deviceInfo(webview)).toEqual({ label: 'Chrome on Android', platform: 'web' });
  });
  it('the list names each platform; a fact stored as web keeps saying Web browser', () => {
    const messages = JSON.parse(readFileSync(new URL('../../../../messages/en-GB.json', import.meta.url), 'utf8')) as Record<string, string>;
    expect([messages['devices.platformWeb'], messages['devices.platformAndroid'], messages['devices.platformDesktop']]).toEqual(['Web browser', 'Android phone', 'Desktop app']);
    const section = readFileSync(new URL('../settings/DevicesSection.svelte', import.meta.url), 'utf8');
    expect(section).toMatch(/d\.platform === 'web' \? t\('devices\.platformWeb'\) : d\.platform === 'android' \? t\('devices\.platformAndroid'\) : d\.platform === 'desktop' \? t\('devices\.platformDesktop'\) : d\.platform/);
  });
});

describe('canScanSetupCode: being the new device needs a camera to read the other device\'s code', () => {
  const linux = 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15'; // the shell's own page on WebKitGTK, as measured
  it.each([[linux, true], ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0', false],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15', false], ['', false]])('the desktop app on %s', (agent, can) => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    expect(canScanSetupCode(agent)).toBe(can);
  });
  it.each(['web', 'android'])('the %s build can always try, whatever the system says', target => {
    vi.stubEnv('VITE_FATHOM_TARGET', target);
    for (const agent of [linux, 'Windows NT 10.0', 'Macintosh', '']) expect(canScanSetupCode(agent)).toBe(true);
  });
});
