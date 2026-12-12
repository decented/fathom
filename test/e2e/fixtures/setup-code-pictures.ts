import QRCode from 'qrcode';
import { compactDeviceSetupQr, type DeviceSetupQrType, encodeDeviceSetupQr } from '../../../src/lib/core/sync/device-setup-qr';

// Pictures of codes for the new device's fake camera (`cameraShowing`): a code of either kind issued at a chosen time, and any other text drawn as a QR.

/** The code the other device draws: the compact form of a payload of the given kind, valid from `issuedAt` for the usual 10 minutes. */
export function setupCodeText(type: DeviceSetupQrType, issuedAt: number): string {
  return compactDeviceSetupQr(encodeDeviceSetupQr({ v: 1, type, familyId: '01'.repeat(16), person: '02'.repeat(32), manager: '03'.repeat(32), device: '04'.repeat(32),
    code: '05'.repeat(16), issuedAt, expiresAt: issuedAt + 600, anchor: '06'.repeat(32), floorVersion: 1, head: '07'.repeat(32), headVersion: 2, chainDigest: '08'.repeat(32),
    relays: ['wss://example.test'] }, () => {}));
}

/** The picture of a QR holding `text`, at 4 pixels a module with the 4 module quiet zone, as the camera double scales it up. */
export function qrPicture(text: string): Promise<Buffer> {
  return QRCode.toBuffer(text, { errorCorrectionLevel: 'M', margin: 4, scale: 4 });
}
