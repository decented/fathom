/** Closed import, physically retained by the existing coordinator owner. */
export function loadRuntimeFactRepair(): Promise<typeof import('./runtime-fact-repair')> {
  return import('./runtime-fact-repair');
}
