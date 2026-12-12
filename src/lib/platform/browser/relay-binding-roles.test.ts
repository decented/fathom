import { describe, expect, it, vi } from 'vitest';
import { finalizeEvent } from 'nostr-tools/pure';
import { createRelayBinding, type RelayBindingPorts } from './relay-binding';
import type { ConnectionCallbacks, RelayConnectionFactory } from './nostr-connection';

const id = 'a'.repeat(64), endpoint = 'wss://roles.example//vault/?x=2&x=1';
const wire = JSON.stringify({ id, content: 'stored exact ciphertext fixture' });
const input = { endpoint, eventId: id, eventWire: wire };
const ack = JSON.stringify(['OK', id, true, '']);
const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

function fixture() {
  const connections: { endpoint: string; callbacks: ConnectionCallbacks; frames: string[]; open(): void; retire(): void; close: ReturnType<typeof vi.fn> }[] = [];
  let authLookups = 0;
  const auth = vi.fn(async (request: { endpoint: string; challenge: string }) => {
    const seed = new Uint8Array(32); seed[31] = 19;
    try {
      const event = finalizeEvent({ kind: 22242, created_at: 123, tags: [['relay', request.endpoint], ['challenge', request.challenge]], content: '' }, seed);
      return { kind: 'signed' as const, eventId: event.id, eventWire: JSON.stringify(event) };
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
  return { binding, ports, connections, timers, auth, get authLookups() { return authLookups; } };
}

async function authenticateDevice(f: ReturnType<typeof fixture>) {
  const pending = f.binding.send(input, new AbortController().signal);
  const connection = f.connections.at(-1)!;
  connection.open(); await tick();
  connection.callbacks.receive('["AUTH","device-challenge"]');
  connection.callbacks.receive(JSON.stringify(['OK', id, false, 'auth-required: device']));
  await tick();
  const credential = JSON.parse(connection.frames.find(frame => JSON.parse(frame)[0] === 'AUTH')!)[1] as { id: string };
  connection.callbacks.receive(JSON.stringify(['OK', credential.id, true, ''])); await tick();
  connection.callbacks.receive(ack);
  expect(await pending).toEqual({ kind: 'accepted' });
  expect(f.auth).toHaveBeenCalledOnce();
  return connection;
}

describe('fixed relay publication roles', () => {
  it('identity publication owns a separate socket after actual device AUTH', async () => {
    const f = fixture();
    try {
      const device = await authenticateDevice(f);
      const pending = f.binding.publishIdentity(input, new AbortController().signal);
      expect(f.connections).toHaveLength(2);
      const identity = f.connections[1]!;
      identity.open(); await tick(); identity.callbacks.receive(ack);
      expect(await pending).toEqual({ kind: 'accepted' });
      expect(identity.frames).toEqual(['["EVENT",' + wire + ']']);
      expect(device.frames.filter(frame => JSON.parse(frame)[0] === 'EVENT')).toHaveLength(2);
    } finally { await f.binding.close(); }
  });

  it('identity publication never even looks up the device AUTH capability', async () => {
    const f = fixture();
    try {
      const pending = f.binding.publishIdentity(input, new AbortController().signal);
      f.connections[0]!.open(); await tick();
      expect(f.authLookups).toBe(0);
      f.connections[0]!.callbacks.receive(ack);
      expect(await pending).toEqual({ kind: 'accepted' });
      expect(f.auth).not.toHaveBeenCalled();
    } finally { await f.binding.close(); }
  });

  it('captures identity endpoint and exact wire before asynchronous connection work', async () => {
    const f = fixture(), mutable = { ...input };
    try {
      const pending = f.binding.publishIdentity(mutable, new AbortController().signal);
      mutable.endpoint = 'wss://other.example/'; mutable.eventId = 'b'.repeat(64); mutable.eventWire = '{}';
      f.connections[0]!.open(); await tick();
      expect(f.connections[0]!.endpoint).toBe(endpoint);
      expect(f.connections[0]!.frames).toEqual(['["EVENT",' + wire + ']']);
      f.connections[0]!.callbacks.receive(ack); expect(await pending).toEqual({ kind: 'accepted' });
    } finally { await f.binding.close(); }
  });

  it('owns a matching synchronous AUTH refusal during actual EVENT dispatch', async () => {
    const f = fixture(), original = f.ports.connectionFactory;
    f.ports.connectionFactory = (url, callbacks) => {
      const connection = original(url, callbacks);
      return { ...connection, sendWire(frame) { connection.sendWire(frame); callbacks.receive(JSON.stringify(['OK', id, false, 'auth-required: synchronous'])); } };
    };
    try {
      const pending = f.binding.publishIdentity(input, new AbortController().signal);
      let outcome: unknown; void pending.then(value => { outcome = value; });
      f.connections[0]!.open(); await tick();
      expect(outcome).toEqual({ kind: 'unavailable', reason: 'authentication-required' });
      expect(f.authLookups).toBe(0); expect(f.timers.size).toBe(0);
      await pending;
    } finally { await f.binding.close(); }
  });

  it('matching auth-required without a challenge is unavailable and cannot fall back or churn', async () => {
    const f = fixture();
    try {
      const first = f.binding.publishIdentity(input, new AbortController().signal);
      const identity = f.connections[0]!; identity.open(); await tick();
      identity.callbacks.receive(JSON.stringify(['OK', 'b'.repeat(64), false, 'auth-required: other event']));
      identity.callbacks.receive(JSON.stringify(['OK', id, false, 'auth-required: login']));
      expect(await first).toEqual({ kind: 'unavailable', reason: 'authentication-required' });
      expect(f.authLookups).toBe(0); expect(f.auth).not.toHaveBeenCalled();
      expect(f.timers.size).toBe(0);
      expect(await f.binding.publishIdentity(input, new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'authentication-required' });
      expect(f.connections).toHaveLength(1);
      expect(identity.frames).toEqual(['["EVENT",' + wire + ']']);
      await authenticateDevice(f);
      const lookups = f.authLookups;
      expect(await f.binding.publishIdentity(input, new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'authentication-required' });
      expect(f.authLookups).toBe(lookups);
      expect(f.connections).toHaveLength(2);
    } finally { await f.binding.close(); }
  });

  it('unsolicited identity challenges never become AUTH or a challenge-loop error', async () => {
    const f = fixture();
    try {
      const pending = f.binding.publishIdentity(input, new AbortController().signal);
      const identity = f.connections[0]!; identity.open(); await tick();
      for (let i = 0; i < 6; i++) identity.callbacks.receive(JSON.stringify(['AUTH', 'challenge-' + i]));
      identity.callbacks.receive(ack);
      expect(await pending).toEqual({ kind: 'accepted' });
      expect(f.authLookups).toBe(0); expect(f.auth).not.toHaveBeenCalled();
      expect(identity.frames).toEqual(['["EVENT",' + wire + ']']);
    } finally { await f.binding.close(); }
  });

  it('an owned identity publication settles its logical result before its physical terminal, as a device one does (the Worker reads a terminal first as a protocol error)', async () => {
    const f = fixture();
    try {
      for (const role of ['identity', 'device'] as const) {
        const order: string[] = [];
        const operation = role === 'identity' ? f.binding.beginIdentityPublication(input, new AbortController().signal) : f.binding.beginSend(input, new AbortController().signal);
        void operation.result.then(outcome => order.push(`result:${outcome.kind}`));
        void operation.settled.then(() => order.push('settled'));
        const connection = f.connections.at(-1)!; connection.open(); await tick();
        connection.callbacks.receive(ack); await tick();
        expect([role, order[0]]).toEqual([role, 'result:accepted']);
      }
    } finally { await f.binding.close(); }
  });

  it('shares four physical slots across roles and keeps retiring slots until actual proof', async () => {
    const f = fixture();
    try {
      const pending = ['1', '2'].flatMap(suffix => [
        f.binding.send({ ...input, endpoint: endpoint + suffix }, new AbortController().signal),
        f.binding.publishIdentity({ ...input, endpoint: endpoint + suffix }, new AbortController().signal),
      ]);
      expect(f.connections).toHaveLength(4);
      for (const c of f.connections) { c.close.mockImplementation(() => {}); c.open(); }
      await tick();
      const fifth = f.binding.publishIdentity({ ...input, endpoint: endpoint + '3' }, new AbortController().signal);
      expect(f.connections).toHaveLength(4);
      expect(await fifth).toEqual({ kind: 'unavailable', reason: 'cancelled' });
      for (const c of f.connections) c.callbacks.receive(ack);
      expect(await Promise.all(pending)).toEqual(pending.map(() => ({ kind: 'accepted' })));
      expect(await f.binding.publishIdentity({ ...input, endpoint: endpoint + '3' }, new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'cancelled' });
      expect(f.connections[0]!.close).toHaveBeenCalledOnce();
      const heldRetirement = f.binding.send({ ...input, endpoint: endpoint + '3' }, new AbortController().signal);
      expect(f.connections).toHaveLength(4);
      expect(await heldRetirement).toEqual({ kind: 'unavailable', reason: 'cancelled' });
      expect(f.connections).toHaveLength(4);
      f.connections[0]!.retire(); await tick();
      const fresh = f.binding.publishIdentity({ ...input, endpoint: endpoint + '3' }, new AbortController().signal);
      expect(f.connections).toHaveLength(5);
      f.connections[4]!.open(); await tick(); f.connections[4]!.callbacks.receive(ack);
      expect(await fresh).toEqual({ kind: 'accepted' });
    } finally { await f.binding.close(); for (const c of f.connections) c.retire(); }
  });

  it('identity opens cannot notify the device receipt-reset subscriber', async () => {
    const f = fixture(), opened: unknown[] = [];
    f.binding.subscribeConnection(event => opened.push(event));
    try {
      const identity = f.binding.publishIdentity(input, new AbortController().signal);
      f.connections[0]!.open(); await tick(); f.connections[0]!.callbacks.receive(ack); await identity;
      expect(opened).toEqual([]);
      const device = f.binding.send(input, new AbortController().signal);
      f.connections[1]!.open(); await tick(); f.connections[1]!.callbacks.receive(ack); await device;
      expect(opened).toEqual([{ endpoint, connectionId: 'one-physical-pool:2' }]);
    } finally { await f.binding.close(); }
  });

  it('one role cancellation and late frames cannot finish the other role', async () => {
    const f = fixture(), stop = new AbortController();
    try {
      const device = f.binding.send(input, new AbortController().signal);
      const identity = f.binding.publishIdentity(input, stop.signal);
      for (const c of f.connections) c.open(); await tick();
      stop.abort(); expect(await identity).toEqual({ kind: 'unavailable', reason: 'cancelled' });
      let deviceDone = false; void device.then(() => { deviceDone = true; });
      f.connections[1]!.callbacks.receive(ack); await tick(); expect(deviceDone).toBe(false);
      f.connections[0]!.callbacks.receive(ack); expect(await device).toEqual({ kind: 'accepted' });
      const fresh = f.binding.publishIdentity(input, new AbortController().signal); await tick();
      expect(f.connections).toHaveLength(2);
      f.connections[1]!.callbacks.receive(ack); expect(await fresh).toEqual({ kind: 'accepted' });
      expect(f.authLookups).toBe(1); expect(f.auth).not.toHaveBeenCalled();
    } finally { await f.binding.close(); }
  });

  it('pause retires both roles and late old-role closes cannot delete the fresh other role', async () => {
    const f = fixture();
    try {
      const before = [f.binding.send(input, new AbortController().signal), f.binding.publishIdentity(input, new AbortController().signal)];
      for (const c of f.connections) c.open(); await tick();
      f.binding.pause(); await tick();
      expect(await Promise.all(before)).toEqual(before.map(() => ({ kind: 'unavailable', reason: 'cancelled' })));
      const fresh = f.binding.publishIdentity(input, new AbortController().signal);
      f.connections[2]!.open(); await tick();
      for (const c of f.connections.slice(0, 2)) { c.callbacks.closed(); c.callbacks.receive(ack); }
      f.connections[2]!.callbacks.receive(ack); expect(await fresh).toEqual({ kind: 'accepted' });
    } finally { await f.binding.close(); }
  });

  describe('identity-addressed reads (spec 05 §6)', () => {
    const person = 'c'.repeat(64);
    const wrap = finalizeEvent({ kind: 1059, created_at: 100, tags: [['p', person]], content: 'sealed' }, new Uint8Array(32).fill(7));
    const junk = finalizeEvent({ kind: 1059, created_at: 100, tags: [['p', person], ['p', 'd'.repeat(64)]], content: 'junk' }, new Uint8Array(32).fill(8));
    const query = { endpoint, filter: { kinds: [1059] as const, '#p': [person] as const, limit: 16, since: 0 } };
    const subscriptionOf = (frames: string[]) => (JSON.parse(frames.find(frame => JSON.parse(frame)[0] === 'REQ')!) as unknown[])[1] as string;

    it('read on the unauthenticated identity socket, never the device one, ignoring AUTH challenges; well-formed junk is handed on for the inbox to count and skip', async () => {
      const f = fixture();
      try {
        const device = await authenticateDevice(f);
        const batches: string[][] = [];
        const operation = f.binding.identityQuery!(query, { batch: async (_sequence, wires) => { batches.push([...wires]); return 'ack'; } }, new AbortController().signal);
        await tick();
        expect(f.connections).toHaveLength(2);
        const identity = f.connections[1]!;
        identity.open(); await tick();
        identity.callbacks.receive('["AUTH","identity-challenge"]');
        const sub = subscriptionOf(identity.frames);
        identity.callbacks.receive(JSON.stringify(['EVENT', sub, junk]));
        identity.callbacks.receive(JSON.stringify(['EVENT', sub, { ...junk, sig: 'not a signature' }]));
        identity.callbacks.receive(JSON.stringify(['EVENT', sub, wrap]));
        identity.callbacks.receive(JSON.stringify(['EOSE', sub]));
        const summary = await operation.result;
        expect(summary.stop.kind).toBe('eose');
        // The malformed frame is dropped in the Worker; the well-formed junk reaches the page, which skips it (identity-inbox.ts).
        expect(batches.flat().map(value => (JSON.parse(value) as { id: string }).id)).toEqual([junk.id, wrap.id]);
        expect(identity.frames.some(frame => JSON.parse(frame)[0] === 'AUTH')).toBe(false);
        expect(device.frames.some(frame => JSON.parse(frame)[0] === 'REQ')).toBe(false);
        expect(f.auth).toHaveBeenCalledOnce();
      } finally { await f.binding.close(); }
    });

    /** Live subscriptions on the first three relays hold three device sockets, as the live lane does (spec 05 §6). */
    async function liveOn(f: ReturnType<typeof fixture>, endpoints: string[]) {
      for (const at of endpoints) {
        f.binding.live!({ endpoint: at, filter: { kinds: [1059] as const, '#p': ['e'.repeat(64)] as const, limit: 16, since: 0 } }, { batch: async () => 'ack' }, new AbortController().signal);
        await tick();
        f.connections.at(-1)!.open(); await tick();
      }
    }
    /** One identity read of `at`, answered with `events` then EOSE; resolves with what the page saw once the read has settled (its socket closed). */
    async function readIdentity(f: ReturnType<typeof fixture>, at: string, events: unknown[]) {
      const seen: string[] = [];
      const operation = f.binding.identityQuery!({ ...query, endpoint: at }, { batch: async (_sequence, wires) => { seen.push(...wires.map(value => (JSON.parse(value) as { id: string }).id)); return 'ack'; } }, new AbortController().signal);
      for (let i = 0; i < 8 && !f.connections.some(c => c.endpoint === at && !c.frames.length && !c.close.mock.calls.length); i++) await tick();
      const socket = [...f.connections].reverse().find(c => c.endpoint === at && !c.close.mock.calls.length && !c.frames.some(frame => frame.includes('"#p":["e')))!;
      expect(socket).toBeDefined();
      socket.open(); await tick();
      const sub = subscriptionOf(socket.frames);
      for (const event of events) socket.callbacks.receive(JSON.stringify(['EVENT', sub, event]));
      socket.callbacks.receive(JSON.stringify(['EOSE', sub]));
      const summary = await operation.result;
      await operation.settled;
      expect(socket.close).toHaveBeenCalled();
      return { stop: summary.stop, seen };
    }
    for (const count of [3, 4]) {
      it(`with live sockets on the first three relays, an identity read of each of ${count} relays in turn gets a socket (each retires its own when done)`, async () => {
        const f = fixture(), relays = Array.from({ length: count }, (_, i) => `wss://relay-${i + 1}.example/`);
        try {
          await liveOn(f, relays.slice(0, 3));
          for (const at of relays) {
            const read = await readIdentity(f, at, at === relays[1] || at === relays[2] ? [wrap] : []);
            expect([at, read.stop.kind]).toEqual([at, 'eose']);
            expect(read.seen).toEqual(at === relays[1] || at === relays[2] ? [wrap.id] : []);
          }
          expect(f.auth).not.toHaveBeenCalled();
        } finally { await f.binding.close(); }
      });
    }

    it('an identity read waits for the pool\'s fourth slot to free (held by a publication) instead of failing busy', async () => {
      const f = fixture(), relays = ['wss://relay-1.example/', 'wss://relay-2.example/', 'wss://relay-3.example/', 'wss://relay-4.example/'];
      try {
        await liveOn(f, relays.slice(0, 3));
        const publishing = f.binding.publishIdentity({ ...input, endpoint: relays[3]! }, new AbortController().signal);
        const publication = f.connections.at(-1)!; publication.open(); await tick();
        let outcome: unknown = null;
        const operation = f.binding.identityQuery!({ ...query, endpoint: relays[0]! }, { batch: async () => 'ack' }, new AbortController().signal);
        void operation.result.then(value => { outcome = value; });
        await tick();
        expect(outcome).toBeNull();
        expect(f.connections).toHaveLength(4);
        publication.callbacks.receive(ack);
        expect(await publishing).toEqual({ kind: 'accepted' });
        for (let i = 0; i < 4; i++) await tick();
        expect(f.connections).toHaveLength(5);
        const socket = f.connections[4]!;
        expect(socket.endpoint).toBe(relays[0]);
        socket.open(); await tick();
        socket.callbacks.receive(JSON.stringify(['EOSE', subscriptionOf(socket.frames)]));
        expect((await operation.result).stop.kind).toBe('eose');
      } finally { await f.binding.close(); }
    });

    it('an identity comparison waiting for the pool\'s fourth slot closes an idle socket holding it, rather than waiting out the limit and reporting busy', async () => {
      const f = fixture(), relays = ['wss://relay-1.example/', 'wss://relay-2.example/', 'wss://relay-3.example/', 'wss://relay-4.example/'];
      try {
        await liveOn(f, relays.slice(0, 3));
        // An identity publication that has finished leaves its socket open with nothing on it.
        const publishing = f.binding.publishIdentity({ ...input, endpoint: relays[3]! }, new AbortController().signal);
        const publication = f.connections.at(-1)!; publication.open(); await tick();
        publication.callbacks.receive(ack);
        expect(await publishing).toEqual({ kind: 'accepted' });
        const scope = { endpoint: relays[0]!, filter: { kinds: [1059] as const, '#p': [person] as [string] } };
        let outcome: unknown = null;
        const operation = f.binding.identityNegentropy!(scope, new Uint8Array([0x61]), { exchange: async () => ({ kind: 'finished' as const }) }, new AbortController().signal);
        void operation.result.then(value => { outcome = value; });
        for (let i = 0; i < 6; i++) await tick();
        expect(outcome).toBeNull();
        expect(f.connections).toHaveLength(5);
        expect(f.connections[4]!.endpoint).toBe(relays[0]);
        // Exactly the idle publication socket gave way: no live socket closed, and the comparison's own socket answered no AUTH challenge.
        expect(publication.close).toHaveBeenCalledOnce();
        for (const live of f.connections.slice(0, 3)) expect(live.close).not.toHaveBeenCalled();
        expect(f.connections[4]!.frames.filter(frame => JSON.parse(frame)[0] === 'AUTH')).toEqual([]);
        expect(f.auth).not.toHaveBeenCalled();
        operation.cancel();
      } finally { await f.binding.close(); }
    });

    it('an identity comparison waiting on its own busy identity socket closes no idle socket elsewhere', async () => {
      const f = fixture(), relays = ['wss://relay-1.example/', 'wss://relay-2.example/', 'wss://relay-3.example/', 'wss://relay-4.example/'];
      try {
        await liveOn(f, relays.slice(0, 2));
        // Relay 3: a finished identity publication leaves an idle socket. Relay 4: an identity publication still in flight holds the last slot.
        const finished = f.binding.publishIdentity({ ...input, endpoint: relays[2]! }, new AbortController().signal);
        const idle = f.connections.at(-1)!; idle.open(); await tick(); idle.callbacks.receive(ack);
        expect(await finished).toEqual({ kind: 'accepted' });
        const busy = f.binding.publishIdentity({ ...input, endpoint: relays[3]! }, new AbortController().signal);
        const own = f.connections.at(-1)!; own.open(); await tick();
        expect(f.connections).toHaveLength(4);
        const scope = { endpoint: relays[3]!, filter: { kinds: [1059] as const, '#p': [person] as [string] } };
        const operation = f.binding.identityNegentropy!(scope, new Uint8Array([0x61]), { exchange: async () => ({ kind: 'finished' as const }) }, new AbortController().signal);
        for (let i = 0; i < 6; i++) await tick();
        // It waits for its own socket to free; the idle socket on another relay is not its to take.
        expect(idle.close).not.toHaveBeenCalled();
        expect(f.connections).toHaveLength(4);
        own.callbacks.receive(ack);
        expect(await busy).toEqual({ kind: 'accepted' });
        for (let i = 0; i < 6; i++) await tick();
        expect(idle.close).not.toHaveBeenCalled();
        expect(f.connections).toHaveLength(4);
        operation.cancel();
      } finally { await f.binding.close(); }
    });

    it('an identity comparison waiting for a slot closes one socket at a time: a retiring socket is already freeing the slot it needs', async () => {
      const f = fixture(), relays = ['wss://relay-1.example/', 'wss://relay-2.example/', 'wss://relay-3.example/', 'wss://relay-4.example/'];
      try {
        await liveOn(f, relays.slice(0, 2));
        const finished = f.binding.publishIdentity({ ...input, endpoint: relays[2]! }, new AbortController().signal);
        const idle = f.connections.at(-1)!; idle.open(); await tick(); idle.callbacks.receive(ack);
        expect(await finished).toEqual({ kind: 'accepted' });
        const sending = f.binding.send({ ...input, endpoint: relays[3]! }, new AbortController().signal);
        const device = f.connections.at(-1)!; device.open(); await tick();
        // The idle socket's native close is slow: it keeps holding its slot until retired by hand.
        idle.close.mockImplementation(() => {});
        const scope = { endpoint: relays[0]!, filter: { kinds: [1059] as const, '#p': [person] as [string] } };
        const operation = f.binding.identityNegentropy!(scope, new Uint8Array([0x61]), { exchange: async () => ({ kind: 'finished' as const }) }, new AbortController().signal);
        for (let i = 0; i < 6; i++) await tick();
        expect(idle.close).toHaveBeenCalledOnce();
        // The send settling wakes the waiter while the first eviction is still retiring: it must not close a second socket for the one slot it needs.
        device.callbacks.receive(ack);
        expect(await sending).toEqual({ kind: 'accepted' });
        for (let i = 0; i < 6; i++) await tick();
        expect(device.close).not.toHaveBeenCalled();
        expect(f.connections).toHaveLength(4);
        idle.retire();
        for (let i = 0; i < 6; i++) await tick();
        expect(f.connections).toHaveLength(5);
        expect(f.connections[4]!.endpoint).toBe(relays[0]);
        expect(device.close).not.toHaveBeenCalled();
        operation.cancel();
      } finally { await f.binding.close(); }
    });

    it('a windowless identity comparison runs on the identity socket, never authenticates, and retires its socket', async () => {
      const f = fixture();
      try {
        const device = await authenticateDevice(f);
        const scope = { endpoint, filter: { kinds: [1059] as const, '#p': [person] as [string] } };
        const operation = f.binding.identityNegentropy!(scope, new Uint8Array([0x61, 0x00, 0x00]), { exchange: async () => ({ kind: 'finished' }) }, new AbortController().signal);
        await tick();
        const identity = f.connections[1]!;
        identity.open(); await tick();
        const open = identity.frames.map(frame => JSON.parse(frame) as unknown[]).find(frame => frame[0] === 'NEG-OPEN')!;
        expect(open[2]).toEqual({ kinds: [1059], '#p': [person] });
        identity.callbacks.receive('["AUTH","identity-challenge"]');
        identity.callbacks.receive(JSON.stringify(['NEG-ERR', open[1], 'auth-required: sign in']));
        expect((await operation.result).stop).toEqual({ kind: 'unavailable', reason: 'auth-unavailable' });
        await operation.settled;
        expect(identity.close).toHaveBeenCalled();
        expect(identity.frames.some(frame => JSON.parse(frame)[0] === 'AUTH')).toBe(false);
        expect(device.frames.some(frame => JSON.parse(frame)[0] === 'NEG-OPEN')).toBe(false);
        expect(f.auth).toHaveBeenCalledOnce();
        // Each role compares only its own scope.
        expect((await f.binding.negentropy!(scope, new Uint8Array([0x61, 0x00, 0x00]), { exchange: async () => ({ kind: 'finished' }) }, new AbortController().signal).result).stop).toEqual({ kind: 'error', code: 'protocol' });
      } finally { await f.binding.close(); }
    });

    it('a relay that demands AUTH ends it as not read, without a challenge, a signature or a device AUTH lookup', async () => {
      const f = fixture();
      try {
        const operation = f.binding.identityQuery!(query, { batch: async () => 'ack' }, new AbortController().signal);
        await tick();
        const identity = f.connections[0]!;
        identity.open(); await tick();
        identity.callbacks.receive(JSON.stringify(['CLOSED', subscriptionOf(identity.frames), 'auth-required: sign in']));
        expect((await operation.result).stop).toEqual({ kind: 'unavailable', reason: 'auth-unavailable' });
        expect(identity.frames.some(frame => JSON.parse(frame)[0] === 'AUTH')).toBe(false);
        expect(f.authLookups).toBe(0); expect(f.auth).not.toHaveBeenCalled();
      } finally { await f.binding.close(); }
    });
  });
});
