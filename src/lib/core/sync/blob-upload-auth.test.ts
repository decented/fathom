import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import type { DeviceName, PersonName } from '../../../../test/fixtures/family';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex } from '../bytes';
import { encryptMedia } from '../crypto/media';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import { readFactTags, type DeviceKey } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import type { Storage } from '../family/record';
import { rootKeyName } from '../keys/keyring';
import { rootFingerprint } from '../keys/vault';
import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { dbName, META, type EventRow, type Store } from '../store/store';
import type { BlobUploadAuthResult } from './blob-upload-auth-types';
import type { AttemptToken, EndpointCodec, OutboxSessionPort, PreparedAttempt } from './outbox';
import { createSessionOutbox, type OutboxMediaPolicy, type SessionOutbox, type SessionOutboxDeps } from './outbox-session';

const cryptoControl = vi.hoisted(() => ({ signs: 0, fail: false, afterSign: undefined as (() => void) | undefined }));
vi.mock('nostr-tools/pure', async (load) => {
  const actual = await load<typeof import('nostr-tools/pure')>();
  return { ...actual, finalizeEvent: (...args: Parameters<typeof actual.finalizeEvent>) => {
    if (args[0].kind === 24242) { cryptoControl.signs++; if (cryptoControl.fail) throw new Error('injected signing failure'); }
    const event = actual.finalizeEvent(...args);
    if (args[0].kind === 24242) cryptoControl.afterSign?.();
    return event;
  } };
});

const NOW = 1_800_000_000, MEDIA = 'https://media.example', OTHER = 'https://other.example', RELAY = 'wss://relay.example';
const closing: Fathom[] = [];
afterEach(async () => {
  cryptoControl.fail = false; cryptoControl.afterSign = undefined; cryptoControl.signs = 0;
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  for (const f of closing.splice(0)) await f.close();
});
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};
const rowOf = (event: VerifiedEvent): EventRow => {
  const tags = readFactTags(event);
  return { id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: true, storedAt: NOW };
};
const refused = (reason: string) => ({ kind: 'unavailable', reason });

async function harness(actor: PersonName = 'mum') {
  const s = scenario(); s.standardFamily();
  const deviceName: DeviceName = actor === 'sam' ? 'samPhone' : actor === 'dad' ? 'dadPhone' : 'mumPhone';
  const device = s.fx.devices[deviceName], person = s.fx.people[actor].pubkey;
  const store = memoryStore(), keyStore = memoryKeyStore(), locks = inProcessLocks();
  for (const vault of Object.values(s.fx.vaults)) await keyStore.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  let now = NOW, revision = 'explicit-consent-1', decision: ReturnType<OutboxMediaPolicy['decide']> = 'upload';
  const policy: OutboxMediaPolicy = { revision: () => revision, decide: () => decision };
  let records = [...s.fx.recordEvents];
  records.push(s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(records[1]!.content) as object, version: 3,
    storage: { mode: 2, relays: [RELAY], media: [MEDIA, OTHER] } }) }));
  await store.commit({ events: { put: s.events.map(rowOf) }, meta: await sealedMeta(keyStore, { [META.anchor]: s.fx.people.mum.pubkey,
    [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
  const f = await openFathom({ store, keyStore, locks, clock: { nowSeconds: () => now }, rng: insecureSeededRng(`blob-auth-${actor}`), device, person,
    signer: null, outboxEndpoints: browserEndpointCodec, outboxMediaPolicy: policy });
  closing.push(f);
  const media = encryptMedia(Uint8Array.of(1, 2, 3, 4), insecureSeededRng(`blob-auth-media-${actor}`));
  const saved = await f.save({ vaultOwner: person, tierName: actor === 'sam' ? 'own' : 'private', content: { type: 'entry', item: 'ab'.repeat(16), op: 'create',
    set: { date: '2026-10-19', mode: 'write', text: 'Encrypted photo', media: [{ media_id: 'cd'.repeat(16), type: 'photo', mime: 'image/jpeg', size: 4, sha256: media.sha256Hex, key: media.keyHex }] } },
    blobs: [{ sha256: media.sha256Hex, bytes: media.ciphertext }] });
  expect(saved.ok).toBe(true); if (!saved.ok) throw new Error(JSON.stringify(saved));
  let alive = true, writable = true;
  let snapshot: Snapshot | null | undefined;
  const locked: SessionOutboxDeps['locked'] = (fn) => locks.withLock(`fathom-write-${dbName(device.pubkey)}`, fn);
  const port = (overrides: Partial<SessionOutboxDeps> = {}): SessionOutbox => createSessionOutbox({
    store, snapshot: () => snapshot === undefined ? f.snapshot() : snapshot, open: () => alive && f.snapshot() !== null, writable: () => writable && f.writable,
    nowSec: () => now, locked, subscribe: (fn) => f.subscribe(fn), codec: browserEndpointCodec, mediaPolicy: policy, uploadAuth: { person, device }, ...overrides,
  });
  return { s, f, store, keyStore, device, person, media, event: saved.event, port, locked, policy,
    setNow: (value: number) => { now = value; }, setDecision: (value: typeof decision, bump = false) => { decision = value; if (bump) revision += 'x'; },
    setAlive: (value: boolean) => { alive = value; }, setWritable: (value: boolean) => { writable = value; },
    setSnapshot: (value: Snapshot | null) => { snapshot = value; },
    changeStorage: async (storage: Storage) => {
      const previous = JSON.parse(records.at(-1)!.content) as { version: number };
      records = [...records, s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...previous, version: previous.version + 1, storage }) })];
      await f.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records });
      expect(f.snapshot()!.ledger.record.eventId).toBe(records.at(-1)!.id);
    },
  };
}
async function prepare(h: Awaited<ReturnType<typeof harness>>, port: OutboxSessionPort = h.f.outbox(), endpoint = MEDIA, type: 'blob' | 'event' = 'blob'): Promise<PreparedAttempt> {
  const ref = type === 'blob' ? h.media.sha256Hex : h.event.id;
  const snapshot = await port.read();
  const result = await port.prepare({ key: { type, ref }, endpoint, order: { type, ref, endpoint, createdAt: NOW } }, snapshot.configuration.revision);
  expect(result.kind).toBe('ready'); if (result.kind !== 'ready') throw new Error(JSON.stringify(result));
  return result.attempt;
}
function verified(result: BlobUploadAuthResult) {
  expect(result.kind).toBe('signed'); if (result.kind !== 'signed') throw new Error(JSON.stringify(result));
  const event = verifySignedEvent(parseWire(result.eventWire)); expect(event).not.toBeNull(); if (!event) throw new Error('invalid signature');
  return { result, event };
}

// These tests sign genuine events and prepare genuine held encrypted media. Only deliberate failure/re-entry is instrumented.
describe('prepared blob upload authorization', () => {
  it.each(['mum', 'dad', 'sam'] as const)('signs the fixed device credential for actual %s and leaves all durable state and the completion token untouched', async (actor) => {
    const h = await harness(actor), attempt = await prepare(h), before = await h.store.readAll(), counter = await h.store.meta(META.counter);
    const blob = vi.spyOn(h.store, 'blob'), commit = vi.spyOn(h.store, 'commit'), keyPut = vi.spyOn(h.keyStore, 'put');
    const snapshotNotify = vi.fn(), outboxNotify = vi.fn(); const off = h.f.subscribe(snapshotNotify), offOutbox = h.f.outbox().subscribe(outboxNotify);
    const { result, event } = verified(await h.f.authenticateBlobUpload(attempt.token));
    expect(event).toMatchObject({ id: result.eventId, pubkey: h.device.pubkey, kind: 24242, created_at: NOW - 1, content: 'Upload encrypted blob',
      tags: [['t', 'upload'], ['x', h.media.sha256Hex], ['server', 'media.example'], ['expiration', String(NOW + 900)]] });
    expect(result.expiresAt).toBe(NOW + 900); expect(result.eventWire).toBe(wireJson(event));
    expect(blob).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled(); expect(keyPut).not.toHaveBeenCalled();
    expect(snapshotNotify).not.toHaveBeenCalled(); expect(outboxNotify).not.toHaveBeenCalled();
    expect(await h.store.readAll()).toEqual(before); expect(await h.store.meta(META.counter)).toBe(counter);
    off(); offOutbox();
    expect(await h.f.outbox().complete(attempt.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
    expect((await h.store.outbox()).find((row) => row.type === 'blob')!.relays[MEDIA]?.state).toBe('ok');
  });

  it('uses actual token identity rather than displayed IDs or mutable prepared payloads', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port);
    expect(await port.authenticateBlobUpload({ ...a.token })).toEqual(refused('invalid-token'));
    expect(await h.f.authenticateBlobUpload(a.token)).toEqual(refused('invalid-token'));
    const hostile = Object.defineProperty({}, 'id', { get() { throw new Error('must not read token ID'); } }) as AttemptToken;
    expect(await port.authenticateBlobUpload(hostile)).toEqual(refused('invalid-token'));
    if (a.payload.kind !== 'blob') throw new Error('blob expected');
    a.payload.bytes.fill(0); a.payload.sha256 = '00'.repeat(32);
    expect(verified(await port.authenticateBlobUpload(a.token)).event.tags[1]).toEqual(['x', h.media.sha256Hex]);
    port.release(a.token); expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('invalid-token'));
  });

  it('never turns an EVENT attempt into blob authorization', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port);
    await port.complete(a.token, { kind: 'accepted' });
    const b = await prepare(h, port, OTHER); await port.complete(b.token, { kind: 'accepted' });
    const event = await prepare(h, port, RELAY, 'event');
    expect(await port.authenticateBlobUpload(event.token)).toEqual(refused('not-blob-attempt'));
  });

  it('serializes concurrent calls into one exact credential without extending its expiry', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port); cryptoControl.signs = 0;
    const results = await Promise.all([port.authenticateBlobUpload(a.token), port.authenticateBlobUpload(a.token)]);
    verified(results[0]!); expect(results[1]).toEqual(results[0]); expect(cryptoControl.signs).toBe(1);
    h.setNow(NOW + 899.9); expect(await port.authenticateBlobUpload(a.token)).toEqual(results[0]);
    h.setNow(NOW + 900); expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('authorization-expired'));
    h.setNow(NOW + 899); expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('clock-rollback'));
    expect(cryptoControl.signs).toBe(1);
    port.release(a.token); const fresh = await prepare(h, port); expect(verified(await port.authenticateBlobUpload(fresh.token)).result.expiresAt).toBe(NOW + 1799);
  });

  it.each([NaN, Infinity, -Infinity, -0, 0.9, -1, Number.MAX_SAFE_INTEGER - 899])('refuses invalid issue clock %s without signing or burning the token', async (now) => {
    const h = await harness(), port = h.port(), a = await prepare(h, port); cryptoControl.signs = 0;
    h.setNow(now); expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('invalid-clock')); expect(cryptoControl.signs).toBe(0);
    h.setNow(NOW); verified(await port.authenticateBlobUpload(a.token)); expect(cryptoControl.signs).toBe(1);
  });

  it.each([1, 1.9, Number.MAX_SAFE_INTEGER - 900])('uses bounded whole-second issue time %s', async (now) => {
    const h = await harness(), port = h.port(), a = await prepare(h, port); h.setNow(now);
    const { event, result } = verified(await port.authenticateBlobUpload(a.token));
    expect(event.created_at).toBe(Math.floor(now) - 1); expect(result.expiresAt).toBe(Math.floor(now) + 900);
  });

  it('keeps the whole-second high-water mark and detects rollback while accepting same-second fractions', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port); h.setNow(NOW + 0.9);
    const first = await port.authenticateBlobUpload(a.token); verified(first);
    h.setNow(NOW + 0.1); expect(await port.authenticateBlobUpload(a.token)).toEqual(first);
    h.setNow(NOW + 10); expect(await port.authenticateBlobUpload(a.token)).toEqual(first);
    h.setNow(NOW + 9); expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('clock-rollback'));
  });

  it('makes signing failure terminal for this token while normal completion stays usable', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port); cryptoControl.signs = 0; cryptoControl.fail = true;
    expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('signing-failed')); cryptoControl.fail = false;
    expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('signing-failed')); expect(cryptoControl.signs).toBe(1);
    expect(await port.complete(a.token, { kind: 'error', code: 'timeout' })).toEqual({ kind: 'applied' });
    h.setNow(NOW + 5); const next = await prepare(h, port); verified(await port.authenticateBlobUpload(next.token)); expect(cryptoControl.signs).toBe(2);
  });

  it('retains the one produced credential when only the signing caller aborts, for a different live caller', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port), caller = new AbortController(); cryptoControl.signs = 0;
    cryptoControl.afterSign = () => caller.abort();
    expect(await port.authenticateBlobUpload(a.token, caller.signal)).toEqual(refused('cancelled'));
    cryptoControl.afterSign = undefined;
    verified(await port.authenticateBlobUpload(a.token)); expect(cryptoControl.signs).toBe(1);
  });

  it('does not reinstall a cache or return a credential after reentrant token retirement during signing', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port); cryptoControl.signs = 0;
    cryptoControl.afterSign = () => port.release(a.token);
    expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('stale-attempt'));
    expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('invalid-token')); expect(cryptoControl.signs).toBe(1);
  });

  it.each(['unknown', 'child-media-declined'] as const)('requires current explicit consent on cache hits (%s)', async (decision) => {
    const h = await harness(), port = h.port(), a = await prepare(h, port); verified(await port.authenticateBlobUpload(a.token));
    h.setDecision(decision); expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('not-uploadable'));
    h.setDecision('upload'); verified(await port.authenticateBlobUpload(a.token)); expect(cryptoControl.signs).toBe(1);
  });

  it('refuses a changed consent revision and accepted record configuration', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port); h.setDecision('upload', true);
    expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('stale-attempt'));
    const b = await prepare(h, h.f.outbox()); await h.changeStorage({ mode: 1 });
    expect(await h.f.authenticateBlobUpload(b.token)).toEqual(refused('stale-attempt'));
  });

  it.each([undefined, () => null, () => { throw new Error('unsupported'); }, () => 'UPPER.example', () => 'media.example\n', () => 'a'.repeat(64) + '.example'])('requires a supported bounded semantic DNS helper %#', async (helper) => {
    const h = await harness(), codec: EndpointCodec = { ...browserEndpointCodec, mediaAuthHost: helper }, port = h.port({ codec }), a = await prepare(h, port);
    expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('unsupported-server')); expect(cryptoControl.signs).toBe(0);
  });

  it('pins the actual semantic hostname on cache hits', async () => {
    const h = await harness(); let host = 'media.example'; const port = h.port({ codec: { ...browserEndpointCodec, mediaAuthHost: () => host } }), a = await prepare(h, port);
    verified(await port.authenticateBlobUpload(a.token)); host = 'other.example';
    expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('stale-attempt'));
  });

  it('requires actual session signing context and refuses a mismatched held key including cache hits', async () => {
    const h = await harness(), missing = h.port({ uploadAuth: undefined }), a = await prepare(h, missing);
    expect(await missing.authenticateBlobUpload(a.token)).toEqual(refused('auth-unavailable'));
    const held: DeviceKey = { pubkey: h.device.pubkey, secretKey: h.device.secretKey.slice() }, before = held.secretKey.slice();
    const port = h.port({ uploadAuth: { person: h.person, device: held } }), b = await prepare(h, port);
    verified(await port.authenticateBlobUpload(b.token)); held.secretKey.set(h.s.fx.devices.dadPhone.secretKey);
    expect(await port.authenticateBlobUpload(b.token)).toEqual(refused('auth-unavailable'));
    expect(held.secretKey).toEqual(h.s.fx.devices.dadPhone.secretKey); held.secretKey.set(before);
  });

  it.each(['unknown', 'wrong-person', 'cut', 'past-cut', 'conflict', 'removed'] as const)('requires current live actual device/member authority (%s)', async (change) => {
    const h = await harness(), port = h.port(), a = await prepare(h, port); verified(await port.authenticateBlobUpload(a.token));
    const original = h.f.snapshot()!, devices = new Map(original.ledger.devices), conflicts = new Set(original.ledger.conflicts);
    const binding = devices.get(h.device.pubkey)!;
    if (change === 'unknown') devices.delete(h.device.pubkey);
    if (change === 'wrong-person') devices.set(h.device.pubkey, { ...binding, person: h.s.fx.people.dad.pubkey });
    if (change === 'cut') devices.set(h.device.pubkey, { ...binding, cut: 'closed' });
    if (change === 'past-cut') devices.set(h.device.pubkey, { ...binding, cuts: [{ cut: 'closed', by: 'device' }] });
    if (change === 'conflict') conflicts.add(h.device.pubkey);
    const record = change === 'removed' ? { ...original.ledger.record, guardians: original.ledger.record.guardians.filter((p) => p.pubkey !== h.person) } : original.ledger.record;
    h.setSnapshot({ ...original, ledger: { ...original.ledger, devices, conflicts, record } });
    expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('unbound-device'));
  });

  it.each(['queue-missing', 'queue-base', 'blob-missing', 'blob-barred', 'reference-missing', 'source-barred'] as const)('reloads current positive source/held/barrier proof (%s)', async (change) => {
    const h = await harness(), port = h.port(), a = await prepare(h, port); verified(await port.authenticateBlobUpload(a.token));
    const row = (await h.store.outbox()).find((value) => value.type === 'blob')!;
    if (change === 'queue-missing') await h.store.commit({ outbox: { del: [row.id] } });
    if (change === 'queue-base') await h.store.commit({ outbox: { put: [{ ...row, createdAt: row.createdAt + 1 }] } });
    if (change === 'blob-missing') await h.store.commit({ blobs: { del: [h.media.sha256Hex] } });
    if (change === 'blob-barred') await h.store.commit({ deleted: { put: [{ id: h.media.sha256Hex, type: 'blob', author: null, c: null, at: NOW }] } });
    if (change === 'reference-missing') await h.store.commit({ events: { del: [h.event.id] } });
    if (change === 'source-barred') await h.store.commit({ deleted: { put: [{ id: h.event.id, type: 'event', author: h.event.pubkey, c: 1, at: NOW }] } });
    expect(await port.authenticateBlobUpload(a.token)).toEqual(refused(change.startsWith('queue-') ? 'stale-attempt' : 'not-uploadable'));
  });

  it('preserves receipt-only queue changes and unknown future properties, and keeps typed event barriers separate', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port), rows = await h.store.outbox(), row = rows.find((value) => value.type === 'blob')!;
    const changed = { ...row, relays: { [OTHER]: { state: 'ok' as const, attempts: 4, nextAt: null } }, future: { nested: ['preserve'] } };
    await h.store.commit({ outbox: { put: [changed] }, deleted: { put: [{ id: h.media.sha256Hex, type: 'event', author: null, c: null, at: NOW }] } });
    verified(await port.authenticateBlobUpload(a.token)); expect((await h.store.outbox()).find((value) => value.id === row.id)).toEqual(changed);
  });

  it.each(['readAll', 'deletedRows', 'blobMetadata'] as const)('pins exact Snapshot identity across %s, including same-head replacement', async (stage) => {
    const h = await harness(), gate = deferred(), entered = deferred(); let block = false;
    const originalRead = h.store[stage].bind(h.store);
    const spy = vi.spyOn(h.store, stage).mockImplementation((async (...args: never[]) => {
      if (block) { block = false; entered.resolve(); await gate.promise; }
      return (originalRead as (...values: never[]) => unknown)(...args);
    }) as never);
    const port = h.port(), a = await prepare(h, port); block = true;
    const reads = [vi.spyOn(h.store, 'readAll'), vi.spyOn(h.store, 'deletedRows'), vi.spyOn(h.store, 'blobMetadata')];
    const pending = port.authenticateBlobUpload(a.token); await entered.promise;
    const dispatched = reads.map((read) => read.mock.calls.length);
    const original = h.f.snapshot()!; h.setSnapshot({ ...original }); gate.resolve();
    expect(await pending).toEqual(refused('stale-attempt')); expect(cryptoControl.signs).toBe(0); expect(spy.mock.calls.length).toBeGreaterThan(1);
    expect(reads.map((read) => read.mock.calls.length)).toEqual(dispatched);
  });

  it('rechecks callback-bearing configuration immediately before starting each Store read', async () => {
    const h = await harness(); let calls = 0, armed = false;
    const codec: EndpointCodec = { ...browserEndpointCodec, normalize(storage) {
      const result = browserEndpointCodec.normalize(storage);
      // Auth checks before lock, at lock entry, after keypair, at loader entry, then calculates loader configuration.
      if (armed && ++calls === 5) h.setSnapshot({ ...h.f.snapshot()! });
      return result;
    } };
    const port = h.port({ codec }), a = await prepare(h, port), read = vi.spyOn(h.store, 'readAll'); armed = true;
    expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('stale-attempt'));
    expect(calls).toBeGreaterThanOrEqual(5); expect(read).not.toHaveBeenCalled(); expect(cryptoControl.signs).toBe(0);
  });

  it.each([
    ['readAll', 'release'], ['deletedRows', 'abort'], ['blobMetadata', 'invalidate'], ['readAll', 'complete'], ['blobMetadata', 'close'], ['deletedRows', 'reset'],
  ] as const)('promptly stops %s on %s and releases the auth writer lock before the opaque read settles', async (stage, action) => {
    const h = await harness(), gate = deferred(), entered = deferred(); let block = false, lateReads = 0;
    const originalRead = h.store[stage].bind(h.store);
    vi.spyOn(h.store, stage).mockImplementation((async (...args: never[]) => {
      if (block) { block = false; entered.resolve(); await gate.promise; lateReads++; }
      return (originalRead as (...values: never[]) => unknown)(...args);
    }) as never);
    const port = h.port(), a = await prepare(h, port), caller = new AbortController(); block = true;
    const reads = [vi.spyOn(h.store, 'readAll'), vi.spyOn(h.store, 'deletedRows'), vi.spyOn(h.store, 'blobMetadata')];
    const pending = port.authenticateBlobUpload(a.token, caller.signal); await entered.promise;
    let retirement: Promise<unknown> = Promise.resolve();
    if (action === 'release') port.release(a.token);
    if (action === 'abort') caller.abort();
    if (action === 'invalidate') port.invalidate();
    if (action === 'complete') retirement = port.complete(a.token, { kind: 'accepted' });
    if (action === 'close') { h.setAlive(false); port.invalidate(); }
    if (action === 'reset') retirement = port.reset({ kind: 'connected', endpoint: MEDIA, connectionId: 'new-connection' });
    expect(await pending).toEqual(refused(action === 'abort' ? 'cancelled' : action === 'close' ? 'closed' : 'stale-attempt'));
    // This lock must be available while the original read is still blocked. Existing ACK/reset transactions may settle normally.
    await retirement; expect(await h.locked(async () => 'released')).toBe('released'); expect(lateReads).toBe(0); expect(cryptoControl.signs).toBe(0);
    const dispatched = reads.map((read) => read.mock.calls.length);
    gate.resolve(); await h.locked(async () => {});
    expect(reads.map((read) => read.mock.calls.length)).toEqual(dispatched); expect(cryptoControl.signs).toBe(0);
    if (action === 'abort') verified(await port.authenticateBlobUpload(a.token));
    else expect(await port.authenticateBlobUpload(a.token)).toEqual(refused(action === 'close' ? 'closed' : 'invalid-token'));
  });

  it.each(['abort', 'release', 'close'] as const)('cancels queued auth before lock acquisition (%s) without later reads or signing', async (action) => {
    const h = await harness(), port = h.port(), a = await prepare(h, port), entered = deferred(), gate = deferred(), caller = new AbortController();
    const holding = h.locked(async () => { entered.resolve(); await gate.promise; }); await entered.promise;
    const read = vi.spyOn(h.store, 'readAll'), pending = port.authenticateBlobUpload(a.token, caller.signal);
    if (action === 'abort') caller.abort();
    if (action === 'release') port.release(a.token);
    if (action === 'close') { h.setAlive(false); port.invalidate(); }
    expect(await pending).toEqual(refused(action === 'abort' ? 'cancelled' : action === 'release' ? 'stale-attempt' : 'closed'));
    expect(read).not.toHaveBeenCalled(); gate.resolve(); await holding; await h.locked(async () => {});
    expect(read).not.toHaveBeenCalled(); expect(cryptoControl.signs).toBe(0);
  });

  it('caps active calls at four before creating another scope or queuing work, and frees just the cancelled slot', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port), gate = deferred(), entered = deferred();
    const holding = h.locked(async () => { entered.resolve(); await gate.promise; }); await entered.promise;
    const RealAbortController = globalThis.AbortController; let constructions = 0;
    vi.stubGlobal('AbortController', class extends RealAbortController { constructor() { super(); constructions++; } });
    const callers = Array.from({ length: 4 }, () => new RealAbortController());
    const pending = callers.map((caller) => port.authenticateBlobUpload(a.token, caller.signal));
    expect(constructions).toBe(4); expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('auth-unavailable')); expect(constructions).toBe(4);
    callers[0]!.abort(); expect(await pending[0]).toEqual(refused('cancelled'));
    const replacement = port.authenticateBlobUpload(a.token); expect(constructions).toBe(5);
    port.release(a.token); expect(await Promise.all(pending.slice(1))).toEqual(Array(3).fill(refused('stale-attempt')));
    expect(await replacement).toEqual(refused('stale-attempt')); gate.resolve(); await holding; expect(cryptoControl.signs).toBe(0);
  });

  it('counts admission before invoking reentrant caller signal registration', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port), gate = deferred(), entered = deferred();
    const holding = h.locked(async () => { entered.resolve(); await gate.promise; }); await entered.promise;
    const children: Promise<BlobUploadAuthResult>[] = []; let registrations = 0;
    const signal = { aborted: false, addEventListener() { registrations++; children.push(port.authenticateBlobUpload(a.token, signal as unknown as AbortSignal)); }, removeEventListener() {} };
    const first = port.authenticateBlobUpload(a.token, signal as unknown as AbortSignal);
    expect(registrations).toBe(4); expect(children).toHaveLength(4); expect(await children[0]).toEqual(refused('auth-unavailable'));
    port.invalidate(); expect(await first).toEqual(refused('stale-attempt'));
    expect(await Promise.all(children.slice(1))).toEqual(Array(3).fill(refused('stale-attempt'))); gate.resolve(); await holding;
  });

  it.each(['aborted-getter', 'missing-listener', 'throwing-add'] as const)('totally refuses malformed signal %s and frees the admitted slot', async (kind) => {
    const h = await harness(), port = h.port(), a = await prepare(h, port);
    const signal = kind === 'aborted-getter' ? Object.defineProperty({}, 'aborted', { get() { throw new Error('getter'); } })
      : kind === 'missing-listener' ? { aborted: false }
        : { aborted: false, addEventListener() { throw new Error('add'); }, removeEventListener() { throw new Error('remove'); } };
    expect(await port.authenticateBlobUpload(a.token, signal as AbortSignal)).toEqual(refused('invalid-signal'));
    verified(await port.authenticateBlobUpload(a.token));
  });

  it('isolates throwing signal detach from successful output and future live callers', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port);
    const signal = { aborted: false, addEventListener() {}, removeEventListener() { throw new Error('remove'); } } as unknown as AbortSignal;
    const first = await port.authenticateBlobUpload(a.token, signal); verified(first);
    expect(await port.authenticateBlobUpload(a.token)).toEqual(first);
    expect(await port.complete(a.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
  });

  it('removes every affected token before any scope cancellation can reenter', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port), b = await prepare(h, port, OTHER), gate = deferred(), entered = deferred();
    const holding = h.locked(async () => { entered.resolve(); await gate.promise; }); await entered.promise;
    const pa = port.authenticateBlobUpload(a.token), pb = port.authenticateBlobUpload(b.token), observed: Promise<BlobUploadAuthResult>[] = [];
    const cancel = OpeningScope.prototype.cancel; let armed = true;
    vi.spyOn(OpeningScope.prototype, 'cancel').mockImplementation(function (this: OpeningScope) {
      if (armed) { armed = false; observed.push(port.authenticateBlobUpload(a.token), port.authenticateBlobUpload(b.token)); }
      cancel.call(this);
    });
    port.invalidate(); expect(await Promise.all(observed)).toEqual([refused('invalid-token'), refused('invalid-token')]);
    expect(await Promise.all([pa, pb])).toEqual([refused('stale-attempt'), refused('stale-attempt')]); gate.resolve(); await holding;
  });

  it('resets only tokens for the matching endpoint', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port), b = await prepare(h, port, OTHER);
    const credential = await port.authenticateBlobUpload(b.token); verified(credential);
    await port.reset({ kind: 'connected', endpoint: MEDIA, connectionId: 'new-connection' }); expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('invalid-token'));
    expect(await port.authenticateBlobUpload(b.token)).toEqual(credential);
  });

  it('keeps real facade close prompt during an auth read and observes the late read without later signing', async () => {
    const h = await harness(), a = await prepare(h), entered = deferred(), gate = deferred(), read = h.store.readAll.bind(h.store); let blocked = true;
    vi.spyOn(h.store, 'readAll').mockImplementation(async () => { if (blocked) { blocked = false; entered.resolve(); await gate.promise; } return read(); });
    const pending = h.f.authenticateBlobUpload(a.token); await entered.promise;
    const close = h.f.close(); expect(await pending).toEqual(refused('closed')); await close;
    gate.resolve(); expect(cryptoControl.signs).toBe(0);
  });

  it('does not invoke caller-owned aborted getters after signal wiring or final signing guards', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port); let armed = false, lateReads = 0, reads = 0;
    const signal = { get aborted() { reads++; if (armed) { lateReads++; h.setDecision('unknown'); } return false; }, addEventListener() {}, removeEventListener() {} } as unknown as AbortSignal;
    cryptoControl.afterSign = () => { armed = true; };
    verified(await port.authenticateBlobUpload(a.token, signal)); expect(reads).toBe(2); expect(lateReads).toBe(0);
    cryptoControl.afterSign = undefined; verified(await port.authenticateBlobUpload(a.token)); expect(cryptoControl.signs).toBe(1);
  });

  it('rechecks current consent after the caller signal wiring invokes a changing getter', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port); let reads = 0;
    const signal = { get aborted() { if (++reads === 2) h.setDecision('unknown', true); return false; }, addEventListener() {}, removeEventListener() {} } as unknown as AbortSignal;
    const read = vi.spyOn(h.store, 'readAll');
    expect(await port.authenticateBlobUpload(a.token, signal)).toEqual(refused('stale-attempt')); expect(read).not.toHaveBeenCalled();
  });

  it('refuses already-aborted callers, missing family, writer loss and closed sessions before reading', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port), caller = new AbortController(), read = vi.spyOn(h.store, 'readAll');
    caller.abort(); expect(await port.authenticateBlobUpload(a.token, caller.signal)).toEqual(refused('cancelled'));
    h.setWritable(false); expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('not-writer')); h.setWritable(true);
    h.setSnapshot(null); expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('stale-attempt')); h.setSnapshot(h.f.snapshot());
    h.setAlive(false); expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('closed')); expect(read).not.toHaveBeenCalled();
  });

  it('refuses mode3 and an authenticated record that removed the media target', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port);
    await h.changeStorage({ mode: 3, relay: RELAY, media: MEDIA, self: h.device.pubkey });
    expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('stale-attempt'));
    await h.changeStorage({ mode: 2, relays: [RELAY], media: [MEDIA, OTHER] });
    port.release(a.token); const b = await prepare(h, port); await h.changeStorage({ mode: 2, relays: [RELAY], media: [OTHER] });
    expect(await port.authenticateBlobUpload(b.token)).toEqual(refused('stale-attempt'));
  });

  it('accepts a live self-bound device without requiring an identity-directory listing', async () => {
    const h = await harness(), previous = h.f.snapshot()!.ledger.record;
    const raw = JSON.parse(h.s.fx.recordEvents[1]!.content) as { devices: Record<string, string[]> };
    delete raw.devices[h.person];
    const next = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...raw, version: previous.version + 1,
      storage: { mode: 2, relays: [RELAY], media: [MEDIA, OTHER] } }) });
    // This is a genuine accepted signed record, not a projected role claim.
    const records = [...h.s.fx.recordEvents, h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(h.s.fx.recordEvents[1]!.content) as object,
      version: 3, storage: { mode: 2, relays: [RELAY], media: [MEDIA, OTHER] } }) }), next];
    await h.f.setFamily({ anchor: h.person, familyId: h.s.fx.familyId, records });
    expect(h.f.snapshot()!.ledger.record.eventId).toBe(next.id);
    expect(h.f.snapshot()!.ledger.record.devices?.[h.person]).toBeUndefined();
    const a = await prepare(h); verified(await h.f.authenticateBlobUpload(a.token));
  });

  it.each(['readAll', 'deletedRows', 'blobMetadata'] as const)('bounds %s storage errors without consuming or terminally marking the token', async (stage) => {
    const h = await harness(), port = h.port(), a = await prepare(h, port), read = h.store[stage].bind(h.store); let fail = true;
    vi.spyOn(h.store, stage).mockImplementation((async (...args: never[]) => {
      if (fail) throw new Error('sensitive source/endpoint/policy bytes must not escape');
      return (read as (...values: never[]) => unknown)(...args);
    }) as never);
    expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('storage-error')); expect(cryptoControl.signs).toBe(0);
    fail = false; verified(await port.authenticateBlobUpload(a.token)); expect(cryptoControl.signs).toBe(1);
  });

  it('does not race an already dispatched ordinary ACK transaction when auth is cancelled', async () => {
    const h = await harness(), port = h.port(), a = await prepare(h, port), gate = deferred(), entered = deferred(), commit = h.store.commit.bind(h.store);
    vi.spyOn(h.store, 'commit').mockImplementation(async (write) => { entered.resolve(); await gate.promise; await commit(write); });
    const ack = port.complete(a.token, { kind: 'accepted' }); await entered.promise;
    expect(await port.authenticateBlobUpload(a.token)).toEqual(refused('invalid-token'));
    let passed = false; const after = h.locked(async () => { passed = true; }); await Promise.resolve(); expect(passed).toBe(false);
    gate.resolve(); expect(await ack).toEqual({ kind: 'applied' }); await after; expect(passed).toBe(true);
  });
});
