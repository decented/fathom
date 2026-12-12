import { SvelteMap } from 'svelte/reactivity';
import type { ProfileSession } from '../../app/runtime';

// Spec 05 §6 (M4 task 8): a blob a received entry names can arrive after the entry does (fetched from the family's media servers). A view that showed
// "on another device" for it opens it when it arrives: each arrival bumps that hash's version, and the view compares it with the one it last saw.

/** How many times each blob has arrived on this device since the app opened. */
export const arrivals = new SvelteMap<string, number>();
export function noteArrived(hashes: readonly string[]): void {
  for (const hash of hashes) arrivals.set(hash, (arrivals.get(hash) ?? 0) + 1);
}
/** Follows one session's arrivals; returns the way to stop. */
export function watchArrivals(session: Pick<ProfileSession, 'subscribeBlobs'> | null): () => void {
  return session ? session.subscribeBlobs(noteArrived) : () => {};
}
