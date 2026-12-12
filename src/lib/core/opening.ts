/** A cancelled opening is control flow, not a corrupt profile or a failed PIN. */
export function openingAborted(): Error {
  return Object.assign(new Error('the opening was cancelled'), { name: 'AbortError' });
}

/** Owns provisional resources until an opening hands them to its returned session.
 * Cancellation invalidates known resources immediately and disposes values returned by late acquisitions.
 * It cannot undo a platform transaction already dispatched, or cancel provider-owned crypto work.
 */
export class OpeningScope {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly cleanups = new Set<() => void | Promise<void>>();
  private finished = false;
  private retiring = false;
  private readonly actual = new Set<object>();
  private physicalFailed = false;
  private physicalFailure: unknown;
  private physicalSettled = false;
  private resolvePhysical!: () => void;
  private rejectPhysical!: (error: unknown) => void;
  private readonly physical = new Promise<void>((resolve, reject) => { this.resolvePhysical = resolve; this.rejectPhysical = reject; });
  private readonly externalAbort = (): void => this.cancel();

  constructor(private readonly external?: AbortSignal) {
    void this.physical.catch(() => {});
    if (external?.aborted) this.cancel();
    else external?.addEventListener('abort', this.externalAbort, { once: true });
  }

  check(): void {
    if (this.signal.aborted) throw openingAborted();
  }

  /** Private observation only. Logical cancel/wait remains prompt; this resolves
   * only after handoff/cancel AND every admitted actual operation/late cleanup.
   * A real cleanup rejection remains observable, including falsy causes.
   * Root admission must separately own the surrounding actual operation and the
   * resources transferred by finish; this is not a root/phase readiness grant. */
  retired(): Promise<void> { return this.physical; }

  private settlePhysical(): void {
    if (this.physicalSettled || this.retiring || !this.finished && !this.signal.aborted || this.actual.size) return;
    this.physicalSettled = true;
    if (this.physicalFailed) this.rejectPhysical(this.physicalFailure); else this.resolvePhysical();
  }
  private reserve(): () => void {
    const token = {}; this.actual.add(token);
    return () => { this.actual.delete(token); this.settlePhysical(); };
  }
  private cleanupFailure(error: unknown): void {
    if (!this.physicalFailed) { this.physicalFailed = true; this.physicalFailure = error; }
  }
  private dispose(cleanup: () => void | Promise<void>): void {
    // Reserve before invoking a cleanup getter/body that can reenter cancel.
    const done = this.reserve();
    try {
      const result = cleanup();
      if (result === undefined) done();
      else void Promise.resolve(result).then(done, error => { this.cleanupFailure(error); done(); });
    } catch (error) {
      // One failing cleanup cannot retain other known memory/handles. The
      // physical observer nevertheless receives its exact real failure.
      this.cleanupFailure(error); done();
    }
  }

  /** Registers known memory/handles synchronously. The returned function relinquishes ownership. */
  defer(cleanup: () => void | Promise<void>): () => void {
    if (this.signal.aborted) this.dispose(cleanup);
    else if (!this.finished) this.cleanups.add(cleanup);
    return () => { this.cleanups.delete(cleanup); };
  }

  cancel(): void {
    if (this.finished || this.signal.aborted) return;
    // Abort listeners can synchronously register cleanup, so retirement must not
    // settle before the entire invalidation/cleanup dispatch has completed.
    this.retiring = true;
    try {
      this.controller.abort();
      try { this.external?.removeEventListener('abort', this.externalAbort); } catch (error) { this.cleanupFailure(error); }
      for (const cleanup of this.cleanups) this.dispose(cleanup);
      this.cleanups.clear();
    } finally { this.retiring = false; this.settlePhysical(); }
  }

  /** Handoff succeeds only while live. Later caller aborts cannot invalidate the returned session. */
  finish(): void {
    this.check(); this.finished = true; this.retiring = true;
    try {
      try { this.external?.removeEventListener('abort', this.externalAbort); } catch (error) { this.cleanupFailure(error); }
      this.cleanups.clear();
    } finally { this.retiring = false; this.settlePhysical(); }
  }

  wait<T>(start: () => T | PromiseLike<T>, lateDispose?: (value: T) => void | Promise<void>): Promise<T> {
    return this.run(start, lateDispose, false);
  }

  /** The value becomes scope-owned before the awaiting continuation can run. */
  acquire<T>(start: () => T | PromiseLike<T>, dispose: (value: T) => void | Promise<void>): Promise<T> {
    return this.run(start, dispose, true);
  }

  private run<T>(start: () => T | PromiseLike<T>, dispose: ((value: T) => void | Promise<void>) | undefined, own: boolean): Promise<T> {
    this.check(); if (this.finished) throw openingAborted();
    const actualDone = this.reserve();
    return new Promise<T>((resolve, reject) => {
      const aborted = (): void => reject(openingAborted());
      this.signal.addEventListener('abort', aborted, { once: true });
      let pending: T | PromiseLike<T>;
      try {
        this.check();
        pending = start();
      } catch (error) {
        this.signal.removeEventListener('abort', aborted);
        actualDone(); reject(error);
        return;
      }
      Promise.resolve(pending).then((value) => {
        try {
          this.signal.removeEventListener('abort', aborted);
          if (this.signal.aborted) {
            if (dispose) this.dispose(() => dispose(value));
            reject(openingAborted());
          } else {
            if (own && dispose) this.defer(() => dispose(value));
            resolve(value);
          }
        } finally { actualDone(); }
      }, (error: unknown) => {
        try {
          this.signal.removeEventListener('abort', aborted);
          reject(this.signal.aborted ? openingAborted() : error);
        } finally { actualDone(); }
      });
    });
  }
}
