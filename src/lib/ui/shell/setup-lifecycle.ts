import { openingAborted } from '../../core/opening';
import type { createPhysicalRetirement } from './physical-retirement';

declare const epochBrand: unique symbol;
export interface OrdinaryEpoch { readonly [epochBrand]: true; readonly signal: AbortSignal }
export type SetupRootMode = 'ordinary' | 'target-preparing' | 'target' | 'source-preparing' | 'source' | 'retiring' | 'retired';
export interface SetupRootEntry<T> {
  readonly signal: AbortSignal;
  readonly ready: Promise<T>;
  close(): Promise<void>;
}
type Physical = ReturnType<typeof createPhysicalRetirement>;
type Closable = { close(): void | Promise<void> };
type EpochState = { epoch: OrdinaryEpoch; abort: AbortController; cleanup: boolean };

/** Admission for one composition root. Native observation is deliberately
 * separate so old admitted cleanup never waits for this private entry gate.
 * Target and source transfer tear down/drain ordinary resources; the source
 * ceremony retains its actual core. Source transfer is a separate admission
 * after that ceremony entry has completely closed, never a mid-command drain.
 * The caller supplies closed native/SDK factories, not UI-chosen backends. */
export function createSetupLifecycle(deps: {
  work: Physical; resources: Physical;
  /** Start current close synchronously (so ordinary draft saving can start),
   * close the runtime queue and invalidate all known ordinary keystores. */
  stopOrdinary(): void | Promise<void>;
  /** Retire revocable ordinary permission/network immediately after private
   * intent is reserved, before observers or draining. Does not close the Core. */
  retireOrdinaryNetwork?(): void | Promise<void>;
  /** The ceremony closed and ordinary was not renewed: the retained Runtime's network restarts on its own. */
  resumeOrdinaryNetwork?(): void;
  retireSigners(): Promise<void>;
  renewOrdinary(epoch: OrdinaryEpoch): void;
  /** Check only after owning/draining the actual private body and close. */
  checkPrivateRetirement?(): void;
}) {
  const epochs = new WeakMap<object, EpochState>();
  const makeEpoch = (): EpochState => {
    const abort = new AbortController(), epoch = Object.freeze({ signal: abort.signal }) as OrdinaryEpoch;
    const state = { epoch, abort, cleanup: true }; epochs.set(epoch, state); return state;
  };
  let current = makeEpoch(), mode: SetupRootMode = 'ordinary', owner: object | null = null, dispatchDepth = 0;
  let disposing: Promise<void> | null = null, disposed = false, activeClose: (() => Promise<void>) | null = null;
  const listeners = new Set<(mode: SetupRootMode) => void>();
  const emit = (): void => { for (const listener of [...listeners]) { try { listener(mode); } catch { /* observer cannot grant admission */ } } };
  const ordinary = (epoch: OrdinaryEpoch, checkResources = true): void => {
    if (disposed || mode !== 'ordinary' || epoch !== current.epoch || current.abort.signal.aborted) throw openingAborted();
    if (checkResources) deps.resources.check();
  };
  const call = <T>(start: () => T): T => { dispatchDepth++; try { return start(); } finally { dispatchDepth--; } };
  const safe = (start: () => void | Promise<void>): Promise<void> => { try { return Promise.resolve(start()); } catch (error) { return Promise.reject(error); } };
  const enter = <T extends Closable>(target: boolean, retireOrdinary: boolean, create: (signal: AbortSignal, epoch: OrdinaryEpoch) => T | Promise<T>): SetupRootEntry<T> => {
    ordinary(current.epoch, false); if (owner || dispatchDepth) throw openingAborted();
    const token = {}, previous = current, abort = new AbortController(); owner = token;
    mode = target ? 'target-preparing' : 'source-preparing';
    let value: T | null = null, settled = false, closing: Promise<void> | null = null, actualClose: Promise<void> | null = null;
    let failed = false, failure: unknown, unsafe = false;
    let intentRetirement: Promise<void> | null = null;
    const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
    const hold = (error: unknown): void => { unsafe = true; const done = deps.resources.reserve(); done(true, error); };
    const collect = async (actual: Promise<unknown>): Promise<void> => { try { await actual; } catch (error) { latch(error); } };
    const closeValue = (): Promise<void> => {
      if (!value) return Promise.resolve();
      if (!actualClose) {
        const owned = value; let yes!: () => void, no!: (error: unknown) => void;
        actualClose = new Promise<void>((resolve, reject) => { yes = resolve; no = reject; }); void actualClose.catch(() => {});
        // Actual close ownership is published before evaluating a reentrant getter.
        const completed = safe(() => owned.close()).then(() => { deps.checkPrivateRetirement?.(); });
        void completed.then(yes, error => { hold(error); no(error); });
      }
      return actualClose;
    };
    const check = (): void => { if (failed) throw failure; if (disposed || owner !== token || abort.signal.aborted) throw openingAborted(); };
    const retirePrevious = async (): Promise<void> => {
      // Reserve mode first. Start the existing normal close before aborting
      // external work so its synchronous draft-save admission is preserved.
      const stopping = deps.resources.run(() => deps.stopOrdinary(), true); previous.abort.abort();
      const signers = deps.resources.run(() => deps.retireSigners(), true);
      await Promise.all([collect(stopping), collect(signers)]);
      await collect(deps.work.drain()); await collect(deps.resources.drain());
      // UI adapter chunks may have been importing before the first snapshot.
      await collect(deps.resources.run(() => deps.retireSigners(), true));
      await collect(deps.resources.drain()); previous.cleanup = false;
    };
    let resolveReady!: (value: T) => void, rejectReady!: (error: unknown) => void;
    const ready = new Promise<T>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; }); void ready.catch(() => {});
    const prepare = async (): Promise<T> => {
      try {
        if (retireOrdinary) {
          await retirePrevious();
        } else {
          // A source ceremony uses its existing core. Persistent core/native
          // resources stay owned; draining them here would close/deadlock source.
          if (intentRetirement) await collect(intentRetirement);
          await collect(deps.work.drain()); deps.resources.check();
        }
        check(); try { deps.checkPrivateRetirement?.(); } catch (error) { hold(error); throw error; } check(); value = await create(abort.signal, previous.epoch); check();
        mode = target ? 'target' : 'source'; emit(); check(); return value;
      } catch (error) {
        latch(error); await collect(closeValue()); throw failure;
      } finally { settled = true; }
    };
    const entry = Object.freeze({
      signal: abort.signal, ready,
      close(): Promise<void> {
        if (closing) return closing;
        let yes!: () => void, no!: (error: unknown) => void;
        closing = new Promise<void>((resolve, reject) => { yes = resolve; no = reject; }); void closing.catch(() => {});
        if (!settled) latch(openingAborted()); abort.abort();
        const startedClose = closeValue();
        void (async () => {
          await ready.then(() => {}, () => {}); await collect(startedClose); await collect(closeValue());
          try { deps.resources.check(); } catch (error) { unsafe = true; latch(error); }
          if (!retireOrdinary && unsafe) await retirePrevious();
          if (retireOrdinary || unsafe) await collect(deps.resources.drain());
          if (owner === token) {
            if (retireOrdinary || unsafe) {
              previous.cleanup = false;
              if (!disposed) { current = makeEpoch(); try { deps.renewOrdinary(current.epoch); } catch (error) { latch(error); } }
            } else if (!disposed) { try { deps.resumeOrdinaryNetwork?.(); } catch (error) { latch(error); } }
            owner = null; activeClose = null; mode = disposed ? 'retiring' : 'ordinary'; emit();
          }
          if (failed) throw failure;
        })().then(yes, no);
        return closing;
      },
    });
    // Publish before observers, old-generation abort listeners, provider getters
    // or the first async preparation can synchronously reenter disposal.
    activeClose = entry.close;
    try { deps.resources.check(); } catch (error) { latch(error); }
    intentRetirement = deps.resources.run(() => deps.retireOrdinaryNetwork?.(), true);
    void intentRetirement.catch(error => { latch(error); unsafe = true; });
    emit(); void prepare().then(resolveReady, rejectReady); return entry;
  };
  const dispose = (): Promise<void> => {
    if (disposing) return disposing;
    let yes!: () => void, no!: (error: unknown) => void;
    disposing = new Promise<void>((resolve, reject) => { yes = resolve; no = reject; }); void disposing.catch(() => {});
    disposed = true; mode = 'retiring';
    let failed = false, failure: unknown;
    const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
    try { deps.resources.check(); } catch (error) { latch(error); }
    const intentRetirement = deps.resources.run(() => deps.retireOrdinaryNetwork?.(), true);
    void intentRetirement.catch(latch);
    emit();
    const privateClosing = activeClose ? safe(activeClose) : null;
    void (async () => {
      const collect = async (job: Promise<unknown>): Promise<void> => { try { await job; } catch (error) { latch(error); } };
      if (privateClosing) await collect(privateClosing);
      const previous = current, stopping = deps.resources.run(() => deps.stopOrdinary(), true); previous.abort.abort();
      await Promise.all([collect(stopping), collect(deps.resources.run(() => deps.retireSigners(), true)), collect(intentRetirement)]);
      await collect(deps.work.drain()); await collect(deps.resources.drain());
      await collect(deps.resources.run(() => deps.retireSigners(), true)); await collect(deps.resources.drain());
      try { deps.checkPrivateRetirement?.(); } catch (error) { if (!failed) { failed = true; failure = error; } }
      previous.cleanup = false; owner = null; activeClose = null; mode = 'retired'; emit(); if (failed) throw failure;
    })().then(yes, no); return disposing;
  };
  return Object.freeze({
    dispose,
    mode: (): SetupRootMode => mode,
    epoch(): OrdinaryEpoch { ordinary(current.epoch); return current.epoch; },
    assertOrdinary: (epoch: OrdinaryEpoch): void => ordinary(epoch),
    native<T>(epoch: OrdinaryEpoch, start: () => T): T {
      const state = epochs.get(epoch); if (!state || !state.cleanup) throw openingAborted(); return call(start);
    },
    /** New internal reads/RNG/SDK requests may run for the retained source core,
     * but never for an aborted target cohort. */
    assertLive(epoch: OrdinaryEpoch): void {
      const state = epochs.get(epoch); if (disposed || !state || state !== current || !state.cleanup || state.abort.signal.aborted || mode === 'target-preparing' || mode === 'target') throw openingAborted();
      deps.resources.check();
    },
    /** Old admitted native cleanup may finish while target is preparing. Native
     * providers are observation-neutral; this does not admit new UI operations. */
    assertCleanup(epoch: OrdinaryEpoch): void {
      const state = epochs.get(epoch); if (!state || !state.cleanup) throw openingAborted();
    },
    admit<T>(start: (epoch: OrdinaryEpoch) => T | PromiseLike<T>): Promise<T> {
      const epoch = current.epoch; ordinary(epoch); return deps.work.run(() => call(() => start(epoch)));
    },
    admitFor<T>(epoch: OrdinaryEpoch, start: () => T | PromiseLike<T>): Promise<T> {
      ordinary(epoch); return deps.work.run(() => call(start));
    },
    callback<T>(epoch: OrdinaryEpoch, start: () => T): T { ordinary(epoch); return call(start); },
    target: <T extends Closable>(create: (signal: AbortSignal, epoch: OrdinaryEpoch) => T | Promise<T>) => enter(true, true, create),
    source: <T extends Closable>(create: (signal: AbortSignal, epoch: OrdinaryEpoch) => T | Promise<T>) => enter(false, false, create),
    /** Separate finite source lane. Its caller must first close the retained
     * ceremony entry. No retired ordinary epoch is supplied to the new factory.
     * Only a separately authenticated native reader can later supply data. */
    sourceTransfer: <T extends Closable>(create: (signal: AbortSignal) => T | Promise<T>) => enter(false, true, signal => create(signal)),
    subscribe(listener: (mode: SetupRootMode) => void): () => void { listeners.add(listener); return () => { listeners.delete(listener); }; },
  });
}
