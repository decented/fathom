import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { finalizeEvent } from 'nostr-tools/pure';
import { describe, expect, it, vi } from 'vitest';
import { wireJson } from '../../core/events/wire';
import { factMetadataOf } from '../../core/store/fact-metadata';
import { dbName, META, SCHEMA_VERSION, type EventRow } from '../../core/store/store';
import { openIdbStore } from './idb-store';

const device='ab'.repeat(32),key=new Uint8Array(32).fill(7),tier='22'.repeat(16);
const request=<T>(r:IDBRequest<T>)=>new Promise<T>((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
const complete=(tx:IDBTransaction)=>new Promise<void>((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error??new Error('aborted'));});
function fact(n:number):EventRow{
  const ev=finalizeEvent({kind:4460,created_at:n,tags:[['v',tier],['c',String(n)]],content:`opaque-${n}`},key);
  return {id:ev.id,wire:wireJson(ev),author:ev.pubkey,kind:4460,v:tier,c:n,authored:false,storedAt:n};
}
function rawOpen(factory:IDBFactory,version?:number):Promise<IDBDatabase>{
  const r=factory.open(dbName(device),version);
  r.onupgradeneeded=()=>{
    const db=r.result,events=db.createObjectStore('events',{keyPath:'id'});
    for(const name of ['v','kind','author'])events.createIndex(name,name);
    db.createObjectStore('parked',{keyPath:'id'}).createIndex('author','author');
    db.createObjectStore('outbox',{keyPath:'id'});db.createObjectStore('blobs',{keyPath:'sha256'});
    db.createObjectStore('deleted',{keyPath:['type','id']});db.createObjectStore('drafts',{keyPath:'id'});db.createObjectStore('meta');
    if(version===2)db.createObjectStore('blob-meta',{keyPath:'sha256'});
  };
  return request(r);
}
async function seed(factory:IDBFactory,version:number,schema=String(version)){
  const db=await rawOpen(factory,version),a=fact(1),b=fact(2);
  const tx=db.transaction([...db.objectStoreNames],'readwrite'),done=complete(tx);
  tx.objectStore('events').put(a);
  tx.objectStore('parked').put({id:b.id,wire:b.wire,author:'forged annotation',reason:'parked:no-key',since:0,nextRetry:null});
  tx.objectStore('events').put({id:'malformed-legacy',wire:'exact unchanged legacy text'});
  tx.objectStore('meta').put(schema,META.schema);tx.objectStore('meta').put('42',META.counter);
  tx.objectStore('drafts').put({id:'draft',iv:Uint8Array.of(1),data:Uint8Array.of(2),updatedAt:4});
  tx.objectStore('deleted').put({type:'blob',id:a.id,author:null,c:null,at:0});
  tx.objectStore('outbox').put({id:`event:${a.id}`,type:'event',ref:a.id,createdAt:0,relays:{'wss://relay':{state:'ok',attempts:3,nextAt:null}}});
  await done;db.close();return {a,b};
}
async function dump(factory:IDBFactory){
  const db=await rawOpen(factory),names=[...db.objectStoreNames],tx=db.transaction(names,'readonly'),done=complete(tx);
  const rows=await Promise.all(names.map(async name=>[name,await request(tx.objectStore(name).getAll())] as const));
  await done;db.close();return Object.fromEntries(rows);
}
async function changeIndex(factory:IDBFactory,edit:(os:IDBObjectStore)=>void){
  const db=await rawOpen(factory),tx=db.transaction('fact-meta','readwrite'),done=complete(tx);edit(tx.objectStore('fact-meta'));await done;db.close();
}

describe('schema3 genuine old-database migration',()=>{
  for(const version of [1,2])it(`backfills physical${version} one row at a time and preserves original stores`,async()=>{
    const factory=new IDBFactory(),{a,b}=await seed(factory,version),before=await dump(factory);
    const getAll=vi.spyOn(IDBObjectStore.prototype,'getAll');
    const cursors=vi.spyOn(IDBObjectStore.prototype,'openCursor');
    const store=await openIdbStore({factory,devicePubkey:device});
    expect(getAll.mock.instances.every(os=>!['events','parked'].includes((os as IDBObjectStore).name))).toBe(true);
    expect(cursors.mock.instances.map(os=>(os as IDBObjectStore).name)).toEqual(expect.arrayContaining(['events','parked']));
    getAll.mockRestore();cursors.mockRestore();
    expect(await store.factMetadataPage()).toEqual({rows:[{...factMetadataOf('events',a)!,barred:false},{...factMetadataOf('parked',b)!,barred:false}],after:null,revision:0});
    expect(await store.meta(META.schema)).toBe(String(SCHEMA_VERSION));await store.close();
    const after=await dump(factory);
    for(const name of ['events','parked','outbox','blobs','deleted','drafts'])expect(after[name],name).toEqual(before[name]);
    expect((after.meta as unknown[]).length).toBe((before.meta as unknown[]).length);
    expect((await factory.databases())[0]!.version).toBe(3);
  });
  for(const version of [1,2])for(const marker of ['bad',String(SCHEMA_VERSION+1)])it(`refuses logical${marker} from physical${version} without advancing it`,async()=>{
    const factory=new IDBFactory();await seed(factory,version,marker);const before=await dump(factory);
    await expect(openIdbStore({factory,devicePubkey:device})).rejects.toThrow(/schema/);
    expect(await dump(factory)).toEqual(before);expect((await factory.databases())[0]!.version).toBe(version);
  });
  for(const version of [1,2])it(`rolls back a late metadata write from physical${version}, then retries intact`,async()=>{
    const factory=new IDBFactory();await seed(factory,version);const before=await dump(factory);
    const original=IDBObjectStore.prototype.put;let count=0;
    const put=vi.spyOn(IDBObjectStore.prototype,'put').mockImplementation(function(this:IDBObjectStore,...args:Parameters<IDBObjectStore['put']>){
      if(this.name==='fact-meta'&&++count===3)throw new Error('late fact backfill');
      return original.apply(this,args);
    });
    try{await expect(openIdbStore({factory,devicePubkey:device})).rejects.toThrow('late fact backfill');}finally{put.mockRestore();}
    expect(await dump(factory)).toEqual(before);expect((await factory.databases())[0]!.version).toBe(version);
    const retried=await openIdbStore({factory,devicePubkey:device});expect((await retried.factMetadataPage()).rows).toHaveLength(2);await retried.close();
  });
});

describe('small consistent metadata-only reads',()=>{
  it('bounds page cursor/revision reads and membership lookups without accessing payload values',async()=>{
    const factory=new IDBFactory(),store=await openIdbStore({factory,devicePubkey:device}),rows=Array.from({length:12},(_,i)=>fact(i+1));
    await store.commit({events:{put:rows}});
    const get=IDBObjectStore.prototype.get,getAll=IDBObjectStore.prototype.getAll,open=IDBObjectStore.prototype.openCursor;
    let metadataGets=0,cursorValues=0;
    const guard=(os:IDBObjectStore)=>{if(['events','parked','blobs','outbox','drafts'].includes(os.name))throw new Error('payload inventory read');};
    const spies=[
      vi.spyOn(IDBObjectStore.prototype,'get').mockImplementation(function(this:IDBObjectStore,...args:Parameters<IDBObjectStore['get']>){guard(this);if(this.name==='fact-meta')metadataGets++;return get.apply(this,args);}),
      vi.spyOn(IDBObjectStore.prototype,'getAll').mockImplementation(function(this:IDBObjectStore,...args:Parameters<IDBObjectStore['getAll']>){guard(this);return getAll.apply(this,args);}),
      vi.spyOn(IDBObjectStore.prototype,'openCursor').mockImplementation(function(this:IDBObjectStore,...args:Parameters<IDBObjectStore['openCursor']>){
        guard(this);const r=open.apply(this,args);
        if(this.name==='fact-meta')r.addEventListener('success',()=>{if(r.result)cursorValues++;});
        return r;
      })
    ];
    try{
      const first=await store.factMetadataPage({limit:2});expect(metadataGets).toBe(1);expect(cursorValues).toBeLessThanOrEqual(5);
      metadataGets=0;cursorValues=0;
      await store.factMetadataPage({after:first.after!,limit:2});expect(metadataGets).toBe(1);expect(cursorValues).toBeLessThanOrEqual(5);
      metadataGets=0;expect((await store.factIdsHeld([rows[0]!.id,rows[0]!.id,rows[1]!.id])).ids.size).toBe(2);expect(metadataGets).toBe(5);
    }finally{spies.forEach(spy=>spy.mockRestore());await store.close();}
  });
  it('rejects a readonly transaction that aborts after its final cursor request succeeds',async()=>{
    const factory=new IDBFactory(),store=await openIdbStore({factory,devicePubkey:device}),open=IDBObjectStore.prototype.openCursor;
    const spy=vi.spyOn(IDBObjectStore.prototype,'openCursor').mockImplementation(function(this:IDBObjectStore,...args:Parameters<IDBObjectStore['openCursor']>){
      const r=open.apply(this,args);
      if(this.name==='fact-meta')r.addEventListener('success',()=>{if(r.result===null)r.transaction!.abort();});
      return r;
    });
    try{await expect(store.factMetadataPage()).rejects.toThrow(/abort/i);}finally{spy.mockRestore();await store.close();}
  });
  it('refuses corrupt/missing revision and rolls back overflow without changing payloads',async()=>{
    const factory=new IDBFactory(),store=await openIdbStore({factory,devicePubkey:device}),row=fact(1);await store.commit({events:{put:[row]}});
    for(const value of [null,'1',-1,1.5]){
      await changeIndex(factory,os=>os.put({source:'state',id:'revision',value}));
      await expect(store.factMetadataPage()).rejects.toThrow('corrupt-index');await expect(store.factIdsHeld([row.id])).rejects.toThrow('corrupt-index');
    }
    await changeIndex(factory,os=>os.delete(['state','revision']));await expect(store.factMetadataPage()).rejects.toThrow('corrupt-index');
    await changeIndex(factory,os=>os.put({source:'state',id:'revision',value:Number.MAX_SAFE_INTEGER}));
    await expect(store.commit({events:{del:[row.id]}})).rejects.toThrow('revision-exhausted');expect((await store.events())[0]!.id).toBe(row.id);await store.close();
  });
  it('refuses unknown reserved entries and malformed metadata rather than skipping them',async()=>{
    const factory=new IDBFactory(),store=await openIdbStore({factory,devicePubkey:device});
    await changeIndex(factory,os=>os.put({source:'zzz',id:'unknown'}));await expect(store.factMetadataPage()).rejects.toThrow('corrupt-index');
    await changeIndex(factory,os=>{os.delete(['zzz','unknown']);os.put({source:'events',id:'ab'.repeat(32),author:'forged'});});
    await expect(store.factMetadataPage()).rejects.toThrow('corrupt-index');await expect(store.factIdsHeld(['ab'.repeat(32)])).rejects.toThrow('corrupt-index');await store.close();
  });
});
