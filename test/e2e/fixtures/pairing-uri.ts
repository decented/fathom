import type { Page } from '@playwright/test';
import jsQR from 'jsqr';

/**
 * The `nostrconnect://` pairing URI a screen shows, read from its QR code the way a phone camera would (spec 01 §2). The web build has no same-phone link (it is Android's only, 14 §10), so the
 * QR is the one place the URI is: the code is drawn to a canvas in the page and decoded here.
 */
export async function pairingUriFromQr(page: Page, timeout = 60_000): Promise<string> {
  await page.locator('svg.qr').first().waitFor({ state: 'visible', timeout });
  const image = await page.evaluate(async () => {
    const svg = document.querySelector('svg.qr') as SVGSVGElement;
    const scale = 6, side = svg.viewBox.baseVal.width * scale, copy = svg.cloneNode(true) as SVGSVGElement;
    copy.removeAttribute('class');
    copy.setAttribute('width', String(side));
    copy.setAttribute('height', String(side));
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(copy)], { type: 'image/svg+xml' }));
    const img = new Image();
    await new Promise<void>((resolve, reject) => { img.onload = () => resolve(); img.onerror = () => reject(new Error('the code did not draw')); img.src = url; });
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = side;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0, side, side);
    URL.revokeObjectURL(url);
    let bin = '';
    for (const byte of ctx.getImageData(0, 0, side, side).data) bin += String.fromCharCode(byte);
    return { side, data: btoa(bin) };
  });
  const bytes = Uint8ClampedArray.from(Buffer.from(image.data, 'base64'));
  const found = jsQR(bytes, image.side, image.side);
  if (!found) throw new Error('the pairing code could not be read');
  return found.data;
}
