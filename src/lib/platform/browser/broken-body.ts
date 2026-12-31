/**
 * After a body's `cancel()` was refused: whether that was only because the body had already broken off (the network dropped). A broken stream refuses every cancel with
 * its own error, and nothing of it is left running. A sound one whose cancel failed reads as closed instead, and what it held may still be there.
 */
export async function bodyBroken(reader: Pick<ReadableStreamDefaultReader<Uint8Array>, 'closed'>): Promise<boolean> {
  try { await reader.closed; return false; } catch { return true; }
}

/** Cancels a body being read. False when it could not be, and may still be running. */
export async function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<boolean> {
  try { await reader.cancel(); return true; } catch { return bodyBroken(reader); }
}

/** Cancels a body nobody reads. False when it could not be, and may still be running. */
export async function cancelBody(body: ReadableStream<Uint8Array> | null): Promise<boolean> {
  try { await body?.cancel(); return true; } catch { /* Told apart below. */ }
  const reader = body!.getReader();
  try { return await bodyBroken(reader); } finally { reader.releaseLock(); }
}
