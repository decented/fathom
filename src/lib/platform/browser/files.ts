import type { FileSource } from './media';

// The Files adapter (spec 14 §3): save the export file, pick a file to restore, save ICS. The browser does these with a
// download link and a file picker. The DOM is reached through `FilesDom` so this runs in Node tests; `browserFilesDom(win)`
// is the real one (checked in Chromium by e2e, M2 Task 21).

export interface AnchorLike {
  href: string;
  download: string;
  click(): void;
}

export interface FileLike {
  name: string;
  type: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  slice?(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

export interface InputLike {
  type: string;
  accept: string;
  multiple: boolean;
  /** `capture` attribute: opens the camera or microphone straight away on phones. */
  capture: string;
  readonly files: ArrayLike<FileLike> | null;
  click(): void;
  addEventListener(type: 'change' | 'cancel', cb: () => void, opts?: { once?: boolean }): void;
}

export interface FilesDom {
  createAnchor(): AnchorLike;
  createInput(): InputLike;
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
  setTimeout(fn: () => void, ms: number): unknown;
}

// Characters that are unsafe in a file name on a common file system, and control characters.
// eslint-disable-next-line no-control-regex
const UNSAFE_NAME = /[\\/:*?"<>|\u0000-\u001f]/g;

/** A safe download name with `ext` (e.g. `.fathom`) on the end exactly once. */
export function downloadName(name: string, ext: string): string {
  const base = name.replace(UNSAFE_NAME, '_').replace(/^\.+/, '').trim().slice(0, 120) || 'fathom';
  return base.toLowerCase().endsWith(ext) ? base : base + ext;
}

/** Download `bytes` as `name`. The object URL is revoked a little later, once the browser has taken the download. */
export function saveFile(dom: FilesDom, name: string, mime: string, bytes: Uint8Array | Blob): void {
  const url = dom.createObjectURL(bytes instanceof Blob ? bytes : new Blob([bytes as BlobPart], { type: mime }));
  let scheduled = false;
  try {
    const a = dom.createAnchor();
    a.href = url;
    a.download = name;
    a.click();
    dom.setTimeout(() => dom.revokeObjectURL(url), 30_000);
    scheduled = true;
  } finally {
    // If anything above threw, the delayed revoke was never set: free the blob now so the URL can't leak.
    if (!scheduled) dom.revokeObjectURL(url);
  }
}

// spec 05 §9: the export file has the extension `.fathom`; its bytes are an opaque encrypted pack.
export const EXPORT_EXTENSION = '.fathom';
export const EXPORT_MIME = 'application/octet-stream';

/** The default name of an export file for the day it was made, `YYYY-MM-DD` (decided here). */
export function exportFileName(day: string): string {
  return `fathom-${day}${EXPORT_EXTENSION}`;
}

/** Save the export file (spec 05 §9, 14 §3 `Files`). Returns the name used. */
export function saveExport(dom: FilesDom, bytes: Uint8Array | Blob, name: string): string {
  const n = downloadName(name, EXPORT_EXTENSION);
  saveFile(dom, n, EXPORT_MIME, bytes);
  return n;
}

/** Save a calendar as `.ics` (spec 09 §9, 14 §3 `Files`). Returns the name used. */
export function saveIcs(dom: FilesDom, text: string, name: string): string {
  const n = downloadName(name, '.ics');
  saveFile(dom, n, 'text/calendar;charset=utf-8', new TextEncoder().encode(text));
  return n;
}

// spec 10 §4: an evidence bundle is one JSON file, `.fathom-proof`. It is saved as an opaque type, like the `.fathom` backup: Android's save picker adds `.json` to
// a name saved as application/json, and the file would then not carry the name the screen promises.
export const PROOF_EXTENSION = '.fathom-proof';
export const PROOF_MIME = 'application/octet-stream';


/** Save an evidence bundle (spec 10 §4, 14 §3 `Files`). Returns the name used. */
export function saveProof(dom: FilesDom, bytes: Uint8Array, name: string): string {
  const n = downloadName(name, PROOF_EXTENSION);
  saveFile(dom, n, PROOF_MIME, bytes);
  return n;
}

export interface PickOptions {
  /** The `accept` attribute: extensions or media types, e.g. `.fathom` or `image/*`. */
  accept: string;
  multiple?: boolean;
  /** Open the camera / microphone directly on phones (14 §3 `Capture`: `<input capture>`). */
  capture?: 'user' | 'environment';
}

/** A picked file: its bytes are read only when asked for, so a size limit can refuse it first. `readRange` reads part of it, so a large file need not fit in memory. */
export type PickedFile = FileSource & { readRange?(offset: number, length: number): Promise<Uint8Array>; close?(): void };

/** A file the page was given, by the picker or dropped on it. */
export const pickedFile = (f: FileLike): PickedFile => ({
  name: f.name,
  mime: f.type,
  size: f.size,
  read: async () => new Uint8Array(await f.arrayBuffer()),
  ...(typeof f.slice === 'function' ? { readRange: async (offset: number, length: number) => new Uint8Array(await f.slice!(offset, offset + length).arrayBuffer()) } : {}),
});

/** A picked file to read as an export (05 §9): a part at a time where it can be, otherwise read whole on first use. */
export function pickedSource(file: PickedFile): { size: number; read(offset: number, length: number): Promise<Uint8Array> } {
  if (file.readRange) return { size: file.size, read: (offset, length) => file.readRange!(offset, length) };
  let whole: Promise<Uint8Array> | null = null;
  return {
    size: file.size,
    read: async (offset, length) => (await (whole ??= file.read())).subarray(offset, offset + length),
  };
}

/**
 * Keeps an export as it is made in `Blob` parts, the browser's own storage, which it may put on disk, rather than in the page's heap; this is as far as a browser's save can stream,
 * because a download link wants the finished file. `pause` lets the page breathe every so often during a long write.
 */
export function blobParts(pause: () => Promise<void>): { write(bytes: Uint8Array): Promise<void>; finish(): Blob } {
  const parts: Blob[] = [];
  let since = 0;
  return {
    async write(bytes) {
      parts.push(new Blob([bytes as BlobPart]));
      since += bytes.length;
      if (since >= 64 * 1024 * 1024) {
        since = 0;
        await pause();
      }
    },
    finish: () => new Blob(parts, { type: EXPORT_MIME }),
  };
}

/** A blob as a source, read a part at a time. */
export function blobSource(blob: Blob): { size: number; read(offset: number, length: number): Promise<Uint8Array> } {
  return { size: blob.size, read: async (offset, length) => new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer()) };
}

/**
 * Open the file picker. Resolves with the chosen files, or an empty list when the person cancels. (A browser without the
 * `cancel` event leaves the promise pending until a file is chosen; every current browser has it.)
 */
export function pickFiles(dom: FilesDom, opts: PickOptions): Promise<PickedFile[]> {
  return new Promise((resolve) => {
    const input = dom.createInput();
    input.type = 'file';
    input.accept = opts.accept;
    input.multiple = opts.multiple ?? false;
    if (opts.capture) input.capture = opts.capture;
    input.addEventListener(
      'change',
      () => {
        const list = input.files ? Array.from(input.files) : [];
        resolve(
          list.map(pickedFile),
        );
      },
      { once: true },
    );
    input.addEventListener('cancel', () => resolve([]), { once: true });
    input.click();
  });
}

/** Pick the `.fathom` file to restore from (spec 05 §9, 15 §2). Null when cancelled. */
export async function pickExport(dom: FilesDom): Promise<PickedFile | null> {
  return (await pickFiles(dom, { accept: EXPORT_EXTENSION }))[0] ?? null;
}

/** The browser's `FilesDom`. `win` is passed in (the global is never read here). */
export function browserFilesDom(win: Window & typeof globalThis): FilesDom {
  return {
    createAnchor: () => {
      const a = win.document.createElement('a');
      a.rel = 'noopener';
      return a;
    },
    createInput: () => win.document.createElement('input') as unknown as InputLike,
    createObjectURL: (b) => win.URL.createObjectURL(b),
    revokeObjectURL: (u) => win.URL.revokeObjectURL(u),
    setTimeout: (fn, ms) => win.setTimeout(fn, ms),
  };
}
