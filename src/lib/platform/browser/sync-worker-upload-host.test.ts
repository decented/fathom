import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeClock } from '../../../../test/fake-signer/clock';
import type { AuthorizeUpload, OutboxTransport } from '../../app/outbox-driver';
import type { OutboxConfiguration } from '../../core/sync/outbox';
import { takeUploadBody } from './body-ownership';
import { createSyncWorkerTransport, type SyncWorkerEndpoint } from './sync-worker-host';
import { parseHostSyncMessage, parseWorkerSyncMessage, type HostSyncMessage, type WorkerScope } from './sync-worker-protocol';
import { SyncWorkerRetirementError } from './sync-worker-retirement';

const HASH = 'ab'.repeat(32), MEDIA = 'https://media.example', MEDIA2 = 'https://other.example';
const relays = Array.from({ length: 5 }, (_, i) => `wss://relay${i}.example`);
const target = (id: string) => ({ id, url: id, aliases: [id] });
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
const closes: OutboxTransport[] = [];
afterEach(async () => { for (const transport of closes.splice(0)) await transport.close(); });
function fakeWorker() {
  const sent: HostSyncMessage[] = [], listeners = new Set<(value: unknown) => void>();
  const port: SyncWorkerEndpoint = { post(message, transfer) { sent.push(transfer ? structuredClone(message, { transfer: [...transfer] }) : structuredClone(message)); },
    onMessage(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; }, onFailure: () => () => {}, terminate: vi.fn() };
  const scope = () => sent.filter((message) => message.type === 'init').at(-1)!.scope;
  const emit = (message: unknown) => { for (const fn of [...listeners]) fn(message); };
  const upload = () => sent.filter((message) => message.type === 'upload').at(-1)!;
  const result = (outcome: unknown) => { const op = upload(); emit({ type: 'upload-result', scope: scope(), request: op.request, sha256: op.sha256, declaredSize: op.declaredSize, outcome }); };
  const settled = () => { const op = upload(); emit({ type: 'upload-settled', scope: scope(), request: op.request, sha256: op.sha256, declaredSize: op.declaredSize }); };
  return { port, sent, scope, emit, upload, result, settled, ready: () => emit({ type: 'ready', scope: scope() }) };
}
function harness() {
  const w = fakeWorker(), clock = fakeClock();
  let active = true, configuration: OutboxConfiguration = { mode: 2, revision: 'record-1', relays: relays.map(target), media: [MEDIA, MEDIA2].map(target), invalid: [] };
  const start = vi.fn(async (_signal: AbortSignal) => w.port);
  const configurationPort = vi.fn(() => configuration);
  const authorize = vi.fn<AuthorizeUpload>(async () => ({ kind: 'signed', eventId: 'cd'.repeat(32), eventWire: 'fixed-wire', expiresAt: 1_800_000_900 }));
  const relayAuth = vi.fn(async () => ({ kind: 'unavailable' as const, reason: 'closed' as const }));
  let nonce = 0;
  const take = vi.fn(takeUploadBody);
  const transport = createSyncWorkerTransport({ start, instance: () => (++nonce).toString(16).padStart(32, '0'), build: 'build', timers: clock,
    active: () => active, configuration: configurationPort, authenticate: relayAuth, takeUploadBody: take }); closes.push(transport);
  const blob = (bytes = new Uint8Array([1, 2, 3]), endpoint = MEDIA) => {
    const controller = new AbortController();
    return { bytes, controller, result: transport.send({ endpoint: target(endpoint), payload: { kind: 'blob', sha256: HASH, bytes }, authorizeUpload: authorize }, controller.signal) };
  };
  const event = (endpoint = relays[0]!) => transport.send({ endpoint: target(endpoint), payload: { kind: 'event', eventId: HASH, wire: 'exact-event' } }, new AbortController().signal);
  const ready = async () => { await flush(); w.ready(); await flush(); };
  const auth = (authId = 'upload-auth-1') => w.emit({ type: 'authorize-upload', scope: w.scope(), request: w.upload().request, authId });
  return { w, clock, start, configurationPort, authorize, relayAuth, take, transport, blob, event, ready, auth,
    config: () => configuration, setConfig: (value: OutboxConfiguration) => { configuration = value; }, setActive: (value: boolean) => { active = value; } };
}

describe('worker upload host ownership and settlement', () => {
  it('consumes caller aliases before startup, transfers exact body once and retains send until result AND settled', async () => {
    const h = harness(), bytes = new Uint8Array([1, 2, 3]), alias = new Uint8Array(bytes.buffer), op = h.blob(bytes);
    expect(alias.byteLength).toBe(0); expect(h.start).not.toHaveBeenCalled(); await h.ready();
    const upload = h.w.upload(); expect([...new Uint8Array(upload.body)]).toEqual([1, 2, 3]); expect(upload).not.toHaveProperty('token'); expect(upload).not.toHaveProperty('authorizeUpload');
    h.auth(); await flush(); expect(h.authorize).toHaveBeenCalledOnce(); expect(h.relayAuth).not.toHaveBeenCalled();
    expect(h.w.sent.find((message) => message.type === 'upload-auth-result')).toMatchObject({ result: { eventWire: 'fixed-wire' } });
    let done = false; void op.result.then(() => { done = true; }); h.w.result({ kind: 'accepted' }); await flush(); expect(done).toBe(false);
    h.w.settled(); expect(await op.result).toEqual({ kind: 'accepted' }); expect(h.w.port.terminate).not.toHaveBeenCalled();
  });
  it('protects subrange sentinels and rejects a second body before ownership transfer across media origins', async () => {
    const h = harness(), backing = new Uint8Array([99, 1, 2, 88]), op = h.blob(backing.subarray(1, 3));
    backing.fill(7); const second = h.blob(new Uint8Array([4]), MEDIA2);
    expect(await second.result).toEqual({ kind: 'error', code: 'upload-slot-busy' }); expect(second.bytes.byteLength).toBe(1); expect(h.take).toHaveBeenCalledOnce();
    await h.ready(); expect([...new Uint8Array(h.w.upload().body)]).toEqual([1, 2]); h.w.result({ kind: 'accepted' }); h.w.settled(); await op.result;
  });
  it('holds one blob plus four independent event jobs and never routes media connected/AUTH as relay work', async () => {
    const h = harness(), blob = h.blob(), events = relays.slice(0, 4).map(h.event);
    expect(await h.event(relays[4])).toEqual({ kind: 'error', code: 'protocol' }); await h.ready();
    const connected = vi.fn(); h.transport.subscribeConnection(connected);
    h.w.emit({ type: 'connected', scope: h.w.scope(), request: h.w.upload().request, endpoint: MEDIA, connectionId: 'fake' });
    h.w.emit({ type: 'authenticate', scope: h.w.scope(), request: h.w.upload().request, endpoint: MEDIA, authId: 'fake', challenge: 'fake' }); await flush();
    expect(connected).not.toHaveBeenCalled(); expect(h.relayAuth).not.toHaveBeenCalled();
    for (const message of h.w.sent) if (message.type === 'publish') h.w.emit({ type: 'result', scope: h.w.scope(), request: message.request, outcome: { kind: 'accepted' } });
    expect(await Promise.all(events)).toEqual(Array(4).fill({ kind: 'accepted' })); h.w.result({ kind: 'accepted' }); h.w.settled(); await blob.result;
  });
  it('quarantines caller cancel, drops late auth/result and frees only exact physical settlement', async () => {
    const h = harness(), gate = deferred<Awaited<ReturnType<AuthorizeUpload>>>(); h.authorize.mockImplementation(() => gate.promise);
    const op = h.blob(); await h.ready(); h.auth(); await flush(); op.controller.abort();
    expect(h.authorize.mock.calls[0]![0].aborted).toBe(true); let done = false; void op.result.then(() => { done = true; }); await flush(); expect(done).toBe(false);
    expect(await h.blob(new Uint8Array([4])).result).toEqual({ kind: 'error', code: 'upload-slot-busy' });
    gate.resolve({ kind: 'signed', eventId: HASH, eventWire: 'late-secret', expiresAt: 1_800_000_900 }); h.w.result({ kind: 'accepted' }); await flush();
    expect(h.w.sent.some((message) => message.type === 'upload-auth-result')).toBe(false);
    const upload = h.w.upload(); h.w.emit({ type: 'upload-settled', scope: h.w.scope(), request: upload.request, sha256: 'ef'.repeat(32), declaredSize: upload.declaredSize }); await flush(); expect(done).toBe(false);
    h.w.settled(); expect(await op.result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(h.w.port.terminate).not.toHaveBeenCalled();
  });
  it('arms one non-sliding grace, abandons only the upload and preserves a real timeout', async () => {
    const h = harness(), op = h.blob(); await h.ready(); h.w.result({ kind: 'error', code: 'timeout' });
    await h.clock.advance(1_500); h.w.result({ kind: 'error', code: 'timeout' }); await h.clock.advance(500);
    expect(h.w.port.terminate).not.toHaveBeenCalled(); expect(await op.result).toEqual({ kind: 'error', code: 'timeout' });
    const next = h.blob(); await h.ready(); h.w.result({ kind: 'accepted' }); h.w.settled(); expect(await next.result).toEqual({ kind: 'accepted' });
  });
  it('keeps the original overall watchdog through quarantine, does not let grace extend it and leaves other work running', async () => {
    const h = harness(), op = h.blob(); await h.ready(); await h.clock.advance(999_000);
    let otherDone = false; const other = h.event(); void other.then(() => { otherDone = true; }); await flush(); h.w.result({ kind: 'error', code: 'timeout' }); await h.clock.advance(1_000);
    expect(h.w.port.terminate).not.toHaveBeenCalled(); expect(await op.result).toEqual({ kind: 'error', code: 'timeout' }); expect(otherDone).toBe(false);
    expect(h.w.sent.some((message) => message.type === 'cancel')).toBe(true);
    await h.clock.advance(2_000); expect(h.w.port.terminate).not.toHaveBeenCalled();
  });
  it('rejects accepted-on-recycle, settled-without-result and changed configuration acceptance', async () => {
    const h = harness(), op = h.blob(); await h.ready(); h.w.result({ kind: 'accepted' }); await h.clock.advance(2_000);
    expect(await op.result).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    const second = h.blob(); await h.ready(); h.w.settled(); expect(await second.result).toEqual({ kind: 'error', code: 'protocol' });
    const third = h.blob(); await flush(); h.w.result({ kind: 'accepted' }); h.setConfig({ ...h.config(), revision: 'record-2' }); h.w.settled();
    expect(await third.result).toEqual({ kind: 'unavailable', reason: 'cancelled' });
  });
  it('poisons future admission if native termination is uncertain, including reentrant sends', async () => {
    const h = harness(), op = h.blob(); await h.ready(); const rejected = new Uint8Array([8]); let reentrant!: Promise<unknown>;
    vi.mocked(h.w.port.terminate).mockImplementation(() => { reentrant = h.blob(rejected).result; throw Error('native failure'); });
    op.controller.abort(); h.transport.pause(); await flush();
    expect(await op.result).toEqual({ kind: 'unavailable', reason: 'closed' }); expect(await reentrant).toMatchObject({ kind: 'unavailable' }); expect(rejected.byteLength).toBe(1);
    const next = h.blob(new Uint8Array([9])); expect(await next.result).toEqual({ kind: 'unavailable', reason: 'closed' }); expect(next.bytes.byteLength).toBe(1); expect(h.start).toHaveBeenCalledOnce();
  });
  it('poisons a late failed startup retirement and contains typed native retirement errors', async () => {
    const h = harness(), gate = deferred<SyncWorkerEndpoint>(); h.start.mockImplementationOnce(() => gate.promise);
    const op = h.blob(); await flush(); op.controller.abort(); expect(await op.result).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    vi.mocked(h.w.port.terminate).mockImplementation(() => { throw Error('late failure'); }); gate.resolve(h.w.port); await flush();
    expect(await h.blob().result).toEqual({ kind: 'unavailable', reason: 'closed' });
    const other = harness(); other.start.mockRejectedValue(new SyncWorkerRetirementError());
    expect(await other.blob().result).toEqual({ kind: 'unavailable', reason: 'closed' }); expect(await other.event()).toEqual({ kind: 'unavailable', reason: 'closed' });
  });
  it('retains direct role validity and omits unsupported auth hosts without changing full configuration', async () => {
    const h = harness(); h.setConfig({ ...h.config(), invalid: [{ role: 'relay', raw: 'ws://bad', reason: 'protocol' }] });
    const op = h.blob(); await h.ready(); expect(h.w.sent[0]).toMatchObject({ type: 'init', relays: [], media: [MEDIA, MEDIA2] }); h.w.result({ kind: 'accepted' }); h.w.settled(); await op.result;
    h.transport.pause(); h.setConfig({ ...h.config(), revision: 'r-2', media: [target('https://127.0.0.1')], invalid: [] });
    const event = h.event(); await h.ready(); expect(h.w.sent.filter((message) => message.type === 'init').at(-1)).toMatchObject({ media: [], relays });
    const bytes = new Uint8Array([3]); expect(await h.blob(bytes, 'https://127.0.0.1').result).toEqual({ kind: 'unavailable', reason: 'authorization-unavailable' }); expect(bytes.byteLength).toBe(1); expect(h.config().media).toHaveLength(1);
    h.transport.pause(); expect(await event).toEqual({ kind: 'unavailable', reason: 'cancelled' });
  });
  it('deduplicates one upload auth request and recycles on a second distinct request without signing twice', async () => {
    const h = harness(), op = h.blob(); await h.ready(); h.auth(); h.auth(); await flush(); expect(h.authorize).toHaveBeenCalledOnce();
    h.auth('upload-auth-2'); await h.clock.advance(2_000); expect(await op.result).toEqual({ kind: 'error', code: 'protocol' }); expect(h.authorize).toHaveBeenCalledOnce();
  });
  it('reserves admission during a reentrant ownership port before registering the blob job', async () => {
    const h = harness(), secondBytes = new Uint8Array([9]); let second!: ReturnType<typeof h.blob>;
    h.take.mockImplementationOnce((bytes) => { second = h.blob(secondBytes); return takeUploadBody(bytes); });
    const first = h.blob(); expect(await second.result).toEqual({ kind: 'error', code: 'upload-slot-busy' }); expect(secondBytes.byteLength).toBe(1);
    await h.ready(); h.w.result({ kind: 'accepted' }); h.w.settled(); expect(await first.result).toEqual({ kind: 'accepted' });
  });
  it('retires a replacement too when an older cancelled startup cannot be terminated', async () => {
    const h = harness(), old = deferred<SyncWorkerEndpoint>(), replacement = fakeWorker();
    h.start.mockImplementationOnce(() => old.promise).mockResolvedValueOnce(replacement.port);
    const first = h.blob(); await flush(); first.controller.abort(); await first.result;
    const second = h.blob(); await flush(); replacement.ready(); await flush();
    vi.mocked(h.w.port.terminate).mockImplementation(() => { throw Error('old native failure'); }); old.resolve(h.w.port); await flush();
    expect(replacement.port.terminate).toHaveBeenCalledOnce(); expect(await second.result).toEqual({ kind: 'unavailable', reason: 'closed' });
    const next = h.blob(); expect(await next.result).toMatchObject({ kind: 'unavailable' }); expect(next.bytes.byteLength).toBe(3);
  });
  it('does not publish or leak a late endpoint when configuration callbacks reenter teardown', async () => {
    const h = harness(), gate = deferred<SyncWorkerEndpoint>(); h.start.mockImplementation(() => gate.promise);
    const op = h.blob(); await flush();
    h.configurationPort.mockImplementationOnce(() => { h.transport.pause(); return h.config(); });
    gate.resolve(h.w.port); await flush(); expect(await op.result).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    expect(h.w.port.terminate).toHaveBeenCalledOnce(); expect(h.w.sent).toEqual([]);
  });
  it('keeps pending admission through a reentrant configuration read after ownership transfer', async () => {
    const h = harness(), secondBytes = new Uint8Array([9]); let second!: ReturnType<typeof h.blob>;
    h.take.mockImplementationOnce((bytes) => {
      h.configurationPort.mockImplementationOnce(() => { second = h.blob(secondBytes); return h.config(); });
      return takeUploadBody(bytes);
    });
    const first = h.blob(); expect(await second.result).toEqual({ kind: 'error', code: 'upload-slot-busy' }); expect(secondBytes.byteLength).toBe(1);
    await h.ready(); h.w.result({ kind: 'accepted' }); h.w.settled(); expect(await first.result).toEqual({ kind: 'accepted' });
  });
  it.each(['pause', 'close', 'configuration', 'caller-abort'] as const)('rechecks accepted authority after cleanup invokes %s', async (action) => {
    const h = harness(), op = h.blob(); await h.ready();
    const remove = op.controller.signal.removeEventListener.bind(op.controller.signal);
    vi.spyOn(op.controller.signal, 'removeEventListener').mockImplementation((...args) => {
      remove(...args);
      if (action === 'pause') h.transport.pause();
      if (action === 'close') void h.transport.close();
      if (action === 'configuration') h.setConfig({ ...h.config(), revision: 'cleanup-changed' });
      if (action === 'caller-abort') op.controller.abort();
    });
    h.w.result({ kind: 'accepted' }); h.w.settled(); expect(await op.result).toMatchObject({ kind: 'unavailable' });
  });
  it('recycles an ambiguously transferred post before releasing its reservation', async () => {
    const h = harness(), original = h.w.port.post;
    h.w.port.post = (message, transfer) => { original(message, transfer); if (message.type === 'upload') throw Error('after delivery'); };
    const op = h.blob(); await h.ready(); expect(await op.result).toEqual({ kind: 'error', code: 'connection' }); expect(h.w.port.terminate).toHaveBeenCalledOnce();
  });
});

describe('closed upload protocol2', () => {
  const scope: WorkerScope = { protocol: 5, instance: 'ab'.repeat(16), revision: 'r', build: 'b' };
  it('rejects extra fields, unknown versions, cross-lane auth and nonexact bodies', () => {
    const input = { type: 'upload', scope, request: 'request-1', endpoint: MEDIA, sha256: HASH, declaredSize: 1, body: new Uint8Array([1]).buffer };
    expect(parseHostSyncMessage(input)).not.toBeNull();
    for (const bad of [{ ...input, token: {} }, { ...input, scope: { ...scope, protocol: 1 } }, { ...input, declaredSize: 2 }, { ...input, body: new SharedArrayBuffer(1) }, { ...input, declaredSize: 209715229 }, { ...input, body: new ArrayBuffer(0), declaredSize: 0 }]) expect(parseHostSyncMessage(bad)).toBeNull();
    expect(parseHostSyncMessage({ type: 'upload-auth-result', scope, request: 'request-1', authId: 'auth-1', result: { kind: 'signed', eventId: HASH, eventWire: 'wire' } })).toBeNull();
    expect(parseHostSyncMessage({ type: 'auth-result', scope, request: 'request-1', authId: 'auth-1', result: { kind: 'signed', eventId: HASH, eventWire: 'wire', expiresAt: 4 } })).toBeNull();
    expect(parseWorkerSyncMessage({ type: 'authorize-upload', scope, request: 'request-1', authId: 'auth-1', endpoint: MEDIA })).toBeNull();
    expect(parseWorkerSyncMessage({ type: 'upload-settled', scope, request: 'request-1', sha256: HASH, declaredSize: 1, outcome: { kind: 'accepted' } })).toBeNull();
  });
});
