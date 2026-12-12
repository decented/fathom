import { expect,it } from 'vitest';
import { parseHostSyncMessage,parseWorkerSyncMessage } from './sync-worker-protocol';
import { captureNegentropySummary,captureNegentropyWireReply,decodeNegentropyHex,validNegentropyHex } from './sync-worker-negentropy-protocol';
import { captureWorkerScope } from './sync-worker-scope';
const scope={protocol:5,instance:'ab'.repeat(16),revision:'record',build:'build'},base={scope,request:'request-1'},filter={kinds:[4460],authors:['aa'.repeat(32)],'#v':['bb'.repeat(16)]};
const start=()=>({type:'neg-start',...base,endpoint:'wss://relay.fixture.example',filter:structuredClone(filter),initial:'61'});
const summary=()=>({stop:{kind:'finished',agreement:'peer-reported'},sentFrames:1,receivedFrames:1,binaryBytes:2});
it('captures one immutable scope and every fixed NEG message shape',()=>{
  const messages=[start(),{type:'neg-reply',...base,sequence:1,reply:{kind:'continue',frame:'61'}},{type:'neg-auth-result',...base,authId:'auth-1',result:{kind:'unavailable'}}];
  for(const message of messages){const captured=parseHostSyncMessage(message);expect(captured).not.toBeNull();expect(Object.isFrozen(captured)).toBe(true);expect(Object.isFrozen(captured!.scope)).toBe(true);}
  for(const message of[{type:'neg-exchange',...base,sequence:1,frame:'61'},{type:'neg-authenticate',...base,authId:'auth-1',endpoint:'wss://relay.fixture.example',challenge:'c'},{type:'neg-result',...base,result:summary()},{type:'neg-settled',...base},{type:'neg-retirement-failed',...base}])expect(parseWorkerSyncMessage(message)).not.toBeNull();
});
it.each([0,1,2,3,4,6])('rejects incompatible Worker protocol %s without downgrade',protocol=>{
  expect(parseHostSyncMessage({...start(),scope:{...scope,protocol}})).toBeNull();expect(parseWorkerSyncMessage({type:'neg-settled',...base,scope:{...scope,protocol}})).toBeNull();
});
it.each(['scope','request','endpoint','filter','initial'])('rejects a missing NEG start %s',key=>{
  const message:Record<string,unknown>=start();delete message[key];expect(parseHostSyncMessage(message)).toBeNull();
});
it.each(['extra','limit','inventedScope'])('rejects unknown NEG start extension %s',key=>expect(parseHostSyncMessage({...start(),[key]:true})).toBeNull());
it('owns filter arrays and the earlier scope before later caller getters can mutate them',()=>{
  const authors=['aa'.repeat(32)],sourceScope={...scope},message={...start(),scope:sourceScope,filter:{kinds:[4460],authors,get '#v'(){authors[0]='ff'.repeat(32);sourceScope.revision='later';return['bb'.repeat(16)];}}};const captured=parseHostSyncMessage(message);expect(captured?.type).toBe('neg-start');if(captured?.type!=='neg-start')throw Error('fixture');expect(captured.filter.authors).toEqual(['aa'.repeat(32)]);expect(captured.scope.revision).toBe('record');expect(Object.isFrozen(captured.filter.authors)).toBe(true);
});
it.each([{}, {kinds:[1]}, {kinds:[4460],authors:[], '#v':['bb'.repeat(16)]},{...filter,limit:1},{...filter,ids:[]},{...filter,ids:['cc'.repeat(32),'cc'.repeat(32)]},{...filter,since:2,until:1}])('refuses malformed or REQ-limited NEG filters %j',value=>expect(parseHostSyncMessage({...start(),filter:value})).toBeNull());
it.each([['empty',''],['version','60'],['odd','610'],['uppercase','61AA'],['nonhex','61zz'],['oversized','61'+'00'.repeat(32768)]])('rejects malformed or oversized immutable IPC hex %s',(_label,value)=>{
  expect(validNegentropyHex(value)).toBe(false);expect(decodeNegentropyHex(value)).toBeNull();expect(parseHostSyncMessage({...start(),initial:value})).toBeNull();expect(parseWorkerSyncMessage({type:'neg-exchange',...base,sequence:1,frame:value})).toBeNull();
});
it('admits exactly32768 owned V1 bytes and cannot alias caller binary storage',()=>{
  const value='61'+'00'.repeat(32767),frame=decodeNegentropyHex(value);expect(validNegentropyHex(value)).toBe(true);expect(frame).toHaveLength(32768);frame![0]=0x60;expect(decodeNegentropyHex(value)![0]).toBe(0x61);expect(parseHostSyncMessage({...start(),initial:Uint8Array.of(0x61)})).toBeNull();
});
it.each([0,-1,1.5,65,Infinity])('rejects exchange sequence %s on both IPC directions',sequence=>{
  expect(parseWorkerSyncMessage({type:'neg-exchange',...base,sequence,frame:'61'})).toBeNull();expect(parseHostSyncMessage({type:'neg-reply',...base,sequence,reply:{kind:'finished'}})).toBeNull();
});
it('keeps the exact closed exchange reply alternatives and refuses hidden metadata',()=>{
  for(const kind of['finished','bounded','invalid','unavailable'])expect(captureNegentropyWireReply({kind})).toEqual({kind});expect(captureNegentropyWireReply({kind:'continue',frame:'61'})).toEqual({kind:'continue',frame:'61'});
  for(const value of[{kind:'finished',ids:[]},{kind:'continue',frame:'61',have:[]},{kind:'continue',frame:'60'},{kind:'unknown'},null])expect(captureNegentropyWireReply(value)).toBeNull();
});
it.each([{sentFrames:66},{receivedFrames:65},{sentFrames:66,binaryBytes:130},{receivedFrames:65,binaryBytes:130},{binaryBytes:4194305},{sentFrames:-1},{receivedFrames:0.5},{binaryBytes:1},{relayComplete:'complete'},{stop:{kind:'finished',agreement:'verified'}},{stop:{kind:'refused',reason:'server private explanation'}}])('rejects widened or impossible NEG summary %j',patch=>expect(captureNegentropySummary({...summary(),...patch})).toBeNull());
it('owns fixed summary reasons without a completeness or peer-text extension',()=>{
  const value={...summary(),stop:{kind:'bounded',reason:'local-budget'}},captured=captureNegentropySummary(value);value.stop.reason='arbitrary server text';expect(captured?.stop).toEqual({kind:'bounded',reason:'local-budget'});expect(Object.isFrozen(captured)).toBe(true);expect(Object.isFrozen(captured?.stop)).toBe(true);expect(captureNegentropySummary({...summary(),sentFrames:65,receivedFrames:64,binaryBytes:4194304})).not.toBeNull();
});
it('bounds AUTH IDs and UTF8 challenge bytes and never transmits an arbitrary failure cause',()=>{
  const message={type:'neg-authenticate',...base,authId:'auth-1',endpoint:'wss://relay.fixture.example',challenge:'é'.repeat(512)};expect(parseWorkerSyncMessage(message)).not.toBeNull();expect(parseWorkerSyncMessage({...message,challenge:'é'.repeat(513)})).toBeNull();expect(parseWorkerSyncMessage({...message,authId:'not allowed'})).toBeNull();expect(parseWorkerSyncMessage({type:'neg-retirement-failed',...base,cause:false})).toBeNull();expect(parseWorkerSyncMessage({type:'neg-settled',...base,result:summary()})).toBeNull();
});
it('rejects scope extensions and owns primitive incarnation fields',()=>{
  expect(captureWorkerScope({...scope,grant:true})).toBeNull();const source={...scope},captured=captureWorkerScope(source);source.instance='ff'.repeat(16);expect(captured?.instance).toBe('ab'.repeat(16));expect(Object.isFrozen(captured)).toBe(true);
});
it('bounds signed NEG AUTH wire by UTF8 bytes before Worker handoff',()=>{
  const message={type:'neg-auth-result',...base,authId:'auth-1',result:{kind:'signed',eventId:'cc'.repeat(32),eventWire:'é'.repeat(8192)}};
  expect(parseHostSyncMessage(message)).not.toBeNull();
  expect(parseHostSyncMessage({...message,result:{...message.result,eventWire:'é'.repeat(8193)}})).toBeNull();
});
