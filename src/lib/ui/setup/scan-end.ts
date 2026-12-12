/** How a scan on the new device's screen ended, for what the screen says.
 * - `left`: the person ended it themselves (Cancel, the frame's Back, leaving the page), which closes the controller first. Nothing is said.
 * - `camera-stopped`: the camera stopped by itself (the page was hidden, or the device took the camera).
 * - `no-camera`: this device has none Fathom can use (the browser said `NotFoundError`).
 * - `camera-refused`: in the desktop app, the person or the shell refused the camera. Nothing is remembered, so pressing again asks again.
 * - `problem`: anything else. */
export type ScanEnd = 'left' | 'camera-stopped' | 'no-camera' | 'camera-refused' | 'problem';
const TAGGED: Readonly<Record<string, ScanEnd>> = { 'camera-stopped': 'camera-stopped', 'no-camera': 'no-camera', 'camera-refused': 'camera-refused' };

/** `phase` is the controller's phase when the scan's promise settled. A controller that is closing or closed was told to stop by the person, whatever the scan's own rejection says. */
export function classifyScanEnd(error: unknown, phase: string): ScanEnd {
  if (phase === 'closing' || phase === 'closed') return 'left';
  const reason = error instanceof Error ? (error as { reason?: unknown }).reason : undefined;
  return typeof reason === 'string' && Object.hasOwn(TAGGED, reason) ? TAGGED[reason]! : 'problem';
}

/** Whether Cancel, pressed in this phase, is the person ending the step (and so leaves it as Back does) rather than closing a setup that is already stored. Before the check words exist
 * nothing is stored; a `held` phase with no pending setup is the same (the scan ended, or the camera stopped, before anything was kept). */
export function cancelLeaves(phase: string, pending: unknown): boolean {
  return phase === 'idle' || phase === 'camera' || phase === 'sign-in' || (phase === 'held' && !pending);
}

/** The sentence for a device with no camera Fathom can use. A phone or tablet browser is not a computer, so only the desktop app says "this computer"; every other target says "this device". */
export function noCameraMessage(target: string | undefined): 'setup.device.noCameraComputer' | 'setup.device.noCamera' {
  return target === 'desktop' ? 'setup.device.noCameraComputer' : 'setup.device.noCamera';
}

/** Whether the pause sentence (a `role="alert"`) is drawn. Not through the press of Scan, Continue or Try again (`starting`): the controller's phase is still `held` for a tick after the press, and
 * a screen reader could announce "Setup has paused" for a step that has only just started again. `failed` is the screen's own record of a step that threw. */
export function pauseShown(phase: string, pendingHeld: boolean, failed: boolean, starting: boolean): boolean {
  return (failed || phase === 'held' || pendingHeld) && !starting;
}

/** Whether the scan page still draws its preview and Scan button. They stay through the press that tries a refused camera again (`starting`): the controller's phase only leaves `held` a
 * tick after the press, and the page redraws first, so without `starting` the `<video>` handed to the scan is removed from the page and the camera's `play()` is aborted (WebKitGTK). */
export function scanPreviewShown(phase: string, cameraRefused: boolean, starting: boolean): boolean {
  return phase === 'idle' || phase === 'camera' || cameraRefused || starting;
}
