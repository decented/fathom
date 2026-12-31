import { describe, expect, it, vi } from 'vitest';
import { newDeviceKey } from '../../core/events/fact-event';
import { fixedClock, insecureSeededRng } from '../../core/ports';
import { childTargetLimited, createChildDeviceSetupTarget } from './child-device-setup-target.svelte';

const source = newDeviceKey(insecureSeededRng('child-target-source'));
const capture = vi.hoisted(() => vi.fn(async (_options: unknown) => ({})));
// The scanned code lives ten minutes (DEVICE_SETUP_CODE_SECONDS): the tests' clock reads 1_800_000_000, inside this window unless a test moves it.
const window_ = vi.hoisted(() => ({ issuedAt: 1_800_000_000 - 100, expiresAt: 1_800_000_000 + 500 }));
vi.mock('../../platform/browser/device-setup-camera', () => ({
  captureDeviceSetupCamera: capture,
  consumeDeviceSetupCameraScan: () => ({ code: 'ab'.repeat(16), device: source.pubkey, relays: ['wss://one.example'], issuedAt: window_.issuedAt, expiresAt: window_.expiresAt }),
}));
vi.mock('../../core/sync/child-device-setup', () => ({ proveChildDeviceSetup: () => ({}) }));
const install = vi.hoisted(() => vi.fn());
vi.mock('../../app/child-device-setup', () => ({ installChildDevice: install }));

describe('a child\'s set-up target when receiving fails', () => {
  const make = (collect: (input: { accept(wire: string): void }) => Promise<void>) => createChildDeviceSetupTarget({ collect: collect as never, install: { rng: insecureSeededRng('child-target'), clock: fixedClock(1_800_000_000) } as never });
  const gives = async ({ accept }: { accept(wire: string): void }): Promise<void> => { accept('wire'); };
  it('an install that throws leaves no install under way, so the hidden limit applies again, and the step is not left on Receiving: Receive works again', async () => {
    install.mockReset(); install.mockRejectedValueOnce(new Error('the store refused')).mockResolvedValueOnce({ ok: true, profile: {} });
    const target = make(gives);
    await target.start({ video: {} as HTMLVideoElement });
    expect(target.state.phase).toBe('words'); const words = target.state.words;
    await expect(target.receive()).rejects.toThrow('the store refused');
    expect(target.state).toMatchObject({ phase: 'not-saved', installing: false, words });
    expect(childTargetLimited(target.state)).toBe(true);
    await target.receive();
    expect(install).toHaveBeenCalledTimes(2); expect(target.state).toMatchObject({ phase: 'done', words: null });
    await target.close();
  });
  it('a read that failed is not told as data that has not arrived yet', async () => {
    let fails = true;
    const target = make(async () => { if (fails) throw new Error('no relay'); });
    await target.start({ video: {} as HTMLVideoElement });
    await target.receive(); expect(target.state.phase).toBe('not-fetched');
    fails = false;
    await target.receive(); expect(target.state.phase).toBe('none');
    await target.close();
  });
  it('a guardian\'s unfinished request ends the step with that guardian\'s name', async () => {
    install.mockReset(); install.mockResolvedValue({ ok: false, reason: 'being-made', by: 'Alex' });
    const target = make(gives);
    await target.start({ video: {} as HTMLVideoElement }); await target.receive();
    expect(target.state).toMatchObject({ phase: 'being-made', by: 'Alex', words: null, installing: false });
    await target.close();
  });
  it('a failure right after the scan puts the scan back, rather than staying on Loading with the camera off', async () => {
    let fails = true;
    const steady = insecureSeededRng('child-target-key');
    const target = createChildDeviceSetupTarget({ collect: (async () => {}) as never, install: { rng: { bytes: (n: number) => { if (fails) throw new Error('no randomness'); return steady.bytes(n); } }, clock: fixedClock(1_800_000_000) } as never });
    await expect(target.start({ video: {} as HTMLVideoElement })).rejects.toThrow('no randomness');
    expect(target.state).toMatchObject({ phase: 'idle', words: null });
    fails = false;
    await target.start({ video: {} as HTMLVideoElement }); expect(target.state.phase).toBe('words');
    await target.close();
  });
});

describe('a child\'s set-up target and a code it cannot use', () => {
  it('hands the screen\'s listener to the camera owner, asking for the child\'s kind of code', async () => {
    const onUnusableCode = vi.fn();
    const target = createChildDeviceSetupTarget({ collect: (async () => {}) as never, install: { rng: insecureSeededRng('child-target-listener'), clock: fixedClock(1_800_000_000) } as never });
    await target.start({ video: {} as HTMLVideoElement, onUnusableCode });
    expect(capture).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'fathom-child-device-setup', onUnusableCode }));
    await target.close();
  });
});

describe('a child\'s set-up target and a code that is not live', () => {
  const make = (clock: { nowSeconds(): number }, send = vi.fn(async () => {})) => ({ send, target: createChildDeviceSetupTarget({ send: send as never, collect: (async () => {}) as never, install: { rng: insecureSeededRng('child-target-expiry'), clock } as never }) });
  it('refuses a code read after its expiry: no words, no hello sent, nothing to receive', async () => {
    const { send, target } = make(fixedClock(window_.expiresAt));
    await target.start({ video: {} as HTMLVideoElement });
    expect(target.state).toMatchObject({ phase: 'expired', words: null, hello: null });
    expect(send).not.toHaveBeenCalled();
    await target.receive(); expect(target.state.phase).toBe('expired');
    await target.close();
  });
  it('refuses a code that reads as not yet issued, as the adult\'s does', async () => {
    const { send, target } = make(fixedClock(window_.issuedAt - 1));
    await target.start({ video: {} as HTMLVideoElement });
    expect(target.state.phase).toBe('expired'); expect(send).not.toHaveBeenCalled();
    await target.close();
  });
  it('takes a code on its last live second', async () => {
    const { send, target } = make(fixedClock(window_.expiresAt - 1));
    await target.start({ video: {} as HTMLVideoElement });
    expect(target.state.phase).toBe('words'); expect(send).toHaveBeenCalledTimes(1);
    await target.close();
  });
  it('refuses to send the words again once the code has expired, and refuses only that', async () => {
    let now = window_.expiresAt - 2;
    const { send, target } = make({ nowSeconds: () => now });
    await target.start({ video: {} as HTMLVideoElement });
    expect(target.state.phase).toBe('words'); const words = target.state.words;
    now = window_.expiresAt; await target.sendHello();
    expect(send).toHaveBeenCalledTimes(1); expect(target.state).toMatchObject({ phase: 'words', words, hello: 'refused', error: 'expired' });
    await target.close();
  });
  it('a clock that went backwards refuses the send and says that rather than expired, and nothing else stops', async () => {
    let now = window_.expiresAt - 10;
    const { send, target } = make({ nowSeconds: () => now });
    await target.start({ video: {} as HTMLVideoElement });
    const words = target.state.words;
    now -= 5; await target.sendHello();
    expect(send).toHaveBeenCalledTimes(1); expect(target.state).toMatchObject({ phase: 'words', words, hello: 'refused', error: 'clock-rollback' });
    await target.close();
  });
  it('once a clock that went backwards reads right, sending again sends the same hello', async () => {
    let now = window_.expiresAt - 10;
    const { send, target } = make({ nowSeconds: () => now });
    await target.start({ video: {} as HTMLVideoElement });
    const words = target.state.words, first = (send.mock.calls[0] as unknown as [{ wire: string }])[0].wire;
    now -= 5; await target.sendHello(); expect(target.state).toMatchObject({ hello: 'refused', error: 'clock-rollback' });
    now += 5; await target.sendHello();
    expect(send).toHaveBeenCalledTimes(2); expect((send.mock.calls[1] as unknown as [{ wire: string }])[0].wire).toBe(first);
    expect(target.state).toMatchObject({ phase: 'words', words, hello: 'sent' });
    await target.close();
  });
  it('stops at the scan on a clock that reads nonsense, which is a matter of the clock and of nothing stored', async () => {
    const { send, target } = make({ nowSeconds: () => Number.NaN });
    await target.start({ video: {} as HTMLVideoElement });
    expect(target.state).toMatchObject({ phase: 'held', error: 'clock-rollback' }); expect(send).not.toHaveBeenCalled();
    await target.close();
  });
});


describe('child target close owns asynchronous camera and hello work', () => {
  const gate = () => { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; };
  const observed = <T>(job: Promise<T>): Promise<T> => { void job.catch(() => {}); return job; };

  it('waits for a late camera result without allocating a key or restoring words after close', async () => {
    const camera = gate(); let entered = false;
    capture.mockImplementationOnce(async () => { entered = true; await camera.promise; return {}; });
    const original = insecureSeededRng('child-camera-close'), bytes = vi.fn((n: number) => original.bytes(n));
    const send = vi.fn(async () => {});
    const target = createChildDeviceSetupTarget({ send: send as never, install: { rng: { bytes }, clock: fixedClock(1_800_000_000) } as never });
    const starting = observed(target.start({ video: {} as HTMLVideoElement }));
    let closing: Promise<void> | undefined, retired = false, early: boolean | undefined;
    let outcomes: PromiseSettledResult<void>[] = [];
    try {
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
      const actual = target.close(); expect(target.close()).toBe(actual);
      closing = observed(actual.then(() => { retired = true; }));
      await new Promise<void>(resolve => setTimeout(resolve, 0)); early = retired;
    } finally {
      camera.release();
      outcomes = await Promise.allSettled([starting, ...(closing ? [closing] : [])]);
      await target.close();
    }
    expect(outcomes.map(value => value.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(early).toBe(false); expect(retired).toBe(true);
    expect(bytes).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
    expect(target.state).toMatchObject({ phase: 'closed', words: null });
  });

  it('aborts and awaits a hello transport that takes time to retire', async () => {
    const transport = gate(); let signal: AbortSignal | undefined, entered = false;
    const send = vi.fn(async (input: { signal: AbortSignal }) => { signal = input.signal; entered = true; await transport.promise; });
    const target = createChildDeviceSetupTarget({ send: send as never, install: { rng: insecureSeededRng('child-hello-close'), clock: fixedClock(1_800_000_000) } as never });
    const starting = observed(target.start({ video: {} as HTMLVideoElement }));
    let closing: Promise<void> | undefined, retired = false, early: boolean | undefined;
    let outcomes: PromiseSettledResult<void>[] = [];
    try {
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
      closing = observed(target.close().then(() => { retired = true; }));
      expect(signal?.aborted).toBe(true);
      await new Promise<void>(resolve => setTimeout(resolve, 0)); early = retired;
    } finally {
      transport.release();
      outcomes = await Promise.allSettled([starting, ...(closing ? [closing] : [])]);
      await target.close();
    }
    expect(outcomes.map(value => value.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(early).toBe(false); expect(retired).toBe(true);
    expect(target.state).toMatchObject({ phase: 'closed', words: null });
  });
});


it('publishes a hello flight before a synchronous transport callback reenters Send', async () => {
  let release!: () => void, entered = false, reentered = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let again: Promise<void> | undefined;
  let target!: ReturnType<typeof createChildDeviceSetupTarget>;
  const send = vi.fn(async () => {
    if (!reentered) { reentered = true; again = target.sendHello(); void again.catch(() => {}); }
    entered = true; await gate;
  });
  target = createChildDeviceSetupTarget({ send: send as never, install: { rng: insecureSeededRng('child-reentrant-hello'), clock: fixedClock(1_800_000_000) } as never });
  const starting = target.start({ video: {} as HTMLVideoElement }); void starting.catch(() => {});
  let sendsWhileOwned: number | undefined;
  try {
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
    expect(again).toBe(target.sendHello());
    sendsWhileOwned = send.mock.calls.length;
  } finally {
    release();
    const results = await Promise.allSettled([starting, ...(again ? [again] : [])]);
    await target.close();
    expect(results.map(value => value.status)).toEqual(['fulfilled', 'fulfilled']);
  }
  expect(sendsWhileOwned).toBe(1);
});
