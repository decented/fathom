import { scenario } from '../../fixtures/scenario';
import { sealedMeta } from '../../sealed-meta';
import { createApp } from '../../../src/lib/ui/shell/root';
import { createProfile } from '../../../src/lib/app/profiles';
import { writeDeviceKey } from '../../../src/lib/app/key-names';
import { fromHex, toHex, utf8, systemClock, readFactTags, wireJson } from '../../../src/lib/core';
import { newDeviceKey } from '../../../src/lib/core/events/fact-event';
import { encryptMedia } from '../../../src/lib/core/crypto/media';
import { SESSION_COMMIT } from '../../../src/lib/core/session';
import { rootKeyName, rootsIndexName } from '../../../src/lib/core/keys/keyring';
import { rootFingerprint } from '../../../src/lib/core/keys/vault';
import { insecureSeededRng } from '../../../src/lib/core/ports';
import { META, dbName, type Store } from '../../../src/lib/core/store/store';
import { openIdbStore } from '../../../src/lib/platform/idb/idb-store';
import type { AttemptToken } from '../../../src/lib/core/sync/outbox';
import type { ExplicitMediaRepairOperation } from '../../../src/lib/app/media-repair';
import type { Fathom } from '../../../src/lib/core/session';

export type RuntimeMediaRepairMode = 'complete' | 'source-auth' | 'source-cold' | 'erase';
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }

/** Real native Root/Core/IDB/KeyStore/Web Locks/Worker. Only this page creates
 * the device key. Node receives public identity and opaque expected ciphertext. */
export async function createRuntimeMediaRepairFixture(mode: RuntimeMediaRepairMode, relay: string, mediaEndpoint: string) {
  const device = newDeviceKey({ bytes: n => crypto.getRandomValues(new Uint8Array(n)) }), secretHex = toHex(device.secretKey);
  const s = scenario({ pageDevice: { key: device, owner: 'mum' } }); s.standardFamily();
  const person = s.fx.people.mum.pubkey, records = [...s.fx.recordEvents], prior = JSON.parse(records.at(-1)!.content);
  records.push(s.fx.signAs('mum', { kind: 4464, created_at: systemClock.nowSeconds(), tags: [], content: JSON.stringify({ ...prior, version: records.length + 1,
    devices: { ...prior.devices, [person]: [...prior.devices[person], device.pubkey] }, storage: { mode: 2, relays: [relay], media: [mediaEndpoint] } }) }));
  s.removeByIdentity(device, 'mumPhone', 'mum', '0'); s.selfBind(device, records.length - 1);
  const state = {
    mode, RuntimeRepairBridge: true, repairStarted: 0, repairSettled: true, repairResult: null as unknown, ordinaryAfter: null as string | null, pageOnlyDeviceKey: true, NodeAuthBridge: false, productApproval: false, pageSeedSecretWiped: false,
    device: device.pubkey, database: dbName(device.pubkey), nativeDatabasePresent: false, coreWritable: true, sameCore: true, sessionClosed: false,
    workers: 0, terminated: 0, pageSockets: 0, rawSecretInIpc: false, messages: [] as string[],
    authEntered: 0, authLogical: [] as string[], authPhysical: 0, authAborted: [] as boolean[],
    writerHeld: false, writerReleased: false, oldWorkHeld: false, oldWorkReturned: false,
    sourceReady: false, sourcePhase: null as string | null, ordinaryFenced: false, ordinaryGetterCalls: 0, ordinaryGetterCallsBeforeSource: 0,
    choice: 'unknown' as 'unknown' | 'record', mediaBlocked: true, mediaReason: null as string | null,
    blobPresent: true, blobQueuePresent: true, blobReceipt: null as string | null, blobQueueReceipt: null as string | null,
    eventReceipt: null as string | null, eventQueueUnchanged: true, storedExactWire: true, counterUnchanged: true, originHeld: false,
    lateOutcomeSource: 'local-fixture-outcome', lateOutcome: null as string | null, errors: [] as string[], violations: [] as string[],
  };
  const NativeWorker = window.Worker, NativeSocket = window.WebSocket;
  class ObservedWorker extends NativeWorker {
    constructor(url: string | URL, options?: WorkerOptions) { super(url, options); state.workers++; }
    override postMessage(message: unknown, options?: Transferable[] | StructuredSerializeOptions): void {
      if (JSON.stringify(message).includes(secretHex)) state.rawSecretInIpc = true;
      if (message && typeof message === 'object' && 'type' in message && typeof message.type === 'string') state.messages.push(message.type);
      if (Array.isArray(options)) super.postMessage(message, options); else super.postMessage(message, options);
    }
    override terminate(): void { super.terminate(); state.terminated++; }
  }
  window.Worker = ObservedWorker;
  window.WebSocket = new Proxy(NativeSocket, { construct(target, args, next) { state.pageSockets++; return Reflect.construct(target, args, next); } });
  const policy = (event: SecurityPolicyViolationEvent) => state.violations.push(event.effectiveDirective + ':' + event.blockedURI);
  addEventListener('securitypolicyviolation', policy);
  const app = await createApp(window, { liveSync: false }), row = await createProfile(app.db, { rng: insecureSeededRng('native-runtime-media-repair-' + mode), clock: systemClock },
    { person, device: device.pubkey, role: 'guardian', name: 'Native media repair', colour: 'blue', familyId: s.fx.familyId, anchor: person });
  const keys = app.keyStore(row.id); if (!await keys.unlockGrace()) throw Error('Native grace profile refused');
  for (const vault of Object.values(s.fx.vaults)) {
    const fingerprint = rootFingerprint(vault.root), bytes = fromHex(vault.root, 32);
    try { await keys.put(rootKeyName(vault.vaultId, fingerprint), bytes); } finally { bytes.fill(0); }
    const index = utf8(JSON.stringify([fingerprint])); try { await keys.put(rootsIndexName(vault.vaultId), index); } finally { index.fill(0); }
  }
  await writeDeviceKey(keys, device); const seed = await openIdbStore({ factory: indexedDB, devicePubkey: device.pubkey });
  try {
    await seed.commit({ events: { put: s.events.map(event => { const tags = readFactTags(event)!; return { id: event.id, wire: wireJson(event), kind: event.kind,
      author: event.pubkey, v: tags.tierId, c: tags.counter, authored: false, storedAt: systemClock.nowSeconds() }; }) },
      meta: await sealedMeta(keys, { [META.anchor]: person, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)),
        [META.counter]: String(Math.max(0, ...s.events.filter(event => event.pubkey === device.pubkey).map(event => readFactTags(event)!.counter))) }) });
  } finally { await seed.close(); keys.lock(); device.secretKey.fill(0); state.pageSeedSecretWiped = device.secretKey.every(value => value === 0); }
  const opened = await app.runtime.openProfile(row); if (!opened.ok) throw Error('Native Runtime opening refused: ' + opened.reason);
  const session = opened.session; /* Spec 05 §6: stop automatic publishing at open, as Settings Stop sending does; requestOutbox() starts it. */ await session.stopOutbox(); await session.ready(); await session.settled(); const core = session.fathom();
  const encrypted = encryptMedia(Uint8Array.of(1, 2, 3, 4), { bytes: n => crypto.getRandomValues(new Uint8Array(n)) });
  const saved = await core.save({ vaultOwner: person, tierName: 'private', content: { type: 'entry', item: 'b7'.repeat(16), op: 'create',
    set: { date: '2026-10-26', mode: 'write', text: 'Native Runtime media repair', media: [{ media_id: 'c8'.repeat(16), type: 'photo', mime: 'image/jpeg',
      size: 4, sha256: encrypted.sha256Hex, key: encrypted.keyHex }] } }, blobs: [{ sha256: encrypted.sha256Hex, bytes: encrypted.ciphertext }] });
  if (!saved.ok) throw Error('Native media save refused: ' + JSON.stringify(saved)); const event = saved.event;
  let actualStore!: Store, observeCore!: () => Fathom;
  await session.withHost(async host => { actualStore = host.store; observeCore = host.fathom; }); // Read-only fixture observation, never authority.
  const eventRowBefore = JSON.stringify((await actualStore.outbox()).find(value => value.type === 'event' && value.ref === event.id));
  const counter = await actualStore.meta(META.counter), writer = 'fathom-write-' + dbName(device.pubkey), port = core.outbox();
  let source: ReturnType<typeof app.deviceSetup.source> | null = null, holding: Promise<void> | null = null, leaveWriter: (() => void) | null = null;
  let oldWork: Promise<void> | null = null, leaveWork: (() => void) | null = null;
  let repair: ExplicitMediaRepairOperation | null = null;
  const configuration = (await port.read()).configuration;
  const repairOptions = { expectedRecord: core.snapshot()!.ledger.record.eventId, configurationRevision: configuration.revision, endpoint: mediaEndpoint, sha256: encrypted.sha256Hex, publishHeldMediaCiphertext: true as const };
  const candidate = { key: { type: 'blob' as const, ref: encrypted.sha256Hex }, endpoint: mediaEndpoint, order: { type: 'blob' as const, ref: encrypted.sha256Hex, endpoint: mediaEndpoint, createdAt: systemClock.nowSeconds() } };
  let armed = false, heldOnce = false, lastToken: AttemptToken | null = null;
  async function holdWriter() {
    const entered = deferred(), body = deferred(); leaveWriter = body.resolve;
    holding = navigator.locks.request(writer, { mode: 'exclusive' }, async () => { state.writerHeld = true; entered.resolve(); await body.promise; state.writerReleased = true; });
    await entered.promise;
  }
  async function releaseWriter() { leaveWriter?.(); await holding; }
  const prepare = core.prepareMediaRepair;
  core.prepareMediaRepair = async options => {
    const result = await prepare.call(core, options);
    if (result.kind === 'ready') {
      lastToken = result.attempt.token;
      if (mode === 'source-auth' && armed && !heldOnce) { heldOnce = true; await holdWriter(); }
    }
    return result;
  };
  const authenticate = core.beginBlobUploadAuthentication;
  core.beginBlobUploadAuthentication = (token, signal) => {
    state.authEntered++; const actual = authenticate.call(core, token, signal);
    void actual.result.then(value => { state.authLogical.push(value.kind); state.authAborted.push(signal?.aborted ?? false); }, error => state.errors.push(String(error)));
    void actual.settled.then(() => { state.authPhysical++; }, error => state.errors.push(String(error)));
    return actual;
  };
  // Keep module-loading out of the native Source ownership measurement.
  await import('../../../src/lib/ui/setup/device-setup-source.svelte');
  // `mediaConsentState` is the ordinary command that witnesses Root's fence: `probe` is the fenced function, `observeChoice` the read-only
  // observation of the actual Runtime choice that keeps working while Root fences ordinary commands. Neither can grant or construct consent.
  const probe = session.mediaConsentState, descriptor = Object.getOwnPropertyDescriptor(session, 'mediaConsentState')!;
  const observeChoice = descriptor.value as typeof session.mediaConsentState;
  Object.defineProperty(session, 'mediaConsentState', { configurable: true, get() { state.ordinaryGetterCalls++; return descriptor.value; } });
  async function observe(storeObservation: 'current' | 'previous') {
    state.sameCore = !session.closed && observeCore() === core; state.sessionClosed = session.closed; state.coreWritable = core.writable;
    state.choice = observeChoice();
    // Observe ownership without introducing a competing network lock request.
    const locks = await navigator.locks.query(); state.originHeld = locks.held?.some(lock => lock.name === 'fathom-sync-network') ?? false;
    return { ...state, storeObservation, authLogical: [...state.authLogical], authAborted: [...state.authAborted], errors: [...state.errors], violations: [...state.violations], messages: [...state.messages] };
  }
  return {
    metadata: () => ({ devicePubkey: device.pubkey, hash: encrypted.sha256Hex, bytes: [...encrypted.ciphertext], eventId: event.id, wire: wireJson(event), relay, mediaEndpoint }),
    async report() {
      const view = await port.read(), blob = view.rows.find(value => value.row.type === 'blob' && value.row.ref === encrypted.sha256Hex), rows = await actualStore.outbox();
      state.mediaBlocked = blob?.media?.kind === 'blocked'; state.mediaReason = blob?.media?.kind === 'blocked' ? blob.media.reason : null;
      state.blobPresent = (await actualStore.blobsHeld([encrypted.sha256Hex])).has(encrypted.sha256Hex); state.blobQueuePresent = rows.some(value => value.type === 'blob' && value.ref === encrypted.sha256Hex);
      state.blobReceipt = (await actualStore.blobMetadata([encrypted.sha256Hex]))[0]?.servers[mediaEndpoint] ?? null;
      state.blobQueueReceipt = rows.find(value => value.type === 'blob' && value.ref === encrypted.sha256Hex)?.relays[mediaEndpoint]?.state ?? null;
      state.eventQueueUnchanged = JSON.stringify(rows.find(value => value.type === 'event' && value.ref === event.id)) === eventRowBefore;
      state.eventReceipt = rows.find(value => value.type === 'event' && value.ref === event.id)?.relays[relay]?.state ?? null;
      state.storedExactWire = (await actualStore.events()).find(value => value.id === event.id)?.wire === wireJson(event);
      state.counterUnchanged = await actualStore.meta(META.counter) === counter;
      state.nativeDatabasePresent = (await indexedDB.databases()).some(value => value.name === state.database);
      return observe('current');
    },
    // Full Store reads acquire the very writer held by the AUTH witness.
    status: () => observe('previous'),
    async start() {
      if (repair && !state.repairSettled) throw Error('Actual repair still owned');
      armed = true; state.repairStarted++; state.repairSettled = false; state.repairResult = null;
      const current = await port.read();
      repair = session.repairMedia({ ...repairOptions, configurationRevision: current.configuration.revision });
      void repair.result.then(value => { state.repairResult = value; }, cause => state.errors.push(String(cause)));
      void repair.settled.then(() => { state.repairSettled = true; }, cause => state.errors.push(String(cause)));
    },
    async stop() { repair?.cancel(); await repair?.settled; },
    async ordinary() { state.ordinaryAfter = (await port.prepare(candidate, (await port.read()).configuration.revision)).kind; return state.ordinaryAfter; },
    async holdOrdinaryWork() {
      const entered = deferred(), body = deferred(); leaveWork = body.resolve;
      oldWork = session.withHost(async () => { state.oldWorkHeld = true; entered.resolve(); await body.promise; state.oldWorkReturned = true; }); await entered.promise;
    },
    async releaseOrdinaryWork() { leaveWork?.(); await oldWork; },
    beginSource() {
      state.ordinaryGetterCallsBeforeSource = state.ordinaryGetterCalls;
      source = app.deviceSetup.source();
      try { probe(); } catch { state.ordinaryFenced = true; }
      void source.ready.then(value => { state.sourceReady = true; state.sourcePhase = value.state.phase; }, error => state.errors.push(String(error)));
    },
    async closeSource() { await source?.close(); source = null; }, releaseWriter,
    async erase() {
      await core[SESSION_COMMIT]({ blobs: { del: [encrypted.sha256Hex] }, outbox: { del: ['blob:' + encrypted.sha256Hex] },
        deleted: { put: [{ id: encrypted.sha256Hex, type: 'blob', author: null, c: null, at: systemClock.nowSeconds() }] } });
    },
    async lateLocalOutcome() { if (!lastToken) throw Error('No actual prepared token'); state.lateOutcome = (await port.complete(lastToken, { kind: 'accepted' })).kind; },
    async close() {
      repair?.cancel(); leaveWork?.(); await releaseWriter(); await oldWork?.catch(() => {}); await repair?.settled.catch(() => {});
      await source?.close().catch(() => {}); Object.defineProperty(session, 'mediaConsentState', descriptor);
      core.prepareMediaRepair = prepare; core.beginBlobUploadAuthentication = authenticate; app.controller.stop(); await app.dispose();
      window.Worker = NativeWorker; window.WebSocket = NativeSocket; removeEventListener('securitypolicyviolation', policy);
    },
  };
}
export type RuntimeMediaRepairFixture = Awaited<ReturnType<typeof createRuntimeMediaRepairFixture>>;
export type RuntimeMediaRepairReport = Awaited<ReturnType<RuntimeMediaRepairFixture['report']>>;
