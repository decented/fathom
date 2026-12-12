import type { MessageId } from '../t';

// What the set-up frame draws when the owner it holds cannot go back (02 §3). Back closes the entry, and an entry whose close rejected keeps that rejection for good: pressing Back again returns it,
// and the screen stays. Page resources that latched with it refuse every admission until the page is loaded again. So the way on is Reload, and the frame draws it where it drew Back.

type Owner = Readonly<{ kind?: string; failed: boolean; closeRejected?: boolean; value: unknown }>;

/** The owner cannot be left by Back. On the failed screen: its close rejected (`closeRejected`). Otherwise: the controller on screen has latched, the delivery's transfer (`state.latched`) or a paused or new-device
 * controller after a cleanup it could not finish (`stuck`). The state is read first so a screen watching this depends on it. */
export function ownerLatched(owner: Owner): boolean {
  if (owner.failed) return owner.closeRejected === true;
  const value = owner.value;
  if (typeof value !== 'object' || value === null) return false;
  const state = (value as { state?: unknown }).state;
  if (typeof state === 'object' && state !== null && (state as { latched?: unknown }).latched === true) return true;
  return (value as { stuck?: unknown }).stuck === true;
}

/** The failed screen's words: after a close that rejected, Back is not the way on. Any other failure (the close was fine and a later step failed) keeps Back, and its words. */
export const failedMessage = (owner: Pick<Owner, 'closeRejected'>): MessageId => owner.closeRejected === true ? 'setup.device.heldReload' : 'setup.device.held';

/** Where the frame's Reload loads, when it is not the page it is on. A new device that came by the camera is on `/setup/device`, a bare route whose effect starts the camera again: a plain reload would meet
 * a scan asking for a code, where the step is the saved set-up (the camera controller only latches after a hello, a hello send or a Receive, each of which needs a stored row, or when a close's `scope.cancel()`
 * could not finish). So its Reload loads the first screen as a new document, `/`: the picker's "Finish setting up this device" (02 §3). That covers its failed screen too, which Back reaches with a row stored when
 * Back is pressed during a Receive that then latches. With no row stored (the owner never became ready, or the row is gone) `/` is the welcome page on an empty device, the picker, or Today: each one press from the scan.
 * Nobody else is moved: the paused screen is on `/` already, the source and the delivery stay on their routes, and their failed screens reload the page they are on. The app lives at the domain root
 * (`paths.relative` is false, and every `goto` and link names its route as a literal), so there is no base to add. */
export function reloadTo(owner: Owner): string | undefined {
  return owner.kind === 'camera' && (owner.failed || ownerLatched(owner)) ? '/' : undefined;
}
