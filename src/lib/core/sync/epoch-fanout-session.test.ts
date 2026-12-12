import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex, utf8 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { readFactTags } from '../events/fact-event';
import { openFact, sealFact } from '../events/seal';
import { wireJson } from '../events/wire';
import { epochIndexName, epochKeyName, rootKeyName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng } from '../ports';
import { memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { dbName, META, type EventRow, type Store, type StoreTestHooks } from '../store/store';
import type { EnsureFamilyEpochFanoutOptions } from './epoch-fanout-types';

const NOW = 1800000000, cores: Fathom[] = [], stores: Store[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const core of cores.splice(0)) await core.close(); for (const store of stores.splice(0)) await store.close(); });
function gate<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
  v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });
async function harness(count = 65, proof = 65) {
  const s = scenario(), original = s.fx.sealWith;
  s.fx.sealWith = (...args) => {
    const event = original(...args);
    if (args[1] !== 'mum' || args[2] !== 'family' || args[3].type !== 'device') return event;
    const opened = openFact(event, s.fx.keyFor); if (!opened.ok) throw Error('fixture binding must open');
    const v = s.fx.vaults.mum, epoch = epochId(proof, v.root), key = tierKey(v.root, epoch, v.tiers.family!);
    try { return sealFact({ key: s.fx.devices.mumPhone, tierId: v.tiers.family!, epochId: epoch, tierKey: key,
      content: opened.fact.content, counter: readFactTags(event)!.counter, createdAt: event.created_at, rng: insecureSeededRng('public-epoch-proof') }); }
    finally { key.fill(0); }
  };
  s.standardFamily(); s.fx.sealWith = original;
  const v = s.fx.vaults.mum, dad = s.fx.vaults.dad;
  s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '81'.repeat(16), op: 'create', set: { vault: v.vaultId, roots: {},
    tiers: { [v.tiers.family!]: { name: 'family', epochs: Array.from({ length: count }, (_, i) => ({ id: epochId(i + 1, v.root), root_fp: rootFingerprint(v.root) })) } } } });
  const keys = memoryKeyStore(), locks = inProcessLocks(), hooks: StoreTestHooks = {}, store = memoryStore(hooks); stores.push(store);
  const sourceRootName = rootKeyName(v.vaultId, rootFingerprint(v.root));
  await keys.put(sourceRootName, fromHex(v.root, 32));
  const recipientEpoch = epochId(1, dad.root), key = tierKey(dad.root, recipientEpoch, dad.tiers.family!);
  try { await keys.put(epochKeyName(dad.tiers.family!, recipientEpoch), key); } finally { key.fill(0); }
  await keys.put(epochIndexName(dad.tiers.family!), utf8(JSON.stringify([recipientEpoch])));
  await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: v.owner,
    [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  const deps = { store, keyStore: keys, locks, device: s.fx.devices.mumPhone, person: v.owner, signer: null,
    rng: insecureSeededRng('public-epoch-session'), clock: fixedClock(NOW), outboxEndpoints: browserEndpointCodec,
    pause: async () => {}, closeWaitMs: 0 };
  const f = await openFathom(deps); cores.push(f);
  const expected = f.snapshot()!.ledger.record.eventId;
  const run = (options: Partial<EnsureFamilyEpochFanoutOptions> = {}) => f.ensureFamilyEpochFanout({ expectedRecord: expected, ...options });
  const wraps = async () => (await store.events()).filter(value => value.kind === 1059);
  return { s, keys, locks, hooks, store, deps, f, expected, run, wraps, sourceRootName };
}

describe('public physically owned owner-family epoch staging', () => {
  it.each([[1, 1, 1], [65, 65, 2], [256, 65, 5]])('stages complete %s-key history and delivers actual ciphertext through C2', async (count, proof, chunks) => {
    const h = await harness(count, proof), snapshot = h.f.snapshot(), changed = vi.fn(), notified = vi.fn();
    h.f.subscribe(changed); h.f.outbox().subscribe(notified);
    const commit = vi.spyOn(h.store, 'commit'), keyPut = vi.spyOn(h.keys, 'put');
    expect(await h.run()).toMatchObject({ kind: 'committed', created: chunks, existing: 0, remaining: 0, dispatch: 'blocked' });
    expect(h.f.snapshot()).toBe(snapshot); expect(changed).not.toHaveBeenCalled(); expect(notified).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledTimes(1); expect(Object.keys(commit.mock.calls[0]![0]).sort()).toEqual(['events', 'meta', 'outbox']); expect(keyPut).not.toHaveBeenCalled();
    const wraps = await h.wraps(), entropy = vi.spyOn(h.deps.rng, 'bytes'); commit.mockClear();
    expect(await h.run()).toMatchObject({ kind: 'unchanged', created: 0, existing: chunks, remaining: 0 });
    expect(await h.wraps()).toEqual(wraps); expect(entropy).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
    const projection = await h.f.outbox().read(), staged = projection.rows.filter(value => wraps.some(wrap => wrap.id === value.row.ref));
    expect(staged).toHaveLength(chunks); expect(staged.every(value => value.source.kind === 'blocked' && value.source.reason === 'unknown-wrap-provenance')).toBe(true);
    const dad = h.s.fx.vaults.dad, store = memoryStore(), keys = memoryKeyStore(); stores.push(store);
    await keys.put(rootKeyName(dad.vaultId, rootFingerprint(dad.root)), fromHex(dad.root, 32));
    await store.commit({ events: { put: h.s.events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: h.s.fx.people.mum.pubkey,
      [META.familyId]: h.s.fx.familyId, [META.records]: JSON.stringify(h.s.fx.recordEvents.map(wireJson)) }) });
    const receiver = await openFathom({ ...h.deps, store, keyStore: keys, locks: inProcessLocks(), person: dad.owner, device: h.s.fx.devices.dadPhone }); cores.push(receiver);
    expect(receiver.snapshot()!.ledger.devices.has(h.s.fx.devices.mumPhone.pubkey)).toBe(false);
    let added = 0; const held: EventRow[] = [];
    for (const outer of wraps) {
      const received = await receiver.acceptDeviceEpochEnvelope(outer.wire, { expectedRecord: h.expected });
      if (received.kind === 'held') { expect(received.reason).toBe('missing-proof'); held.push(outer); }
      else { expect(received.kind).toBe('accepted'); if (received.kind === 'accepted') added += received.added; }
    }
    for (const outer of held) { const received = await receiver.acceptDeviceEpochEnvelope(outer.wire, { expectedRecord: h.expected });
      expect(received).toMatchObject({ kind: 'accepted', refold: 'ready' }); if (received.kind === 'accepted') added += received.added; }
    expect(added).toBe(count); expect(await keys.get(h.sourceRootName)).toBeNull(); expect(await store.outbox()).toEqual([]);
  });

  it('cancels at refreshKeys entry before a reentrant option getter can start lazy or protected work', async () => {
    const h = await harness(), commit = vi.spyOn(h.store, 'commit'); let refresh!: Promise<void>;
    const result = await h.f.ensureFamilyEpochFanout({ get expectedRecord() { refresh = h.f.refreshKeys(); return h.expected; } });
    expect(result).toEqual({ kind: 'refused', reason: 'stale-record' }); await refresh;
    expect(await h.wraps()).toEqual([]); expect(commit.mock.calls.every(([write]) => !write.events?.put?.some(value => value.kind === 1059))).toBe(true);
  });

  it('reserves its own slot before getters', async () => {
    const h = await harness(); let nested!: ReturnType<typeof h.run>;
    expect(await h.f.ensureFamilyEpochFanout({ get expectedRecord() { nested = h.f.ensureFamilyEpochFanout({ get expectedRecord(): string { throw Error('busy must precede getter'); } }); return h.expected; } })).toMatchObject({ kind: 'committed' });
    expect(await nested).toEqual({ kind: 'refused', reason: 'busy' });
  });

  it.each(['refresh', 'abort', 'close'] as const)('holds actual protected reads and the writer after %s until returned secrets are wiped', async action => {
    const h = await harness(), get = h.keys.get.bind(h.keys), entered = gate<void>(), release = gate<void>(), controller = new AbortController();
    let returned: Uint8Array | null = null;
    h.keys.get = async name => { const bytes = await get(name); if (name === h.sourceRootName) { returned = bytes; entered.resolve(); await release.promise; } return bytes; };
    const running = h.run({ signal: controller.signal }); await entered.promise;
    let next!: Promise<unknown>, finished = false;
    if (action === 'refresh') next = h.f.refreshKeys();
    else if (action === 'abort') { controller.abort(); next = h.f.refreshKeys(); }
    else { await h.f.close(); next = openFathom(h.deps).then(core => { cores.push(core); return core; }); }
    void next.then(() => { finished = true; });
    try {
      await setImmediate(); expect(finished).toBe(false); expect((returned as Uint8Array | null)?.some(byte => byte !== 0)).toBe(true);
      expect(await h.f.ensureFamilyEpochFanout({ get expectedRecord(): string { throw Error('busy must precede getter'); } })).toEqual({ kind: 'refused', reason: 'busy' });
    } finally { release.resolve(); }
    expect(await running).toEqual({ kind: 'refused', reason: action === 'close' ? 'closed' : action === 'abort' ? 'cancelled' : 'stale-record' });
    expect((returned as Uint8Array | null)?.every(byte => byte === 0)).toBe(true); await next; expect(await h.wraps()).toEqual([]);
  });

  it('returns the known committed prefix after close while retaining admission and physical writer ownership until commit settles', async () => {
    const h = await harness(), entered = gate<void>(), release = gate<void>(), commit = h.store.commit.bind(h.store);
    vi.spyOn(h.store, 'commit').mockImplementation(async write => {
      if (write.events?.put?.some(value => value.kind === 1059)) { entered.resolve(); await release.promise; }
      await commit(write);
    });
    const running = h.run({ maxWraps: 1 }); await entered.promise; await h.f.close();
    let opened = false; const reopening = openFathom(h.deps).then(core => { cores.push(core); opened = true; return core; });
    try { await setImmediate(); expect(opened).toBe(false); expect(await h.run()).toEqual({ kind: 'refused', reason: 'busy' }); }
    finally { release.resolve(); }
    expect(await running).toMatchObject({ kind: 'committed', created: 1, remaining: 1, dispatch: 'blocked' });
    const reopened = await reopening; expect(await reopened.ensureFamilyEpochFanout({ expectedRecord: h.expected })).toMatchObject({ kind: 'committed', existing: 1, created: 1, remaining: 0 });
  });

  it('refuses a read-only second facade before inspecting caller options', async () => {
    const h = await harness(), reader = await openFathom(h.deps); cores.push(reader);
    expect(reader.writable).toBe(false);
    expect(await reader.ensureFamilyEpochFanout({ get expectedRecord(): string { throw Error('no getter in reader'); } })).toEqual({ kind: 'refused', reason: 'not-writer' });
  });

  it('refuses an accepted Snapshot replacement while queued before starting sender reads', async () => {
    const h = await harness(), entered = gate<void>(), release = gate<void>(), queued = gate<void>();
    const writeLock = 'fathom-write-' + dbName(h.deps.device.pubkey), lock = h.locks.withLock.bind(h.locks);
    const blocker = lock(writeLock, async () => { entered.resolve(); await release.promise; }); await entered.promise;
    let calls = 0;
    vi.spyOn(h.locks, 'withLock').mockImplementation((name, fn) => { if (name === writeLock && ++calls === 2) queued.resolve(); return lock(name, fn); });
    const fact = h.s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '92'.repeat(16), op: 'create', set: { date: '2026-10-20', mode: 'write', text: 'accepted before queued fanout' } });
    const received = h.f.receive([fact]), running = h.run(); await queued.promise;
    release.resolve(); await blocker; await received;
    expect(h.f.snapshot()!.ledger.status.get(fact.id)?.kind).toBe('accepted');
    expect(await running).toEqual({ kind: 'refused', reason: 'stale-record' }); expect(await h.wraps()).toEqual([]);
  });

  it('requires a fresh protected source root even when the current session still holds it', async () => {
    const h = await harness(); await h.keys.delete(h.sourceRootName);
    expect(await h.run()).toEqual({ kind: 'refused', reason: 'no-root' }); expect(await h.wraps()).toEqual([]);
  });

  it('fences the actual protected-provider method getter before dispatching its returned function', async () => {
    const h = await harness(), dispatch = vi.fn(async () => null); let closing!: Promise<void>;
    Object.defineProperty(h.keys, 'get', { configurable: true, get() { closing = h.f.close(); return dispatch; } });
    expect(await h.run()).toEqual({ kind: 'refused', reason: 'closed' }); await closing;
    expect(dispatch).not.toHaveBeenCalled(); expect(await h.wraps()).toEqual([]);
  });
});
