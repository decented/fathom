import assert from 'node:assert/strict';
import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, cp, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { build } from 'vite';
import { verifyEvent } from 'nostr-tools/pure';
import { WebSocketServer } from 'ws';
import { casePoints, referenceCases } from '../negentropy/reference-cases';
import type { NegentropyNativeFixture, NegentropyNativeReport, NegentropyNativeConfig } from './fixtures/negentropy-worker';

// Synthetic inventory; genuine native Worker, page-only Schnorr key and native Web Locks.
// No Core authority, disclosure decision, product caller or Node signing bridge is exercised.
test.describe.configure({ mode: 'serial' });
test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PAGE_POLICY = "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'";
const WORKER_POLICY = (JSON.parse(readFileSync(resolve(ROOT, 'src/lib/platform/browser/sync-worker-policy.json'), 'utf8')) as {csp:string}).csp;
const packed = readFileSync(resolve(ROOT, 'test/negentropy/transcripts.json.gz'));
const provenance = JSON.parse(readFileSync(resolve(ROOT, 'test/negentropy/provenance.json'), 'utf8')) as {revision:string;packedSha256:string;transcriptSha256:string};
assert.equal(createHash('sha256').update(packed).digest('hex'), provenance.packedSha256);
const raw = gunzipSync(packed);
assert.equal(createHash('sha256').update(raw).digest('hex'), provenance.transcriptSha256);
assert.equal(provenance.revision, 'b3687652922785c6f3b6c00684f51c6977965784');
const corpus = JSON.parse(raw.toString()) as {revision:string;records:{name:string;exchanges:{query:string;response:string}[]}[]};
assert.equal(corpus.revision, provenance.revision);
const scenario = referenceCases.find(value => value.name === 'spread-overlap')!;
const transcript = corpus.records.find(value => value.name === scenario.name)!;
const points = casePoints(scenario.local, scenario), remote = casePoints(scenario.remote, scenario);
const localIds = new Set(points.map(value => value.id)), remoteIds = new Set(remote.map(value => value.id));
const expectedHave = [...localIds].filter(id => !remoteIds.has(id)).sort();
const expectedNeed = [...remoteIds].filter(id => !localIds.has(id)).sort();
let directory = '', assets = '';
let tls: {key:Buffer;cert:Buffer};
interface BrowserGlobal { negFixture?:NegentropyNativeFixture }
async function listen(server:Server):Promise<number>{
  await new Promise<void>((yes,no) => {server.once('error',no);server.listen(0,'127.0.0.1',yes);});
  return (server.address() as AddressInfo).port;
}
async function localFixture(requireAuth:boolean){
  const errors:string[]=[],frames:string[]=[],paths:string[]=[],authPubkeys:string[]=[],openIds:string[]=[];
  const workerRequests={preflight:0,execution:0};
  const relay=createServer(tls,(_request,response)=>{response.writeHead(404).end();});
  const sockets=new WebSocketServer({server:relay});
  const endpoint=`wss://127.0.0.1:${await listen(relay)}//neg/?z=2&a=1&a=3`;
  sockets.on('connection',(socket,request)=>{
    paths.push(request.url??'');let authenticated=!requireAuth,turn=0,subscription='',initial='';
    if(requireAuth)socket.send(JSON.stringify(['AUTH','native-negentropy-challenge']));
    socket.on('message',data=>{
      const wire=data.toString();frames.push(wire);
      try{
        const frame=JSON.parse(wire) as unknown[];
        if(frame[0]==='AUTH'){
          const event=frame[1] as Parameters<typeof verifyEvent>[0];
          assert.ok(verifyEvent({...event}));assert.equal(event.kind,22242);assert.equal(event.content,'');
          assert.deepEqual(event.tags,[['relay',endpoint],['challenge','native-negentropy-challenge']]);
          assert.ok(Math.abs(event.created_at-Math.floor(Date.now()/1000))<=60);
          authPubkeys.push(event.pubkey);authenticated=true;socket.send(JSON.stringify(['OK',event.id,true,'']));return;
        }
        if(frame[0]==='NEG-CLOSE'){assert.equal(frame[1],subscription);assert.equal(frame.length,2);return;}
        assert.ok(frame[0]==='NEG-OPEN'||frame[0]==='NEG-MSG','No REQ, EVENT, upload or unrelated command');
        assert.equal(typeof frame[1],'string');
        if(frame[0]==='NEG-OPEN'){
          assert.equal(frame.length,4);assert.deepEqual(frame[2],{kinds:[4460],authors:['aa'.repeat(32)],'#v':['bb'.repeat(16)]});
          if(initial)assert.equal(frame[3],initial);else initial=frame[3] as string;
          if(openIds.length)assert.notEqual(frame[1],openIds.at(-1));
          subscription=frame[1] as string;openIds.push(subscription);
          if(!authenticated){socket.send(JSON.stringify(['NEG-ERR',subscription,'auth-required: device authentication']));return;}
        }else{assert.equal(frame.length,3);assert.equal(frame[1],subscription);}
        const exchange=transcript.exchanges[turn++];assert.ok(exchange,'Transcript bounded turn');
        assert.equal(frame.at(-1),exchange.query);socket.send(JSON.stringify(['NEG-MSG',subscription,exchange.response]));
      }catch(cause){errors.push(String(cause));}
    });
  });
  const pageServer=createServer(tls,(request,response)=>{void(async()=>{
    const path=new URL(request.url??'/','https://fixture.invalid').pathname;
    if(request.method!=='GET'){response.writeHead(404).end();return;}
    if(path==='/'){response.writeHead(200,{'content-type':'text/html','content-security-policy':PAGE_POLICY}).end('<!doctype html><title>Native NEG proof</title>');return;}
    const file=resolve(assets,'.'+path);if(!file.startsWith(assets+'/')||extname(file)!=='.js'){response.writeHead(404).end();return;}
    const body=await readFile(file),headers:Record<string,string>={'content-type':'text/javascript','cache-control':'no-cache'};
    if(path.includes('sync-worker-entry')){headers['content-security-policy']=WORKER_POLICY;if(request.headers['sec-fetch-dest']==='worker')workerRequests.execution++;else workerRequests.preflight++;}
    response.writeHead(200,headers).end(body);
  })().catch(()=>{if(!response.headersSent)response.writeHead(404);response.end();});});
  const origin=`https://127.0.0.1:${await listen(pageServer)}`;
  return{origin,endpoint,errors,frames,paths,authPubkeys,openIds,workerRequests,async close(){for(const socket of sockets.clients)socket.terminate();await new Promise<void>(yes=>sockets.close(()=>yes()));await Promise.all([relay,pageServer].map(server=>{server.closeAllConnections();return new Promise<void>(yes=>server.close(()=>yes()));}));}};
}
async function prepare(page:Page,origin:string,endpoint:string,mode:NegentropyNativeConfig['mode']){
  await page.goto(origin);
  await page.evaluate(async config=>{
    const moduleUrl='/negentropy-worker.js';const module=await import(/* @vite-ignore */ moduleUrl) as {createNegentropyNativeFixture(config:NegentropyNativeConfig):Promise<NegentropyNativeFixture>};
    (globalThis as unknown as BrowserGlobal).negFixture=await module.createNegentropyNativeFixture(config);
  },{endpoint,mode,points,frameBytes:scenario.frameBytes??32768});
}
const report=(page:Page)=>page.evaluate(()=>(globalThis as unknown as BrowserGlobal).negFixture!.report());
async function save(mode:string,phase:string,value:unknown){
  const path=process.env.FATHOM_NEG_IPC_EVIDENCE;if(!path)return;
  let reports:unknown[]=[];try{reports=(JSON.parse(await readFile(path,'utf8')) as {reports:unknown[]}).reports;}catch{/* First report. */}
  reports.push({mode,phase,value,reference:provenance.revision,packedSha256:provenance.packedSha256});await writeFile(path,JSON.stringify({reports},null,2)+'\n');
}
function common(value:NegentropyNativeReport){
  assert.equal(value.workerCreated,1);assert.equal(value.rawSecretInIpc,false);assert.equal(value.structuredInventoryInIpc,false);
  assert.ok(value.protocols.length>0);assert.ok(value.protocols.every(protocol=>protocol===5));assert.deepEqual(value.policyViolations,[]);
  assert.equal(value.NodeAuthBridge,false);assert.equal(value.CoreAuthority,false);assert.equal(value.settlementError,null);
}
test.beforeAll(async()=>{
  directory=await mkdtemp(resolve(process.env.FATHOM_NEG_IPC_TMPDIR??tmpdir(),'fathom-neg-native-'));assets=resolve(directory,'assets');
  const key=resolve(directory,'key.pem'),cert=resolve(directory,'cert.pem');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1'],{stdio:'ignore'});
  tls={key:await readFile(key),cert:await readFile(cert)};
  await build({root:ROOT,configFile:false,cacheDir:resolve(directory,'vite-cache'),logLevel:'silent',define:{__SYNC_BUILD__:JSON.stringify('fixture-build')},worker:{format:'iife'},build:{outDir:assets,emptyOutDir:false,lib:{entry:{'negentropy-worker':resolve(ROOT,'test/e2e/fixtures/negentropy-worker.ts')},formats:['es'],fileName:(_format,name)=>name+'.js'}}});
  if(process.env.FATHOM_NEG_IPC_ASSETS)await cp(assets,process.env.FATHOM_NEG_IPC_ASSETS,{recursive:true});
});
test.afterAll(async()=>{if(directory)await rm(directory,{recursive:true,force:true});});
test('native NEG worker authenticates with page-only device key and matches pinned C++ transcript',async({page})=>{
  const local=await localFixture(true);
  try{
    await prepare(page,local.origin,local.endpoint,'complete');
    await expect.poll(async()=>(await report(page)).settled).toBe(true);
    const value=await report(page);await save('complete','settled',{value,frames:local.frames,paths:local.paths,errors:local.errors,workerRequests:local.workerRequests});
    common(value);assert.deepEqual(value.result?.stop,{kind:'finished',agreement:'peer-reported'});
    assert.deepEqual(value.have,expectedHave);assert.deepEqual(value.need,expectedNeed);assert.equal(value.engineSteps,transcript.exchanges.length);
    assert.equal(value.authSigned,1);assert.deepEqual(local.authPubkeys,[value.pubkey]);assert.equal(local.openIds.length,2);
    assert.deepEqual(local.paths,['//neg/?z=2&a=1&a=3']);assert.deepEqual(local.errors,[]);
    assert.equal(local.workerRequests.preflight,1);assert.equal(local.workerRequests.execution,1);
    assert.equal(local.frames.filter(frame=>frame.startsWith('["NEG-CLOSE",')).length,1);
  }finally{await page.evaluate(async()=>{await(globalThis as unknown as BrowserGlobal).negFixture?.close();}).catch(()=>{});await local.close();}
});
for(const mode of ['exchange-held','auth-held'] as const)test(`native Worker termination retains actual ${mode} host lock work until drain`,async({page})=>{
  const local=await localFixture(mode==='auth-held');
  try{
    const workerEvent=page.waitForEvent('worker');await prepare(page,local.origin,local.endpoint,mode);const worker=await workerEvent,closed=worker.waitForEvent('close');
    await expect.poll(async()=>(await report(page)).queued).toBe(true);
    await save(mode,'queued',await report(page));
    await page.evaluate(async()=>{await(globalThis as unknown as BrowserGlobal).negFixture!.cancelAndRetire();});await closed;
    const held=await report(page);await save(mode,'native-retired-host-pending',{held,frames:local.frames});
    common(held);assert.equal(held.workerTerminated,1);assert.equal(held.settled,false);assert.equal(held.readerEntered,false);assert.equal(held.writerReleased,false);
    assert.deepEqual(held.result?.stop,{kind:'unavailable',reason:'cancelled'});
    await page.evaluate(async()=>{await(globalThis as unknown as BrowserGlobal).negFixture!.probeBusy();});assert.deepEqual((await report(page)).busy?.stop,{kind:'unavailable',reason:'busy'});
    await page.evaluate(async()=>{await(globalThis as unknown as BrowserGlobal).negFixture!.release();});
    await expect.poll(async()=>(await report(page)).settled).toBe(true);
    const drained=await report(page);await save(mode,'drained',{drained,frames:local.frames,errors:local.errors});
    common(drained);assert.equal(drained.readerEntered,true);assert.equal(drained.callbackReturned,true);assert.equal(drained.engineSteps,0);assert.equal(drained.authSigned,0);assert.equal(drained.workerCreated,1);
    assert.equal(drained.messages.filter(type=>type==='neg-reply'||type==='neg-auth-result').length,0);assert.deepEqual(local.errors,[]);assert.equal(local.openIds.length,1);
  }finally{await page.evaluate(async()=>{await(globalThis as unknown as BrowserGlobal).negFixture?.close();}).catch(()=>{});await local.close();}
});
