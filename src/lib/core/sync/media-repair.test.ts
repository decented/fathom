import { sha256 } from '@noble/hashes/sha2.js';
import { afterEach, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex, toHex } from '../bytes';
import { readFactTags } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { rootKeyName } from '../keys/keyring';
import { rootFingerprint } from '../keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { dbName, META, type Store } from '../store/store';
import type { PrepareMediaRepairOptions } from './media-repair-types';
import type { PrepareFactRepairOptions } from './fact-repair-types';
import { createSessionOutbox, type OutboxMediaPolicy, type SessionOutboxDeps } from './outbox-session';
import { MAX_UPLOAD_CIPHERTEXT_BYTES, MIN_UPLOAD_CIPHERTEXT_BYTES } from './upload-limits';

const NOW = 1_800_000_000, RELAY = 'wss://repair.fixture.example', MEDIA = 'https://media.fixture.example';
const closing: Fathom[] = [];
const releases: (() => void)[] = [];
afterEach(async () => { for (const release of releases.splice(0)) release(); vi.restoreAllMocks(); for (const f of closing.splice(0)) await f.close(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
async function turn() { for (let i = 0; i < 80; i++) await Promise.resolve(); }
async function fixture() {
  const s = scenario(); s.standardFamily();
  const store = memoryStore(), keyStore = memoryKeyStore(), locks = inProcessLocks();
  for (const vault of Object.values(s.fx.vaults)) await keyStore.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  const record = s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(s.fx.recordEvents.at(-1)!.content),
    version: 3, storage: { mode: 2, relays: [RELAY], media: [MEDIA] } }) });
  await store.commit({ events: { put: s.events.map(event => { const tags = readFactTags(event)!; return { id: event.id, wire: wireJson(event), kind: event.kind,
    author: event.pubkey, v: tags.tierId, c: tags.counter, authored: true, storedAt: NOW }; }) },
    meta: await sealedMeta(keyStore, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify([...s.fx.recordEvents, record].map(wireJson)) }) });
  let choice: ReturnType<OutboxMediaPolicy['decide']> = 'upload', policyRevision = 0;
  const policy: OutboxMediaPolicy = { revision: () => 'actual-controlled-choice-' + policyRevision, decide: () => choice };
  const f = await openFathom({ store, keyStore, locks, clock: fixedClock(NOW), rng: insecureSeededRng('media-repair'), device: s.fx.devices.mumPhone,
    person: s.fx.people.mum.pubkey, signer: null, outboxEndpoints: browserEndpointCodec, outboxMediaPolicy: policy }); closing.push(f);
  const bytes = new Uint8Array(32).fill(83), hash = toHex(sha256(bytes));
  const saved = await f.save({ vaultOwner: s.fx.people.mum.pubkey, tierName: 'private', content: { type: 'entry', item: 'ad'.repeat(16), op: 'create',
    set: { date: '2026-01-01', mode: 'write', text: 'Real referenced repair ciphertext', media: [{ media_id: 'ab'.repeat(16), type: 'photo', mime: 'image/jpeg',
      size: bytes.length, sha256: hash, key: 'cd'.repeat(32) }] } }, blobs: [{ sha256: hash, bytes }] });
  expect(saved.ok).toBe(true); if (!saved.ok) throw Error(JSON.stringify(saved));
  const queue = await f.outbox().read();
  const candidate = { key: { type: 'blob' as const, ref: hash }, endpoint: MEDIA, order: { createdAt: NOW, type: 'blob' as const, ref: hash, endpoint: MEDIA } };
  const options: PrepareMediaRepairOptions = { expectedRecord: record.id, configurationRevision: queue.configuration.revision, endpoint: MEDIA, sha256: hash };
  const port = (overrides: Partial<SessionOutboxDeps> = {}) => createSessionOutbox({ store, snapshot: () => f.snapshot(), open: () => f.snapshot() !== null,
    writable: () => f.writable, nowSec: () => NOW, locked: work => locks.withLock('fathom-write-' + dbName(s.fx.devices.mumPhone.pubkey), work),
    subscribe: listener => f.subscribe(listener), codec: browserEndpointCodec, mediaPolicy: policy,
    uploadAuth: { person: s.fx.people.mum.pubkey, device: s.fx.devices.mumPhone }, ...overrides });
  const factOptions: PrepareFactRepairOptions = { expectedRecord: record.id, configurationRevision: queue.configuration.revision, endpoint: RELAY, eventId: saved.event.id };
  return { s, store, keyStore, locks, f, bytes, hash, event: saved.event, record, candidate, options, factOptions, port,
    choose(value: typeof choice, bump = true) { choice = value; if (bump) policyRevision++; } };
}
it('prepares an explicit referenced media re-upload after a historical server ACK without resetting receipts or ordinary sending', async () => {
  const h = await fixture(), port = h.f.outbox();
  const first = await port.prepare(h.candidate, h.options.configurationRevision); expect(first.kind).toBe('ready'); if (first.kind !== 'ready') throw Error('fixture blob token');
  expect(await port.complete(first.attempt.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
  expect(await port.prepare(h.candidate, h.options.configurationRevision)).toEqual({ kind: 'stale' });
  const before = await h.store.readAll(), blobBefore = await h.store.blob(h.hash), counter = await h.store.meta(META.counter);
  const repaired = await h.f.prepareMediaRepair(h.options);
  expect(repaired).toMatchObject({ kind: 'ready' });
  if (repaired.kind !== 'ready' || !repaired.attempt) throw Error(JSON.stringify(repaired));
  expect(repaired.attempt.payload).toEqual({ kind: 'blob', sha256: h.hash, bytes: h.bytes });
  expect(repaired.attempt.endpoint.id).toBe(MEDIA);
  expect(await h.store.readAll()).toEqual(before); expect(await h.store.blob(h.hash)).toEqual(blobBefore); expect(await h.store.meta(META.counter)).toBe(counter);
  port.release(repaired.attempt.token); expect(await port.prepare(h.candidate, h.options.configurationRevision)).toEqual({ kind: 'stale' });
});

it.each(['null', 'array', 'inherited', 'lying-keys', 'extra', 'symbol', 'hidden', 'record', 'configuration', 'hash', 'endpoint', 'long-endpoint', 'fake-signal', 'prototype-signal'] as const)('rejects invalid %s media selectors before Store or ciphertext work', async kind => {
  const h = await fixture(), read = vi.spyOn(h.store, 'readAll'), blob = vi.spyOn(h.store, 'blob'); let input: unknown = { ...h.options };
  if (kind === 'null') input = null;
  else if (kind === 'array') input = [];
  else if (kind === 'inherited') input = Object.create(h.options);
  else if (kind === 'lying-keys') input = new Proxy(Object.create(h.options), { ownKeys: () => Object.keys(h.options) });
  else if (kind === 'extra') input = { ...h.options, consent: 'upload' };
  else if (kind === 'symbol') input = { ...h.options, [Symbol('policy')]: 'upload' };
  else if (kind === 'hidden') Object.defineProperty(input, 'bytes', { value: h.bytes, enumerable: false });
  else if (kind === 'record') input = { ...h.options, expectedRecord: 'no' };
  else if (kind === 'configuration') input = { ...h.options, configurationRevision: '' };
  else if (kind === 'hash') input = { ...h.options, sha256: 'A'.repeat(64) };
  else if (kind === 'endpoint') input = { ...h.options, endpoint: '' };
  else if (kind === 'long-endpoint') input = { ...h.options, endpoint: 'https://' + 'a'.repeat(4096) };
  else if (kind === 'fake-signal') input = { ...h.options, signal: { aborted: false } };
  else input = { ...h.options, signal: Object.create(AbortSignal.prototype) };
  expect(await h.f.prepareMediaRepair(input as PrepareMediaRepairOptions)).toEqual({ kind: 'refused', reason: 'invalid-options' }); expect(read).not.toHaveBeenCalled(); expect(blob).not.toHaveBeenCalled();
});
it.each(['record', 'configuration', 'endpoint'] as const)('pins media %s to actual Core context before Store dispatch', async kind => {
  const h = await fixture(), read = vi.spyOn(h.store, 'readAll');
  const options = { ...h.options, ...(kind === 'record' ? { expectedRecord: 'ef'.repeat(32) } : kind === 'configuration' ? { configurationRevision: 'ef'.repeat(32) } : { endpoint: RELAY }) };
  expect(await h.f.prepareMediaRepair(options)).toEqual({ kind: 'refused', reason: kind === 'record' ? 'stale-record' : kind === 'configuration' ? 'stale-configuration' : 'unconfigured-endpoint' }); expect(read).not.toHaveBeenCalled();
});
it.each(['closed', 'not-writer', 'no-family', 'not-member', 'unbound-device', 'not-mode2'] as const)('refuses actual %s before caller reflection', async kind => {
  const h = await fixture(), snapshot = h.f.snapshot()!, read = vi.spyOn(h.store, 'readAll');
  const departed = { ...snapshot, ledger: { ...snapshot.ledger, record: { ...snapshot.ledger.record, guardians: snapshot.ledger.record.guardians.filter(p => p.pubkey !== h.s.fx.people.mum.pubkey) } } };
  const mode1 = { ...snapshot, ledger: { ...snapshot.ledger, record: { ...snapshot.ledger.record, storage: { mode: 1 as const } } } };
  const port = h.port(kind === 'closed' ? { open: () => false } : kind === 'not-writer' ? { writable: () => false } : kind === 'no-family' ? { snapshot: () => null }
    : kind === 'not-member' ? { snapshot: () => departed } : kind === 'unbound-device' ? { uploadAuth: { person: h.s.fx.people.mum.pubkey, device: h.s.fx.devices.dadPhone } } : { snapshot: () => mode1 });
  let getters = 0; const options = new Proxy({} as PrepareMediaRepairOptions, { get() { getters++; throw Error('forbidden selector'); }, ownKeys() { getters++; throw Error('forbidden keys'); } });
  expect(await port.prepareMediaRepair(options)).toEqual({ kind: 'refused', reason: kind }); expect(getters).toBe(0); expect(read).not.toHaveBeenCalled();
});
it('refuses a closed actual Fathom before inspecting caller options', async () => {
  const h = await fixture(); await h.f.close(); let getters = 0;
  const options = new Proxy({} as PrepareMediaRepairOptions, { get() { getters++; throw Error('closed selector'); }, ownKeys() { getters++; throw Error('closed keys'); } });
  expect(await h.f.prepareMediaRepair(options)).toEqual({ kind: 'refused', reason: 'closed' }); expect(getters).toBe(0);
});
it('uses only own native cancellation without invoking caller aborted or inherited signal getters', async () => {
  const h = await fixture(), controller = new AbortController(); let getters = 0;
  const inherited = Object.assign(Object.create({ get signal() { getters++; throw Error('inherited signal'); } }), h.options);
  const accepted = await h.f.prepareMediaRepair(inherited); expect(accepted.kind).toBe('ready'); if (accepted.kind === 'ready') h.f.outbox().release(accepted.attempt.token);
  Object.defineProperty(controller.signal, 'aborted', { get() { getters++; return false; } }); controller.abort(); const read = vi.spyOn(h.store, 'readAll');
  expect(await h.f.prepareMediaRepair({ ...h.options, signal: controller.signal })).toEqual({ kind: 'refused', reason: 'cancelled' }); expect(getters).toBe(0); expect(read).not.toHaveBeenCalled();
});
it.each(['expectedRecord', 'configurationRevision', 'endpoint', 'sha256'] as const)('fences retirement from the %s selector before subsequent dispatch', async field => {
  const h = await fixture(), port = h.port(), read = vi.spyOn(h.store, 'readAll'), seen: string[] = [];
  const options = new Proxy({ ...h.options }, { get(target, key) { if (typeof key === 'string') seen.push(key); if (key === field) port.invalidate(); return Reflect.get(target, key); } });
  expect(await port.prepareMediaRepair(options)).toEqual({ kind: 'refused', reason: 'stale-scope' }); expect(seen.at(-1)).toBe(field); expect(read).not.toHaveBeenCalled();
});
it('shares repair admission with fact preparation before reflective reentry', async () => {
  const h = await fixture(), port = h.port(); let getters = 0; let nested!: ReturnType<typeof port.prepareFactRepair>;
  const forbidden = new Proxy({} as PrepareFactRepairOptions, { get() { getters++; throw Error('nested getter'); }, ownKeys() { getters++; throw Error('nested keys'); } });
  const options = new Proxy({ ...h.options }, { ownKeys(target) { nested = port.prepareFactRepair(forbidden); return Reflect.ownKeys(target); } });
  const actual = await port.prepareMediaRepair(options); expect(actual.kind).toBe('ready'); expect(await nested).toEqual({ kind: 'refused', reason: 'busy' }); expect(getters).toBe(0);
  if (actual.kind === 'ready') port.release(actual.attempt.token);
});
it('keeps ordinary receipts and retry times unchanged during an explicit retry', async () => {
  const h = await fixture(), port = h.f.outbox(), first = await port.prepare(h.candidate, h.options.configurationRevision); expect(first.kind).toBe('ready'); if (first.kind !== 'ready') throw Error('fixture token');
  await port.complete(first.attempt.token, { kind: 'error', code: 'connection' });
  expect(await port.prepare(h.candidate, h.options.configurationRevision)).toEqual({ kind: 'blocked', reason: 'retry-not-due' });
  const before = await h.store.readAll(), blob = await h.store.blob(h.hash), write = vi.spyOn(h.store, 'commit'), keys = vi.spyOn(h.keyStore, 'get');
  const actual = await h.f.prepareMediaRepair(h.options); expect(actual.kind).toBe('ready'); expect(write).not.toHaveBeenCalled(); expect(keys).not.toHaveBeenCalled();
  expect(await h.store.readAll()).toEqual(before); expect(await h.store.blob(h.hash)).toEqual(blob); if (actual.kind === 'ready') port.release(actual.attempt.token);
  expect(await port.prepare(h.candidate, h.options.configurationRevision)).toEqual({ kind: 'blocked', reason: 'retry-not-due' });
});
it.each(['unknown', 'child-media-declined'] as const)('retains actual %s consent refusal even for deliberate media repair', async choice => {
  const h = await fixture(); h.choose(choice, false); const blob = vi.spyOn(h.store, 'blob');
  expect(await h.f.prepareMediaRepair(h.options)).toEqual({ kind: 'blocked', reason: choice === 'unknown' ? 'consent-unknown' : 'device-only-media' }); expect(blob).not.toHaveBeenCalled();
});
it.each(['missing-queue', 'blob-barrier', 'event-barrier', 'missing-bytes', 'unreferenced'] as const)('refuses %s ciphertext without loading a payload', async kind => {
  const h = await fixture(), readAll = h.store.readAll.bind(h.store), deleted = h.store.deletedRows.bind(h.store);
  const store: Store = new Proxy(h.store, { get(target, key) {
    if (key === 'readAll') return async () => { const value = await readAll(); return { ...value,
      ...(kind === 'missing-queue' ? { outbox: value.outbox.filter(row => row.type !== 'blob') } : {}),
      ...(kind === 'missing-bytes' ? { blobHashes: [] } : {}), ...(kind === 'unreferenced' ? { events: value.events.filter(row => row.id !== h.event.id) } : {}) }; };
    if (key === 'deletedRows' && (kind === 'blob-barrier' || kind === 'event-barrier')) return async () => [...await deleted(), { id: kind === 'blob-barrier' ? h.hash : h.event.id, type: kind === 'blob-barrier' ? 'blob' as const : 'event' as const, cause: null, author: null, c: null, at: NOW }];
    return Reflect.get(target, key);
  } }); const port = h.port({ store }), payload = vi.spyOn(h.store, 'blob');
  const actual = await port.prepareMediaRepair(h.options); expect(actual.kind).toBe('blocked'); expect(payload).not.toHaveBeenCalled();
});
it.each(['short', 'oversized', 'wrong-hash', 'wrong-size'] as const)('checks actual %s ciphertext or metadata before publishing a token', async kind => {
  const h = await fixture(), blobRead = h.store.blob.bind(h.store), metadata = h.store.blobMetadata.bind(h.store);
  const store: Store = new Proxy(h.store, { get(target, key) {
    if (key === 'blobMetadata') return async (ids: readonly string[]) => (await metadata(ids)).map(row => ({ ...row, ...(kind === 'short' ? { size: MIN_UPLOAD_CIPHERTEXT_BYTES - 1 } : kind === 'oversized' ? { size: MAX_UPLOAD_CIPHERTEXT_BYTES + 1 } : kind === 'wrong-size' ? { size: 33 } : {}) }));
    if (key === 'blob') return async (hash: string) => { const value = await blobRead(hash); return value && { ...value, bytes: kind === 'wrong-hash' ? new Uint8Array(32).fill(84) : value.bytes }; };
    return Reflect.get(target, key);
  } }); const actual = await h.port({ store }).prepareMediaRepair(h.options);
  expect(actual).toEqual({ kind: 'blocked', reason: kind === 'short' || kind === 'oversized' ? 'invalid-blob-size' : 'invalid-blob' });
});
it('holds both repair kinds and the real writer lock until a cancelled raw blob read physically returns', async () => {
  const h = await fixture(), gate = deferred<void>(), entered = deferred<void>(), controller = new AbortController(), blob = h.store.blob.bind(h.store); releases.push(() => gate.resolve());
  const store: Store = new Proxy(h.store, { get(target, key) { if (key === 'blob') return async (hash: string) => { entered.resolve(); await gate.promise; return blob(hash); }; return Reflect.get(target, key); } });
  const port = h.port({ store }); let done = false; const actual = port.prepareMediaRepair({ ...h.options, signal: controller.signal }); void actual.then(() => { done = true; });
  await entered.promise; controller.abort(); await turn(); expect(done).toBe(false);
  expect(await port.prepareMediaRepair(h.options)).toEqual({ kind: 'refused', reason: 'busy' }); expect(await port.prepareFactRepair(h.factOptions)).toEqual({ kind: 'refused', reason: 'busy' });
  let writerEntered = false; const writer = h.locks.withLock('fathom-write-' + dbName(h.s.fx.devices.mumPhone.pubkey), async () => { writerEntered = true; }); await turn(); expect(writerEntered).toBe(false);
  gate.resolve(); expect(await actual).toEqual({ kind: 'refused', reason: 'cancelled' }); await writer; expect(writerEntered).toBe(true);
  const next = await port.prepareMediaRepair(h.options); expect(next.kind).toBe('ready'); if (next.kind === 'ready') port.release(next.attempt.token);
});
it.each(['readAll', 'deletedRows', 'blobMetadata', 'blob'] as const)('fences the actual %s getter before raw dispatch', async name => {
  const h = await fixture(); let port!: ReturnType<typeof h.port>, dispatched = 0;
  const store: Store = new Proxy(h.store, { get(target, key) {
    if (key === name) { port.invalidate(); const method = Reflect.get(target, key) as (...args: unknown[]) => unknown; return (...args: unknown[]) => { dispatched++; return method.apply(target, args); }; }
    return Reflect.get(target, key);
  } }); port = h.port({ store }); expect(await port.prepareMediaRepair(h.options)).toEqual({ kind: 'refused', reason: 'stale-scope' }); expect(dispatched).toBe(0);
});
it('releases a newly created media token when cancellation arrives as the actual writer lock returns', async () => {
  const h = await fixture(), controller = new AbortController(); let retire = true;
  const port = h.port({ locked: async work => { const value = await h.locks.withLock('fathom-write-' + dbName(h.s.fx.devices.mumPhone.pubkey), work); if (retire) { retire = false; controller.abort(); } return value; } });
  expect(await port.prepareMediaRepair({ ...h.options, signal: controller.signal })).toEqual({ kind: 'refused', reason: 'cancelled' });
  const next = await port.prepare(h.candidate, h.options.configurationRevision); expect(next.kind).toBe('ready'); if (next.kind === 'ready') port.release(next.attempt.token);
});
it('shares actual endpoint capacity and uses the existing exact single-use token completion', async () => {
  const h = await fixture(), port = h.f.outbox(), actual = await h.f.prepareMediaRepair(h.options); expect(actual.kind).toBe('ready'); if (actual.kind !== 'ready') throw Error('media token');
  expect(await port.prepare(h.candidate, h.options.configurationRevision)).toEqual({ kind: 'blocked', reason: 'attempt-in-flight' }); expect(await h.f.prepareMediaRepair(h.options)).toEqual({ kind: 'blocked', reason: 'attempt-in-flight' });
  expect(await port.complete({ ...actual.attempt.token }, { kind: 'accepted' })).toEqual({ kind: 'ignored' });
  expect(await port.complete(actual.attempt.token, { kind: 'accepted' })).toEqual({ kind: 'applied' }); expect(await port.complete(actual.attempt.token, { kind: 'accepted' })).toEqual({ kind: 'ignored' });
});
it('copies ciphertext and retains actual fixed device upload authentication without writes during preparation', async () => {
  const h = await fixture(), before = await h.store.readAll(), write = vi.spyOn(h.store, 'commit'), keys = vi.spyOn(h.keyStore, 'get');
  const actual = await h.f.prepareMediaRepair(h.options); expect(actual.kind).toBe('ready'); expect(write).not.toHaveBeenCalled(); expect(keys).not.toHaveBeenCalled();
  if (actual.kind !== 'ready' || actual.attempt.payload.kind !== 'blob') throw Error('media token');
  actual.attempt.payload.bytes.fill(0); expect((await h.store.blob(h.hash))!.bytes).toEqual(h.bytes);
  const auth = await h.f.authenticateBlobUpload(actual.attempt.token); expect(auth.kind).toBe('signed');
  if (auth.kind === 'signed') { const wire = JSON.parse(auth.eventWire); expect(wire.kind).toBe(24242); expect(wire.pubkey).toBe(h.s.fx.devices.mumPhone.pubkey); expect(wire.tags).toContainEqual(['x', h.hash]); expect(wire.tags).toContainEqual(['server', 'media.fixture.example']); }
  expect(await h.store.readAll()).toEqual(before); h.f.outbox().release(actual.attempt.token);
});
it('fences a returned ciphertext getter that retires the generation before inspecting its bytes', async () => {
  const h = await fixture(), read = h.store.blob.bind(h.store); let port!: ReturnType<typeof h.port>, later = 0;
  const store: Store = new Proxy(h.store, { get(target, key) {
    if (key === 'blob') return async (hash: string) => {
      const value = await read(hash); if (!value) return value;
      const bytes = value.bytes.slice(); Object.defineProperty(bytes, 'byteLength', { get() { later++; return 32; } });
      return { ...value, get bytes() { port.invalidate(); return bytes; } };
    }; return Reflect.get(target, key);
  } }); port = h.port({ store }); expect(await port.prepareMediaRepair(h.options)).toEqual({ kind: 'refused', reason: 'stale-scope' }); expect(later).toBe(0);
});
it('rejects consent revision changes while the actual ciphertext read is held', async () => {
  const h = await fixture(), gate = deferred<void>(), entered = deferred<void>(), read = h.store.blob.bind(h.store); releases.push(() => gate.resolve());
  const store: Store = new Proxy(h.store, { get(target, key) { if (key === 'blob') return async (hash: string) => { entered.resolve(); await gate.promise; return read(hash); }; return Reflect.get(target, key); } });
  const actual = h.port({ store }).prepareMediaRepair(h.options); await entered.promise; h.choose('unknown'); gate.resolve();
  expect(await actual).toEqual({ kind: 'refused', reason: 'stale-configuration' }); expect((await h.store.outbox()).find(row => row.type === 'blob')!.relays).toEqual({});
});
it('independently refuses actual upload authentication after an unversioned consent denial', async () => {
  const h = await fixture(), actual = await h.f.prepareMediaRepair(h.options); expect(actual.kind).toBe('ready'); if (actual.kind !== 'ready') throw Error('media token');
  h.choose('unknown', false); const result = await h.f.authenticateBlobUpload(actual.attempt.token); expect(result).toEqual({ kind: 'unavailable', reason: 'not-uploadable' });
  h.f.outbox().release(actual.attempt.token); expect((await h.store.outbox()).find(row => row.type === 'blob')!.relays).toEqual({});
});
it('keeps event and blob erasure namespaces distinct for an equal hash', async () => {
  const h = await fixture(), deleted = h.store.deletedRows.bind(h.store);
  const store: Store = new Proxy(h.store, { get(target, key) { if (key === 'deletedRows') return async () => [...await deleted(), { id: h.hash, type: 'event' as const, cause: null, author: null, c: null, at: NOW }]; return Reflect.get(target, key); } });
  const port = h.port({ store }), actual = await port.prepareMediaRepair(h.options); expect(actual.kind).toBe('ready'); if (actual.kind === 'ready') port.release(actual.attempt.token);
});
