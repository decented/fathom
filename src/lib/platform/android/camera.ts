import { Capacitor, registerPlugin } from '@capacitor/core';

/** What the FathomCamera plugin takes (android/app/src/main/java/org/fathom/trial/PhotoCapture.kt): no path, only that the page has finished reading the photo it was given. */
export interface AndroidCamera {
  clear(): Promise<void>;
}

let plugin: AndroidCamera | null = null;
export function androidCamera(): AndroidCamera {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') throw Object.assign(new Error('Android runtime required'), { name: 'NotSupported' });
  return plugin ??= registerPlugin<AndroidCamera>('FathomCamera');
}
