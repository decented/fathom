import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { sealFact } from '../events/seal';
import { wireJson } from '../events/wire';
import { rootKeyName, storeEpochKey } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { inProcessLocks, insecureSeededRng, memoryKeyStore, type KeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, type EventRow } from '../store/store';
import { createFiniteReceiver, type FiniteReceiverDeps } from './finite-receive';
import type { FiniteFactReceive, OpenFiniteFactReceiveOptions } from './finite-receive-types';
import type { FactMetadataPage, FactMetadata } from '../store/fact-metadata';
import type { FactInventoryOptions, FactInventoryResult } from './finite-receive-types';

const NOW = 1_800_000_000, ITEM = 'ac'.repeat(16);
const closing: Fathom[] = [];
afterEach(async () => { for (const f of closing.splice(0)) await f.close(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });
const parked = (event: VerifiedEvent) => ({ ...row(event), reason: 'no-key' as const, since: NOW, nextRetry: NOW });
const entry = (text = 'Arrived', item = ITEM) => ({ type: 'entry' as const, item, op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text } });
async function harness(options: { person?: 'mum' | 'sam'; roots?: ('mum' | 'dad' | 'sam' | 'ada')[]; seed?: boolean; record?: (s: ReturnType<typeof scenario>, value: Record<string, unknown>) => void; keys?: (s: ReturnType<typeof scenario>, keys: KeyStore) => Promise<void> } = {}) {
  const s = scenario(); s.standardFamily();
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: s.fx.familyId, op: 'create', set: { record: s.fx.recordEvents.at(-1)! } });
  const keys = memoryKeyStore(), store = memoryStore(), locks = inProcessLocks();
  for (const name of options.roots ?? ['mum', 'dad', 'sam', 'ada']) { const v = s.fx.vaults[name]; await keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32)); }
  await options.keys?.(s, keys);
  let records = [...s.fx.recordEvents];
  if (options.record) { const value = JSON.parse(records.at(-1)!.content) as Record<string, unknown>; options.record(s, value); value.version = 3; records.push(s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify(value) })); }
  await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, options.seed === false ? {} : { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
  const person = options.person ?? 'mum', device = person === 'mum' ? s.fx.devices.mumPhone : s.fx.devices.samPhone;
  let clockHook: (() => void) | undefined;
  const deps = { store, keyStore: keys, locks, clock: { nowSeconds: () => { clockHook?.(); return NOW; } }, rng: insecureSeededRng('finite-receive'), device, person: s.fx.people[person].pubkey, signer: null, outboxEndpoints: browserEndpointCodec };
  const f = await openFathom(deps); closing.push(f);
  const open = async (opts: OpenFiniteFactReceiveOptions = {}): Promise<FiniteFactReceive> => { const result = await f.openFiniteFactReceive(opts); expect(result.kind).toBe('ready'); if (result.kind !== 'ready') throw Error(JSON.stringify(result)); return result.operation; };
  return { s, f, store, keys, locks, deps, open, clockHook: (hook?: () => void) => { clockHook = hook; } };
}

async function ownerHarness() {
  const h = await harness(); let snap = h.f.snapshot(), alive = true, writable = true, config = 'a', access = '1';
  let normalizeHook: (() => void) | undefined;
  const receive = vi.fn(async (_raw: unknown, guard: Parameters<FiniteReceiverDeps['receive']>[1]) => { guard.assertCurrent(); return { admitted: 0 as const, dropped: 1 as const }; });
  const deps: FiniteReceiverDeps = {
    person: h.deps.person, device: h.deps.device.pubkey, open: () => alive, writable: () => writable, snapshot: () => snap,
    configsKey: () => config, keyAccessRevision: () => access, hasAnyReadableEpoch: () => false, canReadEpoch: () => false,
    codec: { ...browserEndpointCodec, normalize: (storage) => { normalizeHook?.(); return browserEndpointCodec.normalize(storage); } },
    locked: async (fn) => fn(), receive,
    factMetadataPage: options => h.store.factMetadataPage(options), factMetadataRevision: async () => (await h.store.factIdsHeld([])).revision,
  };
  const owner = createFiniteReceiver(deps);
  const open = async (opts: OpenFiniteFactReceiveOptions = {}) => { const result = await owner.open(opts); if (result.kind !== 'ready') throw Error(JSON.stringify(result)); return result.operation; };
  return { ...h, owner, open, receive, deps, setSnapshot: (value: typeof snap) => { snap = value; }, setAlive: (value: boolean) => { alive = value; }, setWritable: (value: boolean) => { writable = value; }, setConfig: (value: string) => { config = value; }, setAccess: (value: string) => { access = value; }, normalizeHook: (hook?: () => void) => { normalizeHook = hook; } };
}

function ids(result: FactInventoryResult): string[] {
  expect(result.kind).toBe('ready');
  if (result.kind !== 'ready') throw Error(JSON.stringify(result));
  return result.inventory.points.map(point => point.id);
}
const idOf = (n: number) => n.toString(16).padStart(64, '0');
function metadata(h: Awaited<ReturnType<typeof ownerHarness>>, n: number, fields: Partial<FactMetadata> = {}) {
  return { source: 'events' as const, id: idOf(n), author: h.s.fx.devices.mumPhone.pubkey, tierId: h.s.fx.vaults.mum.tiers.family!, createdAt: NOW,
    epochId: null, header: 'unsupported' as const, barred: false, ...fields };
}
function feed(h: Awaited<ReturnType<typeof ownerHarness>>, rows: FactMetadataPage['rows'], revision = 5) {
  h.deps.factMetadataPage = vi.fn(async (options) => {
    const start = options.after ? rows.findIndex(row => row.source === options.after!.source && row.id === options.after!.id) + 1 : 0;
    const selected = rows.slice(start, start + 256);
    return { rows: selected, after: start + selected.length < rows.length ? { source: selected.at(-1)!.source, id: selected.at(-1)!.id } : null, revision };
  });
  h.deps.factMetadataRevision = vi.fn(async () => revision);
}

describe('actual core inventory privacy and owned cut', () => {
  it('includes readable held and parked facts, never other private or unrequested authors; touches metadata only', async () => {
    const h = await harness({ roots: ['mum'] });
    const own = h.s.fact('mumPhone', 'mum', 'private', entry('Own'));
    const other = h.s.fact('dadPhone', 'dad', 'private', entry('Other'));
    const family = h.s.fact('dadPhone', 'dad', 'family', entry('Parked'));
    const keepers = h.s.fact('dadPhone', 'sam', 'keepers', entry('Guardians'));
    const newer = signDeterministic({ kind: 4460, created_at: NOW, tags: family.tags, content: 'newer-opaque-header' }, h.s.fx.devices.dadPhone.secretKey);
    const stranger = signDeterministic({ kind: 4460, created_at: NOW, tags: family.tags, content: 'opaque-stranger' }, newDeviceKey(insecureSeededRng('inventory-stranger')).secretKey);
    await h.store.commit({ events: { put: [own, other, keepers].map(row) }, parked: { put: [family, newer, stranger].map(parked) } });
    const op = await h.open({ limit: 1 });
    const before = await h.store.readAll(), notification = vi.fn(), off = h.f.subscribe(notification);
    notification.mockClear();
    const commits = vi.spyOn(h.store, 'commit'), reads = ['events', 'parked', 'readAll', 'blob'] as const;
    for (const method of reads) vi.spyOn(h.store, method).mockImplementation(() => { throw Error('payload read'); });
    const result = await op.inventory();
    const selected = ids(result);
    for (const event of [own, keepers, family, newer]) expect(selected).toContain(event.id);
    for (const event of [other, stranger]) expect(selected).not.toContain(event.id);
    expect(h.f.snapshot()!.model.acceptedFactIds.has(newer.id)).toBe(false);
    expect(commits).not.toHaveBeenCalled(); expect(notification).not.toHaveBeenCalled(); off();
    if (result.kind !== 'ready') throw Error('not ready');
    expect(result.inventory.scope.filter).not.toHaveProperty('limit');
    expect(Object.isFrozen(result.inventory)).toBe(true); expect(Object.isFrozen(result.inventory.points)).toBe(true);
    expect(result.inventory.points.every(Object.isFrozen)).toBe(true); expect(Object.isFrozen(result.inventory.scope.filter.authors)).toBe(true);
    for (const method of reads) vi.mocked(h.store[method]).mockRestore();
    expect(await h.store.readAll()).toEqual(before);
    // Inventory does not spend the single ingress attempt.
    expect(await op.ingest(wireJson(family))).toMatchObject({ kind: 'processed', progress: { attempted: 1 } });
  });

  it('checks actual child epoch possession per held row and does not inherit guardian roots', async () => {
    const AUD = 'a7'.repeat(16);
    const h = await harness({ person: 'sam', roots: ['sam'], record(s, value) {
      (value.vaults as { pubkey: string; tiers: Record<string, string> }[]).find(v => v.pubkey === s.fx.people.mum.pubkey)!.tiers['a:' + AUD] = AUD;
    }, async keys(s, keys) {
      const vault = s.fx.vaults.mum, epoch = epochId(1, vault.root);
      await storeEpochKey(keys, AUD, epoch, tierKey(vault.root, epoch, AUD));
    } });
    const make = (n: number) => { const v = h.s.fx.vaults.mum, epoch = epochId(n, v.root); return sealFact({ key: h.s.fx.devices.mumPhone, tierId: AUD, epochId: epoch, tierKey: tierKey(v.root, epoch, AUD), content: { v: 1, l: '999', ...entry() }, counter: 100 + n, createdAt: NOW, rng: insecureSeededRng('inventory-aud-' + n) }); };
    const old = make(1), future = make(2), malformed = signDeterministic({ kind: 4460, created_at: NOW, tags: old.tags, content: 'future-header' }, h.s.fx.devices.mumPhone.secretKey);
    const keepers = h.s.fact('dadPhone', 'sam', 'keepers', entry()), own = h.s.fact('samPhone', 'sam', 'own', entry());
    await h.store.commit({ parked: { put: [old, future, malformed, keepers, own].map(parked) } });
    const op = await h.open(), selected = ids(await op.inventory());
    expect(selected).toContain(old.id); expect(selected).toContain(own.id);
    for (const ev of [future, malformed, keepers]) expect(selected).not.toContain(ev.id);
    op.cancel();
    // Holding a guardian root in the child profile is never actual child epoch proof.
    await h.keys.put(rootKeyName(h.s.fx.vaults.mum.vaultId, rootFingerprint(h.s.fx.vaults.mum.root)), fromHex(h.s.fx.vaults.mum.root, 32));
    await h.f.refreshKeys();
    const refreshed = await h.open({ ids: [future.id] });
    expect(ids(await refreshed.inventory())).not.toContain(future.id);
    const commit = vi.spyOn(h.store, 'commit');
    expect(await refreshed.ingest(wireJson(future))).toMatchObject({ kind: 'processed', admitted: 0, dropped: 1 });
    expect(commit).not.toHaveBeenCalled();
  });

  it('deduplicates source copies, honors typed event barriers and returns a fresh cut after erasure', async () => {
    const h = await harness(), a = h.s.fact('mumPhone', 'mum', 'family', entry('A')), b = h.s.fact('dadPhone', 'dad', 'family', entry('B'));
    await h.store.commit({ events: { put: [a, b].map(row) }, parked: { put: [parked(a)] }, deleted: { put: [{ type: 'blob', id: a.id, cause: idOf(999), author: null, c: null, at: NOW }, { type: 'event', id: b.id, cause: idOf(999), author: null, c: null, at: NOW }] } });
    const op = await h.open(), first = await op.inventory();
    expect(ids(first).filter(id => id === a.id)).toHaveLength(1); expect(ids(first)).not.toContain(b.id);
    await h.store.commit({ events: { del: [a.id] }, parked: { del: [a.id] } });
    expect(ids(await op.inventory())).not.toContain(a.id); expect(ids(first)).toContain(a.id);
    expect(op.signal.aborted).toBe(false); // Local cuts are not erasure-retired network leases.
  });
});

describe('bounded inventory capture and malformed storage', () => {
  it('retains the requested-ID refinement in the frozen scope and skips unrelated unsafe times', async () => {
    const h = await ownerHarness(); feed(h, [metadata(h, 1, { createdAt: -1 }), metadata(h, 2), metadata(h, 3)]);
    const source = [idOf(2), idOf(2)], op = await h.open({ ids: source }); source[0] = idOf(1);
    const result = await op.inventory(); expect(ids(result)).toEqual([idOf(2)]);
    if (result.kind !== 'ready') throw Error('not ready');
    expect(result.inventory.scope.filter.ids).toEqual([idOf(2)]); expect(Object.isFrozen(result.inventory.scope.filter.ids)).toBe(true);
    expect(result.inventory.scope.filter).not.toHaveProperty('limit');
  });
  it.each([undefined, 16384])('keeps every same-second full ID at the exact eligible cap %s', async (maxItems) => {
    const h = await ownerHarness(), count = maxItems ?? 4096;
    feed(h, Array.from({ length: count }, (_, n) => metadata(h, n + 1)));
    const op = await h.open(), result = await op.inventory(maxItems === undefined ? undefined : { maxItems });
    expect(ids(result)).toEqual(Array.from({ length: count }, (_, n) => idOf(n + 1)));
    expect(h.deps.factMetadataPage).toHaveBeenCalledTimes(count / 256);
    expect(h.deps.factMetadataRevision).toHaveBeenCalledOnce();
    feed(h, Array.from({ length: count + 1 }, (_, n) => metadata(h, n + 1)));
    expect(await op.inventory(maxItems === undefined ? undefined : { maxItems })).toEqual({ kind: 'refused', reason: 'scope-too-large' });
    expect(op.signal.aborted).toBe(false);
  });
  it('counts unreadable rows against the scan cap; exact end can succeed and a continuation refuses', async () => {
    const h = await ownerHarness(), rows = Array.from({ length: 65536 }, (_, n) => metadata(h, n + 1, { tierId: h.s.fx.vaults.dad.tiers.private! }));
    feed(h, rows); const op = await h.open(); expect(ids(await op.inventory())).toEqual([]);
    expect(h.deps.factMetadataPage).toHaveBeenCalledTimes(256);
    feed(h, [...rows, metadata(h, 65537)]);
    expect(await op.inventory()).toEqual({ kind: 'refused', reason: 'scope-too-large' });
    expect(h.deps.factMetadataPage).toHaveBeenCalledTimes(256); expect(h.deps.factMetadataRevision).not.toHaveBeenCalled();
  });
  it.each([null, [], { maxItems: 0 }, { maxItems: 16385 }, { maxItems: 1.5 }, { maxItems: null }, { authors: [] }, { signal: new AbortController().signal }])('refuses closed invalid options %j without storage or retiring the capability', async (options) => {
    const h = await ownerHarness(); feed(h, []); const op = await h.open();
    expect(await op.inventory(options as unknown as FactInventoryOptions)).toEqual({ kind: 'refused', reason: 'invalid-options' });
    expect(h.deps.factMetadataPage).not.toHaveBeenCalled(); expect(op.signal.aborted).toBe(false);
  });
  it('captures the maxItems getter once after physical reservation; nested work stays busy', async () => {
    const h = await ownerHarness(); feed(h, [metadata(h, 1)]); const op = await h.open(); let reads = 0, nested: Promise<unknown> | undefined;
    expect(ids(await op.inventory({ get maxItems() { reads++; nested = op.ingest('{}'); return 1; } }))).toEqual([idOf(1)]);
    expect(reads).toBe(1); expect(await nested).toMatchObject({ kind: 'refused', reason: 'busy' });
  });
  it('leaves out a fact whose time no relay can be asked about, and names every other one', async () => {
    const h = await ownerHarness(), unsafe = Number.MAX_SAFE_INTEGER + 1;
    feed(h, [metadata(h, 1, { tierId: h.s.fx.vaults.dad.tiers.private!, createdAt: -1 }), metadata(h, 2, { createdAt: unsafe }), metadata(h, 3, { createdAt: NOW }), metadata(h, 4, { createdAt: -1 })]);
    const bounded = await h.open({ since: NOW, until: NOW }); expect(ids(await bounded.inventory())).toEqual([idOf(3)]); bounded.cancel();
    const op = await h.open(); expect(ids(await op.inventory())).toEqual([idOf(3)]); expect(op.signal.aborted).toBe(false);
    // A time left out takes no place in the count.
    expect(ids(await op.inventory({ maxItems: 1 }))).toEqual([idOf(3)]);
  });
  it.each(['oversized', 'nonmonotone', 'empty-next', 'wrong-next', 'bad-revision', 'changed-revision', 'conflict', 'unknown-field', 'bad-row'])('refuses %s without partial output', async (which) => {
    const h = await ownerHarness(), op = await h.open();
    let page: FactMetadataPage = { rows: [metadata(h, 1)], after: null, revision: 1 };
    if (which === 'oversized') page.rows = Array.from({ length: 257 }, (_, n) => metadata(h, n + 1));
    if (which === 'nonmonotone') page.rows = [metadata(h, 2), metadata(h, 1)];
    if (which === 'empty-next') { page.rows = []; page.after = { source: 'events', id: idOf(1) }; }
    if (which === 'wrong-next') page.after = { source: 'events', id: idOf(2) };
    if (which === 'bad-revision') page.revision = -1;
    if (which === 'changed-revision') page.after = { source: 'events', id: idOf(1) };
    if (which === 'conflict') page.rows = [metadata(h, 1), metadata(h, 1, { source: 'parked', createdAt: NOW + 1 })];
    if (which === 'unknown-field') Object.assign(page.rows[0]!, { extra: 'bad' });
    if (which === 'bad-row') page.rows[0]!.id = 'invalid';
    h.deps.factMetadataPage = vi.fn(async () => page);
    h.deps.factMetadataRevision = vi.fn(async () => 1);
    if (which === 'changed-revision') vi.mocked(h.deps.factMetadataPage).mockResolvedValueOnce(page).mockResolvedValueOnce({ rows: [], after: null, revision: 2 });
    expect(await op.inventory()).toEqual({ kind: 'refused', reason: 'storage-error' });
    expect(h.deps.factMetadataRevision).not.toHaveBeenCalled();
  });
});

describe('inventory read settlement and reentry', () => {
  it('shares admission with a blocked actual ingress read', async () => {
    const h = await harness(), op = await h.open(), entered = deferred<void>(), release = deferred<void>(), read = h.store.readAll.bind(h.store);
    vi.spyOn(h.store, 'readAll').mockImplementationOnce(async () => { entered.resolve(); await release.promise; return read(); });
    const metadata = vi.spyOn(h.store, 'factMetadataPage');
    const pending = op.ingest(wireJson(h.s.fact('dadPhone', 'dad', 'family', entry()))); await entered.promise;
    expect(await op.inventory()).toEqual({ kind: 'refused', reason: 'busy' }); expect(metadata).not.toHaveBeenCalled();
    release.resolve(); await pending; expect(ids(await op.inventory()).length).toBeGreaterThan(0);
  });

  it.each(['page', 'revision'] as const)('close promptly revokes while retaining blocked raw %s ownership', async which => {
    const h = await harness(), op = await h.open(), entered = deferred<void>(), release = deferred<void>();
    if (which === 'page') { const read = h.store.factMetadataPage.bind(h.store); vi.spyOn(h.store, 'factMetadataPage').mockImplementationOnce(async options => { entered.resolve(); await release.promise; return read(options); }); }
    else { const read = h.store.factIdsHeld.bind(h.store); vi.spyOn(h.store, 'factIdsHeld').mockImplementationOnce(async input => { expect(input).toEqual([]); entered.resolve(); await release.promise; return read(input); }); }
    const pending = op.inventory(); await entered.promise; const closed = h.f.close();
    expect(op.signal.aborted).toBe(true); let settled = false; void pending.then(() => { settled = true; });
    expect(await op.inventory()).toEqual({ kind: 'refused', reason: 'busy' }); expect(settled).toBe(false);
    release.resolve(); expect(await pending).toEqual({ kind: 'refused', reason: 'closed' }); await closed;
  });

  it('observes rejected raw work, reports fixed storage errors, and permits a later capture', async () => {
    const h = await ownerHarness(); feed(h, [metadata(h, 1)]); const op = await h.open();
    vi.mocked(h.deps.factMetadataPage).mockRejectedValueOnce(Error('private platform message'));
    expect(await op.inventory()).toEqual({ kind: 'refused', reason: 'storage-error' });
    expect(ids(await op.inventory())).toEqual([idOf(1)]);
    vi.mocked(h.deps.factMetadataRevision).mockRejectedValueOnce(Error('private revision message'));
    expect(await op.inventory()).toEqual({ kind: 'refused', reason: 'storage-error' });
    expect(ids(await op.inventory())).toEqual([idOf(1)]);
  });
  it.each(['close', 'refresh'] as const)('revalidates %s after delayed outer lock resolution before returning a cut', async (which) => {
    const h = await ownerHarness(); feed(h, [metadata(h, 1)]); const op = await h.open(), entered = deferred<void>(), release = deferred<void>();
    h.deps.locked = async fn => { const result = await fn(); entered.resolve(); await release.promise; return result; };
    const pending = op.inventory(); await entered.promise;
    if (which === 'close') h.owner.close(); else h.owner.refresh();
    expect(await h.owner.open({})).toEqual({ kind: 'refused', reason: 'busy' });
    release.resolve(); expect(await pending).toEqual({ kind: 'refused', reason: which === 'close' ? 'closed' : 'stale-scope' });
  });
  it.each(['page', 'revision', 'queued-lock'] as const)('retains physical reservation through cancelled actual %s settlement', async (which) => {
    const h = await ownerHarness(); feed(h, [metadata(h, 1)]);
    const op = await h.open(), entered = deferred<void>(), release = deferred<void>();
    if (which === 'queued-lock') h.deps.locked = async fn => { entered.resolve(); await release.promise; return fn(); };
    if (which === 'page') { const read = h.deps.factMetadataPage; h.deps.factMetadataPage = vi.fn(async (options, guard) => { entered.resolve(); await release.promise; return read(options, guard); }); }
    if (which === 'revision') h.deps.factMetadataRevision = vi.fn(async () => { entered.resolve(); await release.promise; return 5; });
    const pending = op.inventory(); await entered.promise;
    op.cancel(); expect(op.signal.aborted).toBe(true);
    let settled = false; void pending.then(() => { settled = true; });
    for (let n = 0; n < 5; n++) {
      expect(await h.owner.open({})).toEqual({ kind: 'refused', reason: 'busy' });
      expect(await op.ingest('{}')).toMatchObject({ kind: 'refused', reason: 'busy' });
      expect(await op.inventory()).toEqual({ kind: 'refused', reason: 'busy' });
    }
    expect(settled).toBe(false); expect(h.receive).not.toHaveBeenCalled();
    if (which === 'queued-lock') expect(h.deps.factMetadataPage).not.toHaveBeenCalled();
    if (which === 'page') expect(h.deps.factMetadataRevision).not.toHaveBeenCalled();
    release.resolve(); expect(await pending).toEqual({ kind: 'refused', reason: 'cancelled' });
    h.deps.locked = async fn => fn(); const next = await h.open(); op.cancel(); expect(next.signal.aborted).toBe(false);
  });

  it.each(['close', 'keys', 'config', 'snapshot'] as const)('refuses %s changes during a raw page, before another read', async (which) => {
    const h = await ownerHarness(); feed(h, [metadata(h, 1)]); const op = await h.open(), entered = deferred<void>(), release = deferred<void>();
    h.deps.factMetadataPage = vi.fn(async () => { entered.resolve(); await release.promise; return { rows: [metadata(h, 1)], after: null, revision: 5 }; });
    const pending = op.inventory(); await entered.promise;
    if (which === 'close') h.owner.close();
    if (which === 'keys') h.setAccess('changed');
    if (which === 'config') h.setConfig('changed');
    if (which === 'snapshot') h.setSnapshot({ ...h.f.snapshot()! });
    release.resolve();
    expect(await pending).toEqual({ kind: 'refused', reason: which === 'close' ? 'closed' : 'stale-scope' });
    expect(h.deps.factMetadataRevision).not.toHaveBeenCalled();
  });

  it('catches erasure after the final page transaction via the final revision fence', async () => {
    const h = await harness(), event = h.s.fact('mumPhone', 'mum', 'family', entry());
    await h.store.commit({ events: { put: [row(event)] } });
    const op = await h.open(), read = h.store.factMetadataPage.bind(h.store);
    vi.spyOn(h.store, 'factMetadataPage').mockImplementationOnce(async options => {
      const page = await read(options);
      await h.store.commit({ events: { del: [event.id] } });
      return page;
    });
    expect(await op.inventory()).toEqual({ kind: 'refused', reason: 'storage-error' });
    expect(ids(await op.inventory())).not.toContain(event.id);
  });

  it.each(['factMetadataPage', 'factIdsHeld'] as const)('checks revocation after actual Store.%s method lookup before dispatch', async (method) => {
    const h = await harness(), op = await h.open(), raw = h.store[method].bind(h.store), dispatch = vi.fn(raw);
    Object.defineProperty(h.store, method, { configurable: true, get() { op.cancel(); return dispatch; } });
    expect(await op.inventory()).toEqual({ kind: 'refused', reason: 'cancelled' }); expect(dispatch).not.toHaveBeenCalled();
    Object.defineProperty(h.store, method, { configurable: true, value: raw, writable: true });
  });

  it('checks option-getter cancellation before locking or reading and codec reentry before dispatch', async () => {
    const h = await ownerHarness(); feed(h, []); const op = await h.open(), lock = vi.fn(); h.deps.locked = async fn => { lock(); return fn(); };
    expect(await op.inventory({ get maxItems() { op.cancel(); return 1; } })).toEqual({ kind: 'refused', reason: 'cancelled' });
    expect(lock).not.toHaveBeenCalled();
    const next = await h.open(); h.normalizeHook(() => { h.normalizeHook(); next.cancel(); });
    expect(await next.inventory()).toEqual({ kind: 'refused', reason: 'cancelled' }); expect(h.deps.factMetadataPage).not.toHaveBeenCalled();
  });

  it('stops immediately after a reentrant epoch check, even if the callback grants readability', async () => {
    const h = await ownerHarness(), AUD = 'a7'.repeat(16), snap = h.f.snapshot()!, record = snap.ledger.record;
    h.deps.person = h.s.fx.people.sam.pubkey; h.deps.device = h.s.fx.devices.samPhone.pubkey;
    h.setSnapshot({ ...snap, ledger: { ...snap.ledger, record: { ...record, vaults: record.vaults.map(v => v.pubkey === h.s.fx.people.mum.pubkey ? { ...v, tiers: { ...v.tiers, ['a:' + AUD]: AUD } } : v) } } });
    h.deps.hasAnyReadableEpoch = () => true;
    feed(h, [metadata(h, 1, { tierId: AUD, header: 'known', epochId: epochId(1, h.s.fx.vaults.mum.root) }), metadata(h, 2, { tierId: AUD, header: 'known', epochId: epochId(1, h.s.fx.vaults.mum.root) })]);
    const op = await h.open(); h.deps.canReadEpoch = vi.fn(() => { op.cancel(); return true; });
    expect(await op.inventory()).toEqual({ kind: 'refused', reason: 'cancelled' });
    expect(h.deps.canReadEpoch).toHaveBeenCalledOnce(); expect(h.deps.factMetadataRevision).not.toHaveBeenCalled();
  });
});
