import { openIdbStore } from '../../../src/lib/platform/idb/idb-store';
import { dbName, META, type EventRow, type Store } from '../../../src/lib/core/store/store';

export interface FactMetadataMeasurement { facts:number;pages:number;revision:number;migrationMs:number;pagingMs:number;membershipMs:number;payloadReads:number }
declare global { interface Window { FathomMetadataFixture:{measure(rows:EventRow[]):Promise<FactMetadataMeasurement>} } }
const request=<T>(r:IDBRequest<T>)=>new Promise<T>((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
const complete=(tx:IDBTransaction)=>new Promise<void>((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error??new Error('aborted'));});

/** Test-only native IndexedDB proof, with externally prepared genuine signed rows. */
export async function measure(rows:EventRow[]):Promise<FactMetadataMeasurement>{
  const device='ee'.repeat(32),name=dbName(device),opening=indexedDB.open(name,2);
  opening.onupgradeneeded=()=>{
    const db=opening.result,events=db.createObjectStore('events',{keyPath:'id'});
    for(const key of ['v','kind','author'])events.createIndex(key,key);
    db.createObjectStore('parked',{keyPath:'id'}).createIndex('author','author');
    db.createObjectStore('outbox',{keyPath:'id'});db.createObjectStore('blobs',{keyPath:'sha256'});
    db.createObjectStore('blob-meta',{keyPath:'sha256'});db.createObjectStore('deleted',{keyPath:['type','id']});
    db.createObjectStore('drafts',{keyPath:'id'});db.createObjectStore('meta');
  };
  const old=await request(opening),tx=old.transaction(['events','parked','meta'],'readwrite'),done=complete(tx);
  rows.forEach((row,index)=>{
    if(index%2===0)tx.objectStore('events').put(row);
    else tx.objectStore('parked').put({id:row.id,wire:row.wire,author:row.author,reason:'parked:newer-format',since:0,nextRetry:null});
  });
  tx.objectStore('meta').put('2',META.schema);await done;old.close();
  let store:Store|null=null,payloadReads=0;
  const prototype=IDBObjectStore.prototype,get=prototype.get,getAll=prototype.getAll,cursor=prototype.openCursor;
  try{
    const before=performance.now();store=await openIdbStore({factory:indexedDB,devicePubkey:device});const migrationMs=performance.now()-before;
    const guard=(source:IDBObjectStore)=>{if(source.name==='events'||source.name==='parked'){payloadReads++;throw new Error('normal metadata path read ciphertext');}};
    prototype.get=function(...args:Parameters<IDBObjectStore['get']>){guard(this);return get.apply(this,args);};
    prototype.getAll=function(...args:Parameters<IDBObjectStore['getAll']>){guard(this);return getAll.apply(this,args);};
    prototype.openCursor=function(...args:Parameters<IDBObjectStore['openCursor']>){guard(this);return cursor.apply(this,args);};
    const pagingStart=performance.now();let facts=0,pages=0,after: {source:'events'|'parked';id:string}|undefined;
    const ids=new Set<string>();let revision=-1;
    for(;;){
      const page=await store.factMetadataPage({limit:256,...(after?{after}:{})});pages++;
      if(revision===-1)revision=page.revision;if(page.revision!==revision)throw new Error('revision changed during metadata cut');
      facts+=page.rows.length;page.rows.forEach(row=>ids.add(row.id));
      if(!page.after)break;after=page.after;
    }
    const pagingMs=performance.now()-pagingStart,membershipStart=performance.now();
    const held=await store.factIdsHeld(rows.slice(0,256).map(row=>row.id));
    const membershipMs=performance.now()-membershipStart;
    if(facts!==rows.length||ids.size!==rows.length||held.ids.size!==256||held.revision!==revision)throw new Error('metadata inventory mismatch');
    return {facts,pages,revision,migrationMs,pagingMs,membershipMs,payloadReads};
  }finally{
    prototype.get=get;prototype.getAll=getAll;prototype.openCursor=cursor;
    await store?.close();await request(indexedDB.deleteDatabase(name));
  }
}
