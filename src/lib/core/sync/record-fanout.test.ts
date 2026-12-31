import { IDBFactory } from 'fake-indexeddb';
import * as nip44 from 'nostr-tools/nip44';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../../test/fake-signer';
import { scenario } from '../../../../test/fixtures/scenario';
import type { DeviceName, PersonName } from '../../../../test/fixtures/family';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { openIdbStore } from '../../platform/idb/idb-store';
import { removalNamedDevices, removedHere } from '../bindings/signer-only';
import { fromHex } from '../bytes';
import { type VerifiedEvent, verifySignedEvent } from '../events/event';
import { newDeviceKey, readFactTags, type DeviceKey } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import { deviceItemId } from '../facts/fields';
import { contentsFromStore, openExport, writeExport } from '../export/export';
import { rootKeyName } from '../keys/keyring';
import { createMetaVault, isSealedMetaName, metaKeyName, readSealedMeta, RECORD_FANOUT_META_PREFIX, sealedMetaStore } from '../keys/meta-seal';
import { openRootLock } from '../keys/root-lock';
import { rootFingerprint } from '../keys/vault';
import { OpeningScope } from '../opening';
import { readRetainedRecordOrigin, type RetainedRecordOriginDeps, type RetainedRecordRows } from './retained-record-origin';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { dbName, META, outboxKeyOf, type EventRow, type Store, type StoreTestHooks } from '../store/store';
import { stageRecordFanout, type RecordFanoutDeps } from './record-fanout';
import type { EnsureRecordFanoutOptions } from './record-fanout-types';
import { buildRecordWrap, RECORD_SOURCE_MAX_BYTES, wireBytes } from './record-wrap';

const NOW = 1_800_000_000;
const capturedCrypto = vi.hoisted(() => ({ derived: null as Uint8Array[] | null, conversations: null as Uint8Array[] | null }));
vi.mock('@noble/hashes/hkdf.js', async (load) => {
  const actual = await load<typeof import('@noble/hashes/hkdf.js')>();
  return { ...actual, hkdf: (...args: Parameters<typeof actual.hkdf>) => { const key = actual.hkdf(...args); capturedCrypto.derived?.push(key); return key; } };
});
vi.mock('nostr-tools/nip44', async (load) => {
  const actual = await load<typeof import('nostr-tools/nip44')>();
  return { ...actual, getConversationKey: (...args: Parameters<typeof actual.getConversationKey>) => { const key = actual.getConversationKey(...args); capturedCrypto.conversations?.push(key); return key; } };
});
const closing: Fathom[] = [];
afterEach(async () => { capturedCrypto.derived = null; capturedCrypto.conversations = null; vi.restoreAllMocks(); for (const f of closing.splice(0)) await f.close(); });
const rowOf = (event: VerifiedEvent): EventRow => { const tags = readFactTags(event); return { id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: false, storedAt: NOW }; };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }

async function harness(options: {
  person?: PersonName; device?: DeviceName | DeviceKey;
  record?: (s: ReturnType<typeof scenario>, content: Record<string, unknown>) => Record<string, unknown>;
  seed?: (s: ReturnType<typeof scenario>) => void;
  store?: (device: DeviceKey, hooks: StoreTestHooks) => Promise<Store>;
  /** The other guardian's root isn't held, as on a restored device: their devices' bindings and removals can't be read. */
  lacksDad?: boolean;
} = {}) {
  const s = scenario(); s.standardFamily(); options.seed?.(s);
  const records = [...s.fx.recordEvents];
  if (options.record) records.push(s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [['custom', 'preserve exact original']], content: JSON.stringify(options.record(s, { ...JSON.parse(records.at(-1)!.content), version: 3 })) }));
  const actor = options.person ?? 'mum', device = typeof options.device === 'object' ? options.device : s.fx.devices[options.device ?? 'mumPhone'];
  const keys = memoryKeyStore(), locks = inProcessLocks(), hooks: StoreTestHooks = {};
  const metadata = new Map<string, string | null>();
  let fail = false;
  hooks.beforeComplete = (write) => {
    if (fail && write.events?.put?.some((row) => row.kind === 1059)) throw Error('injected atomic failure');
    for (const [key, value] of Object.entries(write.meta ?? {})) if (key.startsWith(RECORD_FANOUT_META_PREFIX)) metadata.set(key, value);
  };
  const store = options.store ? await options.store(device, hooks) : memoryStore(hooks);
  for (const vault of Object.values(s.fx.vaults)) if (!options.lacksDad || vault !== s.fx.vaults.dad) await keys.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  await store.commit({ events: { put: s.events.map(rowOf) }, meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
  const rng = insecureSeededRng('record-fanout'), deps = { store, keyStore: keys, locks, rng, clock: fixedClock(NOW), device, person: s.fx.people[actor].pubkey, signer: null, outboxEndpoints: browserEndpointCodec };
  const f = await openFathom(deps); closing.push(f);
  const expected = () => f.snapshot()!.records.at(-1)!.eventId;
  const original = records.at(-1)!;
  const wraps = async () => (await store.events()).filter((row) => row.kind === 1059);
  const currentMeta = async () => Object.fromEntries(await Promise.all([...metadata.keys()].map(async (name) => [name, await store.meta(name)] as const)));
  const opened = async () => Promise.all([...metadata.keys()].map(async (name) => ({ name, value: JSON.parse((await readSealedMeta(store, keys, name))!) as Record<string, unknown> })));
  const replaceValue = async (name: string, value: unknown) => {
    const vault = createMetaVault(await keys.get(metaKeyName), insecureSeededRng('tampered but authenticated fixture'));
    try { await store.commit({ meta: { [name]: vault.seal(name, JSON.stringify(value)) } }); } finally { vault.wipe(); }
  };
  const privateStage = async (overrides: Partial<RecordFanoutDeps> = {}, scope = new OpeningScope(), maxWraps = 8) => {
    const vault = createMetaVault(await keys.get(metaKeyName), rng);
    try { return await stageRecordFanout({ store: sealedMetaStore(store, vault), snapshot: () => f.snapshot(), source: () => original, person: deps.person, device,
      clock: deps.clock, rng, open: () => true, writable: () => true, scope, sealMeta: (name, plain) => { if (!isSealedMetaName(name)) throw Error('bad name'); return vault.seal(name, plain); }, commitSealed: (write) => store.commit(write), notifyOutbox: () => {}, ...overrides }, { expectedRecord: expected(), maxWraps }); }
    finally { scope.cancel(); vault.wipe(); }
  };
  const origin = async (held?: Partial<RetainedRecordRows>, overrides: Partial<RetainedRecordOriginDeps> = {}) => {
    const row = held?.row ?? (await wraps())[0]!, queue = held && 'queue' in held ? held.queue : (await store.outbox()).find(item => item.ref === row.id);
    const vault = createMetaVault(await keys.get(metaKeyName), null);
    try { return await readRetainedRecordOrigin({ store, vault, device, check: () => {}, ...overrides }, { row, queue, barriers: held?.barriers ?? await store.deletedRows() }); }
    finally { vault.wipe(); }
  };
  return { s, f, store, keys, locks, rng, deps, device, records, original, expected, wraps, metadata, currentMeta, opened, replaceValue, privateStage, origin, fail: (value: boolean) => { fail = value; } };
}

describe('fresh exact-record local fanout', () => {
  it('stages genuine signed original records to guardian identities and live listed devices, with sealed opaque evidence and no dispatch', async () => {
    const h = await harness({ record: (_s, content) => ({ ...content, unknownOriginal: { keep: 'spaces and 🦉', nested: true } }) });
    const eventsBefore = await h.store.events(), counter = await h.store.meta(META.counter), highWater = await h.store.meta(META.highWater), recordMeta = await h.store.meta(META.records);
    const snapshot = vi.fn(), outbox = vi.fn(); h.f.subscribe(snapshot); h.f.outbox().subscribe(outbox);
    const keyGet = vi.spyOn(h.keys, 'get'), keyPut = vi.spyOn(h.keys, 'put'), commit = vi.spyOn(h.store, 'commit');
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toEqual({ kind: 'committed', recordId: h.expected(), created: 7, existing: 0, remaining: 0, waitingForBindings: 0, dispatch: 'blocked' });
    const wraps = await h.wraps(), secrets = new Map([...Object.values(h.s.fx.people).map((person) => [person.pubkey, person.key.secretKey] as const), ...Object.values(h.s.fx.devices).map((key) => [key.pubkey, key.secretKey] as const)]);
    expect(wraps.length).toBe(7); expect(new Set(wraps.map((row) => row.author)).size).toBe(7);
    for (const row of wraps) {
      const outer = verifySignedEvent(parseWire(row.wire))!, recipient = outer.tags[0]![1]!, secret = secrets.get(recipient)!;
      expect([h.s.fx.people.sam.pubkey, h.s.fx.people.ada.pubkey]).not.toContain(recipient);
      const outerKey = nip44.getConversationKey(secret, outer.pubkey);
      const seal = verifySignedEvent(JSON.parse(nip44.decrypt(outer.content, outerKey)))!; outerKey.fill(0);
      expect(seal).toMatchObject({ kind: 13, pubkey: h.device.pubkey, tags: [] });
      expect(seal.created_at).toBeGreaterThanOrEqual(NOW - 2 * 86400); expect(seal.created_at).toBeLessThanOrEqual(NOW);
      const innerKey = nip44.getConversationKey(secret, seal.pubkey), originalWire = nip44.decrypt(seal.content, innerKey); innerKey.fill(0);
      expect(originalWire).toBe(wireJson(h.original));
      const inner = verifySignedEvent(JSON.parse(originalWire))!;
      expect(inner.kind).toBe(4464); expect(inner.pubkey).toBe(h.s.fx.people.mum.pubkey); expect(inner.pubkey).not.toBe(seal.pubkey);
      expect(row).toMatchObject({ authored: false, v: null, c: null });
    }
    const guardianWrap = wraps.find((row) => (parseWire(row.wire) as { tags: string[][] }).tags[0]![1] === h.s.fx.people.mum.pubkey)!;
    expect(await openRootLock({ wrap: verifySignedEvent(parseWire(guardianWrap.wire))!, signer: fakeSigner({ key: h.s.fx.people.mum.key }) })).toEqual({ ok: false, bad: true });
    expect(commit).toHaveBeenCalledTimes(1); expect(Object.keys(commit.mock.calls[0]![0]).sort()).toEqual(['events', 'meta', 'outbox']);
    expect(keyGet).not.toHaveBeenCalled(); expect(keyPut).not.toHaveBeenCalled(); expect(snapshot).not.toHaveBeenCalled(); expect(outbox).toHaveBeenCalledTimes(1);
    expect((await h.store.events()).filter((row) => row.kind !== 1059)).toEqual(eventsBefore);
    expect(await h.store.meta(META.counter)).toBe(counter); expect(await h.store.meta(META.highWater)).toBe(highWater); expect(await h.store.meta(META.records)).toBe(recordMeta);
    const raw = await h.currentMeta(); expect(Object.keys(raw).length).toBe(14);
    for (const [name, value] of Object.entries(raw)) {
      expect(name).toMatch(/^record-fanout:(?:i1|p1):[0-9a-f]{64}$/); expect(value).toMatch(/^m1:/);
      for (const id of [h.expected(), h.s.fx.familyId, h.device.pubkey, ...secrets.keys(), ...wraps.map((row) => row.id)]) { expect(name).not.toContain(id); expect(value).not.toContain(id); }
    }
    const queue = await h.store.outbox(); expect(queue.length).toBe(wraps.length); expect(queue.map((row) => row.ref).sort()).toEqual(wraps.map((row) => row.id).sort()); expect(queue.every((row) => row.type === 'event' && row.needs === undefined && Object.keys(row.relays).length === 0)).toBe(true);
    const projection = await h.f.outbox().read();
    const staged = projection.rows.filter((row) => wraps.some((wrap) => wrap.id === row.row.ref)); expect(staged.length).toBe(wraps.length);
    expect(staged.every((row) => row.source.kind === 'blocked' && row.source.reason === 'unknown-wrap-provenance')).toBe(true);
    for (const row of wraps) expect(await h.f.outbox().prepare({ key: { type: 'event', ref: row.id }, endpoint: 'wss://relay.example', order: { type: 'event', ref: row.id, endpoint: 'wss://relay.example', createdAt: NOW } }, projection.configuration.revision)).toEqual({ kind: 'blocked', reason: 'unknown-wrap-provenance' });
    expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected() })).toMatchObject({ unclassifiedWraps: 7 });
  });

  it('reuses complete tuples byte-exactly after reopen and preserves all queue receipts/future metadata', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 2 });
    const wraps = await h.wraps(), queue = (await h.store.outbox())[0]!;
    await h.store.commit({ outbox: { put: [{ ...queue, relays: { 'wss://old.example': { state: 'refused', attempts: 6, nextAt: -0.5, note: 'retained' } }, future: { retained: [true, 3] } } as typeof queue] } });
    const beforeQueue = JSON.stringify(await h.store.outbox()), rawMeta = await h.currentMeta(), expectedRecord = h.expected();
    await h.f.close(); const reopened = await openFathom(h.deps); closing.push(reopened);
    const rng = vi.spyOn(h.rng, 'bytes');
    expect(await reopened.ensureRecordFanout({ expectedRecord, maxWraps: 1 })).toMatchObject({ kind: 'committed', created: 1, existing: 2, remaining: 4 });
    expect((await h.wraps()).filter((row) => wraps.some((old) => old.id === row.id))).toEqual(wraps);
    expect(JSON.stringify((await h.store.outbox()).filter((row) => JSON.parse(beforeQueue).some((old: { id: string }) => old.id === row.id)))).toBe(beforeQueue);
    for (const [name, value] of Object.entries(rawMeta)) expect(await h.store.meta(name)).toBe(value);
    await reopened.ensureRecordFanout({ expectedRecord }); rng.mockClear(); const commit = vi.spyOn(h.store, 'commit');
    expect(await reopened.ensureRecordFanout({ expectedRecord })).toMatchObject({ kind: 'unchanged', created: 0, existing: 7, remaining: 0 }); expect(rng).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  });

  it('rolls back every tuple component atomically and retries, including durable IndexedDB reopen', async () => {
    const factory = new IDBFactory();
    const h = await harness({ store: (device, hooks) => openIdbStore({ factory, devicePubkey: device.pubkey, hooks }) });
    const before = await h.store.readAll(), expectedRecord = h.expected(); h.fail(true);
    expect(await h.f.ensureRecordFanout({ expectedRecord })).toEqual({ kind: 'refused', reason: 'storage-error' });
    expect(await h.store.readAll()).toEqual(before); expect(await h.store.metaHasPrefix(RECORD_FANOUT_META_PREFIX)).toBe(false);
    h.fail(false); expect(await h.f.ensureRecordFanout({ expectedRecord })).toMatchObject({ kind: 'committed', created: 7 });
    const wraps = await h.wraps(), raw = await h.currentMeta(); expect(Object.values(raw).every((value) => value?.startsWith('m1:'))).toBe(true);
    await h.f.close(); await h.store.close();
    const store = await openIdbStore({ factory, devicePubkey: h.device.pubkey }), reopened = await openFathom({ ...h.deps, store }); closing.push(reopened);
    expect(await reopened.ensureRecordFanout({ expectedRecord })).toMatchObject({ kind: 'unchanged', existing: 7 });
    expect((await store.events()).filter((row) => row.kind === 1059)).toEqual(wraps);
    for (const [name, value] of Object.entries(raw)) expect(await store.meta(name)).toBe(value);
    await reopened.close(); await store.close();
  });
});

describe('fanout authority and resume boundaries', () => {
  it.each([['dad', 'dadPhone'], ['sam', 'samPhone']] as const)('refuses nonmanaging %s without touching keys or storage', async (person, device) => {
    const h = await harness({ person, device }), read = vi.spyOn(h.store, 'readAll');
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'not-managing' }); expect(read).not.toHaveBeenCalled(); expect(await h.wraps()).toEqual([]);
  });
  it('accepts a live unlisted sender and delivery of a pending handover record', async () => {
    const h = await harness({ record(s, content) { return { ...content, handover_to: s.fx.people.dad.pubkey, devices: { ...(content.devices as object), [s.fx.people.mum.pubkey]: [] } }; } });
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toMatchObject({ kind: 'committed', created: 6, dispatch: 'blocked' });
  });
  it('refuses an unbound held sender and an actual read-only session', async () => {
    const h = await harness({ device: newDeviceKey(insecureSeededRng('unbound held sender')) });
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'sender-not-bound' });
    const other = await harness(), reader = await openFathom(other.deps); closing.push(reader); expect(reader.writable).toBe(false);
    expect(await reader.ensureRecordFanout({ expectedRecord: other.expected() })).toEqual({ kind: 'refused', reason: 'not-writer' });
  });
  it('refuses a real accepted mum public key paired with dad secret before creation or reuse, preserving the held secret', async () => {
    const fixture = scenario().fx, badDevice = { pubkey: fixture.devices.mumPhone.pubkey, secretKey: fixture.devices.dadPhone.secretKey.slice() }, held = badDevice.secretKey.slice();
    const h = await harness({ device: badDevice }), read = vi.spyOn(h.store, 'readAll'), rng = vi.spyOn(h.rng, 'bytes');
    expect(h.f.snapshot()!.ledger.devices.get(badDevice.pubkey)?.person).toBe(h.s.fx.people.mum.pubkey);
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'invalid-local-state' }); expect(read).not.toHaveBeenCalled(); expect(rng).not.toHaveBeenCalled();
    expect(await h.wraps()).toEqual([]); expect(await h.store.outbox()).toEqual([]); expect(h.metadata.size).toBe(0); expect(badDevice.secretKey).toEqual(held);
    const scope = new OpeningScope();
    try { expect(() => buildRecordWrap({ record: h.original, device: badDevice, recipient: h.s.fx.people.dad.pubkey, rng: h.rng, clock: h.deps.clock, scope })).toThrow('invalid-local-state'); }
    finally { scope.cancel(); }
    expect(rng).not.toHaveBeenCalled(); expect(badDevice.secretKey).toEqual(held);
    const good = await harness(); await good.f.ensureRecordFanout({ expectedRecord: good.expected() });
    const goodRead = vi.spyOn(good.store, 'readAll');
    expect(await good.privateStage({ device: badDevice })).toEqual({ kind: 'refused', reason: 'invalid-local-state' }); expect(goodRead).not.toHaveBeenCalled(); expect((await good.wraps()).length).toBe(7); expect(badDevice.secretKey).toEqual(held);
  });
  it('refuses a genuinely removed managing sender and excludes genuinely removed recipients', async () => {
    const sender = await harness({ seed(s) { s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0'); } });
    expect(sender.f.snapshot()!.ledger.devices.get(sender.device.pubkey)?.cut).toBe('0');
    expect(await sender.f.ensureRecordFanout({ expectedRecord: sender.expected() })).toEqual({ kind: 'refused', reason: 'sender-not-bound' });
    const recipient = await harness({ seed(s) { s.removeByIdentity('mumPhone', 'samPhone', 'mum', '0'); } });
    expect(recipient.f.snapshot()!.ledger.devices.get(recipient.s.fx.devices.samPhone.pubkey)?.cut).toBe('0');
    expect(await recipient.f.ensureRecordFanout({ expectedRecord: recipient.expected() })).toMatchObject({ kind: 'committed', created: 6, waitingForBindings: 0 });
  });
  it('leaves out a listed device whose removal is made here but not counted yet', async () => {
    const h = await harness({ seed(s) { s.removeByDevice('mumPhone', 'samPhone', '0'); } }), kid = h.s.fx.devices.samPhone.pubkey;
    expect([removedHere(h.f.snapshot()!.ledger, kid), removalNamedDevices(h.f.snapshot()!.ledger).has(kid)]).toEqual([false, true]);
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toMatchObject({ kind: 'committed', created: 6, waitingForBindings: 0 });
    expect((await h.wraps()).map((row) => verifySignedEvent(parseWire(row.wire))!.tags[0]![1])).not.toContain(kid);
  });
  it('refuses a conflicted sender and excludes a conflicted recipient from the accepted authority view', async () => {
    const h = await harness(), base = h.f.snapshot()!;
    const conflicted = (key: string) => ({ ...base, ledger: { ...base.ledger, conflicts: new Set([...base.ledger.conflicts, key]) } });
    expect(await h.privateStage({ snapshot: () => conflicted(h.device.pubkey) })).toEqual({ kind: 'refused', reason: 'sender-not-bound' });
    expect(await h.privateStage({ snapshot: () => conflicted(h.s.fx.devices.samPhone.pubkey) })).toMatchObject({ kind: 'committed', created: 6, waitingForBindings: 0 });
  });
  it('refuses sender identity/device ambiguity even without a directory listing', async () => {
    const identityDevice = scenario().fx.people.mum.key;
    const h = await harness({ device: identityDevice, seed(s) { s.fact('mumPhone', 'mum', 'family', { type: 'device', item: deviceItemId(s.fx.people.mum.pubkey), op: 'create', set: { device: s.fx.people.mum.pubkey, label: 'Ambiguous key', platform: 'web' } }); } });
    expect(h.f.snapshot()!.ledger.devices.has(identityDevice.pubkey)).toBe(true);
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'ambiguous-recipient-role' });
  });
  it('reports unknown bindings, skips wrong-owner devices and rescans a later same-head binding', async () => {
    const extra = newDeviceKey(insecureSeededRng('late recipient'));
    const h = await harness({ record(s, content) { const devices = content.devices as Record<string, string[]>; return { ...content, devices: { ...devices, [s.fx.people.sam.pubkey]: [...devices[s.fx.people.sam.pubkey]!, extra.pubkey, s.fx.devices.dadPhone.pubkey] } }; } });
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toMatchObject({ created: 7, waitingForBindings: 1, remaining: 0 });
    const bind = h.s.fact('mumPhone', 'sam', 'own', { type: 'device', item: deviceItemId(extra.pubkey), op: 'create', set: { device: extra.pubkey, label: 'Late', platform: 'web' } });
    expect((await h.f.receive([bind])).stored).toEqual([bind.id]);
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toMatchObject({ kind: 'committed', created: 1, existing: 7, waitingForBindings: 0, remaining: 0 });
  });
  describe("a guardian's device the record lists whose binding can't be read here (05 §5)", () => {
    const listing = (more: (s: ReturnType<typeof scenario>) => Record<string, string[]>) => (s: ReturnType<typeof scenario>, content: Record<string, unknown>) => ({ ...content, devices: { ...(content.devices as Record<string, string[]>), ...more(s) } });
    const to = async (h: Awaited<ReturnType<typeof harness>>): Promise<string[]> => (await h.wraps()).map((row) => verifySignedEvent(parseWire(row.wire))!.tags[0]![1]!);
    const other = newDeviceKey(insecureSeededRng('another device')).pubkey;

    it('gets the record when it is the only one listed for that guardian, once, and still counts as waiting for its keys', async () => {
      const h = await harness({ lacksDad: true }), dad = h.s.fx.devices.dadPhone.pubkey;
      expect(h.f.snapshot()!.ledger.devices.has(dad)).toBe(false);
      expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toMatchObject({ kind: 'committed', created: 7, waitingForBindings: 1 });
      expect((await to(h)).filter((key) => key === dad)).toHaveLength(1);
      expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toMatchObject({ kind: 'unchanged', existing: 7 });
      const keys = await h.f.ensureFamilyEpochFanout({ expectedRecord: h.expected() });
      expect(keys).toMatchObject({ waitingForBindings: 1 });
      expect((await to(h)).filter((key) => key === dad)).toHaveLength(1);
    });
    it('gets nothing when that guardian lists two, for one may have been removed where this device cannot read it', async () => {
      const h = await harness({ lacksDad: true, seed(s) { s.removeByIdentity('dadPhone', 'dadPhone', 'dad', '0'); }, record: listing((s) => ({ [s.fx.people.dad.pubkey]: [s.fx.devices.dadPhone.pubkey, other] })) });
      expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toMatchObject({ created: 6, waitingForBindings: 2 });
      expect(await to(h)).toEqual(expect.not.arrayContaining([h.s.fx.devices.dadPhone.pubkey])); expect(await to(h)).not.toContain(other);
    });
    it('a child\'s, one listed for two people, one in conflict and one of a guardian no longer in the family get nothing', async () => {
      const h = await harness({ lacksDad: true }), base = h.f.snapshot()!, dad = h.s.fx.devices.dadPhone.pubkey, { mum, sam, dad: father } = h.s.fx.people, record = base.records.at(-1)!;
      const as = (change: Partial<typeof record>, conflicts: string[] = []) => { const next = { ...record, ...change }; return { ...base, records: [...base.records.slice(0, -1), next], ledger: { ...base.ledger, record: next, conflicts: new Set(conflicts) } }; };
      for (const snapshot of [as({ devices: { ...record.devices, [father.pubkey]: [], [sam.pubkey]: [...record.devices[sam.pubkey]!, dad] } }), as({ devices: { ...record.devices, [sam.pubkey]: [...record.devices[sam.pubkey]!, dad] } }),
        as({}, [dad]), as({ guardians: record.guardians.filter((g) => g.pubkey === mum.pubkey) })]) {
        const one = await harness({ lacksDad: true });
        expect(await one.privateStage({ snapshot: () => snapshot })).toMatchObject({ kind: 'committed' });
        expect(await to(one)).not.toContain(dad);
      }
    });
    it('one that only a record version which lost lists gets nothing', async () => {
      const h = await harness({ lacksDad: true, record: listing((s) => ({ [s.fx.people.dad.pubkey]: [other] })) }), content = JSON.parse(h.original.content) as Record<string, unknown>;
      let lower!: VerifiedEvent;
      for (let n = 0; n < 200; n++) { lower = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...content, devices: JSON.parse(h.records[1]!.content).devices, probe: n }) }); if (lower.id < h.original.id) break; }
      await h.f.setFamily({ anchor: h.s.fx.people.mum.pubkey, familyId: h.s.fx.familyId, records: [...h.records, lower] });
      expect(h.expected()).toBe(lower.id);
      expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toMatchObject({ kind: 'committed', created: 7 });
      expect(await to(h)).not.toContain(other); expect(await to(h)).toContain(h.s.fx.devices.dadPhone.pubkey);
    });
  });
  it.each(['child-identity', 'guardian-identity'] as const)('refuses ambiguous %s directory roles before signing', async (role) => {
    const h = await harness({ record(s, content) { const devices = content.devices as Record<string, string[]>; return { ...content, devices: { ...devices, [s.fx.people.mum.pubkey]: [...devices[s.fx.people.mum.pubkey]!, s.fx.people[role === 'child-identity' ? 'sam' : 'dad'].pubkey] } }; } });
    const rng = vi.spyOn(h.rng, 'bytes');
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'ambiguous-recipient-role' }); expect(rng).not.toHaveBeenCalled();
  });
  it.each(['intent', 'proof', 'event', 'queue'] as const)('refuses a missing %s instead of minting replacements or repairing receipts', async (component) => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const wrap = (await h.wraps())[0]!, names = [...h.metadata.keys()];
    if (component === 'intent' || component === 'proof') await h.store.commit({ meta: { [names.find((name) => name.startsWith('record-fanout:' + (component === 'intent' ? 'i1:' : 'p1:')))!]: null } });
    else if (component === 'event') await h.store.commit({ events: { del: [wrap.id] } });
    else await h.store.commit({ outbox: { del: [outboxKeyOf({ type: 'event', ref: wrap.id })] } });
    const before = await h.store.readAll(), raw = await h.currentMeta(), rng = vi.spyOn(h.rng, 'bytes');
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'invalid-local-state' }); expect(rng).not.toHaveBeenCalled(); expect(await h.store.readAll()).toEqual(before); expect(await h.currentMeta()).toEqual(raw);
  });
  it.each(['extra', 'version', 'tuple', 'crosslink', 'digest', 'binding', 'oversized'] as const)('refuses authenticated malformed %s evidence', async (bad) => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const proof = (await h.opened()).find((entry) => entry.name.includes(':p1:'))!, value = { ...proof.value };
    if (bad === 'extra') value.extra = true;
    if (bad === 'version') value.v = 2;
    if (bad === 'tuple') value.tuple = [...(value.tuple as unknown[]).slice(0, 7), h.s.fx.people.sam.pubkey];
    if (bad === 'crosslink') value.intentName = 'record-fanout:i1:' + '00'.repeat(32);
    if (bad === 'digest') value.wireDigest = '00'.repeat(32);
    if (bad === 'binding') value.senderBinding = '00'.repeat(32);
    if (bad === 'oversized') value.stage = 'x'.repeat(4097);
    await h.replaceValue(proof.name, value);
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'invalid-local-state' }); expect((await h.wraps()).length).toBe(1);
  });
  it.each([{ wrapId: ['00'.repeat(32)] }, { wrapId: { toString: 'hostile JSON member' } }])('refuses a nonstring intent wrap ID as corrupt state', async ({ wrapId }) => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const intent = (await h.opened()).find((entry) => entry.name.includes(':i1:'))!;
    await h.replaceValue(intent.name, { ...intent.value, wrapId });
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'invalid-local-state' });
  });
  it.each([null, 0, 1, 'false', {}, []])('refuses malformed retained imported marker %# before creating remaining envelopes', async imported => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const wrap = (await h.wraps())[0]!;
    await h.store.commit({ events: { put: [{ ...wrap, imported: imported as unknown as boolean }] } });
    const before = await h.store.readAll(), raw = await h.currentMeta(), rng = vi.spyOn(h.rng, 'bytes'), commit = vi.spyOn(h.store, 'commit');
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'invalid-local-state' });
    expect(rng).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
    expect(await h.store.readAll()).toEqual(before); expect(await h.currentMeta()).toEqual(raw);
  });
  it('does not adopt received/imported p-matching wrappers or mistake earlier-record proofs for missing current intent', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const wrap = (await h.wraps())[0]!;
    const next = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(h.original.content), version: 3, unprojected: 'new exact record' }) });
    await h.f.setFamily({ anchor: h.s.fx.people.mum.pubkey, familyId: h.s.fx.familyId, records: [...h.records, next] });
    expect(await h.f.ensureRecordFanout({ expectedRecord: next.id })).toMatchObject({ kind: 'committed', created: 7, existing: 0 });
    expect((await h.wraps()).some((row) => row.id === wrap.id)).toBe(true);
    const other = await harness(); await other.store.commit({ events: { put: [{ ...wrap, authored: true, imported: true }] } });
    expect(await other.f.ensureRecordFanout({ expectedRecord: other.expected() })).toMatchObject({ kind: 'committed', created: 7, existing: 0 }); expect((await other.wraps()).length).toBe(8);
  });
  it.each(['record', 'wrap'] as const)('enforces the %s event barrier while allowing equal-hex blob barriers', async (which) => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const id = which === 'record' ? h.expected() : (await h.wraps())[0]!.id;
    await h.store.commit({ deleted: { put: [{ id, type: 'blob', author: null, c: null, at: NOW }] } });
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toMatchObject({ kind: 'committed', existing: 1 });
    await h.store.commit({ deleted: { put: [{ id, type: 'event', author: null, c: null, at: NOW }] } });
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'invalid-local-state' });
  });
  it('conservatively refuses binding-basis drift for an existing stable intent', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const base = h.f.snapshot()!, bindings = new Map(base.ledger.devices);
    bindings.set(h.device.pubkey, { ...bindings.get(h.device.pubkey)!, bindingFactId: '00'.repeat(32) });
    expect(await h.privateStage({ snapshot: () => ({ ...base, ledger: { ...base.ledger, devices: bindings } }) })).toEqual({ kind: 'refused', reason: 'invalid-local-state' });
  });
  it('refuses ciphertext copied to another valid opaque metadata name', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 2 });
    const names = [...h.metadata.keys()].filter((name) => name.includes(':i1:'));
    await h.store.commit({ meta: { [names[0]!]: await h.store.meta(names[1]!) } });
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'invalid-local-state' }); expect((await h.wraps()).length).toBe(2);
  });
  it('does not parse unproven legacy wire or revisit orphan evidence on a completed no-op', async () => {
    const h = await harness();
    await h.store.commit({ events: { put: [{ id: 'ab'.repeat(32), wire: '{not-json', kind: 1059, author: 'cd'.repeat(32), v: null, c: null, authored: true, storedAt: NOW }] } });
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toMatchObject({ kind: 'committed', created: 7, existing: 0 });
    const read = vi.spyOn(h.store, 'meta');
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toMatchObject({ kind: 'unchanged', existing: 7 });
    expect(read.mock.calls.filter(([name]) => name.startsWith('record-fanout:')).length).toBe(14);
  });
});

describe('fanout lifecycle and owned key buffers', () => {
  it('refuses a closed record sender before reading caller selectors', async () => {
    const h = await harness(), head = h.expected(), getter = vi.fn(() => head); await h.f.close();
    expect(await h.f.ensureRecordFanout({ get expectedRecord() { return getter(); } })).toEqual({ kind: 'refused', reason: 'closed' });
    expect(getter).not.toHaveBeenCalled();
  });
  it('reserves record admission before a caller getter can reenter', async () => {
    const h = await harness(), head = h.expected(); let nested!: ReturnType<Fathom['ensureRecordFanout']>;
    const outer = h.f.ensureRecordFanout({ get expectedRecord() { nested = h.f.ensureRecordFanout({ expectedRecord: head }); return head; } });
    const nestedResult = await nested, result = await outer;
    expect(nestedResult).toEqual({ kind: 'refused', reason: 'busy' });
    expect(result).toMatchObject({ kind: 'committed', created: 7 });
  });
  it('stops before the next selector when expectedRecord closes the record sender', async () => {
    const h = await harness(), head = h.expected(), later = vi.fn(() => 1); let close!: Promise<void>;
    const result = await h.f.ensureRecordFanout({ get expectedRecord() { close = h.f.close(); return head; }, get maxWraps() { return later(); } });
    await close; expect(result).toEqual({ kind: 'refused', reason: 'closed' }); expect(later).not.toHaveBeenCalled();
  });
  it('revokes record admission during a same-head key refresh before the next caller selector', async () => {
    const h = await harness(), head = h.expected(), revision = h.f.keyAccessRevision, later = vi.fn(() => 1); let refresh!: Promise<void>;
    const result = await h.f.ensureRecordFanout({ get expectedRecord() { refresh = h.f.refreshKeys(); return head; }, get maxWraps() { return later(); } });
    await refresh;
    expect(result).toEqual({ kind: 'refused', reason: 'stale-record' }); expect(later).not.toHaveBeenCalled();
    expect(h.expected()).toBe(head); expect(h.f.keyAccessRevision).not.toBe(revision); expect(await h.wraps()).toEqual([]);
  });
  it('pins record admission to the actual same-head snapshot before its writer callback', async () => {
    const h = await harness(), head = h.expected(), snapshot = h.f.snapshot(), revision = h.f.keyAccessRevision; let save!: ReturnType<Fathom['save']>;
    const result = await h.f.ensureRecordFanout({ get expectedRecord() {
      save = h.f.save({ vaultOwner: h.s.fx.people.mum.pubkey, tierName: 'private', content: { type: 'entry', item: 'f6'.repeat(16), op: 'create',
        set: { date: '2026-10-27', mode: 'write', text: 'Independent snapshot adoption' } } }); return head;
    } });
    expect((await save).ok).toBe(true); expect(h.expected()).toBe(head);
    expect(h.f.snapshot()).not.toBe(snapshot); expect(h.f.keyAccessRevision).toBe(revision);
    expect(result).toEqual({ kind: 'refused', reason: 'stale-record' }); expect(await h.wraps()).toEqual([]);
  });
  it('keeps record admission busy through a pending physical provider before reflecting a second caller', async () => {
    const h = await harness(), entered = deferred<void>(), release = deferred<void>(), actual = h.store.readAll.bind(h.store);
    vi.spyOn(h.store, 'readAll').mockImplementation(async () => { entered.resolve(); await release.promise; return actual(); });
    const first = h.f.ensureRecordFanout({ expectedRecord: h.expected() }); await entered.promise;
    const getter = vi.fn(() => { throw Error('second caller was reflected'); });
    const second = h.f.ensureRecordFanout({ get expectedRecord(): string { return getter(); } });
    try { expect(getter).not.toHaveBeenCalled(); expect(await second).toEqual({ kind: 'refused', reason: 'busy' }); }
    finally { release.resolve(); await first; await second; }
  });
  it('refuses an unsupported record selector before staging local envelopes', async () => {
    const h = await harness(), read = vi.spyOn(h.store, 'readAll');
    const unsupported = { expectedRecord: h.expected(), dryRun: true };
    expect(await h.f.ensureRecordFanout(unsupported)).toEqual({ kind: 'refused', reason: 'invalid-options' });
    expect(read).not.toHaveBeenCalled(); expect(await h.wraps()).toEqual([]);
  });

  it.each(['readAll', 'deletedRows', 'meta'] as const)('keeps the public record writer through cancelled physical %s settlement', async at => {
    const h = await harness(), abort = new AbortController(), entered = deferred<void>(), release = deferred<void>();
    const actual = h.store[at].bind(h.store); let held = false, settled = false, nextEntered = false;
    vi.spyOn(h.store, at).mockImplementation((async (...args: never[]) => {
      const value = await (actual as (...args: never[]) => Promise<unknown>)(...args);
      if (!held && (at !== 'meta' || String(args[0]).startsWith(RECORD_FANOUT_META_PREFIX))) {
        held = true; entered.resolve(); await release.promise;
      }
      return value;
    }) as never);
    const pending = h.f.ensureRecordFanout({ expectedRecord: h.expected(), signal: abort.signal }).then(value => { settled = true; return value; });
    await entered.promise; abort.abort();
    const next = h.locks.withLock('fathom-write-' + dbName(h.device.pubkey), async () => { nextEntered = true; });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect({ settled, nextEntered }).toEqual({ settled: false, nextEntered: false });
    } finally { release.resolve(); await pending; await next; }
    expect(await pending).toEqual({ kind: 'refused', reason: 'aborted' });
    expect(await h.wraps()).toEqual([]); expect(h.metadata.size).toBe(0);
  });

  it.each([null, undefined, {}, { expectedRecord: 'AA'.repeat(32) }, { expectedRecord: '00'.repeat(32), maxWraps: 0 }, { expectedRecord: '00'.repeat(32), maxWraps: 33 }, { expectedRecord: '00'.repeat(32), maxWraps: 1.5 }])('refuses malformed options before reads', async (options) => {
    const h = await harness(), read = vi.spyOn(h.store, 'readAll');
    expect(await h.f.ensureRecordFanout(options as EnsureRecordFanoutOptions)).toEqual({ kind: 'refused', reason: 'invalid-options' }); expect(read).not.toHaveBeenCalled();
  });
  it('captures mutable options once before the queued lock and refuses a queued abort', async () => {
    const h = await harness(), gate = deferred<void>(), entered = deferred<void>(), abort = new AbortController();
    const lock = h.locks.withLock('fathom-write-' + dbName(h.device.pubkey), async () => { entered.resolve(); await gate.promise; }); await entered.promise;
    const options = { expectedRecord: h.expected(), maxWraps: 1, signal: abort.signal }, pending = h.f.ensureRecordFanout(options);
    options.expectedRecord = '00'.repeat(32); options.maxWraps = 32; options.signal = new AbortController().signal; gate.resolve(); await lock;
    expect(await pending).toMatchObject({ kind: 'committed', created: 1, remaining: 6 });
    const gate2 = deferred<void>(), entered2 = deferred<void>(), abort2 = new AbortController();
    const lock2 = h.locks.withLock('fathom-write-' + dbName(h.device.pubkey), async () => { entered2.resolve(); await gate2.promise; }); await entered2.promise;
    const read = vi.spyOn(h.store, 'readAll'), canceled = h.f.ensureRecordFanout({ expectedRecord: h.expected(), signal: abort2.signal }); abort2.abort(); gate2.resolve(); await lock2;
    expect(await canceled).toEqual({ kind: 'refused', reason: 'aborted' }); expect(read).not.toHaveBeenCalled();
  });
  it('rechecks close after a delayed lazy-import continuation', async () => {
    const h = await harness(), entered = deferred<void>(), gate = deferred<void>(), original = OpeningScope.prototype.wait;
    let first = true;
    const wrapped: typeof original = function<T>(this: OpeningScope, start: () => T | PromiseLike<T>, dispose?: (value: T) => void | Promise<void>): Promise<T> {
      const result = original.call(this, start, dispose as ((value: unknown) => void | Promise<void>) | undefined) as Promise<T>;
      if (!first) return result; first = false; entered.resolve();
      return result.then(async (value) => { await gate.promise; return value; });
    };
    vi.spyOn(OpeningScope.prototype, 'wait').mockImplementation(wrapped);
    const read = vi.spyOn(h.store, 'readAll'), pending = h.f.ensureRecordFanout({ expectedRecord: h.expected() }); await entered.promise;
    const close = h.f.close(); gate.resolve();
    expect(await pending).toEqual({ kind: 'refused', reason: 'closed' }); await close; expect(read).not.toHaveBeenCalled(); expect(await h.wraps()).toEqual([]);
  });
  it('wipes the known derived MAC key synchronously on close while an inventory read is blocked', async () => {
    const h = await harness(), derived: Uint8Array[] = []; capturedCrypto.derived = derived;
    const gate = deferred<void>(), entered = deferred<void>(), read = h.store.readAll.bind(h.store);
    vi.spyOn(h.store, 'readAll').mockImplementation(async () => { entered.resolve(); await gate.promise; return read(); });
    const pending = h.f.ensureRecordFanout({ expectedRecord: h.expected() }); await entered.promise;
    expect(derived.length).toBe(1); expect(derived[0]!.some((byte) => byte !== 0)).toBe(true);
    const close = h.f.close(); expect(derived[0]!.every((byte) => byte === 0)).toBe(true);
    let settled = false; void pending.then(() => { settled = true; });
    await new Promise<void>(resolve => setImmediate(resolve)); expect(settled).toBe(false);
    gate.resolve(); expect(await pending).toEqual({ kind: 'refused', reason: 'closed' }); await close;
    expect(await h.wraps()).toEqual([]);
  });
  it('preserves a known record commit when caller listener detachment throws', async () => {
    const h = await harness(), abort = new AbortController();
    const signal = {
      get aborted() { return abort.signal.aborted; },
      addEventListener: abort.signal.addEventListener.bind(abort.signal),
      removeEventListener() { throw Error('caller detach failed'); },
    } as unknown as AbortSignal;
    try { expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected(), signal })).toMatchObject({ kind: 'committed', created: 7 }); }
    finally { abort.abort(); }
    expect(await h.wraps()).toHaveLength(7);
  });
  it.each(['readAll', 'deletedRows', 'meta'] as const)('refuses abort after awaited %s with no tuple commit', async (at) => {
    const h = await harness(), abort = new AbortController(), actual = h.store[at].bind(h.store);
    const store = { ...h.store, [at]: async (...args: never[]) => { const result = await (actual as (...args: never[]) => Promise<unknown>)(...args); abort.abort(); return result; } } as Store;
    const scope = new OpeningScope(abort.signal);
    expect(await h.privateStage({ store }, scope)).toEqual({ kind: 'refused', reason: 'aborted' }); expect(await h.wraps()).toEqual([]); expect(h.metadata.size).toBe(0);
  });
  it('refuses abort after sealing but before raw commit', async () => {
    const h = await harness(), abort = new AbortController(), scope = new OpeningScope(abort.signal), commit = vi.spyOn(h.store, 'commit');
    expect(await h.privateStage({ sealMeta: () => { abort.abort(); return 'already sealed'; } }, scope)).toEqual({ kind: 'refused', reason: 'aborted' }); expect(commit).not.toHaveBeenCalled(); expect(await h.wraps()).toEqual([]);
  });
  it.each(['record', 'new-wrap'] as const)('rechecks an event barrier inserted during sealing for %s', async (target) => {
    const h = await harness(); let inserted = false;
    expect(await h.privateStage({ sealMeta: (_name, plain) => {
      const value = JSON.parse(plain) as { wrapId: string };
      if (!inserted) { inserted = true; void h.store.commit({ deleted: { put: [{ id: target === 'record' ? h.expected() : value.wrapId, type: 'event', author: null, c: null, at: NOW }] } }); }
      return 'sealed value never dispatched';
    } })).toEqual({ kind: 'refused', reason: 'invalid-local-state' }); expect(await h.wraps()).toEqual([]); expect(h.metadata.size).toBe(0);
  });
  it.each(['head', 'binding', 'writer'] as const)('rechecks changed %s after an awaited inventory read', async (what) => {
    const h = await harness(), base = h.f.snapshot()!; let changed = false;
    const bindings = new Map(base.ledger.devices); bindings.set(h.device.pubkey, { ...bindings.get(h.device.pubkey)!, cut: '0' });
    const moved = { ...base, records: [...base.records.slice(0, -1), { ...base.records.at(-1)!, eventId: '00'.repeat(32) }] };
    const snapshot = () => changed && what === 'head' ? moved : changed && what === 'binding' ? { ...base, ledger: { ...base.ledger, devices: bindings } } : base;
    expect(await h.privateStage({ store: { ...h.store, readAll: async () => { const all = await h.store.readAll(); changed = true; return all; } }, snapshot, writable: () => !changed || what !== 'writer' })).toEqual({ kind: 'refused', reason: what === 'head' ? 'stale-record' : what === 'binding' ? 'sender-not-bound' : 'not-writer' });
    expect(await h.wraps()).toEqual([]);
  });
  it('keeps observing a dispatched atomic transaction and holds the writer lock through late abort', async () => {
    const h = await harness(), abort = new AbortController(), gate = deferred<void>(), dispatched = deferred<void>(), actual = h.store.commit.bind(h.store);
    vi.spyOn(h.store, 'commit').mockImplementation(async (write) => { await actual(write); if (write.events?.put?.some((row) => row.kind === 1059)) { dispatched.resolve(); await gate.promise; } });
    const pending = h.f.ensureRecordFanout({ expectedRecord: h.expected(), signal: abort.signal }); await dispatched.promise; abort.abort();
    let secondEntered = false;
    const second = h.locks.withLock('fathom-write-' + dbName(h.device.pubkey), async () => { secondEntered = true; });
    await Promise.resolve(); await Promise.resolve(); expect(secondEntered).toBe(false);
    gate.resolve(); expect(await pending).toMatchObject({ kind: 'committed', created: 7 }); await second; expect(secondEntered).toBe(true);
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toMatchObject({ kind: 'unchanged', existing: 7 });
  });
  it.each([false, true])('wipes all builder-owned randomness and conversation keys on failure=%s, preserving the held session key', async (failure) => {
    const h = await harness(), conversations: Uint8Array[] = [], draws: Uint8Array[] = [], random = insecureSeededRng('builder owned arrays'); capturedCrypto.conversations = conversations;
    const held = h.device.secretKey.slice(), scope = new OpeningScope(), rng = { bytes(size: number) { if (failure && draws.length === 2) throw Error('injected randomness failure'); const bytes = random.bytes(size); draws.push(bytes); return bytes; } };
    const build = () => buildRecordWrap({ record: h.original, device: h.device, recipient: h.s.fx.people.dad.pubkey, rng, clock: h.deps.clock, scope });
    try { if (failure) expect(build).toThrow(); else expect(build().event.kind).toBe(1059); }
    finally { scope.cancel(); }
    expect(conversations.length).toBe(failure ? 1 : 2); expect(draws.length).toBeGreaterThan(0); expect([...conversations, ...draws].every((bytes) => bytes.every((byte) => byte === 0))).toBe(true); expect(h.device.secretKey).toEqual(held);
  });
});

describe('fanout local count/byte limits and source/privacy boundaries', () => {
  it('uses default eight and hard maximum32 with a busy refusal and explicit retry', async () => {
    const random = insecureSeededRng('many eligible listed devices'), extra = Array.from({ length: 41 }, () => newDeviceKey(random));
    const h = await harness({
      seed(s) { extra.forEach((key, i) => { const person = i < 30 ? 'mum' : 'dad'; s.fact(person === 'mum' ? 'mumPhone' : 'dadPhone', person, 'family', { type: 'device', item: deviceItemId(key.pubkey), op: 'create', set: { device: key.pubkey, label: 'Listed device', platform: 'web' } }); }); },
      record(s, content) { const devices = content.devices as Record<string, string[]>; return { ...content, devices: { ...devices, [s.fx.people.mum.pubkey]: [...devices[s.fx.people.mum.pubkey]!, ...extra.slice(0, 30).map((key) => key.pubkey)], [s.fx.people.dad.pubkey]: [...devices[s.fx.people.dad.pubkey]!, ...extra.slice(30).map((key) => key.pubkey)] } }; },
    });
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toMatchObject({ kind: 'committed', created: 8, existing: 0, remaining: 40 });
    const commit = vi.spyOn(h.store, 'commit');
    const results = await Promise.all([h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 32 }), h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 32 })]);
    expect(results).toMatchObject([{ kind: 'committed', created: 32, existing: 8, remaining: 8 }, { kind: 'refused', reason: 'busy' }]);
    expect(commit.mock.calls.map(([write]) => write.events?.put?.length)).toEqual([32]);
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 32 })).toMatchObject({ kind: 'committed', created: 8, existing: 40, remaining: 0 });
    expect(commit.mock.calls.map(([write]) => write.events?.put?.length)).toEqual([32, 8]);
    expect(new Set((await h.wraps()).map((row) => row.id)).size).toBe(48);
  });
  it('honors the actual aggregate outer-wire byte budget independently of maxWraps', async () => {
    const h = await harness({ record: (_s, content) => ({ ...content, originalExtension: 'x'.repeat(220_000) }) });
    const result = await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 32 });
    expect(result.kind).toBe('committed'); if (result.kind === 'refused') throw Error(result.reason);
    expect(result.created).toBeGreaterThan(0); expect(result.created).toBeLessThan(7); expect(result.remaining).toBe(7 - result.created);
    expect((await h.wraps()).reduce((sum, row) => sum + wireBytes(row.wire), 0)).toBeLessThanOrEqual(2 * 1024 * 1024);
    const before = await h.wraps();
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toMatchObject({ kind: 'committed', existing: before.length });
  });
  it('uses extended-length NIP44 without the old65535 limit and preserves exact original wire', async () => {
    const h = await harness({ record: (_s, content) => ({ ...content, originalExtension: 'é'.repeat(35_000) }) });
    expect(wireBytes(wireJson(h.original))).toBeGreaterThan(65535);
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 })).toMatchObject({ kind: 'committed', created: 1 });
    const row = (await h.wraps())[0]!, outer = verifySignedEvent(parseWire(row.wire))!, key = outer.tags[0]![1]!;
    const recipients = [...Object.values(h.s.fx.people).map((person) => person.key), ...Object.values(h.s.fx.devices)], recipient = recipients.find((candidate) => candidate.pubkey === key)!;
    const outerKey = nip44.getConversationKey(recipient.secretKey, outer.pubkey), seal = verifySignedEvent(JSON.parse(nip44.decrypt(outer.content, outerKey)))!; outerKey.fill(0);
    const innerKey = nip44.getConversationKey(recipient.secretKey, seal.pubkey);
    expect(nip44.decrypt(seal.content, innerKey)).toBe(wireJson(h.original)); innerKey.fill(0);
  });
  it('rejects oversized UTF8 originals even when UTF16 character count is below the source limit', async () => {
    const h = await harness({ record: (_s, content) => ({ ...content, originalExtension: 'é'.repeat(RECORD_SOURCE_MAX_BYTES / 2) }) });
    expect(wireJson(h.original).length).toBeLessThan(RECORD_SOURCE_MAX_BYTES); expect(wireBytes(wireJson(h.original))).toBeGreaterThan(RECORD_SOURCE_MAX_BYTES);
    const rng = vi.spyOn(h.rng, 'bytes'); expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'record-too-large' }); expect(rng).not.toHaveBeenCalled();
  });
  it('rejects a real exactly1MiB original whose padded outer exceeds the separate2MiB limit', async () => {
    const h = await harness({ record(s, content) {
      const empty = { ...content, originalExtension: '' }, event = s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [['custom', 'preserve exact original']], content: JSON.stringify(empty) });
      return { ...empty, originalExtension: 'x'.repeat(RECORD_SOURCE_MAX_BYTES - wireBytes(wireJson(event))) };
    } });
    expect(wireBytes(wireJson(h.original))).toBe(RECORD_SOURCE_MAX_BYTES);
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 })).toEqual({ kind: 'refused', reason: 'envelope-too-large' }); expect(await h.wraps()).toEqual([]); expect(h.metadata.size).toBe(0);
  });
  it('rejects padded outer expansion for a multibyte original strictly below the source byte limit', async () => {
    const h = await harness({ record(s, content) {
      const empty = { ...content, originalExtension: '' }, event = s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [['custom', 'preserve exact original']], content: JSON.stringify(empty) });
      return { ...empty, originalExtension: 'é'.repeat(Math.floor((RECORD_SOURCE_MAX_BYTES - wireBytes(wireJson(event)) - 128) / 2)) };
    } });
    expect(wireBytes(wireJson(h.original))).toBeLessThan(RECORD_SOURCE_MAX_BYTES);
    expect(wireBytes(wireJson(h.original))).toBeGreaterThan(RECORD_SOURCE_MAX_BYTES - 256);
    expect(wireJson(h.original).length).toBeLessThan(RECORD_SOURCE_MAX_BYTES * 0.6);
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 })).toEqual({ kind: 'refused', reason: 'envelope-too-large' }); expect(await h.wraps()).toEqual([]);
  });
  it('refuses accepted storage mode3 and does not create queues', async () => {
    const h = await harness({ record(s, content) { return { ...content, storage: { mode: 3, relay: 'wss://private.example', media: 'https://private.example', self: s.fx.devices.mumPhone.pubkey } }; } });
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'not-mode2' }); expect(await h.store.outbox()).toEqual([]);
  });
  it('stages the version that switched mode 2 back to mode 1 once more, for its farewell to the old relays (spec 05 §1, M4 task 11b)', async () => {
    const h = await harness({ record(_s, content) { return { ...content, storage: { mode: 1 } }; } });
    expect(h.f.snapshot()!.records.at(-2)!.storage.mode).toBe(2);
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.expected() })).toMatchObject({ kind: 'committed' });
    expect((await h.wraps()).length).toBeGreaterThan(0);
  });
  it('refuses no family and missing original source without reconstructing it from the projection', async () => {
    const h = await harness();
    expect(await h.privateStage({ source: () => null })).toEqual({ kind: 'refused', reason: 'record-unavailable' });
    expect(await h.privateStage({ snapshot: () => null })).toEqual({ kind: 'refused', reason: 'no-family' });
  });
  it('checks the exact accepted head after a queued record change including a same-version lower-ID replacement', async () => {
    const h = await harness({ record: (_s, content) => content }), previous = h.expected();
    let lower!: VerifiedEvent;
    for (let n = 0; n < 200; n++) { lower = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(h.original.content), probe: n }) }); if (lower.id < previous) break; }
    expect(lower.id < previous).toBe(true);
    const gate = deferred<void>(), entered = deferred<void>();
    const lock = h.locks.withLock('fathom-write-' + dbName(h.device.pubkey), async () => { entered.resolve(); await gate.promise; }); await entered.promise;
    const change = h.f.setFamily({ anchor: h.s.fx.people.mum.pubkey, familyId: h.s.fx.familyId, records: [...h.records, lower] }), pending = h.f.ensureRecordFanout({ expectedRecord: previous }); gate.resolve(); await lock; await change;
    expect(h.expected()).toBe(lower.id); expect(await pending).toEqual({ kind: 'refused', reason: 'stale-record' }); expect(await h.wraps()).toEqual([]);
  });
  it('exports exact opaque wraps but no local queue/provenance, including the forgotten-lock local gather boundary', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected() });
    const file = await writeExport({ store: h.store, keyStore: h.keys, device: h.device, person: h.deps.person, record: h.f.snapshot()!.ledger.record, app: 'fathom-test', rng: h.rng, clock: h.deps.clock });
    const result = await openExport(file, fakeSigner({ key: h.s.fx.people.mum.key }));
    expect(result).not.toBeNull(); if (!result || 'signerError' in result) throw Error('export recipient unavailable');
    expect(result.events.filter((wire) => (parseWire(wire) as { kind: number }).kind === 1059).sort()).toEqual((await h.wraps()).map((row) => row.wire).sort());
    const local = await contentsFromStore({ store: h.store, person: h.deps.person, familyId: h.s.fx.familyId, device: h.device.pubkey });
    for (const contents of [result, local]) {
      const serialized = JSON.stringify(contents);
      expect(serialized).not.toContain(RECORD_FANOUT_META_PREFIX); expect(Object.hasOwn(contents, 'outbox')).toBe(false);
      for (const value of Object.values(await h.currentMeta())) expect(serialized).not.toContain(value);
    }
  });
  it('does not adopt retained old-device provenance when opening a rekeyed store with another live unlisted sender', async () => {
    const fresh = newDeviceKey(insecureSeededRng('new held rekey device'));
    const h = await harness({ seed(s) { s.fact('mumPhone', 'mum', 'family', { type: 'device', item: deviceItemId(fresh.pubkey), op: 'create', set: { device: fresh.pubkey, label: 'New device', platform: 'web' } }); } });
    await h.f.ensureRecordFanout({ expectedRecord: h.expected() }); const old = await h.currentMeta(), expectedRecord = h.expected();
    await h.f.close(); const newer = await openFathom({ ...h.deps, device: fresh }); closing.push(newer);
    expect(await newer.ensureRecordFanout({ expectedRecord })).toMatchObject({ kind: 'committed', created: 7, existing: 0 }); expect((await h.wraps()).length).toBe(14);
    for (const [name, value] of Object.entries(old)) expect(await h.store.meta(name)).toBe(value);
  });
});


describe('private retained record origin, without publication authority', () => {
  it('authenticates genuine retained local record bytes after a fresh vault opening without entropy or writes', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const row = (await h.wraps())[0]!, before = await h.store.readAll(), meta = await h.currentMeta();
    const rng = vi.spyOn(h.rng, 'bytes'), commit = vi.spyOn(h.store, 'commit'), put = vi.spyOn(h.keys, 'put');
    const origin = await h.origin(); expect(origin).toMatchObject({ kind: 'local-record-origin', wrapId: row.id, wire: row.wire });
    expect(origin?.tuple[3]).toBe(h.expected()); expect(origin?.tuple[5]).toBe(h.device.pubkey);
    expect(Object.isFrozen(origin)).toBe(true); expect(Object.isFrozen(origin?.tuple)).toBe(true);
    expect(rng).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled();
    expect(await h.store.readAll()).toEqual(before); expect(await h.currentMeta()).toEqual(meta);
    expect((await h.f.outbox().read()).rows.find(item => item.row.ref === row.id)?.source).toEqual({ kind: 'blocked', reason: 'unknown-wrap-provenance' });
  });
  it('does not treat received ciphertext without an addressable record proof as local origin', async () => {
    const h = await harness(), other = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const row = (await h.wraps())[0]!; expect(await other.origin({ row, queue: undefined, barriers: [] })).toBeNull();
  });
  it('refuses a planted plaintext proof instead of authenticating its schema as origin', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const opened = await h.opened();
    await h.store.commit({ meta: Object.fromEntries(opened.map(item => [item.name, JSON.stringify(item.value)])) });
    await expect(h.origin()).rejects.toThrow();
  });
  it('refuses a wrong authenticated wire digest even when the outer event itself remains genuine', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const proof = (await h.opened()).find(item => item.name.includes(':p1:'))!;
    await h.replaceValue(proof.name, { ...proof.value, wireDigest: '00'.repeat(32) });
    await expect(h.origin()).rejects.toThrow('invalid-local-state');
  });
  it('refuses missing intent behind an actual sealed local proof', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const intent = [...h.metadata.keys()].find(name => name.includes(':i1:'))!; await h.store.commit({ meta: { [intent]: null } });
    await expect(h.origin()).rejects.toThrow('invalid-local-state');
  });
  it('keeps equal-ID blob barriers separate and refuses the actual outer event barrier', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 }); const row = (await h.wraps())[0]!;
    const blob = { type: 'blob' as const, id: row.id, author: null, c: null, at: NOW };
    expect(await h.origin({ barriers: [blob] })).toMatchObject({ kind: 'local-record-origin', wrapId: row.id });
    await expect(h.origin({ barriers: [{ ...blob, type: 'event' }] })).rejects.toThrow('invalid-local-state');
  });

  it.each(['wire', 'author', 'kind', 'authored', 'imported-null', 'imported-number', 'tier', 'counter'] as const)('refuses a retained %s mismatch despite genuine sealed proof', async fault => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const row = { ...(await h.wraps())[0]! };
    if (fault === 'wire') row.wire += ' ';
    if (fault === 'author') row.author = '00'.repeat(32);
    if (fault === 'kind') row.kind = 4460;
    if (fault === 'authored') row.authored = true;
    if (fault === 'imported-null') row.imported = null as unknown as boolean;
    if (fault === 'imported-number') row.imported = 0 as unknown as boolean;
    if (fault === 'tier') row.v = 'aa'.repeat(16);
    if (fault === 'counter') row.c = 0;
    await expect(h.origin({ row })).rejects.toThrow();
  });
  it.each(['missing', 'key', 'type', 'reference', 'receipt'] as const)('refuses a retained queue %s mismatch', async fault => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const queue = { ...(await h.store.outbox())[0]! };
    if (fault === 'key') queue.id = 'event:' + '00'.repeat(32);
    if (fault === 'type') queue.type = 'blob';
    if (fault === 'reference') queue.ref = '00'.repeat(32);
    if (fault === 'receipt') queue.relays = { 'wss://old.example': { state: 'pending', attempts: -1, nextAt: null } };
    await expect(h.origin({ queue: fault === 'missing' ? undefined : queue })).rejects.toThrow();
  });
  it.each(['head', 'sender', 'recipient'] as const)('refuses an EVENT barrier on the original %s binding basis', async which => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected() });
    const proof = (await h.opened()).find(item => item.name.includes(':p1:') && item.value.recipientBinding !== null)!;
    const row = (await h.wraps()).find(item => item.id === proof.value.wrapId)!;
    const id = which === 'head' ? (proof.value.tuple as string[])[3]! : (which === 'sender' ? proof.value.senderBinding : proof.value.recipientBinding) as string;
    await expect(h.origin({ row, barriers: [{ type: 'event', id, author: null, c: null, at: NOW }] })).rejects.toThrow('invalid-local-state');
  });
  it('retains historical origin under its original head without making it current publication authority', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 }); const head = h.expected();
    const next = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(h.original.content), version: 3 }) });
    await h.f.setFamily({ anchor: h.s.fx.people.mum.pubkey, familyId: h.s.fx.familyId, records: [...h.records, next] });
    expect(h.expected()).not.toBe(head); expect((await h.origin())?.tuple[3]).toBe(head);
  });
  it('does not transplant addressable origin to a different actual device key', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    expect(await h.origin(undefined, { device: h.s.fx.devices.dadPhone })).toBeNull();
  });
  it('returns captured authenticated bytes when a metadata provider changes the caller row later', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const row = { ...(await h.wraps())[0]! }, wire = row.wire;
    const store = { meta: async (name: string) => { row.wire = 'late unchecked bytes'; row.kind = 1; return h.store.meta(name); } };
    expect(await h.origin({ row }, { store })).toMatchObject({ kind: 'local-record-origin', wire });
  });
  it('refuses an already aborted reader before metadata dispatch', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const abort = new AbortController(); abort.abort(); const meta = vi.spyOn(h.store, 'meta');
    await expect(h.origin(undefined, { signal: abort.signal })).rejects.toHaveProperty('name', 'AbortError'); expect(meta).not.toHaveBeenCalled();
  });
  it('wipes its owned key immediately and retains a cancelled actual metadata provider through retirement', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const abort = new AbortController(), entered = deferred<void>(), finish = deferred<void>(), derived: Uint8Array[] = []; capturedCrypto.derived = derived;
    let calls = 0, settled = false;
    const store = { meta: async (name: string) => { calls++; entered.resolve(); await finish.promise; return h.store.meta(name); } };
    const outcome = h.origin(undefined, { store, signal: abort.signal }).then(value => { settled = true; return { value, error: null }; }, error => { settled = true; return { value: null, error }; });
    await entered.promise; expect(derived).toHaveLength(1); expect(derived[0]!.some(byte => byte !== 0)).toBe(true);
    abort.abort(); expect(derived[0]!.every(byte => byte === 0)).toBe(true);
    await new Promise<void>(resolve => setImmediate(resolve)); expect(settled).toBe(false); expect(calls).toBe(1);
    finish.resolve(); expect((await outcome).error).toHaveProperty('name', 'AbortError'); expect(calls).toBe(1);
  });
  it('fences a metadata method getter that cancels before invoking its body', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const abort = new AbortController(), body = vi.fn(async (_name: string) => null);
    const store = { get meta() { abort.abort(); return body; } };
    await expect(h.origin(undefined, { store, signal: abort.signal })).rejects.toHaveProperty('name', 'AbortError'); expect(body).not.toHaveBeenCalled();
  });
  it('stops before reading intent when actual vault opening retires its owner', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const actual = createMetaVault(await h.keys.get(metaKeyName), null), abort = new AbortController(), meta = vi.spyOn(h.store, 'meta');
    const vault = { ...actual, open(name: string, value: string) { const plain = actual.open(name, value); abort.abort(); return plain; } };
    try { await expect(h.origin(undefined, { vault, signal: abort.signal })).rejects.toHaveProperty('name', 'AbortError'); expect(meta).toHaveBeenCalledTimes(1); }
    finally { actual.wipe(); }
  });

  it.each(['sourceDigest', 'senderBinding', 'recipientBinding'] as const)('refuses line-terminated %s in actual authenticated record evidence', async field => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected() });
    const opened = await h.opened(), proof = opened.find(item => item.name.includes(':p1:') && item.value.recipientBinding !== null)!;
    const row = (await h.wraps()).find(item => item.id === proof.value.wrapId)!;
    const changed = String(proof.value[field]) + String.fromCharCode(10);
    await h.replaceValue(proof.name, { ...proof.value, [field]: changed });
    if (field === 'sourceDigest') {
      const intent = opened.find(item => item.name === proof.value.intentName)!;
      await h.replaceValue(intent.name, { ...intent.value, sourceDigest: changed });
    }
    await expect(h.origin({ row })).rejects.toThrow('invalid-local-state');
  });
  it('refuses oversized stored proof before asking the actual vault to decrypt it', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 });
    const proof = (await h.opened()).find(item => item.name.includes(':p1:'))!;
    await h.store.commit({ meta: { [proof.name]: 'm1:' + 'A'.repeat(5504) } });
    const actual = createMetaVault(await h.keys.get(metaKeyName), null), open = vi.spyOn(actual, 'open');
    try { await expect(h.origin(undefined, { vault: actual })).rejects.toThrow(); expect(open).not.toHaveBeenCalled(); }
    finally { actual.wipe(); }
  });
  it('preserves an exact falsy owner-revocation cause after the actual provider returns', async () => {
    const h = await harness(); await h.f.ensureRecordFanout({ expectedRecord: h.expected(), maxWraps: 1 }); let live = true;
    const store = { meta: async (name: string) => { const value = await h.store.meta(name); live = false; return value; } };
    const result = await h.origin(undefined, { store, check() { if (!live) throw 0; } }).then(() => 'fulfilled', error => error as unknown);
    expect(result).toBe(0);
  });
});
