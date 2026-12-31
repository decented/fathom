import { sha256 } from '@noble/hashes/sha2.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex, toHex } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import { readFactTags } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import type { Storage } from '../family/record';
import { rootKeyName } from '../keys/keyring';
import { rootFingerprint } from '../keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, SESSION_COMMIT, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { dbName, META, outboxKeyOf, type EventRow, type Store, type StoreTestHooks } from '../store/store';
import type { DispatchCandidate, OutboxSessionPort, PreparedAttempt } from './outbox';
import { createSessionOutbox, type OutboxMediaPolicy, type OutboxRepairRelays } from './outbox-session';
import { planOutbox } from './outbox';
import { MAX_UPLOAD_CIPHERTEXT_BYTES, MIN_UPLOAD_CIPHERTEXT_BYTES } from './upload-limits';
import { closedTooLargeNote, REFUSAL_TTL_SEC, RELAY_SIZES_META, SILENT_TIMEOUT_NOTE, SUSPECT_PREFIX } from './relay-size';

const NOW = 1_800_000_000, ITEM = 'ac'.repeat(16);
const RELAY = 'wss://relay.example', OTHER = 'wss://other.example', THIRD = 'wss://third.example';
const MEDIA = 'https://media.example', MEDIA2 = 'https://second-media.example';
const closing: Fathom[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const f of closing.splice(0)) await f.close(); });
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};
const rowOf = (event: VerifiedEvent): EventRow => {
  const tags = readFactTags(event);
  return { id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: true, storedAt: NOW };
};

async function harness(options: { storage?: Storage; hooks?: StoreTestHooks; seed?: (s: ReturnType<typeof scenario>) => void; repair?: OutboxRepairRelays } = {}) {
  const s = scenario(); s.standardFamily(); options.seed?.(s);
  const store = memoryStore(options.hooks);
  const keyStore = memoryKeyStore(), locks = inProcessLocks();
  for (const vault of Object.values(s.fx.vaults)) await keyStore.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  let records = [...s.fx.recordEvents];
  if (options.storage) {
    const content = { ...JSON.parse(records[1]!.content) as object, version: 3, storage: options.storage };
    records.push(s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify(content) }));
  }
  await store.commit({ events: { put: s.events.map(rowOf) }, meta: await sealedMeta(keyStore, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
  const f = await openFathom({ store, keyStore, locks, clock: fixedClock(NOW), rng: insecureSeededRng('outbox-session'), device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey, signer: null, outboxEndpoints: browserEndpointCodec, ...(options.repair ? { outboxRepairRelays: options.repair } : {}) });
  closing.push(f);
  let alive = true, writable = true, now = NOW;
  const port = (overrides: { store?: Store; policy?: OutboxMediaPolicy; codec?: typeof browserEndpointCodec } = {}): OutboxSessionPort => createSessionOutbox({
    store: overrides.store ?? store, snapshot: () => f.snapshot(), open: () => alive && f.snapshot() !== null,
    writable: () => writable && f.writable, nowSec: () => now,
    locked: (fn) => locks.withLock(`fathom-write-${dbName(s.fx.devices.mumPhone.pubkey)}`, fn),
    subscribe: (fn) => f.subscribe(fn), codec: overrides.codec ?? browserEndpointCodec,
    ...(overrides.policy ? { mediaPolicy: overrides.policy } : {}),
    ...(options.repair ? { repairRelays: options.repair } : {}),
  });
  const save = async (media: { bytes: Uint8Array; hash: string } | null = null) => {
    const result = await f.save({ vaultOwner: s.fx.people.mum.pubkey, tierName: 'private', content: { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Test entry', ...(media ? { media: [{ media_id: 'bc'.repeat(16), type: 'photo', mime: 'image/jpeg', size: 4, sha256: media.hash, key: 'cd'.repeat(32) }] } : {}) } }, ...(media ? { blobs: [{ sha256: media.hash, bytes: media.bytes }] } : {}) });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(JSON.stringify(result));
    return result.event;
  };
  const changeStorage = async (storage: Storage) => {
    const last = records.at(-1)!;
    const content = { ...JSON.parse(last.content) as { version: number }, storage };
    content.version++;
    records = [...records, s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify(content) })];
    await f.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records });
  };
  /** Saves the `family` fact carrying the latest record version, as the managing guardian's switch does. */
  const saveRecordFact = async () => {
    const last = records.at(-1)!;
    const result = await f.save({ vaultOwner: s.fx.people.mum.pubkey, tierName: 'family', content: { type: 'family', item: s.fx.familyId, op: f.snapshot()!.model.items.has(`${s.fx.people.mum.pubkey}|${s.fx.familyId}|family`) ? 'edit' : 'create', set: { record: JSON.parse(wireJson(last)) as unknown } } });
    if (!result.ok) throw new Error(JSON.stringify(result));
    return { fact: result.event, record: last };
  };
  /** As the switch does (signAndSaveVersion): the `family` fact carrying a new version is saved while the old head is still accepted, so it is queued; the
   * chain then takes the new version from that fact. */
  const saveRecordFactFor = async (storage: Storage) => {
    const last = records.at(-1)!;
    const content = { ...JSON.parse(last.content) as { version: number }, storage };
    content.version++;
    const next = s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify(content) });
    const result = await f.save({ vaultOwner: s.fx.people.mum.pubkey, tierName: 'family', content: { type: 'family', item: s.fx.familyId, op: f.snapshot()!.model.items.has(`${s.fx.people.mum.pubkey}|${s.fx.familyId}|family`) ? 'edit' : 'create', set: { record: JSON.parse(wireJson(next)) as unknown } } });
    if (!result.ok) throw new Error(JSON.stringify(result));
    records = [...records, next];
    if (f.snapshot()!.records.at(-1)!.eventId !== next.id) await f.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records });
    return { fact: result.event, record: next };
  };
  return { s, store, f, port, save, changeStorage, saveRecordFact, saveRecordFactFor, setAlive: (value: boolean) => { alive = value; }, setWritable: (value: boolean) => { writable = value; }, setNow: (value: number) => { now = value; } };
}
function candidate(ref: string, endpoint = RELAY, type: 'event' | 'blob' = 'event'): DispatchCandidate {
  return { key: { type, ref }, endpoint, order: { createdAt: NOW, type, ref, endpoint } };
}
async function prepare(port: OutboxSessionPort, ref: string, endpoint = RELAY, type: 'event' | 'blob' = 'event'): Promise<PreparedAttempt> {
  const snapshot = await port.read();
  const result = await port.prepare(candidate(ref, endpoint, type), snapshot.configuration.revision);
  expect(result.kind).toBe('ready');
  if (result.kind !== 'ready') throw new Error(JSON.stringify(result));
  return result.attempt;
}
const bytesOf = (event: VerifiedEvent): number => new TextEncoder().encode(wireJson(event)).byteLength;
const media = () => { const bytes = new Uint8Array([1, 2, 3, 4]); return { bytes, hash: toHex(sha256(bytes)) }; };
const allowMedia: OutboxMediaPolicy = { revision: () => 'explicit-test-consent-1', decide: () => 'upload' };

describe('session-owned outbox preparation and completion', () => {
  it('keeps device AUTH ephemeral, using the current accepted relay configuration and no identity signer', async () => {
    const h = await harness(), before = await h.store.readAll(), counter = await h.store.meta(META.counter);
    const result = await h.f.authenticateRelay({ endpoint: RELAY, challenge: 'fixture-challenge' }, new AbortController().signal);
    expect(result.kind).toBe('signed');
    if (result.kind === 'signed') expect(verifySignedEvent(parseWire(result.eventWire))).toMatchObject({ pubkey: h.s.fx.devices.mumPhone.pubkey, kind: 22242, content: '',
      tags: [['relay', RELAY], ['challenge', 'fixture-challenge']] });
    expect(await h.store.readAll()).toEqual(before);
    expect(await h.store.meta(META.counter)).toBe(counter);
    await h.changeStorage({ mode: 1 });
    expect(await h.f.authenticateRelay({ endpoint: RELAY, challenge: 'late-challenge' }, new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'unconfigured-relay' });
    await h.f.close();
    expect(await h.f.authenticateRelay({ endpoint: RELAY, challenge: 'closed-challenge' }, new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'closed' });
  });

  it('publishes the record version that changed storage to the relays it left too, and nothing else (spec 05 §1)', async () => {
    let notes: { record: string; relays: string[] }[] = [];
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] }, repair: { current: () => notes } });
    await h.changeStorage({ mode: 2, relays: [OTHER, THIRD], media: [] });
    const { fact, record } = await h.saveRecordFact();
    const entry = await h.save(), port = h.port();
    // Before the switch is noted, the old relay is not known at all.
    expect((await port.read()).configuration.previous).toBeUndefined();
    expect((await port.prepare(candidate(fact.id, RELAY), (await port.read()).configuration.revision))).toEqual({ kind: 'blocked', reason: 'unconfigured-endpoint' });
    notes = [{ record: record.id, relays: [OTHER, RELAY] }];
    const read = await port.read();
    expect(read.configuration.relays.map((t) => t.id)).toEqual([OTHER, THIRD]);
    expect(read.configuration.previous?.map((t) => t.id)).toEqual([RELAY]);
    expect(read.configuration.transitions).toEqual([{ record: record.id, relays: [RELAY] }]);
    const factRow = read.rows.find((r) => r.row.ref === fact.id)!, entryRow = read.rows.find((r) => r.row.ref === entry.id)!;
    expect(factRow.extra?.map((t) => t.id)).toEqual([RELAY]);
    expect(entryRow.extra).toBeUndefined();
    const plan = planOutbox({ nowSec: NOW, snapshot: read, active: true, reserved: [], cursors: { event: null, blob: null }, limits: { eventSlots: 4, blobSlots: 1, maxDispatch: 5 } });
    expect(plan.dispatch.filter((c) => c.endpoint === RELAY).map((c) => c.key.ref)).toEqual([fact.id]);
    // New entries never go to the relay the family left.
    expect(await port.prepare(candidate(entry.id, RELAY), read.configuration.revision)).toEqual({ kind: 'blocked', reason: 'unconfigured-endpoint' });
    const old = await prepare(port, fact.id, RELAY);
    expect(old.endpoint.id).toBe(RELAY);
    expect(await port.complete(old.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
    expect((await h.store.outbox()).find((r) => r.ref === fact.id)?.relays[RELAY]?.state).toBe('ok');
    // The old relay never counts towards the record version's quorum.
    const after = planOutbox({ nowSec: NOW, snapshot: await port.read(), active: true, reserved: [], cursors: { event: null, blob: null } });
    expect(after.rows.find((r) => r.key.ref === fact.id)).toMatchObject({ accepted: 0, targets: 2, sent: false });
    expect(after.dispatch.some((c) => c.endpoint === RELAY)).toBe(false);
    // Device AUTH answers the old relay while it is in repair, and fact repair may visit it.
    expect((await h.f.authenticateRelay({ endpoint: RELAY, challenge: 'old-relay' }, new AbortController().signal)).kind).toBe('signed');
    // 30 days later the note is gone and so is the old relay.
    notes = [];
    expect((await port.read()).configuration.previous).toBeUndefined();
    expect(await h.f.authenticateRelay({ endpoint: RELAY, challenge: 'gone' }, new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'unconfigured-relay' });
  });

  it('2 -> 1: the version that switched back to mode 1 goes to the relays it left, alone, while it is the head (spec 05 §1, M4 task 11b)', async () => {
    let notes: { record: string; relays: string[] }[] = [];
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] }, repair: { current: () => notes } });
    const entry = await h.save();
    await h.changeStorage({ mode: 1 });
    const head = h.f.snapshot()!.ledger.record;
    expect(head.storage.mode).toBe(1);
    const port = h.port();
    // No note yet: mode 1 sends nothing.
    const quiet = (await port.read()).configuration;
    expect(quiet).toMatchObject({ mode: 1, relays: [] });
    expect(quiet.previous).toBeUndefined();
    notes = [{ record: head.eventId, relays: [RELAY, OTHER] }];
    const read = await port.read();
    expect(read.configuration).toMatchObject({ mode: 1, relays: [], media: [], farewell: true, transitions: [{ record: head.eventId, relays: [OTHER, RELAY] }] });
    expect(read.configuration.previous?.map((t) => t.id)).toEqual([OTHER, RELAY]);
    // The entry saved in mode 2 is not resent anywhere.
    expect(read.rows.find((r) => r.row.ref === entry.id)?.extra).toBeUndefined();
    const plan = planOutbox({ nowSec: NOW, snapshot: read, active: true, reserved: [], cursors: { event: null, blob: null } });
    expect(plan.rows.find((r) => r.key.ref === entry.id)?.blocked).toBe('device-only-mode');
    expect(plan.dispatch.some((c) => c.key.ref === entry.id)).toBe(false);
    expect(await port.prepare(candidate(entry.id, RELAY), read.configuration.revision)).toEqual({ kind: 'blocked', reason: 'unsupported-storage-mode' });
    // A later mode-1 version ends the farewell.
    await h.changeStorage({ mode: 1 });
    expect((await port.read()).configuration.farewell).toBeUndefined();
  });

  it('2 -> 1: the switching version\'s `family` fact, queued while mode 2 was the head, is sent to the old relays and nowhere else', async () => {
    let notes: { record: string; relays: string[] }[] = [];
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] }, repair: { current: () => notes } });
    const entry = await h.save();
    const { fact, record } = await h.saveRecordFactFor({ mode: 1 });
    notes = [{ record: record.id, relays: [RELAY, OTHER] }];
    const port = h.port(), read = await port.read();
    expect(read.configuration.farewell).toBe(true);
    const factRow = read.rows.find((r) => r.row.ref === fact.id)!;
    expect(factRow.extra?.map((t) => t.id)).toEqual([OTHER, RELAY]);
    const plan = planOutbox({ nowSec: NOW, snapshot: read, active: true, reserved: [], cursors: { event: null, blob: null } });
    expect(plan.dispatch.map((c) => [c.key.ref, c.endpoint]).sort()).toEqual([[fact.id, OTHER], [fact.id, RELAY]]);
    expect(plan.dispatch.some((c) => c.key.ref === entry.id)).toBe(false);
    const sent = await prepare(port, fact.id, RELAY);
    expect(await port.complete(sent.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
    expect((await h.store.outbox()).find((r) => r.ref === fact.id)?.relays[RELAY]?.state).toBe('ok');
    const after = planOutbox({ nowSec: NOW, snapshot: await port.read(), active: true, reserved: [], cursors: { event: null, blob: null } });
    expect(after.dispatch.map((c) => [c.key.ref, c.endpoint])).toEqual([[fact.id, OTHER]]);
    // A socket reset to an old relay clears that relay's retry delay, like a current relay's.
    const failed = await prepare(port, fact.id, OTHER);
    expect(await port.complete(failed.token, { kind: 'error', code: 'timeout' })).toEqual({ kind: 'applied' });
    expect((await h.store.outbox()).find((r) => r.ref === fact.id)?.relays[OTHER]).toMatchObject({ attempts: 1, nextAt: NOW + 5 });
    await port.reset({ kind: 'connected', endpoint: OTHER, connectionId: 'c1' });
    expect((await h.store.outbox()).find((r) => r.ref === fact.id)?.relays[OTHER]).toMatchObject({ attempts: 0, nextAt: NOW });
    // Once the 30 days end (the note is gone) nothing is sent.
    notes = [];
    expect((await port.read()).configuration.farewell).toBeUndefined();
    expect(planOutbox({ nowSec: NOW, snapshot: await port.read(), active: true, reserved: [], cursors: { event: null, blob: null } }).dispatch).toEqual([]);
  });

  it.each([['a move to other relays', { mode: 2, relays: [OTHER, THIRD], media: [] }], ['a farewell', { mode: 1 }]] as const)('a relay the family left is not sent an event as large as one it refused for its size (%s)', async (_name, storage) => {
    let notes: { record: string; relays: string[] }[] = [];
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] }, repair: { current: () => notes } });
    const { fact, record } = await h.saveRecordFactFor(storage.mode === 1 ? storage : { ...storage, relays: [...storage.relays], media: [] });
    notes = [{ record: record.id, relays: [RELAY] }];
    // It refused one as large before.
    await h.store.commit({ meta: { [RELAY_SIZES_META]: JSON.stringify({ [RELAY]: { refusedAt: bytesOf(fact), refusedSec: NOW } }) } });
    const port = h.port(), read = await port.read(), plan = planOutbox({ nowSec: NOW, snapshot: read, active: true, reserved: [], cursors: { event: null, blob: null } });
    expect(plan.dispatch.filter((c) => c.key.ref === fact.id).map((c) => c.endpoint)).toEqual(storage.mode === 1 ? [] : [OTHER, THIRD]);
    expect(await port.prepare(candidate(fact.id, RELAY), read.configuration.revision)).toEqual({ kind: 'blocked', reason: 'too-large' });
    // The old relay never counted towards quorum, so its refusal says nothing about the family's own relays.
    const status = plan.rows.find((r) => r.key.ref === fact.id)!;
    expect(status.tooLarge ?? []).toEqual([]); expect(status.oversized ?? false).toBe(false); expect(status.allRefused).toBe(false);
  });

  it('2 -> 1: a note whose relays all normalise away owes no farewell (the lane must not start for it)', async () => {
    let notes: { record: string; relays: string[] }[] = [];
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] }, repair: { current: () => notes } });
    const { record } = await h.saveRecordFactFor({ mode: 1 });
    notes = [{ record: record.id, relays: ['not a relay', 'http://plain.example'] }];
    const config = (await h.port().read()).configuration;
    expect(config.farewell).toBeUndefined();
    expect(h.f.farewellOwed()).toBe(false);
    notes = [{ record: record.id, relays: [RELAY] }];
    expect(h.f.farewellOwed()).toBe(true);
  });

  it('2 -> 1: farewellRelays names only the relays the farewell sends to (the head\'s note), none when nothing is owed', async () => {
    let notes: { record: string; relays: string[] }[] = [];
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] }, repair: { current: () => notes } });
    expect(h.f.farewellRelays()).toEqual([]);
    await h.changeStorage({ mode: 1 });
    const records = h.f.snapshot()!.records, head = records.at(-1)!, earlier = records.at(-2)!;
    // No note yet: nothing is owed, so nothing is named.
    expect(h.f.farewellRelays()).toEqual([]);
    // A note for the head (RELAY, OTHER) and one for an earlier version that left THIRD: mode 1 never contacts THIRD, so it is not named.
    notes = [{ record: earlier.eventId, relays: [THIRD] }, { record: head.eventId, relays: [RELAY, OTHER] }];
    expect(h.f.farewellOwed()).toBe(true);
    expect(h.f.farewellRelays()).toEqual([OTHER, RELAY]);
    // A note whose relays all normalise away owes nothing, so none is named.
    notes = [{ record: head.eventId, relays: ['not a relay'] }];
    expect(h.f.farewellRelays()).toEqual([]);
    // Only an earlier version's note: not the head's, so no farewell and none named.
    notes = [{ record: earlier.eventId, relays: [THIRD] }];
    expect(h.f.farewellOwed()).toBe(false);
    expect(h.f.farewellRelays()).toEqual([]);
    // A later mode-1 version ends the farewell.
    notes = [{ record: head.eventId, relays: [RELAY] }];
    expect(h.f.farewellRelays()).toEqual([RELAY]);
    await h.changeStorage({ mode: 1 });
    expect(h.f.farewellRelays()).toEqual([]);
  });

  it('2 -> 1: the managing guardian\'s device stages the switching version\'s envelopes and proves them for the old relays only', async () => {
    let notes: { record: string; relays: string[] }[] = [];
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] }, repair: { current: () => notes } });
    const { record } = await h.saveRecordFactFor({ mode: 1 });
    notes = [{ record: record.id, relays: [RELAY, OTHER] }];
    const staged = await h.f.ensureRecordFanout({ expectedRecord: record.id });
    expect(staged).toMatchObject({ kind: 'committed' });
    const read = await h.f.outbox().read();
    const wraps = read.rows.filter((r) => r.source.kind === 'blocked' && r.source.reason === 'unknown-wrap-provenance');
    expect(wraps.length).toBeGreaterThan(0);
    for (const wrap of wraps) expect(wrap.extra?.map((t) => t.id)).toEqual([OTHER, RELAY]);
    const port = h.f.wrapPublication();
    const ready = await port.prepareRecordPublication({ expectedRecord: record.id, wrapId: wraps[0]!.row.ref, endpoint: RELAY });
    expect(ready).toMatchObject({ kind: 'ready' });
    if (ready.kind === 'ready') port.releaseRecordPublication(ready.token);
    expect(await port.prepareRecordPublication({ expectedRecord: record.id, wrapId: wraps[0]!.row.ref, endpoint: THIRD })).toMatchObject({ kind: 'refused' });
    // A later mode-1 version is no farewell: nothing is staged for it.
    await h.changeStorage({ mode: 1 });
    expect(await h.f.ensureRecordFanout({ expectedRecord: h.f.snapshot()!.ledger.record.eventId })).toEqual({ kind: 'refused', reason: 'not-mode2' });
  });

  it('2 -> 2: an envelope of the record version that changed relays is proved for the relay it left (the publication due check takes old relays)', async () => {
    let notes: { record: string; relays: string[] }[] = [];
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] }, repair: { current: () => notes } });
    const { record } = await h.saveRecordFactFor({ mode: 2, relays: [OTHER, THIRD], media: [] });
    notes = [{ record: record.id, relays: [RELAY, OTHER] }];
    expect(await h.f.ensureRecordFanout({ expectedRecord: record.id })).toMatchObject({ kind: 'committed' });
    const wrap = (await h.f.outbox().read()).rows.find((r) => r.source.kind === 'blocked' && r.source.reason === 'unknown-wrap-provenance')!;
    expect(wrap.extra?.map((t) => t.id)).toEqual([RELAY]);
    const ready = await h.f.wrapPublication().prepareRecordPublication({ expectedRecord: record.id, wrapId: wrap.row.ref, endpoint: RELAY });
    expect(ready).toMatchObject({ kind: 'ready' });
    if (ready.kind === 'ready') h.f.wrapPublication().releaseRecordPublication(ready.token);
  });

  /** Sends the staged envelope of `record` to `endpoint` through the record publication lane and returns what the lane reports. */
  async function sendEnvelope(h: Awaited<ReturnType<typeof harness>>, record: string, endpoint: string) {
    const wrap = (await h.f.outbox().read()).rows.find((r) => r.source.kind === 'blocked' && r.source.reason === 'unknown-wrap-provenance')!;
    const port = h.f.wrapPublication(), ready = await port.prepareRecordPublication({ expectedRecord: record, wrapId: wrap.row.ref, endpoint });
    if (ready.kind !== 'ready') throw new Error(JSON.stringify(ready));
    const send = () => ({ result: Promise.resolve({ kind: 'accepted' as const }), settled: Promise.resolve() });
    const operation = port.beginRecordPublication(ready.token, { send, publishIdentity: send });
    const result = await operation.result; await operation.settled;
    return { wrap, result, stored: (await h.store.outbox()).find((r) => r.ref === wrap.row.ref) };
  }

  it('2 -> 2: an envelope accepted by the relay the change left is saved as that relay\'s receipt', async () => {
    let notes: { record: string; relays: string[] }[] = [];
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] }, repair: { current: () => notes } });
    const { record } = await h.saveRecordFactFor({ mode: 2, relays: [OTHER, THIRD], media: [] });
    notes = [{ record: record.id, relays: [RELAY, OTHER] }];
    expect(await h.f.ensureRecordFanout({ expectedRecord: record.id })).toMatchObject({ kind: 'committed' });
    const sent = await sendEnvelope(h, record.id, RELAY);
    expect(sent.result).toMatchObject({ kind: 'completed', receipt: 'applied' });
    expect(sent.stored?.relays[RELAY]?.state).toBe('ok');
  });

  it('2 -> 1: an envelope accepted by a relay the switch left is saved, and the farewell then has nothing left for that relay', async () => {
    let notes: { record: string; relays: string[] }[] = [];
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] }, repair: { current: () => notes } });
    const { record } = await h.saveRecordFactFor({ mode: 1 });
    notes = [{ record: record.id, relays: [RELAY, OTHER] }];
    expect(await h.f.ensureRecordFanout({ expectedRecord: record.id })).toMatchObject({ kind: 'committed' });
    const sent = await sendEnvelope(h, record.id, RELAY);
    expect(sent.result).toMatchObject({ kind: 'completed', receipt: 'applied' });
    expect(sent.stored?.relays[RELAY]?.state).toBe('ok');
    const row = (await h.f.outbox().read()).rows.find((r) => r.row.ref === sent.wrap.row.ref)!;
    expect(row.extra?.every((t) => t.id !== RELAY || row.row.relays[t.id]?.state === 'ok')).toBe(true);
  });

  it('a note for a record version this chain does not hold, an unreadable note or a relay still in use adds no old relay', async () => {
    let notes: unknown = [{ record: 'ab'.repeat(32), relays: [THIRD] }];
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] }, repair: { current: () => notes as { record: string; relays: string[] }[] } });
    const port = h.port(), revision = (await port.read()).configuration.revision;
    expect((await port.read()).configuration.previous).toBeUndefined();
    notes = [{ record: h.f.snapshot()!.ledger.record.eventId, relays: [RELAY, 'https://not-a-relay.example'] }];
    expect((await port.read()).configuration.previous).toBeUndefined();
    notes = 'garbage';
    expect((await port.read()).configuration).toMatchObject({ revision });
    const throwing = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] }, repair: { current: () => { throw new Error('unreadable'); } } });
    expect((await throwing.port().read()).configuration.previous).toBeUndefined();
  });

  it('resends exact stored wire, uses identity-bound single-use tokens, and consumes no fact counter', async () => {
    const h = await harness(), event = await h.save(), port = h.f.outbox();
    const counter = await h.store.meta(META.counter), before = await h.store.events();
    const first = await prepare(port, event.id);
    expect(first.payload).toEqual({ kind: 'event', eventId: event.id, wire: wireJson(event) });
    expect(await port.complete({ ...first.token }, { kind: 'accepted' })).toEqual({ kind: 'ignored' });
    port.release(first.token);
    const second = await prepare(port, event.id);
    expect(second.payload).toEqual(first.payload);
    expect(await port.complete(second.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
    expect(await port.complete(second.token, { kind: 'refused', note: 'late duplicate callback' })).toEqual({ kind: 'ignored' });
    expect((await h.store.outbox())[0]?.relays[RELAY]).toEqual({ state: 'ok', attempts: 0, nextAt: null });
    expect(await h.store.meta(META.counter)).toBe(counter);
    expect(await h.store.events()).toEqual(before);
  });

  it('merges simultaneous endpoint ACKs without overwriting either receipt, keeping remaining targets', async () => {
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER, THIRD], media: [] } });
    const event = await h.save(), port = h.port();
    const a = await prepare(port, event.id), b = await prepare(port, event.id, OTHER);
    expect(await Promise.all([port.complete(a.token, { kind: 'accepted' }), port.complete(b.token, { kind: 'accepted' })])).toEqual([{ kind: 'applied' }, { kind: 'applied' }]);
    const row = (await h.store.outbox())[0]!;
    expect(row.relays[RELAY]?.state).toBe('ok');
    expect(row.relays[OTHER]?.state).toBe('ok');
    expect((await prepare(port, event.id, THIRD)).payload).toEqual(a.payload);
  });

  it('never resurrects a physically erased source/queue from a late ACK, with typed barriers', async () => {
    const h = await harness(), event = await h.save(), port = h.port();
    const attempt = await prepare(port, event.id);
    await h.store.commit({ events: { del: [event.id] }, outbox: { del: [outboxKeyOf({ type: 'event', ref: event.id })] }, deleted: { put: [{ id: event.id, type: 'event', author: event.pubkey, c: 1, at: NOW }] } });
    expect(await port.complete(attempt.token, { kind: 'accepted' })).toEqual({ kind: 'ignored' });
    expect((await h.store.events()).some((value) => value.id === event.id)).toBe(false);
    expect(await h.store.outbox()).toEqual([]);
  });

  it('a blob barrier whose hash equals an event id never bars the event ACK', async () => {
    const h = await harness(), event = await h.save(), port = h.port();
    const attempt = await prepare(port, event.id);
    await h.store.commit({ deleted: { put: [{ id: event.id, type: 'blob', author: null, c: null, at: NOW }] } });
    expect(await port.complete(attempt.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
  });

  it('rejects stale accepted configuration and late results after invalidation, writer loss or close', async () => {
    const h = await harness(), event = await h.save(), port = h.port();
    const a = await prepare(port, event.id);
    await h.changeStorage({ mode: 2, relays: [RELAY, OTHER], media: [MEDIA] });
    expect(await port.complete(a.token, { kind: 'accepted' })).toEqual({ kind: 'ignored' });
    const b = await prepare(port, event.id);
    port.invalidate();
    expect(await port.complete(b.token, { kind: 'accepted' })).toEqual({ kind: 'ignored' });
    const c = await prepare(port, event.id);
    h.setWritable(false);
    expect(await port.complete(c.token, { kind: 'accepted' })).toEqual({ kind: 'closed' });
    h.setWritable(true);
    const d = await prepare(port, event.id);
    h.setAlive(false);
    expect(await port.complete(d.token, { kind: 'accepted' })).toEqual({ kind: 'closed' });
    expect((await h.store.outbox())[0]?.relays).toEqual({});
  });

  it('a prepare finishing after cancellation returns no payload or usable token', async () => {
    const h = await harness(), event = await h.save(), gate = deferred<void>(), entered = deferred<void>();
    const store = new Proxy(h.store, { get(target, key) {
      if (key === 'readAll') return async () => { entered.resolve(); await gate.promise; return target.readAll(); };
      return Reflect.get(target, key);
    } });
    const port = h.port({ store });
    const revision = (await h.port().read()).configuration.revision;
    const pending = port.prepare(candidate(event.id), revision);
    await entered.promise;
    port.invalidate(); gate.resolve();
    expect(await pending).toEqual({ kind: 'stale' });
    expect((await h.store.outbox())[0]?.relays).toEqual({});
  });

  it('restore barrier writes wait for preparation and prevent its later ACK from committing', async () => {
    const h = await harness(), event = await h.save(), gate = deferred<void>(), entered = deferred<void>();
    const store = new Proxy(h.store, { get(target, key) {
      if (key === 'readAll') return async () => { entered.resolve(); await gate.promise; return target.readAll(); };
      return Reflect.get(target, key);
    } });
    const port = h.port({ store }), revision = (await h.f.outbox().read()).configuration.revision;
    const pending = port.prepare(candidate(event.id), revision);
    await entered.promise;
    const restoring = h.f[SESSION_COMMIT]({ deleted: { put: [{ id: event.id, type: 'event', author: event.pubkey, c: 1, at: NOW }] } });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(await h.store.deletedRows()).toEqual([]);
    gate.resolve();
    const prepared = await pending;
    expect(prepared.kind).toBe('ready');
    await restoring;
    if (prepared.kind !== 'ready') throw new Error('expected preparation');
    expect(await port.complete(prepared.attempt.token, { kind: 'accepted' })).toEqual({ kind: 'ignored' });
    expect((await h.store.outbox())[0]?.relays).toEqual({});
  });

  it('authorized pre-purge history remains eligible while its ciphertext is still retained', async () => {
    let old!: VerifiedEvent;
    const h = await harness({ seed(s) {
      old = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Old private history' } });
      s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Reissued history' } });
      s.fact('mumPhone', 'mum', 'family', { type: 'purge', item: 'be'.repeat(16), op: 'create', set: { item: ITEM, ids: [old.id] } });
    } });
    expect(h.f.snapshot()!.model.deleted.has(old.id)).toBe(true);
    await h.store.commit({ outbox: { put: [{ id: outboxKeyOf({ type: 'event', ref: old.id }), type: 'event', ref: old.id, relays: {}, createdAt: NOW }] } });
    expect((await prepare(h.f.outbox(), old.id)).payload).toEqual({ kind: 'event', eventId: old.id, wire: wireJson(old) });
  });

  it('keeps a failed durable ACK retryable with identical bytes and a consumed failed token', async () => {
    let fail = false;
    const h = await harness({ hooks: { beforeComplete(write) { if (fail && write.outbox?.put?.some((row) => row.relays[RELAY]?.state === 'ok')) throw new Error('injected ACK commit failure'); } } });
    const event = await h.save(), port = h.port(), first = await prepare(port, event.id);
    fail = true;
    expect(await port.complete(first.token, { kind: 'accepted' })).toEqual({ kind: 'storage-error' });
    expect((await h.store.outbox())[0]?.relays).toEqual({});
    expect(await port.complete(first.token, { kind: 'accepted' })).toEqual({ kind: 'ignored' });
    fail = false;
    const retry = await prepare(port, event.id);
    expect(retry.payload).toEqual(first.payload);
    expect(await port.complete(retry.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
  });

  it('enforces durable backoff and permits one immediate probe for a clock outlier', async () => {
    const h = await harness(), event = await h.save(), port = h.port(), first = await prepare(port, event.id);
    expect(await port.complete(first.token, { kind: 'error', code: 'timeout' })).toEqual({ kind: 'applied' });
    const snapshot = await port.read();
    expect(await port.prepare(candidate(event.id), snapshot.configuration.revision)).toEqual({ kind: 'blocked', reason: 'retry-not-due' });
    h.setNow(NOW + 5);
    const second = await prepare(port, event.id); port.release(second.token);
    h.setNow(NOW - 10_000);
    expect((await prepare(port, event.id)).payload).toEqual(first.payload);
  });

  it('requires positive item authority even for an own ledger-accepted raw event; bare wraps stay blocked', async () => {
    let bad!: VerifiedEvent;
    const h = await harness({ seed(s) { bad = s.fact('mumPhone', 'mum', 'family', { type: 'adult.nudge', item: ITEM, op: 'create', set: { text: 'Wrong tier' } }); } });
    expect(h.f.snapshot()!.ledger.facts.has(bad.id)).toBe(true);
    await h.store.commit({ outbox: { put: [{ id: outboxKeyOf({ type: 'event', ref: bad.id }), type: 'event', ref: bad.id, relays: {}, createdAt: NOW }] } });
    const port = h.port(), snapshot = await port.read();
    expect(await port.prepare(candidate(bad.id), snapshot.configuration.revision)).toEqual({ kind: 'blocked', reason: 'not-item-authorized' });
    const wrap = h.s.fx.signAs('mum', { kind: 1059, created_at: NOW, tags: [], content: 'opaque fixture' });
    await h.store.commit({ events: { put: [rowOf(wrap)] }, outbox: { put: [{ id: outboxKeyOf({ type: 'event', ref: wrap.id }), type: 'event', ref: wrap.id, relays: {}, createdAt: NOW }] } });
    expect(await port.prepare(candidate(wrap.id), snapshot.configuration.revision)).toEqual({ kind: 'blocked', reason: 'unknown-wrap-provenance' });
  });
});

describe('outbox media policy and metadata', () => {
  it('plans without ciphertext reads and blocks publication until every dependency has upload quorum', async () => {
    const h = await harness({ storage: { mode: 2, relays: [RELAY], media: [MEDIA, MEDIA2] } });
    const picture = media(), event = await h.save(picture);
    let bytesRead = 0;
    const store = new Proxy(h.store, { get(target, key) { if (key === 'blob') return async (hash: string) => { bytesRead++; return target.blob(hash); }; return Reflect.get(target, key); } });
    const port = h.port({ store, policy: allowMedia });
    await port.read(); expect(bytesRead).toBe(0);
    const eventQueue = (await h.store.outbox()).find((row) => row.ref === event.id)!;
    await h.store.commit({ outbox: { put: [{ ...eventQueue, needs: [] }] } }); // persisted unsigned metadata cannot hide a signed dependency
    const revision = (await port.read()).configuration.revision;
    expect(await port.prepare(candidate(event.id), revision)).toEqual({ kind: 'blocked', reason: 'media-not-ready' });
    const a = await prepare(port, picture.hash, MEDIA, 'blob');
    expect(a.payload).toEqual({ kind: 'blob', sha256: picture.hash, bytes: picture.bytes });
    expect(await port.complete(a.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
    expect(await port.prepare(candidate(event.id), revision)).toEqual({ kind: 'blocked', reason: 'media-not-ready' });
    const b = await prepare(port, picture.hash, MEDIA2, 'blob');
    expect(await port.complete(b.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
    expect((await h.store.blobMetadata([picture.hash]))[0]?.servers).toEqual({ [MEDIA]: 'ok', [MEDIA2]: 'ok' });
    const ready = await prepare(port, event.id);
    expect(ready.payload).toEqual({ kind: 'event', eventId: event.id, wire: wireJson(event) });
    port.release(ready.token);
  });

  it('server presence is not public-media consent; explicit device-only retains encrypted bytes', async () => {
    const h = await harness(), picture = media(), event = await h.save(picture);
    const unknown = h.port(), snapshot = await unknown.read();
    expect(await unknown.prepare(candidate(picture.hash, MEDIA, 'blob'), snapshot.configuration.revision)).toEqual({ kind: 'blocked', reason: 'consent-unknown' });
    expect(await unknown.prepare(candidate(event.id), snapshot.configuration.revision)).toEqual({ kind: 'blocked', reason: 'media-not-ready' });
    const declined = h.port({ policy: { revision: () => 'explicit-declined', decide: () => 'child-media-declined' } });
    expect((await prepare(declined, event.id)).payload.kind).toBe('event');
    expect((await h.store.blob(picture.hash))?.bytes).toEqual(picture.bytes);
  });

  it('genuine durable upload receipts can release an event if its local ciphertext later goes missing', async () => {
    const h = await harness(), picture = media(), event = await h.save(picture), port = h.port({ policy: allowMedia });
    const upload = await prepare(port, picture.hash, MEDIA, 'blob');
    expect(await port.complete(upload.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
    await h.store.commit({ blobs: { del: [picture.hash] } });
    expect(await h.store.blobMetadata([picture.hash])).toEqual([]);
    expect((await prepare(port, event.id)).payload).toEqual({ kind: 'event', eventId: event.id, wire: wireJson(event) });
    // An actual physical erasure barrier takes precedence over every retained receipt.
    await h.store.commit({ deleted: { put: [{ id: picture.hash, type: 'blob', author: null, c: null, at: NOW }] } });
    const snapshot = await port.read();
    expect(await port.prepare(candidate(event.id), snapshot.configuration.revision)).toEqual({ kind: 'blocked', reason: 'media-not-ready' });
    const second = snapshot.rows.find((row) => row.row.ref === event.id)!;
    expect(second.dependencies.get(picture.hash)).toEqual({ kind: 'blocked', reason: 'barred' });
  });

  it('with no media servers a note goes without its photo here, but never over an erased or unauthorised one', async () => {
    const h = await harness({ storage: { mode: 2, relays: [RELAY], media: [] } }), picture = media(), event = await h.save(picture), port = h.port({ policy: allowMedia });
    await h.store.commit({ blobs: { del: [picture.hash] } });
    port.release((await prepare(port, event.id)).token);
    const row = (await h.store.outbox()).find((each) => each.ref === event.id)!, revision = (await port.read()).configuration.revision;
    await h.store.commit({ outbox: { put: [{ ...row, needs: [picture.hash, 'ef'.repeat(32)] }] } });
    expect(await port.prepare(candidate(event.id), revision)).toEqual({ kind: 'blocked', reason: 'media-not-ready' });
    await h.store.commit({ outbox: { put: [row] }, deleted: { put: [{ id: picture.hash, type: 'blob', author: null, c: null, at: NOW }] } });
    expect(await port.prepare(candidate(event.id), revision)).toEqual({ kind: 'blocked', reason: 'media-not-ready' });
  });

  it('a policy change during payload read returns no upload and its stale ACK cannot persist', async () => {
    const h = await harness(), picture = media(); await h.save(picture);
    let policyRevision = 1;
    const policy: OutboxMediaPolicy = { revision: () => String(policyRevision), decide: () => 'upload' };
    const gate = deferred<void>(), entered = deferred<void>();
    const store = new Proxy(h.store, { get(target, key) {
      if (key === 'blob') return async (hash: string) => { entered.resolve(); await gate.promise; return target.blob(hash); };
      return Reflect.get(target, key);
    } });
    const port = h.port({ store, policy }), snapshot = await port.read();
    const pending = port.prepare(candidate(picture.hash, MEDIA, 'blob'), snapshot.configuration.revision);
    await entered.promise; policyRevision++; gate.resolve();
    expect(await pending).toEqual({ kind: 'stale' });
    const owner = h.port({ policy });
    const attempt = await prepare(owner, picture.hash, MEDIA, 'blob');
    policyRevision++;
    expect(await owner.complete(attempt.token, { kind: 'accepted' })).toEqual({ kind: 'ignored' });
    expect((await h.store.blobMetadata([picture.hash]))[0]?.servers).toEqual({});
  });

  it('an endpoint codec cannot omit configured media and turn it into device-only permission', async () => {
    const h = await harness(), picture = media(), event = await h.save(picture);
    const port = h.port({ codec: { normalize(storage) { const normalized = browserEndpointCodec.normalize(storage); return { ...normalized, media: [], invalid: [] }; } } });
    const snapshot = await port.read();
    expect(snapshot.configuration.invalid.some((value) => value.role === 'media')).toBe(true);
    expect(await port.prepare(candidate(event.id), snapshot.configuration.revision)).toEqual({ kind: 'blocked', reason: 'invalid-configuration' });
  });

  it.each([0, -1, 1.5, NaN, Infinity, MAX_UPLOAD_CIPHERTEXT_BYTES + 1, Number.MAX_SAFE_INTEGER])('rejects derived metadata size %s before loading or copying ciphertext', async (size) => {
    const h = await harness(), picture = media(); await h.save(picture);
    const metadata = vi.fn(async (hashes: readonly string[]) => (await h.store.blobMetadata(hashes)).map((row) => ({ ...row, size })));
    const blob = vi.fn(h.store.blob.bind(h.store));
    const store = new Proxy(h.store, { get(target, key) {
      if (key === 'blobMetadata') return metadata;
      if (key === 'blob') return blob;
      return Reflect.get(target, key);
    } });
    const port = h.port({ store, policy: allowMedia }), revision = (await port.read()).configuration.revision; metadata.mockClear();
    expect(await port.prepare(candidate(picture.hash, MEDIA, 'blob'), revision)).toEqual({ kind: 'blocked', reason: 'invalid-blob-size' });
    expect(metadata).toHaveBeenCalledTimes(1); expect(blob).not.toHaveBeenCalled();
  });

  it.each([MIN_UPLOAD_CIPHERTEXT_BYTES, 4])('prepares actual nonempty opaque body size %s from one metadata inventory', async (size) => {
    const h = await harness(), bytes = new Uint8Array(size).fill(7), picture = { bytes, hash: toHex(sha256(bytes)) }; await h.save(picture);
    const metadata = vi.spyOn(h.store, 'blobMetadata'), blob = vi.spyOn(h.store, 'blob');
    const port = h.port({ policy: allowMedia }), revision = (await port.read()).configuration.revision; metadata.mockClear(); blob.mockClear();
    const result = await port.prepare(candidate(picture.hash, MEDIA, 'blob'), revision);
    expect(result.kind).toBe('ready'); if (result.kind !== 'ready') throw new Error(JSON.stringify(result));
    expect(result.attempt.payload).toEqual({ kind: 'blob', sha256: picture.hash, bytes });
    expect(metadata).toHaveBeenCalledTimes(1); expect(blob).toHaveBeenCalledTimes(1);
    // The fixture's plaintext reference.size is4 even when the held opaque transport body has1 byte.
    expect(MIN_UPLOAD_CIPHERTEXT_BYTES).toBe(1); expect(MAX_UPLOAD_CIPHERTEXT_BYTES).toBe(200 * 1024 * 1024 + 12 + 16);
  });

  it.each([3, MAX_UPLOAD_CIPHERTEXT_BYTES])('requires loaded byte length to agree with allowed metadata size %s before copying', async (size) => {
    const h = await harness(), picture = media(); await h.save(picture);
    const blob = vi.fn(h.store.blob.bind(h.store));
    const store = new Proxy(h.store, { get(target, key) {
      if (key === 'blobMetadata') return async (hashes: readonly string[]) => (await target.blobMetadata(hashes)).map((row) => ({ ...row, size }));
      if (key === 'blob') return blob;
      return Reflect.get(target, key);
    } });
    const port = h.port({ store, policy: allowMedia }), revision = (await port.read()).configuration.revision;
    expect(await port.prepare(candidate(picture.hash, MEDIA, 'blob'), revision)).toEqual({ kind: 'blocked', reason: 'invalid-blob' });
    expect(blob).toHaveBeenCalledTimes(1); // Exact maximum passes the early bound without allocating a200MiB test fixture.
  });

  it('preserves ordinary completion semantics for authorization-unavailable without receipt or backoff writes', async () => {
    const h = await harness(), picture = media(); await h.save(picture);
    const port = h.port({ policy: allowMedia }), a = await prepare(port, picture.hash, MEDIA, 'blob'), before = await h.store.outbox();
    const commit = vi.spyOn(h.store, 'commit');
    expect(await port.complete(a.token, { kind: 'unavailable', reason: 'authorization-unavailable' })).toEqual({ kind: 'ignored' });
    expect(commit).not.toHaveBeenCalled(); expect(await h.store.outbox()).toEqual(before);
    expect(await port.complete(a.token, { kind: 'accepted' })).toEqual({ kind: 'ignored' });
    expect((await prepare(port, picture.hash, MEDIA, 'blob')).payload.kind).toBe('blob');
  });
  it.each(['connection', 'protocol', 'timeout', 'upload-response-invalid'] as const)('retains a %s retry reason in the read-only media receipt', async (code) => {
    const h = await harness(), picture = media(); await h.save(picture);
    const port = h.port({ policy: allowMedia }), attempt = await prepare(port, picture.hash, MEDIA, 'blob');
    expect(await port.complete(attempt.token, { kind: 'error', code })).toEqual({ kind: 'applied' });
    const read = await port.read();
    expect(read.rows.find(row => row.row.ref === picture.hash)?.row.relays[MEDIA])
      .toEqual({ state: 'pending', attempts: 1, nextAt: NOW + 5, note: code });
  });
  it('answers an upload the busy slot turned away `ignored`, with no receipt and no back-off: no server was asked', async () => {
    const h = await harness(), picture = media(); await h.save(picture);
    const port = h.port({ policy: allowMedia }), attempt = await prepare(port, picture.hash, MEDIA, 'blob'), before = await h.store.outbox();
    expect(await port.complete(attempt.token, { kind: 'error', code: 'upload-slot-busy' })).toEqual({ kind: 'ignored' });
    expect(await h.store.outbox()).toEqual(before);
  });
  it('answers an attempt the pool refused for want of a socket (`unavailable: cancelled`) `ignored`, with no receipt: what the driver retries on (outbox-driver.ts)', async () => {
    const h = await harness(), event = await h.save(), port = h.port(), a = await prepare(port, event.id), before = await h.store.outbox();
    expect(await port.complete(a.token, { kind: 'unavailable', reason: 'cancelled' })).toEqual({ kind: 'ignored' });
    expect(await h.store.outbox()).toEqual(before);
  });

});

// Review V-platform (a7af0aa): a socket that times out having heard nothing is dropped, and the next attempt's fresh socket resets the relay's receipts. A row
// whose last attempt there timed out keeps its backoff over that reset (spec 05 §5: "a reconnect does not hurry its retry"), or a relay that takes the socket
// but never answers one event would see it every ~20 s on a fresh handshake instead of backing off to 10 minutes.
describe('a relay that never answers one event (spec 05 §5)', () => {
  const receipt = async (h: Awaited<ReturnType<typeof harness>>, ref: string) => (await h.store.outbox()).find((row) => row.ref === ref)!.relays[RELAY]!;
  // The pool's answer for a publication that timed out on a socket it then dropped as dead (relay-binding.ts `dropIfSilent`).
  const dropped = { kind: 'refused' as const, note: SILENT_TIMEOUT_NOTE };
  it('the retry interval lengthens across reconnects; a connection failure or a plain timeout is still reset by the reconnect', async () => {
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] } }), port = h.port();
    const silent = await h.save(), other = await h.save(), slow = await h.save();
    let now = NOW;
    expect(await port.complete((await prepare(port, silent.id)).token, dropped)).toEqual({ kind: 'applied' });
    expect(await receipt(h, silent.id)).toEqual({ state: 'pending', attempts: 1, nextAt: NOW + 5, note: SILENT_TIMEOUT_NOTE });
    expect(await port.complete((await prepare(port, other.id)).token, { kind: 'error', code: 'connection' })).toEqual({ kind: 'applied' });
    // A timeout on a socket that heard something (a slow relay), or while it was opening, is not the dead-socket mark.
    expect(await port.complete((await prepare(port, slow.id)).token, { kind: 'error', code: 'timeout' })).toEqual({ kind: 'applied' });
    const gaps: number[] = [];
    for (let round = 0; round < 4; round++) {
      const due = (await receipt(h, silent.id)).nextAt!;
      gaps.push(due - now); now = due; h.setNow(now);
      // The resend opens a fresh socket (it rides it: `keep`); the relay accepts the socket and stays silent until the attempt times out.
      const riding = await prepare(port, silent.id);
      await port.reset({ kind: 'connected', endpoint: RELAY, connectionId: `socket-${round}`, keep: riding.token });
      if (round === 0) for (const reset of [other, slow]) expect(await receipt(h, reset.id)).toMatchObject({ attempts: 0, nextAt: now });
      expect(await port.complete(riding.token, dropped)).toEqual({ kind: 'applied' });
    }
    gaps.push((await receipt(h, silent.id)).nextAt! - now);
    expect(gaps).toEqual([5, 10, 20, 40, 80]);
    // Coming to the foreground still resets it (spec 05 §5).
    await port.reset({ kind: 'foreground', generation: 1 });
    expect(await receipt(h, silent.id)).toMatchObject({ attempts: 0, nextAt: now });
  });
});

describe('the reset Sync now asks for (spec 05 §5)', () => {
  it('makes failed receipts due at once, wraps and other refusals included, but not a wait the relay asked for or a close mark, and leaves sends in flight alone', async () => {
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER, THIRD], media: [] } }), port = h.port();
    const failed = await h.save(), blocked = await h.save(), limited = await h.save(), riding = await h.save();
    const receipt = async (ref: string) => (await h.store.outbox()).find((row) => row.ref === ref)!.relays[RELAY]!;
    await port.complete((await prepare(port, failed.id)).token, { kind: 'error', code: 'timeout' });
    await port.complete((await prepare(port, blocked.id)).token, { kind: 'refused', note: 'blocked: not now' });
    await port.complete((await prepare(port, limited.id)).token, { kind: 'refused', note: 'rate-limited: slow down' });
    const held = await receipt(limited.id), sending = await prepare(port, riding.id);
    await port.reset({ kind: 'manual' });
    expect(await receipt(failed.id)).toMatchObject({ attempts: 0, nextAt: NOW });
    expect(await receipt(blocked.id)).toMatchObject({ state: 'refused', attempts: 0, nextAt: NOW });
    expect(await receipt(limited.id)).toEqual(held); expect(held).toMatchObject({ attempts: 1, nextAt: NOW + 5 });
    expect(await port.complete(sending.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
    expect((await receipt(riding.id)).state).toBe('ok');
  });

  it('a wait the relay asked for stands over every fresh connection too, and only a return to the foreground ends it early', async () => {
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER, THIRD], media: [] } }), port = h.port(), limited = await h.save(), failed = await h.save();
    const receipt = async (ref: string) => (await h.store.outbox()).find((row) => row.ref === ref)!.relays[RELAY]!;
    await port.complete((await prepare(port, limited.id)).token, { kind: 'refused', note: 'rate-limited: slow down' });
    await port.complete((await prepare(port, failed.id)).token, { kind: 'error', code: 'connection' });
    const held = await receipt(limited.id); expect(held).toMatchObject({ attempts: 1, nextAt: NOW + 5 });
    // The live subscription reconnects, then Sync now opens a socket for its catch-up.
    await port.reset({ kind: 'connected', endpoint: RELAY, connectionId: 'live' });
    expect(await receipt(limited.id)).toEqual(held); expect(await receipt(failed.id)).toMatchObject({ attempts: 0, nextAt: NOW });
    await port.reset({ kind: 'manual' }); await port.reset({ kind: 'connected', endpoint: RELAY, connectionId: 'catch-up' });
    expect(await receipt(limited.id)).toEqual(held);
    await port.reset({ kind: 'foreground', generation: 1 });
    expect(await receipt(limited.id)).toMatchObject({ attempts: 0, nextAt: NOW });
  });
});

describe('oversize refusals (spec 05 §5, M4 task 12a)', () => {
  const big = async (h: Awaited<ReturnType<typeof harness>>, item: string, chars: number) => {
    const result = await h.f.save({ vaultOwner: h.s.fx.people.mum.pubkey, tierName: 'private', content: { type: 'entry', item, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x'.repeat(chars) } } });
    if (!result.ok) throw new Error(JSON.stringify(result));
    return result.event;
  };
  const sizes = async (h: Awaited<ReturnType<typeof harness>>) => JSON.parse((await h.store.meta(RELAY_SIZES_META)) ?? 'null') as unknown;
  const receipt = async (h: Awaited<ReturnType<typeof harness>>, ref: string, endpoint = RELAY) => (await h.store.outbox()).find((row) => row.ref === ref)!.relays[endpoint]!;

  it('one close after a large event is a connection failure that keeps its backoff over a reconnect; a second close on the same row is a refusal, learned for later rows', async () => {
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER, THIRD], media: [] } }), port = h.port();
    const small = await h.save(), large = await big(h, 'a1'.repeat(16), 90_000), larger = await big(h, 'a2'.repeat(16), 100_000);
    expect(await port.complete((await prepare(port, small.id)).token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
    expect(await sizes(h)).toEqual({ [RELAY]: { acceptedUpTo: bytesOf(small) } });
    const marker = { kind: 'refused' as const, note: closedTooLargeNote(bytesOf(large)) };
    expect(await port.complete((await prepare(port, large.id)).token, marker)).toEqual({ kind: 'applied' });
    expect(await receipt(h, large.id)).toEqual({ state: 'pending', attempts: 1, nextAt: NOW + 5, note: `${SUSPECT_PREFIX}${bytesOf(large)} bytes` });
    expect(await sizes(h)).toEqual({ [RELAY]: { acceptedUpTo: bytesOf(small) } });
    expect((await port.read()).rows.find((r) => r.row.ref === large.id)!.tooLarge).toBeUndefined();
    // A reconnect hurries every other failed row, not this one: resending it at once would close the fresh socket (and the live subscription) again.
    await port.reset({ kind: 'connected', endpoint: RELAY, connectionId: 'fresh' });
    expect(await receipt(h, large.id)).toMatchObject({ nextAt: NOW + 5, attempts: 1 });
    h.setNow(NOW + 5);
    expect(await port.complete((await prepare(port, large.id)).token, marker)).toEqual({ kind: 'applied' });
    expect(await receipt(h, large.id)).toMatchObject({ state: 'refused', note: closedTooLargeNote(bytesOf(large)) });
    expect(await sizes(h)).toEqual({ [RELAY]: { acceptedUpTo: bytesOf(small), refusedAt: bytesOf(large), refusedSec: NOW + 5 } });
    const read = await port.read();
    expect(read.rows.find((r) => r.row.ref === large.id)!.tooLarge).toEqual([RELAY]);
    expect(read.rows.find((r) => r.row.ref === larger.id)!.tooLarge).toEqual([RELAY]);
    expect(read.rows.find((r) => r.row.ref === small.id)!.tooLarge).toBeUndefined();
    expect(await port.prepare(candidate(larger.id), read.configuration.revision)).toEqual({ kind: 'blocked', reason: 'too-large' });
    const plan = planOutbox({ nowSec: NOW + 1000, snapshot: read, active: true, reserved: [], cursors: { event: null, blob: null }, limits: { eventSlots: 4, blobSlots: 1, maxDispatch: 5 } });
    expect(plan.dispatch.filter((c) => c.endpoint === RELAY).map((c) => c.key.ref)).not.toContain(large.id);
    expect(plan.dispatch.filter((c) => c.endpoint === RELAY).map((c) => c.key.ref)).not.toContain(larger.id);
    // Two other relays can still take it: it is not "too large for your relays".
    expect(plan.rows.find((r) => r.key.ref === large.id)).toMatchObject({ tooLarge: [RELAY], oversized: false });
  });

  it('the attempt that rides a fresh socket keeps its answer over that socket\'s reset, so its close is the confirming second mark', async () => {
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] } }), port = h.port();
    const large = await big(h, 'a1'.repeat(16), 90_000), other = await h.save();
    const marker = { kind: 'refused' as const, note: closedTooLargeNote(bytesOf(large)) };
    expect(await port.complete((await prepare(port, large.id)).token, marker)).toEqual({ kind: 'applied' });
    h.setNow(NOW + 5);
    // The resend opens a fresh socket and names it (`keep`); the relay closes on it before or after the reset runs.
    const riding = await prepare(port, large.id), elsewhere = await prepare(port, other.id, OTHER);
    await port.reset({ kind: 'connected', endpoint: RELAY, connectionId: 'fresh', keep: riding.token });
    expect(await port.complete(riding.token, marker)).toEqual({ kind: 'applied' });
    expect(await receipt(h, large.id)).toMatchObject({ state: 'refused', note: closedTooLargeNote(bytesOf(large)) });
    // Any other attempt on that relay is still superseded, and `keep` naming an attempt on another relay keeps nothing here (nor is that attempt touched).
    const stale = await prepare(port, other.id);
    await port.reset({ kind: 'connected', endpoint: RELAY, connectionId: 'fresher', keep: elsewhere.token });
    expect(await port.complete(stale.token, { kind: 'accepted' })).toEqual({ kind: 'ignored' });
    expect(await port.complete(elsewhere.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
  });

  it('the riding attempt\'s close is kept when its answer comes before the reset: while its receipt waits for the lock, and once it is written', async () => {
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] } }), port = h.port();
    const large = await big(h, 'a1'.repeat(16), 90_000);
    const marker = { kind: 'refused' as const, note: closedTooLargeNote(bytesOf(large)) };
    expect(await port.complete((await prepare(port, large.id)).token, marker)).toEqual({ kind: 'applied' });
    h.setNow(NOW + 5);
    // The driver queues the notice's reset for its next pump; the relay's close can be answered in between, and `complete` has already
    // retired the token when its locked write waits behind the pump's reset.
    const riding = await prepare(port, large.id);
    const done = port.complete(riding.token, marker);
    await port.reset({ kind: 'connected', endpoint: RELAY, connectionId: 'fresh', keep: riding.token });
    expect(await done).toEqual({ kind: 'applied' });
    expect(await receipt(h, large.id)).toMatchObject({ state: 'refused', note: closedTooLargeNote(bytesOf(large)) });
    // Answered and written before the reset runs: the reset finds no token to keep and leaves the size refusal as it is.
    const h2 = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] } }), port2 = h2.port();
    const large2 = await big(h2, 'a1'.repeat(16), 90_000);
    expect(await port2.complete((await prepare(port2, large2.id)).token, marker)).toEqual({ kind: 'applied' });
    h2.setNow(NOW + 5);
    const riding2 = await prepare(port2, large2.id);
    expect(await port2.complete(riding2.token, marker)).toEqual({ kind: 'applied' });
    await port2.reset({ kind: 'connected', endpoint: RELAY, connectionId: 'fresh', keep: riding2.token });
    expect(await receipt(h2, large2.id)).toMatchObject({ state: 'refused', note: closedTooLargeNote(bytesOf(large2)) });
  });

  it('an answer that has come is written when a fresh socket for other work is noticed while its receipt waits for the lock', async () => {
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] } }), port = h.port();
    const large = await big(h, 'a1'.repeat(16), 90_000);
    const marker = { kind: 'refused' as const, note: closedTooLargeNote(bytesOf(large)) };
    // The first close: its mark is written although a small event's fresh socket (not naming this attempt, which has finished on the socket before) is noticed first.
    const first = await prepare(port, large.id);
    const firstDone = port.complete(first.token, marker);
    await port.reset({ kind: 'connected', endpoint: RELAY, connectionId: 'for-a-small-event' });
    expect(await firstDone).toEqual({ kind: 'applied' });
    expect((await receipt(h, large.id)).note).toBe(`${SUSPECT_PREFIX}${bytesOf(large)} bytes`);
    // The second close: confirmed the same way, so the relay is not sent the event a third time.
    h.setNow(NOW + 5);
    const second = await prepare(port, large.id);
    const secondDone = port.complete(second.token, marker);
    await port.reset({ kind: 'connected', endpoint: RELAY, connectionId: 'for-another-small-event' });
    expect(await secondDone).toEqual({ kind: 'applied' });
    expect(await receipt(h, large.id)).toMatchObject({ state: 'refused', note: closedTooLargeNote(bytesOf(large)) });
    // A relay's acceptance that has come stands too; a dropped connection is about the old socket, so the fresh one still supersedes it.
    const other = await prepare(port, large.id, OTHER), otherDone = port.complete(other.token, { kind: 'accepted' });
    await port.reset({ kind: 'connected', endpoint: OTHER, connectionId: 'fresh' });
    expect(await otherDone).toEqual({ kind: 'applied' });
    expect((await receipt(h, large.id, OTHER)).state).toBe('ok');
    const h2 = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] } }), port2 = h2.port(), small = await h2.save();
    const failed = await prepare(port2, small.id), failedDone = port2.complete(failed.token, { kind: 'error', code: 'connection' });
    await port2.reset({ kind: 'connected', endpoint: RELAY, connectionId: 'fresh' });
    expect(await failedDone).toEqual({ kind: 'ignored' });
  });

  it('a close on a relay that accepted an event at least this large is a connection failure, and a first close is never a refusal', async () => {
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] } }), port = h.port();
    const large = await big(h, 'a1'.repeat(16), 90_000), larger = await big(h, 'a2'.repeat(16), 100_000);
    expect(await port.complete((await prepare(port, large.id)).token, { kind: 'refused', note: closedTooLargeNote(bytesOf(large)) })).toEqual({ kind: 'applied' });
    expect(await receipt(h, large.id)).toMatchObject({ state: 'pending', attempts: 1 });
    expect(await h.store.meta(RELAY_SIZES_META)).toBeNull();
    expect(await port.complete((await prepare(port, larger.id)).token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
    h.setNow(NOW + 5);
    expect(await port.complete((await prepare(port, large.id)).token, { kind: 'refused', note: closedTooLargeNote(bytesOf(large)) })).toEqual({ kind: 'applied' });
    expect(await receipt(h, large.id)).toEqual({ state: 'pending', attempts: 2, nextAt: NOW + 15, note: 'connection' });
    expect(await sizes(h)).toEqual({ [RELAY]: { acceptedUpTo: bytesOf(larger) } });
  });

  it("a relay's own size refusal counts at once; too few relays left for quorum makes the row too large for the family's relays, still queued", async () => {
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER, THIRD], media: [] } }), port = h.port();
    const large = await big(h, 'a1'.repeat(16), 90_000);
    expect(await port.complete((await prepare(port, large.id)).token, { kind: 'refused', note: 'invalid: event too large: 120380' })).toEqual({ kind: 'applied' });
    expect(await port.complete((await prepare(port, large.id, OTHER)).token, { kind: 'refused', note: 'content is longer than 102400 bytes' })).toEqual({ kind: 'applied' });
    expect((await h.store.outbox())[0]!.relays[RELAY]!.note).toBe(`too-large: ${bytesOf(large)} bytes (invalid: event too large: 120380)`);
    const read = await port.read();
    const status = planOutbox({ nowSec: NOW + 1000, snapshot: read, active: true, reserved: [], cursors: { event: null, blob: null } });
    expect(status.rows[0]).toMatchObject({ tooLarge: [OTHER, RELAY], oversized: true, sent: false, allRefused: false });
    expect(status.dispatch.map((c) => c.endpoint)).toEqual([THIRD]);
    expect(await h.store.outbox()).toHaveLength(1);
    // Accepted by the one relay that takes it: still short of quorum, still queued and still shown.
    expect(await port.complete((await prepare(port, large.id, THIRD)).token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
    const after = planOutbox({ nowSec: NOW + 1000, snapshot: await port.read(), active: true, reserved: [], cursors: { event: null, blob: null } });
    expect(after.rows[0]).toMatchObject({ accepted: 1, oversized: true, sent: false });
    expect(after.dispatch).toEqual([]);
  });

  it("a small event's refusal in size words is an ordinary refusal and teaches nothing", async () => {
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] } }), port = h.port();
    const small = await h.save();
    expect(await port.complete((await prepare(port, small.id)).token, { kind: 'refused', note: 'invalid: content exceeds max length' })).toEqual({ kind: 'applied' });
    expect(await receipt(h, small.id)).toMatchObject({ state: 'refused', note: 'invalid: content exceeds max length' });
    expect(await h.store.meta(RELAY_SIZES_META)).toBeNull();
    expect((await port.read()).rows[0]!.tooLarge).toBeUndefined();
  });

  it('a learned refusal expires after 30 days, so the row is tried there again; a relay that leaves the configuration is forgotten', async () => {
    const h = await harness({ storage: { mode: 2, relays: [RELAY, OTHER], media: [] } }), port = h.port();
    const large = await big(h, 'a1'.repeat(16), 90_000);
    expect(await port.complete((await prepare(port, large.id)).token, { kind: 'refused', note: 'invalid: event too large' })).toEqual({ kind: 'applied' });
    expect((await port.read()).rows[0]!.tooLarge).toEqual([RELAY]);
    h.setNow(NOW + REFUSAL_TTL_SEC - 1);
    expect((await port.read()).rows[0]!.tooLarge).toEqual([RELAY]);
    h.setNow(NOW + REFUSAL_TTL_SEC);
    expect((await port.read()).rows[0]!.tooLarge).toBeUndefined();
    await prepare(port, large.id);
    // The expired refusal (and a relay no longer configured) are dropped from the stored sizes at the next write, here a reconnect.
    await h.store.commit({ meta: { [RELAY_SIZES_META]: JSON.stringify({ [RELAY]: { refusedAt: bytesOf(large), refusedSec: NOW }, 'wss://gone.example': { acceptedUpTo: 5 } }) } });
    await port.reset({ kind: 'connected', endpoint: OTHER, connectionId: 'fresh' });
    expect(await sizes(h)).toEqual({});
    // A relay removed from the configuration: its learned sizes go with it.
    h.setNow(NOW);
    expect(await port.complete((await prepare(port, large.id, OTHER)).token, { kind: 'refused', note: 'invalid: event too large' })).toEqual({ kind: 'applied' });
    expect(await sizes(h)).toEqual({ [OTHER]: { refusedAt: bytesOf(large), refusedSec: NOW } });
    await h.changeStorage({ mode: 2, relays: [RELAY, THIRD], media: [] });
    const fresh = h.port();
    await fresh.reset({ kind: 'connected', endpoint: RELAY, connectionId: 'other' });
    expect(await sizes(h)).toEqual({});
  });
});
