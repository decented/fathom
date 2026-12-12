import { verifyEvent } from 'nostr-tools/pure';
import { scenario } from '../../fixtures/scenario';
import { sealedMeta } from '../../sealed-meta';
import { createApp } from '../../../src/lib/ui/shell/root';
import { createProfile } from '../../../src/lib/app/profiles';
import { writeDeviceKey } from '../../../src/lib/app/key-names';
import { fromHex, toHex, utf8, systemClock, readFactTags, wireJson } from '../../../src/lib/core';
import { newDeviceKey } from '../../../src/lib/core/events/fact-event';
import { SESSION_COMMIT } from '../../../src/lib/core/session';
import { rootKeyName, rootsIndexName } from '../../../src/lib/core/keys/keyring';
import { rootFingerprint } from '../../../src/lib/core/keys/vault';
import { insecureSeededRng } from '../../../src/lib/core/ports';
import { META, dbName, type Write } from '../../../src/lib/core/store/store';
import { openIdbStore } from '../../../src/lib/platform/idb/idb-store';
import type { PrepareMediaRepairResult } from '../../../src/lib/core/sync/media-repair-types';
import type { PreparedAttempt } from '../../../src/lib/core/sync/outbox';

import { encryptMedia } from '../../../src/lib/core/crypto/media';
import { sha256 } from '@noble/hashes/sha2.js';

export type NativeMediaRepairMode = 'complete' | 'erase' | 'queued' | 'read' | 'blob';
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
/** Actual Root/Core/IDB/KeyStore/Web Locks and the family record's media consent.
 * Historical server state is explicitly seeded fixture metadata, not an ACK.
 * This proves only the local Core repair capability, with no repair Runtime,
 * Source, Worker or network bridge. */
export async function createNativeMediaRepairFixture(mode: NativeMediaRepairMode) {
  const device = newDeviceKey({ bytes: n => crypto.getRandomValues(new Uint8Array(n)) });
  const s = scenario({ pageDevice: { key: device, owner: 'mum' } }); s.standardFamily();
  const person = s.fx.people.mum.pubkey, relay = location.origin.replace('https:', 'wss:') + '/unused-repair-relay', endpoint = 'https://localhost:' + location.port;
  const records = [...s.fx.recordEvents], prior = JSON.parse(records.at(-1)!.content);
  records.push(s.fx.signAs('mum', { kind: 4464, created_at: systemClock.nowSeconds(), tags: [], content: JSON.stringify({ ...prior, version: records.length + 1,
    devices: { ...prior.devices, [person]: [...prior.devices[person], device.pubkey] }, storage: { mode: 2, relays: [relay], media: [endpoint] } }) }));
  s.removeByIdentity(device, 'mumPhone', 'mum', '0'); s.selfBind(device, records.length - 1);
  const app = await createApp(window, { liveSync: false });
  const row = await createProfile(app.db, { rng: insecureSeededRng('native-media-repair-' + mode), clock: systemClock }, { person, device: device.pubkey, role: 'guardian', name: 'Native local media repair', colour: 'blue', familyId: s.fx.familyId, anchor: person });
  const keys = app.keyStore(row.id); if (!await keys.unlockGrace()) throw Error('Native grace profile refused');
  for (const vault of Object.values(s.fx.vaults)) {
    const fingerprint = rootFingerprint(vault.root), bytes = fromHex(vault.root, 32);
    try { await keys.put(rootKeyName(vault.vaultId, fingerprint), bytes); } finally { bytes.fill(0); }
    const index = utf8(JSON.stringify([fingerprint])); try { await keys.put(rootsIndexName(vault.vaultId), index); } finally { index.fill(0); }
  }
  await writeDeviceKey(keys, device); const seed = await openIdbStore({ factory: indexedDB, devicePubkey: device.pubkey });
  try {
    await seed.commit({ events: { put: s.events.map(event => { const tags = readFactTags(event)!; return { id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: tags.tierId, c: tags.counter, authored: false, storedAt: systemClock.nowSeconds() }; }) },
      meta: await sealedMeta(keys, { [META.anchor]: person, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)), [META.counter]: String(Math.max(0, ...s.events.filter(event => event.pubkey === device.pubkey).map(event => readFactTags(event)!.counter))) }) });
  } finally { await seed.close(); keys.lock(); device.secretKey.fill(0); }
  const opened = await app.runtime.openProfile(row); if (!opened.ok) throw Error('Native Runtime profile refused: ' + opened.reason);
  const session = opened.session; /* Spec 05 §6: stop automatic publishing at open, as Settings Stop sending does; requestOutbox() starts it. */ await session.stopOutbox(); await session.ready(); await session.settled(); const core = session.fathom();

  const encrypted = encryptMedia(Uint8Array.of(1, 2, 3, 4), { bytes: n => crypto.getRandomValues(new Uint8Array(n)) });
  const saved = await core.save({ vaultOwner: person, tierName: 'private', content: { type: 'entry', item: 'da'.repeat(16), op: 'create', set: {
    date: '2026-01-01', mode: 'write', text: 'Actual native referenced media repair',
    media: [{ media_id: 'db'.repeat(16), type: 'photo', mime: 'image/jpeg', size: 4, sha256: encrypted.sha256Hex, key: encrypted.keyHex }],
  } }, blobs: [{ sha256: encrypted.sha256Hex, bytes: encrypted.ciphertext }] });
  if (!saved.ok) throw Error('Native media save refused: ' + JSON.stringify(saved)); await session.settled();
  const event = saved.event, port = core.outbox(), hash = encrypted.sha256Hex;
  const queue = await port.read(), queued = queue.rows.find(value => value.row.type === 'blob' && value.row.ref === hash)!.row;
  let originalBlob!: NonNullable<Awaited<ReturnType<import('../../../src/lib/core/store/store').Store['blob']>>>;
  await session.withHost(async host => { const blob = await host.store.blob(hash); if (!blob) throw Error('Native ciphertext missing'); originalBlob = blob; });
  // Explicit historical fixture metadata, never credited as remote possession.
  await core[SESSION_COMMIT]({ outbox: { put: [{ ...queued, relays: { [endpoint]: { state: 'ok', attempts: 0, nextAt: null } } }] },
    blobs: { put: [{ ...originalBlob, servers: { ...originalBlob.servers, [endpoint]: 'ok' } }] } });
  const current = await port.read(), record = core.snapshot()!.ledger.record.eventId;
  const options = { expectedRecord: record, configurationRevision: current.configuration.revision, endpoint, sha256: hash };
  const candidate = { key: { type: 'blob' as const, ref: hash }, endpoint, order: { createdAt: queued.createdAt, type: 'blob' as const, ref: hash, endpoint } };
  const ordinary = await port.prepare(candidate, options.configurationRevision);
  const state = { mode, CoreAuthority: true, RuntimeRepairBridge: false, SourceHandoffBridge: false, NetworkGrant: false, NodeAuthBridge: false, pageOnlyDeviceKey: true,
    pageSeedSecretWiped: device.secretKey.every(value => value === 0), currentConsent: session.mediaConsentState(),
    historicalReceiptSource: 'local-fixture-metadata', actualRelayAck: false, actualMediaACK: false, database: dbName(device.pubkey), device: device.pubkey,
    hash, endpoint, ciphertext: [...encrypted.ciphertext], nativeDatabasePresent: false, coreWritable: true, sessionClosed: false, sameCore: true,
    signed: verifyEvent(JSON.parse(wireJson(event))), modelAccepted: core.snapshot()!.model.acceptedFactIds.has(event.id), storedExactWire: false, ordinaryBefore: ordinary.kind, ordinaryAfter: null as string | null,
    started: false, settled: false, resultKind: null as string | null, reason: null as string | null, preparedExactCiphertext: false, preparedBytes: [] as number[], preparedFrozen: false,
    preparationQueueUnchanged: null as boolean | null, preparationBlobUnchanged: null as boolean | null, preparationCountersUnchanged: null as boolean | null,
    preparationReads: 0, barrierReads: 0, metadataReads: 0, mediaReads: 0, preparationCommits: 0,
    signalAborted: false, nativeReadComplete: false, readReturned: false, writerHeld: false, nativePending: false, busyReason: null as string | null, busyGetterReads: 0,
    probeRan: false, freshReady: false, victimStored: null as boolean | null, victimQueued: null as boolean | null, lateCompletion: null as string | null,
    authEventWire: null as string | null, errors: [] as string[] };
  let beforeQueue = '', beforeBlob = '', beforeCounter: string | null = null;
  await session.withHost(async host => {
    beforeQueue = JSON.stringify(await host.store.outbox()); beforeBlob = JSON.stringify(await host.store.blob(hash)); beforeCounter = await host.store.meta(META.counter);
    state.storedExactWire = (await host.store.events()).find(value => value.id === event.id)?.wire === wireJson(event);
  });
  const controller = new AbortController(), readEntered = deferred(), readGate = deferred();
  const writer = 'fathom-write-' + dbName(device.pubkey), restores: (() => void)[] = [];
  let observing = false, pending: Promise<PrepareMediaRepairResult> | null = null, prepared: PreparedAttempt | null = null;
  let held: Promise<void> | null = null, leave: (() => void) | null = null, probe: Promise<void> | null = null;
  await session.withHost(async host => {
    const read = host.store.readAll;
    host.store.readAll = async () => {
      if (!observing) return read.call(host.store);
      state.preparationReads++; const value = await read.call(host.store);
      if (mode === 'read') { state.nativeReadComplete = true; readEntered.resolve(); await readGate.promise; state.readReturned = true; }
      return value;
    }; restores.push(() => { host.store.readAll = read; });
    for (const name of ['deletedRows', 'blobMetadata'] as const) {
      const method = host.store[name]; Object.defineProperty(host.store, name, { configurable: true, writable: true, value: (...args: unknown[]) => {
        if (observing) { if (name === 'deletedRows') state.barrierReads++; else state.metadataReads++; }
        return Reflect.apply(method, host.store, args);
      } }); restores.push(() => { Object.defineProperty(host.store, name, { configurable: true, writable: true, value: method }); });
    }
    const blob = host.store.blob;
    host.store.blob = async value => {
      if (!observing) return blob.call(host.store, value);
      state.mediaReads++; const actual = await blob.call(host.store, value);
      if (mode === 'blob') { state.nativeReadComplete = true; readEntered.resolve(); await readGate.promise; state.readReturned = true; }
      return actual;
    }; restores.push(() => { host.store.blob = blob; });
    const commit = host.store.commit;
    host.store.commit = async (write: Write) => { if (observing) state.preparationCommits++; return commit.call(host.store, write); };
    restores.push(() => { host.store.commit = commit; });
  });
  function begin() {
    if (pending) throw Error('Preparation already started'); observing = true; state.started = true;
    pending = core.prepareMediaRepair({ ...options, signal: controller.signal });
    void pending.then(answer => {
      observing = false; state.settled = true; state.resultKind = answer.kind;
      if (answer.kind === 'ready') {
        prepared = answer.attempt;
        state.preparedExactCiphertext = answer.attempt.payload.kind === 'blob' && answer.attempt.payload.sha256 === hash && toHex(sha256(answer.attempt.payload.bytes)) === hash;
        if (answer.attempt.payload.kind === 'blob') state.preparedBytes = [...answer.attempt.payload.bytes];
        state.preparedFrozen = Object.isFrozen(answer.attempt) && Object.isFrozen(answer.attempt.payload) && Object.isFrozen(answer.attempt.endpoint) && Object.isFrozen(answer.attempt.endpoint.aliases);
      } else state.reason = answer.reason;
    }, error => { observing = false; state.settled = true; state.errors.push(String(error)); });
  }
  async function releaseWriter() { leave?.(); if (held) await held; leave = null; held = null; }
  async function verifyUnchanged() {
    if (!state.settled) throw Error('Checking persistence before actual preparation settled');
    await session.withHost(async host => { state.preparationQueueUnchanged = JSON.stringify(await host.store.outbox()) === beforeQueue; state.preparationBlobUnchanged = JSON.stringify(await host.store.blob(hash)) === beforeBlob; state.preparationCountersUnchanged = await host.store.meta(META.counter) === beforeCounter; });
  }
  return {
    async report() {
      state.signalAborted = controller.signal.aborted; state.coreWritable = core.writable; state.sessionClosed = session.closed; state.sameCore = !session.closed && session.fathom() === core;
      state.currentConsent = session.mediaConsentState(); state.nativeDatabasePresent = (await indexedDB.databases()).some(value => value.name === state.database);
      const locks = await navigator.locks.query(); state.writerHeld = (locks.held ?? []).some(lock => lock.name === writer); state.nativePending = (locks.pending ?? []).some(lock => lock.name === writer);
      return structuredClone(state);
    },
    begin,
    async complete() {
      begin(); await pending; if (prepared) { const auth = await core.authenticateBlobUpload(prepared.token); if (auth.kind !== 'signed') throw Error('Native token AUTH refused: ' + auth.reason); state.authEventWire = auth.eventWire; }
      await verifyUnchanged(); if (prepared) { port.release(prepared.token); prepared = null; }
      state.ordinaryAfter = (await port.prepare(candidate, options.configurationRevision)).kind;
    },
    async erase() {
      begin(); await pending; await verifyUnchanged(); if (!prepared) throw Error('Erasure fixture has no token');
      await core[SESSION_COMMIT]({ blobs: { del: [hash] }, outbox: { del: ['blob:' + hash] }, deleted: { put: [{ type: 'blob', id: hash, cause: null, author: null, c: null, at: systemClock.nowSeconds() }] } });
      state.lateCompletion = (await port.complete(prepared.token, { kind: 'accepted' })).kind; prepared = null;
      await session.withHost(async host => { state.victimStored = (await host.store.blobsHeld([hash])).has(hash); state.victimQueued = (await host.store.outbox()).some(value => value.type === 'blob' && value.ref === hash); });
    },
    async holdWriter() { const entered = deferred(), body = deferred(); leave = body.resolve; held = navigator.locks.request(writer, { mode: 'exclusive' }, async () => { entered.resolve(); await body.promise; }); await entered.promise; },
    async waitForRead() { await readEntered.promise; },
    cancel() { controller.abort(); },
    async probeBusy() {
      const forbidden = new Proxy({ ...options }, { get() { state.busyGetterReads++; throw Error('Busy selector'); }, ownKeys() { state.busyGetterReads++; throw Error('Busy reflection'); } });
      const answer = await core.prepareMediaRepair(forbidden); state.busyReason = answer.kind === 'refused' ? answer.reason : 'unexpected-' + answer.kind;
      const fact = await core.prepareFactRepair({ expectedRecord: record, configurationRevision: options.configurationRevision, endpoint: relay, eventId: event.id });
      if (fact.kind !== 'refused' || fact.reason !== 'busy') throw Error('Fact repair did not share actual preparation admission');
    },
    probeWriter() { if (probe) throw Error('Writer probe pending'); probe = navigator.locks.request(writer, { mode: 'exclusive' }, () => { state.probeRan = true; }); },
    async release() { readGate.resolve(); await releaseWriter(); if (pending) await pending; if (probe) await probe; await verifyUnchanged(); },
    async fresh() { const answer = await core.prepareMediaRepair(options); state.freshReady = answer.kind === 'ready'; if (answer.kind === 'ready') port.release(answer.attempt.token); },
    async close() { controller.abort(); readGate.resolve(); await releaseWriter(); if (pending) await pending; if (probe) await probe; if (prepared) port.release(prepared.token); for (const restore of restores.reverse()) restore(); app.controller.stop(); await app.dispose(); },
  };
}
export type NativeMediaRepairFixture = Awaited<ReturnType<typeof createNativeMediaRepairFixture>>;
export type NativeMediaRepairReport = Awaited<ReturnType<NativeMediaRepairFixture['report']>>;
