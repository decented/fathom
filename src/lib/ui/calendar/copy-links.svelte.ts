import { subscribeCopyFollows } from '../../app/walk-allowances';

// The screens draw the family's events before the device's copy links have been read (the first paint does not wait for them), so a copy is first walked under its bucket's
// allowance. When the links arrive (or change) the screens draw again, and a copy is walked under its follow's allowance from then on. `version` is what a draw reads to depend on that.

class CopyLinks {
  /** Counts the times any profile's copy links changed. */
  version = $state(0);
  constructor() {
    subscribeCopyFollows(() => { this.version++; });
  }
}

export const copyLinks = new CopyLinks();
