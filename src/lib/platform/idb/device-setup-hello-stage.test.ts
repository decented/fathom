import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore, IDBTransaction } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { fakeClock, fakeSigner } from '../../../../test/fake-signer';
import { newDeviceKey } from '../../core/events/fact-event';
import { wireJson } from '../../core/events/wire';
import { createMetaVault } from '../../core/keys/meta-seal';
import { OpeningScope } from '../../core/opening';
import { inProcessLocks, insecureSeededRng } from '../../core/ports';
import { dbName, META, outboxKeyOf, type EventRow, type OutboxRow } from '../../core/store/store';
import { captureDeviceSetupChain } from '../../core/sync/device-setup-chain';
import { createDeviceSetupMetadata } from '../../core/sync/device-setup-metadata';
import { buildDeviceSetupHello } from '../../core/sync/device-setup-message';
import { encodeDeviceSetupQr } from '../../core/sync/device-setup-qr';
import { sealDeviceSetupTargetInitial } from '../../core/sync/device-setup-target-pending';
import { memoryDeviceDb } from '../../app/device-db-memory';
import { initializeDeviceSetupTarget, type DeviceSetupTargetPorts } from '../../app/device-setup-target';
import { profileKeyStore } from '../browser/keystore';
import { memoryGraceSlots } from '../browser/keystore-storage';
import { checkAllowAlways } from '../browser/signer';
import { claimDeviceSetupStore, probeDeviceSetupStore } from './device-setup-fresh-store';
import { migrateDeviceSetupTargetSeed } from './device-setup-seed-migration';
import { claimDeviceSetupTargetStore } from './device-setup-target-store';
import { createV1, openIdbStore } from './idb-store';
import { stageDeviceSetupInitialHello } from './device-setup-hello-stage';
const NOW = 1_800_000_000, cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function existing(factory: IDBFactory, device: string) {
  return new Promise<IDBDatabase>((yes, no) => { const open = factory.open(dbName(device)); open.onsuccess = () => yes(open.result); open.onerror = () => no(open.error); });
}
async function snapshot(factory: IDBFactory, device: string) {
  const db = await existing(factory, device);
  try {
    const names = Array.from(db.objectStoreNames), tx = db.transaction(names), rows: Record<string, unknown> = {};
    const done = new Promise<void>((yes, no) => { tx.oncomplete = () => yes(); tx.onabort = () => no(tx.error); });
    for (const name of names) { const values: unknown[] = []; rows[name] = values; const cursor = tx.objectStore(name).openCursor(); cursor.onsuccess = () => { const row = cursor.result; if (row) { values.push([row.key, row.value]); row.continue(); } }; }
    await done; return { version: db.version, names, rows };
  } finally { db.close(); }
}
async function write(h: { factory: IDBFactory; device: string }, store: string, value: unknown, key?: string) {
  const db = await existing(h.factory, h.device);
  try { await new Promise<void>((yes, no) => { const tx = db.transaction(store, 'readwrite'); tx.oncomplete = () => yes(); tx.onabort = () => no(tx.error); if (key === undefined) tx.objectStore(store).put(value); else tx.objectStore(store).put(value, key); }); }
  finally { db.close(); }
}
async function fixture() {
  const f = makeFixtureFamily(), factory = new IDBFactory(), rng = insecureSeededRng('initial-hello-stage'), clock = fakeClock(NOW * 1000), scope = new OpeningScope();
  const target = newDeviceKey(rng), person = f.people.mum.pubkey, profile = 'aa'.repeat(16), reservation = 'bb'.repeat(16), ceremony = 'cc'.repeat(16);
  const chain = captureDeviceSetupChain(f.recordEvents.map(wireJson), person, f.familyId, () => {});
  const qr = encodeDeviceSetupQr({ v: 1, type: 'fathom-adult-device-setup', ...chain.pin, person, device: f.devices.mumPhone.pubkey, code: '44'.repeat(16), issuedAt: NOW, expiresAt: NOW + 600, relays: [] }, () => {});
  const hello = buildDeviceSetupHello({ device: target, recipient: f.devices.mumPhone.pubkey, code: '44'.repeat(16), rng, clock, scope, check() {} });
  const vault = createMetaVault(new Uint8Array(32).fill(9), rng), codec = createDeviceSetupMetadata({ device: target, person, vault, scope, check() {} });
  cleanup.push(() => { scope.cancel(); vault.wipe(); target.secretKey.fill(0); });
  const image = sealDeviceSetupTargetInitial({ input: { profile, reservation, person, device: target.pubkey, ceremony, qr, inner: wireJson(hello.inner), wire: hello.wire, highWater: NOW }, codec, check() {} });
  const db = await claimDeviceSetupStore(factory, target.pubkey, image.meta); db.close(); await migrateDeviceSetupTargetSeed({ factory, device: target.pubkey, version: 1, meta: image.meta, migrated() {}, check() {} });
  const event: EventRow = { id: hello.event.id, wire: hello.wire, kind: 1059, author: hello.event.pubkey, v: null, c: null, authored: false, storedAt: NOW + 5 };
  const queue: OutboxRow = { id: outboxKeyOf({ type: 'event', ref: event.id }), type: 'event', ref: event.id, relays: {}, createdAt: event.storedAt }, staged = vi.fn();
  const meta: Record<string, string> = { ...image.meta, [META.schema]: '3' };
  const input = { factory, device: target.pubkey, event, queue, meta, staged, check() {} };
  return { ...input, f, qr, clock, run: (changes: Partial<Parameters<typeof stageDeviceSetupInitialHello>[0]> = {}) => stageDeviceSetupInitialHello({ ...input, ...changes }) };
}
it('atomically stages the original canonical hello and blocked queue with revision1 and unchanged sealed seed', async () => {
  const h = await fixture(), before = await snapshot(h.factory, h.device); expect(await h.run()).toBe('staged'); expect(h.staged).toHaveBeenCalledTimes(1);
  const after = await snapshot(h.factory, h.device); expect(after.rows.meta).toEqual(before.rows.meta); expect(after.rows.events).toEqual([[h.event.id, h.event]]); expect(after.rows.outbox).toEqual([[h.queue.id, h.queue]]);
  expect(after.rows['fact-meta']).toEqual([[['state', 'revision'], { source: 'state', id: 'revision', value: 1 }]]);
  for (const name of ['parked', 'deleted', 'blobs', 'blob-meta', 'drafts']) expect(after.rows[name]).toEqual([]);
});
it('retries an exact stored pair with its original timestamp and zero native writes', async () => {
  const h = await fixture(); await h.run(); const before = await snapshot(h.factory, h.device), add = vi.spyOn(IDBObjectStore.prototype, 'add'), put = vi.spyOn(IDBObjectStore.prototype, 'put'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
  await h.clock.advance(30_000); expect(await h.run()).toBe('already-staged'); expect(add).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
  expect(await snapshot(h.factory, h.device)).toEqual(before); expect(h.staged).toHaveBeenCalledTimes(2);
});
it('accepts the exact actual initializer-produced staged image without metadata or revision rewriting', async () => {
  const h = await fixture(); vi.stubGlobal('IDBKeyRange', IDBKeyRange); const locks = inProcessLocks(), db = memoryDeviceDb(), grace = memoryGraceSlots(), map = new Map<string, string>(), keys = new Map<string, ReturnType<typeof profileKeyStore>>();
  const strings = { get length() { return map.size; }, key: (i: number) => [...map.keys()][i] ?? null, getItem: (name: string) => map.get(name) ?? null, setItem(name: string, value: string) { map.set(name, value); }, removeItem(name: string) { map.delete(name); } };
  const signer = Object.assign(fakeSigner({ key: h.f.people.mum.key, clock: h.clock }), { close() {} }), scope = new OpeningScope();
  cleanup.push(async () => { scope.cancel(); for (const key of keys.values()) key.lock(); await db.close(); });
  const ports: DeviceSetupTargetPorts = { db, locks, clock: h.clock, rng: insecureSeededRng('actual-initializer-stage'),
    keyStoreFor(profileId) { let value = keys.get(profileId); if (!value) { value = profileKeyStore({ idb: h.factory, locks, grace, strings, profileId, rp: { rpId: 'fathom.test', rpName: 'Fathom' } }); keys.set(profileId, value); } return value; },
    probeStore: device => probeDeviceSetupStore(h.factory, device), claimStore: (device, meta, claimed, check) => claimDeviceSetupTargetStore({ factory: h.factory, device, meta, claimed, check }),
    pairSigner: async () => ({ signer, bunkerUri: 'bunker://' + signer.pubkey }), checkAllowAlways };
  const result = await initializeDeviceSetupTarget(ports, h.qr, { scope, check() {}, onUri() {} }); expect(result).toMatchObject({ kind: 'pending', hello: 'staged', held: null }); if (result.kind !== 'pending') throw Error('fixture initialization failed');
  const row = (await db.profile(result.profile))!, store = await openIdbStore({ factory: h.factory, devicePubkey: row.device }); const meta: Record<string, string> = {};
  try { const page = await store.metaNames('', 33); expect(page.more).toBe(false); for (const name of page.names) { const value = await store.meta(name); if (value === null) throw Error('missing seed'); meta[name] = value; } } finally { await store.close(); }
  const before = await snapshot(h.factory, row.device), events = before.rows.events as [string, EventRow][], queues = before.rows.outbox as [string, OutboxRow][], staged = vi.fn(), put = vi.spyOn(IDBObjectStore.prototype, 'put'), add = vi.spyOn(IDBObjectStore.prototype, 'add');
  expect(await stageDeviceSetupInitialHello({ factory: h.factory, device: row.device, meta, event: events[0]![1], queue: queues[0]![1], staged, check() {} })).toBe('already-staged');
  expect(staged).toHaveBeenCalledTimes(1); expect(put).not.toHaveBeenCalled(); expect(add).not.toHaveBeenCalled(); expect(await snapshot(h.factory, row.device)).toEqual(before);
});

async function pair(h: Awaited<ReturnType<typeof fixture>>, revision = 1) {
  await write(h, 'events', h.event); await write(h, 'outbox', h.queue); await write(h, 'fact-meta', { source: 'state', id: 'revision', value: revision });
}
for (const side of ['event', 'queue'] as const) for (const revision of [0, 1] as const) it(`refuses an incomplete ${side}-only pair at revision${revision} without repairing it`, async () => {
  const h = await fixture(); await write(h, side === 'event' ? 'events' : 'outbox', side === 'event' ? h.event : h.queue); await write(h, 'fact-meta', { source: 'state', id: 'revision', value: revision }); const before = await snapshot(h.factory, h.device);
  await expect(h.run()).rejects.toThrow(); expect(h.staged).not.toHaveBeenCalled(); expect(await snapshot(h.factory, h.device)).toEqual(before);
});
for (const [present, revision] of [[false, 1], [false, 2], [true, 0], [true, 2]] as const) it(`refuses pair=${present} with incompatible revision${revision}`, async () => {
  const h = await fixture(); if (present) await pair(h, revision); else await write(h, 'fact-meta', { source: 'state', id: 'revision', value: revision }); const before = await snapshot(h.factory, h.device);
  await expect(h.run()).rejects.toThrow(); expect(h.staged).not.toHaveBeenCalled(); expect(await snapshot(h.factory, h.device)).toEqual(before);
});
for (const changed of ['authored', 'imported', 'extra', 'timestamp', 'wire'] as const) it(`preserves and refuses a stored hello with changed ${changed}`, async () => {
  const h = await fixture(); await pair(h); const row = { ...h.event, ...(changed === 'authored' ? { authored: true } : changed === 'imported' ? { imported: true } : changed === 'extra' ? { unexpected: true } : changed === 'timestamp' ? { storedAt: h.event.storedAt + 1 } : { wire: h.event.wire + ' ' }) };
  await write(h, 'events', row); const before = await snapshot(h.factory, h.device); await expect(h.run()).rejects.toThrow(); expect(h.staged).not.toHaveBeenCalled(); expect(await snapshot(h.factory, h.device)).toEqual(before);
});
for (const changed of ['receipts', 'extra', 'timestamp'] as const) it(`preserves and refuses a stored queue with changed ${changed}`, async () => {
  const h = await fixture(); await pair(h); await write(h, 'outbox', { ...h.queue, ...(changed === 'receipts' ? { relays: { 'wss://relay.example': { at: NOW } } } : changed === 'extra' ? { dependency: h.event.id } : { createdAt: h.queue.createdAt + 1 }) });
  const before = await snapshot(h.factory, h.device); await expect(h.run()).rejects.toThrow(); expect(h.staged).not.toHaveBeenCalled(); expect(await snapshot(h.factory, h.device)).toEqual(before);
});
it('preserves optional imported:false exactly and holds a retry proposing a different optional-field shape', async () => {
  const h = await fixture(), event = { ...h.event, imported: false }; expect(await h.run({ event })).toBe('staged'); const before = await snapshot(h.factory, h.device);
  expect(await h.run({ event })).toBe('already-staged'); await expect(h.run()).rejects.toThrow(); expect(await snapshot(h.factory, h.device)).toEqual(before);
});
it('never replaces original persisted timestamps with a fresh retry timestamp', async () => {
  const h = await fixture(); await h.run(); const before = await snapshot(h.factory, h.device);
  await expect(h.run({ event: { ...h.event, storedAt: NOW + 10 }, queue: { ...h.queue, createdAt: NOW + 10 } })).rejects.toThrow(); expect(await snapshot(h.factory, h.device)).toEqual(before);
});
for (const [store, row] of [['parked', { id: 'retained', author: '' }], ['blobs', { sha256: 'retained', bytes: new Uint8Array(1024) }], ['blob-meta', { sha256: 'retained' }], ['deleted', { type: 'event', id: 'retained' }], ['drafts', { id: 'retained', data: new Uint8Array(1024) }]] as const) it(`refuses hidden ${store} state unchanged`, async () => {
  const h = await fixture(); await write(h, store, row); const before = await snapshot(h.factory, h.device);
  await expect(h.run()).rejects.toThrow(); expect(h.staged).not.toHaveBeenCalled(); expect(await snapshot(h.factory, h.device)).toEqual(before);
});
it('refuses extra fact metadata even with a correct singleton revision value', async () => {
  const h = await fixture(); await write(h, 'fact-meta', { source: 'events', id: h.event.id, value: 0 }); const before = await snapshot(h.factory, h.device);
  await expect(h.run()).rejects.toThrow(); expect(h.staged).not.toHaveBeenCalled(); expect(await snapshot(h.factory, h.device)).toEqual(before);
});
for (const name of ['events', 'outbox', 'meta'] as const) it(`refuses unknown ${name} keys before reading their payload`, async () => {
  const h = await fixture(), unknown = 'ab'.repeat(32);
  if (name === 'meta') await write(h, name, new Uint8Array(1024 * 1024), unknown);
  else await write(h, name, { id: unknown, wire: 'x'.repeat(1024 * 1024) });
  const get = vi.spyOn(IDBObjectStore.prototype, 'get'); await expect(h.run()).rejects.toThrow(); expect(get.mock.calls.some(args => args[0] === unknown)).toBe(false); expect(h.staged).not.toHaveBeenCalled();
});
for (const changed of ['changed', 'missing', 'orphan'] as const) it(`refuses ${changed} sealed seed metadata in the staging transaction`, async () => {
  const h = await fixture(), name = Object.keys(h.meta).find(name => name.startsWith('device-setup:p1:'))!;
  if (changed === 'missing') { const db = await existing(h.factory, h.device); await new Promise<void>((yes, no) => { const tx = db.transaction('meta', 'readwrite'); tx.oncomplete = () => yes(); tx.onabort = () => no(tx.error); tx.objectStore('meta').delete(name); }); db.close(); }
  else await write(h, 'meta', 'm1:changed', changed === 'orphan' ? 'device-setup:p1:' + '78'.repeat(32) : name);
  const before = await snapshot(h.factory, h.device); await expect(h.run()).rejects.toThrow(); expect(h.staged).not.toHaveBeenCalled(); expect(await snapshot(h.factory, h.device)).toEqual(before);
});
it('aborts a missing namespace without native creation', async () => {
  const h = await fixture(), factory = new IDBFactory(); await expect(h.run({ factory })).rejects.toThrow(); expect(await factory.databases()).toEqual([]); expect(h.staged).not.toHaveBeenCalled();
});
it('refuses old native state without migration', async () => {
  const h = await fixture(), factory = new IDBFactory(), db = await claimDeviceSetupStore(factory, h.device); db.close();
  await expect(h.run({ factory })).rejects.toThrow(); expect(await factory.databases()).toEqual([{ name: dbName(h.device), version: 1 }]); expect(h.staged).not.toHaveBeenCalled();
});
for (const failedStore of ['outbox', 'fact-meta'] as const) it(`rolls back the original pair and revision on ${failedStore} throw after actual dispatch`, async () => {
  const h = await fixture(), before = await snapshot(h.factory, h.device), method = failedStore === 'outbox' ? 'add' : 'put', dispatch = IDBObjectStore.prototype[method];
  vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) { const request = Reflect.apply(dispatch, this, args); if (this.name === failedStore) throw false; return request; });
  await expect(h.run()).rejects.toBe(false); expect(h.staged).not.toHaveBeenCalled(); expect(await snapshot(h.factory, h.device)).toEqual(before);
});
it('aborts a real conflicting second queue add despite preventDefault and rolls the first event back', async () => {
  const h = await fixture(), before = await snapshot(h.factory, h.device), add = IDBObjectStore.prototype.add;
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) { const request = add.apply(this, args); if (this.name !== 'outbox') return request; const conflict = add.apply(this, args); conflict.addEventListener('error', event => event.preventDefault()); return conflict; });
  await expect(h.run()).rejects.toThrow(); expect(h.staged).not.toHaveBeenCalled(); expect(await snapshot(h.factory, h.device)).toEqual(before);
});
it('credits native committed staging before cancellation observed at actual completion', async () => {
  const h = await fixture(), transaction = IDBDatabase.prototype.transaction; let revoked = false;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) { const tx = transaction.apply(this, args); if (args[1] === 'readwrite') tx.addEventListener('complete', () => { revoked = true; }); return tx; });
  await expect(h.run({ check() { if (revoked) throw 0; } })).rejects.toBe(0); expect(h.staged).toHaveBeenCalledTimes(1);
  const after = await snapshot(h.factory, h.device); expect(after.rows.events).toEqual([[h.event.id, h.event]]); expect(after.rows.outbox).toEqual([[h.queue.id, h.queue]]); expect(after.rows['fact-meta']).toEqual([[['state', 'revision'], { source: 'state', id: 'revision', value: 1 }]]);
});
it('preserves actual staged rows when the positive callback throws a falsy failure', async () => {
  const h = await fixture(); h.staged.mockImplementation(() => { throw false; }); await expect(h.run()).rejects.toBe(false); expect(h.staged).toHaveBeenCalledTimes(1);
  const after = await snapshot(h.factory, h.device); expect(after.rows.events).toEqual([[h.event.id, h.event]]); expect(after.rows.outbox).toEqual([[h.queue.id, h.queue]]);
});
it('serializes competing native calls into one pair addition and one exact no-write retry', async () => {
  const h = await fixture(), add = vi.spyOn(IDBObjectStore.prototype, 'add'), put = vi.spyOn(IDBObjectStore.prototype, 'put');
  expect((await Promise.all([h.run(), h.run()])).sort()).toEqual(['already-staged', 'staged']); expect(h.staged).toHaveBeenCalledTimes(2);
  expect(add.mock.contexts.filter(context => ['events', 'outbox'].includes((context as IDBObjectStore).name))).toHaveLength(2); expect(put.mock.contexts.filter(context => (context as IDBObjectStore).name === 'fact-meta')).toHaveLength(1);
});

it('retains the native writer until delayed actual abort after a queued queue add throws a falsy failure', async () => {
  const h = await fixture(), before = await snapshot(h.factory, h.device), locks = inProcessLocks(), terminal = deferred(), release = deferred(), transaction = IDBDatabase.prototype.transaction, add = IDBObjectStore.prototype.add; let settled = false;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
    const tx = transaction.apply(this, args);
    if (args[1] === 'readwrite') for (const type of ['abort', 'complete'] as const) {
      let callback: ((event: Event) => void) | null = null;
      Object.defineProperty(tx, 'on' + type, { configurable: true, get: () => null, set(value) { callback = value; } });
      tx.addEventListener(type, event => { terminal.resolve(); void release.promise.then(() => callback?.call(tx, event)); });
    }
    return tx;
  });
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) { const request = add.apply(this, args); if (this.name === 'outbox') throw 0; return request; });
  const running = locks.withLock('actual-native-writer', () => h.run()); void running.then(() => { settled = true; }, () => { settled = true; }); await terminal.promise;
  try { expect(settled).toBe(false); expect(await locks.tryHold('actual-native-writer')).toBeNull(); }
  finally { release.resolve(); }
  await expect(running).rejects.toBe(0); expect(h.staged).not.toHaveBeenCalled(); expect(await snapshot(h.factory, h.device)).toEqual(before);
});
it('retains falsy failure from aborting missing-native creation through the actual open terminal', async () => {
  const h = await fixture(), factory = new IDBFactory(), abort = IDBTransaction.prototype.abort;
  vi.spyOn(IDBTransaction.prototype, 'abort').mockImplementation(function (this: IDBTransaction) { abort.call(this); throw false; });
  await expect(h.run({ factory })).rejects.toBe(false); expect(h.staged).not.toHaveBeenCalled(); expect(await factory.databases()).toEqual([]);
});
it('refuses newer native state without versionchange or repair', async () => {
  const h = await fixture(); const db = await new Promise<IDBDatabase>((yes, no) => { const request = h.factory.open(dbName(h.device), 4); request.onsuccess = () => yes(request.result); request.onerror = () => no(request.error); }); db.close();
  const before = await snapshot(h.factory, h.device); await expect(h.run()).rejects.toThrow(); expect(h.staged).not.toHaveBeenCalled(); expect(await snapshot(h.factory, h.device)).toEqual(before);
});
it('aborts admission cancellation during actual key scans without staging any row', async () => {
  const h = await fixture(), before = await snapshot(h.factory, h.device), cursor = IDBObjectStore.prototype.openKeyCursor; let revoked = false;
  vi.spyOn(IDBObjectStore.prototype, 'openKeyCursor').mockImplementation(function (this: IDBObjectStore, ...args) { const request = cursor.apply(this, args); if (this.name === 'meta') request.addEventListener('success', () => { revoked = true; }); return request; });
  await expect(h.run({ check() { if (revoked) throw 0; } })).rejects.toBe(0); expect(h.staged).not.toHaveBeenCalled(); expect(await snapshot(h.factory, h.device)).toEqual(before);
});

for (const mode of ['unknown-store', 'wrong-index'] as const) it(`preserves a current native schema lookalike with ${mode}`, async () => {
  const h = await fixture(), factory = new IDBFactory();
  const db = await new Promise<IDBDatabase>((yes, no) => {
    const request = factory.open(dbName(h.device), 3); request.onupgradeneeded = () => {
      const db = request.result, tx = request.transaction!; createV1(db); db.createObjectStore('blob-meta', { keyPath: 'sha256' }); const facts = db.createObjectStore('fact-meta', { keyPath: ['source', 'id'] }); facts.add({ source: 'state', id: 'revision', value: 0 });
      for (const [name, value] of Object.entries(h.meta)) tx.objectStore('meta').add(value, name);
      if (mode === 'unknown-store') db.createObjectStore('unknown'); else { const events = tx.objectStore('events'); events.deleteIndex('v'); events.createIndex('v', 'v', { unique: true }); }
    }; request.onsuccess = () => yes(request.result); request.onerror = () => no(request.error);
  }); db.close(); const before = await snapshot(factory, h.device);
  await expect(h.run({ factory })).rejects.toThrow(); expect(h.staged).not.toHaveBeenCalled(); expect(await snapshot(factory, h.device)).toEqual(before);
});
it('owns exact event, queue and seed inputs before the positive-callback getter can mutate borrowed objects', async () => {
  const h = await fixture(), event = { ...h.event }, queue = { ...h.queue }, meta = { ...h.meta }, before = await snapshot(h.factory, h.device);
  expect(await stageDeviceSetupInitialHello({ ...h, event, queue, meta, get staged() { event.storedAt += 30; queue.createdAt += 30; const name = Object.keys(meta).find(name => name.startsWith('device-setup:p1:'))!; meta[name] = 'm1:changed'; return h.staged; } })).toBe('staged');
  const after = await snapshot(h.factory, h.device); expect(after.rows.events).toEqual([[h.event.id, h.event]]); expect(after.rows.outbox).toEqual([[h.queue.id, h.queue]]); expect(after.rows.meta).toEqual(before.rows.meta);
});
