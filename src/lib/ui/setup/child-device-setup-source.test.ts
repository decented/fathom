import { describe, expect, it, vi } from 'vitest';
import { encodeDeviceSetupQr } from '../../core/sync/device-setup-qr';
import { createChildDeviceSetupSource } from './child-device-setup-source.svelte';
import { createPhysicalRetirement } from '../shell/physical-retirement';
import { createSetupLifecycle } from '../shell/setup-lifecycle';
import { bindPrivateSetupController } from '../shell/private-setup-controller.svelte';

describe('a child\'s set-up source whose code cannot be drawn', () => {
  it('says the step is refused and retires the ceremony, rather than staying on Loading', async () => {
    // Sixteen long relays: a valid code whose compact text is more than a QR can hold.
    const wire = encodeDeviceSetupQr({ v: 1, type: 'fathom-child-device-setup', familyId: '01'.repeat(16), person: 'a'.repeat(64), manager: '03'.repeat(32), device: 'd'.repeat(64),
      code: '05'.repeat(16), issuedAt: 1000, expiresAt: 1600, anchor: '06'.repeat(32), floorVersion: 1, head: '07'.repeat(32), headVersion: 1, chainDigest: '08'.repeat(32),
      relays: Array.from({ length: 16 }, (_, i) => 'wss://relay' + i + '.example/' + 'a'.repeat(240)) }, () => {});
    const core = { issueChildDeviceSetup: async () => ({ ok: true, ceremony: 'c', qr: wire }), closeChildDeviceSetup: vi.fn(), authenticateRelay: vi.fn() };
    const collect = vi.fn(async () => {});
    const source = createChildDeviceSetupSource(core as never, 'a'.repeat(64), { collect: collect as never });
    await expect(source.start()).resolves.toBeUndefined();
    expect(source.state).toMatchObject({ phase: 'refused', why: 'code-too-large', qr: null });
    expect(core.closeChildDeviceSetup).toHaveBeenCalledTimes(1); expect(core.closeChildDeviceSetup).toHaveBeenCalledWith('c');
    expect(collect).not.toHaveBeenCalled();
    await source.close(); expect(core.closeChildDeviceSetup).toHaveBeenCalledTimes(1);
  });
});

// Regression: baseline dispatch/retirement/single-flight assertions each failed before the fix.
// Real controller, core/transport stand-ins; no native or physical evidence.
const childSourceGate = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
};
const childObserved = <T>(job: Promise<T>): Promise<T> => { void job.catch(() => {}); return job; };
const childCompletedOrCancelled = (outcome: PromiseSettledResult<void>): boolean => outcome.status === 'fulfilled' || (outcome.reason instanceof Error && outcome.reason.name === 'AbortError');
async function childSourceForRetirement(packet: () => Promise<unknown>, send: ReturnType<typeof vi.fn>) {
  const qr = encodeDeviceSetupQr({ v: 1, type: 'fathom-child-device-setup', familyId: '01'.repeat(16), person: 'a'.repeat(64), manager: '03'.repeat(32), device: 'd'.repeat(64),
    code: '05'.repeat(16), issuedAt: 1000, expiresAt: 1600, anchor: '06'.repeat(32), floorVersion: 1, head: '07'.repeat(32), headVersion: 1, chainDigest: '08'.repeat(32),
    relays: ['wss://one.example'] }, () => {});
  const core = {
    issueChildDeviceSetup: async () => ({ ok: true, ceremony: 'c', qr }),
    acceptChildDeviceSetupHello: async () => ({ kind: 'candidate', words: ['one', 'two', 'three', 'four'] }),
    confirmChildDeviceSetup: async () => ({ kind: 'bound' }),
    childDeviceSetupPacket: vi.fn(packet), closeChildDeviceSetup: vi.fn(), authenticateRelay: vi.fn(),
  };
  const source = createChildDeviceSetupSource(core as never, 'a'.repeat(64), {
    collect: (async ({ accept }: { accept(wire: string): Promise<void> }) => { await accept('test hello'); }) as never,
    send: send as never,
  });
  try {
    await source.start();
    await vi.waitFor(() => expect(source.state.phase).toBe('words'));
    return { source, core };
  } catch (error) { await source.close(); throw error; }
}
const childRetirementPacket = () => ({ kind: 'packet', wires: ['test setup data'], index: ['test index'], relays: ['wss://one.example'] });

describe('child source retirement owns outstanding work', () => {
  it('does not dispatch a packet whose preparation completes after close', async () => {
    const packet = childSourceGate(); let preparing = false;
    const send = vi.fn(async () => {});
    const { source } = await childSourceForRetirement(async () => { preparing = true; await packet.promise; return childRetirementPacket(); }, send);
    const confirming = childObserved(source.confirm()); let closing: Promise<void> | undefined; let outcomes: PromiseSettledResult<void>[] = [];
    try {
      await vi.waitFor(() => expect(preparing).toBe(true), { timeout: 10_000 });
      closing = childObserved(source.close());
    } finally {
      packet.release();
      outcomes = await Promise.allSettled([confirming, ...(closing ? [closing] : [])]);
      await source.close();
    }
    expect(childCompletedOrCancelled(outcomes[0]!)).toBe(true);
    expect(outcomes[1]!.status).toBe('fulfilled');
    expect(send).not.toHaveBeenCalled();
    expect(source.state.phase).toBe('closed');
  });

  it('aborts a live send and waits for the transport promise to retire', async () => {
    const transport = childSourceGate(); let entered = false, signal: AbortSignal | undefined;
    const send = vi.fn(async (input: { signal: AbortSignal }) => { signal = input.signal; entered = true; await transport.promise; });
    const { source } = await childSourceForRetirement(async () => childRetirementPacket(), send);
    const confirming = childObserved(source.confirm()); let closing: Promise<void> | undefined; let outcomes: PromiseSettledResult<void>[] = [];
    let retired = false, closedBeforeTransport: boolean | undefined, transportWasAborted: boolean | undefined;
    try {
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
      closing = childObserved(source.close().then(() => { retired = true; }));
      // Drain close's microtasks while the transport stays gated.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      closedBeforeTransport = retired; transportWasAborted = signal?.aborted;
    } finally {
      transport.release();
      outcomes = await Promise.allSettled([confirming, ...(closing ? [closing] : [])]);
      await source.close();
    }
    expect(childCompletedOrCancelled(outcomes[0]!)).toBe(true);
    expect(outcomes[1]!.status).toBe('fulfilled');
    expect(transportWasAborted).toBe(true);
    expect(closedBeforeTransport).toBe(false);
    expect(retired).toBe(true);
  });

  it('keeps its public Send command single-flight while transport owns the packet', async () => {
    // API concurrency evidence; the current UI hides Send during this phase.
    const transport = childSourceGate(); let entered = false;
    const send = vi.fn(async () => { entered = true; await transport.promise; });
    const { source, core } = await childSourceForRetirement(async () => childRetirementPacket(), send);
    const confirming = childObserved(source.confirm()); let again: Promise<void> | undefined; let outcomes: PromiseSettledResult<void>[] = [];
    let packetsWhileOwned: number | undefined, sendsWhileOwned: number | undefined;
    try {
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
      again = childObserved(source.send());
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      packetsWhileOwned = core.childDeviceSetupPacket.mock.calls.length; sendsWhileOwned = send.mock.calls.length;
    } finally {
      transport.release();
      outcomes = await Promise.allSettled([confirming, ...(again ? [again] : [])]);
      await source.close();
    }
    expect(outcomes.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(packetsWhileOwned).toBe(1); expect(sendsWhileOwned).toBe(1);
  });
});


it('keeps the private cohort held when retiring a late-issued ceremony fails', async () => {
  const issued = childSourceGate(); let entered = false;
  const failure = new Error('ceremony retirement failed');
  const retire = vi.fn(() => { throw failure; });
  const core = { issueChildDeviceSetup: async () => { entered = true; await issued.promise; return { ok: true, ceremony: 'late', qr: '{}' }; }, closeChildDeviceSetup: retire };
  const work = createPhysicalRetirement(), resources = createPhysicalRetirement();
  const root = createSetupLifecycle({ work, resources, stopOrdinary() {}, retireSigners: async () => {}, renewOrdinary() {} });
  const entry = root.source(async () => bindPrivateSetupController(createChildDeviceSetupSource(core as never, 'a'.repeat(64), {}),
    { kind: 'source', mode: root.mode, resources, checkSignerRetirement() {} }));
  let starting: Promise<void> | undefined, closing: Promise<void> | undefined;
  try {
    const controller = await entry.ready;
    starting = childObserved(controller.start());
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
    closing = childObserved(entry.close());
    issued.release();
    const results = await Promise.allSettled([starting, closing]);
    expect(results).toEqual([{ status: 'rejected', reason: failure }, { status: 'rejected', reason: failure }]);
    expect(retire).toHaveBeenCalledExactlyOnceWith('late');
    const ordinary = vi.fn();
    expect(() => root.admit(ordinary)).toThrow(failure); expect(ordinary).not.toHaveBeenCalled();
  } finally {
    issued.release();
    await Promise.allSettled([...(starting ? [starting] : []), ...(closing ? [closing] : [])]);
    await entry.close().catch(() => {});
    await root.dispose().catch(() => {});
  }
});

it('does not turn an ordinary issuance error into a failed-retirement hold', async () => {
  const failure = new Error('issue failed before any ceremony');
  const retire = vi.fn();
  const core = { issueChildDeviceSetup: async () => { throw failure; }, closeChildDeviceSetup: retire };
  const source = createChildDeviceSetupSource(core as never, 'a'.repeat(64), {});
  try { await expect(source.start()).rejects.toBe(failure); }
  finally { await source.close(); }
  expect(retire).not.toHaveBeenCalled();
});


it('keeps ordinary root admission fenced until the real child-source transport retires', async () => {
  const transport = childSourceGate(); let entered = false;
  const send = vi.fn(async () => { entered = true; await transport.promise; });
  const work = createPhysicalRetirement(), resources = createPhysicalRetirement();
  const root = createSetupLifecycle({ work, resources, stopOrdinary() {}, retireSigners: async () => {}, renewOrdinary() {} });
  const entry = root.source(async () => {
    const h = await childSourceForRetirement(async () => childRetirementPacket(), send);
    return bindPrivateSetupController(h.source, { kind: 'source', mode: root.mode, resources, checkSignerRetirement() {} });
  });
  let confirming: Promise<void> | undefined, closing: Promise<void> | undefined;
  let retired = false;
  try {
    const controller = await entry.ready;
    confirming = childObserved(controller.confirm());
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
    closing = childObserved(entry.close().then(() => { retired = true; }));
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(retired).toBe(false);
    const ordinary = vi.fn();
    expect(() => root.admit(ordinary)).toThrow(); expect(ordinary).not.toHaveBeenCalled();
    transport.release();
    expect((await Promise.allSettled([confirming, closing])).map(value => value.status)).toEqual(['fulfilled', 'fulfilled']);
    await root.admit(ordinary); expect(ordinary).toHaveBeenCalledTimes(1);
  } finally {
    transport.release();
    await Promise.allSettled([...(confirming ? [confirming] : []), ...(closing ? [closing] : [])]);
    await entry.close().catch(() => {}); await root.dispose().catch(() => {});
  }
});

describe('the guardian screen while a child setup code is waiting', () => {
  it.each(['qr', 'words'] as const)('removes the %s at the issued deadline without another relay message', async (display) => {
    const qr = encodeDeviceSetupQr({ v: 1, type: 'fathom-child-device-setup', familyId: '01'.repeat(16), person: 'a'.repeat(64),
      manager: '03'.repeat(32), device: 'd'.repeat(64), code: '05'.repeat(16), issuedAt: 1000, expiresAt: 1600,
      anchor: '06'.repeat(32), floorVersion: 1, head: '07'.repeat(32), headVersion: 1, chainDigest: '08'.repeat(32), relays: ['wss://one.example'] }, () => {});
    const core = {
      issueChildDeviceSetup: async () => ({ ok: true, ceremony: 'c', qr, expiresAt: 1600 }),
      acceptChildDeviceSetupHello: async () => ({ kind: 'candidate', words: ['one', 'two', 'three', 'four'] }),
      closeChildDeviceSetup: vi.fn(), confirmChildDeviceSetup: vi.fn(),
    };
    let reader: AbortSignal | undefined;
    const source = createChildDeviceSetupSource(core as never, 'a'.repeat(64), {
      async collect({ accept, signal }) {
        reader = signal;
        if (display === 'words') await accept('test hello');
      },
    });
    try {
      await source.start();
      const phase = display === 'qr' ? 'showing' : 'words';
      await vi.waitFor(() => expect(source.state.phase).toBe(phase));
      source.refreshClock(1599);
      expect(source.state.phase).toBe(phase);
      source.refreshClock(1600);
      expect(source.state).toMatchObject({ phase: 'held', held: 'expired', qr: null, words: null });
      expect(reader?.aborted).toBe(true);
      await source.confirm();
      expect(core.confirmChildDeviceSetup).not.toHaveBeenCalled();
    } finally { await source.close(); }
  });
});

describe('a child\'s set-up source tells each failure apart, and each can be tried again', () => {
  const qr = encodeDeviceSetupQr({ v: 1, type: 'fathom-child-device-setup', familyId: '01'.repeat(16), person: 'a'.repeat(64), manager: '03'.repeat(32), device: 'd'.repeat(64),
    code: '05'.repeat(16), issuedAt: 1000, expiresAt: 1600, anchor: '06'.repeat(32), floorVersion: 1, head: '07'.repeat(32), headVersion: 1, chainDigest: '08'.repeat(32), relays: ['wss://one.example'] }, () => {});
  /** Each call answers with the next of its list, the last one again and again; an `Error` is thrown. */
  const inTurn = (...answers: unknown[]) => { let at = 0; return vi.fn(async () => { const answer = answers[Math.min(at++, answers.length - 1)]; if (answer instanceof Error) throw answer; return answer; }); };
  const issued = { ok: true, ceremony: 'c', qr, expiresAt: 1600 }, bound = { kind: 'bound' };
  const make = (over: { issue?: unknown[]; confirm?: unknown[]; packet?: unknown[]; send?: unknown[] }) => {
    const core = { issueChildDeviceSetup: inTurn(...(over.issue ?? [issued])), acceptChildDeviceSetupHello: async () => ({ kind: 'candidate', words: ['one', 'two', 'three', 'four'] }),
      confirmChildDeviceSetup: inTurn(...(over.confirm ?? [bound])), childDeviceSetupPacket: inTurn(...(over.packet ?? [childRetirementPacket()])), closeChildDeviceSetup: vi.fn(), authenticateRelay: vi.fn() };
    const send = inTurn(...(over.send ?? [undefined]));
    const source = createChildDeviceSetupSource(core as never, 'a'.repeat(64), { collect: (async ({ accept }: { accept(wire: string): Promise<void> }) => { await accept('test hello'); }) as never, send: send as never });
    return { source, send, core, toWords: async () => { await source.start(); await vi.waitFor(() => expect(source.state.phase).toBe('words')); } };
  };

  it.each([
    ['another tab writes', { ok: false, reason: 'not-writer' }, 'other-tab'], ['too many codes are open', { ok: false, reason: 'busy' }, 'busy'], ['the family is not at hand yet', { ok: false, reason: 'no-family' }, 'not-ready'],
  ])('no code because %s: says that, not that this device never can, and Try again makes one', async (_what, refusal, why) => {
    const { source } = make({ issue: [refusal, issued] });
    await source.start();
    expect(source.state).toMatchObject({ phase: 'not-started', why, qr: null });
    await source.start();
    await vi.waitFor(() => expect(source.state).toMatchObject({ phase: 'words', why: null }));
    await source.close();
  });
  it('no code because the device failed: it does not stay on Loading', async () => {
    const failure = new Error('the store failed'), { source } = make({ issue: [failure, issued] });
    await expect(source.start()).rejects.toBe(failure);
    expect(source.state).toMatchObject({ phase: 'not-started', why: 'not-ready' });
    await source.start(); expect(source.state.phase).not.toBe('not-started');
    await source.close();
  });
  it('a device that can never set one up is still told so', async () => {
    const { source } = make({ issue: [{ ok: false, reason: 'no-root' }] });
    await source.start(); expect(source.state).toMatchObject({ phase: 'refused', why: null });
    await source.close();
  });
  it.each([
    ['is refused for now', { kind: 'refused', reason: 'state-not-ready' }, 'not-ready'], ['is refused for another tab', { kind: 'refused', reason: 'not-writer' }, 'other-tab'], ['throws', new Error('the store failed'), 'not-ready'],
  ])('a confirmation that %s can be made again, and then the data goes', async (_what, first, why) => {
    const { source, send } = make({ confirm: [first, bound] });
    try {
      const h = source; await h.start(); await vi.waitFor(() => expect(h.state.phase).toBe('words'));
      await h.confirm();
      expect(h.state).toMatchObject({ phase: 'not-confirmed', why }); expect(send).not.toHaveBeenCalled();
      await h.confirm();
      expect(h.state).toMatchObject({ phase: 'sent', why: null }); expect(send).toHaveBeenCalledTimes(1);
    } finally { await source.close(); }
  });
  it.each([
    ['cannot be made yet', { kind: 'refused', reason: 'state-not-ready' }, 'not-prepared'], ['fails to be made', new Error('the store failed'), 'not-prepared'], ['is refused for another tab', { kind: 'refused', reason: 'not-writer' }, 'other-tab'],
  ])('setup data that %s is not told as servers out of reach, and can be sent again', async (_what, first, why) => {
    const { source, send, toWords } = make({ packet: [first, childRetirementPacket()] });
    try {
      await toWords(); await source.confirm();
      expect(source.state).toMatchObject({ phase: 'send-failed', why }); expect(send).not.toHaveBeenCalled();
      await source.send(); expect(source.state).toMatchObject({ phase: 'sent', why: null });
    } finally { await source.close(); }
  });
  it('only a transport that failed is the servers', async () => {
    const { source, toWords } = make({ send: [new Error('no quorum'), undefined] });
    try {
      await toWords(); await source.confirm(); expect(source.state).toMatchObject({ phase: 'send-failed', why: 'network' });
      await source.send(); expect(source.state.phase).toBe('sent');
    } finally { await source.close(); }
  });
  it.each([['recipient-not-bound', 'removed'], ['scope-too-large', 'too-large'], ['no-root', null]])('setup data refused for good (%s) ends the step in its own words', async (reason, why) => {
    const { source, toWords } = make({ packet: [{ kind: 'refused', reason }] });
    try { await toWords(); await source.confirm(); expect(source.state).toMatchObject({ phase: 'refused', why }); } finally { await source.close(); }
  });
});
