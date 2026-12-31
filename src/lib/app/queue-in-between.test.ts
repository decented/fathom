import { describe, expect, it } from 'vitest';
import type { Fathom } from '../core';
import { memoryKeyStore } from '../core';
import { readSealedJson, SYNC_AGAIN_NAME } from './key-names';
import { queueInBetween } from './queue-in-between';

// Spec 05 §1: what was written while sync was off is put in the outbox once for each version that turned sync on again, however much it is and wherever it was stopped.

type Step = 'stale-record' | 'closed' | 'storage-error' | 'nothing' | number;
/** A Core with `rows` things in no queue, which it queues 1024 at a time at most; `steps` says what it answers instead, in turn. */
function core(rows: number, steps: Step[] = []) {
  const state = { left: rows, record: { eventId: 'on 1', storage: { mode: 2 } }, asked: [] as string[] };
  const fathom = {
    snapshot: () => ({ ledger: { record: state.record } }),
    seedOutboxHistory: async ({ expectedRecord, maxRows }: { expectedRecord: string; maxRows: number }) => {
      state.asked.push(expectedRecord);
      const step = steps.shift();
      if (step === 'stale-record') state.record = { ...state.record, eventId: 'on 2' };
      if (step === 'stale-record' || step === 'closed' || step === 'storage-error') return { kind: 'refused', reason: step };
      const put = step === 'nothing' ? 0 : Math.min(typeof step === 'number' ? step : maxRows, state.left);
      state.left -= put;
      return { kind: put ? 'committed' : 'unchanged', inserted: { events: put, blobs: 0 }, more: state.left > 0 };
    },
  } as unknown as Fathom;
  return { state, fathom };
}
const always = () => true;

describe('what was written in between', () => {
  it('is queued to the last row, and once for a version', async () => {
    const keys = memoryKeyStore(), { state, fathom } = core(2600);
    expect(await queueInBetween(fathom, keys, 'on 1', always)).toBe(true);
    expect([state.left, state.asked.length, await readSealedJson(keys, SYNC_AGAIN_NAME)]).toEqual([0, 3, { v: 1, record: 'on 1' }]);
    expect(await queueInBetween(fathom, keys, 'on 1', always)).toBe(true); expect(state.asked.length).toBe(3);
    expect(await queueInBetween(fathom, keys, 'on 9', always)).toBe(true); expect(state.asked.length).toBe(4);
  });
  it('is not noted as done when the app is closed half-way, and goes on from there', async () => {
    const keys = memoryKeyStore(), { state, fathom } = core(2600);
    expect(await queueInBetween(fathom, keys, 'on 1', () => state.asked.length < 2)).toBe(false);
    expect([state.left, await readSealedJson(keys, SYNC_AGAIN_NAME)]).toEqual([552, null]);
    expect(await queueInBetween(fathom, keys, 'on 1', always)).toBe(true); expect(state.left).toBe(0);
    // Closed just as the last of it went in: done over at the next opening.
    const last = core(10); expect(await queueInBetween(last.fathom, memoryKeyStore(), 'on 1', () => last.state.asked.length < 1)).toBe(false);
  });
  it('goes on under a newer version that keeps sync on, and stops where one turned it off or the Core is closed', async () => {
    const moved = core(1500, ['stale-record']); expect(await queueInBetween(moved.fathom, memoryKeyStore(), 'on 1', always)).toBe(true); expect([moved.state.asked, moved.state.left]).toEqual([['on 1', 'on 2', 'on 2'], 0]);
    const off = core(5), keys = memoryKeyStore(); off.state.record = { eventId: 'off', storage: { mode: 1 } };
    expect([await queueInBetween(off.fathom, keys, 'on 1', always), off.state.asked, await readSealedJson(keys, SYNC_AGAIN_NAME)]).toEqual([false, [], null]);
    expect(await queueInBetween(core(5, ['closed']).fathom, memoryKeyStore(), 'on 1', always)).toBe(false);
  });
  it('says so where it can not be queued, instead of trying for ever', async () => {
    await expect(queueInBetween(core(5, ['storage-error']).fathom, memoryKeyStore(), 'on 1', always)).rejects.toThrow('storage-error');
    await expect(queueInBetween(core(5, ['nothing']).fathom, memoryKeyStore(), 'on 1', always)).rejects.toThrow('no progress');
  });
});
