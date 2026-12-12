import type { Timers } from '../../app/runtime-ports';

/** How long the line about a code the scan cannot use stays up, and how long after it goes before another may show (a stranger's QR that flickers in and out of view is not a stream of changes). */
export const SCAN_NOTICE_SHOWN_MS = 6_000;
export const SCAN_NOTICE_QUIET_MS = 6_000;

/** The one line a scan screen shows when the camera reads a QR that is not a set-up code this step can use. It holds nothing about the code: only that one came into view. */
export interface ScanNotice {
  /** A code the scan cannot use came into view. Shows the line unless it is already up or has only just gone. */
  notify(): void;
  /** The scan ended or began again: the line goes and no timer is left. */
  clear(): void;
}

export function createScanNotice(timers: Timers, onVisible: (visible: boolean) => void): ScanNotice {
  let visible = false, quiet = false, cancel = (): void => {};
  const set = (next: boolean): void => { if (visible !== next) { visible = next; onVisible(next); } };
  return {
    notify() {
      if (visible || quiet) return;
      set(true);
      cancel = timers.schedule(SCAN_NOTICE_SHOWN_MS, () => {
        set(false); quiet = true;
        cancel = timers.schedule(SCAN_NOTICE_QUIET_MS, () => { quiet = false; cancel = () => {}; });
      });
    },
    clear() { cancel(); cancel = () => {}; quiet = false; set(false); },
  };
}
