import { previousRelay } from './outbox';
import type { DeviceAuthDeps, RelayAuthResult } from './device-auth';

type AuthPrimitives = { finalizeEvent: typeof import('nostr-tools/pure')['finalizeEvent']; wireJson: typeof import('../events/wire')['wireJson'] };

/** Cold device-only signing body; the eager wrapper owns its pre-import capture. */
export async function authenticateDeviceAuth(deps: DeviceAuthDeps, input: { endpoint: string; challenge: string; reading: boolean; looking: boolean; revision: string }, signal: AbortSignal, primitives: AuthPrimitives): Promise<RelayAuthResult> {
  return deps.locked(async () => {
    if (signal.aborted) return { kind: 'unavailable', reason: 'cancelled' };
    if (!deps.open()) return { kind: 'unavailable', reason: 'closed' };
    if (!deps.writable()) return { kind: 'unavailable', reason: 'not-writer' };
    const configuration = deps.configuration();
    // spec 05 §1: the farewell (2 -> 1) is a mode-1 configuration whose only relays are the ones the switch left; one that demands AUTH is answered with the device key.
    // spec 05 §1: with sync off, a look that a person pressed for is answered too, on the relays of the last version with sync on alone.
    const looking = input.looking && configuration.mode === 1 && deps.before?.().includes(input.endpoint) === true;
    if (!looking && (configuration.mode !== 2 && configuration.farewell !== true || configuration.revision !== input.revision || configuration.invalid.some((issue) => issue.role === 'relay')
      || !configuration.relays.some((target) => target.id === input.endpoint && target.url === input.endpoint) && !previousRelay(configuration, input.endpoint))) return { kind: 'unavailable', reason: 'unconfigured-relay' };
    const snapshot = deps.snapshot(), binding = snapshot?.ledger.devices.get(deps.device.pubkey);
    const member = snapshot && [...snapshot.ledger.record.guardians, ...snapshot.ledger.record.children].some((person) => person.pubkey === deps.person);
    // spec 05 §6: a restored device reads the relays before its recovery binds it (02 §2). Only that read, only a relay the accepted record names now, never one a storage change left.
    const restoring = !binding && input.reading && deps.restoring?.() === true && configuration.mode === 2 && configuration.relays.some((target) => target.id === input.endpoint && target.url === input.endpoint)
      && snapshot !== null && !snapshot.ledger.conflicts.has(deps.device.pubkey);
    if (!member || !restoring && (!binding || binding.person !== deps.person || binding.cut !== null || snapshot!.ledger.conflicts.has(deps.device.pubkey))) return { kind: 'unavailable', reason: 'unbound-device' };
    const createdAt = Math.floor(deps.nowSec());
    if (!Number.isSafeInteger(createdAt) || createdAt < 0) return { kind: 'unavailable', reason: 'invalid-clock' };
    try {
      const event = primitives.finalizeEvent({ kind: 22242, content: '', created_at: createdAt, tags: [['relay', input.endpoint], ['challenge', input.challenge]] }, deps.device.secretKey);
      if (event.pubkey !== deps.device.pubkey) return { kind: 'unavailable', reason: 'signing-failed' };
      return { kind: 'signed', eventId: event.id, eventWire: primitives.wireJson(event) };
    } catch { return { kind: 'unavailable', reason: 'signing-failed' }; }
  });
}
