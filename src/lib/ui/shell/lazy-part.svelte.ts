// A part of the signed-in frame that loads after the first screen (the family dialogs and the screens they open, the handover dialog, the reminder and stamp hosts, the cuts banner,
// the Android share line) can fail to load: an app left on the lock screen across a deploy finds the old chunk files gone, or the network drops. Each lazy `import()` the frame
// owns goes through `part`, so the failure is logged, remembered once for the frame's single "reload" line (shell/AppFrame.svelte), and, where a flow waits on the part, the
// caller's `onFail` ends that wait. This module is part of the first download: it imports nothing lazy.

/** True once any part has failed to load; the frame shows one line asking for a reload. */
export const lazyParts = $state({ failed: false });

/**
 * Resolves with the loaded module, or with null after a failure (never rejects). `onFail` runs once, after the failure is recorded: a flow that waits on this part's screen
 * ends there (declined, so that no change is made) instead of waiting for ever.
 */
export function part<M>(loading: Promise<M>, onFail?: () => void): Promise<M | null> {
  return loading.catch((e: unknown) => {
    console.error(e);
    lazyParts.failed = true;
    try { onFail?.(); } catch (e2) { console.error(e2); }
    return null;
  });
}
