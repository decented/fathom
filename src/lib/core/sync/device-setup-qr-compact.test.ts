import { describe, expect, it } from 'vitest';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import { compactDeviceSetupQr, DEVICE_SETUP_QR_MAX_BYTES, DeviceSetupQrError, encodeDeviceSetupQr, expandDeviceSetupQr, parseDeviceSetupQr, type DeviceSetupQr } from './device-setup-qr';
import { qrPath } from '../../ui/setup/qr';

const hex = (seed: number, bytes: number): string => { let out = '', x = seed * 2654435761 >>> 0; for (let i = 0; i < bytes; i++) { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; out += (x >>> 24).toString(16).padStart(2, '0'); } return out; };
/** Realistic values: random-looking keys and ids, a current timestamp, and the three relays the app suggests. */
const real = (): DeviceSetupQr => ({ v: 1, type: 'fathom-adult-device-setup', familyId: hex(1, 16), person: hex(2, 32), manager: hex(3, 32), device: hex(4, 32),
  code: hex(5, 16), issuedAt: 1793700000, expiresAt: 1793700600, anchor: hex(6, 32), floorVersion: 3, head: hex(7, 32), headVersion: 41, chainDigest: hex(8, 32),
  relays: ['wss://relay.primal.net', 'wss://relay.ditto.pub', 'wss://relay.illuminodes.com'] });
const wireOf = (qr: DeviceSetupQr): string => encodeDeviceSetupQr(qr, () => {});
const realWire = wireOf(real());
const refused = (fn: () => unknown, reason?: string) => expect(fn).toThrow(reason ? expect.objectContaining({ reason }) : expect.any(DeviceSetupQrError));

describe('compact device set-up QR text', () => {
  it('round trips in both directions and expands to the exact canonical wire the gate parses', () => {
    const text = compactDeviceSetupQr(realWire);
    expect(expandDeviceSetupQr(text)).toBe(realWire); expect(compactDeviceSetupQr(expandDeviceSetupQr(text))).toBe(text);
    expect(parseDeviceSetupQr(expandDeviceSetupQr(text))).toEqual(real());
    expect(/^[0-9A-Z $%*+\-./:]+$/.test(text)).toBe(true);
  });
  it.each([
    ['child code', { type: 'fathom-child-device-setup' as const }],
    ['no relays', { relays: [] }],
    ['sixteen relays', { relays: Array.from({ length: 16 }, (_, i) => 'wss://relay' + i + '.example') }],
    ['a relay with a path, query and non-ASCII', { relays: ['wss://r.example/é?x=1', 'wss://relay.example:8443/a/b'] }],
    ['a 512-byte relay', { relays: ['wss://r.example/' + 'a'.repeat(512 - 16)] }],
    ['zero time and one-byte versions', { issuedAt: 0, expiresAt: 600, floorVersion: 1, headVersion: 1 }],
    ['varint boundaries', { issuedAt: 127, expiresAt: 727, floorVersion: 128, headVersion: 16384 }],
    ['large safe integers', { issuedAt: Number.MAX_SAFE_INTEGER - 600, expiresAt: Number.MAX_SAFE_INTEGER, floorVersion: 2 ** 40, headVersion: 2 ** 52 }],
    ['all-zero and all-ff bytes', { familyId: '00'.repeat(16), code: 'ff'.repeat(16), person: 'ff'.repeat(32), anchor: '00'.repeat(32) }],
  ])('round trips %s', (_name, change) => {
    const wire = wireOf({ ...real(), ...change } as DeviceSetupQr), text = compactDeviceSetupQr(wire);
    expect(expandDeviceSetupQr(text)).toBe(wire); expect(compactDeviceSetupQr(expandDeviceSetupQr(text))).toBe(text);
  });
  it('round trips many generated codes', () => {
    for (let seed = 10; seed < 210; seed++) {
      const wire = wireOf({ ...real(), familyId: hex(seed, 16), person: hex(seed + 1000, 32), device: hex(seed + 2000, 32), code: hex(seed + 3000, 16), head: hex(seed + 4000, 32),
        issuedAt: seed * 7919, expiresAt: seed * 7919 + 600, floorVersion: 1 + (seed % 5), headVersion: 5 + seed, relays: seed % 3 ? real().relays : [] });
      expect(expandDeviceSetupQr(compactDeviceSetupQr(wire))).toBe(wire);
    }
  });
  it('refuses a relay that is not well-formed UTF-16 rather than drawing a different one', () => {
    // JSON carries a lone surrogate faithfully, but the drawn bytes cannot: it would come back as U+FFFD, and the scanned wire would differ from the issued one.
    for (const type of ['fathom-adult-device-setup', 'fathom-child-device-setup'] as const) {
      for (const relay of ['wss://a/\ud800', 'wss://a\udc00b']) {
        const wire = wireOf({ ...real(), type, relays: [relay] });
        refused(() => compactDeviceSetupQr(wire), 'invalid-qr');
      }
      const paired = wireOf({ ...real(), type, relays: ['wss://a/\ud83d\ude00'] });
      expect(expandDeviceSetupQr(compactDeviceSetupQr(paired))).toBe(paired);
    }
  });
  it('compacts only a canonical wire', () => {
    for (const wire of [' ' + realWire, realWire + '\n', realWire.replace('"v":1,', '"v":1,"v":1,'), 'null', '[]', '{}', 'not-json', 'https://example.test/', '', realWire.replace('"head":', '"x":0,"head":')]) refused(() => compactDeviceSetupQr(wire), 'invalid-qr');
    refused(() => compactDeviceSetupQr('x'.repeat(DEVICE_SETUP_QR_MAX_BYTES + 1)), 'scope-too-large');
    refused(() => compactDeviceSetupQr(wireOf(real()).replace('"wss://relay.primal.net"', '"https://relay.primal.net"')), 'invalid-qr');
    refused(() => compactDeviceSetupQr(realWire.replace('1793700600', '1793700601')), 'invalid-qr');
  });
});

describe('expanding scanned text', () => {
  const good = compactDeviceSetupQr(realWire);
  // Base45 of arbitrary bytes, built here so the table does not depend on the code under test for the bad forms.
  const A = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
  const b45 = (bytes: number[]): string => { let out = ''; for (let i = 0; i + 1 < bytes.length; i += 2) { const n = bytes[i]! * 256 + bytes[i + 1]!; out += A[n % 45]! + A[Math.floor(n / 45) % 45]! + A[Math.floor(n / 2025)]!; } if (bytes.length % 2) { const n = bytes[bytes.length - 1]!; out += A[n % 45]! + A[Math.floor(n / 45)]!; } return out; };
  const raw = (): number[] => {
    // Decode `good` independently of the module: three characters make two bytes.
    const out: number[] = []; const v = (c: string) => A.indexOf(c);
    for (let i = 0; i + 2 < good.length; i += 3) { const n = v(good[i]!) + v(good[i + 1]!) * 45 + v(good[i + 2]!) * 2025; out.push(n >> 8, n & 255); }
    if (good.length % 3) out.push(v(good[good.length - 2]!) + v(good[good.length - 1]!) * 45);
    return out;
  };
  const bytes = raw();
  // A code with an odd number of bytes, so that its last group is a pair of characters (the final pair row).
  const oddText = ['', 'x', 'xx', 'xxx'].map(more => compactDeviceSetupQr(wireOf({ ...real(), relays: ['wss://relay.primal.net' + more, 'wss://relay.ditto.pub', 'wss://relay.illuminodes.com'] })))
    .find(text => text.length % 3 === 2)!;
  it('reads back its own bytes (sanity for the table)', () => { expect(b45(bytes)).toBe(good); expect(expandDeviceSetupQr(b45(bytes))).toBe(realWire); });
  const TYPE = 1, FAMILY = 2, ISSUED = 2 + 16 + 32 * 3 + 16;
  const mutate = (fn: (b: number[]) => number[]): string => b45(fn([...bytes]));
  const table: Array<[string, string, string?]> = [
    ['empty', ''],
    ['one character', '0'],
    ['a length that is one more than a multiple of three', good + '0'],
    ['a character outside the alphabet (lowercase)', good.toLowerCase()],
    ['a character outside the alphabet (comma)', good.slice(0, 10) + ',' + good.slice(11)],
    ['the canonical JSON', realWire],
    ['a URL', 'HTTPS://EXAMPLE.TEST/ADD-DEVICE'],
    ['a sign-in URI', 'nostrconnect://abc'],
    ['a first group that reads as a wrong format version', 'GGG' + good.slice(3)],
    ['a group over 65535', ':::' + good.slice(3)],
    ['a final pair over 255, on a code whose last group is a pair', oddText.slice(0, oddText.length - 2) + '::'],
    ['wrong format version 0', mutate(b => { b[0] = 0; return b; })],
    ['wrong format version 2', mutate(b => { b[0] = 2; return b; })],
    ['type byte 0', mutate(b => { b[TYPE] = 0; return b; })],
    ['unknown type byte 3', mutate(b => { b[TYPE] = 3; return b; })],
    ['unknown type byte 255', mutate(b => { b[TYPE] = 255; return b; })],
    ['truncated in the family id', mutate(b => b.slice(0, FAMILY + 5))],
    ['truncated before the chain digest', mutate(b => b.slice(0, b.length - 70))],
    ['truncated inside the last relay', mutate(b => b.slice(0, b.length - 3))],
    ['only the two header bytes', mutate(b => b.slice(0, 2))],
    ['one trailing byte', mutate(b => [...b, 0])],
    ['trailing bytes', mutate(b => [...b, 1, 2, 3, 4])],
    ['a non-minimal issuedAt varint', mutate(b => [...b.slice(0, ISSUED + 4), b[ISSUED + 4]! | 0x80, 0, ...b.slice(ISSUED + 5)])],
    ['an over-long varint (9 bytes of continuation)', mutate(b => [...b.slice(0, ISSUED), ...Array(9).fill(0x80), 0, ...b.slice(ISSUED + 5)])],
    ['an issuedAt above the safe range', mutate(b => [...b.slice(0, ISSUED), 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f, ...b.slice(ISSUED + 5)])],
    ['expiresAt not issuedAt + 600', mutate(b => { b[ISSUED + 5] = (b[ISSUED + 5]! + 1) & 0x7f | (b[ISSUED + 5]! & 0x80); return b; })],
    ['too many relays', mutate(b => { b[b.length - 1 - (1 + 22) - (1 + 21) - (1 + 27) - 1 + 1] = 17; return b; })],
    ['non-UTF-8 relay bytes', mutate(b => { b[b.length - 5] = 0xff; return b; })],
    ['a relay that is not a wss URL', mutate(b => { const at = b.length - 72; b[at] = 'h'.charCodeAt(0); return b; })],
  ];
  it.each(table)('refuses %s', (_name, text) => { refused(() => expandDeviceSetupQr(text)); });
  it('refuses the edited forms for the stated reason, not by accident', () => {
    // The edits above are all well-formed Base45; each must reach the check that names it. A good code with one varint made non-minimal reads as one.
    const nonMinimal = b45([...bytes.slice(0, ISSUED + 4), bytes[ISSUED + 4]! | 0x80, 0, ...bytes.slice(ISSUED + 5)]);
    expect(nonMinimal.length % 3).not.toBe(1); refused(() => expandDeviceSetupQr(nonMinimal), 'invalid-qr');
    // The same bytes with the minimal varint expand, so the refusal above is the varint and nothing else.
    expect(expandDeviceSetupQr(b45(bytes))).toBe(realWire);
    // A relay that is not wss is refused by the gate's own relay check, after a clean decode.
    const notWss = [...bytes]; notWss[notWss.length - 72] = 'h'.charCodeAt(0); refused(() => expandDeviceSetupQr(b45(notWss)), 'invalid-qr');
  });
  it('refuses a group over 65535 and a final pair over 255 for that reason alone', () => {
    // Each of these text forms has the right length and alphabet; only the one group is out of range.
    expect(good.length % 3).toBe(0); expect(oddText.length % 3).toBe(2);
    refused(() => expandDeviceSetupQr(':::' + good.slice(3)), 'invalid-qr');
    refused(() => expandDeviceSetupQr(oddText.slice(0, oddText.length - 2) + '::'), 'invalid-qr');
    expect(() => expandDeviceSetupQr(oddText)).not.toThrow();
  });
  it('refuses relay bytes that are overlong, an encoded surrogate, or begin with a byte order mark', () => {
    const head = bytes.slice(0, bytes.length - 74), ascii = (text: string): number[] => [...text].map(c => c.charCodeAt(0));
    const withRelay = (relay: number[]): string => b45([...head, 1, relay.length, ...relay]);
    expect(expandDeviceSetupQr(withRelay(ascii('wss://a')))).toContain('"wss://a"');
    refused(() => expandDeviceSetupQr(withRelay([...ascii('wss://a'), 0xc0, 0xaf])), 'invalid-qr');
    refused(() => expandDeviceSetupQr(withRelay([...ascii('wss://a'), 0xed, 0xa0, 0x80])), 'invalid-qr');
    refused(() => expandDeviceSetupQr(withRelay([0xef, 0xbb, 0xbf, ...ascii('wss://a')])), 'invalid-qr');
  });
  it('refuses with the right reasons for the bounds', () => {
    refused(() => expandDeviceSetupQr('0'.repeat(DEVICE_SETUP_QR_MAX_BYTES + 1)), 'scope-too-large');
    refused(() => expandDeviceSetupQr(''), 'invalid-qr');
    refused(() => expandDeviceSetupQr(good + 'A'), 'invalid-qr');
  });
  it('refuses a relay length above 512 and more than sixteen relays before reading further', () => {
    const head = bytes.slice(0, bytes.length - 1 - 70 - 3);
    refused(() => expandDeviceSetupQr(b45([...head, 1, 0x80 | (513 & 0x7f), 513 >> 7])), 'scope-too-large');
    refused(() => expandDeviceSetupQr(b45([...head, 17])), 'scope-too-large');
  });
  it('refuses a non-canonical Base45 spelling and a non-string', () => {
    // Every character substituted at every position must either be refused or give a different code that itself re-compacts to the same text.
    for (let at = 0; at < good.length; at += 7) for (const c of A) {
      if (c === good[at]) continue;
      const changed = good.slice(0, at) + c + good.slice(at + 1);
      let wire: string | null = null; try { wire = expandDeviceSetupQr(changed); } catch { wire = null; }
      if (wire !== null) expect(compactDeviceSetupQr(wire)).toBe(changed);
    }
    refused(() => expandDeviceSetupQr(undefined as unknown as string), 'invalid-qr');
    refused(() => expandDeviceSetupQr(null as unknown as string), 'invalid-qr');
  });
  it('rejects a child code when the adult is asked for, and the reverse, at the gate that follows', () => {
    const child = expandDeviceSetupQr(compactDeviceSetupQr(wireOf({ ...real(), type: 'fathom-child-device-setup' })));
    refused(() => parseDeviceSetupQr(child), 'invalid-qr'); expect(parseDeviceSetupQr(child, 'fathom-child-device-setup').type).toBe('fathom-child-device-setup');
    refused(() => parseDeviceSetupQr(realWire, 'fathom-child-device-setup'), 'invalid-qr');
  });
});

describe('the drawn code', () => {
  const text = compactDeviceSetupQr(realWire);
  it('is drawn in alphanumeric mode, at level M, with at most 73 modules for realistic values with three relays', () => {
    const code = QRCode.create(text, { errorCorrectionLevel: 'M' });
    const modes = new Set((code.segments as Array<{ mode: { id: string } }>).map(segment => segment.mode.id));
    expect(modes.has('Byte')).toBe(false); expect(modes.has('Alphanumeric') || modes.has('Numeric')).toBe(true);
    expect(code.version).toBe(13); expect(code.modules.size).toBe(69);
    expect(qrPath(text).size).toBe(code.modules.size + 8);
    expect(text.length).toBeLessThan(realWire.length / 1.5);
    // The old form for comparison: the JSON wire at the same level.
    expect(QRCode.create(realWire, { errorCorrectionLevel: 'M' }).modules.size).toBeGreaterThanOrEqual(97);
    console.info('compact text', text.length, 'chars; modules', code.modules.size, 'version', code.version, 'JSON modules', QRCode.create(realWire, { errorCorrectionLevel: 'M' }).modules.size);
  });
  it('is read back by the real jsQR from a rendered picture, and expands to the same wire', () => {
    const matrix = QRCode.create(text, { errorCorrectionLevel: 'M' }).modules, scale = 4, edge = (matrix.size + 8) * scale;
    const pixels = new Uint8ClampedArray(edge * edge * 4).fill(255);
    for (let y = 0; y < edge; y++) for (let x = 0; x < edge; x++) {
      const row = Math.floor(y / scale) - 4, column = Math.floor(x / scale) - 4;
      if (row >= 0 && column >= 0 && row < matrix.size && column < matrix.size && matrix.get(row, column)) { const at = (y * edge + x) * 4; pixels[at] = pixels[at + 1] = pixels[at + 2] = 0; }
    }
    const decoded = jsQR(pixels, edge, edge);
    expect(decoded?.data).toBe(text);
    expect(expandDeviceSetupQr(decoded!.data)).toBe(realWire);
  });
  it('is read back by jsQR for many codes, including characters such as % and spaces', () => {
    let sawSpace = false, sawPercent = false;
    for (let seed = 300; seed < 340; seed++) {
      const wire = wireOf({ ...real(), familyId: hex(seed, 16), person: hex(seed + 1, 32), device: hex(seed + 2, 32), code: hex(seed + 3, 16), head: hex(seed + 4, 32), chainDigest: hex(seed + 5, 32) });
      const t = compactDeviceSetupQr(wire); sawSpace ||= t.includes(' '); sawPercent ||= t.includes('%');
      const matrix = QRCode.create(t, { errorCorrectionLevel: 'M' }).modules, scale = 3, edge = (matrix.size + 8) * scale;
      const pixels = new Uint8ClampedArray(edge * edge * 4).fill(255);
      for (let y = 0; y < edge; y++) for (let x = 0; x < edge; x++) {
        const row = Math.floor(y / scale) - 4, column = Math.floor(x / scale) - 4;
        if (row >= 0 && column >= 0 && row < matrix.size && column < matrix.size && matrix.get(row, column)) { const at = (y * edge + x) * 4; pixels[at] = pixels[at + 1] = pixels[at + 2] = 0; }
      }
      expect(expandDeviceSetupQr(jsQR(pixels, edge, edge)!.data)).toBe(wire);
    }
    expect(sawSpace && sawPercent).toBe(true);
  });
});
