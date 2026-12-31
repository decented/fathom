import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { openIdbStore } from '../../platform/idb/idb-store';
import { fromHex, utf8 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { readFactTags } from '../events/fact-event';
import { openFact, sealFact, type OpenResult } from '../events/seal';
import { wireJson } from '../events/wire';
import { epochIndexName, epochKeyName, loadKeyRing, rootKeyName } from '../keys/keyring';
import { createMetaVault, EPOCH_FANOUT_META_PREFIX } from '../keys/meta-seal';
import { foldedConfigs } from '../keys/vault-configs';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { OpeningScope } from '../opening';
import { rebuild } from '../pipeline/rebuild';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore, type KeyStore } from '../ports';
import { openFathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, type EventRow, type Store, type StoreTestHooks, type Write } from '../store/store';
import { stageEpochFanout, type EpochFanoutDeps } from './epoch-fanout';
import { createEpochFanoutEntry } from './epoch-fanout-entry';
import type { EnsureFamilyEpochFanoutOptions } from './epoch-fanout-types';

type Scenario = ReturnType<typeof scenario>;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0)) await close(); });
const caches = () => ({ verify: new Set<string>(), open: new Map<string, OpenResult>() });
const keyPrimitives = { loadKeyRing, epochKeyName, epochIndexName, rootKeyName };
const row = (event: VerifiedEvent): EventRow => { const tags = readFactTags(event); return { id: event.id, wire: wireJson(event), author: event.pubkey,
  kind: event.kind, authored: false, v: tags?.tierId ?? null, c: tags?.counter ?? null, storedAt: 1800000000 }; };
async function put(store: KeyStore, name: string, bytes: Uint8Array) { try { await store.put(name, bytes); } finally { bytes.fill(0); } }
function gate<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
const flush = async () => { for (let index = 0; index < 12; index++) await Promise.resolve(); };
function world(count: number, proof: number) {
  const s = scenario(), original = s.fx.sealWith;
  s.fx.sealWith = (...args) => {
    const event = original(...args);
    if (args[1] !== 'mum' || args[2] !== 'family' || args[3].type !== 'device') return event;
    const opened = openFact(event, s.fx.keyFor); if (!opened.ok) throw Error('fixture must open');
    const v = s.fx.vaults.mum, epoch = epochId(proof, v.root), key = tierKey(v.root, epoch, v.tiers.family!);
    try { return sealFact({ key: s.fx.devices.mumPhone, tierId: v.tiers.family!, epochId: epoch, tierKey: key, content: opened.fact.content,
      counter: readFactTags(event)!.counter, createdAt: event.created_at, rng: insecureSeededRng('actual-producer-proof') }); }
    finally { key.fill(0); }
  };
  s.standardFamily(); s.fx.sealWith = original;
  const v = s.fx.vaults.mum;
  s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '81'.repeat(16), op: 'create', set: { vault: v.vaultId, roots: {}, tiers: {
    [v.tiers.family!]: { name: 'family', epochs: Array.from({ length: count }, (_, index) => ({ id: epochId(index + 1, v.root), root_fp: rootFingerprint(v.root) })) } } } });
  return s;
}
async function harness(count = 65, proof = 65, makeStore?: (s: Scenario, hooks: StoreTestHooks) => Promise<Store>) {
  const s = world(count, proof), keys = memoryKeyStore(), locks = inProcessLocks(), rng = insecureSeededRng('actual-epoch-producer');
  const v = s.fx.vaults.mum, dad = s.fx.vaults.dad, hooks: StoreTestHooks = {}, store = makeStore ? await makeStore(s, hooks) : memoryStore(hooks);
  await put(keys, rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
  const recipientEpoch = epochId(1, dad.root);
  await put(keys, epochKeyName(dad.tiers.family!, recipientEpoch), tierKey(dad.root, recipientEpoch, dad.tiers.family!));
  await put(keys, epochIndexName(dad.tiers.family!), utf8(JSON.stringify([recipientEpoch])));
  await store.commit({ events: { put: s.events.map(row) } });
  const actual = await loadKeyRing({ records: [s.fx.record], keyStore: keys, record: s.fx.record, vaultConfigs: new Map(), recipientPerson: v.owner });
  const snapshot = (await rebuild({ removals: [], events: s.events, seedRecords: s.fx.recordEvents, anchor: v.owner, familyId: s.fx.familyId, keys: async () => actual, caches: caches() }))!;
  const configs = foldedConfigs(snapshot), metaKey = rng.bytes(32), vault = createMetaVault(metaKey.slice(), rng), notified = vi.fn();
  const baseDeps = { device: s.fx.devices.mumPhone, person: v.owner, keyStore: keys, keyPrimitives, rawStore: store, metaVault: vault,
    clock: fixedClock(1800000000), rng, open: () => true, writable: () => true, snapshot: () => snapshot, ring: () => actual,
    configs: () => configs, keyAccessRevision: () => '1:1', locked: <T>(fn: () => Promise<T>) => locks.withLock('physical-writer', fn), notifyOutbox: notified };
  const run = (options: Partial<EnsureFamilyEpochFanoutOptions> = {}, overrides: Partial<EpochFanoutDeps> = {}) => stageEpochFanout({ ...baseDeps, scope: new OpeningScope(), ...overrides },
    { expectedRecord: snapshot.ledger.record.eventId, ...options });
  const wraps = async () => (await store.events()).filter(value => value.kind === 1059);
  cleanups.push(async () => { actual.close(); vault.wipe(); metaKey.fill(0); await store.close(); });
  return { s, keys, locks, rng, hooks, store, actual, snapshot, configs, vault, metaKey, notified, baseDeps, run, wraps };
}

/** Children's listed devices whose binding this harness cannot read (it holds no child root): they wait for a binding like any member's, since a child's devices
 * read the guardians' `family` tiers (04 §5, M4 task 10). */
const childWaiting = (snapshot: { ledger: { record: { children: readonly { pubkey: string }[]; devices: Record<string, string[]> }; devices: ReadonlyMap<string, unknown> } }): number => {
  const record = snapshot.ledger.record, children = new Set(record.children.map(child => child.pubkey));
  return Object.entries(record.devices).filter(([person]) => children.has(person)).flatMap(([, devices]) => devices).filter(device => !snapshot.ledger.devices.has(device)).length;
};

describe('private physical atomic owner-family epoch producer', () => {
  it.each([[1, 1, 1], [64, 1, 1], [65, 65, 2], [256, 65, 5]])('stages complete %s-key history with proof E%s in %s chunks, then exact-retries without entropy or writes', async (count, proof, chunks) => {
    const h = await harness(count, proof), commit = vi.spyOn(h.store, 'commit'), keyPut = vi.spyOn(h.keys, 'put');
    const result = await h.run(); expect(result).toMatchObject({ kind: 'committed', created: chunks, existing: 0, remaining: 0, waitingForBindings: childWaiting(h.snapshot), dispatch: 'blocked' });
    expect(commit).toHaveBeenCalledTimes(1); const write = commit.mock.calls[0]![0];
    expect(write.events?.put).toHaveLength(chunks); expect(write.outbox?.put).toHaveLength(chunks); expect(Object.keys(write.meta!)).toHaveLength(chunks * 2);
    expect(Object.keys(write)).toEqual(['events', 'outbox', 'meta']); expect(keyPut).not.toHaveBeenCalled();
    for (const [name, value] of Object.entries(write.meta!)) { expect(name.startsWith(EPOCH_FANOUT_META_PREFIX)).toBe(true); expect(value?.startsWith('m1:')).toBe(true); }
    for (const outer of await h.wraps()) expect(outer).toMatchObject({ authored: false, kind: 1059, v: null, c: null });
    expect(h.notified).toHaveBeenCalledTimes(1); const original = await h.wraps(), entropy = vi.spyOn(h.rng, 'bytes'), seal = vi.spyOn(h.vault, 'seal'); commit.mockClear();
    expect(await h.run()).toMatchObject({ kind: 'unchanged', created: 0, existing: chunks, remaining: 0 });
    expect(await h.wraps()).toEqual(original); expect(entropy).not.toHaveBeenCalled(); expect(seal).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  });

  it('holds the actual writer through a dispatched fresh-ring loader and closes its late result after cancellation', async () => {
    const h = await harness(), entered = gate<void>(), release = gate<void>(), scope = new OpeningScope();
    let close: ReturnType<typeof vi.spyOn> | undefined, nextEntered = false, settled = false;
    const pending = h.run({}, { scope, keyPrimitives: { ...keyPrimitives, loadKeyRing: async args => {
      const ring = await loadKeyRing(args); close = vi.spyOn(ring, 'close'); entered.resolve(); await release.promise; return ring;
    } } });
    void pending.then(() => { settled = true; }); await entered.promise; scope.cancel();
    const next = h.locks.withLock('physical-writer', async () => { nextEntered = true; });
    try { await new Promise(resolve => setImmediate(resolve)); expect(settled).toBe(false); expect(nextEntered).toBe(false); }
    finally { release.resolve(); await pending; await next; }
    expect(await pending).toEqual({ kind: 'refused', reason: 'stale-record' }); expect(close).toHaveBeenCalled(); expect(await h.wraps()).toEqual([]);
  });

  it('sends a tier with 300 epochs without 44 of them, says so, and makes nothing new the next time', async () => {
    const h = await harness(300, 65); expect(await h.run()).toMatchObject({ kind: 'committed', created: 5, remaining: 0, leftOut: 44 });
    expect(await h.run()).toMatchObject({ kind: 'unchanged', created: 0, existing: 5, leftOut: 44 });
    const few = await harness(256, 65); expect(await few.run()).not.toHaveProperty('leftOut');
  });

  it('continues a bounded prefix and preserves earlier exact ciphertext and relay receipts', async () => {
    const h = await harness(256, 65); expect(await h.run({ maxWraps: 1 })).toMatchObject({ kind: 'committed', created: 1, remaining: 4 });
    const prior = (await h.wraps())[0]!, queue = (await h.store.outbox())[0]!;
    queue.relays['wss://relay.example'] = { state: 'ok', attempts: 3, nextAt: null }; await h.store.commit({ outbox: { put: [queue] } });
    expect(await h.run({ maxWraps: 2 })).toMatchObject({ kind: 'committed', created: 2, existing: 1, remaining: 2 });
    expect(await h.run()).toMatchObject({ kind: 'committed', created: 2, existing: 3, remaining: 0 });
    expect((await h.wraps()).find(value => value.id === prior.id)).toEqual(prior); expect((await h.store.outbox()).find(value => value.id === queue.id)).toEqual(queue);
  });

  it.each(['memory', 'idb'] as const)('rejects one atomic %s commit without a partial row, queue or evidence prefix and then retries', async kind => {
    const factory = new IDBFactory(), h = await harness(65, 65, kind === 'idb' ? (s, hooks) => openIdbStore({ factory, devicePubkey: s.fx.devices.mumPhone.pubkey, hooks }) : undefined);
    let attempted: Write | undefined; h.hooks.beforeComplete = write => { attempted = write; throw Error('abort whole transaction'); };
    expect(await h.run()).toEqual({ kind: 'refused', reason: 'storage-error' }); expect(await h.wraps()).toEqual([]); expect(await h.store.outbox()).toEqual([]);
    for (const name of Object.keys(attempted!.meta!)) expect(await h.store.meta(name)).toBeNull();
    h.hooks.beforeComplete = undefined; expect(await h.run()).toMatchObject({ kind: 'committed', created: 2 });
  });

  it('reuses durable IDB ciphertext and evidence after closing and reopening the actual raw database', async () => {
    const factory = new IDBFactory(), h = await harness(65, 65, (s, hooks) => openIdbStore({ factory, devicePubkey: s.fx.devices.mumPhone.pubkey, hooks }));
    await h.run({ maxWraps: 1 }); const original = await h.wraps(); await h.store.close();
    const reopened = await openIdbStore({ factory, devicePubkey: h.s.fx.devices.mumPhone.pubkey }), vault = createMetaVault(h.metaKey.slice(), h.rng);
    try {
      expect(await h.run({}, { rawStore: reopened, metaVault: vault })).toMatchObject({ kind: 'committed', created: 1, existing: 1, remaining: 0 });
      expect((await reopened.events()).find(value => value.id === original[0]!.id)).toEqual(original[0]);
      const entropy = vi.spyOn(h.rng, 'bytes'); expect(await h.run({}, { rawStore: reopened, metaVault: vault })).toMatchObject({ kind: 'unchanged', existing: 2 }); expect(entropy).not.toHaveBeenCalled();
    } finally { vault.wipe(); await reopened.close(); }
  });

  it.each([[1, 1], [65, 65], [256, 65]])('delivers actual stored %s-key producer ciphertext with proof E%s through the public C2 receiver without a source root', async (count, proof) => {
    const h = await harness(count, proof), dad = h.s.fx.vaults.dad, store = memoryStore(), recipientKeys = memoryKeyStore();
    await put(recipientKeys, rootKeyName(dad.vaultId, rootFingerprint(dad.root)), fromHex(dad.root, 32));
    await store.commit({ events: { put: h.s.events.map(row) }, meta: await sealedMeta(recipientKeys, { [META.anchor]: h.s.fx.people.mum.pubkey,
      [META.familyId]: h.s.fx.familyId, [META.records]: JSON.stringify(h.s.fx.recordEvents.map(wireJson)) }) });
    const receiver = await openFathom({ store, keyStore: recipientKeys, device: h.s.fx.devices.dadPhone, person: dad.owner,
      signer: null, rng: insecureSeededRng('actual-producer-recipient'), clock: fixedClock(1800000000), locks: inProcessLocks() });
    cleanups.push(async () => { await receiver.close(); await store.close(); });
    expect(receiver.snapshot()!.ledger.devices.has(h.s.fx.devices.mumPhone.pubkey)).toBe(false);
    expect(await h.run()).toMatchObject({ kind: 'committed', remaining: 0 });
    let added = 0; const held: EventRow[] = [];
    for (const outer of await h.wraps()) { const received = await receiver.acceptDeviceEpochEnvelope(outer.wire, { expectedRecord: h.snapshot.ledger.record.eventId });
      if (received.kind === 'held') { expect(received.reason).toBe('missing-proof'); held.push(outer); }
      else { expect(received).toMatchObject({ kind: 'accepted', refold: 'ready' }); if (received.kind === 'accepted') added += received.added; } }
    // Store iteration is ID order. A chunk lacking the identity-batch carrier epoch may be held until the first chunk arrives.
    for (const outer of held) { const received = await receiver.acceptDeviceEpochEnvelope(outer.wire, { expectedRecord: h.snapshot.ledger.record.eventId });
      expect(received).toMatchObject({ kind: 'accepted', refold: 'ready' }); if (received.kind === 'accepted') added += received.added; }
    expect(added).toBe(count); expect(receiver.snapshot()!.ledger.devices.get(h.s.fx.devices.mumPhone.pubkey)?.person).toBe(h.s.fx.people.mum.pubkey);
    expect(await recipientKeys.get(rootKeyName(h.s.fx.vaults.mum.vaultId, rootFingerprint(h.s.fx.vaults.mum.root)))).toBeNull();
    expect((await store.outbox()).filter(value => value.type === 'event')).toEqual([]);
  });

  it.each(['source', 'recipient'] as const)('refuses a newly held %s identity cut before drawing entropy or committing', async target => {
    const h = await harness(), device = target === 'source' ? 'mumPhone' : 'dadPhone';
    const cut = h.s.removeByIdentity(device, device, target === 'source' ? 'mum' : 'dad', '0'); await h.store.commit({ events: { put: [row(cut)] } });
    const entropy = vi.spyOn(h.rng, 'bytes'), commit = vi.spyOn(h.store, 'commit');
    expect(await h.run()).toMatchObject({ kind: 'refused', reason: 'state-not-ready' });
    expect(entropy).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  });

  it('refuses newly opened config knowledge before any disclosure or local provenance', async () => {
    const h = await harness(), v = h.s.fx.vaults.mum;
    const config = h.s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '81'.repeat(16), op: 'edit', set: {
      roots: { [rootFingerprint(v.root)]: { current: true, n: 2 } } } });
    await h.store.commit({ events: { put: [row(config)] } });
    const ordinary = (await rebuild({ removals: [], events: h.s.events, seedRecords: h.s.fx.recordEvents, anchor: h.s.fx.people.mum.pubkey,
      familyId: h.s.fx.familyId, keys: async () => h.actual, caches: caches() }))!;
    expect(ordinary.ledger.status.get(config.id)?.kind).toBe('accepted'); expect(foldedConfigs(ordinary)).not.toEqual(h.configs);
    const entropy = vi.spyOn(h.rng, 'bytes'); expect(await h.run()).toEqual({ kind: 'refused', reason: 'state-not-ready' }); expect(entropy).not.toHaveBeenCalled(); expect(await h.wraps()).toEqual([]);
  });

  it('refuses an orphaned later tuple before constructing a missing prefix', async () => {
    const h = await harness(256, 65), commit = vi.spyOn(h.store, 'commit'); await h.run(); const write = commit.mock.calls[0]![0];
    const intents = Object.entries(write.meta!).filter(([name]) => name.includes(':i1:'));
    await h.store.commit({ meta: { [intents.at(-1)![0]]: null } }); commit.mockClear(); const entropy = vi.spyOn(h.rng, 'bytes');
    expect(await h.run({ maxWraps: 1 })).toEqual({ kind: 'refused', reason: 'invalid-local-state' }); expect(commit).not.toHaveBeenCalled(); expect(entropy).not.toHaveBeenCalled();
  });

  it('checks all frozen record-source EVENT barriers again immediately before raw commit', async () => {
    const h = await harness(), method = h.store.deletedRows.bind(h.store); let calls = 0;
    vi.spyOn(h.store, 'deletedRows').mockImplementation(async () => { calls++; return calls === 2 ? [{ id: h.snapshot.records[0]!.eventId, type: 'event', author: null, c: null, at: 1 }] : method(); });
    const commit = vi.spyOn(h.store, 'commit'); expect(await h.run()).toEqual({ kind: 'refused', reason: 'state-not-ready' }); expect(commit).not.toHaveBeenCalled();
  });

  it('preserves a known committed result after cancellation, close, revision changes and observer failure', async () => {
    const h = await harness(), scope = new OpeningScope(); let open = true, access = '1:1';
    const method = h.store.commit.bind(h.store); vi.spyOn(h.store, 'commit').mockImplementation(async write => { await method(write); open = false; access = '1:2'; scope.cancel(); });
    expect(await h.run({}, { scope, open: () => open, keyAccessRevision: () => access, notifyOutbox() { throw Error('observer'); } })).toMatchObject({ kind: 'committed', created: 2, dispatch: 'blocked' });
    expect(await h.wraps()).toHaveLength(2);
  });

  it('keeps a dispatched raw commit and the next writer physically owned through cancellation and late durable completion', async () => {
    const h = await harness(), started = gate<void>(), complete = gate<void>(), scope = new OpeningScope(), method = h.store.commit.bind(h.store);
    vi.spyOn(h.store, 'commit').mockImplementation(async write => { started.resolve(); await complete.promise; await method(write); });
    let settled = false, next = false; const run = h.run({}, { scope }).then(value => { settled = true; return value; });
    await started.promise; scope.cancel(); const queued = h.locks.withLock('physical-writer', async () => { next = true; }); await flush();
    expect(settled).toBe(false); expect(next).toBe(false); complete.resolve(); expect(await run).toMatchObject({ kind: 'committed', created: 2 }); await queued; expect(next).toBe(true);
  });

  it('drains a blocked protected read inside the same physical writer callback after caller cancellation', async () => {
    const h = await harness(), started = gate<void>(), complete = gate<Uint8Array | null>(), scope = new OpeningScope(), get = h.keys.get.bind(h.keys); let delayed = false;
    vi.spyOn(h.keys, 'get').mockImplementation(name => { if (!delayed) { delayed = true; started.resolve(); return complete.promise; } return get(name); });
    let settled = false, next = false; const run = h.run({}, { scope }).then(value => { settled = true; return value; }); await started.promise; scope.cancel();
    const queued = h.locks.withLock('physical-writer', async () => { next = true; }); await flush(); expect(settled).toBe(false); expect(next).toBe(false);
    const late = new Uint8Array(32).fill(7); complete.resolve(late); expect(await run).toMatchObject({ kind: 'refused' }); await queued; expect(late.every(value => value === 0)).toBe(true);
    expect(await h.wraps()).toEqual([]);
  });

  it('fences reentrant entropy and clock callbacks before any raw write', async () => {
    const h = await harness(), scope = new OpeningScope(), entropy = h.rng.bytes.bind(h.rng);
    vi.spyOn(h.rng, 'bytes').mockImplementation(size => { const value = entropy(size); scope.cancel(); return value; });
    expect(await h.run({}, { scope })).toMatchObject({ kind: 'refused' }); expect(await h.wraps()).toEqual([]);
    vi.restoreAllMocks(); const clockScope = new OpeningScope();
    expect(await h.run({}, { scope: clockScope, clock: { nowSeconds() { clockScope.cancel(); return 1800000000; } } })).toMatchObject({ kind: 'refused' }); expect(await h.wraps()).toEqual([]);
  });

  it('refuses invalid limits and stale heads before protected or Store reads', async () => {
    const h = await harness(), get = vi.spyOn(h.keys, 'get'), rows = vi.spyOn(h.store, 'readAll');
    for (const maxWraps of [0, 33, 1.5, NaN, null]) expect(await h.run({ maxWraps: maxWraps as number })).toEqual({ kind: 'refused', reason: 'invalid-options' });
    expect(await h.run({ expectedRecord: 'aa'.repeat(32) })).toEqual({ kind: 'refused', reason: 'stale-record' }); expect(get).not.toHaveBeenCalled(); expect(rows).not.toHaveBeenCalled();
  });

  it('admits real staging and exact unchanged retry while normal producer retirement cancels only its child', async () => {
    const h = await harness(), scopes = new Set<OpeningScope>();
    const entry = createEpochFanoutEntry({ scopes, ...h.baseDeps, run: (options, scope, check) => h.run(options, { scope,
      locked: fn => h.locks.withLock('physical-writer', async () => { check(); return fn(); }) }) });
    expect(await entry({ expectedRecord: h.snapshot.ledger.record.eventId })).toMatchObject({ kind: 'committed', created: 2 }); expect(scopes.size).toBe(0);
    const entropy = vi.spyOn(h.rng, 'bytes'), commit = vi.spyOn(h.store, 'commit');
    expect(await entry({ expectedRecord: h.snapshot.ledger.record.eventId })).toMatchObject({ kind: 'unchanged', created: 0, existing: 2 });
    expect(entropy).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled(); expect(scopes.size).toBe(0);
  });

  it('keeps actual admission busy through a cancelled late raw commit and preserves its known durable prefix', async () => {
    const h = await harness(), scopes = new Set<OpeningScope>(), started = gate<void>(), finish = gate<void>(), abort = new AbortController(), method = h.store.commit.bind(h.store);
    vi.spyOn(h.store, 'commit').mockImplementation(async write => { started.resolve(); await finish.promise; await method(write); });
    const entry = createEpochFanoutEntry({ scopes, ...h.baseDeps, run: (options, scope, check) => h.run(options, { scope,
      locked: fn => h.locks.withLock('physical-writer', async () => { check(); return fn(); }) }) });
    let settled = false, next = false;
    const pending = entry({ expectedRecord: h.snapshot.ledger.record.eventId, signal: abort.signal }).then(result => { settled = true; return result; });
    await started.promise; abort.abort(); const queued = h.locks.withLock('physical-writer', async () => { next = true; }); await flush();
    expect(settled).toBe(false); expect(next).toBe(false); expect(scopes.size).toBe(1);
    expect(await entry({ get expectedRecord(): string { throw Error('busy must not read'); } })).toEqual({ kind: 'refused', reason: 'busy' });
    finish.resolve(); expect(await pending).toMatchObject({ kind: 'committed', created: 2 }); await queued;
    expect(next).toBe(true); expect(scopes.size).toBe(0); expect(await h.wraps()).toHaveLength(2);
  });

  it('refuses an accepted Snapshot replacement while queued before the actual producer callback starts any read', async () => {
    const h = await harness(), scopes = new Set<OpeningScope>(), entered = gate<void>(), release = gate<void>(), queued = gate<void>(); let current = h.snapshot;
    const blocker = h.locks.withLock('physical-writer', async () => { entered.resolve(); await release.promise; }); await entered.promise;
    const entry = createEpochFanoutEntry({ scopes, ...h.baseDeps, snapshot: () => current, run: (options, scope, check) => h.run(options, { scope, snapshot: () => current,
      locked: fn => { queued.resolve(); return h.locks.withLock('physical-writer', async () => { check(); return fn(); }); } }) });
    const read = vi.spyOn(h.store, 'readAll'), get = vi.spyOn(h.keys, 'get'), pending = entry({ expectedRecord: current.ledger.record.eventId });
    await queued.promise; current = { ...current }; release.resolve(); await blocker;
    expect(await pending).toEqual({ kind: 'refused', reason: 'stale-record' }); expect(read).not.toHaveBeenCalled(); expect(get).not.toHaveBeenCalled(); expect(scopes.size).toBe(0);
  });
});
