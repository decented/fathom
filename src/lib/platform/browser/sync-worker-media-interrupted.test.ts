import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it, vi } from 'vitest';
import { finalizeEvent } from 'nostr-tools/pure';
import { fakeClock } from '../../../../test/fake-signer/clock';
import { fromHex, toHex } from '../../core/bytes';
import { wireJson } from '../../core/events/wire';
import { startBlossomFetch } from './blossom-fetch';
import { startBlossomUpload } from './blossom-upload';
import type { RelayBinding } from './relay-binding';
import type { WorkerScope } from './sync-worker-protocol';
import { createSyncWorkerService } from './sync-worker-service';

// Spec 05 §6: one Worker carries one download and one upload at a time. A connection that drops part way through an answer must give its place back.
const scope: WorkerScope = { protocol: 5, instance: 'ab'.repeat(16), revision: 'record-1', build: 'fixture-build' };
const MEDIA = 'https://media.fixture.example', NOW = 1_800_000_000, BYTES = new Uint8Array([1, 2, 3]), HASH = toHex(sha256(BYTES));
const flush = async () => { for (let i = 0; i < 400; i++) await Promise.resolve(); };
const binding = (): RelayBinding => ({ send: vi.fn(async () => ({ kind: 'accepted' as const })), pause: vi.fn(), close: vi.fn(async () => {}), subscribeConnection: () => () => {} });
function reply(body: BodyInit | ReadableStream<Uint8Array>, url: string, init: ResponseInit): Response { const value = new Response(body, init); Object.defineProperty(value, 'url', { value: url }); return value; }
/** One piece of the answer, then the network drops. */
const interrupted = () => { let sent = false; return new ReadableStream<Uint8Array>({ pull(controller) { if (sent) controller.error(new TypeError('network error')); else { sent = true; controller.enqueue(new Uint8Array([1])); } } }, { highWaterMark: 0 }); };

describe('a transfer after one whose answer broke off, through one Worker', () => {
  it.each(['download', 'upload'] as const)('%s', async (kind) => {
    const clock = fakeClock(NOW * 1000), post = vi.fn(); let requests = 0;
    const answer = kind === 'download' ? () => reply(BYTES.slice(), `${MEDIA}/${HASH}`, { status: 200 })
      : () => reply(JSON.stringify({ url: `${MEDIA}/${HASH}`, sha256: HASH, size: 3, type: 'application/octet-stream', uploaded: NOW }), `${MEDIA}/upload`, { status: 201, headers: { 'content-type': 'application/json' } });
    const fetch = async (url: string) => ++requests === 1 ? reply(interrupted(), url, { status: kind === 'download' ? 200 : 201, headers: { 'content-type': 'application/json' } }) : answer();
    const shared = { fetch, monotonicNowMs: () => 0, timers: clock, yieldTask: async () => {} };
    const signed = finalizeEvent({ kind: 24242, created_at: NOW - 1, content: 'Upload encrypted blob', tags: [['t', 'upload'], ['x', HASH], ['server', 'media.fixture.example'], ['expiration', String(NOW + 900)]] }, fromHex('01'.repeat(32), 32));
    const service = createSyncWorkerService({ build: scope.build, post, binding, download: (input, signal) => startBlossomFetch(input, shared, signal),
      upload: (input, _authorize, signal) => startBlossomUpload(input, { ...shared, wallNowMs: () => NOW * 1000, authorize: async () => ({ kind: 'signed', eventId: signed.id, eventWire: wireJson(signed), expiresAt: NOW + 900 }) }, signal) });
    service.receive({ type: 'init', scope, relays: [], media: [MEDIA] });
    const outcomes = () => post.mock.calls.map(([message]) => message).filter((message) => message.type === `${kind}-result`).map((message) => [message.request, message.outcome.kind]);
    for (const request of ['first', 'second']) {
      service.receive({ type: kind, scope, request, endpoint: MEDIA, sha256: HASH, declaredSize: 3, ...(kind === 'upload' ? { body: BYTES.slice().buffer } : {}) });
      await flush();
    }
    expect(outcomes()).toEqual([['first', 'error'], ['second', kind === 'download' ? 'fetched' : 'accepted']]);
    await service.close();
  });
});
