import { afterEach, describe, expect, it, vi } from 'vitest';

const plugin = { setSecure: vi.fn(async () => {}) };
const registerPlugin = vi.fn(() => plugin);
const capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' };
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => capacitor.isNativePlatform(), getPlatform: () => capacitor.getPlatform() }, registerPlugin: (...a: unknown[]) => (registerPlugin as (...x: unknown[]) => unknown)(...a) }));

afterEach(() => { capacitor.isNativePlatform = () => true; capacitor.getPlatform = () => 'android'; });

describe('the FathomScreen plugin door', async () => {
  const { androidScreen } = await import('./screen');
  it('is the FathomScreen plugin of the Android app', () => {
    expect(androidScreen()).toBe(plugin);
    expect(registerPlugin).toHaveBeenCalledWith('FathomScreen');
  });
  it('is refused anywhere else', () => {
    capacitor.isNativePlatform = () => false;
    expect(() => androidScreen()).toThrow('Android runtime required');
    capacitor.isNativePlatform = () => true; capacitor.getPlatform = () => 'web';
    expect(() => androidScreen()).toThrow('Android runtime required');
  });
});
