import { describe, expect, it, vi } from 'vitest';
import { beginRelayPublication, MAX_AUTH_CHALLENGES, MAX_RELAY_CHALLENGE_CHARS, MAX_RELAY_FRAME_CHARS, MAX_RELAY_MESSAGE_CHARS, parseRelayFrame, RELAY_ACK_TIMEOUT_MS, type DeviceAuthRequest, type DeviceAuthResult, type RelayPublicationOutcome, type RelayPublicationPorts, type RelayTimers } from './relay-protocol';

const EVENT = 'ab'.repeat(32), OTHER = 'cd'.repeat(32), ENDPOINT = 'wss://relay.example/strict?x=1';
// An already verified stored wire, intentionally not reserialized by the protocol module.
const WIRE = '{ "id" : "' + EVENT + '", "content" : "keep \\n \\u0061 verbatim" }';
const ack = (id: string, accepted: unknown, message: unknown = '') => JSON.stringify(['OK', id, accepted, message]);
const challenge = (text: string) => JSON.stringify(['AUTH', text]);
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function clock() {
  let now = 100_000, next = 0;
  const callbacks = new Map<number, { at: number; callback(): void }>();
  const schedule = vi.fn((ms: number, callback: () => void) => {
    const id = ++next;
    callbacks.set(id, { at: now + ms, callback });
    return () => { callbacks.delete(id); };
  });
  return {
    nowSeconds: () => Math.floor(now / 1000), schedule,
    pending: () => callbacks.size,
    async advance(ms: number) {
      const until = now + ms;
      let count = 0;
      for (;;) {
        const due = [...callbacks].filter(([, entry]) => entry.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        if (++count > 100) throw new Error('timer spin');
        callbacks.delete(due[0]); now = due[1].at; due[1].callback(); await flush();
      }
      now = until; await flush();
    },
  };
}
function signed(request: DeviceAuthRequest, n = 1, createdAt = 100): Extract<DeviceAuthResult, { kind: 'signed' }> {
  const eventId = n.toString(16).padStart(64, '0');
  return { kind: 'signed', eventId, eventWire: JSON.stringify({ id: eventId, pubkey: 'ef'.repeat(32), created_at: createdAt, kind: 22242,
    tags: [['relay', request.endpoint], ['challenge', request.challenge]], content: '', sig: '12'.repeat(64) }) };
}
function world(options: { signal?: AbortSignal; auth?: boolean; timers?: RelayTimers; send?: RelayPublicationPorts['sendWire']; authenticate?: RelayPublicationPorts['authenticate'] } = {}) {
  const time = clock();
  const wires: { frame: string; signal: AbortSignal }[] = [];
  const requests: { request: DeviceAuthRequest; signal: AbortSignal }[] = [];
  const controllers: AbortController[] = [];
  const authenticate = vi.fn((request: DeviceAuthRequest, signal: AbortSignal) => {
    requests.push({ request, signal });
    return options.authenticate ? options.authenticate(request, signal) : Promise.resolve(signed(request, requests.length));
  });
  const ports: RelayPublicationPorts = {
    sendWire: vi.fn((frame, signal) => { wires.push({ frame, signal }); return options.send?.(frame, signal); }),
    ...(options.auth === false ? {} : { authenticate }), clock: time, timers: options.timers ?? time,
    cancellation: vi.fn(() => { const controller = new AbortController(); controllers.push(controller); return controller; }),
  };
  const op = beginRelayPublication({ endpoint: ENDPOINT, eventId: EVENT, eventWire: WIRE, ...(options.signal ? { signal: options.signal } : {}) }, ports);
  let outcome: RelayPublicationOutcome | undefined;
  void op.result.then((value) => { outcome = value; });
  return { op, ports, time, wires, requests, controllers, outcome: () => outcome };
}

describe('bounded total raw relay parsing', () => {
  it('recognizes only exact typed OK/AUTH frame shapes', () => {
    expect(parseRelayFrame(ack(EVENT, true))).toEqual({ kind: 'ack', eventId: EVENT, accepted: true, message: '' });
    expect(parseRelayFrame(ack(EVENT, false, 'duplicate: retained'))).toMatchObject({ accepted: false });
    expect(parseRelayFrame(challenge('exact\\"挑战'))).toEqual({ kind: 'challenge', challenge: 'exact\\"挑战' });
    expect(parseRelayFrame(challenge(''))).toEqual({ kind: 'challenge', challenge: '' });
    for (const raw of [undefined, null, 1, true, 1n, Symbol('x'), {}, [], new Uint8Array(), new Proxy({}, { get() { throw new Error('must not touch'); } }), '', '{', '{}', 'null', '42',
      ack(EVENT, 'true'), ack(EVENT, 1), ack(EVENT, null), ack(EVENT, {}, ''), ack(EVENT, true, null),
      JSON.stringify(['OK', EVENT, true]), JSON.stringify(['OK', EVENT, true, '', 'extra']), ack(EVENT.toUpperCase(), true), ack('abc', true),
      JSON.stringify(['AUTH', {}]), JSON.stringify(['AUTH', 'a', 'extra']), JSON.stringify(['NOTICE', 'accepted']), JSON.stringify(['EOSE', EVENT])]) {
      expect(parseRelayFrame(raw)).toBeNull();
    }
  });
  it('bounds raw parsing, messages and challenges before they can retain unbounded data', () => {
    const parse = vi.spyOn(JSON, 'parse');
    expect(parseRelayFrame(' '.repeat(MAX_RELAY_FRAME_CHARS + 1))).toBeNull();
    expect(parse).not.toHaveBeenCalled(); parse.mockRestore();
    expect(parseRelayFrame(ack(EVENT, false, 'x'.repeat(MAX_RELAY_MESSAGE_CHARS)))).not.toBeNull();
    expect(parseRelayFrame(ack(EVENT, false, 'x'.repeat(MAX_RELAY_MESSAGE_CHARS + 1)))).toBeNull();
    expect(parseRelayFrame(challenge('x'.repeat(MAX_RELAY_CHALLENGE_CHARS)))).not.toBeNull();
    expect(parseRelayFrame(challenge('x'.repeat(MAX_RELAY_CHALLENGE_CHARS + 1)))).toBeNull();
    expect(parseRelayFrame('['.repeat(7000) + '0' + ']'.repeat(7000))).toBeNull();
  });
});

describe('EVENT acknowledgement authority and wire identity', () => {
  it.each([[true, ''], [true, 'anything'], [false, 'duplicate: already have it']] as const)('accepts only matching EVENT true or explicit duplicate compatibility (%s,%s)', async (accepted, message) => {
    const w = world();
    expect(w.wires.map((value) => value.frame)).toEqual(['["EVENT",' + WIRE + ']']);
    w.op.receive(ack(EVENT, accepted, message));
    expect(await w.op.result).toEqual({ kind: 'accepted' });
    expect(w.time.pending()).toBe(0); expect(w.wires[0]!.signal.aborted).toBe(true);
  });
  it.each(['blocked: denied', 'x duplicate: retained', 'Duplicate: wrong case', ' duplicate: leading whitespace', ''])('does not turn ordinary false ACK into acceptance: %s', async (message) => {
    const w = world(); w.op.receive(ack(EVENT, false, message));
    expect(await w.op.result).toEqual({ kind: 'refused', note: message });
  });
  it('ignores wrong IDs, notices, EOSE and malformed truthiness without extending the ACK deadline', async () => {
    const w = world();
    await w.time.advance(14_999);
    for (const raw of [ack(OTHER, true), ack(EVENT, 'true'), JSON.stringify(['NOTICE', 'duplicate: yes']), JSON.stringify(['EOSE', EVENT]), 'not-json']) w.op.receive(raw);
    expect(w.outcome()).toBeUndefined(); expect(w.time.schedule).toHaveBeenCalledTimes(1);
    await w.time.advance(1); expect(await w.op.result).toEqual({ kind: 'error', code: 'timeout' });
    w.op.receive(ack(EVENT, true)); expect(w.outcome()).toEqual({ kind: 'error', code: 'timeout' });
  });
  it('does not mistake a queued write for an ACK; bounded send waits and failures cannot override a terminal ACK', async () => {
    const send = deferred<void>(); const w = world({ send: () => send.promise });
    await w.time.advance(RELAY_ACK_TIMEOUT_MS); expect(await w.op.result).toEqual({ kind: 'error', code: 'timeout' });
    send.reject(new Error('late send failure')); await flush(); expect(w.outcome()).toEqual({ kind: 'error', code: 'timeout' });
    const accepted = world({ send: async () => { throw new Error('send failed'); } });
    accepted.op.receive(ack(EVENT, true)); await flush(); expect(await accepted.op.result).toEqual({ kind: 'accepted' });
  });
  it.each([false, true])('maps a %s synchronous wire failure to a connection error', async (synchronous) => {
    const w = world({ send: () => { if (synchronous) throw new Error('failed'); return Promise.reject(new Error('failed')); } });
    expect(await w.op.result).toEqual({ kind: 'error', code: 'connection' }); expect(w.time.pending()).toBe(0);
  });
});

describe('separate NIP-42 authentication lifecycle', () => {
  it('waits for matching AUTH true before resending the exact stored EVENT, then still requires its ACK', async () => {
    const w = world();
    w.op.receive(challenge('one'));
    expect(w.requests).toEqual([]);
    w.op.receive(ack(EVENT, false, 'auth-required: authenticate')); await flush();
    expect(w.requests[0]!.request).toEqual({ endpoint: ENDPOINT, challenge: 'one' });
    expect(w.wires).toHaveLength(2); expect(w.wires[1]!.frame).toBe('["AUTH",' + signed(w.requests[0]!.request).eventWire + ']');
    w.op.receive(ack(OTHER, true)); await flush(); expect(w.wires).toHaveLength(2);
    w.op.receive(ack(signed(w.requests[0]!.request).eventId, true)); await flush();
    expect(w.wires).toHaveLength(3); expect(w.wires[2]!.frame).toBe(w.wires[0]!.frame); expect(w.outcome()).toBeUndefined();
    w.op.receive(ack(EVENT, true)); expect(await w.op.result).toEqual({ kind: 'accepted' });
    expect(w.time.pending()).toBe(0);
  });
  it('supports challenge arriving after auth-required and ignores repeated required/challenge messages without extending deadlines', async () => {
    const w = world(); w.op.receive(ack(EVENT, false, 'auth-required: wait'));
    await w.time.advance(10_000); w.op.receive(ack(EVENT, false, 'auth-required: repeat'));
    expect(w.time.schedule).toHaveBeenCalledTimes(2);
    w.op.receive(challenge('later')); await flush();
    expect(w.requests).toHaveLength(1);
    const timers = w.time.schedule.mock.calls.length;
    w.op.receive(challenge('later')); w.op.receive(ack(EVENT, false, 'auth-required: repeat again'));
    expect(w.requests).toHaveLength(1); expect(w.time.schedule).toHaveBeenCalledTimes(timers);
    await w.time.advance(RELAY_ACK_TIMEOUT_MS); expect(await w.op.result).toEqual({ kind: 'error', code: 'timeout' });
  });
  it('times out waiting for a challenge and ignores arbitrary AUTH ACKs without an AUTH send', async () => {
    const w = world(); w.op.receive(ack(EVENT, false, 'auth-required: no challenge'));
    w.op.receive(ack('0'.repeat(64), true));
    await w.time.advance(RELAY_ACK_TIMEOUT_MS); expect(await w.op.result).toEqual({ kind: 'error', code: 'timeout' });
    expect(w.requests).toEqual([]); expect(w.wires).toHaveLength(1);
  });
  it.each(['duplicate: already authenticated', 'auth-required: no', 'blocked: denied'])('AUTH false remains refusal even with message %s', async (message) => {
    const w = world(); w.op.receive(challenge('one')); w.op.receive(ack(EVENT, false, 'auth-required: yes')); await flush();
    w.op.receive(ack(signed(w.requests[0]!.request).eventId, false, message));
    expect(await w.op.result).toEqual({ kind: 'refused', note: message }); expect(w.wires).toHaveLength(2);
  });
  it('bounds local authentication and AUTH ACK to a single shared 15-second budget', async () => {
    const signing = deferred<DeviceAuthResult>(); const w = world({ authenticate: () => signing.promise });
    w.op.receive(challenge('one')); w.op.receive(ack(EVENT, false, 'auth-required: yes')); await flush();
    await w.time.advance(14_000); signing.resolve(signed(w.requests[0]!.request)); await flush();
    expect(w.wires).toHaveLength(2);
    await w.time.advance(999); expect(w.outcome()).toBeUndefined();
    await w.time.advance(1); expect(await w.op.result).toEqual({ kind: 'error', code: 'timeout' });
    expect(w.requests[0]!.signal.aborted).toBe(true);
  });
  it('accepts the host-owned current timestamp after a delayed AUTH capability response', async () => {
    const signing = deferred<DeviceAuthResult>(); const w = world({ authenticate: () => signing.promise });
    w.op.receive(challenge('one')); w.op.receive(ack(EVENT, false, 'auth-required: yes')); await flush();
    await w.time.advance(14_000);
    signing.resolve(signed(w.requests[0]!.request, 1, 114)); await flush();
    expect(w.wires).toHaveLength(2);
    w.op.receive(ack(signed(w.requests[0]!.request).eventId, true));
    w.op.receive(ack(EVENT, true)); expect(await w.op.result).toEqual({ kind: 'accepted' });
  });
  it.each([['not-writer', 'closed'], ['unconfigured-relay', 'signer-unreachable'], ['invalid-challenge', 'signer-unreachable']] as const)('maps host reason %s to local unavailability %s without a network failure', async (reason, outcome) => {
    const w = world({ authenticate: async () => ({ kind: 'unavailable', reason }) });
    w.op.receive(challenge('one')); w.op.receive(ack(EVENT, false, 'auth-required: yes')); await flush();
    expect(await w.op.result).toEqual({ kind: 'unavailable', reason: outcome }); expect(w.wires).toHaveLength(1);
  });
  it('supersedes a delayed old signature and ignores old AUTH ACK after a new challenge', async () => {
    const pending: ReturnType<typeof deferred<DeviceAuthResult>>[] = [];
    const w = world({ authenticate: () => { const request = deferred<DeviceAuthResult>(); pending.push(request); return request.promise; } });
    w.op.receive(challenge('old')); w.op.receive(ack(EVENT, false, 'auth-required: yes')); await flush();
    w.op.receive(challenge('new')); await flush();
    expect(w.requests.map((value) => value.request.challenge)).toEqual(['old', 'new']); expect(w.requests[0]!.signal.aborted).toBe(true);
    pending[0]!.resolve(signed(w.requests[0]!.request, 1)); await flush(); expect(w.wires).toHaveLength(1);
    pending[1]!.resolve(signed(w.requests[1]!.request, 2)); await flush(); expect(w.wires).toHaveLength(2);
    w.op.receive(ack(signed(w.requests[0]!.request, 1).eventId, true)); expect(w.wires).toHaveLength(2);
    w.op.receive(ack(signed(w.requests[1]!.request, 2).eventId, true)); expect(w.wires).toHaveLength(3);
    w.op.receive(ack(EVENT, true)); expect(await w.op.result).toEqual({ kind: 'accepted' });
  });
  it('supersedes an AUTH already sent, aborts its wire wait and ignores its late ACK/rejection', async () => {
    const oldSend = deferred<void>();
    let authSends = 0;
    const w = world({ send: (frame) => frame.startsWith('["AUTH",') && ++authSends === 1 ? oldSend.promise : undefined });
    w.op.receive(challenge('old')); w.op.receive(ack(EVENT, false, 'auth-required: yes')); await flush();
    expect(w.wires).toHaveLength(2);
    w.op.receive(challenge('new')); await flush();
    expect(w.wires[1]!.signal.aborted).toBe(true); expect(w.wires).toHaveLength(3);
    w.op.receive(ack(signed(w.requests[0]!.request, 1).eventId, true));
    oldSend.reject(new Error('old auth write failed')); await flush();
    expect(w.outcome()).toBeUndefined(); expect(w.wires).toHaveLength(3);
    w.op.receive(ack(signed(w.requests[1]!.request, 2).eventId, true));
    expect(w.wires[3]!.frame).toBe(w.wires[0]!.frame);
    w.op.receive(ack(EVENT, false, 'duplicate: retained')); expect(await w.op.result).toEqual({ kind: 'accepted' });
  });
  it('authenticates a genuinely new challenge after a prior AUTH retry without changing EVENT bytes', async () => {
    const w = world();
    for (let n = 1; n <= MAX_AUTH_CHALLENGES; n++) {
      w.op.receive(challenge(String(n))); w.op.receive(ack(EVENT, false, 'auth-required: new challenge')); await flush();
      w.op.receive(ack(signed(w.requests[n - 1]!.request, n).eventId, true));
    }
    expect(w.requests).toHaveLength(MAX_AUTH_CHALLENGES);
    const events = w.wires.filter((wire) => wire.frame.startsWith('["EVENT",'));
    expect(events).toHaveLength(MAX_AUTH_CHALLENGES + 1);
    expect(new Set(events.map((wire) => wire.frame)).size).toBe(1);
    w.op.receive(ack(EVENT, true)); expect(await w.op.result).toEqual({ kind: 'accepted' });
  });
  it('never signs or resends a second time for an already attempted challenge', async () => {
    const w = world(); w.op.receive(challenge('one')); w.op.receive(ack(EVENT, false, 'auth-required: yes')); await flush();
    w.op.receive(ack(signed(w.requests[0]!.request).eventId, true));
    w.op.receive(challenge('one')); w.op.receive(ack(EVENT, false, 'auth-required: still required'));
    expect(await w.op.result).toMatchObject({ kind: 'refused' }); expect(w.requests).toHaveLength(1); expect(w.wires).toHaveLength(3);
  });
  it('fails closed when a retired challenge returns and cancels the now-stale current authentication', async () => {
    const pending: ReturnType<typeof deferred<DeviceAuthResult>>[] = [];
    const w = world({ authenticate: () => { const request = deferred<DeviceAuthResult>(); pending.push(request); return request.promise; } });
    w.op.receive(challenge('one')); w.op.receive(ack(EVENT, false, 'auth-required: yes')); await flush();
    w.op.receive(challenge('two')); await flush();
    expect(w.requests).toHaveLength(2);
    w.op.receive(challenge('one'));
    expect(await w.op.result).toEqual({ kind: 'error', code: 'protocol' });
    expect(w.requests.every((value) => value.signal.aborted)).toBe(true);
    expect(w.time.pending()).toBe(0);
    pending[1]!.resolve(signed(w.requests[1]!.request, 2)); await flush();
    w.op.receive(ack(signed(w.requests[1]!.request, 2).eventId, true));
    expect(w.wires).toHaveLength(1);
    expect(w.outcome()).toEqual({ kind: 'error', code: 'protocol' });
  });
  it('bounds distinct fresh challenges without restarting a repeated current challenge deadline', async () => {
    const never = deferred<DeviceAuthResult>(); const w = world({ authenticate: () => never.promise });
    w.op.receive(challenge('one')); w.op.receive(ack(EVENT, false, 'auth-required: yes')); await flush();
    w.op.receive(challenge('two')); await flush(); const timers = w.time.schedule.mock.calls.length;
    w.op.receive(challenge('two')); await flush(); expect(w.time.schedule).toHaveBeenCalledTimes(timers); expect(w.requests).toHaveLength(2);
    w.op.receive(challenge('three')); await flush(); expect(w.requests).toHaveLength(MAX_AUTH_CHALLENGES);
    w.op.receive(challenge('four')); expect(await w.op.result).toEqual({ kind: 'error', code: 'protocol' });
    expect(w.requests.every((value) => value.signal.aborted)).toBe(true);
  });
  it.each(['endpoint', 'challenge', 'timestamp', 'kind', 'id', 'event-collision', 'extra-tag', 'extra-field'])('rejects a host AUTH result with incorrect %s correlation', async (bad) => {
    const w = world({ authenticate: async (request) => {
      const output = signed(request); const wire = JSON.parse(output.eventWire);
      if (bad === 'endpoint') wire.tags[0][1] = 'wss://other.example';
      else if (bad === 'challenge') wire.tags[1][1] = 'old';
      else if (bad === 'timestamp') wire.created_at = -1;
      else if (bad === 'kind') wire.kind = 1;
      else if (bad === 'id') wire.id = OTHER;
      else if (bad === 'event-collision') { wire.id = EVENT; output.eventId = EVENT; }
      else if (bad === 'extra-tag') wire.tags.push(['p', OTHER]);
      else wire.extra = 'host-only data must never reach transport';
      return { ...output, eventWire: JSON.stringify(wire) };
    } });
    w.op.receive(challenge('one')); w.op.receive(ack(EVENT, false, 'auth-required: yes')); await flush();
    expect(await w.op.result).toEqual({ kind: 'error', code: 'protocol' }); expect(w.wires).toHaveLength(1);
  });
  it('never requests an identity-signing fallback when device AUTH is unavailable', async () => {
    const absent = world({ auth: false }); absent.op.receive(challenge('one')); absent.op.receive(ack(EVENT, false, 'auth-required: yes'));
    expect(await absent.op.result).toEqual({ kind: 'unavailable', reason: 'signer-unreachable' });
    const failed = world({ authenticate: async () => { throw new Error('local key locked'); } }); failed.op.receive(challenge('one')); failed.op.receive(ack(EVENT, false, 'auth-required: yes')); await flush();
    expect(await failed.op.result).toEqual({ kind: 'unavailable', reason: 'signer-unreachable' });
  });
  it('passes a frozen endpoint-bound AUTH request and preserves local unavailable outcomes', async () => {
    const w = world({ authenticate: async (request) => {
      expect(Object.isFrozen(request)).toBe(true);
      expect(request.endpoint).toBe(ENDPOINT);
      return { kind: 'unavailable', reason: 'closed' };
    } });
    w.op.receive(challenge('one')); w.op.receive(ack(EVENT, false, 'auth-required: yes')); await flush();
    expect(await w.op.result).toEqual({ kind: 'unavailable', reason: 'closed' }); expect(w.wires).toHaveLength(1);
  });
});

describe('cancellation and terminal result lifetime', () => {
  it('does no work for pre-cancelled input and cannot revive from late ACK/challenge', async () => {
    const abort = new AbortController(); abort.abort(); const w = world({ signal: abort.signal });
    expect(await w.op.result).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    expect(w.ports.sendWire).not.toHaveBeenCalled(); expect(w.ports.cancellation).not.toHaveBeenCalled(); expect(w.time.schedule).not.toHaveBeenCalled();
    w.op.receive(ack(EVENT, true)); w.op.receive(challenge('one')); w.op.cancel('closed');
    expect(w.wires).toEqual([]); expect(w.outcome()).toEqual({ kind: 'unavailable', reason: 'cancelled' });
  });
  it.each(['offline', 'cancelled', 'closed'] as const)('immediately aborts active authentication on %s and suppresses late signature/ACK', async (reason) => {
    const signing = deferred<DeviceAuthResult>(); const w = world({ authenticate: () => signing.promise });
    w.op.receive(challenge('one')); w.op.receive(ack(EVENT, false, 'auth-required: yes')); await flush();
    w.op.cancel(reason); expect(w.requests[0]!.signal.aborted).toBe(true); expect(w.time.pending()).toBe(0);
    expect(await w.op.result).toEqual({ kind: 'unavailable', reason });
    signing.resolve(signed(w.requests[0]!.request)); await flush(); w.op.receive(ack(EVENT, true));
    expect(w.wires).toHaveLength(1); expect(w.outcome()).toEqual({ kind: 'unavailable', reason });
  });
  it('detaches abort listeners and ignores late AUTH/ACK/abort after terminal acceptance', async () => {
    const abort = new AbortController(); const w = world({ signal: abort.signal });
    w.op.receive(ack(EVENT, true)); expect(await w.op.result).toEqual({ kind: 'accepted' });
    abort.abort(); w.op.receive(challenge('late')); w.op.receive(ack(EVENT, false, 'blocked: late')); await w.time.advance(30_000);
    expect(w.outcome()).toEqual({ kind: 'accepted' }); expect(w.requests).toEqual([]); expect(w.wires).toHaveLength(1);
  });
  it('external abort cancels EVENT ACK waiting and timer-cleanup failure cannot preserve publication authority', async () => {
    const abort = new AbortController();
    const w = world({ signal: abort.signal, timers: { schedule: () => () => { throw new Error('timer cleanup failed'); } } });
    abort.abort();
    expect(await w.op.result).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    expect(w.wires[0]!.signal.aborted).toBe(true);
    w.op.receive(ack(EVENT, true)); expect(w.outcome()).toEqual({ kind: 'unavailable', reason: 'cancelled' });
  });
});
