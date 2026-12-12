/** Closed import, physically retained by the existing coordinator owner. */
export function loadRuntimeMediaFetch(): Promise<typeof import('./runtime-media-fetch')> {
  return import('./runtime-media-fetch');
}
