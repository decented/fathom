import { expect, it, vi } from 'vitest';
import { createRuntimeOutboxCoordinator, type RuntimeOutboxLeasePorts } from './runtime-outbox';

it('requires separate explicit comparison permission before any Core or transport provider lookup', async () => {
  const lookup = vi.fn(() => { expect.fail('provider lookup before disclosure permission'); });
  const ports = Object.defineProperties({ observe() {} }, Object.fromEntries(['current', 'clock', 'timers', 'env', 'load', 'onError'].map(key => [key, { get: lookup }]))) as unknown as RuntimeOutboxLeasePorts;
  const slot = createRuntimeOutboxCoordinator(), lease = slot.lease(ports);
  slot.select(lease);
  try {
    const compare = Reflect.get(lease, 'compare') as ((options?: unknown) => { result: Promise<unknown>; settled: Promise<void> }) | undefined;
    expect(compare).toBeTypeOf('function');
    const operation = compare!.call(lease, { discloseHeldFactIdsAndTimes: false });
    expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'disclosure-required' });
    await operation.settled;
    expect(lookup).not.toHaveBeenCalled();
    expect(lease.state()).toMatchObject({ network: 'off' });
  } finally { await lease.close(); }
});

import { afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { runtimeOutboxFixture, deferred, turn, until, RELAY, NOW } from '../../../test/fixtures/runtime-outbox';
import { dbName, fromHex, wireJson } from '../core';
import { SESSION_COMMIT } from '../core/session';
import type { FactComparisonSummary, FactComparisonTransport, FactComparisonTransportOperation } from './fact-comparison';
import type { FactReconciliationOperation } from '../core/sync/finite-receive-types';
import type { RuntimeNetworkTransport } from './runtime-outbox';
import { createRuntimeFactComparison, type RuntimeFactComparisonPorts } from './runtime-fact-comparison';
import { CLOSE_WAIT_MS, retireRuntimeOutbox } from './runtime';
/** A second operation waits in its lane while the first drains, and a queued cancel never starts it. */
async function queuedThenCancelled(operation: { result: Promise<unknown>; settled: Promise<void>; cancel(): void }): Promise<void> {
  let answered = false; void operation.result.then(() => { answered = true; }); await turn(); expect(answered).toBe(false);
  operation.cancel(); expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'cancelled' }); await operation.settled;
}
const cleanup: (() => Promise<unknown>)[] = [], unblock: (() => void)[] = [];
afterEach(async () => { for (const release of unblock.splice(0)) release(); for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); vi.restoreAllMocks(); });
const packed = readFileSync(new URL('../../../test/negentropy/transcripts.json.gz', import.meta.url)), raw = gunzipSync(packed);
expect(createHash('sha256').update(packed).digest('hex')).toBe('a7bf86e5202f8831f5c3f0d76455ddbc2f17bc9053f52f0133dd0ef773f8194c');
expect(createHash('sha256').update(raw).digest('hex')).toBe('ddd5b7f8a9ef5d8943f25b6392c781d21742764fc1b76a69ce7f0c83c50d3509');
const corpus = JSON.parse(raw.toString()) as { revision: string; records: { name: string; exchanges: { response: string }[] }[] };
expect(corpus.revision).toBe('b3687652922785c6f3b6c00684f51c6977965784');
// Pinned full-range empty responder, not synthetic exact-query equality for these genuine Core IDs.
const emptyReply = () => fromHex(corpus.records.find(record => record.name === 'empty-server')!.exchanges[0]!.response);
const permission = () => ({ discloseHeldFactIdsAndTimes: true as const });
const finished = (): FactComparisonSummary => ({ stop: { kind: 'finished', agreement: 'peer-reported' }, sentFrames: 1, receivedFrames: 1, binaryBytes: 1 });
const stopped = (): FactComparisonSummary => ({ stop: { kind: 'unavailable', reason: 'cancelled' }, sentFrames: 0, receivedFrames: 0, binaryBytes: 0 });
async function fixture(mode: 1 | 2 = 2) {
  // Fixture polling starts after cold Core modules load; no production startup change.
  await import('../core/sync/finite-receive'); await import('../core/sync/device-auth-sign'); await import('./outbox-driver');
  const h = await runtimeOutboxFixture(cleanup, mode), t = h.tab(), session = await t.open(), core = session.fathom();
  let result = deferred<FactComparisonSummary>(), physical = deferred<void>(), calls = 0;
  let callbacks!: Parameters<FactComparisonTransport['negentropy']>[2], signal!: AbortSignal;
  const negentropy = vi.fn<FactComparisonTransport['negentropy']>((scope, initial, cb, abort) => {
    if (calls++) { result = deferred(); physical = deferred(); }
    callbacks = cb; signal = abort;
    return { result: result.promise, settled: physical.promise, cancel() { result.resolve(stopped()); physical.resolve(); } };
  });
  const close = vi.fn(async () => {});
  h.setLoad(async attachment => { h.attachments.push(attachment); return { ...h.transport(), negentropy, close }; });
  unblock.push(() => { result.resolve(stopped()); physical.resolve(); });
  return { ...h, t, session, core, negentropy, close, callbacks: () => callbacks, signal: () => signal,
    finish(value = finished()) { result.resolve(value); physical.resolve(); } };
}

it('constructs and closes an unused comparison without any provider or input getter', async () => {
  const getter = vi.fn(() => { expect.fail('inert provider read'); });
  const ports = Object.defineProperties({}, Object.fromEntries(['current','active','clock','timers','environment','load','retiring','onError'].map(key => [key,{ get:getter }]))) as RuntimeFactComparisonPorts;
  const options = Object.defineProperty({}, 'discloseHeldFactIdsAndTimes', { get:getter });
  const actor = createRuntimeFactComparison(ports, options); await actor.close(); actor.start(); actor.changed(); await actor.operation.settled; actor.operation.cancel();
  expect(getter).not.toHaveBeenCalled();
});
it.each([undefined, null, false, true, [], {}, {discloseHeldFactIdsAndTimes:false}, {discloseHeldFactIdsAndTimes:1}, {discloseHeldFactIdsAndTimes:'true'}, {discloseHeldFactIdsAndTimes:true, endpoint:RELAY}, Object.create({discloseHeldFactIdsAndTimes:true}), {discloseHeldFactIdsAndTimes:true,[Symbol('extra')]:true}])('refuses omitted, nonliteral or widened permission without Core lookup: %j', async input => {
  const lookup = vi.fn(() => { expect.fail('unapproved provider'); });
  const ports = Object.defineProperties({}, Object.fromEntries(['current','clock','timers','env','load','onError'].map(key => [key,{get:lookup}]))) as RuntimeOutboxLeasePorts;
  const slot = createRuntimeOutboxCoordinator(), lease = slot.lease(ports); slot.select(lease);
  const compare = Reflect.get(lease,'compare') as (options:unknown)=>ReturnType<typeof lease.compare>;
  const op = compare.call(lease,input); expect(await op.result).toMatchObject({kind:'refused',reason:'disclosure-required'}); await op.settled; await lease.close(); expect(lookup).not.toHaveBeenCalled();
});
it('owns the slot before a permission getter can reenter and cancel', async () => {
  const lookup = vi.fn(() => { expect.fail('revoked Core read'); }), slot = createRuntimeOutboxCoordinator();
  const ports = Object.defineProperty({},'current',{get:lookup}) as RuntimeOutboxLeasePorts, lease = slot.lease(ports); slot.select(lease);
  let reads = 0, nested!: ReturnType<typeof lease.compare>;
  const options = { get discloseHeldFactIdsAndTimes(): true { reads++; nested = lease.compare(permission()); void lease.close(); return true; } };
  const op = lease.compare(options);try{expect(await nested.result).toMatchObject({reason:'cancelled'});expect(await op.result).toMatchObject({kind:'refused'});await op.settled;expect(reads).toBe(1);expect(lookup).not.toHaveBeenCalled();}finally{await Promise.allSettled([op.settled,nested.settled,lease.close()]);}
});
it('compares actual Core held IDs and returns only counts without ingest, fetch, publication or media consent', async () => {
  const h = await fixture(), saved = await h.save(h.session), before = await h.stores.mum.outbox(), open = h.core.openFiniteFactReceive.bind(h.core), issued:{value:FactReconciliationOperation|null}={value:null};
  const ingress=vi.spyOn(h.core,'openFiniteFactReceive').mockImplementation(async options=>{const opened=await open(options);if(opened.kind!=='ready')return opened;const actual=opened.operation;return{kind:'ready' as const,operation:{...actual,async reconcile(options){const local=await actual.reconcile(options);if(local.kind==='ready')issued.value=local.operation;return local;}}};});
  const op = h.session.compareFacts(permission()); await until(() => h.negentropy.mock.calls.length === 1);
  const [scope, initial] = h.negentropy.mock.calls[0]!;
  expect(issued.value).not.toBeNull();expect(scope).toEqual(issued.value!.scope);expect([...initial]).toEqual([...issued.value!.initial]);
  expect(scope.endpoint).toBe(RELAY); expect(scope.filter.kinds).toEqual([4460]); expect(scope.filter).not.toHaveProperty('limit'); expect(initial[0]).toBe(0x61);
  expect(h.attachments[0]!.configuration()).toMatchObject({relays:[{id:RELAY,url:RELAY}],media:[]});
  expect(await h.callbacks().exchange(emptyReply(),new AbortController().signal)).toEqual({kind:'finished'});
  h.finish(); const value = await op.result; await op.settled; await h.observations[0];
  expect(value).toMatchObject({kind:'compared',agreement:'peer-reported',counts:{need:0}}); if(value.kind==='compared') expect(value.counts.have).toBeGreaterThan(0);
  expect(value).not.toHaveProperty('haveIds'); expect(value).not.toHaveProperty('needIds'); expect(ingress).toHaveBeenCalledOnce(); expect(h.sends).toEqual([]); expect(await h.stores.mum.outbox()).toEqual(before); expect((await h.stores.mum.events()).some(row=>row.id===saved.id)).toBe(true); expect(h.session.fathom()).toBe(h.core); expect(h.close).toHaveBeenCalledOnce();
});
it('does not accept transport finished without a genuine local terminal exchange', async () => {
  const h=await fixture(),op=h.session.compareFacts(permission()); await until(()=>h.negentropy.mock.calls.length===1); h.finish(); expect(await op.result).toMatchObject({kind:'refused',reason:'invalid-input'}); await op.settled;
});
it('uses actual Core mode refusal before any transport lookup', async () => {
  const h=await fixture(1),op=h.session.compareFacts(permission()); expect(await op.result).toMatchObject({kind:'refused',reason:'not-mode2'}); await op.settled; expect(h.attachments).toEqual([]);
});
it.each(['hidden','offline'] as const)('refuses %s before transport and does not retry on resume', async gate => {
  const h=await fixture(),loader=vi.fn(()=>{expect.fail('ineligible provider');}); Object.defineProperty(h.t.ports,'loadOutboxTransport',{get:loader}); h.t.env.set(gate==='hidden'?{visible:false}:{online:false});
  const op=h.session.compareFacts(permission()); expect(await op.result).toMatchObject({kind:'refused'}); await op.settled; h.t.env.set({visible:true,online:true}); await turn(); expect(loader).not.toHaveBeenCalled();
});
it('runs beside the publish lane, queues ingress behind it, and a public outbound stop stays scoped', async () => {
  const h=await fixture(),op=h.session.compareFacts(permission()); await until(()=>h.negentropy.mock.calls.length===1);
  h.session.requestOutbox(); await until(()=>h.attachments.length===2); await h.session.stopOutbox(); expect(h.signal().aborted).toBe(false);
  await queuedThenCancelled(h.session.receiveFacts()); await queuedThenCancelled(h.session.compareFacts(permission())); expect(h.attachments).toHaveLength(2);
  op.cancel(); await op.settled; await h.observations[0]; expect(h.signal().aborted).toBe(true); expect(h.session.fathom()).toBe(h.core); await turn(); expect(h.attachments).toHaveLength(2);
});
it('retires actual Core engine on event barrier before native write while inbound authority was live', async () => {
  const h=await fixture(),saved=await h.save(h.session),op=h.session.compareFacts(permission()); await until(()=>h.negentropy.mock.calls.length===1);
  await h.core[SESSION_COMMIT]({deleted:{put:[{type:'event',id:saved.id,cause:null,author:null,c:null,at:NOW}]}}); await op.settled; expect(h.signal().aborted).toBe(true); expect(await h.callbacks().exchange(emptyReply(),new AbortController().signal)).toEqual({kind:'unavailable'}); expect(await op.result).toMatchObject({kind:'refused'}); expect(h.session.fathom()).toBe(h.core);
});
it('holds the exact falsy unknown cleanup cause across new intent and Source retirement', async () => {
  const h=await fixture(); h.close.mockImplementation(async()=>{throw false;}); const op=h.session.compareFacts(permission()); await until(()=>h.negentropy.mock.calls.length===1); op.cancel();
  expect(await op.settled.then(()=> 'wrong',error=>error)).toBe(false); expect(await h.observations[0]!.then(()=> 'wrong',error=>error)).toBe(false); expect(await h.session.compareFacts(permission()).result).toMatchObject({reason:'busy'}); expect(await retireRuntimeOutbox(h.t.runtime).then(()=> 'wrong',error=>error)).toBe(false); expect(h.attachments).toHaveLength(1);
});
it('aborts the actual queued AUTH signal on comparison cancellation while retaining its raw promise', async () => {
  const h=await fixture(),op=h.session.compareFacts(permission()); await until(()=>h.negentropy.mock.calls.length===1);
  const entered=deferred<void>(),release=deferred<void>(); unblock.push(()=>release.resolve());
  const holding=h.locks.withLock('fathom-write-'+dbName(h.session.profile.device),async()=>{entered.resolve();await release.promise;}); await entered.promise;
  const auth=vi.spyOn(h.core,'authenticateRelay');
  const pending=h.attachments[0]!.authenticate({endpoint:RELAY,challenge:'queued comparison auth'},new AbortController().signal);
  try {
    await until(()=>auth.mock.calls.length===1); await turn();
    let done=false;void op.settled.then(()=>{done=true;});op.cancel();
    expect(auth.mock.calls[0]![1].aborted).toBe(true);
    await turn();expect(done).toBe(false);await queuedThenCancelled(h.session.compareFacts(permission()));
  } finally {release.resolve();await holding;await pending;await op.settled;}
  expect(h.session.fathom()).toBe(h.core);
});
it('retires actual local engine cancellation before a queued exchange invocation runs', async () => {
  const h=await fixture(),open=h.core.openFiniteFactReceive.bind(h.core);let engine:FactReconciliationOperation|null=null;
  vi.spyOn(h.core,'openFiniteFactReceive').mockImplementation(async options=>{
    const opened=await open(options);if(opened.kind!=='ready')return opened;const actual=opened.operation;
    return{kind:'ready' as const,operation:{...actual,async reconcile(options){const result=await actual.reconcile(options);if(result.kind==='ready')engine=result.operation;return result;}}};
  });
  const op=h.session.compareFacts(permission());await until(()=>h.negentropy.mock.calls.length===1);expect(engine).not.toBeNull();
  const pending=h.callbacks().exchange(emptyReply(),new AbortController().signal);
  try{engine!.cancel();expect(h.signal().aborted).toBe(true);expect(await pending).toEqual({kind:'unavailable'});await op.settled;}
  finally{op.cancel();await pending;await op.settled;}
});
it('captures explicit acknowledgement once and inspects no caller permission again', async () => {
  const h=await fixture();let reads=0;const options={get discloseHeldFactIdsAndTimes():true{reads++;return true;}};
  const op=h.session.compareFacts(options);await until(()=>h.negentropy.mock.calls.length===1);
  Object.defineProperty(options,'discloseHeldFactIdsAndTimes',{get(){expect.fail('permission reread');}});
  expect(await h.callbacks().exchange(emptyReply(),new AbortController().signal)).toEqual({kind:'finished'});h.finish();expect(await op.result).toMatchObject({kind:'compared'});await op.settled;op.cancel();expect(reads).toBe(1);
});
it('stops permission reflection reentry before any field or Core getter', async () => {
  const slot=createRuntimeOutboxCoordinator(),lookup=vi.fn(()=>{expect.fail('retired provider');}),field=vi.fn();
  const ports=Object.defineProperty({},'current',{get:lookup})as RuntimeOutboxLeasePorts,lease=slot.lease(ports);slot.select(lease);
  const options=new Proxy(permission(),{ownKeys(target){void lease.close();return Reflect.ownKeys(target);},get(target,key,receiver){field();return Reflect.get(target,key,receiver);}});
  const op=lease.compare(options);expect(await op.result).toMatchObject({kind:'refused'});await op.settled;expect(field).not.toHaveBeenCalled();expect(lookup).not.toHaveBeenCalled();
});
it('retains actual queued Core metadata capture after cancel without any late metadata or Worker dispatch', async () => {
  const h=await fixture(),open=h.core.openFiniteFactReceive.bind(h.core),entered=deferred<void>(),release=deferred<void>(),delivered=deferred<void>();unblock.push(()=>release.resolve());
  let holding:Promise<void>|null=null;
  vi.spyOn(h.core,'openFiniteFactReceive').mockImplementation(async options=>{
    const opened=await open(options);if(opened.kind==='ready'&&holding===null){holding=h.locks.withLock('fathom-write-'+dbName(h.session.profile.device),async()=>{entered.resolve();await release.promise;});await entered.promise;delivered.resolve();}return opened;
  });
  const metadata=vi.spyOn(h.stores.mum,'factMetadataPage'),writer=vi.spyOn(h.locks,'withLock'),op=h.session.compareFacts(permission());
  try{
    await delivered.promise;await turn();expect(writer.mock.calls.length).toBeGreaterThan(1);expect(metadata).not.toHaveBeenCalled();expect(h.negentropy).not.toHaveBeenCalled();
    let done=false;void op.settled.then(()=>{done=true;});op.cancel();expect(await op.result).toMatchObject({kind:'refused',reason:'cancelled'});await turn();expect(done).toBe(false);await queuedThenCancelled(h.session.compareFacts(permission()));
    release.resolve();await holding;await op.settled;expect(metadata).not.toHaveBeenCalled();expect(h.negentropy).not.toHaveBeenCalled();expect(h.session.fathom()).toBe(h.core);
  }finally{release.resolve();await holding;op.cancel();await op.settled;}
});
it('adopts a late transport after cancel and keeps a later profile behind its actual close', async () => {
  const h=await fixture(),factory=deferred<RuntimeNetworkTransport>(),release=deferred<void>(),entered=deferred<void>(),nextTransport=deferred<void>();let loads=0;
  h.setLoad(async()=>{loads++;if(loads===2)nextTransport.resolve();return loads===1?factory.promise:h.transport();});unblock.push(()=>{factory.resolve(h.transport());release.resolve();});
  const op=h.session.compareFacts(permission());await until(()=>loads===1);op.cancel();expect(await op.result).toMatchObject({reason:'cancelled'});
  const closing=h.t.runtime.closeProfile();await turn();await h.clock.advance(CLOSE_WAIT_MS);await closing;const dad=await h.t.open('dad');dad.requestOutbox();
  let done=false;void op.settled.then(()=>{done=true;});await turn();expect(loads).toBe(1);expect(done).toBe(false);
  factory.resolve({...h.transport(),negentropy:h.negentropy,async close(){entered.resolve();await release.promise;}});await entered.promise;await turn();expect(h.negentropy).not.toHaveBeenCalled();expect(done).toBe(false);expect(loads).toBe(1);
  release.resolve();await op.settled;await nextTransport.promise;expect(loads).toBe(2);
});
it('keeps an actual Core opening promise owned across bounded profile close and fresh profile intent', async () => {
  const h=await fixture(),open=h.core.openFiniteFactReceive.bind(h.core),entered=deferred<void>(),release=deferred<void>();unblock.push(()=>release.resolve());
  vi.spyOn(h.core,'openFiniteFactReceive').mockImplementation(async options=>{entered.resolve();await release.promise;return open(options);});
  const op=h.session.compareFacts(permission());await entered.promise;op.cancel();const closing=h.t.runtime.closeProfile();await turn();await h.clock.advance(CLOSE_WAIT_MS);await closing;
  const dad=await h.t.open('dad');dad.requestOutbox();let done=false;void op.settled.then(()=>{done=true;});await turn();expect(done).toBe(false);expect(h.attachments).toHaveLength(0);
  release.resolve();await op.settled;await until(()=>h.attachments.length===1);expect(h.negentropy).not.toHaveBeenCalled();expect(dad.closed).toBe(false);
});
it.each(['hidden','offline']as const)('retires active comparison on %s without automatic resume',async gate=>{
  const h=await fixture(),op=h.session.compareFacts(permission());await until(()=>h.negentropy.mock.calls.length===1);h.t.env.set(gate==='hidden'?{visible:false}:{online:false});expect(h.signal().aborted).toBe(true);await op.settled;
  h.t.env.set({visible:true,online:true});await turn();expect(h.negentropy).toHaveBeenCalledOnce();expect(h.session.fathom()).toBe(h.core);
});
it('retires accepted record replacement and requires fresh comparison acknowledgement',async()=>{
  const h=await fixture(),op=h.session.compareFacts(permission());await until(()=>h.negentropy.mock.calls.length===1);await h.mode(h.core,2);await op.settled;expect(h.signal().aborted).toBe(true);expect(await op.result).toMatchObject({kind:'refused'});await turn();expect(h.negentropy).toHaveBeenCalledOnce();
  const next=h.session.compareFacts(permission());await until(()=>h.negentropy.mock.calls.length===2);next.cancel();await next.settled;
});
it.each(['current','env','clock','timers','load','acquireNetwork']as const)('fences a %s provider getter that closes the comparison lease',async key=>{
  const h=await fixture(),slot=createRuntimeOutboxCoordinator(),dispatch=vi.fn(async()=>key==='acquireNetwork'?{release(){}}:h.transport()),load=vi.fn(async()=>({...h.transport(),negentropy:h.negentropy}));let closing:Promise<void>|null=null;
  const ports:RuntimeOutboxLeasePorts={current:()=>h.core,clock:h.clock,timers:h.clock,env:h.t.env,load};
  const lease=slot.lease(ports);cleanup.push(()=>lease.close());slot.select(lease);
  Object.defineProperty(ports,key,{get(){closing=lease.close();return key==='current'?dispatch:key==='env'?h.t.env:key==='clock'||key==='timers'?h.clock:dispatch;}});
  const op=lease.compare(permission());expect(await op.result).toMatchObject({kind:'refused'});expect(await op.settled.then(()=> 'settled',error=>error)).toBe('settled');await closing;expect(dispatch).not.toHaveBeenCalled();expect(load).not.toHaveBeenCalled();expect(h.negentropy).not.toHaveBeenCalled();
});
it('returns fixed unavailable from retired callbacks without reading their inputs or providers',async()=>{
  const h=await fixture(),op=h.session.compareFacts(permission());await until(()=>h.negentropy.mock.calls.length===1);const callbacks=h.callbacks(),attachment=h.attachments[0]!;op.cancel();await op.settled;
  const getter=vi.fn(()=>{expect.fail('terminal input read');}),signal=Object.defineProperty({},'aborted',{get:getter})as AbortSignal,frame=new Proxy(Uint8Array.of(0x61),{get:getter,getPrototypeOf:getter});
  const request=Object.defineProperties({},{endpoint:{get:getter},challenge:{get:getter}})as{endpoint:string;challenge:string};
  expect(await callbacks.exchange(frame,signal)).toEqual({kind:'unavailable'});expect(await attachment.authenticate(request,signal)).toEqual({kind:'unavailable',reason:'cancelled'});op.cancel();expect(getter).not.toHaveBeenCalled();
});
it('keeps the exact falsy AUTH callback failure after all known work drains',async()=>{
  const h=await fixture(),op=h.session.compareFacts(permission());await until(()=>h.negentropy.mock.calls.length===1);vi.spyOn(h.core,'authenticateRelay').mockRejectedValue(false);
  expect(await h.attachments[0]!.authenticate({endpoint:RELAY,challenge:'failed actual callback'},new AbortController().signal).then(()=> 'wrong',error=>error)).toBe(false);op.cancel();expect(await op.settled.then(()=> 'wrong',error=>error)).toBe(false);expect(await h.observations[0]!.then(()=> 'wrong',error=>error)).toBe(false);expect(await h.session.compareFacts(permission()).result).toMatchObject({reason:'busy'});
});
it('holds the exact falsy native origin release failure instead of granting a later operation',async()=>{
  const h=await fixture(),hold=h.locks.tryHold.bind(h.locks),release=vi.fn(async()=>{throw false;});
  vi.spyOn(h.locks,'tryHold').mockImplementation(async name=>name==='fathom-sync-network'?{release}:hold(name));
  const op=h.session.compareFacts(permission());await until(()=>h.negentropy.mock.calls.length===1);expect(await h.callbacks().exchange(emptyReply(),new AbortController().signal)).toEqual({kind:'finished'});h.finish();await op.settled;expect(await h.observations[0]!.then(()=> 'wrong',error=>error)).toBe(false);expect(release).toHaveBeenCalledOnce();expect(await h.session.compareFacts(permission()).result).toMatchObject({reason:'busy'});expect(await retireRuntimeOutbox(h.t.runtime).then(()=> 'wrong',error=>error)).toBe(false);
});
it('caps AUTH admission at three and owns each actual callback through cancellation',async()=>{
  const h=await fixture(),op=h.session.compareFacts(permission());await until(()=>h.negentropy.mock.calls.length===1);const body=deferred<void>();unblock.push(()=>body.resolve());
  const auth=vi.spyOn(h.core,'authenticateRelay').mockImplementation(async()=>{await body.promise;return{kind:'unavailable',reason:'cancelled'};});
  const work=Array.from({length:4},(_,i)=>h.attachments[0]!.authenticate({endpoint:RELAY,challenge:'bounded callback '+i},new AbortController().signal));
  try{await turn();expect(auth).toHaveBeenCalledTimes(3);op.cancel();expect(auth.mock.calls.every(call=>call[1].aborted)).toBe(true);let done=false;void op.settled.then(()=>{done=true;});await turn();expect(done).toBe(false);}
  finally{body.resolve();await Promise.all(work);op.cancel();await op.settled;}
});
it('does not return a terminal frame when the actual Core loses authority in its abort callback',async()=>{
  const h=await fixture(),open=h.core.openFiniteFactReceive.bind(h.core);let closing:Promise<void>|null=null;
  vi.spyOn(h.core,'openFiniteFactReceive').mockImplementation(async options=>{const opened=await open(options);if(opened.kind!=='ready')return opened;const actual=opened.operation;return{kind:'ready' as const,operation:{...actual,async reconcile(options){const local=await actual.reconcile(options);if(local.kind==='ready')local.operation.signal.addEventListener('abort',()=>{closing=h.core.close();},{once:true});return local;}}};});
  const op=h.session.compareFacts(permission());await until(()=>h.negentropy.mock.calls.length===1);expect(await h.callbacks().exchange(emptyReply(),new AbortController().signal)).toEqual({kind:'unavailable'});expect(await op.result).toMatchObject({kind:'refused'});await op.settled;await closing;expect(h.core.writable).toBe(false);
});
it('refuses malformed peer bytes through actual Core without a follow-on frame or fetch',async()=>{
  const h=await fixture(),op=h.session.compareFacts(permission());await until(()=>h.negentropy.mock.calls.length===1);expect(await h.callbacks().exchange(Uint8Array.of(0x60),new AbortController().signal)).toEqual({kind:'unavailable'});expect(await op.result).toMatchObject({kind:'refused'});await op.settled;expect(h.sends).toEqual([]);expect(h.negentropy).toHaveBeenCalledOnce();
});
it('includes an unpublished fact whose media bytes remain held without loading or sending those bytes',async()=>{
  const h=await fixture(),bytes=new Uint8Array(32).fill(37),hash=createHash('sha256').update(bytes).digest('hex');
  const saved=await h.core.save({vaultOwner:h.session.profile.person,tierName:'private',content:{type:'entry',item:'ef'.repeat(16),op:'create',set:{date:'2026-01-01',mode:'write',text:'Media remains held',media:[{media_id:'e1'.repeat(16),type:'photo',mime:'image/jpeg',size:bytes.length,sha256:hash,key:'e2'.repeat(32)}]}},blobs:[{sha256:hash,bytes}]});expect(saved.ok).toBe(true);if(!saved.ok)throw Error(JSON.stringify(saved));
  const opened=await h.core.openFiniteFactReceive({});expect(opened.kind).toBe('ready');if(opened.kind!=='ready')throw Error('fixture');const cut=await opened.operation.inventory();expect(cut.kind).toBe('ready');if(cut.kind!=='ready')throw Error('fixture');expect(cut.inventory.points.map(point=>point.id)).toContain(saved.event.id);opened.operation.cancel();
  const payload=vi.spyOn(h.stores.mum,'blob'),op=h.session.compareFacts(permission());await until(()=>h.negentropy.mock.calls.length===1);expect(await h.callbacks().exchange(emptyReply(),new AbortController().signal)).toEqual({kind:'finished'});h.finish();expect(await op.result).toMatchObject({kind:'compared',counts:{have:cut.inventory.points.length,need:0}});await op.settled;expect(payload).not.toHaveBeenCalled();expect(h.sends).toEqual([]);
});
it('joins independent actual host settlement after logical result and transport close',async()=>{
  const h=await fixture(),body=deferred<void>();unblock.push(()=>body.resolve());
  h.negentropy.mockImplementation(()=>({result:Promise.resolve(stopped()),settled:body.promise,cancel(){}}));
  const op=h.session.compareFacts(permission());await until(()=>h.negentropy.mock.calls.length===1);op.cancel();expect((await op.result).kind).not.toBe('compared');let done=false;void op.settled.then(()=>{done=true;});
  try{await turn();expect(done).toBe(false);await queuedThenCancelled(h.session.compareFacts(permission()));}finally{body.resolve();op.cancel();await op.settled;}
});
it('pins the accepted record before a pending actual Core factory and never adopts a replacement',async()=>{
  const h=await fixture(),open=h.core.openFiniteFactReceive.bind(h.core),entered=deferred<void>(),release=deferred<void>();unblock.push(()=>release.resolve());
  vi.spyOn(h.core,'openFiniteFactReceive').mockImplementation(async options=>{entered.resolve();await release.promise;return open(options);});
  const op=h.session.compareFacts(permission());let result:unknown=undefined;void op.result.then(value=>{result=value;});
  try{await entered.promise;await h.mode(h.core,2);release.resolve();await until(()=>result!==undefined||h.negentropy.mock.calls.length>0);expect(h.negentropy).not.toHaveBeenCalled();expect(await op.result).toMatchObject({kind:'refused'});}finally{release.resolve();op.cancel();await op.settled;}
});
it('retires a comparison when the current actual Core identity changes even if its record stays equal',async()=>{
  const h=await fixture(),other=h.tab(),dad=await other.open('dad'),slot=createRuntimeOutboxCoordinator();let current=h.core;
  const lease=slot.lease({current:()=>current,clock:h.clock,timers:h.clock,env:h.t.env,load:async()=>({...h.transport(),negentropy:h.negentropy})});cleanup.push(()=>lease.close());slot.select(lease);const op=lease.compare(permission());await until(()=>h.negentropy.mock.calls.length===1);
  try{expect(dad.fathom().snapshot()!.ledger.record.eventId).toBe(h.core.snapshot()!.ledger.record.eventId);current=dad.fathom();lease.changed();await turn();expect(h.signal().aborted).toBe(true);expect(await op.result).toMatchObject({kind:'refused'});}finally{op.cancel();await op.settled;}
  expect(dad.fathom().writable).toBe(true);expect(h.core.writable).toBe(true);
});
