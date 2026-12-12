import { test,expect } from '@playwright/test';
import { finalizeEvent,getPublicKey } from 'nostr-tools/pure';
import { mkdtemp,readFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { build } from 'vite';
import { wireJson } from '../../src/lib/core/events/wire';
import type { EventRow } from '../../src/lib/core/store/store';
import type { FactMetadataMeasurement } from './fixtures/fact-metadata';

test.use({serviceWorkers:'block'});
test('native 5,000-fact metadata migration and payload-free paging @perf',async({page})=>{
  const directory=await mkdtemp(join(tmpdir(),'fathom-metadata-browser-'));
  try{
    await build({configFile:false,publicDir:false,logLevel:'error',build:{outDir:directory,emptyOutDir:true,target:'es2022',lib:{entry:resolve('test/e2e/fixtures/fact-metadata.ts'),name:'FathomMetadataFixture',formats:['iife'],fileName:()=> 'fact-metadata.js'}}});
    const script=await readFile(join(directory,'fact-metadata.js'),'utf8');
    const secret=new Uint8Array(32).fill(7),author=getPublicKey(secret),tier='22'.repeat(16);
    const rows:EventRow[]=Array.from({length:5000},(_,n)=>{
      const event=finalizeEvent({kind:4460,created_at:1800000000+n,tags:[['v',tier],['c',String(n+1)]],content:`unsupported-future-ciphertext-${n}`},secret);
      return {id:event.id,wire:wireJson(event),author,kind:4460,v:tier,c:n+1,authored:false,storedAt:0};
    });
    await page.route('**/__fact-metadata-fixture.js',route=>route.fulfill({contentType:'application/javascript',body:script}));
    await page.goto('/');await page.addScriptTag({url:'/__fact-metadata-fixture.js'});
    const result:FactMetadataMeasurement=await page.evaluate(rows=>window.FathomMetadataFixture.measure(rows),rows);
    expect(result).toMatchObject({facts:5000,pages:20,revision:0,payloadReads:0});
    expect(result.migrationMs).toBeLessThan(60000);expect(result.pagingMs).toBeLessThan(30000);
    console.info(`METADATA5000 migration ${Math.round(result.migrationMs)} ms; paging ${Math.round(result.pagingMs)} ms/${result.pages} pages; membership256 ${Math.round(result.membershipMs)} ms; payload reads ${result.payloadReads}`);
  }finally{await rm(directory,{recursive:true,force:true});}
});
