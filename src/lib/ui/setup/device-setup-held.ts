import type { MessageId } from '../t';
import { keychainDidNotAnswer, setupTooLarge } from '../../core/sync/device-setup-failure';

// What a set-up that pauses says (02 §3). The reasons a set-up can hold for are not alike: starting the step again clears some (another tab was busy, the clock was
// wrong, Signet didn't answer, the wrong person signed in) and not others (this person is already on the device, something on the device can't be used). Each says which.

/** The reason a screen was told, if it was told one: a refusal carries it as the error itself, a set-up already saved on this device in `held`. A step that failed on the desktop app's
 * keychain not answering carries no reason of its own (it is the error, plain or as the cause of the step's wrapper), and is told as `keychain` here when nothing else named one. A step that met one of this device's bounds is told as `scope-too-large` the same way. */
export function heldReasonOf(error: unknown, pending: unknown): string | null {
  if (typeof error === 'string') return error;
  const held = typeof pending === 'object' && pending !== null ? (pending as { held?: unknown }).held : null;
  if (typeof held === 'string') return held;
  return keychainDidNotAnswer(error) ? 'keychain' : setupTooLarge(error) ? 'scope-too-large' : null;
}

type Again = 'back' | 'continue' | 'remove';
const BACK: Readonly<Record<string, MessageId>> = {
  busy: 'setup.device.heldBusy', 'clock-rollback': 'setup.device.heldClock', 'signer-unavailable': 'setup.device.heldSignerAway', 'signer-mismatch': 'setup.device.heldSigner', 'profile-changed': 'setup.device.heldChanged',
  'storage-error': 'setup.device.heldStorage', 'namespace-collision': 'setup.device.heldExists', 'invalid-local-state': 'setup.device.heldLocal',
  // The desktop app's keychain did not answer: told as that, never as full storage (14 §5). Unlocking it and starting the step again can help.
  keychain: 'setup.device.heldKeychain',
  'scope-too-large': 'setup.device.heldTooLarge',
};
const CONTINUE: Readonly<Record<string, MessageId>> = {
  busy: 'setup.device.pending.heldBusy', 'clock-rollback': 'setup.device.pending.heldClock', 'signer-unavailable': 'setup.device.pending.heldSignerAway', 'signer-mismatch': 'setup.device.pending.heldSigner',
  'profile-changed': 'setup.device.pending.heldChanged', 'storage-error': 'setup.device.pending.heldStorage', keychain: 'setup.device.pending.heldKeychain',
};
/** A Remove that failed: the way on is the Remove drawn on the confirmation, so the keychain's words say Remove again. */
const REMOVE: Readonly<Record<string, MessageId>> = { keychain: 'setup.device.pending.removeKeychain' };
/** The message for a reason, or null when this screen has no words for it (it then says the general pause). `again` is how the screen lets the person try again: Back and
 * start the step again, the Continue beside the message, or the Remove of a removal that failed. The reasons with no Continue say the same on either screen; only the keychain has
 * words for Remove. */
export function setupHeldMessage(reason: unknown, again: Again = 'back'): MessageId | null {
  if (typeof reason !== 'string' || !Object.hasOwn(BACK, reason)) return null;
  if (again === 'remove' && Object.hasOwn(REMOVE, reason)) return REMOVE[reason] ?? null;
  return (again === 'continue' && Object.hasOwn(CONTINUE, reason) ? CONTINUE[reason] : BACK[reason]) ?? null;
}

const leaving = (phase: string): boolean => phase === 'closing' || phase === 'closed';

/** What the new-device screen's pause says, or null for the general pause. `failed` is its own record of a step that threw, in whatever phase the controller kept: then only a keychain that did not
 * answer, or a family too large for this device to take in, has words of its own (a held reason from before the throw is not the reason for it), and not once the person is leaving. */
export function targetHeldMessage(input: Readonly<{ failed: boolean; phase: string; error: unknown; pending: unknown }>): MessageId | null {
  if (input.failed) return leaving(input.phase) ? null : keychainDidNotAnswer(input.error) ? setupHeldMessage('keychain') : setupTooLarge(input.error) ? setupHeldMessage('scope-too-large') : null;
  return setupHeldMessage(heldReasonOf(input.error, input.pending));
}

/** Why the paused screen holds. The route's own refusal and a step that threw reach it as the controller's error; a continuation holds its own. A reason a continuation named comes first, unless this
 * screen failed since (the fresh error is then the right one). Nothing is told as the keychain while the person is leaving. */
export function pendingHold(input: Readonly<{ failed: boolean; phase: string; error: unknown; initialError: unknown; initialPending: unknown }>): Readonly<{ keychainAway: boolean; reason: string | null }> {
  const keychainAway = !leaving(input.phase) && (keychainDidNotAnswer(input.error) || !input.failed && keychainDidNotAnswer(input.initialError));
  const tooLarge = !leaving(input.phase) && (setupTooLarge(input.error) || !input.failed && setupTooLarge(input.initialError));
  return { keychainAway, reason: (input.failed ? null : heldReasonOf(input.initialError, input.initialPending)) ?? (keychainAway ? 'keychain' : tooLarge ? 'scope-too-large' : null) };
}

/** The paused screen's hold line. Where Continue is not drawn (a Remove's confirmation is up, the check words are on screen, or the hold is one that starting again can't clear) the words name Back, which works there. A latched controller
 * (`stuck`) never reaches this: the screen says `latchedMessage` instead, since its Back can only return the same rejection. */
export function pendingHeldMessage(input: Readonly<{ unsent: boolean; reason: string | null; offersContinue: boolean }>): MessageId {
  if (input.unsent) return 'setup.device.pending.unsent';
  if (input.reason === 'expired') return 'setup.device.pending.lapsed';
  return setupHeldMessage(input.reason, input.offersContinue ? 'continue' : 'back') ?? (input.offersContinue ? 'setup.device.pending.held' : 'setup.device.held');
}

/** What a latched controller says (the delivery's transfer, the paused screen's or the new device's controller after a cleanup it could not finish): every further command is refused until the page
 * is loaded again, so the way on is Reload, and neither Back (its close can only return the same rejection) nor Send or Continue is named. A keychain that did not answer is told as that; on the new device's screens, so is a family too large to
 * take in, which a Reload can't change. */
export function latchedMessage(error: unknown, screen: 'source' | 'target' = 'source'): MessageId {
  if (screen === 'target' && !keychainDidNotAnswer(error) && setupTooLarge(error)) return 'setup.device.heldTooLarge';
  return keychainDidNotAnswer(error) ? 'setup.device.heldKeychainReload' : 'setup.device.heldReload';
}

/** A hello's send that threw: not a failure once the person is leaving, and whether it was the keychain. */
export function helloThrew(error: unknown, phase: string): Readonly<{ failed: boolean; keychain: boolean }> {
  const failed = !leaving(phase);
  return { failed, keychain: failed && keychainDidNotAnswer(error) };
}

/** The alert beside "Send them again" after a hello that failed. On the paused screen a keychain that did not answer is already said by the hold line, in the Continue wording, so there is one alert and
 * not two; the new-device screen has no hold line for it. */
export function helloFailureMessage(keychain: boolean, screen: 'target' | 'paused'): MessageId | null {
  if (!keychain) return 'setup.device.target.helloFailed';
  return screen === 'paused' ? null : 'setup.device.heldKeychain';
}
