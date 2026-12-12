import type { DeviceSetupTargetCollectionPorts } from '../../app/device-setup-target-collection';
import type { DeviceSetupTargetInputResult, DeviceSetupTargetInputKnown } from '../../app/device-setup-target-input';
import type { DeviceSetupTargetHelloTransferPorts, DeviceSetupTargetHelloTransferResult, DeviceSetupTargetHelloTransferKnown } from '../../app/device-setup-target-hello-transfer';
import type { DeviceSetupTargetInitResult, DeviceSetupTargetPorts, KnownDeviceSetupTargetPending, DeviceSetupTargetDialogue, DeviceSetupTargetDialogueResult } from '../../app/device-setup-target';
import type { DeviceSetupTargetResumePorts } from '../../app/device-setup-target-resume';
import type { DeviceSetupTargetHello, DeviceSetupTargetHelloPorts } from '../../app/device-setup-target-hello';
import { HEX32 } from '../../core/bytes';
import { OpeningScope, openingAborted } from '../../core/opening';
import { encodeDeviceSetupQr } from '../../core/sync/device-setup-qr';
import { keychainDidNotAnswer } from '../../core/sync/device-setup-failure';

// Camera and cold continuation share one physical operation lane in this realm.
// Ordinary setup/open/re-key and product routes still require lifecycle joining.
let active: object | null = null;
const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
export interface CameraTargetState {
  readonly phase: 'idle' | 'camera' | 'sign-in' | 'pending' | 'held' | 'receiving' | 'closing' | 'closed';
  readonly uri: string | null;
  readonly pending: KnownDeviceSetupTargetPending | null;
  readonly dialogue: DeviceSetupTargetDialogue | null;
  readonly error: unknown;
  readonly input?: Readonly<{ known: Readonly<DeviceSetupTargetInputKnown>; result: DeviceSetupTargetInputResult | null }>;
}
/** `onUnusableCode`: a QR that is not an adult set-up code came into view; the scan carries on (the camera owner's contract). */
type CameraOptions = { video: HTMLVideoElement; signal?: AbortSignal; onUnusableCode?: () => void };
type ContinueOptions = { profile: string; reservation: string; signal?: AbortSignal };
type HelloOptions = { signal?: AbortSignal };
export type DeviceSetupTargetHelloReadResult = Readonly<DeviceSetupTargetHello> | { readonly kind: 'refused'; readonly reason: 'cancelled' | 'busy' | 'not-ready' };
export type DeviceSetupTargetHelloTransferCommandResult = DeviceSetupTargetHelloTransferResult | { readonly kind: 'refused'; readonly reason: 'cancelled' | 'not-ready' };
export type DeviceSetupTargetInputCommandResult = DeviceSetupTargetInputResult | { readonly kind: 'refused'; readonly reason: 'cancelled' | 'not-ready' };
type InputLoader = () => Promise<DeviceSetupTargetCollectionPorts>;
type TransferLoader = () => Promise<DeviceSetupTargetHelloTransferPorts>;
type HelloLoader = () => Promise<DeviceSetupTargetHelloPorts>;
type Command = ({ kind: 'camera'; load(): Promise<DeviceSetupTargetPorts> } | { kind: 'continue'; load(profile: string): Promise<DeviceSetupTargetResumePorts> }) & { hello?: HelloLoader; transfer?: TransferLoader; input?: InputLoader };

/** No raw payload, caller identity/key, check words or URI callback is accepted. */
export function createDeviceSetupCameraTarget(loadPorts: () => Promise<DeviceSetupTargetPorts>, loadHello?: HelloLoader, loadTransfer?: TransferLoader, loadInput?: InputLoader) {
  const controller = targetController({ kind: 'camera', load: loadPorts, hello: loadHello, transfer: loadTransfer, input: loadInput });
  return Object.freeze({ get state() { return controller.state; }, start: (options: CameraOptions) => controller.run(options), hello: controller.hello, transferHello: controller.transferHello, receive: controller.receive, get inputAvailable() { return loadInput !== undefined; }, get stuck() { return controller.stuck; }, close: controller.close });
}
/** Reconstruct only this actual marked pending target; no camera/pairing fallback. */
export function createDeviceSetupTargetContinuation(loadPorts: (profile: string) => Promise<DeviceSetupTargetResumePorts>, loadHello?: HelloLoader, loadTransfer?: TransferLoader, loadInput?: InputLoader) {
  const controller = targetController({ kind: 'continue', load: loadPorts, hello: loadHello, transfer: loadTransfer, input: loadInput });
  return Object.freeze({ get state() { return controller.state; }, resume: (options: ContinueOptions) => controller.run(options), hello: controller.hello, transferHello: controller.transferHello, receive: controller.receive, get inputAvailable() { return loadInput !== undefined; }, get stuck() { return controller.stuck; }, close: controller.close });
}
function targetController(command: Command) {
  let state = $state.raw<CameraTargetState>(Object.freeze({ phase: 'idle', uri: null, pending: null, dialogue: null, error: null }));
  let closed = false, scope: OpeningScope | null = null, running: Promise<unknown> | null = null;
  let known: KnownDeviceSetupTargetPending | null = null;
  const holdKnown = (reason: 'cancelled' | 'storage-error' | 'keychain'): KnownDeviceSetupTargetPending => {
    known = Object.freeze({ ...known!, held: known!.held ?? reason }); return known;
  };
  let closing: Promise<void> | null = null, cleanupFailed = false, cleanupFailure: unknown;
  const cleanupHold = (error: unknown): void => { if (!cleanupFailed) { cleanupFailed = true; cleanupFailure = error; } };
  function hello(options: HelloOptions = {}): Promise<DeviceSetupTargetHelloReadResult> {
    if (closed) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'cancelled' }));
    if (active || running) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'busy' }));
    if (cleanupFailed) return Promise.reject(cleanupFailure);
    if (!known || !command.hello) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'not-ready' }));
    const pendingKnown = known, owner = {}; active = owner; const owned = new OpeningScope(); scope = owned;
    let signal: AbortSignal | undefined;
    const aborted = (): boolean => signal !== undefined && signalAborted.call(signal);
    const check = (): void => { owned.check(); if (closed || active !== owner) throw openingAborted(); };
    const stop = (): void => { if (aborted()) owned.cancel(); };
    const actual = Promise.resolve().then(async (): Promise<DeviceSetupTargetHelloReadResult> => {
      let failed = false, failure: unknown, result: Readonly<DeviceSetupTargetHello> | null = null;
      const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
      try {
        check(); const held = pendingKnown.held; check(); const store = pendingKnown.store; check(); const staged = pendingKnown.hello; check();
        if (held !== null || store !== 'claimed' || staged !== 'staged') throw new TypeError('Target hello is not ready');
        const profile = pendingKnown.profile; check(); const reservation = pendingKnown.reservation; check();
        if (!HEX32.test(profile) || !HEX32.test(reservation)) throw new TypeError('Invalid actual pending hello reference');
        if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Invalid hello options');
        const keys = Reflect.ownKeys(options); check(); if (keys.length > 1 || keys.some(key => key !== 'signal')) throw new TypeError('Invalid hello options');
        signal = options.signal; check(); if (aborted()) owned.cancel();
        if (signal !== undefined) add.call(signal, 'abort', stop, { once: true }); check();
        const load = command.hello; check(); if (typeof load !== 'function') throw new TypeError('Hello reader unavailable');
        const ports = await load(); check(); const kernel = await import('../../app/device-setup-target-hello'); check();
        const read = kernel.readDeviceSetupTargetHello; check(); result = await read(ports, profile, reservation, { scope: owned, check }); check();
        if (result.profile !== profile || result.reservation !== reservation) throw new TypeError('Hello context changed');
      } catch (error) { latch(error); }
      finally {
        try { if (signal !== undefined) remove.call(signal, 'abort', stop); } catch (error) { cleanupHold(error); latch(error); }
        try { owned.cancel(); } catch (error) { cleanupHold(error); latch(error); }
        // The surrounding actual kernel promise includes all native readers,
        // key I/O and release. Logical cancellation cannot detach that body.
        if (active === owner) active = null; if (scope === owned) scope = null;
      }
      state = Object.freeze({ ...state, phase: closed ? 'closed' : failed ? 'held' : 'pending', dialogue: closed || failed ? null : state.dialogue, error: failed ? failure : null });
      if (failed) throw failure;
      // This is data, never the durable pending receipt. Check after caller
      // listener cleanup and again at the public promise handoff.
      if (closed || aborted()) throw openingAborted(); if (!result) throw openingAborted(); return result;
    });
    const exposed = actual.then(value => { if (closed || aborted()) throw openingAborted(); return value; });
    running = exposed; void exposed.then(() => { if (running === exposed) running = null; }, () => { if (running === exposed) running = null; }); return exposed;
  }
  function transferHello(options: HelloOptions = {}): Promise<DeviceSetupTargetHelloTransferCommandResult> {
    if (closed) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'cancelled' }));
    if (active || running) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'busy' }));
    if (cleanupFailed) return Promise.reject(cleanupFailure);
    if (!known || !command.transfer) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'not-ready' }));
    const pendingKnown = known, owner = {}; active = owner; const owned = new OpeningScope(); scope = owned;
    let signal: AbortSignal | undefined, effect: Readonly<DeviceSetupTargetHelloTransferKnown> | null = null;
    let Held: typeof import('../../app/device-setup-target-hello-transfer').DeviceSetupTargetHelloTransferHeld | null = null;
    const aborted = (): boolean => signal !== undefined && signalAborted.call(signal);
    const check = (): void => { owned.check(); if (closed || active !== owner) throw openingAborted(); };
    const stop = (): void => { if (aborted()) owned.cancel(); };
    const classify = (cause: unknown): unknown => Held && effect?.dispatched && !(cause instanceof Held) ? new Held(cause,effect) : cause;
    const actual = Promise.resolve().then(async (): Promise<DeviceSetupTargetHelloTransferCommandResult> => {
      let failed = false, failure: unknown, result: DeviceSetupTargetHelloTransferCommandResult | null = null;
      let child: ReturnType<typeof import('../../app/device-setup-target-hello-transfer').createDeviceSetupTargetHelloTransfer> | null = null;
      const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
      try {
        check(); const held = pendingKnown.held; check(); const store = pendingKnown.store; check(); const staged = pendingKnown.hello; check();
        if (held !== null || store !== 'claimed' || staged !== 'staged') throw new TypeError('Target hello is not ready');
        const profile = pendingKnown.profile; check(); const reservation = pendingKnown.reservation; check();
        if (!HEX32.test(profile) || !HEX32.test(reservation)) throw new TypeError('Invalid actual pending hello reference');
        if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Invalid hello transfer options');
        const keys = Reflect.ownKeys(options); check(); if (keys.length > 1 || keys.some(key => key !== 'signal')) throw new TypeError('Invalid hello transfer options');
        signal = options.signal; check(); if (aborted()) owned.cancel();
        if (signal !== undefined) add.call(signal,'abort',stop,{ once: true }); check();
        const load = command.transfer; check(); if (typeof load !== 'function') throw new TypeError('Hello transfer unavailable');
        const ports = await load(); check(); const kernel = await import('../../app/device-setup-target-hello-transfer'); check(); Held = kernel.DeviceSetupTargetHelloTransferHeld;
        child = kernel.createDeviceSetupTargetHelloTransfer(ports); check();
        result = await child.send({ profile,reservation,signal: owned.signal }); effect = child.state.known; check();
        if (result.kind === 'finished' && (result.profile !== profile || result.reservation !== reservation)) throw new TypeError('Hello transfer context changed');
      } catch (error) { latch(error); }
      finally {
        if (child) {
          effect = child.state.known;
          try { await child.close(); } catch (error) { cleanupHold(error); latch(error); }
        }
        try { if (signal !== undefined) remove.call(signal,'abort',stop); } catch (error) { cleanupHold(error); latch(error); }
        try { owned.cancel(); await owned.retired(); } catch (error) { cleanupHold(error); latch(error); }
        if (active === owner) active = null; if (scope === owned) scope = null;
      }
      if (!failed && (closed || aborted())) latch(openingAborted());
      const error = failed ? classify(failure) : null;
      // A failed send keeps the words on screen (the hello and its words are unchanged), so the person can send it again (M4 task 6).
      state = Object.freeze({ ...state,phase: closed ? 'closed' : failed ? 'held' : 'pending',dialogue: closed ? null : state.dialogue,error });
      if (failed) throw error; if (!result) throw openingAborted(); return result;
    });
    const exposed = actual.then(value => { if (closed || aborted()) throw classify(openingAborted()); return value; });
    running = exposed; void exposed.then(() => { if (running === exposed) running = null; },() => { if (running === exposed) running = null; }); return exposed;
  }
  function receive(options: HelloOptions = {}): Promise<DeviceSetupTargetInputCommandResult> {
    if (closed) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'cancelled' }));
    if (active || running) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'busy' }));
    if (cleanupFailed) return Promise.reject(cleanupFailure);
    if (!known || !command.input || known.held !== null || known.store !== 'claimed' || known.hello !== 'staged') return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'not-ready' }));
    const selected = known, token = {}, owned = new OpeningScope(); active = token; scope = owned;
    let signal: AbortSignal | undefined, listening = false;
    const post = (): void => { if (closed || signal !== undefined && signalAborted.call(signal)) throw openingAborted(); if (cleanupFailed) throw cleanupFailure; };
    const check = (): void => { owned.check(); post(); if (active !== token) throw openingAborted(); };
    const stop = (): void => { if (signal !== undefined && signalAborted.call(signal)) owned.cancel(); };
    let Held: typeof import('../../app/device-setup-target-input').DeviceSetupTargetInputHeld | null = null;
    const classify = (cause: unknown): unknown => Held && !(cause instanceof Held) && state.input ? new Held(cause, state.input.known) : cause;
    const body = Promise.resolve().then(async (): Promise<DeviceSetupTargetInputCommandResult> => {
      let child: ReturnType<typeof import('../../app/device-setup-target-input').createDeviceSetupTargetInput> | null = null;
      let failed = false, failure: unknown, result: DeviceSetupTargetInputResult | null = null;
      const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
      try {
        check(); state = Object.freeze({ ...state, phase: 'receiving', uri: null, dialogue: null, error: null, input: Object.freeze({ known: Object.freeze({ added: null, nativeStarted: false }), result: null }) }); check();
        if (!options || typeof options !== 'object' || Array.isArray(options) || Reflect.ownKeys(options).some(name => name !== 'signal')) throw new TypeError('Invalid target input options');
        signal = options.signal; check(); if (signal !== undefined) { signalAborted.call(signal); add.call(signal, 'abort', stop, { once: true }); listening = true; stop(); } check();
        const fixed = await command.input!(); check(); const kernel = await import('../../app/device-setup-target-input'); check(); Held = kernel.DeviceSetupTargetInputHeld;
        child = kernel.createDeviceSetupTargetInput(fixed, { profile: selected.profile, reservation: selected.reservation }); check();
        try { result = await child.receive({ signal: owned.signal }); }
        finally { state = Object.freeze({ ...state, input: Object.freeze({ known: child.state.known, result: null }) }); }
        check();
      } catch (error) { latch(error); }
      finally {
        if (child) {
          state = Object.freeze({ ...state, input: Object.freeze({ known: child.state.known, result: null }) });
          try { await child.close(); } catch (error) { cleanupHold(error); latch(error); }
        }
        try { if (listening) remove.call(signal, 'abort', stop); } catch (error) { cleanupHold(error); latch(error); }
        try { owned.cancel(); await owned.retired(); } catch (error) { cleanupHold(error); latch(error); }
        if (scope === owned) scope = null; if (active === token) active = null;
      }
      if (!failed) { try { post(); } catch (error) { latch(error); } }
      if (failed) { const error = classify(failure); state = Object.freeze({ ...state, phase: closed ? 'closing' : 'held', uri: null, dialogue: null, error }); throw error; }
      if (!result) throw openingAborted();
      state = Object.freeze({ ...state, phase: result.kind === 'refused' ? 'held' : 'pending', input: Object.freeze({ known: state.input!.known, result }), error: null }); return result;
    });
    const exposed = body.then(value => {
      try { post(); return value; } catch (cause) { const error = classify(cause); state = Object.freeze({ ...state, phase: closed ? 'closing' : 'held', uri: null, dialogue: null, input: Object.freeze({ known: state.input!.known, result: null }), error }); throw error; }
    });
    running = exposed; void exposed.then(() => { if (running === exposed) running = null; }, () => { if (running === exposed) running = null; }); return exposed;
  }
  function close(): Promise<void> {
    if (closing) return closing;
    let yes!: () => void, no!: (error: unknown) => void;
    closing = new Promise<void>((resolve, reject) => { yes = resolve; no = reject; }); void closing.catch(() => {});
    closed = true; state = Object.freeze({ ...state, phase: running ? 'closing' : 'closed', uri: null, dialogue: null, ...(state.input ? { input: Object.freeze({ known: state.input.known, result: null }) } : {}) });
    const pending = running;
    try { scope?.cancel(); } catch (error) { cleanupHold(error); }
    void (async () => {
      await pending?.then(() => {}, () => {});
      state = Object.freeze({ ...state, phase: 'closed', uri: null, dialogue: null, pending: known, ...(state.input ? { input: Object.freeze({ known: state.input.known, result: null }) } : {}) });
      if (cleanupFailed) throw cleanupFailure;
    })().then(yes, no); return closing;
  }
  return Object.freeze({
    get state(): CameraTargetState { return state; },
    /** A cleanup failed (a Receive whose key read was refused after data came in is one), so every further command is refused and the close rejects until the page is loaded again. */
    get stuck(): boolean { return cleanupFailed; },
    run(options: CameraOptions | ContinueOptions): Promise<DeviceSetupTargetInitResult> {
      if (closed) return Promise.resolve({ kind: 'refused', reason: 'cancelled' });
      if (active || running) return Promise.resolve({ kind: 'refused', reason: 'busy' });
      if (cleanupFailed) return Promise.reject(cleanupFailure);
      if (known) return Promise.resolve({ kind: 'refused', reason: 'busy' });
      const owner = {}; active = owner;
      const owned = new OpeningScope(); scope = owned;
      let signal: AbortSignal | undefined, publication: DeviceSetupTargetDialogue | null = null, onUnusableCode: (() => void) | undefined;
      const aborted = (): boolean => signal !== undefined && signalAborted.call(signal);
      const check = (): void => { owned.check(); if (closed || active !== owner) throw openingAborted(); };
      const stop = (): void => { if (aborted()) owned.cancel(); };
      const actual = Promise.resolve().then(async (): Promise<DeviceSetupTargetInitResult> => {
        let failed = false, failure: unknown, result: DeviceSetupTargetInitResult | null = null, dialogue: DeviceSetupTargetDialogue | null = null;
        const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
        try {
          check(); let video: HTMLVideoElement | undefined, profile = '', reservation = '';
          if (command.kind === 'camera') { video = (options as CameraOptions).video; check(); const listener = (options as CameraOptions).onUnusableCode; check(); if (typeof listener === 'function') onUnusableCode = listener; }
          else {
            profile = (options as ContinueOptions).profile; check(); reservation = (options as ContinueOptions).reservation; check();
            if (typeof profile !== 'string' || !HEX32.test(profile) || typeof reservation !== 'string' || !HEX32.test(reservation)) throw new TypeError('Invalid pending target reference');
          }
          signal = options.signal; check();
          if (aborted()) owned.cancel();
          if (signal !== undefined) add.call(signal, 'abort', stop, { once: true }); check();
          let output: DeviceSetupTargetDialogueResult;
          if (command.kind === 'camera') {
            state = Object.freeze({ phase: 'camera', uri: null, pending: null, dialogue: null, error: null });
            const camera = await import('../../platform/browser/device-setup-camera'); check();
            const scan = await camera.captureDeviceSetupCamera({ video: video!, signal: owned.signal, ...(onUnusableCode ? { onUnusableCode } : {}) }); check();
            const qr = camera.consumeDeviceSetupCameraScan(scan); check();
            const wire = encodeDeviceSetupQr(qr, check); check();
            state = Object.freeze({ phase: 'sign-in', uri: null, pending: null, dialogue: null, error: null });
            const ports = await command.load(); check();
            const target = await import('../../app/device-setup-target'); check();
            output = await target.initializeDeviceSetupTargetDialogue(ports, wire, { scope: owned, check,
              onUri(uri) { check(); state = Object.freeze({ ...state, uri }); check(); },
            });
          } else {
            state = Object.freeze({ phase: 'sign-in', uri: null, pending: null, dialogue: null, error: null });
            const ports = await command.load(profile); check();
            const target = await import('../../app/device-setup-target-resume'); check();
            output = await target.resumeDeviceSetupTargetDialogue(ports, profile, reservation, { scope: owned, check });
          }
          result = output.result;
          // Adopt durable success before any logical or display-projection guard.
          if (result.kind === 'pending') known = result;
          check();
          if (result.kind === 'pending' && result.held === null) {
            const view = output.dialogue; check();
            if (!view || view.profile !== result.profile || view.reservation !== result.reservation) throw new TypeError('Target dialogue context changed');
            dialogue = view; check();
          }
        } catch (error) { latch(error); }
        finally {
          try { if (signal !== undefined) remove.call(signal, 'abort', stop); } catch (error) { latch(error); }
          try { owned.cancel(); } catch (error) { latch(error); }
          if (active === owner) active = null;
          scope = null;
        }
        if (known && failed) result = holdKnown(closed || aborted() ? 'cancelled' : keychainDidNotAnswer(failure) ? 'keychain' : 'storage-error');
        publication = closed || failed || known?.held !== null ? null : dialogue;
        state = Object.freeze({ phase: closed ? 'closed' : known ? 'pending' : failed || result?.kind === 'refused' ? 'held' : 'idle', uri: null, pending: known,
          dialogue: null, error: failed ? failure : result?.kind === 'refused' ? result.reason : null });
        if (known) return result!;
        if (failed) throw failure;
        return result!;
      });
      const exposed = actual.then(result => {
        if (closed || aborted()) {
          if (known) {
            const pending = holdKnown('cancelled');
            state = Object.freeze({ ...state, pending, dialogue: null, phase: closed ? 'closed' : 'pending' }); return pending;
          }
          throw openingAborted();
        }
        state = Object.freeze({ ...state, dialogue: publication });
        return result;
      });
      running = exposed;
      void exposed.then(() => { if (running === exposed) running = null; }, () => { if (running === exposed) running = null; });
      return exposed;
    },
    hello, transferHello, receive, close,
  });
}
