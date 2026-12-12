import { describe, expect, it, vi } from 'vitest';
import { getPublicKey, finalizeEvent } from 'nostr-tools/pure';
import { fakeClock } from '../../../../test/fake-signer/clock';
import { fromHex } from '../../core/bytes';
import { wireJson } from '../../core/events/wire';
import type { FiniteFactQuery } from '../../core/sync/finite-receive-types';
import { createRelayBinding } from './relay-binding';
import type { ConnectionCallbacks, RelayConnectionFactory } from './nostr-connection';
import type { NegentropyExchangeReply, NegentropyQueryScope } from './finite-negentropy-types';

// G2-02 (spec 05 §6, the live lane and catch-up rules): a device socket carries live REQs, a comparison and publications together. Each frame that names a
// subscription goes only to the operation that minted that id, so a frame meant for one machine never counts against another machine's limits.
const secret = fromHex('01'.repeat(32), 32), author = getPublicKey(secret), tier = 'ab'.repeat(16), endpoint = 'wss://relay.fixture.example';
const query: FiniteFactQuery = { endpoint, filter: { kinds: [4460], authors: [author], '#v': [tier], limit: 128 } };
const scope: NegentropyQueryScope = { endpoint, filter: { kinds: [4460], authors: [author], '#v': [tier] } };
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
  const receive = (value: unknown) => connections[0]!.callbacks.receive(typeof value === 'string' ? value : JSON.stringify(value));
  const frames = (name: string) => connections[0]!.frames.filter(frame => frame.startsWith(`["${name}",`)).map(frame => JSON.parse(frame) as unknown[]);
  /** A live REQ and a comparison on one device socket, both open and with their subscription ids. */
  async function both() {
    const batch = vi.fn(async () => 'ack' as const), exchange = vi.fn(async (): Promise<NegentropyExchangeReply> => ({ kind: 'finished' }));
    const live = binding.live!(query, { batch }, new AbortController().signal); await flush(); connections[0]!.open(); await flush();
    const neg = binding.negentropy!(scope, Uint8Array.of(0x61), { exchange }, new AbortController().signal); await flush();
    expect(connections).toHaveLength(1);
    const liveSub = frames('REQ')[0]![1] as string, negSub = frames('NEG-OPEN')[0]![1] as string;
    expect(liveSub).not.toBe(negSub);
    const state = (op: { result: Promise<unknown> }) => { let done = false; void op.result.then(() => { done = true; }); return { get done() { return done; } }; };
    return { live, neg, liveSub, negSub, batch, exchange, liveState: state(live), negState: state(neg) };
  }
  return { binding, clock, connections, receive, frames, both };
}

describe('a device socket routes each frame by subscription id (G2-02)', () => {
  it('a live REQ that receives a large NEG-MSG meant for the comparison keeps running', async () => {
    const f = fixture(), s = await f.both();
    f.receive(['NEG-MSG', s.negSub, '61'.repeat(20_000)]); await flush();
    expect(s.liveState.done).toBe(false); expect(f.connections[0]!.close).not.toHaveBeenCalled();
    f.receive(['EVENT', s.liveSub, event]); await flush();
    expect(s.batch).toHaveBeenCalledWith(1, [wireJson(event)]);
    await f.binding.close(); f.connections[0]!.retire();
  });
  it('a comparison that receives a many-tag EVENT meant for a live REQ does not retire the socket', async () => {
    const f = fixture(), s = await f.both();
    const junk = { ...event, tags: Array.from({ length: 20 }, (_, n) => ['t', String(n)]) };
    f.receive(['EVENT', s.liveSub, junk]); await flush();
    expect(s.negState.done).toBe(false); expect(f.connections[0]!.close).not.toHaveBeenCalled();
    f.receive(['NEG-MSG', s.negSub, '61']); await flush();
    expect(await s.neg.result).toMatchObject({ stop: { kind: 'finished' } });
    await f.binding.close(); f.connections[0]!.retire();
  });
  it('foreign frames never charge a live REQ\'s control budget', async () => {
    const f = fixture(), s = await f.both();
    for (let i = 0; i < 1100; i++) f.receive(['EVENT', s.negSub, event]);
    await flush(); expect(s.liveState.done).toBe(false);
    await f.binding.close(); f.connections[0]!.retire();
  });
  it('a frame naming a subscription nobody owns is dropped for everyone, and escaped or odd ids too', async () => {
    const f = fixture(), s = await f.both();
    f.receive(['NEG-MSG', 'nobody', '61'.repeat(20_000)]); f.receive('["EVENT","a\\"b",' + JSON.stringify(event) + ']'); f.receive('[ "EOSE" , "nobody" ]');
    await flush(); expect(s.liveState.done).toBe(false); expect(s.negState.done).toBe(false);
    await f.binding.close(); f.connections[0]!.retire();
  });
  it('a publication\'s OK frames never charge a live REQ\'s control budget; an OK for nobody\'s event and AUTH still fan out', async () => {
    const f = fixture(), s = await f.both();
    const pub = f.binding.send({ endpoint, eventId: event.id, eventWire: wireJson(event) }, new AbortController().signal); await flush();
    f.receive(['OK', event.id, true, '']);
    for (let i = 0; i < 1100; i++) f.receive(['OK', event.id, true, 'duplicate: already have this event']);
    await flush(); expect(await pub).toEqual({ kind: 'accepted' }); expect(s.liveState.done).toBe(false);
    f.receive(['AUTH', 'c']); await flush(); expect(s.liveState.done).toBe(false);
    await f.binding.close(); f.connections[0]!.retire();
  });
  it('a frame with no subscription id still reaches every machine as before (a NOTICE over the control limit ends the comparison)', async () => {
    const f = fixture(), s = await f.both();
    f.receive(['NOTICE', 'x'.repeat(20_000)]); await flush();
    expect(await s.neg.result).toMatchObject({ stop: { kind: 'bounded', reason: 'frame-limit' } });
    await f.binding.close(); f.connections[0]!.retire();
  });
});
