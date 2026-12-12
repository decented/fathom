import type { BackgroundStatus } from '../../platform/desktop/background';
import type { MessageId } from '../t';

/** What the Settings switch "Remind me when Fathom is closed" shows (spec 14 §5, 15 Settings): pure, so it can be tested without a window. */
export interface BackgroundView {
  /** What the shell last said; null until it has answered. */
  readonly status: BackgroundStatus | null;
  /** A change is under way. */
  readonly busy: boolean;
  /** The last change was refused or could not be made. */
  readonly failed: boolean;
  /** The shell could not say at all. */
  readonly unread: boolean;
}

export interface BackgroundControl {
  readonly checked: boolean;
  readonly disabled: boolean;
  /** The one sentence that goes under the switch, if any. */
  readonly noteId: MessageId | null;
  /** A problem sentence, if any (shown as an alert). */
  readonly problemId: MessageId | null;
}

/** On only where it can be seen. Where there is no tray the switch stays off and one sentence says why; a choice saved as on that has lost its tray still shows on, so the person can turn it off. */
export function backgroundControl(view: BackgroundView): BackgroundControl {
  const { status } = view;
  const problemId: MessageId | null = view.failed || view.unread ? 'reminders.background.failed' : null;
  if (!status) return { checked: false, disabled: true, noteId: null, problemId };
  if (!status.available) return { checked: status.on, disabled: view.busy || !status.on, noteId: 'reminders.background.noTray', problemId };
  // On, but the start-at-login entry was taken out or switched off in the person's own Startup Applications: say so rather than claim it will start (turning it off and on again writes it afresh).
  const noteId: MessageId | null = !status.on ? null : status.login ? 'reminders.background.on' : 'reminders.background.onNoLogin';
  return { checked: status.on, disabled: view.busy, noteId, problemId };
}
