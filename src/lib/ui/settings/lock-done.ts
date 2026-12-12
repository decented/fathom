import type { MessageId } from '../t';

/** The biometrics outcomes that say no: nothing was turned on or off. They are drawn as a warning, not in the "done" colour. */
const REFUSALS: ReadonlySet<MessageId> = new Set<MessageId>([
  'lock.biometric.noneEnrolled', 'lock.biometric.cancelled', 'lock.biometric.lockout', 'lock.biometric.error', 'lock.biometric.offError',
  'lock.biometric.unavailable', 'lock.biometric.unavailable.app', 'lock.biometric.requiredNote',
]);

export const doneClass = (done: MessageId | null): 'ok' | 'warn' => done !== null && REFUSALS.has(done) ? 'warn' : 'ok';
