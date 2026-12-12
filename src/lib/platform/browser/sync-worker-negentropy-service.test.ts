import { expect,it,vi } from 'vitest';
import { createSyncWorkerService } from './sync-worker-service';
import type { RelayBinding } from './relay-binding';
import type { WorkerSyncMessage,WorkerScope } from './sync-worker-protocol';
import type { BoundNegentropySummary } from './finite-negentropy-binding';
import type { DeviceAuthResult,DeviceAuthRequest } from '../../core/sync/relay-protocol';
const endpoint='wss://relay.fixture.example',scope:WorkerScope={protocol:5,instance:'ab'.repeat(16),revision:'record',build:'build'},filter={kinds:[4460]as[4460],authors:['aa'.repeat(32)],'#v':['bb'.repeat(16)]};
const flush=async()=>{for(let i=0;i<100;i++)await Promise.resolve();};
function deferred<T>(){let resolve!:(value:T)=>void,reject!:(cause:unknown)=>void;const promise=new Promise<T>((a,b)=>{resolve=a;reject=b;});void promise.catch(()=>{});return{promise,resolve,reject};}
const summary=():BoundNegentropySummary=>({stop:{kind:'finished',agreement:'peer-reported'},sentFrames:1,receivedFrames:1,binaryBytes:2});
function harness(){
  const post=vi.fn<(message:WorkerSyncMessage)=>void>(),result=deferred<BoundNegentropySummary>(),settled=deferred<void>(),cancel=vi.fn();let call:Parameters<NonNullable<RelayBinding['negentropy']>>|null=null,auth!: (request:DeviceAuthRequest,signal:AbortSignal)=>Promise<DeviceAuthResult>;
  const binding:RelayBinding={send:vi.fn<RelayBinding['send']>(async()=>({kind:'accepted'})),subscribeConnection:()=>()=>{},pause:vi.fn(),close:vi.fn(async()=>{}),negentropy:vi.fn<NonNullable<RelayBinding['negentropy']>>((...args)=>{call=args;return{result:result.promise,settled:settled.promise,cancel};})};
  const service=createSyncWorkerService({build:scope.build,post,binding(input){auth=input.authenticate;return binding;}});
  const start=(request='request-1')=>service.receive({type:'neg-start',scope,request,endpoint,filter,initial:'61'});
  const send=(message:unknown)=>service.receive(message),init=()=>send({type:'init',scope,relays:[endpoint],media:[]});
  const current=()=>{expect(call).not.toBeNull();return call!;};const messages=()=>post.mock.calls.map(([message])=>message);
  return{post,result,settled,cancel,binding,service,start,send,init,current,messages,authenticate:(challenge='challenge')=>auth({endpoint,challenge},new AbortController().signal)};
}
it('requires protocol5 and configured endpoints before invoking the pool adapter',async()=>{
  const h=harness();h.init();h.send({type:'neg-start',scope:{...scope,protocol:4},request:'old',endpoint,filter,initial:'61'});h.send({type:'neg-start',scope,request:'foreign',endpoint:'wss://other.fixture.example',filter,initial:'61'});expect(h.binding.negentropy).not.toHaveBeenCalled();h.start();expect(h.binding.negentropy).toHaveBeenCalledTimes(1);expect(h.current()[0]).toEqual({endpoint,filter});expect([...h.current()[1]]).toEqual([0x61]);h.result.resolve(summary());h.settled.resolve();await flush();await h.service.close();
});
it('separates logical NEG result from actual binding retirement',async()=>{
  const h=harness();h.init();h.start();h.result.resolve(summary());await flush();expect(h.messages().filter(m=>m.type==='neg-result')).toHaveLength(1);expect(h.messages().filter(m=>m.type==='neg-settled')).toHaveLength(0);h.settled.resolve();await flush();expect(h.messages().filter(m=>m.type==='neg-settled')).toHaveLength(1);await h.service.close();
});
it('uses one exchange credit and only the correlated closed host reply resolves it',async()=>{
  const h=harness();h.init();h.start();const callback=h.current()[2].exchange,signal=h.current()[3],first=callback(Uint8Array.of(0x61),signal);await flush();expect(h.messages().at(-1)).toMatchObject({type:'neg-exchange',sequence:1,frame:'61'});let done=false;void first.then(()=>{done=true;});h.send({type:'neg-reply',scope,request:'other',sequence:1,reply:{kind:'finished'}});h.send({type:'neg-reply',scope,request:'request-1',sequence:2,reply:{kind:'finished'}});await flush();expect(done).toBe(false);h.send({type:'neg-reply',scope,request:'request-1',sequence:1,reply:{kind:'finished'}});expect(await first).toEqual({kind:'finished'});const next=callback(Uint8Array.of(0x61),signal);await flush();expect(h.messages().at(-1)).toMatchObject({sequence:2});h.send({type:'neg-reply',scope,request:'request-1',sequence:2,reply:{kind:'continue',frame:'6100'}});expect(await next).toEqual({kind:'continue',frame:Uint8Array.of(0x61,0)});h.result.resolve(summary());h.settled.resolve();await flush();await h.service.close();
});
it('never reports successful settlement for a failed actual binding promise',async()=>{
  const h=harness();h.init();h.start();h.result.resolve(summary());h.settled.reject(false);await flush();expect(h.messages().filter(m=>m.type==='neg-retirement-failed')).toHaveLength(1);expect(h.messages().filter(m=>m.type==='neg-settled')).toHaveLength(0);expect(h.messages().filter(m=>m.type==='neg-retirement-failed')[0]).not.toHaveProperty('cause');await h.service.close();
});
it('cancels pending exchange and AUTH handoffs without freeing the physical operation',async()=>{
  const h=harness();h.init();h.start();const pending=h.current()[2].exchange(Uint8Array.of(0x61),h.current()[3]),auth=h.authenticate();await flush();h.send({type:'cancel',scope,request:'request-1'});expect(await pending).toEqual({kind:'unavailable'});expect(await auth).toEqual({kind:'unavailable',reason:'cancelled'});expect(h.cancel).toHaveBeenCalledTimes(1);expect(h.current()[3].aborted).toBe(true);expect(h.messages().filter(m=>m.type==='neg-settled')).toHaveLength(0);h.start('busy');expect(h.binding.negentropy).toHaveBeenCalledTimes(1);h.result.resolve(summary());h.settled.resolve();await flush();expect(h.messages().some(m=>m.type==='neg-settled'&&m.request==='request-1')).toBe(true);await h.service.close();
});
it('fails an overlapping binding exchange instead of manufacturing another credit',async()=>{
  const h=harness();h.init();h.start();const callback=h.current()[2].exchange,signal=h.current()[3],first=callback(Uint8Array.of(0x61),signal),second=callback(Uint8Array.of(0x61),signal);expect(await first).toEqual({kind:'unavailable'});expect(await second).toEqual({kind:'unavailable'});expect(h.messages().filter(m=>m.type==='neg-exchange')).toHaveLength(1);expect(h.messages().filter(m=>m.type==='neg-retirement-failed')).toHaveLength(1);h.settled.resolve();await flush();expect(h.messages().filter(m=>m.type==='neg-settled')).toHaveLength(0);await h.service.close();
});
it('reserves the operation before a reentrant binding method getter can cancel it',async()=>{
  const h=harness(),dispatch=vi.fn<NonNullable<RelayBinding['negentropy']>>();h.init();Object.defineProperty(h.binding,'negentropy',{get(){h.send({type:'cancel',scope,request:'request-1'});return dispatch;}});h.start();expect(dispatch).not.toHaveBeenCalled();expect(h.messages().filter(m=>m.type==='neg-result')).toHaveLength(1);expect(h.messages().filter(m=>m.type==='neg-settled')).toHaveLength(1);await h.service.close();
});
it('adopts late binding promises after cancellation during factory invocation',async()=>{
  const h=harness();h.init();vi.mocked(h.binding.negentropy!).mockImplementation(()=>{h.send({type:'cancel',scope,request:'request-1'});return{result:h.result.promise,settled:h.settled.promise,cancel:h.cancel};});h.start();expect(h.cancel).toHaveBeenCalledTimes(1);expect(h.messages().filter(m=>m.type==='neg-settled')).toHaveLength(0);h.result.resolve(summary());h.settled.resolve();await flush();expect(h.messages().filter(m=>m.type==='neg-settled')).toHaveLength(1);await h.service.close();
});
it('keeps AUTH in its exact operation and endpoint purpose',async()=>{
  const h=harness();h.init();h.start();const pending=h.authenticate('one');await flush();const request=h.messages().find(m=>m.type==='neg-authenticate');expect(request).toBeDefined();if(request?.type!=='neg-authenticate')throw Error('fixture');expect(request.endpoint).toBe(endpoint);h.send({type:'neg-auth-result',scope,request:'other',authId:request.authId,result:{kind:'unavailable'}});let done=false;void pending.then(()=>{done=true;});await flush();expect(done).toBe(false);h.send({type:'neg-auth-result',scope,request:'request-1',authId:request.authId,result:{kind:'unavailable'}});expect(await pending).toEqual({kind:'unavailable',reason:'signer-unreachable'});h.result.resolve(summary());h.settled.resolve();await flush();await h.service.close();
});
