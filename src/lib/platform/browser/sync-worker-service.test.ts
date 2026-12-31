import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { fakeClock } from '../../../../test/fake-signer/clock';
import { fromHex } from '../../core/bytes';
import { verifySignedEvent } from '../../core/events/event';
import { readFactTags } from '../../core/events/fact-event';
import { wireJson } from '../../core/events/wire';
import { rootKeyName } from '../../core/keys/keyring';
import { rootFingerprint } from '../../core/keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../../core/ports';
import { openFathom } from '../../core/session';
import { memoryStore } from '../../core/store/memory';
import { META } from '../../core/store/store';
import { sealRemovalNotice } from '../../core/sync/removal-notice';
import type { RelayBinding } from './relay-binding';
import { createRelayBinding } from './relay-binding';
import { nostrConnectionFactory } from './nostr-connection';
import { browserEndpointCodec } from './sync-endpoint';
import { createSyncWorkerTransport, type SyncWorkerEndpoint } from './sync-worker-host';
import { createSyncWorkerService, type SyncWorkerServicePorts } from './sync-worker-service';
import { parseWorkerSyncMessage, type HostSyncMessage, type WorkerScope, type WorkerSyncMessage } from './sync-worker-protocol';

const ENDPOINT = 'wss://relay.fixture.example//vault/?z=2&a=1&a=3', NOW = 1_800_000_000;
const scope: WorkerScope = { protocol: 5, instance: 'ab'.repeat(16), revision: 'record-1', build: 'fixture-build' };
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function signedFact() {
  const s = scenario(); s.standardFamily();
  return { s, event: s.events[0]! };
}
function fakeBinding(): RelayBinding {
  return { send: vi.fn(async () => ({ kind: 'accepted' as const })), pause: vi.fn(), close: vi.fn(async () => {}), subscribeConnection: () => () => {} };
}

describe('ciphertext-only worker service', () => {
  it('requires its own build handshake, canonical configured endpoints and a verified canonical fact', async () => {
    const post = vi.fn(), binding = fakeBinding(), factory = vi.fn(() => binding);
    const service = createSyncWorkerService({ build: scope.build, post, binding: factory });
    const { s, event } = signedFact();
    service.receive({ type: 'init', scope: { ...scope, build: 'old-build' }, relays: [ENDPOINT], media: [] });
    service.receive({ type: 'init', scope, relays: ['ws://relay.example'], media: [] }); expect(factory).not.toHaveBeenCalled();
    service.receive({ type: 'init', scope, relays: [ENDPOINT], media: [] }); expect(post).toHaveBeenCalledWith({ type: 'ready', scope });
    const publish = { type: 'publish', scope, request: 'request-1', endpoint: ENDPOINT, eventId: event.id, wire: wireJson(event) };
    for (const bad of [{ ...publish, endpoint: 'wss://other.example' }, { ...publish, eventId: '00'.repeat(32) },
      { ...publish, wire: JSON.stringify({ ...event, sig: '00'.repeat(64) }) }, { ...publish, wire: ` ${wireJson(event)}` },
      { ...publish, eventId: s.fx.recordEvents[0]!.id, wire: wireJson(s.fx.recordEvents[0]!) }]) service.receive(bad);
    expect(binding.send).not.toHaveBeenCalled();
    service.receive(publish); await flush();
    expect(binding.send).toHaveBeenCalledWith({ endpoint: ENDPOINT, eventId: event.id, eventWire: wireJson(event) }, expect.any(AbortSignal), expect.any(Function));
    expect(post).toHaveBeenLastCalledWith({ type: 'result', scope, request: 'request-1', outcome: { kind: 'accepted' } }); await service.close();
  });

  it('runs a Blossom delete only for a configured media server, and publishes this device\'s NIP-09 deletion on the device connection (spec 05 §7)', async () => {
    const post = vi.fn(), binding = fakeBinding(), MEDIA = 'https://media.example';
    const deleteBlob = vi.fn<NonNullable<SyncWorkerServicePorts['deleteBlob']>>(async () => ({ kind: 'accepted' }));
    const service = createSyncWorkerService({ build: scope.build, post, binding: () => binding, deleteBlob });
    service.receive({ type: 'init', scope, relays: [ENDPOINT], media: [MEDIA] }); await flush();
    const remove = { type: 'blob-delete', scope, request: 'request-1', endpoint: MEDIA, sha256: 'ab'.repeat(32), authorization: '{"kind":24242}' };
    service.receive(remove); await flush();
    expect(deleteBlob).toHaveBeenCalledWith({ endpoint: MEDIA, sha256: 'ab'.repeat(32), authorization: '{"kind":24242}' }, expect.any(AbortSignal));
    expect(post).toHaveBeenCalledWith({ type: 'result', scope, request: 'request-1', outcome: { kind: 'accepted' } });
    service.receive({ ...remove, request: 'request-2', endpoint: 'https://stranger.example' }); await flush();
    expect(deleteBlob).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith({ type: 'result', scope, request: 'request-2', outcome: { kind: 'error', code: 'protocol' } });
    const { s } = signedFact(), device = s.fx.devices.mumPhone;
    const { finalizeEvent } = await import('nostr-tools/pure');
    const deletion = finalizeEvent({ kind: 5, created_at: NOW, content: '', tags: [['e', 'cd'.repeat(32)], ['k', '4460']] }, device.secretKey);
    service.receive({ type: 'publish', scope, request: 'request-3', endpoint: ENDPOINT, eventId: deletion.id, wire: wireJson(deletion) }); await flush();
    expect(binding.send).toHaveBeenCalled();
    const other = finalizeEvent({ kind: 5, created_at: NOW, content: 'spam', tags: [['e', 'cd'.repeat(32)], ['k', '4460']] }, device.secretKey);
    service.receive({ type: 'publish', scope, request: 'request-4', endpoint: ENDPOINT, eventId: other.id, wire: wireJson(other) }); await flush();
    expect(post).toHaveBeenCalledWith({ type: 'result', scope, request: 'request-4', outcome: { kind: 'error', code: 'protocol' } });
    await service.close();
  });

  it('publishes this device\'s notice of a removal on the device connection, in its one shape only (spec 02 §4)', async () => {
    const post = vi.fn(), binding = fakeBinding(), service = createSyncWorkerService({ build: scope.build, post, binding: () => binding }), { s } = signedFact(), device = s.fx.devices.mumPhone;
    service.receive({ type: 'init', scope, relays: [ENDPOINT], media: [] }); await flush();
    const removal = s.fx.signAs('mum', { kind: 4469, created_at: NOW, tags: [['p', s.fx.devices.samPhone.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' }), notice = sealRemovalNotice(removal, s.fx.familyId, device, NOW, insecureSeededRng('worker notice'));
    const { finalizeEvent } = await import('nostr-tools/pure'), again = (o: object) => finalizeEvent({ kind: 4470, created_at: NOW, tags: [], content: notice.content, ...o }, device.secretKey);
    for (const [i, bad] of [again({ tags: [['p', s.fx.devices.samPhone.pubkey]] }), again({ content: notice.content.slice(4) }), again({ content: `${notice.content.slice(0, -1)} ` }), again({ kind: 4471 }), removal].entries()) {
      service.receive({ type: 'publish', scope, request: `request-${i + 1}`, endpoint: ENDPOINT, eventId: bad.id, wire: wireJson(bad as never) }); await flush();
      expect(post).toHaveBeenLastCalledWith({ type: 'result', scope, request: `request-${i + 1}`, outcome: { kind: 'error', code: 'protocol' } });
    }
    expect(binding.send).not.toHaveBeenCalled();
    service.receive({ type: 'publish', scope, request: 'request-9', endpoint: ENDPOINT, eventId: notice.id, wire: wireJson(notice) }); await flush();
    expect(binding.send).toHaveBeenCalledWith({ endpoint: ENDPOINT, eventId: notice.id, eventWire: wireJson(notice) }, expect.any(AbortSignal), expect.any(Function)); await service.close();
  });

  it('tells the page of a socket another operation opened, and the first publication on it again, and closes sockets to relays no longer configured', async () => {
    const post = vi.fn(); let connection!: (event: { endpoint: string; connectionId: string }) => void;
    const binding = { ...fakeBinding(), subscribeConnection: (fn: typeof connection) => { connection = fn; return () => {}; }, retain: vi.fn() };
    const service = createSyncWorkerService({ build: scope.build, post, binding: () => binding });
    const { event } = signedFact();
    service.receive({ type: 'init', scope, relays: [ENDPOINT], media: [] });
    // A query or live subscription opened the socket: no publication rides it, so the notice names none.
    connection({ endpoint: ENDPOINT, connectionId: 'pool:1' });
    expect(post.mock.calls.map(([message]) => message).filter(message => message.type === 'connected' || message.type === 'opened')).toEqual([{ type: 'opened', scope, endpoint: ENDPOINT, connectionId: 'pool:1' }]);
    // A view that attached since hears it with its own first publication.
    service.receive({ type: 'publish', scope, request: 'request-1', endpoint: ENDPOINT, eventId: event.id, wire: wireJson(event) }); await flush();
    expect(post).toHaveBeenCalledWith({ type: 'connected', scope, request: 'request-1', endpoint: ENDPOINT, connectionId: 'pool:1' });
    service.receive({ type: 'configure', scope, relays: [], media: [] });
    expect(binding.retain).toHaveBeenCalledWith(new Set());
    await service.close();
  });

  it('keeps the notice while a gift wrap has the device socket, and gives it once that has settled', async () => {
    const post = vi.fn(); let connection!: (event: { endpoint: string; connectionId: string }) => void;
    const answer = deferred<{ kind: 'accepted' }>(), settled = deferred<void>();
    const binding = { ...fakeBinding(), subscribeConnection: (fn: typeof connection) => { connection = fn; return () => {}; },
      beginSend: vi.fn(() => ({ result: answer.promise, settled: settled.promise, cancel() {} })) } as unknown as ReturnType<typeof fakeBinding>;
    const service = createSyncWorkerService({ build: scope.build, post, binding: () => binding }), { event } = signedFact();
    const notices = () => post.mock.calls.map(([message]) => message).filter(message => message.type === 'connected' || message.type === 'opened');
    service.receive({ type: 'init', scope, relays: [ENDPOINT], media: [] });
    service.receive({ type: 'publish-owned', scope, request: 'request-1', endpoint: ENDPOINT, eventId: event.id, wire: wireJson(event) });
    connection({ endpoint: ENDPOINT, connectionId: 'pool:1' }); await flush();
    // Told now, the outbox would take the publication on this very socket for old work and discard its answer.
    expect(notices()).toEqual([]);
    answer.resolve({ kind: 'accepted' }); settled.resolve(); await flush();
    expect(notices()).toEqual([{ type: 'opened', scope, endpoint: ENDPOINT, connectionId: 'pool:1' }]);
    await service.close();
  });

  it('drops duplicate IDs and wrong scopes, bounds endpoint concurrency and cancels before late completion', async () => {
    const post = vi.fn(), binding = fakeBinding(), pending = deferred<{ kind: 'accepted' }>(); vi.mocked(binding.send).mockReturnValue(pending.promise);
    const service = createSyncWorkerService({ build: scope.build, post, binding: () => binding }), { event } = signedFact();
    const publish = { type: 'publish', scope, request: 'request-1', endpoint: ENDPOINT, eventId: event.id, wire: wireJson(event) };
    service.receive({ type: 'init', scope, relays: [ENDPOINT], media: [] }); service.receive(publish); service.receive(publish);
    service.receive({ ...publish, request: 'request-2' }); service.receive({ ...publish, scope: { ...scope, instance: 'cd'.repeat(16) }, request: 'foreign' });
    expect(binding.send).toHaveBeenCalledTimes(1);
    service.receive({ type: 'cancel', scope, request: publish.request }); expect(vi.mocked(binding.send).mock.calls[0]![1].aborted).toBe(true);
    const count = post.mock.calls.length; pending.resolve({ kind: 'accepted' }); await flush(); expect(post).toHaveBeenCalledTimes(count);
    expect(post).toHaveBeenLastCalledWith({ type: 'result', scope, request: publish.request, outcome: { kind: 'unavailable', reason: 'cancelled' } });
    await service.close();
  });

  it('correlates AUTH to its live operation and discards a cancelled request result', async () => {
    const post = vi.fn(), binding = fakeBinding();
    let authenticate!: Parameters<Parameters<typeof createSyncWorkerService>[0]['binding']>[0]['authenticate'];
    const pending = deferred<{ kind: 'accepted' }>(); vi.mocked(binding.send).mockReturnValue(pending.promise);
    const service = createSyncWorkerService({ build: scope.build, post, binding: (input) => { authenticate = input.authenticate; return binding; } });
    const { event } = signedFact(); service.receive({ type: 'init', scope, relays: [ENDPOINT], media: [] });
    service.receive({ type: 'publish', scope, request: 'request-1', endpoint: ENDPOINT, eventId: event.id, wire: wireJson(event) });
    const cancellation = new AbortController(), auth = authenticate({ endpoint: ENDPOINT, challenge: '' }, cancellation.signal);
    const request = post.mock.calls.at(-1)![0] as Extract<WorkerSyncMessage, { type: 'authenticate' }>;
    expect(request).toMatchObject({ type: 'authenticate', request: 'request-1', endpoint: ENDPOINT, challenge: '' });
    service.receive({ type: 'auth-result', scope, request: 'foreign', authId: request.authId, result: { kind: 'unavailable' } });
    cancellation.abort(); expect(await auth).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    service.receive({ type: 'auth-result', scope, request: request.request, authId: request.authId, result: { kind: 'signed', eventId: 'ab'.repeat(32), eventWire: '{}' } });
    await service.close(); pending.resolve({ kind: 'accepted' }); await flush(); expect(binding.close).toHaveBeenCalledTimes(1);
  });

  it('cancels all live work if the host message channel fails', async () => {
    const binding = fakeBinding(), post = vi.fn(), pending = deferred<{ kind: 'accepted' }>(); vi.mocked(binding.send).mockReturnValue(pending.promise);
    const service = createSyncWorkerService({ build: scope.build, post, binding: () => binding }), { event } = signedFact();
    service.receive({ type: 'init', scope, relays: [ENDPOINT], media: [] });
    service.receive({ type: 'publish', scope, request: 'request-1', endpoint: ENDPOINT, eventId: event.id, wire: wireJson(event) });
    post.mockImplementation(() => { throw new Error('fixture closed channel'); });
    service.receive({ type: 'publish', scope, request: 'request-2', endpoint: ENDPOINT, eventId: event.id, wire: wireJson(event) });
    expect(vi.mocked(binding.send).mock.calls[0]![1].aborted).toBe(true); expect(binding.close).toHaveBeenCalledTimes(1);
    pending.resolve({ kind: 'accepted' }); await flush();
  });
});

describe('prepared outbox through worker IPC and a real local relay', () => {
  it('verifies separate device AUTH, resends exact ciphertext and durably acknowledges only the matching EVENT', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    cleanup.push(async () => { for (const client of server.clients) client.terminate(); await new Promise<void>((done) => server.close(() => done())); });
    await new Promise<void>((done) => server.on('listening', done));
    const address = server.address(); if (typeof address === 'string' || !address) throw new Error('No fixture address');
    const { s } = signedFact(), store = memoryStore(), keyStore = memoryKeyStore();
    for (const vault of Object.values(s.fx.vaults)) await keyStore.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
    const base = s.fx.recordEvents.at(-1)!, record = s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [],
      content: JSON.stringify({ ...JSON.parse(base.content), version: 3, storage: { mode: 2, relays: [ENDPOINT], media: [] } }) });
    await store.commit({ events: { put: s.events.map((event) => { const tags = readFactTags(event); return { id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
      v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: true, storedAt: NOW }; }) }, meta: await sealedMeta(keyStore, {
      [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify([...s.fx.recordEvents, record].map(wireJson)) }) });
    const f = await openFathom({ store, keyStore, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('relay-worker-fixture'),
      device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey, signer: null, outboxEndpoints: browserEndpointCodec }); cleanup.push(() => f.close());
    const saved = await f.save({ vaultOwner: f.person, tierName: 'private', content: { type: 'entry', item: 'ac'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Encrypted fixture entry' } } });
    if (!saved.ok) throw new Error(saved.reason);
    const port = f.outbox(), snapshot = await port.read(), prepared = await port.prepare({ key: { type: 'event', ref: saved.event.id }, endpoint: ENDPOINT,
      order: { type: 'event', ref: saved.event.id, endpoint: ENDPOINT, createdAt: NOW } }, snapshot.configuration.revision);
    if (prepared.kind !== 'ready') throw new Error(prepared.kind);
    const initial = await store.readAll(), counter = await store.meta(META.counter), frames: string[] = [];
    const finalEvent = deferred<WebSocket>(), authentication = deferred<ReturnType<typeof verifySignedEvent>>();
    let path = '', publications = 0;
    server.on('connection', (socket, request) => {
      path = request.url ?? ''; socket.send(JSON.stringify(['AUTH', 'fixture-current-challenge']));
      socket.on('message', (data) => {
        const raw = data.toString(); frames.push(raw);
        const frame = JSON.parse(raw) as [string, { id: string }];
        if (frame[0] === 'EVENT') {
          if (++publications === 1) socket.send(JSON.stringify(['OK', frame[1].id, false, 'auth-required: authenticate device']));
          else {
            socket.send(JSON.stringify(['NOTICE', 'accepted'])); socket.send(JSON.stringify(['OK', '00'.repeat(32), true, '']));
            socket.send(JSON.stringify(['OK', frame[1].id, 'true', ''])); finalEvent.resolve(socket);
          }
        } else if (frame[0] === 'AUTH') {
          authentication.resolve(verifySignedEvent(frame[1])); socket.send(JSON.stringify(['OK', frame[1].id, true, '']));
        }
      });
    });
    const clock = fakeClock(NOW * 1000), listeners = new Set<(message: unknown) => void>();
    const service = createSyncWorkerService({ build: scope.build, post: (message) => { void Promise.resolve().then(() => { for (const fn of [...listeners]) fn(structuredClone(message)); }); },
      binding: ({ instance, authenticate }) => createRelayBinding({ principal: s.fx.devices.mumPhone.pubkey, connectionNonce: instance, clock, timers: clock, authenticate,
        cancellation() { const cancellation = new AbortController(); return { signal: cancellation.signal, abort: () => cancellation.abort() }; },
        connectionFactory: nostrConnectionFactory(() => new WebSocket(`ws://127.0.0.1:${address.port}//vault/?z=2&a=1&a=3`) as unknown as globalThis.WebSocket) }) });
    cleanup.push(() => service.close());
    const endpoint: SyncWorkerEndpoint = { post: (message: HostSyncMessage) => { void Promise.resolve().then(() => service.receive(structuredClone(message))); },
      onMessage: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; }, onFailure: () => () => {}, terminate: () => { void service.close(); } };
    const transport = createSyncWorkerTransport({ start: async () => endpoint, instance: () => scope.instance, build: scope.build, timers: clock,
      active: () => true, configuration: () => snapshot.configuration, authenticate: f.authenticateRelay }); cleanup.push(() => transport.close());
    if (prepared.attempt.payload.kind !== 'event') throw new Error('Expected event payload');
    const outcome = transport.send({ endpoint: prepared.attempt.endpoint, payload: prepared.attempt.payload }, new AbortController().signal);
    const socket = await finalEvent.promise, auth = await authentication.promise;
    expect(auth).toMatchObject({ kind: 22242, pubkey: s.fx.devices.mumPhone.pubkey, content: '', tags: [['relay', ENDPOINT], ['challenge', 'fixture-current-challenge']] });
    let accepted = false; void outcome.then(() => { accepted = true; }); await flush(); expect(accepted).toBe(false);
    socket.send(JSON.stringify(['OK', saved.event.id, true, ''])); expect(await outcome).toEqual({ kind: 'accepted' });
    expect(await port.complete(prepared.attempt.token, await outcome)).toEqual({ kind: 'applied' });
    expect(path).toBe('//vault/?z=2&a=1&a=3'); expect(frames.filter((frame) => frame.startsWith('["EVENT",'))).toEqual([`["EVENT",${wireJson(saved.event)}]`, `["EVENT",${wireJson(saved.event)}]`]);
    expect(await store.meta(META.counter)).toBe(counter); expect((await store.readAll()).events).toEqual(initial.events);
    expect((await store.outbox()).find((row) => row.ref === saved.event.id)?.relays[ENDPOINT]?.state).toBe('ok');
    expect((await store.events()).some((event) => event.kind === 22242)).toBe(false);
  });
});

describe('independent worker blob lane', () => {
  const MEDIA = 'https://media.fixture.example';
  function uploadMessage(request = 'upload-1') { return { type: 'upload', scope, request, endpoint: MEDIA, sha256: 'ab'.repeat(32), declaredSize: 3, body: new ArrayBuffer(3) }; }
  function uploadHandle() {
    const result = deferred<import('../../core/sync/outbox').AttemptOutcome>(), settled = deferred<void>();
    const handle = { result: result.promise, settled: settled.promise, cancel: vi.fn() };
    return { handle, result, settled };
  }

  it('holds one blob beside four relay jobs and frees it only after ordered physical settlement', async () => {
    const post = vi.fn(), binding = fakeBinding(), eventPending = deferred<{ kind: 'accepted' }>(), blob = uploadHandle();
    vi.mocked(binding.send).mockReturnValue(eventPending.promise);
    const upload = vi.fn(() => blob.handle), service = createSyncWorkerService({ build: scope.build, post, binding: () => binding, upload });
    const relays = Array.from({ length: 5 }, (_, n) => `wss://relay-${n}.fixture.example`), { event } = signedFact();
    service.receive({ type: 'init', scope, relays, media: [MEDIA] });
    for (const [index, endpoint] of relays.entries()) service.receive({ type: 'publish', scope, request: `event-${index}`, endpoint, eventId: event.id, wire: wireJson(event) });
    service.receive(uploadMessage()); service.receive(uploadMessage()); service.receive(uploadMessage('upload-2'));
    expect(binding.send).toHaveBeenCalledTimes(4); expect(upload).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'result', request: 'event-4', outcome: { kind: 'error', code: 'protocol' } }));
    const busy = post.mock.calls.find(([message]) => message.type === 'upload-result' && message.request === 'upload-2')?.[0];
    expect(parseWorkerSyncMessage(busy)).toMatchObject({ outcome: { kind: 'error', code: 'upload-slot-busy' } });
    for (const code of ['upload-slot-busy', 'upload-response-invalid'] as const) {
      expect(parseWorkerSyncMessage({ ...busy, outcome: { kind: 'error', code } })).not.toBeNull();
      expect(parseWorkerSyncMessage({ type: 'result', scope, request: 'event-4', outcome: { kind: 'error', code } })).toBeNull();
    }
    expect(parseWorkerSyncMessage({ ...busy, outcome: { kind: 'error', code: 'host returned private text' } })).toBeNull();
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'upload-settled', request: 'upload-2' }));
    blob.result.resolve({ kind: 'accepted' }); await flush();
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'upload-result', request: 'upload-1', outcome: { kind: 'accepted' } }));
    expect(post.mock.calls.some(([message]) => message.type === 'upload-settled' && message.request === 'upload-1')).toBe(false);
    service.receive(uploadMessage('upload-3')); expect(upload).toHaveBeenCalledTimes(1);
    blob.settled.resolve(); await flush();
    const messages = post.mock.calls.map(([message]) => message).filter((message) => message.request === 'upload-1');
    expect(messages.map((message) => message.type)).toEqual(['upload-result', 'upload-settled']);
    service.receive(uploadMessage('upload-4')); expect(upload).toHaveBeenCalledTimes(2);
    await service.close(); eventPending.resolve({ kind: 'accepted' });
  });

  it('cancels promptly but retains the physical lane and suppresses late accepted outcomes', async () => {
    const post = vi.fn(), blob = uploadHandle(), upload = vi.fn<NonNullable<SyncWorkerServicePorts['upload']>>(() => blob.handle), service = createSyncWorkerService({ build: scope.build, post, binding: fakeBinding, upload });
    service.receive({ type: 'init', scope, relays: [], media: [MEDIA] }); service.receive(uploadMessage());
    service.receive({ type: 'cancel', scope, request: 'upload-1' }); service.receive({ type: 'cancel', scope, request: 'upload-1' });
    expect(upload.mock.calls[0]![2].aborted).toBe(true);
    expect(post.mock.calls.filter(([message]) => message.type === 'upload-result')).toHaveLength(1);
    blob.result.resolve({ kind: 'accepted' }); await flush(); service.receive(uploadMessage('blocked')); expect(upload).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'upload-result', request: 'upload-1', outcome: { kind: 'unavailable', reason: 'cancelled' } }));
    blob.settled.resolve(); await flush(); service.receive(uploadMessage('next')); expect(upload).toHaveBeenCalledTimes(2); await service.close();
  });

  it('routes one request-only upload authorization and ignores relay, wrong-scope and wrong-id replies', async () => {
    const post = vi.fn(), blob = uploadHandle();
    let authorize!: (signal: AbortSignal) => Promise<import('./blossom-upload-types').BlossomUploadAuthReply>;
    const service = createSyncWorkerService({ build: scope.build, post, binding: fakeBinding, upload: (_input, callback) => { authorize = callback; return blob.handle; } });
    service.receive({ type: 'init', scope, relays: [], media: [MEDIA] }); service.receive(uploadMessage());
    const pending = authorize(new AbortController().signal), request = post.mock.calls.at(-1)![0] as Extract<WorkerSyncMessage, { type: 'authorize-upload' }>;
    expect(Object.keys(request).sort()).toEqual(['authId', 'request', 'scope', 'type']);
    const state = { done: false }; void pending.then(() => { state.done = true; });
    service.receive({ type: 'auth-result', scope, request: request.request, authId: request.authId, result: { kind: 'unavailable' } });
    service.receive({ type: 'upload-auth-result', scope: { ...scope, instance: 'cd'.repeat(16) }, request: request.request, authId: request.authId, result: { kind: 'unavailable' } });
    service.receive({ type: 'upload-auth-result', scope, request: request.request, authId: 'foreign', result: { kind: 'unavailable' } });
    await flush(); expect(state.done).toBe(false);
    service.receive({ type: 'upload-auth-result', scope, request: request.request, authId: request.authId, result: { kind: 'unavailable' } });
    expect(await pending).toEqual({ kind: 'unavailable' }); await service.close();
  });

  it('revokes pending auth on logical result and refuses a second authorization request', async () => {
    const post = vi.fn(), blob = uploadHandle();
    let authorize!: (signal: AbortSignal) => Promise<import('./blossom-upload-types').BlossomUploadAuthReply>;
    const service = createSyncWorkerService({ build: scope.build, post, binding: fakeBinding, upload: (_input, callback) => { authorize = callback; return blob.handle; } });
    service.receive({ type: 'init', scope, relays: [], media: [MEDIA] }); service.receive(uploadMessage());
    const pending = authorize(new AbortController().signal); expect(await authorize(new AbortController().signal)).toEqual({ kind: 'unavailable' });
    expect(await pending).toEqual({ kind: 'unavailable' }); expect(blob.handle.cancel).toHaveBeenCalled();
    expect(post.mock.calls.filter(([message]) => message.type === 'authorize-upload')).toHaveLength(1);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'upload-result', outcome: { kind: 'error', code: 'protocol' } }));
    await service.close();
  });

  it('synthesizes failure before settlement when a faulty operation settles without a logical result', async () => {
    const post = vi.fn(), blob = uploadHandle(), service = createSyncWorkerService({ build: scope.build, post, binding: fakeBinding, upload: () => blob.handle });
    service.receive({ type: 'init', scope, relays: [], media: [MEDIA] }); service.receive(uploadMessage()); blob.settled.resolve(); await flush();
    expect(post.mock.calls.slice(1).map(([message]) => message.type)).toEqual(['upload-result', 'upload-settled']);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'upload-result', outcome: { kind: 'error', code: 'protocol' } }));
    const count = post.mock.calls.length; blob.result.resolve({ kind: 'accepted' }); await flush(); expect(post).toHaveBeenCalledTimes(count); await service.close();
  });

  it('quarantines unknown factory work after a throw and closes without awaiting unbounded settlement', async () => {
    const post = vi.fn(), binding = fakeBinding(), upload = vi.fn(() => { throw new Error('opaque factory failure'); });
    const service = createSyncWorkerService({ build: scope.build, post, binding: () => binding, upload });
    service.receive({ type: 'init', scope, relays: [], media: [MEDIA] }); service.receive(uploadMessage()); service.receive(uploadMessage('blocked'));
    expect(upload).toHaveBeenCalledTimes(1); expect(post.mock.calls.some(([message]) => message.type === 'upload-settled' && message.request === 'upload-1')).toBe(false);
    await service.close(); expect(binding.close).toHaveBeenCalledTimes(1);
  });

  it('does not turn media activity into a relay connection/reset notification', async () => {
    const post = vi.fn(), blob = uploadHandle(), binding = fakeBinding(); let connected!: (event: { endpoint: string; connectionId: string }) => void;
    binding.subscribeConnection = (fn) => { connected = fn; return () => {}; };
    const service = createSyncWorkerService({ build: scope.build, post, binding: () => binding, upload: () => blob.handle });
    service.receive({ type: 'init', scope, relays: [], media: [MEDIA] }); service.receive(uploadMessage()); connected({ endpoint: MEDIA, connectionId: 'fake-media' });
    expect(post.mock.calls.some(([message]) => message.type === 'connected')).toBe(false); await service.close();
  });
});

describe('worker finite-query IPC credit and lifecycle', () => {
  function queryInput(event: ReturnType<typeof signedFact>['event'], request = 'query-1') {
    const tags = readFactTags(event); if (!tags) throw new Error('Expected fact tags');
    return { type: 'query-start', scope, request, endpoint: ENDPOINT, filter: { kinds: [4460], authors: [event.pubkey], '#v': [tags.tierId], limit: 128 } };
  }
  function queryHandle() {
    const result = deferred<import('../../app/finite-receive').FiniteFactReceiveSummary>(), settled = deferred<void>();
    return { result, settled, handle: { result: result.promise, settled: settled.promise, cancel: vi.fn() } };
  }
  const normal = (): import('../../app/finite-receive').FiniteFactReceiveSummary => ({ stop: { kind: 'eose', hints: { finish: false, more: false, auth: false } }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' });

  it('has room for three live subscriptions on each of four relays (spec 05 §6), and no more', async () => {
    const post = vi.fn(), binding = fakeBinding(), service = createSyncWorkerService({ build: scope.build, post, binding: () => binding }); binding.live = vi.fn(() => { const handle = queryHandle(); handle.handle.cancel.mockImplementation(() => { handle.result.resolve(normal()); handle.settled.resolve(); }); return handle.handle; });
    service.receive({ type: 'init', scope, relays: [ENDPOINT], media: [] });
    for (let n = 1; n <= 13; n++) service.receive({ type: 'live-start', scope, request: `live-${n}`, endpoint: ENDPOINT, filter: { kinds: [4470], authors: ['ef'.repeat(32)], limit: 32 } });
    expect(binding.live).toHaveBeenCalledTimes(12); expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'query-result', request: 'live-13', result: expect.objectContaining({ stop: { kind: 'unavailable', reason: 'busy' } }) as unknown }));
    await service.close();
  });
  it('reserves one query, correlates one exact host batch credit, and posts result before settled', async () => {
    const post = vi.fn(), handle = queryHandle(), binding = fakeBinding(), { event } = signedFact();
    let batch!: Parameters<NonNullable<RelayBinding['query']>>[1]['batch'];
    binding.query = vi.fn((_query, callbacks) => { batch = callbacks.batch; return handle.handle; });
    const service = createSyncWorkerService({ build: scope.build, post, binding: () => binding });
    service.receive({ type: 'init', scope, relays: [ENDPOINT], media: [] }); service.receive(queryInput(event)); service.receive(queryInput(event)); service.receive(queryInput(event, 'busy'));
    expect(binding.query).toHaveBeenCalledTimes(1); expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'query-settled', request: 'busy' }));
    const pending = batch(1, [wireJson(event)]); let acked = false; void pending.then(() => { acked = true; });
    service.receive({ type: 'query-batch-result', scope, request: 'query-1', sequence: 2, result: 'ack' });
    service.receive({ type: 'query-batch-result', scope, request: 'foreign', sequence: 1, result: 'ack' });
    await flush(); expect(acked).toBe(false);
    service.receive({ type: 'query-batch-result', scope, request: 'query-1', sequence: 1, result: 'ack' }); expect(await pending).toBe('ack');
    handle.result.resolve(normal()); await flush(); expect(post.mock.calls.some(([message]) => message.type === 'query-settled' && message.request === 'query-1')).toBe(false);
    handle.settled.resolve(); await flush(); expect(post.mock.calls.map(([message]) => message).filter((message) => message.request === 'query-1').map((message) => message.type)).toEqual(['query-batch', 'query-result', 'query-settled']); await service.close();
  });

  it('uses query-specific AUTH and rejects event/blob or foreign replies', async () => {
    const post = vi.fn(), handle = queryHandle(), binding = fakeBinding(), { event } = signedFact();
    let authenticate!: Parameters<Parameters<typeof createSyncWorkerService>[0]['binding']>[0]['authenticate'];
    binding.query = () => handle.handle;
    const service = createSyncWorkerService({ build: scope.build, post, binding: (input) => { authenticate = input.authenticate; return binding; } });
    service.receive({ type: 'init', scope, relays: [ENDPOINT], media: [] }); service.receive(queryInput(event));
    const pending = authenticate({ endpoint: ENDPOINT, challenge: 'query-challenge' }, new AbortController().signal);
    const request = post.mock.calls.at(-1)![0] as Extract<WorkerSyncMessage, { type: 'query-authenticate' }>; expect(request.type).toBe('query-authenticate');
    let answered = false; void pending.then(() => { answered = true; });
    service.receive({ type: 'auth-result', scope, request: request.request, authId: request.authId, result: { kind: 'unavailable' } });
    service.receive({ type: 'upload-auth-result', scope, request: request.request, authId: request.authId, result: { kind: 'unavailable' } });
    await flush(); expect(answered).toBe(false);
    service.receive({ type: 'query-auth-result', scope, request: request.request, authId: request.authId, result: { kind: 'unavailable' } }); expect(await pending).toEqual({ kind: 'unavailable', reason: 'signer-unreachable' }); await service.close();
  });

  it('cancel revokes batch/auth immediately while query capacity waits for physical settlement', async () => {
    const post = vi.fn(), handle = queryHandle(), binding = fakeBinding(), { event } = signedFact(); let batch!: Parameters<NonNullable<RelayBinding['query']>>[1]['batch'];
    binding.query = vi.fn((_query, callbacks) => { batch = callbacks.batch; return handle.handle; });
    const service = createSyncWorkerService({ build: scope.build, post, binding: () => binding });
    service.receive({ type: 'init', scope, relays: [ENDPOINT], media: [] }); service.receive(queryInput(event)); const pending = batch(1, [wireJson(event)]);
    service.receive({ type: 'cancel', scope, request: 'query-1' }); expect(await pending).toBe('unavailable'); expect(handle.handle.cancel).toHaveBeenCalled();
    service.receive(queryInput(event, 'busy')); expect(binding.query).toHaveBeenCalledTimes(1); handle.result.resolve(normal()); await flush();
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'query-result', request: 'query-1', result: expect.objectContaining({ stop: { kind: 'unavailable', reason: 'cancelled' } }) }));
    handle.settled.resolve(); await flush(); service.receive(queryInput(event, 'next')); expect(binding.query).toHaveBeenCalledTimes(2); await service.close();
  });

  it('never turns a faulty settled-without-result query into acceptance and close does not wait unbounded work', async () => {
    const post = vi.fn(), handle = queryHandle(), binding = fakeBinding(), { event } = signedFact(); binding.query = () => handle.handle;
    const service = createSyncWorkerService({ build: scope.build, post, binding: () => binding });
    service.receive({ type: 'init', scope, relays: [ENDPOINT], media: [] }); service.receive(queryInput(event)); handle.settled.resolve(); await flush();
    expect(post.mock.calls.slice(1).map(([message]) => message.type)).toEqual(['query-result', 'query-settled']);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'query-result', result: expect.objectContaining({ stop: { kind: 'error', code: 'protocol' } }) }));
    await service.close(); expect(binding.close).toHaveBeenCalledTimes(1);
  });

  it('shares one endpoint between a query and publications, routing each AUTH to its own operation', async () => {
    const post = vi.fn(), handle = queryHandle(), binding = fakeBinding(), { event } = signedFact();
    const auths: Parameters<RelayBinding['send']>[2][] = []; let queryAuth!: Parameters<NonNullable<RelayBinding['query']>>[1]['authenticate'];
    const pending = deferred<{ kind: 'accepted' }>(); vi.mocked(binding.send).mockImplementation((_input, _signal, auth) => { auths.push(auth); return pending.promise; });
    binding.query = (_query, callbacks) => { queryAuth = callbacks.authenticate; return handle.handle; };
    const service = createSyncWorkerService({ build: scope.build, post, binding: () => binding });
    const publish = { type: 'publish', scope, request: 'request-1', endpoint: ENDPOINT, eventId: event.id, wire: wireJson(event) };
    service.receive({ type: 'init', scope, relays: [ENDPOINT], media: [] }); service.receive(queryInput(event)); service.receive(publish);
    service.receive({ ...publish, request: 'request-2' });
    expect(binding.send).toHaveBeenCalledTimes(1); expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'result', request: 'request-2', outcome: { kind: 'error', code: 'protocol' } }));
    void auths[0]!({ endpoint: ENDPOINT, challenge: 'shared' }, new AbortController().signal);
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'authenticate', request: 'request-1', challenge: 'shared' }));
    void queryAuth!({ endpoint: ENDPOINT, challenge: 'shared' }, new AbortController().signal);
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'query-authenticate', request: 'query-1', challenge: 'shared' }));
    await service.close();
  });

  it('reconfigures allowlists in place and cancels only work on removed endpoints', async () => {
    const post = vi.fn(), binding = fakeBinding(), factory = vi.fn(() => binding), { event } = signedFact(), second = 'wss://second.fixture.example';
    const pending = deferred<{ kind: 'accepted' }>(); vi.mocked(binding.send).mockReturnValue(pending.promise);
    const service = createSyncWorkerService({ build: scope.build, post, binding: factory });
    const publish = (request: string, endpoint: string) => ({ type: 'publish', scope, request, endpoint, eventId: event.id, wire: wireJson(event) });
    service.receive({ type: 'init', scope, relays: [ENDPOINT], media: [] }); service.receive(publish('request-1', second));
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'result', request: 'request-1', outcome: { kind: 'error', code: 'protocol' } }));
    service.receive({ type: 'configure', scope, relays: [ENDPOINT, 'not a url'], media: [] }); service.receive(publish('request-2', second)); expect(binding.send).not.toHaveBeenCalled();
    service.receive({ type: 'configure', scope: { ...scope, instance: 'cd'.repeat(16) }, relays: [ENDPOINT, second], media: [] }); service.receive(publish('request-3', second)); expect(binding.send).not.toHaveBeenCalled();
    service.receive({ type: 'configure', scope, relays: [ENDPOINT, second], media: [] }); service.receive(publish('request-4', second)); service.receive(publish('request-5', ENDPOINT));
    expect(binding.send).toHaveBeenCalledTimes(2); expect(factory).toHaveBeenCalledTimes(1);
    service.receive({ type: 'configure', scope, relays: [ENDPOINT], media: [] });
    expect(vi.mocked(binding.send).mock.calls[0]![1].aborted).toBe(true); expect(vi.mocked(binding.send).mock.calls[1]![1].aborted).toBe(false);
    expect(post).toHaveBeenCalledWith({ type: 'result', scope, request: 'request-4', outcome: { kind: 'unavailable', reason: 'cancelled' } });
    pending.resolve({ kind: 'accepted' }); await flush(); expect(post).toHaveBeenCalledWith({ type: 'result', scope, request: 'request-5', outcome: { kind: 'accepted' } }); await service.close();
  });
});
