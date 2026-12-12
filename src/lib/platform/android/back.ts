import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';

/** What the FathomBack plugin takes (android/app/src/main/java/org/fathom/trial/BackNavigation.kt): whether the app takes hardware Back at all, and the press itself. While not enabled (the start state, and after a page
 * reload) the press is Android's own: the app is left, with the system's Back animation. Enabled, the press does not leave the app: it arrives here as `back`, and the page goes to the parent of the screen (ui/shell/back-target.ts). */
export interface AndroidBack {
  setBackEnabled(args: { enabled: boolean }): Promise<void>;
  addListener(eventName: 'back', listener: () => void): Promise<PluginListenerHandle>;
}

let plugin: AndroidBack | null = null;
export function androidBack(): AndroidBack {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') throw Object.assign(new Error('Android runtime required'), { name: 'NotSupported' });
  return plugin ??= registerPlugin<AndroidBack>('FathomBack');
}
