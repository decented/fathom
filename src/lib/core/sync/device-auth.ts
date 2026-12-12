import { finalizeEvent } from 'nostr-tools/pure';
import { wireJson } from '../events/wire';
import type { DeviceKey } from '../events/fact-event';
import type { Snapshot } from '../pipeline/rebuild';
import type { OutboxConfiguration } from './outbox';

export type RelayAuthResult =
  | { kind: 'signed'; eventId: string; eventWire: string }
  | { kind: 'unavailable'; reason: 'closed' | 'cancelled' | 'not-writer' | 'unconfigured-relay' | 'unbound-device' | 'invalid-challenge' | 'invalid-clock' | 'signing-failed' };

export interface DeviceAuthDeps {
  device: DeviceKey;
  person: string;
  open(): boolean;
  writable(): boolean;
  snapshot(): Snapshot | null;
  configuration(): OutboxConfiguration;
  nowSec(): number;
  locked<T>(fn: () => Promise<T>): Promise<T>;
}

/** Local device AUTH only. No generic template, identity signer or private key leaves this closure. */
export function createDeviceAuth(deps: DeviceAuthDeps): (input: { endpoint: string; challenge: string }, signal: AbortSignal) => Promise<RelayAuthResult> {
  return async (input, signal) => {
    // Capture caller-owned values before waiting for the session lock.
    const endpoint = input.endpoint, challenge = input.challenge;
    if (typeof challenge !== 'string' || challenge.length > 1024) return { kind: 'unavailable', reason: 'invalid-challenge' };
    if (signal.aborted) return { kind: 'unavailable', reason: 'cancelled' };
    const calledRevision = deps.configuration().revision;
    let loaded: typeof import('./device-auth-sign');
    try { loaded = await import('./device-auth-sign'); }
    catch { return { kind: 'unavailable', reason: signal.aborted ? 'cancelled' : !deps.open() ? 'closed' : 'signing-failed' }; }
    return loaded.authenticateDeviceAuth(deps, { endpoint, challenge, revision: calledRevision }, signal, { finalizeEvent, wireJson });
  };
}
