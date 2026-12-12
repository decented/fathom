/** What the paused screen's removal confirmation offers (02 §3). A row already marked for removal (`rm1:`, the picker says so) or a Remove that has passed its intent is committed: the keys
 * may be gone, so it can't be kept, there is no Continue, and no word says "Nothing is lost". The picker's mark is known on a cold open; what a Remove learned in this screen is not. */
export function removalPane(input: Readonly<{ gone: boolean; removing: boolean; intent: boolean; confirming: boolean }>): Readonly<{ committed: boolean; confirmation: boolean; offersKeep: boolean }> {
  const committed = !input.gone && (input.removing || input.intent);
  return Object.freeze({ committed, confirmation: !input.gone && (input.confirming || committed), offersKeep: !committed });
}

/** Whether the paused screen says a Remove stopped. `failed` is the screen's own record of a step that threw: on a Remove it ran, or on a row whose removal is committed, that is a removal that stopped, whatever the
 * controller recorded, and never a pause that loses nothing. */
export function removeFailedShown(input: Readonly<{ gone: boolean; removalFailed: boolean; failed: boolean; erasing: boolean; committed: boolean }>): boolean {
  return !input.gone && (input.removalFailed || input.failed && (input.erasing || input.committed));
}

/** Whether the paused screen adds that more may be on its way, beside where setup data is saved (02 §3). Not when it holds, on a removal or while the screen is leaving, and not once the person has pressed: it is said before Continue. */
export function moreToComeShown(input: Readonly<{ holding: boolean; removeFailed: boolean; unsent: boolean; confirmation: boolean; phase: string; busy: boolean }>): boolean {
  return !input.holding && !input.removeFailed && !input.unsent && !input.confirmation && !input.busy && input.phase !== 'removing' && input.phase !== 'closing' && input.phase !== 'closed';
}
