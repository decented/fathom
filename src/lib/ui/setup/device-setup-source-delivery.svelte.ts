import { HEX64 } from '../../core/bytes';
import { openingAborted } from '../../core/opening';
import { keychainDidNotAnswer } from '../../core/sync/device-setup-failure';
import type { MessageId } from '../t';
import { setupHeldMessage } from './device-setup-held';
import { createDeviceSetupSourceTransfer, DeviceSetupSourceTransferHeld, type DeviceSetupSourceTransferPorts, type DeviceSetupSourceTransferKnown, type DeviceSetupSourceTransferResult } from '../../app/device-setup-source-transfer';

export interface DeviceSetupSourceDeliveryState {
  readonly phase: 'idle' | 'sending' | 'finished' | 'held' | 'closing' | 'closed';
  readonly result: DeviceSetupSourceTransferResult | null;
  readonly known: Readonly<DeviceSetupSourceTransferKnown>;
  readonly error: unknown;
  /** The transfer has latched (a refused key read, or a cleanup that failed): Send would only be refused and Back could only return the same rejection. Reload is the way on. */
  readonly latched: boolean;
}
/** The send was held because a device removal (a re-root) is still being sent to the relays (`removal-pending`, 02 §3): nothing was dispatched. */
export const removalPending = (error: unknown): boolean => error instanceof DeviceSetupSourceTransferHeld && typeof error.cause === 'object' && error.cause !== null
  && (error.cause as { reason?: unknown }).reason === 'removal-pending';
/** The send was held by something from the family not read here yet (`unread-wrap`, 02 §3): nothing was dispatched, and only syncing can change it. */
export const unreadWrap = (error: unknown): boolean => error instanceof DeviceSetupSourceTransferHeld && typeof error.cause === 'object' && error.cause !== null
  && (error.cause as { reason?: unknown }).reason === 'unread-wrap';
const heldReason = (error: unknown): unknown => {
  const named = typeof error === 'string' ? error : error instanceof DeviceSetupSourceTransferHeld && typeof error.cause === 'object' && error.cause !== null ? (error.cause as { reason?: unknown }).reason
    : typeof error === 'object' && error !== null ? (error as { reason?: unknown }).reason : undefined;
  // A keychain that did not answer is no reason the core gave: the reader's hold rejects it plainly, and the transfer wraps that as the cause of its held error.
  return named ?? (keychainDidNotAnswer(error) ? 'keychain' : undefined);
};
/** The core answered `ignored`: the set-up's device has finished or been removed, so there is nothing more to send to it. */
const ended = (error: unknown): boolean => error === 'ended' || error instanceof DeviceSetupSourceTransferHeld && typeof error.cause === 'object' && error.cause !== null && (error.cause as { kind?: unknown }).kind === 'ignored';
/** What a held source says (only when nothing was dispatched and the transfer has not latched: after a dispatch the screen says the send may have gone, and offers Send; a latched transfer says `latchedMessage`). Starting the step again gives these reasons the same answer, so they don't say to. A clock that went backwards, a busy owner and a store that failed say
 * their own cause, and that starting again can help once it is dealt with; anything else says the general pause. */
export const heldMessage = (error: unknown, bound = false): MessageId => {
  if (ended(error)) return 'setup.device.source.ended';
  const reason = heldReason(error);
  return reason === 'unsupported-history' ? (bound ? 'setup.device.source.unsupportedHistoryBound' : 'setup.device.source.unsupportedHistory') : reason === 'capacity' ? 'setup.device.source.capacity' : reason === 'scope-too-large' ? 'setup.device.source.tooLarge' : reason === 'invalid-local-state' || reason === 'no-root' ? 'setup.device.source.localProblem'
    : setupHeldMessage(reason) ?? 'setup.device.held';
};
const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
/** Private Root child after complete ordinary cohort retirement. The retained
 * fact and native reader/backend are constructor authority, never UI options.
 * Every real reader/producer/close remains owned by the finite transfer. */
export function createDeviceSetupSourceDelivery(ports: DeviceSetupSourceTransferPorts, fact: string, signal: AbortSignal) {
  if (typeof fact !== 'string' || !HEX64.test(fact)) throw new TypeError('Invalid source delivery selection');
  aborted.call(signal);
  const names = Reflect.ownKeys(ports);
  if (names.length !== 3 || names.some(name => !['open', 'clock', 'send'].includes(String(name)))) throw new TypeError('Invalid source delivery composition');
  const copied: Record<string, unknown> = Object.create(null);
  for (const name of ['open', 'clock', 'send']) { const field = Object.getOwnPropertyDescriptor(ports, name); if (!field || !Object.hasOwn(field, 'value')) throw new TypeError('Invalid source delivery composition'); copied[name] = field.value; }
  if (typeof copied.open !== 'function' || typeof copied.send !== 'function' || !copied.clock || typeof copied.clock !== 'object') throw new TypeError('Invalid source delivery composition');
  const owner = createDeviceSetupSourceTransfer(Object.freeze({ open: copied.open, clock: copied.clock, send: copied.send }) as unknown as DeviceSetupSourceTransferPorts);
  let state = $state.raw<DeviceSetupSourceDeliveryState>(Object.freeze({ phase: 'idle', result: null, known: owner.state.known, error: null, latched: false }));
  let closed = false, running: Promise<DeviceSetupSourceTransferResult> | null = null, closing: Promise<void> | null = null;
  const stop = (): void => { if (aborted.call(signal)) void close().catch(() => {}); };
  function close(): Promise<void> {
    if (closing) return closing;
    let yes!: () => void, no!: (error: unknown) => void;
    closing = new Promise<void>((resolve, reject) => { yes = resolve; no = reject; }); void closing.catch(() => {});
    closed = true; state = Object.freeze({ ...state, phase: 'closing', result: null, known: owner.state.known });
    const pending = running;
    void (async () => {
      let failed = false, failure: unknown;
      try { await owner.close(); } catch (error) { failed = true; failure = error; }
      await pending?.then(() => {}, () => {});
      try { remove.call(signal, 'abort', stop); } catch (error) { if (!failed) { failed = true; failure = error; } }
      state = Object.freeze({ ...state, phase: 'closed', result: null, known: owner.state.known, error: failed ? failure : state.error });
      if (failed) throw failure;
    })().then(yes, no); return closing;
  }
  add.call(signal, 'abort', stop); stop();
  return Object.freeze({
    get state(): DeviceSetupSourceDeliveryState { return Object.freeze({ ...state, known: owner.state.known, latched: owner.state.latched }); },
    send(options: Readonly<{ signal?: AbortSignal }> = {}): Promise<DeviceSetupSourceTransferResult> {
      if (closed) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'closed' }));
      if (running) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'busy' }));
      state = Object.freeze({ ...state, phase: 'sending', result: null, error: null });
      let child: AbortSignal | undefined;
      const body = Promise.resolve().then(async () => {
        if (closed || aborted.call(signal)) throw openingAborted();
        if (!options || typeof options !== 'object' || Array.isArray(options) || Reflect.ownKeys(options).some(name => name !== 'signal')) throw new TypeError('Invalid source delivery options');
        child = options.signal;
        if (closed || aborted.call(signal)) throw openingAborted();
        const result = await owner.send({ fact, ...(child !== undefined ? { signal: child } : {}) });
        if (closed || aborted.call(signal)) throw new DeviceSetupSourceTransferHeld(openingAborted(), owner.state.known);
        state = Object.freeze({ phase: result.kind === 'finished' ? 'finished' : 'held', result, known: owner.state.known, error: null, latched: false });
        return result;
      }).catch((error: unknown) => { state = Object.freeze({ ...state, phase: closed ? 'closing' : 'held', result: null, known: owner.state.known, error }); throw error; });
      // State publication itself can schedule genuine cancellation before the
      // outer Promise fulfills. Fence this final handoff after every earlier
      // catch/fulfillment step, for both the lifetime and command signals.
      const actual = body.then(value => {
        if (closed || aborted.call(signal) || child !== undefined && aborted.call(child)) {
          const error = new DeviceSetupSourceTransferHeld(openingAborted(), owner.state.known);
          state = Object.freeze({ ...state, phase: closed ? 'closing' : 'held', result: null, known: owner.state.known, error }); throw error;
        }
        return value;
      });
      running = actual; void actual.then(() => { if (running === actual) running = null; }, () => { if (running === actual) running = null; }); return actual;
    },
    close,
  });
}
