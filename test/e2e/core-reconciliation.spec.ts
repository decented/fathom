import assert from 'node:assert/strict';
import { test,expect,type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createServer,type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { mkdtemp,readFile,rm,cp,writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname,extname,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fathomMessageRegistry } from '../../scripts/message-registry.mjs';
import type { NativeCoreReconciliationFixture,NativeCoreReconciliationReport } from './fixtures/core-reconciliation';
test.describe.configure({mode:'serial'});
test.use({ignoreHTTPSErrors:true,launchOptions:{args:['--ignore-certificate-errors']}});
const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const PAGE_POLICY="default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'";
const packed=readFileSync(resolve(ROOT,'test/negentropy/transcripts.json.gz')),raw=gunzipSync(packed);
assert.equal(createHash('sha256').update(packed).digest('hex'),'a7bf86e5202f8831f5c3f0d76455ddbc2f17bc9053f52f0133dd0ef773f8194c');
assert.equal(createHash('sha256').update(raw).digest('hex'),'ddd5b7f8a9ef5d8943f25b6392c781d21742764fc1b76a69ce7f0c83c50d3509');
const corpus=JSON.parse(raw.toString())as{revision:string;records:{name:string;exchanges:{response:string}[]}[]};assert.equal(corpus.revision,'b3687652922785c6f3b6c00684f51c6977965784');
const reply=corpus.records.find(value=>value.name==='empty-server')!.exchanges[0]!.response;
let directory='',assets='';let tls:{key:Buffer;cert:Buffer};
interface BrowserGlobal {coreReconciliation?:NativeCoreReconciliationFixture;violations?:string[]}
async function listen(server:Server){await new Promise<void>((yes,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',yes);});return(server.address()as AddressInfo).port;}
async function localFixture(){
  const paths:string[]=[],unexpected:string[]=[];
  const server=createServer(tls,(request,response)=>{void(async()=>{
    const path=new URL(request.url??'/','https://fixture.invalid').pathname;paths.push(path);
    if(path==='/'){response.writeHead(200,{'content-type':'text/html','content-security-policy':PAGE_POLICY}).end('<!doctype html><title>Native local Core reconciliation</title>');return;}
    const file=resolve(assets,'.'+path);if(!file.startsWith(assets+'/')||!['.js','.css'].includes(extname(file))){unexpected.push(path);response.writeHead(404).end();return;}
    const body=await readFile(file);response.writeHead(200,{'content-type':extname(file)==='.js'?'text/javascript':'text/css','cache-control':'no-cache'}).end(body);
  })().catch(()=>{if(!response.headersSent)response.writeHead(404);response.end();});});
  return{origin:`https://127.0.0.1:${await listen(server)}`,paths,unexpected,async close(){server.closeAllConnections(); await new Promise<void>(yes=>server.close(()=>yes()));}};
}
async function prepare(page:Page,origin:string,mode:'erase'|'queued'){
  await page.goto(origin);await page.evaluate(async({mode,reply})=>{
    const global=globalThis as unknown as BrowserGlobal;global.violations=[];addEventListener('securitypolicyviolation',event=>global.violations!.push(event.effectiveDirective+':'+event.blockedURI));
    const path='/core-reconciliation.js',module=await import(/* @vite-ignore */ path)as{createNativeCoreReconciliationFixture(mode:'erase'|'queued',reply:string):Promise<NativeCoreReconciliationFixture>};global.coreReconciliation=await module.createNativeCoreReconciliationFixture(mode,reply);
  },{mode,reply});
  await expect.poll(async()=>(await report(page)).transport).toBe('off');
}
const report=(page:Page)=>page.evaluate(()=>(globalThis as unknown as BrowserGlobal).coreReconciliation!.report());
async function save(mode:string,phase:string,value:unknown){const path=process.env.FATHOM_CORE_RECON_EVIDENCE;if(!path)return;let reports:unknown[]=[];try{reports=(JSON.parse(await readFile(path,'utf8'))as{reports:unknown[]}).reports;}catch{/* First witness. */}reports.push({mode,phase,value,reference:corpus.revision,peer:'pinned full-range empty responder; genuine Core IDs are not synthetic query-equivalent'});await writeFile(path,JSON.stringify({reports},null,2)+'\n');}
function common(value:NativeCoreReconciliationReport){assert.equal(value.CoreAuthority,true);assert.equal(value.RuntimeReconciliationBridge,false);assert.equal(value.NetworkGrant,false);assert.equal(value.NodeAuthBridge,false);assert.equal(value.nativeDatabasePresent,true);assert.equal(value.signed,true);assert.equal(value.storedExactWire,true);assert.equal(value.coreWritable,true);assert.equal(value.sessionClosed,false);assert.equal(value.sameCore,true);assert.equal(value.transport,'off');assert.deepEqual(value.errors,[]);assert.equal(value.payloadReads,0);assert.ok(value.expectedIds.includes(value.victim));assert.ok(!value.expectedIds.includes(value.foreign));}
test.beforeAll(async()=>{
  directory=await mkdtemp(resolve(process.env.FATHOM_CORE_RECON_TMPDIR??tmpdir(),'fathom-core-native-'));assets=resolve(directory,'assets');const key=resolve(directory,'key.pem'),cert=resolve(directory,'cert.pem');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1'],{stdio:'ignore'});tls={key:await readFile(key),cert:await readFile(cert)};
  await build({root:ROOT,configFile:false,cacheDir:resolve(directory,'vite-cache'),logLevel:'silent',plugins: [fathomMessageRegistry(), svelte()],resolve:{alias:{'$lib':resolve(ROOT,'src/lib'),'$app/navigation':resolve(ROOT,'test/camera-root/navigation.ts'),'$app/state':resolve(ROOT,'test/camera-root/page.svelte.ts')}},define:{__SYNC_BUILD__:JSON.stringify('fixture-build'),__APP_VERSION__:JSON.stringify(JSON.parse(await readFile(resolve(ROOT,'package.json'),'utf8')).version),'import.meta.env.VITE_FATHOM_TEST_SIGNER':'""'},worker:{format:'iife'},build:{outDir:assets,emptyOutDir:false,lib:{entry:{'core-reconciliation':resolve(ROOT,'test/e2e/fixtures/core-reconciliation.ts')},formats:['es'],fileName:(_format,name)=>name+'.js'}}});
  if(process.env.FATHOM_CORE_RECON_ASSETS)await cp(assets,process.env.FATHOM_CORE_RECON_ASSETS,{recursive:true});
});
// Owned private temp is deliberately retained by evidence runs, even on a build/copy failure.
test.afterAll(async()=>{if(directory&&process.env.FATHOM_CORE_RECON_KEEP_TMP!=='1')await rm(directory,{recursive:true,force:true});});
test('native Core local reconciliation retires before actual event erasure and keeps only authorized genuine IDs',async({page})=>{
  const local=await localFixture(),workers:string[]=[],sockets:string[]=[];page.on('worker',worker=>workers.push(worker.url()));page.on('websocket',socket=>sockets.push(socket.url()));
  try{
    await prepare(page,local.origin,'erase');const before=await report(page);await save('erase','active',before);common(before);assert.equal(before.initialVersion,0x61);assert.ok(before.initialBytes!>0);assert.equal(before.engineAborted,false);
    await page.evaluate(async()=>{await(globalThis as unknown as BrowserGlobal).coreReconciliation!.erase();});const retired=await report(page);await save('erase','before-native-dispatch',retired);common(retired);assert.equal(retired.eraseObserved,true);assert.equal(retired.beforeEraseAborted,true);assert.equal(retired.engineAborted,true);assert.equal(retired.engineSettled,true);assert.equal(retired.authorityAborted,false);assert.equal(retired.victimStored,false);
    await page.evaluate(async()=>{await(globalThis as unknown as BrowserGlobal).coreReconciliation!.finishErasure();});const after=await report(page);await save('erase','fresh',{after,workers,sockets,unexpected:local.unexpected});common(after);assert.equal(after.peerAgreement,'peer-reported');assert.deepEqual(after.haveIds,after.freshIds);assert.deepEqual(after.needIds,[]);assert.ok(!after.haveIds.includes(after.victim));assert.ok(!after.haveIds.includes(after.foreign));assert.deepEqual(workers,[]);assert.deepEqual(sockets,[]);assert.deepEqual(local.unexpected,[]);assert.deepEqual(await page.evaluate(()=>(globalThis as unknown as BrowserGlobal).violations),[]);
  }finally{await page.evaluate(async()=>{await(globalThis as unknown as BrowserGlobal).coreReconciliation?.close();}).catch(()=>{});await local.close();}
});
test('native Core local capture retains actual queued Web Lock work after authority cancellation',async({page})=>{
  const local=await localFixture(),workers:string[]=[],sockets:string[]=[];page.on('worker',worker=>workers.push(worker.url()));page.on('websocket',socket=>sockets.push(socket.url()));
  try{
    await prepare(page,local.origin,'queued');await page.evaluate(async()=>{const f=(globalThis as unknown as BrowserGlobal).coreReconciliation!;await f.holdWriter();f.beginCapture();});await expect.poll(async()=>(await report(page)).nativePending).toBe(true);await save('queued','pending-native',await report(page));
    await page.evaluate(()=>{(globalThis as unknown as BrowserGlobal).coreReconciliation!.cancelCapture();});const held=await report(page);await save('queued','cancelled-held',held);common(held);assert.equal(held.authorityAborted,true);assert.equal(held.writerHeld,true);assert.equal(held.writerReleased,false);assert.equal(held.captureSettled,false);assert.equal(held.metadataPages,0);assert.equal(held.initialBytes,null);
    await page.evaluate(async()=>{await(globalThis as unknown as BrowserGlobal).coreReconciliation!.probeBusy();});assert.equal((await report(page)).busyReason,'busy');await page.evaluate(async()=>{await(globalThis as unknown as BrowserGlobal).coreReconciliation!.releaseWriter();});await expect.poll(async()=>(await report(page)).captureSettled).toBe(true);
    await page.evaluate(async()=>{await(globalThis as unknown as BrowserGlobal).coreReconciliation!.probeReplacement();});const after=await report(page);await save('queued','drained',{after,workers,sockets,unexpected:local.unexpected});common(after);assert.equal(after.captureResult,'cancelled');assert.equal(after.replacementReady,true);assert.equal(after.metadataPages,0);assert.equal(after.initialBytes,null);assert.deepEqual(workers,[]);assert.deepEqual(sockets,[]);assert.deepEqual(local.unexpected,[]);assert.deepEqual(await page.evaluate(()=>(globalThis as unknown as BrowserGlobal).violations),[]);
  }finally{await page.evaluate(async()=>{await(globalThis as unknown as BrowserGlobal).coreReconciliation?.close();}).catch(()=>{});await local.close();}
});
