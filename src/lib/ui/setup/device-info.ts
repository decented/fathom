// The `device` fact's label and platform (spec 06 §4: up to 64 and 32 characters), which first run needs and nobody is asked for. In a browser the label is
// the browser and system names, which are proper nouns and read the same in every language; in the Android and desktop apps the platform is `android` or `desktop` (the device list
// shows "Android phone" and "Desktop app"; a fact stored as `web` keeps saying "Web browser"). The person can rename the device later in settings.

export interface DeviceInfo {
  label: string;
  platform: string;
}

/** Order matters: Edge and Opera also say Chrome; Chrome on iOS says Safari. */
const BROWSERS: readonly (readonly [RegExp, string])[] = [
  [/Edg(e|A|iOS)?\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
];
const SYSTEMS: readonly (readonly [RegExp, string])[] = [
  [/Android/, 'Android'],
  [/iPhone|iPad|iPod/, 'iOS'],
  [/Windows/, 'Windows'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/CrOS/, 'ChromeOS'],
  [/Linux|X11/, 'Linux'],
];

export function deviceInfo(userAgent: string): DeviceInfo {
  // The apps are not web browsers (the device list says what each device is). Compared inline so each build keeps only its own branch.
  if (import.meta.env.VITE_FATHOM_TARGET === 'android') return { label: 'Android', platform: 'android' };
  if (import.meta.env.VITE_FATHOM_TARGET === 'desktop') {
    const system = SYSTEMS.find(([re]) => re.test(userAgent))?.[1];
    return { label: system ? `${system} desktop app` : 'Desktop app', platform: 'desktop' };
  }
  const browser = BROWSERS.find(([re]) => re.test(userAgent))?.[1];
  const system = SYSTEMS.find(([re]) => re.test(userAgent))?.[1];
  const label = browser && system ? `${browser} on ${system}` : (browser ?? system ?? 'Web browser');
  return { label, platform: 'web' };
}

/** Whether this build can read another device's code with a camera, which being the new device needs (02 §3). The desktop app asks for the camera on Linux only; on Windows and macOS the shell refuses
 * every camera request (src-tauri/src/media_permission.rs), so the role is not offered there. Every other target can try. Compared inline so each build keeps only its own branch. */
export function canScanSetupCode(userAgent: string): boolean {
  if (import.meta.env.VITE_FATHOM_TARGET !== 'desktop') return true;
  return SYSTEMS.find(([re]) => re.test(userAgent))?.[1] === 'Linux';
}
