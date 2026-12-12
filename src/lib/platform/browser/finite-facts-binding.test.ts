import { describe, expect, it, vi } from 'vitest';
import { getPublicKey, finalizeEvent } from 'nostr-tools/pure';
import { fakeClock } from '../../../../test/fake-signer/clock';
import { fromHex } from '../../core/bytes';
import { wireJson } from '../../core/events/wire';
import type { FiniteFactQuery } from '../../core/sync/finite-receive-types';
import { SILENT_TIMEOUT_NOTE } from '../../core/sync/relay-size';
import { createRelayBinding } from './relay-binding';
import type { ConnectionCallbacks, RelayConnectionFactory } from './nostr-connection';
const secret = fromHex('01'.repeat(32), 32), author = getPublicKey(secret), tier = 'ab'.repeat(16), endpoint = 'wss://relay.fixture.example';
const query: FiniteFactQuery = { endpoint, filter: { kinds: [4460], authors: [author], '#v': [tier], limit: 128 } };
const event = finalizeEvent({ kind: 4460, created_at: 123, tags: [['v', tier], ['c', '1']], content: 'opaque' }, secret);
const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
function fixture() {
  const clock = fakeClock(0), connections: { callbacks: ConnectionCallbacks; frames: string[]; open(): void; retire(): void; close: ReturnType<typeof vi.fn> }[] = [];
  const factory: RelayConnectionFactory = (_endpoint, callbacks) => {
    let open!: () => void, reject!: (reason: unknown) => void, retire!: () => void;
    const connected = new Promise<void>((a, b) => { open = a; reject = b; }), retired = new Promise<void>((done) => { retire = done; });
    const row = { callbacks, frames: [] as string[], open, retire() { reject(new Error('closed')); retire(); }, close: vi.fn() }; connections.push(row);
    return { retired, connect: () => connected, sendWire: (frame) => { row.frames.push(frame); }, close: row.close };
  };
  const binding = createRelayBinding({ principal: 'actual-device', connectionNonce: 'ab'.repeat(16), connectionFactory: factory,
    monotonicNowMs: () => clock.nowMs(), yieldTask: async () => {}, clock: { nowSeconds: () => 123 }, timers: clock,
    cancellation() { const controller = new AbortController(); return { signal: controller.signal, abort: () => controller.abort() }; } });
  return { binding, clock, connections };
}

describe('finite receive in the bounded relay pool', () => {
  it('returns healthy EOSE sockets to the same pool without native close or whole-worker retirement', async () => {
    const f = fixture(), batch = vi.fn(async () => 'ack' as const), op = f.binding.query!(query, { batch }, new AbortController().signal); await flush();
    f.connections[0]!.open(); await flush(); const sub = JSON.parse(f.connections[0]!.frames[0]!)[1] as string;
    f.connections[0]!.callbacks.receive(JSON.stringify(['EVENT', sub, event])); f.connections[0]!.callbacks.receive(JSON.stringify(['EOSE', sub]));
    expect(await op.result).toMatchObject({ stop: { kind: 'eose' }, deliveredEvents: 1 }); await op.settled; expect(f.connections[0]!.close).not.toHaveBeenCalled();
    const pub = f.binding.send({ endpoint, eventId: event.id, eventWire: wireJson(event) }, new AbortController().signal); await flush(); expect(f.connections).toHaveLength(1);
    f.connections[0]!.callbacks.receive(JSON.stringify(['OK', event.id, true, ''])); expect(await pub).toEqual({ kind: 'accepted' }); await f.binding.close(); f.connections[0]!.retire();
  });
  it('keeps cancelled connecting sockets and one query admission held until actual native retirement', async () => {
    const f = fixture(), controller = new AbortController(), batch = vi.fn(async () => 'ack' as const);
    const op = f.binding.query!(query, { batch }, controller.signal); await flush(); controller.abort(); expect(await op.result).toMatchObject({ stop: { kind: 'unavailable', reason: 'cancelled' } });
    let settled = false; void op.settled.then(() => { settled = true; }); await flush(); expect(settled).toBe(false); expect(f.connections[0]!.close).toHaveBeenCalledTimes(1);
    expect((await f.binding.query!(query, { batch }, new AbortController().signal).result).stop).toEqual({ kind: 'unavailable', reason: 'busy' });
    const pubs = Array.from({ length: 3 }, (_, n) => f.binding.send({ endpoint: `wss://other-${n}.example`, eventId: event.id, eventWire: wireJson(event) }, new AbortController().signal));
    expect(f.connections).toHaveLength(4); expect(await f.binding.send({ endpoint: 'wss://fifth.example', eventId: event.id, eventWire: wireJson(event) }, new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    f.connections[0]!.retire(); await op.settled; await f.binding.close(); for (const connection of f.connections) connection.retire(); await Promise.all(pubs);
  });
  it('shares one socket between a query and a publication and gives a second query no hidden queue', async () => {
    const f = fixture(), batch = vi.fn(async () => 'ack' as const), op = f.binding.query!(query, { batch }, new AbortController().signal); await flush(); f.connections[0]!.open(); await flush();
    const sub = JSON.parse(f.connections[0]!.frames[0]!)[1] as string;
    const pub = f.binding.send({ endpoint, eventId: event.id, eventWire: wireJson(event) }, new AbortController().signal); await flush();
    expect(f.connections).toHaveLength(1); expect(f.connections[0]!.frames.some(frame => frame.startsWith('["EVENT",'))).toBe(true);
    const second = f.binding.query!({ ...query, endpoint: 'wss://other.example' }, { batch: async () => 'ack' }, new AbortController().signal);
    expect((await second.result).stop).toEqual({ kind: 'unavailable', reason: 'busy' }); expect(f.connections).toHaveLength(1);
    // Frames fan out: the publication ignores the subscription, the query treats the OK as foreign.
    f.connections[0]!.callbacks.receive(JSON.stringify(['EVENT', sub, event])); f.connections[0]!.callbacks.receive(JSON.stringify(['OK', event.id, true, '']));
    expect(await pub).toEqual({ kind: 'accepted' });
    f.connections[0]!.callbacks.receive(JSON.stringify(['EOSE', sub]));
    expect(await op.result).toMatchObject({ stop: { kind: 'eose' }, deliveredEvents: 1 }); await op.settled; expect(f.connections[0]!.close).not.toHaveBeenCalled();
    await f.binding.close(); f.connections[0]!.retire();
  });
  it('one operation leaving a shared opening socket keeps the handshake for the others', async () => {
    const f = fixture(), controller = new AbortController(), op = f.binding.query!(query, { batch: async () => 'ack' }, controller.signal); await flush();
    const pub = f.binding.send({ endpoint, eventId: event.id, eventWire: wireJson(event) }, new AbortController().signal); await flush();
    expect(f.connections).toHaveLength(1);
    controller.abort(); expect((await op.result).stop).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(f.connections[0]!.close).not.toHaveBeenCalled();
    f.connections[0]!.open(); await flush(); await op.settled;
    expect(f.connections[0]!.frames.filter(frame => frame.startsWith('["EVENT",'))).toHaveLength(1); expect(f.connections[0]!.frames.some(frame => frame.startsWith('["REQ",'))).toBe(false);
    f.connections[0]!.callbacks.receive(JSON.stringify(['OK', event.id, true, ''])); expect(await pub).toEqual({ kind: 'accepted' });
    await f.binding.close(); f.connections[0]!.retire();
  });
  it('routes each operation\'s AUTH on a shared socket to its own provider', async () => {
    const f = fixture(), signed = (challenge: string) => { const auth = finalizeEvent({ kind: 22242, created_at: 123, tags: [['relay', endpoint], ['challenge', challenge]], content: '' }, secret); return { kind: 'signed' as const, eventId: auth.id, eventWire: wireJson(auth) }; };
    const queryAuth = vi.fn(async (request: { challenge: string }) => signed(request.challenge)), publicationAuth = vi.fn(async (request: { challenge: string }) => signed(request.challenge));
    const op = f.binding.query!(query, { batch: async () => 'ack', authenticate: queryAuth }, new AbortController().signal); await flush(); f.connections[0]!.open(); await flush();
    const sub = JSON.parse(f.connections[0]!.frames[0]!)[1] as string;
    const pub = f.binding.send({ endpoint, eventId: event.id, eventWire: wireJson(event) }, new AbortController().signal, publicationAuth); await flush();
    f.connections[0]!.callbacks.receive(JSON.stringify(['AUTH', 'shared-challenge']));
    f.connections[0]!.callbacks.receive(JSON.stringify(['OK', event.id, false, 'auth-required: device'])); await flush();
    expect(publicationAuth).toHaveBeenCalledTimes(1); expect(queryAuth).not.toHaveBeenCalled();
    f.connections[0]!.callbacks.receive(JSON.stringify(['CLOSED', sub, 'auth-required: device'])); await flush();
    expect(queryAuth).toHaveBeenCalledTimes(1); expect(publicationAuth).toHaveBeenCalledTimes(1);
    op.cancel(); await op.result; f.binding.pause(); expect((await pub).kind).toBe('unavailable');
    await f.binding.close(); f.connections[0]!.retire(); await op.settled;
  });
  it('opening timeout returns promptly but never treats close return as settled evidence', async () => {
    const f = fixture(), op = f.binding.query!(query, { batch: async () => 'ack' }, new AbortController().signal); await flush(); await f.clock.advance(10000);
    expect((await op.result).stop).toEqual({ kind: 'error', code: 'timeout' }); let settled = false; void op.settled.then(() => { settled = true; }); await flush(); expect(settled).toBe(false);
    f.connections[0]!.open(); await flush(); expect(f.connections[0]!.frames).toEqual([]); f.connections[0]!.retire(); await op.settled; await f.binding.close();
  });
});

it('retains query acquisition through cancellation reentry and cleans timers installed after synchronous cancellation', async () => {
  for (const during of ['factory', 'timer'] as const) {
    const controller = new AbortController(), clock = fakeClock(0); let retire!: () => void, binding!: ReturnType<typeof createRelayBinding>, nested: ReturnType<NonNullable<typeof binding.query>> | null = null;
    const retired = new Promise<void>((done) => { retire = done; }), connect = vi.fn(async () => {}), close = vi.fn(), remove = vi.fn();
    binding = createRelayBinding({ principal: 'device', connectionNonce: 'pool', clock: { nowSeconds: () => 0 }, monotonicNowMs: () => 0, yieldTask: async () => {},
      cancellation() { const c = new AbortController(); return { signal: c.signal, abort: () => c.abort() }; },
      timers: { schedule() { if (during === 'timer') controller.abort(); return remove; } },
      connectionFactory() {
        if (during === 'factory') { controller.abort(); nested = binding.query!(query, { batch: async () => 'ack' }, new AbortController().signal); }
        return { retired, connect, close, sendWire() {} };
      } });
    const op = binding.query!(query, { batch: async () => 'ack' }, controller.signal); await flush(); expect((await op.result).stop).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    if (nested) expect((await (nested as import('../../app/finite-receive').FiniteFactReceiveTransportOperation).result).stop).toEqual({ kind: 'unavailable', reason: 'busy' });
    expect(connect).not.toHaveBeenCalled(); expect(close).toHaveBeenCalledTimes(1); if (during === 'timer') expect(remove).toHaveBeenCalled();
    let settled = false; void op.settled.then(() => { settled = true; }); await clock.advance(1); expect(settled).toBe(false); retire(); await op.settled; await binding.close();
  }
});

it('reuses a healthy socket across narrower author/tier/time scopes without reviving old-subscription input', async () => {
  const f = fixture(), firstBatch = vi.fn(async () => 'ack' as const), first = f.binding.query!(query, { batch: firstBatch }, new AbortController().signal); await flush(); f.connections[0]!.open(); await flush();
  const firstSub = JSON.parse(f.connections[0]!.frames[0]!)[1] as string; f.connections[0]!.callbacks.receive(JSON.stringify(['EVENT', firstSub, event])); f.connections[0]!.callbacks.receive(JSON.stringify(['EOSE', firstSub]));
  await first.result; await first.settled;
  const secondSecret = fromHex('02'.repeat(32), 32), secondAuthor = getPublicKey(secondSecret), secondTier = 'cd'.repeat(16);
  const newer = finalizeEvent({ kind: 4460, created_at: 124, tags: [['v', secondTier], ['c', '1']], content: 'other opaque scope' }, secondSecret);
  const secondQuery: FiniteFactQuery = { endpoint, filter: { kinds: [4460], authors: [secondAuthor], '#v': [secondTier], limit: 128, since: 124, until: 124 } }, secondBatch = vi.fn(async () => 'ack' as const);
  const second = f.binding.query!(secondQuery, { batch: secondBatch }, new AbortController().signal); await flush();
  const requests = f.connections[0]!.frames.filter((frame) => frame.startsWith('["REQ",')).map((frame) => JSON.parse(frame)); const secondSub = requests[1][1] as string;
  expect(secondSub).not.toBe(firstSub); expect(f.connections).toHaveLength(1);
  f.connections[0]!.callbacks.receive(JSON.stringify(['EVENT', firstSub, event])); f.connections[0]!.callbacks.receive(JSON.stringify(['EVENT', secondSub, newer])); f.connections[0]!.callbacks.receive(JSON.stringify(['EOSE', secondSub]));
  expect(await second.result).toMatchObject({ stop: { kind: 'eose' }, receivedEvents: 1, deliveredEvents: 1 }); await second.settled;
  expect(secondBatch).toHaveBeenCalledExactlyOnceWith(1, [wireJson(newer)]); expect(f.connections[0]!.close).not.toHaveBeenCalled(); await f.binding.close(); f.connections[0]!.retire();
});

// Review R6-01: no ping watches a device socket, so a path that died without a close was reused for ever. A timeout on a socket that heard nothing since the
// operation started retires that socket (live on it ends with an error), and the next use opens a new one; a socket that heard anything is kept.
describe('a silent timeout retires a dead device socket (spec 05 §6)', () => {
  const pubInput = { endpoint, eventId: event.id, eventWire: wireJson(event) };
  async function withLive(f: ReturnType<typeof fixture>) {
    const live = f.binding.live!(query, { batch: async () => 'ack' }, new AbortController().signal); await flush(); f.connections[0]!.open(); await flush();
    const sub = JSON.parse(f.connections[0]!.frames[0]!)[1] as string; f.connections[0]!.callbacks.receive(JSON.stringify(['EOSE', sub])); await flush();
    return { live, sub };
  }
  it('a publication timing out with no frame heard drops the socket for every operation on it; the next send opens a new socket', async () => {
    const f = fixture(), { live } = await withLive(f);
    const pub = f.binding.beginSend(pubInput, new AbortController().signal); await flush(); expect(f.connections).toHaveLength(1);
    await f.clock.advance(15000);
    expect(await pub.result).toEqual({ kind: 'refused', note: SILENT_TIMEOUT_NOTE }); // the dead-socket timeout mark (a timeout to every reader but the fact outbox)
    expect((await live.result).stop).toEqual({ kind: 'error', code: 'connection' }); expect(f.connections[0]!.close).toHaveBeenCalledTimes(1);
    // The timed-out attempt owns the dead socket's retirement, as on every other drop.
    let settled = false; void pub.settled.then(() => { settled = true; }); await flush(); expect(settled).toBe(false);
    f.connections[0]!.retire(); await pub.settled; await live.settled;
    const next = f.binding.send(pubInput, new AbortController().signal); await flush(); expect(f.connections).toHaveLength(2);
    f.connections[1]!.open(); await flush(); f.connections[1]!.callbacks.receive(JSON.stringify(['OK', event.id, true, ''])); expect(await next).toEqual({ kind: 'accepted' });
    await f.binding.close(); f.connections[1]!.retire();
  });
  it('a second publication in flight on the dropped socket settles with a connection error and is free to be sent again on a new socket', async () => {
    const f = fixture(), { live } = await withLive(f);
    const other = finalizeEvent({ kind: 4460, created_at: 124, tags: [['v', tier], ['c', '2']], content: 'opaque' }, secret);
    const otherInput = { endpoint, eventId: other.id, eventWire: wireJson(other) };
    const pub = f.binding.beginSend(pubInput, new AbortController().signal); await flush();
    await f.clock.advance(5000);
    const second = f.binding.beginSend(otherInput, new AbortController().signal); await flush(); expect(f.connections).toHaveLength(1);
    expect(f.connections[0]!.frames.filter(frame => frame.startsWith('["EVENT",'))).toHaveLength(2);
    await f.clock.advance(10000);
    expect(await pub.result).toEqual({ kind: 'refused', note: SILENT_TIMEOUT_NOTE }); // the dead-socket timeout mark (a timeout to every reader but the fact outbox)
    expect(await second.result).toEqual({ kind: 'error', code: 'connection' });
    f.connections[0]!.retire(); await pub.settled; await second.settled; await live.settled;
    // Its own retry (the outbox's backoff) goes out on a new socket; the dead one's publication places are free again.
    const again = f.binding.send(otherInput, new AbortController().signal); await flush(); expect(f.connections).toHaveLength(2);
    f.connections[1]!.open(); await flush(); f.connections[1]!.callbacks.receive(JSON.stringify(['OK', other.id, true, ''])); expect(await again).toEqual({ kind: 'accepted' });
    await f.binding.close(); f.connections[1]!.retire();
  });
  it('keeps a socket that heard a frame while the publication waited: a slow relay is not reconnected', async () => {
    const f = fixture(), { live, sub } = await withLive(f);
    const pub = f.binding.send(pubInput, new AbortController().signal); await flush();
    await f.clock.advance(10000); f.connections[0]!.callbacks.receive(JSON.stringify(['EVENT', sub, event])); await f.clock.advance(5000);
    expect(await pub).toEqual({ kind: 'error', code: 'timeout' }); expect(f.connections[0]!.close).not.toHaveBeenCalled();
    let ended = false; void live.result.then(() => { ended = true; }); await flush(); expect(ended).toBe(false);
    const next = f.binding.send(pubInput, new AbortController().signal); await flush(); expect(f.connections).toHaveLength(1);
    f.connections[0]!.callbacks.receive(JSON.stringify(['OK', event.id, true, ''])); expect(await next).toEqual({ kind: 'accepted' });
    live.cancel(); await f.binding.close(); f.connections[0]!.retire(); await live.settled;
  });
  it('a finite query timing out with no frame heard drops the socket too; one that heard events keeps it', async () => {
    const f = fixture(), { live } = await withLive(f);
    const op = f.binding.query!(query, { batch: async () => 'ack' }, new AbortController().signal); await flush();
    await f.clock.advance(90000);
    expect((await op.result).stop).toEqual({ kind: 'error', code: 'timeout' }); await flush();
    expect(f.connections[0]!.close).toHaveBeenCalledTimes(1); expect((await live.result).stop).toEqual({ kind: 'error', code: 'connection' });
    f.connections[0]!.retire(); await op.settled; await live.settled;
    const heard = f.binding.query!(query, { batch: async () => 'ack' }, new AbortController().signal); await flush(); expect(f.connections).toHaveLength(2);
    f.connections[1]!.open(); await flush(); const sub = JSON.parse(f.connections[1]!.frames[0]!)[1] as string;
    f.connections[1]!.callbacks.receive(JSON.stringify(['EVENT', sub, event])); await f.clock.advance(90000);
    expect((await heard.result).stop).toEqual({ kind: 'error', code: 'timeout' }); await heard.settled; expect(f.connections[1]!.close).not.toHaveBeenCalled();
    await f.binding.close(); f.connections[1]!.retire();
  });
});
