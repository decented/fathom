// The pure half of the WAV recorder (spec 14 §3 Capture, desktop Linux): the 44-byte RIFF header, float to 16-bit PCM, and the downsampler.
// The recorder that drives these from Web Audio is wav-recorder.ts. Nothing here touches a browser global, so it runs in Node tests.
// A recording is mono, 16-bit, little-endian PCM at `WAV_RATE` (or the audio device's own rate if that is lower), the plainest container every webview plays.

/** The rate voice notes are stored at: 16 kHz holds speech well and costs 1.8 MB a minute (1,920,000 bytes; 1 MB is 1,048,576 bytes, as in 07 §5), so the 15-minute limit (27.5 MB) stays under the 50 MB size limit. */
export const WAV_RATE = 16_000;
export const WAV_HEADER_BYTES = 44;
export const WAV_MIME = 'audio/wav';
export const BYTES_PER_SAMPLE = 2;

/** The most PCM data a file may hold when the whole file may be at most `maxFileBytes`: whole samples only, never negative, never past what a 32-bit RIFF size can say. */
export function maxPcmBytes(maxFileBytes: number): number {
  const room = Math.min(maxFileBytes, 0xffff_ffff) - WAV_HEADER_BYTES;
  return room <= 0 ? 0 : room - (room % BYTES_PER_SAMPLE);
}

/** The header of a mono 16-bit PCM WAV file holding `dataBytes` of samples at `rate` Hz. */
export function wavHeader(dataBytes: number, rate: number): Uint8Array {
  if (!Number.isInteger(dataBytes) || dataBytes < 0 || dataBytes % BYTES_PER_SAMPLE !== 0 || dataBytes + 36 > 0xffff_ffff) throw new RangeError('wav: data size');
  if (!Number.isInteger(rate) || rate < 1 || rate * BYTES_PER_SAMPLE > 0xffff_ffff) throw new RangeError('wav: rate');
  const out = new Uint8Array(WAV_HEADER_BYTES);
  const view = new DataView(out.buffer);
  const tag = (at: number, text: string): void => {
    for (let i = 0; i < text.length; i++) out[at + i] = text.charCodeAt(i);
  };
  tag(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  view.setUint32(16, 16, true); // the fmt chunk is 16 bytes
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * BYTES_PER_SAMPLE, true); // bytes a second
  view.setUint16(32, BYTES_PER_SAMPLE, true); // block align
  view.setUint16(34, 16, true); // bits a sample
  tag(36, 'data');
  view.setUint32(40, dataBytes, true);
  return out;
}

/** The pieces of a finished file: the header, then each block of samples. Join them with `new Blob(parts)`. */
export function wavParts(blocks: readonly Int16Array[], rate: number): Array<Uint8Array | Int16Array> {
  const samples = blocks.reduce((n, b) => n + b.length, 0);
  return [wavHeader(samples * BYTES_PER_SAMPLE, rate), ...blocks];
}

/** One float sample (-1 to 1) as a signed 16-bit one; out of range is clipped, NaN is silence. */
export function toPcm16(sample: number): number {
  if (!(sample === sample)) return 0;
  const v = Math.round((sample < -1 ? -1 : sample > 1 ? 1 : sample) * 32767);
  return v;
}

/**
 * A streaming downsampler by area averaging: each output sample is the mean of the input that falls in its slice, which keeps the energy above the new rate from folding down as a hiss.
 * An input at or below the output rate passes through unchanged (`rateOut` is then the input rate). Blocks of any size may be pushed; the samples a slice is still waiting for are held for the next push.
 */
export class Downsampler {
  readonly rateOut: number;
  private readonly step: number;
  private acc = 0;
  private need: number;

  constructor(
    readonly rateIn: number,
    target: number,
  ) {
    if (!Number.isFinite(rateIn) || rateIn <= 0 || !Number.isFinite(target) || target <= 0) throw new RangeError('wav: rate');
    this.rateOut = Math.min(Math.round(rateIn), target);
    this.step = rateIn / this.rateOut;
    this.need = this.step;
  }

  /** Feeds float samples; returns the 16-bit samples that are now complete. */
  push(input: Float32Array): Int16Array {
    if (this.step === 1) {
      const same = new Int16Array(input.length);
      for (let i = 0; i < input.length; i++) same[i] = toPcm16(input[i]!);
      return same;
    }
    const out = new Int16Array(Math.ceil((input.length + 1) / this.step) + 1);
    let n = 0;
    for (let i = 0; i < input.length; i++) {
      const x = input[i]! === input[i]! ? input[i]! : 0;
      let left = 1;
      while (left > 1e-9) {
        const take = Math.min(left, this.need);
        this.acc += x * take;
        left -= take;
        this.need -= take;
        if (this.need <= 1e-9) {
          out[n++] = toPcm16(this.acc / this.step);
          this.acc = 0;
          this.need = this.step;
        }
      }
    }
    return out.subarray(0, n);
  }
}
