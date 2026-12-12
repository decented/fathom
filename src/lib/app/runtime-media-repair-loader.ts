/** Closed import, physically retained by the existing coordinator owner. */
export function loadRuntimeMediaRepair(): Promise<typeof import('./runtime-media-repair')> {
  return import('./runtime-media-repair');
}
