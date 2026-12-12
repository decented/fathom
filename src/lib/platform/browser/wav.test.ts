import { describe, expect, it } from 'vitest';
import { Downsampler, maxPcmBytes, toPcm16, WAV_HEADER_BYTES, WAV_RATE, wavHeader, wavParts } from './wav';
import { MEDIA_LIMITS } from './media';

const ascii = (b: Uint8Array, at: number, n: number): string => String.fromCharCode(...b.slice(at, at + n));

describe('WAV header', () => {
  it('is the 44-byte RIFF header of a mono 16-bit PCM file', () => {
    const h = wavHeader(32_000, 16_000);
    const v = new DataView(h.buffer);
    expect(h.length).toBe(WAV_HEADER_BYTES);
    expect(ascii(h, 0, 4)).toBe('RIFF');
    expect(v.getUint32(4, true)).toBe(36 + 32_000);
    expect(ascii(h, 8, 8)).toBe('WAVEfmt ');
    expect(v.getUint32(16, true)).toBe(16);
    expect(v.getUint16(20, true)).toBe(1); // PCM
    expect(v.getUint16(22, true)).toBe(1); // mono
    expect(v.getUint32(24, true)).toBe(16_000);
    expect(v.getUint32(28, true)).toBe(32_000); // bytes a second
    expect(v.getUint16(32, true)).toBe(2); // block align
    expect(v.getUint16(34, true)).toBe(16); // bits
    expect(ascii(h, 36, 4)).toBe('data');
    expect(v.getUint32(40, true)).toBe(32_000);
  });
  it('can describe an empty file, and refuses sizes and rates that make no file', () => {
    expect(new DataView(wavHeader(0, 8000).buffer).getUint32(4, true)).toBe(36);
    for (const bad of [-2, 3, 1.5, 0xffff_ffff]) expect(() => wavHeader(bad, 16_000)).toThrow(RangeError);
    for (const bad of [0, -1, 1.5, NaN]) expect(() => wavHeader(2, bad)).toThrow(RangeError);
  });
  it('wavParts puts the header in front of the samples and counts them', () => {
    const parts = wavParts([Int16Array.of(1, -1), Int16Array.of(2)], 16_000);
    const bytes = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let at = 0;
    for (const p of parts) {
      bytes.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), at);
      at += p.byteLength;
    }
    expect(bytes.length).toBe(44 + 6);
    expect(new DataView(bytes.buffer).getUint32(40, true)).toBe(6);
    expect([...new Int16Array(bytes.buffer, 44)]).toEqual([1, -1, 2]);
  });
});

describe('size bounds', () => {
  it('the audio limit less the header, in whole samples', () => {
    expect(maxPcmBytes(MEDIA_LIMITS.audioBytes)).toBe(MEDIA_LIMITS.audioBytes - 44);
    expect(maxPcmBytes(1001)).toBe(956); // 957 left, one stray byte dropped
    expect(maxPcmBytes(44)).toBe(0);
    expect(maxPcmBytes(10)).toBe(0);
  });
  it('the 15-minute limit at the stored rate is well under the 50 MB limit, so the duration limit ends a note first', () => {
    expect(WAV_RATE * 2 * MEDIA_LIMITS.audioSeconds + 44).toBeLessThan(MEDIA_LIMITS.audioBytes);
  });
});

describe('float to 16-bit', () => {
  it('maps -1 to 1 onto the range, clips beyond it, and makes silence of NaN', () => {
    expect(toPcm16(0)).toBe(0);
    expect(toPcm16(1)).toBe(32767);
    expect(toPcm16(-1)).toBe(-32767);
    expect(toPcm16(5)).toBe(32767);
    expect(toPcm16(-5)).toBe(-32767);
    expect(toPcm16(0.5)).toBe(16384);
    expect(toPcm16(NaN)).toBe(0);
  });
});

describe('downsampler', () => {
  const ramp = (n: number, f: (i: number) => number): Float32Array => Float32Array.from({ length: n }, (_, i) => f(i));

  it('passes a rate at or under the target through unchanged, at its own rate', () => {
    const d = new Downsampler(8000, 16_000);
    expect(d.rateOut).toBe(8000);
    expect([...d.push(Float32Array.of(0, 0.5, -0.5))]).toEqual([0, 16384, -16383]);
    const same = new Downsampler(16_000, 16_000);
    expect(same.rateOut).toBe(16_000);
    expect(same.push(new Float32Array(100)).length).toBe(100);
  });
  it('averages 48 kHz down to 16 kHz in threes', () => {
    const d = new Downsampler(48_000, 16_000);
    expect(d.rateOut).toBe(16_000);
    const out = d.push(Float32Array.of(0.3, 0.6, 0.9, -0.3, -0.6, -0.9));
    expect([...out]).toEqual([toPcm16(0.6), toPcm16(-0.6)]);
  });
  it('gives the same samples however the input is cut into blocks', () => {
    const input = ramp(10_000, (i) => Math.sin(i / 17) * 0.8);
    for (const rate of [44_100, 48_000, 22_050, 32_000]) {
      const whole = new Downsampler(rate, WAV_RATE).push(input);
      const cut = new Downsampler(rate, WAV_RATE);
      const parts: number[] = [];
      for (let at = 0; at < input.length; ) {
        const n = 1 + ((at * 7) % 500);
        parts.push(...cut.push(input.subarray(at, at + n)));
        at += n;
      }
      expect(parts).toEqual([...whole]);
    }
  });
  it('writes the right number of samples for a fractional ratio (44.1 kHz to 16 kHz)', () => {
    const out = new Downsampler(44_100, WAV_RATE).push(new Float32Array(44_100));
    expect(Math.abs(out.length - 16_000)).toBeLessThanOrEqual(1);
  });
  it('keeps a steady level steady and a silence silent, and treats NaN as silence', () => {
    const level = new Downsampler(44_100, WAV_RATE).push(ramp(4410, () => 0.25));
    for (const v of level) expect(Math.abs(v - toPcm16(0.25))).toBeLessThanOrEqual(1);
    expect(new Downsampler(48_000, WAV_RATE).push(Float32Array.of(NaN, NaN, NaN)).every((v) => v === 0)).toBe(true);
  });
  it('refuses a rate that is not a positive number', () => {
    for (const bad of [0, -48_000, NaN, Infinity]) expect(() => new Downsampler(bad, WAV_RATE)).toThrow(RangeError);
    expect(() => new Downsampler(48_000, 0)).toThrow(RangeError);
  });
});
