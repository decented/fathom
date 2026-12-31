import { describe, expect, it, vi } from 'vitest';
import type { PairAgainResult } from '../../app/pair-again';
import { oldConnectionReminder } from '../setup/reminder';
import { createSignerAgain, type SignerAgainPorts } from './signer-again.svelte';

const disconnect = { clientPubkey: 'ab'.repeat(32), shortNpub: 'npub1short' };
const stuck = (over: Partial<Extract<PairAgainResult, { retry: unknown }>> = {}): Extract<PairAgainResult, { retry: unknown }> => ({ ok: false, reason: 'allow-always-off', disconnect, retry: async () => ({ ok: true }), cancel: async () => undefined, ...over });
const screen = (over: Partial<SignerAgainPorts> = {}) => {
  const saved: string[] = [];
  const ports: SignerAgainPorts = { pairAgain: async () => ({ ok: true }), rememberDisconnect: async (s) => { saved.push(s); }, ...over };
  return { saved, s: createSignerAgain(ports) };
};
// Not "Nothing was saved": an attempt that threw may have saved something.
const FAILED = { kind: 'failed', error: 'setup.signin.failed.unclear' };

describe('the pair screen (W3): an error thrown out of an attempt does not leave it on "Getting ready"', () => {
  it('the attempt rejects: the screen fails, with Try again', async () => {
    const { s } = screen({ pairAgain: async () => { throw new Error('the adapter chunk did not load'); } });
    await s.run({ kind: 'qr' });
    expect(s.phase).toEqual(FAILED);
  });
  it('a retry rejects: the same, and it is not left busy', async () => {
    const { s } = screen({ pairAgain: async () => stuck({ retry: async () => { throw new Error('the slot did not write'); } }) });
    await s.run({ kind: 'qr' });
    await s.retry();
    expect(s.phase).toEqual(FAILED);
    expect(s.busy).toBe(false);
  });
  it('the reminder of a different identity cannot be saved: the same', async () => {
    const { s } = screen({ pairAgain: async () => ({ ok: false, reason: 'different-identity', disconnect }), rememberDisconnect: async () => { throw new Error('locked'); } });
    await s.run({ kind: 'qr' });
    expect(s.phase).toMatchObject({ kind: 'wrong-person', npub: disconnect.shortNpub });
  });
  it('an attempt left behind that rejects changes nothing on the screen after it', async () => {
    let fail = (_: unknown): void => undefined;
    let asked = (): void => undefined;
    const reached = new Promise<void>((resolve) => { asked = resolve; });
    const { s } = screen({ pairAgain: () => new Promise((_, reject) => { fail = reject; asked(); }) });
    const running = s.run({ kind: 'qr' });
    await reached;
    s.leave();
    fail(new Error('late'));
    await running;
    expect(s.phase).toEqual({ kind: 'starting' });
  });
});

describe('the pair screen (M5): the reminder is saved first, and giving up does not lose it', () => {
  it('saves the reminder before it cancels', async () => {
    const order: string[] = [];
    const { s } = screen({ pairAgain: async () => stuck({ cancel: async () => { order.push('cancel'); } }), rememberDisconnect: async () => { order.push('remember'); } });
    await s.run({ kind: 'qr' });
    expect(await s.cancel()).toBe(true);
    expect(order).toEqual(['remember', 'cancel']);
  });
  it('a failing cancel on leaving is no unhandled rejection, and the reminder is saved', async () => {
    const { s, saved } = screen({ pairAgain: async () => stuck({ cancel: async () => { throw new Error('locked'); } }) });
    await s.run({ kind: 'qr' });
    s.leave();
    await vi.waitFor(() => expect(saved).toEqual([oldConnectionReminder(disconnect.shortNpub)]));
    await new Promise((next) => setTimeout(next, 0));
  });
  it('a failing reminder still gives the attempt up', async () => {
    const cancel = vi.fn(async () => undefined);
    const { s } = screen({ pairAgain: async () => stuck({ cancel }), rememberDisconnect: async () => { throw new Error('no db'); } });
    await s.run({ kind: 'qr' });
    await s.cancel();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(s.busy).toBe(false);
  });
  it('an attempt ended, or under a closing session, with a connection: named, whether or not the screen is still on it', async () => {
    for (const r of [{ ok: false, reason: 'closed', disconnect }, { ok: false, reason: 'pairing-failed', error: 'AbortError', disconnect }] as PairAgainResult[]) {
      const here = screen({ pairAgain: async () => r });
      await here.s.run({ kind: 'qr' });
      expect(here.saved).toEqual([oldConnectionReminder(disconnect.shortNpub)]);
      let answer = (_: PairAgainResult): void => undefined;
      const left = screen({ pairAgain: () => new Promise((resolve) => { answer = resolve; }) });
      const running = left.s.run({ kind: 'qr' });
      await vi.waitFor(() => expect(left.s.phase.kind).toBe('starting'));
      await new Promise((next) => setTimeout(next, 0));
      left.s.leave();
      answer(r);
      await running;
      expect(left.saved).toEqual([oldConnectionReminder(disconnect.shortNpub)]);
    }
  });
  it('Cancel ends a retry that is still checking: it is not held off until the check times out', async () => {
    let seen: AbortSignal | null = null;
    let answer = (_: PairAgainResult): void => undefined;
    const { s, saved } = screen({ pairAgain: async (_m, _h, signal) => { seen = signal; return stuck({ retry: () => new Promise((resolve) => { answer = resolve; }) }); } });
    await s.run({ kind: 'qr' });
    const retrying = s.retry();
    expect(s.phase).toEqual({ kind: 'checking' });
    expect(await s.cancel()).toBe(true);
    expect((seen as AbortSignal | null)?.aborted).toBe(true);
    answer({ ok: false, reason: 'pairing-failed', error: 'AbortError', disconnect });
    await retrying;
    expect(saved).toEqual([oldConnectionReminder(disconnect.shortNpub)]);
    expect(s.busy).toBe(false);
  });
  it('an attempt that made no connection names nothing', async () => {
    const { s, saved } = screen({ pairAgain: async () => ({ ok: false, reason: 'pairing-failed', error: 'TimeoutError' }) });
    await s.run({ kind: 'qr' });
    expect(saved).toEqual([]);
    expect(s.phase).toEqual({ kind: 'failed', error: 'setup.signin.failed.timeout' });
  });
});
