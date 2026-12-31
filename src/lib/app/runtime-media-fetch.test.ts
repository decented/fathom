import { describe, expect, it, vi } from 'vitest';
import type { Fathom } from '../core';
import type { BlobFetchOutcome } from './blob-fetch';
import { createRuntimeMediaFetch, serversInRecordOrder, type RuntimeMediaFetchPorts } from './runtime-media-fetch';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';

const A = 'https://a.media.example', B = 'https://b.media.example', C = 'https://c.media.example';
const H1 = '11'.repeat(32), H2 = '22'.repeat(32), H3 = '33'.repeat(32), H4 = '44'.repeat(32);
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

function harness(options: { listed?: string[]; wanted?: { sha256: string; size: number }[]; serve?: (server: string, sha256: string) => BlobFetchOutcome; receive?: Fathom['receiveBlobs']; now?: () => number } = {}) {
  const listed = options.listed ?? [B, A], wanted = options.wanted ?? [{ sha256: H1, size: 3 }];
  const record = { eventId: 'cd'.repeat(32), storage: { mode: 2 as const, relays: ['wss://r1.example', 'wss://r2.example'], media: listed } };
  const snapshot = { ledger: { record } };
  const receive = vi.fn(options.receive ?? (async (blobs: readonly { sha256: string; bytes: Uint8Array }[]) => ({ stored: blobs.map((blob) => blob.sha256), dropped: [] })));
  const core = { snapshot: () => snapshot, receiveBlobs: receive } as unknown as Fathom;
  const asked: string[] = [];
  const serve = options.serve ?? ((_server, hash) => (hash === H1 ? { kind: 'fetched', body: new Uint8Array([1, 2, 3]).buffer } : { kind: 'refused', note: 'Not served (HTTP 404)' }));
  const transport = { fetchBlob: vi.fn(async (input: { endpoint: { id: string }; sha256: string }) => { asked.push(`${input.endpoint.id}/${input.sha256.slice(0, 2)}`); return serve(input.endpoint.id, input.sha256); }), close: vi.fn(async () => {}) };
  const release = vi.fn(async () => {});
  const missing = vi.fn(async (_core: Fathom, limit: number) => limit === 1 ? (receive.mock.calls.length ? [] : wanted.slice(0, 1)) : wanted);
  const ports = {
    current: () => core, active: () => true, clock: () => ({ nowSeconds: options.now ?? (() => 0) }), timers: () => ({ schedule: () => () => {} }),
    codec: browserEndpointCodec, mediaPolicy: { revision: () => 'r', decide: () => 'unknown', subscribe: () => () => {} },
    acquireNetwork: vi.fn(async () => ({ release })), load: vi.fn(async () => transport), missing,
    arrived: vi.fn(), failed: vi.fn(), done: vi.fn(), retiring: vi.fn(),
  } as unknown as RuntimeMediaFetchPorts & { arrived: ReturnType<typeof vi.fn>; failed: ReturnType<typeof vi.fn>; done: ReturnType<typeof vi.fn>; acquireNetwork: ReturnType<typeof vi.fn> };
  const run = () => { const action = createRuntimeMediaFetch(ports); action.start(); return action; };
  return { ports, transport, receive, release, asked, run, missing };
}

describe('media lane fetch pass (spec 05 §6)', () => {
  it('lists the servers in the order the family record gives them, not the configuration\'s sorted order', () => {
    const configured = ['a', 'b', 'c'].map((n) => ({ id: `https://${n}.media.example`, url: `https://${n}.media.example`, aliases: [`https://${n}.media.example`] }));
    expect(serversInRecordOrder([C, A, B], configured).map((t) => t.id)).toEqual([C, A, B]);
    expect(serversInRecordOrder([B, 'https://unlisted.example'], configured).map((t) => t.id)).toEqual([B]);
  });
  it('tries the record\'s first server first, falls back on a refusal, hands the bytes to the Core and tells the views', async () => {
    const h = harness({ serve: (server, hash) => server === B ? { kind: 'refused', note: 'Not served (HTTP 404)' } : { kind: 'fetched', body: new Uint8Array([1, 2, 3]).buffer } });
    const action = h.run(), result = await action.operation.result; await action.operation.settled;
    expect(h.asked).toEqual([`${B}/11`, `${A}/11`]);
    expect(result).toEqual({ kind: 'finished', fetched: 1, failed: [], remaining: 0 });
    expect(h.receive).toHaveBeenCalledWith([{ sha256: H1, bytes: new Uint8Array([1, 2, 3]), server: A }]);
    expect(h.ports.arrived).toHaveBeenCalledWith([H1]); expect(h.ports.done).toHaveBeenCalledWith(H1); expect(h.ports.failed).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledOnce(); expect(h.transport.close).toHaveBeenCalledOnce();
  });
  it('tries the next server when a body fails the Core\'s own hash check, and reports a blob no server could give', async () => {
    const h = harness({ receive: async () => ({ stored: [], dropped: [{ sha256: H1, reason: 'hash' as const }] }) });
    const action = h.run(), result = await action.operation.result; await action.operation.settled;
    expect(h.asked).toEqual([`${B}/11`, `${A}/11`]);
    expect(result).toMatchObject({ kind: 'finished', fetched: 0, failed: [H1] });
    expect(h.ports.failed).toHaveBeenCalledWith(H1); expect(h.ports.arrived).not.toHaveBeenCalled();
  });
  it('marks the blob failed, ends the pass and starts no second download when the Core cannot store it', async () => {
    const h = harness({ wanted: [{ sha256: H1, size: 3 }, { sha256: H2, size: 3 }], receive: async () => { throw Object.assign(new Error('The quota has been exceeded'), { name: 'QuotaExceededError' }); } });
    const errors: unknown[] = []; (h.ports as { onError?: (cause: unknown) => void }).onError = (cause) => errors.push(cause);
    const action = h.run(), result = await action.operation.result; await action.operation.settled;
    expect(result).toEqual({ kind: 'refused', reason: 'storage-error' });
    expect(h.ports.failed).toHaveBeenCalledWith(H1); expect(h.ports.done).not.toHaveBeenCalled();
    expect(h.asked).toEqual([`${B}/11`]); expect(errors).toHaveLength(1);
    expect(h.release).toHaveBeenCalledOnce(); expect(h.transport.close).toHaveBeenCalledOnce();
  });
  it('asks a server that timed out or could not be reached nothing more in the same pass', async () => {
    const h = harness({ wanted: [{ sha256: H1, size: 3 }, { sha256: H2, size: 3 }], serve: (server) => server === B ? { kind: 'error', code: 'timeout' } : { kind: 'fetched', body: new Uint8Array([1, 2, 3]).buffer } });
    const action = h.run(), result = await action.operation.result; await action.operation.settled;
    expect(h.asked).toEqual([`${B}/11`, `${A}/11`, `${A}/22`]);
    expect(result).toMatchObject({ kind: 'finished', fetched: 2, failed: [] });
  });
  it('still asks a server that merely refused (it has not got the blob) for the next blob', async () => {
    const h = harness({ wanted: [{ sha256: H1, size: 3 }, { sha256: H2, size: 3 }], serve: (server, hash) => server === B && hash === H1 ? { kind: 'refused', note: 'Not served (HTTP 404)' } : { kind: 'fetched', body: new Uint8Array([1, 2, 3]).buffer } });
    const action = h.run(); await action.operation.result; await action.operation.settled;
    expect(h.asked).toEqual([`${B}/11`, `${A}/11`, `${B}/22`]);
  });
  it('does not store, retry or mark failed a blob the deletion barrier refuses', async () => {
    const h = harness({ receive: async () => ({ stored: [], dropped: [{ sha256: H1, reason: 'deleted' as const }] }) });
    const action = h.run(), result = await action.operation.result; await action.operation.settled;
    expect(h.asked).toEqual([`${B}/11`]);
    expect(result).toMatchObject({ kind: 'finished', fetched: 0, failed: [] });
    expect(h.ports.failed).not.toHaveBeenCalled(); expect(h.ports.arrived).not.toHaveBeenCalled();
  });
  it('goes on to the next blob when a server has one and not another, one blob at a time', async () => {
    const h = harness({ wanted: [{ sha256: H1, size: 3 }, { sha256: H2, size: 3 }], serve: (server, hash) => hash === H2 && server === B ? { kind: 'error', code: 'connection' } : { kind: 'fetched', body: new Uint8Array([1, 2, 3]).buffer } });
    const action = h.run(), result = await action.operation.result; await action.operation.settled;
    expect(h.asked).toEqual([`${B}/11`, `${B}/22`, `${A}/22`]);
    expect(result).toMatchObject({ kind: 'finished', fetched: 2, failed: [] });
  });
  it('stops at once, with a refusal, when it is cancelled or the lane is retired', async () => {
    const h = harness({ serve: () => ({ kind: 'unavailable', reason: 'cancelled' }) });
    const action = h.run(), result = await action.operation.result; await action.operation.settled;
    expect(result).toEqual({ kind: 'refused', reason: 'cancelled' });
    expect(h.receive).not.toHaveBeenCalled(); expect(h.transport.close).toHaveBeenCalledOnce(); expect(h.release).toHaveBeenCalledOnce();
    const idle = harness(), second = createRuntimeMediaFetch(idle.ports); void second.close(); second.start(); await flush();
    expect(await second.operation.result).toEqual({ kind: 'refused', reason: 'cancelled' }); expect(idle.ports.acquireNetwork).not.toHaveBeenCalled();
  });
  it('asks nothing of the network when nothing is missing, or the family has no media server', async () => {
    const none = harness({ wanted: [] }), a = none.run();
    expect(await a.operation.result).toEqual({ kind: 'finished', fetched: 0, failed: [], remaining: 0 }); await a.operation.settled;
    expect(none.ports.acquireNetwork).not.toHaveBeenCalled(); expect(none.ports.load).not.toHaveBeenCalled();
    const bare = harness({ listed: [] }), b = bare.run();
    expect(await b.operation.result).toEqual({ kind: 'refused', reason: 'no-servers' }); await b.operation.settled;
    expect(bare.ports.load).not.toHaveBeenCalled();
  });
  describe('a server that stalled is left alone for five minutes', () => {
    const got: BlobFetchOutcome = { kind: 'fetched', body: new Uint8Array([1, 2, 3]).buffer }, stalled: BlobFetchOutcome = { kind: 'error', code: 'timeout' };
    function passes(serve: (server: string, now: number) => BlobFetchOutcome, listed = [B, A]) {
      const at = { now: 1_000 }, h = harness({ listed, now: () => at.now, serve: (server) => serve(server, at.now) });
      /** Runs one pass at `now` and returns the servers it asked, in order. */
      const pass = async (now: number) => { at.now = now; h.asked.length = 0; const action = h.run(); await action.operation.result; await action.operation.settled; return h.asked.map((each) => each.slice(0, -3)); };
      return { h, pass };
    }
    it('the next passes start with the next server, and the record\'s order is back after five minutes', async () => {
      const { pass } = passes((server, now) => server === B && now < 1_300 ? stalled : got);
      expect(await pass(1_000)).toEqual([B, A]);
      expect(await pass(1_010)).toEqual([A]);
      expect(await pass(1_299)).toEqual([A]);
      expect(await pass(1_300)).toEqual([B]);
    });
    it('a server that only could not be reached is asked again by the next pass', async () => {
      const { pass } = passes((server) => server === B ? { kind: 'error', code: 'connection' } : got);
      expect(await pass(1_000)).toEqual([B, A]);
      expect(await pass(1_010)).toEqual([B, A]);
    });
    it('is still asked when every server has stalled, and is an ordinary server again once it answers', async () => {
      const { pass } = passes((_server, now) => now < 1_010 ? stalled : got);
      expect(await pass(1_000)).toEqual([B, A]);
      expect(await pass(1_010)).toEqual([B]);
      expect(await pass(1_020)).toEqual([B]);
    });
    it('is asked last for a blob no other server gave, since it may be the only one that has it', async () => {
      const lacks: BlobFetchOutcome = { kind: 'refused', note: 'Not served (HTTP 404)' };
      const { h, pass } = passes((server, now) => server !== B ? lacks : now < 1_010 ? stalled : got, [B, A, C]);
      expect(await pass(1_000)).toEqual([B, A, C]);
      expect(await pass(1_010)).toEqual([A, C, B]);
      expect(h.ports.done).toHaveBeenCalledWith(H1);
      // It answered, so it is an ordinary server again.
      expect(await pass(1_020)).toEqual([B]);
    });
    it('costs a pass at most two stalls, however many blobs nobody gives', async () => {
      const h = harness({ now: () => 1_000, wanted: [H1, H2, H3, H4].map((sha256) => ({ sha256, size: 3 })), serve: (server) => server === B ? stalled : { kind: 'refused', note: 'Not served (HTTP 404)' } });
      for (let at = 0; at < 2; at++) { const action = h.run(); await action.operation.result; await action.operation.settled; }
      expect(h.asked).toEqual([`${B}/11`, `${A}/11`, `${A}/22`, `${B}/22`, `${A}/33`, `${A}/44`, `${A}/11`, `${B}/11`, `${A}/22`, `${B}/22`, `${A}/33`, `${A}/44`]);
    });
    it('is still asked for the older blobs only it has when it stalls on one file every time', async () => {
      const lacks: BlobFetchOutcome = { kind: 'refused', note: 'Not served (HTTP 404)' };
      const h = harness({ now: () => 1_000, wanted: [{ sha256: H1, size: 3 }, { sha256: H2, size: 3 }], serve: (server, hash) => server !== B ? lacks : hash === H1 ? stalled : got });
      for (let at = 0; at < 2; at++) {
        h.ports.done.mockClear();
        const action = h.run(); await action.operation.result; await action.operation.settled;
        expect(h.ports.done.mock.calls).toEqual([[H2]]);
      }
    });
    it('is asked when every other server is down in this pass', async () => {
      const { pass } = passes((server, now) => server === B ? now < 1_010 ? stalled : got : { kind: 'error', code: 'connection' }, [B, A, C]);
      expect(await pass(1_000)).toEqual([B, A, C]);
      expect(await pass(1_010)).toEqual([A, C, B]);
    });
    it('does not wait on a clock that was set back', async () => {
      const { pass } = passes((server, now) => server === B && now === 1_000 ? stalled : got);
      expect(await pass(1_000)).toEqual([B, A]);
      expect(await pass(500)).toEqual([B]);
    });
  });
});
