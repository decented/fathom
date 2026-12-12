import { afterEach, describe, expect, it, vi } from 'vitest';

const plugin = { setBackEnabled: vi.fn(async () => {}), addListener: vi.fn(async () => ({ remove: async () => {} })) };
const registerPlugin = vi.fn(() => plugin);
const capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' };
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => capacitor.isNativePlatform(), getPlatform: () => capacitor.getPlatform() }, registerPlugin: (...a: unknown[]) => (registerPlugin as (...x: unknown[]) => unknown)(...a) }));

afterEach(() => { capacitor.isNativePlatform = () => true; capacitor.getPlatform = () => 'android'; });

describe('the FathomBack plugin door', async () => {
  const { androidBack } = await import('./back');
  it('is the FathomBack plugin of the Android app', () => {
    expect(androidBack()).toBe(plugin);
    expect(registerPlugin).toHaveBeenCalledWith('FathomBack');
  });
  it('is refused anywhere else', () => {
    capacitor.isNativePlatform = () => false;
    expect(() => androidBack()).toThrow('Android runtime required');
    capacitor.isNativePlatform = () => true; capacitor.getPlatform = () => 'web';
    expect(() => androidBack()).toThrow('Android runtime required');
  });
});
