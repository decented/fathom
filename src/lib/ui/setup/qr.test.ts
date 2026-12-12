import { describe, expect, it } from 'vitest';
import jsQR from 'jsqr';
import { compactDeviceSetupQr, encodeDeviceSetupQr } from '../../core/sync/device-setup-qr';
import { deviceSetupQrPath, QUIET_ZONE, qrPath, type QrPath } from './qr';

// A real sign-in URI is a few hundred characters (relay, secret, perms); the code must come out square, with the quiet zone, and the same every time.
const URI =
  'nostrconnect://' + 'ab'.repeat(32) + '?relay=wss%3A%2F%2Fnos.lol&secret=' + 'cd'.repeat(16) +
  '&perms=sign_event%3A4461%2Csign_event%3A4464%2Csign_event%3A4469%2Cnip44_encrypt%2Cnip44_decrypt&name=Fathom&url=https%3A%2F%2Ffathom.example';

/** Read the actual SVG path with an independent decoder, rather than calling the encoder twice. */
function readDrawing(drawing: QrPath): string | undefined {
  const scale = 4, edge = drawing.size * scale;
  const pixels = new Uint8ClampedArray(edge * edge * 4).fill(255);
  for (const [, x, y, width] of drawing.path.matchAll(/M(\d+) (\d+)h(\d+)v1h-\3z/g)) {
    for (let py = Number(y) * scale; py < (Number(y) + 1) * scale; py++) {
      for (let px = Number(x) * scale; px < (Number(x) + Number(width)) * scale; px++) {
        const at = (py * edge + px) * 4;
        pixels[at] = pixels[at + 1] = pixels[at + 2] = 0;
      }
    }
  }
  return jsQR(pixels, edge, edge)?.data;
}

describe('qrPath', () => {
  it('draws a square code with the quiet zone and only dark runs inside it', () => {
    const q = qrPath(URI);
    expect(q.size).toBeGreaterThan(2 * QUIET_ZONE + 20);
    // version 1 is 21 modules, +4 per version: every code is 21 + 4k wide
    expect((q.size - 2 * QUIET_ZONE - 21) % 4).toBe(0);
    const runs = [...q.path.matchAll(/M(\d+) (\d+)h(\d+)v1h-\3z/g)];
    expect(runs.map((r) => r[0]).join('')).toBe(q.path);
    for (const [, x, y, w] of runs) {
      expect(Number(x)).toBeGreaterThanOrEqual(QUIET_ZONE);
      expect(Number(y)).toBeGreaterThanOrEqual(QUIET_ZONE);
      expect(Number(x) + Number(w)).toBeLessThanOrEqual(q.size - QUIET_ZONE);
      expect(Number(y)).toBeLessThan(q.size - QUIET_ZONE);
    }
  });

  it.each([URI, 'https://example.test/été?name=家族😀', '0123456789'.repeat(40)])('an independent reader recovers the exact text from the rendered code: %s', text => {
    expect(readDrawing(qrPath(text))).toBe(text);
  });

  it('refuses text beyond QR capacity instead of returning an unusable drawing', () => {
    expect(() => qrPath('x'.repeat(8192))).toThrow();
  });

  it('is the same for the same text and differs for another', () => {
    expect(qrPath(URI)).toEqual(qrPath(URI));
    expect(qrPath(URI).path).not.toBe(qrPath(`${URI}x`).path);
  });

  it('has the three finder patterns: a 7-module dark run on the top row at both top corners', () => {
    const q = qrPath(URI);
    expect(q.path).toContain(`M${QUIET_ZONE} ${QUIET_ZONE}h7v1h-7z`);
    expect(q.path).toContain(`M${q.size - QUIET_ZONE - 7} ${QUIET_ZONE}h7v1h-7z`);
  });
});

describe('deviceSetupQrPath', () => {
  const wire = encodeDeviceSetupQr({ v: 1, type: 'fathom-adult-device-setup', familyId: '01'.repeat(16), person: '02'.repeat(32), manager: '03'.repeat(32), device: '04'.repeat(32),
    code: '05'.repeat(16), issuedAt: 1000, expiresAt: 1600, anchor: '06'.repeat(32), floorVersion: 1, head: '07'.repeat(32), headVersion: 1, chainDigest: '08'.repeat(32), relays: ['wss://example.test'] }, () => {});
  it('draws the compact form of an issued payload, not the JSON', () => {
    expect(deviceSetupQrPath(wire)).toEqual(qrPath(compactDeviceSetupQr(wire)));
    expect(deviceSetupQrPath(wire).size).toBeLessThan(qrPath(wire).size);
  });
  it.each(['fathom-adult-device-setup', 'fathom-child-device-setup'] as const)('an independent reader recovers the exact compact %s payload', type => {
    const issued = encodeDeviceSetupQr({ ...JSON.parse(wire), type }, () => {});
    expect(readDrawing(deviceSetupQrPath(issued))).toBe(compactDeviceSetupQr(issued));
  });

  it('refuses to draw anything that is not exactly what the cores issue', () => {
    expect(() => deviceSetupQrPath(URI)).toThrow(expect.objectContaining({ reason: 'invalid-qr' }));
    expect(() => deviceSetupQrPath(JSON.stringify({ type: 'a source-issued protocol payload' }))).toThrow(expect.objectContaining({ reason: 'invalid-qr' }));
  });
});
