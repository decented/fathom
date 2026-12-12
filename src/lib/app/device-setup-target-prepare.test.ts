import { IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../test/fake-signer';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { verifySignedEvent } from '../core/events/event';
import { readFactTags } from '../core/events/fact-event';
import { openFact, sealFact } from '../core/events/seal';
import { parseWire, wireJson } from '../core/events/wire';
import { createMetaVault, DEVICE_SETUP_META_PREFIX, metaKeyName } from '../core/keys/meta-seal';
import { epochKeyName, rootKeyName } from '../core/keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../core/keys/vault';
import { insecureSeededRng } from '../core/ports';
import { OpeningScope } from '../core/opening';
import { dbName, META } from '../core/store/store';
import { createDeviceSetupMetadata } from '../core/sync/device-setup-metadata';
import { DeviceSetupReads, loadDeviceSetupMetadata } from '../core/sync/device-setup-store';
import { captureDeviceSetupTargetInstalling } from '../core/sync/device-setup-target-installing';
import { withExistingDeviceSetupJournalStore, withExistingDeviceSetupStore } from '../platform/idb/device-setup-existing-store';
import { inspectDeviceSetupTarget, prepareDeviceSetupTargetInstallation, type DeviceSetupTargetPreparePorts } from './device-setup-target-inspect';
import { prepareDeviceSetupTargetInstallationFromHeld } from './device-setup-target-inspect';
import { DeviceRecordEnvelopeError, openDeviceRecordEnvelope } from '../core/sync/device-record-envelope';
import { writerLockName } from './key-names';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function harness() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue'); const target = await h.target(issued.qr);
  const accepted = await h.source.acceptDeviceSetupSourceHello(target.original.wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
  const bound = await h.source.confirmDeviceSetupSource(accepted.candidate); if (bound.kind !== 'bound') throw Error('fixture confirmation');
  const staged = await h.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw Error('fixture stage');
  const incoming = (await h.sourceStore.events()).filter(row => row.kind === 4460 || row.kind === 1059 && verifySignedEvent(parseWire(row.wire))!.tags.some(tag => tag[0] === 'p' && tag[1] === target.device.pubkey));
  await target.store.commit({ events: { put: incoming.map(row => ({ ...row, authored: false, imported: true })) } }); target.keys.lock();
  const scope = new OpeningScope(); cleanup.push(() => scope.cancel());
  const ports: DeviceSetupTargetPreparePorts = { db: h.db, locks: h.locks, rng: h.ports.rng, signer: fakeSigner({ key: h.s.fx.people.mum.key, clock: h.clock }), keyStoreFor: h.keyStoreFor,
    withStore: (device, work, check) => withExistingDeviceSetupJournalStore({ factory: h.factory, device, work, check }) };
  const chain = h.s.fx.recordEvents.map(wireJson), run = () => prepareDeviceSetupTargetInstallation(ports, target.row.id, target.row.deviceSetup!, chain, { scope, check() {} });
  async function state() {
    await target.keys.unlockGrace(); const raw = await target.keys.get(metaKeyName); if (!raw) throw Error('fixture meta');
    const owner = new OpeningScope(), vault = createMetaVault(raw, h.ports.rng), codec = createDeviceSetupMetadata({ device: target.device, person: target.row.person, vault, scope: owner, check() {} });
    const reads = new DeviceSetupReads(target.store, owner, () => {}), loaded = await loadDeviceSetupMetadata(reads, codec);
    cleanup.push(async () => { owner.cancel(); await reads.drain(); vault.wipe(); raw.fill(0); for (const entry of loaded.journals) for (const bytes of entry.proofs.values()) bytes.fill(0); });
    return { loaded, codec };
  }
  return { ...h, issued, target, bound, scope, ports, run, state };
}

function runHeld(h: Awaited<ReturnType<typeof harness>>) {
  return prepareDeviceSetupTargetInstallationFromHeld(h.ports,h.target.row.id,h.target.row.deviceSetup!,{ scope:h.scope,check() {} });
}
async function heldRecordRows(h: Awaited<ReturnType<typeof harness>>) {
  const scope=new OpeningScope(), records: { row: Awaited<ReturnType<typeof h.target.store.events>>[number]; wire: string }[]=[];
  try {
    for (const row of await h.target.store.events()) {
      if (row.kind!==1059 || !verifySignedEvent(parseWire(row.wire))!.tags.some(tag=>tag[0]==='p' && tag[1]===h.target.device.pubkey)) continue;
      try { const opened=openDeviceRecordEnvelope(row.wire,h.target.device,scope); records.push({ row,wire:wireJson(opened.record) }); }
      catch(error) { if (!(error instanceof DeviceRecordEnvelopeError) || error.reason!=='unsupported-inner') throw error; }
    }
    return records;
  } finally { scope.cancel(); }
}
it('from-held preparation discovers actual protected QR-pinned record envelopes without a caller chain',async()=>{
  const h=await harness(), before=await h.target.store.readAll(), put=vi.spyOn(IDBObjectStore.prototype,'put');
  const result=await runHeld(h);
  expect(result).toMatchObject({ kind:'installing',knownInstalling:true });
  expect(result.basis.chain.wires).toEqual(h.s.fx.recordEvents.map(wireJson)); expect(result.basis.digest).toBe(h.bound.frontier);
  expect(put.mock.contexts.every(context=>(context as IDBObjectStore).name==='meta')).toBe(true);
  expect(await h.target.store.readAll()).toEqual(before); expect(await h.target.store.meta(META.familyId)).toBeNull();
  expect((await h.db.profile(h.target.row.id))!.deviceSetup).toBe(h.target.row.deviceSetup);
  expect(h.target.keys.isLocked()).toBe(true);
});
it.each(['direct','parked'] as const)('from-held preparation authenticates %s records while retaining the complete physical image',async placement=>{
  const h=await harness(), records=await heldRecordRows(h); expect(records).toHaveLength(h.s.fx.recordEvents.length);
  await h.target.store.commit({ events:{ del:records.map(record=>record.row.id) } });
  const removed=new Set(records.map(record=>record.row.id));expect((await h.target.store.events()).filter(row=>removed.has(row.id))).toEqual([]);
  if(placement==='direct') await h.target.store.commit({ events:{ put:h.s.fx.recordEvents.map(event=>({ id:event.id,wire:wireJson(event),kind:4464,author:event.pubkey,v:null,c:null,authored:false,imported:true,storedAt:h.clock.nowSeconds() })) } });
  else await h.target.store.commit({ parked:{ put:records.map(({ row })=>({ id:row.id,wire:row.wire,author:row.author,reason:'waiting-for-record-chain',since:h.clock.nowSeconds(),nextRetry:h.clock.nowSeconds(),imported:true })) } });
  if(placement==='parked')expect((await h.target.store.parked()).map(row=>row.id).sort()).toEqual([...removed].sort());
  const before=await h.target.store.readAll(); const result=await runHeld(h);
  expect(result.knownInstalling).toBe(true); expect(result.basis.chain.wires).toEqual(h.s.fx.recordEvents.map(wireJson));
  expect(await h.target.store.readAll()).toEqual(before);
});
it('from-held preparation holds a missing original record before sealing or native intent writes',async()=>{
  const h=await harness(), records=await heldRecordRows(h); expect(records.length).toBeGreaterThan(1);
  const qr=JSON.parse(h.issued.qr),required=records.find(record=>JSON.parse(record.wire).id===qr.head);expect(required).toBeDefined();
  await h.target.store.commit({ events:{ del:[required!.row.id] } });
  expect((await h.target.store.events()).some(row=>row.id===required!.row.id)).toBe(false);
  const draw=vi.spyOn(h.ports.rng,'bytes'), put=vi.spyOn(IDBObjectStore.prototype,'put');
  await expect(runHeld(h)).rejects.toMatchObject({ knownInstalling:false,cause:{ reason:'incomplete' } });
  expect(draw).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled();
  expect((await h.state()).loaded.journals[0]!.journal.state.phase).toBe('pending');
});
it('from-held preparation refuses a malformed addressed record instead of selecting other favorable records',async()=>{
  const h=await harness(), records=await heldRecordRows(h), row=records[0]!.row;
  await h.target.store.commit({ events:{ put:[{ ...row,wire:JSON.stringify({ ...JSON.parse(row.wire),sig:'00'.repeat(64) }) }] } });
  const put=vi.spyOn(IDBObjectStore.prototype,'put');
  await expect(runHeld(h)).rejects.toMatchObject({ knownInstalling:false,cause:{ reason:'invalid-local-state' } });
  expect(put).not.toHaveBeenCalled();
});
it.each(['foreign','newer'] as const)('from-held preparation holds a %s direct record before preparing intent',async mode=>{
  const h=await harness(), event=h.s.fx.signAs('mum',{ kind:4464,created_at:h.clock.nowSeconds(),tags:[],content:JSON.stringify({ ...JSON.parse(h.s.fx.recordEvent.content),version:3,...(mode==='foreign'?{ family_id:'ff'.repeat(16) }:{ v:2 }) }) });
  await h.target.store.commit({ events:{ put:[{ id:event.id,wire:wireJson(event),kind:4464,author:event.pubkey,v:null,c:null,authored:false,imported:true,storedAt:h.clock.nowSeconds() }] } });
  const put=vi.spyOn(IDBObjectStore.prototype,'put');
  await expect(runHeld(h)).rejects.toMatchObject({ knownInstalling:false,cause:{ reason:'invalid-local-state' } }); expect(put).not.toHaveBeenCalled();
});
it('from-held preparation respects a typed original-record event barrier before intent construction',async()=>{
  const h=await harness(); await h.target.store.commit({ deleted:{ put:[{ id:h.s.fx.recordEvents[0]!.id,type:'event',author:null,c:null,at:0 }] } });
  const put=vi.spyOn(IDBObjectStore.prototype,'put');
  await expect(runHeld(h)).rejects.toMatchObject({ knownInstalling:false,cause:{ reason:'invalid-local-state' } }); expect(put).not.toHaveBeenCalled();
});
it.each([false,null,0])('from-held preparation preserves actual intent durability before a late falsy Store release %s',async failure=>{
  const h=await harness(), original=h.ports.withStore;
  h.ports.withStore=async(...args)=>{ await original(...args); throw failure; };
  await expect(runHeld(h)).rejects.toMatchObject({ knownInstalling:true,cause:failure });
  expect((await h.state()).loaded.journals[0]!.journal.state.phase).toBe('installing');
});
it('from-held preparation rechecks queued release cancellation while retaining known native intent',async()=>{
  const h=await harness(), acquire=h.locks.tryHold.bind(h.locks);let released=false;
  vi.spyOn(h.locks,'tryHold').mockImplementation(async name=>{
    const actual=await acquire(name);if(!actual || name!==writerLockName(h.target.device.pubkey))return actual;
    return { release(){ released=true;const result=actual.release();queueMicrotask(()=>h.scope.cancel());return result; } };
  });
  await expect(runHeld(h)).rejects.toMatchObject({ knownInstalling:true,cause:{ name:'AbortError' } });expect(released).toBe(true);
  expect((await h.state()).loaded.journals[0]!.journal.state.phase).toBe('installing');
});
it('from-held discovery charges record carriers against the same original eight-MiB budget before sealing',async()=>{
  const h=await harness(), payload='x'.repeat(950000), events=Array.from({length:9},(_,index)=>h.s.fx.signAs('dad',{ kind:4464,created_at:h.clock.nowSeconds()+index,tags:[],content:JSON.stringify({ ...JSON.parse(h.s.fx.recordEvent.content),managing:h.s.fx.people.dad.pubkey,version:3,unused:payload }) }));
  await h.target.store.commit({ events:{ put:events.map(event=>({ id:event.id,wire:wireJson(event),kind:4464,author:event.pubkey,v:null,c:null,authored:false,imported:true,storedAt:h.clock.nowSeconds() })) } });
  const draw=vi.spyOn(h.ports.rng,'bytes'), put=vi.spyOn(IDBObjectStore.prototype,'put');
  await expect(runHeld(h)).rejects.toMatchObject({ knownInstalling:false,cause:{ reason:'scope-too-large' } });
  expect(draw).not.toHaveBeenCalled();expect(put).not.toHaveBeenCalled();
});
it('from-held preparation refuses a changed complete row basis after the first physical protected scope drains',async()=>{
  const h=await harness(), keys=h.keyStoreFor(h.target.row.id), originalStore=h.ports.withStore, commit=vi.fn();let calls=0,changed=false;
  const event=h.s.fx.signAs('mum',{ kind:4464,created_at:h.clock.nowSeconds(),tags:[],content:JSON.stringify({ ...JSON.parse(h.s.fx.recordEvent.content),version:3 }) });
  h.ports.keyStoreFor=()=>({ async withExistingDeviceSetupReadKey(work,check){
    const invocation=++calls;await keys.withExistingDeviceSetupReadKey(work,check);
    if(invocation===1){ await h.target.store.commit({ events:{ put:[{ id:event.id,wire:wireJson(event),kind:4464,author:event.pubkey,v:null,c:null,authored:false,imported:true,storedAt:h.clock.nowSeconds() }] } });changed=true; }
  } });
  h.ports.withStore=(device,work,check)=>originalStore(device,view=>work({ ...view,commitSetupMeta(meta,committed){commit();return view.commitSetupMeta(meta,committed);} }),check);
  await expect(runHeld(h)).rejects.toMatchObject({ knownInstalling:false });expect(changed).toBe(true);expect(calls).toBe(2);expect(commit).not.toHaveBeenCalled();
  expect((await h.state()).loaded.journals[0]!.journal.state.phase).toBe('pending');
});
it('stores independently proved installing intent on the existing native handle while leaving all roots/floors/profile gates held', async () => {
  const h = await harness(), rows = await h.target.store.readAll(), oldNames = await h.target.store.metaNames(DEVICE_SETUP_META_PREFIX, 8192);
  const old = new Map(await Promise.all(oldNames.names.map(async name => [name, await h.target.store.meta(name)] as const))), put = vi.spyOn(IDBObjectStore.prototype, 'put');
  const result = await h.run(); expect(result.kind).toBe('installing'); expect(result.knownInstalling).toBe(true); expect(result.basis.digest).toBe(h.bound.frontier); expect(h.target.keys.isLocked()).toBe(true);
  expect(put.mock.contexts.every(context => (context as IDBObjectStore).name === 'meta')).toBe(true);
  const after = await h.state(), installing = captureDeviceSetupTargetInstalling({ stored: after.loaded.journals[0]!, expected: { profile: h.target.row.id, reservation: h.target.row.deviceSetup! }, codec: after.codec, check() {} });
  expect(installing.basis.recipientBinding).toBe(h.bound.fact); expect(installing.basis.frontierDigest).toBe(h.bound.frontier);
  const journalName = after.codec.journalName(installing.journal.ceremony, 'target'); expect(old.size).toBeGreaterThan(2);
  for (const [name, value] of old) if (name !== journalName) expect(await h.target.store.meta(name)).toBe(value);
  for (const vault of [h.s.fx.vaults.mum, h.s.fx.vaults.sam, h.s.fx.vaults.ada]) expect(await h.target.keys.get(rootKeyName(vault.vaultId, rootFingerprint(vault.root)))).toBeNull();
  expect(await h.target.store.readAll()).toEqual(rows); expect(await h.target.store.meta(META.familyId)).toBeNull(); expect((await h.db.profile(h.target.row.id))!.deviceSetup).toBe(h.target.row.deviceSetup);
});
it('keeps positive actual intent durability when cancellation arrives after native dispatch', async () => {
  const h = await harness(), put = IDBObjectStore.prototype.put; let cancelled = false;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) { const request = put.apply(this, args); if (this.name === 'meta') request.addEventListener('success', () => { cancelled = true; h.scope.cancel(); }); return request; });
  await expect(h.run()).rejects.toMatchObject({ knownInstalling: true, cause: { name: 'AbortError' } }); expect(cancelled).toBe(true);
  const after = await h.state(); expect(after.loaded.journals[0]!.journal.state.phase).toBe('installing'); expect((await h.db.profile(h.target.row.id))!.deviceSetup).toBe(h.target.row.deviceSetup);
});
it('does not claim intent durability after an actual rejected atomic metadata transaction', async () => {
  const h = await harness(), put = IDBObjectStore.prototype.put, failure = Error('actual intent put failed');
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) { if (this.name === 'meta') throw failure; return put.apply(this, args); });
  await expect(h.run()).rejects.toMatchObject({ knownInstalling: false, cause: failure });
  const after = await h.state(); expect(after.loaded.journals[0]!.journal.state.phase).toBe('pending');
});
it('keeps both caller writers through the actual commit port promise after logical cancellation', async () => {
  const h = await harness(), entered = deferred(), finish = deferred(), original = h.ports.withStore; let settled = false;
  h.ports.withStore = (device, work, check) => original(device, view => work({ ...view, async commitSetupMeta(meta, committed) { await view.commitSetupMeta(meta, committed); entered.resolve(); await finish.promise; } }), check);
  const running = h.run(); void running.then(() => { settled = true; }, () => { settled = true; });
  await Promise.race([entered.promise, running.then(() => { throw Error('fixture unexpectedly settled'); }, error => { throw error; })]); h.scope.cancel();
  try { expect(settled).toBe(false); expect(await h.locks.tryHold(writerLockName(h.target.device.pubkey))).toBeNull(); expect(await h.locks.tryHold('fathom-write-' + dbName(h.target.device.pubkey))).toBeNull(); } finally { finish.resolve(); }
  await expect(running).rejects.toMatchObject({ knownInstalling: true, cause: { name: 'AbortError' } });
});
it('refuses a late ordinary floor mutation after key-scope settlement before committing any intent', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), original = h.ports.withStore, commit = vi.fn(); let changed = false;
  h.ports.keyStoreFor = () => ({ async withExistingDeviceSetupReadKey(work, check) { await keys.withExistingDeviceSetupReadKey(work, check); changed = true; await h.target.store.commit({ meta: { [META.anchor]: 'unexpected floor' } }); } });
  h.ports.withStore = (device, work, check) => original(device, view => work({ ...view, commitSetupMeta(meta, committed) { commit(); return view.commitSetupMeta(meta, committed); } }), check);
  await expect(h.run()).rejects.toMatchObject({ knownInstalling: false, cause: { reason: 'not-pending' } }); expect(changed).toBe(true); expect(commit).not.toHaveBeenCalled();
  const after = await h.state(); expect(after.loaded.journals[0]!.journal.state.phase).toBe('pending');
});
it('retains known intent while withholding favorable metadata when actual profile-hold release cancels the caller', async () => {
  const h = await harness(), acquire = h.locks.tryHold.bind(h.locks); let released = false;
  vi.spyOn(h.locks, 'tryHold').mockImplementation(async name => { const hold = await acquire(name); if (!hold || name !== writerLockName(h.target.device.pubkey)) return hold;
    return { release() { released = true; h.scope.cancel(); hold.release(); } }; });
  await expect(h.run()).rejects.toMatchObject({ knownInstalling: true, cause: { name: 'AbortError' } }); expect(released).toBe(true);
});
it('owns and wipes the actual RNG result when nonce generation cancels before sealing', async () => {
  const h = await harness(), raw = new Uint8Array(12).fill(7), draw = vi.fn(() => { h.scope.cancel(); return raw; }), put = vi.spyOn(IDBObjectStore.prototype, 'put');
  h.ports.rng = { bytes: draw };
  await expect(h.run()).rejects.toMatchObject({ knownInstalling: false, cause: { name: 'AbortError' } });
  expect(draw).toHaveBeenCalledWith(12); expect(raw.every(value => value === 0)).toBe(true); expect(put).not.toHaveBeenCalled();
  const after = await h.state(); expect(after.loaded.journals[0]!.journal.state.phase).toBe('pending');
});
it('fences RNG method lookup cancellation before invoking the actual draw', async () => {
  const h = await harness(), draw = vi.fn(() => new Uint8Array(12)), put = vi.spyOn(IDBObjectStore.prototype, 'put');
  h.ports.rng = { get bytes() { h.scope.cancel(); return draw; } };
  await expect(h.run()).rejects.toMatchObject({ knownInstalling: false, cause: { name: 'AbortError' } }); expect(draw).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled();
});
it('fences commit method lookup before any actual protected existing-key scope', async () => {
  const h = await harness(), original = h.ports.withStore, keys = h.keyStoreFor(h.target.row.id), entered = vi.fn(), dispatch = vi.fn();
  h.ports.keyStoreFor = () => ({ withExistingDeviceSetupReadKey(work, check) { entered(); return keys.withExistingDeviceSetupReadKey(work, check); } });
  h.ports.withStore = (device, work, check) => original(device, view => work({ ...view, get commitSetupMeta() { h.scope.cancel(); return dispatch; } }), check);
  await expect(h.run()).rejects.toMatchObject({ knownInstalling: false, cause: { name: 'AbortError' } }); expect(entered).not.toHaveBeenCalled(); expect(dispatch).not.toHaveBeenCalled();
});
it('checks the prepare wrapper after queued profile-release cancellation while retaining actual intent durability', async () => {
  const h = await harness(), acquire = h.locks.tryHold.bind(h.locks); let queued = false;
  vi.spyOn(h.locks, 'tryHold').mockImplementation(async name => { const hold = await acquire(name); if (!hold || name !== writerLockName(h.target.device.pubkey)) return hold;
    return { release() { queued = true; queueMicrotask(() => h.scope.cancel()); hold.release(); } }; });
  await expect(h.run()).rejects.toMatchObject({ knownInstalling: true, cause: { name: 'AbortError' } }); expect(queued).toBe(true);
});
async function protectedMutation(h: Awaited<ReturnType<typeof harness>>, mutation: 'root-conflict' | 'negative-cut') {
  let name: string, bytes: Uint8Array;
  if (mutation === 'root-conflict') { const own = h.s.fx.vaults.mum; name = rootKeyName(own.vaultId, rootFingerprint(own.root)); bytes = new Uint8Array(32).fill(42); }
  else {
    const original = h.s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0'), opened = openFact(original, h.s.fx.keyFor); if (!opened.ok) throw Error('fixture removal');
    const dad = h.s.fx.vaults.dad, tier = dad.tiers.family!, epoch = epochId(1, dad.root); bytes = tierKey(dad.root, epoch, tier); name = epochKeyName(tier, epoch);
    const event = sealFact({ key: h.s.fx.devices.dadPhone, tierId: tier, epochId: epoch, tierKey: bytes, content: opened.fact.content,
      counter: readFactTags(original)!.counter, createdAt: h.clock.nowSeconds(), rng: insecureSeededRng('prepare-sealing-negative-cut') });
    const tags = readFactTags(event)!; await h.target.store.commit({ events: { put: [{ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: tags.tierId, c: tags.counter,
      authored: false, imported: true, storedAt: h.clock.nowSeconds() }] } });
  }
  cleanup.push(() => { bytes.fill(0); });
  return { name, bytes };
}
for (const mutation of ['root-conflict', 'negative-cut'] as const) it(`re-proves protected authority after sealing-scheduled port cleanup installs ${mutation}`, async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), rng = h.ports.rng, originalStore = h.ports.withStore;
  const { name, bytes } = await protectedMutation(h, mutation);
  const chain = h.s.fx.recordEvents.map(wireJson);
  const before = await inspectDeviceSetupTarget({ ...h.ports, withStore: (device, work, check) => withExistingDeviceSetupStore({ factory: h.factory, device, work, check }) }, h.target.row.id, h.target.row.deviceSetup!, chain, { scope: h.scope, check() {} });
  expect(before.basis.digest).toBe(h.bound.frontier);
  let scheduled = false, completed = false, calls = 0; const commit = vi.fn();
  h.ports.keyStoreFor = () => ({ async withExistingDeviceSetupReadKey(work, check) {
    const invocation = ++calls; await keys.withExistingDeviceSetupReadKey(work, check);
    if (invocation === 1 && scheduled) { await keys.withExistingDeviceSetupKey(scope => scope.put(name, bytes), check); completed = true; }
  } });
  h.ports.rng = { bytes(size) { scheduled = true; return rng.bytes(size); } };
  h.ports.withStore = (device, work, check) => originalStore(device, view => work({ ...view, commitSetupMeta(meta, committed) { commit(); return view.commitSetupMeta(meta, committed); } }), check);
  await expect(h.run()).rejects.toMatchObject({ knownInstalling: false, cause: { reason: mutation === 'root-conflict' ? 'key-conflict' : 'sender-not-bound' } });
  expect(completed).toBe(true); expect(commit).not.toHaveBeenCalled();
  const after = await h.state(); expect(after.loaded.journals[0]!.journal.state.phase).toBe('pending'); expect(await h.target.store.meta(META.familyId)).toBeNull();
});
it('rechecks protected context when the actual final metadata-key decrypt changes its result', async () => {
  const h = await harness(), originalStore = h.ports.withStore, commit = vi.fn(), decrypt = crypto.subtle.decrypt.bind(crypto.subtle); let reads = 0, changed = false;
  const names = await h.target.store.metaNames(DEVICE_SETUP_META_PREFIX, 8192), before = new Map(await Promise.all(names.names.map(async name => [name, await h.target.store.meta(name)] as const)));
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => {
    const value = await decrypt(...args), aad = (args[0] as AesGcmParams).additionalData;
    if (aad && new TextDecoder().decode(aad).endsWith('|' + metaKeyName) && ++reads === 4) { const bytes = new Uint8Array(value); bytes[0] = bytes[0]! ^ 1; changed = true; }
    return value;
  });
  h.ports.withStore = (device, work, check) => originalStore(device, view => work({ ...view, commitSetupMeta(meta, committed) { commit(); return view.commitSetupMeta(meta, committed); } }), check);
  await expect(h.run()).rejects.toMatchObject({ knownInstalling: false, cause: { reason: 'invalid-local-state' } }); expect(reads).toBe(4); expect(changed).toBe(true); expect(commit).not.toHaveBeenCalled();
  for (const [name, value] of before) expect(await h.target.store.meta(name)).toBe(value);
  expect((await h.db.profile(h.target.row.id))!.deviceSetup).toBe(h.target.row.deviceSetup);
});
for (const mutation of ['root-conflict', 'negative-cut'] as const) it(`poisons the actual read-only scope when a closing metadata-key callback attempts ${mutation}`, async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), originalStore = h.ports.withStore, commit = vi.fn(), { name, bytes } = await protectedMutation(h, mutation);
  let calls = 0, reads = 0, attempted = false;
  h.ports.keyStoreFor = () => ({ withExistingDeviceSetupReadKey(work, check) { return keys.withExistingDeviceSetupReadKey(scope => work(++calls === 2 ? { ...scope, async get(key) {
    const value = await scope.get(key); if (key === metaKeyName && ++reads === 2) { attempted = true; await scope.put(name, bytes); } return value;
  } } : scope), check); } });
  h.ports.withStore = (device, work, check) => originalStore(device, view => work({ ...view, commitSetupMeta(meta, committed) { commit(); return view.commitSetupMeta(meta, committed); } }), check);
  await expect(h.run()).rejects.toMatchObject({ knownInstalling: false, cause: { name: 'DeviceSetupExistingKeyHeld' } });
  expect(calls).toBe(2); expect(reads).toBe(2); expect(attempted).toBe(true); expect(commit).not.toHaveBeenCalled();
  const after = await h.state(); expect(after.loaded.journals[0]!.journal.state.phase).toBe('pending'); expect(await keys.get(name)).toBeNull();
});
