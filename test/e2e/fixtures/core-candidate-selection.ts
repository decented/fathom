import { verifyEvent } from 'nostr-tools/pure';
import { scenario } from '../../fixtures/scenario';
import { sealedMeta } from '../../sealed-meta';
import { createApp } from '../../../src/lib/ui/shell/root';
import { createProfile } from '../../../src/lib/app/profiles';
import { writeDeviceKey } from '../../../src/lib/app/key-names';
import { fromHex,utf8,systemClock,readFactTags,wireJson } from '../../../src/lib/core';
import { SESSION_COMMIT } from '../../../src/lib/core/session';
import { rootKeyName,rootsIndexName } from '../../../src/lib/core/keys/keyring';
import { rootFingerprint } from '../../../src/lib/core/keys/vault';
import { insecureSeededRng } from '../../../src/lib/core/ports';
import { META,dbName,type Write } from '../../../src/lib/core/store/store';
import { openIdbStore } from '../../../src/lib/platform/idb/idb-store';
import type { FactCandidateSelectionOperation, FiniteFactIngressResult } from '../../../src/lib/core/sync/finite-receive-types';


export interface NativeCandidateReport {
  mode: 'complete' | 'erase' | 'queued'; CoreAuthority: true; RuntimeFetchBridge: false; NetworkGrant: false; NodeAuthBridge: false;
  database: string; nativeDatabasePresent: boolean; coreWritable: boolean; sessionClosed: boolean; sameCore: boolean; transport: string;
  signed: boolean; storedExactWire: boolean; victim: string; foreign: string; candidate: string; unsolicited: string; expectedIds: string[]; freshIds: string[];
  queryIds: string[]; queryScopeExact: boolean; childAborted: boolean; childSettled: boolean; authorityAborted: boolean;
  beforeEraseAborted: boolean | null; eraseObserved: boolean; victimStored: boolean | null; staleResult: string | null; freshReady: boolean;
  ingressStarted: boolean; ingressSettled: boolean; ingressResult: FiniteFactIngressResult | null; unsolicitedResult: FiniteFactIngressResult | null; candidateAccepted: boolean; unsolicitedStored: boolean;
  writerHeld: boolean; writerReleased: boolean; nativePending: boolean; busyReason: string | null; parentInventoryReason: string | null; payloadReads: number; commits: number; errors: string[];
}
export interface NativeCandidateFixture {
  report(): Promise<NativeCandidateReport>; complete(): Promise<void>; erase(): Promise<void>; fresh(): Promise<void>;
  holdWriter(): Promise<void>; beginIngress(): void; cancel(): void; probeBusy(): Promise<void>; releaseWriter(): Promise<void>; close(): Promise<void>;
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
/** Actual browser Root/Core/KeyStore/IDB/Web Locks. No transport or Runtime fetch capability. */
export async function createNativeCandidateFixture(mode: 'complete' | 'erase' | 'queued'): Promise<NativeCandidateFixture> {
  const s=scenario();s.standardFamily();const foreign=s.fact('dadPhone','dad','private',{type:'entry',item:'c1'.repeat(16),op:'create',set:{date:'2026-01-01',mode:'write',text:'Unrelated private fixture fact'}});
  const app=await createApp(window, { liveSync: false }),device=s.fx.devices.mumPhone,person=s.fx.people.mum.pubkey,endpoint=location.origin.replace('https:','wss:')+'/unused-metadata-relay',records=[...s.fx.recordEvents];
  records.push(s.fx.signAs('mum',{kind:4464,created_at:systemClock.nowSeconds(),tags:[],content:JSON.stringify({...JSON.parse(records.at(-1)!.content),version:records.length+1,storage:{mode:2,relays:[endpoint],media:[]}})}));
  const row=await createProfile(app.db,{rng:insecureSeededRng('native-core-candidate-'+mode),clock:systemClock},{person,device:device.pubkey,role:'guardian',name:'Native candidate selection',colour:'blue',familyId:s.fx.familyId,anchor:person});
  const keys=app.keyStore(row.id);if(!await keys.unlockGrace())throw Error('Native grace profile refused');
  for(const vault of Object.values(s.fx.vaults)){
    const fingerprint=rootFingerprint(vault.root),bytes=fromHex(vault.root,32);try{await keys.put(rootKeyName(vault.vaultId,fingerprint),bytes);}finally{bytes.fill(0);}
    const index=utf8(JSON.stringify([fingerprint]));try{await keys.put(rootsIndexName(vault.vaultId),index);}finally{index.fill(0);}
  }
  await writeDeviceKey(keys,device);const seed=await openIdbStore({factory:indexedDB,devicePubkey:device.pubkey});
  try{await seed.commit({events:{put:s.events.map(event=>{const tags=readFactTags(event)!;return{id:event.id,wire:wireJson(event),kind:event.kind,author:event.pubkey,v:tags.tierId,c:tags.counter,authored:false,storedAt:systemClock.nowSeconds()};})},meta:await sealedMeta(keys,{[META.anchor]:person,[META.familyId]:s.fx.familyId,[META.records]:JSON.stringify(records.map(wireJson)),[META.counter]:String(Math.max(0,...s.events.filter(event=>event.pubkey===device.pubkey).map(event=>readFactTags(event)!.counter)))})});}
  finally{await seed.close();keys.lock();}
  const opened=await app.runtime.openProfile(row);if(!opened.ok)throw Error('Native Runtime profile refused: '+opened.reason);const session=opened.session;/* Spec 05 §6: stop automatic publishing at open, as Settings Stop sending does; requestOutbox() starts it. */await session.stopOutbox();await session.ready();await session.settled();const core=session.fathom();
  const saved=await core.save({vaultOwner:person,tierName:'family',content:{type:'entry',item:'c2'.repeat(16),op:'create',set:{date:'2026-01-01',mode:'write',text:'Actual Core candidate selection fact'}}});if(!saved.ok)throw Error('Native Core save refused: '+saved.reason);session.refreshSyncStatus();

  // Peer fixtures are signed in the page after seeding; neither is initially held.
  const peer = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: 'd1'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Selected peer fact' } });
  const unsolicited = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: 'd2'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Unselected peer fact' } });
  const state: NativeCandidateReport = { mode, CoreAuthority: true, RuntimeFetchBridge: false, NetworkGrant: false, NodeAuthBridge: false,
    database: dbName(device.pubkey), nativeDatabasePresent: false, coreWritable: true, sessionClosed: false, sameCore: true, transport: 'not-attached',
    signed: [saved.event, peer, unsolicited].every(event => verifyEvent(JSON.parse(wireJson(event)))), storedExactWire: false, victim: saved.event.id, foreign: foreign.id, candidate: peer.id, unsolicited: unsolicited.id,
    expectedIds: [], freshIds: [], queryIds: [], queryScopeExact: false, childAborted: false, childSettled: false, authorityAborted: false, beforeEraseAborted: null, eraseObserved: false, victimStored: null, staleResult: null, freshReady: false,
    ingressStarted: false, ingressSettled: false, ingressResult: null, unsolicitedResult: null, candidateAccepted: false, unsolicitedStored: false,
    writerHeld: false, writerReleased: false, nativePending: false, busyReason: null, parentInventoryReason: null, payloadReads: 0, commits: 0, errors: [] };
  const prepared = await core.openFiniteFactReceive({}); if (prepared.kind !== 'ready') throw Error('Native finite operation refused: ' + prepared.reason); const operation = prepared.operation;
  const cut = await operation.inventory(); if (cut.kind !== 'ready') throw Error('Native cut refused'); state.expectedIds = cut.inventory.points.map(point => point.id).sort();
  await session.withHost(async host => { state.storedExactWire = (await host.store.events()).find(value => value.id === saved.event.id)?.wire === wireJson(saved.event); });
  const chosen = await operation.select([peer.id, foreign.id]); if (chosen.kind !== 'ready') throw Error('Native selection refused: ' + chosen.reason); let child: FactCandidateSelectionOperation = chosen.operation;
  state.queryIds = [...child.query.filter.ids!]; state.queryScopeExact = JSON.stringify(child.query) === JSON.stringify({ endpoint: operation.query.endpoint, filter: { ...operation.query.filter, ids: [peer.id, foreign.id].sort() } });
  let holding: Promise<void> | null = null, leave: (() => void) | null = null, ingress: Promise<FiniteFactIngressResult> | null = null, observing = false;
  void child.settled.then(() => { state.childSettled = true; });
  const restores: (() => void)[] = [], writer = 'fathom-write-' + dbName(device.pubkey), nativeAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
  await session.withHost(async host => {
    for (const name of ['events', 'parked', 'readAll', 'blob', 'factIdsHeld', 'deletedRows'] as const) {
      const method = host.store[name]; Object.defineProperty(host.store, name, { configurable: true, writable: true, value: (...args: unknown[]) => { if (observing) state.payloadReads++; return Reflect.apply(method, host.store, args); } });
      restores.push(() => { Object.defineProperty(host.store, name, { configurable: true, writable: true, value: method }); });
    }
    const commit = host.store.commit; host.store.commit = async (write: Write) => {
      if (observing) state.commits++;
      if (write.deleted?.put?.some(value => value.type === 'event' && value.id === saved.event.id)) { state.eraseObserved = true; state.beforeEraseAborted = nativeAborted.call(child.signal); }
      return commit.call(host.store, write);
    }; restores.push(() => { host.store.commit = commit; });
  });
  async function releaseWriter() { leave?.(); if (holding) await holding; holding = null; leave = null; state.writerHeld = false; state.writerReleased = true; }
  async function ingestCandidate() { state.ingressResult = await child.ingest(wireJson(peer)); state.ingressSettled = true; state.candidateAccepted = core.snapshot()!.model.acceptedFactIds.has(peer.id); }
  return {
    async report() { state.childAborted = nativeAborted.call(child.signal); state.authorityAborted = nativeAborted.call(operation.signal); state.coreWritable = core.writable; state.sessionClosed = session.closed; state.sameCore = !session.closed && session.fathom() === core; const status = session.syncStatus(); state.transport = status.kind === 'ready' ? status.transport.network : status.kind; state.nativeDatabasePresent = (await indexedDB.databases()).some(value => value.name === state.database); state.nativePending = ((await navigator.locks.query()).pending ?? []).some(lock => lock.name === writer); return structuredClone(state); },
    async complete() { state.unsolicitedResult = await child.ingest(wireJson(unsolicited)); await ingestCandidate(); await session.withHost(async host => { state.unsolicitedStored = [...await host.store.events(), ...await host.store.parked()].some(value => value.id === unsolicited.id); }); child.cancel(); await child.settled; },
    async erase() { await core[SESSION_COMMIT]({ events: { del: [saved.event.id] }, deleted: { put: [{ type: 'event', id: saved.event.id, cause: null, author: null, c: null, at: systemClock.nowSeconds() }] } }); await child.settled; await session.withHost(async host => { state.victimStored = (await host.store.events()).some(value => value.id === saved.event.id); }); const stale = await child.ingest(wireJson(peer)); state.staleResult = stale.kind === 'refused' ? stale.reason : stale.kind; },
    async fresh() { const fresh = await operation.inventory(); if (fresh.kind !== 'ready') throw Error('Fresh cut refused'); state.freshIds = fresh.inventory.points.map(point => point.id).sort(); const selected = await operation.select([peer.id]); state.freshReady = selected.kind === 'ready'; if (selected.kind !== 'ready') throw Error('Fresh selection refused'); const old = child; child = selected.operation; await ingestCandidate(); const stale = await old.ingest(wireJson(peer)); state.staleResult = stale.kind === 'refused' ? stale.reason : stale.kind; child.cancel(); await child.settled; },
    async holdWriter() { if (holding) throw Error('Writer already held'); const entered = deferred(), body = deferred(); leave = body.resolve; holding = navigator.locks.request(writer, { mode: 'exclusive' }, async () => { state.writerHeld = true; entered.resolve(); await body.promise; }); await entered.promise; },
    beginIngress() { if (ingress) throw Error('Already started'); observing = true; state.ingressStarted = true; ingress = child.ingest(wireJson(peer)); void ingress.then(result => { state.ingressSettled = true; state.ingressResult = result; observing = false; }, error => { state.errors.push(String(error)); observing = false; }); },
    cancel() { child.cancel(); },
    async probeBusy() { const next = await core.openFiniteFactReceive({}); state.busyReason = next.kind === 'refused' ? next.reason : 'unexpected-ready'; if (next.kind === 'ready') next.operation.cancel(); const inventory = await operation.inventory(); state.parentInventoryReason = inventory.kind === 'refused' ? inventory.reason : inventory.kind; },
    releaseWriter,
    async close() { await releaseWriter(); child.cancel(); if (ingress) await ingress; await child.settled; operation.cancel(); for (const restore of restores.reverse()) restore(); app.controller.stop(); await app.dispose(); },
  };
}
