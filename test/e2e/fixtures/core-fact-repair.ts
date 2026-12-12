import { verifyEvent } from 'nostr-tools/pure';
import { scenario } from '../../fixtures/scenario';
import { sealedMeta } from '../../sealed-meta';
import { createApp } from '../../../src/lib/ui/shell/root';
import { createProfile } from '../../../src/lib/app/profiles';
import { writeDeviceKey } from '../../../src/lib/app/key-names';
import { fromHex, utf8, systemClock, readFactTags, wireJson } from '../../../src/lib/core';
import { newDeviceKey } from '../../../src/lib/core/events/fact-event';
import { SESSION_COMMIT } from '../../../src/lib/core/session';
import { rootKeyName, rootsIndexName } from '../../../src/lib/core/keys/keyring';
import { rootFingerprint } from '../../../src/lib/core/keys/vault';
import { insecureSeededRng } from '../../../src/lib/core/ports';
import { META, dbName, type Write } from '../../../src/lib/core/store/store';
import { openIdbStore } from '../../../src/lib/platform/idb/idb-store';
import type { PrepareFactRepairResult } from '../../../src/lib/core/sync/fact-repair-types';
import type { PreparedAttempt } from '../../../src/lib/core/sync/outbox';

export type NativeFactRepairMode = 'complete' | 'erase' | 'queued' | 'read' | 'media';
export interface NativeFactRepairReport {
  mode: NativeFactRepairMode; CoreAuthority: true; RuntimeRepairBridge: false; SourceHandoffBridge: false; NetworkGrant: false; NodeAuthBridge: false; pageOnlyDeviceKey: true;
  historicalReceiptSource: 'local-fixture-metadata'; actualRelayAck: false;
  database: string; nativeDatabasePresent: boolean; coreWritable: boolean; sessionClosed: boolean; sameCore: boolean;
  signed: boolean; modelAccepted: boolean; storedExactWire: boolean; ordinaryBefore: string; ordinaryAfter: string | null;
  started: boolean; settled: boolean; resultKind: string | null; reason: string | null; preparedExactWire: boolean; preparedFrozen: boolean;
  queueUnchanged: boolean | null; countersUnchanged: boolean | null; preparationReads: number; barrierReads: number; metadataReads: number; mediaReads: number; preparationCommits: number;
  signalAborted: boolean; nativeReadComplete: boolean; readReturned: boolean; writerHeld: boolean; nativePending: boolean; busyReason: string | null; busyGetterReads: number;
  probeRan: boolean; freshReady: boolean; victimStored: boolean | null; victimQueued: boolean | null; lateCompletion: string | null; errors: string[];
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
/** Pure local Core capability: actual Root/IDB/KeyStore/Web Locks, with an
 * explicitly seeded historical receipt. No comparison, relay ACK or grant. */
export async function createNativeFactRepairFixture(mode: NativeFactRepairMode) {
  const device = newDeviceKey({ bytes: n => crypto.getRandomValues(new Uint8Array(n)) });
  const s = scenario({ pageDevice: { key: device, owner: 'mum' } }); s.standardFamily();
  const person = s.fx.people.mum.pubkey, endpoint = location.origin.replace('https:', 'wss:') + '/unused-repair-relay';
  const records = [...s.fx.recordEvents], prior = JSON.parse(records.at(-1)!.content);
  records.push(s.fx.signAs('mum', { kind: 4464, created_at: systemClock.nowSeconds(), tags: [], content: JSON.stringify({ ...prior, version: records.length + 1,
    devices: { ...prior.devices, [person]: [...prior.devices[person], device.pubkey] }, storage: { mode: 2, relays: [endpoint], media: mode === 'media' ? [location.origin] : [] } }) }));
  s.removeByIdentity(device, 'mumPhone', 'mum', '0'); s.selfBind(device, records.length - 1);
  const app = await createApp(window, { liveSync: false });
  const row = await createProfile(app.db, { rng: insecureSeededRng('native-fact-repair-' + mode), clock: systemClock }, { person, device: device.pubkey, role: 'guardian', name: 'Native local repair', colour: 'blue', familyId: s.fx.familyId, anchor: person });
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
  const saved = await core.save({ vaultOwner: person, tierName: 'family', content: { type: 'entry', item: 'da'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Actual native held repair fact',
    ...(mode === 'media' ? { media: [{ media_id: 'db'.repeat(16), type: 'photo', mime: 'image/jpeg', size: 4, sha256: 'dc'.repeat(32), key: 'dd'.repeat(32) }] } : {}) } } });
  if (!saved.ok) throw Error('Native fact save refused: ' + JSON.stringify(saved)); await session.settled();
  const event = saved.event;
  const port = core.outbox(), queue = await port.read(), queued = queue.rows.find(value => value.row.ref === event.id)!.row;
  // This is fixture metadata, not a fake network result or evidence of relay acceptance.
  await core[SESSION_COMMIT]({ outbox: { put: [{ ...queued, relays: { [endpoint]: { state: 'ok', attempts: 0, nextAt: null } } }] } });
  const current = await port.read(), record = core.snapshot()!.ledger.record.eventId;
  const options = { expectedRecord: record, configurationRevision: current.configuration.revision, endpoint, eventId: event.id };
  const candidate = { key: { type: 'event' as const, ref: event.id }, endpoint, order: { createdAt: queued.createdAt, type: 'event' as const, ref: event.id, endpoint } };
  const ordinary = await port.prepare(candidate, options.configurationRevision);
  const state: NativeFactRepairReport = { mode, CoreAuthority: true, RuntimeRepairBridge: false, SourceHandoffBridge: false, NetworkGrant: false, NodeAuthBridge: false, pageOnlyDeviceKey: true,
    historicalReceiptSource: 'local-fixture-metadata', actualRelayAck: false, database: dbName(device.pubkey), nativeDatabasePresent: false, coreWritable: true, sessionClosed: false, sameCore: true,
    signed: verifyEvent(JSON.parse(wireJson(event))), modelAccepted: core.snapshot()!.model.acceptedFactIds.has(event.id), storedExactWire: false, ordinaryBefore: ordinary.kind, ordinaryAfter: null,
    started: false, settled: false, resultKind: null, reason: null, preparedExactWire: false, preparedFrozen: false, queueUnchanged: null, countersUnchanged: null, preparationReads: 0, barrierReads: 0, metadataReads: 0, mediaReads: 0, preparationCommits: 0,
    signalAborted: false, nativeReadComplete: false, readReturned: false, writerHeld: false, nativePending: false, busyReason: null, busyGetterReads: 0, probeRan: false, freshReady: false, victimStored: null, victimQueued: null, lateCompletion: null, errors: [] };
  let beforeQueue = '', beforeCounter: string | null = null;
  await session.withHost(async host => { beforeQueue = JSON.stringify(await host.store.outbox()); beforeCounter = await host.store.meta(META.counter); state.storedExactWire = (await host.store.events()).find(value => value.id === event.id)?.wire === wireJson(event); });
  const controller = new AbortController(), readEntered = deferred(), readGate = deferred();
  const writer = 'fathom-write-' + dbName(device.pubkey), restores: (() => void)[] = [];
  let observing = false, pending: Promise<PrepareFactRepairResult> | null = null, prepared: PreparedAttempt | null = null;
  let held: Promise<void> | null = null, leave: (() => void) | null = null, probe: Promise<void> | null = null;
  await session.withHost(async host => {
    const read = host.store.readAll;
    host.store.readAll = async () => {
      if (!observing) return read.call(host.store);
      state.preparationReads++; const value = await read.call(host.store); state.nativeReadComplete = true;
      if (mode === 'read') { readEntered.resolve(); await readGate.promise; }
      state.readReturned = true; return value;
    }; restores.push(() => { host.store.readAll = read; });
    for (const name of ['deletedRows', 'blobMetadata', 'blob'] as const) {
      const method = host.store[name]; Object.defineProperty(host.store, name, { configurable: true, writable: true, value: (...args: unknown[]) => {
        if (observing) { if (name === 'deletedRows') state.barrierReads++; else if (name === 'blobMetadata') state.metadataReads++; else state.mediaReads++; }
        return Reflect.apply(method, host.store, args);
      } }); restores.push(() => { Object.defineProperty(host.store, name, { configurable: true, writable: true, value: method }); });
    }
    const commit = host.store.commit;
    host.store.commit = async (write: Write) => { if (observing) state.preparationCommits++; return commit.call(host.store, write); };
    restores.push(() => { host.store.commit = commit; });
  });
  function begin() {
    if (pending) throw Error('Preparation already started'); observing = true; state.started = true;
    pending = core.prepareFactRepair({ ...options, signal: controller.signal });
    void pending.then(answer => {
      observing = false; state.settled = true; state.resultKind = answer.kind;
      if (answer.kind === 'ready') {
        prepared = answer.attempt; state.preparedExactWire = answer.attempt.payload.kind === 'event' && answer.attempt.payload.eventId === event.id && answer.attempt.payload.wire === wireJson(event);
        state.preparedFrozen = Object.isFrozen(answer.attempt) && Object.isFrozen(answer.attempt.payload) && Object.isFrozen(answer.attempt.endpoint) && Object.isFrozen(answer.attempt.endpoint.aliases);
      } else state.reason = answer.reason;
    }, error => { observing = false; state.settled = true; state.errors.push(String(error)); });
  }
  async function releaseWriter() { leave?.(); if (held) await held; leave = null; held = null; }
  async function verifyUnchanged() {
    if (!state.settled) throw Error('Checking persistence before actual preparation settled');
    await session.withHost(async host => { state.queueUnchanged = JSON.stringify(await host.store.outbox()) === beforeQueue; state.countersUnchanged = await host.store.meta(META.counter) === beforeCounter; });
  }
  return {
    async report(): Promise<NativeFactRepairReport> {
      state.signalAborted = controller.signal.aborted; state.coreWritable = core.writable; state.sessionClosed = session.closed; state.sameCore = !session.closed && session.fathom() === core;
      state.nativeDatabasePresent = (await indexedDB.databases()).some(value => value.name === state.database);
      const locks = await navigator.locks.query(); state.writerHeld = (locks.held ?? []).some(lock => lock.name === writer); state.nativePending = (locks.pending ?? []).some(lock => lock.name === writer);
      return structuredClone(state);
    },
    begin,
    async complete() { begin(); await pending; await verifyUnchanged(); if (prepared) { port.release(prepared.token); prepared = null; } const ordinary = await port.prepare(candidate, options.configurationRevision); state.ordinaryAfter = ordinary.kind; },
    async erase() {
      begin(); await pending; await verifyUnchanged(); if (!prepared) throw Error('Erasure fixture has no prepared token');
      const tags = readFactTags(event)!;
      await core[SESSION_COMMIT]({ events: { del: [event.id] }, outbox: { del: ['event:' + event.id] }, deleted: { put: [{ type: 'event', id: event.id, cause: null, author: event.pubkey, c: tags.counter, l: core.snapshot()!.ledger.facts.get(event.id)!.l, at: systemClock.nowSeconds() }] } });
      // An injected late acceptance exercises Core completion, not a relay ACK.
      state.lateCompletion = (await port.complete(prepared.token, { kind: 'accepted' })).kind; prepared = null;
      await session.withHost(async host => { state.victimStored = (await host.store.events()).some(value => value.id === event.id); state.victimQueued = (await host.store.outbox()).some(value => value.type === 'event' && value.ref === event.id); });
    },
    async holdWriter() {
      const entered = deferred(), body = deferred(); leave = body.resolve;
      held = navigator.locks.request(writer, { mode: 'exclusive' }, async () => { entered.resolve(); await body.promise; }); await entered.promise;
    },
    async waitForRead() { await readEntered.promise; },
    cancel() { controller.abort(); },
    async probeBusy() {
      const forbidden = new Proxy({ ...options }, { get() { state.busyGetterReads++; throw Error('Busy selector'); }, ownKeys() { state.busyGetterReads++; throw Error('Busy reflection'); } });
      const answer = await core.prepareFactRepair(forbidden); state.busyReason = answer.kind === 'refused' ? answer.reason : 'unexpected-' + answer.kind;
    },
    probeWriter() { if (probe) throw Error('Writer probe already pending'); probe = navigator.locks.request(writer, { mode: 'exclusive' }, () => { state.probeRan = true; }); },
    async release() { readGate.resolve(); await releaseWriter(); if (pending) await pending; if (probe) await probe; await verifyUnchanged(); },
    async fresh() { const answer = await core.prepareFactRepair(options); state.freshReady = answer.kind === 'ready'; if (answer.kind === 'ready') port.release(answer.attempt.token); },
    async close() { controller.abort(); readGate.resolve(); await releaseWriter(); if (pending) await pending; if (probe) await probe; if (prepared) port.release(prepared.token); for (const restore of restores.reverse()) restore(); app.controller.stop(); await app.dispose(); },
  };
}
export type NativeFactRepairFixture = Awaited<ReturnType<typeof createNativeFactRepairFixture>>;
