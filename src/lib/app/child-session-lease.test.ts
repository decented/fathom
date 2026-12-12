import { describe, expect, it, vi } from 'vitest';
import { sessionKeys } from '../../../test/fakes/runtime-fakes';
import { inProcessLocks, memoryKeyStore } from '../core';
import { insecureSeededRng } from '../core/ports';
import { childSessionLockName, Stop, withChildSession } from './child-profile';

const row = { id: '11'.repeat(16), person: '22'.repeat(32), device: '33'.repeat(32) };
function ports() {
  return {
    locks: inProcessLocks(), clock: { nowSeconds: () => 1 }, rng: insecureSeededRng('child-session-lease'),
    openChildKeyStore: vi.fn(async () => { throw new Error('unexpected child unlock'); }),
    openStore: vi.fn(async () => { throw new Error('unexpected child store open'); }),
  };
}

describe('brief child session KeyStore ownership', () => {
  it('refuses a busy child session before reading or unlocking its KeyStore', async () => {
    const p = ports(), held = await p.locks.tryHold(childSessionLockName(row.id));
    const work = vi.fn();
    try {
      expect(await withChildSession(p, row, new Uint8Array(32), null, work)).toEqual({ ok: false, reason: 'busy' });
      expect(p.openChildKeyStore).not.toHaveBeenCalled();
      expect(p.openStore).not.toHaveBeenCalled();
      expect(work).not.toHaveBeenCalled();
    } finally { held?.release(); }
  });

  it('prevents a second unlock during a pending first unlock, then releases only after locking the cancelled result', async () => {
    const p = ports(), abort = new AbortController(), keys = sessionKeys(memoryKeyStore());
    let release!: (value: typeof keys) => void;
    const openChildKeyStore = vi.fn(() => new Promise<typeof keys>((done) => { release = done; }));
    const owned = { ...p, openChildKeyStore };
    const first = withChildSession(owned, row, new Uint8Array(32), null, vi.fn(), abort.signal);
    const stopped = expect(first).rejects.toBeInstanceOf(Stop);
    for (let i = 0; i < 20 && !release; i++) await Promise.resolve();
    expect(release).toBeDefined();
    expect(await withChildSession(owned, row, new Uint8Array(32), null, vi.fn())).toEqual({ ok: false, reason: 'busy' });
    expect(openChildKeyStore).toHaveBeenCalledTimes(1);
    abort.abort(); release(keys); await stopped;
    expect(keys.locksCalled).toBe(1);
    expect(p.openStore).not.toHaveBeenCalled();
    const next = await p.locks.tryHold(childSessionLockName(row.id));
    expect(next).not.toBeNull(); next?.release();
  });

  it('releases ownership after an unlock failure', async () => {
    const p = ports();
    await expect(withChildSession(p, row, new Uint8Array(32), null, vi.fn())).rejects.toThrow('unexpected child unlock');
    const next = await p.locks.tryHold(childSessionLockName(row.id));
    expect(next).not.toBeNull(); next?.release();
  });
});
