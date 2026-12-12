import { decryptMedia } from '../../core';

// Opening a media blob for display (spec 04 §7, 07 §5): the ciphertext comes from the store (or, for a draft, from memory), is decrypted
// with the file key from the entry, and checked against the hash the entry names. Nothing is decrypted until it is shown.

/** Where ciphertext comes from: the profile's store, or a draft's own memory. Resolves null when the blob is not on this device. */
export type BlobSource = (sha256: string) => Promise<Uint8Array | null>;

/** A file to show: the blob's hash, the key and the type to give the browser. */
export interface BlobRef {
  sha256: string;
  key: string;
  mime: string;
}

/** The plaintext, or null when the blob is not here or does not open (wrong hash or key). */
export async function openBlob(source: BlobSource, ref: BlobRef): Promise<Uint8Array | null> {
  const cipher = await source(ref.sha256);
  if (cipher === null) return null;
  try {
    return decryptMedia(cipher, ref.key, ref.sha256);
  } catch {
    return null;
  }
}

/** A source that looks in `local` first (media added to an open editor), then in the store. */
export function layered(local: ReadonlyMap<string, Uint8Array>, store: BlobSource): BlobSource {
  return async (sha256) => local.get(sha256) ?? store(sha256);
}
