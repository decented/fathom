import { verifyEvent } from 'nostr-tools/pure';
import { scenario } from '../../fixtures/scenario';
import { sealedMeta } from '../../sealed-meta';
import { createApp } from '../../../src/lib/ui/shell/root';
import { createProfile } from '../../../src/lib/app/profiles';
import { writeDeviceKey } from '../../../src/lib/app/key-names';
import { fromHex, utf8, systemClock, readFactTags, wireJson } from '../../../src/lib/core';
import { newDeviceKey } from '../../../src/lib/core/events/fact-event';
import type { VerifiedEvent } from '../../../src/lib/core/events/event';
import { SESSION_COMMIT } from '../../../src/lib/core/session';
import { rootKeyName, rootsIndexName } from '../../../src/lib/core/keys/keyring';
import { rootFingerprint } from '../../../src/lib/core/keys/vault';
import { insecureSeededRng } from '../../../src/lib/core/ports';
import { META, dbName } from '../../../src/lib/core/store/store';
import { openIdbStore } from '../../../src/lib/platform/idb/idb-store';
import type { AttemptToken, SourceEligibility } from '../../../src/lib/core/sync/outbox';

export type PendingNativeMode = 'authorized' | 'creator-dependent';
export interface PendingNativeReport {
  mode: PendingNativeMode; phase: string; CoreAuthority: true; RuntimePreparationBridge: true;
  NetworkGrant: false; NodeAuthBridge: false; pageOnlyDeviceKey: true; pageSeedSecretWiped: boolean;
  productApproval: false; publicationGrant: false; mediaGrant: false; actualRelayACK: false;
  historicalReceiptSource: 'local-fixture-metadata'; lateOutcomeSource: 'local-fixture-outcome';
  database: string; nativeDatabasePresent: boolean; coreWritable: boolean; sameCore: boolean; sessionClosed: boolean;
  signed: boolean; ledgerAccepted: boolean; modelHeld: boolean; modelFolded: boolean; modelDeleted: boolean;
  sourceProof: SourceEligibility | null; queuePresent: boolean; sourceStored: boolean; storedExactWire: boolean;
  localPreparationKind: string | null; settled: boolean; ordinaryKind: string | null; ordinaryReason: string | null;
  ordinaryWireExact: boolean; repairKind: string | null; repairReason: string | null; repairWireExact: boolean;
  lateCompletion: string | null; creatorReceived: boolean;
  existingReceiptUnchanged: boolean; eventsUnchanged: boolean; counterUnchanged: boolean;
  workers: number; sockets: number; authCalls: number; originHeld: boolean; errors: string[]; violations: string[];
}

export async function createPendingFactPublicationFixture(mode: PendingNativeMode) {
  let workers = 0, sockets = 0;
  const NativeWorker = window.Worker, NativeSocket = window.WebSocket;
  window.Worker = new Proxy(NativeWorker, { construct(target, args, next) { workers++; return Reflect.construct(target, args, next); } });
  window.WebSocket = new Proxy(NativeSocket, { construct(target, args, next) { sockets++; return Reflect.construct(target, args, next); } });
  const device = newDeviceKey({ bytes: n => crypto.getRandomValues(new Uint8Array(n)) });
  const s = scenario({ pageDevice: { key: device, owner: 'mum' } }); s.standardFamily();
  const person = s.fx.people.mum.pubkey, endpoint = location.origin.replace('https:', 'wss:') + '/unused-repair-relay';
  const records = [...s.fx.recordEvents], prior = JSON.parse(records.at(-1)!.content);
  records.push(s.fx.signAs('mum', { kind: 4464, created_at: systemClock.nowSeconds(), tags: [], content: JSON.stringify({ ...prior, version: records.length + 1,
    devices: { ...prior.devices, [person]: [...prior.devices[person], device.pubkey] }, storage: { mode: 2, relays: [endpoint], media: [] } }) }));
  s.removeByIdentity(device, 'mumPhone', 'mum', '0'); s.selfBind(device, records.length - 1);
  if (mode === 'creator-dependent') s.bindChild(device, 'samPhone');
  const anchor = s.fact(device, 'mum', 'family', { type: 'entry', item: 'e1'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Existing receipt source' } });
  let creator: VerifiedEvent | null = null;
  let target: VerifiedEvent;
  if (mode === 'authorized') target = s.fact(device, 'mum', 'family', { type: 'entry', item: 'e2'.repeat(16), op: 'edit', set: { text: 'Genuine pending edit' } });
  else {
    creator = s.fact('samPhone', 'sam', 'own', { type: 'todo', item: 'e2'.repeat(16), op: 'create', set: { owner: s.fx.people.sam.pubkey, deadline: { kind: 'none' }, title: 'Genuine withheld create' } });
    s.events.splice(s.events.indexOf(creator), 1);
    target = s.fact('samPhone', 'sam', 'own', { type: 'todo', item: 'e2'.repeat(16), op: 'edit', set: { title: 'Genuine child pending edit' } });
  }
  const app = await createApp(window, { liveSync: false });
  const row = await createProfile(app.db, { rng: insecureSeededRng('native-pending-publication-' + mode), clock: systemClock }, { person, device: device.pubkey, role: 'guardian', name: 'Native pending publication', colour: 'blue', familyId: s.fx.familyId, anchor: person });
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
  const snapshot = core.snapshot()!;
  if (!snapshot.ledger.facts.has(target.id) || snapshot.model.acceptedFactIds.has(target.id) ||
    ![...snapshot.model.items.values()].some(item => item.result.held.some(value => value.id === target.id && value.reason === 'no-create')))
    throw new Error('Actual native pending prerequisites refused');
  if (!snapshot.model.acceptedFactIds.has(anchor.id)) throw new Error('Actual native receipt source refused');
  const baseline = { id: 'event:' + anchor.id, type: 'event' as const, ref: anchor.id, createdAt: systemClock.nowSeconds(),
    relays: { [endpoint]: { state: 'ok' as const, attempts: 0, nextAt: null } } };
  // Local fixture metadata only. No historical or current relay ACK occurred.
  await core[SESSION_COMMIT]({ outbox: { put: [baseline] }, });
  let beforeReceipt = '', beforeEvents = '', beforeCounter: string | null = null;
  await session.withHost(async host => { beforeReceipt = JSON.stringify((await host.store.outbox()).find(value => value.id === baseline.id));
    beforeEvents = JSON.stringify(await host.store.events()); beforeCounter = await host.store.meta(META.counter); });
  const state: PendingNativeReport = { mode, phase: 'passive', CoreAuthority: true, RuntimePreparationBridge: true,
    NetworkGrant: false, NodeAuthBridge: false, pageOnlyDeviceKey: true, pageSeedSecretWiped: device.secretKey.every(value => value === 0),
    productApproval: false, publicationGrant: false, mediaGrant: false, actualRelayACK: false,
    historicalReceiptSource: 'local-fixture-metadata', lateOutcomeSource: 'local-fixture-outcome',
    database: dbName(device.pubkey), nativeDatabasePresent: false, coreWritable: true, sameCore: true, sessionClosed: false,
    signed: verifyEvent(JSON.parse(wireJson(target))), ledgerAccepted: true, modelHeld: true, modelFolded: false, modelDeleted: false,
    sourceProof: null, queuePresent: false, sourceStored: true, storedExactWire: true,
    localPreparationKind: null, settled: false, ordinaryKind: null, ordinaryReason: null, ordinaryWireExact: false,
    repairKind: null, repairReason: null, repairWireExact: false, lateCompletion: null, creatorReceived: false,
    existingReceiptUnchanged: true, eventsUnchanged: true, counterUnchanged: true,
    workers: 0, sockets: 0, authCalls: 0, originHeld: false, errors: [], violations: [] };
  const policy = (event: SecurityPolicyViolationEvent) => state.violations.push(event.effectiveDirective + ':' + event.blockedURI);
  addEventListener('securitypolicyviolation', policy);
  const authenticate = core.authenticateRelay;
  core.authenticateRelay = (...args) => { state.authCalls++; return authenticate.apply(core, args); };
  let late: AttemptToken | null = null;
  const port = core.outbox();
  function candidate(createdAt: number) { return { key: { type: 'event' as const, ref: target.id }, endpoint,
    order: { createdAt, type: 'event' as const, ref: target.id, endpoint } }; }
  async function exercise(retainLate = false) {
    const view = await port.read(), row = view.rows.find(value => value.row.ref === target.id)?.row;
    if (!row) throw new Error('Native exercise needs an explicit existing queue row');
    const selection = candidate(row.createdAt), ordinary = await port.prepare(selection, view.configuration.revision);
    state.ordinaryKind = ordinary.kind; state.ordinaryReason = 'reason' in ordinary ? ordinary.reason : null;
    state.ordinaryWireExact = ordinary.kind === 'ready' && ordinary.attempt.payload.kind === 'event' && ordinary.attempt.payload.eventId === target.id && ordinary.attempt.payload.wire === wireJson(target);
    if (ordinary.kind === 'ready') port.release(ordinary.attempt.token);
    const repaired = await core.prepareFactRepair({ expectedRecord: core.snapshot()!.ledger.record.eventId,
      configurationRevision: view.configuration.revision, endpoint, eventId: target.id });
    state.repairKind = repaired.kind; state.repairReason = 'reason' in repaired ? repaired.reason : null;
    state.repairWireExact = repaired.kind === 'ready' && repaired.attempt.payload.kind === 'event' && repaired.attempt.payload.eventId === target.id && repaired.attempt.payload.wire === wireJson(target);
    if (repaired.kind === 'ready') port.release(repaired.attempt.token);
    if (retainLate) { const held = await port.prepare(selection, view.configuration.revision); if (held.kind !== 'ready') throw new Error('Native late-token fixture refused'); late = held.attempt.token; }
  }
  return {
    async report(): Promise<PendingNativeReport> {
      const current = core.snapshot()!, view = await port.read();
      state.ledgerAccepted = current.ledger.facts.has(target.id); state.modelFolded = current.model.acceptedFactIds.has(target.id);
      state.modelHeld = [...current.model.items.values()].some(item => item.result.held.some(value => value.id === target.id && value.reason === 'no-create'));
      state.modelDeleted = current.model.deleted.has(target.id); state.sourceProof = view.rows.find(value => value.row.ref === target.id)?.source ?? null;
      state.queuePresent = view.rows.some(value => value.row.ref === target.id); state.workers = workers; state.sockets = sockets;
      state.coreWritable = core.writable; state.sessionClosed = session.closed; state.sameCore = !session.closed && session.fathom() === core;
      state.nativeDatabasePresent = (await indexedDB.databases()).some(value => value.name === state.database);
      state.originHeld = (await navigator.locks.query()).held?.some(value => value.name === 'fathom-sync-network') ?? false;
      await session.withHost(async host => { const rows = await host.store.events(); state.sourceStored = rows.some(value => value.id === target.id);
        state.storedExactWire = rows.find(value => value.id === target.id)?.wire === wireJson(target);
        state.existingReceiptUnchanged = JSON.stringify((await host.store.outbox()).find(value => value.id === baseline.id)) === beforeReceipt;
        state.eventsUnchanged = JSON.stringify(rows) === beforeEvents; state.counterUnchanged = await host.store.meta(META.counter) === beforeCounter; });
      return structuredClone(state);
    },
    async prepare() {
      // Local history seeding (the storage-seed step), as the mode-2 switch runs it.
      const value = await core.seedOutboxHistory({ expectedRecord: core.snapshot()!.records.at(-1)!.eventId, maxRows: 1024 });
      state.localPreparationKind = value.kind === 'refused' ? value.reason : 'prepared'; state.settled = true; state.phase = 'prepared';
    },
    async exercise() { await exercise(mode === 'authorized'); state.phase = mode === 'authorized' ? 'prepared' : 'refused'; },
    async forceExistingQueue() { await core[SESSION_COMMIT]({ outbox: { put: [{ id: 'event:' + target.id, type: 'event', ref: target.id,
      createdAt: systemClock.nowSeconds(), relays: {} }] } }); },
    async eraseAndComplete() {
      if (!late) throw new Error('Missing actual pending late token');
      await core[SESSION_COMMIT]({ events: { del: [target.id] }, outbox: { del: ['event:' + target.id] },
        deleted: { put: [{ id: target.id, type: 'event', author: target.pubkey, c: readFactTags(target)!.counter, at: systemClock.nowSeconds() }] } });
      state.lateCompletion = (await port.complete(late, { kind: 'accepted' })).kind; late = null; state.phase = 'erased';
    },
    async receiveCreator() {
      if (!creator) throw new Error('Missing exact withheld creator');
      const received = await core.receive([creator]); state.creatorReceived = received.stored.includes(creator.id);
      if (!state.creatorReceived) throw new Error('Actual native creator receive refused');
      await exercise(); state.phase = 'arrived';
    },
    async close() {
      if (late) port.release(late);
      core.authenticateRelay = authenticate; app.controller.stop();
      try { await app.dispose(); } finally { window.Worker = NativeWorker; window.WebSocket = NativeSocket; removeEventListener('securitypolicyviolation', policy); }
    },
  };
}
export type PendingFactPublicationFixture = Awaited<ReturnType<typeof createPendingFactPublicationFixture>>;
