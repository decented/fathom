import { describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { createRelayBinding, type RelayBindingPorts } from './relay-binding';
import { nostrConnectionFactory, type ConnectionCallbacks, type RelayConnectionFactory } from './nostr-connection';
import { closedTooLargeNote } from '../../core/sync/relay-size';

const id = 'a'.repeat(64);
const wire = '{ "id":"' + id + '","content":"exact \\u0061" }';
const endpoint = 'wss://relay.example//vault/?z=2&a=1&a=3';
const input = { endpoint, eventId: id, eventWire: wire };
const ack = JSON.stringify(['OK', id, true, '']);
const tick = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function fixture(options: { failSend?: (frame: string) => boolean; duringSend?: (frame: string, callbacks: ConnectionCallbacks) => void } = {}) {
  const connections: { endpoint: string; callbacks: ConnectionCallbacks; resolve(): void; reject(error: Error): void; frames: string[]; close: ReturnType<typeof vi.fn> }[] = [];
  const timers = new Set<{ ms: number; fn(): void }>();
  const factory: RelayConnectionFactory = (target, callbacks) => {
    let resolve!: () => void, reject!: (error: Error) => void;
    const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    let retire!: () => void; const retired = new Promise<void>((done) => { retire = done; });
    const connection = { endpoint: target, callbacks, resolve, reject, frames: [] as string[], close: vi.fn(() => { retire(); }) };
    connections.push(connection);
    return { retired, connect: () => promise, sendWire: (frame) => { if (options.failSend?.(frame)) throw new Error('Socket unavailable'); options.duringSend?.(frame, callbacks); connection.frames.push(frame); }, close: connection.close };
  };
  const ports: RelayBindingPorts = {
    principal: 'actual-device-A', connectionNonce: 'pool-nonce-A', connectionFactory: factory,
    clock: { nowSeconds: () => 123 },
    timers: { schedule(ms, fn) { const timer = { ms, fn }; timers.add(timer); return () => { timers.delete(timer); }; } },
    cancellation() { const controller = new AbortController(); return { signal: controller.signal, abort: () => controller.abort() }; },
  };
  const binding = createRelayBinding(ports);
  return { binding, connections, timers, ports };
}

describe('bounded device relay binding', () => {
  it('captures all caller-owned input before awaiting connection', async () => {
    const f = fixture(), mutable = { ...input };
    const result = f.binding.send(mutable, new AbortController().signal);
    mutable.endpoint = 'wss://other.example/'; mutable.eventId = 'b'.repeat(64); mutable.eventWire = '{}';
    f.connections[0]!.resolve(); await tick();
    expect(f.connections[0]!.endpoint).toBe(endpoint);
    expect(f.connections[0]!.frames).toEqual(['[\"EVENT\",' + wire + ']']);
    f.connections[0]!.callbacks.receive(ack);
    expect(await result).toEqual({ kind: 'accepted' }); await f.binding.close();
  });
  it('waits for actual connection and strict raw ACK, sends stored wire exactly', async () => {
    const f = fixture();
    const events: unknown[] = [];
    f.binding.subscribeConnection((event) => events.push(event));
    const result = f.binding.send(input, new AbortController().signal);
    expect(f.connections[0]!.frames).toEqual([]);
    expect(events).toEqual([]);
    f.connections[0]!.resolve(); await tick();
    expect(events).toEqual([{ endpoint, connectionId: 'pool-nonce-A:1' }]);
    expect(f.connections[0]!.frames).toEqual(['["EVENT",' + wire + ']']);
    f.connections[0]!.callbacks.receive(JSON.stringify(['OK', id, 'true', 'not boolean']));
    let settled = false; void result.then(() => { settled = true; }); await tick();
    expect(settled).toBe(false);
    f.connections[0]!.callbacks.receive(ack);
    expect(await result).toEqual({ kind: 'accepted' });
    await f.binding.close(); expect(f.timers.size).toBe(0);
  });

  it('abort before delayed open prevents every send and ignores late opening/messages', async () => {
    const f = fixture(), controller = new AbortController();
    const result = f.binding.send(input, controller.signal);
    controller.abort();
    expect(await result).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    f.connections[0]!.resolve(); f.connections[0]!.callbacks.receive(ack); await tick();
    expect(f.connections[0]!.frames).toEqual([]);
    expect(f.connections[0]!.close).toHaveBeenCalledOnce();
    expect(f.timers.size).toBe(0);
  });

  it('a genuine-open reset abort preserves socket for identical reprepare without another event', async () => {
    const f = fixture(), controller = new AbortController();
    const events: unknown[] = [];
    f.binding.subscribeConnection((event) => { events.push(event); controller.abort(); });
    const first = f.binding.send(input, controller.signal);
    f.connections[0]!.resolve(); await tick();
    expect(await first).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    expect(f.connections[0]!.close).not.toHaveBeenCalled();
    const second = f.binding.send(input, new AbortController().signal); await tick();
    expect(f.connections).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(f.connections[0]!.frames).toEqual(['["EVENT",' + wire + ']']);
    f.connections[0]!.callbacks.receive(ack); expect(await second).toEqual({ kind: 'accepted' });
    await f.binding.close();
  });

  it('connect timeout closes native slot even if underlying promise never settles', async () => {
    const f = fixture();
    const result = f.binding.send(input, new AbortController().signal);
    [...f.timers][0]!.fn();
    expect(await result).toEqual({ kind: 'error', code: 'timeout' });
    expect(f.connections[0]!.close).toHaveBeenCalledOnce();
    f.connections[0]!.reject(new Error('late')); await tick();
    expect(f.timers.size).toBe(0);
  });

  it('bounds connecting+ready sockets and evicts only idle slots deterministically', async () => {
    const f = fixture();
    const pending = Array.from({ length: 4 }, (_, i) => f.binding.send({ ...input, endpoint: endpoint + i }, new AbortController().signal));
    expect(await f.binding.send({ ...input, endpoint: endpoint + '5' }, new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    expect(f.connections).toHaveLength(4);
    f.connections[0]!.resolve(); await tick(); f.connections[0]!.callbacks.receive(ack); await pending[0];
    expect(await f.binding.send({ ...input, endpoint: endpoint + '5' }, new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    expect(f.connections[0]!.close).toHaveBeenCalledOnce();
    expect(f.connections).toHaveLength(4);
    await tick();
    const fifth = f.binding.send({ ...input, endpoint: endpoint + '5' }, new AbortController().signal);
    expect(f.connections).toHaveLength(5);
    await f.binding.close();
    expect(await fifth).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    await Promise.all(pending);
  });

  it('a relay closing the socket while one large event waits for its OK marks that event too large; smaller ones on it fail as a connection (spec 05 §5)', async () => {
    const f = fixture();
    const bigId = 'b'.repeat(64), bigWire = '{"id":"' + bigId + '","content":"' + 'x'.repeat(70_000) + '"}';
    const small = f.binding.send(input, new AbortController().signal);
    const large = f.binding.send({ endpoint, eventId: bigId, eventWire: bigWire }, new AbortController().signal);
    f.connections[0]!.resolve(); await tick();
    expect(f.connections[0]!.frames).toHaveLength(2);
    f.connections[0]!.callbacks.closed();
    expect(await large).toEqual({ kind: 'refused', note: closedTooLargeNote(bigWire.length) });
    expect(await small).toEqual({ kind: 'error', code: 'connection' });
    await f.binding.close();
  });
  it('a large event whose send threw, or whose socket closed while the frame was handed over, is a plain connection failure (spec 05 §5)', async () => {
    const f = fixture({ failSend: frame => frame.startsWith('["EVENT",') });
    const bigId = 'b'.repeat(64), bigWire = '{"id":"' + bigId + '","content":"' + 'x'.repeat(70_000) + '"}';
    const large = f.binding.send({ endpoint, eventId: bigId, eventWire: bigWire }, new AbortController().signal);
    f.connections[0]!.resolve(); await tick();
    f.connections[0]!.callbacks.closed();
    const outcome = await large;
    expect(outcome).not.toEqual({ kind: 'refused', note: closedTooLargeNote(bigWire.length) });
    expect(outcome.kind).toBe('error');
    await f.binding.close();
    // A close reported while the frame was still being handed to the socket is not after the send either.
    const g = fixture({ duringSend: (frame, callbacks) => { if (frame.startsWith('["EVENT",')) callbacks.closed(); } });
    const during = g.binding.send({ endpoint, eventId: bigId, eventWire: bigWire }, new AbortController().signal);
    g.connections[0]!.resolve(); await tick();
    expect(await during).toEqual({ kind: 'error', code: 'connection' });
    await g.binding.close();
  });
  it('a close with two large events waiting, or before a large event went out, or after its OK, is a plain connection failure', async () => {
    const f = fixture();
    const wireOf = (id: string) => '{"id":"' + id + '","content":"' + 'x'.repeat(70_000) + '"}';
    const a = f.binding.send({ endpoint, eventId: 'b'.repeat(64), eventWire: wireOf('b'.repeat(64)) }, new AbortController().signal);
    const b = f.binding.send({ endpoint, eventId: 'c'.repeat(64), eventWire: wireOf('c'.repeat(64)) }, new AbortController().signal);
    f.connections[0]!.resolve(); await tick();
    f.connections[0]!.callbacks.closed();
    expect(await Promise.all([a, b])).toEqual([{ kind: 'error', code: 'connection' }, { kind: 'error', code: 'connection' }]);
    // Never sent: the socket closed while it was still opening.
    const c = f.binding.send({ endpoint: endpoint + 'x', eventId: 'd'.repeat(64), eventWire: wireOf('d'.repeat(64)) }, new AbortController().signal);
    f.connections[1]!.callbacks.closed();
    expect(await c).toEqual({ kind: 'error', code: 'connection' });
    // Answered, then the socket closed: the answer stands.
    const d = f.binding.send({ endpoint: endpoint + 'y', eventId: 'e'.repeat(64), eventWire: wireOf('e'.repeat(64)) }, new AbortController().signal);
    f.connections[2]!.resolve(); await tick();
    f.connections[2]!.callbacks.receive(JSON.stringify(['OK', 'e'.repeat(64), false, 'invalid: event too large'])); await tick();
    f.connections[2]!.callbacks.closed();
    expect(await d).toEqual({ kind: 'refused', note: 'invalid: event too large' });
    await f.binding.close();
  });
  it('pause cancels every operation, clears challenges, and old callbacks cannot affect fresh connections', async () => {
    const f = fixture();
    const first = f.binding.send(input, new AbortController().signal);
    f.connections[0]!.resolve(); await tick();
    f.connections[0]!.callbacks.receive('["AUTH","old"]');
    f.binding.pause(); expect(await first).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    const next = f.binding.send(input, new AbortController().signal);
    f.connections[1]!.resolve(); await tick();
    f.connections[0]!.callbacks.closed(); f.connections[0]!.callbacks.receive(ack);
    f.connections[1]!.callbacks.receive(ack); expect(await next).toEqual({ kind: 'accepted' });
    await f.binding.close(); await f.binding.close();
    expect(f.timers.size).toBe(0);
    expect(await f.binding.send(input, new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'closed' });
  });

  it('retains only current connection latest idle AUTH and feeds it to a later publication', async () => {
    const f = fixture();
    const first = f.binding.send(input, new AbortController().signal);
    f.connections[0]!.resolve(); await tick(); f.connections[0]!.callbacks.receive(ack); await first;
    f.connections[0]!.callbacks.receive('["AUTH","older"]');
    f.connections[0]!.callbacks.receive('["AUTH","latest"]');
    f.connections[0]!.callbacks.receive('["AUTH",42]');
    f.ports.authenticate = vi.fn(async () => ({ kind: 'unavailable' as const, reason: 'closed' }));
    const next = f.binding.send(input, new AbortController().signal); await tick();
    f.connections[0]!.callbacks.receive(JSON.stringify(['OK', id, false, 'auth-required: login']));
    expect(await next).toEqual({ kind: 'unavailable', reason: 'closed' });
    expect(f.ports.authenticate).toHaveBeenCalledWith(expect.objectContaining({ endpoint, challenge: 'latest' }), expect.anything());
    await f.binding.close();
  });

  it('continues all pool cleanup when one connection close throws', async () => {
    const f = fixture();
    const jobs = [f.binding.send(input, new AbortController().signal), f.binding.send({ ...input, endpoint: endpoint + '2' }, new AbortController().signal)];
    f.connections[0]!.close.mockImplementation(() => { throw new Error('bad adapter'); });
    await f.binding.close();
    expect(f.connections[1]!.close).toHaveBeenCalledOnce();
    expect(await Promise.all(jobs)).toEqual(jobs.map(() => ({ kind: 'unavailable', reason: 'cancelled' })));
    expect(f.timers.size).toBe(0);
  });
});

it('installed AbstractRelay binding opens exact meaningful URL and sends exact wire to a real local socket', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address(); if (typeof address !== 'object' || !address) throw new Error('No local fixture address');
  const url = `ws://127.0.0.1:${address.port}//vault/?z=2&a=1&a=3`;
  const paths: string[] = [], frames: string[] = [];
  server.on('connection', (socket, request) => {
    paths.push(request.url ?? '');
    socket.on('message', (raw) => { frames.push(raw.toString()); socket.send(ack); });
  });
  const binding = createRelayBinding({
    principal: 'device-local-test-only', connectionNonce: 'local-test-nonce',
    // The localhost endpoint bypass is confined to this fixture. Production host codec disallows it.
    connectionFactory: nostrConnectionFactory((target) => new WebSocket(target) as unknown as globalThis.WebSocket),
    clock: { nowSeconds: () => 123 },
    timers: { schedule(ms, fn) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } },
    cancellation() { const controller = new AbortController(); return { signal: controller.signal, abort: () => controller.abort() }; },
  });
  try {
    expect(await binding.send({ ...input, endpoint: url }, new AbortController().signal)).toEqual({ kind: 'accepted' });
    expect(paths).toEqual(['//vault/?z=2&a=1&a=3']);
    expect(frames).toEqual(['["EVENT",' + wire + ']']);
  } finally {
    await binding.close();
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('spec 05 §6 live subscriptions on the shared device socket', () => {
  it('a live REQ shares the socket with a publication, stays open after EOSE, leaves the finite query slot free, and retain() closes other endpoints', async () => {
    const f = fixture(), ports = f.ports as RelayBindingPorts & { monotonicNowMs(): number; yieldTask(): Promise<void> };
    ports.monotonicNowMs = () => 0; ports.yieldTask = async () => {};
    const binding = createRelayBinding(ports), eose = vi.fn(), batches: string[][] = [];
    const callbacks = { batch: async (_s: number, wires: readonly string[]) => { batches.push([...wires]); return 'ack' as const; }, eose };
    const live = binding.live!({ endpoint, filter: { kinds: [1059], '#p': ['b'.repeat(64)], limit: 8 } }, callbacks, new AbortController().signal);
    const sent = binding.send(input, new AbortController().signal); await tick();
    expect(f.connections).toHaveLength(1); f.connections[0]!.resolve(); await tick();
    const req = f.connections[0]!.frames.map((frame) => JSON.parse(frame) as unknown[]).find((frame) => frame[0] === 'REQ')!;
    expect(req[2]).toEqual({ kinds: [1059], '#p': ['b'.repeat(64)], limit: 8 });
    f.connections[0]!.callbacks.receive(JSON.stringify(['EOSE', req[1]])); await tick(); expect(eose).toHaveBeenCalledOnce();
    expect(f.connections[0]!.frames.some((frame) => frame.startsWith('["CLOSE"'))).toBe(false);
    f.connections[0]!.callbacks.receive(ack); expect(await sent).toEqual({ kind: 'accepted' });
    // The one finite query slot is still free while the live REQ stands.
    const finite = binding.query!({ endpoint, filter: { kinds: [4460], authors: ['c'.repeat(64)], '#v': ['d'.repeat(32)], limit: 8 } }, { batch: async () => 'ack' }, new AbortController().signal); await tick();
    expect(f.connections[0]!.frames.filter((frame) => frame.startsWith('["REQ"'))).toHaveLength(2);
    binding.retain!(new Set()); expect(f.connections[0]!.close).toHaveBeenCalled();
    expect((await live.result).stop.kind).toBe('unavailable'); expect((await finite.result).stop.kind).toBe('unavailable');
    await binding.close();
  });
});

it('spec 05 §6: has room for three live subscriptions on each of four relays, and no more', async () => {
  const f = fixture(), ports = f.ports as RelayBindingPorts & { monotonicNowMs(): number; yieldTask(): Promise<void> }; ports.monotonicNowMs = () => 0; ports.yieldTask = async () => {};
  const binding = createRelayBinding(ports), stop = new AbortController(), open = Array.from({ length: 13 }, () => binding.live!({ endpoint, filter: { kinds: [4470], authors: ['b'.repeat(64)], limit: 32 } }, { batch: async () => 'ack' }, stop.signal)); await tick();
  expect((await open[12]!.result).stop).toEqual({ kind: 'unavailable', reason: 'busy' }); f.connections[0]!.resolve(); await tick(); await tick();
  expect(f.connections[0]!.frames.filter((frame) => frame.startsWith('["REQ"'))).toHaveLength(12); stop.abort(); await binding.close();
});

describe('spec 05 §6 a device read past the fourth relay', () => {
  const relays = Array.from({ length: 5 }, (_, at) => `wss://relay-${at + 1}.example/`);
  const filter = { kinds: [4460] as const, authors: ['c'.repeat(64)], '#v': ['d'.repeat(32)] };
  const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };
  const kindsOf = (frames: readonly string[]) => frames.map((frame) => (JSON.parse(frame) as unknown[])[0]);
  /** The pool as a catch-up pass finds it: live subscriptions on the first three relays, and relay 4's socket open since its own turn, with nothing on it (or, `busy`,
   * with a publication still waiting). Relay 4's native close is slow: it holds its slot until `retire`. */
  async function pool(busy = false) {
    const sockets: { endpoint: string; callbacks: ConnectionCallbacks; frames: string[]; open(): void; retire(): void; close: ReturnType<typeof vi.fn> }[] = [];
    const f = fixture(), ports = f.ports as RelayBindingPorts & { monotonicNowMs(): number; yieldTask(): Promise<void> };
    ports.monotonicNowMs = () => 0; ports.yieldTask = async () => {};
    ports.connectionFactory = (target, callbacks) => {
      let open!: () => void, retire!: () => void;
      const opened = new Promise<void>((yes) => { open = yes; }), retired = new Promise<void>((yes) => { retire = yes; });
      const socket = { endpoint: target, callbacks, frames: [] as string[], open, retire, close: vi.fn(() => { if (target !== relays[3]) retire(); }) };
      sockets.push(socket);
      return { retired, connect: () => opened, sendWire: (frame) => { socket.frames.push(frame); }, close: socket.close };
    };
    const binding = createRelayBinding(ports), stop = new AbortController(), lives: { cancel(): void }[] = [];
    for (const at of relays.slice(0, 3)) { lives.push(binding.live!({ endpoint: at, filter: { ...filter, limit: 8 } }, { batch: async () => 'ack' }, stop.signal)); await tick(); sockets.at(-1)!.open(); await tick(); }
    const sent = binding.send({ ...input, endpoint: relays[3]! }, stop.signal); await tick();
    const fourth = sockets.at(-1)!; fourth.open(); await tick();
    if (!busy) { fourth.callbacks.receive(ack); expect(await sent).toEqual({ kind: 'accepted' }); }
    expect(sockets.map((socket) => socket.endpoint)).toEqual(relays.slice(0, 4));
    const signal = new AbortController();
    const start = {
      comparison: () => binding.negentropy!({ endpoint: relays[4]!, filter }, Uint8Array.of(0x61), { exchange: async () => ({ kind: 'finished' }) }, signal.signal),
      query: () => binding.query!({ endpoint: relays[4]!, filter: { ...filter, limit: 8 } }, { batch: async () => 'ack' }, signal.signal),
    };
    const fire = (ms: number) => { for (const timer of [...f.timers]) if (timer.ms === ms) { f.timers.delete(timer); timer.fn(); } };
    return { binding, sockets, lives, fourth, start, signal, fire, async close() { fourth.retire(); stop.abort(); await binding.close(); } };
  }
  const watch = (operation: { result: Promise<{ stop: unknown }>; settled: Promise<void> }) => {
    const seen = { stop: null as unknown, settled: false };
    void operation.result.then((value) => { seen.stop = value.stop; }); void operation.settled.then(() => { seen.settled = true; });
    return seen;
  };

  it.each([['comparison', 'NEG-OPEN'], ['query', 'REQ']] as const)('a %s on a fifth relay waits for the idle fourth socket it asked to close, then runs', async (kind, opening) => {
    const f = await pool();
    const operation = f.start[kind](), seen = watch(operation); await settle();
    expect(f.fourth.close).toHaveBeenCalledOnce();
    expect(seen.stop).toBeNull();
    // A retiring socket still holds the budget: no fifth socket beside it.
    expect(f.sockets).toHaveLength(4);
    f.fourth.retire(); await settle();
    expect(f.sockets.map((socket) => socket.endpoint)).toEqual(relays);
    f.sockets[4]!.open(); await settle();
    expect(kindsOf(f.sockets[4]!.frames)).toEqual([opening]);
    for (const live of f.sockets.slice(0, 3)) expect(live.close).not.toHaveBeenCalled();
    operation.cancel(); await f.close();
  });
  it('a comparison with a slot free reads its scope once too, so the scope it was let in for is the one it asks for', async () => {
    const f = fixture(), ports = f.ports as RelayBindingPorts & { monotonicNowMs(): number; yieldTask(): Promise<void> };
    ports.monotonicNowMs = () => 0; ports.yieldTask = async () => {};
    const binding = createRelayBinding(ports), signal = new AbortController();
    let reads = 0;
    // A family scope the first time, the identity's gift wraps after that.
    const source = Object.defineProperty({ endpoint, filter }, 'filter', { enumerable: true, get() { return reads++ === 0 ? filter : { kinds: [1059], '#p': ['b'.repeat(64)] }; } });
    const operation = binding.negentropy!(source, Uint8Array.of(0x61), { exchange: async () => ({ kind: 'finished' }) }, signal.signal); await settle();
    expect(reads).toBe(1);
    f.connections[0]!.resolve(); await settle();
    const opening = JSON.parse(f.connections[0]!.frames[0]!) as unknown[];
    expect([opening[0], opening[2]]).toEqual(['NEG-OPEN', filter]);
    operation.cancel(); await binding.close();
  });
  it('a comparison that has to wait reads its scope once, and holds the one finite read while it does, so nothing started by the reading gets in first', async () => {
    const f = await pool(), nested: ReturnType<typeof watch>[] = [];
    let reads = 0;
    const source = Object.defineProperty({ endpoint: relays[4]!, filter }, 'filter', { enumerable: true, get() {
      reads++; nested.push(watch(f.start.query()), watch(f.start.comparison()));
      return filter;
    } });
    const operation = f.binding.negentropy!(source, Uint8Array.of(0x61), { exchange: async () => ({ kind: 'finished' }) }, f.signal.signal), seen = watch(operation); await settle();
    expect(reads).toBe(1);
    for (const each of nested) expect(each).toEqual({ stop: { kind: 'unavailable', reason: 'busy' }, settled: true });
    expect(seen.stop).toBeNull();
    f.fourth.retire(); await settle(); f.sockets[4]!.open(); await settle();
    expect(kindsOf(f.sockets[4]!.frames)).toEqual(['NEG-OPEN']); expect(reads).toBe(1);
    operation.cancel(); await f.close();
  });
  it.each(['comparison', 'query'] as const)('a waiting %s closes no second idle socket when something else ends meanwhile', async (kind) => {
    const f = await pool();
    // Relay 3's live subscription ends during the wait, which leaves its socket idle.
    const operation = f.start[kind](), seen = watch(operation); await settle();
    f.lives[2]!.cancel(); f.sockets[2]!.callbacks.receive(JSON.stringify(['CLOSED', JSON.parse(f.sockets[2]!.frames[0]!)[1], ''])); await settle();
    expect(seen.stop).toBeNull(); expect(f.fourth.close).toHaveBeenCalledOnce();
    expect(f.sockets[2]!.close).not.toHaveBeenCalled();
    f.fourth.retire(); await settle();
    expect(f.sockets.map((socket) => socket.endpoint)).toEqual(relays); expect(f.sockets[2]!.close).not.toHaveBeenCalled();
    operation.cancel(); await f.close();
  });
  it.each(['comparison', 'query'] as const)('a %s is busy at once when all four sockets have work on them', async (kind) => {
    const f = await pool(true);
    const seen = watch(f.start[kind]()); await settle();
    expect(seen).toEqual({ stop: { kind: 'unavailable', reason: 'busy' }, settled: true });
    expect(f.sockets).toHaveLength(4); expect(f.fourth.close).not.toHaveBeenCalled();
    await f.close();
  });
  it.each(['comparison', 'query'] as const)('a %s gives up as busy when the closing socket never goes, and leaves the one finite read free', async (kind) => {
    const f = await pool();
    const seen = watch(f.start[kind]()); await settle(); expect(seen.stop).toBeNull();
    f.fire(10_000); await settle();
    expect(seen).toEqual({ stop: { kind: 'unavailable', reason: 'busy' }, settled: true });
    f.fourth.retire(); await settle(); expect(f.sockets).toHaveLength(4);
    const next = watch(f.start.query()); await settle();
    expect(next.stop).toBeNull(); expect(f.sockets).toHaveLength(5);
    await f.close();
  });
  it.each([['comparison', 'cancel'], ['comparison', 'abort'], ['comparison', 'pause'], ['query', 'cancel'], ['query', 'abort'], ['query', 'pause']] as const)('a waiting %s ended by %s opens nothing once the socket has gone', async (kind, how) => {
    const f = await pool();
    const operation = f.start[kind](), seen = watch(operation); await settle(); expect(seen.stop).toBeNull();
    if (how === 'cancel') operation.cancel(); else if (how === 'abort') f.signal.abort(); else f.binding.pause!();
    await settle(); f.fourth.retire(); await settle();
    expect(seen).toEqual({ stop: { kind: 'unavailable', reason: 'cancelled' }, settled: true });
    expect(f.sockets).toHaveLength(4);
    await f.close();
  });
});
