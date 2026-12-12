import { HEX32 } from '../core/bytes';
import type { RelayAuthResult } from '../core/sync/device-auth';
import type { DeviceSetupIndexPart } from '../core/sync/device-setup-index';
import { OpeningScope } from '../core/opening';
import { DEVICE_SETUP_OPEN_MAX_BYTES } from '../core/sync/device-setup-metadata';
import { captureDeviceSetupIngressBatch } from '../core/sync/device-setup-ingress-batch';
import { wireBytes } from '../core/sync/record-wrap';
import { receiveDeviceSetupTargetBatch, DeviceSetupTargetIngressHeld, type DeviceSetupTargetIngressPorts } from './device-setup-target-ingress';

/** Input-only port. It grants NO endpoint, relay, AUTH, family, key or writer
 * authority. A real finite transport must independently own those capabilities
 * and return its entire physical I/O/close promise, including abandoned work. */
export interface DeviceSetupTargetCollectionPorts extends DeviceSetupTargetIngressPorts {
  /** `profile`/`reservation` name the pending set-up only so a relay adapter can read the new device's own key for its AUTH and the packet index (M4 task 6). */
  collect(args: { readonly signal: AbortSignal; readonly profile: string; readonly reservation: string; accept(wire: string): void }): Promise<void>;
}
/** The composition's input collector (M4 task 6): `relays` the QR names, `device` the new device key, `authenticate` answers a relay's AUTH with that key, and
 * `open` reads a setup index part from the existing device (null for anything else). No native backend, writer or key bytes cross it. */
export type DeviceSetupInputCollect = (this: void, args: Readonly<{ signal: AbortSignal; accept(wire: string): void; relays: readonly string[]; device: string;
  authenticate(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult>;
  open(wire: string): DeviceSetupIndexPart | null }>) => Promise<void>;
export type DeviceSetupTargetCollectionResult = Readonly<{ kind: 'waiting'; received: 0 }>
  | Readonly<{ kind: 'stored'; received: number; added: number }>;
export class DeviceSetupTargetCollectionHeld extends Error {
  constructor(readonly cause: unknown, readonly knownAdded: number | null, readonly nativeStarted = false) { super('Device setup input collection is held'); }
}
class InvalidTargetCollection extends Error {
  constructor(readonly reason: 'invalid-context' | 'invalid-input' | 'scope-too-large' | 'retired') { super('Device setup input collection: ' + reason); }
}
function held(reason: InvalidTargetCollection['reason']): never { throw new InvalidTargetCollection(reason); }

/** Inert bounded input collection, not transport activation or peer completeness.
 * No native profile/Store/key writer is acquired while awaiting collect(). Only
 * after its actual physical terminal does the fixed native owner independently
 * authenticate/persist the COMPLETE image. Unproved partial input is RAM only.
 * Every duplicate occurrence consumes the same original count/UTF8 budget.
 * Caught callback failures poison the invocation; no favorable subset/restart.
 * Actual admitted collection/native work drains through cancellation and late
 * durable writes stay known. No injected decoder/proof/backend enters admission. */
export async function collectDeviceSetupTargetInput(ports: DeviceSetupTargetCollectionPorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }): Promise<DeviceSetupTargetCollectionResult> {
  let failed = false, failure: unknown, active = true, accepting = true, knownAdded: number | null = null, nativeStarted = false;
  let scope: OpeningScope | null = null, result: DeviceSetupTargetCollectionResult | null = null;
  const wires: string[] = []; let bytes = 0;
  const latch = (error: unknown): unknown => {
    if (!failed) {
      failed = true; failure = error;
      // Ask the producer to stop immediately, including when it catches accept's
      // error. Its actual promise still owns retirement; abort cannot erase it.
      try { scope?.cancel(); } catch { /* preserve the first actual failure */ }
    }
    return failure;
  };
  const current = (): void => {
    if (failed) throw failure;
    try { control.scope.check(); control.check(); control.scope.check(); scope?.check(); if (!active) held('retired'); }
    catch (error) { throw latch(error); }
  };
  const accept = (wire: string): void => {
    try {
      if (!accepting) held('retired'); current();
      if (typeof wire !== 'string' || !wire.length) held('invalid-input');
      if (wires.length >= 16384 || wire.length > 1024 * 1024) held('scope-too-large');
      const size = wireBytes(wire); current();
      if (size > 1024 * 1024 || size > DEVICE_SETUP_OPEN_MAX_BYTES - bytes) held('scope-too-large');
      bytes += size; wires.push(wire); current();
    } catch (error) { throw latch(error); }
  };
  try {
    current(); if (typeof profile !== 'string' || !HEX32.test(profile) || typeof reservation !== 'string' || !HEX32.test(reservation)) held('invalid-context');
    scope = new OpeningScope(control.scope.signal); current();
    // Capture fixed native port references before any untrusted input provider.
    // The provider only receives accept/signal, never these ports or key bytes.
    const db = ports.db; current(); const factory = ports.factory; current(); const strings = ports.strings; current();
    const locks = ports.locks; current(); const clock = ports.clock; current();
    const native = Object.freeze({ db, factory, strings, locks, clock });
    // wait() reserves physical dispatch BEFORE provider lookup. Logical abort
    // may reject promptly, but finally awaits retired() before returning/release.
    await scope.wait(() => {
      current(); const collect = ports.collect; current(); if (typeof collect !== 'function') held('invalid-context');
      const pending = collect.call(undefined, Object.freeze({ signal: scope!.signal, profile, reservation, accept }));
      return Promise.resolve(pending).then(() => { accepting = false; current(); }, error => { accepting = false; throw latch(error); });
    });
    accepting = false; current();
    if (!wires.length) result = Object.freeze({ kind: 'waiting' as const, received: 0 as const });
    else {
      const batch = captureDeviceSetupIngressBatch(wires, current); current();
      try {
        nativeStarted = true;
        const stored = await receiveDeviceSetupTargetBatch(native, profile, reservation, batch.wires, { scope, check: current });
        knownAdded = stored.added; current(); result = Object.freeze({ kind: 'stored' as const, received: batch.wires.length, added: stored.added });
      } catch (error) {
        if (error instanceof DeviceSetupTargetIngressHeld) { knownAdded = error.knownAdded; throw error.cause; }
        throw error;
      }
    }
    current();
  } catch (error) { latch(error); }
  finally {
    accepting = false;
    try { scope?.cancel(); } catch (error) { latch(error); }
    try { await scope?.retired(); } catch (error) { latch(error); }
    wires.length = 0; active = false;
  }
  if (!failed) { try { control.scope.check(); control.check(); control.scope.check(); } catch (error) { latch(error); } }
  if (failed) throw new DeviceSetupTargetCollectionHeld(failure, knownAdded, nativeStarted);
  if (!result) throw new DeviceSetupTargetCollectionHeld(new InvalidTargetCollection('retired'), knownAdded, nativeStarted);
  return result;
}
