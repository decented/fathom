import { IDBFactory } from 'fake-indexeddb';
import { finalizeEvent } from 'nostr-tools/pure';
import { describe, expect, it, vi } from 'vitest';
import { wireJson } from '../src/lib/core/events/wire';
import { memoryStore } from '../src/lib/core/store/memory';
import type { FactMetadataKey } from '../src/lib/core/store/fact-metadata';
import type { EventRow, ParkedRow, Store, StoreTestHooks } from '../src/lib/core/store/store';
import { openIdbStore } from '../src/lib/platform/idb/idb-store';

const secret=new Uint8Array(32).fill(7),tier='22'.repeat(16);
function fact(n:number):EventRow{
  const event=finalizeEvent({kind:4460,created_at:n,tags:[['v',tier],['c',String(n)]],content:`opaque-${n}`},secret);
  return {id:event.id,wire:wireJson(event),kind:4460,author:event.pubkey,v:tier,c:n,authored:false,storedAt:n};
}
const park=(row:EventRow):ParkedRow=>({id:row.id,wire:row.wire,author:row.author,reason:'parked:no-key',since:0,nextRetry:null});
const makers:Record<string,()=>Promise<Store&{hooks:StoreTestHooks}>>={
  memory:async()=>memoryStore(),
  indexedDB:async()=>{const hooks:StoreTestHooks={};return Object.assign(await openIdbStore({factory:new IDBFactory(),devicePubkey:'ab'.repeat(32),hooks}),{hooks});}
};
for(const [backend,make] of Object.entries(makers))describe(`fact metadata contract: ${backend}`,()=>{
  it('enumerates genuine event and parked ciphertext from wire with owned payload-free results',async()=>{
    const s=await make(),a=fact(1),b=fact(2);
    await s.commit({events:{put:[{...a,kind:1059,author:'ff'.repeat(32),v:'ff'.repeat(16)}]},parked:{put:[park(b)]}});
    const spies=['events','parked','readAll','blob','outbox','drafts','meta'].map(name=>vi.spyOn(s,name as 'events').mockImplementation(()=>{throw new Error('payload/value read');}));
    try{
      const page=await s.factMetadataPage();
      expect(page.revision).toBe(1);expect(page.after).toBeNull();expect(page.rows).toHaveLength(2);
      expect(page.rows[0]).toMatchObject({source:'events',id:a.id,author:a.author,tierId:tier,createdAt:1,epochId:null,header:'unsupported',barred:false});
      expect(page.rows[1]).toMatchObject({source:'parked',id:b.id});
      expect('wire' in page.rows[0]!).toBe(false);
      page.rows[0]!.author='changed';
      const held=await s.factIdsHeld([a.id,b.id,a.id]);expect(held.ids).toEqual(new Set([a.id,b.id]));held.ids.clear();
      expect((await s.factMetadataPage()).rows[0]!.author).toBe(a.author);
      expect((await s.factIdsHeld([a.id])).ids).toEqual(new Set([a.id]));
      expect(spies.every(spy=>spy.mock.calls.length===0)).toBe(true);
    }finally{spies.forEach(spy=>spy.mockRestore());await s.close();}
  });
  it('uses exclusive last-returned continuations without skipping the lookahead row',async()=>{
    const s=await make(),events=[fact(1),fact(2),fact(3)],parked=[fact(4),fact(5)];
    await s.commit({events:{put:events},parked:{put:parked.map(park)}});
    const expected=[...events.map(row=>`events:${row.id}`),...parked.map(row=>`parked:${row.id}`)].sort();
    const actual:string[]=[];let after:FactMetadataKey|undefined;
    for(let page=0;page<4;page++){
      const result=await s.factMetadataPage({limit:2,...(after?{after}:{})});
      actual.push(...result.rows.map(row=>`${row.source}:${row.id}`));expect(result.revision).toBe(1);
      if(result.after===null)break;
      expect(result.after).toEqual({source:result.rows.at(-1)!.source,id:result.rows.at(-1)!.id});after=result.after;
    }
    expect(actual).toEqual(expected);
    expect(await s.factMetadataPage({after:{source:'parked',id:'ff'.repeat(32)},limit:1})).toMatchObject({rows:[],after:null,revision:1});
    await s.close();
  });
  it('keeps source namespaces separate through duplicates, moves and unindexable replacements',async()=>{
    const s=await make(),row=fact(1);
    await s.commit({events:{put:[row]},parked:{put:[park(row)]}});
    expect((await s.factMetadataPage()).rows).toHaveLength(2);
    await s.commit({events:{del:[row.id]}});
    expect((await s.factIdsHeld([row.id])).ids).toEqual(new Set([row.id]));
    await s.commit({parked:{put:[{...park(row),wire:'{}'}]}});
    expect((await s.factMetadataPage()).rows).toEqual([]);expect((await s.factIdsHeld([row.id])).ids.size).toBe(0);
    expect((await s.parked())[0]!.wire).toBe('{}');await s.close();
  });
  it('uses event-only barriers and advances once per nonempty fact/barrier mutation',async()=>{
    const s=await make(),row=fact(1);expect((await s.factMetadataPage()).revision).toBe(0);
    await s.commit({events:{put:[row]}});
    await s.commit({deleted:{put:[{type:'blob',id:row.id,author:null,c:null,at:0}]}});
    expect((await s.factIdsHeld([row.id])).ids.has(row.id)).toBe(true);
    await s.commit({deleted:{put:[{type:'event',id:row.id,author:null,c:null,at:0}]}});
    expect(await s.factIdsHeld([row.id])).toEqual({ids:new Set(),revision:3});
    expect((await s.factMetadataPage()).rows[0]!.barred).toBe(true);
    await s.commit({deleted:{del:[{type:'event',id:row.id}]}});
    expect((await s.factIdsHeld([row.id])).ids.has(row.id)).toBe(true);
    await s.commit({events:{put:[],del:[]},meta:{arbitrary:'opaque'},blobs:{put:[{sha256:'dd'.repeat(32),bytes:Uint8Array.of(1),servers:{}}]}});
    expect((await s.factMetadataPage()).revision).toBe(4);
    await s.commit({events:{del:['absent']},parked:{del:['absent']}});expect((await s.factMetadataPage()).revision).toBe(5);await s.close();
  });
  it('rolls back payload/index/key ordering/barriers/revision after the final hook',async()=>{
    const s=await make(),a=fact(1),b=fact(2);await s.commit({events:{put:[a]}});
    const before=await s.factMetadataPage();s.hooks.beforeComplete=()=>{throw new Error('late rollback');};
    await expect(s.commit({events:{del:[a.id]},parked:{put:[park(b)]},deleted:{put:[{type:'event',id:a.id,author:null,c:null,at:0}]}})).rejects.toThrow('late rollback');
    expect(await s.factMetadataPage()).toEqual(before);expect((await s.events()).map(row=>row.id)).toEqual([a.id]);expect(await s.parked()).toEqual([]);
    s.hooks.beforeComplete=undefined;await s.commit({parked:{put:[park(b)]}});expect((await s.factMetadataPage()).revision).toBe(2);await s.close();
  });
  it('captures exact row getters and arrays before pending revision work can observe caller changes',async()=>{
    const s=await make(),original=fact(1);let idReads=0,wireReads=0;
    const row={...original,get id(){idReads++;return original.id;},get wire(){wireReads++;return wireReads===1?original.wire:'{}';}};
    const write={events:{put:[row],del:[] as string[]}};const pending=s.commit(write);
    write.events.put.length=0;write.events.del.push(original.id);
    await pending;expect(idReads).toBe(1);expect(wireReads).toBe(1);
    expect((await s.events())[0]!.wire).toBe(original.wire);expect((await s.factMetadataPage()).rows[0]!.id).toBe(original.id);await s.close();
  });
  it('keeps delete-then-put and repeated put ordering identical to stored payloads',async()=>{
    const s=await make(),row=fact(1);
    await s.commit({events:{del:[row.id],put:[row,{...row,wire:'{}'}]}});
    expect((await s.factIdsHeld([row.id])).ids.size).toBe(0);expect((await s.events())[0]!.wire).toBe('{}');
    await s.commit({events:{del:[row.id],put:[{...row,wire:'{}'},row]}});
    expect((await s.factIdsHeld([row.id])).ids.has(row.id)).toBe(true);await s.close();
  });
  it('uses the captured top-level barrier mutation for both actual writes and revision',async()=>{
    const s=await make(),row=fact(1);await s.commit({events:{put:[row]}});let reads=0;
    await s.commit({get deleted(){reads++;return reads===1?{put:[]}:{put:[{type:'event' as const,id:row.id,author:null,c:null,at:0}]};}});
    expect(reads).toBe(1);expect(await s.factIdsHeld([row.id])).toEqual({ids:new Set([row.id]),revision:1});
    expect(await s.deletedIds([row.id])).toEqual(new Set());await s.close();
  });
  it('returns one transaction cut when a later deletion is already queued',async()=>{
    const s=await make(),row=fact(1);await s.commit({events:{put:[row]}});
    const reading=s.factMetadataPage(),writing=s.commit({events:{del:[row.id]}});
    const page=await reading;expect(page.revision).toBe(1);expect(page.rows[0]!.id).toBe(row.id);
    await writing;expect(await s.factMetadataPage()).toEqual({rows:[],after:null,revision:2});await s.close();
  });
  it('refuses invalid limits/cursors/ID inputs without changing the revision',async()=>{
    const s=await make();
    await expect(s.factMetadataPage({limit:257})).rejects.toThrow('invalid-options');
    await expect(s.factMetadataPage({after:{source:'events',id:'bad'}})).rejects.toThrow('invalid-options');
    await expect(s.factIdsHeld(Array(257).fill('ab'.repeat(32)))).rejects.toThrow('invalid-options');
    await expect(s.factIdsHeld(Array(1))).rejects.toThrow('invalid-options');
    expect((await s.factMetadataPage()).revision).toBe(0);await s.close();
  });
});
