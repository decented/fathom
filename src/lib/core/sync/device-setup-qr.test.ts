import { describe, expect, it, vi } from 'vitest';
import { encodeDeviceSetupQr, parseDeviceSetupQr, type DeviceSetupQr } from './device-setup-qr';

const qr = (): DeviceSetupQr => ({ v: 1, type: 'fathom-adult-device-setup', familyId: '11'.repeat(16), person: '22'.repeat(32),
  manager: '33'.repeat(32), device: '44'.repeat(32), code: '55'.repeat(16), issuedAt: 1800000000, expiresAt: 1800000600,
  anchor: '66'.repeat(32), floorVersion: 4, head: '77'.repeat(32), headVersion: 9, chainDigest: '88'.repeat(32), relays: ['wss://relay.example'] });
const encode = (value: DeviceSetupQr) => encodeDeviceSetupQr(value, () => {});
const bad = (value: unknown) => encode(value as DeviceSetupQr);

describe('private same-person camera QR format', () => {
  it('roundtrips a full historical-chain pin and owns frozen hints without accepting them as authority', () => {
    const input = qr(), wire = encode(input), parsed = parseDeviceSetupQr(wire);
    expect(parsed).toEqual(input); expect(parsed).not.toBe(input); expect(parsed.relays).not.toBe(input.relays);
    expect(Object.isFrozen(parsed)).toBe(true); expect(Object.isFrozen(parsed.relays)).toBe(true);
    expect(encode(parsed)).toBe(wire); expect(wire.startsWith('{')).toBe(true);
    (input.relays as string[])[0] = 'wss://changed.example'; expect(parsed.relays).toEqual(['wss://relay.example']);
  });
  it('preserves relay occurrences and checks their bound before deduplication', () => {
    expect(parseDeviceSetupQr(encode({ ...qr(), relays: Array(16).fill('wss://relay.example') })).relays).toHaveLength(16);
    expect(() => encode({ ...qr(), relays: Array(17).fill('wss://relay.example') })).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
  });
  it.each(['familyId', 'person', 'manager', 'device', 'code', 'anchor', 'head', 'chainDigest'] as const)('rejects noncanonical %s', field => {
    expect(() => bad({ ...qr(), [field]: qr()[field] + '\n' })).toThrow(expect.objectContaining({ reason: 'invalid-qr' }));
    expect(() => bad({ ...qr(), [field]: '' })).toThrow();
  });
  it.each([
    { v: 2 }, { type: 'device-setup' }, { issuedAt: -1 }, { issuedAt: NaN }, { expiresAt: Infinity },
    { expiresAt: 1800000599 }, { expiresAt: 1800000601 }, { floorVersion: 0 }, { headVersion: 3 }, { headVersion: 9.5 },
    { device: '22'.repeat(32) }, { device: '33'.repeat(32) }, { relays: ['https://relay.example'] }, { relays: ['wss://user@relay.example'] },
    { relays: ['wss://relay.example#fragment'] }, { relays: ['wss://relay.example\n'] }, { relays: ['wss://'] },
    { root: '99'.repeat(32) }, { backend: 'https://example.com' }, { self: '99'.repeat(32) },
  ])('refuses changed protocol or unsupported authority-bearing shape %j', change => {
    expect(() => bad({ ...qr(), ...change })).toThrow(expect.objectContaining({ reason: 'invalid-qr' }));
  });
  it('bounds actual UTF8 hint bytes and the encoded whole QR independently', () => {
    const exact = 'wss://r.example/' + 'a'.repeat(512 - 'wss://r.example/'.length);
    expect(parseDeviceSetupQr(encode({ ...qr(), relays: [exact] })).relays).toEqual([exact]);
    expect(() => encode({ ...qr(), relays: [exact + 'a'] })).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    expect(() => encode({ ...qr(), relays: ['wss://r.example/' + '🦉'.repeat(128)] })).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    expect(() => encode({ ...qr(), relays: Array(16).fill(exact) })).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    expect(() => parseDeviceSetupQr('🦉'.repeat(2049))).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    expect(() => parseDeviceSetupQr(' '.repeat(8193))).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
  });
  it('admits exactly 8192 encoded bytes while retaining all sixteen bounded hints', () => {
    const relays = Array<string>(16).fill('wss://r'); let remaining = 8192 - JSON.stringify({ ...qr(), relays }).length;
    for (let index = 0; index < relays.length; index++) {
      const add = Math.min(remaining, 512 - relays[index]!.length); relays[index] += 'a'.repeat(add); remaining -= add;
    }
    expect(remaining).toBe(0); const wire = encode({ ...qr(), relays }); expect(wire).toHaveLength(8192);
    expect(parseDeviceSetupQr(wire).relays).toEqual(relays);
  });
  it.each(['null', '[]', '{}', 'not-json', 'nostrconnect://example', 'fathom-device-setup:example'])('refuses a non-QR form %j', wire => {
    expect(() => parseDeviceSetupQr(wire)).toThrow(expect.objectContaining({ reason: 'invalid-qr' }));
  });
  it('requires one canonical JSON interpretation, rejecting duplicate fields and alternate serialized forms', () => {
    const wire = encode(qr());
    for (const changed of [' ' + wire, wire + '\n', wire.replace('"v":1', '"v":1,"v":1'), wire.replace('1800000000', '18e8'), wire.replace('"v":1,"type"', '"type"')]) {
      expect(() => parseDeviceSetupQr(changed)).toThrow(expect.objectContaining({ reason: 'invalid-qr' }));
    }
  });
  it('does not execute accessors, toJSON or array iterators when capturing source data', () => {
    const getter = vi.fn(() => qr().code), input = { ...qr() };
    Object.defineProperty(input, 'code', { enumerable: true, get: getter }); expect(() => encode(input)).toThrow(); expect(getter).not.toHaveBeenCalled();
    const serialize = vi.fn(); expect(() => bad({ ...qr(), toJSON: serialize })).toThrow(); expect(serialize).not.toHaveBeenCalled();
    const relayGetter = vi.fn(() => 'wss://relay.example'), relays: string[] = [];
    Object.defineProperty(relays, '0', { enumerable: true, get: relayGetter }); expect(() => encode({ ...qr(), relays })).toThrow(); expect(relayGetter).not.toHaveBeenCalled();
    const iterate = vi.fn(() => { throw Error('untrusted iterator'); }), ordinary = ['wss://relay.example'];
    Object.defineProperty(ordinary, Symbol.iterator, { value: iterate });
    expect(encode({ ...qr(), relays: ordinary })).toBe(encode(qr())); expect(iterate).not.toHaveBeenCalled();
  });
  it('fences a source proxy trap before reading any captured field', () => {
    let retired = false; const descriptor = vi.fn(), input = new Proxy(qr(), {
      ownKeys(target) { retired = true; return Reflect.ownKeys(target); },
      getOwnPropertyDescriptor(target, name) { descriptor(); return Reflect.getOwnPropertyDescriptor(target, name); },
    });
    expect(() => encodeDeviceSetupQr(input, () => { if (retired) throw Error('retired'); })).toThrow('retired');
    // for-in may inspect enumerability itself, but no field value/getter or serialization is invoked.
  });
});
