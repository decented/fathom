// Spec 05 §6 catch-up paging: how a page ended. Apart from ./catch-up-paging so the session's outbox, which is on the first page, does not carry the sweep, which only the live catch-up runs.

/** How one page of the paged catch-up ended: at EOSE or its event limit, cut short by a bound (queue, bytes, frames), or not read. */
export type PageStop = 'read' | 'cut' | null;
/** A finite receive's stop as a page's: a bounded stop other than the event limit leaves what the Core took counted (relays send newest first). */
export function pageStop(stop: { readonly kind: string; readonly reason?: unknown }): PageStop {
  if (stop.kind === 'eose' || stop.kind === 'bounded' && stop.reason === 'event-limit') return 'read';
  return stop.kind === 'bounded' ? 'cut' : null;
}
