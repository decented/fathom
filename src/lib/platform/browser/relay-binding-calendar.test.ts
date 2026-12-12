import { describe, expect, it, vi } from 'vitest';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { wireJson } from '../../core/events/wire';
import { createRelayBinding, type RelayBindingPorts } from './relay-binding';
import type { ConnectionCallbacks, RelayConnectionFactory } from './nostr-connection';
import type { CalendarReadFilter } from '../../app/calendar-transport';

// Spec 09 B.4/B.8: the third fixed role, "calendar": its own unauthenticated socket, never the device or identity one, sharing the pool's four sockets.
const id = 'a'.repeat(64), endpoint = 'wss://calendar.example/one';
const wire = JSON.stringify({ id, content: 'stored exact ciphertext fixture' });
const input = (target = endpoint, eventId = id) => ({ endpoint: target, eventId, eventWire: eventId === id ? wire : JSON.stringify({ id: eventId }) });
const ack = (eventId = id) => JSON.stringify(['OK', eventId, true, '']);
const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const SK = new Uint8Array(32).fill(0x07), PUB = getPublicKey(SK), D = 'cd'.repeat(16);
const metaFilter: CalendarReadFilter = { kinds: [30872], authors: [PUB], limit: 4 };
const entryFilter: CalendarReadFilter = { kinds: [30871], authors: [PUB], '#d': [D], limit: 512 };
const event = (kind: number, n = 0, sk = SK) => finalizeEvent({ kind, created_at: 1_800_000_000 + n, tags: [['d', D], ['n', '1']], content: 'c2VhbGVk' }, sk);

function fixture() {
  const connections: { endpoint: string; callbacks: ConnectionCallbacks; frames: string[]; open(): void; retire(): void; close: ReturnType<typeof vi.fn> }[] = [];
  let authLookups = 0;
  const auth = vi.fn(async (request: { endpoint: string; challenge: string }) => {
    const seed = new Uint8Array(32); seed[31] = 19;
    try {
      const signed = finalizeEvent({ kind: 22242, created_at: 123, tags: [['relay', request.endpoint], ['challenge', request.challenge]], content: '' }, seed);
      return { kind: 'signed' as const, eventId: signed.id, eventWire: JSON.stringify(signed) };
    } finally { seed.fill(0); }
  });
  const factory: RelayConnectionFactory = (target, callbacks) => {
    let open!: () => void, retire!: () => void;
    const connected = new Promise<void>(done => { open = done; });
    const retired = new Promise<void>(done => { retire = done; });
    const connection = { endpoint: target, callbacks, frames: [] as string[], open, retire, close: vi.fn(() => { retire(); }) };
    connections.push(connection);
    return { connect: () => connected, retired, close: connection.close, sendWire: frame => { connection.frames.push(frame); } };
  };
  const timers = new Set<{ ms: number; fn(): void }>();
  const ports: RelayBindingPorts = {
    principal: 'one-actual-device', connectionNonce: 'one-physical-pool', connectionFactory: factory,
    clock: { nowSeconds: () => 123 },
    timers: { schedule(ms, fn) { const t = { ms, fn }; timers.add(t); return () => { timers.delete(t); }; } },
    cancellation() { const c = new AbortController(); return { signal: c.signal, abort: () => c.abort() }; },
    monotonicNowMs: () => 1_000, yieldTask: async () => {},
  };
  Object.defineProperty(ports, 'authenticate', { enumerable: true, get() { authLookups++; return auth; } });
  const binding = createRelayBinding(ports);
  const fire = (ms: number) => { for (const timer of [...timers]) if (timer.ms === ms) { timers.delete(timer); timer.fn(); } };
  return { binding, connections, timers, auth, fire, get authLookups() { return authLookups; } };
}
type Fixture = ReturnType<typeof fixture>;
const sent = (connection: Fixture['connections'][number]) => connection.frames.map(frame => JSON.parse(frame) as unknown[]);

async function authenticateDevice(f: Fixture) {
  const pending = f.binding.send(input(), new AbortController().signal);
  const connection = f.connections.at(-1)!;
  connection.open(); await tick();
  connection.callbacks.receive('["AUTH","device-challenge"]');
  connection.callbacks.receive(JSON.stringify(['OK', id, false, 'auth-required: device']));
  await tick();
  const credential = JSON.parse(connection.frames.find(frame => JSON.parse(frame)[0] === 'AUTH')!)[1] as { id: string };
  connection.callbacks.receive(JSON.stringify(['OK', credential.id, true, ''])); await tick();
  connection.callbacks.receive(ack());
  expect(await pending).toEqual({ kind: 'accepted' });
  return connection;
}

/** Opens a calendar read's socket and returns it with the subscription its REQ named. */
async function startRead(f: Fixture, filter: CalendarReadFilter = entryFilter, signal = new AbortController().signal) {
  const read = f.binding.calendarRead({ endpoint, filter }, signal);
  const connection = f.connections.at(-1)!;
  connection.open(); await tick();
  const request = sent(connection)[0]!;
  return { read, connection, request, subscription: request[1] as string };
}

describe('the calendar publication role', () => {
  it('publishes on its own socket, apart from the device socket after device AUTH and from the identity socket', async () => {
    const f = fixture();
    try {
      const device = await authenticateDevice(f);
      const identity = f.binding.publishIdentity(input(), new AbortController().signal);
      f.connections[1]!.open(); await tick(); f.connections[1]!.callbacks.receive(ack());
      expect(await identity).toEqual({ kind: 'accepted' });
      const calendar = f.binding.beginCalendarPublication(input(), new AbortController().signal);
      expect(f.connections).toHaveLength(3);
      const socket = f.connections[2]!;
      socket.open(); await tick(); socket.callbacks.receive(ack());
      expect(await calendar.result).toEqual({ kind: 'accepted' });
      expect(socket.frames).toEqual(['["EVENT",' + wire + ']']);
      expect(device.frames.filter(frame => JSON.parse(frame)[0] === 'EVENT')).toHaveLength(2);
      expect(f.connections[1]!.frames).toEqual(['["EVENT",' + wire + ']']);
    } finally { await f.binding.close(); }
  });

  it('never looks up device AUTH, never answers a challenge, and maps a matching auth-required: OK to the refusal', async () => {
    const f = fixture();
    const connected = vi.fn(); f.binding.subscribeConnection(connected);
    try {
      const calendar = f.binding.beginCalendarPublication(input(), new AbortController().signal);
      const socket = f.connections[0]!;
      socket.open(); await tick();
      socket.callbacks.receive('["AUTH","calendar-challenge"]');
      socket.callbacks.receive(JSON.stringify(['OK', id, false, 'auth-required: calendar']));
      expect(await calendar.result).toEqual({ kind: 'unavailable', reason: 'authentication-required' });
      expect(f.authLookups).toBe(0); expect(f.auth).not.toHaveBeenCalled();
      expect(socket.frames).toEqual(['["EVENT",' + wire + ']']);
      expect(connected).not.toHaveBeenCalled();
      await calendar.settled;
      // The socket keeps the refusal for the next calendar event.
      const again = f.binding.beginCalendarPublication(input(endpoint, 'b'.repeat(64)), new AbortController().signal);
      expect(await again.result).toEqual({ kind: 'unavailable', reason: 'authentication-required' });
      expect(f.connections).toHaveLength(1);
    } finally { await f.binding.close(); }
  });

  it('shares the four-socket budget with the device and identity roles', async () => {
    const f = fixture();
    try {
      void f.binding.send(input('wss://a.example'), new AbortController().signal);
      void f.binding.publishIdentity(input('wss://a.example'), new AbortController().signal);
      void f.binding.beginCalendarPublication(input('wss://a.example'), new AbortController().signal).result;
      void f.binding.beginCalendarPublication(input('wss://b.example'), new AbortController().signal).result;
      for (const connection of f.connections) connection.open();
      await tick();
      expect(f.connections).toHaveLength(4);
      const fifth = f.binding.beginCalendarPublication(input('wss://c.example'), new AbortController().signal);
      expect(await fifth.result).toEqual({ kind: 'unavailable', reason: 'cancelled' });
      expect(f.connections).toHaveLength(4);
      const read = f.binding.calendarRead({ endpoint: 'wss://c.example', filter: metaFilter }, new AbortController().signal);
      await tick();
      expect(f.connections).toHaveLength(4);
      for (let i = 0; i <= 16; i++) { f.fire(10_000); await tick(); }
      expect(await read.result).toEqual({ stop: 'busy', events: [] });
      await read.settled;
    } finally { await f.binding.close(); }
  });
});

describe('the calendar read', () => {
  it('sends exactly the filter, collects the events, CLOSEs at EOSE and retires its socket', async () => {
    const f = fixture();
    const connected = vi.fn(); f.binding.subscribeConnection(connected);
    try {
      const { read, connection, request, subscription } = await startRead(f);
      expect(request).toEqual(['REQ', subscription, entryFilter]);
      const first = event(30871, 1), second = event(30871, 2);
      connection.callbacks.receive(JSON.stringify(['EVENT', subscription, first]));
      connection.callbacks.receive(JSON.stringify(['EVENT', 'someone-else', event(30871, 3)]));
      connection.callbacks.receive(JSON.stringify(['EVENT', subscription, event(30872, 4)]));
      connection.callbacks.receive(JSON.stringify(['EVENT', subscription, event(30871, 5, new Uint8Array(32).fill(9))]));
      connection.callbacks.receive('["NOTICE","hello"]');
      connection.callbacks.receive(JSON.stringify(['EVENT', subscription, second]));
      connection.callbacks.receive(JSON.stringify(['EOSE', subscription]));
      expect(await read.result).toEqual({ stop: 'eose', events: [wireJson(first), wireJson(second)] });
      expect(sent(connection)).toEqual([['REQ', subscription, entryFilter], ['CLOSE', subscription]]);
      expect(connection.close).toHaveBeenCalledOnce();
      await read.settled;
      expect(connected).not.toHaveBeenCalled(); expect(f.authLookups).toBe(0);
      // Its slot is free: the next read opens a fresh socket.
      const next = await startRead(f, metaFilter);
      expect(f.connections).toHaveLength(2);
      expect(next.request).toEqual(['REQ', next.subscription, metaFilter]);
      next.read.cancel();
      expect(await next.read.result).toEqual({ stop: 'cancelled', events: [] });
    } finally { await f.binding.close(); }
  });

  it('ignores an AUTH challenge and never answers it', async () => {
    const f = fixture();
    try {
      const { read, connection, subscription } = await startRead(f);
      connection.callbacks.receive('["AUTH","calendar-challenge"]'); await tick();
      connection.callbacks.receive(JSON.stringify(['EOSE', subscription]));
      expect(await read.result).toEqual({ stop: 'eose', events: [] });
      expect(sent(connection).map(frame => frame[0])).toEqual(['REQ', 'CLOSE']);
      expect(f.authLookups).toBe(0); expect(f.auth).not.toHaveBeenCalled();
    } finally { await f.binding.close(); }
  });

  it.each([
    ['CLOSED', 'error: shutting down', 'closed'],
    ['CLOSED with restricted: (a refusal for good)', 'restricted: no', 'restricted'],
    ['CLOSED with blocked: (a refusal for good)', 'blocked: not here', 'blocked'],
    ['CLOSED with auth-required:', 'auth-required: show yourself', 'auth-required'],
  ])('ends at %s, and CLOSEs after it', async (_name, message, stop) => {
    const f = fixture();
    try {
      const { read, connection, subscription } = await startRead(f);
      const kept = event(30871, 1);
      connection.callbacks.receive(JSON.stringify(['EVENT', subscription, kept]));
      connection.callbacks.receive(JSON.stringify(['CLOSED', subscription, message]));
      expect(await read.result).toEqual({ stop, events: [wireJson(kept)] });
      expect(sent(connection)).toEqual([['REQ', subscription, entryFilter], ['CLOSE', subscription]]);
      expect(f.auth).not.toHaveBeenCalled();
      await read.settled;
    } finally { await f.binding.close(); }
  });

  it('ends at 15 seconds as a timeout and CLOSEs', async () => {
    const f = fixture();
    try {
      const { read, connection, subscription } = await startRead(f);
      expect([...f.timers].map(timer => timer.ms)).toContain(15_000);
      f.fire(15_000);
      expect(await read.result).toEqual({ stop: 'timeout', events: [] });
      expect(sent(connection)).toEqual([['REQ', subscription, entryFilter], ['CLOSE', subscription]]);
      await read.settled;
    } finally { await f.binding.close(); }
  });

  it('ends as failed when the socket fails, and cancelled on abort', async () => {
    const f = fixture();
    try {
      const { read, connection } = await startRead(f);
      connection.callbacks.closed();
      expect(await read.result).toEqual({ stop: 'failed', events: [] });
      await read.settled;
      const controller = new AbortController();
      const second = await startRead(f, metaFilter, controller.signal);
      controller.abort();
      expect(await second.read.result).toEqual({ stop: 'cancelled', events: [] });
      expect(sent(second.connection).map(frame => frame[0])).toEqual(['REQ', 'CLOSE']);
      await second.read.settled;
    } finally { await f.binding.close(); }
  });

  it('ends at 512 events with `limit` when the relay sends more', async () => {
    const f = fixture();
    try {
      const { read, connection, subscription } = await startRead(f);
      const one = JSON.stringify(['EVENT', subscription, event(30871, 1)]);
      for (let i = 0; i < 512; i++) connection.callbacks.receive(one);
      connection.callbacks.receive(one);
      const result = await read.result;
      expect(result.stop).toBe('limit'); expect(result.events).toHaveLength(512);
      expect(sent(connection).at(-1)).toEqual(['CLOSE', subscription]);
    } finally { await f.binding.close(); }
  });

  it('refuses a filter that is not one of the reader\'s two as failed, opening nothing', async () => {
    const f = fixture();
    try {
      const read = f.binding.calendarRead({ endpoint, filter: { ...metaFilter, limit: 5 } as unknown as CalendarReadFilter }, new AbortController().signal);
      expect(await read.result).toEqual({ stop: 'failed', events: [] });
      expect(f.connections).toHaveLength(0);
    } finally { await f.binding.close(); }
  });

  it('waits for a calendar publication on the same relay to finish, then reads on the calendar socket and retires it', async () => {
    const f = fixture();
    try {
      const publication = f.binding.beginCalendarPublication(input(), new AbortController().signal);
      f.connections[0]!.open(); await tick();
      const read = f.binding.calendarRead({ endpoint, filter: metaFilter }, new AbortController().signal);
      await tick();
      expect(f.connections[0]!.frames).toEqual(['["EVENT",' + wire + ']']);
      f.connections[0]!.callbacks.receive(ack());
      expect(await publication.result).toEqual({ kind: 'accepted' });
      await publication.settled; await tick();
      expect(f.connections).toHaveLength(1);
      const request = sent(f.connections[0]!).find(frame => frame[0] === 'REQ')!;
      expect(request[2]).toEqual(metaFilter);
      f.connections[0]!.callbacks.receive(JSON.stringify(['EOSE', request[1]]));
      expect(await read.result).toEqual({ stop: 'eose', events: [] });
      await read.settled;
      expect(f.connections[0]!.close).toHaveBeenCalledOnce();
    } finally { await f.binding.close(); }
  });
});
