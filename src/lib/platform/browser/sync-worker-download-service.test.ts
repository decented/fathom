import { describe, expect, it, vi } from 'vitest';
import type { BlobFetchOutcome } from '../../app/blob-fetch';
import type { RelayBinding } from './relay-binding';
import { createSyncWorkerService, type SyncWorkerServicePorts } from './sync-worker-service';
import type { WorkerScope } from './sync-worker-protocol';

const scope: WorkerScope = { protocol: 5, instance: 'ab'.repeat(16), revision: 'record-1', build: 'fixture-build' };
const MEDIA = 'https://media.fixture.example', HASH = 'ab'.repeat(32);
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
function fakeBinding(): RelayBinding { return { send: vi.fn(async () => ({ kind: 'accepted' as const })), pause: vi.fn(), close: vi.fn(async () => {}), subscribeConnection: () => () => {} }; }
const message = (request = 'download-1', endpoint = MEDIA) => ({ type: 'download', scope, request, endpoint, sha256: HASH, declaredSize: 3 });
function handle() {
  const result = deferred<BlobFetchOutcome>(), settled = deferred<void>();
  return { handle: { result: result.promise, settled: settled.promise, cancel: vi.fn() }, result, settled };
}
function start(download?: SyncWorkerServicePorts['download']) {
  const post = vi.fn(), service = createSyncWorkerService({ build: scope.build, post, binding: fakeBinding, ...(download ? { download } : {}) });
  service.receive({ type: 'init', scope, relays: [], media: [MEDIA] });
  return { post, service };
}

describe('worker blob retrieval lane', () => {
  it('transfers the fetched bytes with the result and reports settlement afterwards, in order', async () => {
    const op = handle(), download = vi.fn(() => op.handle), { post, service } = start(download);
    service.receive(message());
    expect(download).toHaveBeenCalledWith({ endpoint: MEDIA, sha256: HASH, declaredSize: 3 }, expect.any(AbortSignal));
    const body = new Uint8Array([1, 2, 3]).buffer;
    op.result.resolve({ kind: 'fetched', body }); await flush();
    const call = post.mock.calls.find(([value]) => value.type === 'download-result')!;
    expect(call[0]).toMatchObject({ request: 'download-1', sha256: HASH, declaredSize: 3, outcome: { kind: 'fetched' } });
    expect(call[1]).toEqual([body]);
    expect(post.mock.calls.some(([value]) => value.type === 'download-settled')).toBe(false);
    op.settled.resolve(); await flush();
    expect(post.mock.calls.map(([value]) => value.type).filter((type) => type.startsWith('download'))).toEqual(['download-result', 'download-settled']);
  });
  it('allows one retrieval at a time and refuses an endpoint outside the media allowlist', async () => {
    const op = handle(), download = vi.fn(() => op.handle), { post, service } = start(download);
    service.receive(message()); service.receive(message('download-2')); service.receive(message('download-3', 'https://stranger.example'));
    expect(download).toHaveBeenCalledTimes(1);
    for (const request of ['download-2', 'download-3']) {
      expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'download-result', request, outcome: { kind: 'error', code: 'protocol' } }));
      expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'download-settled', request }));
    }
    op.result.resolve({ kind: 'refused', note: 'x' }); op.settled.resolve(); await flush();
    service.receive(message('download-4')); expect(download).toHaveBeenCalledTimes(2);
  });
  it('cancels the operation when told to, once, and a faulty factory cannot invent bytes', async () => {
    const op = handle(), { post, service } = start(() => op.handle);
    service.receive(message()); service.receive({ type: 'cancel', scope, request: 'download-1' }); service.receive({ type: 'cancel', scope, request: 'download-1' });
    expect(op.handle.cancel).toHaveBeenCalled();
    expect(post.mock.calls.filter(([value]) => value.type === 'download-result')).toHaveLength(1);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'download-result', outcome: { kind: 'unavailable', reason: 'cancelled' } }));
    const bad = handle(), second = start(() => bad.handle);
    second.service.receive(message());
    bad.result.resolve({ kind: 'fetched', body: new ArrayBuffer(2) }); await flush();
    expect(second.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'download-result', outcome: { kind: 'error', code: 'protocol' } }));
  });
  it('answers a protocol error when the Worker has no download capability', () => {
    const { post, service } = start();
    service.receive(message());
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'download-result', outcome: { kind: 'error', code: 'protocol' } }));
  });
});
