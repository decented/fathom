import { afterEach, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex } from '../bytes';
import type { Storage } from '../family/record';
import { readFactTags } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { rootKeyName } from '../keys/keyring';
import { rootFingerprint } from '../keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, SESSION_COMMIT, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { dbName, META, type EventRow, type Store } from '../store/store';
import type { PrepareFactRepairOptions } from './fact-repair-types';
import { createSessionOutbox, type SessionOutboxDeps } from './outbox-session';

const NOW = 1_800_000_000, RELAY = 'wss://repair.fixture.example', OTHER = 'wss://other.fixture.example';
const closing: Fathom[] = [];
afterEach(async () => { for (const release of releases.splice(0)) release(); await turn(); vi.restoreAllMocks(); for (const f of closing.splice(0)) await f.close(); });
const releases: (() => void)[] = [];
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
async function turn() { for (let index = 0; index < 20; index++) await Promise.resolve(); }
async function fixture(options: { storage?: Storage; seed?: (s: ReturnType<typeof scenario>) => void } = {}) {
  const s = scenario(); s.standardFamily(); options.seed?.(s);
  const store = memoryStore(), keyStore = memoryKeyStore(), locks = inProcessLocks();
  for (const vault of Object.values(s.fx.vaults)) await keyStore.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  const previous = s.fx.recordEvents[1]!;
  const record = s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(previous.content) as object, version: 3, storage: options.storage ?? { mode: 2, relays: [RELAY, OTHER], media: [] } }) });
  const events: EventRow[] = s.events.map(event => { const tags = readFactTags(event); return { id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: true, storedAt: NOW }; });
  await store.commit({ events: { put: events }, meta: await sealedMeta(keyStore, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify([...s.fx.recordEvents, record].map(wireJson)) }) });
  const f = await openFathom({ store, keyStore, locks, clock: fixedClock(NOW), rng: insecureSeededRng('fact-repair'), device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey, signer: null, outboxEndpoints: browserEndpointCodec }); closing.push(f);
  expect(f.snapshot()?.ledger.record.eventId).toBe(record.id);
  const saved = await f.save({ vaultOwner: s.fx.people.mum.pubkey, tierName: 'private', content: { type: 'entry', item: 'ac'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Held repair fact' } } });
  expect(saved.ok).toBe(true); if (!saved.ok) throw Error(JSON.stringify(saved));
  const event = saved.event, queue = await f.outbox().read();
  const candidate = { key: { type: 'event' as const, ref: event.id }, endpoint: RELAY, order: { createdAt: NOW, type: 'event' as const, ref: event.id, endpoint: RELAY } };
  const repairOptions: PrepareFactRepairOptions = { expectedRecord: record.id, configurationRevision: queue.configuration.revision, endpoint: RELAY, eventId: event.id };
  const port = (overrides: Partial<SessionOutboxDeps> = {}) => createSessionOutbox({
    store, snapshot: () => f.snapshot(), open: () => f.snapshot() !== null, writable: () => f.writable,
    nowSec: () => NOW, locked: work => locks.withLock(`fathom-write-${dbName(s.fx.devices.mumPhone.pubkey)}`, work),
    subscribe: listener => f.subscribe(listener), codec: browserEndpointCodec,
    uploadAuth: { person: s.fx.people.mum.pubkey, device: s.fx.devices.mumPhone }, ...overrides,
  });
  return { s, store, keyStore, locks, f, event, candidate, options: repairOptions, port, record };
}
it('refuses a closed actual Core before inspecting repair options', async () => {
  const h = await fixture(); await h.f.close(); let reads = 0;
  const options = new Proxy({} as PrepareFactRepairOptions, { get() { reads++; throw Error('retired option'); }, ownKeys() { reads++; throw Error('retired keys'); } });
  expect(await h.f.prepareFactRepair(options)).toEqual({ kind: 'refused', reason: 'closed' }); expect(reads).toBe(0);
});
it('prepares exact held ciphertext for one explicit repair after historical ACK without resetting receipts or changing ordinary sending', async () => {
  const h = await fixture(), port = h.f.outbox();
  const first = await port.prepare(h.candidate, h.options.configurationRevision); expect(first.kind).toBe('ready'); if (first.kind !== 'ready') throw Error('fixture preparation');
  expect(await port.complete(first.attempt.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
  expect(await port.prepare(h.candidate, h.options.configurationRevision)).toEqual({ kind: 'stale' });
  const before = await h.store.readAll(), counter = await h.store.meta(META.counter), blob = vi.spyOn(h.store, 'blob');
  const repaired = await h.f.prepareFactRepair(h.options); expect(repaired.kind).toBe('ready'); if (repaired.kind !== 'ready') throw Error(JSON.stringify(repaired));
  expect(repaired.attempt.payload).toEqual({ kind: 'event', eventId: h.event.id, wire: wireJson(h.event) });
  expect(repaired.attempt.endpoint.id).toBe(RELAY); expect(Object.isFrozen(repaired.attempt)).toBe(true);
  expect(await h.store.readAll()).toEqual(before); expect(await h.store.meta(META.counter)).toBe(counter); expect(blob).not.toHaveBeenCalled();
  port.release(repaired.attempt.token); expect(await port.prepare(h.candidate, h.options.configurationRevision)).toEqual({ kind: 'stale' });
});

it.each(['null', 'array', 'inherited', 'lying-keys', 'extra', 'symbol', 'hidden', 'record', 'configuration', 'id', 'endpoint', 'long-endpoint', 'fake-signal', 'prototype-signal'] as const)('rejects invalid %s selectors before actual Store reads', async kind => {
  const h = await fixture(), read = vi.spyOn(h.store, 'readAll');
  let input: unknown = { ...h.options };
  if (kind === 'null') input = null;
  else if (kind === 'array') input = [];
  else if (kind === 'inherited') input = Object.create(h.options);
  else if (kind === 'lying-keys') input = new Proxy(Object.create(h.options), { ownKeys: () => Object.keys(h.options) });
  else if (kind === 'extra') input = { ...h.options, wire: wireJson(h.event) };
  else if (kind === 'symbol') input = { ...h.options, [Symbol('permission')]: true };
  else if (kind === 'hidden') Object.defineProperty(input, 'wire', { value: 'hidden', enumerable: false });
  else if (kind === 'record') input = { ...h.options, expectedRecord: 'not-a-record' };
  else if (kind === 'configuration') input = { ...h.options, configurationRevision: '' };
  else if (kind === 'id') input = { ...h.options, eventId: 'A'.repeat(64) };
  else if (kind === 'endpoint') input = { ...h.options, endpoint: '' };
  else if (kind === 'long-endpoint') input = { ...h.options, endpoint: 'wss://' + 'a'.repeat(4096) };
  else if (kind === 'fake-signal') input = { ...h.options, signal: { aborted: false } };
  else input = { ...h.options, signal: Object.create(AbortSignal.prototype) };
  expect(await h.f.prepareFactRepair(input as PrepareFactRepairOptions)).toEqual({ kind: 'refused', reason: 'invalid-options' }); expect(read).not.toHaveBeenCalled();
});
it.each(['record', 'configuration', 'endpoint'] as const)('pins the caller-selected %s to the actual accepted context before reading', async kind => {
  const h = await fixture(), read = vi.spyOn(h.store, 'readAll');
  const options = { ...h.options, ...(kind === 'record' ? { expectedRecord: 'ef'.repeat(32) } : kind === 'configuration' ? { configurationRevision: 'ef'.repeat(32) } : { endpoint: 'wss://unconfigured.fixture.example' }) };
  expect(await h.f.prepareFactRepair(options)).toEqual({ kind: 'refused', reason: kind === 'record' ? 'stale-record' : kind === 'configuration' ? 'stale-configuration' : 'unconfigured-endpoint' }); expect(read).not.toHaveBeenCalled();
});
it('uses only an own native signal and never invokes an inherited signal getter', async () => {
  const h = await fixture(); let reads = 0;
  const options = Object.assign(Object.create({ get signal() { reads++; throw Error('inherited signal'); } }) as PrepareFactRepairOptions, h.options);
  const answer = await h.f.prepareFactRepair(options); expect(answer.kind).toBe('ready'); expect(reads).toBe(0); if (answer.kind === 'ready') h.f.outbox().release(answer.attempt.token);
});
it('uses the native abort getter without consulting an own aborted override', async () => {
  const h = await fixture(), controller = new AbortController(); let reads = 0;
  Object.defineProperty(controller.signal, 'aborted', { get() { reads++; return false; } }); controller.abort();
  const read = vi.spyOn(h.store, 'readAll');
  expect(await h.f.prepareFactRepair({ ...h.options, signal: controller.signal })).toEqual({ kind: 'refused', reason: 'cancelled' }); expect(reads).toBe(0); expect(read).not.toHaveBeenCalled();
});
it.each(['closed', 'readonly', 'no-family', 'not-member', 'unbound-device'] as const)('refuses actual %s admission before selector getters or Store work', async kind => {
  const h = await fixture(), read = vi.spyOn(h.store, 'readAll');
  const snapshot = h.f.snapshot()!;
  // Negative context: a recognized, matching device binding is insufficient
  // when its person is absent from the current accepted membership projection.
  const departed = { ...snapshot, ledger: { ...snapshot.ledger, record: { ...snapshot.ledger.record,
    guardians: snapshot.ledger.record.guardians.filter(person => person.pubkey !== h.s.fx.people.dad.pubkey) } } };
  const port = h.port(kind === 'closed' ? { open: () => false } : kind === 'readonly' ? { writable: () => false } : kind === 'no-family' ? { snapshot: () => null }
    : kind === 'not-member' ? { snapshot: () => departed, uploadAuth: { person: h.s.fx.people.dad.pubkey, device: h.s.fx.devices.dadPhone } }
    : { uploadAuth: { person: h.s.fx.people.dad.pubkey, device: h.s.fx.devices.mumPhone } });
  let getters = 0; const options = new Proxy({} as PrepareFactRepairOptions, { get() { getters++; throw Error('retired selector'); }, ownKeys() { getters++; throw Error('retired reflection'); } });
  expect(await port.prepareFactRepair(options)).toEqual({ kind: 'refused', reason: kind === 'readonly' ? 'not-writer' : kind }); expect(getters).toBe(0); expect(read).not.toHaveBeenCalled();
});
it.each([1, 3] as const)('refuses actual storage mode %s without inspecting selectors or reading Store', async mode => {
  const h = await fixture({ storage: mode === 1 ? { mode: 1 } : { mode: 3, relay: RELAY, media: 'https://media.fixture.example', self: 'ff'.repeat(32) } });
  const read = vi.spyOn(h.store, 'readAll'); let getters = 0;
  const options = new Proxy({} as PrepareFactRepairOptions, { get() { getters++; throw Error('inert selector'); }, ownKeys() { getters++; throw Error('inert keys'); } });
  expect(await h.f.prepareFactRepair(options)).toEqual({ kind: 'refused', reason: 'not-mode2' }); expect(getters).toBe(0); expect(read).not.toHaveBeenCalled();
});
it('reserves the actual preparation slot before reflection and refuses reentrant selectors without touching them', async () => {
  const h = await fixture(), port = h.port(); let reads = 0;
  const forbidden = new Proxy({} as PrepareFactRepairOptions, { get() { reads++; throw Error('nested selector'); }, ownKeys() { reads++; throw Error('nested keys'); } });
  let nested!: ReturnType<typeof port.prepareFactRepair>;
  const options = new Proxy({ ...h.options }, { ownKeys(target) { nested = port.prepareFactRepair(forbidden); return Reflect.ownKeys(target); } });
  const answer = await port.prepareFactRepair(options); expect(await nested).toEqual({ kind: 'refused', reason: 'busy' }); expect(reads).toBe(0); expect(answer.kind).toBe('ready'); if (answer.kind === 'ready') port.release(answer.attempt.token);
});
it.each(['expectedRecord', 'configurationRevision', 'endpoint', 'eventId'] as const)('stops after %s retires the actual generation instead of inspecting later selectors', async field => {
  const h = await fixture(), port = h.port(), read = vi.spyOn(h.store, 'readAll'), seen: string[] = [];
  const options = new Proxy({ ...h.options }, { get(target, key) { if (typeof key === 'string') seen.push(key); if (key === field) port.invalidate(); return Reflect.get(target, key); } });
  expect(await port.prepareFactRepair(options)).toEqual({ kind: 'refused', reason: 'stale-scope' }); expect(seen.at(-1)).toBe(field); expect(read).not.toHaveBeenCalled();
});
it('captures original selectors before the raw read, ignoring later caller mutation', async () => {
  const h = await fixture(), gate = deferred<void>(), entered = deferred<void>(); releases.push(() => gate.resolve());
  const store: Store = new Proxy(h.store, { get(target, key) { if (key === 'readAll') return async () => { entered.resolve(); await gate.promise; return target.readAll(); }; return Reflect.get(target, key); } });
  const port = h.port({ store }), options = { ...h.options }, pending = port.prepareFactRepair(options);
  await entered.promise; options.endpoint = OTHER; options.eventId = 'ff'.repeat(32); options.expectedRecord = 'fe'.repeat(32); gate.resolve();
  const answer = await pending; expect(answer.kind).toBe('ready'); if (answer.kind === 'ready') { expect(answer.attempt.payload).toEqual({ kind: 'event', eventId: h.event.id, wire: wireJson(h.event) }); expect(answer.attempt.endpoint.id).toBe(RELAY); port.release(answer.attempt.token); }
});
it('retains admission and the actual writer callback through a cancelled raw read, with no later reads', async () => {
  const h = await fixture(), controller = new AbortController(), gate = deferred<void>(), entered = deferred<void>(); releases.push(() => gate.resolve());
  let barrierReads = 0, metadataReads = 0;
  const store: Store = new Proxy(h.store, { get(target, key) {
    if (key === 'readAll') return async () => { entered.resolve(); await gate.promise; return target.readAll(); };
    if (key === 'deletedRows') return () => { barrierReads++; return target.deletedRows(); };
    if (key === 'blobMetadata') return (ids: readonly string[]) => { metadataReads++; return target.blobMetadata(ids); };
    return Reflect.get(target, key);
  } });
  const port = h.port({ store }); let settled = false;
  const pending = port.prepareFactRepair({ ...h.options, signal: controller.signal }); void pending.then(() => { settled = true; });
  await entered.promise; controller.abort(); await turn(); expect(settled).toBe(false);
  let selectorReads = 0; const forbidden = new Proxy({} as PrepareFactRepairOptions, { get() { selectorReads++; throw Error('busy getter'); }, ownKeys() { selectorReads++; throw Error('busy reflection'); } });
  expect(await port.prepareFactRepair(forbidden)).toEqual({ kind: 'refused', reason: 'busy' }); expect(selectorReads).toBe(0);
  let readerFinished = false; const reader = h.f.outbox().read().then(value => { readerFinished = true; return value; }); await turn(); expect(readerFinished).toBe(false);
  gate.resolve(); expect(await pending).toEqual({ kind: 'refused', reason: 'cancelled' }); await reader;
  expect(barrierReads).toBe(0); expect(metadataReads).toBe(0); expect(readerFinished).toBe(true);
});
it.each(['readAll', 'deletedRows', 'blobMetadata'] as const)('rechecks retirement after the actual %s getter before dispatch', async name => {
  const h = await fixture(); let dispatched = 0, port!: ReturnType<typeof h.port>;
  const store: Store = new Proxy(h.store, { get(target, key) {
    if (key === name) { port.invalidate(); const method = Reflect.get(target, key) as (...args: unknown[]) => unknown; return (...args: unknown[]) => { dispatched++; return method.apply(target, args); }; }
    return Reflect.get(target, key);
  } }); port = h.port({ store });
  expect(await port.prepareFactRepair(h.options)).toEqual({ kind: 'refused', reason: 'stale-scope' }); expect(dispatched).toBe(0);
});
it('retires a queued cut after a real same-record Core snapshot replacement before any raw repair read', async () => {
  const h = await fixture(), gate = deferred<void>(), entered = deferred<void>(); releases.push(() => gate.resolve());
  const read = vi.spyOn(h.store, 'readAll');
  const port = h.port({ locked: async work => { entered.resolve(); await gate.promise; return h.locks.withLock(`fathom-write-${dbName(h.s.fx.devices.mumPhone.pubkey)}`, work); } });
  const pending = port.prepareFactRepair(h.options); await entered.promise;
  const saved = await h.f.save({ vaultOwner: h.s.fx.people.mum.pubkey, tierName: 'private', content: { type: 'entry', item: 'ad'.repeat(16), op: 'create', set: { date: '2026-01-02', mode: 'write', text: 'New same-record fact' } } }); expect(saved.ok).toBe(true);
  expect(h.f.snapshot()!.ledger.record.eventId).toBe(h.options.expectedRecord); const before = read.mock.calls.length;
  gate.resolve(); expect(await pending).toEqual({ kind: 'refused', reason: 'stale-scope' }); expect(read).toHaveBeenCalledTimes(before);
});
it('releases an actual token created immediately before cancellation without leaving the ordinary lane busy', async () => {
  const h = await fixture(), controller = new AbortController(); let retire = true;
  const port = h.port({ locked: async work => { const result = await h.locks.withLock(`fathom-write-${dbName(h.s.fx.devices.mumPhone.pubkey)}`, work); if (retire) { retire = false; controller.abort(); } return result; } });
  expect(await port.prepareFactRepair({ ...h.options, signal: controller.signal })).toEqual({ kind: 'refused', reason: 'cancelled' });
  const ordinary = await port.prepare(h.candidate, h.options.configurationRevision); expect(ordinary.kind).toBe('ready'); if (ordinary.kind === 'ready') port.release(ordinary.attempt.token);
  expect((await h.store.outbox()).find(row => row.ref === h.event.id)!.relays).toEqual({});
});
it('shares actual endpoint capacity with ordinary preparation and consumes identity-bound repair tokens once', async () => {
  const h = await fixture(), port = h.port(), ordinary = await port.prepare(h.candidate, h.options.configurationRevision); expect(ordinary.kind).toBe('ready'); if (ordinary.kind !== 'ready') throw Error('fixture token');
  expect(await port.prepareFactRepair(h.options)).toEqual({ kind: 'blocked', reason: 'attempt-in-flight' }); port.release(ordinary.attempt.token);
  const repaired = await port.prepareFactRepair(h.options); expect(repaired.kind).toBe('ready'); if (repaired.kind !== 'ready') throw Error('repair token');
  expect(await port.prepare(h.candidate, h.options.configurationRevision)).toEqual({ kind: 'blocked', reason: 'attempt-in-flight' });
  expect(await port.complete({ ...repaired.attempt.token }, { kind: 'accepted' })).toEqual({ kind: 'ignored' });
  expect(await port.complete(repaired.attempt.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
  expect(await port.complete(repaired.attempt.token, { kind: 'accepted' })).toEqual({ kind: 'ignored' });
});
it('permits a bounded explicit retry without resetting a genuine stored refusal or retry time', async () => {
  const h = await fixture(), port = h.port(); const first = await port.prepare(h.candidate, h.options.configurationRevision); expect(first.kind).toBe('ready'); if (first.kind !== 'ready') throw Error('fixture token');
  await port.complete(first.attempt.token, { kind: 'refused', note: 'fixed fixture refusal' });
  expect(await port.prepare(h.candidate, h.options.configurationRevision)).toEqual({ kind: 'blocked', reason: 'retry-not-due' }); const before = await h.store.outbox();
  const repaired = await port.prepareFactRepair(h.options); expect(repaired.kind).toBe('ready'); expect(await h.store.outbox()).toEqual(before); if (repaired.kind === 'ready') port.release(repaired.attempt.token);
  expect(await port.prepare(h.candidate, h.options.configurationRevision)).toEqual({ kind: 'blocked', reason: 'retry-not-due' });
});
it('keeps other configured target receipts when the actual repair ACK commits', async () => {
  const h = await fixture(), port = h.port();
  const repair = await port.prepareFactRepair(h.options); expect(repair.kind).toBe('ready'); if (repair.kind !== 'ready') throw Error('repair token');
  const other = await port.prepare({ ...h.candidate, endpoint: OTHER }, h.options.configurationRevision); expect(other.kind).toBe('ready'); if (other.kind !== 'ready') throw Error('other token');
  expect(await port.complete(other.attempt.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
  expect(await port.complete(repair.attempt.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
  const row = (await h.store.outbox()).find(value => value.ref === h.event.id)!; expect(row.relays[RELAY]?.state).toBe('ok'); expect(row.relays[OTHER]?.state).toBe('ok');
});
it.each(['event', 'blob'] as const)('uses the actual typed %s barrier without confusing namespaces', async type => {
  const h = await fixture(); await h.f[SESSION_COMMIT]({ deleted: { put: [{ id: h.event.id, type, author: type === 'event' ? h.event.pubkey : null, c: type === 'event' ? 1 : null, at: NOW }] } });
  const answer = await h.f.prepareFactRepair(h.options); expect(answer.kind).toBe(type === 'event' ? 'blocked' : 'ready'); if (answer.kind === 'blocked') expect(answer.reason).toBe('barred'); if (answer.kind === 'ready') h.f.outbox().release(answer.attempt.token);
});
it('never resurrects an erased payload or queue from a late repair acknowledgement', async () => {
  const h = await fixture(), port = h.f.outbox(), answer = await h.f.prepareFactRepair(h.options); expect(answer.kind).toBe('ready'); if (answer.kind !== 'ready') throw Error('repair token');
  await h.f[SESSION_COMMIT]({ events: { del: [h.event.id] }, outbox: { del: ['event:' + h.event.id] }, deleted: { put: [{ id: h.event.id, type: 'event', author: h.event.pubkey, c: 1, at: NOW }] } });
  expect(await port.complete(answer.attempt.token, { kind: 'accepted' })).toEqual({ kind: 'ignored' });
  expect((await h.store.events()).some(row => row.id === h.event.id)).toBe(false); expect((await h.store.outbox()).some(row => row.ref === h.event.id)).toBe(false);
});
it('refuses a missing queue row without implicitly seeding held history', async () => {
  const h = await fixture(); await h.f[SESSION_COMMIT]({ outbox: { del: ['event:' + h.event.id] } }); const before = await h.store.readAll();
  expect(await h.f.prepareFactRepair(h.options)).toEqual({ kind: 'blocked', reason: 'missing-queue-row' }); expect(await h.store.readAll()).toEqual(before);
});
it('blocks a noncanonical source instead of returning altered ciphertext', async () => {
  const h = await fixture(), row = (await h.store.events()).find(value => value.id === h.event.id)!;
  await h.f[SESSION_COMMIT]({ events: { put: [{ ...row, wire: row.wire + ' ' }] } });
  expect(await h.f.prepareFactRepair(h.options)).toEqual({ kind: 'blocked', reason: 'invalid-source' });
});
it('requires positive item authority even when the raw fact is already accepted by the ledger', async () => {
  let id = ''; const h = await fixture({ seed(s) { id = s.fact('mumPhone', 'mum', 'family', { type: 'adult.nudge', item: 'bd'.repeat(16), op: 'create', set: { text: 'Wrong tier' } }).id; } });
  expect(h.f.snapshot()!.ledger.facts.has(id)).toBe(true); expect(h.f.snapshot()!.model.acceptedFactIds.has(id)).toBe(false);
  await h.f[SESSION_COMMIT]({ outbox: { put: [{ id: 'event:' + id, type: 'event', ref: id, relays: {}, createdAt: NOW }] } });
  expect(await h.f.prepareFactRepair({ ...h.options, eventId: id })).toEqual({ kind: 'blocked', reason: 'not-item-authorized' });
});
it('does not convert creator-dependent missing-create edits into pending publication authority', async () => {
  let id = ''; const h = await fixture({ seed(s) { id = s.fact('samPhone', 'sam', 'own', { type: 'todo', item: 'be'.repeat(16), op: 'edit', set: { title: 'Creator authority has not arrived' } }).id; } });
  expect(h.f.snapshot()!.ledger.facts.has(id)).toBe(true); expect(h.f.snapshot()!.model.acceptedFactIds.has(id)).toBe(false);
  await h.f[SESSION_COMMIT]({ outbox: { put: [{ id: 'event:' + id, type: 'event', ref: id, relays: {}, createdAt: NOW }] } });
  expect(await h.f.prepareFactRepair({ ...h.options, eventId: id })).toEqual({ kind: 'blocked', reason: 'not-item-authorized' });
});
it('prepares a positively authorized pending fact without inventing a create or changing stored data', async () => {
  let id = ''; const h = await fixture({ seed(s) { id = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: 'b7'.repeat(16), op: 'edit', set: { text: 'Authorized before create arrival' } }).id; } });
  expect(h.f.snapshot()!.ledger.facts.has(id)).toBe(true); expect(h.f.snapshot()!.model.acceptedFactIds.has(id)).toBe(false);
  await h.f[SESSION_COMMIT]({ outbox: { put: [{ id: 'event:' + id, type: 'event', ref: id, relays: {}, createdAt: NOW }] } });
  const view = await h.f.outbox().read(); expect(view.rows.find(row => row.row.ref === id)?.source).toEqual({ kind: 'fact', proof: 'valid-pending' });
  const before = await h.store.readAll(), wire = before.events.find(row => row.id === id)!.wire;
  const answer = await h.f.prepareFactRepair({ ...h.options, eventId: id }); expect(answer.kind).toBe('ready');
  if (answer.kind === 'ready') { expect(answer.attempt.payload).toEqual({ kind: 'event', eventId: id, wire }); h.f.outbox().release(answer.attempt.token); }
  expect(await h.store.readAll()).toEqual(before); expect(h.f.snapshot()!.model.acceptedFactIds.has(id)).toBe(false);
});
it('can prepare a positively authorized held fact authored by a different accepted device', async () => {
  let id = ''; const h = await fixture({ seed(s) { id = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: 'bf'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Other device history' } }).id; } });
  expect(h.f.snapshot()!.model.acceptedFactIds.has(id)).toBe(true); await h.f[SESSION_COMMIT]({ outbox: { put: [{ id: 'event:' + id, type: 'event', ref: id, relays: {}, createdAt: NOW }] } });
  const row = (await h.store.events()).find(value => value.id === id)!; const answer = await h.f.prepareFactRepair({ ...h.options, eventId: id }); expect(answer.kind).toBe('ready');
  if (answer.kind === 'ready') { expect(answer.attempt.payload).toEqual({ kind: 'event', eventId: id, wire: row.wire }); h.f.outbox().release(answer.attempt.token); }
});
it('keeps unknown-consent media blocked despite a historical fact acceptance and never reads blob bytes', async () => {
  let id = ''; const h = await fixture({ storage: { mode: 2, relays: [RELAY, OTHER], media: ['https://media.fixture.example'] }, seed(s) {
    id = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: 'ca'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Held photo', media: [{ media_id: 'cb'.repeat(16), type: 'photo', mime: 'image/jpeg', size: 4, sha256: 'cd'.repeat(32), key: 'ce'.repeat(32) }] } }).id;
  } });
  expect(h.f.snapshot()!.model.acceptedFactIds.has(id)).toBe(true);
  await h.f[SESSION_COMMIT]({ outbox: { put: [{ id: 'event:' + id, type: 'event', ref: id, relays: { [RELAY]: { state: 'ok', attempts: 0, nextAt: null } }, createdAt: NOW }] } });
  const blob = vi.spyOn(h.store, 'blob'), before = await h.store.outbox();
  expect(await h.f.prepareFactRepair({ ...h.options, eventId: id })).toEqual({ kind: 'blocked', reason: 'media-not-ready' }); expect(blob).not.toHaveBeenCalled(); expect(await h.store.outbox()).toEqual(before);
});
it('reports exact falsy raw read failure only after drain and permits a fresh local preparation', async () => {
  const h = await fixture(), onError = vi.fn(); let first = true;
  const store: Store = new Proxy(h.store, { get(target, key) { if (key === 'readAll') return async () => { if (first) { first = false; throw false; } return target.readAll(); }; return Reflect.get(target, key); } });
  const port = h.port({ store, onError }); expect(await port.prepareFactRepair(h.options)).toEqual({ kind: 'refused', reason: 'storage-error' }); expect(onError).toHaveBeenCalledExactlyOnceWith(false);
  const answer = await port.prepareFactRepair(h.options); expect(answer.kind).toBe('ready'); if (answer.kind === 'ready') port.release(answer.attempt.token);
});
it('keeps historical alias acceptance sticky while explicit repair targets the actual canonical relay', async () => {
  const alias = 'wss://REPAIR.FIXTURE.EXAMPLE:443/', h = await fixture({ storage: { mode: 2, relays: [alias, OTHER], media: [] } });
  const row = (await h.store.outbox()).find(value => value.ref === h.event.id)!;
  await h.f[SESSION_COMMIT]({ outbox: { put: [{ ...row, relays: { [alias]: { state: 'ok', attempts: 0, nextAt: null } } }] } });
  const port = h.f.outbox(), before = await h.store.outbox();
  expect(await port.prepare(h.candidate, h.options.configurationRevision)).toEqual({ kind: 'stale' });
  expect(await h.f.prepareFactRepair({ ...h.options, endpoint: alias })).toEqual({ kind: 'refused', reason: 'unconfigured-endpoint' });
  const answer = await h.f.prepareFactRepair(h.options); expect(answer.kind).toBe('ready');
  if (answer.kind === 'ready') { expect(answer.attempt.endpoint).toEqual({ id: RELAY, url: RELAY, aliases: [alias] }); port.release(answer.attempt.token); }
  expect(await h.store.outbox()).toEqual(before); expect(await port.prepare(h.candidate, h.options.configurationRevision)).toEqual({ kind: 'stale' });
});
it('keeps bare gift wraps outside this fact-only preparation capability', async () => {
  const h = await fixture(), wrap = h.s.fx.signAs('mum', { kind: 1059, created_at: NOW, tags: [], content: 'Opaque held fixture wrap' });
  await h.f[SESSION_COMMIT]({ events: { put: [{ id: wrap.id, wire: wireJson(wrap), kind: wrap.kind, author: wrap.pubkey, v: null, c: null, authored: false, storedAt: NOW }] },
    outbox: { put: [{ id: 'event:' + wrap.id, type: 'event', ref: wrap.id, relays: {}, createdAt: NOW }] } });
  expect(await h.f.prepareFactRepair({ ...h.options, eventId: wrap.id })).toEqual({ kind: 'blocked', reason: 'unknown-wrap-provenance' });
});
it('pins the actual endpoint generation while a captured repair waits for its writer callback', async () => {
  const h = await fixture(), entered = deferred<void>(), gate = deferred<void>(); releases.push(() => gate.resolve()); let first = true;
  const port = h.port({ locked: async work => {
    if (first) { first = false; entered.resolve(); await gate.promise; }
    return h.locks.withLock(`fathom-write-${dbName(h.s.fx.devices.mumPhone.pubkey)}`, work);
  } });
  const pending = port.prepareFactRepair(h.options); await entered.promise;
  await port.reset({ kind: 'connected', endpoint: RELAY, connectionId: 'repair-fixture-new-connection' });
  const read = vi.spyOn(h.store, 'readAll'); gate.resolve(); const answer = await pending;
  if (answer.kind === 'ready') port.release(answer.attempt.token);
  expect(answer).toEqual({ kind: 'refused', reason: 'stale-scope' }); expect(read).not.toHaveBeenCalled();
});
it('refuses an invalid configured relay before any raw repair inventory read', async () => {
  const h = await fixture({ storage: { mode: 2, relays: [RELAY, 'wss://fixture:password@invalid.fixture.example'], media: [] } });
  const read = vi.spyOn(h.store, 'readAll');
  expect(await h.f.prepareFactRepair(h.options)).toEqual({ kind: 'refused', reason: 'invalid-configuration' }); expect(read).not.toHaveBeenCalled();
});
