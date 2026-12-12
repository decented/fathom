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
import type { FactReconciliationOperation,FactReconciliationResult } from '../../../src/lib/core/sync/finite-receive-types';

export interface NativeCoreReconciliationReport {
  mode:'erase'|'queued';CoreAuthority:true;RuntimeReconciliationBridge:false;NetworkGrant:false;NodeAuthBridge:false;
  profile:string;device:string;database:string;nativeDatabasePresent:boolean;coreWritable:boolean;sessionClosed:boolean;sameCore:boolean;transport:string;
  signed:boolean;storedExactWire:boolean;victim:string;foreign:string;expectedIds:string[];freshIds:string[];haveIds:string[];needIds:string[];
  initialVersion:number|null;initialBytes:number|null;engineAborted:boolean;engineSettled:boolean;authorityAborted:boolean;beforeEraseAborted:boolean|null;eraseObserved:boolean;victimStored:boolean|null;
  captureStarted:boolean;captureSettled:boolean;captureResult:string|null;busyReason:string|null;replacementReady:boolean;peerAgreement:string|null;writerHeld:boolean;writerReleased:boolean;nativePending:boolean;metadataPages:number;payloadReads:number;startupStatusReadSettled:boolean;errors:string[];
}
export interface NativeCoreReconciliationFixture {
  report():Promise<NativeCoreReconciliationReport>;erase():Promise<void>;finishErasure():Promise<void>;holdWriter():Promise<void>;beginCapture():void;cancelCapture():void;probeBusy():Promise<void>;probeReplacement():Promise<void>;releaseWriter():Promise<void>;close():Promise<void>;
}
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(yes=>{resolve=yes;});return{promise,resolve};}
/** Actual browser Root/Core/KeyStore/IndexedDB/Web Locks; the local frame is never sent to a relay. */
export async function createNativeCoreReconciliationFixture(mode:'erase'|'queued',replyHex:string):Promise<NativeCoreReconciliationFixture>{
  const s=scenario();s.standardFamily();const foreign=s.fact('dadPhone','dad','private',{type:'entry',item:'c1'.repeat(16),op:'create',set:{date:'2026-01-01',mode:'write',text:'Unrelated private fixture fact'}});
  const app=await createApp(window, { liveSync: false }),device=s.fx.devices.mumPhone,person=s.fx.people.mum.pubkey,endpoint=location.origin.replace('https:','wss:')+'/unused-metadata-relay',records=[...s.fx.recordEvents];
  records.push(s.fx.signAs('mum',{kind:4464,created_at:systemClock.nowSeconds(),tags:[],content:JSON.stringify({...JSON.parse(records.at(-1)!.content),version:records.length+1,storage:{mode:2,relays:[endpoint],media:[]}})}));
  const row=await createProfile(app.db,{rng:insecureSeededRng('native-core-reconciliation-'+mode),clock:systemClock},{person,device:device.pubkey,role:'guardian',name:'Native local reconciliation',colour:'blue',familyId:s.fx.familyId,anchor:person});
  const keys=app.keyStore(row.id);if(!await keys.unlockGrace())throw Error('Native grace profile refused');
  for(const vault of Object.values(s.fx.vaults)){
    const fingerprint=rootFingerprint(vault.root),bytes=fromHex(vault.root,32);try{await keys.put(rootKeyName(vault.vaultId,fingerprint),bytes);}finally{bytes.fill(0);}
    const index=utf8(JSON.stringify([fingerprint]));try{await keys.put(rootsIndexName(vault.vaultId),index);}finally{index.fill(0);}
  }
  await writeDeviceKey(keys,device);const seed=await openIdbStore({factory:indexedDB,devicePubkey:device.pubkey});
  try{await seed.commit({events:{put:s.events.map(event=>{const tags=readFactTags(event)!;return{id:event.id,wire:wireJson(event),kind:event.kind,author:event.pubkey,v:tags.tierId,c:tags.counter,authored:false,storedAt:systemClock.nowSeconds()};})},meta:await sealedMeta(keys,{[META.anchor]:person,[META.familyId]:s.fx.familyId,[META.records]:JSON.stringify(records.map(wireJson)),[META.counter]:String(Math.max(0,...s.events.filter(event=>event.pubkey===device.pubkey).map(event=>readFactTags(event)!.counter)))})});}
  finally{await seed.close();keys.lock();}
  const opened=await app.runtime.openProfile(row);if(!opened.ok)throw Error('Native Runtime profile refused: '+opened.reason);const session=opened.session;/* Spec 05 §6: stop automatic publishing at open, as Settings Stop sending does; requestOutbox() starts it. */await session.stopOutbox();await session.ready();await session.settled();const core=session.fathom();
  const saved=await core.save({vaultOwner:person,tierName:'family',content:{type:'entry',item:'c2'.repeat(16),op:'create',set:{date:'2026-01-01',mode:'write',text:'Actual Core local reconciliation fact'}}});if(!saved.ok)throw Error('Native Core save refused: '+saved.reason);
  // Passive queue status legitimately reads stored rows. Join that exact read
  // before observing the separate metadata-only Core reconciliation witness.
  const statusPort=core.outbox(),readStatus=statusPort.read;let statusDone!:()=>void,statusFailed!:(cause:unknown)=>void;
  const statusSettled=new Promise<void>((resolve,reject)=>{statusDone=resolve;statusFailed=reject;});void statusSettled.catch(()=>{});
  statusPort.read=()=>{try{const actual=readStatus.call(statusPort);void actual.then(statusDone,statusFailed);return actual;}catch(cause){statusFailed(cause);throw cause;}};
  try{session.refreshSyncStatus();await statusSettled;}finally{statusPort.read=readStatus;}
  const state:NativeCoreReconciliationReport={mode,CoreAuthority:true,RuntimeReconciliationBridge:false,NetworkGrant:false,NodeAuthBridge:false,profile:row.id,device:device.pubkey,database:dbName(device.pubkey),nativeDatabasePresent:false,coreWritable:true,sessionClosed:false,sameCore:true,transport:'not-attached',signed:verifyEvent(JSON.parse(wireJson(saved.event))),storedExactWire:false,victim:saved.event.id,foreign:foreign.id,expectedIds:[],freshIds:[],haveIds:[],needIds:[],initialVersion:null,initialBytes:null,engineAborted:false,engineSettled:false,authorityAborted:false,beforeEraseAborted:null,eraseObserved:false,victimStored:null,captureStarted:false,captureSettled:false,captureResult:null,busyReason:null,replacementReady:false,peerAgreement:null,writerHeld:false,writerReleased:false,nativePending:false,metadataPages:0,payloadReads:0,startupStatusReadSettled:true,errors:[]};
  const prepared=await core.openFiniteFactReceive({});if(prepared.kind!=='ready')throw Error('Native finite operation refused: '+prepared.reason);const operation=prepared.operation;
  const original=await operation.inventory();if(original.kind!=='ready')throw Error('Native local inventory refused: '+original.reason);state.expectedIds=original.inventory.points.map(point=>point.id).sort();
  await session.withHost(async host=>{state.storedExactWire=(await host.store.events()).find(value=>value.id===saved.event.id)?.wire===wireJson(saved.event);});
  let engine:FactReconciliationOperation|null=null,capture:Promise<FactReconciliationResult>|null=null,capturing=false,holding:Promise<void>|null=null,leave:(()=>void)|null=null;
  const restores:(()=>void)[]=[];const writer='fathom-write-'+dbName(device.pubkey),nativeAborted=Object.getOwnPropertyDescriptor(AbortSignal.prototype,'aborted')!.get!;
  await session.withHost(async host=>{
    const read=host.store.factMetadataPage;host.store.factMetadataPage=(...args)=>{if(capturing)state.metadataPages++;return read.apply(host.store,args);};restores.push(()=>{host.store.factMetadataPage=read;});
    for(const name of ['events','parked','readAll','blob']as const){
      const method=host.store[name];Object.defineProperty(host.store,name,{configurable:true,writable:true,value:(...args:unknown[])=>{if(capturing)state.payloadReads++;return Reflect.apply(method,host.store,args);}});restores.push(()=>{Object.defineProperty(host.store,name,{configurable:true,writable:true,value:method});});
    }
  });
  async function adopt(result:FactReconciliationResult):Promise<void>{
    state.captureResult=result.kind==='refused'?result.reason:result.kind;if(result.kind!=='ready')throw Error('Native local engine refused: '+JSON.stringify(result));engine=result.operation;state.initialVersion=engine.initial[0]!;state.initialBytes=engine.initial.byteLength;void engine.settled.then(()=>{state.engineSettled=true;});
  }
  if(mode==='erase'){capturing=true;try{await adopt(await operation.reconcile());}finally{capturing=false;}}
  async function releaseWriter(){leave?.();const actual=holding;if(actual)await actual;holding=null;leave=null;state.writerHeld=false;state.writerReleased=true;}
  return{
    async report(){state.engineAborted=engine?nativeAborted.call(engine.signal):false;state.authorityAborted=nativeAborted.call(operation.signal);state.coreWritable=core.writable;state.sessionClosed=session.closed;state.sameCore=!session.closed&&session.fathom()===core;const status=session.syncStatus();state.transport=status.kind==='ready'?status.transport.network:status.kind;state.nativeDatabasePresent=(await indexedDB.databases()).some(value=>value.name===state.database);state.nativePending=((await navigator.locks.query()).pending??[]).some(lock=>lock.name===writer);return structuredClone(state);},
    async erase(){
      if(!engine)throw Error('No native engine');
      await session.withHost(async host=>{const commit=host.store.commit;host.store.commit=async(write:Write)=>{if(write.deleted?.put?.some(value=>value.type==='event'&&value.id===saved.event.id)){state.eraseObserved=true;state.beforeEraseAborted=nativeAborted.call(engine!.signal);}return commit.call(host.store,write);};try{await core[SESSION_COMMIT]({events:{del:[saved.event.id]},deleted:{put:[{type:'event',id:saved.event.id,cause:null,author:null,c:null,at:systemClock.nowSeconds()}]}});}finally{host.store.commit=commit;}state.victimStored=(await host.store.events()).some(value=>value.id===saved.event.id);});
    },
    async finishErasure(){
      if(!engine)throw Error('No retired engine');const stale=engine.exchange(fromHex(replyHex));if(stale.kind!=='refused'||stale.reason!=='stale-scope')throw Error('Retired engine produced a step');await engine.settled;
      const cut=await operation.inventory();if(cut.kind!=='ready')throw Error('Fresh native cut refused');state.freshIds=cut.inventory.points.map(point=>point.id).sort();capturing=true;let next:FactReconciliationResult;try{next=await operation.reconcile();}finally{capturing=false;}if(next.kind!=='ready')throw Error('Fresh native engine refused');const step=next.operation.exchange(fromHex(replyHex));if(step.kind!=='finished')throw Error('Native empty peer did not finish');state.peerAgreement=step.agreement;state.haveIds=[...step.haveIds].sort();state.needIds=[...step.needIds].sort();await next.operation.settled;
    },
    async holdWriter(){if(holding)throw Error('Writer already held');const entered=deferred(),body=deferred();leave=body.resolve;holding=navigator.locks.request(writer,{mode:'exclusive'},async()=>{state.writerHeld=true;entered.resolve();await body.promise;});await entered.promise;},
    beginCapture(){if(capture)throw Error('Capture already started');state.captureStarted=true;capturing=true;capture=operation.reconcile();void capture.then(result=>{state.captureSettled=true;state.captureResult=result.kind==='refused'?result.reason:result.kind;capturing=false;},error=>{state.captureSettled=true;capturing=false;state.errors.push(String(error));});},
    cancelCapture(){operation.cancel();},
    async probeBusy(){const next=await core.openFiniteFactReceive({});state.busyReason=next.kind==='refused'?next.reason:'unexpected-ready';if(next.kind==='ready')next.operation.cancel();},
    async probeReplacement(){const next=await core.openFiniteFactReceive({});state.replacementReady=next.kind==='ready';if(next.kind==='ready')next.operation.cancel();},
    releaseWriter,
    async close(){await releaseWriter();operation.cancel();engine?.cancel();if(capture)await capture;if(engine)await engine.settled;for(const restore of restores.reverse())restore();app.controller.stop();await app.dispose();},
  };
}
