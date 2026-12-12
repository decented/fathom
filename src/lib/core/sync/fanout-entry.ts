import { HEX64 } from '../bytes';
import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';

export interface FanoutOptions { expectedRecord: string; maxWraps?: number; signal?: AbortSignal }
export type FanoutAdmissionRefusal = 'invalid-options' | 'busy' | 'closed' | 'not-writer' | 'stale-record' | 'storage-error';
type FanoutAdmissionFailure = FanoutAdmissionRefusal | 'caller-cancelled';
export type FanoutResult<Reason extends string> =
  | { kind: 'committed' | 'unchanged'; recordId: string; created: number; existing: number; remaining: number; waitingForBindings: number; dispatch: 'blocked' }
  | { kind: 'refused'; reason: Reason };
export interface FanoutEntryDeps<Reason extends string> {
  scopes: Set<OpeningScope>;
  open(): boolean;
  writable(): boolean;
  snapshot(): Snapshot | null;
  keyAccessRevision(): string;
  /** Private composition owns the real writer and all dispatched work through settlement. */
  run(options: { expectedRecord: string; maxWraps: number; signal: AbortSignal }, scope: OpeningScope, check: () => void): Promise<FanoutResult<Reason>>;
}

class FanoutEntryError extends Error {
  constructor(readonly reason: FanoutAdmissionFailure) { super(reason); }
}
function fail(reason: FanoutAdmissionFailure): never { throw new FanoutEntryError(reason); }

/** Dedicated public-session admission; private composition owns every dispatched operation through settlement. */
export function createFanoutEntry<Reason extends string, Cancellation extends 'aborted' | 'cancelled'>(deps: FanoutEntryDeps<Reason>, cancellation: Cancellation): (input: FanoutOptions) => Promise<FanoutResult<Reason | FanoutAdmissionRefusal | Cancellation>> {
  let busy = false;
  return async input => {
    if (busy) return { kind: 'refused', reason: 'busy' };
    busy = true;
    const parent = new OpeningScope(), caller = new OpeningScope();
    let work: OpeningScope | null = null, callerAborted = false, readingOptions = false, pinned = false;
    let frozen: Snapshot | null = null, revision = '', detach = (): void => {};
    const check = (): void => {
      if (!deps.open()) fail('closed');
      if (!deps.writable()) fail('not-writer');
      if (callerAborted) fail('caller-cancelled');
      if (parent.signal.aborted) fail('stale-record');
      if (pinned && (deps.snapshot() !== frozen || deps.keyAccessRevision() !== revision)) { parent.cancel(); fail('stale-record'); }
    };
    try {
      deps.scopes.add(parent); check();
      frozen = deps.snapshot(); check(); revision = deps.keyAccessRevision(); check(); pinned = true; check();
      readingOptions = true;
      if (!input || typeof input !== 'object' || Array.isArray(input)) fail('invalid-options');
      const keys = Reflect.ownKeys(input); check();
      if (keys.length < 1 || keys.length > 3 || !keys.includes('expectedRecord')
        || keys.some(key => key !== 'expectedRecord' && key !== 'maxWraps' && key !== 'signal')) fail('invalid-options');
      const read = <Key extends keyof FanoutOptions>(key: Key): FanoutOptions[Key] => {
        check(); const own = Object.hasOwn(input, key); check();
        if (!own) fail('invalid-options');
        const value = input[key]; check(); return value;
      };
      const expectedRecord = read('expectedRecord');
      const requested = keys.includes('maxWraps') ? read('maxWraps') : undefined;
      const signal = keys.includes('signal') ? read('signal') : undefined;
      const maxWraps = requested === undefined ? 8 : requested;
      if (typeof expectedRecord !== 'string' || expectedRecord.length !== 64 || !HEX64.test(expectedRecord)
        || !Number.isSafeInteger(maxWraps) || maxWraps < 1 || maxWraps > 32) fail('invalid-options');
      if (signal !== undefined) {
        if (!signal || typeof signal !== 'object') fail('invalid-options');
        const add = signal.addEventListener; check();
        const remove = signal.removeEventListener; check();
        const initiallyAborted = signal.aborted; check();
        if (typeof add !== 'function' || typeof remove !== 'function' || typeof initiallyAborted !== 'boolean') fail('invalid-options');
        const abort = (): void => { callerAborted = true; caller.cancel(); parent.cancel(); };
        if (initiallyAborted) { abort(); check(); }
        detach = () => remove.call(signal, 'abort', abort);
        add.call(signal, 'abort', abort, { once: true }); check();
        const aborted = signal.aborted; check(); if (typeof aborted !== 'boolean') fail('invalid-options');
        if (aborted) { abort(); check(); }
      }
      readingOptions = false; check();
      // Producer retirement cancels only this child. The parent remains valid for the final unchanged-result guard.
      work = new OpeningScope(parent.signal);
      const run = deps.run; check();
      const result = await run.call(deps, { expectedRecord, maxWraps, signal: caller.signal }, work, check);
      if (result.kind === 'committed') return result;
      check(); return result;
    } catch (error) {
      let reason: FanoutAdmissionFailure = error instanceof FanoutEntryError ? error.reason : readingOptions ? 'invalid-options' : 'storage-error';
      try { check(); } catch (current) { if (current instanceof FanoutEntryError) reason = current.reason; }
      return { kind: 'refused', reason: reason === 'caller-cancelled' ? cancellation : reason };
    } finally {
      work?.cancel(); parent.cancel(); caller.cancel();
      try { detach(); } catch { /* caller cleanup cannot alter a known result or retain the slot */ }
      deps.scopes.delete(parent); busy = false;
    }
  };
}
