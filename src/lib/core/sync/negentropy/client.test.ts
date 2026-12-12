import { describe, expect, it } from 'vitest';
import { fromHex, toHex } from '../../bytes';
import { createNegentropyClient, type ClientOptions, type InventoryPoint, type NegentropyClient, type Step } from './client';
import { encodeFrame, U64_MAX } from './codec';

const id = (n: number) => n.toString(16).padStart(64, '0');
function ready(points: InventoryPoint[] = [], options = {}): NegentropyClient {
  const result = createNegentropyClient(points, options);
  if (result.kind !== 'ready') throw new Error(result.reason);
  return result.client;
}
function expectKind<T extends Step['kind']>(step: Step, kind: T): Extract<Step,{kind:T}> {
  expect(step.kind).toBe(kind);
  if (step.kind !== kind) throw new Error(JSON.stringify(step));
  return step as Extract<Step,{kind:T}>;
}
const peerIds = (ids: string[]) => encodeFrame([{bound:{time:U64_MAX,prefix:new Uint8Array()},mode:2,ids:ids.map(v => fromHex(v))}],32768);

describe('bounded immutable client', () => {
  it('starts empty with an explicit IdList, then terminates on the responder message', () => {
    const client = ready();
    expect(toHex(expectKind(client.start(),'continue').frame)).toBe('6100000200');
    expect(expectKind(client.receive(peerIds([])),'finished')).toMatchObject({agreement:'peer-reported',haveIds:[],needIds:[]});
    expect(client.receive(peerIds([]))).toMatchObject({kind:'refused',reason:'wrong-state'});
  });
  it('handles asymmetric roles and full ID differences without exposing mutable state', () => {
    const points = [{createdAt:0,id:id(1)},{createdAt:4294967296,id:id(2)}];
    const client = ready(points);
    points[0]!.id = id(9); points.push({createdAt:1,id:id(10)});
    const initial = expectKind(client.start(),'continue'); initial.frame.fill(0);
    const done = expectKind(client.receive(peerIds([id(2),id(3),id(3)])),'finished');
    expect(done.haveIds).toEqual([id(1)]); expect(done.needIds).toEqual([id(3)]);
    expect(done.progress.idOccurrences).toBe(5);
    expect(Object.isFrozen(done.needIds)).toBe(true);
  });
  it('reports all local-only IDs from an empty peer list, bounded independently of frame size', () => {
    const client = ready(Array.from({length:16384},(_,n) => ({createdAt:7,id:id(n)})), {maxItems:16384});
    client.start();
    const done = expectKind(client.receive(peerIds([])),'finished');
    expect(done.haveIds).toHaveLength(16384); expect(done.needIds).toHaveLength(0);
    expect(done.progress.work).toBeLessThanOrEqual(1048576);
  });
  it('does not expose partial observations from a malformed later range', () => {
    const client = ready(); client.start();
    const good = peerIds([id(7)]), malformed = new Uint8Array(good.length+1);
    malformed.set(good); malformed[good.length]=128;
    const failed = expectKind(client.receive(malformed),'refused');
    expect(failed.reason).toBe('invalid-frame'); expect(failed.progress.need).toBe(0);
    expect('needIds' in failed).toBe(false);
  });
  it('requires start exactly once, rejects receive before start and stays terminal', () => {
    const early = ready(); expect(early.receive(peerIds([]))).toMatchObject({kind:'refused',reason:'wrong-state'});
    expect(early.start()).toMatchObject({kind:'refused',reason:'wrong-state'});
    const twice = ready(); twice.start(); expect(twice.start()).toMatchObject({kind:'refused',reason:'wrong-state'});
  });
  it('cancels before/after start and retains no output differences', () => {
    for (const started of [false,true]) {
      const client = ready([{createdAt:1,id:id(1)}]); if(started) client.start();
      client.cancel(); client.cancel(); expect(client.receive(peerIds([id(2)]))).toMatchObject({kind:'refused',reason:'cancelled'});
    }
  });
  it('accepts a version-only implicit universe Skip as peer-reported finish', () => {
    const client = ready([{createdAt:Number.MAX_SAFE_INTEGER,id:id(1)}]); client.start();
    expect(client.receive(fromHex('61'))).toMatchObject({kind:'finished',agreement:'peer-reported',haveIds:[],needIds:[]});
  });
  it('counts input frame bytes and turns without reset after a repeated fingerprint', () => {
    const client = ready([], {maxTurns:2}); client.start();
    const mismatch = fromHex(`61000001${'ff'.repeat(16)}`);
    expectKind(client.receive(mismatch),'continue');
    expect(client.receive(mismatch)).toMatchObject({kind:'bounded',reason:'turns',progress:{turns:2}});
    expect(client.receive(mismatch)).toMatchObject({kind:'bounded',reason:'turns',progress:{turns:2}});
  });
  it('counts outgoing bytes against the shared budget', () => {
    const client = ready([], {maxBytes:4});
    expect(client.start()).toMatchObject({kind:'bounded',reason:'bytes',progress:{bytes:0}});
  });
  it('bounds incoming bytes before parsing or copying oversized frames', () => {
    const client = ready(); client.start();
    expect(client.receive(new Uint8Array(32769))).toMatchObject({kind:'bounded',reason:'frame'});
  });
  it('classifies a valid frame beyond the local range cap as bounded', () => {
    const client=ready();client.start();
    expect(client.receive(fromHex(`61${'010000'.repeat(1025)}`))).toMatchObject({kind:'bounded',reason:'ranges'});
  });
  it('survives deterministic mutations with bounded progress and no thrown peer diagnostics', () => {
    let seed=123456789;
    const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
    const base=peerIds([id(1),id(2)]);
    for(let sample=0;sample<2000;sample++){
      const bytes=new Uint8Array(random()%128);bytes.set(base.subarray(0,Math.min(bytes.length,base.length)));
      for(let n=0;n<3&&bytes.length;n++)bytes[random()%bytes.length]=random()%256;
      const client=ready([{createdAt:0,id:id(1)}]);client.start();
      const step=client.receive(bytes);
      expect(step.progress.bytes).toBeLessThanOrEqual(4194304);
      expect(step.progress.work).toBeLessThanOrEqual(1048576);
      expect(step.progress.idOccurrences).toBeLessThanOrEqual(65536);
      if(step.kind==='continue')expect(step.frame.length).toBeLessThanOrEqual(32768);
      client.cancel();
    }
  });
  it('uses intrinsic typed-array bounds and ignores subclass copy hooks', () => {
    class Deceptive extends Uint8Array {
      override get length() { return 0; }
      override slice(): Uint8Array<ArrayBuffer> { throw new Error('untrusted slice'); }
    }
    const client=ready(); client.start();
    expect(client.receive(new Deceptive(32769))).toMatchObject({kind:'bounded',reason:'frame'});
    const good=ready(); good.start();
    expect(good.receive(new Deceptive([0x61]))).toMatchObject({kind:'finished'});
  });
  it('copies inventory by bounded indexes without calling caller iterators', () => {
    const points=[{createdAt:1,id:id(1)}];
    points[Symbol.iterator]=()=>{throw new Error('untrusted iterator');};
    expect(ready(points).start()).toMatchObject({kind:'continue'});
  });
  it('charges input and output against one byte budget', () => {
    const client=ready([],{maxBytes:25}); client.start();
    expect(client.receive(fromHex(`61000001${'ff'.repeat(16)}`))).toMatchObject({kind:'bounded',reason:'bytes',progress:{bytes:25}});
  });
  it('caps unique differences even when each frame is small', () => {
    const client=ready(); let result:Step=client.start();
    for(let n=0;n<34;n++){
      const frame=encodeFrame([
        {bound:{time:1n,prefix:new Uint8Array()},mode:2,ids:Array.from({length:500},(_,i)=>fromHex(id(n*500+i)))},
        {bound:{time:U64_MAX,prefix:new Uint8Array()},mode:1,fingerprint:new Uint8Array(16).fill(255)}
      ],32768);
      result=client.receive(frame);if(result.kind!=='continue')break;
    }
    expect(result).toMatchObject({kind:'bounded',reason:'differences'});
    expect(result.progress.need).toBe(16000);
  });
  it('caps decoded and attempted emitted occurrences together before the next turn', () => {
    const client=ready([{createdAt:2,id:id(1)}]);let result:Step=client.start();
    const frame=encodeFrame([
      {bound:{time:0n,prefix:new Uint8Array()},mode:2,ids:Array.from({length:1023},()=>fromHex(id(9)))},
      {bound:{time:U64_MAX,prefix:new Uint8Array()},mode:1,fingerprint:new Uint8Array(16).fill(255)}
    ],32768);
    for(let n=0;n<64;n++){result=client.receive(frame);if(result.kind!=='continue')break;}
    expect(result).toMatchObject({kind:'bounded',reason:'id-occurrences'});
    expect(result.progress.idOccurrences).toBe(65536);
  });
  it('enforces small work budget during sorting without throwing to the caller', () => {
    const client = ready(Array.from({length:20},(_,n) => ({createdAt:0,id:id(20-n)})),{maxWork:1});
    expect(client.start()).toMatchObject({kind:'bounded',reason:'work',progress:{work:1}});
  });
  it('charges repeated ID occurrences even when deduplication makes no difference', () => {
    // Each zero-width range remains a bounded occurrence, even when all IDs repeat.
    const repeated = encodeFrame(Array.from({length:30},() => ({bound:{time:0n,prefix:new Uint8Array()},mode:2 as const,ids:Array.from({length:30},() => fromHex(id(1)))})),32768);
    // Last non-skip fingerprint keeps the exchange alive.
    const trailer = fromHex(`000001${'ff'.repeat(16)}`);
    const frame = new Uint8Array(repeated.length+trailer.length); frame.set(repeated);frame.set(trailer,repeated.length);
    const fresh = ready(); let result: Step = fresh.start();
    for(let n=0;n<65;n++) { result=fresh.receive(frame); if(result.kind!=='continue') break; }
    expect(result).toMatchObject({kind:'bounded',reason:'turns'});
    expect(result.progress.idOccurrences).toBe(57600);
  });
});

describe('closed inventory and options', () => {
  it('refuses null budget fields and throwing options with the options-specific reason', () => {
    for(const key of ['maxItems','frameBytes','maxTurns','maxBytes','maxWork']){
      expect(createNegentropyClient([],{[key]:null} as unknown as ClientOptions)).toEqual({kind:'refused',reason:'invalid-options'});
    }
    expect(createNegentropyClient([],{get maxTurns():number{throw new Error('private caller text');}})).toEqual({kind:'refused',reason:'invalid-options'});
  });
  for (const points of [ [{createdAt:-1,id:id(1)}], [{createdAt:NaN,id:id(1)}], [{createdAt:1.5,id:id(1)}], [{createdAt:2**53,id:id(1)}], [{createdAt:0,id:'A'.repeat(64)}], [{createdAt:0,id:'00'}], [{createdAt:0,id:id(1)},{createdAt:9,id:id(1)}] ]) it(`refuses ${JSON.stringify(points)}`, () => {
    expect(createNegentropyClient(points)).toEqual({kind:'refused',reason:'invalid-inventory'});
  });
  for (const options of [{maxItems:16385},{frameBytes:4095},{maxTurns:65},{maxBytes:4194305},{maxWork:1048577},{maxWork:0},{extra:1}]) it(`refuses options ${JSON.stringify(options)}`, () => {
    expect(createNegentropyClient([],options)).toEqual({kind:'refused',reason:'invalid-options'});
  });
  it('refuses inventory overflow without silently selecting a subset', () => {
    expect(createNegentropyClient([{createdAt:0,id:id(1)},{createdAt:0,id:id(2)}],{maxItems:1})).toEqual({kind:'refused',reason:'items'});
  });
});
