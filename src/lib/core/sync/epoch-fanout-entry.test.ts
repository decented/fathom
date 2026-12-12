import { describe, expect, it, vi } from 'vitest';
import type { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import { createEpochFanoutEntry } from './epoch-fanout-entry';
import { createRecordFanoutEntry } from './record-fanout-entry';
import type { FanoutEntryDeps, FanoutResult } from './fanout-entry';
import type { EnsureFamilyEpochFanoutOptions, FamilyEpochFanoutResult } from './epoch-fanout-types';

const HEAD = 'ab'.repeat(32);
const unchanged = (): Extract<FamilyEpochFanoutResult, { kind: 'committed' | 'unchanged' }> => ({ kind: 'unchanged', recordId: HEAD, created: 0, existing: 1, remaining: 0, waitingForBindings: 0, dispatch: 'blocked' });
function gate<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
const flush = async () => { for (let index = 0; index < 8; index++) await Promise.resolve(); };

describe.each(['epoch', 'record'] as const)('private outgoing %s admission ownership', kind => {
  const cancellation = kind === 'epoch' ? 'cancelled' : 'aborted';
  function harness() {
    // Admission compares opaque immutable Snapshot identity; no fabricated ledger is used to authorize keys or recipients.
    let snapshot = {} as Snapshot, revision = '1:1', open = true, writable = true;
    const scopes = new Set<OpeningScope>(), run = vi.fn<FanoutEntryDeps<'stale-record'>['run']>(async (_options, scope) => { scope.cancel(); return unchanged(); });
    const deps: FanoutEntryDeps<'stale-record'> = { scopes, open: () => open, writable: () => writable, snapshot: () => snapshot, keyAccessRevision: () => revision, run };
    const factory = kind === 'epoch' ? createEpochFanoutEntry : createRecordFanoutEntry;
    const entry = factory(deps);
    return { scopes, run, deps, entry, close: () => { open = false; }, readOnly: () => { writable = false; },
      revise: () => { revision = '1:2'; }, replaceSnapshot: () => { snapshot = {} as Snapshot; } };
  }

  it('captures each caller field once, defaults new-wrap count, and accepts normal child retirement without cancelling unchanged success', async () => {
    const h = harness(), getHead = vi.fn(() => HEAD), getMax = vi.fn(() => undefined), getSignal = vi.fn(() => undefined);
    expect(await h.entry({ get expectedRecord() { return getHead(); }, get maxWraps() { return getMax(); }, get signal() { return getSignal(); } })).toEqual(unchanged());
    expect(getHead).toHaveBeenCalledTimes(1); expect(getMax).toHaveBeenCalledTimes(1); expect(getSignal).toHaveBeenCalledTimes(1);
    expect(h.run.mock.calls[0]![0]).toMatchObject({ expectedRecord: HEAD, maxWraps: 8 }); expect(h.scopes.size).toBe(0);
  });

  it('reserves and registers before a caller getter reenters, without reading any second-call field', async () => {
    const h = harness(), secondRead = vi.fn(() => HEAD); let second!: Promise<FanoutResult<string>>;
    await h.entry({ get expectedRecord() { expect(h.scopes.size).toBe(1); second = h.entry({ get expectedRecord() { return secondRead(); } }); return HEAD; } });
    expect(await second).toEqual({ kind: 'refused', reason: 'busy' }); expect(secondRead).not.toHaveBeenCalled(); expect(h.run).toHaveBeenCalledTimes(1);
  });

  it.each([1, 32])('admits the exact valid new-wrap bound %s', async maxWraps => {
    const h = harness(); expect(await h.entry({ expectedRecord: HEAD, maxWraps })).toEqual(unchanged());
    expect(h.run.mock.calls[0]![0].maxWraps).toBe(maxWraps);
  });

  it('stops before descriptor traps when ownKeys closes admission', async () => {
    const h = harness(), descriptors = vi.fn();
    const input = new Proxy({ expectedRecord: HEAD }, {
      ownKeys(target) { h.close(); return Reflect.ownKeys(target); },
      getOwnPropertyDescriptor(target, key) { descriptors(); return Reflect.getOwnPropertyDescriptor(target, key); },
    });
    expect(await h.entry(input)).toEqual({ kind: 'refused', reason: 'closed' });
    expect(descriptors).not.toHaveBeenCalled(); expect(h.run).not.toHaveBeenCalled();
  });
  it.each(['symbol', 'non-enumerable', 'inherited-required'] as const)('rejects %s selectors before reading their values', async shape => {
    const h = harness(), getter = vi.fn(() => HEAD);
    const input = shape === 'inherited-required' ? Object.create({ get expectedRecord() { return getter(); } }) : { get expectedRecord() { return getter(); } };
    if (shape === 'symbol') Object.defineProperty(input, Symbol('unsupported'), { value: true });
    if (shape === 'non-enumerable') Object.defineProperty(input, 'unsupported', { value: true });
    expect(await h.entry(input)).toEqual({ kind: 'refused', reason: 'invalid-options' });
    expect(getter).not.toHaveBeenCalled(); expect(h.run).not.toHaveBeenCalled();
  });
  it('does not read inherited optional selector getters', async () => {
    const h = harness(), getter = vi.fn(() => { throw Error('inherited optional getter'); });
    const input = Object.create({ get maxWraps() { return getter(); }, get signal() { return getter(); } });
    Object.defineProperty(input, 'expectedRecord', { value: HEAD, enumerable: true });
    expect(await h.entry(input)).toEqual(unchanged()); expect(getter).not.toHaveBeenCalled();
    expect(h.run.mock.calls[0]![0].maxWraps).toBe(8);
  });
  it('reserves before proxy enumeration/descriptor traps and rejects unknown fields without invoking their getters', async () => {
    const h = harness(), bad = vi.fn(() => HEAD); let reentry!: Promise<FanoutResult<string>>;
    const input = new Proxy({ expectedRecord: HEAD, get surprise() { return bad(); } }, { ownKeys(target) { reentry = h.entry({ expectedRecord: HEAD }); return Reflect.ownKeys(target); } });
    expect(await h.entry(input)).toEqual({ kind: 'refused', reason: 'invalid-options' }); expect(await reentry).toEqual({ kind: 'refused', reason: 'busy' });
    expect(bad).not.toHaveBeenCalled(); expect(h.run).not.toHaveBeenCalled(); expect(h.scopes.size).toBe(0);
  });

  it.each(['close', 'revise', 'replaceSnapshot'] as const)('stops before the next caller getter after expectedRecord triggers %s', async action => {
    const h = harness(), next = vi.fn(() => 1);
    const result = await h.entry({ get expectedRecord() { h[action](); return HEAD; }, get maxWraps() { return next(); } });
    expect(result).toEqual({ kind: 'refused', reason: action === 'close' ? 'closed' : 'stale-record' }); expect(next).not.toHaveBeenCalled(); expect(h.run).not.toHaveBeenCalled();
  });

  it('honors native registered-scope revocation before reading a later caller field', async () => {
    const h = harness(), later = vi.fn();
    expect(await h.entry({ get expectedRecord() { for (const scope of h.scopes) scope.cancel(); return HEAD; }, get signal() { later(); return undefined; } }))
      .toEqual({ kind: 'refused', reason: 'stale-record' }); expect(later).not.toHaveBeenCalled(); expect(h.run).not.toHaveBeenCalled();
  });

  it.each([0, 33, 1.5, NaN, Infinity, null, '1'])('refuses invalid new-wrap count %s without invoking work', async value => {
    const h = harness(); expect(await h.entry({ expectedRecord: HEAD, maxWraps: value as number })).toEqual({ kind: 'refused', reason: 'invalid-options' }); expect(h.run).not.toHaveBeenCalled();
  });

  it.each([null, [], {}, { expectedRecord: HEAD + '\n' }, { expectedRecord: 'AB'.repeat(32) }, { expectedRecord: HEAD, signal: null }])('refuses malformed options %# before invoking work', async input => {
    const h = harness(); expect(await h.entry(input as EnsureFamilyEpochFanoutOptions)).toEqual({ kind: 'refused', reason: 'invalid-options' }); expect(h.run).not.toHaveBeenCalled();
  });

  it('keeps the slot and registered parent until a caller-cancelled physical promise settles', async () => {
    const h = harness(), started = gate<void>(), finish = gate<void>(), abort = new AbortController(); let child!: OpeningScope;
    h.run.mockImplementation(async (options, scope) => { child = scope; expect(options.signal).not.toBe(abort.signal); started.resolve(); await finish.promise; return { kind: 'refused', reason: 'stale-record' }; });
    let settled = false; const first = h.entry({ expectedRecord: HEAD, signal: abort.signal }).then(result => { settled = true; return result; });
    await started.promise; abort.abort(); await flush(); expect(child.signal.aborted).toBe(true); expect(settled).toBe(false); expect(h.scopes.size).toBe(1);
    expect(await h.entry({ get expectedRecord(): string { throw Error('must not read'); } })).toEqual({ kind: 'refused', reason: 'busy' });
    finish.resolve(); expect(await first).toEqual({ kind: 'refused', reason: cancellation }); expect(h.scopes.size).toBe(0);
    h.run.mockResolvedValueOnce(unchanged()); expect(await h.entry({ expectedRecord: HEAD })).toEqual(unchanged());
  });

  it('keeps context revocation separate from the owned caller signal', async () => {
    const h = harness(), started = gate<void>(), finish = gate<void>(); let callerSignal!: AbortSignal;
    h.run.mockImplementation(async (options, scope) => { callerSignal = options.signal; started.resolve(); await finish.promise; scope.cancel(); return unchanged(); });
    const result = h.entry({ expectedRecord: HEAD }); await started.promise; for (const parent of h.scopes) parent.cancel();
    expect(callerSignal.aborted).toBe(false); finish.resolve(); expect(await result).toEqual({ kind: 'refused', reason: 'stale-record' });
  });

  it.each(['close', 'revise', 'replaceSnapshot'] as const)('guards unchanged return after %s during physical work', async action => {
    const h = harness(); h.run.mockImplementation(async (_options, scope) => { scope.cancel(); h[action](); return unchanged(); });
    expect(await h.entry({ expectedRecord: HEAD })).toEqual({ kind: 'refused', reason: action === 'close' ? 'closed' : 'stale-record' });
  });

  it('preserves a known committed result through caller cancellation, closure, changed revision and throwing signal cleanup', async () => {
    const h = harness(); let abort!: () => void;
    const signal = { aborted: false, addEventListener(_event: string, fn: () => void) { abort = fn; }, removeEventListener() { throw Error('detach'); } } as unknown as AbortSignal;
    const committed = { ...unchanged(), kind: 'committed' as const, created: 1, existing: 0 };
    h.run.mockImplementation(async (_options, scope) => { abort(); h.close(); h.revise(); scope.cancel(); return committed; });
    expect(await h.entry({ expectedRecord: HEAD, signal })).toEqual(committed); expect(h.scopes.size).toBe(0);
    expect(await h.entry({ expectedRecord: HEAD })).toEqual({ kind: 'refused', reason: 'closed' });
  });

  it('refuses an already aborted native caller signal before starting lazy or protected work', async () => {
    const h = harness(), abort = new AbortController(); abort.abort();
    expect(await h.entry({ expectedRecord: HEAD, signal: abort.signal })).toEqual({ kind: 'refused', reason: cancellation });
    expect(h.run).not.toHaveBeenCalled(); expect(h.scopes.size).toBe(0);
  });

  it('fences a reentrant signal-method getter before reading or calling another signal port', async () => {
    const h = harness(), remove = vi.fn(), add = vi.fn();
    const signal = { get addEventListener() { h.close(); return add; }, get removeEventListener() { remove(); return () => {}; }, aborted: false } as unknown as AbortSignal;
    expect(await h.entry({ expectedRecord: HEAD, signal })).toEqual({ kind: 'refused', reason: 'closed' }); expect(remove).not.toHaveBeenCalled(); expect(add).not.toHaveBeenCalled();
  });

  it('retires an abort dispatched synchronously during listener registration before any work starts', async () => {
    const h = harness(), remove = vi.fn();
    const signal = { aborted: false, addEventListener(_event: string, abort: () => void) { abort(); }, removeEventListener: remove } as unknown as AbortSignal;
    expect(await h.entry({ expectedRecord: HEAD, signal })).toEqual({ kind: 'refused', reason: cancellation }); expect(h.run).not.toHaveBeenCalled(); expect(remove).toHaveBeenCalledTimes(1);
  });

  it('detaches partial listener registration on a throwing add and releases the slot for a retry', async () => {
    const h = harness(), remove = vi.fn();
    const signal = { aborted: false, addEventListener() { throw Error('partial add'); }, removeEventListener: remove } as unknown as AbortSignal;
    expect(await h.entry({ expectedRecord: HEAD, signal })).toEqual({ kind: 'refused', reason: 'invalid-options' }); expect(remove).toHaveBeenCalledTimes(1);
    expect(await h.entry({ expectedRecord: HEAD })).toEqual(unchanged());
  });

  it('gives close/cancellation/context refusal precedence over a late rejected loader without exposing the raw error', async () => {
    const h = harness(); h.run.mockImplementation(async () => { h.close(); throw Error('private loader diagnostic'); });
    expect(await h.entry({ expectedRecord: HEAD })).toEqual({ kind: 'refused', reason: 'closed' });
  });

  it('refuses closed and read-only contexts without invoking caller getters', async () => {
    for (const state of ['close', 'readOnly'] as const) {
      const h = harness(); h[state](); const getter = vi.fn(() => HEAD);
      expect(await h.entry({ get expectedRecord() { return getter(); } })).toEqual({ kind: 'refused', reason: state === 'close' ? 'closed' : 'not-writer' });
      expect(getter).not.toHaveBeenCalled(); expect(h.run).not.toHaveBeenCalled();
    }
  });
});
