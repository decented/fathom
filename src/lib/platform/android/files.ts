import { Capacitor, registerPlugin } from '@capacitor/core';
import { toBase64 } from '../../core/bytes';
import { FileNameTaken, FilePlaceUnknown, type SavedFile } from '../saved-file';

export interface AndroidFiles {
  beginSave(args: { name: string; mime: string; size: number }): Promise<{ cancelled: true } | { cancelled: false; ticket: string; name?: string | null }>;
  write(args: { ticket: string; offset: number; data: string }): Promise<void>;
  finish(args: { ticket: string }): Promise<void>;
  abort(args: { ticket: string }): Promise<void>;
}

/** Bounded bridge messages, exact byte offsets, and a positive close receipt
 * before the UI records a saved backup. Cancellation transfers no bytes. */
export async function saveAndroidFile(files: AndroidFiles, name: string, mime: string, bytes: Uint8Array): Promise<SavedFile | null> {
  return saveAndroidSource(files, name, mime, { size: bytes.length, read: (offset, length) => Promise.resolve(bytes.subarray(offset, offset + length)) });
}

/** The same, reading the file a part at a time. */
export async function saveAndroidSource(files: AndroidFiles, name: string, mime: string, source: { size: number; read(offset: number, length: number): Promise<Uint8Array> }): Promise<SavedFile | null> {
  const selected = await files.beginSave({ name, mime, size: source.size }).catch((error: unknown) => {
    // FathomFilesPlugin.kt: the chosen document already holds something, or may, and was left as it was.
    const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
    throw code === 'NameTaken' ? new FileNameTaken() : code === 'PlaceUnknown' ? new FilePlaceUnknown() : error;
  });
  if (selected.cancelled) return null;
  const ticket = selected.ticket;
  if (typeof ticket !== 'string' || !/^[a-f0-9-]{36}$/.test(ticket)) throw new TypeError('Invalid native file selection');
  try {
    for (let offset = 0; offset < source.size; offset += 65536) {
      await files.write({ ticket, offset, data: toBase64(await source.read(offset, Math.min(65536, source.size - offset))) });
    }
    await files.finish({ ticket });
    return { name: typeof selected.name === 'string' && selected.name.length > 0 ? selected.name : null };
  } catch (error) {
    try { await files.abort({ ticket }); } catch { /* preserve the actual first failure */ }
    throw error;
  }
}
export function androidFiles(): AndroidFiles {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') throw Object.assign(new Error('Android runtime required'), { name: 'NotSupported' });
  return registerPlugin<AndroidFiles>('FathomFiles');
}
