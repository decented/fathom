import { afterEach, expect, it, vi } from 'vitest';
import { runtimeOutboxFixture, deferred, turn, until } from '../../../test/fixtures/runtime-outbox';
import { createRuntimeOutboxCoordinator, type RuntimeOutboxLeasePorts } from './runtime-outbox';
import { encodeFrame, U64_MAX } from '../core/sync/negentropy/codec';
import { dbName, wireJson } from '../core';
import { SESSION_COMMIT } from '../core/session';
import type { FactRepairOptions } from './fact-repair';
import type { OutboxTransport } from './outbox-driver';
import type { FactComparisonTransport, FactComparisonSummary } from './fact-comparison';

const cleanup: (() => Promise<unknown>)[] = [];
const unblock: (() => void)[] = [];
afterEach(async () => { for (const release of unblock.splice(0)) release(); for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

it('requires distinct outgoing permission before any Core or transport provider', async () => {
  const lookup = vi.fn(() => { expect.fail('repair provider lookup without outgoing permission'); });
  const ports = Object.defineProperties({ observe() {} }, Object.fromEntries(['current', 'clock', 'timers', 'env', 'load', 'onError'].map(key => [key, { get: lookup }]))) as unknown as RuntimeOutboxLeasePorts;
  const coordinator = createRuntimeOutboxCoordinator(), lease = coordinator.lease(ports); coordinator.select(lease);
  try {
    const operation = lease.repair({ discloseHeldFactIdsAndTimes: true, publishMissingFactCiphertext: false } as never);
    expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'permission-required' }); await operation.settled;
    expect(lookup).not.toHaveBeenCalled(); expect(lease.state()).toMatchObject({ network: 'off' });
  } finally { await lease.close(); }
});

it('repairs one actual queued ciphertext after historical local ACK with separate operation permission', async () => {
  const h = await runtimeOutboxFixture(cleanup), tab = h.tab(), session = await tab.open(), core = session.fathom(), event = await h.save(session), outbox = core.outbox();
  const queue = await outbox.read(), endpoint = queue.configuration.relays[0]!.id;
  const candidate = { key: { type: 'event' as const, ref: event.id }, endpoint, order: { createdAt: event.created_at, type: 'event' as const, ref: event.id, endpoint } };
  const first = await outbox.prepare(candidate, queue.configuration.revision); expect(first.kind).toBe('ready');
  if (first.kind !== 'ready') throw Error('historical local receipt fixture');
  expect(await outbox.complete(first.attempt.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
  expect(await outbox.prepare(candidate, queue.configuration.revision)).toEqual({ kind: 'stale' });
  const before = await h.stores.mum.readAll();
  const negentropy: FactComparisonTransport['negentropy'] = (_scope, _initial, callbacks, signal) => {
    const result = Promise.resolve().then(async (): Promise<FactComparisonSummary> => {
      expect(await callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [] }], 32768), signal)).toEqual({ kind: 'finished' });
      return { stop: { kind: 'finished', agreement: 'peer-reported' }, sentFrames: 1, receivedFrames: 1, binaryBytes: 5 };
    }); const settled = result.then(() => {}); void settled.catch(() => {}); return { result, settled, cancel() {} };
  };
  h.setLoad(async attachment => { h.attachments.push(attachment); return { ...h.transport(), negentropy }; });
  const operation = session.repairFacts({ discloseHeldFactIdsAndTimes: true, publishMissingFactCiphertext: true });
  expect(await operation.result).toMatchObject({ kind: 'finished', remotePossession: 'unverified', progress: { prepared: 1, attempted: 1, accepted: 1, applied: 1 } }); await operation.settled;
  expect(h.sends).toHaveLength(1); expect(h.sends[0]!.input.payload).toEqual({ kind: 'event', eventId: event.id, wire: wireJson(event) });
  expect(await h.stores.mum.readAll()).toEqual(before); expect(await outbox.prepare(candidate, queue.configuration.revision)).toEqual({ kind: 'stale' });
});

const approval: FactRepairOptions = Object.freeze({ discloseHeldFactIdsAndTimes: true, publishMissingFactCiphertext: true });
const finished = (): FactComparisonSummary => ({ stop: { kind: 'finished', agreement: 'peer-reported' }, sentFrames: 1, receivedFrames: 1, binaryBytes: 5 });
const cancelled = (): FactComparisonSummary => ({ stop: { kind: 'unavailable', reason: 'cancelled' }, sentFrames: 0, receivedFrames: 0, binaryBytes: 0 });
async function harness() {
  const h = await runtimeOutboxFixture(cleanup), tab = h.tab(), session = await tab.open(), core = session.fathom(), event = await h.save(session), outbox = core.outbox();
  const queue = await outbox.read(), endpoint = queue.configuration.relays[0]!.id;
  const candidate = { key: { type: 'event' as const, ref: event.id }, endpoint, order: { createdAt: event.created_at, type: 'event' as const, ref: event.id, endpoint } };
  const initial = await outbox.prepare(candidate, queue.configuration.revision); expect(initial.kind).toBe('ready'); if (initial.kind !== 'ready') throw Error('actual Core fixture');
  expect(await outbox.complete(initial.attempt.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
  // Finish actual local engine readiness before bounded transport polling. This
  // grants no network authority; Runtime captures its own separate fresh cut.
  const warm = await core.openFiniteFactReceive({}); expect(warm.kind).toBe('ready');
  if (warm.kind !== 'ready') throw Error('actual Core readiness');
  const local = await warm.operation.reconcile(); expect(local.kind).toBe('ready');
  if (local.kind !== 'ready') throw Error('actual engine readiness');
  local.operation.cancel(); await local.operation.settled; warm.operation.cancel();
  let negentropy: FactComparisonTransport['negentropy'] = (_scope, _initial, callbacks, signal) => {
    const result = Promise.resolve().then(async () => { expect(await callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [] }], 32768), signal)).toEqual({ kind: 'finished' }); return finished(); });
    const settled = result.then(() => {}); void settled.catch(() => {}); return { result, settled, cancel() {} };
  };
  let make: RuntimeOutboxLeasePorts['load'] = async () => ({ ...h.transport(), negentropy: (...args: Parameters<typeof negentropy>) => negentropy(...args) });
  const sendEntered = deferred<void>();
  const release = vi.fn(async () => {}), slot = createRuntimeOutboxCoordinator(), load = vi.fn<RuntimeOutboxLeasePorts['load']>(attachment => { h.attachments.push(attachment); return make(attachment); });
  const ports: RuntimeOutboxLeasePorts = { current: () => core, clock: h.clock, timers: h.clock, env: tab.env, load, acquireNetwork: async () => ({ release }) };
  const lease = slot.lease(ports); slot.select(lease); cleanup.push(() => lease.close().catch(() => {}));
  return { ...h, tab, session, core, event, outbox, candidate, queue, release, slot, lease, load, ports, sendEntered: sendEntered.promise, setSend(value: OutboxTransport['send']) { h.setSend((input, signal) => { sendEntered.resolve(); return value(input, signal); }); }, start: () => lease.repair(approval), setFactory(value: typeof make) { make = value; }, setNegentropy(value: typeof negentropy) { negentropy = value; } };
}

it.each(['null', 'array', 'metadata-only', 'incoming', 'false', 'truthy', 'inherited', 'lying-keys', 'extra', 'symbol', 'hidden'] as const)('refuses %s permission without consulting providers', async kind => {
  const lookup = vi.fn(() => { expect.fail('invalid permission reached provider'); });
  const ports = Object.defineProperties({ observe() {} }, Object.fromEntries(['current', 'clock', 'timers', 'env', 'load', 'onError'].map(key => [key, { get: lookup }]))) as unknown as RuntimeOutboxLeasePorts;
  const slot = createRuntimeOutboxCoordinator(), lease = slot.lease(ports); slot.select(lease);
  let options: unknown = { ...approval };
  if (kind === 'null') options = null;
  else if (kind === 'array') options = [];
  else if (kind === 'metadata-only') options = { discloseHeldFactIdsAndTimes: true };
  else if (kind === 'incoming') options = { discloseHeldFactIdsAndTimes: true, receiveMissingFactCiphertext: true };
  else if (kind === 'false') options = { ...approval, discloseHeldFactIdsAndTimes: false };
  else if (kind === 'truthy') options = { ...approval, publishMissingFactCiphertext: 1 };
  else if (kind === 'inherited') options = Object.create(approval);
  else if (kind === 'lying-keys') options = new Proxy(Object.create(approval), { ownKeys: () => Object.keys(approval) });
  else if (kind === 'extra') options = { ...approval, receiveMissingFactCiphertext: true };
  else if (kind === 'symbol') options = { ...approval, [Symbol('approval')]: true };
  else Object.defineProperty(options, 'wire', { value: 'hidden' });
  try { const operation = lease.repair(options as FactRepairOptions); expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'permission-required' }); await operation.settled; expect(lookup).not.toHaveBeenCalled(); }
  finally { await lease.close(); }
});
it('reserves admission before permission reflection, queues nested repairs and reads each literal once', async () => {
  const h = await harness(), nested: Promise<unknown>[] = [], keys = vi.fn(() => { nested.push(h.lease.repair(new Proxy(approval, { ownKeys() { return []; } })).result); return Reflect.ownKeys(approval); });
  const metadata = vi.fn(() => true), publication = vi.fn(() => true), options = new Proxy(Object.defineProperties({}, { discloseHeldFactIdsAndTimes: { get: metadata, configurable: true }, publishMissingFactCiphertext: { get: publication, configurable: true } }), { ownKeys: keys });
  const operation = h.lease.repair(options as FactRepairOptions); expect(await operation.result).toMatchObject({ kind: 'finished' }); await operation.settled;
  // The nested repairs waited in the ingress lane and then failed their own permission check.
  expect(await Promise.all(nested)).toEqual([{ kind: 'refused', reason: 'permission-required', counts: { have: 0, need: 0 }, progress: expect.any(Object) }, { kind: 'refused', reason: 'permission-required', counts: { have: 0, need: 0 }, progress: expect.any(Object) }]); expect(metadata).toHaveBeenCalledTimes(1); expect(publication).toHaveBeenCalledTimes(1); expect(keys).toHaveBeenCalledTimes(2); expect(h.release).toHaveBeenCalledTimes(1);
});
it('retires comparison transport before publication and refuses old metadata AUTH', async () => {
  const h = await harness(), close = vi.fn(async () => {}), sign = vi.spyOn(h.core, 'authenticateRelay');
  h.setFactory(async () => ({ ...h.transport(), close }));
  h.setFactory(async attachment => {
    if (h.load.mock.calls.length === 1) return { ...h.transport(), close, negentropy(_scope, _initial, callbacks, signal) {
      const result = Promise.resolve().then(async () => { expect((await attachment.authenticate({ endpoint: 'wss://relay.example', challenge: 'metadata' }, signal)).kind).toBe('signed'); await callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [] }], 32768), signal); return finished(); }); return { result, settled: result.then(() => {}), cancel() {} };
    } };
    expect(close).toHaveBeenCalledTimes(1); return h.transport();
  });
  h.setSend(async (_input, signal) => { expect(await h.attachments[0]!.authenticate({ endpoint: 'wss://relay.example', challenge: 'old' }, signal)).toEqual({ kind: 'unavailable', reason: 'cancelled' }); for (const challenge of ['publish-2', 'publish-3']) expect((await h.attachments[1]!.authenticate({ endpoint: 'wss://relay.example', challenge }, signal)).kind).toBe('signed'); expect((await h.attachments[1]!.authenticate({ endpoint: 'wss://relay.example', challenge: 'publish-4' }, signal)).kind).toBe('unavailable'); return { kind: 'accepted' }; });
  const operation = h.start(); expect(await operation.result).toMatchObject({ kind: 'finished' }); await operation.settled; expect(sign).toHaveBeenCalledTimes(3); expect(h.load).toHaveBeenCalledTimes(2);
});
it('retains origin and physical admission until an actual cancelled Core preparation writer drains', async () => {
  const h = await harness(), entered = deferred<void>(), gate = deferred<void>(), prepare = vi.spyOn(h.core, 'prepareFactRepair'), locked = vi.spyOn(h.locks, 'withLock'); let holder: Promise<unknown> | undefined;
  unblock.push(() => gate.resolve());
  h.setFactory(async attachment => {
    if (h.load.mock.calls.length === 1) return { ...h.transport(), negentropy: (_scope, _initial, callbacks, signal) => { const result = callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [] }], 32768), signal).then(() => finished()); return { result, settled: result.then(() => {}), cancel() {} }; } };
    holder = h.locks.withLock('fathom-write-' + dbName(h.s.fx.devices.mumPhone.pubkey), async () => { entered.resolve(); await gate.promise; }); await entered.promise; return h.transport();
  });
  const operation = h.start(); await until(() => prepare.mock.calls.length > 0); await turn(); const before = locked.mock.calls.length; operation.cancel(); let settled = false; void operation.settled.then(() => { settled = true; }); await turn();
  expect(settled).toBe(false); expect(h.release).not.toHaveBeenCalled(); expect(h.lease.state()).toMatchObject({ network: 'stopping' }); expect(h.sends).toEqual([]);
  const inspected = vi.fn(() => []), next = h.lease.repair(new Proxy(approval, { ownKeys: inspected })); await turn(); expect(inspected).not.toHaveBeenCalled();
  const reads = vi.spyOn(h.stores.mum, 'readAll'); gate.resolve(); await holder; await operation.settled; expect(reads).not.toHaveBeenCalled();
  expect((await next.result).kind).toBe('refused'); await next.settled; expect(h.release).toHaveBeenCalledTimes(1); expect(locked.mock.calls.length).toBeGreaterThanOrEqual(before); expect(h.lease.state()).toMatchObject({ network: 'off' });
});
it('retains the exact raw Store provider promise during cancelled repair preparation', async () => {
  const h = await harness(), entered = deferred<void>(), gate = deferred<void>(), original = h.core.prepareFactRepair.bind(h.core), readAll = h.stores.mum.readAll.bind(h.stores.mum); let preparing = false;
  unblock.push(() => gate.resolve()); vi.spyOn(h.core, 'prepareFactRepair').mockImplementation(options => { preparing = true; return original(options); });
  vi.spyOn(h.stores.mum, 'readAll').mockImplementation(async () => { const result = await readAll(); if (preparing) { entered.resolve(); await gate.promise; } return result; });
  const operation = h.start(); await entered.promise; const deleted = vi.spyOn(h.stores.mum, 'deletedRows'), metadata = vi.spyOn(h.stores.mum, 'blobMetadata'); operation.cancel(); let settled = false; void operation.settled.then(() => { settled = true; }); await turn();
  expect(settled).toBe(false); expect(h.release).not.toHaveBeenCalled(); expect(h.lease.state()).toMatchObject({ network: 'stopping' }); expect(h.sends).toEqual([]); gate.resolve(); await operation.settled;
  expect(deleted).not.toHaveBeenCalled(); expect(metadata).not.toHaveBeenCalled(); expect(h.release).toHaveBeenCalledTimes(1);
});
it('retains an ignoring raw send after cancel and does not persist its late ACK', async () => {
  const h = await harness(), raw = deferred<Awaited<ReturnType<OutboxTransport['send']>>>(), complete = vi.spyOn(h.outbox, 'complete'); unblock.push(() => raw.resolve({ kind: 'accepted' })); h.setSend(() => raw.promise);
  const operation = h.start(); await h.sendEntered; operation.cancel(); let settled = false; void operation.settled.then(() => { settled = true; }); await turn();
  expect(h.sends[0]!.signal.aborted).toBe(true); expect(settled).toBe(false); expect(h.release).not.toHaveBeenCalled(); expect(h.lease.state()).toMatchObject({ network: 'stopping' }); expect(complete).not.toHaveBeenCalled();
  raw.resolve({ kind: 'accepted' }); await operation.settled; expect(complete).not.toHaveBeenCalled(); expect(h.release).toHaveBeenCalledTimes(1);
  const fresh = await h.core.prepareFactRepair({ expectedRecord: h.core.snapshot()!.ledger.record.eventId, configurationRevision: h.queue.configuration.revision, endpoint: h.candidate.endpoint, eventId: h.event.id }); expect(fresh.kind).toBe('ready'); if (fresh.kind === 'ready') h.outbox.release(fresh.attempt.token);
});
it('joins a real receipt transaction queued before cancellation without claiming rollback', async () => {
  const h = await harness(), gate = deferred<void>(), entered = deferred<void>(), receiptEntered = deferred<void>(), nativeComplete = h.outbox.complete.bind(h.outbox), complete = vi.spyOn(h.outbox, 'complete').mockImplementation((token, outcome) => { const actual = nativeComplete(token, outcome); receiptEntered.resolve(); return actual; }); let holder: Promise<unknown> | undefined;
  unblock.push(() => gate.resolve()); h.setSend(async () => { holder = h.locks.withLock('fathom-write-' + dbName(h.s.fx.devices.mumPhone.pubkey), async () => { entered.resolve(); await gate.promise; }); await entered.promise; return { kind: 'accepted' }; });
  const operation = h.start(); await receiptEntered.promise; operation.cancel(); let settled = false; void operation.settled.then(() => { settled = true; }); await turn();
  expect(settled).toBe(false); expect(h.release).not.toHaveBeenCalled(); expect(h.lease.state()).toMatchObject({ network: 'stopping' }); gate.resolve(); await holder; await operation.settled; expect(h.release).toHaveBeenCalledTimes(1); expect(h.lease.state()).toMatchObject({ network: 'off' });
});
it('retires the selected cut before typed event erasure dispatch while retaining an admitted send', async () => {
  const h = await harness(), raw = deferred<Awaited<ReturnType<OutboxTransport['send']>>>(), commit = h.stores.mum.commit.bind(h.stores.mum); unblock.push(() => raw.resolve({ kind: 'accepted' })); h.setSend(() => raw.promise);
  const operation = h.start(); await h.sendEntered; let prewrite = false;
  vi.spyOn(h.stores.mum, 'commit').mockImplementation(async write => { if (write.deleted?.put?.some(row => row.type === 'event')) { prewrite = true; expect(h.sends[0]!.signal.aborted).toBe(true); expect(h.lease.state()).toMatchObject({ network: 'stopping' }); } return commit(write); });
  await h.core[SESSION_COMMIT]({ deleted: { put: [{ type: 'event', id: h.event.id, cause: null, author: null, c: null, at: 1_800_000_000 }] }, events: { del: [h.event.id] }, outbox: { del: ['event:' + h.event.id] } });
  expect(prewrite).toBe(true); expect(h.release).not.toHaveBeenCalled(); raw.resolve({ kind: 'accepted' }); await operation.settled; expect((await h.stores.mum.events()).some(row => row.id === h.event.id)).toBe(false); expect((await h.stores.mum.outbox()).some(row => row.ref === h.event.id)).toBe(false); expect(h.release).toHaveBeenCalledTimes(1);
});
it.each([false, undefined, 0, ''])('holds the first exact %j send uncertainty without releasing origin', async failure => {
  const h = await harness(); h.setSend(async () => { throw failure; }); const operation = h.start(); expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'storage-error' });
  expect(await operation.settled.then(() => ({ kind: 'resolved' }), cause => ({ kind: 'rejected', cause }))).toEqual({ kind: 'rejected', cause: failure }); expect(h.release).not.toHaveBeenCalled(); expect(h.lease.state()).toMatchObject({ network: 'held' });
});
it('keeps Source boundary waiting for actual send retirement and preserves the ordinary Core', async () => {
  const h = await harness(), raw = deferred<Awaited<ReturnType<OutboxTransport['send']>>>(); unblock.push(() => raw.resolve({ kind: 'accepted' })); h.setSend(() => raw.promise);
  const operation = h.start(); await h.sendEntered; const source = h.slot.stop(); let ready = false; void source.then(() => { ready = true; }); await turn(); expect(ready).toBe(false); expect(h.core.writable).toBe(true); expect(h.release).not.toHaveBeenCalled();
  raw.resolve({ kind: 'accepted' }); await operation.settled; await source; expect(ready).toBe(true); expect(h.session.fathom()).toBe(h.core); expect(h.lease.state()).toMatchObject({ network: 'off' });
});
it('retires a late publication factory instead of dropping its physical close', async () => {
  const h = await harness(), late = deferred<Awaited<ReturnType<RuntimeOutboxLeasePorts['load']>>>(), rawClose = deferred<void>(), close = vi.fn(() => rawClose.promise); unblock.push(() => { late.resolve({ ...h.transport(), close }); rawClose.resolve(); });
  h.setFactory(attachment => h.load.mock.calls.length === 1 ? Promise.resolve({ ...h.transport(), negentropy(_scope, _initial, callbacks, signal) { const result = callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [] }], 32768), signal).then(() => finished()); return { result, settled: result.then(() => {}), cancel() {} }; } }) : late.promise);
  const operation = h.start(); await until(() => h.load.mock.calls.length === 2); operation.cancel(); let settled = false; void operation.settled.then(() => { settled = true; }); await turn(); expect(settled).toBe(false); expect(h.release).not.toHaveBeenCalled();
  late.resolve({ ...h.transport(), close }); await until(() => close.mock.calls.length === 1); expect(settled).toBe(false); expect(h.sends).toEqual([]); rawClose.resolve(); await operation.settled; expect(h.release).toHaveBeenCalledTimes(1); expect(close).toHaveBeenCalledTimes(1);
});

it.each([{ kind: 'refused', note: 'blocked' }, { kind: 'error', code: 'connection' }, { kind: 'unavailable', reason: 'offline' }] as const)('records one $kind result without resetting history or retrying', async outcome => {
  const h = await harness(), before = await h.stores.mum.outbox(); h.setSend(async () => outcome); const operation = h.start(), result = await operation.result; await operation.settled; await turn();
  expect(result).toMatchObject({ kind: 'finished', progress: { attempted: 1, accepted: 0, applied: outcome.kind === 'unavailable' ? 0 : 1, ignored: outcome.kind === 'unavailable' ? 1 : 0, [outcome.kind === 'error' ? 'errors' : outcome.kind]: 1 } });
  expect(h.sends).toHaveLength(1); expect(await h.stores.mum.outbox()).toEqual(before); expect(await h.outbox.prepare(h.candidate, h.queue.configuration.revision)).toEqual({ kind: 'stale' });
});
it('stops on a transport comparison refusal without opening publication or preparing ciphertext', async () => {
  const h = await harness(), prepare = vi.spyOn(h.core, 'prepareFactRepair'); h.setNegentropy(() => ({ result: Promise.resolve({ ...finished(), stop: { kind: 'refused', reason: 'restricted' } }), settled: Promise.resolve(), cancel() {} }));
  const observed: { engine?: { signal: AbortSignal } } = {}, nativeOpen = h.core.openFiniteFactReceive.bind(h.core);
  vi.spyOn(h.core, 'openFiniteFactReceive').mockImplementation(async options => {
    const opened = await nativeOpen(options); if (opened.kind !== 'ready') return opened; const actual = opened.operation;
    return { kind: 'ready', operation: { ...actual, async reconcile(options) { const local = await actual.reconcile(options); if (local.kind === 'ready') observed.engine = local.operation; return local; } } };
  });
  const operation = h.start(); await until(() => h.load.mock.calls.length === 1); await turn(); expect(observed.engine?.signal.aborted).toBe(true); expect(await operation.result).toMatchObject({ kind: 'stopped', comparison: { stop: { kind: 'refused', reason: 'restricted' } }, progress: { attempted: 0 } }); await operation.settled; expect(prepare).not.toHaveBeenCalled(); expect(h.load).toHaveBeenCalledTimes(1); expect(h.sends).toEqual([]);
});
it('compares up to the capability\'s ceiling, not its default (spec 05 §6)', async () => {
  const h = await harness(), seen: unknown[] = [], nativeOpen = h.core.openFiniteFactReceive.bind(h.core);
  h.setNegentropy(() => ({ result: Promise.resolve({ ...finished(), stop: { kind: 'refused', reason: 'restricted' } }), settled: Promise.resolve(), cancel() {} }));
  vi.spyOn(h.core, 'openFiniteFactReceive').mockImplementation(async options => {
    const opened = await nativeOpen(options); if (opened.kind !== 'ready') return opened; const actual = opened.operation;
    return { kind: 'ready', operation: { ...actual, reconcile(options) { seen.push(options); return actual.reconcile(options); } } };
  });
  const operation = h.start(); await operation.result; await operation.settled;
  expect(seen).toEqual([{ maxItems: 16384 }]);
});
it('does not trust a transport finished claim without actual Core terminal exchange', async () => {
  const h = await harness(), prepare = vi.spyOn(h.core, 'prepareFactRepair'); h.setNegentropy(() => ({ result: Promise.resolve(finished()), settled: Promise.resolve(), cancel() {} }));
  const operation = h.start(); expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'invalid-input' }); await operation.settled; expect(prepare).not.toHaveBeenCalled(); expect(h.load).toHaveBeenCalledTimes(1);
});
it('does not create publication work when the actual peer cut already includes all held facts', async () => {
  const h = await harness(), opened = await h.core.openFiniteFactReceive({}); expect(opened.kind).toBe('ready'); if (opened.kind !== 'ready') throw Error('actual fixture cut'); const cut = await opened.operation.inventory(); expect(cut.kind).toBe('ready'); if (cut.kind !== 'ready') throw Error('actual inventory'); opened.operation.cancel();
  const ids = cut.inventory.points.map(point => Uint8Array.from(point.id.match(/../g)!.map(byte => parseInt(byte, 16))));
  h.setNegentropy((_scope, _initial, callbacks, signal) => { const result = callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids }], 32768), signal).then(reply => { expect(reply).toEqual({ kind: 'finished' }); return finished(); }); return { result, settled: result.then(() => {}), cancel() {} }; });
  const operation = h.start(); expect(await operation.result).toMatchObject({ kind: 'finished', counts: { have: 0, need: 0 }, progress: { attempted: 0, selected: 0 } }); await operation.settled; expect(h.load).toHaveBeenCalledTimes(1); expect(h.sends).toEqual([]);
});
it('rechecks lifetime after a publication send getter before invoking it', async () => {
  const h = await harness(), forbidden = vi.fn(() => { expect.fail('cancelled send getter dispatched wire'); }); let operation!: ReturnType<typeof h.start>;
  h.setFactory(attachment => h.load.mock.calls.length === 1 ? Promise.resolve({ ...h.transport(), negentropy(_scope, _initial, callbacks, signal) { const result = callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [] }], 32768), signal).then(() => finished()); return { result, settled: result.then(() => {}), cancel() {} }; } }) : Promise.resolve(Object.defineProperty(h.transport(), 'send', { get() { operation.cancel(); return forbidden; } })));
  operation = h.start(); expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'cancelled' }); await operation.settled; expect(forbidden).not.toHaveBeenCalled(); expect(h.release).toHaveBeenCalledTimes(1);
});
it('retires a changed accepted record while preparation is pending without retargeting its options', async () => {
  const h = await harness(), entered = deferred<void>(), gate = deferred<void>(), original = h.core.prepareFactRepair.bind(h.core); unblock.push(() => gate.resolve());
  const prepare = vi.spyOn(h.core, 'prepareFactRepair').mockImplementation(async options => { entered.resolve(); await gate.promise; return original(options); });
  const operation = h.start(); await entered.promise; await h.mode(h.core, 1); await turn(); expect(h.lease.state()).toMatchObject({ network: 'stopping' }); expect(h.release).not.toHaveBeenCalled(); gate.resolve(); await operation.settled;
  expect(prepare.mock.calls[0]![0].expectedRecord).not.toBe(h.core.snapshot()!.ledger.record.eventId); expect(h.sends).toEqual([]); expect(h.release).toHaveBeenCalledTimes(1);
});

it('retains independent NEG logical and physical promises after the first false physical failure', async () => {
  const h = await harness(), logical = deferred<FactComparisonSummary>(); let reject!: (cause: unknown) => void;
  const physical = new Promise<void>((_resolve, no) => { reject = no; }); void physical.catch(() => {}); unblock.push(() => logical.resolve(cancelled())); const cancel = vi.fn();
  h.setNegentropy(() => ({ result: logical.promise, settled: physical, cancel })); const operation = h.start(); await until(() => h.load.mock.calls.length === 1); await turn(); reject(false); let settled = false; void operation.settled.then(() => { settled = true; }, () => { settled = true; }); await turn();
  expect(settled).toBe(false); expect(h.release).not.toHaveBeenCalled(); expect(cancel).toHaveBeenCalledTimes(1); expect(h.lease.state()).toMatchObject({ network: 'stopping' }); logical.resolve(cancelled());
  expect(await operation.settled.then(() => ({ kind: 'resolved' }), cause => ({ kind: 'rejected', cause }))).toEqual({ kind: 'rejected', cause: false }); expect(h.lease.state()).toMatchObject({ network: 'held' }); expect(h.release).not.toHaveBeenCalled();
});
it('captures both NEG promises before reentrant cancellation inspects a throwing cancel getter', async () => {
  const h = await harness(), order: string[] = []; let operation!: ReturnType<typeof h.start>;
  h.setNegentropy(() => ({ get result() { order.push('result'); operation.cancel(); return Promise.resolve(cancelled()); }, get settled() { order.push('settled'); return Promise.resolve(); }, get cancel(): () => void { order.push('cancel'); throw false; } }));
  operation = h.start(); expect(await operation.result).toMatchObject({ kind: 'refused' }); expect(await operation.settled.then(() => 'resolved', cause => cause)).toBe(false); expect(order).toEqual(['result', 'settled', 'cancel']); expect(h.release).not.toHaveBeenCalled(); expect(h.lease.state()).toMatchObject({ network: 'held' });
});
it('holds an actual cancelled publication AUTH callback after its send returned', async () => {
  const h = await harness(), gate = deferred<void>(), entered = deferred<void>(); let holder: Promise<unknown> | undefined, auth: Promise<unknown> | undefined; unblock.push(() => gate.resolve());
  const authEntered = deferred<void>(), nativeAuth = h.core.authenticateRelay.bind(h.core), sign = vi.spyOn(h.core, 'authenticateRelay').mockImplementation((input, signal) => { const actual = nativeAuth(input, signal); authEntered.resolve(); return actual; });
  h.setSend(async (_input, signal) => { holder = h.locks.withLock('fathom-write-' + dbName(h.s.fx.devices.mumPhone.pubkey), async () => { entered.resolve(); await gate.promise; }); await entered.promise; auth = h.attachments[1]!.authenticate({ endpoint: h.candidate.endpoint, challenge: 'queued repair AUTH' }, signal); return { kind: 'unavailable', reason: 'cancelled' }; });
  const operation = h.start(); await authEntered.promise; operation.cancel(); let settled = false; void operation.settled.then(() => { settled = true; }); await turn(); expect(settled).toBe(false); expect(h.release).not.toHaveBeenCalled(); expect(sign.mock.calls[0]![1].aborted).toBe(true); expect(h.lease.state()).toMatchObject({ network: 'stopping' });
  gate.resolve(); await holder; expect(await auth).toEqual({ kind: 'unavailable', reason: 'cancelled' }); await operation.settled; expect(h.release).toHaveBeenCalledTimes(1);
});
it('refuses erased comparison metadata after normal engine completion without recapturing a fresh cut', async () => {
  const h = await harness(), terminal = deferred<void>(), physical = deferred<void>(), open = vi.spyOn(h.core, 'openFiniteFactReceive'), prepare = vi.spyOn(h.core, 'prepareFactRepair'); unblock.push(() => physical.resolve());
  h.setNegentropy((_scope, _initial, callbacks, signal) => { const result = callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [] }], 32768), signal).then(() => { terminal.resolve(); return finished(); }); return { result, settled: physical.promise, cancel() { physical.resolve(); } }; });
  const operation = h.start(); await terminal.promise; await h.core[SESSION_COMMIT]({ deleted: { put: [{ type: 'event', id: h.event.id, cause: null, author: null, c: null, at: 1_800_000_000 }] } }); expect(h.release).not.toHaveBeenCalled(); physical.resolve();
  expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'stale-scope' }); await operation.settled; expect(open).toHaveBeenCalledTimes(1); expect(prepare).not.toHaveBeenCalled(); expect(h.sends).toEqual([]);
  // Fact repair alone may name the relays a storage change left (spec 05 §1).
  expect(open.mock.calls[0]![0]).toMatchObject({ repair: true });
});
it('keeps an equal-ID blob barrier separate from the active event repair cut', async () => {
  const h = await harness(), raw = deferred<Awaited<ReturnType<OutboxTransport['send']>>>(); unblock.push(() => raw.resolve({ kind: 'accepted' })); h.setSend(() => raw.promise);
  const operation = h.start(); await h.sendEntered; await h.core[SESSION_COMMIT]({ deleted: { put: [{ type: 'blob', id: h.event.id, cause: null, author: null, c: null, at: 1_800_000_000 }] } });
  expect(h.sends[0]!.signal.aborted).toBe(false); expect(h.lease.state()).toMatchObject({ ingress: 'running' }); raw.resolve({ kind: 'accepted' }); expect(await operation.result).toMatchObject({ kind: 'finished', progress: { accepted: 1, applied: 1 } }); await operation.settled;
});
it('leaves missing queue rows absent while comparing held facts', async () => {
  const h = await harness(); await h.core[SESSION_COMMIT]({ outbox: { del: ['event:' + h.event.id] } }); const before = await h.stores.mum.readAll();
  const operation = h.start(); expect(await operation.result).toMatchObject({ kind: 'finished', progress: { attempted: 0, prepared: 0 } }); await operation.settled; expect(h.sends).toEqual([]); expect(await h.stores.mum.readAll()).toEqual(before);
});
it('retains unknown-consent media blocking even for held facts with local receipt metadata', async () => {
  const h = await harness(); await h.mode(h.core, 2, true);
  const saved = await h.core.save({ vaultOwner: h.session.profile.person, tierName: 'private', content: { type: 'entry', item: 'fc'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Held photo', media: [{ media_id: 'cb'.repeat(16), type: 'photo', mime: 'image/jpeg', size: 4, sha256: 'cd'.repeat(32), key: 'ce'.repeat(32) }] } } }); expect(saved.ok).toBe(true); if (!saved.ok) throw Error('actual media fixture');
  const row = (await h.stores.mum.outbox()).find(row => row.ref === saved.event.id)!; await h.core[SESSION_COMMIT]({ outbox: { put: [{ ...row, relays: { [h.candidate.endpoint]: { state: 'ok', attempts: 0, nextAt: null } } }] } });
  const blob = vi.spyOn(h.stores.mum, 'blob'), before = await h.stores.mum.outbox(), operation = h.start(); const result = await operation.result; await operation.settled;
  expect(result.kind).toBe('finished'); expect(result.progress.blocked).toBeGreaterThan(0); expect(h.sends.every(send => send.input.payload.kind === 'event' && send.input.payload.eventId !== saved.event.id)).toBe(true); expect(blob).not.toHaveBeenCalled(); expect(await h.stores.mum.outbox()).toEqual(before);
});
it('bounds returned publication bytes and releases the real token before sending an oversized private-port payload', async () => {
  const h = await harness(), original = h.core.prepareFactRepair.bind(h.core), release = vi.spyOn(h.outbox, 'release');
  vi.spyOn(h.core, 'prepareFactRepair').mockImplementation(async options => { const result = await original(options); if (result.kind !== 'ready') return result; return { kind: 'ready', attempt: { ...result.attempt, payload: { kind: 'event', eventId: options.eventId, wire: 'x'.repeat(16 * 1024 * 1024 + 1) } } }; });
  const operation = h.start(); expect(await operation.result).toMatchObject({ kind: 'bounded', reason: 'payload-byte-limit', progress: { attempted: 0, attemptedBytes: 0, prepared: 1 } }); await operation.settled; expect(h.sends).toEqual([]); expect(release).toHaveBeenCalled(); expect(h.release).toHaveBeenCalledTimes(1);
});

it('retains actual have deltas from earlier turns before preparing the final bounded union', async () => {
  const h = await harness(); await h.clock.advance(1000); const second = await h.save(h.session);
  h.setNegentropy((_scope, _initial, callbacks, signal) => {
    const first = encodeFrame([{ bound: { time: BigInt(second.created_at), prefix: new Uint8Array() }, mode: 2, ids: [] }, { bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 1, fingerprint: new Uint8Array(16).fill(1) }], 32768);
    const result = Promise.resolve().then(async () => { expect((await callbacks.exchange(first, signal)).kind).toBe('continue'); expect(await callbacks.exchange(encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [] }], 32768), signal)).toEqual({ kind: 'finished' }); return { ...finished(), sentFrames: 2, receivedFrames: 2 }; }); return { result, settled: result.then(() => {}), cancel() {} };
  }); const operation = h.start(); expect(await operation.result).toMatchObject({ kind: 'finished', progress: { prepared: 2, attempted: 2, accepted: 2, applied: 2 } }); await operation.settled;
  expect(h.sends.map(value => value.input.payload.kind === 'event' ? value.input.payload.eventId : '').sort()).toEqual([h.event.id, second.id].sort());
});
