import type { DeviceSetupTargetCollectionPorts } from '../../app/device-setup-target-collection';
import type { DeviceSetupTargetInputKnown, DeviceSetupTargetInputResult } from '../../app/device-setup-target-input';
import type { DeviceSetupTargetInputCommandResult } from './device-setup-target.svelte';
import type { DeviceSetupTargetHelloTransferPorts, DeviceSetupTargetHelloTransferKnown } from '../../app/device-setup-target-hello-transfer';
import type { DeviceSetupTargetHelloTransferCommandResult } from './device-setup-target.svelte';
import type { DeviceSetupTargetRoutePorts, DeviceSetupTargetRoute } from '../../app/device-setup-target-route';
import type { DeviceSetupInitialRemovalPorts, DeviceSetupInitialRemovalEffects } from '../../app/device-setup-removal-initial';
import type { DeviceSetupTargetResumePorts } from '../../app/device-setup-target-resume';
import type { DeviceSetupTargetInstallConnectedPorts } from '../../app/device-setup-target-install';
import type { DeviceSetupTargetPrepareConnectedPorts } from '../../app/device-setup-target-inspect';
import type { DeviceSetupTargetCompleteConnectedPorts } from '../../app/device-setup-target-complete';
import type { DeviceSetupTargetRetireConnectedPorts } from '../../app/device-setup-target-retire';
import type { DeviceSetupTargetInitResult } from '../../app/device-setup-target';
import type { DeviceSetupTargetHelloPorts } from '../../app/device-setup-target-hello';
import type { DeviceSetupTargetHelloReadResult } from './device-setup-target.svelte';
import { OpeningScope, openingAborted } from '../../core/opening';
import { HEX32 } from '../../core/bytes';
import { createDeviceSetupTargetContinuation } from './device-setup-target.svelte';

type Initial = ReturnType<typeof createDeviceSetupTargetContinuation>;
export interface DeviceSetupPendingPorts {
  route: DeviceSetupTargetRoutePorts; initial: DeviceSetupTargetResumePorts;
  /** Optional only for closed older fixtures; production Root supplies the fixed read owner. */
  hello?: DeviceSetupTargetHelloPorts;
  transfer?: DeviceSetupTargetHelloTransferPorts;
  /** Public label only, after the actual kernel reports registry retirement. */
  recordRemovalReminder(device: string): Promise<void>;
  prepare: DeviceSetupTargetPrepareConnectedPorts; install: DeviceSetupTargetInstallConnectedPorts; complete: DeviceSetupTargetCompleteConnectedPorts;
  retire: DeviceSetupTargetRetireConnectedPorts; remove: DeviceSetupInitialRemovalPorts;
}
export interface DeviceSetupPendingState {
  readonly phase: 'idle' | 'checking' | 'initial' | 'incoming' | 'preparing' | 'installing' | 'completing' | 'finishing' | 'ready' | 'removing' | 'removed' | 'held' | 'receiving' | 'closing' | 'closed';
  readonly route: DeviceSetupTargetRoute | null; readonly error: unknown;
  readonly knownRemoval: DeviceSetupInitialRemovalEffects | null; readonly knownRetired: boolean; readonly knownCleared: boolean;
  /** The last Remove ended without finishing. Not set for a removal that is still going, nor after any other command starts. `knownRemoval` says how far it got: a screen must not call
   * it a pause that loses nothing, since past the keys it has lost them (02 §3). */
  readonly removalFailed?: boolean;
  /** A proof refused because the row is marked for removal. It can't be stale, and a mark is never taken off, so it stays: the screen then offers Remove only, whatever the picker drew before another tab's Remove (02 §3). */
  readonly routeMarked?: boolean;
  /** The last continuation was refused because the code ran out. `unsent`: no hello is stored, read after that refusal. That is this device having no record, not proof the words
   * were never confirmed. `unknown`: any other answer. This device learns of a confirmation only when the data arrives, so neither is treated as expired (02 §3). */
  readonly lapsed: 'unsent' | 'unknown' | null;
  readonly input?: Readonly<{ known: Readonly<DeviceSetupTargetInputKnown>; result: DeviceSetupTargetInputResult | null }>;
}
type Reference = { profile: string; reservation?: string; signal?: AbortSignal };
export type DeviceSetupPendingResult = DeviceSetupTargetInitResult | { readonly kind: 'waiting'; readonly phase: 'incoming' }
  | { readonly kind: 'ready' } | { readonly kind: 'removed'; readonly known: DeviceSetupInitialRemovalEffects };
const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;

/** One private root owner, one exact marked target. Routing is read-only data;
 * every command repeats its actual native proof. Incoming never enters initial
 * resume; passive routing waits. Explicit prepare reconstructs the original
 * protected QR chain from actual held data before the unchanged phase owners.
 * Remove always uses the complete marked-target ownership kernel. */
export function createDeviceSetupPendingTarget(load: (profile: string) => Promise<DeviceSetupPendingPorts>, loadInput?: () => Promise<DeviceSetupTargetCollectionPorts>) {
  let state = $state.raw<DeviceSetupPendingState>(Object.freeze({ phase: 'idle', route: null, error: null, knownRemoval: null, knownRetired: false, knownCleared: false, lapsed: null }));
  const update = (patch: Partial<DeviceSetupPendingState>): void => { state = Object.freeze({ ...state, ...patch }); };
  let initial = $state.raw<Initial | null>(null);
  let reference: { profile: string; reservation: string } | null = null;
  let closed = false, running: Promise<unknown> | null = null, scope: OpeningScope | null = null, closing: Promise<void> | null = null;
  let cleanupFailed = false, cleanupFailure: unknown;
  const cleanupHold = (error: unknown): void => { if (!cleanupFailed) { cleanupFailed = true; cleanupFailure = error; } };
  function run(command: 'transfer', options: Reference): Promise<DeviceSetupTargetHelloTransferCommandResult>;
  function run(command: 'hello', options: Reference): Promise<DeviceSetupTargetHelloReadResult>;
  function run(command: 'continue' | 'prepare' | 'remove', options: Reference): Promise<DeviceSetupPendingResult>;
  function run(command: 'continue' | 'prepare' | 'remove' | 'hello' | 'transfer', options: Reference): Promise<DeviceSetupPendingResult | DeviceSetupTargetHelloReadResult | DeviceSetupTargetHelloTransferCommandResult> {
    if (closed) return Promise.resolve({ kind: 'refused', reason: 'cancelled' });
    if (running) return Promise.resolve({ kind: 'refused', reason: 'busy' });
    if (cleanupFailed) return Promise.reject(cleanupFailure);
    const owned = new OpeningScope(); scope = owned;
    const check = (): void => { owned.check(); if (closed || scope !== owned) throw openingAborted(); };
    let signal: AbortSignal | undefined, detach = (): void => {};
    let effect: Readonly<DeviceSetupTargetHelloTransferKnown> | null = null;
    let Held: typeof import('../../app/device-setup-target-hello-transfer').DeviceSetupTargetHelloTransferHeld | null = null;
    const classify = (cause: unknown): unknown => Held && effect?.dispatched && !(cause instanceof Held) ? new Held(cause,effect) : cause;

    const actual = Promise.resolve().then(async (): Promise<DeviceSetupPendingResult | DeviceSetupTargetHelloReadResult | DeviceSetupTargetHelloTransferCommandResult> => {
      let failed = false, failure: unknown, result: DeviceSetupPendingResult | DeviceSetupTargetHelloReadResult | DeviceSetupTargetHelloTransferCommandResult | null = null;
      const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
      let child: ReturnType<typeof import('../../app/device-setup-target-hello-transfer').createDeviceSetupTargetHelloTransfer> | null = null;
      let attemptedReference: Readonly<{ profile: string; reservation: string }> | null = null;
      try {
        check(); const profile = options.profile; check(); let reservation = options.reservation; check();
        if (typeof profile !== 'string' || !HEX32.test(profile) || reservation !== undefined && (typeof reservation !== 'string' || !HEX32.test(reservation))) throw new TypeError('Invalid pending target reference');
        if (reference && (profile !== reference.profile || reservation !== undefined && reservation !== reference.reservation)) throw new TypeError('Pending target reference changed');
        reservation ??= reference?.reservation;
        if (command === 'transfer' && reservation !== undefined) attemptedReference = Object.freeze({ profile,reservation });
        signal = options.signal; check(); const stop = (): void => { if (signal !== undefined && aborted.call(signal)) owned.cancel(); };
        if (signal !== undefined) { if (aborted.call(signal)) owned.cancel(); add.call(signal, 'abort', stop, { once: true }); detach = () => remove.call(signal, 'abort', stop); } check();
        if (command !== 'hello' && command !== 'transfer') update({ phase: command === 'remove' ? 'removing' : 'checking', route: null, error: null, removalFailed: false, ...(command === 'remove' ? {} : { lapsed: null }) });
        else update({ error: null });
        const ports = await load(profile); check(); const control = { scope: owned, check };
        if (command === 'transfer') {
          if (reservation === undefined) throw new TypeError('Original hello transfer needs the marked reference');
          const fixed = ports.transfer; check();
          if (!fixed) result = Object.freeze({ kind: 'refused',reason: 'not-ready' });
          else {
            const kernel = await import('../../app/device-setup-target-hello-transfer'); check(); Held = kernel.DeviceSetupTargetHelloTransferHeld;
            child = kernel.createDeviceSetupTargetHelloTransfer(fixed); check();
            result = await child.send({ profile,reservation,signal: owned.signal }); effect = child.state.known;
            if (effect.dispatched) reference ??= Object.freeze({ profile,reservation });
            check(); if (result.kind === 'finished' && (result.profile !== profile || result.reservation !== reservation)) throw new TypeError('Hello transfer reference changed');
            update({ phase: 'initial',route: 'initial',error: null });
          }
        } else if (command === 'hello') {
          if (reservation === undefined) throw new TypeError('Original hello needs the actual marked reference');
          const readPorts = ports.hello; check(); if (!readPorts) throw new TypeError('Original hello reader unavailable');
          const kernel = await import('../../app/device-setup-target-hello'); check(); const read = kernel.readDeviceSetupTargetHello; check();
          const data = await read(readPorts, profile, reservation, control); check();
          if (data.profile !== profile || data.reservation !== reservation) throw new TypeError('Original hello reference changed');
          reference ??= Object.freeze({ profile, reservation }); result = data; update({ phase: 'initial', route: 'initial', error: null });
        } else if (command === 'remove') {
          if (reservation === undefined) { const routing = await import('../../app/device-setup-target-route'); check(); const plan = await routing.discoverDeviceSetupTargetRoute(ports.route, profile, control); check(); reservation = plan.reservation; }
          reference ??= Object.freeze({ profile, reservation });
          await initial?.close(); check();
          const kernel = await import('../../app/device-setup-removal-initial'); check();
          let device: string | null = null;
          const sourceDb = ports.remove.db;
          // Observe data returned by the actual registry reader. This cannot
          // authorize erasure: the unchanged whole-removal kernel authenticates
          // the complete original context and supplies positive registry effect.
          const removal = { ...ports.remove, db: { async profile(id: string) {
            const row = await sourceDb.profile(id);
            if (row && id === profile) {
              const identity = Object.getOwnPropertyDescriptor(row, 'id'), marker = Object.getOwnPropertyDescriptor(row, 'deviceSetup'), label = Object.getOwnPropertyDescriptor(row, 'device');
              if (identity && Object.hasOwn(identity, 'value') && identity.value === profile && marker && Object.hasOwn(marker, 'value')
                && (marker.value === reservation || marker.value === 'rm1:' + reservation) && label && Object.hasOwn(label, 'value')
                && typeof label.value === 'string' && /^[0-9a-f]{64}$/.test(label.value)) device = label.value;
            }
            return row;
          } } };
          let known: DeviceSetupInitialRemovalEffects | null = null, removalFailed = false, removalFailure: unknown;
          try { known = await kernel.removeDeviceSetupTarget(removal, profile, reservation, control); update({ knownRemoval: known }); }
          catch (error) { if (error instanceof kernel.DeviceSetupRemovalHeld) update({ knownRemoval: error.known }); removalFailed = true; removalFailure = error; }
          // This is admitted post-effect cleanup, including a late cancellation.
          // Do not let a second failure replace an earlier falsy kernel cause.
          if (state.knownRemoval?.registry && device) {
            try { await ports.recordRemovalReminder(device); }
            catch (error) { if (!removalFailed) { removalFailed = true; removalFailure = error; } }
          }
          if (removalFailed) throw removalFailure;
          if (!known) throw openingAborted(); check();
          result = Object.freeze({ kind: 'removed', known }); update({ phase: 'removed', route: null, error: null });
        } else {
          const routing = await import('../../app/device-setup-target-route'); check();
          const plan = reservation === undefined ? await routing.discoverDeviceSetupTargetRoute(ports.route, profile, control)
            : { profile, reservation, route: await routing.inspectDeviceSetupTargetRoute(ports.route, profile, reservation, control) }; check();
          reservation = plan.reservation; reference ??= Object.freeze({ profile, reservation }); let route = plan.route;
          if (command === 'prepare' && route === 'initial') throw new TypeError('Setup data is not ready for preparation');
          if (command === 'prepare' && route === 'incoming') {
            update({ phase: 'preparing', route, error: null });
            await initial?.close(); check(); initial = null;
            const prepare = await import('../../app/device-setup-target-inspect'); check();
            await prepare.prepareDeviceSetupTargetInstallationFromHeldWithSigner(ports.prepare, profile, reservation, control); check();
            route = 'installing';
          }
          update({ phase: route === 'completed' ? 'finishing' : route, route, error: null });
          if (route === 'initial') {
            // A continuation that held keeps its answer for good, so pressing Continue again needs a fresh one, which looks at everything afresh.
            if (initial?.state.pending?.held) { const previous = initial; initial = null; try { await previous.close(); } catch (error) { cleanupHold(error); throw error; } check(); }
            initial ??= createDeviceSetupTargetContinuation(async () => ports.initial);
            result = await initial.resume({ profile, reservation, signal: owned.signal });
            if (result.kind === 'pending' ? result.held === 'expired' : result.kind === 'refused' && result.reason === 'expired') {
              // Read only now, past the refusal: storing a hello and sending it are both under this same lease, so none can follow this read. A read that fails is `unknown`.
              let stored = true;
              try { stored = await routing.inspectDeviceSetupTargetHelloStored(ports.route, profile, reservation, control); } catch { stored = true; }
              check(); update({ lapsed: stored ? 'unknown' : 'unsent' });
            }
          } else if (route === 'incoming') result = Object.freeze({ kind: 'waiting', phase: 'incoming' });
          else {
            if (route === 'installing') {
              const install = await import('../../app/device-setup-target-install'); check();
              await install.installDeviceSetupTargetRootsWithSigner(ports.install, profile, reservation, control); check();
              update({ phase: 'completing', route, error: null });
              const complete = await import('../../app/device-setup-target-complete'); check();
              await complete.completeDeviceSetupTargetWithSigner(ports.complete, profile, reservation, control); check();
            }
            update({ phase: 'finishing', route, error: null });
            const retire = await import('../../app/device-setup-target-retire'); check();
            try { await retire.retireDeviceSetupTargetWithSigner(ports.retire, profile, reservation, control); update({ knownRetired: true, knownCleared: true }); }
            catch (error) { if (error instanceof retire.DeviceSetupTargetRetireHeld) update({ knownRetired: error.knownRetired, knownCleared: error.knownCleared }); throw error; }
            check();
            result = Object.freeze({ kind: 'ready' }); update({ phase: 'ready', route, error: null });
          }
        }
      } catch (error) { latch(error); update({ phase: closed ? 'closing' : 'held', route: state.route, error, ...(error instanceof Error && (error as { reason?: unknown }).reason === 'removing' ? { routeMarked: true } : {}) }); }
      finally {
        if (child) {
          effect = child.state.known;
          if (effect.dispatched && attemptedReference) reference ??= attemptedReference;
          try { await child.close(); } catch (error) { cleanupHold(error); latch(error); }
        }
        try { detach(); } catch (error) { cleanupHold(error); latch(error); }
        try { owned.cancel(); await owned.retired(); } catch (error) { cleanupHold(error); latch(error); }
      }
      if (failed) {
        if (command === 'transfer') { const previous = initial; initial = null; try { await previous?.close(); } catch (error) { cleanupHold(error); latch(error); } }
        const error = classify(failure); update({ phase: closed ? 'closing' : 'held', error, ...(command === 'remove' ? { removalFailed: true } : {}) }); throw error;
      }
      if (!result) throw openingAborted();
      // Hello is data: a known pending/ready/removal receipt cannot substitute
      // for a live handoff after caller-listener and actual native cleanup.
      if ((result.kind === 'hello' || result.kind === 'finished') && (closed || signal !== undefined && aborted.call(signal))) throw classify(openingAborted());
      return result;
    });
    const exposed = command === 'hello' || command === 'transfer' ? actual.then(value => { if (closed || signal !== undefined && aborted.call(signal)) throw classify(openingAborted()); return value; }) : actual;
    running = exposed; void exposed.then(() => { if (running === exposed) running = null; }, () => { if (running === exposed) running = null; });
    return exposed;
  }
  function receive(options: Reference): Promise<DeviceSetupTargetInputCommandResult> {
    if (closed) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'cancelled' }));
    if (running) return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'busy' }));
    if (cleanupFailed) return Promise.reject(cleanupFailure);
    if (!loadInput || !reference || state.knownCleared || state.knownRemoval?.registry || state.route !== 'initial' && state.route !== 'incoming') return Promise.resolve(Object.freeze({ kind: 'refused', reason: 'not-ready' }));
    const selected = reference, owned = new OpeningScope(); scope = owned;
    let signal: AbortSignal | undefined, listening = false;
    let Held: typeof import('../../app/device-setup-target-input').DeviceSetupTargetInputHeld | null = null;
    const classify = (cause: unknown): unknown => Held && !(cause instanceof Held) && state.input ? new Held(cause, state.input.known) : cause;
    const post = (): void => { if (closed || signal !== undefined && aborted.call(signal)) throw openingAborted(); if (cleanupFailed) throw cleanupFailure; };
    const check = (): void => { owned.check(); post(); if (scope !== owned) throw openingAborted(); };
    const stop = (): void => { if (signal !== undefined && aborted.call(signal)) owned.cancel(); };
    const body = Promise.resolve().then(async (): Promise<DeviceSetupTargetInputCommandResult> => {
      let child: ReturnType<typeof import('../../app/device-setup-target-input').createDeviceSetupTargetInput> | null = null;
      let failed = false, failure: unknown, result: DeviceSetupTargetInputResult | null = null;
      const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
      try {
        check(); if (!options || typeof options !== 'object' || Array.isArray(options) || Reflect.ownKeys(options).some(name => !['profile', 'reservation', 'signal'].includes(String(name)))) throw new TypeError('Invalid target input options');
        const profile = options.profile; check(); const reservation = options.reservation ?? selected.reservation; check();
        if (profile !== selected.profile || reservation !== selected.reservation) throw new TypeError('Pending input reference changed');
        signal = options.signal; check(); if (signal !== undefined) { aborted.call(signal); add.call(signal, 'abort', stop, { once: true }); listening = true; stop(); } check();
        update({ phase: 'receiving', error: null, input: Object.freeze({ known: Object.freeze({ added: null, nativeStarted: false }), result: null }) });
        const previous = initial; initial = null; try { await previous?.close(); } catch (error) { cleanupHold(error); throw error; } check();
        const fixed = await loadInput(); check(); const kernel = await import('../../app/device-setup-target-input'); check(); Held = kernel.DeviceSetupTargetInputHeld;
        child = kernel.createDeviceSetupTargetInput(fixed, selected); check();
        try { result = await child.receive({ signal: owned.signal }); }
        finally { update({ input: Object.freeze({ known: child.state.known, result: null }) }); }
        check();
      } catch (error) { latch(error); }
      finally {
        if (child) { update({ input: Object.freeze({ known: child.state.known, result: null }) }); try { await child.close(); } catch (error) { cleanupHold(error); latch(error); } }
        try { if (listening) remove.call(signal, 'abort', stop); } catch (error) { cleanupHold(error); latch(error); }
        try { owned.cancel(); await owned.retired(); } catch (error) { cleanupHold(error); latch(error); }
        if (scope === owned) scope = null;
      }
      if (!failed) { try { post(); } catch (error) { latch(error); } }
      if (failed) { const error = classify(failure); update({ phase: closed ? 'closing' : 'held', error }); throw error; }
      if (!result) throw openingAborted();
      const route = result.kind === 'stored' ? 'incoming' : state.route;
      update({ phase: result.kind === 'refused' ? 'held' : route === 'incoming' ? 'incoming' : 'initial', route, input: Object.freeze({ known: state.input!.known, result }), error: null, ...(result.kind === 'stored' ? { lapsed: null } : {}) }); return result;
    });
    const exposed = body.then(value => { try { post(); return value; } catch (cause) { const error = classify(cause); update({ phase: closed ? 'closing' : 'held', input: Object.freeze({ known: state.input!.known, result: null }), error }); throw error; } });
    running = exposed; void exposed.then(() => { if (running === exposed) running = null; }, () => { if (running === exposed) running = null; }); return exposed;
  }
  return Object.freeze({
    get state(): DeviceSetupPendingState { return state; },
    get inputAvailable() { return loadInput !== undefined; },
    /** A cleanup failed, so every further command is refused until the screen is left and opened again. */
    get stuck() { return cleanupFailed; },
    receive,
    get initialState() { return closed ? null : initial?.state ?? null; },
    resume: (options: Reference) => run('continue', options),
    hello: (options: Reference) => run('hello', options),
    transferHello: (options: Reference) => run('transfer', options),
    prepare: (options: Reference) => run('prepare', options),
    remove: (options: Reference) => run('remove', options),
    close(): Promise<void> {
      if (closing) return closing;
      let yes!: () => void, no!: (error: unknown) => void;
      closing = new Promise<void>((resolve, reject) => { yes = resolve; no = reject; }); void closing.catch(() => {});
      closed = true; update({ phase: 'closing', route: state.route, error: state.error, ...(state.input ? { input: Object.freeze({ known: state.input.known, result: null }) } : {}) });
      try { scope?.cancel(); } catch (error) { cleanupHold(error); }
      let child: Promise<void>; try { child = initial?.close() ?? Promise.resolve(); } catch (error) { cleanupHold(error); child = Promise.resolve(); }
      void (async () => {
        await running?.then(() => {}, () => {}); try { await child; } catch (error) { cleanupHold(error); }
        update({ phase: 'closed', route: state.route, error: state.error }); if (cleanupFailed) throw cleanupFailure;
      })().then(yes, no); return closing;
    },
  });
}
