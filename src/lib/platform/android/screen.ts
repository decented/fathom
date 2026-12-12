import { Capacitor, registerPlugin } from '@capacitor/core';

/** What the FathomScreen plugin takes (android/app/src/main/java/org/fathom/trial/FathomScreenPlugin.kt): `FLAG_SECURE` on the app's window, so the recents picture and the person's own
 * screenshots of it are blank. Only the set-up screens that show a code or its check words ask for it (ui/setup/secure-screen.ts). */
export interface AndroidScreen {
  setSecure(args: { secure: boolean }): Promise<void>;
}

let plugin: AndroidScreen | null = null;
export function androidScreen(): AndroidScreen {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') throw Object.assign(new Error('Android runtime required'), { name: 'NotSupported' });
  return plugin ??= registerPlugin<AndroidScreen>('FathomScreen');
}
