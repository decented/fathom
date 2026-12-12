import { finalizeEvent,getPublicKey } from 'nostr-tools/pure';
import { wireJson } from '../../../src/lib/core/events/wire';
import { createNegentropyClient } from '../../../src/lib/core/sync/negentropy/client';
import { createBrowserSyncPool } from '../../../src/lib/platform/browser/sync-transport';
import type { BoundNegentropySummary } from '../../../src/lib/platform/browser/finite-negentropy-binding';
import type { NegentropyExchangeReply } from '../../../src/lib/platform/browser/finite-negentropy-types';
export interface NegentropyNativeConfig {endpoint:string;mode:'complete'|'exchange-held'|'auth-held';points:{createdAt:number;id:string}[];frameBytes:number}
export interface NegentropyNativeReport {
  mode:NegentropyNativeConfig['mode'];pubkey:string;workerCreated:number;workerTerminated:number;messages:string[];protocols:number[];
  rawSecretInIpc:boolean;structuredInventoryInIpc:boolean;authEntered:number;authSigned:number;exchangeEntered:number;engineSteps:number;
  queued:boolean;writerReleased:boolean;readerEntered:boolean;callbackReturned:boolean;result:BoundNegentropySummary|null;settled:boolean;settlementError:string|null;
  busy:BoundNegentropySummary|null;have:string[];need:string[];policyViolations:string[];CoreAuthority:false;NodeAuthBridge:false;
}
export interface NegentropyNativeFixture {report():NegentropyNativeReport;cancelAndRetire():Promise<void>;probeBusy():Promise<void>;release():Promise<void>;close():Promise<void>}
export async function createNegentropyNativeFixture(config:NegentropyNativeConfig):Promise<NegentropyNativeFixture>{
  // Synthetic fixture metadata and a page-only device key, never a Core authority claim.
  const secret=crypto.getRandomValues(new Uint8Array(32)),pubkey=getPublicKey(secret),secretHex=Array.from(secret,byte=>byte.toString(16).padStart(2,'0')).join('');
  const state:NegentropyNativeReport={mode:config.mode,pubkey,workerCreated:0,workerTerminated:0,messages:[],protocols:[],rawSecretInIpc:false,structuredInventoryInIpc:false,authEntered:0,authSigned:0,exchangeEntered:0,engineSteps:0,queued:false,writerReleased:false,readerEntered:false,callbackReturned:false,result:null,settled:false,settlementError:null,busy:null,have:[],need:[],policyViolations:[],CoreAuthority:false,NodeAuthBridge:false};
  const NativeWorker=globalThis.Worker;
  class ObservedWorker extends NativeWorker{
    constructor(url:string|URL,options?:WorkerOptions){super(url,options);state.workerCreated++;}
    override postMessage(message:unknown,options?:Transferable[]|StructuredSerializeOptions):void{
      const wire=JSON.stringify(message);if(wire.includes(secretHex))state.rawSecretInIpc=true;
      if(wire.includes('"points"'))state.structuredInventoryInIpc=true;
      if(typeof message==='object'&&message!==null){const m=message as {type?:unknown;scope?:{protocol?:unknown}};if(typeof m.type==='string')state.messages.push(m.type);if(typeof m.scope?.protocol==='number')state.protocols.push(m.scope.protocol);}
      if(Array.isArray(options))super.postMessage(message,options);else super.postMessage(message,options);
    }
    override terminate():void{super.terminate();state.workerTerminated++;}
  }
  globalThis.Worker=ObservedWorker;
  const onPolicy=(event:SecurityPolicyViolationEvent):void=>{state.policyViolations.push(event.effectiveDirective+':'+event.blockedURI);};addEventListener('securitypolicyviolation',onPolicy);
  const opened=createNegentropyClient(config.points,{maxItems:16384,frameBytes:config.frameBytes});if(opened.kind!=='ready')throw Error('Fixture engine refused');const first=opened.client.start();if(first.kind!=='continue')throw Error('Fixture engine did not start');
  const have=new Set(first.haveIds),need=new Set(first.needIds),controller=new AbortController(),lock='fathom-native-neg-host-work';
  let releaseWriter=():void=>{},writer:Promise<void>=Promise.resolve();
  if(config.mode!=='complete'){
    let acquired!:()=>void;const ready=new Promise<void>(yes=>{acquired=yes;}),held=new Promise<void>(yes=>{releaseWriter=yes;});
    writer=navigator.locks.request(lock,{mode:'exclusive'},async()=>{acquired();await held;});await ready;
  }
  const exchange=async(frame:Uint8Array,signal:AbortSignal):Promise<NegentropyExchangeReply>=>{
    state.exchangeEntered++;
    const step=():NegentropyExchangeReply=>{
      if(signal.aborted){state.callbackReturned=true;return{kind:'unavailable'};}
      state.engineSteps++;const value=opened.client.receive(frame);
      if(value.kind==='finished'||value.kind==='continue'){for(const id of value.haveIds)have.add(id);for(const id of value.needIds)need.add(id);}
      state.have=[...have].sort();state.need=[...need].sort();state.callbackReturned=true;
      return value.kind==='continue'?{kind:'continue',frame:value.frame}:value.kind==='finished'?{kind:'finished'}:value.kind==='bounded'?{kind:'bounded'}:{kind:'invalid'};
    };
    if(config.mode==='exchange-held'){state.queued=true;return navigator.locks.request(lock,{mode:'exclusive'},()=>{state.readerEntered=true;return step();});}
    return step();
  };
  const transport=createBrowserSyncPool().attach({
    clock:{nowSeconds:()=>Math.floor(Date.now()/1000)},timers:{schedule(ms,fn){const timer=setTimeout(fn,ms);return()=>clearTimeout(timer);}},active:()=>true,
    configuration:()=>({mode:2,revision:'native-neg-fixture-record',relays:[{id:config.endpoint,url:config.endpoint,aliases:[config.endpoint]}],media:[],invalid:[]}),
    async authenticate(request,signal){
      state.authEntered++;
      const sign=()=>{if(signal.aborted){state.callbackReturned=true;return{kind:'unavailable' as const,reason:'cancelled' as const};}const event=finalizeEvent({kind:22242,content:'',created_at:Math.floor(Date.now()/1000),tags:[['relay',request.endpoint],['challenge',request.challenge]]},secret);state.authSigned++;state.callbackReturned=true;return{kind:'signed' as const,eventId:event.id,eventWire:wireJson(event)};};
      if(config.mode==='auth-held'){state.queued=true;return navigator.locks.request(lock,{mode:'exclusive'},()=>{state.readerEntered=true;return sign();});}
      return sign();
    },
  });
  const operation=transport.negentropy({endpoint:config.endpoint,filter:{kinds:[4460],authors:['aa'.repeat(32)],'#v':['bb'.repeat(16)]}},first.frame,{exchange},controller.signal);
  void operation.result.then(value=>{state.result=value;});void operation.settled.then(()=>{state.settled=true;},cause=>{state.settlementError=String(cause);});
  async function release():Promise<void>{if(!state.writerReleased){state.writerReleased=true;releaseWriter();}await writer;}
  return{
    report:()=>structuredClone(state),
    async cancelAndRetire(){controller.abort();transport.pause();},
    async probeBusy(){const denied=transport.negentropy({endpoint:config.endpoint,filter:{kinds:[4460],authors:['aa'.repeat(32)],'#v':['bb'.repeat(16)]}},Uint8Array.of(0x61),{exchange},new AbortController().signal);state.busy=await denied.result;},
    release,
    async close(){controller.abort();await release();await operation.settled.catch(()=>{});await transport.close();opened.client.cancel();secret.fill(0);globalThis.Worker=NativeWorker;removeEventListener('securitypolicyviolation',onPolicy);},
  };
}
