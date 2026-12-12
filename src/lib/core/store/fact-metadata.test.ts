import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { encryptFactContent } from '../crypto/fact-cipher';
import { wireJson } from '../events/wire';
import { epochId } from '../keys/vault';
import { insecureSeededRng } from '../ports';
import { captureFactIds, captureFactPageOptions, captureFactWrite, checkedFactMetadata, checkedFactRevision, factMetadataOf, incrementFactRevision } from './fact-metadata';
import type { EventRow } from './store';

const secret=new Uint8Array(32).fill(7),author=getPublicKey(secret),tier='22'.repeat(16),epoch=epochId(1,'11'.repeat(32));
function signed(content='unsupported ciphertext',createdAt=123){
  return finalizeEvent({kind:4460,created_at:createdAt,tags:[['v',tier],['c','1']],content},secret);
}
describe('wire-derived fact metadata',()=>{
  it('derives actual public wire fields and a recognized ciphertext epoch without keys',()=>{
    const content=encryptFactContent('opaque',new Uint8Array(32).fill(4),{kind:4460,tierId:tier,epochId:epoch,devicePubkey:author},insecureSeededRng('metadata'));
    const event=signed(content);
    expect(factMetadataOf('parked',{id:event.id,wire:wireJson(event)})).toEqual({source:'parked',id:event.id,author,tierId:tier,createdAt:123,epochId:epoch,header:'known'});
  });
  it('represents unsupported headers and times rather than inventing readability or truncating',()=>{
    for(const time of [-1,Number.MAX_SAFE_INTEGER+1]){
      const event=signed('future',time);
      expect(factMetadataOf('events',{id:event.id,wire:wireJson(event)})).toMatchObject({createdAt:time,epochId:null,header:'unsupported'});
    }
  });
  it('ignores annotations and rejects a wire/row mismatch or changed content',()=>{
    const event=signed(),wire=wireJson(event);
    const row={id:event.id,wire,kind:1059,author:'ff'.repeat(32),v:'ff'.repeat(16)};
    expect(factMetadataOf('events',row)).toMatchObject({author,tierId:tier});
    expect(factMetadataOf('events',{...row,id:'aa'.repeat(32)})).toBeNull();
    expect(factMetadataOf('events',{...row,wire:JSON.stringify({...event,content:'changed'})})).toBeNull();
  });
  it('does not index malformed/nonfact/tag-invalid/oversized rows but does not mutate them',()=>{
    const event=signed();
    const nonfact=finalizeEvent({kind:1059,created_at:1,tags:[],content:'opaque'},secret);
    const badTags=finalizeEvent({kind:4460,created_at:1,tags:[['v',tier]],content:'opaque'},secret);
    const tooBig=signed('a'.repeat(262145));
    for(const item of [{id:'bad',wire:'{}'},{id:event.id,wire:'{'},{id:nonfact.id,wire:wireJson(nonfact)},{id:badTags.id,wire:wireJson(badTags)},{id:tooBig.id,wire:wireJson(tooBig)},{id:event.id,wire:' '.repeat(2097153)}]){
      const before={...item};expect(factMetadataOf('events',item)).toBeNull();expect(item).toEqual(before);
    }
  });
  it('captures changing row getters once for identical payload/index snapshots',()=>{
    const event=signed();let reads=0;
    const row={...event,get wire(){reads++;return reads===1?wireJson(event):'changed';}} as unknown as EventRow;
    const input={events:{put:[row],del:['old']}};
    const captured=captureFactWrite(input);
    input.events.put.length=0;input.events.del[0]='new';
    expect(reads).toBe(1);expect(captured.events!.put![0]!.wire).toBe(wireJson(event));
    expect(captured.events!.del).toEqual(['old']);
    expect(factMetadataOf('events',captured.events!.put![0]!)).toMatchObject({id:event.id});
  });
});
describe('closed metadata read options/revisions',()=>{
  it('accepts bounded copied cursors and dense IDs without invoking iterators',()=>{
    const cursor={source:'events' as const,id:'ab'.repeat(32)};
    const options=captureFactPageOptions({after:cursor,limit:1});cursor.id='cd'.repeat(32);
    expect(options.after!.id).toBe('ab'.repeat(32));
    const ids=['ab'.repeat(32),'ab'.repeat(32)];ids[Symbol.iterator]=()=>{throw new Error('iterator');};
    expect(captureFactIds(ids)).toEqual(['ab'.repeat(32)]);
  });
  for(const options of [{limit:null},{limit:0},{limit:257},{after:null},{after:{source:'state',id:'ab'.repeat(32)}},{after:{source:'events',id:'bad'}},{extra:1}])it(`refuses page options ${JSON.stringify(options)}`,()=>{
    expect(()=>captureFactPageOptions(options as never)).toThrow('invalid-options');
  });
  it('refuses oversized/sparse/nonhex IDs and invalid stored metadata',()=>{
    for(const ids of [Array(1),['AB'.repeat(32)],Array(257).fill('ab'.repeat(32))])expect(()=>captureFactIds(ids)).toThrow('invalid-options');
    expect(()=>checkedFactMetadata({source:'events',id:'bad'})).toThrow('corrupt-index');
  });
  it('never resets corrupt or exhausted revision state',()=>{
    for(const value of [undefined,null,'0',-1,1.5,Infinity])expect(()=>checkedFactRevision(value)).toThrow('corrupt-index');
    expect(incrementFactRevision(0)).toBe(1);
    expect(()=>incrementFactRevision(Number.MAX_SAFE_INTEGER)).toThrow('revision-exhausted');
  });
});
