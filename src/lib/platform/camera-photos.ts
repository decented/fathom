// A photo taken with the phone's camera (spec 14 §3 `Capture`). On Android the camera app writes the original, in the clear and with its location, into Fathom's private cache, and WebView reads it from
// there only when the page asks for the bytes. So the page says when it has finished with it, or failed to read it, and the original is deleted. Other targets keep no such copy.

/** Deletes the camera's originals. A clean-up that fails is not the person's problem: they are swept again when the app or the page next starts. */
export async function clearCameraPhotos(): Promise<void> {
  if (import.meta.env.VITE_FATHOM_TARGET !== 'android') return;
  try {
    const { androidCamera } = await import('./android/camera');
    await androidCamera().clear();
  } catch { /* swept later */ }
}

/** For a screen that keeps the photo after it is taken: a copy held in memory, with the original deleted. One over `limit` bytes is handed back unread, for the screen to refuse by its size. */
export async function readCameraPhoto(file: File, limit: number): Promise<File> {
  if (import.meta.env.VITE_FATHOM_TARGET !== 'android') return file;
  try {
    return file.size > limit ? file : new File([await file.arrayBuffer()], file.name, { type: file.type });
  } finally {
    await clearCameraPhotos();
  }
}
