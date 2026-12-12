import { scenario } from '../../fixtures/scenario';
import { sealedMeta } from '../../sealed-meta';
import { createApp } from '../../../src/lib/ui/shell/root';
import { createProfile } from '../../../src/lib/app/profiles';
import { writeDeviceKey } from '../../../src/lib/app/key-names';
import { fromHex, utf8, systemClock, readFactTags, wireJson, itemKey } from '../../../src/lib/core';
import { rootKeyName, rootsIndexName, storeEpochKey } from '../../../src/lib/core/keys/keyring';
import { rootFingerprint, epochId, tierKey } from '../../../src/lib/core/keys/vault';
import { insecureSeededRng } from '../../../src/lib/core/ports';
import { META, dbName } from '../../../src/lib/core/store/store';
import { openIdbStore } from '../../../src/lib/platform/idb/idb-store';
import type { ExplicitFiniteReceiveOperation, ExplicitFiniteReceiveResult } from '../../../src/lib/app/finite-receive';
import type { FiniteFactQuery } from '../../../src/lib/core/sync/finite-receive-types';
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
const ITEM = 'a6'.repeat(16), TEXT = 'A family fact between two native Runtime Roots';

/** Two independent browser contexts seed the same fixed fixture family. Only
 * their own/children's roots and the other adult's family epoch enter KeyStore.
 * Actual Root/Core/native IndexedDB/Web Locks/fixed Worker own every operation. */
export async function createRuntimeRootReceiveFixture(endpoint: string, role: 'mum' | 'dad', recordTime: number) {
  const s = scenario(); s.standardFamily(); const app = await createApp(window, { liveSync: false });
  const device = s.fx.devices[role === 'mum' ? 'mumPhone' : 'dadPhone'], person = s.fx.people[role].pubkey;
  const records = [...s.fx.recordEvents];
  records.push(s.fx.signAs('mum', { kind: 4464, created_at: recordTime, tags: [], content: JSON.stringify({ ...JSON.parse(records.at(-1)!.content),
    version: records.length + 1, storage: { mode: 2, relays: [endpoint], media: [] } }) }));
  const row = await createProfile(app.db, { rng: insecureSeededRng('native-runtime-receive-' + role), clock: systemClock },
    { person, device: device.pubkey, role: 'guardian', name: 'Native ' + role, colour: 'blue', familyId: s.fx.familyId, anchor: s.fx.people.mum.pubkey });
  const keys = app.keyStore(row.id); if (!await keys.unlockGrace()) throw Error('native receive grace profile');
  for (const owner of [role, 'sam', 'ada'] as const) {
    const vault = s.fx.vaults[owner], fp = rootFingerprint(vault.root), bytes = fromHex(vault.root, 32);
    try { await keys.put(rootKeyName(vault.vaultId, fp), bytes); } finally { bytes.fill(0); }
    const index = utf8(JSON.stringify([fp])); try { await keys.put(rootsIndexName(vault.vaultId), index); } finally { index.fill(0); }
  }
  const other = s.fx.vaults[role === 'mum' ? 'dad' : 'mum'], epoch = epochId(1, other.root), key = tierKey(other.root, epoch, other.tiers.family!);
  try { await storeEpochKey(keys, other.tiers.family!, epoch, key); } finally { key.fill(0); }
  await writeDeviceKey(keys, device);
  const seed = await openIdbStore({ factory: indexedDB, devicePubkey: device.pubkey });
  try { await seed.commit({ events: { put: s.events.map(event => { const tags = readFactTags(event)!; return { id: event.id, wire: wireJson(event), kind: event.kind,
    author: event.pubkey, v: tags.tierId, c: tags.counter, authored: false, storedAt: recordTime }; }) }, meta: await sealedMeta(keys, {
      [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)),
      [META.counter]: String(Math.max(0, ...s.events.filter(event => event.pubkey === device.pubkey).map(event => readFactTags(event)!.counter))) }) });
  } finally { await seed.close(); keys.lock(); }
  const opened = await app.runtime.openProfile(row); if (!opened.ok) throw Error('native receive Runtime open: ' + opened.reason);
  const session = opened.session; /* Spec 05 §6: stop automatic publishing at open, as Settings Stop sending does; requestOutbox() starts it. */ await session.stopOutbox();
  // Observe status, as the Settings panel does, so its lane state is readable (viewing starts nothing).
  const offStatus = session.subscribeSyncStatus(() => {}); await session.ready(); await session.settled(); const core = session.fathom();
  const errors: string[] = []; let eventId: string | null = null, eventWire: string | null = null;
  if (role === 'mum') {
    const saved = await core.save({ vaultOwner: person, tierName: 'family', content: { type: 'entry', item: ITEM, op: 'create',
      set: { date: '2026-01-01', mode: 'write', text: TEXT } } });
    if (!saved.ok) throw Error('native source save: ' + saved.reason); eventId = saved.event.id; eventWire = wireJson(saved.event);
  }
  let query: FiniteFactQuery | null = null, scopeSignal: AbortSignal | null = null;
  const open = core.openFiniteFactReceive;
  core.openFiniteFactReceive = options => {
    const actual = open.call(core, options);
    void actual.then(value => { if (value.kind === 'ready') { query = value.operation.query; scopeSignal = value.operation.signal; } }, error => errors.push(String(error)));
    return actual;
  };
  // Warm controller code only, preserving actual readiness and private work gates.
  await import('../../../src/lib/ui/setup/device-setup-source.svelte');
  let operation: ExplicitFiniteReceiveOperation | null = null, receiveResult: ExplicitFiniteReceiveResult | null = null, receiveSettled = false;
  let source: ReturnType<typeof app.deviceSetup.source> | null = null, sourceReady = false;
  let holding: Promise<void> | null = null, unlock: (() => void) | null = null;
  const writer = 'fathom-write-' + dbName(device.pubkey);
  let holdNextAuth = false, authEntered = 0, authSettled = 0, stopSettled = false;
  const authSignals: AbortSignal[] = [];
  async function holdWriter() {
    if (holding) throw Error('native receive writer already held'); const entered = deferred(), leave = deferred(); unlock = leave.resolve;
    holding = navigator.locks.request(writer, async () => { entered.resolve(); await leave.promise; }); await entered.promise;
  }
  const authenticate = core.authenticateRelay;
  core.authenticateRelay = (input, signal) => {
    if (!signal) throw Error('native proof requires the actual AUTH signal');
    authEntered++; authSignals.push(signal);
    const actual = (async () => { if (holdNextAuth) { holdNextAuth = false; await holdWriter(); } return authenticate.call(core, input, signal); })();
    void actual.then(() => { authSettled++; }, error => { authSettled++; errors.push(String(error)); });
    return actual;
  };
  const status = () => ({ role, query, receiveResult, receiveSettled, scopeAborted: scopeSignal?.aborted ?? false, sourceReady,
    mode: app.deviceSetup.mode(), sessionClosed: session.closed, coreWritable: core.writable, errors: [...errors], outboxStatus: session.syncStatus(),
    authEntered, authSettled, authAborted: authSignals.map(signal => signal.aborted), stopSettled });
  async function snapshot(id: string | null = eventId) {
    const data = await session.withHost(async host => {
      const events = await host.store.events(), queues = await host.store.outbox(), found = events.find(value => value.id === id);
      return { counter: await host.store.meta(META.counter), queues, storedWire: found?.wire ?? null, authored: found?.authored ?? null,
        occurrences: events.filter(value => value.id === id).length, receipt: queues.find(value => value.type === 'event' && value.ref === id)?.relays[endpoint]?.state ?? null };
    });
    return { ...data, ...status(), sameCore: session.fathom() === core, storage: 'native IndexedDB', eventId, eventWire, device: device.pubkey,
      recordId: core.snapshot()!.ledger.record.eventId, expectedText: TEXT,
      text: core.snapshot()?.model.items.get(itemKey(s.fx.people.mum.pubkey, ITEM, 'entry'))?.result.state?.fields.text ?? null,
      hasSourcePrivateKey: role === 'dad' && core.canReadEpoch(s.fx.vaults.mum.tiers.private!, epochId(1, s.fx.vaults.mum.root)) };
  }
  async function releaseWriter() { const actual = holding; unlock?.(); if (actual) await actual; holding = null; unlock = null; }
  return Object.freeze({ status, snapshot,
    async savePendingFact() {
      const saved = await core.save({ vaultOwner: person, tierName: 'family', content: { type: 'entry', item: 'b6'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'A second real fact for origin ownership' } } });
      if (!saved.ok) throw Error('native origin source save: ' + saved.reason); return { id: saved.event.id, wire: wireJson(saved.event) };
    },
    holdNextAuthentication() { holdNextAuth = true; },
    beginStopSending() { stopSettled = false; void session.stopOutbox().then(() => { stopSettled = true; }, error => errors.push(String(error))); },
    send() { session.requestOutbox(); }, stopSending: () => session.stopOutbox(),
    receive() {
      operation = session.receiveFacts(); receiveResult = null; receiveSettled = false;
      void operation.result.then(value => { receiveResult = value; });
      void operation.settled.then(() => { receiveSettled = true; }, error => { errors.push(error instanceof Error ? error.name : typeof error); });
    }, cancel() { operation?.cancel(); },
    holdWriter,
    async pendingWriter() { return ((await navigator.locks.query()).pending ?? []).some(lock => lock.name === writer); }, releaseWriter,
    beginSource() { source = app.deviceSetup.source(); void source.ready.then(() => { sourceReady = true; }, error => errors.push(String(error))); },
    async closeSource() { await source?.close(); source = null; },
    async close() { offStatus(); await releaseWriter();
      operation?.cancel(); await operation?.settled.catch(() => {}); await source?.close().catch(() => {}); app.controller.stop(); await app.dispose(); },
  });
}
export type RuntimeRootReceiveFixture = Awaited<ReturnType<typeof createRuntimeRootReceiveFixture>>;
