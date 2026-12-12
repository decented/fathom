import type { Fathom, Snapshot } from '../core';
import type { Environment } from './runtime-ports';
import { captureOwnedOperationPromises } from './owned-operation-promises';

export interface RuntimeAction<Result> {
  readonly operation: { readonly result: Promise<Result>; readonly settled: Promise<void>; cancel(): void };
  start(): void;
  changed(): void;
  close(): Promise<void>;
}
export interface LazyRuntimeActionPorts<Module, Input, Result> {
  active(): boolean;
  current(): Fathom | null;
  environment(): Environment;
  capture(input: unknown, current: () => boolean): Input | null;
  load(): Promise<Module>;
  create(module: Module, input: Input, current: () => Fathom | null, active: () => boolean, environment: () => Environment): RuntimeAction<Result> | null;
  refused(reason: 'closed' | 'cancelled' | 'permission-required' | 'storage-error' | 'no-family' | 'stale-scope'): Result;
  retiring(): void;
  onError?(cause: unknown): void;
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); void promise.catch(() => {});
  return { promise, resolve, reject };
}

/** The existing coordinator owner retains this import and its actual child.
 * Core/record/key scope stays fixed; the child reserves its actual finite cut. */
export function createLazyRuntimeAction<Module, Input, Result>(ports: LazyRuntimeActionPorts<Module, Input, Result>, input: unknown): RuntimeAction<Result> {
  const answer = deferred<Result>(), done = deferred<void>();
  let started = false, closed = false, answered = false, failed = false, failure: unknown, checking = false;
  let core: Fathom | null = null, snapshot: Snapshot | null = null, access: string | null = null, env: Environment | null = null;
  let child: RuntimeAction<Result> | null = null, adopting = false, childClose: Promise<void> | null = null;
  let physical: ReturnType<typeof captureOwnedOperationPromises<Result>> | null = null;
  let offCore = () => {}, offEnv = () => {};
  const respond = (value: Result): void => { if (!answered) { answered = true; answer.resolve(value); } };
  const refuse = (reason: Parameters<typeof ports.refused>[0]): void => respond(ports.refused(reason));
  function hold(cause: unknown): void {
    if (!failed) { failed = true; failure = cause; }
    try { ports.onError?.call(undefined, cause); } catch { /* Reporting grants no authority. */ }
  }
  const cleanup = (run: () => void): void => { try { run(); } catch (cause) { hold(cause); } };
  const admitted = (): boolean => !closed && !failed && ports.active() && !closed && !failed;
  function current(): Fathom | null {
    if (!admitted() || !core || !snapshot || !env) return null;
    const read = ports.current; if (!admitted() || read.call(undefined) !== core || !admitted()) return null;
    const peek = core.snapshot; if (!admitted()) return null; const view = peek.call(core);
    if (!admitted() || !view || view.ledger.record.eventId !== snapshot.ledger.record.eventId) return null;
    const revision = core.keyAccessRevision; if (!admitted() || revision !== access) return null;
    const visible = env.visible; if (!admitted() || !visible.call(env) || !admitted()) return null;
    const online = env.online; if (!admitted() || !online.call(env) || !admitted()) return null;
    const latest = ports.current; return admitted() && latest.call(undefined) === core && admitted() ? core : null;
  }
  const active = (): boolean => current() !== null;
  function unwatch(): void {
    const first = offCore, second = offEnv; offCore = offEnv = () => {};
    cleanup(first); cleanup(second);
  }
  function closeChild(): Promise<void> {
    if (childClose) return childClose; if (!child || adopting) return Promise.resolve();
    const closedChild = deferred<void>(); childClose = closedChild.promise;
    try { const close = child.close; Promise.resolve(close.call(child)).then(closedChild.resolve, cause => { hold(cause); closedChild.reject(cause); }); }
    catch (cause) { hold(cause); closedChild.reject(cause); }
    return childClose;
  }
  function close(): Promise<void> {
    if (!closed) {
      closed = true; input = undefined;
      // An attached child's own result determines whether finish or cancel won.
      if (!child) refuse('cancelled');
      unwatch(); if (!adopting) void closeChild().catch(() => {});
      if (!started) done.resolve();
    }
    return done.promise;
  }
  function retiring(): void { if (closed) return; try { ports.retiring(); } catch (cause) { hold(cause); } finally { void close(); } }
  function failedWork(cause: unknown): void { hold(cause); refuse('storage-error'); retiring(); }
  function changed(): void {
    if (!started || closed || checking) return; checking = true;
    try {
      if (!active()) { retiring(); return; }
      if (child && !adopting) { const notify = child.changed; if (active()) notify.call(child); }
    } catch (cause) { failedWork(cause); } finally { checking = false; }
  }
  async function run(): Promise<void> {
    try {
      if (!admitted()) { refuse('closed'); return; }
      const capture = ports.capture; if (!admitted()) { refuse('cancelled'); return; }
      const captured = capture.call(undefined, input, admitted); input = undefined;
      if (!captured) { refuse(closed ? 'cancelled' : 'permission-required'); return; }
      const read = ports.current; if (!admitted()) { refuse('cancelled'); return; } core = read.call(undefined);
      if (!admitted() || !core) { refuse('closed'); return; }
      const peek = core.snapshot; if (!admitted()) { refuse('cancelled'); return; } snapshot = peek.call(core);
      if (!admitted()) { refuse('cancelled'); return; } if (!snapshot) { refuse('no-family'); return; }
      access = core.keyAccessRevision; if (!admitted()) { refuse('cancelled'); return; }
      const environment = ports.environment; if (!admitted()) { refuse('cancelled'); return; } env = environment.call(undefined);
      if (!active()) { refuse('cancelled'); return; }
      const subscribeEnv = env.subscribe; if (!active()) { refuse('cancelled'); return; }
      offEnv = subscribeEnv.call(env, event => { if (event === 'hidden' || event === 'offline') retiring(); });
      if (!active()) { refuse('cancelled'); return; } const subscribe = core.subscribe; if (!active()) { refuse('cancelled'); return; } offCore = subscribe.call(core, changed);
      if (!active()) { refuse('cancelled'); return; } const load = ports.load; if (!active()) { refuse('cancelled'); return; }
      const module = await load.call(undefined); if (!active()) { refuse('cancelled'); return; }
      const create = ports.create; if (!active()) { refuse('cancelled'); return; }
      child = create.call(undefined, module, captured, current, active, () => env!);
      if (!child) { refuse('cancelled'); return; }
      adopting = true;
      try { physical = captureOwnedOperationPromises(child.operation); } finally { adopting = false; }
      void physical.result.then(respond, failedWork); void physical.settled.then(undefined, failedWork);
      for (const cause of physical.captureFailures) failedWork(cause);
      if (!active()) void closeChild().catch(() => {});
      else {
        const start = child.start;
        if (active()) { start.call(child); unwatch(); if (failed) retiring(); }
        else void closeChild().catch(() => {});
      }
      await Promise.allSettled([physical.result, physical.settled]);
    } catch (cause) { failedWork(cause); }
    finally {
      adopting = false; unwatch();
      try { await closeChild(); } catch { /* The exact failure remains sticky. */ }
      if (physical) await Promise.allSettled([physical.result, physical.settled]);
      input = undefined;
      if (!answered) refuse(closed ? 'cancelled' : 'storage-error');
      if (failed) done.reject(failure); else done.resolve();
    }
  }
  return Object.freeze({ operation: Object.freeze({ result: answer.promise, settled: done.promise, cancel: retiring }),
    start() { if (started || closed) return; started = true; void run(); }, changed, close });
}
