import type { Timers } from '../../app/runtime-ports';
import type { Clock } from '../../core/ports';

/** Spec 02 §3: a hidden page pauses an adult's device set-up; past this it ends. */
export const HIDDEN_LIMIT_SECONDS = 120;

export interface HiddenPausePorts {
  document: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
  clock: Clock; timers: Timers;
}
export interface HiddenWatch {
  /** Something the limit applies to may exist now: when `limited` says so and the page is hidden, the 2 minutes start here if they have not. */
  arm(): void;
  stop(): void;
}
/** Tells a set-up screen when to stop drawing (the page is hidden) and when the set-up has been hidden too long. The phone-only family's signer is on the same phone, so
 * opening it hides this page in the middle of the ceremony. Background timers are throttled or suspended, so on return the clock decides, as the app lock does (15 §4);
 * a clock that went backwards, or cannot be read, counts as too long. `limited`: whether the limit applies yet (absent: from the start). The sign-in step is not limited, so its
 * time away does not count: the 2 minutes start when what the limit protects first exists while hidden. `ended` says whether it ended; it is not asked again once it has. */
export function watchHidden(ports: HiddenPausePorts, on: { paused(hidden: boolean): void; ended(): boolean; limited?(): boolean }): HiddenWatch {
  const { document, clock, timers } = ports;
  let hidden = false, startedAt: number | null = null, cancel = (): void => {}, over = false;
  const end = (): void => { if (!over && on.ended()) over = true; };
  const read = (): number | null => { try { const now = clock.nowSeconds(); return Number.isSafeInteger(now) ? now : null; } catch { return null; } };
  const arm = (): void => {
    if (!hidden || over || startedAt !== null || on.limited && !on.limited()) return;
    startedAt = read() ?? -1;
    cancel = timers.schedule(HIDDEN_LIMIT_SECONDS * 1000, () => {
      if (document.visibilityState !== 'hidden') return;
      // Not ended: the next thing the limit applies to has 2 minutes of its own.
      end(); startedAt = null; cancel = () => {};
    });
  };
  const hide = (): void => {
    if (hidden) return;
    hidden = true;
    on.paused(true);
    arm();
  };
  const show = (): void => {
    if (!hidden) return;
    const from = startedAt, now = read();
    hidden = false; startedAt = null; cancel(); cancel = () => {};
    if (from !== null && (now === null || from < 0 || now < from || now - from > HIDDEN_LIMIT_SECONDS)) end();
    on.paused(false);
  };
  const changed = (): void => { if (document.visibilityState === 'hidden') hide(); else show(); };
  document.addEventListener('visibilitychange', changed);
  if (document.visibilityState === 'hidden') hide();
  return { arm, stop() { cancel(); document.removeEventListener('visibilitychange', changed); } };
}
