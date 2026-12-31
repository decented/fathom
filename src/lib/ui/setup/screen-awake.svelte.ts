// Spec 02 §3: a set-up step can outlast a phone's screen time-out, and a hidden page ends the step after two minutes. While a step runs, its screen asks the browser to keep the display on (the Screen Wake
// Lock, where there is one) and lets go on every way out. Where it can't, the screen asks the person to keep it on. No permission of the app's is involved.

export interface AwakeSentinel { release(): Promise<void>; addEventListener?(type: 'release', fn: () => void): void }
export interface ScreenAwakeEnv {
  /** Null where the browser has none. */
  request: (() => Promise<AwakeSentinel>) | null;
  /** The browser drops a lock when the page is hidden; it is asked for again when the page is back. */
  document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
}
export interface ScreenAwake {
  /** Keeps the display on until the returned function is called (once). Holders overlap; the last one out lets go. */
  hold(): () => void;
  /** The display can't be kept on while a step runs here: there is no such lock, or it was refused (a low battery does that). */
  readonly unavailable: boolean;
}

export function createScreenAwake(env: ScreenAwakeEnv): ScreenAwake {
  let holders = 0, sentinel: AwakeSentinel | null = null, asking = false;
  let unavailable = $state(false);
  const shown = (): boolean => env.document === undefined || env.document.visibilityState !== 'hidden';
  const free = (lock: AwakeSentinel): void => { void Promise.resolve().then(() => lock.release()).catch(() => { /* gone already */ }); };
  const ask = async (): Promise<void> => {
    if (holders === 0 || sentinel !== null || asking || !shown()) return;
    if (env.request === null) { unavailable = true; return; }
    asking = true;
    try {
      const lock = await env.request();
      // The step may have ended while the browser was answering.
      if (holders === 0) free(lock);
      else {
        sentinel = lock; unavailable = false;
        lock.addEventListener?.('release', () => { if (sentinel !== lock) return; sentinel = null; if (holders > 0 && shown()) unavailable = true; });
      }
    } catch { if (holders > 0 && shown()) unavailable = true; }
    finally { asking = false; }
  };
  const changed = (): void => {
    if (!shown()) { const lock = sentinel; sentinel = null; if (lock) free(lock); return; }
    void ask();
  };
  return {
    get unavailable() { return unavailable; },
    hold() {
      if (holders++ === 0) env.document?.addEventListener('visibilitychange', changed);
      void ask();
      let held = true;
      return () => {
        if (!held) return; held = false;
        if (--holders > 0) return;
        env.document?.removeEventListener('visibilitychange', changed);
        const lock = sentinel; sentinel = null; unavailable = false; if (lock) free(lock);
      };
    },
  };
}

let shared: ScreenAwake | null = null;
/** The page's own. A screen calls `$effect(() => { if (!running) return; return screenAwake().hold(); })`. */
export function screenAwake(): ScreenAwake {
  if (shared) return shared;
  const lock = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<AwakeSentinel> } }).wakeLock;
  return shared = createScreenAwake({ request: lock ? () => lock.request('screen') : null, ...(typeof document === 'undefined' ? {} : { document }) });
}
