import type { ReadDeviceSetupSourcePacketResult, DeviceSetupSourcePreparation, InspectDeviceSetupSourcePreparationsResult, KnownDeviceSetupSourceStaged, StageDeviceSetupSourceResult, AcceptDeviceSetupSourceHelloResult, ConfirmDeviceSetupSourceResult, Fathom, IssueDeviceSetupSourceResult, IssuedDeviceSetupSource, KnownDeviceSetupSourceBound, DeviceSetupSourceCandidateView, DeviceSetupSourceRefusal } from '../../core';
import type { Clock } from '../../core/ports';
import { deviceSetupQrPath, type QrPath } from './qr';

type Source = Pick<Fathom, 'issueDeviceSetupSource' | 'acceptDeviceSetupSourceHello' | 'confirmDeviceSetupSource' | 'cancelDeviceSetupSource'> & Partial<Pick<Fathom, 'readDeviceSetupSourcePacket' | 'stageDeviceSetupSource' | 'inspectDeviceSetupSourcePreparations'>>;
type Refused = { readonly kind: 'refused'; readonly reason: DeviceSetupSourceRefusal };
type Words = DeviceSetupSourceCandidateView['words'];
const owners = new WeakMap<Source, object>();
const refused = (reason: DeviceSetupSourceRefusal): Refused => ({ kind: 'refused', reason });
export interface DeviceSetupSourceState {
  readonly phase: 'idle' | 'inspecting' | 'preparations' | 'selected' | 'opening' | 'qr' | 'candidate' | 'confirming' | 'staging' | 'bound' | 'held' | 'closing' | 'closed';
  readonly qr: QrPath | null; readonly words: Words | null; readonly expiresAt: number | null;
  readonly bound: KnownDeviceSetupSourceBound | null; readonly staged: KnownDeviceSetupSourceStaged | null; readonly error: unknown;
  readonly preparations: readonly DeviceSetupSourcePreparation[]; readonly selected: DeviceSetupSourcePreparation | null;
  readonly retirement: 'cancelled' | 'ignored' | 'held' | null;
  /** The code's 10 minutes passed with nothing bound (02 §3): `checking` while this device was still judging the hello or the confirmation, `waiting` otherwise. Never set once a binding is known. */
  readonly lapsed: 'waiting' | 'checking' | null;
}

/** Root-mounted source dialogue. The accepted core owns ceremony/hello/confirmation
 * authority. UI words are display data, and only confirm() passes its opaque
 * candidate back. receive() is for the injected message composition, never paste.
 * The idle lease is deliberately independent of the operation's cancellation:
 * committing a binding revokes that lease before returning known durable success. */
export function createDeviceSetupSource(core: Source, clock: Clock) {
  const owner = {}, scope = new AbortController();
  let state = $state.raw<DeviceSetupSourceState>(Object.freeze({ phase: 'idle', qr: null, words: null, expiresAt: null, bound: null, staged: null, error: null, retirement: null, lapsed: null, preparations: Object.freeze([]), selected: null }));
  let closed = false, started = false, running: Promise<unknown> | null = null, closing: Promise<void> | null = null;
  let issued: IssuedDeviceSetupSource | null = null, candidate: DeviceSetupSourceCandidateView | null = null;
  let bound: KnownDeviceSetupSourceBound | null = null, detach = (): void => {}, highWater = 0;
  let publication: DeviceSetupSourceState | null = null;
  // Spec 02 §3, 05 §6 (M4 task 6): how the relay hello collector is doing, display only (`flooded`: too many wraps arrived, start again).
  let relay = $state.raw<'reading' | 'failed' | 'flooded' | null>(null);
  // Aborted once the ceremony has nothing more to judge (bound, held, closing or closed), whatever ended it (M4 task 6 review, F3): the composition's hello
  // collector stops on it and releases the network lock at once, even when the controller closed itself (QR expiry, clock rollback, the private-setup facade).
  const judging = new AbortController();
  const ended = (): void => { if (!judging.signal.aborted) judging.abort(); };
  // Why the code can no longer be used, kept apart from the state until nothing is running: a confirmation in flight may still land its binding, and then nothing ran out.
  let lapse: DeviceSetupSourceState['lapsed'] = null;
  const aborting = (error: unknown): boolean => typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError';
  /** The core judges the time itself and refuses a hello or a confirmation that comes too late with a plain reason, which can reach this screen before its own next look at the clock. */
  const refusedLate = (reason: DeviceSetupSourceRefusal): void => {
    if (!issued || bound || reason !== 'state-not-ready' && reason !== 'stale-scope') return;
    let now: number; try { now = clock.nowSeconds(); } catch { return; }
    if (Number.isSafeInteger(now) && now >= issued.expiresAt) { lapse = 'checking'; state = Object.freeze({ ...state, lapsed: lapse }); }
  };
  const held = (error: unknown): void => { state = Object.freeze({ ...state, phase: closed ? 'closing' : 'held', qr: null, words: null, error }); ended(); };
  const live = (): boolean => !closed && !scope.signal.aborted && issued !== null && !issued.signal.aborted;
  const observe = (lease: IssuedDeviceSetupSource): void => {
    detach();
    const revoked = (): void => {
      state = Object.freeze({ ...state, qr: null, words: null,
        phase: closed ? 'closing' : bound ? 'bound' : state.phase === 'confirming' ? 'confirming' : 'held' });
      if (state.phase !== 'confirming') ended();
    };
    lease.signal.addEventListener('abort', revoked, { once: true });
    detach = () => lease.signal.removeEventListener('abort', revoked);
    if (lease.signal.aborted) revoked();
  };
  const retire = async (): Promise<void> => {
    if (!issued || bound) return;
    try {
      const result = await core.cancelDeviceSetupSource(issued.ceremony);
      state = Object.freeze({ ...state, retirement: result.kind === 'refused' ? 'held' : result.kind });
      if (result.kind === 'refused') throw result.reason;
      issued = null; candidate = null;
    } catch (error) { state = Object.freeze({ ...state, retirement: 'held' }); throw error; }
  };
  function enter<T extends ReadDeviceSetupSourcePacketResult | InspectDeviceSetupSourcePreparationsResult | IssueDeviceSetupSourceResult | AcceptDeviceSetupSourceHelloResult | ConfirmDeviceSetupSourceResult | StageDeviceSetupSourceResult>(work: () => Promise<T>, preserveBound = true): Promise<T | Refused> {
    if (closed) return Promise.resolve(refused('closed'));
    if (running) return Promise.resolve(refused('busy'));
    publication = null;
    const actual = Promise.resolve().then(work).catch((error: unknown) => {
      // An end this controller did not ask for says nothing about the time: the step failed, and says that.
      if (!aborting(error)) lapse = null;
      held(error);
      if (preserveBound && bound) { state = Object.freeze({ ...state, bound, phase: closed ? 'closing' : 'bound' }); return bound; }
      throw error;
    });
    const exposed = actual.then(result => {
      // A binding may have committed while close/lease revocation was in flight.
      if (preserveBound && bound) return bound;
      // The core adopted an actual durable staging effect before returning it.
      // Keep that known result even if close won the public handoff race.
      if (result.kind === 'staged') return result;
      if (closed) return refused('cancelled');
      if (issued?.signal.aborted && result.kind !== 'refused') { held('stale-scope'); return refused('stale-scope'); }
      if (publication) state = publication;
      publication = null;
      return result;
    });
    running = exposed;
    void exposed.then(() => { if (running === exposed) running = null; }, () => { if (running === exposed) running = null; });
    return exposed as Promise<T | Refused>;
  }
  function close(): Promise<void> {
    if (closing) return closing;
    let yes!: () => void, no!: (error: unknown) => void;
    // Publish completion and hide display data before abort/listener/provider
    // callbacks can reenter close. Every caller owns the same actual retirement.
    closing = new Promise<void>((resolve, reject) => { yes = resolve; no = reject; });
    void closing.catch(() => {});
    closed = true; publication = null;
    state = Object.freeze({ ...state, phase: 'closing', qr: null, words: null });
    ended();
    const pending = running;
    scope.abort();
    void (async () => {
      if (pending) await pending.then(() => {}, () => {});
      try { detach(); await retire(); }
      catch (error) { lapse = null; held(error); throw error; }
      finally {
        if (owners.get(core) === owner) owners.delete(core);
        state = Object.freeze({ ...state, phase: 'closed', qr: null, words: null, bound, lapsed: bound ? null : lapse });
      }
    })().then(yes, no);
    return closing;
  }
  function confirmNow(): Promise<ConfirmDeviceSetupSourceResult> {
    if (closed) return Promise.resolve(refused('closed'));
    if (running) return Promise.resolve(refused('busy'));
    if (!live() || !candidate || bound || state.phase !== 'candidate') return Promise.resolve(refused('state-not-ready'));
    const exact = candidate;
    state = Object.freeze({ ...state, phase: 'confirming', qr: null });
    return enter(async () => {
      if (!live()) return refused('stale-scope');
      const result = await core.confirmDeviceSetupSource(exact.candidate, { signal: scope.signal });
      if (result.kind === 'bound') {
        bound = result; // Known effect FIRST, even when its own idle lease was revoked.
        issued = null; candidate = null; detach();
        state = Object.freeze({ ...state, phase: closed ? 'closing' : 'bound', qr: null, words: null, bound: result, lapsed: null });
        ended();
      } else { held(result.reason); refusedLate(result.reason); }
      return result;
    });
  }
  return Object.freeze({
    get state(): DeviceSetupSourceState { return state; },
    /** Resolves when no command is running. A command publishes its state before it counts as finished, so what reacts to that state waits here rather than being refused busy. */
    async settled(): Promise<void> { while (running) await running.then(() => {}, () => {}); },
    /** Aborted once the ceremony has nothing more to judge (bound, held, closing or closed): the relay hello collector stops on it (M4 task 6). */
    get judging(): AbortSignal { return judging.signal; },
    /** The relay hello collector's display status (M4 task 6); null without a collector. */
    get relay() { return relay; },
    report(status: 'reading' | 'failed' | 'flooded'): void { if (!closed && relay !== 'flooded') relay = status; },
    /** Passive private discovery only; it never issues, pairs or stages. */
    inspect(): Promise<InspectDeviceSetupSourcePreparationsResult> {
      if (closed) return Promise.resolve(refused('closed'));
      if (running || (owners.has(core) && owners.get(core) !== owner)) return Promise.resolve(refused('busy'));
      if (started || bound || state.selected) return Promise.resolve(refused('state-not-ready'));
      owners.set(core, owner);
      state = Object.freeze({ ...state, phase: 'inspecting', preparations: Object.freeze([]), error: null });
      return enter(async () => {
        if (closed) return refused('cancelled');
        const inspect = core.inspectDeviceSetupSourcePreparations;
        const result: InspectDeviceSetupSourcePreparationsResult = inspect
          ? await inspect.call(core, { signal: scope.signal })
          : Object.freeze({ kind: 'preparations', items: Object.freeze([]) });
        if (result.kind === 'refused') { held(result.reason); return result; }
        publication = Object.freeze({ ...state, phase: 'preparations', preparations: result.items, selected: null, bound: null, staged: null, error: null });
        return result;
      }, false);
    },
    /** Exact displayed reference only. This is selection, not a bound receipt. */
    select(reference: DeviceSetupSourcePreparation): { readonly kind: 'selected' } | Refused {
      if (closed) return refused('closed');
      if (running || (owners.has(core) && owners.get(core) !== owner)) return refused('busy');
      if (started || bound || state.phase !== 'preparations' || !state.preparations.includes(reference)) return refused('state-not-ready');
      owners.set(core, owner);
      state = Object.freeze({ ...state, phase: 'selected', selected: reference, bound: null, staged: null, error: null });
      return Object.freeze({ kind: 'selected' });
    },
    start(): Promise<IssueDeviceSetupSourceResult> {
      if (closed) return Promise.resolve(refused('closed'));
      if (started || running || (owners.has(core) && owners.get(core) !== owner)) return Promise.resolve(refused('busy'));
      started = true; owners.set(core, owner);
      state = Object.freeze({ ...state, phase: 'opening', preparations: Object.freeze([]), selected: null, staged: null, error: null });
      return enter(async () => {
        if (closed) return refused('cancelled');
        const result = await core.issueDeviceSetupSource({ signal: scope.signal });
        if (result.kind !== 'issued') { held(result.reason); return result; }
        // Retain the handle before rendering or testing liveness so late issuance
        // and encoder failures are still retired by this exact controller.
        issued = result; highWater = result.expiresAt - 600; observe(result);
        if (!live()) return refused('cancelled');
        let qr: QrPath;
        try { qr = Object.freeze(deviceSetupQrPath(result.qr)); }
        catch (error) {
          held(error);
          try { await retire(); } catch { /* retirement stays visibly held */ }
          throw error;
        }
        if (!live()) return refused('cancelled');
        publication = Object.freeze({ ...state, phase: 'qr', qr, expiresAt: result.expiresAt });
        return result;
      });
    },
    receive(wire: string): Promise<AcceptDeviceSetupSourceHelloResult> {
      if (closed) return Promise.resolve(refused('closed'));
      if (running) return Promise.resolve(refused('busy'));
      if (!live() || bound || !['qr', 'candidate'].includes(state.phase)) return Promise.resolve(refused('state-not-ready'));
      return enter(async () => {
        if (!live()) return refused('stale-scope');
        const result = await core.acceptDeviceSetupSourceHello(wire, { signal: scope.signal });
        if (result.kind === 'candidate') {
          if (result.ceremony !== issued!.ceremony) { held('invalid-local-state'); await retire(); return refused('invalid-local-state'); }
          candidate = result;
          if (!live() || result.signal.aborted) { held('stale-scope'); return refused('stale-scope'); }
          publication = Object.freeze({ ...state, phase: 'candidate', words: result.words, qr: null, expiresAt: result.expiresAt });
        // A wrap from the relays that does not open as a hello (another wrap addressed to this device, junk) is not this ceremony's: the collector
        // offers every wrap it reads (M4 task 6), so only a refusal of an actual hello holds the ceremony (a competing hello, 02 §3, or a real hello from a
        // device already bound or a member key, `known-device`, shown with its own plain message).
        } else if (result.kind === 'refused' && result.reason !== 'invalid-message') { held(result.reason); refusedLate(result.reason); }
        return result;
      });
    },
    confirm(): Promise<ConfirmDeviceSetupSourceResult> {
      if (closed) return Promise.resolve(refused('closed'));
      // A wrap read from the relays may be in judgement (a competing hello still holds the ceremony, 02 §3): the confirmation shows as busy and waits for
      // it, and any after it, instead of being refused busy.
      if (running && live() && candidate && !bound && state.phase === 'candidate') {
        state = Object.freeze({ ...state, phase: 'confirming', qr: null });
        return (async () => {
          while (running) await running.then(() => {}, () => {});
          if (state.phase === 'confirming') state = Object.freeze({ ...state, phase: 'candidate' });
          return confirmNow();
        })();
      }
      return confirmNow();
    },
    /** Locally stage one bounded pass for this exact durable binding. No identity
     * signer or caller-supplied proof/backend enters; queued is never delivered. */
    stage(): Promise<StageDeviceSetupSourceResult> {
      if (closed) return Promise.resolve(refused('closed'));
      if (running) return Promise.resolve(refused('busy'));
      const known = bound, selected = state.selected, fact = known?.fact ?? selected?.fact; if (!fact) return Promise.resolve(refused('state-not-ready'));
      state = Object.freeze({ ...state, phase: 'staging', qr: null, words: null, error: null });
      return enter(async () => {
        if (closed) return refused('cancelled');
        const stage = core.stageDeviceSetupSource;
        if (closed) return refused('cancelled');
        if (!stage) { held('state-not-ready'); return refused('state-not-ready'); }
        const result = await stage.call(core, fact, { signal: scope.signal, maxWraps: 32 });
        if (result.kind === 'staged') {
          // Display-only durable receipt. Counts say locally prepared, never sent.
          // Adopt before close/abort checks, as for the committed binding above.
          state = Object.freeze({ ...state, phase: closed ? 'closing' : 'bound', bound: known, selected, staged: result, qr: null, words: null, error: null });
        } else held(result.kind === 'refused' ? result.reason : 'ended');
        return result;
      }, false);
    },
    /** Bounded ciphertext read for the exact selected/known fact. Its private
     * kernel repeats current authority; this grants no delivery credit. */
    packet(): Promise<ReadDeviceSetupSourcePacketResult | Refused> {
      return enter<ReadDeviceSetupSourcePacketResult>(async () => {
        if (closed) return refused('cancelled');
        const fact = bound?.fact ?? state.selected?.fact;
        if (!fact || state.phase !== 'bound') return refused('state-not-ready');
        const read = core.readDeviceSetupSourcePacket;
        if (closed) return refused('cancelled');
        if (!read) return refused('state-not-ready');
        const result = await read.call(core, fact, { signal: scope.signal });
        if (result.kind === 'packet' && state.selected && result.device !== state.selected.device) return refused('state-not-ready');
        if (result.kind === 'refused') held(result.reason);
        return result;
      }, false);
    },
    /** Display expiry/rollback only. The core independently checks its durable clock
     * for every authoritative operation; no timestamp here can grant freshness. */
    async refreshClock(): Promise<void> {
      if (!issued || bound || closed) return;
      let now: number;
      try { now = clock.nowSeconds(); }
      catch (error) { held(error); await close(); return; }
      if (!Number.isSafeInteger(now) || now < highWater || now >= issued.expiresAt) {
        if (now >= highWater && now >= issued.expiresAt) lapse = running || lapse ? 'checking' : 'waiting';
        held(now < highWater ? 'clock-rollback' : 'state-not-ready');
        await close();
      } else highWater = now;
    },
    close,
  });
}
