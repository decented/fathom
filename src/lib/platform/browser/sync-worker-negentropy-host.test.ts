import { expect,it } from 'vitest';
import { SyncWorkerRetirementError } from './sync-worker-retirement';
import { createSyncWorkerTransport } from './sync-worker-host';
import { parseHostSyncMessage } from './sync-worker-protocol';
it('exposes a bounded NEG host operation without starting a Worker during construction',()=>{
  const transport=createSyncWorkerTransport({build:'fixture-build',instance:()=> 'ab'.repeat(16),active:()=>true,configuration:()=>null,timers:{schedule:()=>()=>{}},start:async()=>{throw Error('construction dispatch');},authenticate:async()=>{throw Error('construction AUTH');}});
  expect(transport).toHaveProperty('negentropy',expect.any(Function));
});
it('admits the new closed protocol5 NEG start shape',()=>{
  expect(parseHostSyncMessage({type:'neg-start',scope:{protocol:5,instance:'ab'.repeat(16),revision:'fixture-record',build:'fixture-build'},request:'request-1',endpoint:'wss://relay.fixture.example',filter:{kinds:[4460],authors:['aa'.repeat(32)],'#v':['bb'.repeat(16)]},initial:'61'})).not.toBeNull();
});

import { vi } from 'vitest';
import { fakeClock } from '../../../../test/fake-signer/clock';
import type { SyncWorkerEndpoint,SyncWorkerHostPorts } from './sync-worker-host';
import type { HostSyncMessage,WorkerScope } from './sync-worker-protocol';
import type { NegentropyExchangeReply,NegentropyQueryScope } from './finite-negentropy-types';
import type { BoundNegentropySummary,BoundNegentropyOperation } from './finite-negentropy-binding';
import type { FiniteFactScope } from '../../core/sync/finite-receive-types';
const endpoint='wss://relay.fixture.example',other='wss://other.fixture.example';
const query=():FiniteFactScope=>({endpoint,filter:{kinds:[4460],authors:['aa'.repeat(32)],'#v':['bb'.repeat(16)]}});
const flush=async()=>{for(let i=0;i<100;i++)await Promise.resolve();};
function deferred<T>(){let resolve!:(value:T)=>void,reject!:(cause:unknown)=>void;const promise=new Promise<T>((a,b)=>{resolve=a;reject=b;});void promise.catch(()=>{});return{promise,resolve,reject};}
async function answer<T>(op:{result:Promise<T>}):Promise<T>{let value:T|undefined;void op.result.then(v=>{value=v;});await flush();expect(value).toBeDefined();return value!;}
const summary=():BoundNegentropySummary=>({stop:{kind:'finished',agreement:'peer-reported'},sentFrames:1,receivedFrames:1,binaryBytes:2});
function seen(op:BoundNegentropyOperation){let state='pending',cause:unknown;void op.settled.then(()=>{state='fulfilled';},error=>{state='rejected';cause=error;});return{get state(){return state;},get cause(){return cause;}};}
function harness(){
  const sent:HostSyncMessage[]=[],listeners=new Set<(message:unknown)=>void>(),clock=fakeClock(),controller=new AbortController();let active=true,revision='record-1',nonce=0;
  const worker:SyncWorkerEndpoint={post(message){sent.push(structuredClone(message));},onMessage(fn){listeners.add(fn);return()=>{listeners.delete(fn);};},onFailure:()=>()=>{},terminate:vi.fn()};
  const start=vi.fn<SyncWorkerHostPorts['start']>(async()=>worker),authenticate=vi.fn<SyncWorkerHostPorts['authenticate']>(async()=>({kind:'unavailable',reason:'closed'})),configuration=vi.fn(()=>({revision,relays:[endpoint,other].map(id=>({id,url:id,aliases:[id]})),media:[],invalid:[]}));
  const ports:SyncWorkerHostPorts={start,authenticate,configuration,instance:()=> (++nonce).toString(16).padStart(32,'0'),build:'fixture-build',active:()=>active,timers:clock};
  const transport=createSyncWorkerTransport(ports),exchange=vi.fn<(frame:Uint8Array,signal:AbortSignal)=>Promise<NegentropyExchangeReply>>(async()=>({kind:'finished'}));
  const neg=(source=query(),signal=controller.signal)=>transport.negentropy(source,Uint8Array.of(0x61),{exchange},signal);
  const emit=(message:unknown)=>{for(const listener of [...listeners])listener(message);};
  const scope=():WorkerScope=>{const init=sent.filter(m=>m.type==='init').at(-1);expect(init).toBeDefined();return init!.scope;};
  const current=()=>{const message=sent.filter(m=>m.type==='neg-start').at(-1);expect(message).toBeDefined();return message!;};
  const ready=async()=>{await flush();emit({type:'ready',scope:scope()});await flush();expect(current().scope.protocol).toBe(5);};
  const response=(type:string,extra:Record<string,unknown>={})=>emit({type,scope:scope(),request:current().request,...extra});
  const finish=async()=>{response('neg-result',{result:summary()});response('neg-settled');await flush();};
  return{sent,listeners,clock,controller,worker,start,authenticate,configuration,ports,transport,exchange,neg,emit,scope,current,ready,response,finish,setRevision(value:string){revision=value;},setActive(value:boolean){active=value;}};
}
it('waits for protocol5 ready and exchanges one owned frame before physical success',async()=>{
  const h=harness(),op=h.neg();expect(h.start).not.toHaveBeenCalled();await flush();expect(h.sent.map(m=>m.type)).toEqual(['init']);await h.ready();expect(h.current()).toMatchObject({endpoint,initial:'61',filter:query().filter});
  h.response('neg-exchange',{sequence:1,frame:'61'});await flush();expect(h.exchange).toHaveBeenCalledTimes(1);expect(h.sent.at(-1)).toMatchObject({type:'neg-reply',sequence:1,reply:{kind:'finished'}});await h.finish();expect((await answer(op)).stop).toEqual({kind:'finished',agreement:'peer-reported'});await op.settled;expect(h.worker.terminate).not.toHaveBeenCalled();await h.transport.close();
});
it('retains actual host exchange after logical cancellation and abandons the NEG without terminating the shared Worker',async()=>{
  const h=harness(),work=deferred<NegentropyExchangeReply>();h.exchange.mockReturnValue(work.promise);const op=h.neg(),observation=seen(op);await h.ready();h.response('neg-exchange',{sequence:1,frame:'61'});await flush();op.cancel();expect((await answer(op)).stop.kind).toBe('unavailable');await h.clock.advance(2000);expect(h.worker.terminate).not.toHaveBeenCalled();expect(observation.state).toBe('pending');
  expect((await answer(h.neg(query(),new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'busy'});work.resolve({kind:'finished'});await op.settled;expect(h.sent.filter(m=>m.type==='neg-reply')).toHaveLength(0);await h.transport.close();
});
it('retains actual host AUTH after the NEG is abandoned instead of posting a late credential',async()=>{
  const h=harness(),auth=deferred<Awaited<ReturnType<typeof h.authenticate>>>();h.authenticate.mockReturnValue(auth.promise);const op=h.neg(),observation=seen(op);await h.ready();h.response('neg-authenticate',{authId:'auth-1',endpoint,challenge:'challenge'});await flush();expect(h.authenticate).toHaveBeenCalledTimes(1);op.cancel();await answer(op);await h.clock.advance(2000);expect(h.worker.terminate).not.toHaveBeenCalled();expect(observation.state).toBe('pending');auth.resolve({kind:'unavailable',reason:'closed'});await op.settled;expect(h.sent.filter(m=>m.type==='neg-auth-result')).toHaveLength(0);await h.transport.close();
});
it.each(['exchange','AUTH']as const)('keeps exact falsy late %s callback failure and denies replacement admission',async(which)=>{
  const h=harness(),work=deferred<NegentropyExchangeReply>(),auth=deferred<Awaited<ReturnType<typeof h.authenticate>>>();h.exchange.mockReturnValue(work.promise);h.authenticate.mockReturnValue(auth.promise);const op=h.neg();await h.ready();if(which==='exchange')h.response('neg-exchange',{sequence:1,frame:'61'});else h.response('neg-authenticate',{authId:'auth-1',endpoint,challenge:'c'});await flush();op.cancel();await answer(op);await h.clock.advance(2000);if(which==='exchange')work.reject(false);else auth.reject(false);await expect(op.settled).rejects.toBe(false);expect((await answer(h.neg(query(),new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'closed'});await h.transport.close();
});
it('never substitutes a premature Worker settled message for actual host exchange drainage',async()=>{
  const h=harness(),work=deferred<NegentropyExchangeReply>();h.exchange.mockReturnValue(work.promise);const op=h.neg(),observation=seen(op);await h.ready();h.response('neg-exchange',{sequence:1,frame:'61'});await flush();op.cancel();await answer(op);h.response('neg-settled');await flush();expect(observation.state).toBe('pending');work.resolve({kind:'unavailable'});await op.settled;await h.transport.close();
});
it.each(['neg-exchange','neg-authenticate','neg-result','neg-settled','neg-retirement-failed']as const)('ignores stale request-correlated %s after healthy Worker reuse',async(type)=>{
  const h=harness(),first=h.neg();await h.ready();const request=h.current().request;await h.finish();await answer(first);await first.settled;const next=h.neg(query(),new AbortController().signal),observation=seen(next);await flush();expect(h.current().request).not.toBe(request);h.exchange.mockClear();h.authenticate.mockClear();const extra=type==='neg-exchange'?{sequence:1,frame:'61'}:type==='neg-authenticate'?{authId:'auth-old',endpoint,challenge:'old'}:type==='neg-result'?{result:summary()}:{};
  h.emit({type,scope:h.scope(),request,...extra});await flush();expect(h.exchange).not.toHaveBeenCalled();expect(h.authenticate).not.toHaveBeenCalled();let logical=false;void next.result.then(()=>{logical=true;});await flush();expect(logical).toBe(false);expect(observation.state).toBe('pending');await h.finish();await next.settled;expect(h.start).toHaveBeenCalledTimes(1);await h.transport.close();
});
it('owns actual startup until a late returned native Worker has been terminated',async()=>{
  const h=harness(),startup=deferred<SyncWorkerEndpoint>();h.start.mockReturnValue(startup.promise);const op=h.neg(),observation=seen(op);await flush();expect(h.start).toHaveBeenCalledTimes(1);op.cancel();await answer(op);await flush();expect(observation.state).toBe('pending');startup.resolve(h.worker);await op.settled;expect(h.worker.terminate).toHaveBeenCalledTimes(1);expect(h.sent).toHaveLength(0);await h.transport.close();
});
// Spec 05 §6 (the owner's ruling of 3 November): a failed native termination ends a comparison unfinished, with no verdict and no hold on the coordinator.
it('a failed native termination ends the comparison, unfinished, and the dropped pool refuses more',async()=>{
  const h=harness(),op=h.neg();await h.ready();vi.mocked(h.worker.terminate).mockImplementation(()=>{throw false;});h.transport.pause();await flush();await op.settled;expect((await answer(op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});expect((await answer(h.neg(query(),new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'closed'});await h.transport.close();
});
it.each([
  ['a failed native termination',(h:ReturnType<typeof harness>)=>{vi.mocked(h.worker.terminate).mockImplementation(()=>{throw false;});h.transport.pause();}],
  ['its own retirement failure',(h:ReturnType<typeof harness>)=>{h.response('neg-retirement-failed');}],
]as const)('a result the Worker gave is no finished comparison if %s follows it',async(_name,poison)=>{
  const h=harness(),op=h.neg();let answered=false;void op.result.then(()=>{answered=true;});await h.ready();
  h.response('neg-result',{result:{stop:{kind:'finished',agreement:'peer-reported'},sentFrames:1,receivedFrames:1,binaryBytes:2}});await flush();expect(answered).toBe(false);
  poison(h);await flush();await op.settled;expect((await answer(op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});await h.transport.close();
});
it('a Worker-side retirement failure ends the comparison, unfinished, after actual host callback drainage',async()=>{
  const h=harness(),work=deferred<NegentropyExchangeReply>();h.exchange.mockReturnValue(work.promise);const op=h.neg(),observation=seen(op);await h.ready();h.response('neg-exchange',{sequence:1,frame:'61'});await flush();h.response('neg-retirement-failed');expect((await answer(op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});await flush();expect(observation.state).toBe('pending');work.resolve({kind:'unavailable'});await op.settled;expect(observation.state).toBe('fulfilled');expect((await answer(h.neg(query(),new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'closed'});await h.transport.close();
});
it('denies a second outstanding exchange before invoking its host callback',async()=>{
  const h=harness(),work=deferred<NegentropyExchangeReply>();h.exchange.mockReturnValue(work.promise);const op=h.neg();await h.ready();h.response('neg-exchange',{sequence:1,frame:'61'});await flush();h.response('neg-exchange',{sequence:2,frame:'61'});expect((await answer(op)).stop).toEqual({kind:'error',code:'protocol'});expect(h.exchange).toHaveBeenCalledTimes(1);h.response('neg-settled');work.resolve({kind:'unavailable'});await op.settled;await h.transport.close();
});
it('retains NativeSignal abort state despite a public shadow before any Worker startup',async()=>{
  const h=harness();h.controller.abort();Object.defineProperty(h.controller.signal,'aborted',{value:false});const op=h.neg();expect((await answer(op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});await op.settled;expect(h.start).not.toHaveBeenCalled();await h.transport.close();
});
it('preserves scope and initial binary before configuration and startup callbacks',async()=>{
  const h=harness(),authors=['aa'.repeat(32)],ids=['cc'.repeat(32)],source={endpoint,filter:{...query().filter,authors,ids}},initial=Uint8Array.of(0x61),op=h.transport.negentropy(source,initial,{exchange:h.exchange},h.controller.signal);authors[0]='ff'.repeat(32);ids[0]='ee'.repeat(32);initial[0]=0x60;await h.ready();expect(h.current().filter).toEqual({...query().filter,ids:['cc'.repeat(32)]});expect(h.current().initial).toBe('61');await h.finish();await op.settled;await h.transport.close();
});
it('denies configuration lookup after cancellation before deferred NEG startup',async()=>{
  const h=harness(),op=h.neg();op.cancel();expect((await answer(op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});await op.settled;expect(h.configuration).not.toHaveBeenCalled();expect(h.start).not.toHaveBeenCalled();await h.transport.close();
});
it('denies Worker-start provider lookup after cancellation between deferred startup turns',async()=>{
  const h=harness();let lookups=0;Object.defineProperty(h.ports,'start',{get(){lookups++;return h.start;}});const op=h.neg();await Promise.resolve();op.cancel();expect((await answer(op)).stop.kind).toBe('unavailable');await op.settled;expect(lookups).toBe(0);expect(h.start).not.toHaveBeenCalled();await h.transport.close();
});
it('denies replacement AUTH provider lookup after previous AUTH abort reentry cancels the operation',async()=>{
  const h=harness(),auth=deferred<Awaited<ReturnType<typeof h.authenticate>>>();let op!:BoundNegentropyOperation,lookups=0;Object.defineProperty(h.ports,'authenticate',{get(){lookups++;return h.authenticate;}});h.authenticate.mockImplementation(async(_request,signal)=>{signal.addEventListener('abort',()=>op.cancel(),{once:true});return auth.promise;});op=h.neg();await h.ready();h.response('neg-authenticate',{authId:'auth-1',endpoint,challenge:'one'});await flush();expect(lookups).toBe(1);h.response('neg-authenticate',{authId:'auth-2',endpoint,challenge:'two'});await flush();expect(lookups).toBe(1);expect(h.authenticate).toHaveBeenCalledTimes(1);expect((await answer(op)).stop.kind).toBe('unavailable');h.response('neg-settled');auth.resolve({kind:'unavailable',reason:'closed'});await op.settled;await h.transport.close();
});
it('denies returned configuration field reads after its provider cancels',async()=>{
  const h=harness(),previous=h.configuration.getMockImplementation()!;let op!:BoundNegentropyOperation,reads=0;h.configuration.mockImplementation(()=>{const value=previous();op.cancel();return Object.defineProperty(value,'relays',{get(){reads++;return[endpoint,other].map(id=>({id,url:id,aliases:[id]}));}});});op=h.neg();expect((await answer(op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});await op.settled;expect(reads).toBe(0);expect(h.start).not.toHaveBeenCalled();await h.transport.close();
});
it('denies actual Worker startup after its provider getter cancels',async()=>{
  const h=harness();let op!:BoundNegentropyOperation;Object.defineProperty(h.ports,'start',{get(){op.cancel();return h.start;}});op=h.neg();expect((await answer(op)).stop.kind).toBe('unavailable');await op.settled;expect(h.start).not.toHaveBeenCalled();expect(h.sent).toHaveLength(0);await h.transport.close();
});
it('denies actual AUTH dispatch after its provider getter cancels',async()=>{
  const h=harness(),op=h.neg();await h.ready();Object.defineProperty(h.ports,'authenticate',{get(){op.cancel();return h.authenticate;}});h.response('neg-authenticate',{authId:'auth-1',endpoint,challenge:'one'});expect((await answer(op)).stop.kind).toBe('unavailable');expect(h.authenticate).not.toHaveBeenCalled();h.response('neg-settled');await op.settled;await h.transport.close();
});
it('rejects a protocol4 ready packet before any NEG data reaches the Worker',async()=>{
  const h=harness(),op=h.neg();await flush();h.emit({type:'ready',scope:{...h.scope(),protocol:4}});await flush();expect(h.sent.filter(m=>m.type==='neg-start')).toHaveLength(0);await h.clock.advance(10000);expect((await answer(op)).stop).toEqual({kind:'error',code:'timeout'});await op.settled;expect(h.worker.terminate).toHaveBeenCalledTimes(1);expect(h.exchange).not.toHaveBeenCalled();await h.transport.close();
});
it.each(['endpoint','data-phase','duplicate','fourth']as const)('refuses wrong-purpose NEG AUTH %s before another provider call',async(which)=>{
  const h=harness(),op=h.neg();await h.ready();
  if(which==='data-phase'){h.response('neg-exchange',{sequence:1,frame:'61'});await flush();}
  if(which==='duplicate'||which==='fourth')for(let i=1;i<=(which==='fourth'?3:1);i++){h.response('neg-authenticate',{authId:'auth-'+i,endpoint,challenge:'c'});await flush();}
  const before=h.authenticate.mock.calls.length;h.response('neg-authenticate',{authId:which==='fourth'?'auth-4':'auth-1',endpoint:which==='endpoint'?other:endpoint,challenge:'c'});
  expect((await answer(op)).stop).toEqual({kind:'error',code:'protocol'});expect(h.authenticate).toHaveBeenCalledTimes(before);h.response('neg-settled');await op.settled;await h.transport.close();
});
it('does not inspect an exchange reply after its kind getter retires the host operation',async()=>{
  const h=harness(),op=h.neg();let keys=0;h.exchange.mockImplementation(async()=>new Proxy({get kind(){op.cancel();return'continue'as const;},frame:Uint8Array.of(0x61)},{ownKeys(target){keys++;return Reflect.ownKeys(target);}}));await h.ready();h.response('neg-exchange',{sequence:1,frame:'61'});await answer(op);expect(keys).toBe(0);expect(h.sent.filter(message=>message.type==='neg-reply')).toHaveLength(0);h.response('neg-settled');await op.settled;await h.transport.close();
});
it('keeps the first of two actual failures: a grace timer that throws, then a host exchange that rejects',async()=>{
  const h=harness(),work=deferred<NegentropyExchangeReply>(),first=Error('timer'),later=Error('exchange'),schedule=h.clock.schedule.bind(h.clock);h.exchange.mockReturnValue(work.promise);
  vi.spyOn(h.clock,'schedule').mockImplementation((ms,fn)=>{if(ms===2000)throw first;return schedule(ms,fn);});
  const op=h.neg(),observation=seen(op);await h.ready();h.response('neg-exchange',{sequence:1,frame:'61'});await flush();op.cancel();await flush();
  work.reject(later);await flush();expect(observation.state).toBe('rejected');expect(observation.cause).toBe(first);await h.transport.close();
});
it('a startup whose Worker failed to terminate ends the comparison unfinished, with no verdict and no hold, and poisons the pool',async()=>{
  const h=harness();h.start.mockRejectedValue(new SyncWorkerRetirementError());const op=h.neg(),observation=seen(op);await flush();
  expect((await answer(op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});await flush();expect(observation.state).toBe('fulfilled');
  expect((await answer(h.neg())).stop).toEqual({kind:'unavailable',reason:'closed'});await h.transport.close();
});
it('a host exchange that rejects after a failed native termination is itself an actual failure, not the termination',async()=>{
  const h=harness(),work=deferred<NegentropyExchangeReply>();h.exchange.mockReturnValue(work.promise);vi.mocked(h.worker.terminate).mockImplementation(()=>{throw false;});
  const op=h.neg(),observation=seen(op);await h.ready();h.response('neg-exchange',{sequence:1,frame:'61'});await flush();op.cancel();await answer(op);h.transport.pause();await flush();const later=new Error('later host failure');work.reject(later);await flush();expect(observation.state).toBe('rejected');expect(observation.cause).toBe(later);expect((await answer(h.neg(query(),new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'closed'});await h.transport.close();
});
it('holds final cleanup invocation through synchronous settled reentry and a falsy remover failure',async()=>{
  const h=harness(),schedule=h.clock.schedule.bind(h.clock);let reentered=false;
  h.clock.schedule=(ms,fn)=>{const off=schedule(ms,fn);return()=>{off();if(ms===100000){reentered=true;h.response('neg-settled');throw false;}};};
  const op=h.neg(),observation=seen(op);await h.ready();await h.finish();await answer(op);await flush();expect(reentered).toBe(true);expect(observation.state).toBe('rejected');expect(observation.cause).toBe(false);expect((await answer(h.neg(query(),new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'closed'});await h.transport.close();
});
it('makes physically completed cancellation inert before inspecting any provider',async()=>{
  const h=harness(),op=h.neg();await h.ready();await h.finish();await op.settled;const sent=h.sent.length;let reads=0;Object.defineProperty(h.ports,'timers',{get(){reads++;throw Error('late timers lookup');}});Object.defineProperty(h.ports,'authenticate',{get(){reads++;throw Error('late AUTH lookup');}});op.cancel();op.cancel('closed');h.controller.abort();expect(reads).toBe(0);expect(h.sent).toHaveLength(sent);expect(h.worker.terminate).not.toHaveBeenCalled();await h.transport.close();
});
it('shares finite-query admission while retaining actual NEG host work',async()=>{
  const h=harness(),work=deferred<NegentropyExchangeReply>();h.exchange.mockReturnValue(work.promise);const op=h.neg();await h.ready();h.response('neg-exchange',{sequence:1,frame:'61'});await flush();op.cancel();h.transport.pause();
  const denied=h.transport.receive({endpoint,filter:{...query().filter,limit:1}},{batch:async()=>('unavailable'),authenticate:async()=>({kind:'unavailable',reason:'closed'})},new AbortController().signal);
  expect((await answer(denied)).stop).toEqual({kind:'unavailable',reason:'busy'});expect(h.start).toHaveBeenCalledTimes(1);work.resolve({kind:'unavailable'});await op.settled;await h.transport.close();
});
it('runs a windowless identity comparison as identity-neg-start, refuses a Worker AUTH request for it, and never lets the device comparison carry its scope (spec 05 §6)',async()=>{
  const h=harness(),identityScope={endpoint,filter:{kinds:[1059]as const,'#p':['cc'.repeat(32)]as [string]}};
  const op=h.transport.identityNegentropy!(identityScope,Uint8Array.of(0x61),{exchange:h.exchange},h.controller.signal);await flush();
  h.emit({type:'ready',scope:h.scope()});await flush();
  const started=h.sent.filter(m=>m.type==='identity-neg-start').at(-1)!;expect(started).toMatchObject({endpoint,filter:identityScope.filter,initial:'61'});
  h.emit({type:'neg-authenticate',scope:h.scope(),request:started.request,authId:'auth-1',endpoint,challenge:'c'});
  expect((await answer(op)).stop).toEqual({kind:'error',code:'protocol'});expect(h.authenticate).not.toHaveBeenCalled();
  h.emit({type:'neg-settled',scope:h.scope(),request:started.request});await op.settled;
  expect((await answer(h.neg(identityScope as never,new AbortController().signal))).stop).toEqual({kind:'error',code:'protocol'});
  expect(h.sent.filter(m=>m.type==='neg-start')).toHaveLength(0);await h.transport.close();
});
