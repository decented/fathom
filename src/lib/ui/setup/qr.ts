import { encode } from '@forgesworn/qr';
import { compactDeviceSetupQr } from '../../core/sync/device-setup-qr';

// Sign-in and device-setup codes use the pinned @forgesworn/qr encoder. Its
// module matrix becomes one SVG path: no markup injection or canvas is needed.

/** Quiet zone around the code, in modules (the QR specification asks for four). */
export const QUIET_ZONE = 4;

/** CSS pixels a module of a device set-up code is drawn at, before the page's width caps it. The camera reads physical module size, so these codes (about 77 modules with the quiet zone) fill
 * about 379 px of a phone's width instead of shrinking as the code gets less dense: 6 px a module, capped by `max-width: 100%`. */
export const SETUP_CODE_PX_PER_MODULE = 6;

export interface QrPath {
  /** Width and height of the drawing in modules, quiet zone included: the SVG's viewBox is `0 0 size size`. */
  size: number;
  /** One path of `M x y h w v1 h-w z` runs, one per horizontal run of dark modules. */
  path: string;
}

/** The QR for `text` at error-correction level M. Throws when the text is too long for any QR version. */
export function qrPath(text: string): QrPath {
  const { modules, size: n } = encode(text, { ecc: 'M' });
  const parts: string[] = [];
  for (let y = 0; y < n; y++) {
    let x = 0;
    while (x < n) {
      if (!modules[y * n + x]) {
        x++;
        continue;
      }
      const start = x;
      while (x < n && modules[y * n + x]) x++;
      parts.push(`M${start + QUIET_ZONE} ${y + QUIET_ZONE}h${x - start}v1h-${x - start}z`);
    }
  }
  return { size: n + 2 * QUIET_ZONE, path: parts.join('') };
}

/** The QR for a device set-up code (02 §3): `wire` is the canonical JSON the cores issue; what is drawn is its compact Base45 form, which the
 * scanner expands again. Throws `DeviceSetupQrError` for a wire that is not exactly what the cores issue. */
export const deviceSetupQrPath = (wire: string): QrPath => qrPath(compactDeviceSetupQr(wire));
