import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { wireJson } from '../../core/events/wire';
import { DEVICE_SETUP_ENVELOPE_MAX_BYTES } from '../../core/sync/device-setup-message';

// Spec 02 §3, 05 §6 (M4 task 6): the set-up relay transports over a fake pool view, so each connection role, AUTH and paging decision can be seen.
type Call = { method: string; endpoint: string; filter?: Record<string, unknown>; wire?: string };
const view = vi.hoisted(() => ({ calls: [] as Call[], identity: 'accepted' as string, device: 'accepted' as string, deviceOutcomes: [] as unknown[], stops: [] as string[],
  pages: [] as string[][], liveWires: [] as string[], receiveStop: 'eose' as string, attached: null as null | { authenticate(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<unknown> },
  lockWaitMs: 0, outstanding: 0,
  /** When set, the pool is modelled as in the real one (`sync-worker-publication-host.ts`, `relay-binding.ts`): at most four publications in flight (a fifth is refused `cancelled`
   * at once), and at most four endpoints with a socket: a publication to a fifth is refused `cancelled` at once while the oldest idle socket retires. `jobs` is the number in
   * flight, `peak` the most there were at once, `by` an outcome per endpoint (else `identity`). */
  pool: null as null | { jobs: number; peak: number; sockets: string[]; by: Record<string, string> },
  /** A relay that answers each read from its store (newest first, `until`/`since` inclusive), at most `cap` a page, and whose read the Worker's queue cuts at `cut`
   * events (`bounded: queue-limit`); set, it replaces the scripted `pages`. */
  relay: null as null | { wires: string[]; cap?: number; cut?: number; deaf?: boolean },
  /** The next page of a read per endpoint, `null` for one that ends empty; set, it replaces the scripted `pages`. */
  page: null as null | ((endpoint: string, filter: Record<string, unknown>) => string[]),
  /** How long a relay takes to answer each read. */
  readMs: null as null | ((endpoint: string) => number),
  /** What a device-authenticated publication ends with, per endpoint and wire, and when; set, it replaces `deviceOutcomes`. */
  publish: null as null | ((endpoint: string, wire: string) => Promise<unknown>) }));
vi.mock('./sync-transport', () => ({
  createBrowserSyncPool: () => ({
    attach(attachment: { authenticate(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<unknown> }) {
      view.attached = attachment;
      const settle = <T>(value: T) => ({ result: Promise.resolve(value), settled: Promise.resolve(), cancel() {} });
      return {
        beginIdentityPublication(input: { endpoint: { id: string }; payload: { wire: string } }) {
          const pool = view.pool;
          if (pool) {
            const cancelled = () => ({ result: Promise.resolve({ kind: 'unavailable', reason: 'cancelled' }), settled: Promise.resolve(), cancel() {} });
            if (pool.jobs >= 4) return cancelled();
            if (!pool.sockets.includes(input.endpoint.id)) {
              if (pool.sockets.length >= 4) { const retiring = pool.sockets.shift()!; void retiring; return cancelled(); }
              pool.sockets.push(input.endpoint.id);
            }
            view.calls.push({ method: 'identity', endpoint: input.endpoint.id, wire: input.payload.wire });
            pool.peak = Math.max(pool.peak, ++pool.jobs);
            const outcome = pool.by[input.endpoint.id] ?? view.identity;
            const answer = outcome === 'auth' ? { kind: 'unavailable', reason: 'authorization-unavailable' } : outcome === 'cancelled' ? { kind: 'unavailable', reason: 'cancelled' } : { kind: outcome };
            const result = new Promise<unknown>(resolve => setTimeout(() => { pool.jobs--; resolve(answer); }, 0));
            return { result, settled: result.then(() => {}), cancel() {} };
          }
          view.calls.push({ method: 'identity', endpoint: input.endpoint.id, wire: input.payload.wire });
          return settle(view.identity === 'auth' ? { kind: 'unavailable', reason: 'authorization-unavailable' } : { kind: view.identity });
        },
        beginFactPublication(input: { endpoint: { id: string }; payload: { wire: string } }) {
          view.calls.push({ method: 'device', endpoint: input.endpoint.id, wire: input.payload.wire });
          if (view.publish) { const result = view.publish(input.endpoint.id, input.payload.wire); return { result, settled: result.then(() => {}), cancel() {} }; }
          return settle(view.deviceOutcomes.length ? view.deviceOutcomes.shift() : { kind: view.device });
        },
        receive(query: { endpoint: string; filter: Record<string, unknown> }, callbacks: { batch(sequence: number, wires: readonly string[]): Promise<unknown> }) {
          // As the Worker: one finite query pool-wide, a second is refused busy.
          if (view.outstanding) { const busy = Promise.resolve({ stop: { kind: 'unavailable', reason: 'busy' } }); return { result: busy, settled: Promise.resolve(), cancel() {} }; }
          view.calls.push({ method: 'receive', endpoint: query.endpoint, filter: query.filter });
          let page = view.page?.(query.endpoint, query.filter) ?? view.pages.shift() ?? [], stop = view.stops.shift() ?? view.receiveStop;
          if (view.relay) {
            const relay = view.relay, { since, limit } = query.filter as { since?: number; limit: number }, until = relay.deaf ? undefined : (query.filter as { until?: number }).until;
            const at = (wire: string) => (JSON.parse(wire) as { created_at: number }).created_at;
            const held = relay.wires.filter(wire => (until === undefined || at(wire) <= until) && (since === undefined || at(wire) >= since))
              .sort((a, b) => at(b) - at(a) || (idOfWire(a) < idOfWire(b) ? -1 : 1)).slice(0, Math.min(limit, relay.cap ?? limit));
            page = relay.cut !== undefined && held.length > relay.cut ? held.slice(0, relay.cut) : held;
            stop = page.length < held.length ? 'bounded:queue-limit' : 'eose';
          }
          view.outstanding++;
          const [kind, reason] = stop.split(':');
          const wait = view.readMs?.(query.endpoint);
          const result = (async () => { await (wait ? new Promise(resolve => setTimeout(resolve, wait)) : Promise.resolve()); if (page.length) await callbacks.batch(1, page); return { stop: { kind, ...(reason ? { reason } : {}) }, receivedEvents: page.length, receivedBytes: 0, deliveredEvents: page.length, relayComplete: 'unverified' }; })();
          const settled = result.then(() => { view.outstanding--; });
          return { result: settled.then(() => result), settled, cancel() {} };
        },
        receiveIdentity(this: unknown, query: { endpoint: string; filter: Record<string, unknown> }, callbacks: { batch(sequence: number, wires: readonly string[]): Promise<unknown> }) {
          return (this as unknown as { receive(q: typeof query, c: typeof callbacks): unknown }).receive(query, callbacks);
        },
        live(query: { endpoint: string; filter: Record<string, unknown> }, callbacks: { batch(sequence: number, wires: readonly string[]): Promise<unknown>; eose?(): void }, signal: AbortSignal) {
          view.calls.push({ method: 'live', endpoint: query.endpoint, filter: query.filter });
          const result = (async () => {
            if (view.liveWires.length) await callbacks.batch(1, view.liveWires.splice(0));
            callbacks.eose?.();
            await new Promise<void>(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', () => resolve(), { once: true }); });
            return { stop: { kind: 'unavailable', reason: 'cancelled' } };
          })();
          return { result, settled: result.then(() => {}), cancel() {} };
        },
        close: async () => {},
      };
    },
    close: async () => {},
  }),
}));
vi.mock('./locks', () => ({ webLocks: () => ({ hold: async () => { if (view.lockWaitMs) await new Promise(resolve => setTimeout(resolve, view.lockWaitMs)); return { release: async () => {} }; } }) }));

const relayA = 'wss://a.relay.example', relayB = 'wss://b.relay.example', device = 'd'.repeat(64);
const wrap = (created_at = Math.floor(Date.now() / 1000), content = 'sealed', key = generateSecretKey(), kind = 1059) => wireJson(finalizeEvent({ kind, created_at, tags: kind === 1059 ? [['p', device]] : [], content }, key));
/** The same event id and signature over other content: what a malicious relay serves to shadow a real event (F2 of the task-6 review). */
const corrupt = (wire: string) => JSON.stringify({ ...JSON.parse(wire) as object, content: 'forged' });
const idOfWire = (wire: string) => (JSON.parse(wire) as { id: string }).id;
const manyRelays = (count: number) => Array.from({ length: count }, (_, n) => `wss://r${n + 1}.relay.example`);
const signed = { kind: 'signed', eventId: 'e'.repeat(64), eventWire: '{}' } as const;

beforeEach(() => {
  view.calls = []; view.identity = 'accepted'; view.device = 'accepted'; view.deviceOutcomes = []; view.stops = []; view.pages = []; view.liveWires = []; view.receiveStop = 'eose'; view.attached = null; view.lockWaitMs = 0; view.outstanding = 0; view.relay = null; view.pool = null; view.page = null; view.readMs = null; view.publish = null;
  vi.stubGlobal('window', globalThis);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('hello send (target)', () => {
  it('sends on the unauthenticated identity connection to every QR relay, never answering AUTH there', async () => {
    const { sendDeviceSetupHello } = await import('./device-setup-relays'), authenticate = vi.fn(async () => signed), hello = wrap();
    await sendDeviceSetupHello({ wire: hello, relays: [relayA, relayB], signal: new AbortController().signal, authenticate });
    expect(view.calls.map(call => [call.method, call.endpoint])).toEqual([['identity', relayA], ['identity', relayB]]);
    expect(authenticate).not.toHaveBeenCalled();
  });
  it('sends again on the device-authenticated connection where a relay demands AUTH, with the new device key only for the QR relays', async () => {
    const { sendDeviceSetupHello } = await import('./device-setup-relays'), authenticate = vi.fn(async () => signed);
    view.identity = 'auth';
    await sendDeviceSetupHello({ wire: wrap(), relays: [relayA], signal: new AbortController().signal, authenticate });
    expect(view.calls.map(call => call.method)).toEqual(['identity', 'device']);
    // The pool's AUTH answers only for this call's relays.
    expect(await view.attached!.authenticate({ endpoint: relayA, challenge: 'c' }, new AbortController().signal)).toBe(signed);
    expect(await view.attached!.authenticate({ endpoint: 'wss://other.example', challenge: 'c' }, new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'unconfigured-relay' });
    expect(authenticate).toHaveBeenCalledTimes(1);
  });
  it('does not resend without the new device\'s AUTH, and throws when no relay took the hello', async () => {
    const { sendDeviceSetupHello } = await import('./device-setup-relays');
    view.identity = 'auth';
    await expect(sendDeviceSetupHello({ wire: wrap(), relays: [relayA], signal: new AbortController().signal })).rejects.toMatchObject({ name: 'NetworkError' });
    expect(view.calls.map(call => call.method)).toEqual(['identity']);
  });
  // Review G2-03 (spec 02 §3, 05 §6): a QR may name up to 16 relays and the pool takes four publications and four sockets, so the hello goes through a bounded queue.
  it('a hello to six relays asks every one of them, never with more than three in flight, and is sent when one of the first four took it', async () => {
    const { sendDeviceSetupHello } = await import('./device-setup-relays'), relays = manyRelays(6);
    view.pool = { jobs: 0, peak: 0, sockets: [], by: Object.fromEntries(relays.slice(0, 3).map(relay => [relay, 'refused'])) };
    await sendDeviceSetupHello({ wire: wrap(), relays, signal: new AbortController().signal });
    expect(view.calls.map(call => call.endpoint).sort()).toEqual([...relays].sort());
    expect(view.pool.peak).toBeLessThanOrEqual(3);
  }, 30_000);
  // Review V-g2 V-03: the source watches only the first four relays (in normalised, sorted order), so a hello that only a fifth or later relay took is not sent: the
  // person sees the failed send and can send it again, instead of waiting on a source that never reads it.
  it('a hello that only the fifth and sixth relays took is not sent, though every relay was asked', async () => {
    const { sendDeviceSetupHello } = await import('./device-setup-relays'), relays = manyRelays(6);
    view.pool = { jobs: 0, peak: 0, sockets: [], by: Object.fromEntries(relays.slice(0, 4).map(relay => [relay, 'refused'])) };
    await expect(sendDeviceSetupHello({ wire: wrap(), relays, signal: new AbortController().signal })).rejects.toMatchObject({ name: 'NetworkError' });
    expect(view.calls.map(call => call.endpoint).sort()).toEqual([...relays].sort());
  }, 30_000);
  // Review V-integrate I-01: the guardian join's reply goes through the same send, but its reader (the managing guardian's identity inbox) reads every relay of the
  // invite, so `watched` widens the relays whose acceptance counts; the device set-up hello keeps the first four.
  it('a join reply that only the sixth relay took is sent when every relay is watched, while a set-up hello that only the sixth took is not', async () => {
    const { sendDeviceSetupHello } = await import('./device-setup-relays'), relays = manyRelays(6);
    view.pool = { jobs: 0, peak: 0, sockets: [], by: Object.fromEntries(relays.slice(0, 5).map(relay => [relay, 'refused'])) };
    await sendDeviceSetupHello({ wire: wrap(), relays, signal: new AbortController().signal, watched: relays.length });
    expect(view.calls.map(call => call.endpoint).sort()).toEqual([...relays].sort());
    view.calls = []; view.pool = { jobs: 0, peak: 0, sockets: [], by: Object.fromEntries(relays.slice(0, 5).map(relay => [relay, 'refused'])) };
    await expect(sendDeviceSetupHello({ wire: wrap(), relays, signal: new AbortController().signal })).rejects.toMatchObject({ name: 'NetworkError' });
  }, 30_000);
  // Review V-g2 V-04, V-06: a refusal that reads `cancelled` is asked again at most five times, and the whole send has `SEND_STAGE_MS` (120 s) as a setup packet's stage has.
  it('a relay refused cancelled every time is asked six times and then the send ends', async () => {
    const { sendDeviceSetupHello } = await import('./device-setup-relays');
    view.pool = { jobs: 0, peak: 0, sockets: [], by: { [manyRelays(1)[0]!]: 'cancelled' } };
    vi.useFakeTimers();
    try {
      const done = sendDeviceSetupHello({ wire: wrap(), relays: manyRelays(1), signal: new AbortController().signal }), ended = expect(done).rejects.toMatchObject({ name: 'NetworkError' });
      await vi.advanceTimersByTimeAsync(40_000); await ended;
      expect(view.calls).toHaveLength(6);
    } finally { vi.useRealTimers(); }
  });
  it('a send to sixteen relays that all answer cancelled ends within the stage deadline, not after every relay\'s own retries', async () => {
    const { sendDeviceSetupHello } = await import('./device-setup-relays'), relays = manyRelays(16);
    view.pool = { jobs: 0, peak: 0, sockets: [], by: Object.fromEntries(relays.map(relay => [relay, 'cancelled'])) };
    vi.useFakeTimers();
    try {
      let ended = false;
      const done = sendDeviceSetupHello({ wire: wrap(), relays, signal: new AbortController().signal }).catch(() => { ended = true; });
      await vi.advanceTimersByTimeAsync(125_000);
      expect(ended).toBe(true); await done;
    } finally { vi.useRealTimers(); }
  });
  // Review V-g2 V-05, V-06: cancelling while a relay waits to be asked again asks no relay again and none of the relays still queued (a call cancelled before it starts
  // never reaches the queue, so it would show nothing).
  it('a hello cancelled while its relays wait to be asked again asks no relay again, nor those still queued', async () => {
    const { sendDeviceSetupHello } = await import('./device-setup-relays'), relays = manyRelays(6), stop = new AbortController();
    view.pool = { jobs: 0, peak: 0, sockets: [], by: Object.fromEntries(relays.map(relay => [relay, 'cancelled'])) };
    vi.useFakeTimers();
    try {
      const done = sendDeviceSetupHello({ wire: wrap(), relays, signal: stop.signal }), ended = expect(done).rejects.toMatchObject({ name: 'NetworkError' });
      await vi.advanceTimersByTimeAsync(500);
      expect(view.calls).toHaveLength(3);
      stop.abort();
      await vi.advanceTimersByTimeAsync(40_000); await ended;
      expect(view.calls).toHaveLength(3);
    } finally { vi.useRealTimers(); }
  });
  it('shows the lock wait as busy while another window holds the network (05 §6)', async () => {
    const { sendDeviceSetupHello } = await import('./device-setup-relays'), status = await import('./setup-network-status');
    const seen: boolean[] = []; const off = status.onSetupNetworkWaiting(value => seen.push(value));
    view.lockWaitMs = 400;
    await sendDeviceSetupHello({ wire: wrap(), relays: [relayA], signal: new AbortController().signal });
    off(); expect(seen).toEqual([true, false]); expect(status.setupNetworkWaiting()).toBe(false);
  });
});

describe('hello collector (source)', () => {
  async function collect(run: (stop: AbortController) => Promise<void> | void) {
    const { collectDeviceSetupHellos } = await import('./device-setup-relays');
    const stop = new AbortController(), accepted: string[] = [], reports: string[] = [];
    const done = collectDeviceSetupHellos({ relays: [relayA], device, signal: stop.signal, authenticate: async () => signed,
      accept: async wire => { accepted.push(wire); }, report: status => { reports.push(status); } });
    await vi.waitFor(() => expect(view.calls.some(call => call.method === 'live')).toBe(true));
    await run(stop); stop.abort(); await done;
    return { accepted, reports };
  }
  it('reads wraps to this device over the ceremony window, offers each distinct one once and drops wires over the envelope bound in bytes', async () => {
    const one = wrap(), large = wrap(undefined, '€'.repeat(Math.ceil(DEVICE_SETUP_ENVELOPE_MAX_BYTES / 3)));
    expect(large.length).toBeLessThan(262144 * 2);
    view.pages = [[one, one, large, 'junk']];
    const { accepted, reports } = await collect(() => {});
    expect(accepted).toEqual([one]);
    const read = view.calls.find(call => call.method === 'receive')!;
    expect(read.filter).toMatchObject({ kinds: [1059], '#p': [device], limit: 128 });
    expect(Math.floor(Date.now() / 1000) - (read.filter!.since as number)).toBeGreaterThanOrEqual(172_800);
    expect(view.calls.find(call => call.method === 'live')!.filter).toMatchObject({ since: read.filter!.since });
    expect(reports).toEqual(['reading']);
  });
  it('pages back with `until` while a page comes back full, so a back-dated hello behind other wraps is still read', async () => {
    const now = Math.floor(Date.now() / 1000), full = Array.from({ length: 128 }, (_, n) => wrap(now - n)), older = wrap(now - 3600);
    view.pages = [full, [older]];
    const { accepted } = await collect(() => {});
    expect(accepted).toContain(older); expect(accepted).toHaveLength(129);
    const reads = view.calls.filter(call => call.method === 'receive');
    // A short page is no longer the end (review G2-01): one more page below it, which brings nothing new, ends the read.
    expect(reads).toHaveLength(3); expect(reads[1]!.filter).toMatchObject({ until: now - 127 }); expect(reads[2]!.filter).toMatchObject({ until: now - 3600 });
  });
  it('reports a flood past 4,096 distinct wraps and offers nothing more', async () => {
    const now = Math.floor(Date.now() / 1000), key = generateSecretKey();
    view.pages = Array.from({ length: 32 }, (_, page) => Array.from({ length: 128 }, (_, n) => wrap(now - (page * 128 + n), 'sealed', key)));
    view.liveWires = [wrap(now - 5000, 'sealed', key)];
    const { accepted, reports } = await collect(() => {});
    expect(accepted).toHaveLength(4096); expect(reports.at(-1)).toBe('flooded');
    // The bound is the collector's own and cannot be lowered for a test, so this signs and verifies 4,097 real events (about 14 s on a quiet machine; the full suite and
    // other builds running beside it have taken it past 70 s): the timeout is generous on purpose, so load never decides the result.
  }, 300_000);
  it('offers only a verified wire: a corrupt copy under a real id from one relay does not shadow the real copy from another', async () => {
    const { collectDeviceSetupHellos } = await import('./device-setup-relays');
    const real = wrap(), stop = new AbortController(), accepted: string[] = [];
    view.pages = [[corrupt(real), 'junk'], [real]];
    const done = collectDeviceSetupHellos({ relays: [relayA, relayB], device, signal: stop.signal, authenticate: async () => signed, accept: async wire => { accepted.push(wire); } });
    await vi.waitFor(() => expect(view.calls.filter(call => call.method === 'live')).toHaveLength(2));
    stop.abort(); await done;
    expect(accepted).toEqual([real]);
  });
  it('pages on past a full page none of whose wires it admits (paging uses every wire the relay returned)', async () => {
    const now = Math.floor(Date.now() / 1000), key = generateSecretKey(), full = Array.from({ length: 128 }, (_, n) => corrupt(wrap(now - n, 'sealed', key))), older = wrap(now - 3600);
    view.pages = [full, [older]];
    const { accepted } = await collect(() => {});
    expect(accepted).toEqual([older]);
    // The page's ids were new from this relay, so the next page starts at its oldest second, inclusive (review G2-01: novelty is the relay's, not admission).
    expect(view.calls.filter(call => call.method === 'receive')[1]!.filter).toMatchObject({ until: now - 127 });
  });
  it('holds live REQs on at most four relays (the pool\'s sockets) when the code names more, and none of the rest loops', async () => {
    const { collectDeviceSetupHellos } = await import('./device-setup-relays'), relays = manyRelays(6), stop = new AbortController();
    const done = collectDeviceSetupHellos({ relays, device, signal: stop.signal, authenticate: async () => signed, accept: async () => {} });
    await vi.waitFor(() => expect(view.calls.filter(call => call.method === 'live')).toHaveLength(4));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(view.calls.filter(call => call.method === 'live').map(call => call.endpoint).sort()).toEqual(relays.slice(0, 4).sort());
    expect(view.calls.filter(call => call.method === 'receive').map(call => call.endpoint).every(endpoint => relays.slice(0, 4).includes(endpoint))).toBe(true);
    stop.abort(); await done;
  });
  it('reports failure when every relay fails', async () => {
    view.receiveStop = 'error';
    const { reports } = await collect(() => {});
    expect(reports[0]).toBe('failed');
  });
});

describe('setup data send (source)', () => {
  const stand = (n: number, kind: number) => JSON.stringify({ id: n.toString(16).padStart(64, '0'), kind, created_at: 1, pubkey: 'a'.repeat(64), tags: [], content: '', sig: 'b'.repeat(128) });
  it('publishes facts, then wraps, then the index, each to every QR relay on the device-authenticated connection', async () => {
    const { sendDeviceSetupData } = await import('./device-setup-relays'), fact = stand(1, 4460), wrapWire = stand(2, 1059), index = stand(3, 1059);
    await sendDeviceSetupData({ wires: [wrapWire, fact], index: [index], relays: [relayA, relayB], signal: new AbortController().signal, authenticate: async () => signed });
    expect(view.calls.every(call => call.method === 'device')).toBe(true);
    expect(view.calls.map(call => call.wire)).toEqual([fact, fact, wrapWire, wrapWire, index, index]);
  });
  it('tries a rate-limited or failed (relay, wire) again, counts a duplicate as taken, and does not retry a plain refusal', async () => {
    const { sendDeviceSetupData } = await import('./device-setup-relays'), fact = stand(1, 4460), index = stand(3, 1059);
    view.deviceOutcomes = [{ kind: 'refused', note: 'rate-limited: slow down' }, { kind: 'unavailable', reason: 'offline' }];
    await sendDeviceSetupData({ wires: [fact], index: [index], relays: [relayA, relayB], signal: new AbortController().signal, authenticate: async () => signed });
    expect(view.calls.filter(call => call.wire === fact).map(call => call.endpoint).sort()).toEqual([relayA, relayA, relayB, relayB]);
    view.calls = []; view.deviceOutcomes = [{ kind: 'refused', note: 'blocked: no' }];
    await expect(sendDeviceSetupData({ wires: [fact], index: [index], relays: [relayA, relayB], signal: new AbortController().signal, authenticate: async () => signed }))
      .rejects.toMatchObject({ name: 'NetworkError' });
    expect(view.calls.map(call => call.wire)).toEqual([fact, fact]);
  }, 20_000);
  it('tries again a wire whose socket was dropped as dead (the silent-timeout marker is no answer from the relay)', async () => {
    const { sendDeviceSetupData } = await import('./device-setup-relays'), { SILENT_TIMEOUT_NOTE } = await import('../../core/sync/relay-size'), fact = stand(1, 4460), index = stand(3, 1059);
    view.deviceOutcomes = [{ kind: 'refused', note: SILENT_TIMEOUT_NOTE }];
    await sendDeviceSetupData({ wires: [fact], index: [index], relays: [relayA, relayB], signal: new AbortController().signal, authenticate: async () => signed });
    expect(view.calls.filter(call => call.wire === fact).map(call => call.endpoint).sort()).toEqual([relayA, relayA, relayB]);
  }, 20_000);
  it('sends again only what lacks quorum, and only to the relays that did not take it', async () => {
    const { sendDeviceSetupData } = await import('./device-setup-relays'), delivered = new Map<string, Set<string>>();
    const one = stand(1, 4460), two = stand(2, 4460), index = stand(3, 1059), input = { index: [index], relays: [relayA, relayB], signal: new AbortController().signal, authenticate: async () => signed, delivered };
    view.deviceOutcomes = [{ kind: 'accepted' }, { kind: 'accepted' }, { kind: 'accepted' }, { kind: 'refused', note: 'blocked: no' }];
    await expect(sendDeviceSetupData({ ...input, wires: [one, two] })).rejects.toMatchObject({ name: 'NetworkError' });
    view.calls = [];
    await sendDeviceSetupData({ ...input, wires: [one, two] });
    expect(view.calls.map(call => [call.wire, call.endpoint])).toEqual([[two, relayB], [index, relayA], [index, relayB]]);
  });
  it('holds (throws) when a stage misses quorum, sending nothing after it', async () => {
    const { sendDeviceSetupData } = await import('./device-setup-relays');
    view.device = 'rejected';
    await expect(sendDeviceSetupData({ wires: [stand(1, 4460)], index: [stand(3, 1059)], relays: [relayA, relayB], signal: new AbortController().signal, authenticate: async () => signed }))
      .rejects.toMatchObject({ name: 'NetworkError' });
    expect(view.calls).toHaveLength(2);
  });
  describe('with a relay that does not answer', () => {
    const relayC = 'wss://c.relay.example', TIMEOUT = 10_000, healthy = () => new Promise(resolve => setTimeout(() => resolve({ kind: 'accepted' }), 50));
    const dead = () => new Promise(resolve => setTimeout(() => resolve({ kind: 'error', code: 'timeout' }), TIMEOUT));
    const facts = (count: number) => Array.from({ length: count }, (_, n) => stand(n + 1, 4460)), wraps = (count: number) => Array.from({ length: count }, (_, n) => stand(n + 1001, 1059)), index = stand(9999, 1059);
    /** Runs a send on fake time to its end: how it ended, and how long after its start each wire was first sent. */
    async function run(wires: string[], relays: string[]) {
      const { sendDeviceSetupData } = await import('./device-setup-relays'), sentAt = new Map<string, number>(), taken = new Map<string, Set<string>>(), publish = view.publish!;
      vi.useFakeTimers();
      const from = Date.now();
      view.publish = (endpoint, wire) => { if (!sentAt.has(wire)) sentAt.set(wire, Date.now() - from); return publish(endpoint, wire); };
      let ended: 'sent' | Error | null = null;
      void sendDeviceSetupData({ wires, index: [index], relays, signal: new AbortController().signal, authenticate: async () => signed, delivered: taken }).then(() => { ended = 'sent'; }, (error: Error) => { ended = error; });
      for (let at = 0; !ended && at < 4_000; at++) await vi.advanceTimersByTimeAsync(250);
      return { ended: ended as 'sent' | Error | null, took: Date.now() - from, sentAt, holds: (relay: string) => [...taken.values()].filter(set => set.has(relay)).length };
    }
    it.each([relayA, relayC])('is given up on after two failures in a row, so the others\' quorum is not kept waiting (%s dead)', async (gone) => {
      const relays = [relayA, relayB, relayC], wires = [...facts(60), ...wraps(20)];
      view.publish = endpoint => endpoint === gone ? dead() : healthy();
      const send = await run(wires, relays);
      expect(send.ended).toBe('sent');
      // Two failures one after the other, and the attempts already under way at the second: three timeouts at most, whatever the number of wires.
      expect(send.sentAt.get(index)).toBeLessThanOrEqual(3 * TIMEOUT); expect(send.took).toBeLessThanOrEqual(3 * TIMEOUT + 1_000);
      for (const relay of relays) expect(send.holds(relay), relay).toBe(relay === gone ? 0 : wires.length + 1);
    });
    it('is not given up on for one dropped connection, however many sends were on it', async () => {
      // Relay C is slower than the others, so several sends are on its one connection when that drops, three seconds in.
      let dropped = 0, from = 0;
      view.publish = endpoint => {
        if (endpoint !== relayC) return healthy();
        from ||= Date.now();
        const left = from + 3_000 - Date.now(), lost = left > 0 && left < 400;
        if (lost) dropped++;
        return new Promise(resolve => setTimeout(() => resolve(lost ? { kind: 'error', code: 'connection' } : { kind: 'accepted' }), lost ? left : 400));
      };
      const send = await run(facts(30), [relayA, relayB, relayC]);
      expect(send.ended).toBe('sent');
      expect(dropped).toBeGreaterThanOrEqual(2);
      // Every wire but, at most, those that were on the dropped connection.
      expect(send.holds(relayC)).toBeGreaterThanOrEqual(31 - dropped);
    });
    it('is still asked for every wire that lacks quorum without it, and the stage still needs its quorum', async () => {
      const wires = facts(4);
      view.publish = endpoint => endpoint === relayB ? dead() : healthy();
      const send = await run(wires, [relayA, relayB]);
      expect(send.ended).toMatchObject({ name: 'NetworkError' });
      expect(send.sentAt.has(index)).toBe(false);
      for (const wire of wires) expect(view.calls.some(call => call.endpoint === relayB && call.wire === wire)).toBe(true);
    });
    it('brings the quorum itself when it answers again, for wires another relay refuses', async () => {
      const wires = facts(6);
      let failed = 0;
      view.publish = endpoint => endpoint === relayA ? Promise.resolve({ kind: 'refused', note: 'blocked: no' }) : endpoint === relayC && failed < 6 ? (failed++, dead()) : healthy();
      const send = await run(wires, [relayA, relayB, relayC]);
      expect(send.ended).toBe('sent'); expect(send.holds(relayC)).toBe(7);
    });
    it('is asked nothing more once the stage\'s time is up, so a send that cannot reach its quorum is held soon after', async () => {
      const wires = facts(60);
      view.publish = endpoint => endpoint === relayB ? dead() : healthy();
      const send = await run(wires, [relayA, relayB]);
      expect(send.ended).toMatchObject({ name: 'NetworkError' });
      // The stage's 120 s, and the attempts under way at its end.
      expect(send.took).toBeLessThanOrEqual(120_000 + TIMEOUT + 1_000);
      expect(send.holds(relayA)).toBe(60); expect(send.sentAt.has(index)).toBe(false);
    });
    it('is told from one that is only slow, which gets every first attempt however long they take', async () => {
      view.publish = endpoint => endpoint === relayB ? new Promise(resolve => setTimeout(() => resolve({ kind: 'accepted' }), 9_000)) : healthy();
      const send = await run(facts(60), [relayA, relayB]);
      expect(send.ended).toBe('sent'); expect(send.took).toBeGreaterThan(150_000); expect(send.holds(relayB)).toBe(61);
    });
    it('has what is left for it dropped in one go, not one search of the queue for each wire', async () => {
      const { sendDeviceSetupData } = await import('./device-setup-relays'), count = 600, wires = facts(count);
      // Every look at a queued wire reads how many relays have it.
      let looks = 0, before = 0, after = 0;
      class Counted extends Set<string> { override get size(): number { looks++; return super.size; } }
      const taken = new Map<string, Set<string>>(wires.map(wire => [idOfWire(wire), new Counted()]));
      view.publish = (endpoint, wire) => { if (wire !== index) before = looks; else after ||= looks; return endpoint === relayC ? dead() : healthy(); };
      vi.useFakeTimers();
      let ended = false;
      void sendDeviceSetupData({ wires, index: [index], relays: [relayA, relayB, relayC], signal: new AbortController().signal, authenticate: async () => signed, delivered: taken }).then(() => { ended = true; });
      for (let at = 0; !ended && at < 1_000; at++) await vi.advanceTimersByTimeAsync(250);
      expect(ended).toBe(true);
      // Between the last fact's send and the index: a few passes over the queue.
      expect(after - before).toBeLessThan(30 * count);
    });
  });
  describe('when the pool has no connection free (`cancelled`)', () => {
    const facts = Array.from({ length: 40 }, (_, n) => stand(n + 1, 4460)), index = stand(9999, 1059), cancelled = { kind: 'unavailable', reason: 'cancelled' };
    async function run(wires: string[], relays: string[], signal = new AbortController().signal) {
      const { sendDeviceSetupData } = await import('./device-setup-relays');
      vi.useFakeTimers();
      let ended: 'sent' | Error | null = null;
      void sendDeviceSetupData({ wires, index: [index], relays, signal, authenticate: async () => signed }).then(() => { ended = 'sent'; }, (error: Error) => { ended = error; });
      for (let at = 0; !ended && at < 4_000; at++) await vi.advanceTimersByTimeAsync(250);
      return ended as 'sent' | Error | null;
    }
    it('tries the wire again, so five relays of which three refuse still carry a set-up on the other two', async () => {
      // Four sockets, as in the pool: a publication to a relay without one closes the socket least recently used, and is refused while that closes.
      const relays = manyRelays(5), sockets = new Map<string, number>();
      let closing = false, use = 0;
      view.publish = async endpoint => {
        if (!sockets.has(endpoint)) {
          if (closing) return cancelled;
          if (sockets.size >= 4) { closing = true; const [oldest] = [...sockets].sort((a, b) => a[1] - b[1])[0]!; setTimeout(() => { sockets.delete(oldest); closing = false; }, 100); return cancelled; }
        }
        sockets.set(endpoint, ++use);
        await new Promise(resolve => setTimeout(resolve, 50));
        return relays.indexOf(endpoint) < 3 ? { kind: 'refused', note: 'blocked: no' } : { kind: 'accepted' };
      };
      expect(await run(facts, relays)).toBe('sent');
    });
    it('gives up after the same five retries as for any other reason', async () => {
      view.publish = async endpoint => endpoint === relayB ? cancelled : { kind: 'accepted' };
      expect(await run(facts.slice(0, 1), [relayA, relayB])).toMatchObject({ name: 'NetworkError' });
      expect(view.calls.filter(call => call.endpoint === relayB)).toHaveLength(6);
    });
    it('tries the wire again past the stage\'s time too, within the same five retries, since the relay was never asked', async () => {
      // Both relays are healthy and slow: the packet needs more than two minutes. Past them, each wire's first offers to relay B meet a socket that is still closing.
      const from = Date.now(), refused = new Map<string, number>(), slow = () => new Promise(resolve => setTimeout(() => resolve({ kind: 'accepted' }), 9_000));
      let refusals = 5;
      view.publish = async (endpoint, wire) => {
        const count = refused.get(wire) ?? 0;
        if (endpoint !== relayB || wire === index || Date.now() - from < 125_000 || count >= refusals) return slow();
        refused.set(wire, count + 1); return cancelled;
      };
      expect(await run(facts, [relayA, relayB])).toBe('sent');
      expect(refused.size).toBeGreaterThan(0);
      vi.useRealTimers(); refused.clear(); refusals = Infinity;
      const again = Date.now(), calls = view.calls.length;
      view.publish = async (endpoint, wire) => {
        if (endpoint !== relayB || Date.now() - again < 125_000) return slow();
        refused.set(wire, (refused.get(wire) ?? 0) + 1); return cancelled;
      };
      expect(await run(facts, [relayA, relayB])).toMatchObject({ name: 'NetworkError' });
      expect(view.calls.length).toBeGreaterThan(calls); expect(new Set(refused.values())).toEqual(new Set([6]));
    });
    it('asks no more once the caller has cancelled', async () => {
      const stop = new AbortController();
      view.publish = async () => { stop.abort(); return cancelled; };
      expect(await run(facts.slice(0, 1), [relayA], stop.signal)).toMatchObject({ name: 'AbortError' });
      expect(view.calls).toHaveLength(1);
    });
  });
  it('refuses a packet without its index or with a wire of another kind', async () => {
    const { sendDeviceSetupData } = await import('./device-setup-relays'), input = { relays: [relayA], signal: new AbortController().signal, authenticate: async () => signed };
    await expect(sendDeviceSetupData({ ...input, wires: [stand(1, 4460)], index: [] })).rejects.toThrow();
    await expect(sendDeviceSetupData({ ...input, wires: [stand(1, 1)], index: [stand(3, 1059)] })).rejects.toThrow();
    expect(view.calls).toHaveLength(0);
  });
});

describe('setup data collect (target)', () => {
  const now = Math.floor(Date.now() / 1000), key = generateSecretKey();
  const factWire = (n: number) => wrap(now - n, 'fact ' + n, key, 4460), wrapAt = (n: number) => wrap(now - n, 'wrap ' + n, key);
  it('reads its wraps, opens the index and fetches the named facts by id alone, handing every wire over in index order', async () => {
    const { collectDeviceSetupData } = await import('./device-setup-relays'), accepted: string[] = [];
    const wrapWire = wrapAt(2), indexWire = wrapAt(9), stray = wrapAt(7), fact = factWire(1), ids = [idOfWire(fact), idOfWire(wrapWire)];
    view.pages = [[wrapWire, indexWire, stray], [fact]];
    await collectDeviceSetupData({ relays: [relayA], device, signal: new AbortController().signal, authenticate: async () => signed,
      open: wire => wire === indexWire ? { packet: 'p', part: 0, parts: 1, ids, at: 1 } : null, accept: wire => { accepted.push(wire); } });
    // An index whose digest does not match its ids is no index: nothing is handed over.
    expect(accepted).toEqual([]);
    const { deviceSetupPacketDigest } = await import('../../core/sync/device-setup-index');
    // After the short wrap page one more wrap page, empty, ends the read (review G2-01); then the by-id read.
    view.calls = []; view.pages = [[wrapWire, indexWire, stray], [], [fact]];
    await collectDeviceSetupData({ relays: [relayA], device, signal: new AbortController().signal, authenticate: async () => signed,
      open: wire => wire === indexWire ? { packet: deviceSetupPacketDigest(ids), part: 0, parts: 1, ids, at: 1 } : null, accept: wire => { accepted.push(wire); } });
    expect(accepted).toEqual([fact, wrapWire]);
    const reads = view.calls.filter(call => call.method === 'receive').map(call => call.filter);
    expect(reads[0]).toMatchObject({ kinds: [1059], '#p': [device], limit: 128 });
    expect(reads[2]).toEqual({ kinds: [4460], ids: [ids[0]], limit: 1 });
  });
  it('reads every QR relay, one finite read at a time (the Worker admits one)', async () => {
    const { collectDeviceSetupData } = await import('./device-setup-relays');
    view.pages = [[], []];
    await collectDeviceSetupData({ relays: [relayA, relayB], device, signal: new AbortController().signal, authenticate: async () => signed, open: () => null, accept: () => {} });
    expect(view.calls.filter(call => call.method === 'receive').map(call => call.endpoint).sort()).toEqual([relayA, relayB]);
  });
  it('hands over nothing while a named fact is missing', async () => {
    const { collectDeviceSetupData } = await import('./device-setup-relays'), { deviceSetupPacketDigest } = await import('../../core/sync/device-setup-index');
    const accepted: string[] = [], indexWire = wrapAt(9), wrapWire = wrapAt(2), ids = [idOfWire(factWire(1)), idOfWire(wrapWire)];
    view.pages = [[wrapWire, indexWire], []];
    await collectDeviceSetupData({ relays: [relayA], device, signal: new AbortController().signal, authenticate: async () => signed,
      open: wire => wire === indexWire ? { packet: deviceSetupPacketDigest(ids), part: 0, parts: 1, ids, at: 1 } : null, accept: wire => { accepted.push(wire); } });
    expect(accepted).toEqual([]);
  });
  it('keeps only verified wires: a forged copy of a named fact from the first relay does not stop the second relay being asked', async () => {
    const { collectDeviceSetupData } = await import('./device-setup-relays'), { deviceSetupPacketDigest } = await import('../../core/sync/device-setup-index');
    const accepted: string[] = [], indexWire = wrapAt(9), wrapWire = wrapAt(2), fact = factWire(1), ids = [idOfWire(fact), idOfWire(wrapWire)];
    // Relay A's wraps (with a forged copy of the wrap the index names), relay B's wraps, each relay's empty page that ends its read (review G2-01), then the
    // by-id reads: A serves a forged fact, B the real one.
    view.pages = [[corrupt(wrapWire), indexWire], [wrapWire], [], [], [corrupt(fact)], [fact]];
    await collectDeviceSetupData({ relays: [relayA, relayB], device, signal: new AbortController().signal, authenticate: async () => signed,
      open: wire => wire === indexWire ? { packet: deviceSetupPacketDigest(ids), part: 0, parts: 1, ids, at: 1 } : null, accept: wire => { accepted.push(wire); } });
    expect(accepted).toEqual([fact, wrapWire]);
    expect(view.calls.filter(call => call.method === 'receive' && (call.filter!.kinds as number[])[0] === 4460).map(call => call.endpoint)).toEqual([relayA, relayB]);
  });
  it('asks a relay whose by-id read failed for nothing more, and moves on to the next relay', async () => {
    const { collectDeviceSetupData } = await import('./device-setup-relays'), { deviceSetupPacketDigest } = await import('../../core/sync/device-setup-index');
    const accepted: string[] = [], indexWire = wrapAt(9), facts = Array.from({ length: 300 }, (_, n) => factWire(100 + n)), ids = facts.map(idOfWire);
    // Wraps from A and B, A's empty page that ends its read (review G2-01); A's first by-id read ends in an error (as a stall cancelled at its bound does); B serves every fact.
    view.pages = [[indexWire], [], [], [], facts.slice(0, 256), facts.slice(256)]; view.stops = ['eose', 'eose', 'eose', 'error'];
    await collectDeviceSetupData({ relays: [relayA, relayB], device, signal: new AbortController().signal, authenticate: async () => signed,
      open: wire => wire === indexWire ? { packet: deviceSetupPacketDigest(ids), part: 0, parts: 1, ids, at: 1 } : null, accept: wire => { accepted.push(wire); } });
    const byId = view.calls.filter(call => call.method === 'receive' && (call.filter!.kinds as number[])[0] === 4460).map(call => call.endpoint);
    expect(byId).toEqual([relayA, relayB, relayB]);
    expect(accepted).toEqual(facts);
  });
  it('stops reading a relay that serves junk wraps without end once the bytes kept from it pass the bound, and takes the packet from another', async () => {
    const { collectDeviceSetupData } = await import('./device-setup-relays'), { deviceSetupPacketDigest } = await import('../../core/sync/device-setup-index');
    const accepted: string[] = [], indexWire = wrapAt(9), wrapWire = wrapAt(2), fact = factWire(1), ids = [idOfWire(fact), idOfWire(wrapWire)];
    const honest: Record<string, string[][]> = { [relayB]: [[wrapWire, indexWire], [], [fact]] };
    // Validly signed wraps to the new device, each page a second older than the last, 32 KiB each.
    let served = 0;
    view.page = endpoint => endpoint === relayA ? [wrap(now - 10 - served++, 'x'.repeat(32 * 1024), key)] : honest[endpoint]!.shift() ?? [];
    await collectDeviceSetupData({ relays: [relayA, relayB], device, signal: new AbortController().signal, authenticate: async () => signed,
      open: wire => wire === indexWire ? { packet: deviceSetupPacketDigest(ids), part: 0, parts: 1, ids, at: 1 } : null, accept: wire => { accepted.push(wire); } }, 256 * 1024);
    expect(accepted).toEqual([fact, wrapWire]);
    // Eight wraps of a little over 32 KiB pass 256 KiB.
    expect(view.calls.filter(call => call.method === 'receive' && call.endpoint === relayA && (call.filter!.kinds as number[])[0] === 1059)).toHaveLength(8);
  });
  /** Runs a collect on fake time to its end: what it handed over, and how long it took. */
  async function collected(relays: string[], indexWire: string, ids: string[]) {
    const { collectDeviceSetupData } = await import('./device-setup-relays'), { deviceSetupPacketDigest } = await import('../../core/sync/device-setup-index');
    vi.useFakeTimers();
    const accepted: string[] = [], from = Date.now();
    let ended = false;
    void collectDeviceSetupData({ relays, device, signal: new AbortController().signal, authenticate: async () => signed,
      open: wire => wire === indexWire ? { packet: deviceSetupPacketDigest(ids), part: 0, parts: 1, ids, at: 1 } : null, accept: wire => { accepted.push(wire); } }).then(() => { ended = true; });
    for (let at = 0; !ended && at < 4_000; at++) await vi.advanceTimersByTimeAsync(1_000);
    return { accepted, took: Date.now() - from };
  }
  it('gives one relay ten minutes of reading in all, so one that answers each page late with one more wrap can\'t hold the packet back', async () => {
    const indexWire = wrapAt(9), wrapWire = wrapAt(2), fact = factWire(1), honest = [[wrapWire, indexWire], [], [fact]];
    let served = 0;
    view.readMs = endpoint => endpoint === relayA ? 14_000 : 0;
    view.page = (endpoint, filter) => endpoint === relayB ? honest.shift() ?? [] : (filter.kinds as number[])[0] === 1059 ? [wrapAt(10 + served++)] : [];
    const read = await collected([relayA, relayB], indexWire, [idOfWire(fact), idOfWire(wrapWire)]);
    expect(read.accepted).toEqual([fact, wrapWire]);
    expect(read.took).toBeLessThanOrEqual(600_000 + 15_000 + 1_000);
    // Its time is spent: it is asked for no fact either.
    expect(view.calls.filter(call => call.endpoint === relayA && (call.filter!.kinds as number[])[0] === 4460)).toHaveLength(0);
  });
  it('charges a relay only for its own reads, so a slow honest one still brings a large packet beside a slower one', async () => {
    // 100 pages at 5 s each, over 8 minutes of its own, beside a relay that spends its ten minutes.
    const wires = Array.from({ length: 100 }, (_, n) => wrapAt(n + 1)), indexWire = wrapAt(0);
    let served = 0, page = 0;
    view.readMs = endpoint => endpoint === relayA ? 14_000 : 5_000;
    view.page = endpoint => endpoint === relayA ? [wrapAt(1_000 + served++)] : page++ === 0 ? [indexWire] : wires.slice(page - 2, page - 1);
    const read = await collected([relayA, relayB], indexWire, wires.map(idOfWire));
    expect(read.accepted).toEqual(wires);
    expect(read.took).toBeGreaterThan(600_000);
  });
  it('the bound holds the largest set-up one relay can honestly hold: the whole record chain in envelopes, the epoch keys and the index', async () => {
    const { PACKET_RELAY_MAX_BYTES } = await import('./device-setup-relays'), { DEVICE_SETUP_CHAIN_MAX_BYTES, DEVICE_SETUP_CHAIN_MAX_RECORDS } = await import('../../core/sync/device-setup-chain');
    const { DEVICE_SETUP_INDEX_MAX_PARTS } = await import('../../core/sync/device-setup-message'), { EPOCH_DELIVERY_MAX_KEYS, EPOCH_ENVELOPE_MAX_BYTES } = await import('../../core/sync/device-epoch-envelope');
    const { DEVICE_SETUP_OPEN_MAX_BYTES } = await import('../../core/sync/device-setup-metadata');
    const index = DEVICE_SETUP_INDEX_MAX_PARTS * DEVICE_SETUP_ENVELOPE_MAX_BYTES;
    // A child's packet has no bound of its own past the chain's. An envelope is two layers of NIP-44: each pads by at most a quarter and base64 adds a third, and the two
    // events around them are under 1.5 KiB. Two tiers of at most 256 epochs each.
    const envelope = (source: number) => source * 25 / 9 + 1536;
    const child = DEVICE_SETUP_CHAIN_MAX_BYTES * 25 / 9 + DEVICE_SETUP_CHAIN_MAX_RECORDS * 1536 + index + 2 * Math.ceil(255 / (EPOCH_DELIVERY_MAX_KEYS - 1)) * EPOCH_ENVELOPE_MAX_BYTES;
    expect(PACKET_RELAY_MAX_BYTES).toBeGreaterThanOrEqual(child);
    // An adult's packet is refused past 8 MiB on both sides.
    expect(PACKET_RELAY_MAX_BYTES).toBeGreaterThanOrEqual(DEVICE_SETUP_OPEN_MAX_BYTES + index);
    // The growth taken above, on real envelopes at the worst sizes for the padding (just past a power of two).
    const nip44 = await import('nostr-tools/nip44'), peer = getPublicKey(generateSecretKey());
    const sealed = (kind: number, content: string) => { const own = generateSecretKey(); return wireJson(finalizeEvent({ kind, created_at: now, tags: kind === 1059 ? [['p', peer]] : [], content: nip44.encrypt(content, nip44.getConversationKey(own, peer)) }, own)); };
    for (const size of [1, 257, 1025, 4097, 8193, 16_385]) expect(sealed(1059, sealed(13, 'r'.repeat(size))).length, String(size)).toBeLessThanOrEqual(envelope(size));
  });
});

// Review G2-01: a finite read is cut by the Worker's own queue at 64 events (`bounded: queue-limit`, finite-facts.ts), and a relay may cap `limit`. Neither is
// the end of a read: a page ends it only when the relay answered and the page brought nothing new from that relay; a ceiling hit never reads as complete.
describe('set-up reads page on past a cut or capped page (review G2-01)', () => {
  const now = Math.floor(Date.now() / 1000), key = generateSecretKey();
  const wraps = (n: number) => Array.from({ length: n }, (_, i) => wrap(now - i, 'w ' + i, key));
  it('the identity read takes all of 100 wraps whose every read is cut at 64, and is complete only after a page with nothing new', async () => {
    const { readIdentityWraps } = await import('./device-setup-relays');
    const all = wraps(100); view.relay = { wires: all, cut: 64 };
    const read = await readIdentityWraps({ relays: [relayA], person: device, signal: new AbortController().signal });
    expect(read.wires.map(idOfWire).sort()).toEqual(all.map(idOfWire).sort());
    expect(read.complete).toBe(true);
    // The last read asked below what it already held and found nothing new.
    const reads = view.calls.filter(call => call.method === 'receive');
    expect(reads.length).toBeGreaterThanOrEqual(3);
  });
  it('the hello collector offers all of 100 wraps whose every read is cut at 64', async () => {
    const { collectDeviceSetupHellos } = await import('./device-setup-relays');
    const all = wraps(100); view.relay = { wires: all, cut: 64 };
    const stop = new AbortController(), accepted: string[] = [];
    const done = collectDeviceSetupHellos({ relays: [relayA], device, signal: stop.signal, authenticate: async () => signed, accept: async wire => { accepted.push(wire); } });
    await vi.waitFor(() => expect(view.calls.some(call => call.method === 'live')).toBe(true));
    stop.abort(); await done;
    expect(accepted.map(idOfWire).sort()).toEqual(all.map(idOfWire).sort());
  });
  it('a relay that caps every page at 50: the identity read and the set-up data collector read every wrap', async () => {
    const { readIdentityWraps, collectDeviceSetupData } = await import('./device-setup-relays'), { deviceSetupPacketDigest } = await import('../../core/sync/device-setup-index');
    const all = wraps(120); view.relay = { wires: all, cap: 50 };
    const read = await readIdentityWraps({ relays: [relayA], person: device, signal: new AbortController().signal });
    expect(read.wires).toHaveLength(120); expect(read.complete).toBe(true);
    // The packet's index is the oldest wrap; it names every other wrap.
    const index = all.at(-1)!, ids = all.slice(0, -1).map(idOfWire), accepted: string[] = [];
    await collectDeviceSetupData({ relays: [relayA], device, signal: new AbortController().signal, authenticate: async () => signed,
      open: wire => wire === index ? { packet: deviceSetupPacketDigest(ids), part: 0, parts: 1, ids, at: 1 } : null, accept: wire => { accepted.push(wire); } });
    expect(accepted).toHaveLength(119);
  });
  it('a capped relay with a crowded second: the wraps older than that second are still read (review V-round3 N1)', async () => {
    const { readIdentityWraps } = await import('./device-setup-relays');
    const crowd = Array.from({ length: 50 }, (_, i) => wrap(now, 'c ' + i, key)), older = Array.from({ length: 30 }, (_, i) => wrap(now - 10 - i, 'o ' + i, key));
    view.relay = { wires: [...crowd, ...older], cap: 50 };
    const read = await readIdentityWraps({ relays: [relayA], person: device, signal: new AbortController().signal });
    expect(read.wires.map(idOfWire).sort()).toEqual([...crowd, ...older].map(idOfWire).sort());
    expect(read.complete).toBe(true);
  });
  it('a relay that ignores `until` is not read to the ceiling, and its read is not complete (review V-round3 N2)', async () => {
    const { readIdentityWraps } = await import('./device-setup-relays');
    view.relay = { wires: wraps(200), cap: 50, deaf: true };
    const read = await readIdentityWraps({ relays: [relayA], person: device, signal: new AbortController().signal });
    expect(read.complete).toBe(false);
    expect(view.calls.filter(call => call.method === 'receive').length).toBeLessThanOrEqual(3);
  });
  it('a relay that ignores `until` while sending new wraps each page fails at the first page above it', async () => {
    const { readIdentityWraps } = await import('./device-setup-relays');
    view.pages = [[wrap(now, 'a', key), wrap(now - 5, 'b', key)], [wrap(now, 'c', key), wrap(now - 1, 'd', key)]];
    const read = await readIdentityWraps({ relays: [relayA], person: device, signal: new AbortController().signal });
    expect(read.complete).toBe(false);
    expect(view.calls.filter(call => call.method === 'receive')).toHaveLength(2);
  });
  it('a page of wires with no readable time is not an empty page: the read is not complete', async () => {
    const { readIdentityWraps } = await import('./device-setup-relays');
    view.pages = [['not a wire']];
    const read = await readIdentityWraps({ relays: [relayA], person: device, signal: new AbortController().signal });
    expect(read.complete).toBe(false);
  });
  it('a read that hits its page ceiling is never complete', async () => {
    const { readIdentityWraps } = await import('./device-setup-relays');
    view.relay = { wires: wraps(200), cap: 5 };
    const read = await readIdentityWraps({ relays: [relayA], person: device, signal: new AbortController().signal });
    expect(read.wires.length).toBeLessThan(200); expect(read.complete).toBe(false);
  });
  it('reports its page ceiling apart from a relay that failed: 2,201 wraps on one relay reach it (16 pages of 128), a relay that does not answer does not (Ruling 1)', async () => {
    const { readIdentityWraps } = await import('./device-setup-relays');
    view.relay = { wires: wraps(2_201) };
    const full = await readIdentityWraps({ relays: [relayA], person: device, signal: new AbortController().signal });
    expect(full.wires.length).toBeLessThan(2_201); expect(full.complete).toBe(false); expect(full.ceiling).toBe(true);
    view.relay = null; view.pages = []; view.stops = ['error'];
    const failed = await readIdentityWraps({ relays: [relayA], person: device, signal: new AbortController().signal });
    expect(failed.complete).toBe(false); expect(failed.ceiling).toBe(false);
    view.relay = { wires: wraps(300) };
    const whole = await readIdentityWraps({ relays: [relayA], person: device, signal: new AbortController().signal });
    expect(whole.complete).toBe(true); expect(whole.ceiling).toBe(false);
  }, 30_000);
});
