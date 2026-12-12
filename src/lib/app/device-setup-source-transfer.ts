import { HEX64 } from '../core/bytes';
import type { RelayAuthResult } from '../core/sync/device-auth';
import type { Fathom } from '../core';
import type { Clock } from '../core/ports';
import { captureDeviceSetupIngressBatch } from '../core/sync/device-setup-ingress-batch';
import type { DeviceSetupSourcePacket } from '../core/sync/device-setup-source-packet';
import { OpeningScope, openingAborted } from '../core/opening';

export interface DeviceSetupSourceTransferPorts {
  open(this: void,input: Readonly<{ signal: AbortSignal }>): Promise<Pick<Fathom,'readDeviceSetupSourcePacket' | 'close'>>;
  readonly clock: Clock;
  /** Root-owned inert adapter. Its actual promise includes ALL dispatched I/O
   * and physical cleanup, even after cancellation. No ACK/readiness authority.
   * `index` (the packet's index wraps, M4 task 6) and `relays` (the QR's) are for a relay transport; the wires alone are the packet. */
  send(this: void, input: Readonly<{ wires: readonly string[]; index: readonly string[]; relays: readonly string[]; signal: AbortSignal }>): Promise<void>;
}
/** The composition's packet send (M4 task 6): the port's input plus `authenticate`, which answers a relay's AUTH with the source device key. */
export type DeviceSetupSourceSend = (this: void, input: Readonly<{ wires: readonly string[]; index: readonly string[]; relays: readonly string[]; signal: AbortSignal;
  authenticate(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult>;
  /** Which relays took which wire so far, kept by the composition across "send again" for one delivery (the relay transport's own record). */
  delivered?: Map<string, Set<string>> }>) => Promise<void>;
export interface DeviceSetupSourceTransferKnown {
  readonly dispatched: boolean; readonly settled: boolean; readonly fulfilled: boolean;
}
export class DeviceSetupSourceTransferHeld extends Error {
  constructor(readonly cause: unknown, readonly known: Readonly<DeviceSetupSourceTransferKnown>) { super('Device setup source transfer is held'); }
}
export type DeviceSetupSourceTransferResult =
  | Readonly<{ kind: 'finished'; delivery: 'unverified'; fact: string; device: string; head: string; frontier: string; occurrences: number }>
  | Readonly<{ kind: 'refused'; reason: 'closed' | 'busy' | 'held' }>;
type Options = { fact: string; signal?: AbortSignal };
const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
let occupied: object | null = null;

/** Finite inert application owner. Each fixed owned-reader factory must include actual opening and return the
 * selected source reader with its complete physical close. This owner closes it
 * after each packet read before allowing any output I/O or public data handoff.
 * No native writer or proof lease spans actual output I/O. An independent fresh
 * read must agree with every original ciphertext occurrence after real producer
 * terminal. This grants no ACK, remote completeness, queue receipt, installation,
 * directory publication or ordinary readiness. Root integration is separate. */
export function createDeviceSetupSourceTransfer(ports: DeviceSetupSourceTransferPorts) {
  let closed = false, running: Promise<DeviceSetupSourceTransferResult> | null = null, scope: OpeningScope | null = null;
  let closing: Promise<void> | null = null, cleanupFailed = false, cleanupFailure: unknown;
  let phase: 'idle' | 'reading' | 'sending' | 'checking' | 'held' | 'closing' | 'closed' = 'idle';
  let known: Readonly<DeviceSetupSourceTransferKnown> = Object.freeze({ dispatched: false, settled: false, fulfilled: false });
  const cleanupHold = (error: unknown): void => { if (!cleanupFailed) { cleanupFailed = true; cleanupFailure = error; } };
  function send(options: Options): Promise<DeviceSetupSourceTransferResult> {
    if (closed) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'closed' }));
    if (running || occupied) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'busy' }));
    if (cleanupFailed) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'held' }));
    const owner = {}; occupied = owner; const owned = new OpeningScope(); scope = owned;
    known = Object.freeze({ dispatched: false, settled: false, fulfilled: false });
    let signal: AbortSignal | undefined, clockCheck: (() => void) | null = null;
    const post = (): void => { if (cleanupFailed) throw cleanupFailure; if (closed || signal !== undefined && aborted.call(signal)) throw openingAborted(); };
    const check = (): void => { owned.check(); post(); if (occupied !== owner) throw openingAborted(); clockCheck?.(); owned.check(); post(); };
    const stop = (): void => { if (signal !== undefined && aborted.call(signal)) owned.cancel(); };
    const body = Promise.resolve().then(async (): Promise<DeviceSetupSourceTransferResult> => {
      let failed = false, failure: unknown, result: DeviceSetupSourceTransferResult | null = null;
      const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
      try {
        check(); if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Invalid source transfer options');
        const names = Reflect.ownKeys(options); check();
        if (names.some(name => name !== 'fact' && name !== 'signal')) throw new TypeError('Invalid source transfer options');
        const fact = options.fact; check();
        if (typeof fact !== 'string' || !HEX64.test(fact)) throw new TypeError('Invalid source transfer reference');
        signal = options.signal; check(); if (signal !== undefined) add.call(signal, 'abort', stop, { once: true }); check();
        const open = ports.open; check(); const clock = ports.clock; check(); const dispatch = ports.send; check();
        if (typeof dispatch !== 'function' || typeof open !== 'function') throw new TypeError('Source transfer owner unavailable');
        let lastTime: number | null = null;
        clockCheck = () => {
          owned.check(); post(); const now = clock.nowSeconds; owned.check(); post(); const value = now.call(clock); owned.check(); post();
          if (!Number.isSafeInteger(value) || value < 0 || lastTime !== null && value < lastTime) throw new TypeError('Source transfer clock rollback');
          lastTime = value;
        };
        const fresh = async (): Promise<Readonly<DeviceSetupSourcePacket>> => {
          let reader: Pick<Fathom,'readDeviceSetupSourcePacket' | 'close'> | null = null;
          let failed = false, failure: unknown, packet: Readonly<DeviceSetupSourcePacket> | null = null;
          const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
          try {
            check(); reader = await open.call(undefined,Object.freeze({ signal: owned.signal })); check();
            const read = reader.readDeviceSetupSourcePacket; check(); if (typeof read !== 'function') throw new TypeError('Source packet reader unavailable');
            const value = await read.call(reader,fact,{ signal: owned.signal }); check();
            if (value.kind !== 'packet') throw value;
            const selectedFact = value.fact; check(); const device = value.device; check();
            const head = value.head; check(); const frontier = value.frontier; check();
            if (selectedFact !== fact || !HEX64.test(device) || !HEX64.test(head) || !HEX64.test(frontier)) throw new TypeError('Invalid current source packet context');
            const batch = captureDeviceSetupIngressBatch(value.wires,check); check();
            const relays = value.relays, index = value.index ?? []; check();
            if (!Array.isArray(relays) || relays.some(relay => typeof relay !== 'string') || !Array.isArray(index) || index.some(wire => typeof wire !== 'string')) throw new TypeError('Invalid current source packet context');
            packet = Object.freeze({ kind: 'packet',fact,device,head,frontier,wires: batch.wires,relays: Object.freeze([...relays]),index: Object.freeze([...index]) });
          } catch (error) { latch(error); }
          finally {
            // An actual Core retains its profile-writer lease after packet().
            // Retire the complete reader, even a late factory result, BEFORE
            // ciphertext crosses the physical output boundary.
            if (reader) { try { const close = reader.close; await close.call(reader); } catch (error) { cleanupHold(error); latch(error); } }
          }
          if (failed) throw failure; check(); if (!packet) throw openingAborted(); return packet;
        };
        check(); phase = 'reading'; const first = await fresh(); check();
        phase = 'sending'; const input = Object.freeze({ wires: first.wires, index: first.index ?? Object.freeze([]), relays: first.relays, signal: owned.signal }); check();
        // This conservative local fact is published before a synchronous throw
        // or reentrant cancellation can obscure a possibly dispatched effect.
        known = Object.freeze({ dispatched: true, settled: false, fulfilled: false });
        try { await dispatch.call(undefined, input); known = Object.freeze({ ...known, fulfilled: true }); }
        finally { known = Object.freeze({ ...known, settled: true }); }
        check(); phase = 'checking'; const after = await fresh(); check();
        // The index is signed afresh on each read (its wraps differ); its ids follow from the wires, which must be the same.
        const same = (['fact','device','head','frontier'] as const).every(key => first[key] === after[key]) && first.relays.join('\n') === after.relays.join('\n')
          && first.wires.length === after.wires.length && first.wires.every((wire,index) => wire === after.wires[index]);
        if (!same) throw new TypeError('Current source packet changed during transport');
        result = Object.freeze({ kind: 'finished',delivery: 'unverified',fact,device: first.device,head: first.head,frontier: first.frontier,occurrences: first.wires.length });
      } catch (error) { latch(error); }
      finally {
        try { if (signal !== undefined) remove.call(signal, 'abort', stop); } catch (error) { cleanupHold(error); latch(error); }
        try { owned.cancel(); await owned.retired(); } catch (error) { cleanupHold(error); latch(error); }
        if (scope === owned) scope = null; if (occupied === owner) occupied = null;
      }
      if (!failed) { try { post(); } catch (error) { latch(error); } }
      phase = closed ? 'closed' : failed ? 'held' : 'idle';
      if (failed) throw new DeviceSetupSourceTransferHeld(failure, known);
      if (!result) throw new DeviceSetupSourceTransferHeld(openingAborted(), known);
      return result;
    });
    const exposed = body.then(value => { try { post(); } catch (error) { phase = closed ? 'closed' : 'held'; throw new DeviceSetupSourceTransferHeld(error, known); } return value; });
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
  // `latched` is read-only: a cleanup that failed, or a hold of the key read that was refused (the reader reports it as unproved, and its close throws it), is kept for good. Every later Send is
  // refused `held` and the close rejects with it, so the caller (which cannot clear it) can tell a Send that would only be refused from one that can work.
  return Object.freeze({ get state() { return Object.freeze({ phase, known, latched: cleanupFailed }); }, send, close });
}
