import type { BoundNegentropyOperation,BoundNegentropySummary } from './finite-negentropy-binding';
import { isIdentityWrapScope,type NegentropyExchangeReply,type NegentropyQueryScope } from './finite-negentropy-types';
import { captureNegentropyFrame,captureNegentropyScope,negentropyHex } from './finite-negentropy-parser';
import { decodeNegentropyHex,type HostNegentropyMessage,type WorkerNegentropyMessage,type NegentropyWireReply } from './sync-worker-negentropy-protocol';
import type { HostSyncMessage } from './sync-worker-protocol';
import { sameWorkerScope,type WorkerScope } from './sync-worker-scope';
import type { RelayAuthResult } from '../../core/sync/device-auth';
import type { Timers } from '../../app/runtime-ports';
import type { OutboxConfiguration } from '../../core/sync/outbox';
import { SyncWorkerRetirementError } from './sync-worker-retirement';
type Configuration=Pick<OutboxConfiguration,'revision'|'relays'>&Partial<Pick<OutboxConfiguration,'invalid'>>;
export interface NegentropyHostPorts<W extends {scope:WorkerScope}> {
  closed():boolean;generation():number;configuration():Configuration|null;
  canAdmit(endpoint:string):boolean;current(worker:W|null,generation:number,revision:string):boolean;
  start():Promise<W>;post(worker:W,message:HostSyncMessage):void;
  /** The shared Worker still runs: a cancel may be posted even when this view's job is no longer current. */
  alive(worker:W):boolean;
  pause():void;poison():void;nativeRetirementKnown():boolean;request():string;
  authenticate(request:{endpoint:string;challenge:string},signal:AbortSignal):Promise<RelayAuthResult>;
  timers:Timers;
}
interface Job<W> {
  request:string;endpoint:string;generation:number;revision:string;owner:W|null;starting:boolean;
  query:NegentropyQueryScope|null;initial:string|null;exchange:((frame:Uint8Array,signal:AbortSignal)=>Promise<NegentropyExchangeReply>)|null;
  caller:AbortSignal;controller:AbortController;summary:BoundNegentropySummary|null;done:boolean;finalizing:boolean;invoking:number;
  pending:Set<Promise<unknown>>;credit:Promise<unknown>|null;sequence:number;authIds:Set<string>;latestAuth:string|null;authController:AbortController|null;
  retired:boolean;nativeUncertain:boolean;failed:boolean;failure:unknown;
  /** The Worker's own result, not answered until its Worker has retired: one that fails to is an unfinished comparison, whatever it said (spec 05 §6). */
  unanswered:boolean;
  /** Spec 05 §6: the identity's gift wraps on the unauthenticated identity connection; never authenticated. */
  identity:boolean;
  removeAbort:(()=>void)|null;removeOverall:(()=>void)|null;removeGrace:(()=>void)|null;
  answer(value:BoundNegentropySummary):void;resolve():void;reject(cause:unknown):void;
}
export interface NegentropyHostLane<W extends {scope:WorkerScope}> {
  /** `identity` (spec 05 §6): the identity's gift-wrap scope on the identity connection (`identity-neg-start`); the scope must match the role. */
  start(scope:NegentropyQueryScope,initial:Uint8Array,callbacks:{exchange(frame:Uint8Array,signal:AbortSignal):Promise<NegentropyExchangeReply>},signal:AbortSignal,identity?:boolean):BoundNegentropyOperation;
  receive(worker:W,message:WorkerNegentropyMessage):void;
  paused(worker:W|null,retirementKnown:boolean,stop:BoundNegentropySummary['stop']):void;
  failure(cause:unknown):void;active():boolean;readonly busy:boolean;readonly admitting:boolean;readonly endpoint:string|null;
  /** View-scoped cancellation inside the still-running shared Worker. */
  cancelCurrent():void;
  /** Cancels a job whose view configuration is no longer current. */
  check():void;
}
const nativeAborted=Object.getOwnPropertyDescriptor(AbortSignal.prototype,'aborted')!.get!;
const addListener=EventTarget.prototype.addEventListener,removeListener=EventTarget.prototype.removeEventListener;
const empty=(stop:BoundNegentropySummary['stop']):BoundNegentropySummary=>Object.freeze({stop:Object.freeze(stop),sentFrames:0,receivedFrames:0,binaryBytes:0});
/** One host-owned lane. Native Worker termination never substitutes for host callback drainage. A late Worker settlement
 * abandons only this NEG (the Worker keeps retiring its socket); it never terminates the Worker shared by other views. */
export function createNegentropyHostLane<W extends {scope:WorkerScope}>(ports:NegentropyHostPorts<W>):NegentropyHostLane<W> {
  let job:Job<W>|null=null,admitting=false;
  function invoke(current:Job<W>,run:()=>void):void {current.invoking++;try{run();}finally{current.invoking--;finish(current);}}
  function cleanup(current:Job<W>,run:()=>void):void {try{run();}catch(cause){failure(current,cause);}}
  function clear(current:Job<W>,key:'removeAbort'|'removeOverall'|'removeGrace'):void {const off=current[key];current[key]=null;if(off)cleanup(current,off);}
  function finish(current:Job<W>):void {
    if(current.done||current.finalizing||!current.summary||current.starting||current.pending.size||current.invoking||!current.retired&&!(current.failed&&current.nativeUncertain))return;
    current.finalizing=true;current.invoking++;
    clear(current,'removeAbort');clear(current,'removeOverall');clear(current,'removeGrace');
    const auth=current.authController;current.authController=null;current.latestAuth=null;
    cleanup(current,()=>current.controller.abort());if(auth)cleanup(current,()=>auth.abort());
    current.exchange=null;current.query=null;current.initial=null;current.authIds.clear();current.owner=null;
    current.invoking--;current.finalizing=false;
    if(current.starting||current.pending.size||!current.retired&&!(current.failed&&current.nativeUncertain))return;
    current.done=true;if(!current.failed&&job===current)job=null;
    if(current.unanswered){current.unanswered=false;current.answer(current.summary!);}
    if(current.failed)current.reject(current.failure);else current.resolve();
  }
  function failure(current:Job<W>,cause:unknown):void {
    if(current.done)return;
    if(!current.failed){current.failed=true;current.failure=cause;}
    terminal(current,empty({kind:'error',code:'protocol'}));
    try{ports.poison();}catch{/* First exact owned cause remains authoritative. */}
    if(!ports.nativeRetirementKnown())current.nativeUncertain=true;
    finish(current);
  }
  function track<T>(current:Job<W>,run:()=>T|PromiseLike<T>,yes:(value:T)=>void,no:(cause:unknown)=>void):Promise<unknown> {
    let resolve!:(value:T|PromiseLike<T>)=>void,reject!:(cause:unknown)=>void;
    const actual=new Promise<T>((a,b)=>{resolve=a;reject=b;});current.pending.add(actual);
    try{resolve(run());}catch(cause){failure(current,cause);reject(cause);}
    void actual.then(yes,no).catch(cause=>failure(current,cause)).finally(()=>{current.pending.delete(actual);finish(current);});return actual;
  }
  function terminal(current:Job<W>,summary:BoundNegentropySummary,unanswered=false):void {
    if(current.summary)return;current.summary=summary;if(unanswered)current.unanswered=true;else current.answer(summary);
    current.latestAuth=null;const auth=current.authController;current.authController=null;if(auth)cleanup(current,()=>auth.abort());
    if(!current.done&&!current.removeGrace&&(current.owner||current.pending.size)){
      try{const timers=ports.timers,method=timers.schedule;const off=method.call(timers,2000,()=>invoke(current,()=>{if(!current.done&&!current.retired)current.retired=true;}));if(typeof off!=='function')throw Error('Invalid NEG host grace cleanup');if(current.done)cleanup(current,off);else current.removeGrace=off;}
      catch(cause){failure(current,cause);}
    }
  }
  /** The pool dropped this Worker with its retirement unknown (a failed native termination, its own retirement failure): no settlement can be heard now. The comparison ends
   * unfinished, with no verdict and no hold, once its callbacks have drained, and the next trigger starts a fresh Worker (spec 05 §6). */
  function dropped(current:Job<W>,stop:BoundNegentropySummary['stop']):void {
    if(current.unanswered){current.unanswered=false;current.summary=empty(stop);current.answer(current.summary);}
    terminal(current,empty(stop));cleanup(current,()=>current.controller.abort());current.retired=true;
  }
  /** After a startup that ended without a dispatch. An actual failure still rejects `settled`, whatever this says. */
  function startEnded(current:Job<W>):void {
    ports.pause();current.retired=true;
  }
  function live(current:Job<W>):boolean {
    if(current.done||current.summary)return false;
    if(nativeAborted.call(current.caller)||nativeAborted.call(current.controller.signal)){cancel(current,'cancelled');return false;}
    if(!ports.current(current.owner,current.generation,current.revision)){cancel(current,'stale-scope');return false;}
    return !current.done&&!current.summary;
  }
  function cancel(current:Job<W>,reason:'cancelled'|'closed'|'stale-scope'='cancelled'):void {invoke(current,()=>{
    if(current.done)return;terminal(current,empty({kind:'unavailable',reason}));cleanup(current,()=>current.controller.abort());
    if(current.owner&&ports.alive(current.owner)){
      try{ports.post(current.owner,{type:'cancel',scope:current.owner.scope,request:current.request});}catch(cause){failure(current,cause);}
    }else if(current.owner||!current.pending.size)current.retired=true;
    // Undispatched with startup in flight: the startup continuation retires it without dispatch.
  });}
  function reply(current:Job<W>,value:NegentropyExchangeReply):NegentropyWireReply|null {
    if(!live(current)||typeof value!=='object'||value===null)return null;
    const kind=value.kind;if(!live(current))return null;const keys=Object.keys(value);if(!live(current))return null;
    if(kind==='continue'){
      if(keys.length!==2||!keys.includes('frame')||!keys.includes('kind'))return null;
      const frame=captureNegentropyFrame(value.frame);if(!live(current)||!frame)return null;return{kind,frame:negentropyHex(frame)};
    }
    return keys.length===1&&keys[0]==='kind'&&(kind==='finished'||kind==='bounded'||kind==='invalid'||kind==='unavailable')?{kind}:null;
  }
  function exchange(current:Job<W>,worker:W,message:Extract<WorkerNegentropyMessage,{type:'neg-exchange'}>):void {
    if(current.credit||message.sequence!==current.sequence+1||!current.exchange){terminal(current,empty({kind:'error',code:'protocol'}));cancel(current);return;}
    const frame=decodeNegentropyHex(message.frame)!;current.sequence=message.sequence;
    let owned:Promise<unknown>|null=null;
    // Reserve credit before callback-bearing startup; track owns actual work before lookup/dispatch.
    const reservation=Promise.resolve();current.credit=reservation;
    owned=track(current,()=>{
      if(!live(current))return{kind:'unavailable'}as NegentropyExchangeReply;
      const method=current.exchange;if(!live(current)||!method)return{kind:'unavailable'}as NegentropyExchangeReply;return method.call(undefined,frame,current.controller.signal);
    },value=>{
      if(!live(current)||current.owner!==worker)return;
      const captured=reply(current,value);if(!live(current))return;
      if(!captured){terminal(current,empty({kind:'error',code:'protocol'}));cancel(current);return;}
      if(current.credit===owned)current.credit=null;
      ports.post(worker,{type:'neg-reply',scope:worker.scope,request:current.request,sequence:message.sequence,reply:captured});
    },cause=>failure(current,cause));current.credit=owned;
    void owned.finally(()=>{if(current.credit===owned)current.credit=null;}).catch(()=>{});
  }
  function authenticate(current:Job<W>,worker:W,message:Extract<WorkerNegentropyMessage,{type:'neg-authenticate'}>):void {
    // Spec 05 §6: an identity comparison never authenticates; a Worker that asks is broken.
    if(current.identity||message.endpoint!==current.endpoint||current.sequence!==0||current.authIds.has(message.authId)||current.authIds.size>=3){terminal(current,empty({kind:'error',code:'protocol'}));cancel(current);return;}
    current.authIds.add(message.authId);const previous=current.authController,controller=new AbortController();current.authController=controller;current.latestAuth=message.authId;if(previous)cleanup(current,()=>previous.abort());
    const active=():boolean=>live(current)&&current.owner===worker&&current.authController===controller&&current.latestAuth===message.authId&&!nativeAborted.call(controller.signal);
    if(!active())return;
    track(current,()=>{
      const method=ports.authenticate;if(!active())return null;return method.call(undefined,{endpoint:current.endpoint,challenge:message.challenge},controller.signal);
    },value=>{
      if(!active())return;const kind=value?.kind;if(!active())return;
      if(value&&kind==='signed'){
        const eventId=value.eventId;if(!active())return;const eventWire=value.eventWire;if(!active())return;
        ports.post(worker,{type:'neg-auth-result',scope:worker.scope,request:current.request,authId:message.authId,result:{kind:'signed',eventId,eventWire}});
      }else ports.post(worker,{type:'neg-auth-result',scope:worker.scope,request:current.request,authId:message.authId,result:{kind:'unavailable'}});
    },cause=>failure(current,cause));
  }
  return {
    get busy(){return job!==null;},get admitting(){return admitting;},get endpoint(){return job?.endpoint??null;},
    active(){return!!job&&!job.done&&!job.summary&&!nativeAborted.call(job.caller)&&ports.current(job.owner,job.generation,job.revision);},
    failure(cause){if(job)failure(job,cause);},
    cancelCurrent(){const current=job;if(current&&!current.done)cancel(current,'cancelled');},
    check(){const current=job;if(current&&!current.done&&!current.summary)invoke(current,()=>{live(current);});},
    paused(worker,known,stop){if(!job||job.done)return;const current=job;invoke(current,()=>{
      if(!known){dropped(current,stop);return;}
      terminal(current,empty(stop));cleanup(current,()=>current.controller.abort());
      if(!current.owner||current.owner===worker)current.retired=true;
    });},
    receive(worker,message){
      const current=job;if(!current||current.done||current.owner!==worker||message.request!==current.request||!sameWorkerScope(message.scope,worker.scope))return;invoke(current,()=>{
        if(message.type==='neg-retirement-failed'){dropped(current,{kind:'unavailable',reason:'cancelled'});try{ports.poison();}catch(cause){failure(current,cause);}return;}
        if(message.type==='neg-settled'){if(!current.summary)terminal(current,empty({kind:'error',code:'protocol'}));current.retired=true;return;}
        if(!live(current))return;
        if(message.type==='neg-result'){terminal(current,message.result,true);return;}
        if(message.type==='neg-exchange')exchange(current,worker,message);else authenticate(current,worker,message);
      });
    },
    start(source,initial,callbacks,signal,identity=false){
      if(ports.closed()||job){const reason=ports.closed()||job?.failed?'closed':'busy';return{result:Promise.resolve(empty({kind:'unavailable',reason})),settled:Promise.resolve(),cancel(){}};}
      let answer!:(value:BoundNegentropySummary)=>void,resolve!:()=>void,reject!:(cause:unknown)=>void;
      const result=new Promise<BoundNegentropySummary>(yes=>{answer=yes;}),settled=new Promise<void>((yes,no)=>{resolve=yes;reject=no;});void settled.catch(()=>{});
      const current:Job<W>={request:'',endpoint:'',generation:ports.generation(),revision:'',owner:null,starting:true,query:null,initial:null,exchange:null,caller:signal,controller:new AbortController(),summary:null,done:false,finalizing:false,invoking:0,pending:new Set(),credit:null,sequence:0,authIds:new Set(),latestAuth:null,authController:null,retired:false,nativeUncertain:false,failed:false,failure:undefined,unanswered:false,removeAbort:null,removeOverall:null,removeGrace:null,answer,resolve,reject,identity:identity===true};job=current;admitting=true;
      let valid=true;
      try{current.query=captureNegentropyScope(source);if(current.query&&isIdentityWrapScope(current.query)!==current.identity)current.query=null;const frame=captureNegentropyFrame(initial);current.initial=frame?negentropyHex(frame):null;current.endpoint=current.query?.endpoint??'';if(!nativeAborted.call(signal))current.exchange=callbacks.exchange;}
      catch{valid=false;}
      finally{admitting=false;}
      void Promise.resolve().then(()=>invoke(current,()=>{
        try{
          if(current.summary)return;
          if(!valid){terminal(current,empty({kind:'error',code:'protocol'}));current.retired=true;return;}
          if(nativeAborted.call(signal)||ports.closed()||ports.generation()!==current.generation){terminal(current,empty({kind:'unavailable',reason:'cancelled'}));current.retired=true;return;}
          if(!current.query||!current.initial||typeof current.exchange!=='function'){terminal(current,empty({kind:'error',code:'protocol'}));current.retired=true;return;}
          const config=ports.configuration();if(current.summary)return;if(!config||!config.relays.some(target=>target.id===current.endpoint&&target.url===current.endpoint)||config.invalid?.some(issue=>issue.role==='relay')){terminal(current,empty({kind:'unavailable',reason:'stale-scope'}));current.retired=true;return;}
          current.revision=config.revision;if(!live(current))return;if(!ports.canAdmit(current.endpoint)){terminal(current,empty({kind:'unavailable',reason:'busy'}));current.retired=true;return;}
          current.request=ports.request();if(!live(current))return;
          const abort=()=>cancel(current);current.removeAbort=()=>removeListener.call(signal,'abort',abort);addListener.call(signal,'abort',abort,{once:true});if(!live(current))return;
          const timers=ports.timers,schedule=timers.schedule;if(!live(current))return;
          const off=schedule.call(timers,100000,()=>invoke(current,()=>{if(!current.done){terminal(current,empty({kind:'error',code:'timeout'}));cancel(current);}}));if(typeof off!=='function')throw Error('Invalid NEG host overall cleanup');if(current.summary)cleanup(current,off);else current.removeOverall=off;
          if(!live(current))return;
          track(current,()=>ports.start(),worker=>{
            if(!live(current)){if(!current.owner)current.retired=true;return;}current.owner=worker;if(!live(current))return;
            const query=current.query!;
            const message:HostNegentropyMessage=isIdentityWrapScope(query)?{type:'identity-neg-start',scope:worker.scope,request:current.request,endpoint:current.endpoint,filter:query.filter,initial:current.initial!}
              :{type:'neg-start',scope:worker.scope,request:current.request,endpoint:current.endpoint,filter:query.filter,initial:current.initial!};ports.post(worker,message);current.query=null;current.initial=null;
          },cause=>{
            if(cause instanceof SyncWorkerRetirementError)dropped(current,{kind:'unavailable',reason:'cancelled'});
            else if(!(cause instanceof Error))failure(current,cause);
            else terminal(current,empty({kind:'error',code:'connection'}));
            startEnded(current);
          });
        }catch(cause){failure(current,cause);startEnded(current);}
        finally{current.starting=false;if(!current.owner&&current.pending.size===0&&!current.retired&&!current.nativeUncertain&&current.summary)current.retired=true;}
      }));
      return{result,settled,cancel:reason=>cancel(current,reason)};
    },
  };
}
