import { encryptMedia, newId, type Rng } from '../../core';

// Media processing before encryption (spec 07 §5, 04 §7, 06 §4). Everything the browser does (decoding, canvas, <video>) sits
// behind the two small seams below, `ImageCodec` and `MediaInspector`, so this logic runs in Node. The browser implementations
// live in capture.ts. No user-facing strings: every refusal is a `MediaError` with a code the UI maps to a message (Task 12).

const MIB = 1024 * 1024;

/** The limits and processing constants of spec 07 §5 / 06 §4. "MB" is read as MiB (decided here). */
export const MEDIA_LIMITS = {
  /** 07 §5 photo: resized to 2048 px on the long edge (never enlarged). */
  photoLongEdge: 2048,
  /** 07 §5 photo: JPEG quality 85. */
  photoQuality: 0.85,
  /** 07 §5 photo: 20 MB per original. */
  photoOriginalBytes: 20 * MIB,
  /** 07 §5 photo: GIF kept as is up to 10 MB. */
  gifBytes: 10 * MIB,
  /** 07 §5 audio: 15 minutes per clip, 50 MB. */
  audioSeconds: 15 * 60,
  audioBytes: 50 * MIB,
  /** 07 §5 video: 3 minutes per clip, 200 MB. */
  videoSeconds: 3 * 60,
  videoBytes: 200 * MIB,
  /** 06 §4 entry row: at most 20 media references, at most 10 of them photos. */
  perEntry: 20,
  photosPerEntry: 10,
  /** 07 §5 video poster: "a second, small image blob" (size decided here: 480 px long edge, JPEG quality 70). */
  posterLongEdge: 480,
  posterQuality: 0.7,
} as const;

export type MediaType = 'photo' | 'audio' | 'video';

/** A media reference as it sits in an entry's `media` array (spec 06 §4, 07 §5). */
export interface MediaReference {
  media_id: string;
  type: MediaType;
  mime: string;
  /** Length of the ciphertext blob, the same bytes `sha256` covers (spec 06 §4). The 07 §5 limits are checked against the plaintext, before encryption. */
  size: number;
  /** SHA-256 of the ciphertext, lowercase hex: the blob's address (04 §7). */
  sha256: string;
  /** The per-file key, 64 hex (04 §7). */
  key: string;
  width?: number;
  height?: number;
  duration_s?: number;
  /** Video only; a `photo` reference with no poster of its own (06 §4). */
  poster?: MediaReference;
  transcript?: string;
}

/** One ciphertext blob to store and, in modes 2 and 3, upload (05 §1), addressed by its SHA-256. */
export interface MediaBlob {
  sha256: string;
  bytes: Uint8Array;
}

/** A processed file: the reference for the entry, and the ciphertext blobs it names (the file, then a video's poster). */
export interface ProcessedMedia {
  ref: MediaReference;
  blobs: MediaBlob[];
}

export type MediaErrorCode =
  /** The file is over the size limit for its type (`detail.limit` bytes). */
  | 'TooLarge'
  /** The clip is longer than the limit for its type (`detail.limitSeconds`). */
  | 'TooLong'
  /** The browser can't decode the file, e.g. HEIC outside Safari (`detail.mime`, `detail.heic`). */
  | 'Undecodable'
  /** The chosen file could not be read from its provider. */
  | 'ReadFailed'
  /** Not a photo, audio or video file (`detail.mime`). */
  | 'WrongType'
  /** Zero bytes, or a recording that captured nothing. */
  | 'Empty'
  /** The browser failed to produce the processed file. */
  | 'EncodeFailed'
  /** A picked MP4/MOV whose boxes can't be read with confidence, so its location metadata can't be shown removed (07 §5). */
  | 'Unparseable'
  /** The entry already holds 20 media references (06 §4). */
  | 'TooManyMedia'
  /** The entry already holds 10 photos (06 §4). */
  | 'TooManyPhotos'
  /** Capture: the person (or the browser's policy) refused the camera or microphone. */
  | 'PermissionDenied'
  /** Capture: no camera or microphone on this device. */
  | 'NoDevice'
  /** Capture: no recorder works here (none exists, or it was seen to record nothing). Said before anything is recorded. */
  | 'RecorderUnavailable'
  /** Capture: a recording ended with no sound in it (a muted or silent microphone). Not `Empty`, which is for a picked file. */
  | 'NothingRecorded'
  /** Capture: the recorder failed to start or failed mid-recording. */
  | 'CaptureFailed'
  /** Capture: the recording was cancelled by the caller. */
  | 'Cancelled';

export interface MediaErrorDetail {
  limit?: number;
  limitSeconds?: number;
  mime?: string;
  heic?: boolean;
}

/** The typed error of this module; `code` is what the UI maps to a message. */
export class MediaError extends Error {
  readonly code: MediaErrorCode;
  readonly detail: MediaErrorDetail;
  constructor(code: MediaErrorCode, detail: MediaErrorDetail = {}) {
    super(`media: ${code}`);
    this.name = 'MediaError';
    this.code = code;
    this.detail = detail;
  }
}

/** A file to process: a picked `File`, or a finished recording. `read` is lazy so the size is checked before any bytes are read. */
export interface FileSource {
  name: string;
  mime: string;
  size: number;
  read(): Promise<Uint8Array>;
}

/** A decoded image the codec can scale; `close` frees it. */
export interface DecodedImage {
  width: number;
  height: number;
  close(): void;
}

/** Seam for the browser's image pipeline (`createImageBitmap` + canvas in capture.ts). */
export interface ImageCodec {
  /** Rejects when the browser can't decode the bytes. EXIF orientation is applied on decode (spec 07 §5: the pixels are re-encoded). */
  decode(bytes: Uint8Array, mime: string): Promise<DecodedImage>;
  /** Draw the image at `width`×`height` on white and encode as JPEG. */
  encodeJpeg(image: DecodedImage, width: number, height: number, quality: number): Promise<Uint8Array>;
}

export interface InspectedPoster {
  jpeg: Uint8Array;
  width: number;
  height: number;
}

/** Seam for reading a picked or recorded clip through `<audio>` / `<video>` (capture.ts). Rejects when the browser can't play it. */
export interface MediaInspector {
  audio(bytes: Uint8Array, mime: string): Promise<{ durationS: number }>;
  /** Duration, picture size, and a poster frame as a small JPEG (07 §5: `<video>` + canvas, at most `posterLongEdge` on the long edge). */
  video(bytes: Uint8Array, mime: string): Promise<{ durationS: number; width: number; height: number; poster: InspectedPoster }>;
}

export interface MediaDeps {
  rng: Rng;
  images: ImageCodec;
  inspector: MediaInspector;
}

/**
 * How to draw the video's poster frame (spec 07 §5: "a second, small image blob"; 480 px on the long edge, never enlarged,
 * JPEG quality 0.7, decided here). The browser inspector draws exactly this; `processVideo` checks what came back.
 */
export function posterPlan(videoWidth: number, videoHeight: number): { width: number; height: number; quality: number } {
  return { ...fitWithin(videoWidth, videoHeight, MEDIA_LIMITS.posterLongEdge), quality: MEDIA_LIMITS.posterQuality };
}

/** Size to draw `w`×`h` at so the long edge is at most `maxEdge`; never enlarges; sides stay at least 1. */
export function fitWithin(w: number, h: number, maxEdge: number): { width: number; height: number } {
  const long = Math.max(w, h);
  if (long <= maxEdge) return { width: w, height: h };
  const k = maxEdge / long;
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}

// What a JPEG may keep of its application segments (spec 07 §5: EXIF, including location, is removed). Only three kinds change how
// the pixels render, so only they stay: the JFIF header (APP0), an ICC colour profile (APP2 that starts `ICC_PROFILE\0`), and
// Adobe's colour-transform marker (APP14 that starts `Adobe`). Everything else goes: APP1 (EXIF, XMP), other APP2 (FlashPix,
// MPF), APP3-APP13 (IPTC), APP15, any other APP0/APP14, and COM.
function startsWith(bytes: Uint8Array, at: number, text: string): boolean {
  for (let k = 0; k < text.length; k++) if (bytes[at + k] !== text.charCodeAt(k)) return false;
  return true;
}
function keepsSegment(marker: number, bytes: Uint8Array, at: number, len: number): boolean {
  const body = at + 4; // after marker and length
  const fits = (text: string) => len - 2 >= text.length && startsWith(bytes, body, text);
  if (marker === 0xe0) return fits('JFIF\0');
  if (marker === 0xe2) return fits('ICC_PROFILE\0');
  if (marker === 0xee) return fits('Adobe');
  if ((marker >= 0xe1 && marker <= 0xef) || marker === 0xfe) return false;
  return true;
}

/**
 * Remove every metadata segment from a JPEG (spec 07 §5: EXIF, including location, is removed) and everything after the
 * EOI that ends the image (an appended thumbnail or trailer). Canvas encoders write neither, so this is a belt-and-braces
 * guarantee that holds whatever the browser does. Throws `EncodeFailed` on anything that isn't a well-formed JPEG that ends in EOI.
 */
export function stripJpegMetadata(bytes: Uint8Array): Uint8Array {
  const bad = () => new MediaError('EncodeFailed');
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw bad();
  const out: Uint8Array[] = [bytes.subarray(0, 2)];
  let i = 2;
  for (;;) {
    if (i + 1 >= bytes.length) throw bad();
    if (bytes[i] !== 0xff) throw bad();
    const marker = bytes[i + 1]!;
    if (marker === 0xff) {
      i += 1; // fill byte
      continue;
    }
    if (marker === 0xd9) {
      // EOI: the image ends here; whatever follows is not part of it.
      out.push(bytes.subarray(i, i + 2));
      break;
    }
    // Standalone markers (no length): TEM, RSTn, SOI.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      out.push(bytes.subarray(i, i + 2));
      i += 2;
      continue;
    }
    if (i + 3 >= bytes.length) throw bad();
    const len = (bytes[i + 2]! << 8) | bytes[i + 3]!;
    if (len < 2 || i + 2 + len > bytes.length) throw bad();
    const start = i;
    i += 2 + len;
    if (marker === 0xda) {
      // Start of scan: the entropy-coded data runs to the next real marker (FF00 is a stuffed byte, RSTn belong to the scan;
      // a progressive image has more scans, and tables between them, after it).
      while (i + 1 < bytes.length && !(bytes[i] === 0xff && bytes[i + 1] !== 0 && bytes[i + 1] !== 0xff && !(bytes[i + 1]! >= 0xd0 && bytes[i + 1]! <= 0xd7))) i++;
      out.push(bytes.subarray(start, i));
    } else if (keepsSegment(marker, bytes, start, len)) {
      out.push(bytes.subarray(start, i));
    }
  }
  let total = 0;
  for (const p of out) total += p.length;
  const res = new Uint8Array(total);
  let o = 0;
  for (const p of out) {
    res.set(p, o);
    o += p.length;
  }
  return res;
}

// Location metadata in a picked MP4/MOV (spec 07 §5: removed without re-encoding). A pure ISO-BMFF box walker finds every place
// a location can sit in the boxes around the media and overwrites it IN PLACE with a same-size `free` box (payload zeroed), so
// no box size and no `stco`/`co64` chunk offset moves and `moov`/`mdat` stay as they were. Removed:
//  - `©xyz` (QuickTime/Android GPS string) and `loci` (3GPP location) anywhere in the walked containers;
//  - the `ilst` items of a `meta` whose `keys` name is a `*.location.*` key (e.g. `com.apple.quicktime.location.ISO6709`), and
//    that key's name is blanked, so no location key survives;
//  - every XMP packet (`XMP_` box, or a `uuid` box with the XMP uuid), whole: it may name a location and is not needed to play.
// A file the walker can't read with confidence (see `Unparseable`) is refused, never kept with its location.
const ISO_MIMES = new Set(['video/mp4', 'video/quicktime', 'video/x-m4v', 'video/3gpp', 'video/3gpp2']);
const XMP_UUID = [0xbe, 0x7a, 0xcf, 0xcb, 0x97, 0xa9, 0x42, 0xe8, 0x9c, 0x71, 0x99, 0x94, 0x91, 0xe3, 0xaf, 0xac];
const BMFF_CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'dinf', 'edts', 'udta', 'meta', 'ilst']);
const MAX_BOX_DEPTH = 12;

interface BmffBox {
  start: number;
  end: number;
  /** Header length: 8, or 16 with a 64-bit size. */
  hdr: number;
  type: string;
}

/** True when the bytes open with an `ftyp` box, the mark of an ISO-BMFF file (MP4, MOV, 3GP, HEIC). */
function hasFtyp(b: Uint8Array): boolean {
  return b.length >= 12 && startsWith(b, 4, 'ftyp');
}

function u32(b: Uint8Array, at: number): number {
  return ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
}

function fourcc(b: Uint8Array, at: number): string {
  return String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!);
}

/** The boxes in `[from, to)`, which must tile it exactly. Anything else (a short header, a size past the end) throws. */
function bmffBoxes(b: Uint8Array, from: number, to: number, top: boolean): BmffBox[] {
  const bad = () => new MediaError('Unparseable');
  const out: BmffBox[] = [];
  let at = from;
  while (at < to) {
    if (to - at < 8) throw bad();
    let size = u32(b, at);
    let hdr = 8;
    if (size === 1) {
      if (to - at < 16 || u32(b, at + 8) !== 0) throw bad(); // a 64-bit size over 4 GiB can't be inside a 200 MB file
      size = u32(b, at + 12);
      hdr = 16;
    } else if (size === 0) {
      if (!top) throw bad(); // "to the end of the file" is only allowed at the top level
      size = to - at;
    }
    if (size < hdr || size > to - at) throw bad();
    out.push({ start: at, end: at + size, hdr, type: fourcc(b, at + 4) });
    at += size;
  }
  return out;
}

/** The first child of a `meta` box: ISO's `meta` is a full box (4 bytes of version/flags), QuickTime's starts with its `hdlr` child. */
function metaBody(b: Uint8Array, m: BmffBox): number {
  const body = m.start + m.hdr;
  return m.end - body >= 8 && startsWith(b, body + 4, 'hdlr') ? body : body + 4;
}

/** Key names of a `keys` box (full box: version/flags, count, then size + namespace + name per key), with the name's byte range. */
function bmffKeys(b: Uint8Array, k: BmffBox): Array<{ name: string; from: number; to: number }> {
  const bad = () => new MediaError('Unparseable');
  const body = k.start + k.hdr;
  if (k.end - body < 8) throw bad();
  const count = u32(b, body + 4);
  const keys: Array<{ name: string; from: number; to: number }> = [];
  let at = body + 8;
  for (let i = 0; i < count; i++) {
    if (k.end - at < 8) throw bad();
    const size = u32(b, at);
    if (size < 8 || size > k.end - at) throw bad();
    keys.push({ name: String.fromCharCode(...b.subarray(at + 8, at + size)), from: at + 8, to: at + size });
    at += size;
  }
  return keys;
}

const isLocationKey = (name: string): boolean => /\.location\.|iso6709/i.test(name);

function walkBmff(b: Uint8Array, from: number, to: number, top: boolean, depth: number, free: BmffBox[], blank: Array<[number, number]>): void {
  if (depth > MAX_BOX_DEPTH) throw new MediaError('Unparseable');
  const boxes = bmffBoxes(b, from, to, top);
  // The keys are read before any sibling ilst, whatever their order (QuickTime writes keys first, but nothing requires it). Two keys boxes make an ilst's
  // indexes ambiguous, so such a file is refused rather than stripped by a guess.
  const keyBoxes = boxes.filter((x) => x.type === 'keys');
  if (keyBoxes.length > 1) throw new MediaError('Unparseable');
  const keys = keyBoxes[0] ? bmffKeys(b, keyBoxes[0]) : null;
  for (const box of boxes) {
    const { type } = box;
    if (type === '©xyz' || type === 'loci' || type === 'XMP_') {
      free.push(box);
    } else if (type === 'uuid' && box.end - box.start >= box.hdr + 16 && XMP_UUID.every((v, i) => b[box.start + box.hdr + i] === v)) {
      free.push(box);
    } else if (type === 'meta') {
      walkBmff(b, metaBody(b, box), box.end, false, depth + 1, free, blank);
    } else if (type === 'ilst' && keys) {
      // An `mdta` ilst: each item's type is the 1-based index of its key. Items of a location key go; so do their key names.
      for (const item of bmffBoxes(b, box.start + box.hdr, box.end, false)) {
        const key = keys[u32(b, item.start + 4) - 1];
        if (key && isLocationKey(key.name)) {
          free.push(item);
          blank.push([key.from, key.to]);
        } else if (item.type === '©xyz') {
          free.push(item);
        }
      }
    } else if (BMFF_CONTAINERS.has(type)) {
      walkBmff(b, box.start + box.hdr, box.end, false, depth + 1, free, blank);
    }
  }
}

/**
 * Remove location metadata from an MP4/MOV without re-encoding (spec 07 §5), by overwriting it in place with same-size `free`
 * boxes (see the notes above). Returns `bytes` itself when there is nothing to remove, else a copy of the same length.
 * Throws `Unparseable` when the file isn't a well-formed box tree that opens with `ftyp` and holds a `moov` (a size that
 * runs past its parent, a truncated header, boxes nested too deep, ...).
 */
export function stripIsoBmffLocation(bytes: Uint8Array): Uint8Array {
  if (!hasFtyp(bytes)) throw new MediaError('Unparseable');
  const free: BmffBox[] = [];
  const blank: Array<[number, number]> = [];
  walkBmff(bytes, 0, bytes.length, true, 0, free, blank);
  if (!bmffBoxes(bytes, 0, bytes.length, true).some((x) => x.type === 'moov')) throw new MediaError('Unparseable');
  if (free.length === 0 && blank.length === 0) return bytes;
  const out = bytes.slice();
  for (const [a, z] of blank) out.fill(0x5f, a, z); // '_'
  for (const f of free) {
    out.fill(0, f.start + f.hdr, f.end);
    out.set([0x66, 0x72, 0x65, 0x65], f.start + 4); // 'free'
  }
  return out;
}

/** The marker bytes of a JPEG's segments before its scan data, e.g. `0xe1` for EXIF. For tests and checks. */
export function jpegMarkers(bytes: Uint8Array): number[] {
  const out: number[] = [];
  let i = 2;
  while (i + 3 < bytes.length && bytes[i] === 0xff) {
    const m = bytes[i + 1]!;
    out.push(m);
    if (m === 0xda || m === 0xd9) break;
    i += 2 + ((bytes[i + 2]! << 8) | bytes[i + 3]!);
  }
  return out;
}

// GIF87a / GIF89a.
function isGif(b: Uint8Array): boolean {
  return b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61;
}

/**
 * Remove the metadata a GIF can carry (spec 07 §5): every comment extension and every application extension except
 * `NETSCAPE2.0` (the looping count), plus whatever follows the trailer. A small block walker over the GIF89a block grammar:
 * header, logical screen (and global colour table), then extensions (`0x21`), image descriptors (`0x2c`, with local colour table
 * and image data) and the trailer (`0x3b`). Graphic control and plain-text extensions and all image data are kept as they are,
 * so the picture and its timing are unchanged; an extension with a label this walker does not know is dropped (a decoder
 * skips it too). Every step moves forward and ends at the file's end, so the walk is linear in the file size. A file with no
 * trailer whose blocks end cleanly at its end and hold a frame is kept, with the trailer added (decoders take such files). Anything else
 * that does not tile exactly to the end (a cut sub-block, an unknown block, no frame) throws `Undecodable`, as the photo path refuses
 * a file the browser can't decode; the GIF is never kept with its metadata. Returns `bytes` itself when nothing was dropped.
 */
export function stripGifMetadata(bytes: Uint8Array): Uint8Array {
  const bad = () => new MediaError('Undecodable', { mime: 'image/gif' });
  const n = bytes.length;
  if (!isGif(bytes) || n < 13) throw bad();
  // Header (6), logical screen descriptor (7), then the global colour table when the packed byte's top bit says so.
  const colourTable = (packed: number) => (packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0);
  let i = 13 + colourTable(bytes[10]!);
  if (i > n) throw bad();
  /** The offset just past a run of sub-blocks that starts at `at` and ends at a zero-length terminator. */
  const subBlocksEnd = (at: number): number => {
    for (;;) {
      if (at >= n) throw bad();
      const len = bytes[at]!;
      at += 1 + len;
      if (len === 0) return at;
      if (at > n) throw bad();
    }
  };
  const kept: Uint8Array[] = [bytes.subarray(0, i)];
  let dropped = false;
  let frames = 0;
  for (;;) {
    if (i >= n) {
      // No trailer. Decoders take a file whose blocks end cleanly at its end and holds a frame, so it is kept, with the trailer added.
      if (frames === 0) throw bad();
      kept.push(Uint8Array.of(0x3b));
      dropped = true;
      break;
    }
    const introducer = bytes[i]!;
    if (introducer === 0x3b) {
      kept.push(bytes.subarray(i, i + 1));
      i += 1;
      break;
    }
    if (introducer === 0x21) {
      if (i + 2 > n) throw bad();
      const label = bytes[i + 1]!;
      const end = subBlocksEnd(i + 2);
      let keep = label === 0xf9 || label === 0x01; // graphic control, plain text
      if (label === 0xff) {
        // Application extension: its first sub-block is 11 bytes, the 8-byte identifier and the 3-byte authentication code.
        const NETSCAPE = 'NETSCAPE2.0';
        keep = bytes[i + 2] === 11 && i + 3 + 11 <= end && String.fromCharCode(...bytes.subarray(i + 3, i + 14)) === NETSCAPE;
      }
      if (keep) kept.push(bytes.subarray(i, end));
      else dropped = true;
      i = end;
    } else if (introducer === 0x2c) {
      if (i + 10 > n) throw bad();
      const start = i;
      i += 10 + colourTable(bytes[i + 9]!);
      if (i >= n) throw bad();
      i = subBlocksEnd(i + 1); // the LZW minimum code size, then the image data
      kept.push(bytes.subarray(start, i));
      frames += 1;
    } else {
      throw bad();
    }
  }
  if (i < n) dropped = true; // appended bytes are not part of the picture (only after a real trailer: the no-trailer path broke out with `i === n`)
  if (!dropped) return bytes;
  let total = 0;
  for (const p of kept) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of kept) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ISO-BMFF `ftyp` brand of a HEIC/HEIF file, so the UI can say why a picture was refused.
function looksHeic(b: Uint8Array, mime: string): boolean {
  if (/^image\/hei[cf]/i.test(mime)) return true;
  if (b.length < 12 || b[4] !== 0x66 || b[5] !== 0x74 || b[6] !== 0x79 || b[7] !== 0x70) return false;
  const brand = String.fromCharCode(b[8]!, b[9]!, b[10]!, b[11]!);
  return ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(brand);
}

// 06 §4: `mime` is at most 100 characters; a longer recorder string keeps its media type and drops the parameters.
function fitMime(mime: string): string {
  const m = mime.trim();
  return m.length <= 100 ? m : m.slice(0, m.indexOf(';') > 0 ? m.indexOf(';') : 100);
}

interface SealParts {
  type: MediaType;
  mime: string;
  width?: number;
  height?: number;
  duration_s?: number;
}

// 04 §7: each file has its own random 32-byte key; the ciphertext's SHA-256 is its address; the key goes in the reference.
function seal(plain: Uint8Array, parts: SealParts, rng: Rng): ProcessedMedia {
  if (plain.length === 0) throw new MediaError('Empty');
  const enc = encryptMedia(plain, rng);
  const ref: MediaReference = { media_id: newId(rng), type: parts.type, mime: fitMime(parts.mime), size: enc.ciphertext.length, sha256: enc.sha256Hex, key: enc.keyHex };
  if (parts.width !== undefined) ref.width = parts.width;
  if (parts.height !== undefined) ref.height = parts.height;
  if (parts.duration_s !== undefined) ref.duration_s = parts.duration_s;
  return { ref, blobs: [{ sha256: enc.sha256Hex, bytes: enc.ciphertext }] };
}

async function readChecked(src: FileSource, limit: number): Promise<Uint8Array> {
  // Size is checked from the file's own size before a byte is read, so a huge pick never lands in memory.
  if (src.size > limit) throw new MediaError('TooLarge', { limit });
  let bytes: Uint8Array;
  try {
    bytes = await src.read();
  } catch (error) {
    // Classify file reads separately from decoding and encryption. Preserve
    // typed refusals without forwarding a provider's exception details.
    throw error instanceof MediaError ? error : new MediaError('ReadFailed');
  }
  if (bytes.length === 0) throw new MediaError('Empty');
  if (bytes.length > limit) throw new MediaError('TooLarge', { limit });
  return bytes;
}

async function decodeOrRefuse(images: ImageCodec, bytes: Uint8Array, mime: string): Promise<DecodedImage> {
  let img: DecodedImage;
  try {
    img = await images.decode(bytes, mime);
  } catch {
    throw new MediaError('Undecodable', { mime, heic: looksHeic(bytes, mime) });
  }
  if (!(img.width > 0 && img.height > 0)) {
    img.close();
    throw new MediaError('Undecodable', { mime });
  }
  return img;
}

/**
 * A photo (spec 07 §5): up to 20 MB; decoded, scaled to 2048 px on the long edge, re-encoded as JPEG at quality 85 (which drops
 * EXIF and location; any metadata segment the encoder still wrote is removed as well). A GIF up to 10 MB is kept (animation survives)
 * without its comment and application extensions other than the `NETSCAPE2.0` loop count (`stripGifMetadata`); one that can't be walked is refused.
 * A file the browser can't decode (HEIC outside Safari) is refused with `Undecodable`.
 */
export async function processPhoto(src: FileSource, deps: Pick<MediaDeps, 'rng' | 'images'>): Promise<ProcessedMedia> {
  const L = MEDIA_LIMITS;
  const bytes = await readChecked(src, L.photoOriginalBytes);
  const mime = src.mime;
  const img = await decodeOrRefuse(deps.images, bytes, mime);
  try {
    // 07 §5: GIF is kept up to 10 MB (animation survives), minus its comment and application extensions; a bigger GIF takes the ordinary path below (its first frame).
    if (isGif(bytes) && bytes.length <= L.gifBytes) {
      return seal(stripGifMetadata(bytes), { type: 'photo', mime: 'image/gif', width: img.width, height: img.height }, deps.rng);
    }
    const { width, height } = fitWithin(img.width, img.height, L.photoLongEdge);
    let jpeg: Uint8Array;
    try {
      jpeg = stripJpegMetadata(await deps.images.encodeJpeg(img, width, height, L.photoQuality));
    } catch (e) {
      throw e instanceof MediaError ? e : new MediaError('EncodeFailed');
    }
    return seal(jpeg, { type: 'photo', mime: 'image/jpeg', width, height }, deps.rng);
  } finally {
    img.close();
  }
}

function baseType(mime: string): string {
  return mime.split(';')[0]!.trim().toLowerCase();
}

function checkDuration(durationS: number, limitSeconds: number): number {
  if (!(Number.isFinite(durationS) && durationS >= 0)) throw new MediaError('Undecodable');
  if (durationS > limitSeconds) throw new MediaError('TooLong', { limitSeconds });
  return Math.round(durationS * 10) / 10;
}

/**
 * An audio clip (spec 07 §5): up to 15 minutes and 50 MB, kept as recorded; the duration is recorded. `durationS` is the
 * measured duration of a recording; for a picked file it's read from the file. A picked ISO-BMFF file (an M4A or MP4 audio file,
 * known by its `ftyp`) has its location metadata removed in place, `stripIsoBmffLocation`, as a picked video does, and one that
 * can't be read is refused with `Unparseable`.
 */
export async function processAudio(src: FileSource, deps: Pick<MediaDeps, 'rng' | 'inspector'>, durationS?: number): Promise<ProcessedMedia> {
  const L = MEDIA_LIMITS;
  if (!baseType(src.mime).startsWith('audio/')) throw new MediaError('WrongType', { mime: src.mime });
  const bytes = await readChecked(src, L.audioBytes);
  let d = durationS;
  if (d === undefined) {
    try {
      d = (await deps.inspector.audio(bytes, src.mime)).durationS;
    } catch {
      throw new MediaError('Undecodable', { mime: src.mime });
    }
  }
  // A recording (it passes its measured duration) carries no location and is kept as recorded; a pick has its location removed.
  const sealed = durationS === undefined && hasFtyp(bytes) ? stripIsoBmffLocation(bytes) : bytes;
  return seal(sealed, { type: 'audio', mime: src.mime, duration_s: checkDuration(d, L.audioSeconds) }, deps.rng);
}

/**
 * A video clip (spec 07 §5): up to 3 minutes and 200 MB, kept as recorded (no transcoding; a picked MP4/MOV has its location
 * metadata removed in place, `stripIsoBmffLocation`, and an unreadable one is refused with `Unparseable`); a poster frame is taken on the
 * device and stored as a second, small image blob, nested in the reference (06 §4). `durationS` is the measured duration of a
 * recording (a WebM recording carries no duration of its own); for a picked file it's read from the file.
 */
export async function processVideo(src: FileSource, deps: Pick<MediaDeps, 'rng' | 'inspector'>, durationS?: number): Promise<ProcessedMedia> {
  const L = MEDIA_LIMITS;
  if (!baseType(src.mime).startsWith('video/')) throw new MediaError('WrongType', { mime: src.mime });
  let bytes = await readChecked(src, L.videoBytes);
  // 07 §5: a picked MP4/MOV has its location removed without re-encoding. A recording passes its measured duration (a pick
  // doesn't) and carries no location, so it is kept as recorded. A WebM or other non-ISO file is kept; an MP4/MOV that can't be read is refused.
  if (durationS === undefined && (hasFtyp(bytes) || ISO_MIMES.has(baseType(src.mime)))) bytes = stripIsoBmffLocation(bytes);
  let info: Awaited<ReturnType<MediaInspector['video']>>;
  try {
    info = await deps.inspector.video(bytes, src.mime);
  } catch {
    throw new MediaError('Undecodable', { mime: src.mime });
  }
  const dur = checkDuration(durationS ?? info.durationS, L.videoSeconds);
  const pw = info.poster.width;
  const ph = info.poster.height;
  // 07 §5: the poster is small. A poster that is not a positive size within the long-edge limit is refused, not stored.
  if (!(Number.isInteger(pw) && Number.isInteger(ph) && pw > 0 && ph > 0 && Math.max(pw, ph) <= MEDIA_LIMITS.posterLongEdge)) {
    throw new MediaError('Undecodable', { mime: src.mime });
  }
  let posterJpeg: Uint8Array;
  try {
    posterJpeg = stripJpegMetadata(info.poster.jpeg);
  } catch {
    throw new MediaError('Undecodable', { mime: src.mime });
  }
  const main = seal(bytes, { type: 'video', mime: src.mime, width: info.width, height: info.height, duration_s: dur }, deps.rng);
  const poster = seal(posterJpeg, { type: 'photo', mime: 'image/jpeg', width: pw, height: ph }, deps.rng);
  main.ref.poster = poster.ref;
  return { ref: main.ref, blobs: [...main.blobs, ...poster.blobs] };
}

/**
 * Which kind of media a file is, from its declared type; null for anything else. A file with no type (HEIC on some desktops)
 * is tried as a photo, and the decoder refuses it if it isn't one.
 */
export function mediaTypeOf(mime: string): MediaType | null {
  const t = baseType(mime);
  if (t.startsWith('image/') || t === '' || t === 'application/octet-stream') return 'photo';
  if (t.startsWith('audio/')) return 'audio';
  if (t.startsWith('video/')) return 'video';
  return null;
}

/** Process a picked file by its declared type (a photo of any image type; audio; video). */
export function processFile(src: FileSource, deps: MediaDeps): Promise<ProcessedMedia> {
  const type = mediaTypeOf(src.mime);
  if (type === 'photo') return processPhoto(src, deps);
  if (type === 'audio') return processAudio(src, deps);
  if (type === 'video') return processVideo(src, deps);
  return Promise.reject(new MediaError('WrongType', { mime: src.mime }));
}

/** Refuse a new file when the entry already holds the most it may (spec 06 §4: 20 media, 10 of them photos). */
export function assertRoomFor(existing: readonly Pick<MediaReference, 'type'>[], adding: MediaType): void {
  if (existing.length >= MEDIA_LIMITS.perEntry) throw new MediaError('TooManyMedia', { limit: MEDIA_LIMITS.perEntry });
  if (adding === 'photo' && existing.filter((m) => m.type === 'photo').length >= MEDIA_LIMITS.photosPerEntry) {
    throw new MediaError('TooManyPhotos', { limit: MEDIA_LIMITS.photosPerEntry });
  }
}

/** An in-memory `FileSource`, e.g. for a finished recording. */
export function bytesSource(name: string, mime: string, bytes: Uint8Array): FileSource {
  return { name, mime, size: bytes.length, read: () => Promise.resolve(bytes) };
}
