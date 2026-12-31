import { afterEach, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex } from '../bytes';
import { readFactTags } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { rootKeyName } from '../keys/keyring';
import { rootFingerprint } from '../keys/vault';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, type EventRow } from '../store/store';
const NOW=1_800_000_000;
const closing:Fathom[]=[];
afterEach(async()=>{vi.restoreAllMocks();for(const core of closing.splice(0))await core.close();});
async function fixture(person:'mum'|'sam'='mum'){
  const s=scenario();s.standardFamily();for(const[item,text]of[['ab'.repeat(16),'First'],['ac'.repeat(16),'Second']])s.fact('mumPhone','mum','family',{type:'entry',item:item!,op:'create',set:{date:'2026-01-01',mode:'write',text:text!}});const ownPrivate=s.fact('mumPhone','mum','private',{type:'entry',item:'b1'.repeat(16),op:'create',set:{date:'2026-01-01',mode:'write',text:'Own private'}}),foreignPrivate=s.fact('dadPhone','dad','private',{type:'entry',item:'b2'.repeat(16),op:'create',set:{date:'2026-01-01',mode:'write',text:'Other private'}}),childOwn=s.fact('samPhone','sam','own',{type:'entry',item:'b3'.repeat(16),op:'create',set:{date:'2026-01-01',mode:'write',text:'Child own'}});const keys=memoryKeyStore(),store=memoryStore(),locks=inProcessLocks();
  for(const name of (person==='mum'?['mum','dad','sam','ada']:['sam','mum'])as ('mum'|'dad'|'sam'|'ada')[]){const vault=s.fx.vaults[name];await keys.put(rootKeyName(vault.vaultId,rootFingerprint(vault.root)),fromHex(vault.root,32));}
  const rows:EventRow[]=s.events.map(event=>({id:event.id,wire:wireJson(event),kind:event.kind,author:event.pubkey,v:readFactTags(event)?.tierId??null,c:readFactTags(event)?.counter??null,authored:false,storedAt:NOW}));
  await store.commit({events:{put:rows},meta:await sealedMeta(keys,{[META.anchor]:s.fx.people.mum.pubkey,[META.familyId]:s.fx.familyId,[META.records]:JSON.stringify(s.fx.recordEvents.map(wireJson))})});
  const core=await openFathom({store,keyStore:keys,locks,clock:{nowSeconds:()=>NOW},rng:insecureSeededRng('fact-reconciliation'),device:person==='mum'?s.fx.devices.mumPhone:s.fx.devices.samPhone,person:s.fx.people[person].pubkey,signer:null,outboxEndpoints:browserEndpointCodec});closing.push(core);
  const result=await core.openFiniteFactReceive({});expect(result.kind,JSON.stringify(result)).toBe('ready');if(result.kind!=='ready')throw Error(JSON.stringify(result));
  return{s,core,store,keys,locks,ownPrivate,foreignPrivate,childOwn,operation:result.operation};
}
it('issues a local reconciliation factory only on the actual Core finite operation',async()=>{
  const h=await fixture();expect(h.operation).toHaveProperty('reconcile',expect.any(Function));
});

import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { SESSION_COMMIT } from '../session';
import { createFiniteReceiver,type FiniteReceiverDeps } from './finite-receive';
import type { FactReconciliationOperation,FactReconciliationOptions,FactReconciliationResult,FactInventoryResult } from './finite-receive-types';
const nativeAborted=Object.getOwnPropertyDescriptor(AbortSignal.prototype,'aborted')!.get!;
const packed=readFileSync(new URL('../../../../test/negentropy/transcripts.json.gz',import.meta.url)),raw=gunzipSync(packed);
expect(createHash('sha256').update(packed).digest('hex')).toBe('a7bf86e5202f8831f5c3f0d76455ddbc2f17bc9053f52f0133dd0ef773f8194c');
expect(createHash('sha256').update(raw).digest('hex')).toBe('ddd5b7f8a9ef5d8943f25b6392c781d21742764fc1b76a69ce7f0c83c50d3509');
const corpus=JSON.parse(raw.toString())as{revision:string;records:{name:string;exchanges:{query:string;response:string}[]}[]};expect(corpus.revision).toBe('b3687652922785c6f3b6c00684f51c6977965784');
// The pinned full-range empty responder is universal here; no claim that these real fact IDs match its synthetic query.
const emptyReply=()=>fromHex(corpus.records.find(record=>record.name==='empty-server')!.exchanges[0]!.response);
const flush=async()=>{for(let i=0;i<40;i++)await Promise.resolve();};
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(yes=>{resolve=yes;});return{promise,resolve};}
const releaseBodies:(()=>void)[]=[];
afterEach(()=>{for(const release of releaseBodies.splice(0))release();});
async function opened(promise:Promise<FactReconciliationResult>):Promise<FactReconciliationOperation>{const result=await promise;expect(result.kind).toBe('ready');if(result.kind!=='ready')throw Error(JSON.stringify(result));return result.operation;}
async function controlled(){
  const h=await fixture();h.operation.cancel();let hook:(()=>void)|undefined;
  const deps:FiniteReceiverDeps={person:h.s.fx.people.mum.pubkey,device:h.s.fx.devices.mumPhone.pubkey,open:()=>true,writable:()=>true,snapshot:()=>h.core.snapshot(),configsKey:()=> 'actual-fixture-config',keyAccessRevision:()=> 'actual-fixture-access',hasAnyReadableEpoch:()=>false,canReadEpoch:()=>false,
    codec:{...browserEndpointCodec,normalize(storage){hook?.();return browserEndpointCodec.normalize(storage);}},locked:async fn=>fn(),receive:async()=>({admitted:0,dropped:1}),factMetadataPage:(options,guard)=>{guard.assertCurrent();return h.store.factMetadataPage(options);},factMetadataRevision:async guard=>{guard.assertCurrent();return(await h.store.factIdsHeld([])).revision;}};
  const owner=createFiniteReceiver(deps),result=await owner.open({});expect(result.kind).toBe('ready');if(result.kind!=='ready')throw Error(JSON.stringify(result));return{...h,deps,owner,operation:result.operation,setHook(value?:()=>void){hook=value;}};
}
it('runs the local engine over an actual Core cut and observes peer agreement without ingest or networking',async()=>{
  const h=await fixture(),before=await h.operation.inventory();expect(before.kind).toBe('ready');if(before.kind!=='ready')throw Error('fixture');
  const reads=['events','parked','readAll','blob']as const;for(const method of reads)vi.spyOn(h.store,method).mockImplementation(()=>{throw Error('payload read');});
  const session=await opened(h.operation.reconcile());expect(Object.isFrozen(session)).toBe(true);expect(Object.isFrozen(session.scope.filter.authors)).toBe(true);expect(session.scope).toEqual(before.inventory.scope);expect(session.scope.filter).not.toHaveProperty('limit');expect(session.revision).toBe(before.inventory.revision);expect(session.initial[0]).toBe(0x61);expect(session.signal.aborted).toBe(false);
  expect(await h.operation.inventory()).toEqual({kind:'refused',reason:'busy'});expect(await h.operation.reconcile()).toEqual({kind:'refused',reason:'busy'});expect(await h.operation.ingest('')).toMatchObject({kind:'refused',reason:'busy',progress:{attempted:0}});
  const step=session.exchange(emptyReply());expect(step.kind).toBe('finished');if(step.kind==='finished'){expect(step.agreement).toBe('peer-reported');expect([...step.haveIds].sort()).toEqual(before.inventory.points.map(point=>point.id).sort());expect(step.needIds).toEqual([]);}
  await session.settled;expect(session.signal.aborted).toBe(true);expect((await h.operation.inventory()).kind).toBe('ready');
});
it.each([{maxItems:0},{maxItems:16385},{frameBytes:4095},{frameBytes:32769},{maxTurns:65},{maxBytes:4194305},{maxWork:1048577},{extra:true},{points:[]},{scope:{}},null])('refuses invalid local reconciliation options %j before metadata dispatch',async input=>{
  const h=await controlled(),read=vi.spyOn(h.deps,'factMetadataPage');expect(await h.operation.reconcile(input as FactReconciliationOptions)).toEqual({kind:'refused',reason:'invalid-options'});expect(read).not.toHaveBeenCalled();expect((await h.operation.inventory()).kind).toBe('ready');h.owner.close();
});
it('refuses inventory overflow without exposing an initial-frame prefix and preserves ordinary capture',async()=>{
  const h=await fixture(),cut=await h.operation.inventory();expect(cut.kind).toBe('ready');if(cut.kind!=='ready')throw Error('fixture');expect(cut.inventory.points.length).toBeGreaterThan(1);
  expect(await h.operation.reconcile({maxItems:1})).toEqual({kind:'refused',reason:'scope-too-large'});expect(cut.inventory.signal.aborted).toBe(false);expect((await h.operation.inventory()).kind).toBe('ready');
});
it.each([['bytes',{maxBytes:1}],['work',{maxWork:1}]]as const)('reports bounded initial %s computation without a frame or leaked slot',async(reason,options)=>{
  const h=await fixture(),result=await h.operation.reconcile(options);expect(result).toMatchObject({kind:'bounded',reason});expect(result).not.toHaveProperty('operation');expect(result).not.toHaveProperty('initial');expect((await h.operation.inventory()).kind).toBe('ready');
});
it('binds the private metadata generation before option getters and reads no later field after erasure',async()=>{
  const h=await controlled(),read=vi.spyOn(h.deps,'factMetadataPage');let nested:Promise<FactInventoryResult>|undefined,later=0;
  const result=await h.operation.reconcile({get maxItems(){nested=h.operation.inventory();h.owner.retireInventory();return 4096;},get frameBytes(){later++;return 32768;}});
  expect(result).toEqual({kind:'refused',reason:'stale-scope'});expect(await nested).toEqual({kind:'refused',reason:'busy'});expect(later).toBe(0);expect(read).not.toHaveBeenCalled();expect(h.operation.signal.aborted).toBe(false);expect((await h.operation.inventory()).kind).toBe('ready');h.owner.close();
});
it('owns admitted deferred startup across immediate authority cancellation before any capture',async()=>{
  const h=await controlled(),read=vi.spyOn(h.deps,'factMetadataPage'),pending=h.operation.reconcile();h.operation.cancel();const denied=await h.owner.open({});expect(denied).toEqual({kind:'refused',reason:'busy'});expect(await pending).toEqual({kind:'refused',reason:'cancelled'});expect(read).not.toHaveBeenCalled();const next=await h.owner.open({});expect(next.kind).toBe('ready');if(next.kind==='ready')next.operation.cancel();h.owner.close();
});
it.each(['cancel','erasure']as const)('retains the actual queued native-style lock promise after %s and makes no late metadata dispatch',async how=>{
  const h=await controlled(),entered=deferred<void>(),body=deferred<void>(),lock=h.deps.locked;releaseBodies.push(()=>body.resolve());h.deps.locked=async fn=>{entered.resolve();await body.promise;return lock(fn);};const read=vi.spyOn(h.deps,'factMetadataPage');
  const pending=h.operation.reconcile();let settled=false;void pending.then(()=>{settled=true;});await entered.promise;if(how==='cancel')h.operation.cancel();else h.owner.retireInventory();await flush();expect(settled).toBe(false);expect(await h.owner.open({})).toEqual({kind:'refused',reason:'busy'});expect(await h.operation.inventory()).toEqual({kind:'refused',reason:'busy'});expect(read).not.toHaveBeenCalled();body.resolve();expect(await pending).toEqual({kind:'refused',reason:how==='cancel'?'cancelled':'stale-scope'});expect(read).not.toHaveBeenCalled();h.deps.locked=lock;if(how==='cancel'){const next=await h.owner.open({});expect(next.kind).toBe('ready');if(next.kind==='ready')next.operation.cancel();}else{const next=await opened(h.operation.reconcile());next.cancel();await next.settled;}h.owner.close();
});
it('retires before actual Core event-barrier dispatch while keeping inbound authority live',async()=>{
  const h=await fixture(),cut=await h.operation.inventory();expect(cut.kind).toBe('ready');if(cut.kind!=='ready')throw Error('fixture');const victim=cut.inventory.points[0]!.id,session=await opened(h.operation.reconcile()),commit=h.store.commit.bind(h.store);let observed=false;
  vi.spyOn(h.store,'commit').mockImplementation(async write=>{if(write.deleted?.put?.some(row=>row.type==='event')){observed=true;expect(nativeAborted.call(session.signal)).toBe(true);expect(h.operation.signal.aborted).toBe(false);}return commit(write);});
  await h.core[SESSION_COMMIT]({deleted:{put:[{type:'event',id:victim,cause:null,author:null,c:null,at:NOW}]}});expect(observed).toBe(true);await session.settled;expect(session.exchange(emptyReply())).toMatchObject({kind:'refused',reason:'stale-scope'});
  const fresh=await h.operation.inventory();expect(fresh.kind).toBe('ready');if(fresh.kind!=='ready')throw Error('fixture');expect(fresh.inventory.points.some(point=>point.id===victim)).toBe(false);const next=await opened(h.operation.reconcile()),step=next.exchange(emptyReply());expect(step.kind).toBe('finished');if(step.kind==='finished')expect(step.haveIds).not.toContain(victim);await next.settled;
});
it('keeps equal-hex blob barriers outside the event inventory retirement purpose',async()=>{
  const h=await fixture(),cut=await h.operation.inventory();expect(cut.kind).toBe('ready');if(cut.kind!=='ready')throw Error('fixture');const victim=cut.inventory.points[0]!.id,session=await opened(h.operation.reconcile());await h.core[SESSION_COMMIT]({deleted:{put:[{type:'blob',id:victim,cause:null,author:null,c:null,at:NOW}]}});expect(session.signal.aborted).toBe(false);const step=session.exchange(emptyReply());expect(step.kind).toBe('finished');if(step.kind==='finished')expect(step.haveIds).toContain(victim);await session.settled;
});
it('uses private erasure truth and intrinsic own-signal retirement when the public cut abort method throws',async()=>{
  const h=await controlled(),cut=await h.operation.inventory();expect(cut.kind).toBe('ready');if(cut.kind!=='ready')throw Error('fixture');const session=await opened(h.operation.reconcile());vi.spyOn(AbortController.prototype,'abort').mockImplementation(()=>{throw false;});let thrown:unknown;try{h.owner.retireInventory();}catch(cause){thrown=cause;}expect(thrown).toBeUndefined();expect(nativeAborted.call(cut.inventory.signal)).toBe(false);expect(nativeAborted.call(session.signal)).toBe(true);expect(session.exchange(emptyReply())).toMatchObject({kind:'refused',reason:'stale-scope'});await session.settled;vi.restoreAllMocks();h.owner.close();
});
it('reserves exchange invocation before reentrant actual policy callbacks',async()=>{
  const h=await controlled(),session=await opened(h.operation.reconcile());let nested:ReturnType<typeof session.exchange>|undefined,inspected=0;const input=new Proxy(Uint8Array.of(0x61),{getPrototypeOf(target){inspected++;return Reflect.getPrototypeOf(target);}});
  h.setHook(()=>{h.setHook();nested=session.exchange(input);});const step=session.exchange(emptyReply());expect(nested).toMatchObject({kind:'refused',reason:'busy'});expect(inspected).toBe(0);expect(step.kind).toBe('finished');expect(h.operation.signal.aborted).toBe(false);await session.settled;h.owner.close();
});
it('denies engine dispatch after a policy callback cancels the local session',async()=>{
  const h=await controlled(),session=await opened(h.operation.reconcile());let inspected=0;const input=new Proxy(Uint8Array.of(0x61),{getPrototypeOf(target){inspected++;return Reflect.getPrototypeOf(target);}});h.setHook(()=>{h.setHook();session.cancel();});expect(session.exchange(input)).toMatchObject({kind:'refused',reason:'cancelled'});expect(inspected).toBe(0);await session.settled;expect((await h.operation.inventory()).kind).toBe('ready');h.owner.close();
});
it('rechecks actual Core authority after terminal abort callbacks before returning observed IDs',async()=>{
  const h=await fixture(),session=await opened(h.operation.reconcile());let closingCore:Promise<void>|undefined;session.signal.addEventListener('abort',()=>{closingCore=h.core.close();},{once:true});const step=session.exchange(emptyReply());expect(step).toMatchObject({kind:'refused',reason:'closed'});expect(step).not.toHaveProperty('haveIds');expect(step).not.toHaveProperty('needIds');await session.settled;expect(closingCore).toBeDefined();await closingCore;
});
it('makes completed exchange and cancellation inert before all input and provider inspection',async()=>{
  const h=await controlled(),session=await opened(h.operation.reconcile());expect(session.exchange(emptyReply()).kind).toBe('finished');await session.settled;let inspected=0;const input=new Proxy(Uint8Array.of(0x61),{getPrototypeOf(target){inspected++;return Reflect.getPrototypeOf(target);}}),current=vi.spyOn(h.deps,'configsKey');current.mockClear();expect(session.exchange(input)).toMatchObject({kind:'refused',reason:'wrong-state'});session.cancel();expect(inspected).toBe(0);expect(current).not.toHaveBeenCalled();h.owner.close();
});
it.each(['cancel','keys','close']as const)('retires the issued local engine on actual Core %s',async how=>{
  const h=await fixture(),session=await opened(h.operation.reconcile());if(how==='cancel')h.operation.cancel();else if(how==='keys')await h.core.refreshKeys();else await h.core.close();expect(nativeAborted.call(session.signal)).toBe(true);expect(session.exchange(emptyReply()).kind).toBe('refused');await session.settled;
});
it('keeps every actual no-limit ID/time constraint without spending the one-event ingress budget',async()=>{
  const h=await fixture(),chosen=h.s.events.find(event=>event.kind===4460&&event.pubkey===h.s.fx.devices.mumPhone.pubkey)!;h.operation.cancel();const ready=await h.core.openFiniteFactReceive({ids:[chosen.id],since:chosen.created_at,until:chosen.created_at,limit:1});expect(ready.kind).toBe('ready');if(ready.kind!=='ready')throw Error('fixture');const session=await opened(ready.operation.reconcile());expect(session.scope.filter).toMatchObject({ids:[chosen.id],since:chosen.created_at,until:chosen.created_at});expect(session.scope.filter).not.toHaveProperty('limit');const step=session.exchange(emptyReply());expect(step.kind).toBe('finished');if(step.kind==='finished')expect(step.haveIds).toEqual([chosen.id]);await session.settled;
});
it('does not advertise other private IDs even when the actual guardian keyring holds their roots',async()=>{
  const h=await fixture(),session=await opened(h.operation.reconcile()),step=session.exchange(emptyReply());expect(step.kind).toBe('finished');if(step.kind==='finished'){expect(step.haveIds).toContain(h.ownPrivate.id);expect(step.haveIds).not.toContain(h.foreignPrivate.id);}await session.settled;
});
it('keeps actual child local readership despite an accidentally held guardian root',async()=>{
  const h=await fixture('sam'),session=await opened(h.operation.reconcile()),step=session.exchange(emptyReply());expect(step.kind).toBe('finished');if(step.kind==='finished'){expect(step.haveIds).toContain(h.childOwn.id);expect(step.haveIds).not.toContain(h.ownPrivate.id);expect(step.haveIds).not.toContain(h.foreignPrivate.id);}await session.settled;
});
it.each([-1,Number.MAX_SAFE_INTEGER+1])('compares without a held fact timed %d: it is never named, and a relay that holds it is not asked for it on every pass',async time=>{
  const h=await controlled(),read=h.deps.factMetadataPage,odd=h.ownPrivate.id;h.deps.factMetadataPage=async(...args)=>{const page=await read(...args);return{...page,rows:page.rows.map(row=>row.id===odd?{...row,createdAt:time}:row)};};
  for(let pass=0;pass<2;pass++){
    const session=await opened(h.operation.reconcile()),wanted='e4'.repeat(32),frame=encodeFrame([{bound:{time:U64_MAX,prefix:new Uint8Array()},mode:2,ids:[fromHex(odd,32),fromHex(wanted,32)]}],32768),step=session.exchange(frame);
    expect(step.kind).toBe('finished');if(step.kind==='finished'){expect(step.haveIds.length).toBeGreaterThan(0);expect(step.haveIds).not.toContain(odd);expect(step.needIds).toEqual([wanted]);expect(step.progress.need).toBe(1);}await session.settled;
  }
  h.owner.close();
});
it('reads no later option after an actual authority-cancelling option getter',async()=>{
  const h=await controlled(),read=vi.spyOn(h.deps,'factMetadataPage');let later=0;const result=await h.operation.reconcile({get maxItems(){h.operation.cancel();return 4096;},get frameBytes(){later++;return 32768;}});expect(result).toEqual({kind:'refused',reason:'cancelled'});expect(later).toBe(0);expect(read).not.toHaveBeenCalled();h.owner.close();
});
it('refuses an already cancelled actual operation without option or provider lookup',async()=>{
  const h=await controlled();h.operation.cancel();let reads=0;const current=vi.spyOn(h.deps,'configsKey');current.mockClear();expect(await h.operation.reconcile({get maxItems(){reads++;return 4096;}})).toEqual({kind:'refused',reason:'cancelled'});expect(reads).toBe(0);expect(current).not.toHaveBeenCalled();h.owner.close();
});
it('uses intrinsic frame bytes rather than caller byteLength, iterator or slice providers',async()=>{
  const h=await fixture(),session=await opened(h.operation.reconcile()),frame=emptyReply();let reads=0;Object.defineProperty(frame,'byteLength',{get(){reads++;throw false;}});frame.slice=()=>{reads++;throw false;};frame[Symbol.iterator]=()=>{reads++;throw false;};expect(session.exchange(frame).kind).toBe('finished');expect(reads).toBe(0);await session.settled;
});
it('does not return engine observations after an input prototype trap cancels actual authority',async()=>{
  const h=await fixture(),session=await opened(h.operation.reconcile());let inspected=0;const frame=new Proxy(emptyReply(),{getPrototypeOf(target){inspected++;h.operation.cancel();return Reflect.getPrototypeOf(target);}});const step=session.exchange(frame);expect(inspected).toBe(1);expect(step).toMatchObject({kind:'refused',reason:'cancelled'});expect(step).not.toHaveProperty('haveIds');expect(step).not.toHaveProperty('needIds');await session.settled;
});
it('ends only the local engine on malformed peer bytes and permits a fresh explicit local intent',async()=>{
  const h=await fixture(),session=await opened(h.operation.reconcile());expect(session.exchange(Uint8Array.of(0x60))).toMatchObject({kind:'refused',reason:'invalid-frame'});await session.settled;expect(h.operation.signal.aborted).toBe(false);const next=await opened(h.operation.reconcile());expect(next.exchange(emptyReply()).kind).toBe('finished');await next.settled;
});

it('checks changed actual policy before inspecting a peer input',async()=>{
  const h=await controlled(),session=await opened(h.operation.reconcile());let inspected=0;const input=new Proxy(Uint8Array.of(0x61),{getPrototypeOf(target){inspected++;return Reflect.getPrototypeOf(target);}});h.deps.configsKey=()=> 'changed';expect(session.exchange(input)).toMatchObject({kind:'refused',reason:'stale-scope'});expect(inspected).toBe(0);await session.settled;h.owner.close();
});

it('captures each caller option once and does not consult it during exchange or retirement',async()=>{
  const h=await fixture();let reads=0;const input={get maxItems(){reads++;return 4096;}};const session=await opened(h.operation.reconcile(input));expect(reads).toBe(1);Object.defineProperty(input,'maxItems',{get(){reads++;throw false;}});expect(session.exchange(emptyReply()).kind).toBe('finished');await session.settled;session.cancel();expect(reads).toBe(1);
});

import { encodeFrame,U64_MAX } from './negentropy/codec';
it('preserves an untrusted peer need candidate even when unreadable private ciphertext is held locally',async()=>{
  const h=await fixture();expect((await h.store.factIdsHeld([h.foreignPrivate.id])).ids.has(h.foreignPrivate.id)).toBe(true);const session=await opened(h.operation.reconcile()),membership=vi.spyOn(h.store,'factIdsHeld');membership.mockClear();const frame=encodeFrame([{bound:{time:U64_MAX,prefix:new Uint8Array()},mode:2,ids:[fromHex(h.foreignPrivate.id,32)]}],32768);const step=session.exchange(frame);expect(step.kind).toBe('finished');if(step.kind==='finished'){expect(step.haveIds).not.toContain(h.foreignPrivate.id);expect(step.needIds).toEqual([h.foreignPrivate.id]);}expect(membership).not.toHaveBeenCalled();await session.settled;
});

// Spec 05 §6 (M4 task 12c): an ingress operation holds the Core's one finite receive only while it ingests; a comparison parks it while it waits on the network.
const liveEntry=(h:Awaited<ReturnType<typeof fixture>>,item:string)=>h.s.fact('dadPhone','dad','family',{type:'entry',item,op:'create',set:{date:'2026-01-01',mode:'write',text:'Arrived live'}});
async function ingestLive(core:Fathom,wire:string){const other=await core.openFiniteFactReceive({});expect(other.kind).toBe('ready');if(other.kind!=='ready')throw Error(JSON.stringify(other));try{return await other.operation.ingest(wire);}finally{other.operation.cancel();}}
it('a parked comparison frees the finite receive for live ingest, and its agreement is for the snapshot it captured',async()=>{
  const h=await fixture(),cut=await h.operation.inventory();expect(cut.kind).toBe('ready');if(cut.kind!=='ready')throw Error('fixture');
  const session=await opened(h.operation.reconcile());
  expect(await h.core.openFiniteFactReceive({})).toEqual({kind:'refused',reason:'busy'});
  expect(h.operation.park()).toBe(true);expect(h.operation.park()).toBe(false);
  // Nothing ingests, captures or selects while parked; resume is refused while another holds the slot.
  expect(await h.operation.ingest('')).toMatchObject({kind:'refused',reason:'busy',progress:{attempted:0}});expect(await h.operation.inventory()).toEqual({kind:'refused',reason:'busy'});expect(await h.operation.select(['ab'.repeat(32)])).toEqual({kind:'refused',reason:'busy'});
  const arrived=liveEntry(h,'c1'.repeat(16)),other=await h.core.openFiniteFactReceive({});expect(other.kind).toBe('ready');if(other.kind!=='ready')throw Error('fixture');
  expect(await h.operation.resume()).toEqual({kind:'refused',reason:'busy'});
  expect(await other.operation.ingest(wireJson(arrived))).toMatchObject({kind:'processed',admitted:1,scope:'live'});other.operation.cancel();
  expect(h.core.snapshot()!.model.acceptedFactIds.has(arrived.id)).toBe(true);
  // The engine still exchanges while parked, over the captured cut: the live arrival is extra, never missing.
  expect(session.signal.aborted).toBe(false);expect(h.operation.signal.aborted).toBe(false);const step=session.exchange(emptyReply());expect(step.kind).toBe('finished');
  if(step.kind==='finished'){expect([...step.haveIds].sort()).toEqual(cut.inventory.points.map(point=>point.id).sort());expect(step.haveIds).not.toContain(arrived.id);expect(step.needIds).toEqual([]);}
  await session.settled;
  expect(await h.operation.resume()).toEqual({kind:'ready'});
  const fresh=await h.operation.inventory();expect(fresh.kind).toBe('ready');if(fresh.kind==='ready')expect(fresh.inventory.points.map(point=>point.id)).toContain(arrived.id);
  expect(await h.core.openFiniteFactReceive({})).toEqual({kind:'refused',reason:'busy'});h.operation.cancel();
});
it('a parked operation keeps its budget and its selection, and a candidate that arrived live meanwhile is dropped as already held',async()=>{
  const h=await fixture(),session=await opened(h.operation.reconcile());const step=session.exchange(emptyReply());expect(step.kind).toBe('finished');await session.settled;
  const arrived=liveEntry(h,'c2'.repeat(16)),missing=liveEntry(h,'c3'.repeat(16));
  const selection=await h.operation.select([arrived.id,missing.id]);expect(selection.kind).toBe('ready');if(selection.kind!=='ready')throw Error('fixture');
  expect(h.operation.park()).toBe(true);
  expect(await selection.operation.ingest(wireJson(missing))).toMatchObject({kind:'refused',reason:'busy',progress:{attempted:0}});
  expect(await ingestLive(h.core,wireJson(arrived))).toMatchObject({kind:'processed',admitted:1});
  expect(await h.operation.resume()).toEqual({kind:'ready'});
  expect(await selection.operation.ingest(wireJson(arrived))).toMatchObject({kind:'processed',admitted:0,dropped:1,scope:'live',progress:{attempted:1}});
  expect(h.operation.park()).toBe(true);expect(await h.operation.resume()).toEqual({kind:'ready'});
  expect(await selection.operation.ingest(wireJson(missing))).toMatchObject({kind:'processed',admitted:1,scope:'live',progress:{attempted:2,admitted:1,dropped:1}});
  expect(h.core.snapshot()!.model.acceptedFactIds.has(missing.id)).toBe(true);selection.operation.cancel();await selection.operation.settled;h.operation.cancel();
});
it('event erasure retires a parked fence, and a policy change or cancellation stops a parked operation and frees the parked slot',async()=>{
  const h=await fixture(),cut=await h.operation.inventory();expect(cut.kind).toBe('ready');if(cut.kind!=='ready')throw Error('fixture');
  const victim=cut.inventory.points[0]!.id,session=await opened(h.operation.reconcile());expect(h.operation.park()).toBe(true);
  await h.core[SESSION_COMMIT]({deleted:{put:[{type:'event',id:victim,cause:null,author:null,c:null,at:NOW}]}});
  expect(nativeAborted.call(session.signal)).toBe(true);expect(session.exchange(emptyReply())).toMatchObject({kind:'refused',reason:'stale-scope'});await session.settled;
  expect(await h.operation.resume()).toEqual({kind:'ready'});expect(await h.operation.select([victim])).toEqual({kind:'refused',reason:'stale-scope'});
  expect(h.operation.park()).toBe(true);h.operation.cancel();expect(await h.operation.resume()).toEqual({kind:'refused',reason:'cancelled'});
  const c=await controlled();expect(c.operation.park()).toBe(true);
  const next=await c.owner.open({});expect(next.kind).toBe('ready');if(next.kind!=='ready')throw Error('fixture');expect(next.operation.park()).toBe(false);next.operation.cancel();
  c.deps.configsKey=()=> 'changed-config';c.owner.revalidate();expect(c.operation.signal.aborted).toBe(true);expect(await c.operation.resume()).toMatchObject({kind:'refused',reason:'stale-scope'});
  const third=await c.owner.open({});expect(third.kind).toBe('ready');if(third.kind!=='ready')throw Error('fixture');expect(third.operation.park()).toBe(true);c.owner.close();expect(await third.operation.resume()).toEqual({kind:'refused',reason:'closed'});
});
