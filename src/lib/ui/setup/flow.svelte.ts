import type { StyleId, UnfinishedSetup } from '../../app/first-run';
import type { ShellState } from '../shell/controller';

// The first-run screens' shared state (plan Task 14): the answers a person has typed but not yet saved, and which setup is in focus. Nothing here is persisted: what must survive a reload is the saved progress (spec 01 §4 "Resuming, in detail"),
// so a reload mid-way through the style step comes back to the style step with the fields empty.

class SetupFlow {
  style = $state<StyleId | null>(null);
  name = $state('');
  colour = $state<string | null>(null);
  /** Presentation only. A restore sign-in still needs an explicit answer from this person. */
  restoreId = $state<string | null>(null);
  /** The setup the person chose to continue, or just signed in. Without one, the only unfinished setup is the one in focus. */
  focusId = $state<string | null>(null);

  /** The setup the first-run screens are about. With several unfinished and none chosen, none: the picker decides. */
  focused(snap: Pick<ShellState, 'unfinished'>): UnfinishedSetup | null {
    const all = snap.unfinished;
    return all.find((u) => u.profileId === this.focusId) ?? (all.length === 1 ? all[0]! : null);
  }

  /** Starts the answers over (a new sign-in, or a removed setup). */
  reset(): void {
    this.restoreId = null;
    this.style = null;
    this.name = '';
    this.colour = null;
  }
}

export const setupFlow = new SetupFlow();
