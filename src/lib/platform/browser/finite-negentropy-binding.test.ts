import { expect, it } from 'vitest';
import { createRelayBinding } from './relay-binding';
it('exposes one bounded NEG lane on the actual shared relay binding', () => {
  const binding=createRelayBinding({principal:'fixture-device',connectionNonce:'fixture-pool',connectionFactory(){throw Error('construction must stay inert');},clock:{nowSeconds:()=>0},timers:{schedule(){throw Error('construction must stay inert');}},cancellation(){const c=new AbortController();return{signal:c.signal,abort:()=>c.abort()};}});
  expect(binding).toHaveProperty('negentropy',expect.any(Function));
});

import { vi } from 'vitest';
import { getPublicKey,finalizeEvent } from 'nostr-tools/pure';
import { fakeClock } from '../../../../test/fake-signer/clock';
import { fromHex } from '../../core/bytes';
import { wireJson } from '../../core/events/wire';
import type { RelayBindingPorts } from './relay-binding';
import type { ConnectionCallbacks } from './nostr-connection';
import type { BoundNegentropyOperation } from './finite-negentropy-binding';
import type { NegentropyExchangeReply,NegentropyQueryScope } from './finite-negentropy-types';
const endpoint='wss://relay.fixture.example',secret=fromHex('01'.repeat(32),32),author=getPublicKey(secret),tier='ab'.repeat(16);
const scope:NegentropyQueryScope={endpoint,filter:{kinds:[4460],authors:[author],'#v':[tier]}},finite={...scope,filter:{...scope.filter,limit:1}};
const event=finalizeEvent({kind:4460,created_at:100,tags:[['v',tier],['c','1']],content:'opaque fixture'},secret),publication={endpoint,eventId:event.id,eventWire:wireJson(event)};
const flush=async()=>{for(let i=0;i<100;i++)await Promise.resolve();};
function deferred<T>(){let resolve!:(value:T)=>void,reject!:(cause:unknown)=>void;const promise=new Promise<T>((a,b)=>{resolve=a;reject=b;});void promise.catch(()=>{});return{promise,resolve,reject};}
function fixture(){
  const clock=fakeClock(0),controller=new AbortController(),connections:{callbacks:ConnectionCallbacks;frames:string[];open:()=>void;retire:()=>void;failConnect:(cause:unknown)=>void;failRetire:(cause:unknown)=>void;close:ReturnType<typeof vi.fn>;connect:ReturnType<typeof vi.fn>}[]=[];
  const hooks:{factory?:()=>void;connect?:()=>void;send?:()=>void;retired?:()=>void}={};
  const authenticate=vi.fn(async(request:{endpoint:string;challenge:string})=>{const e=finalizeEvent({kind:22242,created_at:100,tags:[['relay',request.endpoint],['challenge',request.challenge]],content:''},secret);return{kind:'signed' as const,eventId:e.id,eventWire:wireJson(e)};});
  const ports:RelayBindingPorts={principal:'fixture-device',connectionNonce:'fixture-pool',monotonicNowMs:()=>clock.nowMs(),yieldTask:async()=>{},clock:{nowSeconds:()=>100},timers:clock,authenticate,
    cancellation(){const c=new AbortController();return{signal:c.signal,abort:()=>c.abort()};},
    connectionFactory(_endpoint,callbacks){
      const opening=deferred<void>(),native=deferred<void>(),row={callbacks,frames:[]as string[],open:()=>opening.resolve(),retire:()=>native.resolve(),failConnect:opening.reject,failRetire:native.reject,close:vi.fn(),connect:vi.fn(()=>opening.promise)};connections.push(row);hooks.factory?.();
      return{get connect(){hooks.connect?.();return row.connect;},get retired(){hooks.retired?.();return native.promise;},get sendWire(){hooks.send?.();return(frame:string)=>{row.frames.push(frame);};},close:row.close};
    }};
  const binding=createRelayBinding(ports),exchange=vi.fn(async():Promise<NegentropyExchangeReply>=>({kind:'finished'}));
  const neg=(input=scope,signal=controller.signal)=>binding.negentropy!(input,Uint8Array.of(0x61),{exchange},signal);
  const receive=(value:unknown)=>connections[0]!.callbacks.receive(JSON.stringify(value));
  const sub=()=>{expect(connections).toHaveLength(1);const frames=connections[0]!.frames.filter(f=>f.startsWith('["NEG-OPEN",'));expect(frames.length).toBeGreaterThan(0);return(JSON.parse(frames.at(-1)!)as unknown[])[1]as string;};
  async function opened(){const op=neg();await flush();expect(connections).toHaveLength(1);connections[0]!.open();await flush();return{op,id:sub()};}
  async function shutdown(){await binding.close();for(const row of connections){row.retire();row.failConnect(Error('closed fixture'));}await flush();}
  return{binding,ports,clock,controller,connections,hooks,authenticate,exchange,neg,receive,sub,opened,shutdown};
}
async function answer<T>(op:{result:Promise<T>}):Promise<T>{let value:T|undefined;void op.result.then(result=>{value=result;});await flush();expect(value).toBeDefined();return value!;}
function observed(op:BoundNegentropyOperation){let state:'pending'|'fulfilled'|'rejected'='pending',cause:unknown;void op.settled.then(()=>{state='fulfilled';},error=>{state='rejected';cause=error;});return{get state(){return state;},get cause(){return cause;}};}
it('constructs the reserved NEG operation before dispatch and reuses one healthy socket across NEG REQ and publication',async()=>{
  const f=fixture(),op=f.neg();expect(f.connections).toHaveLength(0);await flush();f.connections[0]!.open();await flush();const id=f.sub();f.receive(['NEG-MSG',id,'61']);expect((await answer(op)).stop).toEqual({kind:'finished',agreement:'peer-reported'});await op.settled;expect(f.connections[0]!.close).not.toHaveBeenCalled();
  const q=f.binding.query!(finite,{batch:async()=> 'ack'},new AbortController().signal);await flush();const req=JSON.parse(f.connections[0]!.frames.find(w=>w.startsWith('["REQ",'))!)as unknown[];expect(req[1]).not.toBe(id);f.receive(['EOSE',req[1]]);await answer(q);await q.settled;
  const pub=f.binding.send(publication,new AbortController().signal);await flush();f.receive(['OK',event.id,true,'']);expect(await pub).toEqual({kind:'accepted'});expect(f.connections).toHaveLength(1);expect(f.connections[0]!.frames).toContain(JSON.stringify(['NEG-CLOSE',id]));await f.shutdown();
});
it('shares query admission in both directions and carries a publication on the NEG socket',async()=>{
  const f=fixture(),{op}=await f.opened();expect((await answer(f.neg({...scope,endpoint:'wss://other.fixture.example'},new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'busy'});expect((await answer(f.binding.query!({...finite,endpoint:'wss://other-query.fixture.example'},{batch:async()=> 'ack'},new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'busy'});const shared=f.binding.send(publication,new AbortController().signal);await flush();expect(f.connections).toHaveLength(1);expect(f.connections[0]!.frames.some(w=>w.startsWith('["EVENT",'))).toBe(true);f.receive(['OK',event.id,true,'']);expect(await shared).toEqual({kind:'accepted'});
  op.cancel();await answer(op);await op.settled;expect(f.connections[0]!.close).not.toHaveBeenCalled();const q=f.binding.query!(finite,{batch:async()=> 'ack'},new AbortController().signal);await flush();expect((await answer(f.neg(scope,new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'busy'});q.cancel();await answer(q);await q.settled;expect(f.connections).toHaveLength(1);await f.shutdown();
});
it('a NEG cancelled before speaking detaches from a socket a publication still opens',async()=>{
  const f=fixture(),controller=new AbortController(),op=f.neg(scope,controller.signal);await flush();const pub=f.binding.send(publication,new AbortController().signal);await flush();expect(f.connections).toHaveLength(1);
  controller.abort();await answer(op);f.connections[0]!.open();await op.settled;expect(f.connections[0]!.close).not.toHaveBeenCalled();expect(f.connections[0]!.frames.some(w=>w.startsWith('["NEG-OPEN",'))).toBe(false);
  await flush();f.receive(['OK',event.id,true,'']);expect(await pub).toEqual({kind:'accepted'});await f.shutdown();
});
it('routes NEG AUTH to the operation provider rather than the pool fallback',async()=>{
  const f=fixture(),own=vi.fn(f.authenticate.getMockImplementation()!),op=f.binding.negentropy!(scope,Uint8Array.of(0x61),{exchange:f.exchange,authenticate:own},f.controller.signal);await flush();f.connections[0]!.open();await flush();const id=f.sub();
  f.receive(['AUTH','challenge']);f.receive(['NEG-ERR',id,'auth-required: initial']);await flush();expect(own).toHaveBeenCalledTimes(1);expect(f.authenticate).not.toHaveBeenCalled();op.cancel();await answer(op);await f.shutdown();
});
it('owns actual connect and native retirement independently after connecting cancellation',async()=>{
  const f=fixture(),op=f.neg(),seen=observed(op);await flush();f.controller.abort();expect((await answer(op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});expect(f.connections[0]!.close).toHaveBeenCalledTimes(1);f.connections[0]!.retire();await flush();expect(seen.state).toBe('pending');expect((await answer(f.neg(scope,new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'busy'});f.connections[0]!.open();await op.settled;expect(f.connections[0]!.frames).toEqual([]);await f.shutdown();
});
it('holds a connecting timeout until actual native close and late connect rejection',async()=>{
  const f=fixture(),op=f.neg(),seen=observed(op);await flush();await f.clock.advance(10000);expect((await answer(op)).stop).toEqual({kind:'error',code:'timeout'});expect(seen.state).toBe('pending');f.connections[0]!.retire();await flush();expect(seen.state).toBe('pending');f.connections[0]!.failConnect(Error('actual failed connect'));await op.settled;await f.shutdown();
});
it('keeps a retiring NEG socket within the unchanged four-connection physical pool budget',async()=>{
  const f=fixture(),op=f.neg();await flush();op.cancel();await answer(op);
  const pubs=Array.from({length:3},(_,n)=>f.binding.send({...publication,endpoint:`wss://other-${n}.fixture.example`},new AbortController().signal));expect(f.connections).toHaveLength(4);const fifth=f.binding.send({...publication,endpoint:'wss://fifth.fixture.example'},new AbortController().signal);await flush();expect(f.connections).toHaveLength(4);expect((await answer({result:fifth})).kind).toBe('unavailable');f.connections[0]!.open();f.connections[0]!.retire();await op.settled;await f.shutdown();await Promise.all(pubs);
});
it('retains cancelled actual host exchange before returning a healthy socket to the pool',async()=>{
  const f=fixture(),work=deferred<NegentropyExchangeReply>();f.exchange.mockReturnValue(work.promise);const{op,id}=await f.opened(),seen=observed(op);f.receive(['NEG-MSG',id,'61']);await flush();op.cancel();expect((await answer(op)).stop.kind).toBe('unavailable');await flush();expect(seen.state).toBe('pending');expect((await answer(f.neg(scope,new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'busy'});work.resolve({kind:'finished'});await op.settled;expect(f.connections[0]!.close).not.toHaveBeenCalled();const next=f.neg(scope,new AbortController().signal);await flush();expect(f.connections).toHaveLength(1);expect(f.sub()).not.toBe(id);next.cancel();await answer(next);await next.settled;await f.shutdown();
});
it('joins both native retirement and actual host exchange after pool pause',async()=>{
  const f=fixture(),work=deferred<NegentropyExchangeReply>();f.exchange.mockReturnValue(work.promise);const{op,id}=await f.opened(),seen=observed(op);f.receive(['NEG-MSG',id,'61']);await flush();f.binding.pause();await answer(op);f.connections[0]!.retire();await flush();expect(seen.state).toBe('pending');work.resolve({kind:'finished'});await op.settled;expect(f.connections[0]!.close).toHaveBeenCalledTimes(1);await f.shutdown();
});
it('holds the first falsy host callback failure and denies every new binding admission',async()=>{
  const f=fixture(),work=deferred<NegentropyExchangeReply>();f.exchange.mockReturnValue(work.promise);const{op,id}=await f.opened();f.receive(['NEG-MSG',id,'61']);await flush();op.cancel();await answer(op);work.reject(false);await flush();f.connections[0]!.retire();await expect(op.settled).rejects.toBe(false);expect((await answer(f.neg(scope,new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'closed'});expect((await answer(f.binding.query!(finite,{batch:async()=> 'ack'},new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'closed'});expect(await f.binding.send(publication,new AbortController().signal)).toEqual({kind:'unavailable',reason:'closed'});await f.shutdown();
});
it('retains deferred actual device AUTH and native retirement after cancellation',async()=>{
  const f=fixture(),auth=deferred<Awaited<ReturnType<typeof f.authenticate>>>();f.authenticate.mockReturnValue(auth.promise);const{op,id}=await f.opened(),seen=observed(op);f.receive(['AUTH','challenge']);f.receive(['NEG-ERR',id,'auth-required: initial']);await flush();expect(f.authenticate).toHaveBeenCalledTimes(1);op.cancel();await answer(op);f.binding.pause();f.connections[0]!.retire();await flush();expect(seen.state).toBe('pending');auth.resolve({kind:'signed',eventId:event.id,eventWire:wireJson(event)});await op.settled;expect(f.connections[0]!.frames.some(w=>w.startsWith('["AUTH",'))).toBe(false);await f.shutdown();
});
it('uses a new connection-wide NEG ID for the one initial signed AUTH retry',async()=>{
  const f=fixture(),{op,id}=await f.opened();f.receive(['AUTH','challenge']);f.receive(['NEG-ERR',id,'auth-required: initial']);await flush();const auth=JSON.parse(f.connections[0]!.frames.find(w=>w.startsWith('["AUTH",'))!)as [string,{id:string}];f.receive(['OK',auth[1].id,true,'']);await flush();expect(f.sub()).not.toBe(id);const opens=f.connections[0]!.frames.filter(w=>w.startsWith('["NEG-OPEN",')).map(w=>JSON.parse(w)as unknown[]);expect(opens).toHaveLength(2);expect(opens[1]!.slice(2)).toEqual(opens[0]!.slice(2));f.receive(['NEG-MSG',id,'not-current']);expect(f.exchange).not.toHaveBeenCalled();f.receive(['NEG-MSG',f.sub(),'61']);await answer(op);await op.settled;await f.shutdown();
});
it('includes connection waiting in the unchanged absolute ninety-second lifetime',async()=>{
  // The relay answers the NEG-OPEN once (task 12c: a NEG-OPEN with no reply at all ends at the 15 s first-reply deadline), then goes quiet.
  const f=fixture(),op=f.neg();await flush();await f.clock.advance(9000);f.connections[0]!.open();await flush();
  f.exchange.mockResolvedValue({kind:'continue',frame:Uint8Array.of(0x61)});f.receive(['NEG-MSG',f.sub(),'61']);await flush();await f.clock.advance(80999);let logical=false;void op.result.then(()=>{logical=true;});await flush();expect(logical).toBe(false);await f.clock.advance(1);await flush();expect(logical).toBe(true);expect((await answer(op)).stop).toEqual({kind:'error',code:'timeout'});f.connections[0]!.retire();await op.settled;await f.shutdown();
});
it('ends a NEG-OPEN the relay never answers at the first-reply deadline, counted from the NEG-OPEN (task 12c)',async()=>{
  const f=fixture(),op=f.neg();await flush();await f.clock.advance(9000);f.connections[0]!.open();await flush();f.sub();await f.clock.advance(14999);let logical=false;void op.result.then(()=>{logical=true;});await flush();expect(logical).toBe(false);
  await f.clock.advance(1);await flush();expect(await answer(op)).toMatchObject({stop:{kind:'error',code:'timeout'},receivedFrames:0});f.connections[0]!.retire();await op.settled;await f.shutdown();
});
it('adopts native construction after cancellation reentry without dispatching connect',async()=>{
  const f=fixture();let nested:BoundNegentropyOperation|null=null;f.hooks.factory=()=>{f.controller.abort();nested=f.neg(scope,new AbortController().signal);};const op=f.neg(),seen=observed(op);await flush();expect((await answer(op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});expect((await answer(nested!)).stop).toEqual({kind:'unavailable',reason:'busy'});expect(f.connections[0]!.connect).not.toHaveBeenCalled();expect(f.connections[0]!.close).toHaveBeenCalledTimes(1);expect(seen.state).toBe('pending');f.connections[0]!.retire();await op.settled;await f.shutdown();
});
it('denies actual connect after a cancelling native method getter',async()=>{
  const f=fixture();f.hooks.connect=()=>f.controller.abort();const op=f.neg(),seen=observed(op);await flush();await answer(op);expect(f.connections[0]!.connect).not.toHaveBeenCalled();expect(seen.state).toBe('pending');f.connections[0]!.retire();await op.settled;await f.shutdown();
});
it('denies NEG data after cancellation inside native send method lookup',async()=>{
  const f=fixture();let looked=false;f.hooks.send=()=>{if(!looked){looked=true;f.controller.abort();}};const op=f.neg();await flush();f.connections[0]!.open();await answer(op);await op.settled;expect(f.connections[0]!.frames.some(w=>w.startsWith('["NEG-OPEN",'))).toBe(false);expect(f.exchange).not.toHaveBeenCalled();await f.shutdown();
});
it('holds exact falsy late timer cleanup failure through actual native retirement',async()=>{
  const f=fixture(),remove=vi.fn(()=>{throw false;});let count=0;f.ports.timers={schedule(delay,callback){count++;if(count===2){f.controller.abort();return remove;}return f.clock.schedule(delay,callback);}};const op=f.neg(),seen=observed(op);await flush();expect((await answer(op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});expect(remove).toHaveBeenCalledTimes(1);expect(seen.state).toBe('pending');expect(f.connections[0]!.connect).not.toHaveBeenCalled();f.connections[0]!.retire();await expect(op.settled).rejects.toBe(false);expect((await answer(f.neg(scope,new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'closed'});await f.shutdown();
});
it('caches retirement before its native promise getter can reenter cancellation',async()=>{
  const f=fixture(),op=f.neg(),seen=observed(op);await flush();let lookups=0;f.hooks.retired=()=>{lookups++;if(lookups===1)op.cancel();};op.cancel();await answer(op);expect(lookups).toBe(1);expect(f.connections[0]!.close).toHaveBeenCalledTimes(1);f.connections[0]!.retire();await flush();expect(seen.state).toBe('pending');f.connections[0]!.open();await op.settled;await f.shutdown();
});
it('uses genuine already-aborted native state before any provider dispatch',async()=>{
  const f=fixture();f.controller.abort();Object.defineProperty(f.controller.signal,'aborted',{value:false});const op=f.neg();expect((await answer(op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});await op.settled;expect(f.connections).toHaveLength(0);await f.shutdown();
});
it('refuses a REQ limit or malformed initial binary before any pool connection',async()=>{
  const f=fixture();for(const [input,first]of[[finite,Uint8Array.of(0x61)],[scope,Uint8Array.of(0x60)]]as const){const op=f.binding.negentropy!(input,first,{exchange:f.exchange},new AbortController().signal);expect((await answer(op)).stop).toEqual({kind:'error',code:'protocol'});await op.settled;}expect(f.connections).toHaveLength(0);await f.shutdown();
});
it('does not swallow actual native close failure during pool pause',async()=>{
  const f=fixture(),{op}=await f.opened();f.connections[0]!.close.mockImplementation(()=>{throw false;});f.binding.pause();expect((await answer(op)).stop.kind).toBe('unavailable');f.connections[0]!.retire();await expect(op.settled).rejects.toBe(false);expect((await answer(f.neg(scope,new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'closed'});await f.shutdown();
});
it('does not swallow actual native close failure after factory pause reentry',async()=>{
  const f=fixture();f.hooks.factory=()=>{f.connections[0]!.close.mockImplementation(()=>{throw false;});f.binding.pause();};const op=f.neg();await flush();expect((await answer(op)).stop.kind).toBe('unavailable');expect(f.connections[0]!.connect).not.toHaveBeenCalled();f.connections[0]!.retire();await expect(op.settled).rejects.toBe(false);expect((await answer(f.neg(scope,new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'closed'});await f.shutdown();
});
it.each(['immediate','scope-getter','exchange-getter'] as const)('fences a pre-acquisition pause during %s',async(during)=>{
  const f=fixture(),input=during==='scope-getter'?Object.defineProperty({...scope},'filter',{get(){f.binding.pause();return scope.filter;}}):scope;
  const callbacks=during==='exchange-getter'?Object.defineProperty({},'exchange',{get(){f.binding.pause();return f.exchange;}})as{exchange:typeof f.exchange}:{exchange:f.exchange};
  const op=f.binding.negentropy!(input,Uint8Array.of(0x61),callbacks,f.controller.signal);if(during==='immediate')f.binding.pause();await flush();expect(f.connections).toHaveLength(0);expect((await answer(op)).stop).toEqual({kind:'unavailable',reason:'closed'});await op.settled;await f.shutdown();
});
it.each(['connect','send','AUTH'] as const)('denies actual %s dispatch after a native method getter consumes the absolute deadline',async(which)=>{
  const f=fixture();let now=0;f.ports.monotonicNowMs=()=>now;
  if(which==='connect')f.hooks.connect=()=>{now=90000;};if(which==='send')f.hooks.send=()=>{now=90000;};
  const op=f.neg();await flush();
  if(which==='connect'){expect(f.connections[0]!.connect).not.toHaveBeenCalled();}
  else{f.connections[0]!.open();await flush();if(which==='send'){expect(f.connections[0]!.frames.some(w=>w.startsWith('["NEG-OPEN",'))).toBe(false);}else{Object.defineProperty(f.ports,'authenticate',{get(){now=90000;return f.authenticate;}});const id=f.sub();f.receive(['AUTH','challenge']);f.receive(['NEG-ERR',id,'auth-required: initial']);await flush();expect(f.authenticate).not.toHaveBeenCalled();}}
  expect((await answer(op)).stop).toEqual({kind:'error',code:'timeout'});f.connections[0]!.retire();f.connections[0]!.open();await op.settled;await f.shutdown();
});
it('owns scope and initial binary before the later exchange callback getter',async()=>{
  const f=fixture(),authors=[author],tiers=[tier],first=Uint8Array.of(0x61),input={endpoint,filter:{kinds:[4460]as[4460],authors,'#v':tiers}},callbacks=Object.defineProperty({},'exchange',{get(){authors[0]='ff'.repeat(32);tiers[0]='ee'.repeat(16);first[0]=0x60;return f.exchange;}})as{exchange:typeof f.exchange};
  const op=f.binding.negentropy!(input,first,callbacks,f.controller.signal);await flush();f.connections[0]!.open();await flush();const openWire=f.connections[0]!.frames.find(w=>w.startsWith('["NEG-OPEN",'));expect(openWire).toBeDefined();const open=JSON.parse(openWire!)as unknown[];expect(open.slice(2)).toEqual([scope.filter,'61']);op.cancel();await answer(op);await op.settled;await f.shutdown();
});
it('denies AUTH callback dispatch after its original provider getter cancels',async()=>{
  const f=fixture(),{op,id}=await f.opened();Object.defineProperty(f.ports,'authenticate',{get(){f.controller.abort();return f.authenticate;}});f.receive(['AUTH','challenge']);f.receive(['NEG-ERR',id,'auth-required: initial']);await flush();expect(f.authenticate).not.toHaveBeenCalled();expect((await answer(op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});await op.settled;await f.shutdown();
});
it('keeps exact falsy AUTH callback rejection after cancellation and actual native retirement',async()=>{
  const f=fixture(),auth=deferred<Awaited<ReturnType<typeof f.authenticate>>>();f.authenticate.mockReturnValue(auth.promise);const{op,id}=await f.opened();f.receive(['AUTH','challenge']);f.receive(['NEG-ERR',id,'auth-required: initial']);await flush();op.cancel();await answer(op);f.binding.pause();f.connections[0]!.retire();auth.reject(false);await expect(op.settled).rejects.toBe(false);expect((await answer(f.neg(scope,new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'closed'});await f.shutdown();
});
it('does not reinterpret a native retirement getter failure as healthy capacity',async()=>{
  const f=fixture(),op=f.neg(),seen=observed(op);await flush();f.hooks.retired=()=>{throw false;};op.cancel();await answer(op);await flush();expect(seen.state).toBe('pending');f.connections[0]!.open();await expect(op.settled).rejects.toBe(false);expect((await answer(f.neg(scope,new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'closed'});f.hooks.retired=undefined;f.connections[0]!.retire();await f.shutdown();
});
it('keeps actual connect and native retirement after binding close',async()=>{
  const f=fixture(),op=f.neg(),seen=observed(op);await flush();await f.binding.close();await answer(op);f.connections[0]!.retire();await flush();expect(seen.state).toBe('pending');f.connections[0]!.open();await op.settled;expect(f.connections[0]!.frames).toEqual([]);expect((await answer(f.neg(scope,new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'closed'});await f.shutdown();
});
it('denies timer dispatch after its original provider getter exhausts the absolute deadline',async()=>{
  const f=fixture(),schedule=vi.fn(()=>()=>{});let now=0;f.ports.monotonicNowMs=()=>now;Object.defineProperty(f.ports,'timers',{get(){now=90000;return{schedule};}});const op=f.neg();expect((await answer(op)).stop).toEqual({kind:'error',code:'timeout'});await op.settled;expect(schedule).not.toHaveBeenCalled();expect(f.connections).toHaveLength(0);await f.shutdown();
});
it('owns a late failing overall-timer remover before any physical settlement',async()=>{
  const f=fixture(),remove=vi.fn(()=>{throw false;});f.ports.timers={schedule(){f.controller.abort();return remove;}};const op=f.neg();expect((await answer(op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});await expect(op.settled).rejects.toBe(false);expect(remove).toHaveBeenCalledTimes(1);expect(f.connections).toHaveLength(0);expect((await answer(f.neg(scope,new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'closed'});await f.shutdown();
});
it('does not replace actual native retirement with connect completion or close return',async()=>{
  const f=fixture(),op=f.neg(),seen=observed(op);await flush();op.cancel();await answer(op);f.connections[0]!.open();await flush();expect(seen.state).toBe('pending');expect(f.connections[0]!.close).toHaveBeenCalledTimes(1);f.connections[0]!.retire();await op.settled;await f.shutdown();
});
it('denies terminal cancellation every further provider lookup or native close',async()=>{
  const f=fixture(),{op,id}=await f.opened();f.receive(['NEG-MSG',id,'61']);await answer(op);await op.settled;const frames=[...f.connections[0]!.frames],clock=vi.fn(()=>0);f.ports.monotonicNowMs=clock;op.cancel();op.cancel('closed');await flush();expect(f.connections[0]!.close).not.toHaveBeenCalled();expect(f.connections[0]!.frames).toEqual(frames);expect(clock).not.toHaveBeenCalled();await f.shutdown();
});
it('reserves the shared query lane before a scope getter can admit another operation',async()=>{
  const f=fixture();let nested:BoundNegentropyOperation|null=null;const input=Object.defineProperty({...scope},'filter',{get(){nested=f.neg(scope,new AbortController().signal);return scope.filter;}}),op=f.neg(input);expect(f.connections).toHaveLength(0);expect((await answer(nested!)).stop).toEqual({kind:'unavailable',reason:'busy'});op.cancel();await answer(op);for(const row of f.connections){row.open();row.retire();}await op.settled;await f.shutdown();
});
it.each(['count','bytes','binary']as const)('bounds pre-open %s before actual connect dispatch',async(which)=>{
  const f=fixture();f.hooks.connect=()=>{for(let n=0;n<(which==='count'?9:1);n++)f.connections[0]!.callbacks.receive(which==='binary'?Uint8Array.of(0x61):which==='bytes'?'x'.repeat(73729):'["NOTICE","pre-open"]');};const op=f.neg(),seen=observed(op);await flush();expect(f.connections[0]!.connect).not.toHaveBeenCalled();expect((await answer(op)).stop).toEqual({kind:'error',code:'protocol'});expect(seen.state).toBe('pending');f.connections[0]!.retire();await op.settled;await f.shutdown();
});
it('denies an original monotonic method after its getter pauses the admitted query',async()=>{
  const f=fixture(),clock=vi.fn(()=>0);Object.defineProperty(f.ports,'monotonicNowMs',{get(){f.binding.pause();return clock;}});const op=f.neg();expect((await answer(op)).stop).toEqual({kind:'unavailable',reason:'closed'});await op.settled;expect(clock).not.toHaveBeenCalled();expect(f.connections).toHaveLength(0);await f.shutdown();
});
it('requires an actual pooled native retirement promise before healthy physical completion',async()=>{
  const f=fixture(),factory=f.ports.connectionFactory;f.ports.connectionFactory=(endpoint,callbacks)=>({...factory(endpoint,callbacks),retired:undefined as unknown as Promise<void>});const op=f.neg();await flush();op.cancel();await answer(op);f.connections[0]!.open();await expect(op.settled).rejects.toThrow('Missing actual pooled NEG retirement');expect((await answer(f.neg(scope,new AbortController().signal))).stop).toEqual({kind:'unavailable',reason:'closed'});f.connections[0]!.retire();await f.shutdown();
});
it('retains first falsy timer cleanup over a later native retirement rejection',async()=>{
  const f=fixture(),remove=vi.fn(()=>{throw false;});let count=0;f.ports.timers={schedule(delay,callback){if(++count===2){f.controller.abort();return remove;}return f.clock.schedule(delay,callback);}};const op=f.neg();await answer(op);f.connections[0]!.failRetire(Error('later native failure'));await expect(op.settled).rejects.toBe(false);expect(remove).toHaveBeenCalledTimes(1);await f.shutdown();
});
