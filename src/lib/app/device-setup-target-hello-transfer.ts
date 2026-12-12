import { HEX32 } from '../core/bytes';
import { OpeningScope, openingAborted } from '../core/opening';
import type { RelayAuthResult } from '../core/sync/device-auth';
import { readDeviceSetupTargetHello, type DeviceSetupTargetHelloPorts } from './device-setup-target-hello';

export interface DeviceSetupTargetHelloTransferPorts extends DeviceSetupTargetHelloPorts {
  /** Root-owned inert adapter. Its actual promise includes ALL dispatched I/O
   * and physical cleanup, even after cancellation. No ACK/readiness authority.
   * `profile`/`reservation` name the pending set-up only so the adapter can answer a relay's AUTH with the new device's own key (02 §3, M4 task 6). */
  send(this: void, input: Readonly<{ wire: string; relays: readonly string[]; signal: AbortSignal; profile: string; reservation: string }>): Promise<void>;
}
/** The composition's hello send (M4 task 6): `authenticate` answers a relay's AUTH with the new device's own fresh key, never an identity key. */
export type DeviceSetupHelloSend = (this: void, input: Readonly<{ wire: string; relays: readonly string[]; signal: AbortSignal;
  authenticate(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult> }>) => Promise<void>;
export interface DeviceSetupTargetHelloTransferKnown {
  readonly dispatched: boolean; readonly settled: boolean; readonly fulfilled: boolean;
}
export class DeviceSetupTargetHelloTransferHeld extends Error {
  constructor(readonly cause: unknown, readonly known: Readonly<DeviceSetupTargetHelloTransferKnown>) { super('Device setup hello transfer is held'); }
}
export type DeviceSetupTargetHelloTransferResult =
  | Readonly<{ kind: 'finished'; delivery: 'unverified'; profile: string; reservation: string; device: string; source: string }>
  | Readonly<{ kind: 'refused'; reason: 'closed' | 'busy' | 'held' }>;
type Options = { profile: string; reservation: string; signal?: AbortSignal };
const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
let occupied: object | null = null;

/** Finite inert application owner; construction never starts I/O. Every attempt
 * freshly reads the original native hello, retires ALL writers before physical
 * I/O, then independently proves the same current original image/context. No
 * native writer or proof lease spans I/O. It writes no queue/receipt or ordinary
 * state. A fulfilled transport promise is only local completion, never peer ACK,
 * installation/completeness or readiness. Root must separately own/retire this
 * controller before any later production transport attachment is enabled. */
export function createDeviceSetupTargetHelloTransfer(ports: DeviceSetupTargetHelloTransferPorts) {
  let closed = false, running: Promise<DeviceSetupTargetHelloTransferResult> | null = null, scope: OpeningScope | null = null;
  let closing: Promise<void> | null = null, cleanupFailed = false, cleanupFailure: unknown;
  let phase: 'idle' | 'reading' | 'sending' | 'checking' | 'held' | 'closing' | 'closed' = 'idle';
  let known: Readonly<DeviceSetupTargetHelloTransferKnown> = Object.freeze({ dispatched: false, settled: false, fulfilled: false });
  const cleanupHold = (error: unknown): void => { if (!cleanupFailed) { cleanupFailed = true; cleanupFailure = error; } };
  function send(options: Options): Promise<DeviceSetupTargetHelloTransferResult> {
    if (closed) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'closed' }));
    if (running || occupied) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'busy' }));
    if (cleanupFailed) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'held' }));
    const owner = {}; occupied = owner; const owned = new OpeningScope(); scope = owned;
    known = Object.freeze({ dispatched: false, settled: false, fulfilled: false });
    let signal: AbortSignal | undefined, clockCheck: (() => void) | null = null;
    const post = (): void => { if (cleanupFailed) throw cleanupFailure; if (closed || signal !== undefined && aborted.call(signal)) throw openingAborted(); };
    const check = (): void => { owned.check(); post(); if (occupied !== owner) throw openingAborted(); clockCheck?.(); owned.check(); post(); };
    const stop = (): void => { if (signal !== undefined && aborted.call(signal)) owned.cancel(); };
    const body = Promise.resolve().then(async (): Promise<DeviceSetupTargetHelloTransferResult> => {
      let failed = false, failure: unknown, result: DeviceSetupTargetHelloTransferResult | null = null;
      const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
      try {
        check(); if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Invalid hello transfer options');
        const names = Reflect.ownKeys(options); check();
        if (names.some(name => name !== 'profile' && name !== 'reservation' && name !== 'signal')) throw new TypeError('Invalid hello transfer options');
        const profile = options.profile; check(); const reservation = options.reservation; check();
        if (typeof profile !== 'string' || !HEX32.test(profile) || typeof reservation !== 'string' || !HEX32.test(reservation)) throw new TypeError('Invalid hello transfer reference');
        signal = options.signal; check(); if (signal !== undefined) add.call(signal, 'abort', stop, { once: true }); check();
        const db = ports.db; check(); const factory = ports.factory; check(); const strings = ports.strings; check();
        const locks = ports.locks; check(); const clock = ports.clock; check(); const dispatch = ports.send; check();
        if (typeof dispatch !== 'function') throw new TypeError('Hello transport unavailable');
        let lastTime: number | null = null;
        clockCheck = () => {
          owned.check(); post(); const now = clock.nowSeconds; owned.check(); post(); const value = now.call(clock); owned.check(); post();
          if (!Number.isSafeInteger(value) || value < 0 || lastTime !== null && value < lastTime) throw new TypeError('Hello transfer clock rollback');
          lastTime = value;
        };
        check(); const native = Object.freeze({ db, factory, strings, locks, clock });
        phase = 'reading'; const first = await readDeviceSetupTargetHello(native, profile, reservation, { scope: owned, check }); check();
        phase = 'sending'; const input = Object.freeze({ wire: first.wire, relays: Object.freeze([...first.relays]), signal: owned.signal, profile: first.profile, reservation: first.reservation }); check();
        // This conservative local fact is published before a synchronous throw
        // or reentrant cancellation can obscure a possibly dispatched effect.
        known = Object.freeze({ dispatched: true, settled: false, fulfilled: false });
        try { await dispatch.call(undefined, input); known = Object.freeze({ ...known, fulfilled: true }); }
        finally { known = Object.freeze({ ...known, settled: true }); }
        check(); phase = 'checking'; const after = await readDeviceSetupTargetHello(native, profile, reservation, { scope: owned, check }); check();
        const same = (['kind', 'profile', 'reservation', 'device', 'source', 'wire'] as const).every(key => first[key] === after[key]) && first.relays.join('\n') === after.relays.join('\n');
        if (!same) throw new TypeError('Original hello changed during transport');
        result = Object.freeze({ kind: 'finished', delivery: 'unverified', profile, reservation, device: first.device, source: first.source });
      } catch (error) { latch(error); }
      finally {
        try { if (signal !== undefined) remove.call(signal, 'abort', stop); } catch (error) { cleanupHold(error); latch(error); }
        try { owned.cancel(); await owned.retired(); } catch (error) { cleanupHold(error); latch(error); }
        if (scope === owned) scope = null; if (occupied === owner) occupied = null;
      }
      if (!failed) { try { post(); } catch (error) { latch(error); } }
      phase = closed ? 'closed' : failed ? 'held' : 'idle';
      if (failed) throw new DeviceSetupTargetHelloTransferHeld(failure, known);
      if (!result) throw new DeviceSetupTargetHelloTransferHeld(openingAborted(), known);
      return result;
    });
    const exposed = body.then(value => { try { post(); } catch (error) { phase = closed ? 'closed' : 'held'; throw new DeviceSetupTargetHelloTransferHeld(error, known); } return value; });
    running = exposed; void exposed.then(() => { if (running === exposed) running = null; }, () => { if (running === exposed) running = null; }); return exposed;
  }
  function close(): Promise<void> {
    if (closing) return closing;
    let yes!: () => void, no!: (error: unknown) => void;
    closing = new Promise<void>((resolve,reject) => { yes = resolve; no = reject; }); void closing.catch(() => {});
    closed = true; phase = running ? 'closing' : 'closed'; const actual = running;
    try { scope?.cancel(); } catch (error) { cleanupHold(error); }
    void (async () => { await actual?.then(() => {}, () => {}); phase = 'closed'; if (cleanupFailed) throw cleanupFailure; })().then(yes,no); return closing;
  }
  return Object.freeze({ get state() { return Object.freeze({ phase, known }); }, send, close });
}
