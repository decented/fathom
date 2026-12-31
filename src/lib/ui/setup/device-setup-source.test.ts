import { describe, expect, it, vi } from 'vitest';
import type { ReadDeviceSetupSourcePacketResult, DeviceSetupSourcePreparation, InspectDeviceSetupSourcePreparationsResult, StageDeviceSetupSourceResult, KnownDeviceSetupSourceStaged, DeviceSetupCandidateHandle, DeviceSetupCeremonyHandle, IssuedDeviceSetupSource, KnownDeviceSetupSourceBound, DeviceSetupSourceCandidateView } from '../../core';
import { createDeviceSetupSource } from './device-setup-source.svelte';
import { encodeDeviceSetupQr } from '../../core/sync/device-setup-qr';
import { deviceSetupQrPath } from './qr';

function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const bound: KnownDeviceSetupSourceBound = Object.freeze({ kind: 'bound', fact: 'a'.repeat(64), head: 'b'.repeat(64), frontier: 'c'.repeat(64), refold: 'applied' });
// What the core issues: the canonical payload, which the screen draws in its compact form.
const issuedWire = encodeDeviceSetupQr({ v: 1, type: 'fathom-adult-device-setup', familyId: '01'.repeat(16), person: '02'.repeat(32), manager: '03'.repeat(32), device: '04'.repeat(32),
  code: '05'.repeat(16), issuedAt: 1000, expiresAt: 1600, anchor: '06'.repeat(32), floorVersion: 1, head: '07'.repeat(32), headVersion: 1, chainDigest: '08'.repeat(32), relays: ['wss://example.test'] }, () => {});
function fixture(qr = issuedWire) {
  const lease = new AbortController();
  const issued: IssuedDeviceSetupSource = Object.freeze({ kind: 'issued', ceremony: Object.freeze({}) as DeviceSetupCeremonyHandle, qr, expiresAt: 1600, signal: lease.signal });
  const candidate: DeviceSetupSourceCandidateView = Object.freeze({ kind: 'candidate', ceremony: issued.ceremony,
    candidate: Object.freeze({}) as DeviceSetupCandidateHandle, expiresAt: 1600, signal: lease.signal, words: Object.freeze(['abandon', 'ability', 'able', 'about'] as const) });
  const core = {
    inspectDeviceSetupSourcePreparations: vi.fn(async (_options?: { signal?: AbortSignal }): Promise<InspectDeviceSetupSourcePreparationsResult> => Object.freeze({ kind: 'preparations', items: Object.freeze([]) })),
    issueDeviceSetupSource: vi.fn(async (_options?: { signal?: AbortSignal }) => issued),
    acceptDeviceSetupSourceHello: vi.fn(async (_wire: string, _options?: { signal?: AbortSignal }) => candidate),
    confirmDeviceSetupSource: vi.fn(async (_handle: DeviceSetupCandidateHandle, _options?: { signal?: AbortSignal }) => { lease.abort(); return bound; }),
    readDeviceSetupSourcePacket: vi.fn(async (_fact: string, _options?: { signal?: AbortSignal }): Promise<ReadDeviceSetupSourcePacketResult> => ({ kind: 'ignored' })),
    stageDeviceSetupSource: vi.fn(async (_fact: string, _options?: { signal?: AbortSignal; maxWraps?: number }): Promise<StageDeviceSetupSourceResult> => ({ kind: 'ignored' })),
    cancelDeviceSetupSource: vi.fn(async (_handle: DeviceSetupCeremonyHandle) => ({ kind: 'cancelled' as const })),
  };
  const clock = { nowSeconds: vi.fn(() => 1000) }, controller = createDeviceSetupSource(core, clock);
  return { core, clock, controller, issued, candidate, lease };
}

describe('source dialogue controller', () => {
  it('ignores a relay wrap that does not open as a hello, and still holds on a competing hello (M4 task 6)', async () => {
    const h = fixture(); await h.controller.start();
    h.core.acceptDeviceSetupSourceHello.mockResolvedValueOnce(Object.freeze({ kind: 'refused', reason: 'invalid-message' }) as never);
    expect(await h.controller.receive('another wrap for this device')).toEqual({ kind: 'refused', reason: 'invalid-message' });
    expect(h.controller.state).toMatchObject({ phase: 'qr', qr: deviceSetupQrPath(h.issued.qr) });
    expect(await h.controller.receive('the hello')).toBe(h.candidate);
    h.core.acceptDeviceSetupSourceHello.mockResolvedValueOnce(Object.freeze({ kind: 'refused', reason: 'competing-hello' }) as never);
    await h.controller.receive('a second hello');
    expect(h.controller.state.phase).toBe('held');
  });
  it('renders the actual source-issued payload and only displays words after its actual hello candidate', async () => {
    const h = fixture();
    expect(h.controller.state.phase).toBe('idle'); expect(h.core.issueDeviceSetupSource).not.toHaveBeenCalled();
    expect(await h.controller.start()).toBe(h.issued);
    expect(h.controller.state).toMatchObject({ phase: 'qr', qr: deviceSetupQrPath(h.issued.qr), words: null, bound: null });
    expect(Object.isFrozen(h.controller.state.qr)).toBe(true);
    expect(await h.controller.receive('the original incoming wire')).toBe(h.candidate);
    expect(h.core.acceptDeviceSetupSourceHello.mock.calls[0]?.[0]).toBe('the original incoming wire');
    expect(h.controller.state).toMatchObject({ phase: 'candidate', qr: null, words: h.candidate.words });
    expect(h.core.confirmDeviceSetupSource).not.toHaveBeenCalled();
    await h.controller.close(); expect(h.core.cancelDeviceSetupSource).toHaveBeenCalledWith(h.issued.ceremony);
  });

  it('confirms only its opaque candidate, records known binding after self-revocation and never cancels a bound ceremony', async () => {
    const h = fixture(); await h.controller.start(); await h.controller.receive('hello');
    expect(await h.controller.confirm()).toBe(bound);
    expect(h.core.confirmDeviceSetupSource).toHaveBeenCalledWith(h.candidate.candidate, { signal: expect.any(AbortSignal) });
    expect(h.core.confirmDeviceSetupSource.mock.calls[0]?.[0]).toBe(h.candidate.candidate);
    expect(h.lease.signal.aborted).toBe(true);
    expect(h.controller.state).toMatchObject({ phase: 'bound', bound, qr: null, words: null });
    await h.controller.close(); expect(h.core.cancelDeviceSetupSource).not.toHaveBeenCalled();
    expect(h.controller.state).toMatchObject({ phase: 'closed', bound });
  });

  it('a queued close cannot turn actual bound success into refusal or retirement', async () => {
    const h = fixture(), commit = deferred<KnownDeviceSetupSourceBound>();
    h.core.confirmDeviceSetupSource.mockImplementation(() => commit.promise);
    await h.controller.start(); await h.controller.receive('hello');
    const run = h.controller.confirm(); await tick();
    let closed = false; const closing = h.controller.close().then(() => { closed = true; });
    await tick(); expect(closed).toBe(false); expect(h.controller.state.words).toBeNull();
    h.lease.abort(); commit.resolve(bound);
    expect(await run).toBe(bound); await closing;
    expect(h.controller.state).toMatchObject({ phase: 'closed', bound }); expect(h.core.cancelDeviceSetupSource).not.toHaveBeenCalled();
  });

  it('a render failure actually cancels its exact unconfirmed ceremony before rejecting', async () => {
    const h = fixture('x'.repeat(8192)), cancel = deferred<{ kind: 'cancelled' }>();
    h.core.cancelDeviceSetupSource.mockImplementation(() => cancel.promise);
    let settled = false; const outcome = h.controller.start().catch((error: unknown) => { settled = true; return error; });
    await tick(); expect(h.core.cancelDeviceSetupSource).toHaveBeenCalledWith(h.issued.ceremony);
    expect(h.core.cancelDeviceSetupSource.mock.calls[0]?.[0]).toBe(h.issued.ceremony);
    expect(settled).toBe(false); expect(h.controller.state.qr).toBeNull();
    cancel.resolve({ kind: 'cancelled' }); expect(await outcome).toBeInstanceOf(Error);
    expect(h.controller.state).toMatchObject({ phase: 'held', retirement: 'cancelled', words: null });
    await h.controller.close(); expect(h.core.cancelDeviceSetupSource).toHaveBeenCalledTimes(1);
  });

  it('retirement failure after a QR error stays truthful and close retries the same handle', async () => {
    const h = fixture('x'.repeat(8192)); h.core.cancelDeviceSetupSource.mockRejectedValueOnce(null);
    await expect(h.controller.start()).rejects.toBeInstanceOf(Error);
    expect(h.controller.state.qr).toBeNull(); expect(h.controller.state.retirement).toBe('held');
    await h.controller.close(); expect(h.core.cancelDeviceSetupSource).toHaveBeenCalledTimes(2);
    expect(h.controller.state.retirement).toBe('cancelled');
  });

  it('close waits for a late issue and its actual cancellation before another facade can issue', async () => {
    const h = fixture(), issue = deferred<IssuedDeviceSetupSource>(), cancel = deferred<{ kind: 'cancelled' }>();
    h.core.issueDeviceSetupSource.mockImplementation(() => issue.promise); h.core.cancelDeviceSetupSource.mockImplementation(() => cancel.promise);
    const peer = createDeviceSetupSource(h.core, h.clock), run = h.controller.start(); await tick();
    const closing = h.controller.close(); expect(h.controller.close()).toBe(closing);
    const attempt = peer.start(); await tick(); expect(h.core.issueDeviceSetupSource).toHaveBeenCalledTimes(1);
    expect(await attempt).toEqual({ kind: 'refused', reason: 'busy' });
    issue.resolve(h.issued); expect(await run).toEqual({ kind: 'refused', reason: 'cancelled' }); await tick();
    expect(await peer.start()).toEqual({ kind: 'refused', reason: 'busy' }); expect(h.controller.state.qr).toBeNull();
    cancel.resolve({ kind: 'cancelled' }); await closing;
    h.core.issueDeviceSetupSource.mockResolvedValue(h.issued);
    expect(await peer.start()).toBe(h.issued); await peer.close();
  });

  it('a second operation is busy before it dispatches to the core', async () => {
    const h = fixture(), hello = deferred<DeviceSetupSourceCandidateView>(); await h.controller.start();
    h.core.acceptDeviceSetupSourceHello.mockImplementation(() => hello.promise);
    const run = h.controller.receive('hello'); await tick();
    expect(await h.controller.receive('second')).toEqual({ kind: 'refused', reason: 'busy' });
    expect(await h.controller.confirm()).toEqual({ kind: 'refused', reason: 'busy' });
    expect(h.core.acceptDeviceSetupSourceHello).toHaveBeenCalledTimes(1);
    hello.resolve(h.candidate); await run; await h.controller.close();
  });

  it('a confirmation waits, shown as confirming, for a relay wrap still in judgement instead of being refused busy (M4 task 6)', async () => {
    const h = fixture(); await h.controller.start(); expect(await h.controller.receive('the hello')).toBe(h.candidate);
    const judging = deferred<{ kind: 'refused'; reason: 'invalid-message' }>();
    h.core.acceptDeviceSetupSourceHello.mockImplementationOnce(() => judging.promise as never);
    const read = h.controller.receive('another wrap'); await tick();
    const confirming = h.controller.confirm(); await tick();
    expect(h.controller.state.phase).toBe('confirming'); expect(h.core.confirmDeviceSetupSource).not.toHaveBeenCalled();
    judging.resolve({ kind: 'refused', reason: 'invalid-message' }); await read;
    expect(await confirming).toBe(bound); expect(h.controller.state.phase).toBe('bound');
    h.controller.report('flooded'); h.controller.report('reading'); expect(h.controller.relay).toBe('flooded');
    await h.controller.close();
  });

  it('never confirms before a candidate or after close', async () => {
    const h = fixture(); expect(await h.controller.confirm()).toEqual({ kind: 'refused', reason: 'state-not-ready' });
    await h.controller.start(); expect(await h.controller.confirm()).toEqual({ kind: 'refused', reason: 'state-not-ready' });
    await h.controller.close(); expect(await h.controller.confirm()).toEqual({ kind: 'refused', reason: 'closed' });
    expect(h.core.confirmDeviceSetupSource).not.toHaveBeenCalled();
  });

  it('clears words and QR immediately when the core revokes an unconfirmed lease', async () => {
    const h = fixture(); await h.controller.start(); await h.controller.receive('hello'); h.lease.abort();
    expect(h.controller.state).toMatchObject({ phase: 'held', words: null, qr: null, bound: null });
    expect(await h.controller.confirm()).toEqual({ kind: 'refused', reason: 'state-not-ready' });
    await h.controller.close();
  });

  it.each([1600, 999, NaN])('display clock %s clears the ceremony and awaits exact cancellation', async now => {
    const h = fixture(); await h.controller.start(); await h.controller.receive('hello');
    h.clock.nowSeconds.mockReturnValue(now); await h.controller.refreshClock();
    expect(h.controller.state).toMatchObject({ phase: 'closed', qr: null, words: null, bound: null });
    expect(h.core.cancelDeviceSetupSource).toHaveBeenCalledWith(h.issued.ceremony);
    expect(h.core.confirmDeviceSetupSource).not.toHaveBeenCalled();
  });

  // M4 task 6 review, F3: the relay hello collector stops on `judging`, however the ceremony ended.
  it('ends judging when the QR expires and the controller closes itself, not before', async () => {
    const h = fixture(); await h.controller.start(); await h.controller.receive('hello');
    expect(h.controller.judging.aborted).toBe(false);
    h.clock.nowSeconds.mockReturnValue(1600); await h.controller.refreshClock();
    expect(h.controller.judging.aborted).toBe(true);
  });
  it('ends judging once bound, and on a held ceremony', async () => {
    const h = fixture(); await h.controller.start(); await h.controller.receive('hello');
    expect(await h.controller.confirm()).toBe(bound); expect(h.controller.judging.aborted).toBe(true); await h.controller.close();
    const other = fixture(); await other.controller.start(); other.core.acceptDeviceSetupSourceHello.mockResolvedValueOnce({ kind: 'refused', reason: 'competing-hello' } as never);
    await other.controller.receive('second'); expect(other.controller.state.phase).toBe('held'); expect(other.controller.judging.aborted).toBe(true); await other.controller.close();
  });

  it('holds on a real hello from a known device (its own reason, shown plainly), unlike a wrap that is no hello', async () => {
    const h = fixture(); await h.controller.start();
    h.core.acceptDeviceSetupSourceHello.mockResolvedValueOnce({ kind: 'refused', reason: 'invalid-message' } as never);
    await h.controller.receive('junk'); expect(h.controller.state.phase).toBe('qr');
    h.core.acceptDeviceSetupSourceHello.mockResolvedValueOnce({ kind: 'refused', reason: 'known-device' } as never);
    await h.controller.receive('bound device hello'); expect(h.controller.state).toMatchObject({ phase: 'held', error: 'known-device' }); await h.controller.close();
  });

  // Spec 02 §3: only a code whose words were never confirmed may be said to have run out.
  it('a code that ran out says so: while it waited, while the confirmation ran, and when the core refused it for being late before this screen looked', async () => {
    const waiting = fixture(); await waiting.controller.start(); waiting.clock.nowSeconds.mockReturnValue(1600); await waiting.controller.refreshClock();
    expect(waiting.controller.state).toMatchObject({ phase: 'closed', bound: null, lapsed: 'waiting' });
    const checking = fixture(); await checking.controller.start(); await checking.controller.receive('hello');
    checking.core.confirmDeviceSetupSource.mockImplementationOnce((_handle, options) => new Promise((_yes, no) => options!.signal!.addEventListener('abort', () => no(Object.assign(new Error('stopped'), { name: 'AbortError' })))));
    const confirming = checking.controller.confirm().catch(() => null); await Promise.resolve(); await Promise.resolve();
    checking.clock.nowSeconds.mockReturnValue(1600); await checking.controller.refreshClock(); await confirming;
    expect(checking.controller.state).toMatchObject({ phase: 'closed', bound: null, lapsed: 'checking' });
    const late = fixture(); await late.controller.start(); await late.controller.receive('hello'); late.clock.nowSeconds.mockReturnValue(1600);
    late.core.confirmDeviceSetupSource.mockResolvedValueOnce({ kind: 'refused', reason: 'state-not-ready' } as never); await late.controller.confirm();
    expect(late.controller.state).toMatchObject({ phase: 'held', lapsed: 'checking' }); await late.controller.refreshClock(); expect(late.controller.state).toMatchObject({ phase: 'closed', lapsed: 'checking' });
  });
  it('a binding that lands as the time passes is a binding: nothing says the code ran out', async () => {
    const h = fixture(); await h.controller.start(); await h.controller.receive('hello'); let land!: () => void;
    h.core.confirmDeviceSetupSource.mockImplementationOnce(() => new Promise((yes) => { land = () => yes(bound); }));
    const confirming = h.controller.confirm(); await Promise.resolve(); await Promise.resolve();
    h.clock.nowSeconds.mockReturnValue(1600); const closing = h.controller.refreshClock(); expect(h.controller.state).toMatchObject({ phase: 'closing', lapsed: null });
    land(); expect(await confirming).toBe(bound); await closing;
    expect(h.controller.state).toMatchObject({ phase: 'closed', bound, lapsed: null });
  });
  it('a clock that went backwards, a step that failed and a refusal in time are not said to be the code running out', async () => {
    const back = fixture(); await back.controller.start(); back.clock.nowSeconds.mockReturnValue(900); await back.controller.refreshClock(); expect(back.controller.state).toMatchObject({ phase: 'closed', lapsed: null });
    const early = fixture(); await early.controller.start(); await early.controller.receive('hello'); early.core.confirmDeviceSetupSource.mockResolvedValueOnce({ kind: 'refused', reason: 'state-not-ready' } as never);
    await early.controller.confirm(); expect(early.controller.state).toMatchObject({ phase: 'held', lapsed: null }); await early.controller.close(); expect(early.controller.state.lapsed).toBeNull();
    const broke = fixture(); await broke.controller.start(); await broke.controller.receive('hello'); let fail!: () => void;
    broke.core.confirmDeviceSetupSource.mockImplementationOnce(() => new Promise((_yes, no) => { fail = () => no(new Error('disk')); }));
    const confirming = broke.controller.confirm().catch(() => null); await Promise.resolve(); await Promise.resolve(); broke.clock.nowSeconds.mockReturnValue(1600); const closing = broke.controller.refreshClock(); fail(); await confirming; await closing;
    expect(broke.controller.state).toMatchObject({ phase: 'closed', bound: null, lapsed: null });
  });

  it('display high water advances and refuses a later rollback before original expiry', async () => {
    const h = fixture(); await h.controller.start(); h.clock.nowSeconds.mockReturnValue(1200); await h.controller.refreshClock();
    expect(h.controller.state.phase).toBe('qr'); h.clock.nowSeconds.mockReturnValue(1100); await h.controller.refreshClock();
    expect(h.controller.state).toMatchObject({ phase: 'closed', error: 'clock-rollback' });
  });

  it('a failed display clock clears visible material and awaits retirement', async () => {
    const h = fixture(); await h.controller.start(); await h.controller.receive('hello');
    h.clock.nowSeconds.mockImplementation(() => { throw null; }); await h.controller.refreshClock();
    expect(h.controller.state).toMatchObject({ phase: 'closed', error: null, qr: null, words: null, retirement: 'cancelled' });
  });

  it('does not expose candidate words to an observer queued before the final handoff guard', async () => {
    const h = fixture(); await h.controller.start();
    let observed: unknown = Symbol('not observed');
    h.core.acceptDeviceSetupSourceHello.mockImplementation(async () => {
      queueMicrotask(() => queueMicrotask(() => { observed = h.controller.state.words; void h.controller.close(); }));
      return h.candidate;
    });
    expect(await h.controller.receive('hello')).toEqual({ kind: 'refused', reason: 'cancelled' });
    expect(observed).toBeNull(); await h.controller.close();
    expect(h.controller.state.words).toBeNull();
  });

  it('preserves the first falsy provider rejection and does not start confirmation', async () => {
    const h = fixture(); h.core.issueDeviceSetupSource.mockRejectedValue(false);
    await expect(h.controller.start()).rejects.toBe(false);
    expect(h.controller.state).toMatchObject({ phase: 'held', error: false, qr: null, words: null });
    await h.controller.close(); expect(h.core.confirmDeviceSetupSource).not.toHaveBeenCalled();
  });

  it('refuses a candidate from a different ceremony without presenting or confirming it', async () => {
    const h = fixture(); await h.controller.start();
    h.core.acceptDeviceSetupSourceHello.mockResolvedValue({ ...h.candidate, ceremony: Object.freeze({}) as DeviceSetupCeremonyHandle });
    expect(await h.controller.receive('foreign hello')).toEqual({ kind: 'refused', reason: 'invalid-local-state' });
    expect(h.controller.state.words).toBeNull(); expect(h.core.confirmDeviceSetupSource).not.toHaveBeenCalled();
    expect(h.core.cancelDeviceSetupSource).toHaveBeenCalledWith(h.issued.ceremony); await h.controller.close();
  });
});

it('stages only its exact known durable binding with a bounded pass and never substitutes binding for staging outcome', async () => {
  const h = fixture(); expect(await h.controller.stage()).toMatchObject({ kind: 'refused' }); expect(h.core.stageDeviceSetupSource).not.toHaveBeenCalled();
  await h.controller.start(); await h.controller.receive('hello'); await h.controller.confirm(); expect(await h.controller.stage()).toEqual({ kind: 'ignored' });
  expect(h.core.stageDeviceSetupSource).toHaveBeenCalledWith(bound.fact, { signal: expect.any(AbortSignal), maxWraps: 32 }); expect(h.controller.state.bound).toBe(bound); await h.controller.close();
});
it('source close clears display data but retains the actual late staging body without undoing its binding', async () => {
  const h = fixture(), gate = deferred<{ kind: 'ignored' }>(); h.core.stageDeviceSetupSource.mockImplementation(() => gate.promise);
  await h.controller.start(); await h.controller.receive('hello'); await h.controller.confirm(); const staging = h.controller.stage(); await tick(); expect(h.core.stageDeviceSetupSource).toHaveBeenCalledTimes(1);
  let finished = false; const closing = h.controller.close().then(() => { finished = true; });
  try { await tick(); expect(finished).toBe(false); expect(h.controller.state.words).toBeNull(); expect(h.controller.state.qr).toBeNull(); } finally { gate.resolve({ kind: 'ignored' }); }
  await staging; await closing; expect(h.controller.state.bound).toBe(bound); expect(h.core.cancelDeviceSetupSource).not.toHaveBeenCalled();
});

it('an unbound source does not even read the local staging provider', async () => {
  const h = fixture(), getter = vi.fn(() => undefined); Object.defineProperty(h.core, 'stageDeviceSetupSource', { get: getter });
  expect(await h.controller.stage()).toMatchObject({ kind: 'refused' }); expect(getter).not.toHaveBeenCalled(); await h.controller.close();
});


function staged(pending: number, retained = 32, added = retained): KnownDeviceSetupSourceStaged {
  return Object.freeze({ kind: 'staged', fact: bound.fact, head: bound.head, frontier: bound.frontier, added, retained, pending });
}
async function confirmed() {
  const h = fixture(); await h.controller.start(); await h.controller.receive('hello'); await h.controller.confirm(); return h;
}
it('partial local staging receipts allow another explicit bounded pass without claiming delivery or repeating confirmation', async () => {
  const h = await confirmed(), partial = staged(5), complete = staged(0, 37, 5);
  h.core.stageDeviceSetupSource.mockResolvedValueOnce(partial).mockResolvedValueOnce(complete);
  expect(await h.controller.stage()).toBe(partial); expect(h.controller.state).toMatchObject({ phase: 'bound', bound, staged: partial }); expect(h.core.stageDeviceSetupSource).toHaveBeenCalledTimes(1);
  expect(await h.controller.stage()).toBe(complete); expect(h.controller.state.staged).toBe(complete); expect(h.core.stageDeviceSetupSource).toHaveBeenCalledTimes(2);
  for (const call of h.core.stageDeviceSetupSource.mock.calls) expect(call).toEqual([bound.fact, { signal: expect.any(AbortSignal), maxWraps: 32 }]);
  expect(h.core.confirmDeviceSetupSource).toHaveBeenCalledTimes(1); expect(h.core.issueDeviceSetupSource).toHaveBeenCalledTimes(1); await h.controller.close();
});
it('a known late staging receipt survives close while the real operation remains owned and further dispatch is refused', async () => {
  const h = await confirmed(), gate = deferred<StageDeviceSetupSourceResult>(), receipt = staged(4); h.core.stageDeviceSetupSource.mockImplementationOnce(() => gate.promise);
  const preparing = h.controller.stage(); await tick(); expect(h.controller.state.phase).toBe('staging');
  expect(await h.controller.stage()).toMatchObject({ kind: 'refused', reason: 'busy' }); expect(h.core.stageDeviceSetupSource).toHaveBeenCalledTimes(1);
  let retired = false; const closing = h.controller.close().then(() => { retired = true; });
  try { await tick(); expect(retired).toBe(false); expect(h.controller.state.words).toBeNull(); expect(h.controller.state.qr).toBeNull(); }
  finally { gate.resolve(receipt); }
  expect(await preparing).toBe(receipt); await closing; expect(h.controller.state).toMatchObject({ phase: 'closed', staged: receipt, bound });
  expect(await h.controller.stage()).toMatchObject({ kind: 'refused', reason: 'closed' }); expect(h.core.stageDeviceSetupSource).toHaveBeenCalledTimes(1); expect(h.core.cancelDeviceSetupSource).not.toHaveBeenCalled();
});
it('a later refused preparation preserves earlier actual staging counts and binding but presents a held outcome', async () => {
  const h = await confirmed(), partial = staged(7); h.core.stageDeviceSetupSource.mockResolvedValueOnce(partial).mockResolvedValueOnce({ kind: 'refused', reason: 'state-not-ready' });
  await h.controller.stage(); expect(await h.controller.stage()).toEqual({ kind: 'refused', reason: 'state-not-ready' });
  expect(h.controller.state).toMatchObject({ phase: 'held', staged: partial, bound, error: 'state-not-ready' }); await h.controller.close();
});
it('an ignored preparation cannot manufacture a local prepared receipt from an earlier binding', async () => {
  const h = await confirmed(); expect(await h.controller.stage()).toEqual({ kind: 'ignored' });
  expect(h.controller.state).toMatchObject({ phase: 'held', staged: null, bound }); await h.controller.close();
});


const preparation: DeviceSetupSourcePreparation = Object.freeze({ fact: bound.fact, device: 'd'.repeat(64) });
it('passive source inspection selects only its exact reference and stages one pass without a new confirmation receipt', async () => {
  const h = fixture(); h.core.inspectDeviceSetupSourcePreparations.mockResolvedValue(Object.freeze({ kind: 'preparations', items: Object.freeze([preparation]) }));
  expect(await h.controller.inspect()).toEqual({ kind: 'preparations', items: [preparation] });
  expect(h.controller.state).toMatchObject({ phase: 'preparations', bound: null, selected: null, qr: null, words: null });
  expect(h.core.issueDeviceSetupSource).not.toHaveBeenCalled(); expect(h.core.stageDeviceSetupSource).not.toHaveBeenCalled();
  expect(await h.controller.stage()).toEqual({ kind: 'refused', reason: 'state-not-ready' });
  expect(h.controller.select({ ...preparation })).toEqual({ kind: 'refused', reason: 'state-not-ready' });
  expect(h.controller.select(preparation)).toEqual({ kind: 'selected' });
  const staged: KnownDeviceSetupSourceStaged = Object.freeze({ kind: 'staged', fact: preparation.fact, head: bound.head, frontier: bound.frontier, added: 6, retained: 38, pending: 0 });
  h.core.stageDeviceSetupSource.mockResolvedValue(staged); expect(await h.controller.stage()).toBe(staged);
  expect(h.core.stageDeviceSetupSource).toHaveBeenCalledExactlyOnceWith(preparation.fact, { maxWraps: 32, signal: expect.any(AbortSignal) });
  expect(h.controller.state).toMatchObject({ phase: 'bound', bound: null, selected: preparation, staged });
  expect(h.core.acceptDeviceSetupSourceHello).not.toHaveBeenCalled(); expect(h.core.confirmDeviceSetupSource).not.toHaveBeenCalled();
  await h.controller.close(); expect(h.core.cancelDeviceSetupSource).not.toHaveBeenCalled();
});
it('selection refuses foreign reference getters and holds a competing controller until actual close', async () => {
  const h = fixture(), peer = createDeviceSetupSource(h.core, h.clock), getter = vi.fn(() => preparation.fact);
  h.core.inspectDeviceSetupSourcePreparations.mockResolvedValue({ kind: 'preparations', items: Object.freeze([preparation]) }); await h.controller.inspect();
  expect(h.controller.select({ get fact() { return getter(); }, device: preparation.device })).toEqual({ kind: 'refused', reason: 'state-not-ready' }); expect(getter).not.toHaveBeenCalled();
  expect(await peer.inspect()).toEqual({ kind: 'refused', reason: 'busy' }); expect(await peer.start()).toEqual({ kind: 'refused', reason: 'busy' });
  expect(await h.controller.start()).toBe(h.issued); expect(h.controller.state.selected).toBeNull(); await h.controller.close();
  expect((await peer.inspect()).kind).toBe('preparations'); await peer.close();
});
it('closing passive inspection keeps its owner until the actual query settles and publishes no late list', async () => {
  const h = fixture(), query = deferred<InspectDeviceSetupSourcePreparationsResult>(), peer = createDeviceSetupSource(h.core, h.clock);
  h.core.inspectDeviceSetupSourcePreparations.mockImplementation(() => query.promise); const run = h.controller.inspect(); await tick();
  let closed = false; const closing = h.controller.close().then(() => { closed = true; });
  await tick(); expect(closed).toBe(false); expect(await peer.start()).toEqual({ kind: 'refused', reason: 'busy' });
  query.resolve({ kind: 'preparations', items: Object.freeze([preparation]) }); expect(await run).toEqual({ kind: 'refused', reason: 'cancelled' }); await closing;
  expect(h.controller.state).toMatchObject({ phase: 'closed', preparations: [], bound: null, selected: null });
  expect(h.core.cancelDeviceSetupSource).not.toHaveBeenCalled(); await peer.close();
});
it('an existing preparation keeps actual late staged durability through close without manufacturing a binding', async () => {
  const h = fixture(), gate = deferred<StageDeviceSetupSourceResult>(); h.core.inspectDeviceSetupSourcePreparations.mockResolvedValue({ kind: 'preparations', items: Object.freeze([preparation]) });
  await h.controller.inspect(); h.controller.select(preparation); h.core.stageDeviceSetupSource.mockImplementation(() => gate.promise);
  const run = h.controller.stage(); await tick(); let closed = false; const closing = h.controller.close().then(() => { closed = true; }); await tick(); expect(closed).toBe(false);
  const staged: KnownDeviceSetupSourceStaged = Object.freeze({ kind: 'staged', fact: preparation.fact, head: bound.head, frontier: bound.frontier, added: 6, retained: 38, pending: 0 });
  gate.resolve(staged); expect(await run).toBe(staged); await closing;
  expect(h.controller.state).toMatchObject({ phase: 'closed', bound: null, selected: preparation, staged }); expect(h.core.confirmDeviceSetupSource).not.toHaveBeenCalled(); expect(h.core.cancelDeviceSetupSource).not.toHaveBeenCalled();
});
it('passive inspection does not expose a list when a queued observer closes before its final handoff', async () => {
  const h = fixture(); h.core.inspectDeviceSetupSourcePreparations.mockImplementation(async () => {
    queueMicrotask(() => queueMicrotask(() => { expect(h.controller.state.preparations).toEqual([]); void h.controller.close(); }));
    return { kind: 'preparations', items: Object.freeze([preparation]) };
  });
  expect(await h.controller.inspect()).toEqual({ kind: 'refused', reason: 'cancelled' }); await h.controller.close(); expect(h.controller.state.preparations).toEqual([]);
});

it('a cold stage publishes its operation before reading a reentrant provider getter', async () => {
  const h = fixture(); h.core.inspectDeviceSetupSourcePreparations.mockResolvedValue({ kind: 'preparations', items: Object.freeze([preparation]) });
  await h.controller.inspect(); h.controller.select(preparation);
  const staged: KnownDeviceSetupSourceStaged = Object.freeze({ kind: 'staged', fact: preparation.fact, head: bound.head, frontier: bound.frontier, added: 6, retained: 38, pending: 0 });
  h.core.stageDeviceSetupSource.mockResolvedValue(staged); const stage = h.core.stageDeviceSetupSource;
  let nested: ReturnType<typeof h.controller.start> | null = null;
  Object.defineProperty(h.core, 'stageDeviceSetupSource', { configurable: true, get() { nested = h.controller.start(); return stage; } });
  try {
    expect(await h.controller.stage()).toBe(staged); expect(await nested).toEqual({ kind: 'refused', reason: 'busy' });
    expect(h.core.issueDeviceSetupSource).not.toHaveBeenCalled(); expect(stage).toHaveBeenCalledTimes(1);
  } finally { await h.controller.close(); }
});


it('source close publishes one completion before cancellation callbacks reenter', async () => {
  const h = fixture(), pending = deferred<InspectDeviceSetupSourcePreparationsResult>();
  let nested: Promise<void> | undefined;
  h.core.inspectDeviceSetupSourcePreparations.mockImplementation(options => {
    options!.signal!.addEventListener('abort', () => { nested = h.controller.close(); }, { once: true });
    return pending.promise;
  });
  const peer = createDeviceSetupSource(h.core, h.clock), inspecting = h.controller.inspect(); await tick();
  const closing = h.controller.close(); let completed = false; void closing.then(() => { completed = true; });
  try {
    expect(nested).toBe(closing); expect(h.controller.close()).toBe(closing);
    await tick(); expect(completed).toBe(false);
    expect(await peer.inspect()).toEqual({ kind: 'refused', reason: 'busy' });
    expect(h.core.inspectDeviceSetupSourcePreparations).toHaveBeenCalledTimes(1);
  } finally {
    pending.resolve(Object.freeze({ kind: 'preparations', items: Object.freeze([]) }));
    await inspecting; await Promise.all([closing, nested]); await peer.close();
  }
  expect(h.controller.state.phase).toBe('closed');
});

it.each(['qr', 'words'] as const)('source close hides %s before cancellation callbacks', async display => {
  const h = fixture(), hello = deferred<DeviceSetupSourceCandidateView>(), confirmation = deferred<KnownDeviceSetupSourceBound>();
  let observed: unknown = 'callback not called';
  const observe = (options?: { signal?: AbortSignal }): void => {
    options!.signal!.addEventListener('abort', () => { observed = h.controller.state[display]; }, { once: true });
  };
  await h.controller.start();
  let operation: Promise<unknown>;
  if (display === 'qr') {
    h.core.acceptDeviceSetupSourceHello.mockImplementation((_wire, options) => { observe(options); return hello.promise; });
    operation = h.controller.receive('actual hello');
  } else {
    await h.controller.receive('actual hello');
    h.core.confirmDeviceSetupSource.mockImplementation((_handle, options) => { observe(options); return confirmation.promise; });
    operation = h.controller.confirm();
  }
  await tick(); expect(h.controller.state[display]).not.toBeNull();
  const closing = h.controller.close();
  try {
    expect(observed).toBeNull(); expect(h.controller.state.qr).toBeNull(); expect(h.controller.state.words).toBeNull();
  } finally {
    hello.resolve(h.candidate); confirmation.resolve(bound); await operation; await closing;
  }
  expect(h.controller.state).toMatchObject({ phase: 'closed', qr: null, words: null });
  if (display === 'words') { expect(h.controller.state.bound).toBe(bound); expect(h.core.cancelDeviceSetupSource).not.toHaveBeenCalled(); }
});

it('source cancellation method getters reenter the same published close', async () => {
  const h = fixture(), cancelled = deferred<{ kind: 'cancelled' }>(), cancel = vi.fn(() => cancelled.promise);
  await h.controller.start(); let nested: Promise<void> | undefined, gets = 0;
  Object.defineProperty(h.core, 'cancelDeviceSetupSource', { configurable: true, get() {
    if (++gets === 1) nested = h.controller.close();
    return cancel;
  } });
  const closing = h.controller.close();
  try {
    expect(nested).toBe(closing); expect(gets).toBe(1);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(h.issued.ceremony);
    expect(h.controller.state).toMatchObject({ phase: 'closing', qr: null, words: null });
  } finally { cancelled.resolve({ kind: 'cancelled' }); await Promise.all([closing, nested]); }
  expect(h.controller.state).toMatchObject({ phase: 'closed', retirement: 'cancelled' });
});

it('source idle listener detachment reenters the same published close', async () => {
  const h = fixture(), cancelled = deferred<{ kind: 'cancelled' }>();
  await h.controller.start(); h.core.cancelDeviceSetupSource.mockImplementation(() => cancelled.promise);
  const original = h.lease.signal.removeEventListener.bind(h.lease.signal);
  let nested: Promise<void> | undefined, removals = 0;
  const remove = vi.spyOn(h.lease.signal, 'removeEventListener').mockImplementation((...args) => {
    if (++removals === 1) nested = h.controller.close();
    original(...args);
  });
  const closing = h.controller.close();
  try {
    expect(nested).toBe(closing); expect(removals).toBe(1);
    expect(h.core.cancelDeviceSetupSource).toHaveBeenCalledExactlyOnceWith(h.issued.ceremony);
  } finally { cancelled.resolve({ kind: 'cancelled' }); await Promise.all([closing, nested]); remove.mockRestore(); }
  expect(h.controller.state.phase).toBe('closed');
});

it.each([false, null, 0])('source close retains a falsy retirement failure %s after reentry', async failure => {
  const h = fixture(), cancelled = deferred<{ kind: 'cancelled' }>(), cancel = vi.fn(() => cancelled.promise);
  await h.controller.start(); let nested: Promise<void> | undefined, gets = 0;
  Object.defineProperty(h.core, 'cancelDeviceSetupSource', { configurable: true, get() {
    if (++gets === 1) nested = h.controller.close();
    return cancel;
  } });
  const closing = h.controller.close(), outcome = closing.catch((error: unknown) => ({ error }));
  const nestedOutcome = Promise.resolve(nested).catch((error: unknown) => ({ error }));
  try { expect(nested).toBe(closing); expect(cancel).toHaveBeenCalledTimes(1); }
  finally { cancelled.reject(failure); await Promise.all([outcome, nestedOutcome]); }
  expect(await outcome).toEqual({ error: failure }); expect(await nestedOutcome).toEqual({ error: failure });
  expect(h.controller.close()).toBe(closing);
  expect(h.controller.state).toMatchObject({ phase: 'closed', retirement: 'held', error: failure, qr: null, words: null });
});


const packetData = Object.freeze({ kind: 'packet' as const, fact: bound.fact, device: 'd'.repeat(64), head: bound.head, frontier: bound.frontier, wires: Object.freeze(['opaque ciphertext']), relays: Object.freeze(['wss://relay.example']) });
it('packet read is a fresh operation after known binding revoked the original display lease', async () => {
  const h = fixture(); h.core.readDeviceSetupSourcePacket.mockResolvedValue(packetData);
  await h.controller.start(); await h.controller.receive('hello'); await h.controller.confirm(); expect(h.lease.signal.aborted).toBe(true);
  expect(await h.controller.packet()).toBe(packetData);
  expect(h.core.readDeviceSetupSourcePacket).toHaveBeenCalledWith(bound.fact, { signal: expect.any(AbortSignal) });
  expect(h.controller.state.bound).toBe(bound); expect(h.controller.state.words).toBeNull(); await h.controller.close();
});
it('packet read refuses before a binding is selected and never starts another ceremony', async () => {
  const h = fixture(); expect(await h.controller.packet()).toEqual({ kind: 'refused', reason: 'state-not-ready' });
  expect(h.core.readDeviceSetupSourcePacket).not.toHaveBeenCalled(); expect(h.core.issueDeviceSetupSource).not.toHaveBeenCalled(); await h.controller.close();
});
it('packet close owns actual work and never returns ciphertext as known durable binding credit', async () => {
  const h = fixture(), data = deferred<ReadDeviceSetupSourcePacketResult>(); h.core.readDeviceSetupSourcePacket.mockImplementation(() => data.promise);
  await h.controller.start(); await h.controller.receive('hello'); await h.controller.confirm(); const reading = h.controller.packet(); await tick();
  let closed = false; const closing = h.controller.close().then(() => { closed = true; }); await tick(); expect(closed).toBe(false);
  expect(h.core.readDeviceSetupSourcePacket.mock.calls[0]![1]!.signal!.aborted).toBe(true);
  data.resolve(packetData); expect(await reading).toEqual({ kind: 'refused', reason: 'cancelled' }); await closing;
  expect(h.controller.state.bound).toBe(bound); expect(h.controller.state.phase).toBe('closed');
});
it('packet lookup that closes the source cannot dispatch even a returned provider method', async () => {
  const h = fixture(), method = vi.fn(async () => packetData);
  await h.controller.start(); await h.controller.receive('hello'); await h.controller.confirm();
  Object.defineProperty(h.core, 'readDeviceSetupSourcePacket', { get() { void h.controller.close(); return method; } });
  expect(await h.controller.packet()).toEqual({ kind: 'refused', reason: 'cancelled' }); expect(method).not.toHaveBeenCalled(); await h.controller.close();
});
it('packet admission stays busy until actual source work settles', async () => {
  const h = fixture(), data = deferred<ReadDeviceSetupSourcePacketResult>(); h.core.readDeviceSetupSourcePacket.mockImplementation(() => data.promise);
  await h.controller.start(); await h.controller.receive('hello'); await h.controller.confirm(); const reading = h.controller.packet(); await tick();
  expect(await h.controller.packet()).toEqual({ kind: 'refused', reason: 'busy' }); expect(h.core.readDeviceSetupSourcePacket).toHaveBeenCalledTimes(1);
  data.resolve(packetData); expect(await reading).toBe(packetData); await h.controller.close();
});
