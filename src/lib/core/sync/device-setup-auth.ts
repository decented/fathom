import { finalizeEvent } from 'nostr-tools/pure';
import { HEX64 } from '../bytes';
import type { DeviceKey } from '../events/fact-event';
import { wireJson } from '../events/wire';
import type { RelayAuthResult } from './device-auth';

/**
 * A new device's own relay AUTH during camera set-up (spec 02 §3, 05 §6; M4 task 6): NIP-42 kind 22242 signed with its fresh device key, never an identity
 * key, for a challenge of at most 1,024 characters. The set-up pool hands it only the relays the scanned QR names. It tells a relay only what it learns
 * anyway once the device is bound. No other template is signed.
 */
export function deviceSetupAuth(device: DeviceKey, nowSeconds: () => number) {
  return async (input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult> => {
    const endpoint = input.endpoint, challenge = input.challenge;
    if (signal.aborted) return { kind: 'unavailable', reason: 'cancelled' };
    if (typeof challenge !== 'string' || !challenge.length || challenge.length > 1024) return { kind: 'unavailable', reason: 'invalid-challenge' };
    if (typeof endpoint !== 'string' || !/^wss?:\/\//.test(endpoint) || endpoint.length > 4096) return { kind: 'unavailable', reason: 'unconfigured-relay' };
    const secret = device.secretKey;
    if (!(secret instanceof Uint8Array) || secret.length !== 32 || secret.every(byte => byte === 0) || !HEX64.test(device.pubkey)) return { kind: 'unavailable', reason: 'closed' };
    const now = nowSeconds();
    if (!Number.isSafeInteger(now) || now < 0) return { kind: 'unavailable', reason: 'invalid-clock' };
    try {
      const event = finalizeEvent({ kind: 22242, created_at: now, tags: [['relay', endpoint], ['challenge', challenge]], content: '' }, secret);
      if (event.pubkey !== device.pubkey) return { kind: 'unavailable', reason: 'signing-failed' };
      return { kind: 'signed', eventId: event.id, eventWire: wireJson(event) };
    } catch { return { kind: 'unavailable', reason: 'signing-failed' }; }
  };
}
