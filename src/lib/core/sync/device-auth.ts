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
  /** A restore is finishing (spec 02 §2, 05 §6): this device, not bound yet, may answer a relay that asks who reads. */
  restoring?(): boolean;
  /** The relays a look for sync may ask now (spec 05 §1): those of the last accepted version with sync on, while the newest has it off; empty otherwise. */
  before?(): readonly string[];
  locked<T>(fn: () => Promise<T>): Promise<T>;
}

/** `reading`: asked by the catch-up's read of family facts, never by a send. Only that read is answered while the device is unbound, and only while a restore is finishing. */
export interface RelayAuthInput { endpoint: string; challenge: string; reading?: true; /** Asked by a look for sync, which a person pressed for (spec 05 §1), for its read of the messages to this device. */ looking?: true }

/** Local device AUTH only. No generic template, identity signer or private key leaves this closure. */
export function createDeviceAuth(deps: DeviceAuthDeps): (input: RelayAuthInput, signal: AbortSignal) => Promise<RelayAuthResult> {
  return async (input, signal) => {
    // Capture caller-owned values before waiting for the session lock.
    const endpoint = input.endpoint, challenge = input.challenge, reading = input.reading === true, looking = input.looking === true;
    if (typeof challenge !== 'string' || challenge.length > 1024) return { kind: 'unavailable', reason: 'invalid-challenge' };
    if (signal.aborted) return { kind: 'unavailable', reason: 'cancelled' };
    const calledRevision = deps.configuration().revision;
    let loaded: typeof import('./device-auth-sign');
    try { loaded = await import('./device-auth-sign'); }
    catch { return { kind: 'unavailable', reason: signal.aborted ? 'cancelled' : !deps.open() ? 'closed' : 'signing-failed' }; }
    return loaded.authenticateDeviceAuth(deps, { endpoint, challenge, reading, looking, revision: calledRevision }, signal, { finalizeEvent, wireJson });
  };
}
