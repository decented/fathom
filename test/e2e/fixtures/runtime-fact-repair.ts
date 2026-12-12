import { verifyEvent } from 'nostr-tools/pure';
import { scenario } from '../../fixtures/scenario';
import { sealedMeta } from '../../sealed-meta';
import { createApp } from '../../../src/lib/ui/shell/root';
import { createProfile } from '../../../src/lib/app/profiles';
import { writeDeviceKey } from '../../../src/lib/app/key-names';
import { fromHex, utf8, systemClock, readFactTags, wireJson, toHex } from '../../../src/lib/core';
import { newDeviceKey } from '../../../src/lib/core/events/fact-event';
import { SESSION_COMMIT } from '../../../src/lib/core/session';
import { rootKeyName, rootsIndexName } from '../../../src/lib/core/keys/keyring';
import { rootFingerprint } from '../../../src/lib/core/keys/vault';
import { insecureSeededRng } from '../../../src/lib/core/ports';
import { META, dbName, type Write } from '../../../src/lib/core/store/store';
import { openIdbStore } from '../../../src/lib/platform/idb/idb-store';
import type { FactReconciliationOperation, FactCandidateSelectionOperation } from '../../../src/lib/core/sync/finite-receive-types';
import type { ExplicitFactRepairOperation, ExplicitFactRepairResult } from '../../../src/lib/app/fact-repair';

export type RepairNativeMode = 'complete' | 'erase' | 'queued' | 'prepare' | 'auth' | 'receipt';
export interface RepairNativeReport {
  mode: RepairNativeMode; CoreAuthority: true; RuntimeReconciliationBridge: true; metadataDisclosureGrant: true; productApproval: false; syntheticInventory: false; pageOnlyDeviceKey: true; NodeAuthBridge: false;
  profile: string; device: string; database: string; nativeDatabasePresent: boolean; coreWritable: boolean; sessionClosed: boolean; sameCore: boolean | null; ordinaryFenced: boolean; transport: string;
  signed: boolean; storedExactWire: boolean; victim: string; foreign: string; expectedIds: string[];
  workerCreated: number; workerTerminated: number; rawSecretInIpc: boolean; structuredInventoryInIpc: boolean; protocols: number[]; messages: string[];
  started: number; result: ExplicitFactRepairResult | null; settled: boolean; settlementError: string | null; busyReason: string | null;
  metadataPages: number; payloadReads: number; engineCreated: number; engineSteps: number; engineAborted: boolean; authorityAborted: boolean;
  beforeEraseAborted: boolean | null; beforeEraseCancelled: boolean | null; beforeEraseWorkerTerminated: number | null; beforeEraseTransport: string | null; eraseObserved: boolean; victimStored: boolean | null;
  authEntered: number; authReturned: number; authSigned: number; authAborted: boolean[];
  writerHeld: boolean; writerReleased: boolean; nativePending: boolean; sourceReady: boolean; sourcePhase: string | null; originHeld: boolean;
  RuntimeRepairBridge: true; publicationGrant: true; historicalReceiptSource: 'local-fixture-metadata'; actualHistoricalRelayACK: false; selectionCreated: number; childAborted: boolean; selectionSettled: boolean; prepareEntered: number; prepareReturned: number; prepareAborted: boolean[]; completionEntered: number; completionReturned: number; queueUnchanged: boolean | null; counterUnchanged: boolean | null;
  errors: string[]; violations: string[];
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
/** Browser-only real Root/Core/IDB/KeyStore/Web Locks/Worker. Device key is generated
 * only here; Node supplies a public relay and verifies AUTH but never signs it. */
export async function createRuntimeFactRepairFixture(mode: RepairNativeMode, endpoint: string) {
  const device = newDeviceKey({ bytes: n => crypto.getRandomValues(new Uint8Array(n)) }), secretHex = toHex(device.secretKey);
  const s = scenario({ pageDevice: { key: device, owner: 'mum' } }); s.standardFamily();
  const foreign = s.fact('dadPhone','dad','private',{type:'entry',item:'d1'.repeat(16),op:'create',set:{date:'2026-01-01',mode:'write',text:'Other private fact'}});
  const person = s.fx.people.mum.pubkey, records = [...s.fx.recordEvents], prior = JSON.parse(records.at(-1)!.content);
  records.push(s.fx.signAs('mum',{kind:4464,created_at:systemClock.nowSeconds(),tags:[],content:JSON.stringify({...prior,version:records.length+1,devices:{...prior.devices,[person]:[...prior.devices[person],device.pubkey]},storage:{mode:2,relays:[endpoint],media:[]}})}));
  // Identity-backed recovery closes the previous self-bound device before the
  // fresh page key self-binds; an extra directory entry alone is not authority.
  s.removeByIdentity(device, 'mumPhone', 'mum', '0');
  s.selfBind(device, records.length - 1);
  const state:RepairNativeReport={mode,CoreAuthority:true,RuntimeReconciliationBridge:true,metadataDisclosureGrant:true,productApproval:false,syntheticInventory:false,pageOnlyDeviceKey:true,NodeAuthBridge:false,profile:'',device:device.pubkey,database:dbName(device.pubkey),nativeDatabasePresent:false,coreWritable:true,sessionClosed:false,sameCore:true,ordinaryFenced:false,transport:'not-attached',signed:false,storedExactWire:false,victim:'',foreign:foreign.id,expectedIds:[],workerCreated:0,workerTerminated:0,rawSecretInIpc:false,structuredInventoryInIpc:false,protocols:[],messages:[],started:0,result:null,settled:false,settlementError:null,busyReason:null,metadataPages:0,payloadReads:0,engineCreated:0,engineSteps:0,engineAborted:false,authorityAborted:false,beforeEraseAborted:null,beforeEraseCancelled:null,beforeEraseWorkerTerminated:null,beforeEraseTransport:null,eraseObserved:false,victimStored:null,authEntered:0,authReturned:0,authSigned:0,authAborted:[],writerHeld:false,writerReleased:false,nativePending:false,sourceReady:false,sourcePhase:null,originHeld:false,RuntimeRepairBridge:true,publicationGrant:true,historicalReceiptSource:'local-fixture-metadata',actualHistoricalRelayACK:false,selectionCreated:0,childAborted:false,selectionSettled:false,prepareEntered:0,prepareReturned:0,prepareAborted:[],completionEntered:0,completionReturned:0,queueUnchanged:null,counterUnchanged:null,errors:[],violations:[]};
  const NativeWorker=window.Worker;
  class ObservedWorker extends NativeWorker {
    constructor(url:string|URL,options?:WorkerOptions){super(url,options);state.workerCreated++;}
    override postMessage(message:unknown,options?:Transferable[]|StructuredSerializeOptions):void {
      const wire=JSON.stringify(message);if(wire.includes(secretHex))state.rawSecretInIpc=true;
      if(wire.includes('"points"')||wire.includes('"haveIds"')||wire.includes('"needIds"'))state.structuredInventoryInIpc=true;
      if(typeof message==='object'&&message!==null){const value=message as{type?:unknown;scope?:{protocol?:unknown}};if(typeof value.type==='string')state.messages.push(value.type);if(typeof value.scope?.protocol==='number')state.protocols.push(value.scope.protocol);}
      if(Array.isArray(options))super.postMessage(message,options);else super.postMessage(message,options);
    }
    override terminate():void{super.terminate();state.workerTerminated++;}
  }
  window.Worker=ObservedWorker;
  const policy=(event:SecurityPolicyViolationEvent)=>state.violations.push(event.effectiveDirective+':'+event.blockedURI);addEventListener('securitypolicyviolation',policy);
  const app=await createApp(window, { liveSync: false }),row=await createProfile(app.db,{rng:insecureSeededRng('native-runtime-comparison-'+mode),clock:systemClock},{person,device:device.pubkey,role:'guardian',name:'Native Runtime repair',colour:'blue',familyId:s.fx.familyId,anchor:person});state.profile=row.id;
  const keys=app.keyStore(row.id);if(!await keys.unlockGrace())throw Error('Native grace profile refused');
  for(const vault of Object.values(s.fx.vaults)){
    const fingerprint=rootFingerprint(vault.root),bytes=fromHex(vault.root,32);try{await keys.put(rootKeyName(vault.vaultId,fingerprint),bytes);}finally{bytes.fill(0);}
    const index=utf8(JSON.stringify([fingerprint]));try{await keys.put(rootsIndexName(vault.vaultId),index);}finally{index.fill(0);}
  }
  await writeDeviceKey(keys,device);const seed=await openIdbStore({factory:indexedDB,devicePubkey:device.pubkey});
  try{await seed.commit({events:{put:s.events.map(event=>{const tags=readFactTags(event)!;return{id:event.id,wire:wireJson(event),kind:event.kind,author:event.pubkey,v:tags.tierId,c:tags.counter,authored:false,storedAt:systemClock.nowSeconds()};})},meta:await sealedMeta(keys,{[META.anchor]:person,[META.familyId]:s.fx.familyId,[META.records]:JSON.stringify(records.map(wireJson)),[META.counter]:String(Math.max(0,...s.events.filter(event=>event.pubkey===device.pubkey).map(event=>readFactTags(event)!.counter)))})});}
  finally{await seed.close();keys.lock();device.secretKey.fill(0);}
  const opened=await app.runtime.openProfile(row);if(!opened.ok)throw Error('Native comparison profile refused: '+opened.reason);const session=opened.session;/* Spec 05 §6: stop automatic publishing at open, as Settings Stop sending does; requestOutbox() starts it. */await session.stopOutbox();await session.ready();await session.settled();const core=session.fathom();
  const saved=await core.save({vaultOwner:person,tierName:'family',content:{type:'entry',item:'d2'.repeat(16),op:'create',set:{date:'2026-01-01',mode:'write',text:'Actual Runtime repair fact'}}});if(!saved.ok)throw Error('Native Core save refused: '+JSON.stringify(saved));state.victim=saved.event.id;state.signed=verifyEvent(JSON.parse(wireJson(saved.event)));session.refreshSyncStatus();
  // Local fixture receipt only. The new network exchange must independently
  // demonstrate its actual wire and ACK; no historical relay ACK is claimed.
  const outbox=core.outbox(),queue=await outbox.read(),candidate={key:{type:'event' as const,ref:saved.event.id},endpoint,order:{createdAt:saved.event.created_at,type:'event' as const,ref:saved.event.id,endpoint}};
  const initial=await outbox.prepare(candidate,queue.configuration.revision);if(initial.kind!=='ready')throw Error('Native historical receipt preparation refused');
  if((await outbox.complete(initial.attempt.token,{kind:'accepted'})).kind!=='applied')throw Error('Native fixture receipt failed');
  if((await outbox.prepare(candidate,queue.configuration.revision)).kind!=='stale')throw Error('Ordinary sticky receipt lost');
  let queueBefore='',counterBefore:string|null=null;
  await session.withHost(async host=>{queueBefore=JSON.stringify(await host.store.outbox());counterBefore=await host.store.meta(META.counter);});
  // Preflight local read finishes before Runtime work starts. withHost below only
  // installs delegating observers; Runtime owns every subsequent actual factory.
  const preflight=await core.openFiniteFactReceive({});if(preflight.kind!=='ready')throw Error('Native preflight refused');const cut=await preflight.operation.inventory();if(cut.kind!=='ready')throw Error('Native inventory refused');state.expectedIds=cut.inventory.points.map(point=>point.id).sort();preflight.operation.cancel();
  await session.withHost(async host=>{state.storedExactWire=(await host.store.events()).find(event=>event.id===saved.event.id)?.wire===wireJson(saved.event);});
  const restores:(()=>void)[]=[],writer='fathom-write-'+dbName(device.pubkey),authSignals:AbortSignal[]=[];
  let child:FactCandidateSelectionOperation|null=null;const prepareSignals:AbortSignal[]=[];
  let engine:FactReconciliationOperation|null=null,authority:AbortSignal|null=null,operation:ExplicitFactRepairOperation|null=null,capturing=false;
  let holding:Promise<void>|null=null,leave:(()=>void)|null=null,source:ReturnType<typeof app.deviceSetup.source>|null=null;
  await session.withHost(async host=>{
    const metadata=host.store.factMetadataPage;host.store.factMetadataPage=(...args)=>{if(capturing)state.metadataPages++;return metadata.apply(host.store,args);};restores.push(()=>{host.store.factMetadataPage=metadata;});
    for(const name of ['events','parked','readAll','blob']as const){const method=host.store[name];Object.defineProperty(host.store,name,{configurable:true,writable:true,value:(...args:unknown[])=>{if(capturing)state.payloadReads++;return Reflect.apply(method,host.store,args);}});restores.push(()=>{Object.defineProperty(host.store,name,{configurable:true,writable:true,value:method});});}
  });
  const open=core.openFiniteFactReceive;
  core.openFiniteFactReceive=async options=>{
    const result=await open.call(core,options);if(result.kind!=='ready')return result;const actual=result.operation;authority=actual.signal;
    return{kind:'ready' as const,operation:{...actual,async reconcile(options){const local=await actual.reconcile(options);capturing=false;if(local.kind!=='ready')return local;engine=local.operation;state.engineCreated++;const value=engine;return{kind:'ready' as const,operation:{...value,exchange(frame){state.engineSteps++;return value.exchange(frame);}}};},async select(ids){const selected=await actual.select(ids);if(selected.kind==='ready'){child=selected.operation;state.selectionCreated++;void child.settled.then(()=>{state.selectionSettled=true;});}return selected;}}};
  };restores.push(()=>{core.openFiniteFactReceive=open;});
  const authenticate=core.authenticateRelay;
  core.authenticateRelay=(input,signal)=>{state.authEntered++;authSignals.push(signal);const actual=authenticate.call(core,input,signal);void actual.then(value=>{state.authReturned++;if(value.kind==='signed')state.authSigned++;},error=>state.errors.push(String(error)));return actual;};restores.push(()=>{core.authenticateRelay=authenticate;});
  async function releaseWriter(){leave?.();if(holding)await holding;holding=null;leave=null;state.writerHeld=false;state.writerReleased=true;}
  const prepare=core.prepareFactRepair;let preparationHeld=false;
  core.prepareFactRepair=async options=>{state.prepareEntered++;if(options.signal)prepareSignals.push(options.signal);if(mode==='prepare'&&!preparationHeld){preparationHeld=true;await holdWriter();}try{return await prepare.call(core,options);}finally{state.prepareReturned++;}};restores.push(()=>{core.prepareFactRepair=prepare;});
  const complete=outbox.complete;let completionHeld=false;
  outbox.complete=async(token,outcome)=>{state.completionEntered++;if(mode==='receipt'&&!completionHeld){completionHeld=true;await holdWriter();}try{return await complete.call(outbox,token,outcome);}finally{state.completionReturned++;}};restores.push(()=>{outbox.complete=complete;});
  async function holdWriter(){if(holding)throw Error('Writer already held');const entered=deferred(),body=deferred();leave=body.resolve;holding=navigator.locks.request(writer,{mode:'exclusive'},async()=>{state.writerHeld=true;entered.resolve();await body.promise;});await entered.promise;}
  return{
    async report(){state.childAborted=child?.signal.aborted??false;state.prepareAborted=prepareSignals.map(signal=>signal.aborted);state.engineAborted=engine?.signal.aborted??false;state.authorityAborted=authority?.aborted??false;state.authAborted=authSignals.map(signal=>signal.aborted);state.coreWritable=core.writable;state.sessionClosed=session.closed;try{state.sameCore=!session.closed&&session.fathom()===core;state.ordinaryFenced=false;}catch(error){if(!(error instanceof Error)||error.name!=='AbortError'||app.deviceSetup.mode()==='ordinary')throw error;state.sameCore=null;state.ordinaryFenced=true;}const status=session.syncStatus();state.transport=status.kind==='ready'?status.transport.network:status.kind;state.nativeDatabasePresent=(await indexedDB.databases()).some(value=>value.name===state.database);const locks=await navigator.locks.query();state.nativePending=(locks.pending??[]).some(lock=>lock.name===writer);state.originHeld=(locks.held??[]).some(lock=>lock.name==='fathom-sync-network');return structuredClone(state);},
    start(){if(operation&&!state.settled)throw Error('Comparison already active');state.started++;state.result=null;state.settled=false;state.settlementError=null;capturing=true;operation=session.repairFacts({discloseHeldFactIdsAndTimes:true,publishMissingFactCiphertext:true});void operation.result.then(value=>{state.result=value;},error=>state.errors.push(String(error)));void operation.settled.then(()=>{capturing=false;state.settled=true;},error=>{capturing=false;state.settlementError=String(error);});},
    peer(){return{device:device.pubkey,victim:wireJson(saved.event),expectedIds:[...state.expectedIds]};},
    async verifyPersistence(){if(!state.settled)throw Error('Verification before physical drain');await session.withHost(async host=>{state.queueUnchanged=JSON.stringify(await host.store.outbox())===queueBefore;state.counterUnchanged=await host.store.meta(META.counter)===counterBefore;state.victimStored=(await host.store.events()).some(event=>event.id===saved.event.id);});},
    cancel(){operation?.cancel();},
    async probeBusy(){/* Spec 05 §6 lanes: a second operation queues behind the draining one (or its Core admission refuses it as busy); it never runs, and a queued cancel refuses it. */const queued=session.repairFacts({discloseHeldFactIdsAndTimes:true,publishMissingFactCiphertext:true});let answered=false;void queued.result.then(()=>{answered=true;});await new Promise(yes=>setTimeout(yes,50));const early=answered;queued.cancel();const value=await queued.result;state.busyReason=value.kind!=='refused'?'unexpected-'+value.kind:early?value.reason:value.reason==='cancelled'?'queued':'unexpected-'+value.reason;await queued.settled;},
    holdWriter,
    releaseWriter,
    async erase(){await session.withHost(async host=>{const commit=host.store.commit;host.store.commit=async(write:Write)=>{if(write.deleted?.put?.some(value=>value.type==='event'&&value.id===saved.event.id)){state.eraseObserved=true;state.beforeEraseAborted=child?.signal.aborted??false;state.beforeEraseCancelled=state.messages.includes('cancel');state.beforeEraseWorkerTerminated=state.workerTerminated;const status=session.syncStatus();state.beforeEraseTransport=status.kind==='ready'?status.transport.network:status.kind;}return commit.call(host.store,write);};try{await core[SESSION_COMMIT]({events:{del:[saved.event.id]},outbox:{del:['event:'+saved.event.id]},deleted:{put:[{type:'event',id:saved.event.id,cause:null,author:null,c:null,at:systemClock.nowSeconds()}]}});}finally{host.store.commit=commit;}state.victimStored=(await host.store.events()).some(value=>value.id===saved.event.id);});},
    beginSource(){if(source)throw Error('Source already active');source=app.deviceSetup.source();void source.ready.then(controller=>{state.sourceReady=true;state.sourcePhase=controller.state.phase;},error=>state.errors.push(String(error)));},
    async closeSource(){await source?.close();source=null;},
    async close(){operation?.cancel();await releaseWriter();if(operation)await operation.settled.catch(()=>{});await source?.close().catch(()=>{});for(const restore of restores.reverse())restore();app.controller.stop();await app.dispose();window.Worker=NativeWorker;removeEventListener('securitypolicyviolation',policy);},
  };
}
export type RuntimeFactRepairFixture=Awaited<ReturnType<typeof createRuntimeFactRepairFixture>>;
