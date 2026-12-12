import { captureNegentropyFrame, captureNegentropyScope } from './finite-negentropy-parser';
import { startFiniteNegentropy } from './finite-negentropy';
import type { DeviceAuthResult, RelayTimers } from '../../core/sync/relay-protocol';
import type { FiniteNegentropyOperation, NegentropyExchangeReply, NegentropyQueryScope, NegentropyQueryStop, NegentropyQuerySummary } from './finite-negentropy-types';
export type BoundNegentropySummary = Omit<NegentropyQuerySummary,'stop'> & { readonly stop: NegentropyQueryStop|{kind:'unavailable';reason:'busy'} };
export interface BoundNegentropyOperation { readonly result: Promise<BoundNegentropySummary>; readonly settled: Promise<void>; cancel(reason?:'cancelled'|'closed'):void }
export interface NegentropyBindingEvents { receive(raw:unknown):void; fail(code:'connection'|'timeout'|'protocol'):void; cancel(reason?:'cancelled'|'closed'):void; retire():void }
/** Private adapter to the existing pool; never a second socket pool or Core authority. */
export interface NegentropyPoolConnection {
  readonly ready:boolean; readonly challenge?:string;
  active():boolean; connect(signal:AbortSignal,current:()=>boolean):Promise<void>; connected():void;
  sendWire(frame:string,signal:AbortSignal,current:()=>boolean):void;
  retired():Promise<void>; close():void;
}
export interface NegentropyBindingPorts {
  acquire(endpoint:string,events:NegentropyBindingEvents):NegentropyPoolConnection|null;
  /** Trusted pool bookkeeping only, with no external callbacks. */
  release():void;
  poison(cause:unknown):void; active():boolean; nextSubscription():string;
  monotonicNowMs():number; nowSeconds(current:()=>boolean):number; timers:RelayTimers;
  authenticate(request:{endpoint:string;challenge:string},signal:AbortSignal,current:()=>boolean):Promise<DeviceAuthResult>;
  /** Spec 05 §6 identity connection: never authenticates; an AUTH demand ends the comparison as `unavailable: auth-unavailable`. */
  identity?:boolean;
}
const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype,'aborted')!.get!;
const addListener=EventTarget.prototype.addEventListener, removeListener=EventTarget.prototype.removeEventListener;
export function unavailableNegentropy(reason:'busy'|'closed'):BoundNegentropyOperation {
  return {result:Promise.resolve({stop:{kind:'unavailable',reason},sentFrames:0,receivedFrames:0,binaryBytes:0}),settled:Promise.resolve(),cancel(){}};
}
/** Owns one reserved query lane through actual construction/connect/leaf/native work. */
export function startBoundNegentropy(source:NegentropyQueryScope,initial:Uint8Array,callbacks:{exchange(frame:Uint8Array,signal:AbortSignal):Promise<NegentropyExchangeReply>},ports:NegentropyBindingPorts,signal:AbortSignal):BoundNegentropyOperation {
  let answer!:(value:BoundNegentropySummary)=>void,done!:()=>void,reject!:(cause:unknown)=>void;
  const result=new Promise<BoundNegentropySummary>(yes=>{answer=yes;}),settled=new Promise<void>((yes,no)=>{done=yes;reject=no;});void settled.catch(()=>{});
  const cancellation=new AbortController();
  let query=captureNegentropyScope(source),first=captureNegentropyFrame(initial),exchange:typeof callbacks.exchange|null=null;
  let started=false,terminal=false,stop=false,cleanupDone=false,pending=0,invoking=0,acquiring=false,failed=false,failure:unknown,poisoned=false;
  let lease:NegentropyPoolConnection|null=null,leaf:FiniteNegentropyOperation|null=null;
  let off:(()=>void)|null=null,overall:(()=>void)|null=null,opening:(()=>void)|null=null;
  let deadline=Infinity,previous=-Infinity,retirement:Promise<void>|null=null,resolveRetirement!:()=>void,rejectRetirement!:(cause:unknown)=>void,retiring=false;
  const early:string[]=[];
  try { if(query&&first&&!aborted.call(signal))exchange=callbacks.exchange; } catch { query=null; }
  const summary=(reason:NegentropyQueryStop):BoundNegentropySummary=>({stop:reason,sentFrames:0,receivedFrames:0,binaryBytes:0});
  function complete():void {
    if(terminal||!started||!stop||!cleanupDone||pending||invoking||acquiring||retirement&&!retiring)return;
    terminal=true;
    if(failed)reject(failure);else{ports.release();done();}
  }
  function invoke(run:()=>void):void {invoking++;try{run();}finally{invoking--;complete();}}
  function raw<T>(run:()=>PromiseLike<T>|T,yes:(value:T)=>void,no:(cause:unknown)=>void):void {
    pending++;let promise:Promise<T>;try{promise=Promise.resolve(run());}catch(cause){remember(cause);promise=Promise.reject(cause);}
    void promise.then(yes,no).catch(cause=>{remember(cause);finish(summary({kind:'error',code:'protocol'}));}).finally(()=>{pending--;complete();});
  }
  function poison():void {if(poisoned||!failed||!stop)return;poisoned=true;try{ports.poison(failure);}catch{/* Original exact cause stays authoritative. */}}
  function remember(cause:unknown):void {if(!failed){failed=true;failure=cause;}if(!stop)finish(summary({kind:'error',code:'protocol'}));else{poison();retire();}}
  function cleanup(run:()=>void):void {try{run();}catch(cause){remember(cause);}}
  function ensureRetirement():void {
    if(!retirement||retiring||!stop||acquiring)return;
    retiring=true;
    if(!lease){resolveRetirement();return;}
    const current=lease;
    raw(()=>{
      let actual:Promise<void>;
      try{actual=current.retired();if(!actual||typeof actual.then!=='function')throw Error('Missing actual pooled NEG retirement');}
      finally{cleanup(()=>current.close());}
      return actual;
    },()=>{resolveRetirement();},cause=>{remember(cause);rejectRetirement(cause);});
  }
  function retire():Promise<void> {
    if(!retirement){retirement=new Promise<void>((yes,no)=>{resolveRetirement=yes;rejectRetirement=no;});void retirement.catch(()=>{});}
    ensureRetirement();return retirement;
  }
  function clearTimer(which:'overall'|'opening'):void {const remove=which==='overall'?overall:opening;if(which==='overall')overall=null;else opening=null;if(remove)cleanup(remove);}
  function finish(value:BoundNegentropySummary):void {
    if(stop)return;stop=true;answer(value);early.length=0;
    cleanup(()=>cancellation.abort());clearTimer('overall');clearTimer('opening');const remove=off;off=null;if(remove)cleanup(remove);
    query=null;first=null;exchange=null;
    if(!leaf&&lease)retire();if(failed){poison();retire();}ensureRetirement();cleanupDone=true;complete();
  }
  function cancel(reason:'cancelled'|'closed'='cancelled'):void {invoke(()=>{
    if(terminal)return;
    if(leaf)leaf.cancel(reason);else finish(summary({kind:'unavailable',reason}));
    if(lease&&!lease.active())retire();
  });}
  function fail(code:'connection'|'timeout'|'protocol'):void {invoke(()=>{
    if(terminal)return;
    if(leaf)leaf.fail(code);else{finish(summary({kind:'error',code}));retire();}
  });}
  const abort=():void=>cancel();
  function current():boolean {
    if(stop||terminal)return false;
    if(aborted.call(signal)){cancel();return false;}
    const active=ports.active;if(stop)return false;const valid=active.call(undefined);if(stop)return false;
    if(!valid||lease&&!lease.active()){cancel('closed');return false;}
    return !stop;
  }
  function mono():number {
    const method=ports.monotonicNowMs;if(!current())return previous;
    const now=method.call(undefined);if(!current())return previous;
    if(!Number.isFinite(now)||now<0||now<previous||now>Number.MAX_SAFE_INTEGER-90000)throw Error('Invalid pooled NEG monotonic clock');
    previous=now;return now;
  }
  function live():boolean {
    try{
      if(!current())return false;const now=mono();if(!current())return false;
      if(now>=deadline){fail('timeout');return false;}
      return !stop;
    }catch{if(!stop)fail('protocol');return false;}
  }
  function timer(until:number,callback:()=>void,which:'overall'|'opening'):void {
    try{
      const timers=ports.timers;if(!live())return;const schedule=timers.schedule;if(!live())return;const now=mono();if(stop)return;
      if(now>=until){callback();return;}
      const remove=schedule.call(timers,until-now,()=>invoke(callback));if(typeof remove!=='function')throw Error('Invalid pooled NEG timer cleanup');
      if(stop)cleanup(remove);else if(which==='overall')overall=remove;else opening=remove;
    }catch(cause){remember(cause);if(!stop)fail('protocol');}
  }
  function receive(input:unknown):void {invoke(()=>{
    if(stop||terminal)return;
    if(leaf){leaf.receive(input);return;}
    if(typeof input!=='string'||input.length>73728||early.length>=8){fail('protocol');return;}
    early.push(input);
  });}
  function begin():void {
    if(!live()||!lease)return;clearTimer('opening');if(!live())return;
    const current=lease,ownedExchange=exchange!;
    leaf=startFiniteNegentropy(query!,first!,{
      exchange(frame,scope){if(!live())return Promise.resolve({kind:'unavailable'});return ownedExchange.call(undefined,frame,scope);},
      active:live,sendWire:(frame,scope)=>current.sendWire(frame,scope,frame.startsWith('["NEG-CLOSE",')?()=>true:live),retire,
      authenticate(request,scope){const method=ports.authenticate;if(!live())return Promise.resolve({kind:'unavailable',reason:'cancelled'});return method.call(undefined,request,scope,live);},
      nextSubscription(){const method=ports.nextSubscription;if(!live())return '';return method.call(undefined);},
      monotonicNowMs:mono,nowSeconds:()=>{const method=ports.nowSeconds;if(!live())return NaN;return method.call(undefined,live);},get timers(){return ports.timers;},
      ...(ports.identity===true?{identity:true}:{}),
    },cancellation.signal);
    const operation=leaf;
    raw(()=>operation.result,finish,cause=>{remember(cause);finish(summary({kind:'error',code:'protocol'}));});
    raw(()=>operation.settled,()=>{if(operation.requiresRetirement||!current.active())retire();},cause=>{remember(cause);if(!stop)finish(summary({kind:'error',code:'protocol'}));});
    if(!live()){operation.cancel();return;}
    raw(()=>Promise.resolve(),()=>{if(current.challenge)operation.receive(current.challenge);for(const frame of early.splice(0))operation.receive(frame);},cause=>{remember(cause);});
  }
  void Promise.resolve().then(()=>invoke(()=>{
    started=true;if(stop){complete();return;}
    try{
      if(aborted.call(signal)){cancel();return;}
      if(!query||!first||typeof exchange!=='function'){finish(summary({kind:'error',code:'protocol'}));return;}
      addListener.call(signal,'abort',abort,{once:true});off=()=>removeListener.call(signal,'abort',abort);if(!live())return;
      deadline=mono()+90000;if(!live())return;timer(deadline,()=>fail('timeout'),'overall');if(!live())return;
      acquiring=true;
      try{const acquire=ports.acquire;if(!live())return;lease=acquire.call(undefined,query!.endpoint,{receive,fail,cancel,retire:()=>invoke(()=>{if(!terminal)retire();})});}
      finally{acquiring=false;ensureRetirement();}
      if(stop){if(lease)retire();return;}
      if(!lease){finish({...summary({kind:'unavailable',reason:'closed'}),stop:{kind:'unavailable',reason:'busy'}});return;}
      if(!live())return;
      if(lease.ready){begin();return;}
      timer(Math.min(deadline,mono()+10000),()=>fail('timeout'),'opening');if(!live())return;
      const current=lease;
      raw(()=>current.connect(cancellation.signal,live),()=>{if(live()){current.connected();if(live())begin();}},cause=>{if(!stop)fail('connection');void cause;});
    }catch(cause){remember(cause);if(!stop)fail('connection');}
  }));
  return {result,settled,cancel};
}
