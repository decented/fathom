import { finalizeEvent } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../../test/fake-signer';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { openIdbStore } from '../../platform/idb/idb-store';
import { fromHex } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import { newDeviceKey } from '../events/fact-event';
import { openExport, writeExport } from '../export/export';
import { readFactTags } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { rootKeyName, storeEpochKey } from '../keys/keyring';
import { readSealedMeta, RECORD_FANOUT_META_PREFIX } from '../keys/meta-seal';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { OpeningScope } from '../opening';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { dbName, META, type EventRow, type Store, type StoreTestHooks } from '../store/store';
import { buildRecordWrap } from './record-wrap';

const NOW = 1800000000, closing: Fathom[] = [], stores: Store[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const f of closing.splice(0)) await f.close(); for (const store of stores.splice(0)) await store.close(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });
async function harness(options: { person?: 'mum' | 'dad' | 'sam'; next?: boolean; idb?: boolean; seedVersion?: number } = {}) {
  const s = scenario(); s.standardFamily();
  const person = options.person ?? 'mum', device = s.fx.devices[person === 'mum' ? 'mumPhone' : person === 'dad' ? 'dadPhone' : 'samPhone'];
  const records = [...s.fx.recordEvents], original = records.at(-1)!;
  const next = (version = 3, patch: Record<string, unknown> = {}, author: 'mum' | 'dad' = 'mum') => s.fx.signAs(author, { kind: 4464, created_at: NOW + version, tags: [], content: JSON.stringify({ ...JSON.parse(original.content), version, ...patch }) });
  if (options.next) records.push(next());
  if (options.seedVersion) { records.splice(0, records.length, next(options.seedVersion)); }
  const keys = memoryKeyStore(), hooks: StoreTestHooks = {}, locks = inProcessLocks();
  const store = options.idb ? await openIdbStore({ factory: new IDBFactory(), devicePubkey: device.pubkey, hooks }) : memoryStore(hooks); stores.push(store);
  for (const name of person === 'mum' ? ['mum', 'dad', 'sam', 'ada'] as const : person === 'dad' ? ['dad'] as const : []) {
    const vault = s.fx.vaults[name]; await keys.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  }
  // A recipient holds only authorized fixed-tier epochs from other vaults, never their roots/private tier.
  if (person !== 'mum') for (const name of ['mum', 'dad', 'sam', 'ada'] as const) if (name !== person) {
    const vault = s.fx.vaults[name];
    const tierNames: ('family' | 'own' | 'keepers')[] = person === 'dad' ? ['family', 'own', 'keepers'] : ['family'];
    for (const tierName of tierNames) {
      const tier = vault.tiers[tierName]; if (!tier) continue;
      const epoch = epochId(1, vault.root), key = tierKey(vault.root, epoch, tier);
      try { await storeEpochKey(keys, tier, epoch, key); } finally { key.fill(0); }
    }
  }
  if (person === 'sam') { const vault = s.fx.vaults.sam, tier = vault.tiers.own!, epoch = epochId(1, vault.root), key = tierKey(vault.root, epoch, tier); try { await storeEpochKey(keys, tier, epoch, key); } finally { key.fill(0); } }
  await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
  const rng = insecureSeededRng('device-record-receive'), deps = { store, keyStore: keys, locks, rng, clock: fixedClock(NOW), device, person: s.fx.people[person].pubkey, signer: null, outboxEndpoints: browserEndpointCodec };
  const f = await openFathom(deps); closing.push(f);
  const head = () => f.snapshot()!.ledger.record.eventId;
  const wrap = (record: VerifiedEvent, recipient = device.pubkey, sender = s.fx.devices.mumPhone) => {
    const scope = new OpeningScope();
    try { return buildRecordWrap({ record, device: sender, recipient, rng: insecureSeededRng('device-receive-' + record.id + recipient), clock: fixedClock(NOW), scope }); }
    finally { scope.cancel(); }
  };
  const custom = (record: VerifiedEvent): string => {
    const sender = s.fx.devices.mumPhone, random = insecureSeededRng('custom-' + record.id);
    const key = nip44.getConversationKey(sender.secretKey, device.pubkey);
    const ephemeral = newDeviceKey(random), outerKey = nip44.getConversationKey(ephemeral.secretKey, device.pubkey);
    try {
      const seal = finalizeEvent({ kind: 13, created_at: NOW, tags: [], content: nip44.encrypt(wireJson(record), key, random.bytes(32)) }, sender.secretKey);
      return wireJson(verifySignedEvent(finalizeEvent({ kind: 1059, created_at: NOW, tags: [['p', device.pubkey]], content: nip44.encrypt(wireJson(seal), outerKey, random.bytes(32)) }, ephemeral.secretKey))!);
    } finally { key.fill(0); outerKey.fill(0); ephemeral.secretKey.fill(0); }
  };
  const accept = (record: VerifiedEvent, signal?: AbortSignal) => f.acceptDeviceRecordEnvelope(wrap(record).wire, { expectedRecord: head(), ...(signal ? { signal } : {}) });
  return { s, f, store, keys, hooks, locks, rng, deps, device, records, next, head, wrap, custom, accept };
}

describe('actual device record adoption', () => {
  it.each(['close', 'refresh'] as const)('keeps actual durable acceptance across idle setup retirement reentry during adoption (%s)', async action => {
    const h = await harness(), issued = await h.f.issueDeviceSetupSource(); expect(issued.kind).toBe('issued'); if (issued.kind !== 'issued') return;
    const observer = vi.fn(), record = h.next(); let reentered!: Promise<void>;
    h.f.subscribe(observer); issued.signal.addEventListener('abort', () => { reentered = action === 'close' ? h.f.close() : h.f.refreshKeys(); }, { once: true });
    expect(await h.accept(record)).toEqual({ kind: 'accepted', change: 'advanced', recordId: record.id });
    await reentered;
    if (action === 'close') { expect(observer).not.toHaveBeenCalled(); expect(h.f.snapshot()).toBeNull(); }
    else { expect(h.head()).toBe(record.id); expect(observer).toHaveBeenCalledTimes(1); await h.f.close(); }
    const reopened = await openFathom(h.deps); closing.push(reopened); expect(reopened.snapshot()!.ledger.record.eventId).toBe(record.id);
  });

  it('closes genuine fanout→recipient, preserving exact signed record/ciphertext with no signer or outgoing authority', async () => {
    const source = await harness({ next: true }), target = await harness({ person: 'dad' });
    expect(await source.f.ensureRecordFanout({ expectedRecord: source.head() })).toMatchObject({ kind: 'committed', dispatch: 'blocked' });
    const envelope = (await source.store.events()).find(value => value.kind === 1059 && JSON.parse(value.wire).tags[0]?.[1] === target.device.pubkey)!;
    expect(envelope).toBeDefined(); const before = { counter: await target.store.meta(META.counter), outbox: await target.store.outbox() };
    const old = target.head(), finite = await target.f.openFiniteFactReceive({}); expect(finite.kind).toBe('ready');
    let retiredBeforeObserver = false; target.f.subscribe(() => { retiredBeforeObserver = finite.kind === 'ready' && finite.operation.signal.aborted; });
    expect(await target.f.acceptDeviceRecordEnvelope(envelope.wire, { expectedRecord: old })).toEqual({ kind: 'accepted', change: 'advanced', recordId: source.head() });
    expect(retiredBeforeObserver).toBe(true); expect(target.head()).toBe(source.head());
    expect((await target.store.events()).find(value => value.id === envelope.id)).toMatchObject({ wire: envelope.wire, authored: false });
    expect(await readSealedMeta(target.store, target.keys, META.records)).toBe(JSON.stringify(source.records.map(wireJson)));
    expect({ counter: await target.store.meta(META.counter), outbox: await target.store.outbox() }).toEqual(before);
    expect(await target.store.metaHasPrefix(RECORD_FANOUT_META_PREFIX)).toBe(false);
    const file = await writeExport({ store: target.store, keyStore: target.keys, device: target.device, person: target.deps.person, record: target.f.snapshot()!.ledger.record, app: 'device-record-test', rng: insecureSeededRng('device-record-export'), clock: fixedClock(NOW) });
    const exported = await openExport(file, fakeSigner({ key: target.s.fx.people.dad.key }));
    expect(exported && !('signerError' in exported) && exported.events.includes(envelope.wire)).toBe(true);
    expect(exported && !('signerError' in exported) && exported.records.map(value => value.id).sort()).toEqual(source.records.map(value => value.id).sort());

    expect(target.f.canReadEpoch(target.s.fx.vaults.mum.tiers.private!, epochId(1, target.s.fx.vaults.mum.root))).toBe(false);
    const commit = vi.spyOn(target.store, 'commit');
    expect(await target.f.acceptDeviceRecordEnvelope(envelope.wire, { expectedRecord: target.head() })).toEqual({ kind: 'unchanged' }); expect(commit).not.toHaveBeenCalled();
  });
  it.each([false, true])('rolls back failed candidate state and reopens only actual committed authority (idb=%s)', async idb => {
    const h = await harness({ idb }), old = h.head(), next = h.next(), envelope = h.wrap(next);
    let fail = true; h.hooks.beforeComplete = write => { if (fail && write.events?.put?.some(value => value.kind === 1059)) throw Error('atomic failure'); };
    expect(await h.f.acceptDeviceRecordEnvelope(envelope.wire, { expectedRecord: old })).toEqual({ kind: 'refused', reason: 'storage-error' });
    expect(h.head()).toBe(old); expect((await h.store.events()).some(value => value.id === envelope.event.id)).toBe(false);
    expect(await readSealedMeta(h.store, h.keys, META.records)).toBe(JSON.stringify(h.records.map(wireJson)));
    fail = false; expect(await h.accept(next)).toEqual({ kind: 'accepted', change: 'advanced', recordId: next.id });
    await h.f.close(); const reopened = await openFathom(h.deps); closing.push(reopened); expect(reopened.snapshot()!.ledger.record.eventId).toBe(next.id);
  });
  it('holds a missing predecessor without seed adoption, then retries the already-held outer explicitly', async () => {
    const h = await harness(), old = h.head(), v3 = h.next(), v4 = h.next(4), envelope = h.wrap(v4);
    expect(await h.f.acceptDeviceRecordEnvelope(envelope.wire, { expectedRecord: old })).toEqual({ kind: 'held', reason: 'missing-record' });
    expect(h.head()).toBe(old); expect((await h.store.events()).some(value => value.id === envelope.event.id)).toBe(true);
    expect(await h.accept(v3)).toMatchObject({ kind: 'accepted', recordId: v3.id });
    expect(await h.f.acceptDeviceRecordEnvelope(envelope.wire, { expectedRecord: h.head() })).toEqual({ kind: 'accepted', change: 'advanced', recordId: v4.id });
  });
  it('never lowers a seeded floor and stores no fresh outer for an older or unchanged record', async () => {
    const h = await harness({ seedVersion: 3 }), before = await h.store.readAll(), head = h.head();
    expect(await h.accept(h.next(1))).toEqual({ kind: 'unchanged' }); expect(await h.accept(h.next(2))).toEqual({ kind: 'unchanged' });
    expect(h.head()).toBe(head); expect(await h.store.readAll()).toEqual(before);
    expect(await h.accept(h.next(4))).toMatchObject({ kind: 'accepted', recordId: h.next(4).id });
  });
});

function orderedCandidate(h: Awaited<ReturnType<typeof harness>>, version: number, relative: string, less: boolean, patch: Record<string, unknown> = {}) {
  for (let nonce = 0; nonce < 512; nonce++) {
    const candidate = h.next(version, { ...patch, nonce });
    if ((candidate.id < relative) === less) return candidate;
  }
  throw Error('fixture failed to find ordered signed candidate');
}

describe('record chain authority and held admission', () => {
  it('requires an exact current head, trusted family, and the active writer before any receive work', async () => {
    const h = await harness(), record = h.next(), envelope = h.wrap(record), commit = vi.spyOn(h.store, 'commit');
    expect(await h.f.acceptDeviceRecordEnvelope(envelope.wire, { expectedRecord: 'ff'.repeat(32) })).toEqual({ kind: 'refused', reason: 'stale-record' });
    const reader = await openFathom(h.deps); closing.push(reader); expect(reader.writable).toBe(false); commit.mockClear();
    expect(await reader.acceptDeviceRecordEnvelope(envelope.wire, { expectedRecord: h.head() })).toEqual({ kind: 'refused', reason: 'not-writer' }); expect(commit).not.toHaveBeenCalled();
    const emptyStore = memoryStore(); stores.push(emptyStore);
    const empty = await openFathom({ ...h.deps, store: emptyStore, keyStore: memoryKeyStore(), locks: inProcessLocks() }); closing.push(empty);
    expect(await empty.acceptDeviceRecordEnvelope(envelope.wire, { expectedRecord: h.head() })).toEqual({ kind: 'refused', reason: 'no-family' });
    await reader.close(); expect(await reader.acceptDeviceRecordEnvelope(envelope.wire, { expectedRecord: h.head() })).toEqual({ kind: 'refused', reason: 'closed' });
  });
  it('refuses a foreign family even when its signed record and device envelopes are valid', async () => {
    const h = await harness(), record = h.next(3, { family_id: 'ab'.repeat(16) }), before = await h.store.readAll();
    expect(await h.accept(record)).toEqual({ kind: 'refused', reason: 'invalid-envelope' }); expect(await h.store.readAll()).toEqual(before);
  });

  it('follows a genuine managing-guardian handover, rejecting the former manager afterwards', async () => {
    const h = await harness(), handover = h.next(3, { handover_to: h.s.fx.people.dad.pubkey });
    expect(await h.accept(handover)).toMatchObject({ kind: 'accepted', recordId: handover.id });
    expect(await h.accept(h.next(4))).toEqual({ kind: 'refused', reason: 'invalid-envelope' });
    const successor = h.next(4, { managing: h.s.fx.people.dad.pubkey }, 'dad');
    expect(await h.accept(successor)).toEqual({ kind: 'accepted', change: 'advanced', recordId: successor.id });
  });
  it('permits an unbound forwarder to carry a genuine record without trusting that forwarder to author one', async () => {
    const h = await harness(), record = h.next(), stranger = newDeviceKey(insecureSeededRng('unknown-forwarder'));
    try {
      expect(await h.f.acceptDeviceRecordEnvelope(h.wrap(record, h.device.pubkey, stranger).wire, { expectedRecord: h.head() })).toMatchObject({ kind: 'accepted', recordId: record.id });
      const unauthorized = h.next(4, { managing: h.s.fx.people.dad.pubkey }, 'dad');
      expect(await h.accept(unauthorized)).toEqual({ kind: 'refused', reason: 'invalid-envelope' });
    } finally { stranger.secretKey.fill(0); }
  });
  it('replaces a complete current-head lower-ID tie but stores no fresh outer for a losing tie', async () => {
    const h = await harness({ next: true }), old = h.head(), lower = orderedCandidate(h, 3, old, true);
    expect(await h.accept(lower)).toEqual({ kind: 'accepted', change: 'tie-replaced', recordId: lower.id });
    const before = await h.store.readAll(), higher = orderedCandidate(h, 3, lower.id, false);
    expect(await h.accept(higher)).toEqual({ kind: 'unchanged' }); expect(await h.store.readAll()).toEqual(before);
  });
  it('holds an earlier fork that would shorten accepted history, without poisoning subsequent rebuilds', async () => {
    const h = await harness({ next: true }), old = h.head(), wires = await readSealedMeta(h.store, h.keys, META.records);
    const fork = orderedCandidate(h, 2, h.records[1]!.id, true, { handover_to: h.s.fx.people.dad.pubkey });
    expect(await h.accept(fork)).toEqual({ kind: 'held', reason: 'conflicting-history' }); expect(h.head()).toBe(old);
    expect(await readSealedMeta(h.store, h.keys, META.records)).toBe(wires);
    await h.f.receive([]); expect(h.head()).toBe(old);
    expect(await h.accept(h.next(4))).toMatchObject({ kind: 'accepted', recordId: h.next(4).id });
  });
  it('can learn a signed mode2 stop and a later return to mode2', async () => {
    const h = await harness(), stop = h.next(3, { storage: { mode: 1 } });
    expect(await h.accept(stop)).toMatchObject({ kind: 'accepted', recordId: stop.id });
    expect(await h.f.openFiniteFactReceive({})).toEqual({ kind: 'refused', reason: 'not-mode2' });
    const resume = h.next(4); expect(await h.accept(resume)).toMatchObject({ kind: 'accepted', recordId: resume.id });
    const finite = await h.f.openFiniteFactReceive({}); expect(finite.kind).toBe('ready'); if (finite.kind === 'ready') finite.operation.cancel();
  });
  it('holds a fully signed newer format as ciphertext without interpreting or adopting it', async () => {
    const h = await harness(), old = h.head(), before = await readSealedMeta(h.store, h.keys, META.records);
    const record = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ v: 2, family_id: h.s.fx.familyId, unknown_future: true }) });
    const wire = h.custom(record);
    expect(await h.f.acceptDeviceRecordEnvelope(wire, { expectedRecord: old })).toEqual({ kind: 'held', reason: 'newer-format' });
    expect(h.head()).toBe(old); expect(await readSealedMeta(h.store, h.keys, META.records)).toBe(before);
    expect((await h.store.events()).some(value => value.wire === wire)).toBe(true);
    const commit = vi.spyOn(h.store, 'commit');
    expect(await h.f.acceptDeviceRecordEnvelope(wire, { expectedRecord: old })).toEqual({ kind: 'held', reason: 'newer-format' }); expect(commit).not.toHaveBeenCalled();
  });
  it.each(['outer', 'record'] as const)('honors typed EVENT barriers for the %s while equal BLOB hashes grant no event barrier', async which => {
    const h = await harness(), record = h.next(), envelope = h.wrap(record), id = which === 'outer' ? envelope.event.id : record.id;
    await h.store.commit({ deleted: { put: [{ type: 'event', id, cause: 'fe'.repeat(32), author: null, c: null, at: NOW }] } });
    const commit = vi.spyOn(h.store, 'commit');
    expect(await h.f.acceptDeviceRecordEnvelope(envelope.wire, { expectedRecord: h.head() })).toEqual({ kind: 'refused', reason: 'barred' }); expect(commit).not.toHaveBeenCalled();
    await h.store.commit({ deleted: { del: [{ type: 'event', id }], put: [{ type: 'blob', id, cause: 'fe'.repeat(32), author: null, c: null, at: NOW }] } });
    expect(await h.f.acceptDeviceRecordEnvelope(envelope.wire, { expectedRecord: h.head() })).toMatchObject({ kind: 'accepted', recordId: record.id });
  });
  it('allows an existing member to learn their valid removal and then refuses further record work', async () => {
    const h = await harness({ person: 'dad' }), dad = h.s.fx.people.dad.pubkey, body = JSON.parse(h.records[1]!.content);
    const devices = { ...body.devices }; delete devices[dad];
    const record = h.next(3, { guardians: body.guardians.filter((value: { pubkey: string }) => value.pubkey !== dad), vaults: body.vaults.filter((value: { pubkey: string }) => value.pubkey !== dad), devices });
    expect(await h.accept(record)).toEqual({ kind: 'accepted', change: 'advanced', recordId: record.id });
    expect(h.f.snapshot()!.ledger.record.guardians.some(value => value.pubkey === dad)).toBe(false);
    expect(await h.accept(h.next(4))).toEqual({ kind: 'refused', reason: 'not-member' });
  });
  it('enforces the256 held-row edge without limiting genuine advancing adoption', async () => {
    const h = await harness(), pending = h.next(4), wire = h.wrap(pending).wire;
    const fillers = Array.from({ length: 255 }, (_, index) => row(signDeterministic({ kind: 1059, created_at: NOW + index, tags: [['p', h.device.pubkey]], content: 'other-purpose' }, h.s.fx.devices.mumPhone.secretKey)));
    await h.store.commit({ events: { put: fillers } });
    expect(await h.f.acceptDeviceRecordEnvelope(wire, { expectedRecord: h.head() })).toEqual({ kind: 'held', reason: 'missing-record' });
    expect((await h.store.events()).filter(value => value.kind === 1059)).toHaveLength(256);
    const commit = vi.spyOn(h.store, 'commit');
    expect(await h.f.acceptDeviceRecordEnvelope(wire, { expectedRecord: h.head() })).toEqual({ kind: 'held', reason: 'missing-record' }); expect(commit).not.toHaveBeenCalled();
    expect(await h.accept(h.next(5))).toEqual({ kind: 'refused', reason: 'scope-too-large' });
    expect(await h.accept(h.next(3))).toMatchObject({ kind: 'accepted', recordId: h.next(3).id });
    expect((await h.store.events()).filter(value => value.kind === 1059)).toHaveLength(257);
    expect(await h.f.acceptDeviceRecordEnvelope(wire, { expectedRecord: h.head() })).toMatchObject({ kind: 'accepted', recordId: pending.id });
  });
  it.each([0, 1])('counts actual UTF8 at the8MiB held retention edge (extra bytes=%s)', async extra => {
    const h = await harness(), wire = h.wrap(h.next(4)).wire, budget = 8388608 - Buffer.byteLength(wire);
    let remaining = budget + extra;
    const fillers = Array.from({ length: 4 }, (_, index) => {
      const base = row(signDeterministic({ kind: 1059, created_at: NOW + index, tags: [], content: 'é' }, h.s.fx.devices.mumPhone.secretKey));
      const size = index === 3 ? remaining : 2097152; remaining -= size;
      return { ...base, wire: base.wire + ' '.repeat(size - Buffer.byteLength(base.wire)) };
    });
    expect(fillers.reduce((sum, value) => sum + Buffer.byteLength(value.wire), 0) + Buffer.byteLength(wire)).toBe(8388608 + extra);
    await h.store.commit({ events: { put: fillers } });
    expect(await h.f.acceptDeviceRecordEnvelope(wire, { expectedRecord: h.head() })).toEqual(extra ? { kind: 'refused', reason: 'scope-too-large' } : { kind: 'held', reason: 'missing-record' });
    expect((await h.store.events()).filter(value => value.kind === 1059)).toHaveLength(extra ? 4 : 5);
  });
});


describe('device record physical ownership and revocation', () => {
  it('reserves before input getters, refusing nested calls and capturing each value once', async () => {
    const h = await harness(), record = h.next(); let nested: Promise<unknown> | undefined;
    const head = vi.fn(() => { nested = h.accept(record); return h.head(); });
    expect(await h.f.acceptDeviceRecordEnvelope(h.wrap(record).wire, { get expectedRecord() { return head(); } })).toMatchObject({ kind: 'accepted', recordId: record.id });
    expect(head).toHaveBeenCalledTimes(1); expect(await nested).toEqual({ kind: 'refused', reason: 'busy' });
  });
  it('keeps a cancelled queued lock physically reserved without dispatching any read', async () => {
    const h = await harness(), entered = deferred<void>(), release = deferred<void>(), controller = new AbortController();
    const holding = h.locks.withLock('fathom-write-' + dbName(h.device.pubkey), async () => { entered.resolve(); await release.promise; }); await entered.promise;
    const reads = vi.spyOn(h.store, 'readAll'), commit = vi.spyOn(h.store, 'commit');
    const pending = h.accept(h.next(), controller.signal); controller.abort();
    try { expect(await h.accept(h.next())).toEqual({ kind: 'refused', reason: 'busy' }); expect(reads).not.toHaveBeenCalled(); }
    finally { release.resolve(); await holding; }
    expect(await pending).toEqual({ kind: 'refused', reason: 'cancelled' }); expect(reads).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
    expect(await h.accept(h.next())).toMatchObject({ kind: 'accepted' });
  });
  it.each(['readAll', 'deletedRows'] as const)('retains the reservation until an aborted actual %s read settles', async method => {
    const h = await harness(), entered = deferred<void>(), release = deferred<void>(), controller = new AbortController();
    const read = h.store[method].bind(h.store);
    const intercepted = vi.fn(async () => { entered.resolve(); await release.promise; return read(); });
    const descriptor = Object.getOwnPropertyDescriptor(h.store, method)!; Object.defineProperty(h.store, method, { ...descriptor, value: intercepted });
    const commit = vi.spyOn(h.store, 'commit'), keys = vi.spyOn(h.keys, 'get');
    const pending = h.accept(h.next(), controller.signal); await entered.promise; controller.abort();
    let settled = false; void pending.then(() => { settled = true; });
    try { for (let i = 0; i < 3; i++) expect(await h.accept(h.next())).toEqual({ kind: 'refused', reason: 'busy' }); expect(settled).toBe(false); expect(intercepted).toHaveBeenCalledTimes(1); expect(keys).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled(); }
    finally { release.resolve(); }
    expect(await pending).toEqual({ kind: 'refused', reason: 'cancelled' }); Object.defineProperty(h.store, method, descriptor); expect(keys).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  });
  it('zeros partial candidate keys synchronously and late keys on return, holding admission meanwhile', async () => {
    const h = await harness(), entered = deferred<void>(), release = deferred<Uint8Array | null>(), controller = new AbortController();
    const get = h.keys.get.bind(h.keys), owned: Uint8Array[] = []; let reads = 0;
    vi.spyOn(h.keys, 'get').mockImplementation(async name => { if (++reads === 2) { entered.resolve(); return release.promise; } const value = await get(name); if (value) owned.push(value); return value; });
    const commit = vi.spyOn(h.store, 'commit'), pending = h.accept(h.next(), controller.signal); await entered.promise;
    expect(owned.some(value => value.some(byte => byte !== 0))).toBe(true); controller.abort();
    const late = new Uint8Array(32).fill(7);
    try { expect(owned.every(value => value.every(byte => byte === 0))).toBe(true); expect(await h.accept(h.next())).toEqual({ kind: 'refused', reason: 'busy' }); }
    finally { release.resolve(late); }
    expect(await pending).toEqual({ kind: 'refused', reason: 'cancelled' }); expect(late).toEqual(new Uint8Array(32)); expect(reads).toBe(2); expect(commit).not.toHaveBeenCalled();
  });
  it.each(['readAll', 'deletedRows', 'commit'] as const)('rechecks authority after the actual raw %s method getter', async method => {
    const h = await harness(), controller = new AbortController(), descriptor = Object.getOwnPropertyDescriptor(h.store, method)!;
    const actual = descriptor.value as (...args: never[]) => Promise<unknown>, dispatched = vi.fn(actual);
    Object.defineProperty(h.store, method, { configurable: true, get() { controller.abort(); return dispatched; } });
    try { expect(await h.accept(h.next(), controller.signal)).toEqual({ kind: 'refused', reason: 'cancelled' }); expect(dispatched).not.toHaveBeenCalled(); }
    finally { Object.defineProperty(h.store, method, descriptor); }
    expect(await h.accept(h.next())).toMatchObject({ kind: 'accepted' });
  });
  it('rechecks authority after the actual protected-key method getter', async () => {
    const h = await harness(), controller = new AbortController(), descriptor = Object.getOwnPropertyDescriptor(h.keys, 'get')!, dispatched = vi.fn(descriptor.value);
    Object.defineProperty(h.keys, 'get', { configurable: true, get() { controller.abort(); return dispatched; } });
    try { expect(await h.accept(h.next(), controller.signal)).toEqual({ kind: 'refused', reason: 'cancelled' }); expect(dispatched).not.toHaveBeenCalled(); }
    finally { Object.defineProperty(h.keys, 'get', descriptor); }
  });
  it('blocks dispatch when metadata sealing randomness cancels, leaving old authority usable for retry', async () => {
    const h = await harness(), old = h.head(), controller = new AbortController(), bytes = h.rng.bytes.bind(h.rng), commit = vi.spyOn(h.store, 'commit');
    const draw = vi.spyOn(h.rng, 'bytes').mockImplementation(size => { controller.abort(); return bytes(size); });
    expect(await h.accept(h.next(), controller.signal)).toEqual({ kind: 'refused', reason: 'cancelled' }); expect(commit).not.toHaveBeenCalled(); expect(h.head()).toBe(old);
    draw.mockRestore(); expect(await h.accept(h.next())).toMatchObject({ kind: 'accepted', recordId: h.next().id });
  });
  it.each([false, true])('reports an actually dispatched commit honestly across abort/close (close=%s)', async close => {
    const h = await harness(), entered = deferred<void>(), release = deferred<void>(), controller = new AbortController();
    const get = h.keys.get.bind(h.keys), owned: Uint8Array[] = [];
    vi.spyOn(h.keys, 'get').mockImplementation(async name => { const value = await get(name); if (value) owned.push(value); return value; });
    const commit = h.store.commit.bind(h.store), record = h.next();
    vi.spyOn(h.store, 'commit').mockImplementationOnce(async write => { entered.resolve(); await release.promise; await commit(write); });
    const pending = h.accept(record, controller.signal); await entered.promise;
    const closePending = close ? h.f.close() : undefined; if (!close) controller.abort();
    try { if (close) expect(owned.every(value => value.every(byte => byte === 0))).toBe(true); expect(await h.accept(record)).toEqual({ kind: 'refused', reason: 'busy' }); }
    finally { release.resolve(); }
    expect(await pending).toEqual({ kind: 'accepted', change: 'advanced', recordId: record.id });
    if (closePending) { await closePending; expect(h.f.snapshot()).toBeNull(); }
    else { expect(h.head()).toBe(record.id); await h.f.close(); }
    const reopened = await openFathom(h.deps); closing.push(reopened); expect(reopened.snapshot()!.ledger.record.eventId).toBe(record.id);
  });
  it('key refresh revokes pending work before its blocked read returns', async () => {
    const h = await harness(), entered = deferred<void>(), release = deferred<void>(), read = h.store.readAll.bind(h.store), old = h.head();
    vi.spyOn(h.store, 'readAll').mockImplementationOnce(async () => { entered.resolve(); await release.promise; return read(); });
    const pending = h.accept(h.next()); await entered.promise; const refresh = h.f.refreshKeys();
    try { expect(await h.accept(h.next())).toEqual({ kind: 'refused', reason: 'busy' }); }
    finally { release.resolve(); }
    expect(await pending).toEqual({ kind: 'refused', reason: 'stale-record' }); await refresh; expect(h.head()).toBe(old);
    expect(await h.accept(h.next())).toMatchObject({ kind: 'accepted' });
  });
  it('notifies an adopted committed prefix once when a subsequent barrier-lift read fails', async () => {
    const h = await harness(), record = h.next();
    const fact = h.s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: 'fd'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'bad ciphertext' } });
    const cause = signDeterministic({ ...fact, content: 'invalid ciphertext' }, h.s.fx.devices.dadPhone.secretKey);
    await h.store.commit({ events: { put: [row(cause)] }, deleted: { put: [{ type: 'event', id: 'fd'.repeat(32), cause: cause.id, author: null, c: null, at: NOW }] } });
    const read = h.store.readAll.bind(h.store); let reads = 0;
    vi.spyOn(h.store, 'readAll').mockImplementation(async () => { if (++reads === 2) throw Error('later read failed'); return read(); });
    const finite = await h.f.openFiniteFactReceive({}); expect(finite.kind).toBe('ready');
    const listener = vi.fn(() => { if (finite.kind === 'ready') expect(finite.operation.signal.aborted).toBe(true); }); h.f.subscribe(listener); listener.mockClear();
    expect(await h.accept(record)).toEqual({ kind: 'accepted', change: 'advanced', recordId: record.id });
    expect(reads).toBe(2); expect(h.f.snapshot()!.ledger.status.get(cause.id)).toMatchObject({ kind: 'refused' }); expect(h.head()).toBe(record.id); expect(listener).toHaveBeenCalledTimes(1);
    expect(await readSealedMeta(h.store, h.keys, META.records)).toBe(JSON.stringify([...h.records, record].map(wireJson)));
  });

});
