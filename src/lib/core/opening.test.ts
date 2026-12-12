import { describe, expect, it, vi } from 'vitest';
import { OpeningScope } from './opening';

function gate<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('opening resource ownership', () => {
  it('wipes known resources synchronously and disposes late acquisitions exactly once', async () => {
    const abort = new AbortController();
    const scope = new OpeningScope(abort.signal);
    const key = new Uint8Array(32).fill(7);
    scope.defer(() => { key.fill(0); });
    const pending = gate<{ close(): void }>();
    const close = vi.fn();
    const opening = scope.acquire(() => pending.promise, (value) => value.close());
    const cancelled = expect(opening).rejects.toMatchObject({ name: 'AbortError' });
    abort.abort();
    expect(key.every((byte) => byte === 0)).toBe(true);
    await cancelled;
    pending.resolve({ close });
    await Promise.resolve();
    scope.cancel();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('owns a resolved value before its awaiting continuation resumes', async () => {
    const scope = new OpeningScope();
    const bytes = new Uint8Array(4).fill(9);
    const acquired = scope.acquire(() => bytes, (value) => { value.fill(0); });
    await Promise.resolve();
    scope.cancel();
    expect(await acquired).toBe(bytes);
    expect(bytes).toEqual(new Uint8Array(4));
    expect(() => scope.finish()).toThrowError(expect.objectContaining({ name: 'AbortError' }));
  });

  it('does no work when pre-aborted and observes a late rejection without running later work', async () => {
    const abort = new AbortController();
    abort.abort();
    const start = vi.fn();
    expect(() => new OpeningScope(abort.signal).wait(start)).toThrowError(expect.objectContaining({ name: 'AbortError' }));
    expect(start).not.toHaveBeenCalled();
    const scope = new OpeningScope();
    const pending = gate<void>();
    const p = scope.wait(() => pending.promise);
    const refusal = expect(p).rejects.toMatchObject({ name: 'AbortError' });
    scope.cancel();
    await refusal;
    pending.reject(new Error('late platform failure'));
    await Promise.resolve();
  });

  it('hands resources off and removes caller cancellation after success', async () => {
    const abort = new AbortController();
    const scope = new OpeningScope(abort.signal);
    const dispose = vi.fn();
    await scope.acquire(() => 'resource', dispose);
    scope.finish();
    abort.abort();
    scope.cancel();
    expect(scope.signal.aborted).toBe(false);
    expect(dispose).not.toHaveBeenCalled();
  });

  it('keeps cleaning if one disposer throws or rejects and supports released resources', async () => {
    const scope = new OpeningScope();
    const released = vi.fn();
    scope.defer(released)();
    scope.defer(() => { throw new Error('cleanup failed'); });
    scope.defer(async () => { throw new Error('async cleanup failed'); });
    const next = vi.fn();
    scope.defer(next);
    scope.cancel();
    scope.cancel();
    await Promise.resolve();
    expect(next).toHaveBeenCalledTimes(1);
    expect(released).not.toHaveBeenCalled();
  });
});
