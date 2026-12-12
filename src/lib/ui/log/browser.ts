import { cryptoRng, type Rng } from '../../core';
import { browserCaptureEnv, browserImageCodec, browserMediaInspector, type CaptureEnv } from '../../platform/browser/capture';
import { browserFilesDom, type FilesDom } from '../../platform/browser/files';
import type { MediaDeps } from '../../platform/browser/media';

// The browser adapters the log screens use for media (spec 14 §3 Capture and Files). Built on first use from the page's window; the
// platform modules take every global as an argument, so this is the one place the log reaches `window`.

export interface LogPlatform {
  rng: Rng;
  media: MediaDeps;
  capture: CaptureEnv;
  files: FilesDom;
}

let cached: LogPlatform | null = null;

export function logPlatform(): LogPlatform {
  if (cached === null) {
    const win = window;
    cached = {
      rng: cryptoRng,
      media: { rng: cryptoRng, images: browserImageCodec(win), inspector: browserMediaInspector(win) },
      capture: browserCaptureEnv(win),
      files: browserFilesDom(win),
    };
  }
  return cached;
}

/** Today's wall date `YYYY-MM-DD` in the device's time zone (spec 07 §2: the default date of an entry). */
export function todayLocal(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
