// Spec 05 §6 "busy" (M4 task 6): device set-up's relay work waits in the origin's network-lock queue while another tab or window is syncing. The set-up
// screens show that wait; this module only counts the waits in progress. Tiny and dependency-free, so a screen can read it without loading any transport.

let waiting = 0;
const listeners = new Set<(waiting: boolean) => void>();

function notify(): void { for (const listener of [...listeners]) { try { listener(waiting > 0); } catch { /* a display listener grants nothing */ } } }

/** Whether set-up relay work is waiting for another tab or window to let go of the network. */
export function setupNetworkWaiting(): boolean { return waiting > 0; }
/** Calls `listener` on each change; returns the unsubscribe. */
export function onSetupNetworkWaiting(listener: (waiting: boolean) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
/** One wait begins; the returned function ends it (once). */
export function beginSetupNetworkWait(): () => void {
  waiting++; notify();
  let ended = false;
  return () => { if (ended) return; ended = true; waiting--; notify(); };
}
