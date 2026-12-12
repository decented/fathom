import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it } from 'vitest';
import { decryptMedia, type FactContent, validateFactFields } from '../../core';
import { toHex } from '../../core/bytes';
import { insecureSeededRng } from '../../core/ports';
import {
  assertRoomFor,
  bytesSource,
  fitWithin,
  type ImageCodec,
  jpegMarkers,
  mediaTypeOf,
  MEDIA_LIMITS,
  MediaError,
  type MediaDeps,
  type MediaInspector,
  type MediaReference,
  processAudio,
  processFile,
  processPhoto,
  posterPlan,
  processVideo,
  stripIsoBmffLocation,
  stripJpegMetadata,
} from './media';
import { wavHeader } from './wav';

const MIB = 1024 * 1024;
const OWNER = 'cc'.repeat(32);
const ITEM = 'bb'.repeat(16);

/** A tiny well-formed JPEG: SOI, optional extra segments, SOF-less but length-correct DQT, SOS with scan bytes, EOI. */
function jpeg(extra: Uint8Array[] = [], scan = 8): Uint8Array {
  const seg = (marker: number, payload: Uint8Array) => Uint8Array.of(0xff, marker, (payload.length + 2) >> 8, (payload.length + 2) & 0xff, ...payload);
  const jfif = seg(0xe0, Uint8Array.of(0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0));
  const dqt = seg(0xdb, new Uint8Array(65));
  const sos = seg(0xda, Uint8Array.of(1, 1, 0, 0, 63, 0));
  const parts = [Uint8Array.of(0xff, 0xd8), jfif, ...extra, dqt, sos, new Uint8Array(scan).fill(0x55), Uint8Array.of(0xff, 0xd9)];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const seg = (marker: number, payload: Uint8Array) => Uint8Array.of(0xff, marker, (payload.length + 2) >> 8, (payload.length + 2) & 0xff, ...payload);
const EXIF = seg(0xe1, ascii('Exif\0\0GPSLatitudeRef N 51.5 GPSLongitude 0.12'));
const XMP = seg(0xe1, ascii('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>'));
const text = (b: Uint8Array) => Array.from(b, (c) => String.fromCharCode(c)).join('');

interface Call {
  decoded: number;
  encoded: Array<{ w: number; h: number; q: number }>;
  closed: number;
}
function fakeImages(dims: { w: number; h: number } | 'reject', encoded: Uint8Array = jpeg([EXIF, XMP])): ImageCodec & { calls: Call } {
  const calls: Call = { decoded: 0, encoded: [], closed: 0 };
  return {
    calls,
    async decode() {
      calls.decoded++;
      if (dims === 'reject') throw new Error('cannot decode');
      return { width: dims.w, height: dims.h, close: () => void calls.closed++ };
    },
    async encodeJpeg(_i, w, h, q) {
      calls.encoded.push({ w, h, q });
      return encoded;
    },
  };
}
/** A browser-like inspector: it draws the poster the way `posterPlan` says unless a test overrides the poster's size. */
function fakeInspector(over: { durationS?: number; width?: number; height?: number; poster?: Uint8Array; posterSize?: { width: number; height: number } } = {}): MediaInspector {
  return {
    audio: async () => ({ durationS: over.durationS ?? 12.34 }),
    video: async () => {
      const width = over.width ?? 1280;
      const height = over.height ?? 720;
      const plan = posterPlan(width, height);
      return {
        durationS: over.durationS ?? 42,
        width,
        height,
        poster: { jpeg: over.poster ?? jpeg([EXIF]), width: over.posterSize?.width ?? plan.width, height: over.posterSize?.height ?? plan.height },
      };
    },
  };
}
const deps = (images: ImageCodec, inspector: MediaInspector = fakeInspector()): MediaDeps => ({ rng: insecureSeededRng('t15'), images, inspector });

/** The ref in a real entry `create` fact, run through core's own 06 §4 field validation. */
function validInEntry(refs: MediaReference[]): boolean {
  const c: FactContent = { v: 1, l: '1', type: 'entry', item: ITEM, op: 'create', set: { date: '2026-10-15', mode: 'write', media: refs } };
  return validateFactFields(c, { owner: OWNER, child: false }, 1_700_000_000);
}
const bad = async (p: Promise<unknown>): Promise<MediaError> => {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(MediaError);
  return e as MediaError;
};
const src = (bytes: Uint8Array, mime: string) => bytesSource('f', mime, bytes);

// ISO-BMFF fixtures built from boxes: `box(type, ...children)`, a full box, the QuickTime `mdta` keys/ilst, and a whole file.
const be32 = (n: number) => Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const cc4 = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const box = (type: string, ...body: Uint8Array[]) => {
  const payload = cat(...body);
  return cat(be32(8 + payload.length), cc4(type), payload);
};
const fullBox = (type: string, ...body: Uint8Array[]) => box(type, be32(0), ...body);
const LOC_KEY = 'com.apple.quicktime.location.ISO6709';
const MAKE_KEY = 'com.apple.quicktime.make';
const keysBox = (...names: string[]) => fullBox('keys', be32(names.length), ...names.map((n) => cat(be32(8 + n.length), cc4('mdta'), cc4(n))));
const item = (index: number, value: string) => box(String.fromCharCode(...be32(index)), box('data', be32(1), be32(0), cc4(value)));
const hdlr = (kind: string) => fullBox('hdlr', be32(0), cc4(kind), new Uint8Array(12));
const GPS = '+51.5007-000.1246/';
const XMP_UUID_BYTES = Uint8Array.of(0xbe, 0x7a, 0xcf, 0xcb, 0x97, 0xa9, 0x42, 0xe8, 0x9c, 0x71, 0x99, 0x94, 0x91, 0xe3, 0xaf, 0xac);
/** ftyp, moov(mvhd, trak(stbl/stco pointing into mdat), extra moov children), mdat. `stco` holds the real offset of the mdat payload. */
function mp4(moovExtra: Uint8Array[] = [], opts: { before?: Uint8Array[]; after?: Uint8Array[] } = {}): Uint8Array {
  const build = (offset: number) =>
    box('moov', fullBox('mvhd', new Uint8Array(96)), box('trak', box('mdia', box('minf', box('stbl', fullBox('stco', be32(1), be32(offset)))))), ...moovExtra);
  const pre = cat(box('ftyp', cc4('isom'), be32(512), cc4('isom')), ...(opts.before ?? []));
  const moov = build(pre.length + build(0).length + 8); // the mdat payload follows moov and its 8-byte header
  return cat(pre, moov, box('mdat', cc4(PAYLOAD)), ...(opts.after ?? []));
}
const PAYLOAD = 'MEDIA-PAYLOAD';
/** The offset in the file's `stco`, and whether the payload really is there. */
function stcoPointsAtPayload(b: Uint8Array): boolean {
  const at = text(b).indexOf('stco');
  const off = ((b[at + 12]! << 24) | (b[at + 13]! << 16) | (b[at + 14]! << 8) | b[at + 15]!) >>> 0;
  return text(b.subarray(off, off + PAYLOAD.length)) === PAYLOAD;
}
const has = (b: Uint8Array, s: string) => text(b).includes(s);

// GIF fixtures: header, logical screen (1x1, a 2-colour global table), then blocks built by the helpers below.
const gifHead = (version = '89a') => cat(ascii('GIF' + version), Uint8Array.of(1, 0, 1, 0, 0x80, 0, 0), Uint8Array.of(0, 0, 0, 255, 255, 255));
const subBlocks = (...chunks: Uint8Array[]) => cat(...chunks.map((c) => cat(Uint8Array.of(c.length), c)), Uint8Array.of(0));
const gifExt = (label: number, ...subs: Uint8Array[]) => cat(Uint8Array.of(0x21, label), subBlocks(...subs));
const gifApp = (id: string, ...data: Uint8Array[]) => gifExt(0xff, ascii(id), ...data);
const NETSCAPE = gifApp('NETSCAPE2.0', Uint8Array.of(1, 0, 0));
const gifGce = gifExt(0xf9, Uint8Array.of(0, 10, 0, 0));
const gifFrame = (...data: Uint8Array[]) => cat(Uint8Array.of(0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0), Uint8Array.of(2), subBlocks(...(data.length ? data : [Uint8Array.of(0x44, 0x01)])));
const GIF_END = Uint8Array.of(0x3b);
/** A well-formed GIF of exactly `n` bytes: its frame's image data is padded with sub-blocks of 0x44. */
function gifOfSize(n: number): Uint8Array {
  const prefix = cat(gifHead(), gifFrame()).subarray(0, 19 + 11); // header, screen, table, the image descriptor and the LZW minimum code size
  const out = new Uint8Array(n);
  out.set(prefix);
  let o = prefix.length;
  let rem = n - o - 2; // the data terminator and the trailer
  while (rem > 0) {
    let len = Math.min(255, rem - 1);
    if (rem - (len + 1) === 1) len -= 1; // a lone byte could not be a block
    out[o++] = len;
    out.fill(0x44, o, o + len);
    o += len;
    rem -= len + 1;
  }
  out[o++] = 0;
  out[o] = 0x3b;
  return out;
}

describe('fitWithin (07 §5: 2048 px on the long edge)', () => {
  it('scales the long edge down, keeps the ratio, never enlarges', () => {
    expect(fitWithin(4000, 3000, 2048)).toEqual({ width: 2048, height: 1536 });
    expect(fitWithin(3000, 4000, 2048)).toEqual({ width: 1536, height: 2048 });
    expect(fitWithin(2048, 100, 2048)).toEqual({ width: 2048, height: 100 });
    expect(fitWithin(800, 600, 2048)).toEqual({ width: 800, height: 600 });
    expect(fitWithin(10000, 1, 2048)).toEqual({ width: 2048, height: 1 });
  });
});

describe('stripJpegMetadata (07 §5: EXIF and location removed)', () => {
  it('drops APP1 (EXIF, XMP) and comments, keeps JFIF and the picture', () => {
    const com = seg(0xfe, ascii('shot at home'));
    const src_ = jpeg([EXIF, XMP, com, seg(0xed, ascii('Photoshop 3.0\0IPTC'))]);
    expect(jpegMarkers(src_)).toContain(0xe1);
    const out = stripJpegMetadata(src_);
    const m = jpegMarkers(out);
    expect(m).not.toContain(0xe1);
    expect(m).not.toContain(0xfe);
    expect(m).not.toContain(0xed);
    expect(m).toEqual([0xe0, 0xdb, 0xda]);
    expect(text(out)).not.toMatch(/Exif|GPS|xmpmeta|shot at home|IPTC/);
    expect(Array.from(out.slice(-10))).toEqual([...Array(8).fill(0x55), 0xff, 0xd9]); // scan data and EOI untouched
  });
  it('keeps the colour profile (APP2) and Adobe transform (APP14)', () => {
    const out = stripJpegMetadata(jpeg([seg(0xe2, ascii('ICC_PROFILE\0\x01\x01')), seg(0xee, ascii('Adobe\0'))]));
    expect(jpegMarkers(out)).toEqual([0xe0, 0xe2, 0xee, 0xdb, 0xda]);
  });
  it('drops FlashPix and MPF APP2 segments but keeps the ICC profile one', () => {
    const out = stripJpegMetadata(jpeg([seg(0xe2, ascii('FPXR\0\x01secret flashpix')), seg(0xe2, ascii('MPF\0multi picture offsets')), seg(0xe2, ascii('ICC_PROFILE\0\x01\x01profile'))]));
    expect(jpegMarkers(out)).toEqual([0xe0, 0xe2, 0xdb, 0xda]);
    expect(text(out)).toContain('ICC_PROFILE');
    expect(text(out)).not.toMatch(/FPXR|flashpix|MPF|multi picture/);
  });
  it('keeps only JFIF in APP0 and only Adobe in APP14', () => {
    const out = stripJpegMetadata(jpeg([seg(0xe0, ascii('JFXX\0\x10thumb')), seg(0xee, ascii('Other\0')), seg(0xee, ascii('Adobe\0\x64\0\0\0\0\x01'))]));
    expect(jpegMarkers(out)).toEqual([0xe0, 0xee, 0xdb, 0xda]);
    expect(text(out)).not.toMatch(/JFXX|Other/);
  });
  it('cuts everything after the EOI that ends the image', () => {
    const img = jpeg();
    const trailing = new Uint8Array(img.length + 60);
    trailing.set(img);
    trailing.set(ascii('\xff\xd8\xff\xe1Exif\0\0 GPS thumbnail after the image'), img.length);
    const out = stripJpegMetadata(trailing);
    expect(out).toEqual(img);
    expect(text(out)).not.toMatch(/Exif|GPS/);
  });
  it('keeps every scan of a progressive image, with stuffed bytes, restarts and tables between scans', () => {
    const scan1 = Uint8Array.of(0x11, 0xff, 0x00, 0x22, 0xff, 0xd0, 0x33);
    const scan2 = Uint8Array.of(0x44, 0xff, 0xff, 0xff, 0x00, 0x55);
    const sos = seg(0xda, Uint8Array.of(1, 1, 0, 0, 63, 0));
    const dht = seg(0xc4, new Uint8Array(20).fill(2));
    const parts = [Uint8Array.of(0xff, 0xd8), seg(0xdb, new Uint8Array(65)), sos, scan1, seg(0xe1, ascii('Exif\0\0between scans')), dht, sos, scan2, Uint8Array.of(0xff, 0xd9), ascii('junk')];
    const img = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) (img.set(p, o), (o += p.length));
    const out = stripJpegMetadata(img);
    expect(out.length).toBe(img.length - 4 - seg(0xe1, ascii('Exif\0\0between scans')).length);
    expect(text(out)).not.toMatch(/Exif|junk/);
    expect(jpegMarkers(out).slice(0, 2)).toEqual([0xdb, 0xda]);
    // both scans intact, including the stuffed 00 and the restart marker
    expect(text(out)).toContain(text(scan1));
    expect(text(out)).toContain(text(scan2));
  });
  it('refuses a JPEG that never reaches its EOI', () => {
    const img = jpeg();
    expect(() => stripJpegMetadata(img.subarray(0, img.length - 2))).toThrow(MediaError);
  });
  it('refuses what is not a well-formed JPEG', () => {
    for (const b of [new Uint8Array(0), Uint8Array.of(1, 2, 3, 4), Uint8Array.of(0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff), Uint8Array.of(0xff, 0xd8)]) {
      expect(() => stripJpegMetadata(b)).toThrow(MediaError);
    }
  });
});

describe('processPhoto (07 §5)', () => {
  it('scales to 2048, encodes JPEG q 0.85, leaves no EXIF, and gives a reference core accepts', async () => {
    const images = fakeImages({ w: 4032, h: 3024 });
    const r = await processPhoto(src(new Uint8Array(5 * MIB).fill(1), 'image/jpeg'), deps(images));
    expect(images.calls.encoded).toEqual([{ w: 2048, h: 1536, q: 0.85 }]);
    expect(images.calls.closed).toBe(1);
    expect(r.ref).toMatchObject({ type: 'photo', mime: 'image/jpeg', width: 2048, height: 1536 });
    expect(r.blobs).toHaveLength(1);
    expect(r.blobs[0]!.sha256).toBe(r.ref.sha256);
    // The stored file: decrypts under the reference's own key and hash, is the stripped JPEG.
    const plain = decryptMedia(r.blobs[0]!.bytes, r.ref.key, r.ref.sha256);
    expect(jpegMarkers(plain)).not.toContain(0xe1);
    expect(text(plain)).not.toMatch(/Exif|GPS|xmpmeta/);
    expect(validInEntry([r.ref])).toBe(true);
  });
  it('does not enlarge a small photo, and re-encodes it (so EXIF goes) all the same', async () => {
    const images = fakeImages({ w: 800, h: 600 });
    const r = await processPhoto(src(new Uint8Array(1000).fill(1), 'image/png'), deps(images));
    expect(images.calls.encoded).toEqual([{ w: 800, h: 600, q: 0.85 }]);
    expect(r.ref.mime).toBe('image/jpeg');
  });
  it('every file gets its own key and id', async () => {
    const d = deps(fakeImages({ w: 10, h: 10 }));
    const a = await processPhoto(src(new Uint8Array(10).fill(1), 'image/jpeg'), d);
    const b = await processPhoto(src(new Uint8Array(10).fill(1), 'image/jpeg'), d);
    expect(a.ref.key).not.toBe(b.ref.key);
    expect(a.ref.media_id).not.toBe(b.ref.media_id);
    expect(a.ref.sha256).not.toBe(b.ref.sha256);
  });
  it('removes metadata even if the encoder wrote some', async () => {
    const r = await processPhoto(src(new Uint8Array(10).fill(1), 'image/jpeg'), deps(fakeImages({ w: 10, h: 10 }, jpeg([EXIF]))));
    expect(text(decryptMedia(r.blobs[0]!.bytes, r.ref.key, r.ref.sha256))).not.toContain('GPS');
  });
  it('keeps a GIF up to 10 MB exactly as is', async () => {
    const gif = gifOfSize(MEDIA_LIMITS.gifBytes);
    const images = fakeImages({ w: 320, h: 200 });
    const r = await processPhoto(src(gif, 'image/gif'), deps(images));
    expect(images.calls.encoded).toEqual([]);
    expect(r.ref).toMatchObject({ mime: 'image/gif', width: 320, height: 200 });
    expect(Buffer.from(decryptMedia(r.blobs[0]!.bytes, r.ref.key, r.ref.sha256)).equals(gif)).toBe(true); // not toEqual: 10 MB deep-compare is minutes
    expect(validInEntry([r.ref])).toBe(true);
  });
  it('a GIF over 10 MB is no longer kept as is: it takes the JPEG path (spec reading: the exception ends at 10 MB)', async () => {
    const gif = new Uint8Array(MEDIA_LIMITS.gifBytes + 1);
    gif.set(ascii('GIF89a'));
    const images = fakeImages({ w: 320, h: 200 });
    const r = await processPhoto(src(gif, 'image/gif'), deps(images));
    expect(images.calls.encoded).toHaveLength(1);
    expect(r.ref.mime).toBe('image/jpeg');
  });
  it('refuses an original over 20 MB without reading it', async () => {
    let read = false;
    const big = { name: 'x', mime: 'image/jpeg', size: MEDIA_LIMITS.photoOriginalBytes + 1, read: async () => ((read = true), new Uint8Array(1)) };
    const e = await bad(processPhoto(big, deps(fakeImages({ w: 1, h: 1 }))));
    expect(e.code).toBe('TooLarge');
    expect(e.detail.limit).toBe(20 * MIB);
    expect(read).toBe(false);
    // exactly 20 MB is fine
    await processPhoto(bytesSource('x', 'image/jpeg', new Uint8Array(20 * MIB).fill(1)), deps(fakeImages({ w: 5, h: 5 })));
  });
  it('refuses a file the browser cannot decode, and says when it is HEIC', async () => {
    const heic = new Uint8Array(32);
    heic.set(ascii('ftypheic'), 4);
    const e = await bad(processPhoto(src(heic, 'image/heic'), deps(fakeImages('reject'))));
    expect(e.code).toBe('Undecodable');
    expect(e.detail).toEqual({ mime: 'image/heic', heic: true });
    const e2 = await bad(processPhoto(src(new Uint8Array(9).fill(7), 'image/jpeg'), deps(fakeImages('reject'))));
    expect(e2.detail.heic).toBe(false);
    // HEIC with no declared type (some desktops) is recognised by its brand
    const e3 = await bad(processPhoto(src(heic, ''), deps(fakeImages('reject'))));
    expect(e3.detail.heic).toBe(true);
  });
  it('refuses an empty file and a zero-size decode', async () => {
    expect((await bad(processPhoto(src(new Uint8Array(0), 'image/jpeg'), deps(fakeImages({ w: 1, h: 1 }))))).code).toBe('Empty');
    expect((await bad(processPhoto(src(new Uint8Array(3).fill(1), 'image/jpeg'), deps(fakeImages({ w: 0, h: 5 }))))).code).toBe('Undecodable');
  });
  it('an encoder that returns garbage is EncodeFailed and the image is still closed', async () => {
    const images = fakeImages({ w: 10, h: 10 }, Uint8Array.of(1, 2, 3, 4, 5));
    expect((await bad(processPhoto(src(new Uint8Array(3).fill(1), 'image/jpeg'), deps(images)))).code).toBe('EncodeFailed');
    expect(images.calls.closed).toBe(1);
  });
});

describe('processAudio (07 §5)', () => {
  const clip = (n = 1000) => new Uint8Array(n).fill(3);
  it('keeps the bytes as recorded and the mime as given, with the measured duration', async () => {
    const bytes = clip();
    const r = await processAudio(src(bytes, 'audio/webm;codecs=opus'), deps(fakeImages('reject')), 61.26);
    expect(r.ref).toMatchObject({ type: 'audio', mime: 'audio/webm;codecs=opus', duration_s: 61.3 });
    expect(decryptMedia(r.blobs[0]!.bytes, r.ref.key, r.ref.sha256)).toEqual(bytes);
    expect(validInEntry([r.ref])).toBe(true);
  });
  it('keeps a WAV recording as audio/wav: sealed like any other, decrypting to the same bytes, and valid in an entry', async () => {
    const pcm = Int16Array.from({ length: 1600 }, (_, i) => Math.round(Math.sin(i / 9) * 12_000));
    const wav = new Uint8Array(44 + pcm.byteLength);
    wav.set(wavHeader(pcm.byteLength, 16_000));
    wav.set(new Uint8Array(pcm.buffer), 44);
    for (const mime of ['audio/wav', 'audio/x-wav']) {
      const r = await processAudio(src(wav, mime), deps(fakeImages('reject')), 0.1);
      expect(r.ref).toMatchObject({ type: 'audio', mime, duration_s: 0.1 });
      expect(decryptMedia(r.blobs[0]!.bytes, r.ref.key, r.ref.sha256)).toEqual(wav);
      expect(validInEntry([r.ref])).toBe(true);
    }
    expect(mediaTypeOf('audio/wav')).toBe('audio');
  });
  it('reads the duration of a picked file from the file', async () => {
    const r = await processAudio(src(clip(), 'audio/mpeg'), deps(fakeImages('reject'), fakeInspector({ durationS: 7 })));
    expect(r.ref.duration_s).toBe(7);
  });
  it('15 minutes is the most; 50 MB is the most', async () => {
    const d = deps(fakeImages('reject'));
    await processAudio(src(clip(), 'audio/mp4'), d, 900);
    const e = await bad(processAudio(src(clip(), 'audio/mp4'), d, 900.1));
    expect(e.code).toBe('TooLong');
    expect(e.detail.limitSeconds).toBe(900);
    const big = { name: 'x', mime: 'audio/mp4', size: 50 * MIB + 1, read: async () => clip() };
    const e2 = await bad(processAudio(big, d, 5));
    expect(e2.code).toBe('TooLarge');
    expect(e2.detail.limit).toBe(50 * MIB);
  });
  it('refuses another type, and a clip the browser cannot play', async () => {
    expect((await bad(processAudio(src(clip(), 'video/mp4'), deps(fakeImages('reject')), 5))).code).toBe('WrongType');
    const broken: MediaInspector = { audio: async () => Promise.reject(new Error('x')), video: async () => Promise.reject(new Error('x')) };
    expect((await bad(processAudio(src(clip(), 'audio/x-weird'), deps(fakeImages('reject'), broken)))).code).toBe('Undecodable');
  });
  it('refuses an unusable duration', async () => {
    expect((await bad(processAudio(src(clip(), 'audio/webm'), deps(fakeImages('reject'), fakeInspector({ durationS: Infinity }))))).code).toBe('Undecodable');
  });
});

describe('processAudio: a picked M4A/MP4 has its location removed in place (07 §5)', () => {
  const m4a = () => mp4([box('udta', box('name', cc4('holiday')), box('©xyz', Uint8Array.of(0, 18, 0x15, 0xc7), cc4(GPS)))]);
  const d = () => deps(fakeImages('reject'), fakeInspector({ durationS: 7 }));
  it('comes out without the GPS bytes, with the same length, and still has its tracks and media', async () => {
    const f = m4a();
    expect(has(f, GPS)).toBe(true);
    const r = await processAudio(src(f, 'audio/mp4'), d());
    const out = decryptMedia(r.blobs[0]!.bytes, r.ref.key, r.ref.sha256);
    expect(has(out, GPS)).toBe(false);
    expect(out.length).toBe(f.length);
    expect(has(out, 'holiday')).toBe(true);
    expect(has(out, PAYLOAD)).toBe(true);
    expect(r.ref).toMatchObject({ type: 'audio', mime: 'audio/mp4', duration_s: 7 });
    expect(validInEntry([r.ref])).toBe(true);
  });
  it('strips by the ftyp box whatever mime the picker reported (audio/x-m4a, audio/aac)', async () => {
    for (const mime of ['audio/x-m4a', 'audio/aac', 'audio/mp4;codecs=mp4a.40.2']) {
      const r = await processAudio(src(m4a(), mime), d());
      expect(has(decryptMedia(r.blobs[0]!.bytes, r.ref.key, r.ref.sha256), GPS)).toBe(false);
    }
  });
  it('refuses a picked ISO-BMFF audio file it cannot read, rather than keeping its location', async () => {
    const f = m4a();
    expect((await bad(processAudio(src(f.subarray(0, f.length - 3), 'audio/mp4'), d()))).code).toBe('Unparseable');
  });
  it('keeps a recording (a measured duration is given) as recorded', async () => {
    const f = m4a();
    const r = await processAudio(src(f, 'audio/mp4'), d(), 5);
    expect(decryptMedia(r.blobs[0]!.bytes, r.ref.key, r.ref.sha256)).toEqual(f);
  });
});

describe('processPhoto: a GIF keeps only its looping extension (07 §5)', () => {
  const comment = gifExt(0xfe, ascii('taken at 51.5007,-0.1246'));
  const xmp = gifApp('XMP DataXMP', ascii('<x:xmpmeta>GPSLatitude 51.5</x:xmpmeta>'));
  const decode = (r: Awaited<ReturnType<typeof processPhoto>>) => decryptMedia(r.blobs[0]!.bytes, r.ref.key, r.ref.sha256);
  const run = (g: Uint8Array) => processPhoto(src(g, 'image/gif'), deps(fakeImages({ w: 1, h: 1 })));
  it('drops a comment and an XMP application extension, keeps NETSCAPE2.0, the frame and its timing, and still decodes', async () => {
    const g = cat(gifHead(), comment, xmp, NETSCAPE, gifGce, gifFrame(), gifGce, gifFrame(), GIF_END);
    const r = await run(g);
    const out = decode(r);
    expect(has(out, 'taken at')).toBe(false);
    expect(has(out, 'xmpmeta')).toBe(false);
    expect(has(out, 'GPSLatitude')).toBe(false);
    expect(Buffer.from(out).equals(Buffer.from(cat(gifHead(), NETSCAPE, gifGce, gifFrame(), gifGce, gifFrame(), GIF_END)))).toBe(true);
    expect(r.ref).toMatchObject({ mime: 'image/gif', width: 1, height: 1 });
    expect(validInEntry([r.ref])).toBe(true);
  });
  it('keeps a GIF with nothing to drop as is, and drops anything after the trailer', async () => {
    const g = cat(gifHead(), NETSCAPE, gifFrame(), GIF_END);
    expect(Buffer.from(decode(await run(g))).equals(Buffer.from(g))).toBe(true);
    expect(has(decode(await run(cat(g, ascii('GPS 51.5')))), 'GPS')).toBe(false);
  });
  it('handles a local colour table and an unknown extension (dropped), and GIF87a', async () => {
    const lct = cat(Uint8Array.of(0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x80), Uint8Array.of(9, 9, 9, 8, 8, 8), Uint8Array.of(2), subBlocks(Uint8Array.of(0x44, 0x01)));
    const odd = gifExt(0x77, ascii('secret'));
    const out = decode(await run(cat(gifHead(), odd, lct, GIF_END)));
    expect(has(out, 'secret')).toBe(false);
    expect(Buffer.from(out).equals(Buffer.from(cat(gifHead(), lct, GIF_END)))).toBe(true);
    const g87 = cat(gifHead('87a'), gifFrame(), GIF_END);
    expect(Buffer.from(decode(await run(g87))).equals(Buffer.from(g87))).toBe(true);
  });
  it('a NETSCAPE look-alike (wrong id or wrong length) is dropped', async () => {
    const out = decode(await run(cat(gifHead(), gifApp('NETSCAPE2.1', Uint8Array.of(1, 0, 0)), gifExt(0xff, ascii('NETSCAPE2.0X')), gifFrame(), GIF_END)));
    expect(has(out, 'NETSCAPE')).toBe(false);
  });
  it('accepts a GIF with no trailer when its blocks walk cleanly to the end of the file, and adds the trailer', async () => {
    const noTrailer = cat(gifHead(), comment, NETSCAPE, gifGce, gifFrame());
    const out = decode(await run(noTrailer));
    expect(has(out, 'taken at')).toBe(false);
    expect(Buffer.from(out).equals(Buffer.from(cat(gifHead(), NETSCAPE, gifGce, gifFrame(), GIF_END)))).toBe(true);
    const plain = cat(gifHead(), gifFrame());
    expect(Buffer.from(decode(await run(plain))).equals(Buffer.from(cat(plain, GIF_END)))).toBe(true);
  });
  it('refuses a malformed GIF (as the photo path refuses a file it cannot decode), never keeping it', async () => {
    const good = cat(gifHead(), comment, gifFrame(), GIF_END);
    const cases: Array<[string, Uint8Array]> = [
      ['cut inside a sub-block', cat(gifHead(), comment).subarray(0, 30)],
      ['header only', gifHead()],
      ['no trailer and no frame', cat(gifHead(), gifGce)],
      ['no trailer and the last block cut short', cat(gifHead(), gifFrame()).subarray(0, 19 + 14)],
      ['an unknown block introducer', cat(gifHead(), Uint8Array.of(0x99), GIF_END)],
      ['a sub-block running past the end', cat(gifHead(), Uint8Array.of(0x21, 0xfe, 200, 1, 2, 3))],
      ['a short screen descriptor', ascii('GIF89a\x01\x00')],
    ];
    for (const [name, g] of cases) {
      const e = await bad(run(g));
      expect(e.code, name).toBe('Undecodable');
    }
  });
});

describe('processVideo (07 §5)', () => {
  const clip = () => mp4();
  it('stores the clip as recorded and the poster as a nested, separately encrypted small photo', async () => {
    const bytes = new Uint8Array(5000).fill(9);
    const r = await processVideo(src(bytes, 'video/webm;codecs=vp9,opus'), deps(fakeImages('reject')), 33.3);
    expect(r.ref).toMatchObject({ type: 'video', mime: 'video/webm;codecs=vp9,opus', width: 1280, height: 720, duration_s: 33.3 });
    expect(r.ref.poster).toMatchObject({ type: 'photo', mime: 'image/jpeg', width: 480, height: 270 }); // 1280x720 video
    expect(r.ref.poster!.poster).toBeUndefined();
    expect(r.blobs.map((b) => b.sha256)).toEqual([r.ref.sha256, r.ref.poster!.sha256]);
    expect(r.ref.poster!.key).not.toBe(r.ref.key);
    expect(r.ref.poster!.media_id).not.toBe(r.ref.media_id);
    expect(decryptMedia(r.blobs[0]!.bytes, r.ref.key, r.ref.sha256)).toEqual(bytes);
    const poster = decryptMedia(r.blobs[1]!.bytes, r.ref.poster!.key, r.ref.poster!.sha256);
    expect(jpegMarkers(poster)).not.toContain(0xe1);
    expect(validInEntry([r.ref])).toBe(true);
  });
  it('stores the recorder\'s mime exactly as reported (07 §5), not case-folded', async () => {
    const m = 'video/mp4;codecs=avc1.42E01E,mp4a.40.2';
    expect((await processVideo(src(clip(), m), deps(fakeImages('reject')), 5)).ref.mime).toBe(m);
  });
  it('uses the measured duration when given, the file duration otherwise', async () => {
    const d = deps(fakeImages('reject'), fakeInspector({ durationS: 100 }));
    expect((await processVideo(src(clip(), 'video/mp4'), d, 12)).ref.duration_s).toBe(12);
    expect((await processVideo(src(clip(), 'video/mp4'), d)).ref.duration_s).toBe(100);
  });
  it('3 minutes is the most; 200 MB is the most', async () => {
    const d = deps(fakeImages('reject'));
    await processVideo(src(clip(), 'video/mp4'), d, 180);
    const e = await bad(processVideo(src(clip(), 'video/mp4'), d, 181));
    expect(e).toMatchObject({ code: 'TooLong', detail: { limitSeconds: 180 } });
    const big = { name: 'x', mime: 'video/mp4', size: 200 * MIB + 1, read: async () => clip() };
    expect(await bad(processVideo(big, d, 5))).toMatchObject({ code: 'TooLarge', detail: { limit: 200 * MIB } });
  });
  it('refuses a clip with no picture or no poster', async () => {
    const broken: MediaInspector = { audio: async () => ({ durationS: 1 }), video: async () => Promise.reject(new Error('x')) };
    expect((await bad(processVideo(src(clip(), 'video/mp4'), deps(fakeImages('reject'), broken), 5))).code).toBe('Undecodable');
    const noPoster = fakeInspector({ poster: Uint8Array.of(1, 2, 3, 4) });
    expect((await bad(processVideo(src(clip(), 'video/mp4'), deps(fakeImages('reject'), noPoster), 5))).code).toBe('Undecodable');
  });
});

describe('stripIsoBmffLocation (07 §5: a picked MP4/MOV has its location removed without re-encoding)', () => {
  const udta = (...c: Uint8Array[]) => box('udta', ...c);
  const xyz = box('©xyz', Uint8Array.of(0, 18, 0x15, 0xc7), cc4(GPS));
  const name = box('name', cc4('holiday'));

  it('removes udta/©xyz, keeps its siblings, and moves no byte', () => {
    const f = mp4([udta(name, xyz)]);
    expect(has(f, GPS)).toBe(true);
    const out = stripIsoBmffLocation(f);
    expect(has(out, GPS)).toBe(false);
    expect(has(out, '©xyz')).toBe(false);
    expect(has(out, 'holiday')).toBe(true);
    expect(out.length).toBe(f.length);
  });
  it('removes the location items and key names of a QuickTime keys/ilst, and keeps the others', () => {
    const meta = box('meta', hdlr('mdta'), keysBox(MAKE_KEY, LOC_KEY, 'com.apple.quicktime.location.accuracy.horizontal'), box('ilst', item(1, 'Apple'), item(2, GPS), item(3, '10.0')));
    const f = mp4([meta]);
    const out = stripIsoBmffLocation(f);
    expect(has(out, GPS)).toBe(false);
    expect(has(out, 'ISO6709')).toBe(false);
    expect(has(out, '.location.')).toBe(false);
    expect(has(out, '10.0')).toBe(false);
    expect(has(out, MAKE_KEY)).toBe(true);
    expect(has(out, 'Apple')).toBe(true);
    expect(out.length).toBe(f.length);
  });
  it('removes the location items and key names when the ilst comes before its keys (the order is not normative)', () => {
    const meta = box('meta', hdlr('mdta'), box('ilst', item(1, 'Apple'), item(2, GPS)), keysBox(MAKE_KEY, LOC_KEY));
    const f = mp4([meta]);
    const out = stripIsoBmffLocation(f);
    expect(has(out, GPS)).toBe(false);
    expect(has(out, 'ISO6709')).toBe(false);
    expect(has(out, MAKE_KEY)).toBe(true);
    expect(has(out, 'Apple')).toBe(true);
    expect(out.length).toBe(f.length);
  });
  it('refuses a meta with two keys boxes (which one an ilst means is ambiguous)', () => {
    const meta = box('meta', hdlr('mdta'), keysBox(MAKE_KEY), box('ilst', item(1, GPS)), keysBox(LOC_KEY));
    expect(() => stripIsoBmffLocation(mp4([meta]))).toThrow(expect.objectContaining({ code: 'Unparseable' }));
  });
  it('reads a QuickTime meta (no version/flags) and an ISO meta (full box) alike', () => {
    const body = [hdlr('mdta'), keysBox(LOC_KEY), box('ilst', item(1, GPS))];
    for (const meta of [box('meta', ...body), fullBox('meta', ...body)]) {
      expect(has(stripIsoBmffLocation(mp4([meta])), GPS)).toBe(false);
    }
  });
  it('removes the location in a track\'s udta and a top-level meta as well', () => {
    const f = mp4([], { before: [box('meta', hdlr('mdta'), keysBox(LOC_KEY), box('ilst', item(1, GPS)))] });
    expect(has(stripIsoBmffLocation(f), GPS)).toBe(false);
    const g = mp4([box('trak', udta(xyz))]);
    expect(has(stripIsoBmffLocation(g), GPS)).toBe(false);
  });
  it('removes a 3GPP loci box', () => {
    const loci = fullBox('loci', new Uint8Array(2), cc4('Home\0'), cc4('LOCI-LAT-LON'));
    const out = stripIsoBmffLocation(mp4([udta(name, loci)]));
    expect(has(out, 'loci')).toBe(false);
    expect(has(out, 'LOCI-LAT-LON')).toBe(false);
    expect(has(out, 'holiday')).toBe(true);
  });
  it('removes XMP, as an XMP_ box in udta and as a top-level uuid box', () => {
    const packet = cc4('<x:xmpmeta><exif:GPSLatitude>51.5</exif:GPSLatitude></x:xmpmeta>');
    const f = mp4([udta(name, box('XMP_', packet))], { after: [box('uuid', XMP_UUID_BYTES, packet)] });
    expect(has(f, 'GPSLatitude')).toBe(true);
    const out = stripIsoBmffLocation(f);
    expect(has(out, 'GPSLatitude')).toBe(false);
    expect(has(out, 'XMP_')).toBe(false);
    expect(has(out, 'holiday')).toBe(true);
    expect(out.length).toBe(f.length);
  });
  it('leaves a uuid box that is not XMP', () => {
    const other = box('uuid', new Uint8Array(16).fill(7), cc4('KEEP-ME'));
    expect(has(stripIsoBmffLocation(mp4([], { after: [other] })), 'KEEP-ME')).toBe(true);
  });
  it('replaces removed bytes with a same-size free box, so every box size and the stco offset stay valid', () => {
    const meta = box('meta', hdlr('mdta'), keysBox(LOC_KEY), box('ilst', item(1, GPS)));
    const f = mp4([udta(xyz, box('XMP_', cc4('<x:xmpmeta/>'))), meta], { after: [box('uuid', XMP_UUID_BYTES, cc4('<x:xmpmeta/>'))] });
    expect(stcoPointsAtPayload(f)).toBe(true);
    const out = stripIsoBmffLocation(f);
    expect(out.length).toBe(f.length);
    expect(stcoPointsAtPayload(out)).toBe(true);
    expect(has(out, 'free')).toBe(true);
    const top = (b: Uint8Array) => {
      const r: Array<[string, number]> = [];
      for (let at = 0; at < b.length; ) {
        const n = ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
        r.push([text(b.subarray(at + 4, at + 8)), n]);
        at += n;
      }
      return r;
    };
    expect(top(out)).toEqual(top(f).map(([t, n]) => [t === 'uuid' ? 'free' : t, n]));
  });
  it('returns a file with no location unchanged (the same bytes)', () => {
    const f = mp4([udta(name), box('meta', hdlr('mdta'), keysBox(MAKE_KEY), box('ilst', item(1, 'Apple')))]);
    expect(stripIsoBmffLocation(f)).toBe(f);
  });
  it('does not change its input', () => {
    const f = mp4([udta(xyz)]);
    const copy = f.slice();
    stripIsoBmffLocation(f);
    expect(f).toEqual(copy);
  });
  it('keeps a 64-bit-size box\'s header when it removes one', () => {
    const big = cat(be32(1), cc4('©xyz'), be32(0), be32(16 + GPS.length), cc4(GPS));
    const out = stripIsoBmffLocation(mp4([udta(name, big)]));
    expect(has(out, GPS)).toBe(false);
    expect(out.length).toBe(mp4([udta(name, big)]).length);
  });

  it('refuses what it cannot parse with a typed error', () => {
    const f = mp4([udta(xyz)]);
    const refuses = (b: Uint8Array) => expect(() => stripIsoBmffLocation(b)).toThrow(expect.objectContaining({ code: 'Unparseable' }));
    refuses(f.subarray(0, f.length - 5)); // truncated: mdat runs past the end
    refuses(f.subarray(0, 40)); // truncated inside moov
    refuses(cat(f, Uint8Array.of(0, 0, 0))); // trailing bytes that are not a box
    refuses(new Uint8Array(100).fill(1)); // not a box tree
    refuses(cat(Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3), new Uint8Array(100))); // WebM, not ISO-BMFF
    refuses(box('ftyp', cc4('isom'), be32(0))); // no moov
    const small = f.slice();
    small.set(be32(4), 0); // a box smaller than its own header
    refuses(small);
    // a container whose child claims more than the container holds
    const lying = mp4([udta(cat(be32(500), cc4('name')))]);
    refuses(lying);
  });
  it('refuses a nest too deep to trust', () => {
    let nested: Uint8Array = box('udta');
    for (let i = 0; i < 30; i++) nested = box('udta', nested);
    expect(() => stripIsoBmffLocation(mp4([nested]))).toThrow(expect.objectContaining({ code: 'Unparseable' }));
  });
});

describe('processVideo strips the location of a picked MP4/MOV (07 §5)', () => {
  const located = () => mp4([box('udta', box('©xyz', cc4(GPS)))]);
  const plain = (r: Awaited<ReturnType<typeof processVideo>>) => decryptMedia(r.blobs[0]!.bytes, r.ref.key, r.ref.sha256);
  it('seals the stripped bytes of a pick; size is the ciphertext length of those bytes', async () => {
    for (const mime of ['video/mp4', 'video/quicktime']) {
      const f = located();
      const r = await processVideo(src(f, mime), deps(fakeImages('reject')));
      const stored = plain(r);
      expect(has(stored, GPS)).toBe(false);
      expect(stored.length).toBe(f.length);
      expect(r.ref.size).toBe(r.blobs[0]!.bytes.length);
      expect(r.ref.size).toBe(f.length + 28);
      expect(r.ref.mime).toBe(mime);
    }
  });
  it('goes through processFile too', async () => {
    const r = await processFile(src(located(), 'video/quicktime'), deps(fakeImages('reject')));
    expect(has(plain(r), GPS)).toBe(false);
  });
  it('refuses a picked MP4/MOV it cannot parse, rather than keeping its location', async () => {
    const f = located();
    expect(await bad(processVideo(src(f.subarray(0, f.length - 3), 'video/mp4'), deps(fakeImages('reject'))))).toMatchObject({ code: 'Unparseable' });
    expect((await bad(processVideo(src(new Uint8Array(500).fill(9), 'video/quicktime'), deps(fakeImages('reject'))))).code).toBe('Unparseable');
  });
  it('keeps a WebM (a recording has no location, and a picked WebM is not ISO-BMFF) exactly as it is', async () => {
    const webm = cat(Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3), new Uint8Array(300).fill(5));
    for (const d of [undefined, 20]) {
      const r = await processVideo(src(webm, 'video/webm;codecs=vp9'), deps(fakeImages('reject')), d);
      expect(plain(r)).toEqual(webm);
    }
  });
  it('keeps a recording as recorded (it passes its measured duration)', async () => {
    const f = located();
    expect(plain(await processVideo(src(f, 'video/mp4'), deps(fakeImages('reject')), 8))).toEqual(f);
  });
});

describe('the video poster is small (07 §5)', () => {
  it('posterPlan fits 480 px on the long edge, never enlarges, and encodes at q 0.7', () => {
    expect(posterPlan(1920, 1080)).toEqual({ width: 480, height: 270, quality: 0.7 });
    expect(posterPlan(1080, 1920)).toEqual({ width: 270, height: 480, quality: 0.7 });
    expect(posterPlan(3840, 2160)).toEqual({ width: 480, height: 270, quality: 0.7 });
    expect(posterPlan(320, 240)).toEqual({ width: 320, height: 240, quality: 0.7 });
    expect(posterPlan(480, 480)).toEqual({ width: 480, height: 480, quality: 0.7 });
  });
  it('a reference carries the poster size the inspector drew', async () => {
    const d = deps(fakeImages('reject'), fakeInspector({ width: 1920, height: 1080 }));
    const r = await processVideo(src(new Uint8Array(50).fill(1), 'video/mp4'), d, 5);
    expect(r.ref.width).toBe(1920);
    expect(r.ref.poster).toMatchObject({ width: 480, height: 270 });
  });
  it('refuses a poster over 480 px on the long edge, or with no size', async () => {
    for (const posterSize of [{ width: 481, height: 100 }, { width: 100, height: 481 }, { width: 1280, height: 720 }, { width: 0, height: 10 }, { width: 10.5, height: 10 }]) {
      const d = deps(fakeImages('reject'), fakeInspector({ posterSize }));
      expect((await bad(processVideo(src(new Uint8Array(50).fill(1), 'video/mp4'), d, 5))).code).toBe('Undecodable');
    }
    const ok = deps(fakeImages('reject'), fakeInspector({ posterSize: { width: 480, height: 1 } }));
    await processVideo(src(new Uint8Array(50).fill(1), 'video/mp4'), ok, 5);
  });
});

describe('size is the ciphertext length (06 §4)', () => {
  it('for every produced reference and nested poster, size is the blob length and sha256 its hash', async () => {
    const d = deps(fakeImages({ w: 4000, h: 3000 }));
    const gif = gifOfSize(500);
    const made = [
      await processPhoto(src(new Uint8Array(900).fill(1), 'image/jpeg'), d),
      await processPhoto(src(gif, 'image/gif'), d),
      await processAudio(src(new Uint8Array(700).fill(2), 'audio/mp4'), d, 3),
      await processVideo(src(new Uint8Array(1500).fill(3), 'video/mp4'), d, 3),
    ];
    let checked = 0;
    for (const m of made) {
      const refs = [m.ref, ...(m.ref.poster ? [m.ref.poster] : [])];
      expect(m.blobs).toHaveLength(refs.length);
      refs.forEach((ref, i) => {
        const blob = m.blobs[i]!.bytes;
        expect(ref.size).toBe(blob.length);
        expect(toHex(sha256(blob))).toBe(ref.sha256);
        expect(m.blobs[i]!.sha256).toBe(ref.sha256);
        // the plaintext is smaller than the blob by the AES-GCM frame (iv + tag = 28 bytes)
        expect(decryptMedia(blob, ref.key, ref.sha256).length).toBe(blob.length - 28);
        checked++;
      });
    }
    expect(checked).toBe(5);
    expect(validInEntry(made.map((m) => m.ref))).toBe(true);
  });
  it('the 07 §5 limits stay on the original: a file just under 50 MiB is accepted though its blob is larger', async () => {
    const r = await processAudio(src(new Uint8Array(MEDIA_LIMITS.audioBytes).fill(4), 'audio/mp4'), deps(fakeImages('reject')), 3);
    expect(r.ref.size).toBe(MEDIA_LIMITS.audioBytes + 28);
  });
});

describe('processFile and entry limits (06 §4)', () => {
  it('sends a file by its declared type', async () => {
    const d = deps(fakeImages({ w: 10, h: 10 }));
    expect((await processFile(src(new Uint8Array(3).fill(1), 'image/webp'), d)).ref.type).toBe('photo');
    expect((await processFile(src(new Uint8Array(3).fill(1), 'audio/mp4'), d)).ref.type).toBe('audio');
    expect((await processFile(src(mp4(), 'video/mp4'), d)).ref.type).toBe('video');
    expect((await bad(processFile(src(new Uint8Array(3).fill(1), 'application/pdf'), d))).code).toBe('WrongType');
  });
  it('an entry holds 20 media, 10 of them photos, and the validator agrees at the limit', async () => {
    const d = deps(fakeImages({ w: 10, h: 10 }));
    const refs: MediaReference[] = [];
    for (let i = 0; i < 10; i++) refs.push((await processPhoto(src(new Uint8Array(3).fill(i + 1), 'image/jpeg'), d)).ref);
    for (let i = 0; i < 10; i++) refs.push((await processAudio(src(new Uint8Array(3).fill(i + 1), 'audio/mp4'), d, 1)).ref);
    expect(validInEntry(refs)).toBe(true);
    expect(() => assertRoomFor(refs, 'audio')).toThrow(expect.objectContaining({ code: 'TooManyMedia' }));
    const some = refs.slice(0, 15);
    expect(() => assertRoomFor(some, 'photo')).toThrow(expect.objectContaining({ code: 'TooManyPhotos' }));
    expect(() => assertRoomFor(some, 'video')).not.toThrow();
    expect(validInEntry([...refs, refs[0]!])).toBe(false);
  });
});
