// Spec 14 §4, 02 §3: while a set-up code or its check words exist on a screen, the Android app's window is marked secure (FLAG_SECURE), so the recents picture, and a screenshot of it, hold
// nothing. A screen holds the window from the moment it has the code or words (not from when it draws them: the page is hidden before the system takes the picture) until it has not, or is
// gone: navigating away, a lock and a failure all end the screen's effect, which lets go. Other targets hold nothing.

export interface SecureScreenPort {
  set(secure: boolean): Promise<void>;
}
export interface SecureScreen {
  /** Marks the window secure; the returned function lets go (once). The window clears when the last holder lets go. */
  hold(): () => void;
}

export interface SecureScreenEnv {
  timers: { schedule(ms: number, fn: () => void): () => void };
  /** Where `visibilitychange` is heard; absent where there is no page. */
  document?: Pick<EventTarget, 'addEventListener'>;
}
const RETRY_MS = 2000, MAX_TIMER_RETRIES = 8;

/** Native calls are made one at a time, in order, each against what the holders want at that moment. A failed call never reaches the screen (the set-up goes on); it is tried once more at once. A window left
 * different from what the holders want (a clear that failed twice would leave it secure app-wide) is tried again on a timer, at most 8 times, and whenever the page is shown or hidden, until the two agree;
 * a window still wrong after that is put right by the next change, or when the page next loads (the native side clears it then).
 * Holders overlap without a gap only within one tick: a screen whose effect ends and the next screen's that starts later (the flow awaits between them) leaves the window clear in between. */
export function createSecureScreen(port: SecureScreenPort, env: SecureScreenEnv = { timers: { schedule: (ms, fn) => { const handle = setTimeout(fn, ms); return () => clearTimeout(handle); } }, ...(typeof document === 'undefined' ? {} : { document }) }): SecureScreen {
  let holders = 0, applied = false, tries = 0, cancelTimer: (() => void) | null = null, chain: Promise<void> = Promise.resolve();
  const stopTimer = (): void => { cancelTimer?.(); cancelTimer = null; };
  const apply = async (): Promise<void> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      if ((holders > 0) === applied) break;
      try { await port.set(holders > 0); applied = holders > 0; } catch { /* tried once more, then left to the timer */ }
    }
    if ((holders > 0) === applied) { tries = 0; stopTimer(); return; }
    if (cancelTimer === null && tries < MAX_TIMER_RETRIES) { tries++; cancelTimer = env.timers.schedule(RETRY_MS, () => { cancelTimer = null; sync(); }); }
  };
  const sync = (): void => { chain = chain.then(apply); };
  env.document?.addEventListener('visibilitychange', () => { if ((holders > 0) !== applied) sync(); });
  return {
    hold() {
      holders++; sync();
      let held = true;
      return () => { if (!held) return; held = false; holders--; sync(); };
    },
  };
}

let shared: SecureScreen | null = null;
/** Called from a screen's `$effect`: `$effect(() => { if (!shown) return; return holdSecureScreen(); })`. */
export function holdSecureScreen(): () => void {
  if (import.meta.env.VITE_FATHOM_TARGET === 'android') {
    shared ??= createSecureScreen({ async set(secure) { const { androidScreen } = await import('../../platform/android/screen'); await androidScreen().setSecure({ secure }); } });
    return shared.hold();
  }
  return () => {};
}
