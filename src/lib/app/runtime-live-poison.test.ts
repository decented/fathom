import { afterEach, describe, expect, it, vi } from 'vitest';
import { RELAY, runtimeOutboxFixture, turn, until } from '../../../test/fixtures/runtime-outbox';
import { familyWorld } from '../../../test/fakes/family-world';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from './records';
import type { SyncWorkerEndpoint } from '../platform/browser/sync-worker-host';
import type { HostSyncMessage } from '../platform/browser/sync-worker-protocol';
import type { OutboxTransportAttachment } from './outbox-driver';
import { createRuntimeOutboxCoordinator, type RuntimeOutboxLeasePorts } from './runtime-outbox';
import { retireRuntimeOutbox } from './runtime';

const cleanup: (() => Promise<unknown>)[] = [];
// A failing run here is a held read: its lease's close never finishes, so cleanup does not wait on one for good.
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await Promise.race([close().catch(() => {}), new Promise(resolve => setTimeout(resolve, 200))]); vi.restoreAllMocks(); });

/** `until`, by wall clock: the first catch-up pass loads modules and can outlast `until`'s turns on a loaded machine. */
const soon = async (check: () => boolean): Promise<void> => { const caller = new Error().stack?.split('\n')[2]?.trim() ?? ''; await vi.waitFor(() => { if (!check()) throw Error(`not yet, ${caller}`); }, { timeout: 12_000, interval: 2 }); };
/** A real Core with its Runtime's own lanes stopped, driven by a separate coordinator. */
async function lanes() {
  await import('./finite-receive'); await import('../core/sync/finite-receive');
  const h = await runtimeOutboxFixture(cleanup, 2, { automatic: true }), t = h.tab(), session = await t.open(); await retireRuntimeOutbox(t.runtime);
  const core = session.fathom(), coordinator = createRuntimeOutboxCoordinator();
  const make = (ports: Partial<RuntimeOutboxLeasePorts> & Pick<RuntimeOutboxLeasePorts, 'load'>) => {
    const lease = coordinator.lease({ current: () => core, clock: h.clock, timers: h.clock, env: t.env, automatic: true, ...ports });
    cleanup.push(() => lease.close()); return lease;
  };
  return { h, t, session, core, coordinator, make };
}

function fakeWorker(script: { query?(message: Extract<HostSyncMessage, { type: 'query-start' }>, worker: ReturnType<typeof fakeWorker>): void; neg?(message: Extract<HostSyncMessage, { type: 'neg-start' }>, worker: ReturnType<typeof fakeWorker>): void; owned?(message: Extract<HostSyncMessage, { type: 'publish-owned' | 'publish-identity' }>, worker: ReturnType<typeof fakeWorker>): void; eose: boolean; refuse?: boolean }) {
  const sent: HostSyncMessage[] = [], messages = new Set<(value: unknown) => void>(), failures = new Set<() => void>();
  let refuse = false;
  const emit = (value: unknown): void => { for (const fn of [...messages]) fn(value); };
  const worker = { sent, emit, script,
    lives: () => sent.filter(message => message.type === 'live-start'),
    eose() { for (const message of worker.lives()) emit({ type: 'live-eose', scope: message.scope, request: message.request }); },
    refuseTermination() { refuse = true; }, fail() { for (const fn of [...failures]) fn(); },
    port: { post(message: HostSyncMessage) {
      sent.push(message);
      if (message.type === 'init') void Promise.resolve().then(() => emit({ type: 'ready', scope: message.scope }));
      else if (message.type === 'live-start' && worker.script.eose) void Promise.resolve().then(() => emit({ type: 'live-eose', scope: message.scope, request: message.request }));
      else if (message.type === 'cancel') void Promise.resolve().then(() => emit({ type: 'query-settled', scope: message.scope, request: message.request }));
      else if (message.type === 'query-start') worker.script.query?.(message, worker);
      else if (message.type === 'neg-start') worker.script.neg?.(message, worker);
      else if (message.type === 'publish-owned' || message.type === 'publish-identity') worker.script.owned?.(message, worker);
      else if (message.type === 'publish') void Promise.resolve().then(() => emit({ type: 'result', scope: message.scope, request: message.request, outcome: { kind: 'accepted' } }));
    }, onMessage(fn: (value: unknown) => void) { messages.add(fn); return () => { messages.delete(fn); }; },
    onFailure(fn: () => void) { failures.add(fn); return () => { failures.delete(fn); }; },
    terminate() { if (refuse || worker.script.refuse) throw Error('native failure'); } } satisfies SyncWorkerEndpoint };
  return worker;
}

// Spec 05 §6: a real poison through the real pool and the real live lane. Only the Worker is a stand-in: its failed termination is what poisons the pool.
describe('a poisoned pool and the live lane', () => {
  /** Built as the shell builds it (root.ts): one pool at a time, dropped on poison, the next load making a fresh one. */
  async function pooled(script: (index: number) => Parameters<typeof fakeWorker>[0], ports: Partial<RuntimeOutboxLeasePorts> = {}, options: { negentropy?: boolean; media?: string[] } = {}) {
    const [{ createSyncWorkerPool }, { createRuntimeLive }] = await Promise.all([import('../platform/browser/sync-worker-host'), import('./runtime-live')]);
    const x = await lanes(), workers: ReturnType<typeof fakeWorker>[] = [];
    let pool: ReturnType<typeof createSyncWorkerPool> | null = null, nonce = 0;
    const load = async (attachment: OutboxTransportAttachment) => {
      if (!pool) {
        const created = createSyncWorkerPool({ build: 'fixture-build', instance: () => (++nonce).toString(16).padStart(32, '0'), onPoison() { if (pool === created) pool = null; },
          start: async () => { const worker = fakeWorker(script(workers.length)); workers.push(worker); return worker.port; } });
        pool = created;
      }
      const view = pool.attach({ timers: attachment.timers, active: () => attachment.active(), authenticate: (input, signal) => attachment.authenticate(input, signal), poisoned: () => attachment.poisoned?.(), ...(attachment.terminated ? { terminated: attachment.terminated } : {}),
        configuration() { const configuration = attachment.configuration(); return configuration?.mode === 2 ? configuration : null; } });
      if (options.negentropy !== false) return view as never;
      const { negentropy: _unused, ...rest } = view; return rest as never;
    };
    // Before the lane starts: a record change once it runs would replace its Worker.
    if (options.media) await x.h.mode(x.core, 2, options.media);
    const lease = x.make({ load, device: 'ee'.repeat(32), live: body => createRuntimeLive(body), ...ports });
    const seen: { network: string; relays: readonly { state: string }[] }[] = [];
    lease.subscribe(status => { seen.push({ network: status.network, relays: status.relays }); });
    x.coordinator.select(lease);
    return { ...x, lease, workers, seen, load, live: ((body: Parameters<NonNullable<RuntimeOutboxLeasePorts['live']>>[0]) => createRuntimeLive(body)) as NonNullable<RuntimeOutboxLeasePorts['live']>, connected: () => lease.state().relays.some(relay => relay.state === 'connected') };
  }
  /** What the panel's relay line shows (StorageTargets): the live state only while network sync runs. */
  const saysConnected = (status: { network: string; relays: readonly { state: string }[] }): boolean => status.network === 'running' && status.relays.some(relay => relay.state === 'connected');
  const standing = (eose: boolean) => (): Parameters<typeof fakeWorker>[0] => ({ eose });

  it.each([
    ['Sync now, after a Worker failure whose termination fails', (w: ReturnType<typeof fakeWorker>) => { w.refuseTermination(); w.fail(); }, (x: Awaited<ReturnType<typeof pooled>>) => x.lease.request()],
    ['coming back online, after going offline whose termination fails', (w: ReturnType<typeof fakeWorker>, x: Awaited<ReturnType<typeof pooled>>) => { w.refuseTermination(); x.t.env.set({ online: false }); }, (x: Awaited<ReturnType<typeof pooled>>) => x.t.env.set({ online: true })],
  ] as const)('the next trigger (%s) brings up a new subscription, and the panel never says connected meanwhile', async (_name, poison, trigger) => {
    const x = await pooled(index => ({ eose: index === 0 }), {}, { negentropy: false });
    await until(() => x.connected()); expect(saysConnected(x.lease.state())).toBe(true);
    const first = x.workers[0]!; x.seen.length = 0;
    poison(first, x);
    await until(() => x.lease.state().live === 'off');
    // Between pools: the blocker with its way out, no relay line, and the lock kept (a poisoned pool's sockets are uncertain).
    expect(x.lease.state()).toMatchObject({ network: 'held', poolFailed: true, live: 'off', relays: [] });
    await turn(); expect(x.workers).toHaveLength(1);
    trigger(x);
    await until(() => x.workers.length === 2 && x.workers[1]!.lives().length === 3);
    expect(x.lease.state()).toMatchObject({ poolFailed: false, live: 'on' });
    expect(x.seen.filter(saysConnected)).toEqual([]);
    // The relay line reads as waiting until the new subscription's relay has answered.
    expect(x.lease.state().relays.map(relay => relay.state)).toEqual(['waiting']);
    x.workers[1]!.eose(); await until(() => x.connected());
    expect(first.sent.filter(message => message.type === 'live-start')).toHaveLength(3);
    await x.lease.close();
  });
  it('a poisoned pool clears the relay line at once, even while the lane is still finishing an ingest', async () => {
    const x = await pooled(standing(true), {}, { negentropy: false });
    await until(() => x.connected());
    // A kind-1059 wire reaches the Core's receive on the wraps subscription; the gate keeps that ingest out for as long as the case needs.
    let release!: (value: { stored: string[]; dropped: [] }) => void;
    const receive = vi.spyOn(x.core, 'receive').mockImplementation(() => new Promise(resolve => { release = resolve as typeof release; }));
    const worker = x.workers[0]!, wraps = worker.lives().find(message => (message.filter.kinds as readonly number[] | undefined)?.includes(1059))!;
    worker.emit({ type: 'query-batch', scope: wraps.scope, request: wraps.request, sequence: 1, wires: [JSON.stringify({ kind: 1059, created_at: 1 })] }); await turn();
    expect(receive).toHaveBeenCalledTimes(1); // The ingest is out, so the batch has no answer yet.
    const credits = (): number => worker.sent.filter(message => message.type === 'query-batch-result').length;
    expect(credits()).toBe(0);
    worker.refuseTermination(); worker.fail();
    await until(() => x.lease.state().network === 'held');
    expect(credits()).toBe(0); // Still out: the clear did not wait for it.
    expect(x.lease.state().relays).toEqual([]); expect(saysConnected(x.lease.state())).toBe(false);
    release({ stored: [], dropped: [] }); await turn(); await turn();
    expect(credits()).toBe(0); // And no credit goes back to a poisoned Worker once it ends.
  });
  it('a poison during catch-up\'s paged read of this device\'s wraps does not hold the lane', async () => {
    let stored: unknown = null, wrapRead = false;
    const script = (index: number): Parameters<typeof fakeWorker>[0] => ({ eose: true,
      neg(message, worker) { void Promise.resolve().then(() => { worker.emit({ type: 'neg-result', scope: message.scope, request: message.request, result: { stop: { kind: 'refused' }, sentFrames: 0, receivedFrames: 0, binaryBytes: 0 } }); worker.emit({ type: 'neg-settled', scope: message.scope, request: message.request }); }); },
      query(message, worker) {
        if (index === 0 && message.filter.kinds[0] === 1059) { wrapRead = true; return; } // Held: it is out when the pool goes.
        void Promise.resolve().then(() => { worker.emit({ type: 'query-result', scope: message.scope, request: message.request, result: { stop: { kind: 'eose', hints: { finish: true, more: false, auth: false } }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' } }); worker.emit({ type: 'query-settled', scope: message.scope, request: message.request }); });
      } });
    const x = await pooled(script, { pagingProgress: { read: async () => stored, write: async value => { stored = value; } } });
    await until(() => wrapRead);
    const first = x.workers[0]!; first.refuseTermination(); first.fail();
    await until(() => x.lease.state().live === 'off');
    expect(x.lease.state()).toMatchObject({ network: 'held', poolFailed: true, relays: [] });
    x.lease.request();
    await until(() => x.workers.length === 2 && x.workers[1]!.lives().length === 3);
    await x.lease.close();
  });
  const eoseResult = { stop: { kind: 'eose', hints: { finish: true, more: false, auth: false } }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' };
  const answerQuery = (message: Extract<HostSyncMessage, { type: 'query-start' }>, worker: ReturnType<typeof fakeWorker>): void => { void Promise.resolve().then(() => { worker.emit({ type: 'query-result', scope: message.scope, request: message.request, result: eoseResult }); worker.emit({ type: 'query-settled', scope: message.scope, request: message.request }); }); };
  const refuseNeg = (message: Extract<HostSyncMessage, { type: 'neg-start' }>, worker: ReturnType<typeof fakeWorker>): void => { void Promise.resolve().then(() => { worker.emit({ type: 'neg-result', scope: message.scope, request: message.request, result: { stop: { kind: 'refused' }, sentFrames: 0, receivedFrames: 0, binaryBytes: 0 } }); worker.emit({ type: 'neg-settled', scope: message.scope, request: message.request }); }); };
  /** A read of family facts held on the first Worker, so it is out when the pool goes; every other read answers at once. */
  const heldFactRead = (flag: { held: boolean }) => (index: number): Parameters<typeof fakeWorker>[0] => ({ eose: index === 0, neg: refuseNeg,
    query(message, worker) { if (index === 0 && message.filter.kinds[0] === 4460) { flag.held = true; return; } answerQuery(message, worker); } });
  const paged = (): Partial<RuntimeOutboxLeasePorts> => { let stored: unknown = null; return { pagingProgress: { read: async () => stored, write: async value => { stored = value; } } }; };
  const poisonNow = (worker: ReturnType<typeof fakeWorker>): void => { worker.refuseTermination(); worker.fail(); };
  const settledOf = (operation: { readonly settled: Promise<void> }) => { const seen = { resolved: false, rejected: false }; void operation.settled.then(() => { seen.resolved = true; }, () => { seen.rejected = true; }); return seen; };

  // The owner's ruling of 3 November (05 §6): the hold waited for evidence that can't arrive, so a finite read ends with the pool.
  describe('a finite read caught by the poison', () => {
    it('ends as cancelled, claiming nothing, and a later read runs on the fresh pool', async () => {
      const x = await pooled(() => ({ eose: true, query: answerQuery }), {}, { negentropy: false });
      await until(() => x.connected());
      const first = x.workers[0]!; first.script.query = () => {};
      const read = x.lease.receive(), seen = settledOf(read); await until(() => first.sent.some(message => message.type === 'query-start'));
      poisonNow(first);
      await until(() => x.lease.state().network === 'held');
      await soon(() => seen.resolved);
      expect(seen.rejected).toBe(false);
      const answered = await read.result;
      expect(answered.kind === 'finished' ? answered.summary.stop : answered).toMatchObject(answered.kind === 'finished' ? { kind: 'unavailable', reason: 'cancelled' } : { kind: 'refused', reason: 'cancelled' });
      x.lease.request();
      await until(() => x.workers.length === 2 && x.workers[1]!.lives().length === 3);
      await until(() => x.connected());
      const later = x.lease.receive();
      await soon(() => x.workers[1]!.sent.some(message => message.type === 'query-start'));
      expect(await later.result).toMatchObject({ kind: 'finished', summary: { stop: { kind: 'eose' } } });
      await until(() => x.lease.state().ingress === 'idle');
    });
    it('does not stop catch-up: the fresh pool compares and reads again, with no false connected, and the read that was caught claims nothing', async () => {
      let stored: { facts?: Record<string, { since: number; until?: number }> } | null = null;
      const flag = { held: false }, x = await pooled(heldFactRead(flag), { pagingProgress: { read: async () => stored, write: async value => { stored = value as typeof stored; } } });
      await soon(() => flag.held);
      const first = x.workers[0]!; x.seen.length = 0; poisonNow(first);
      await soon(() => x.lease.state().ingress === 'idle' && x.lease.state().live === 'off');
      expect(x.lease.state()).toMatchObject({ network: 'held', poolFailed: true, relays: [], lastCatchUpAtSec: null });
      await turn(); expect(x.workers).toHaveLength(1); // Nothing restarts without a trigger.
      x.lease.request();
      await soon(() => x.workers.length === 2 && x.workers[1]!.lives().length > 0);
      expect(x.seen.filter(saysConnected)).toEqual([]);
      expect(x.lease.state().relays.map(relay => relay.state)).toEqual(['waiting']); // Until its new subscription's relay has answered.
      x.workers[1]!.eose(); await until(() => x.connected());
      await soon(() => x.workers[1]!.sent.some(message => message.type === 'neg-start'));
      await soon(() => x.workers[1]!.sent.some(message => message.type === 'query-start' && message.filter.kinds[0] === 4460));
      await until(() => x.lease.state().ingress === 'idle');
      await x.lease.close();
    });
    it('does not hold up stopping the coordinator (starting a device set-up)', async () => {
      const flag = { held: false }, x = await pooled(heldFactRead(flag), paged());
      await soon(() => flag.held);
      poisonNow(x.workers[0]!);
      await until(() => x.lease.state().network === 'held');
      let stopped = false; void x.coordinator.stop().then(() => { stopped = true; });
      await soon(() => stopped);
      x.coordinator.resume();
      await x.lease.close();
    });
    it('does not hold up closing the lease, so a new lease gets the network', async () => {
      const flag = { held: false }, x = await pooled(heldFactRead(flag), paged());
      await soon(() => flag.held);
      poisonNow(x.workers[0]!);
      await until(() => x.lease.state().network === 'held');
      let closed = false; void x.lease.close().then(() => { closed = true; });
      await soon(() => closed);
      const before = x.workers.length, next = x.make({ load: x.load, device: 'ee'.repeat(32), live: x.live });
      x.coordinator.select(next);
      await soon(() => next.state().network === 'running' && x.workers.length > before && x.workers.at(-1)!.lives().length > 0);
      await next.close();
    });
  });

  // The owner's ruling of 3 November (05 §6): while a pool is held only a named trigger starts a Worker. Work asked for meanwhile is refused and runs after the trigger.
  describe('while the pool is held', () => {
    const MEDIA = 'https://media.example', mediaPolicy = { revision: () => 'r', decide: () => 'unknown', subscribe: () => () => {} } as never;
    const mediaPorts = (missing: () => Promise<{ sha256: string; size: number }[]>): Partial<RuntimeOutboxLeasePorts> => ({ mediaFetch: { codec: () => browserEndpointCodec, mediaPolicy, missing, arrived() {}, failed() {}, done() {} } });
    const blob = { sha256: '11'.repeat(32), size: 3 };
    const nothingStarts = async (x: { workers: unknown[] }): Promise<void> => { for (let i = 0; i < 5; i++) await turn(); expect(x.workers).toHaveLength(1); };
    it('a read queued behind the caught read is refused and starts no Worker', async () => {
      const x = await pooled(() => ({ eose: true, query: answerQuery }), {}, { negentropy: false });
      await until(() => x.connected());
      const first = x.workers[0]!; first.script.query = () => {};
      const caught = settledOf(x.lease.receive()); await until(() => first.sent.some(message => message.type === 'query-start'));
      const queued = x.lease.receive(); await turn(); expect(x.lease.state().ingress).toBe('running');
      poisonNow(first);
      expect(await queued.result).toMatchObject({ kind: 'refused' });
      await soon(() => caught.resolved && x.lease.state().ingress === 'idle');
      await nothingStarts(x);
      expect(x.lease.state()).toMatchObject({ network: 'held', poolFailed: true });
      await x.lease.close();
    });
    it('a read asked for after the poison is refused and starts no Worker; after a trigger a read runs on the fresh pool', async () => {
      const x = await pooled(() => ({ eose: true, query: answerQuery }), {}, { negentropy: false });
      await until(() => x.connected());
      poisonNow(x.workers[0]!);
      await soon(() => x.lease.state().live === 'off' && x.lease.state().ingress === 'idle');
      expect(await x.lease.receive().result).toMatchObject({ kind: 'refused', reason: 'busy' });
      await nothingStarts(x);
      expect(x.lease.state()).toMatchObject({ network: 'held', poolFailed: true });
      x.lease.request();
      await until(() => x.workers.length === 2 && x.connected());
      expect(await x.lease.receive().result).toMatchObject({ kind: 'finished', summary: { stop: { kind: 'eose' } } });
      await x.lease.close();
    });
    it('the media round is refused and starts no Worker; after a trigger it fetches on the fresh pool', async () => {
      const x = await pooled(() => ({ eose: true }), mediaPorts(async () => [blob]), { negentropy: false, media: [MEDIA] });
      await until(() => x.connected());
      poisonNow(x.workers[0]!);
      await soon(() => x.lease.state().live === 'off');
      for (const round of [1, 2]) {
        // A pass that got through would wait on a Worker that does not answer, so look for either.
        let answer: unknown = null; void x.lease.fetchMedia().then(value => { answer = value; });
        await soon(() => answer !== null || x.workers.length > 1);
        expect(x.workers, `round ${round}`).toHaveLength(1); expect(answer).toEqual({ kind: 'refused', reason: 'cancelled' });
        await nothingStarts(x);
      }
      expect(x.lease.state()).toMatchObject({ network: 'held', poolFailed: true, media: 'idle' });
      x.lease.request();
      await until(() => x.workers.length === 2);
      void x.lease.fetchMedia();
      await soon(() => x.workers[1]!.sent.some(message => message.type === 'download'));
      await x.lease.close();
    });
    it('a media pass running when the pool goes does not go on to start a Worker', async () => {
      let finish!: (wanted: { sha256: string; size: number }[]) => void, asked = false;
      const x = await pooled(() => ({ eose: true }), mediaPorts(() => { asked = true; return new Promise(resolve => { finish = resolve; }); }), { negentropy: false, media: [MEDIA] });
      await until(() => x.connected());
      const pass = x.lease.fetchMedia();
      await soon(() => asked); // It has its lane and is still looking for what is missing: it has not asked for the network yet.
      poisonNow(x.workers[0]!);
      await soon(() => x.lease.state().live === 'off');
      finish([blob]);
      await nothingStarts(x);
      expect(await pass).toEqual({ kind: 'refused', reason: 'cancelled' });
      await x.lease.close();
    });
    it('Sync now during a stop clears the blocker at once', async () => {
      const x = await pooled(() => ({ eose: true }), {}, { negentropy: false });
      await until(() => x.connected());
      const stopped = x.lease.stop();
      poisonNow(x.workers[0]!);
      expect(x.lease.state().poolFailed).toBe(true);
      x.lease.request();
      expect(x.lease.state().poolFailed).toBe(false);
      await stopped;
      await until(() => x.workers.length === 2);
      await x.lease.close();
    });
  });

  // The owner's ruling of 3 November (05 §6): each Worker left behind may keep the pool's budget of four sockets, so automatic starts stop after two in a row.
  describe('a native termination that keeps failing', () => {
    const hide = async (x: Awaited<ReturnType<typeof pooled>>): Promise<void> => { x.t.env.set({ visible: false }); await soon(() => x.lease.state().live === 'off' && x.lease.state().poolFailed); };
    const show = (x: Awaited<ReturnType<typeof pooled>>): void => { x.t.env.set({ visible: true }); };
    const stays = async (x: { workers: unknown[] }, count: number): Promise<void> => { for (let i = 0; i < 5; i++) await turn(); expect(x.workers).toHaveLength(count); };
    it('after two Workers left behind no automatic trigger starts another; the panel says so; Sync now still can', async () => {
      const x = await pooled(() => ({ eose: true, refuse: true }), {}, { negentropy: false });
      await until(() => x.connected());
      await hide(x); expect(x.lease.state().poolKeepsFailing).toBe(false);
      show(x); await until(() => x.workers.length === 2 && x.connected());
      await hide(x); expect(x.lease.state()).toMatchObject({ network: 'held', poolFailed: true, poolKeepsFailing: true });
      show(x); await stays(x, 2);
      x.t.env.set({ online: false }); await turn(); x.t.env.set({ online: true }); await stays(x, 2);
      await x.h.relays(x.core, [RELAY]); x.lease.changed(); await stays(x, 2);
      expect(x.lease.state()).toMatchObject({ network: 'held', poolFailed: true, poolKeepsFailing: true });
      expect(await x.lease.receive().result).toMatchObject({ kind: 'refused', reason: 'busy' }); await stays(x, 2);
      x.lease.request();
      await until(() => x.workers.length === 3);
      expect(x.lease.state()).toMatchObject({ poolFailed: false, poolKeepsFailing: false });
      // Sync now tries, and a third failure leaves it where it was: held, a person's choice each time.
      await until(() => x.connected());
      await hide(x); expect(x.lease.state().poolKeepsFailing).toBe(true);
      show(x); await stays(x, 3);
      await x.lease.close();
    });
    it('a termination that succeeds resets the count', async () => {
      const x = await pooled(index => ({ eose: true, refuse: index !== 1 }), {}, { negentropy: false });
      await until(() => x.connected());
      await hide(x); show(x); await until(() => x.workers.length === 2 && x.connected()); // One left behind.
      x.t.env.set({ visible: false }); await soon(() => x.lease.state().live === 'off'); // This one terminates cleanly.
      expect(x.lease.state().poolFailed).toBe(false);
      show(x); await until(() => x.workers.length === 3 && x.connected());
      await hide(x); expect(x.lease.state().poolKeepsFailing).toBe(false); // One in a row, not two.
      show(x); await until(() => x.workers.length === 4);
      await x.lease.close();
    });
    it('a new session starts the count again', async () => {
      const x = await pooled(() => ({ eose: true, refuse: true }), {}, { negentropy: false });
      await until(() => x.connected());
      await hide(x); show(x); await until(() => x.workers.length === 2 && x.connected()); await hide(x); show(x); await stays(x, 2);
      await x.lease.close();
      const next = x.make({ load: x.load, device: 'ee'.repeat(32), live: x.live });
      x.coordinator.select(next);
      await soon(() => x.workers.length === 3 && next.state().network === 'running');
      expect(next.state()).toMatchObject({ poolFailed: false, poolKeepsFailing: false });
      await next.close();
    });
    it('a Worker\'s own retirement failure, whose termination succeeds, does not count', async () => {
      const x = await pooled(() => ({ eose: true, query: answerQuery, neg() {} }));
      for (const round of [0, 1, 2]) {
        await soon(() => x.workers.length === round + 1 && x.workers[round]!.sent.some(message => message.type === 'neg-start'));
        const worker = x.workers[round]!, neg = worker.sent.find(message => message.type === 'neg-start')!;
        worker.emit({ type: 'neg-retirement-failed', scope: neg.scope, request: (neg as { request: string }).request });
        await soon(() => x.lease.state().poolFailed);
        expect(x.lease.state().poolKeepsFailing).toBe(false);
        show(x); x.t.env.set({ online: false }); x.t.env.set({ online: true });
      }
      await soon(() => x.workers.length === 4);
      await x.lease.close();
    });
  });

  // The owner's ruling of 3 November (05 §6): a comparison ends unfinished, with no verdict and no hold; the next trigger starts a fresh Worker.
  describe.each([
    ['a failed termination', (worker: ReturnType<typeof fakeWorker>) => poisonNow(worker)],
    ['its own Worker retirement failure', (worker: ReturnType<typeof fakeWorker>) => { const neg = worker.sent.find(message => message.type === 'neg-start')!; worker.emit({ type: 'neg-retirement-failed', scope: neg.scope, request: neg.request }); }],
  ])('a comparison caught by %s', (_name, poison) => {
    it('does not hold the network, gives no verdict, and the next trigger compares on a fresh Worker', async () => {
      const saved: { progress: { facts?: Record<string, { paged?: number; slow?: number }> } | null } = { progress: null };
      const x = await pooled(index => ({ eose: index === 0, query: answerQuery }), { pagingProgress: { read: async () => saved.progress, write: async value => { saved.progress = value as typeof saved.progress; } } });
      await soon(() => x.connected() && x.workers[0]!.sent.some(message => message.type === 'neg-start'));
      x.seen.length = 0;
      const first = x.workers[0]!; poison(first);
      await soon(() => x.lease.state().live === 'off' && x.lease.state().ingress === 'idle');
      // Sync now stays enabled (SyncNetwork: network held only with poolFailed), and the relay lines are gone.
      expect(x.lease.state()).toMatchObject({ network: 'held', poolFailed: true, live: 'off', relays: [], lastCatchUpAtSec: null, checks: [] });
      await turn(); expect(x.lease.state().poolFailed).toBe(true); expect(x.workers).toHaveLength(1);
      x.lease.request();
      await soon(() => x.workers.length === 2 && x.workers[1]!.lives().length > 0);
      expect(x.lease.state().poolFailed).toBe(false); expect(x.lease.state().network).not.toBe('held');
      expect(x.seen.filter(saysConnected)).toEqual([]);
      x.workers[1]!.eose(); await until(() => x.connected());
      await soon(() => x.workers[1]!.sent.some(message => message.type === 'neg-start'));
      for (const relay of Object.values(saved.progress?.facts ?? {})) { expect(relay.paged).toBeUndefined(); expect(relay.slow).toBeUndefined(); } // Not marked as lacking NIP-77, nor as slow.
      await x.lease.close();
    });
  });
});

// The owner's ruling of 3 November (05 §6): a publication stays unconfirmed, and its slot goes when the pool that owned it is dropped. A real Core, its staged wraps and its
// one wrap slot, the real publish lane, pool and coordinator; only the Worker is a stand-in.
describe('a wrap caught by the poison', () => {
  const RELAY = 'wss://relay.example';
  async function publishing(script: (index: number) => Parameters<typeof fakeWorker>[0]) {
    const { createSyncWorkerPool } = await import('../platform/browser/sync-worker-host');
    const w = familyWorld({ outboxEndpoints: browserEndpointCodec }), g = await w.setUpGuardian(), s = await w.open(w.main.runtime, g);
    cleanup.push(() => s.close());
    await retireRuntimeOutbox(w.main.runtime);
    const save = () => s.withHost(async host => {
      const record = await signRecord(host.signer, nextRecord(latestRecordEvent(host.fathom().snapshot()!)!, { storage: { mode: 2, relays: [RELAY], media: [] } }), w.clock.nowSeconds());
      expect((await host.fathom().save(familyFact(record))).ok).toBe(true);
    });
    await save();
    const workers: ReturnType<typeof fakeWorker>[] = [];
    let pool: ReturnType<typeof createSyncWorkerPool> | null = null, nonce = 0;
    const load = async (attachment: OutboxTransportAttachment) => {
      if (!pool) {
        const created = createSyncWorkerPool({ build: 'fixture-build', instance: () => (++nonce).toString(16).padStart(32, '0'), onPoison() { if (pool === created) pool = null; },
          start: async () => { const worker = fakeWorker(script(workers.length)); workers.push(worker); return worker.port; } });
        pool = created;
      }
      return pool.attach({ timers: attachment.timers, active: () => attachment.active(), authenticate: (input, signal) => attachment.authenticate(input, signal), poisoned: () => attachment.poisoned?.(), ...(attachment.terminated ? { terminated: attachment.terminated } : {}),
        configuration() { const configuration = attachment.configuration(); return configuration?.mode === 2 ? configuration : null; } }) as never;
    };
    const coordinator = createRuntimeOutboxCoordinator(), errors: unknown[] = [];
    const lease = coordinator.lease({ current: () => s.fathom(), clock: w.clock, timers: w.clock, env: w.main.env, automatic: true, load, onError: error => errors.push(error) });
    cleanup.push(() => lease.close());
    coordinator.select(lease);
    const receipt = async (id: string) => (await s.withHost(host => host.store.outbox())).find(row => row.ref === id)?.relays?.[RELAY];
    const owned = (worker: ReturnType<typeof fakeWorker>) => worker.sent.filter((message): message is Extract<HostSyncMessage, { type: 'publish-owned' | 'publish-identity' }> => message.type === 'publish-owned' || message.type === 'publish-identity');
    const facts = (worker: ReturnType<typeof fakeWorker>) => worker.sent.filter((message): message is Extract<HostSyncMessage, { type: 'publish' }> => message.type === 'publish').map(message => message.eventId);
    return { w, s, lease, workers, receipt, owned, facts, save, errors };
  }
  const accept = (message: Extract<HostSyncMessage, { type: 'publish-owned' | 'publish-identity' }>, worker: ReturnType<typeof fakeWorker>): void => { void Promise.resolve().then(() => {
    worker.emit({ type: 'publication-result', scope: message.scope, request: message.request, outcome: { kind: 'accepted' } });
    worker.emit({ type: 'publication-settled', scope: message.scope, request: message.request });
  }); };
  it.each([
    ['a failed termination', (worker: ReturnType<typeof fakeWorker>) => { worker.refuseTermination(); worker.fail(); }],
    ['its own Worker retirement failure', (worker: ReturnType<typeof fakeWorker>) => { const held = worker.sent.find(message => message.type === 'publish-owned' || message.type === 'publish-identity')!; worker.emit({ type: 'publication-retirement-failed', scope: held.scope, request: (held as { request: string }).request }); }],
  ] as const)('%s: nothing is claimed, the next wrap and the next fact to that relay go, and the resend of that wrap is what confirms it', async (_name, poison) => {
    const x = await publishing(index => ({ eose: true, ...(index === 0 ? {} : { owned: accept }) }));
    // Fake time passes only as the publish lane needs it: its start delay, then the hold-off after an attempt with no answer.
    const ticking = async (check: () => boolean | Promise<boolean>): Promise<void> => {
      const caller = new Error().stack?.split('\n')[2]?.trim(), give = Date.now() + 15_000;
      while (!await check()) {
        if (Date.now() > give) throw Error(`not yet, ${caller}: ${JSON.stringify(x.workers.map(worker => worker.sent.map(message => message.type)))} ${x.errors.map(String).join()}`);
        await x.w.clock.advance(250); await new Promise(resolve => setTimeout(resolve, 5));
      }
    };
    const first = () => x.workers[0]!, fresh = () => x.workers.slice(1);
    await ticking(() => x.workers.length === 1 && x.owned(first()).length === 1);
    const caught = x.owned(first())[0]!.eventId;
    poison(first()); await turn();
    await soon(() => x.lease.state().network === 'held' && x.lease.state().poolFailed);
    await turn(); expect(await x.receipt(caught)).toBeUndefined(); // Neither sent nor refused.
    x.lease.request();
    await ticking(() => fresh().some(worker => x.owned(worker).some(message => message.eventId === caught)));
    await until(async () => (await x.receipt(caught))?.state === 'ok');
    expect(x.lease.state().network).not.toBe('held');
    // The session's wrap slot is free again: ordinary facts to the same relay go, and so do wraps of the next version.
    const count = (of: (worker: ReturnType<typeof fakeWorker>) => unknown[]) => fresh().reduce((sum, worker) => sum + of(worker).length, 0);
    const facts = count(x.facts), wraps = count(x.owned);
    await x.save();
    await ticking(() => count(x.facts) > facts);
    await ticking(() => count(x.owned) > wraps);
    expect(x.errors.filter(error => !String(error).includes('sync pool failed'))).toEqual([]);
    await x.lease.close();
  });
});
