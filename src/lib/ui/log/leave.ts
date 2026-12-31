// Leaving the entry editor while something is being recorded or made ready (spec 07 §7). Words are safe in the draft at any moment; a recording is not until it has been
// stopped and made ready, so every way out of the page asks first: keep it, leave without it, or stay.

/** The part of an editor that leaving could lose. */
export interface Unfinished {
  readonly recording: unknown;
  readonly busy: boolean;
}

/** True while leaving would lose a recording, or a file still being made ready. */
export const leaveBlocked = (editor: Unfinished | null): boolean => editor !== null && (editor.recording !== null || editor.busy);

/** The part of SvelteKit's `BeforeNavigate` that the decision needs. */
export interface LeaveAttempt {
  readonly type: string;
  readonly willUnload: boolean;
  readonly from: { readonly url: URL } | null;
  readonly to: { readonly url: URL } | null;
  readonly delta?: number | undefined;
}

/** How to carry on to where the person was going, once they have answered. */
export type LeaveTo =
  | { how: 'open'; href: string; replace: boolean }
  /** Browser Back or Forward: the same number of steps in the history. */
  | { how: 'step'; delta: number }
  /** An address outside the app. */
  | { how: 'load'; href: string };

export type LeaveDecision =
  | { act: 'go' }
  /** The tab is closing or reloading: only the browser can ask. */
  | { act: 'warn' }
  | { act: 'ask'; to: LeaveTo };

const place = (url: URL): string => url.origin + url.pathname + url.search;

export function guardLeave(editor: Unfinished | null, attempt: LeaveAttempt): LeaveDecision {
  if (!leaveBlocked(editor)) return { act: 'go' };
  const to = attempt.to?.url;
  if (to === undefined) return { act: 'warn' };
  // A jump within the page (to a heading) keeps the editor where it is.
  if (attempt.from !== null && place(attempt.from.url) === place(to)) return attempt.willUnload ? { act: 'warn' } : { act: 'go' };
  if (attempt.willUnload) return { act: 'ask', to: { how: 'load', href: to.href } };
  if (attempt.type === 'popstate' && attempt.delta) return { act: 'ask', to: { how: 'step', delta: attempt.delta } };
  // The app's own navigation is Back on Android, which replaces the entry (shell/back-android.ts); a link adds one.
  return { act: 'ask', to: { how: 'open', href: to.pathname + to.search + to.hash, replace: attempt.type === 'goto' } };
}
