import { describe, expect, it } from 'vitest';
import { toHex } from './bytes';
import { cryptoRng, fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore, memoryKV } from './ports';

describe('insecureSeededRng', () => {
  it('is deterministic per seed and differs across seeds', () => {
    expect(toHex(insecureSeededRng('a').bytes(40))).toBe(toHex(insecureSeededRng('a').bytes(40)));
    expect(toHex(insecureSeededRng('a').bytes(16))).not.toBe(toHex(insecureSeededRng('b').bytes(16)));
  });
  it('continues the stream across calls', () => {
    const r = insecureSeededRng('a');
    const joined = toHex(r.bytes(10)) + toHex(r.bytes(30));
    expect(joined).toBe(toHex(insecureSeededRng('a').bytes(40)));
  });
});

describe('cryptoRng', () => {
  it('returns the requested length', () => {
    expect(cryptoRng.bytes(32)).toHaveLength(32);
  });
});

describe('fixedClock', () => {
  it('returns its time', () => {
    expect(fixedClock(1_700_000_000).nowSeconds()).toBe(1_700_000_000);
  });
});

describe('memoryKeyStore', () => {
  it('stores copies, not references', async () => {
    const ks = memoryKeyStore();
    const v = Uint8Array.of(1, 2);
    await ks.put('k', v);
    v[0] = 9;
    expect(Array.from((await ks.get('k'))!)).toEqual([1, 2]);
    await ks.delete('k');
    expect(await ks.get('k')).toBeNull();
  });
});

describe('inProcessLocks', () => {
  it('runs holders of the same lock one at a time', async () => {
    const locks = inProcessLocks();
    const order: string[] = [];
    const slow = locks.withLock('db', async () => {
      order.push('a-start');
      await new Promise((r) => setTimeout(r, 20));
      order.push('a-end');
    });
    const fast = locks.withLock('db', async () => {
      order.push('b');
    });
    await Promise.all([slow, fast]);
    expect(order).toEqual(['a-start', 'a-end', 'b']);
  });
  it('tryHold: a second hold gets null until the first releases (spec 05 §4 one writer)', async () => {
    const locks = inProcessLocks();
    const first = await locks.tryHold('db');
    expect(first).not.toBeNull();
    expect(await locks.tryHold('db')).toBeNull();
    expect(await locks.tryHold('other')).not.toBeNull();
    first!.release();
    first!.release();
    const again = await locks.tryHold('db');
    expect(again).not.toBeNull();
    expect(await locks.tryHold('db')).toBeNull();
    again!.release();
  });
  it('tryHold: refuses while withLock holds or has waiters, and withLock waits for a hold', async () => {
    const locks = inProcessLocks();
    const order: string[] = [];
    const held = await locks.tryHold('db');
    const waiter = locks.withLock('db', async () => {
      order.push('waiter');
    });
    expect(await locks.tryHold('db')).toBeNull();
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual([]);
    held!.release();
    await waiter;
    expect(order).toEqual(['waiter']);
    const inside = locks.withLock('db', async () => {
      expect(await locks.tryHold('db')).toBeNull();
    });
    await inside;
    expect(await locks.tryHold('db')).not.toBeNull();
  });
  it('releases the lock when the holder throws', async () => {
    const locks = inProcessLocks();
    await expect(locks.withLock('db', async () => { throw new Error('x'); })).rejects.toThrow('x');
    await expect(locks.withLock('db', async () => 'ok')).resolves.toBe('ok');
  });
});

describe('memoryKV', () => {
  it('stores strings and lists keys by prefix, sorted', async () => {
    const kv = memoryKV();
    await kv.put('b:2', 'y');
    await kv.put('b:1', 'x');
    await kv.put('a:1', 'z');
    expect(await kv.keys('b:')).toEqual(['b:1', 'b:2']);
    expect(await kv.get('b:1')).toBe('x');
    await kv.delete('b:1');
    expect(await kv.get('b:1')).toBeNull();
  });
});
