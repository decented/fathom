import { HEX32 } from '../core/bytes';
import { OpeningScope, openingAborted } from '../core/opening';
import { collectDeviceSetupTargetInput, DeviceSetupTargetCollectionHeld, type DeviceSetupTargetCollectionPorts, type DeviceSetupTargetCollectionResult } from './device-setup-target-collection';

export interface DeviceSetupTargetInputReference { readonly profile: string; readonly reservation: string }
export interface DeviceSetupTargetInputKnown {
  readonly added: number | null;
  /** Actual native ingress dispatch was attempted; not cleanup or write proof. */
  readonly nativeStarted: boolean;
}
export type DeviceSetupTargetInputResult = DeviceSetupTargetCollectionResult | Readonly<{ kind: 'refused'; reason: 'closed' | 'busy' | 'held' }>;
export class DeviceSetupTargetInputHeld extends Error {
  constructor(readonly cause: unknown, readonly known: Readonly<DeviceSetupTargetInputKnown>) { super('Device setup target input is held'); }
}
const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
let occupied: object | null = null;
function own(value: unknown, names: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid target input composition');
  const keys = Reflect.ownKeys(value);
  if (keys.length !== names.length || keys.some(key => typeof key !== 'string' || !names.includes(key))) throw new TypeError('Invalid target input composition');
  const result: Record<string, unknown> = Object.create(null);
  for (const name of names) { const field = Object.getOwnPropertyDescriptor(value, name); if (!field || !Object.hasOwn(field, 'value')) throw new TypeError('Invalid target input composition'); result[name] = field.value; }
  return result;
}

/** Inert finite input owner. Native ports, actual marked reference and collector
 * are fixed constructor authority; an explicit command accepts only a signal.
 * The bounded collector owns ALL producer/native work through physical return.
 * Failed native invocation is conservatively uncertain: preserving its first
 * cause cannot certify that a separate later physical cleanup succeeded.
 * No outgoing-hello expiry, key/endpoint/decoder override, ACK or ready grant. */
export function createDeviceSetupTargetInput(ports: DeviceSetupTargetCollectionPorts, selected: DeviceSetupTargetInputReference) {
  const values = own(ports, ['db', 'factory', 'strings', 'locks', 'clock', 'collect']), reference = own(selected, ['profile', 'reservation']);
  if (typeof reference.profile !== 'string' || !HEX32.test(reference.profile) || typeof reference.reservation !== 'string' || !HEX32.test(reference.reservation) || typeof values.collect !== 'function') throw new TypeError('Invalid target input composition');
  const fixed = Object.freeze({ db: values.db, factory: values.factory, strings: values.strings, locks: values.locks, clock: values.clock, collect: values.collect }) as unknown as Readonly<DeviceSetupTargetCollectionPorts>;
  const profile = reference.profile, reservation = reference.reservation;
  let closed = false, running: Promise<DeviceSetupTargetInputResult> | null = null, scope: OpeningScope | null = null, closing: Promise<void> | null = null;
  let phase: 'idle' | 'collecting' | 'held' | 'closing' | 'closed' = 'idle';
  let known: Readonly<DeviceSetupTargetInputKnown> = Object.freeze({ added: null, nativeStarted: false });
  let cleanupFailed = false, cleanupFailure: unknown, uncertain = false, uncertainty: unknown;
  const cleanup = (error: unknown): void => { if (!cleanupFailed) { cleanupFailed = true; cleanupFailure = error; } };
  const unproved = (error: unknown): void => { if (!uncertain) { uncertain = true; uncertainty = error; } };
  function receive(options: Readonly<{ signal?: AbortSignal }> = {}): Promise<DeviceSetupTargetInputResult> {
    if (closed) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'closed' }));
    if (running || occupied) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'busy' }));
    if (cleanupFailed || uncertain) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'held' }));
    const token = {}, owned = new OpeningScope(); occupied = token; scope = owned;
    known = Object.freeze({ added: null, nativeStarted: false }); phase = 'collecting';
    let signal: AbortSignal | undefined, listening = false;
    const post = (): void => { if (closed || signal !== undefined && aborted.call(signal)) throw openingAborted(); if (cleanupFailed) throw cleanupFailure; };
    const check = (): void => { owned.check(); post(); if (occupied !== token) throw openingAborted(); };
    const stop = (): void => { if (signal !== undefined && aborted.call(signal)) owned.cancel(); };
    const body = Promise.resolve().then(async (): Promise<DeviceSetupTargetInputResult> => {
      let failed = false, failure: unknown, result: DeviceSetupTargetCollectionResult | null = null;
      const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
      try {
        check(); if (!options || typeof options !== 'object' || Array.isArray(options) || Reflect.ownKeys(options).some(name => name !== 'signal')) throw new TypeError('Invalid target input options');
        const selectedSignal = options.signal; check();
        if (selectedSignal !== undefined) { aborted.call(selectedSignal); signal = selectedSignal; add.call(signal, 'abort', stop, { once: true }); listening = true; stop(); }
        check();
        try {
          result = await collectDeviceSetupTargetInput(fixed, profile, reservation, { scope: owned, check });
          if (result.kind === 'stored') known = Object.freeze({ added: result.added, nativeStarted: true });
        } catch (error) {
          if (error instanceof DeviceSetupTargetCollectionHeld) {
            known = Object.freeze({ added: error.knownAdded, nativeStarted: error.nativeStarted });
            if (error.nativeStarted) unproved(error);
            throw error.cause;
          }
          // An unexpected failure outside the declared kernel error contract
          // cannot stand in for proof of native retirement.
          unproved(error); throw error;
        }
      } catch (error) { latch(error); }
      finally {
        try { if (listening) remove.call(signal, 'abort', stop); } catch (error) { cleanup(error); latch(error); }
        try { owned.cancel(); await owned.retired(); } catch (error) { cleanup(error); latch(error); }
        if (scope === owned) scope = null; if (occupied === token) occupied = null;
      }
      if (!failed) { try { post(); } catch (error) { latch(error); } }
      phase = closed ? 'closed' : failed ? 'held' : 'idle';
      if (failed) throw new DeviceSetupTargetInputHeld(failure, known);
      if (!result) throw new DeviceSetupTargetInputHeld(openingAborted(), known);
      return result;
    });
    const exposed = body.then(value => { try { post(); } catch (error) { phase = closed ? 'closed' : 'held'; throw new DeviceSetupTargetInputHeld(error, known); } return value; });
    running = exposed; void exposed.then(() => { if (running === exposed) running = null; }, () => { if (running === exposed) running = null; }); return exposed;
  }
  function close(): Promise<void> {
    if (closing) return closing;
    let yes!: () => void, no!: (error: unknown) => void;
    closing = new Promise<void>((resolve, reject) => { yes = resolve; no = reject; }); void closing.catch(() => {});
    closed = true; phase = running ? 'closing' : 'closed'; const actual = running;
    try { scope?.cancel(); } catch (error) { cleanup(error); }
    void (async () => {
      await actual?.then(() => {}, () => {}); phase = 'closed';
      if (cleanupFailed) throw cleanupFailure; if (uncertain) throw uncertainty;
    })().then(yes, no); return closing;
  }
  return Object.freeze({ get state() { return Object.freeze({ phase, known }); }, receive, close });
}
