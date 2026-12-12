import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { createNegentropyClient } from '../../core/sync/negentropy/client';
import { casePoints, referenceCases } from '../../../../test/negentropy/reference-cases';
import provenance from '../../../../test/negentropy/provenance.json';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { fromHex } from '../../core/bytes';
import { wireJson } from '../../core/events/wire';
import { fakeClock } from '../../../../test/fake-signer/clock';
import { captureNegentropyFrame, captureNegentropyScope, negentropyHex, negentropyRefusalNotice, parseNegentropyFrame, NEG_FIRST_REPLY_MS, NEG_FRAME_BYTES } from './finite-negentropy-parser';
import { startFiniteNegentropy } from './finite-negentropy';
import type { FiniteNegentropyPorts, NegentropyExchangeReply, NegentropyQueryScope } from './finite-negentropy-types';
const secret = fromHex('01'.repeat(32),32), author = getPublicKey(secret), endpoint = 'wss://relay.fixture.example', tier = 'ab'.repeat(16), NOW = 1800000000;
const scope: NegentropyQueryScope = { endpoint, filter: { kinds: [4460], authors: [author], '#v': [tier] } };
const first = () => Uint8Array.of(0x61), flush = async () => { for (let i=0;i<100;i++) await Promise.resolve(); };
async function answer(operation: ReturnType<typeof startFiniteNegentropy>) {
  const observed:{value?:Awaited<typeof operation.result>}={};void operation.result.then(value=>{observed.value=value;});
  await flush();expect(observed.value).toBeDefined();return observed.value!;
}
function authWire(frames: readonly string[]): string { const wire=frames.find(value=>value.startsWith('["AUTH",'));expect(wire).toBeDefined();return wire!; }
function deferred<T>() { let resolve!: (value: T) => void, reject!: (reason: unknown) => void; const promise = new Promise<T>((a,b) => { resolve=a; reject=b; }); return { promise, resolve, reject }; }
function fixture(input: NegentropyQueryScope = scope, initial: Uint8Array = first()) {
  const clock = fakeClock(0), controller = new AbortController(), frames: string[] = []; let serial = 0, active = true;
  const ports: FiniteNegentropyPorts = {
    sendWire: vi.fn((wire) => { frames.push(wire); }), exchange: vi.fn(async () => ({ kind: 'finished' as const })),
    authenticate: vi.fn(async request => { const event = finalizeEvent({ kind: 22242, created_at: NOW, tags: [['relay',request.endpoint],['challenge',request.challenge]], content: '' },secret); return { kind: 'signed' as const, eventId: event.id, eventWire: wireJson(event) }; }),
    retire: vi.fn(async () => {}), active: vi.fn(() => active), nextSubscription: vi.fn(() => `neg-${++serial}`), monotonicNowMs: () => clock.nowMs(), nowSeconds: () => NOW, timers: clock,
  };
  const op = startFiniteNegentropy(input,initial,ports,controller.signal);
  return { op,ports,clock,controller,frames, active(value: boolean) { active=value; }, message(hex='61',id=`neg-${serial}`) { op.receive(JSON.stringify(['NEG-MSG',id,hex])); }, refused(reason: string,id=`neg-${serial}`) { op.receive(JSON.stringify(['NEG-ERR',id,reason])); } };
}
describe('bounded NEG scope and wire capture',() => {
  it('owns author/tier/ID arrays before later getters and emits one no-limit conjunctive scope',() => {
    const authors=[author], tiers=[tier], ids=['cc'.repeat(32)];
    const input = { endpoint, filter: { kinds: [4460] as const, authors, '#v': tiers, ids, get since() { authors[0]='ff'.repeat(32);tiers[0]='ee'.repeat(16);ids[0]='dd'.repeat(32);return 1; }, until: 2 } };
    const captured=captureNegentropyScope(input); expect(captured?.filter).toEqual({ kinds:[4460],authors:[author],'#v':[tier],ids:['cc'.repeat(32)],since:1,until:2 });
    expect(captured?.filter).not.toHaveProperty('limit'); expect(Object.isFrozen((captured?.filter as { authors?: unknown } | undefined)?.authors)).toBe(true);
    expect(captureNegentropyScope({ endpoint,filter:{...scope.filter,limit:1} } as NegentropyQueryScope)).toBeNull();
  });
  it('copies exact intrinsic nonshared binary ranges and refuses empty/oversize/wrong-version input',() => {
    const bytes=Uint8Array.of(0,0x61,0xab,0), range=bytes.subarray(1,3), captured=captureNegentropyFrame(range); expect(captured).toEqual(Uint8Array.of(0x61,0xab)); bytes.fill(0); expect(captured?.[0]).toBe(0x61);
    const exact=new Uint8Array(NEG_FRAME_BYTES);exact[0]=0x61;expect(captureNegentropyFrame(exact)).toHaveLength(NEG_FRAME_BYTES);
    for(const invalid of [new Uint8Array(),new Uint8Array(32769),Uint8Array.of(0x60),[],null]) expect(captureNegentropyFrame(invalid)).toBeNull();
    const shared=new Uint8Array(new SharedArrayBuffer(1));shared[0]=0x61;expect(captureNegentropyFrame(shared)).toBeNull();
    expect(negentropyHex(Uint8Array.of(0x61,0xab))).toBe('61ab');
  });
  it('bounds and correlates before interpreting peer data and never returns server text',() => {
    expect(parseNegentropyFrame('["NEG-MSG","n","61AB"]','n')).toEqual({kind:'message',frame:Uint8Array.of(0x61,0xab)});
    expect(parseNegentropyFrame('["NEG-MSG","old",{"untrusted":"payload"}]','n').kind).toBe('other');
    expect(parseNegentropyFrame('["NEG-ERR","n","blocked: sensitive diagnostic",123]','n')).toEqual({kind:'refused',reason:'blocked'});
    for(const raw of ['["NEG-MSG","n","61f"]','["NEG-MSG","n","61gg"]','["NEG-MSG","n","61\\r\\n"]','["NEG-MSG","n","60"]','["NEG-ERR","n","closed: x",1]','["NEG-MSG","n",[]]']) expect(parseNegentropyFrame(raw,'n').kind).toBe('invalid');
    expect(parseNegentropyFrame(JSON.stringify(['NEG-MSG','n','61'+'00'.repeat(NEG_FRAME_BYTES)]),'n')).toEqual({kind:'invalid',reason:'frame-limit'});
  });
});
describe('keyless finite NEG operation',() => {
  it('constructs inertly, exchanges one response, sends CLOSE and reports only peer agreement',async () => {
    const f=fixture(); expect(f.ports.active).not.toHaveBeenCalled();expect(f.frames).toEqual([]); await flush();
    expect(JSON.parse(f.frames[0]!)).toEqual(['NEG-OPEN','neg-1',scope.filter,'61']);f.message();
    expect(await answer(f.op)).toEqual({stop:{kind:'finished',agreement:'peer-reported'},sentFrames:1,receivedFrames:1,binaryBytes:2});await f.op.settled;
    expect(f.frames.at(-1)).toBe('["NEG-CLOSE","neg-1"]');expect(f.ports.retire).not.toHaveBeenCalled();
  });
  it('cancels before deferred start without provider callbacks',async () => {
    const f=fixture();f.op.cancel();expect(await answer(f.op)).toMatchObject({stop:{kind:'unavailable',reason:'cancelled'},sentFrames:0});await f.op.settled;
    expect(f.frames).toEqual([]);expect(f.ports.active).not.toHaveBeenCalled();expect(f.ports.retire).not.toHaveBeenCalled();
  });
  it('allows one actual host exchange and owns its late result across cancellation',async () => {
    const f=fixture(),body=deferred<NegentropyExchangeReply>();vi.mocked(f.ports.exchange).mockReturnValue(body.promise);await flush();f.message();await flush();
    f.op.cancel();expect((await answer(f.op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});let settled=false;void f.op.settled.then(()=>{settled=true;});await flush();expect(settled).toBe(false);
    body.resolve({kind:'continue',frame:Uint8Array.of(0x61,0xff)});await f.op.settled;expect(f.frames.filter(s=>s.startsWith('["NEG-MSG"'))).toEqual([]);
  });
  it('requires strict alternating credit and drains the original exchange after an unsolicited second response',async () => {
    const f=fixture(),body=deferred<NegentropyExchangeReply>();vi.mocked(f.ports.exchange).mockReturnValue(body.promise);await flush();f.message();await flush();f.message();
    expect(f.ports.exchange).toHaveBeenCalledTimes(1);expect((await answer(f.op)).stop).toEqual({kind:'error',code:'protocol'});let settled=false;void f.op.settled.then(()=>{settled=true;});await flush();expect(settled).toBe(false);
    body.resolve({kind:'finished'});await f.op.settled;
  });
  it('authenticates only an initial refusal and retries identical scope/frame under a fresh NEG ID',async () => {
    const f=fixture();await flush();f.op.receive('["AUTH","challenge"]');f.refused('auth-required: authenticate');await flush();
    const auth=JSON.parse(authWire(f.frames))[1] as {id:string};f.op.receive(JSON.stringify(['OK',auth.id,true,'']));await flush();
    const opens=f.frames.filter(s=>s.startsWith('["NEG-OPEN"')).map(s=>JSON.parse(s));expect(opens).toHaveLength(2);expect(opens[0].slice(2)).toEqual(opens[1].slice(2));expect(opens[1][1]).toBe('neg-2');
    f.message('61','neg-1');expect(f.ports.exchange).not.toHaveBeenCalled();f.message();expect((await answer(f.op)).stop).toEqual({kind:'finished',agreement:'peer-reported'});await f.op.settled;
  });
  it('does not restart the host engine or obtain AUTH after any reconciliation data',async () => {
    const f=fixture();vi.mocked(f.ports.exchange).mockResolvedValue({kind:'continue',frame:first()});await flush();f.message();await flush();f.op.receive('["AUTH","challenge"]');f.refused('auth-required: later');await flush();expect(f.ports.authenticate).not.toHaveBeenCalled();
    expect((await answer(f.op)).stop).toEqual({kind:'refused',reason:'auth-required'});await f.op.settled;expect(f.ports.authenticate).not.toHaveBeenCalled();expect(f.frames.filter(s=>s.startsWith('["NEG-OPEN"'))).toHaveLength(1);
  });
  it('bounds monotonic total time and initial AUTH wait',async () => {
    const f=fixture();await flush();await f.clock.advance(90000);expect((await answer(f.op)).stop).toEqual({kind:'error',code:'timeout'});await f.op.settled;
    const g=fixture();await flush();g.refused('auth-required: wait');await g.clock.advance(15000);expect((await answer(g.op)).stop).toEqual({kind:'error',code:'timeout'});await g.op.settled;
  });
  it('keeps exact first falsy cleanup failure and actual native retirement pending',async () => {
    const f=fixture(),native=deferred<void>();vi.mocked(f.ports.retire).mockReturnValue(native.promise);await flush();
    vi.mocked(f.ports.sendWire).mockImplementation(()=>{throw false;});f.op.cancel();expect((await answer(f.op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});let settled=false;void f.op.settled.catch(()=>{settled=true;});await flush();expect(settled).toBe(false);expect(f.ports.retire).toHaveBeenCalledTimes(1);
    native.resolve();await expect(f.op.settled).rejects.toBe(false);
  });
});

describe('fixed bounds, ownership and physical retirement',() => {
  it('owns initial input before deferred startup and host continuation before later active callbacks',async () => {
    const input=Uint8Array.of(0x61,0xaa), f=fixture(scope,input);input.fill(0);await flush();expect(JSON.parse(f.frames[0]!)[3]).toBe('61aa');
    const reply=Uint8Array.of(0x61,0xbb);let returned=false;
    vi.mocked(f.ports.exchange).mockImplementation(async()=>{returned=true;return {kind:'continue',frame:reply};});
    let reads=0;vi.mocked(f.ports.active).mockImplementation(()=>{if(returned&&++reads===4)reply.fill(0);return true;});
    f.message();await flush();expect(f.frames.some(s=>s.includes('"NEG-MSG"')&&s.includes('61bb'))).toBe(true);f.op.cancel();await f.op.settled;
  });
  it('uses intrinsic native cancellation even when the public signal is shadowed',async () => {
    const f=fixture();Object.defineProperty(f.controller.signal,'aborted',{value:false});await flush();f.controller.abort();
    expect((await answer(f.op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});await f.op.settled;const calls=vi.mocked(f.ports.active).mock.calls.length;f.message();expect(f.ports.active).toHaveBeenCalledTimes(calls);
  });
  it('refuses malformed scope/initial frame before touching providers',async () => {
    const f=fixture({...scope,filter:{...scope.filter,limit:1}} as NegentropyQueryScope),g=fixture(scope,Uint8Array.of(0x60));
    for(const h of [f,g]) {expect((await answer(h.op)).stop).toEqual({kind:'error',code:'protocol'});await h.op.settled;expect(h.ports.active).not.toHaveBeenCalled();expect(h.ports.sendWire).not.toHaveBeenCalled();expect(h.ports.retire).not.toHaveBeenCalled();}
  });
  it('owns an input subclass without its length/buffer/slice/iterator/species overrides',() => {
    class Hostile extends Uint8Array {get byteLength(){return 1;}get buffer(){return new ArrayBuffer(1);}slice():never{throw Error('slice');}static get [Symbol.species](){throw Error('species');}}
    const bytes=new Hostile(32769);bytes[0]=0x61;expect(captureNegentropyFrame(bytes)).toBeNull();
    const valid=new Hostile(2);valid[0]=0x61;valid[1]=0x77;expect(captureNegentropyFrame(valid)).toEqual(Uint8Array.of(0x61,0x77));
    const buffer=Reflect.construct(ArrayBuffer,[1,{maxByteLength:2}]) as ArrayBuffer;const resizable=new Uint8Array(buffer);resizable[0]=0x61;Object.defineProperty(buffer,'resizable',{value:false});expect(captureNegentropyFrame(resizable)).toBeNull();
    const detached=first();structuredClone(detached.buffer,{transfer:[detached.buffer]});expect(captureNegentropyFrame(detached)).toBeNull();
  });
  it('captures maximum fixed filter scope without iterators, truncation or a REQ limit',async () => {
    const authors=Array.from({length:2048},(_,n)=>n.toString(16).padStart(64,'0')),tiers=Array.from({length:512},(_,n)=>n.toString(16).padStart(32,'0')),ids=Array.from({length:256},(_,n)=>n.toString(16).padStart(64,'0'));
    authors[Symbol.iterator]=()=>{throw Error('iterator');};tiers[Symbol.iterator]=()=>{throw Error('iterator');};ids[Symbol.iterator]=()=>{throw Error('iterator');};
    const input={endpoint,filter:{kinds:[4460] as const,authors,'#v':tiers,ids,since:1,until:2}},f=fixture(input);await flush();
    const wire=JSON.parse(f.frames[0]!);expect(wire[2].authors).toHaveLength(2048);expect(wire[2]['#v']).toHaveLength(512);expect(wire[2].ids).toHaveLength(256);expect(wire[2]).not.toHaveProperty('limit');f.op.cancel();await f.op.settled;
  });
  it.each(['limit','extra','OR','bad-time','empty-authors','bad-ids'] as const)('refuses closed scope %s',change => {
    const filter:Record<string,unknown>={...scope.filter};if(change==='limit')filter.limit=128;if(change==='extra')filter.other=true;if(change==='OR')filter.filters=[scope.filter];if(change==='bad-time'){filter.since=2;filter.until=1;}if(change==='empty-authors')filter.authors=[];if(change==='bad-ids')filter.ids=[];
    expect(captureNegentropyScope({endpoint,filter} as NegentropyQueryScope)).toBeNull();
  });
  it('accepts exact binary/turn caps and finishes on the64th peer reply',async () => {
    const frame=new Uint8Array(NEG_FRAME_BYTES);frame[0]=0x61;const f=fixture(scope,frame);let turns=0;
    vi.mocked(f.ports.exchange).mockImplementation(async()=>++turns===64?{kind:'finished'}:{kind:'continue',frame});await flush();
    const hex=negentropyHex(frame);for(let n=0;n<64;n++){f.message(hex);await flush();}
    expect(await answer(f.op)).toEqual({stop:{kind:'finished',agreement:'peer-reported'},sentFrames:64,receivedFrames:64,binaryBytes:4194304});await f.op.settled;
  });
  it('bounds a requested65th turn before reading the continuation getter',async () => {
    const f=fixture();let turns=0,finalReads=0;vi.mocked(f.ports.exchange).mockImplementation(async()=>{turns++;return {kind:'continue',get frame(){if(turns===64)finalReads++;return first();}};});await flush();
    for(let n=0;n<64;n++){f.message();await flush();}
    expect(finalReads).toBe(0);expect(f.frames.filter(s=>s.startsWith('["NEG-MSG"'))).toHaveLength(63);expect((await answer(f.op)).stop).toEqual({kind:'bounded',reason:'turn-limit'});await f.op.settled;expect(f.ports.exchange).toHaveBeenCalledTimes(64);
  });
  it('counts the initial AUTH retry toward aggregate binary bytes',async () => {
    const frame=new Uint8Array(NEG_FRAME_BYTES);frame[0]=0x61;const f=fixture(scope,frame);vi.mocked(f.ports.exchange).mockResolvedValue({kind:'continue',frame});await flush();
    f.op.receive('["AUTH","c"]');f.refused('auth-required: c');await flush();const auth=JSON.parse(authWire(f.frames))[1] as {id:string};f.op.receive(JSON.stringify(['OK',auth.id,true,'']));await flush();
    for(let n=0;n<64;n++){f.message(negentropyHex(frame));await flush();}
    expect(await answer(f.op)).toMatchObject({stop:{kind:'bounded',reason:'byte-limit'},binaryBytes:4194304,receivedFrames:63});await f.op.settled;expect(f.ports.exchange).toHaveBeenCalledTimes(63);
  });
  it.each(['count','bytes'] as const)('bounds unrelated controls by %s without calling the host engine',async which => {
    const f=fixture();await flush();const text=JSON.stringify(['NOTICE',which==='count'?'n':'x'.repeat(16000)]);const count=which==='count'?1025:70;
    const observation:{value?:Awaited<typeof f.op.result>}={};void f.op.result.then(value=>{observation.value=value;});
    for(let n=0;n<count;n++){f.op.receive(text);if((which==='count'&&n===1023)||(which==='bytes'&&n===64)){await flush();expect(observation.value).toBeUndefined();}}
    await flush();expect(observation.value?.stop).toEqual({kind:'bounded',reason:'control-limit'});await f.op.settled;expect(f.ports.exchange).not.toHaveBeenCalled();
  });
  it('does not postpone the absolute deadline when timer lookup consumes time',async () => {
    const f=fixture(),scheduled=vi.spyOn(f.clock,'schedule');let touched=false;Object.defineProperty(f.ports,'timers',{get(){if(!touched){touched=true;void f.clock.advance(89999);}return f.clock;}});await flush();
    expect(scheduled).toHaveBeenLastCalledWith(1,expect.any(Function));await f.clock.advance(1);expect((await answer(f.op)).stop).toEqual({kind:'error',code:'timeout'});await f.op.settled;
  });
  it.each([NaN,-1,Number.MAX_SAFE_INTEGER] as const)('refuses unsafe monotonic clock %s before a frame',async value => {
    const f=fixture();f.ports.monotonicNowMs=()=>value;expect((await answer(f.op)).stop).toEqual({kind:'error',code:'protocol'});await f.op.settled;expect(f.frames).toEqual([]);
  });
  it('refuses a backwards monotonic clock before another exchange',async () => {
    const f=fixture();await flush();await f.clock.advance(10);f.op.receive('["NOTICE","advance"]');f.ports.monotonicNowMs=()=>9;f.message();expect((await answer(f.op)).stop).toEqual({kind:'error',code:'protocol'});await f.op.settled;expect(f.ports.exchange).not.toHaveBeenCalled();
  });
  it.each(['sendWire','exchange','authenticate','nextSubscription'] as const)('checks cancellation after the %s provider getter before dispatch',async name => {
    const f=fixture();if(name==='exchange'||name==='authenticate')await flush();const original=f.ports[name],dispatch=vi.fn(original as (...args:never[])=>unknown);
    Object.defineProperty(f.ports,name,{get(){f.op.cancel();return dispatch;}});
    if(name==='exchange')f.message();if(name==='authenticate'){f.op.receive('["AUTH","c"]');f.refused('auth-required: x');}
    expect((await answer(f.op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});await f.op.settled;
    // Fixed NEG-CLOSE cleanup may use sendWire after revocation; data must not dispatch.
    if(name==='sendWire')expect(dispatch.mock.calls.every(call=>String(call[0]).startsWith('["NEG-CLOSE"'))).toBe(true);else expect(dispatch).not.toHaveBeenCalled();
  });
  it('withdraws currentness before new data and never reads reply frame after a retiring kind getter',async () => {
    const f=fixture();await flush();let reads=0;vi.mocked(f.ports.exchange).mockResolvedValue({get kind(){f.active(false);return 'continue' as const;},get frame(){reads++;return first();}});
    f.message();expect((await answer(f.op)).stop).toEqual({kind:'unavailable',reason:'stale-scope'});await f.op.settled;expect(reads).toBe(0);expect(f.frames.filter(s=>s.startsWith('["NEG-MSG"'))).toEqual([]);
  });
  it.each(['exchange','AUTH','send'] as const)('owns actual deferred %s work after external cancellation',async phase => {
    const f=fixture(),body=deferred<unknown>();
    if(phase==='exchange')vi.mocked(f.ports.exchange).mockReturnValue(body.promise as Promise<NegentropyExchangeReply>);
    if(phase==='AUTH')vi.mocked(f.ports.authenticate).mockReturnValue(body.promise as ReturnType<FiniteNegentropyPorts['authenticate']>);
    if(phase==='send'){const send=vi.mocked(f.ports.sendWire).getMockImplementation()!;vi.mocked(f.ports.sendWire).mockImplementation((wire,signal)=>{f.frames.push(wire);return wire.startsWith('["NEG-OPEN"')?body.promise as Promise<void>:send(wire,signal);});}
    await flush();if(phase==='exchange')f.message();if(phase==='AUTH'){f.op.receive('["AUTH","c"]');f.refused('auth-required: x');}await flush();f.controller.abort();
    expect((await answer(f.op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});let settled=false;void f.op.settled.then(()=>{settled=true;});await flush();expect(settled).toBe(false);
    body.resolve(phase==='exchange'?{kind:'finished'}:phase==='AUTH'?{kind:'unavailable',reason:'cancelled'}:undefined);await f.op.settled;
  });
  it.each(['exchange','AUTH'] as const)('holds exact falsy late %s callback failure after cancellation and native close',async phase => {
    const f=fixture(),body=deferred<never>();if(phase==='exchange')vi.mocked(f.ports.exchange).mockReturnValue(body.promise);else vi.mocked(f.ports.authenticate).mockReturnValue(body.promise);
    await flush();if(phase==='exchange')f.message();else{f.op.receive('["AUTH","c"]');f.refused('auth-required: x');}await flush();f.op.cancel();body.reject(false);
    await expect(f.op.settled).rejects.toBe(false);expect(f.ports.retire).toHaveBeenCalledTimes(1);
  });
  it('retires once and awaits actual native close after a failed data dispatch, independently of logical error',async () => {
    const f=fixture(),native=deferred<void>();vi.mocked(f.ports.retire).mockReturnValue(native.promise);vi.mocked(f.ports.sendWire).mockImplementation(wire=>wire.startsWith('["NEG-OPEN"')?Promise.reject(Error('connection')):undefined);await flush();
    expect((await answer(f.op)).stop).toEqual({kind:'error',code:'connection'});let settled=false;void f.op.settled.then(()=>{settled=true;});await flush();expect(settled).toBe(false);expect(f.ports.retire).toHaveBeenCalledTimes(1);native.resolve();await f.op.settled;
  });
  it('cannot replace actual native retirement with an absent promise',async () => {
    const f=fixture();vi.mocked(f.ports.retire).mockReturnValue(undefined as unknown as Promise<void>);await flush();f.op.fail('connection');expect((await answer(f.op)).stop).toEqual({kind:'error',code:'connection'});await expect(f.op.settled).rejects.toThrow('actual native retirement');
  });
});

describe('AUTH validation and final callback boundaries',() => {
  it.each(['id','endpoint','challenge','content','kind','past','future','signature','noncanonical'] as const)('refuses malformed host AUTH %s before its wire is sent',async change => {
    const f=fixture();vi.mocked(f.ports.authenticate).mockImplementation(async request=>{
      const event=finalizeEvent({kind:change==='kind'?1:22242,created_at:NOW+(change==='past'?-61:change==='future'?61:0),tags:[['relay',change==='endpoint'?'wss://other.fixture.example':request.endpoint],['challenge',change==='challenge'?'wrong':request.challenge]],content:change==='content'?'wrong':''},secret);
      if(change==='signature')event.sig='00'.repeat(64);
      return {kind:'signed',eventId:change==='id'?'ff'.repeat(32):event.id,eventWire:change==='noncanonical'?JSON.stringify({...event,extra:1}):wireJson(event)};
    });
    await flush();f.op.receive('["AUTH","c"]');f.refused('auth-required: c');expect((await answer(f.op)).stop).toEqual({kind:'error',code:'protocol'});await f.op.settled;
    expect(f.frames.some(s=>s.startsWith('["AUTH",'))).toBe(false);expect(f.frames.filter(s=>s.startsWith('["NEG-OPEN"'))).toHaveLength(1);
  });
  it('requires the exact AUTH ID and genuine boolean-true acknowledgement',async () => {
    const f=fixture();await flush();f.op.receive('["AUTH","c"]');f.refused('auth-required: c');await flush();const auth=JSON.parse(authWire(f.frames))[1] as {id:string};
    f.op.receive(JSON.stringify(['OK','ff'.repeat(32),true,'']));f.op.receive(JSON.stringify(['OK',auth.id,'true','']));await flush();expect(f.frames.filter(s=>s.startsWith('["NEG-OPEN"'))).toHaveLength(1);
    f.op.receive(JSON.stringify(['OK',auth.id,false,'private server explanation']));await flush();expect(f.frames.filter(s=>s.startsWith('["NEG-OPEN"'))).toHaveLength(1);expect((await answer(f.op)).stop).toEqual({kind:'refused',reason:'auth-required'});await f.op.settled;
  });
  it('never repeats initial AUTH indefinitely and discards all peer refusal text',async () => {
    const f=fixture();await flush();f.op.receive('["AUTH","c"]');f.refused('auth-required: first');await flush();const auth=JSON.parse(authWire(f.frames))[1] as {id:string};f.op.receive(JSON.stringify(['OK',auth.id,true,'']));await flush();f.op.receive('["AUTH","new-challenge"]');f.refused('auth-required: repeated');await flush();expect(f.ports.authenticate).toHaveBeenCalledTimes(1);
    expect((await answer(f.op)).stop).toEqual({kind:'refused',reason:'auth-required'});await f.op.settled;expect(f.ports.authenticate).toHaveBeenCalledTimes(1);
    const g=fixture();await flush();g.refused('blocked: secret URL and token');expect((await answer(g.op)).stop).toEqual({kind:'refused',reason:'blocked'});await g.op.settled;
  });
  it('bounds distinct challenges and does not reset the original AUTH deadline',async () => {
    const f=fixture();await flush();f.op.receive('["AUTH","A"]');f.refused('auth-required: a');await flush();await f.clock.advance(14000);f.op.receive('["AUTH","B"]');await flush();await f.clock.advance(1000);
    expect((await answer(f.op)).stop).toEqual({kind:'error',code:'timeout'});await f.op.settled;
    const g=fixture();await flush();g.op.receive('["AUTH","A"]');g.refused('auth-required: a');await flush();for(const c of ['B','C','D']){g.op.receive(JSON.stringify(['AUTH',c]));await flush();}
    expect((await answer(g.op)).stop).toEqual({kind:'error',code:'protocol'});await g.op.settled;expect(g.ports.authenticate).toHaveBeenCalledTimes(3);
  });
  it('does not read late AUTH fields after a reentrant kind getter cancels',async () => {
    const f=fixture();let reads=0;vi.mocked(f.ports.authenticate).mockResolvedValue({get kind(){f.op.cancel();return 'signed' as const;},get eventId(){reads++;return '';},get eventWire(){reads++;return '';}});
    await flush();f.op.receive('["AUTH","c"]');f.refused('auth-required: c');expect((await answer(f.op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});await f.op.settled;expect(reads).toBe(0);expect(f.frames.some(s=>s.startsWith('["AUTH",'))).toBe(false);
  });
  it('checks actual currentness after host reply key inspection before reading the frame',async () => {
    const f=fixture();let reads=0;const reply=new Proxy({kind:'continue' as const,get frame(){reads++;return first();}},{ownKeys(target){f.active(false);return Reflect.ownKeys(target);}});vi.mocked(f.ports.exchange).mockResolvedValue(reply);
    await flush();f.message();expect((await answer(f.op)).stop).toEqual({kind:'unavailable',reason:'stale-scope'});await f.op.settled;expect(reads).toBe(0);
  });
  it('retains first falsy timer cleanup failure over later native retirement failure and reentrant cancellation',async () => {
    const f=fixture();f.ports.timers={schedule:()=>()=>{f.op.cancel('closed');throw false;}};vi.mocked(f.ports.retire).mockRejectedValue(0);await flush();f.op.cancel();
    expect((await answer(f.op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});await expect(f.op.settled).rejects.toBe(false);expect(f.ports.retire).toHaveBeenCalledTimes(1);
  });
  it('publishes native retirement ownership before a provider getter reenters',async () => {
    const f=fixture(),dispatch=vi.fn(async()=>{});Object.defineProperty(f.ports,'retire',{get(){f.op.fail('protocol');return dispatch;}});await flush();f.op.fail('connection');
    expect((await answer(f.op)).stop).toEqual({kind:'error',code:'connection'});await f.op.settled;expect(dispatch).toHaveBeenCalledTimes(1);
  });
  it.each(['bounded','unavailable','invalid'] as const)('maps closed host %s reply without peer text or event transfer',async kind => {
    const f=fixture();vi.mocked(f.ports.exchange).mockResolvedValue({kind});await flush();f.message();
    expect((await answer(f.op)).stop).toEqual(kind==='bounded'?{kind:'bounded',reason:'local-budget'}:kind==='unavailable'?{kind:'unavailable',reason:'stale-scope'}:{kind:'error',code:'protocol'});await f.op.settled;
    expect(f.frames.every(s=>!s.startsWith('["EVENT"')&&!s.startsWith('["REQ"'))).toBe(true);
  });
});

it('detects an already-aborted genuine signal before callbacks despite a public property shadow',async () => {
  const f=fixture();f.controller.abort();Object.defineProperty(f.controller.signal,'aborted',{value:false});await flush();
  expect(f.frames).toEqual([]);expect(f.ports.active).not.toHaveBeenCalled();expect((await answer(f.op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});await f.op.settled;
});
it('requires a fresh subscription ID for initial AUTH retry',async () => {
  const f=fixture();vi.mocked(f.ports.nextSubscription).mockReturnValue('neg-1');await flush();f.op.receive('["AUTH","c"]');f.refused('auth-required: c','neg-1');await flush();const auth=JSON.parse(authWire(f.frames))[1] as {id:string};f.op.receive(JSON.stringify(['OK',auth.id,true,'']));await flush();
  expect(f.frames.filter(s=>s.startsWith('["NEG-OPEN"'))).toHaveLength(1);expect((await answer(f.op)).stop).toEqual({kind:'error',code:'protocol'});await f.op.settled;
});
it.each(['timers','schedule'] as const)('checks revocation after the %s getter before timer dispatch',async field => {
  const f=fixture(),dispatch=vi.fn(()=>()=>{});let lookups=0;
  if(field==='timers')Object.defineProperty(f.ports,'timers',{get(){f.op.cancel();return {get schedule(){lookups++;return dispatch;}};}});
  else Object.defineProperty(f.ports,'timers',{value:{get schedule(){f.op.cancel();return dispatch;}}});
  expect((await answer(f.op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});await f.op.settled;expect(dispatch).not.toHaveBeenCalled();expect(lookups).toBe(0);expect(f.frames).toEqual([]);
});
const selectedReferences=['spread-overlap','4096-ties-overlap','16384-ties-disjoint','bounded-fragmented-16384'];
for(const name of selectedReferences)it(`composes the actual pure engine with pinned independent C++ peer through NEG framing: ${name}`,async () => {
  const packed=readFileSync(new URL('../../../../test/negentropy/transcripts.json.gz',import.meta.url)),raw=gunzipSync(packed);
  expect(createHash('sha256').update(packed).digest('hex')).toBe(provenance.packedSha256);expect(createHash('sha256').update(raw).digest('hex')).toBe(provenance.transcriptSha256);
  const corpus=JSON.parse(raw.toString()) as {revision:string;records:{name:string;exchanges:{query:string;response:string}[]}[]};expect(corpus.revision).toBe(provenance.revision);
  const scenario=referenceCases.find(c=>c.name===name)!,record=corpus.records.find(c=>c.name===name)!,local=casePoints(scenario.local,scenario),remote=casePoints(scenario.remote,scenario);
  const opened=createNegentropyClient(local,{maxItems:16384,frameBytes:scenario.frameBytes??32768});if(opened.kind!=='ready')throw Error(JSON.stringify(opened));
  const start=opened.client.start();if(start.kind!=='continue')throw Error(JSON.stringify(start));
  const have=new Set(start.haveIds),need=new Set(start.needIds),f=fixture(scope,start.frame);
  vi.mocked(f.ports.exchange).mockImplementation(async frame=>{const step=opened.client.receive(frame);if(step.kind==='finished'||step.kind==='continue'){step.haveIds.forEach(id=>have.add(id));step.needIds.forEach(id=>need.add(id));}
    return step.kind==='continue'?{kind:'continue',frame:step.frame}:step.kind==='finished'?{kind:'finished'}:step.kind==='bounded'?{kind:'bounded'}:{kind:'invalid'};});
  await flush();
  for(const turn of record.exchanges){const sent=f.frames.filter(wire=>wire.startsWith('["NEG-OPEN"')||wire.startsWith('["NEG-MSG"')).at(-1)!;expect(JSON.parse(sent).at(-1)).toBe(turn.query);f.message(turn.response);await flush();}
  const summary=await answer(f.op);await f.op.settled;expect(summary.receivedFrames).toBe(record.exchanges.length);expect(summary.binaryBytes).toBeLessThanOrEqual(4194304);
  const theirs=new Set(remote.map(p=>p.id)),ours=new Set(local.map(p=>p.id));
  if(scenario.expectedBound){expect(summary.stop).toEqual({kind:'bounded',reason:'local-budget'});expect([...need].every(id=>theirs.has(id)&&!ours.has(id))).toBe(true);expect(need.size).toBeLessThan(theirs.size);}
  else {expect(summary.stop).toEqual({kind:'finished',agreement:'peer-reported'});expect([...have].sort()).toEqual(local.filter(p=>!theirs.has(p.id)).map(p=>p.id).sort());expect([...need].sort()).toEqual(remote.filter(p=>!ours.has(p.id)).map(p=>p.id).sort());}
});
it('supports an empty valid NIP42 challenge and rejects oversized UTF8 challenge before AUTH',async () => {
  const f=fixture();await flush();f.op.receive('["AUTH",""]');f.refused('auth-required: initial');await flush();expect(f.ports.authenticate).toHaveBeenCalledWith({endpoint,challenge:''},expect.any(AbortSignal));
  const auth=JSON.parse(authWire(f.frames))[1] as {id:string};f.op.receive(JSON.stringify(['OK',auth.id,true,'']));await flush();f.message();expect((await answer(f.op)).stop).toEqual({kind:'finished',agreement:'peer-reported'});await f.op.settled;
  const g=fixture();await flush();g.op.receive(JSON.stringify(['AUTH','é'.repeat(513)]));expect((await answer(g.op)).stop).toEqual({kind:'error',code:'protocol'});await g.op.settled;expect(g.ports.authenticate).not.toHaveBeenCalled();
});
it('bounds shallow preparse work, ordinary controls and oversized foreign NEG frames',() => {
  for(const raw of ['["NOTICE",'+ '['.repeat(5)+'0'+']'.repeat(5)+']','["NOTICE",['+'0,'.repeat(64)+'0]]'])expect(parseNegentropyFrame(raw,'n')).toEqual({kind:'invalid',reason:'protocol'});
  expect(parseNegentropyFrame(JSON.stringify(['NOTICE','x'.repeat(16384)]),'n')).toEqual({kind:'invalid',reason:'frame-limit'});
  expect(parseNegentropyFrame(JSON.stringify(['NEG-MSG','foreign','61'+'00'.repeat(40000)]),'n')).toEqual({kind:'invalid',reason:'frame-limit'});
});
it('holds synchronous raw data-dispatch uncertainty even after native retirement succeeds',async () => {
  const f=fixture();vi.mocked(f.ports.sendWire).mockImplementation(wire=>{f.frames.push(wire);if(wire.startsWith('["NEG-OPEN"'))throw false;});
  expect((await answer(f.op)).stop).toEqual({kind:'error',code:'connection'});await expect(f.op.settled).rejects.toBe(false);expect(f.frames[0]).toContain('NEG-OPEN');expect(f.ports.retire).toHaveBeenCalledTimes(1);
});
it('does not inspect host reply keys after a retiring kind getter',async () => {
  const f=fixture();let keys=0;const reply=new Proxy({get kind(){f.op.cancel();return 'continue' as const;},frame:first()},{ownKeys(target){keys++;return Reflect.ownKeys(target);}});vi.mocked(f.ports.exchange).mockResolvedValue(reply);
  await flush();f.message();expect((await answer(f.op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});await f.op.settled;expect(keys).toBe(0);
});
it('sends fixed NEG-CLOSE using a live cleanup signal after external cancellation',async () => {
  const f=fixture();vi.mocked(f.ports.sendWire).mockImplementation((wire,signal)=>{if(wire.startsWith('["NEG-CLOSE"'))expect(signal.aborted).toBe(false);f.frames.push(wire);});await flush();f.controller.abort();
  expect((await answer(f.op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});await f.op.settled;expect(f.frames.at(-1)).toBe('["NEG-CLOSE","neg-1"]');
});

describe('terminal retirement boundary',() => {
  it('denies a late fail notification every provider lookup after actual physical settlement',async () => {
    const f=fixture();await flush();f.message();expect((await answer(f.op)).stop).toEqual({kind:'finished',agreement:'peer-reported'});await f.op.settled;
    expect(f.ports.retire).not.toHaveBeenCalled();const retire=f.ports.retire,lookup=vi.fn(()=>retire);Object.defineProperty(f.ports,'retire',{get:lookup});
    f.op.fail('connection');f.op.fail('protocol');f.op.cancel();f.message();await flush();
    expect(lookup).not.toHaveBeenCalled();expect(retire).not.toHaveBeenCalled();expect(f.op.requiresRetirement).toBe(false);
  });
  it('permits late native failure retirement while earlier actual host work is still pending',async () => {
    const f=fixture(),body=deferred<NegentropyExchangeReply>();vi.mocked(f.ports.exchange).mockReturnValue(body.promise);await flush();f.message();await flush();f.op.cancel();
    expect((await answer(f.op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});f.op.fail('connection');expect(f.ports.retire).toHaveBeenCalledTimes(1);let done=false;void f.op.settled.then(()=>{done=true;});await flush();expect(done).toBe(false);
    body.resolve({kind:'finished'});await f.op.settled;f.op.fail('protocol');await flush();expect(f.ports.retire).toHaveBeenCalledTimes(1);expect((await answer(f.op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});
  });
});

describe('surrounding invocation retirement boundary',() => {
  it('adopts late timer cleanup after startup reentry before physical settlement',async () => {
    const f=fixture(),native=deferred<void>();vi.mocked(f.ports.retire).mockReturnValue(native.promise);
    f.ports.timers={schedule(){f.op.cancel();return()=>{throw false;};}};
    expect((await answer(f.op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});
    const observed:{state?:string}={};void f.op.settled.then(()=>{observed.state='fulfilled';},()=>{observed.state='rejected';});await flush();
    expect(f.ports.retire).toHaveBeenCalledTimes(1);expect(observed.state).toBeUndefined();native.resolve();await expect(f.op.settled).rejects.toBe(false);
  });
  it('owns the AUTH ACK invocation through reentrant deadline cleanup failure and actual native close',async () => {
    const f=fixture(),native=deferred<void>();vi.mocked(f.ports.retire).mockReturnValue(native.promise);let count=0;
    f.ports.timers={schedule(ms,callback){const off=f.clock.schedule(ms,callback),auth=++count===2;return()=>{off();if(auth){f.op.cancel();throw false;}};}};
    await flush();f.op.receive('["AUTH","c"]');f.refused('auth-required: c');await flush();const auth=JSON.parse(authWire(f.frames))[1] as {id:string};f.op.receive(JSON.stringify(['OK',auth.id,true,'']));
    expect((await answer(f.op)).stop).toEqual({kind:'unavailable',reason:'cancelled'});
    const observed:{state?:string}={};void f.op.settled.then(()=>{observed.state='fulfilled';},()=>{observed.state='rejected';});await flush();
    expect(f.ports.retire).toHaveBeenCalledTimes(1);expect(observed.state).toBeUndefined();native.resolve();await expect(f.op.settled).rejects.toBe(false);
  });
});
describe('relays without NIP-77 that answer with a NOTICE or not at all (task 12c)',() => {
  const notice=(text: string)=>JSON.stringify(['NOTICE',text]);
  it('counts only a NOTICE naming Negentropy or an unknown command as a refusal',() => {
    for(const text of ['ERROR: bad msg: negentropy disabled','Negentropy is not enabled on this relay','NIP-77 not supported','nip77 disabled','unknown command: NEG-OPEN','ERROR: bad msg: unknown cmd',
      'Unsupported message type','unrecognised command']) expect(negentropyRefusalNotice(notice(text)),text).toBe(true);
    for(const text of ['could not parse command','rate-limited: slow down','restricted: auth required','ERROR: bad msg: invalid json','blocked: you are banned','negentropyish','']) expect(negentropyRefusalNotice(notice(text)),text).toBe(false);
    for(const raw of ['["NOTICE"]','["NOTICE","negentropy disabled",1]','["NOTICE",{"negentropy":1}]','["NEG-ERR","n","negentropy disabled"]','["EOSE","negentropy"]','NOTICE negentropy disabled',42,null,notice('negentropy '+'x'.repeat(16384))])
      expect(negentropyRefusalNotice(raw)).toBe(false);
  });
  it('ends as refused at once on such a NOTICE while the NEG-OPEN waits for its first reply, with no NEG-CLOSE',async () => {
    const f=fixture();await flush();expect(f.frames).toHaveLength(1);f.op.receive(notice('ERROR: bad msg: negentropy disabled'));
    expect(await answer(f.op)).toEqual({stop:{kind:'refused',reason:'blocked'},sentFrames:1,receivedFrames:0,binaryBytes:1});await f.op.settled;
    expect(f.frames.filter(s=>s.startsWith('["NEG-CLOSE"'))).toEqual([]);expect(f.ports.exchange).not.toHaveBeenCalled();
  });
  it('ignores an unrelated NOTICE, and a Negentropy NOTICE once the relay has answered',async () => {
    const f=fixture();vi.mocked(f.ports.exchange).mockResolvedValue({kind:'continue',frame:first()});await flush();
    f.op.receive(notice('could not parse command'));f.op.receive(notice('rate-limited: slow down'));await flush();
    f.message();await flush();f.op.receive(notice('negentropy: something about another query'));await flush();
    vi.mocked(f.ports.exchange).mockResolvedValue({kind:'finished'});f.message();
    expect((await answer(f.op)).stop).toEqual({kind:'finished',agreement:'peer-reported'});await f.op.settled;
  });
  it('ends as a timeout with no frame received when the NEG-OPEN has no reply within the first-reply deadline',async () => {
    expect(NEG_FIRST_REPLY_MS).toBe(15000);
    const f=fixture();const observed:{stop?:unknown}={};void f.op.result.then(value=>{observed.stop=value.stop;});await flush();
    await f.clock.advance(NEG_FIRST_REPLY_MS-1);expect(observed.stop).toBeUndefined();await f.clock.advance(1);
    expect(await answer(f.op)).toEqual({stop:{kind:'error',code:'timeout'},sentFrames:1,receivedFrames:0,binaryBytes:1});await f.op.settled;
    expect(f.frames.at(-1)).toBe('["NEG-CLOSE","neg-1"]');
  });
  it('drops the first-reply deadline once a NEG-MSG arrives: a slow later turn is bounded by the overall deadline only',async () => {
    const f=fixture();vi.mocked(f.ports.exchange).mockResolvedValue({kind:'continue',frame:first()});const observed:{stop?:unknown}={};void f.op.result.then(value=>{observed.stop=value.stop;});
    await flush();await f.clock.advance(1000);f.message();await flush();await f.clock.advance(60000);expect(observed.stop).toBeUndefined();
    await f.clock.advance(29000);expect(await answer(f.op)).toMatchObject({stop:{kind:'error',code:'timeout'},receivedFrames:1});await f.op.settled;
  });
  it('gives the NEG-OPEN retried after AUTH its own first-reply deadline',async () => {
    const f=fixture();await flush();f.op.receive('["AUTH","challenge"]');f.refused('auth-required: authenticate');await flush();await f.clock.advance(10000);
    const auth=JSON.parse(authWire(f.frames))[1] as {id:string};f.op.receive(JSON.stringify(['OK',auth.id,true,'']));await flush();
    expect(f.frames.filter(s=>s.startsWith('["NEG-OPEN"'))).toHaveLength(2);const observed:{stop?:unknown}={};void f.op.result.then(value=>{observed.stop=value.stop;});
    await f.clock.advance(NEG_FIRST_REPLY_MS-1);expect(observed.stop).toBeUndefined();await f.clock.advance(1);
    expect((await answer(f.op)).stop).toEqual({kind:'error',code:'timeout'});await f.op.settled;
  });
});
