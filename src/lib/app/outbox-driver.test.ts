import { describe, expect, it } from 'vitest';
import { fakeClock } from '../../../test/fake-signer';
import { fakeEnv } from '../../../test/fakes/runtime-fakes';
import { outboxKeyOf } from '../core/store/store';
import { reduceEndpoint, type AttemptOutcome, type AttemptToken, type DispatchCandidate, type OutboxConfiguration, type OutboxSessionPort, type PlanRow, type PreparedAttempt, type TrustedOutboxSnapshot } from '../core/sync/outbox';
import type { BlobUploadAuthResult } from '../core/sync/blob-upload-auth-types';
import { createOutboxDriver, type OutboxDriverPorts, type OutboxTransport } from './outbox-driver';
const hash = (n: number) => n.toString(16).padStart(64, '0');
const flush = async () => { for (let i = 0; i < 80; i++) await Promise.resolve(); };
const target = (id: string) => ({ id, url: id, aliases: [id] });
function queued(n: number, type: 'event' | 'blob' = 'event'): PlanRow {
  const key = { type, ref: hash(n) };
  return { row: { ...key, id: outboxKeyOf(key), createdAt: n, relays: {} }, source: { kind: 'fact', proof: 'folded' }, dependencies: new Map(), ...(type === 'blob' ? { media: { kind: 'uploadable' as const, localBytes: true, accepted: [] } } : {}) };
}
function world(rows: PlanRow[] = [queued(1)], authenticateBlobUpload?: OutboxDriverPorts['authenticateBlobUpload'], carry?: OutboxDriverPorts['carry']) {
  const clock = fakeClock(100_000), env = fakeEnv(); let active = true, revision = 1, tokenId = 0;
  const timerSchedules: number[] = []; let timerLimit = Infinity, reads = 0;
  const timers = { schedule(ms:number,fn:() => void) { timerSchedules.push(ms); if(timerSchedules.length > timerLimit) throw new Error('unbounded timer rearm'); return clock.schedule(ms,fn); } };
  let configuration: OutboxConfiguration = { revision: 'config1', mode: 2, relays: [target('wss://a')], media: [target('https://a')], invalid: [] };
  const listeners = new Set<() => void>(), connectionListeners = new Set<(event: { endpoint: string; connectionId: string; eventIds?: readonly string[] }) => void>();
  const tokens = new Map<string, PreparedAttempt>(), completed: AttemptOutcome[] = [], released: string[] = [], resets: unknown[] = [], errors: unknown[] = [];
  const sends: { input: Parameters<OutboxTransport['send']>[0]; signal: AbortSignal; at: number }[] = [];
  let send: OutboxTransport['send'] = async () => ({ kind: 'error', code: 'timeout' }); let storageError = false, paused = 0;
  let cancellation = () => new AbortController();
  const changed = () => { revision++; for (const fn of [...listeners]) fn(); };
  const session: OutboxSessionPort = {
    async read(): Promise<TrustedOutboxSnapshot> { reads++; return { revision: String(revision), configuration, rows }; },
    async prepare(candidate: DispatchCandidate, expected: string) {
      const row = rows.find((row) => row.row.type === candidate.key.type && row.row.ref === candidate.key.ref);
      if (!row || configuration.revision !== expected) return { kind: 'stale' };
      const endpoint = [...configuration.relays, ...configuration.media].find((endpoint) => endpoint.id === candidate.endpoint)!;
      const attempt: PreparedAttempt = { token: { id: String(++tokenId) }, key: candidate.key, endpoint, configurationRevision: expected,
        payload: candidate.key.type === 'event' ? { kind: 'event', eventId: candidate.key.ref, wire: `SIGNED_WIRE:${candidate.key.ref}` } : { kind: 'blob', sha256: candidate.key.ref, bytes: new Uint8Array([1, 2, 3]) } };
      tokens.set(attempt.token.id, attempt); return { kind: 'ready', attempt };
    },
    async complete(token: AttemptToken, outcome: AttemptOutcome) {
      const attempt = tokens.get(token.id); if (!attempt) return { kind: 'ignored' };
      if (storageError) return { kind: 'storage-error' };
      const planned = rows.find((row) => row.row.type === attempt.key.type && row.row.ref === attempt.key.ref);
      if (!planned || configuration.revision !== attempt.configurationRevision) return { kind: 'ignored' };
      completed.push(outcome);
      // An unavailable operation leaves durable state and its revision untouched, and the real session answers it `ignored` (outbox-session.test.ts).
      if (outcome.kind === 'unavailable' || outcome.kind === 'error' && outcome.code === 'upload-slot-busy') return { kind: 'ignored' };
      planned.row.relays[attempt.endpoint.id] = reduceEndpoint(planned.row.relays[attempt.endpoint.id], { kind: 'result', outcome, nowSec: clock.nowSeconds() }); changed();
      return { kind: 'applied' };
    },
    async reset(input) {
      resets.push(input);
      for (const planned of rows) for (const endpoint of (planned.row.type === 'event' ? configuration.relays : configuration.media)) {
        if (input.kind === 'connected' && input.endpoint !== endpoint.id) continue;
        const state = planned.row.relays[endpoint.id]; if (state && state.state !== 'ok') planned.row.relays[endpoint.id] = reduceEndpoint(state, { kind: 'reset', nowSec: clock.nowSeconds() });
      }
    },
    release(token) { released.push(token.id); tokens.delete(token.id); }, invalidate() { tokens.clear(); },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const transport: OutboxTransport = {
    send(input, signal) { sends.push({ input, signal, at: clock.nowSeconds() }); return send(input, signal); }, pause() { paused++; }, async close() {},
    subscribeConnection(fn) { connectionListeners.add(fn); return () => connectionListeners.delete(fn); },
  };
  const another = () => createOutboxDriver({ session, clock, timers, env, ...(authenticateBlobUpload ? { authenticateBlobUpload } : {}), ...(carry ? { carry } : {}), cancellation: () => cancellation(), transport, active: () => active, onError: (error) => errors.push(error) });
  const driver = another();
  return { clock, env, rows, session, driver, another, sends, completed, released, resets, errors, changed, transport, timerSchedules,
    prepared: () => [...tokens.values()], reads: () => reads, timerLimit: (limit:number) => { timerLimit = limit; },
    subscriptions: () => ({ environment:env.listeners(),session:listeners.size,connection:connectionListeners.size,tokens:tokens.size }),
    cancellation: (factory: () => AbortController) => { cancellation = factory; },
    configure: (value: Partial<OutboxConfiguration>) => { configuration = { ...configuration, ...value }; changed(); },
    active: (value: boolean) => { active = value; driver.trigger('change'); }, send: (fn: OutboxTransport['send']) => { send = fn; }, storageError: (value: boolean) => { storageError = value; },
    connected: (endpoint: string, connectionId: string, ...eventIds: string[]) => { for (const fn of connectionListeners) fn({ endpoint, connectionId, ...(eventIds.length > 0 ? { eventIds } : {}) }); }, paused: () => paused };
}

describe('cancellable outbox driver', () => {
  it('reports a temporary media authorization hold separately from durable receipts and clears it on retry or pause', async () => {
    const w = world([queued(1, 'blob')]);
    w.send(async () => ({ kind: 'unavailable', reason: 'authorization-unavailable' }));
    w.driver.trigger('open'); await w.driver.settled();
    const revision = (await w.session.read()).revision;
    expect(w.driver.mediaHolds!(revision)).toEqual([{ ref: hash(1), endpoint: 'https://a', reason: 'authorization' }]);
    expect(w.rows[0]!.row.relays).toEqual({});
    expect(w.driver.mediaHolds!('different revision')).toEqual([]);

    w.send(async () => ({ kind: 'accepted' }));
    w.driver.trigger('manual'); await w.driver.settled();
    expect(w.sends).toHaveLength(2);
    expect(w.driver.mediaHolds!((await w.session.read()).revision)).toEqual([]);
    w.driver.stop(); await w.driver.settled();
  });
  it.each([['invalid-blob', 'invalid-blob'], ['invalid-blob-size', 'invalid-blob-size'], ['internal detail', 'preparation']])
  ('reports an actual preparation hold (%s) without claiming a send', async (reason, expected) => {
    const w = world([queued(1, 'blob')]);
    w.session.prepare = async () => ({ kind: 'blocked', reason });
    w.driver.trigger('open'); await w.driver.settled();
    const revision = (await w.session.read()).revision;
    expect(w.driver.mediaHolds!(revision)).toEqual([{ ref: hash(1), endpoint: 'https://a', reason: expected }]);
    expect(w.sends).toHaveLength(0);
    w.active(false);
    expect(w.driver.mediaHolds!(revision)).toEqual([]);
    w.driver.stop(); await w.driver.settled();
  });
  it('uses one-shot retries at5s then10s, keeps exact wire and does not reset on focus or changes', async () => {
    const w = world(); w.driver.trigger('open'); await w.driver.settled();
    expect(w.sends.map((s) => s.at)).toEqual([100]); expect(w.rows[0]!.row.relays['wss://a']?.attempts).toBe(1);
    w.env.emit('focus'); w.changed(); await w.driver.settled(); expect(w.resets).toHaveLength(1);
    await w.clock.advance(4999); await w.driver.settled(); expect(w.sends).toHaveLength(1);
    await w.clock.advance(1); await w.driver.settled(); expect(w.sends.map((s) => s.at)).toEqual([100, 105]);
    w.send(async () => ({ kind: 'accepted' })); await w.clock.advance(10_000); await w.driver.settled();
    expect(w.sends.map((s) => s.at)).toEqual([100, 105, 115]);
    expect(new Set(w.sends.map((s) => s.input.payload.kind === 'event' ? s.input.payload.wire : 'blob')).size).toBe(1);
    await w.clock.advance(60_000); await w.driver.settled(); expect(w.sends).toHaveLength(3);
    w.driver.stop(); await w.driver.settled();
  });
  it.each(['read','reset'] as const)('ignores an old %s rejection after hide/show without reporting or delaying the resumed generation', async (operation) => {
    const w = world(); const original = w.session[operation].bind(w.session);
    let rejectOld!: (error:Error) => void; let first = true;
    if (operation === 'read') w.session.read = async () => {
      if (first) { first = false; return new Promise((_resolve,reject) => { rejectOld = reject; }); }
      return (original as OutboxSessionPort['read'])();
    };
    else w.session.reset = async (...args) => {
      if (first) { first = false; return new Promise((_resolve,reject) => { rejectOld = reject; }); }
      return (original as OutboxSessionPort['reset'])(...args);
    };
    w.send(async () => ({kind:'accepted'}));
    w.driver.trigger('open'); await flush();
    expect(first).toBe(false); expect(w.sends).toEqual([]);
    w.env.set({visible:false}); w.env.set({visible:true});
    rejectOld(new Error('obsolete storage failure')); await w.driver.settled();
    expect(w.errors).toEqual([]); expect(w.timerSchedules).toEqual([]);
    expect(w.sends.map((request) => request.at)).toEqual([100]);
    expect(w.completed).toEqual([{kind:'accepted'}]);
    w.driver.stop(); await w.driver.settled();
  });

  it.each([100.0001,100 + 2 ** -46])('waits for the next observable second for fractional legacy deadline %s without rapid timer polling', async (deadline) => {
    const w = world(); w.timerLimit(5); // Make a broken near-zero rearm fail promptly rather than hanging the fake clock.
    w.rows[0]!.row.relays['wss://a'] = {state:'pending',attempts:1,nextAt:deadline};
    w.send(async () => ({kind:'accepted'}));
    w.driver.trigger('change'); await w.driver.settled();
    expect(w.timerSchedules).toEqual([1000]); expect(w.reads()).toBe(1);
    await w.clock.advance(999); await w.driver.settled();
    expect(w.sends).toEqual([]); expect(w.reads()).toBe(1); expect(w.timerSchedules).toHaveLength(1);
    await w.clock.advance(1); await w.driver.settled();
    expect(w.sends.map((request) => request.at)).toEqual([101]);
    expect(w.reads()).toBeLessThanOrEqual(4); expect(w.timerSchedules).toHaveLength(1); expect(w.errors).toEqual([]);
    w.driver.stop(); await w.driver.settled();
  });

  it('caps concurrent work across prepare/send/complete atfour relay operations plusone upload', async () => {
    const w = world([queued(1), queued(2), queued(3, 'blob'), queued(4, 'blob')]);
    w.configure({ relays: Array.from({ length: 7 }, (_, n) => target(`wss://r${n}`)), media: [target('https://a'), target('https://b')] });
    const finish: ((outcome: AttemptOutcome) => void)[] = [];
    w.send(() => new Promise((resolve) => finish.push(resolve))); w.driver.trigger('open'); await flush();
    expect(w.sends).toHaveLength(5); expect(w.sends.filter((s) => s.input.payload.kind === 'blob')).toHaveLength(1);
    expect(new Set(w.sends.map((s) => s.input.endpoint.id)).size).toBe(5);
    w.driver.trigger('change'); await flush(); expect(w.sends).toHaveLength(5);
    w.driver.stop(); for (const resolve of finish) resolve({ kind: 'accepted' }); await w.driver.settled(); expect(w.completed).toEqual([]);
  });
  it('ignores abort-resistant old results after hide/show while releasing quarantined capacity for current work', async () => {
    const w = world(); let old!: (outcome: AttemptOutcome) => void;
    w.send(() => new Promise((resolve) => { old = resolve; })); w.driver.trigger('open'); await flush();
    w.env.set({ visible: false }); expect(w.sends[0]!.signal.aborted).toBe(true);
    w.env.set({ visible: true }); await flush(); expect(w.sends).toHaveLength(1);
    w.send(async () => ({ kind: 'accepted' })); old({ kind: 'accepted' }); await w.driver.settled();
    expect(w.sends).toHaveLength(2); expect(w.completed).toEqual([{ kind: 'accepted' }]);
    w.driver.stop(); await w.driver.settled();
  });
  it('never sends a prepared payload arriving after lock/stop and can finish cleanup without writing', async () => {
    const w = world(); const prepare = w.session.prepare.bind(w.session); let finish!: () => void;
    w.session.prepare = async (...args) => { const result = await prepare(...args); await new Promise<void>((resolve) => { finish = resolve; }); return result; };
    w.driver.trigger('open'); await flush(); w.active(false); w.driver.stop(); finish(); await w.driver.settled();
    expect(w.sends).toEqual([]); expect(w.completed).toEqual([]); expect(w.released.length).toBeGreaterThan(0);
  });
  it('never completes or publishes after a delayed metadata read resolves into a stopped generation', async () => {
    const w = world(); const read = w.session.read.bind(w.session); let finish!: () => void;
    w.session.read = async () => { const result = await read(); await new Promise<void>((resolve) => { finish = resolve; }); return result; };
    w.driver.trigger('open'); await flush(); w.driver.stop(); finish(); await w.driver.settled();
    expect(w.sends).toEqual([]); expect(w.completed).toEqual([]);
  });

  it('invalidates completion authority if lock arrives while a receipt is awaiting its durable writer lock', async () => {
    const w = world(); const complete = w.session.complete.bind(w.session); let finish!: () => void;
    w.send(async () => ({ kind: 'accepted' }));
    w.session.complete = async (...args) => { await new Promise<void>((resolve) => { finish = resolve; }); return complete(...args); };
    w.driver.trigger('open'); await flush(); w.active(false); finish(); await w.driver.settled();
    expect(w.completed).toEqual([]); expect(w.rows[0]!.row.relays).toEqual({});
    w.driver.stop(); await w.driver.settled();
  });

  it('offline and socket rejection racing do not increment failure counts', async () => {
    const w = world(); let fail!: (error: Error) => void;
    w.send(() => new Promise((_resolve, reject) => { fail = reject; })); w.driver.trigger('open'); await flush();
    w.env.set({ online: false }); fail(new Error('socket disconnected')); await w.driver.settled();
    expect(w.completed).toEqual([]); expect(w.rows[0]!.row.relays).toEqual({});
    w.driver.stop(); await w.driver.settled();
  });
  it('aborts erased or newly ineligible rows and cancels all work after accepted configuration changes', async () => {
    const w = world(); let finish!: (outcome: AttemptOutcome) => void;
    w.send(() => new Promise((resolve) => { finish = resolve; })); w.driver.trigger('open'); await flush();
    w.rows.length = 0; w.changed(); await flush(); expect(w.sends[0]!.signal.aborted).toBe(true);
    finish({ kind: 'accepted' }); await w.driver.settled(); expect(w.completed).toEqual([]); expect(w.rows).toEqual([]);
    w.rows.push(queued(2)); w.changed(); await flush(); expect(w.sends).toHaveLength(2);
    w.configure({ revision: 'config2', mode: 1 }); await flush(); expect(w.sends[1]!.signal.aborted).toBe(true);
    finish({ kind: 'accepted' }); await w.driver.settled(); expect(w.completed).toEqual([]);
    w.driver.stop(); await w.driver.settled();
  });
  it('does not spin or block later text rows when a candidate is unavailable without a state revision', async () => {
    const w = world([queued(1), queued(2)]); w.send(async () => ({ kind: 'unavailable', reason: 'signer-unreachable' }));
    w.driver.trigger('open'); await w.driver.settled(); expect(w.sends).toHaveLength(2);
    expect(w.sends.map((s) => s.input.payload.kind === 'event' ? s.input.payload.eventId : '')).toEqual([hash(1), hash(2)]);
    await w.clock.advance(30_000); await w.driver.settled(); expect(w.sends).toHaveLength(2);
    w.env.emit('online'); await w.driver.settled(); expect(w.sends).toHaveLength(4);
    expect(w.rows.every((row) => Object.keys(row.row.relays).length === 0)).toBe(true);
    w.driver.stop(); await w.driver.settled();
  });
  describe('an attempt the pool had no socket for (unavailable: cancelled while the reservation is live)', () => {
    const full = async (): Promise<AttemptOutcome> => ({ kind: 'unavailable', reason: 'cancelled' });
    it('is retried 30 s later without a new write, then not again once it is sent', async () => {
      const w = world(); w.send(full); w.driver.trigger('open'); await w.driver.settled();
      expect(w.sends.map((s) => s.at)).toEqual([100]);
      await w.clock.advance(29_999); await w.driver.settled(); expect(w.sends).toHaveLength(1);
      w.send(async () => ({ kind: 'accepted' }));
      await w.clock.advance(1); await w.driver.settled(); expect(w.sends.map((s) => s.at)).toEqual([100, 130]);
      expect(w.rows[0]!.row.relays['wss://a']?.state).toBe('ok');
      const scheduled = w.timerSchedules.length;
      await w.clock.advance(600_000); await w.driver.settled(); expect(w.sends).toHaveLength(2); expect(w.timerSchedules).toHaveLength(scheduled);
      w.driver.stop(); await w.driver.settled();
    });
    it('keeps to one retry per 30 s while it is still refused, and adds none beside one in flight', async () => {
      const w = world(); w.send(full); w.driver.trigger('open'); await w.driver.settled();
      await w.clock.advance(30_000); await w.driver.settled(); await w.clock.advance(30_000); await w.driver.settled();
      expect(w.sends.map((s) => s.at)).toEqual([100, 130, 160]);
      let finish!: (outcome: AttemptOutcome) => void;
      w.send(() => new Promise((resolve) => { finish = resolve; }));
      await w.clock.advance(30_000); await flush(); expect(w.sends).toHaveLength(4);
      await w.clock.advance(120_000); await flush(); expect(w.sends).toHaveLength(4);
      finish({ kind: 'accepted' }); await w.driver.settled(); expect(w.sends).toHaveLength(4);
      await w.clock.advance(120_000); await w.driver.settled(); expect(w.sends).toHaveLength(4);
      w.driver.stop(); await w.driver.settled();
    });
    it.each(['hide', 'stop', 'lease'] as const)('stops retrying on %s', async (change) => {
      const w = world(); w.send(full); w.driver.trigger('open'); await w.driver.settled();
      if (change === 'hide') w.env.set({ visible: false }); else if (change === 'stop') w.driver.stop(); else w.active(false);
      await w.driver.settled(); await w.clock.advance(120_000); await w.driver.settled(); expect(w.sends).toHaveLength(1);
      w.driver.stop(); await w.driver.settled();
    });
    it.each([['a relay\'s close', { kind: 'error', code: 'connection' }], ['a relay\'s refusal', { kind: 'refused', note: 'invalid: event too large' }]] as const)('never arms for %s, which keeps its receipt back-off', async (_name, outcome) => {
      const w = world(); w.send(async () => outcome); w.driver.trigger('open'); await w.driver.settled();
      await w.clock.advance(1); await w.driver.settled();
      expect(w.timerSchedules).not.toContain(30_000); expect(w.sends).toHaveLength(1);
      w.driver.stop(); await w.driver.settled();
    });
    it('does not retry a row that left the queue or one a queue change already released', async () => {
      const w = world(); w.send(full); w.driver.trigger('open'); await w.driver.settled();
      w.rows.length = 0; w.changed(); await w.driver.settled();
      await w.clock.advance(120_000); await w.driver.settled(); expect(w.sends).toHaveLength(1);
      w.driver.stop(); await w.driver.settled();
    });
    it('retries only the row refused for want of a socket; a refusal for a real reason waits for the queue or a trigger as before', async () => {
      const w = world([queued(1), queued(2)]);
      w.send(async (input) => input.payload.kind === 'event' && input.payload.eventId === hash(1) ? { kind: 'unavailable', reason: 'cancelled' } : { kind: 'unavailable', reason: 'signer-unreachable' });
      w.driver.trigger('open'); await w.driver.settled(); expect(w.sends).toHaveLength(2);
      await w.clock.advance(30_000); await w.driver.settled();
      expect(w.sends.map((s) => s.input.payload.kind === 'event' ? s.input.payload.eventId : '')).toEqual([hash(1), hash(2), hash(1)]);
      await w.clock.advance(30_000); await w.driver.settled(); await w.clock.advance(30_000); await w.driver.settled();
      expect(w.sends.filter((s) => s.input.payload.kind === 'event' && s.input.payload.eventId === hash(2))).toHaveLength(1);
      w.env.emit('online'); await w.driver.settled(); expect(w.sends.filter((s) => s.input.payload.kind === 'event' && s.input.payload.eventId === hash(2))).toHaveLength(2);
      w.driver.stop(); await w.driver.settled();
    });
  });
  it('backs off local receipt storage faults separately and retries exact bytes without marking acceptance', async () => {
    const w = world(); w.send(async () => ({ kind: 'accepted' })); w.storageError(true); w.driver.trigger('open'); await w.driver.settled();
    expect(w.sends).toHaveLength(1); expect(w.rows[0]!.row.relays).toEqual({}); expect(w.errors).toHaveLength(1);
    w.storageError(false); await w.clock.advance(4999); await w.driver.settled(); expect(w.sends).toHaveLength(1);
    await w.clock.advance(1); await w.driver.settled(); expect(w.sends).toHaveLength(2); expect(w.rows[0]!.row.relays['wss://a']?.state).toBe('ok');
    w.driver.stop(); await w.driver.settled();
  });
  it('finishes all cancellation and listener cleanup even when adapter pause and close throw synchronously', async () => {
    const w = world([queued(1),queued(2,'blob')]);
    const finish: ((outcome:AttemptOutcome) => void)[] = [];
    w.configure({relays:[target('wss://a'),target('wss://b')]});
    // One failed endpoint arms a future retry while the other publish/upload remain in flight.
    w.send((input) => input.endpoint.id === 'wss://b' ? Promise.resolve({kind:'error',code:'timeout'}) : new Promise((resolve) => finish.push(resolve)));
    w.driver.trigger('open'); await flush();
    expect(w.sends).toHaveLength(3); expect(w.subscriptions().tokens).toBe(2);
    const before = [...w.completed];
    let pauses = 0, closes = 0;
    w.transport.pause = () => { pauses++; throw new Error('pause failed'); };
    w.transport.close = () => { closes++; throw new Error('close failed synchronously'); };
    expect(() => w.driver.stop()).not.toThrow();
    expect(w.sends.filter((request) => request.input.endpoint.id !== 'wss://b').every((request) => request.signal.aborted)).toBe(true);
    expect(w.subscriptions()).toEqual({environment:0,session:0,connection:0,tokens:0});
    // The cleanup must retain its outstanding jobs until they really settle.
    let settled = false; const closing = w.driver.settled().then(() => { settled = true; });
    await flush(); expect(settled).toBe(false);
    w.driver.stop(); expect(pauses).toBe(1); expect(closes).toBe(1);
    for (const resolve of finish) resolve({kind:'accepted'});
    await closing;
    expect(w.completed).toEqual(before);
    expect(w.errors.map((error) => (error as Error).message)).toEqual(['pause failed','close failed synchronously']);
    await w.clock.advance(60_000); w.changed(); w.env.emit('visible'); w.connected('wss://a','late');
    await w.driver.settled(); expect(w.sends).toHaveLength(3);
  });

  it('continues cancelling remaining reservations when one abort or token release throws', async () => {
    const w = world([queued(1),queued(2,'blob')]);
    const finish: ((outcome:AttemptOutcome) => void)[] = [];
    let aborts = 0;
    w.cancellation(() => { const controller = new AbortController(); return { signal:controller.signal,abort() { controller.abort(); if (++aborts === 1) throw new Error('abort failed'); } }; });
    w.send(() => new Promise((resolve) => finish.push(resolve)));
    w.driver.trigger('open'); await flush();
    // release may be a defensive failure after performing its trusted invalidation.
    const release = w.session.release.bind(w.session); let releases = 0;
    w.session.release = (token) => { release(token); if (++releases === 1) throw new Error('release failed'); };
    expect(() => w.driver.stop()).not.toThrow();
    expect(w.sends.every((request) => request.signal.aborted)).toBe(true);
    expect(w.subscriptions()).toEqual({environment:0,session:0,connection:0,tokens:0});
    for (const resolve of finish) resolve({kind:'accepted'});
    await w.driver.settled(); expect(w.completed).toEqual([]);
    expect(w.errors.map((error) => (error as Error).message)).toEqual(['abort failed','release failed']);
  });

  it('resends after a fresh socket supersedes first-send authority even when reset leaves the snapshot revision unchanged', async () => {
    const w = world();
    w.rows[0]!.row.relays['wss://a'] = {state:'pending',attempts:0,nextAt:100};
    const initial = await w.session.read();
    let first!: (outcome:AttemptOutcome) => void;
    w.send(() => new Promise((resolve) => { first = resolve; w.connected('wss://a','socket1'); }));
    w.driver.trigger('open'); await flush();
    expect(w.sends).toHaveLength(1); expect(w.sends[0]!.signal.aborted).toBe(true);
    expect((await w.session.read()).revision).toBe(initial.revision);
    // Repeated open notification does not reset the same connection again.
    const resets = w.resets.length; w.connected('wss://a','socket1'); await flush(); expect(w.resets).toHaveLength(resets);
    w.send(async () => { w.connected('wss://a','socket1'); return {kind:'accepted'}; });
    first({kind:'accepted'}); await w.driver.settled();
    expect(w.sends).toHaveLength(2); expect(w.completed).toEqual([{kind:'accepted'}]);
    expect(w.sends[1]!.input.payload).toEqual(w.sends[0]!.input.payload);
    expect(w.rows[0]!.row.relays['wss://a']?.state).toBe('ok');
    w.driver.stop(); await w.driver.settled();
  });

  it('does not cancel a send the fresh socket\'s notice names as riding it, so its answer is recorded; one it does not name still supersedes', async () => {
    // Spec 05 §5: a resend to a relay that closed on the event finds the socket gone, opens a fresh one and reports it as its frame goes out; the relay then
    // closes on it. Cancelling that send lost the close, and every later resend did the same: a loop of 100 KB sends. The notice can name other
    // publications that ride the socket too (another profile's, here hash(9)), in any order.
    const w = world(), marker: AttemptOutcome = { kind: 'refused', note: 'too-large: 128731 bytes (connection closed after the event was sent)' };
    w.send(async (input) => {
      w.send(() => new Promise(() => {}));
      w.connected('wss://a', 'socket1', hash(9), ...(input.payload.kind === 'event' ? [input.payload.eventId] : [])); await Promise.resolve(); return marker;
    });
    w.driver.trigger('open'); await flush();
    expect(w.sends[0]!.signal.aborted).toBe(false);
    expect(w.completed).toEqual([marker]);
    expect(w.resets).toContainEqual({ kind: 'connected', endpoint: 'wss://a', connectionId: 'socket1', keep: { id: '1' } });
    w.driver.stop(); await flush();
    const v = world();
    v.send(() => new Promise(() => { v.connected('wss://a', 'socket9', hash(2)); }));
    v.driver.trigger('open'); await flush();
    expect(v.sends[0]!.signal.aborted).toBe(true);
    expect(v.resets).toContainEqual({ kind: 'connected', endpoint: 'wss://a', connectionId: 'socket9' });
    v.driver.stop(); await flush();
  });

  it('resets only genuine fresh connections and foreground transitions, not repeated connected events', async () => {
    const w = world(); w.driver.trigger('open'); await w.driver.settled();
    await w.clock.advance(5_000); await w.driver.settled(); expect(w.rows[0]!.row.relays['wss://a']?.attempts).toBe(2);
    w.connected('wss://a', 'socket1'); await w.driver.settled(); expect(w.sends.map((s) => s.at)).toEqual([100, 105, 105]);
    expect(w.rows[0]!.row.relays['wss://a']?.attempts).toBe(1);
    w.connected('wss://a', 'socket1'); await w.driver.settled(); expect(w.sends).toHaveLength(3);
    w.env.set({ visible: false }); w.env.set({ visible: true }); await w.driver.settled(); expect(w.sends).toHaveLength(4);
    expect(w.rows[0]!.row.relays['wss://a']?.nextAt).toBe(110);
    w.driver.stop(); await w.driver.settled();
  });

  it('supplies only blob sends with an actual-token-bound optional authorization closure', async () => {
    const calls: { token: AttemptToken; signal: AbortSignal }[] = [];
    const signed: BlobUploadAuthResult = { kind: 'signed', eventId: hash(90), eventWire: 'EXACT_DEVICE_AUTH_WIRE', expiresAt: 1000 };
    const w = world([queued(1), queued(2, 'blob')], async (token, signal) => { calls.push({ token, signal }); return signed; });
    const finish: ((outcome: AttemptOutcome) => void)[] = [];
    w.send(() => new Promise((resolve) => finish.push(resolve))); w.driver.trigger('open'); await flush();
    expect(w.sends).toHaveLength(2); expect(calls).toEqual([]); // No preemptive authorization before worker-ready/body-hash.
    const event = w.sends.find((send) => send.input.payload.kind === 'event')!, blob = w.sends.find((send) => send.input.payload.kind === 'blob')!;
    expect(Object.keys(event.input).sort()).toEqual(['endpoint', 'payload']);
    expect(Object.keys(blob.input).sort()).toEqual(['authorizeUpload', 'endpoint', 'payload']);
    expect(blob.input).not.toHaveProperty('token'); expect(blob.input).not.toHaveProperty('person');
    const owned = w.prepared().find((attempt) => attempt.payload.kind === 'blob')!, signal = new AbortController().signal;
    expect(await blob.input.authorizeUpload!(signal)).toBe(signed);
    expect(calls).toHaveLength(1); expect(calls[0]!.token).toBe(owned.token); expect(calls[0]!.signal).toBe(signal);
    w.driver.stop(); for (const resolve of finish) resolve({ kind: 'accepted' }); await w.driver.settled();
    expect(await blob.input.authorizeUpload!(signal)).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(calls).toHaveLength(1);
  });

  it('omits upload authorization when the optional capability is absent', async () => {
    const w = world([queued(1, 'blob')]);
    w.send(async (input) => { expect(Object.keys(input).sort()).toEqual(['endpoint', 'payload']); return { kind: 'unavailable', reason: 'authorization-unavailable' }; });
    w.driver.trigger('open'); await w.driver.settled();
    expect(w.sends).toHaveLength(1); expect(w.completed).toEqual([{ kind: 'unavailable', reason: 'authorization-unavailable' }]);
    expect(w.rows[0]!.row.relays).toEqual({}); await w.clock.advance(60_000); await w.driver.settled(); expect(w.sends).toHaveLength(1);
    w.driver.stop(); await w.driver.settled();
  });

  it.each(['hide', 'offline', 'stop', 'config', 'erased'] as const)('discards late auth wire after reservation invalidation (%s)', async (change) => {
    let resolveAuth!: (value: BlobUploadAuthResult) => void, calls = 0, finish!: (outcome: AttemptOutcome) => void;
    const w = world([queued(1, 'blob')], async () => { calls++; return new Promise((resolve) => { resolveAuth = resolve; }); });
    w.send(() => new Promise((resolve) => { finish = resolve; })); w.driver.trigger('open'); await flush();
    const input = w.sends[0]!.input, auth = input.authorizeUpload!(new AbortController().signal); await flush(); expect(calls).toBe(1);
    if (change === 'hide') w.env.set({ visible: false });
    if (change === 'offline') w.env.set({ online: false });
    if (change === 'stop') w.driver.stop();
    if (change === 'config') w.configure({ revision: 'new-record' });
    if (change === 'erased') { w.rows.length = 0; w.changed(); }
    await flush(); expect(w.sends[0]!.signal.aborted).toBe(true);
    resolveAuth({ kind: 'signed', eventId: hash(90), eventWire: 'LATE_BEARER_MUST_NOT_ESCAPE', expiresAt: 1000 });
    expect(await auth).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    expect(await input.authorizeUpload!(new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(calls).toBe(1);
    w.driver.stop(); finish({ kind: 'accepted' }); await w.driver.settled(); expect(w.completed).toEqual([]);
  });

  it('checks the per-request signal before and after awaiting actual core authorization', async () => {
    let resolveAuth!: (value: BlobUploadAuthResult) => void, calls = 0, finish!: (outcome: AttemptOutcome) => void;
    const w = world([queued(1, 'blob')], async () => { calls++; return new Promise((resolve) => { resolveAuth = resolve; }); });
    w.send(() => new Promise((resolve) => { finish = resolve; })); w.driver.trigger('open'); await flush();
    const input = w.sends[0]!.input, before = new AbortController(); before.abort();
    expect(await input.authorizeUpload!(before.signal)).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(calls).toBe(0);
    const during = new AbortController(), pending = input.authorizeUpload!(during.signal); await flush(); expect(calls).toBe(1);
    during.abort(); resolveAuth({ kind: 'signed', eventId: hash(90), eventWire: 'LATE_BEARER', expiresAt: 1000 });
    expect(await pending).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(w.sends[0]!.signal.aborted).toBe(false);
    w.driver.stop(); finish({ kind: 'accepted' }); await w.driver.settled();
  });

  it('revokes the closure immediately when send returns, even while ordinary completion remains pending', async () => {
    let calls = 0, finishComplete!: () => void;
    const w = world([queued(1, 'blob')], async () => { calls++; return { kind: 'unavailable', reason: 'not-uploadable' }; });
    const complete = w.session.complete.bind(w.session);
    w.session.complete = async (...args) => { await new Promise<void>((resolve) => { finishComplete = resolve; }); return complete(...args); };
    w.send(async () => ({ kind: 'unavailable', reason: 'authorization-unavailable' })); w.driver.trigger('open'); await flush();
    expect(w.sends).toHaveLength(1); expect(w.prepared()).toHaveLength(1);
    expect(await w.sends[0]!.input.authorizeUpload!(new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(calls).toBe(0);
    finishComplete(); await w.driver.settled(); w.driver.stop(); await w.driver.settled();
  });

  it('bounds a throwing optional capability without leaking errors or turning it into server refusal', async () => {
    let finish!: (outcome: AttemptOutcome) => void;
    const w = world([queued(1, 'blob')], async () => { throw new Error('private identity/source exception'); });
    w.send(() => new Promise((resolve) => { finish = resolve; })); w.driver.trigger('open'); await flush();
    expect(await w.sends[0]!.input.authorizeUpload!(new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'auth-unavailable' });
    finish({ kind: 'unavailable', reason: 'authorization-unavailable' }); await w.driver.settled();
    expect(w.rows[0]!.row.relays).toEqual({}); expect(w.errors).toEqual([]); w.driver.stop(); await w.driver.settled();
  });

  it('does not release the one blob reservation while transport quarantines a cancelled physical upload', async () => {
    const w = world([queued(1, 'blob'), queued(2, 'blob')], async () => ({ kind: 'unavailable', reason: 'cancelled' }));
    let finish!: (outcome: AttemptOutcome) => void;
    w.send(() => new Promise((resolve) => { finish = resolve; })); w.driver.trigger('open'); await flush();
    expect(w.sends).toHaveLength(1); w.rows.splice(0, 1); w.changed(); await flush(); expect(w.sends[0]!.signal.aborted).toBe(true);
    w.driver.trigger('manual'); await flush(); expect(w.sends).toHaveLength(1); // Slot stays held until transport settlement/recycle.
    w.send(async () => ({ kind: 'unavailable', reason: 'authorization-unavailable' })); finish({ kind: 'accepted' }); await w.driver.settled();
    expect(w.sends).toHaveLength(2); expect(w.completed).toEqual([{ kind: 'unavailable', reason: 'authorization-unavailable' }]);
    w.driver.stop(); await w.driver.settled();
  });


  it('preserves caller cancellation when an abort-resistant authorization rejects instead of returning', async () => {
    let rejectAuth!: (error: unknown) => void, finish!: (outcome: AttemptOutcome) => void;
    const w = world([queued(1, 'blob')], async () => new Promise((_resolve, reject) => { rejectAuth = reject; }));
    w.send(() => new Promise((resolve) => { finish = resolve; })); w.driver.trigger('open'); await flush();
    const caller = new AbortController(), auth = w.sends[0]!.input.authorizeUpload!(caller.signal); await flush();
    caller.abort(); rejectAuth(new Error('private aborted work failure'));
    expect(await auth).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(w.sends[0]!.signal.aborted).toBe(false);
    finish({ kind: 'unavailable', reason: 'authorization-unavailable' }); await w.driver.settled();
    expect(w.rows[0]!.row.relays).toEqual({}); w.driver.stop(); await w.driver.settled();
  });


  it('idle waits for the sends in flight when it is asked, not for the facts still due after them (spec 05 §5)', async () => {
    const w = world([queued(1), queued(2), queued(3)]), answers: (() => void)[] = [];
    w.send(() => new Promise(resolve => { answers.push(() => resolve({ kind: 'accepted' })); }));
    w.driver.trigger('open');
    let idle = false, settled = false; void w.driver.idle().then(() => { idle = true; }); void w.driver.settled().then(() => { settled = true; });
    await flush(); expect(w.sends).toHaveLength(1); expect(idle).toBe(false);
    answers[0]!(); await flush();
    expect(w.sends).toHaveLength(2); expect(idle).toBe(true); expect(settled).toBe(false);
    answers[1]!(); await flush(); answers[2]!(); await flush(); expect(settled).toBe(true);
    w.driver.stop(); await w.driver.settled();
  });

  it('idle does not wait for an upload in flight; settled does', async () => {
    const w = world([queued(1, 'blob'), queued(2)]), answers: (() => void)[] = [];
    w.send(input => input.payload.kind === 'blob' ? new Promise(resolve => { answers.push(() => resolve({ kind: 'accepted' })); }) : Promise.resolve({ kind: 'accepted' }));
    w.driver.trigger('open'); await flush(); expect(answers).toHaveLength(1);
    let idle = false, settled = false; void w.driver.idle().then(() => { idle = true; }); void w.driver.settled().then(() => { settled = true; });
    await flush(); expect(idle).toBe(true); expect(settled).toBe(false);
    answers[0]!(); await flush(); expect(settled).toBe(true);
    w.driver.stop(); await w.driver.settled();
  });

  it('an upload the busy slot turned away stops the uploads, not the facts, until the queue changes or 30 s have passed', async () => {
    const w = world([queued(1, 'blob'), queued(2, 'blob'), queued(3)]), uploads = () => w.sends.filter(value => value.input.payload.kind === 'blob').map(value => value.at);
    let busy = true;
    w.send(async input => input.payload.kind === 'blob' && busy ? { kind: 'error', code: 'upload-slot-busy' } : { kind: 'accepted' });
    w.rows.splice(2, 1); w.driver.trigger('open'); await w.driver.settled(); expect(uploads()).toEqual([100]);
    w.driver.trigger('change'); await w.driver.settled(); expect(uploads()).toEqual([100]);
    await w.clock.advance(30_000); await w.driver.settled(); expect(uploads()).toEqual([100, 130]);
    // The other upload ended: its receipt changes the queue, and a fact saved meanwhile goes too.
    busy = false; w.rows.push(queued(3)); w.changed(); await w.driver.settled();
    expect(uploads()).toEqual([100, 130, 130, 130]); expect(w.sends.filter(value => value.input.payload.kind === 'event')).toHaveLength(1);
    w.driver.stop(); await w.driver.settled();
  });

  it.each(['blob', 'event'] as const)('a waiting %s refused because a repair has that server goes within 30 s, though the end of the repair changes nothing in the queue', async type => {
    const w = world([queued(1, type)]), prepare = w.session.prepare.bind(w.session);
    let repairing = true;
    w.session.prepare = async (candidate, revision) => repairing ? { kind: 'blocked', reason: 'attempt-in-flight' } : prepare(candidate, revision);
    w.driver.trigger('open'); await w.driver.settled(); expect(w.sends).toEqual([]);
    // Said as a wait, not as an upload that could not be prepared.
    expect(w.driver.mediaHolds?.('1')).toEqual([]);
    repairing = false; await w.clock.advance(30_000); await w.driver.settled(); expect(w.sends).toHaveLength(1);
    w.driver.stop(); await w.driver.settled();
  });

  it('asks a taken server once each 30 s, however many uploads wait for it, and goes on with facts and the other server', async () => {
    const w = world([...Array.from({ length: 20 }, (_, i) => queued(i + 1, 'blob')), queued(50)]), prepare = w.session.prepare.bind(w.session);
    let tries = 0;
    w.session.prepare = async (candidate, revision) => { if (candidate.key.type === 'blob') { tries++; return { kind: 'blocked', reason: 'attempt-in-flight' }; } return prepare(candidate, revision); };
    w.rows.splice(20, 1); w.driver.trigger('open'); await w.driver.settled(); expect(tries).toBe(1);
    await w.clock.advance(30_000); await w.driver.settled(); expect(tries).toBe(2);
    w.rows.push(queued(50)); w.send(async () => ({ kind: 'accepted' })); w.driver.trigger('foreground'); await w.driver.settled();
    expect(w.sends.map(value => value.input.payload.kind)).toEqual(['event']);
    w.driver.stop(); await w.driver.settled();
  });

  it('goes on at once with what waited for a taken relay when its socket opens anew', async () => {
    const w = world([queued(1), queued(2)]), prepare = w.session.prepare.bind(w.session);
    let busy = true;
    w.session.prepare = async (candidate, revision) => busy ? { kind: 'blocked', reason: 'attempt-in-flight' } : prepare(candidate, revision);
    w.send(async () => ({ kind: 'accepted' })); w.driver.trigger('open'); await w.driver.settled(); expect(w.sends).toEqual([]);
    busy = false; w.connected('wss://a', 'socket2'); await w.driver.settled();
    expect(new Set(w.sends.map(value => value.input.endpoint.id))).toEqual(new Set(['wss://a']));
    w.driver.stop(); await w.driver.settled();
  });

  it('Sync now asks the session for a reset of its own, once, and it is made before the queue is read again', async () => {
    const w = world(); w.driver.trigger('open'); await w.driver.settled();
    expect(w.sends).toHaveLength(1);
    w.driver.trigger('manual'); await w.driver.settled();
    expect(w.resets).toEqual([{ kind: 'foreground', generation: 1 }, { kind: 'manual' }]); expect(w.sends.map(value => value.at)).toEqual([100, 100]);
    w.driver.trigger('change'); await w.driver.settled(); expect(w.resets).toHaveLength(2);
    w.driver.stop(); await w.driver.settled();
  });
  it('starts with the media server after the one an earlier driver over the same session stopped at (spec 05 §5)', async () => {
    const w = world([queued(1, 'blob')], undefined, { foreground: 0, blob: null }); w.configure({ media: [target('https://a'), target('https://b')] });
    w.send(() => new Promise(() => {})); w.driver.trigger('open'); await flush();
    expect(w.sends.map(value => value.input.endpoint.id)).toEqual(['https://a']);
    // Hidden mid-upload: no receipt. The next driver is another one.
    w.driver.stop(); const next = w.another(); next.trigger('open'); await flush();
    expect(w.sends.map(value => value.input.endpoint.id)).toEqual(['https://a', 'https://b']);
    next.stop();
  });
  it('counts foregrounds on from the driver before it over the same session', async () => {
    const carry = { foreground: 4, blob: null }, w = world([queued(1)], undefined, carry); w.driver.trigger('open'); await w.driver.settled();
    expect(w.resets).toEqual([{ kind: 'foreground', generation: 5 }]); expect(carry.foreground).toBe(5);
    w.driver.stop(); await w.driver.settled();
  });
});
