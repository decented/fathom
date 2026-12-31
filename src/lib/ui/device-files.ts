import { blobParts, blobSource, browserFilesDom, downloadName, EXPORT_EXTENSION, EXPORT_MIME, pickExport, type PickedFile, PROOF_EXTENSION, PROOF_MIME, saveExport, saveIcs, saveProof } from '../platform/browser/files';
import type { ExportTarget } from '../app/backup';
import type { SavedFile } from '../platform/saved-file';
export type { SavedFile } from '../platform/saved-file';

/** An export being written (05 §9): where it goes, then `finish` to receive its saved display name (a null result: the person cancelled; a null name: saved but unnamed), or `abort` to drop it. */
export type DeviceExport = ExportTarget & { finish(): Promise<SavedFile | null>; abort(): Promise<void> };

/** A browser's and the Android app's export (spec 14 §3 `Files`): kept in `Blob` parts until it is whole, because neither save can take it piece by piece from the start: a download link wants the finished file, and Android's picker wants its size. */
function keptExport(win: Window & typeof globalThis, name: string): DeviceExport {
  const parts = blobParts(() => new Promise((resolve) => void win.setTimeout(resolve, 0)));
  let blob: Blob | null = null;
  const whole = (): Blob => (blob ??= parts.finish());
  return {
    sink: { write: (b) => parts.write(b) },
    written: () => Promise.resolve(blobSource(whole())),
    inMemory: true,
    finish: async () => {
      if (import.meta.env.VITE_FATHOM_TARGET === 'android') {
        const { androidFiles, saveAndroidSource } = await import('../platform/android/files');
        return saveAndroidSource(androidFiles(), downloadName(name, EXPORT_EXTENSION), EXPORT_MIME, blobSource(whole()));
      }
      const saved = await saveExport(browserFilesDom(win), whole(), name);
      // The page only starts the download: it is never told what became of the file.
      return saved === null ? null : { name: saved, unconfirmed: true };
    },
    abort: () => Promise.resolve(),
  };
}

/** Starts an export file named `name`. Null: the person cancelled. */
export async function beginDeviceExport(win: Window & typeof globalThis, name: string): Promise<DeviceExport | null> {
  if (import.meta.env.VITE_FATHOM_TARGET === 'desktop') {
    // The save dialog first, so the file goes to disk as it is made, to a temporary name beside the chosen one until it has read back.
    const { desktopFiles, tauriInvoke } = await import('../platform/desktop/files');
    const saving = await desktopFiles(tauriInvoke(win)).beginSave('export', name);
    if (saving === null) return null;
    let finished = false;
    return {
      sink: { write: (b) => saving.write(b) },
      written: () => Promise.resolve(saving.written()),
      inMemory: false,
      finish: async () => {
        const name = await saving.finish();
        finished = true;
        return name === null ? null : { name };
      },
      abort: async () => { if (!finished) await saving.close(); },
    };
  }
  return keptExport(win, name);
}

/** Asks for the export file to restore from (05 §9). Null: cancelled or the owning screen left. A native dialog cannot be recalled; close a late file before returning. */
export async function pickDeviceExport(win: Window & typeof globalThis, signal?: AbortSignal): Promise<PickedFile | null> {
  if (signal?.aborted) return null;
  if (import.meta.env.VITE_FATHOM_TARGET === 'desktop') {
    const { desktopFiles, tauriInvoke } = await import('../platform/desktop/files');
    if (signal?.aborted) return null;
    const opened = await desktopFiles(tauriInvoke(win)).beginOpen('export');
    if (opened === null) return null;
    if (signal?.aborted) {
      await opened.close().catch(() => undefined);
      return null;
    }
    return {
      name: opened.name,
      mime: EXPORT_MIME,
      size: opened.size,
      read: () => opened.read(0, opened.size),
      readRange: (offset, length) => opened.read(offset, length),
      close: () => void opened.close().catch(() => undefined),
    };
  }
  const file = await pickExport(browserFilesDom(win));
  return signal?.aborted ? null : file;
}

/** Native save completion is asynchronous; callers must await it before publishing success. Browser names and download behaviour stay the same. */
export async function saveDeviceIcs(win: Window & typeof globalThis, text: string, name: string): Promise<SavedFile | null> {
  if (import.meta.env.VITE_FATHOM_TARGET === 'desktop') {
    const { desktopFiles, tauriInvoke } = await import('../platform/desktop/files');
    const saving = await desktopFiles(tauriInvoke(win)).beginSave('ics', name);
    if (saving === null) return null;
    try {
      await saving.write(new TextEncoder().encode(text));
      const saved = await saving.finish();
      return saved === null ? null : { name: saved };
    } catch (e) {
      await saving.close().catch(() => undefined);
      throw e;
    }
  }
  if (import.meta.env.VITE_FATHOM_TARGET === 'android') {
    const { androidFiles, saveAndroidFile } = await import('../platform/android/files');
    return saveAndroidFile(androidFiles(), downloadName(name, '.ics'), 'text/calendar', new TextEncoder().encode(text));
  }
  const saved = await saveIcs(browserFilesDom(win), text, name);
  return saved === null ? null : { name: saved };
}

/** Saves an evidence bundle (spec 10 §4: a file, never a hosted link) through the platform's save: the desktop dialog, Android's picker or a browser download. Null: cancelled. */
export async function saveDeviceProof(win: Window & typeof globalThis, bytes: Uint8Array, name: string): Promise<SavedFile | null> {
  if (import.meta.env.VITE_FATHOM_TARGET === 'desktop') {
    const { desktopFiles, tauriInvoke } = await import('../platform/desktop/files');
    const saving = await desktopFiles(tauriInvoke(win)).beginSave('proof', name);
    if (saving === null) return null;
    try {
      // A part at a time, so a bundle near its 100 MB limit never crosses to the shell as one string.
      for (let at = 0; at < bytes.length; at += 1 << 20) await saving.write(bytes.subarray(at, at + (1 << 20)));
      const saved = await saving.finish();
      return saved === null ? null : { name: saved };
    } catch (e) {
      await saving.close().catch(() => undefined);
      throw e;
    }
  }
  if (import.meta.env.VITE_FATHOM_TARGET === 'android') {
    const { androidFiles, saveAndroidFile } = await import('../platform/android/files');
    return saveAndroidFile(androidFiles(), downloadName(name, PROOF_EXTENSION), PROOF_MIME, bytes);
  }
  return { name: saveProof(browserFilesDom(win), bytes, name) };
}
