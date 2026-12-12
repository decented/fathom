import { afterEach, describe, expect, it, vi } from 'vitest';
import { runtimeOutboxFixture, deferred, turn, until } from '../../../test/fixtures/runtime-outbox';
import { createRuntimeOutboxCoordinator, type CatchUpVerdict, type LiveLanePorts, type RuntimeOutboxLeasePorts } from './runtime-outbox';
import { dbName, fromHex, wireJson } from '../core';
import { encodeFrame, U64_MAX } from '../core/sync/negentropy/codec';
import type { FactComparisonTransport, FactComparisonSummary } from './fact-comparison';
import type { FiniteFactReceiveTransport, FiniteFactReceiveSummary } from './finite-receive';
import type { OutboxTransportAttachment } from './outbox-driver';
import { SESSION_COMMIT } from '../core/session';

const cleanup: (() => Promise<unknown>)[] = [];
const unblock: (() => void)[] = [];
afterEach(async () => { for (const release of unblock.splice(0)) release(); for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

it('requires a separate bounded fetch command and both permissions before any Core or transport lookup', async () => {
  const lookup = vi.fn(() => { expect.fail('provider lookup before both operation permissions'); });
  const ports = Object.defineProperties({ observe() {} }, Object.fromEntries(['current', 'clock', 'timers', 'env', 'load', 'onError'].map(key => [key, { get: lookup }]))) as unknown as RuntimeOutboxLeasePorts;
  const slot = createRuntimeOutboxCoordinator(), lease = slot.lease(ports); slot.select(lease);
  try {
    const fetch: unknown = Reflect.get(lease, 'fetchMissing'); expect(fetch).toBeTypeOf('function');
    const operation = (fetch as (options: unknown) => { result: Promise<unknown>; settled: Promise<void> }).call(lease, { discloseHeldFactIdsAndTimes: true, receiveMissingFactCiphertext: false });
    expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'permission-required' }); await operation.settled;
    expect(lookup).not.toHaveBeenCalled(); expect(lease.state()).toMatchObject({ network: 'off' });
  } finally { await lease.close(); }
});

it('exposes the separate fetch command on an actual ordinary ProfileSession without changing comparison-only permission', async () => {
  const h = await runtimeOutboxFixture(cleanup), tab = h.tab(), session = await tab.open();
  const load = vi.fn(() => { expect.fail('unapproved ordinary fetch loaded transport'); }); h.setLoad(load);
  const fetch: unknown = Reflect.get(session, 'fetchMissingFacts'); expect(fetch).toBeTypeOf('function');
  const operation = (fetch as (options: unknown) => { result: Promise<unknown>; settled: Promise<void> }).call(session, { discloseHeldFactIdsAndTimes: true });
  expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'permission-required' }); await operation.settled; expect(load).not.toHaveBeenCalled();
});

it('uses one actual Core generation for approved comparison and selected verified receive without publication', async () => {
  const h = await runtimeOutboxFixture(cleanup), tab = h.tab(), session = await tab.open(), core = session.fathom();
  const candidate = h.s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: 'd1'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Missing peer fact' } });
  const unsolicited = h.s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: 'd2'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Unselected peer fact' } });
  const open = vi.spyOn(core, 'openFiniteFactReceive');
  const negentropy = vi.fn<FactComparisonTransport['negentropy']>((scope, initial, callbacks, signal) => {
    expect(initial[0]).toBe(0x61); expect(scope.filter).not.toHaveProperty('limit');
    const result = Promise.resolve().then(async (): Promise<FactComparisonSummary> => {
      const reply = await callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [fromHex(candidate.id, 32)] }], 32768), signal);
      expect(reply).toEqual({ kind: 'finished' }); return { stop: { kind: 'finished', agreement: 'peer-reported' }, sentFrames: 1, receivedFrames: 1, binaryBytes: 37 };
    });
    const settled = result.then(() => {}); void settled.catch(() => {}); return { result, settled, cancel() {} };
  });
  const receive = vi.fn<FiniteFactReceiveTransport['receive']>((query, callbacks) => {
    expect(query.filter.ids).toEqual([candidate.id]); expect(query.filter.kinds).toEqual([4460]); expect(query.filter.authors).toContain(candidate.pubkey); expect(query.filter['#v']).toEqual(expect.arrayContaining([h.s.fx.vaults.dad.tiers.family]));
    const result = Promise.resolve().then(async (): Promise<FiniteFactReceiveSummary> => {
      expect(await callbacks.batch(1, [wireJson(candidate), wireJson(unsolicited)])).toBe('ack');
      return { stop: { kind: 'eose', hints: { finish: true, more: false, auth: false } }, receivedEvents: 2, receivedBytes: wireJson(candidate).length + wireJson(unsolicited).length, deliveredEvents: 2, relayComplete: 'unverified' };
    });
    const settled = result.then(() => {}); void settled.catch(() => {}); return { result, settled, cancel() {} };
  });
  h.setLoad(async attachment => { h.attachments.push(attachment); return { ...h.transport(), negentropy, receive }; });
  const operation = session.fetchMissingFacts({ discloseHeldFactIdsAndTimes: true, receiveMissingFactCiphertext: true });
  expect(await operation.result).toMatchObject({ kind: 'finished', agreement: 'peer-reported', counts: { need: 1 }, progress: { attempted: 2, admitted: 1, dropped: 1 }, receive: { relayComplete: 'unverified' } }); await operation.settled;
  expect(open).toHaveBeenCalledTimes(1); expect(negentropy).toHaveBeenCalledTimes(1); expect(receive).toHaveBeenCalledTimes(1); expect(h.sends).toEqual([]);
  expect(core.snapshot()!.model.acceptedFactIds.has(candidate.id)).toBe(true); expect(core.snapshot()!.model.acceptedFactIds.has(unsolicited.id)).toBe(false);
  expect((await h.stores.mum.events()).find(row => row.id === candidate.id)).toMatchObject({ wire: wireJson(candidate), authored: false });
});

it.each([false, undefined, 0, ''])('holds the first exact %j synchronous receive failure instead of releasing the origin after inner normalization', async failure => {
  const h = await runtimeOutboxFixture(cleanup), tab = h.tab(), session = await tab.open(), core = session.fathom(), release = vi.fn(async () => {}), slot = createRuntimeOutboxCoordinator();
  const negentropy: FactComparisonTransport['negentropy'] = (_scope, _initial, callbacks, signal) => {
    const result = Promise.resolve().then(async (): Promise<FactComparisonSummary> => {
      expect(await callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [fromHex('e1'.repeat(32), 32)] }], 32768), signal)).toEqual({ kind: 'finished' });
      return { stop: { kind: 'finished', agreement: 'peer-reported' }, sentFrames: 1, receivedFrames: 1, binaryBytes: 37 };
    }); const settled = result.then(() => {}); void settled.catch(() => {}); return { result, settled, cancel() {} };
  };
  const receive = vi.fn<FiniteFactReceiveTransport['receive']>(() => { throw failure; });
  const lease = slot.lease({ current: () => core, clock: h.clock, timers: h.clock, env: tab.env,
    load: async () => ({ ...h.transport(), negentropy, receive }), acquireNetwork: async () => ({ release }) }); slot.select(lease); cleanup.push(() => lease.close().catch(() => {}));
  const operation = lease.fetchMissing({ discloseHeldFactIdsAndTimes: true, receiveMissingFactCiphertext: true }); expect(await operation.result).toMatchObject({ kind: 'refused' });
  expect(await operation.settled.then(() => ({ status: 'resolved' }), cause => ({ status: 'rejected', cause }))).toEqual({ status: 'rejected', cause: failure });
  expect(receive).toHaveBeenCalledTimes(1); expect(release).not.toHaveBeenCalled(); expect(lease.state()).toMatchObject({ network: 'held' });
});

const eose = (): FiniteFactReceiveSummary => ({ stop: { kind: 'eose', hints: { finish: true, more: false, auth: false } }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' });
const unavailable = (): FactComparisonSummary => ({ stop: { kind: 'unavailable', reason: 'cancelled' }, sentFrames: 0, receivedFrames: 0, binaryBytes: 0 });
async function harness() {
  const h = await runtimeOutboxFixture(cleanup), tab = h.tab(), session = await tab.open(), core = session.fathom(), release = vi.fn(async () => {});
  const candidate = h.s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: 'de'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Owned selected candidate' } });
  let negentropy: FactComparisonTransport['negentropy'] = (_scope, _initial, callbacks, signal) => {
    const result = Promise.resolve().then(async (): Promise<FactComparisonSummary> => { expect(await callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [fromHex(candidate.id, 32)] }], 32768), signal)).toEqual({ kind: 'finished' }); return { stop: { kind: 'finished', agreement: 'peer-reported' }, sentFrames: 1, receivedFrames: 1, binaryBytes: 37 }; });
    const settled = result.then(() => {}); void settled.catch(() => {}); return { result, settled, cancel() {} };
  };
  let receive: FiniteFactReceiveTransport['receive'] = () => ({ result: Promise.resolve(eose()), settled: Promise.resolve(), cancel() {} });
  const slot = createRuntimeOutboxCoordinator(), load = vi.fn<RuntimeOutboxLeasePorts['load']>(async attachment => { h.attachments.push(attachment); return { ...h.transport(), negentropy: (...args: Parameters<typeof negentropy>) => negentropy(...args), receive: (...args: Parameters<typeof receive>) => receive(...args) }; });
  const lease = slot.lease({ current: () => core, clock: h.clock, timers: h.clock, env: tab.env, load, acquireNetwork: async () => ({ release }) }); slot.select(lease); cleanup.push(() => lease.close().catch(() => {}));
  return { ...h, tab, session, core, release, slot, lease, load, candidate, setReceive(value: typeof receive) { receive = value; }, setNegentropy(value: typeof negentropy) { negentropy = value; }, start: () => lease.fetchMissing({ discloseHeldFactIdsAndTimes: true, receiveMissingFactCiphertext: true }) };
}
it('asks the Core for a snapshot of the full 16,384 held ids: at the default of 4,096 a family past it refuses every comparison (spec 05 §6)', async () => {
  const h = await harness(), asked: unknown[] = [];
  const nativeOpen = h.core.openFiniteFactReceive.bind(h.core);
  vi.spyOn(h.core, 'openFiniteFactReceive').mockImplementation(async options => {
    const opened = await nativeOpen(options); if (opened.kind !== 'ready') return opened; const actual = opened.operation;
    return { kind: 'ready', operation: { ...actual, reconcile(reconcileOptions) { asked.push(reconcileOptions); return actual.reconcile(reconcileOptions); } } };
  });
  h.setNegentropy((_scope, _initial, callbacks, signal) => {
    const result = Promise.resolve().then(async (): Promise<FactComparisonSummary> => { await callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [] }], 32768), signal); return { stop: { kind: 'finished', agreement: 'peer-reported' }, sentFrames: 1, receivedFrames: 1, binaryBytes: 37 }; });
    const settled = result.then(() => {}); void settled.catch(() => {}); return { result, settled, cancel() {} };
  });
  const operation = h.start(); await operation.result; await operation.settled;
  expect(asked).toEqual([{ maxItems: 16384 }]);
});

it('performs no receive phase when the actual Core terminal comparison has no needs', async () => {
  const h = await harness(), receive = vi.fn<FiniteFactReceiveTransport['receive']>(() => { expect.fail('empty need set dispatched receive'); }); h.setReceive(receive);
  h.setNegentropy((_scope, _initial, callbacks, signal) => {
    const result = Promise.resolve().then(async (): Promise<FactComparisonSummary> => { expect(await callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [] }], 32768), signal)).toEqual({ kind: 'finished' }); return { stop: { kind: 'finished', agreement: 'peer-reported' }, sentFrames: 1, receivedFrames: 1, binaryBytes: 5 }; });
    const settled = result.then(() => {}); void settled.catch(() => {}); return { result, settled, cancel() {} };
  }); const operation = h.start(); expect(await operation.result).toMatchObject({ kind: 'finished', counts: { need: 0 }, receive: null, progress: { attempted: 0 } }); await operation.settled; expect(receive).not.toHaveBeenCalled(); expect(h.release).toHaveBeenCalledTimes(1);
});
it.each(['event', 'byte'] as const)('preserves actual Core %s budget exhaustion and its known progress during own ingress', async budget => {
  const h = await harness(); h.setReceive((_query, callbacks) => {
    const result = Promise.resolve().then(async (): Promise<FiniteFactReceiveSummary> => {
      if (budget === 'event') {
        for (let sequence = 1; sequence <= 4; sequence++) expect(await callbacks.batch(sequence, Array(32).fill(wireJson(h.candidate)))).toBe(sequence === 4 ? 'unavailable' : 'ack');
      } else {
        const wire = '{}' + ' '.repeat(2 * 1024 * 1024 - 2);
        for (let sequence = 1; sequence <= 4; sequence++) expect(await callbacks.batch(sequence, [wire, wire])).toBe('ack');
        expect(await callbacks.batch(5, ['{}'])).toBe('unavailable');
      }
      return eose();
    }); const settled = result.then(() => {}); void settled.catch(() => {}); return { result, settled, cancel() {} };
  }); const operation = h.start(), result = await operation.result;
  expect(result).toMatchObject({ kind: 'finished', receive: { stop: { kind: 'bounded', reason: budget + '-limit' }, relayComplete: 'unverified' }, progress: budget === 'event' ? { attempted: 128, admitted: 1, dropped: 127 } : { attempted: 9, attemptedBytes: 16 * 1024 * 1024, admitted: 0, dropped: 8 } }); await operation.settled; expect(h.release).toHaveBeenCalledTimes(1); expect(h.lease.state()).toMatchObject({ network: 'off' });
});
it('retains original origin and admission after actual selected ingress queues on the Core writer and transport has retired', async () => {
  const h = await harness(), result = deferred<FiniteFactReceiveSummary>(), physical = deferred<void>(); let callbacks!: Parameters<FiniteFactReceiveTransport['receive']>[1], signal!: AbortSignal;
  unblock.push(() => { result.resolve(eose()); physical.resolve(); }); const cancel = vi.fn(() => { result.resolve(eose()); physical.resolve(); });
  h.setReceive((_query, cb, abort) => { callbacks = cb; signal = abort; return { result: result.promise, settled: physical.promise, cancel }; });
  const operation = h.start(); await until(() => callbacks !== undefined);
  const entered = deferred<void>(), body = deferred<void>(); unblock.push(() => body.resolve()); const locked = vi.spyOn(h.locks, 'withLock');
  const holder = h.locks.withLock('fathom-write-' + dbName(h.s.fx.devices.mumPhone.pubkey), async () => { entered.resolve(); await body.promise; }); await entered.promise; const before = locked.mock.calls.length;
  const commit = vi.spyOn(h.stores.mum, 'commit'), reads = vi.spyOn(h.stores.mum, 'events'), batch = callbacks.batch(1, [wireJson(h.candidate)]); await until(() => locked.mock.calls.length > before);
  operation.cancel(); let settled = false; void operation.settled.then(() => { settled = true; }); await turn();
  expect(signal.aborted).toBe(true); expect(settled).toBe(false); expect(cancel).toHaveBeenCalledTimes(1); expect(h.release).not.toHaveBeenCalled(); expect(h.lease.state()).toMatchObject({ network: 'stopping' }); expect(commit).not.toHaveBeenCalled(); expect(reads).not.toHaveBeenCalled();
  // A competing fetch queues in the ingress lane; its permission is not inspected while the first drains.
  const inspected = vi.fn(() => []), next = h.lease.fetchMissing(new Proxy({ discloseHeldFactIdsAndTimes: true, receiveMissingFactCiphertext: true } as const, { ownKeys: inspected })); await turn(); expect(inspected).not.toHaveBeenCalled();
  body.resolve(); await holder; expect(await batch).toBe('unavailable'); await operation.settled; expect(settled).toBe(true);
  expect(await next.result).toMatchObject({ kind: 'refused', reason: 'permission-required' }); await next.settled; expect(h.release).toHaveBeenCalledTimes(1); expect(commit).not.toHaveBeenCalled(); expect(reads).not.toHaveBeenCalled(); expect(h.lease.state()).toMatchObject({ network: 'off' });
});
it('captures both actual NEG promises before a reentrant result getter can expose a failing cancellation getter', async () => {
  const h = await harness(), order: string[] = []; let operation!: ReturnType<typeof h.start>;
  h.setNegentropy(() => ({ get result() { order.push('result'); operation.cancel(); return Promise.resolve(unavailable()); }, get settled() { order.push('settled'); return Promise.resolve(); }, get cancel(): () => void { order.push('cancel'); throw false; } }));
  operation = h.start(); expect(await operation.result).toMatchObject({ kind: 'refused' }); expect(await operation.settled.then(() => 'resolved', cause => cause)).toBe(false);
  expect(order).toEqual(['result', 'settled', 'cancel']); expect(h.release).not.toHaveBeenCalled(); expect(h.lease.state()).toMatchObject({ network: 'held' });
});
it('holds the first false NEG physical rejection while the actual logical result remains unresolved', async () => {
  const h = await harness(), result = deferred<FactComparisonSummary>(); let reject!: (cause: unknown) => void; const physical = new Promise<void>((_yes, no) => { reject = no; }); void physical.catch(() => {});
  unblock.push(() => result.resolve(unavailable())); const cancel = vi.fn(); h.setNegentropy(() => ({ result: result.promise, settled: physical, cancel }));
  const operation = h.start(); await until(() => h.load.mock.calls.length === 1); await turn(); reject(false); let settled = false; void operation.settled.then(() => { settled = true; }, () => { settled = true; }); await turn();
  expect(settled).toBe(false); expect(h.release).not.toHaveBeenCalled(); expect(cancel).toHaveBeenCalledTimes(1); expect(h.lease.state()).toMatchObject({ network: 'stopping' }); result.resolve(unavailable());
  expect(await operation.settled.then(() => 'resolved', cause => cause)).toBe(false); expect(h.lease.state()).toMatchObject({ network: 'held' }); expect(h.release).not.toHaveBeenCalled();
});
it('refuses old comparison AUTH during receive and shares one three-call cap across both phases', async () => {
  const h = await harness(), sign = vi.spyOn(h.core, 'authenticateRelay'); let metadataAuth!: OutboxTransportAttachment['authenticate'], metadataSignal!: AbortSignal;
  h.setNegentropy((_scope, _initial, callbacks, signal) => {
    metadataAuth = h.attachments.at(-1)!.authenticate; metadataSignal = signal;
    const result = Promise.resolve().then(async (): Promise<FactComparisonSummary> => {
      expect((await metadataAuth({ endpoint: 'wss://relay.example', challenge: 'metadata-1' }, signal)).kind).toBe('signed');
      expect(await callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [fromHex(h.candidate.id, 32)] }], 32768), signal)).toEqual({ kind: 'finished' });
      return { stop: { kind: 'finished', agreement: 'peer-reported' }, sentFrames: 1, receivedFrames: 1, binaryBytes: 37 };
    }); const settled = result.then(() => {}); void settled.catch(() => {}); return { result, settled, cancel() {} };
  }); h.setReceive((_query, callbacks, signal) => {
    const result = Promise.resolve().then(async () => {
      expect((await metadataAuth({ endpoint: 'wss://relay.example', challenge: 'metadata-late' }, metadataSignal)).kind).toBe('unavailable');
      expect((await callbacks.authenticate('receive-2', signal)).kind).toBe('signed'); expect((await callbacks.authenticate('receive-3', signal)).kind).toBe('signed'); expect((await callbacks.authenticate('receive-4', signal)).kind).toBe('unavailable'); return eose();
    }); const settled = result.then(() => {}); void settled.catch(() => {}); return { result, settled, cancel() {} };
  }); const operation = h.start(), result = await operation.result; await operation.settled; expect(result).toMatchObject({ kind: 'finished' }); expect(sign).toHaveBeenCalledTimes(3); expect(h.release).toHaveBeenCalledTimes(1);
});
it('refuses erasure in the normal-engine-terminal gap without recapturing metadata or opening another Core parent', async () => {
  const h = await harness(), terminal = deferred<void>(), physical = deferred<void>(), open = vi.spyOn(h.core, 'openFiniteFactReceive'), metadata = vi.spyOn(h.stores.mum, 'factMetadataPage'); unblock.push(() => physical.resolve());
  const receive = vi.fn<FiniteFactReceiveTransport['receive']>(() => { expect.fail('erased old inventory intent fetched'); }); h.setReceive(receive);
  h.setNegentropy((_scope, _initial, callbacks, signal) => {
    const result = Promise.resolve().then(async (): Promise<FactComparisonSummary> => { expect(await callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [fromHex(h.candidate.id, 32)] }], 32768), signal)).toEqual({ kind: 'finished' }); terminal.resolve(); return { stop: { kind: 'finished', agreement: 'peer-reported' }, sentFrames: 1, receivedFrames: 1, binaryBytes: 37 }; });
    return { result, settled: physical.promise, cancel() { physical.resolve(); } };
  }); const operation = h.start(); await terminal.promise;
  const victim = h.s.events.find(event => event.pubkey === h.s.fx.devices.mumPhone.pubkey)!;
  await h.core[SESSION_COMMIT]({ deleted: { put: [{ type: 'event', id: victim.id, cause: null, author: null, c: null, at: 1_800_000_000 }] } }); expect(receive).not.toHaveBeenCalled(); expect(h.release).not.toHaveBeenCalled(); physical.resolve();
  expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'stale-scope' }); await operation.settled; expect(open).toHaveBeenCalledTimes(1); expect(metadata).toHaveBeenCalledTimes(1); expect(receive).not.toHaveBeenCalled(); expect(h.release).toHaveBeenCalledTimes(1);
});
it('retires active selected transport before actual erasure dispatch and retains origin until raw receive retirement drains', async () => {
  const h = await harness(), result = deferred<FiniteFactReceiveSummary>(), physical = deferred<void>(); let signal!: AbortSignal;
  unblock.push(() => { result.resolve(eose()); physical.resolve(); }); h.setReceive((_query, _callbacks, abort) => { signal = abort; return { result: result.promise, settled: physical.promise, cancel() { result.resolve(eose()); } }; });
  const operation = h.start(); await until(() => signal !== undefined); const commit = h.stores.mum.commit.bind(h.stores.mum); let observed = false;
  vi.spyOn(h.stores.mum, 'commit').mockImplementation(async write => { if (write.deleted?.put?.some(row => row.type === 'event')) { observed = true; expect(signal.aborted).toBe(true); expect(h.lease.state()).toMatchObject({ network: 'stopping' }); } return commit(write); });
  const victim = h.s.events.find(event => event.pubkey === h.s.fx.devices.mumPhone.pubkey)!; await h.core[SESSION_COMMIT]({ deleted: { put: [{ type: 'event', id: victim.id, cause: null, author: null, c: null, at: 1_800_000_000 }] } });
  expect(observed).toBe(true); let settled = false; void operation.settled.then(() => { settled = true; }); await turn(); expect(settled).toBe(false); expect(h.release).not.toHaveBeenCalled(); expect(h.core.writable).toBe(true);
  physical.resolve(); await operation.settled; expect(h.release).toHaveBeenCalledTimes(1); expect(h.lease.state()).toMatchObject({ network: 'off' });
});

it('retains real Core need deltas from an earlier continuing exchange when the final exchange adds another ID', async () => {
  const h = await runtimeOutboxFixture(cleanup), tab = h.tab(), session = await tab.open(), core = session.fathom();
  const facts = ['d3', 'd4'].map(value => h.s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: value.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Per-turn need candidate' } }));
  const negentropy = vi.fn<FactComparisonTransport['negentropy']>((_scope, _initial, callbacks, signal) => {
    const result = Promise.resolve().then(async (): Promise<FactComparisonSummary> => {
      const first = encodeFrame([{ bound: { time: BigInt(facts[0]!.created_at + 1), prefix: new Uint8Array() }, mode: 2, ids: [fromHex(facts[0]!.id, 32)] }, { bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 1, fingerprint: new Uint8Array(16).fill(1) }], 32768);
      expect((await callbacks.exchange(first, signal)).kind).toBe('continue');
      expect(await callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [fromHex(facts[1]!.id, 32)] }], 32768), signal)).toEqual({ kind: 'finished' });
      return { stop: { kind: 'finished', agreement: 'peer-reported' }, sentFrames: 2, receivedFrames: 2, binaryBytes: first.length + 37 };
    }); const settled = result.then(() => {}); void settled.catch(() => {}); return { result, settled, cancel() {} };
  });
  const receive = vi.fn<FiniteFactReceiveTransport['receive']>((query, callbacks) => {
    expect(query.filter.ids).toEqual(facts.map(fact => fact.id).sort());
    const result = Promise.resolve().then(async (): Promise<FiniteFactReceiveSummary> => { expect(await callbacks.batch(1, facts.map(wireJson))).toBe('ack'); return { stop: { kind: 'eose', hints: { finish: true, more: false, auth: false } }, receivedEvents: 2, receivedBytes: 1, deliveredEvents: 2, relayComplete: 'unverified' }; });
    const settled = result.then(() => {}); void settled.catch(() => {}); return { result, settled, cancel() {} };
  });
  h.setLoad(async () => ({ ...h.transport(), negentropy, receive })); const operation = session.fetchMissingFacts({ discloseHeldFactIdsAndTimes: true, receiveMissingFactCiphertext: true });
  expect(await operation.result).toMatchObject({ kind: 'finished', counts: { need: 2 }, progress: { admitted: 2 } }); await operation.settled; expect(facts.every(fact => core.snapshot()!.model.acceptedFactIds.has(fact.id))).toBe(true);
});

it.each(['refused', 'unavailable', 'error', 'bounded', 'false-finished'] as const)('retires the actual local engine after terminal transport %s before joining it', async kind => {
  const h = await harness(), entered = deferred<void>(), physical = deferred<void>(), observed: { engine?: { signal: AbortSignal; settled: Promise<void> } } = {};
  const nativeOpen = h.core.openFiniteFactReceive.bind(h.core);
  vi.spyOn(h.core, 'openFiniteFactReceive').mockImplementation(async options => {
    const opened = await nativeOpen(options); if (opened.kind !== 'ready') return opened; const actual = opened.operation;
    return { kind: 'ready', operation: { ...actual, async reconcile(options) { const local = await actual.reconcile(options); if (local.kind === 'ready') observed.engine = local.operation; return local; } } };
  });
  const stop: FactComparisonSummary['stop'] = kind === 'refused' ? { kind: 'refused', reason: 'restricted' } : kind === 'unavailable' ? { kind: 'unavailable', reason: 'closed' } : kind === 'error' ? { kind: 'error', code: 'connection' } : kind === 'bounded' ? { kind: 'bounded', reason: 'frame-limit' } : { kind: 'finished', agreement: 'peer-reported' };
  const summary: FactComparisonSummary = { stop, sentFrames: 1, receivedFrames: 0, binaryBytes: 0 };
  const receive = vi.fn<FiniteFactReceiveTransport['receive']>(() => { expect.fail('terminal comparison dispatched selected ciphertext receive'); }); h.setReceive(receive);
  unblock.push(() => physical.resolve());
  h.setNegentropy(() => { entered.resolve(); return { result: Promise.resolve(summary), settled: physical.promise, cancel() {} }; });
  const operation = h.start(); let drained = false; void operation.settled.then(() => { drained = true; }); await entered.promise; await turn();
  expect(observed.engine?.signal.aborted).toBe(false); expect(drained).toBe(false); expect(h.release).not.toHaveBeenCalled();
  physical.resolve(); await turn();
  // Genuine assertion before any potentially blocked public-result await.
  expect(observed.engine?.signal.aborted).toBe(true);
  expect(await operation.result).toMatchObject(kind === 'false-finished' ? { kind: 'refused', reason: 'invalid-input' } : { kind: 'stopped', comparison: summary });
  await operation.settled; expect(receive).not.toHaveBeenCalled(); expect(h.sends).toEqual([]); expect(h.release).toHaveBeenCalledTimes(1); expect(h.core.writable).toBe(true); expect(h.lease.state()).toMatchObject({ network: 'off' });
});

it.each([
  ['the fetch of what was missing ended at EOSE', eose(), 'agreed'],
  ['the fetch timed out', { ...eose(), stop: { kind: 'error', code: 'timeout' } }, 'incomplete'],
  ['the fetch was refused', { ...eose(), stop: { kind: 'refused', reason: 'restricted' } }, 'incomplete'],
  ['the fetch could not finish', { ...eose(), stop: { kind: 'unavailable', reason: 'closed' } }, 'incomplete'],
  ['the fetch stopped at its event limit', { ...eose(), stop: { kind: 'bounded', reason: 'event-limit' } }, 'partial'],
  ['the fetch stopped at its byte limit', { ...eose(), stop: { kind: 'bounded', reason: 'byte-limit' } }, 'partial'],
  ['the fetch stopped at the queue limit', { ...eose(), stop: { kind: 'bounded', reason: 'queue-limit' } }, 'partial'],
  ['the fetch stopped at a frame limit', { ...eose(), stop: { kind: 'bounded', reason: 'frame-limit' } }, 'partial'],
] as [string, FiniteFactReceiveSummary, CatchUpVerdict][])('the live lane\'s catch-up of a relay when %s: only EOSE counts as caught up, and only a bound pages it', async (_name, fetched, verdict) => {
  const h = await runtimeOutboxFixture(cleanup), tab = h.tab(), session = await tab.open(), core = session.fathom(), slot = createRuntimeOutboxCoordinator();
  const negentropy: FactComparisonTransport['negentropy'] = (_scope, _initial, callbacks, signal) => {
    const result = Promise.resolve().then(async (): Promise<FactComparisonSummary> => {
      expect(await callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [fromHex('e1'.repeat(32), 32)] }], 32768), signal)).toEqual({ kind: 'finished' });
      return { stop: { kind: 'finished', agreement: 'peer-reported' }, sentFrames: 1, receivedFrames: 1, binaryBytes: 37 };
    }); const settled = result.then(() => {}); void settled.catch(() => {}); return { result, settled, cancel() {} };
  };
  const receive = vi.fn<FiniteFactReceiveTransport['receive']>(() => { const result = Promise.resolve(fetched); return { result, settled: result.then(() => {}), cancel() {} }; });
  let body: LiveLanePorts | null = null;
  const lease = slot.lease({ current: () => core, clock: h.clock, timers: h.clock, env: tab.env, automatic: true,
    load: async () => ({ ...h.transport(), negentropy, receive }), live(ports) { body = ports; return { start() {}, changed() {}, close: async () => {} }; } });
  slot.select(lease); cleanup.push(() => lease.close().catch(() => {}));
  await until(() => body !== null);
  expect(await body!.catchUp(0, new AbortController().signal)).toBe(verdict); expect(receive).toHaveBeenCalledOnce();
});

async function liveBody(negentropy: FactComparisonTransport['negentropy'], receive: FiniteFactReceiveTransport['receive']) {
  const h = await runtimeOutboxFixture(cleanup), tab = h.tab(), session = await tab.open(), core = session.fathom(), slot = createRuntimeOutboxCoordinator();
  let body: LiveLanePorts | null = null;
  const lease = slot.lease({ current: () => core, clock: h.clock, timers: h.clock, env: tab.env, automatic: true, pagingProgress: { read: async () => null, write: async () => {} },
    load: async () => ({ ...h.transport(), negentropy, receive }), live(ports) { body = ports; return { start() {}, changed() {}, close: async () => {} }; } });
  slot.select(lease); cleanup.push(() => lease.close().catch(() => {}));
  await until(() => body !== null);
  return { h, tab, core, body: body! };
}
/** A relay naming these ids in one flat reply. */
function namesIds(count: number): FactComparisonTransport['negentropy'] {
  return (_scope, _initial, callbacks, signal) => {
    const result = Promise.resolve().then(async (): Promise<FactComparisonSummary> => {
      const reply = await callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: Array.from({ length: count }, (_, n) => fromHex(n.toString(16).padStart(64, '0'), 32)) }], 32768), signal);
      return reply.kind === 'finished' ? { stop: { kind: 'finished', agreement: 'peer-reported' }, sentFrames: 1, receivedFrames: 1, binaryBytes: 37 } : { stop: { kind: 'unavailable', reason: 'cancelled' }, sentFrames: 1, receivedFrames: 1, binaryBytes: 37 };
    });
    return { result, settled: result.then(() => {}), cancel() {} };
  };
}
describe('a comparison that hit its limits pages the relay this pass instead of ending catch-up (spec 05 §6)', () => {
  const unused = vi.fn<FiniteFactReceiveTransport['receive']>(() => { throw Error('unused'); });
  it('more than 256 facts missing is partial, not skipped', async () => {
    const x = await liveBody(namesIds(257), unused);
    expect(await x.body.catchUp(0, new AbortController().signal)).toBe('partial');
    expect(unused).not.toHaveBeenCalled();
  });
  it.each([['scope-too-large', 'partial'], ['budget-exhausted', 'partial'], ['stale-scope', 'skipped'], ['closed', 'skipped'], ['nothing-to-query', 'skipped'], ['invalid-input', 'skipped']] as const)('a refusal %s is %s', async (reason, verdict) => {
    const x = await liveBody(namesIds(0), unused), core = x.core;
    vi.spyOn(core, 'openFiniteFactReceive').mockResolvedValue({ kind: 'refused', reason });
    expect(await x.body.catchUp(0, new AbortController().signal)).toBe(verdict);
  });
  it('a local inventory past its budget is partial', async () => {
    const x = await liveBody(namesIds(0), unused), open = x.core.openFiniteFactReceive.bind(x.core);
    vi.spyOn(x.core, 'openFiniteFactReceive').mockImplementation(async input => {
      const opened = await open(input); if (opened.kind !== 'ready') return opened;
      return { kind: 'ready', operation: { ...opened.operation, reconcile: async () => ({ kind: 'bounded', reason: 'work-limit', progress: { have: 0, need: 0 } }) as never } };
    });
    expect(await x.body.catchUp(0, new AbortController().signal)).toBe('partial');
  });
  it('a refusal from the Core\'s own policy also stops the page, so the lane has nothing read to report', async () => {
    const x = await liveBody(namesIds(0), unused);
    vi.spyOn(x.core, 'openFiniteFactReceive').mockResolvedValue({ kind: 'refused', reason: 'scope-too-large' });
    expect(await x.body.catchUp(0, new AbortController().signal)).toBe('partial');
    expect(await x.body.paging!.page(0, { since: 0, limit: 32 }, () => { throw Error('nothing taken'); }, new AbortController().signal)).toBeNull();
  });
});
it.each([
  ['no NEG-MSG ever came back', 0, 'unsupported'],
  ['the relay answered a NEG-MSG first', 1, 'slow'],
] as const)('a comparison that timed out after %s is %s (spec 05 §6, task 12a)', async (_name, receivedFrames, verdict) => {
  const negentropy: FactComparisonTransport['negentropy'] = () => {
    const result = Promise.resolve<FactComparisonSummary>({ stop: { kind: 'error', code: 'timeout' }, sentFrames: 1, receivedFrames, binaryBytes: 0 });
    return { result, settled: result.then(() => {}), cancel() {} };
  };
  const x = await liveBody(negentropy, vi.fn<FiniteFactReceiveTransport['receive']>(() => { throw Error('unused'); }));
  expect(await x.body.catchUp(0, new AbortController().signal)).toBe(verdict);
});
it('a page shows the paged catch-up only the wires the Core took, after it took them, and a bound that cut it short is a cut page (spec 05 §6, task 12a)', async () => {
  const unused: FactComparisonTransport['negentropy'] = () => { throw Error('unused'); };
  let source: { wire: string } | null = null;
  const observed: string[][] = [], during: number[] = [];
  const receive = vi.fn<FiniteFactReceiveTransport['receive']>((_query, callbacks) => {
    const result = (async (): Promise<FiniteFactReceiveSummary> => {
      const reply = callbacks.batch(1, [source!.wire]); during.push(observed.length);
      expect(await reply).toBe('ack');
      return { ...eose(), stop: { kind: 'bounded', reason: 'queue-limit' }, deliveredEvents: 1 };
    })();
    return { result, settled: result.then(() => {}), cancel() {} };
  });
  const x = await liveBody(unused, receive), dad = await x.h.tab().open('dad');
  const saved = await dad.fathom().save({ vaultOwner: dad.profile.person, tierName: 'family', content: { type: 'entry', item: 'd1'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'paged fact' } } });
  if (!saved.ok) throw Error(JSON.stringify(saved));
  source = { wire: wireJson(saved.event) };
  expect(await x.body.paging!.page(0, { since: 0, limit: 32 }, wires => { observed.push([...wires]); }, new AbortController().signal)).toBe('cut');
  expect(during).toEqual([0]);
  expect(observed).toEqual([[source.wire]]);
  expect(receive.mock.calls[0]![0]).toMatchObject({ filter: { limit: 32, since: 0 } });
});
// Spec 05 §6 (M4 task 12c): the comparison captures its snapshot under the Core's one finite receive, then gives it up while it waits on the relay.
it('lets live ingest run while the comparison and the fetch wait on the relay; a missing fact that arrived live meanwhile is dropped as held', async () => {
  const h = await harness();
  const ingestLive = async (wire: string) => {
    const other = await h.core.openFiniteFactReceive({}); expect(other.kind).toBe('ready'); if (other.kind !== 'ready') throw Error(JSON.stringify(other));
    try { return await other.operation.ingest(wire); } finally { other.operation.cancel(); }
  };
  h.setNegentropy((_scope, _initial, callbacks, signal) => {
    const result = Promise.resolve().then(async (): Promise<FactComparisonSummary> => {
      // The relay has not answered yet: a live batch brings the very fact the comparison is about to find missing.
      expect(await ingestLive(wireJson(h.candidate))).toMatchObject({ kind: 'processed', admitted: 1 });
      expect(await callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [fromHex(h.candidate.id, 32)] }], 32768), signal)).toEqual({ kind: 'finished' });
      return { stop: { kind: 'finished', agreement: 'peer-reported' }, sentFrames: 1, receivedFrames: 1, binaryBytes: 37 };
    });
    const settled = result.then(() => {}); void settled.catch(() => {}); return { result, settled, cancel() {} };
  });
  const later = h.s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: 'df'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Live during the fetch' } });
  h.setReceive((query, callbacks) => {
    expect(query.filter.ids).toEqual([h.candidate.id]);
    const result = Promise.resolve().then(async (): Promise<FiniteFactReceiveSummary> => {
      expect(await ingestLive(wireJson(later))).toMatchObject({ kind: 'processed', admitted: 1 });
      expect(await callbacks.batch(1, [wireJson(h.candidate)])).toBe('ack');
      return eose();
    });
    const settled = result.then(() => {}); void settled.catch(() => {}); return { result, settled, cancel() {} };
  });
  const operation = h.start();
  expect(await operation.result).toMatchObject({ kind: 'finished', agreement: 'peer-reported', counts: { need: 1 }, progress: { attempted: 1, admitted: 0, dropped: 1 } }); await operation.settled;
  for (const id of [h.candidate.id, later.id]) expect(h.core.snapshot()!.model.acceptedFactIds.has(id)).toBe(true);
});
