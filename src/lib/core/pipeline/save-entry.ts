import type { SaveRequest, SaveResult, SessionInternals } from './save';

/** Standalone ordinary save retains its caller-held writer-lock contract. */
export async function save(request: SaveRequest, session: SessionInternals): Promise<SaveResult> {
  const implementation = await import('./save');
  return implementation.save(request, session);
}
