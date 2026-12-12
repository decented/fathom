/** Retirement observation only. It grants no publication or signing authority. */
export class RelayPhysicalWork {
  readonly settled: Promise<void>;
  private resolve!: () => void;
  private reject!: (reason: unknown) => void;
  private pending = 0;
  private terminal = false;
  private retired = false;
  private rejected = false;
  private failure: { reason: unknown } | null = null;
  constructor() {
    this.settled = new Promise<void>((yes, no) => { this.resolve = yes; this.reject = no; });
    void this.settled.catch(() => {});
  }
  reserve(): () => void {
    if (this.retired) throw Error('Physical relay work already retired');
    this.pending++;
    let released = false;
    return () => { if (!released) { released = true; this.pending--; this.check(); } };
  }
  fail(reason: unknown): void { this.failure ??= { reason }; this.check(); }
  finish(): void { this.terminal = true; this.check(); }
  call<T>(start: () => T, physicalFailure = true): T {
    const release = this.reserve();
    try { return start(); }
    catch (reason) { if (physicalFailure) this.fail(reason); throw reason; }
    finally { release(); }
  }
  observe<T>(start: () => T | PromiseLike<T>, physicalFailure = false): Promise<T> {
    const release = this.reserve();
    let value: T | PromiseLike<T>;
    try { value = start(); }
    catch (reason) { if (physicalFailure) this.fail(reason); release(); throw reason; }
    const actual = Promise.resolve(value).then(result => { release(); return result; }, reason => {
      if (physicalFailure) this.fail(reason);
      release(); throw reason;
    });
    void actual.catch(() => {}); return actual;
  }
  private check(): void {
    // A rejection is uncertainty, never positive retirement. Report its exact
    // cause promptly while every already reserved body continues to drain.
    if (this.failure && !this.rejected) { this.rejected = true; this.reject(this.failure.reason); }
    if (this.retired || !this.terminal || this.pending !== 0) return;
    this.retired = true;
    if (!this.failure) this.resolve();
  }
}
