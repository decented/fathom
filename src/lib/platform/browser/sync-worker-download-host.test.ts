import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeClock } from '../../../../test/fake-signer/clock';
import type { OutboxTransport } from '../../app/outbox-driver';
import type { BlobFetchTransport } from '../../app/blob-fetch';
import type { OutboxConfiguration } from '../../core/sync/outbox';
import { takeUploadBody } from './body-ownership';
import { createSyncWorkerTransport, type SyncWorkerEndpoint } from './sync-worker-host';
import { parseHostSyncMessage, parseWorkerSyncMessage, type HostSyncMessage } from './sync-worker-protocol';

const HASH = 'ab'.repeat(32), MEDIA = 'https://media.example', MEDIA2 = 'https://other.example';
const relays = ['wss://relay0.example', 'wss://relay1.example'];
const target = (id: string) => ({ id, url: id, aliases: [id] });
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const closes: OutboxTransport[] = [];
afterEach(async () => { for (const transport of closes.splice(0)) await transport.close(); });
function fakeWorker() {
  const sent: HostSyncMessage[] = [], listeners = new Set<(value: unknown) => void>();
  const port: SyncWorkerEndpoint = { post(message, transfer) { sent.push(transfer ? structuredClone(message, { transfer: [...transfer] }) : structuredClone(message)); },
    onMessage(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; }, onFailure: () => () => {}, terminate: vi.fn() };
  const scope = () => sent.filter((message) => message.type === 'init').at(-1)!.scope;
  const emit = (message: unknown) => { for (const fn of [...listeners]) fn(message); };
  const download = () => sent.filter((message) => message.type === 'download').at(-1)!;
  const result = (outcome: unknown) => { const op = download(); emit({ type: 'download-result', scope: scope(), request: op.request, sha256: op.sha256, declaredSize: op.declaredSize, outcome }); };
  const settled = () => { const op = download(); emit({ type: 'download-settled', scope: scope(), request: op.request, sha256: op.sha256, declaredSize: op.declaredSize }); };
  return { port, sent, scope, emit, download, result, settled, ready: () => emit({ type: 'ready', scope: scope() }) };
}
function harness() {
  const w = fakeWorker(), clock = fakeClock();
  const configuration: OutboxConfiguration = { mode: 2, revision: 'record-1', relays: relays.map(target), media: [MEDIA, MEDIA2].map(target), invalid: [] };
  let nonce = 0;
  const transport = createSyncWorkerTransport({ start: vi.fn(async () => w.port), instance: () => (++nonce).toString(16).padStart(32, '0'), build: 'build', timers: clock,
    active: () => true, configuration: () => configuration, authenticate: async () => ({ kind: 'unavailable' as const, reason: 'closed' as const }), takeUploadBody }); closes.push(transport);
  const view = transport as unknown as BlobFetchTransport;
  const fetch = (size = 3, endpoint = MEDIA, signal = new AbortController().signal) => view.fetchBlob({ endpoint: target(endpoint), sha256: HASH, declaredSize: size }, signal);
  const ready = async () => { await flush(); w.ready(); await flush(); };
  return { w, clock, transport, fetch, ready };
}
const bytes = (...values: number[]) => new Uint8Array(values).buffer;

describe('worker blob retrieval host', () => {
  it('posts a closed download message and returns the Worker\'s checked bytes only after result AND settled', async () => {
    const h = harness(), op = h.fetch();
    await h.ready();
    const message = h.w.download();
    expect(message).toEqual({ type: 'download', scope: h.w.scope(), request: message.request, endpoint: MEDIA, sha256: HASH, declaredSize: 3 });
    expect(parseHostSyncMessage(message)).not.toBeNull();
    let done = false; void op.then(() => { done = true; });
    h.w.result({ kind: 'fetched', body: bytes(1, 2, 3) }); await flush(); expect(done).toBe(false);
    h.w.settled();
    const outcome = await op;
    expect(outcome.kind).toBe('fetched');
    if (outcome.kind === 'fetched') expect([...new Uint8Array(outcome.body)]).toEqual([1, 2, 3]);
  });
  it('passes a server refusal through and never turns a wrong-length body into bytes', async () => {
    const h = harness(), refused = h.fetch(); await h.ready();
    h.w.result({ kind: 'refused', note: 'Not served (HTTP 404)' }); h.w.settled();
    expect(await refused).toEqual({ kind: 'refused', note: 'Not served (HTTP 404)' });
    const wrong = h.fetch(); await flush();
    h.w.emit({ type: 'download-result', scope: h.w.scope(), request: h.w.download().request, sha256: HASH, declaredSize: 3, outcome: { kind: 'fetched', body: bytes(1, 2) } });
    h.w.settled();
    expect((await wrong).kind).toBe('error');
  });
  it('holds one retrieval at a time apart from uploads, and refuses an endpoint or size it was not configured for', async () => {
    const h = harness(), first = h.fetch(); await h.ready();
    expect(await h.fetch()).toEqual({ kind: 'error', code: 'protocol' });
    expect(await h.fetch(3, 'https://stranger.example')).toEqual({ kind: 'error', code: 'protocol' });
    expect(await h.fetch(0)).toEqual({ kind: 'error', code: 'protocol' });
    expect(await h.fetch(209_715_229)).toEqual({ kind: 'error', code: 'protocol' });
    h.w.result({ kind: 'refused', note: 'x' }); h.w.settled(); await first;
    const next = h.fetch(); await flush(); h.w.result({ kind: 'fetched', body: bytes(1, 2, 3) }); h.w.settled(); expect((await next).kind).toBe('fetched');
  });
  it('cancels in the Worker when the caller aborts, and drops a late result', async () => {
    const controller = new AbortController(), h = harness(), op = h.fetch(3, MEDIA, controller.signal); await h.ready();
    controller.abort(); await flush();
    expect(h.w.sent.some((message) => message.type === 'cancel' && message.request === h.w.download().request)).toBe(true);
    h.w.result({ kind: 'fetched', body: bytes(1, 2, 3) }); h.w.settled();
    expect(await op).toEqual({ kind: 'unavailable', reason: 'cancelled' });
  });
  it('closes the closed message shapes: a download with a body, an extra key or a bad size is not a message', () => {
    const scope = { protocol: 5, instance: '0'.repeat(32), revision: 'pool', build: 'build' };
    const base = { type: 'download', scope, request: 'r1', endpoint: MEDIA, sha256: HASH, declaredSize: 3 };
    expect(parseHostSyncMessage(base)).not.toBeNull();
    expect(parseHostSyncMessage({ ...base, body: new ArrayBuffer(3) })).toBeNull();
    expect(parseHostSyncMessage({ ...base, declaredSize: 0 })).toBeNull();
    expect(parseHostSyncMessage({ ...base, sha256: 'xyz' })).toBeNull();
    const result = { type: 'download-result', scope, request: 'r1', sha256: HASH, declaredSize: 3, outcome: { kind: 'fetched', body: bytes(1, 2, 3) } };
    expect(parseWorkerSyncMessage(result)).not.toBeNull();
    expect(parseWorkerSyncMessage({ ...result, outcome: { kind: 'fetched', body: bytes(1, 2) } })).toBeNull();
    expect(parseWorkerSyncMessage({ ...result, outcome: { kind: 'accepted' } })).toBeNull();
    expect(parseWorkerSyncMessage({ ...result, outcome: { kind: 'refused', note: 'n' } })).not.toBeNull();
  });
});
