import type { Timers } from '../../app/runtime-ports';

/** How long a scan may find nothing, once the preview is playing, before the screen adds its second line. */
export const SCAN_STILL_NOTHING_MS = 30_000;

/** What the scan screen tells a person while the camera looks for the other device's code: nothing until the preview plays (the screen says it is loading), then how to hold the code,
 * then, if nothing has been read after 30 seconds, one more line. Only the camera and the clock decide; reading the code is the camera owner's job. */
export type ScanHintStage = 'none' | 'hold' | 'still';

export interface ScanHint {
  /** The preview is playing: start the hint (once per scan). */
  playing(): void;
  /** The scan ended or began again: back to nothing, and no timer left. */
  reset(): void;
}

export function createScanHint(timers: Timers, onStage: (stage: ScanHintStage) => void): ScanHint {
  let stage: ScanHintStage = 'none', cancel = (): void => {};
  const set = (next: ScanHintStage): void => { if (stage !== next) { stage = next; onStage(next); } };
  return {
    playing() {
      if (stage !== 'none') return;
      set('hold');
      cancel = timers.schedule(SCAN_STILL_NOTHING_MS, () => { cancel = () => {}; if (stage === 'hold') set('still'); });
    },
    reset() { cancel(); cancel = () => {}; set('none'); },
  };
}
