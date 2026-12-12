/** Observation only. The composition root must separately own the actual private
 * controller operation/close before checking quiescence. This neither stops work
 * nor grants signer, profile or native writer authority. */
const active = new Set<object>();
let failed = false, failure: unknown;
export function observeDeviceSetupSignerLifetime(): (cleanupFailed?: boolean, cause?: unknown) => void {
  const token = {}; active.add(token); let complete = false;
  return (cleanupFailed = false, cause?: unknown): void => {
    if (complete) return; complete = true;
    if (cleanupFailed && !failed) { failed = true; failure = cause; }
    active.delete(token);
  };
}
/** A physically settled failed close is still an unproved cleanup. Retain its
 * exact first cause, including false/null/zero, for the life of this page. */
export function checkDeviceSetupSignerRetirement(): void {
  if (failed) throw failure;
  if (active.size) throw Object.assign(new Error('device setup signer work has not retired'), { name: 'Busy' });
}
