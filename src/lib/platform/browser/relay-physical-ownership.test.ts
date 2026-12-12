import { expect, test } from 'vitest';
import { beginRelayPublication } from '../../core/sync/relay-protocol';
import { createRelayBinding, type RelayBindingPorts } from './relay-binding';
import type { ConnectionCallbacks } from './nostr-connection';

function deferred<T>() { let resolve!: (value: T) => void, reject!: (reason: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function machinePorts(sendWire: () => void | Promise<void> = () => {}) {
  return { sendWire, clock: { nowSeconds: () => 123 }, timers: { schedule() { return () => {}; } },
    cancellation() { const c = new AbortController(); return { signal: c.signal, abort: () => c.abort() }; } };
}
const publication = { endpoint: 'wss://relay.example/', eventId: 'a'.repeat(64), eventWire: '{}' };

test('logical ACK cannot retire an actual pending send body', async () => {
  const raw = deferred<void>(), m = beginRelayPublication(publication, machinePorts(() => raw.promise));
  m.receive(JSON.stringify(['OK', publication.eventId, true, ''])); expect(await m.result).toEqual({ kind: 'accepted' });
  let retired = false; void m.settled.then(() => { retired = true; }); await tick(); expect(retired).toBe(false);
  raw.resolve(); await m.settled; expect(retired).toBe(true);
});

test('logical cancellation retains the actual dispatched AUTH provider', async () => {
  const raw = deferred<{ kind: 'unavailable'; reason: string }>(); let called = false;
  const m = beginRelayPublication(publication, { ...machinePorts(), authenticate() { called = true; return raw.promise; } });
  m.receive('["AUTH","actual-dispatched-body"]'); m.receive(JSON.stringify(['OK', publication.eventId, false, 'auth-required: device'])); await tick(); expect(called).toBe(true);
  m.cancel(); expect((await m.result).kind).toBe('unavailable'); let retired = false;
  void m.settled.then(() => { retired = true; }); await tick(); expect(retired).toBe(false);
  raw.resolve({ kind: 'unavailable', reason: 'cancelled' }); await m.settled;
});

test('falsy timer cleanup failure stays observable after logical cancellation', async () => {
  const m = beginRelayPublication(publication, { ...machinePorts(), timers: { schedule() { return () => { throw false; }; } } });
  m.cancel(); expect((await m.result).kind).toBe('unavailable'); await expect(m.settled).rejects.toBe(false);
});

test('actual asynchronous cancellation cleanup remains owned after logical reply', async () => {
  const raw = deferred<void>(), ports = machinePorts();
  ports.cancellation = () => ({ signal: new AbortController().signal, abort: () => raw.promise });
  const m = beginRelayPublication(publication, ports); m.cancel(); await m.result; let retired = false;
  void m.settled.then(() => { retired = true; }); await tick(); expect(retired).toBe(false);
  raw.resolve(); await m.settled;
});

test('synchronous abort during provider dispatch cannot retire that still-pending body', async () => {
  const raw = deferred<void>(), cancellation = new AbortController();
  const m = beginRelayPublication({ ...publication, signal: cancellation.signal }, machinePorts(() => { cancellation.abort(); return raw.promise; }));
  expect((await m.result).kind).toBe('unavailable'); let retired = false; void m.settled.then(() => { retired = true; }); await tick(); expect(retired).toBe(false);
  raw.resolve(); await m.settled;
});

test('pure relay machine exposes physical settlement independently of its logical reply', async () => {
  const machine = beginRelayPublication({ endpoint: 'wss://relay.example/', eventId: 'a'.repeat(64), eventWire: '{}' }, {
    sendWire() {}, clock: { nowSeconds: () => 123 }, timers: { schedule() { return () => {}; } },
    cancellation() { const c = new AbortController(); return { signal: c.signal, abort: () => c.abort() }; },
  });
  machine.cancel();
  expect(await machine.result).toEqual({ kind: 'unavailable', reason: 'cancelled' });
  expect('settled' in machine).toBe(true);
});

test('private relay pool exposes fixed owned publication entries and actual retirement', async () => {
  const binding = createRelayBinding({ principal: 'synthetic-device', connectionNonce: 'physical-requirement',
    connectionFactory() { throw Error('No connection is needed for an inert requirement'); },
    clock: { nowSeconds: () => 123 }, timers: { schedule() { return () => {}; } },
    cancellation() { const c = new AbortController(); return { signal: c.signal, abort: () => c.abort() }; },
  });
  await binding.close();
  expect(typeof (binding as unknown as Record<string, unknown>).beginSend).toBe('function');
  expect(typeof (binding as unknown as Record<string, unknown>).beginIdentityPublication).toBe('function');
  expect('retired' in binding).toBe(true);
});

/** Controllable negative transport holds/failures, not Core authority or a native
 * lifecycle proof. Native positive witnesses use the actual Core fixture. */
function pool(options: { holdNative?: boolean; closeGate?: ReturnType<typeof deferred<void>>; closeFailure?: { reason: unknown } } = {}) {
  const connections: { callbacks: ConnectionCallbacks; connect: ReturnType<typeof deferred<void>>; native: ReturnType<typeof deferred<void>>; closes: number; frames: string[] }[] = [];
  const ports: RelayBindingPorts = { principal: 'synthetic-transport-device', connectionNonce: 'physical-pool', ...machinePorts(),
    connectionFactory(_endpoint, callbacks) {
      const row = { callbacks, connect: deferred<void>(), native: deferred<void>(), closes: 0, frames: [] as string[] }; connections.push(row);
      return { connect: () => row.connect.promise, retired: row.native.promise, sendWire(frame) { row.frames.push(frame); }, close() {
        row.closes++;
        if (options.closeFailure) throw options.closeFailure.reason;
        if (!options.holdNative) row.native.resolve();
        return options.closeGate?.promise;
      } };
    },
  };
  return { binding: createRelayBinding(ports), ports, connections };
}
async function openAndAck(f: ReturnType<typeof pool>) {
  const job = f.binding.beginIdentityPublication(publication, new AbortController().signal), connection = f.connections[0]!;
  connection.connect.resolve(); await tick(); connection.callbacks.receive(JSON.stringify(['OK', publication.eventId, true, '']));
  expect(await job.result).toEqual({ kind: 'accepted' }); await job.settled; return connection;
}

test('logical pool close cannot prove held native retirement', async () => {
  const f = pool({ holdNative: true }), connection = await openAndAck(f); let retired = false;
  void f.binding.retired.then(() => { retired = true; }); await f.binding.close(); await tick();
  expect(retired).toBe(false); expect(connection.closes).toBe(1);
  connection.native.resolve(); await f.binding.retired;
});

test('actual asynchronous close cleanup is owned beyond the native terminal', async () => {
  const closeGate = deferred<void>(), f = pool({ closeGate }); await openAndAck(f);
  await f.binding.close(); let retired = false; void f.binding.retired.then(() => { retired = true; }); await tick(); expect(retired).toBe(false);
  closeGate.resolve(); await f.binding.retired;
});

test('falsy native close failure is exact and poisons future owned admission', async () => {
  const f = pool({ closeFailure: { reason: false } }); await openAndAck(f); await f.binding.close();
  await expect(f.binding.retired).rejects.toBe(false);
  const denied = f.binding.beginSend(publication, new AbortController().signal); expect(await denied.result).toEqual({ kind: 'unavailable', reason: 'closed' });
  await denied.settled; expect(f.connections).toHaveLength(1);
});

test('falsy native retirement rejection remains exact rather than becoming success', async () => {
  const f = pool({ holdNative: true }), connection = await openAndAck(f); await f.binding.close(); connection.native.reject(null);
  await expect(f.binding.retired).rejects.toBe(null);
});

test('owned cancellation during opening retains both raw connect and native retirement', async () => {
  const f = pool({ holdNative: true }), abort = new AbortController(), job = f.binding.beginSend(publication, abort.signal), connection = f.connections[0]!;
  abort.abort(); expect((await job.result).kind).toBe('unavailable'); let retired = false; void job.settled.then(() => { retired = true; });
  connection.native.resolve(); await tick(); expect(retired).toBe(false);
  connection.connect.resolve(); await job.settled; await f.binding.close(); await f.binding.retired;
});

test('owned cancellation retains dispatched AUTH and excludes a fresh private publication', async () => {
  const f = pool(), raw = deferred<{ kind: 'unavailable'; reason: string }>(), abort = new AbortController();
  f.ports.authenticate = () => raw.promise;
  const job = f.binding.beginSend(publication, abort.signal), connection = f.connections[0]!; connection.connect.resolve(); await tick();
  connection.callbacks.receive('["AUTH","held-provider"]'); connection.callbacks.receive(JSON.stringify(['OK', publication.eventId, false, 'auth-required: device'])); await tick();
  abort.abort(); expect((await job.result).kind).toBe('unavailable'); let retired = false; void job.settled.then(() => { retired = true; });
  const refused = f.binding.beginSend(publication, new AbortController().signal); expect((await refused.result).kind).toBe('unavailable'); await refused.settled;
  await tick(); expect(retired).toBe(false); expect(connection.frames).toHaveLength(1);
  raw.resolve({ kind: 'unavailable', reason: 'cancelled' }); await job.settled;
  const fresh = f.binding.beginSend(publication, new AbortController().signal); await tick(); connection.callbacks.receive(JSON.stringify(['OK', publication.eventId, true, '']));
  expect(await fresh.result).toEqual({ kind: 'accepted' }); await fresh.settled; await f.binding.close(); await f.binding.retired;
});

test('private publication refuses a legacy logically cancelled but physically pending AUTH', async () => {
  const f = pool(), raw = deferred<{ kind: 'unavailable'; reason: string }>(), abort = new AbortController(); f.ports.authenticate = () => raw.promise;
  const logical = f.binding.send(publication, abort.signal), connection = f.connections[0]!; connection.connect.resolve(); await tick();
  connection.callbacks.receive('["AUTH","legacy-held-provider"]'); connection.callbacks.receive(JSON.stringify(['OK', publication.eventId, false, 'auth-required: device'])); await tick();
  abort.abort(); await logical;
  const refused = f.binding.beginSend(publication, new AbortController().signal); await tick();
  connection.callbacks.receive(JSON.stringify(['OK', publication.eventId, true, '']));
  expect((await refused.result).kind).toBe('unavailable'); await refused.settled;
  await f.binding.close(); let retired = false; void f.binding.retired.then(() => { retired = true; }); await tick(); expect(retired).toBe(false);
  raw.resolve({ kind: 'unavailable', reason: 'cancelled' }); await f.binding.retired;
});

test('identity owned publication never looks up AUTH and preserves authentication-required refusal', async () => {
  const f = pool(); let getters = 0; Object.defineProperty(f.ports, 'authenticate', { get() { getters++; throw Error('No identity AUTH'); } });
  const job = f.binding.beginIdentityPublication(publication, new AbortController().signal), c = f.connections[0]!; c.connect.resolve(); await tick();
  c.callbacks.receive('["AUTH","ignored-identity-challenge"]'); c.callbacks.receive(JSON.stringify(['OK', publication.eventId, false, 'auth-required: unavailable']));
  expect(await job.result).toEqual({ kind: 'unavailable', reason: 'authentication-required' }); await job.settled; expect(getters).toBe(0);
  await f.binding.close(); await f.binding.retired;
});

test('reentrant pool close during factory construction owns the late native handle', async () => {
  const f = pool({ holdNative: true }), factory = f.ports.connectionFactory;
  f.ports.connectionFactory = (endpoint, callbacks) => { void f.binding.close(); return factory(endpoint, callbacks); };
  const job = f.binding.beginSend(publication, new AbortController().signal); expect((await job.result).kind).toBe('unavailable');
  let operationRetired = false, poolRetired = false; void job.settled.then(() => { operationRetired = true; }); void f.binding.retired.then(() => { poolRetired = true; });
  await tick(); expect({ operationRetired, poolRetired, frames: f.connections[0]!.frames, closes: f.connections[0]!.closes }).toEqual({ operationRetired: false, poolRetired: false, frames: [], closes: 1 });
  f.connections[0]!.native.resolve(); await job.settled; await f.binding.retired;
});

test('reentrant timer cancellation owns its late asynchronous cleanup', async () => {
  const f = pool(), abort = new AbortController(), cleanup = deferred<void>();
  f.ports.timers.schedule = () => { abort.abort(); return () => cleanup.promise; };
  const job = f.binding.beginSend(publication, abort.signal); expect((await job.result).kind).toBe('unavailable');
  let retired = false; void job.settled.then(() => { retired = true; }); await tick(); expect(retired).toBe(false);
  cleanup.resolve(); await job.settled; await f.binding.close(); await f.binding.retired;
});

test('missing native retirement cannot authorize a replacement private socket', async () => {
  const f = pool();
  f.ports.connectionFactory = () => ({ connect: async () => {}, sendWire() {}, close() {}, retired: undefined as unknown as Promise<void> });
  const job = f.binding.beginSend(publication, new AbortController().signal); expect((await job.result).kind).toBe('unavailable'); await expect(job.settled).rejects.toThrow('Missing native relay retirement terminal');
  await f.binding.close(); await expect(f.binding.retired).rejects.toThrow('Missing native relay retirement terminal');
  expect(await f.binding.beginIdentityPublication(publication, new AbortController().signal).result).toEqual({ kind: 'unavailable', reason: 'closed' });
});

test('private roles share four physical slots through held native eviction', async () => {
  const f = pool({ holdNative: true }), jobs = Array.from({ length: 4 }, (_, i) => (i % 2 ? f.binding.beginIdentityPublication : f.binding.beginSend)({ ...publication, endpoint: publication.endpoint + Math.floor(i / 2) }, new AbortController().signal));
  expect(f.connections).toHaveLength(4); const extra = { ...publication, endpoint: publication.endpoint + 'extra' };
  const denied = f.binding.beginSend(extra, new AbortController().signal);
  // An incorrectly admitted fifth operation must reach an assertion, not a timeout.
  if (f.connections[4]) { f.connections[4].connect.resolve(); await tick(); f.connections[4].callbacks.receive(JSON.stringify(['OK', publication.eventId, true, ''])); }
  expect((await denied.result).kind).toBe('unavailable');
  for (const c of f.connections) c.connect.resolve(); await tick();
  f.connections[0]!.callbacks.receive(JSON.stringify(['OK', publication.eventId, true, ''])); await jobs[0]!.settled;
  expect((await f.binding.beginSend(extra, new AbortController().signal).result).kind).toBe('unavailable'); expect(f.connections[0]!.closes).toBe(1);
  expect((await f.binding.beginSend(extra, new AbortController().signal).result).kind).toBe('unavailable'); expect(f.connections).toHaveLength(4);
  f.connections[0]!.native.resolve(); await tick();
  const fresh = f.binding.beginSend(extra, new AbortController().signal); expect(f.connections).toHaveLength(5);
  await f.binding.close(); for (const c of f.connections) { c.connect.resolve(); c.native.resolve(); }
  await Promise.all([...jobs.map(job => job.settled), fresh.settled]); await f.binding.retired;
});

test.each(['sync', 'async'] as const)('ordinary %s send errors remain retryable in the same logical pool', async during => {
  const f = pool(), factory = f.ports.connectionFactory; let sends = 0;
  f.ports.connectionFactory = (endpoint, callbacks) => {
    const actual = factory(endpoint, callbacks);
    return { ...actual, sendWire(frame) {
      if (++sends === 1) {
        const error = Error('Ordinary send failure after its provider body ends');
        if (during === 'async') return Promise.reject(error);
        throw error;
      }
      return actual.sendWire(frame);
    } };
  };
  const first = f.binding.send(publication, new AbortController().signal), connection = f.connections[0]!; connection.connect.resolve(); await tick();
  expect(await first).toEqual({ kind: 'error', code: 'connection' }); await tick();
  const retry = f.binding.send(publication, new AbortController().signal); await tick(); connection.callbacks.receive(JSON.stringify(['OK', publication.eventId, true, '']));
  expect(await retry).toEqual({ kind: 'accepted' }); expect(f.connections).toHaveLength(1); expect(connection.closes).toBe(0);
  await f.binding.close(); await f.binding.retired;
});

test('ordinary clock result error leaves a healthy pool retryable', async () => {
  const f = pool(); let calls = 0;
  f.ports.authenticate = async () => ({ kind: 'signed', eventId: 'b'.repeat(64), eventWire: '{}' });
  f.ports.clock.nowSeconds = () => { calls++; throw Error('A failed scalar clock read owns no outstanding resource'); };
  const first = f.binding.send(publication, new AbortController().signal), connection = f.connections[0]!; connection.connect.resolve(); await tick();
  connection.callbacks.receive('["AUTH","clock-error"]'); connection.callbacks.receive(JSON.stringify(['OK', publication.eventId, false, 'auth-required: device'])); await tick();
  expect(await first).toEqual({ kind: 'error', code: 'protocol' }); expect(calls).toBe(1); await tick();
  const retry = f.binding.send(publication, new AbortController().signal); await tick(); connection.callbacks.receive(JSON.stringify(['OK', publication.eventId, true, '']));
  expect(await retry).toEqual({ kind: 'accepted' }); expect(f.connections).toHaveLength(1); expect(connection.closes).toBe(0);
  await f.binding.close(); await f.binding.retired;
});
