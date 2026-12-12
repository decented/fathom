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
import type { NativeCandidateFixture,NativeCandidateReport } from './fixtures/core-candidate-selection';
test.describe.configure({mode:'serial'});
test.use({ignoreHTTPSErrors:true,launchOptions:{args:['--ignore-certificate-errors']}});
const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const PAGE_POLICY="default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'";
let directory='',assets='';let tls:{key:Buffer;cert:Buffer};
interface BrowserGlobal {candidateSelection?:NativeCandidateFixture;violations?:string[]}
async function listen(server:Server){await new Promise<void>((yes,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',yes);});return(server.address()as AddressInfo).port;}
async function localFixture(){
  const paths:string[]=[],unexpected:string[]=[];
  const server=createServer(tls,(request,response)=>{void(async()=>{
    const path=new URL(request.url??'/','https://fixture.invalid').pathname;paths.push(path);
    if(path==='/'){response.writeHead(200,{'content-type':'text/html','content-security-policy':PAGE_POLICY}).end('<!doctype html><title>Native local Core candidate selection</title>');return;}
    const file=resolve(assets,'.'+path);if(!file.startsWith(assets+'/')||!['.js','.css'].includes(extname(file))){unexpected.push(path);response.writeHead(404).end();return;}
    const body=await readFile(file);response.writeHead(200,{'content-type':extname(file)==='.js'?'text/javascript':'text/css','cache-control':'no-cache'}).end(body);
  })().catch(()=>{if(!response.headersSent)response.writeHead(404);response.end();});});
  return{origin:`https://127.0.0.1:${await listen(server)}`,paths,unexpected,async close(){server.closeAllConnections(); await new Promise<void>(yes=>server.close(()=>yes()));}};
}

async function prepare(page: Page, origin: string, mode: 'complete' | 'erase' | 'queued') {
  await page.goto(origin); await page.evaluate(async mode => {
    const global = globalThis as unknown as BrowserGlobal; global.violations = []; addEventListener('securitypolicyviolation', event => global.violations!.push(event.effectiveDirective + ':' + event.blockedURI));
    const path = '/core-candidate-selection.js', module = await import(/* @vite-ignore */ path) as { createNativeCandidateFixture(mode: 'complete' | 'erase' | 'queued'): Promise<NativeCandidateFixture> };
    global.candidateSelection = await module.createNativeCandidateFixture(mode);
  }, mode); await expect.poll(async () => (await report(page)).transport).toBe('off');
}
const report = (page: Page) => page.evaluate(() => (globalThis as unknown as BrowserGlobal).candidateSelection!.report());
async function save(mode: string, phase: string, value: unknown) { const path = process.env.FATHOM_CORE_CANDIDATE_EVIDENCE; if (!path) return; let reports: unknown[] = []; try { reports = (JSON.parse(await readFile(path, 'utf8')) as { reports: unknown[] }).reports; } catch {} reports.push({ mode, phase, value, scope: 'local Core only; no Runtime fetch or transport permission' }); await writeFile(path, JSON.stringify({ reports }, null, 2) + '\n'); }
function common(value: NativeCandidateReport) {
  assert.equal(value.CoreAuthority, true); assert.equal(value.RuntimeFetchBridge, false); assert.equal(value.NetworkGrant, false); assert.equal(value.NodeAuthBridge, false);
  assert.equal(value.nativeDatabasePresent, true); assert.equal(value.coreWritable, true); assert.equal(value.sessionClosed, false); assert.equal(value.sameCore, true); assert.equal(value.transport, 'off');
  assert.equal(value.signed, true); assert.equal(value.storedExactWire, true); assert.equal(value.authorityAborted, false); assert.deepEqual(value.errors, []);
  assert.ok(value.expectedIds.includes(value.victim)); assert.ok(!value.expectedIds.includes(value.foreign)); assert.ok(!value.expectedIds.includes(value.candidate)); assert.equal(value.queryScopeExact, true); assert.deepEqual(value.queryIds, [value.foreign, value.candidate].sort());
}
test.beforeAll(async()=>{
  directory=await mkdtemp(resolve(process.env.FATHOM_CORE_CANDIDATE_TMPDIR??tmpdir(),'fathom-core-native-'));assets=resolve(directory,'assets');const key=resolve(directory,'key.pem'),cert=resolve(directory,'cert.pem');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1'],{stdio:'ignore'});tls={key:await readFile(key),cert:await readFile(cert)};
  await build({root:ROOT,configFile:false,cacheDir:resolve(directory,'vite-cache'),logLevel:'silent',plugins: [fathomMessageRegistry(), svelte()],resolve:{alias:{'$lib':resolve(ROOT,'src/lib'),'$app/navigation':resolve(ROOT,'test/camera-root/navigation.ts'),'$app/state':resolve(ROOT,'test/camera-root/page.svelte.ts')}},define:{__SYNC_BUILD__:JSON.stringify('fixture-build'),__APP_VERSION__:JSON.stringify(JSON.parse(await readFile(resolve(ROOT,'package.json'),'utf8')).version),'import.meta.env.VITE_FATHOM_TEST_SIGNER':'""'},worker:{format:'iife'},build:{outDir:assets,emptyOutDir:false,lib:{entry:{'core-candidate-selection':resolve(ROOT,'test/e2e/fixtures/core-candidate-selection.ts')},formats:['es'],fileName:(_format,name)=>name+'.js'}}});
  if(process.env.FATHOM_CORE_CANDIDATE_ASSETS)await cp(assets,process.env.FATHOM_CORE_CANDIDATE_ASSETS,{recursive:true});
});
// Owned private temp is deliberately retained by evidence runs, even on a build/copy failure.
test.afterAll(async()=>{if(directory&&process.env.FATHOM_CORE_CANDIDATE_KEEP_TMP!=='1')await rm(directory,{recursive:true,force:true});});

for (const mode of ['complete', 'erase', 'queued'] as const) test('native Core candidate selection ' + mode, async ({ page }) => {
  const local = await localFixture(), workers: string[] = [], sockets: string[] = []; page.on('worker', worker => workers.push(worker.url())); page.on('websocket', socket => sockets.push(socket.url()));
  try {
    await prepare(page, local.origin, mode); const active = await report(page); await save(mode, 'active', active); common(active); assert.equal(active.childAborted, false); assert.equal(active.childSettled, false);
    if (mode === 'complete') {
      await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).candidateSelection!.complete(); }); const complete = await report(page); await save(mode, 'complete', complete); common(complete);
      assert.deepEqual(complete.unsolicitedResult && { kind: complete.unsolicitedResult.kind, ...('admitted' in complete.unsolicitedResult ? { admitted: complete.unsolicitedResult.admitted, dropped: complete.unsolicitedResult.dropped } : {}) }, { kind: 'processed', admitted: 0, dropped: 1 });
      assert.equal(complete.ingressResult?.kind, 'processed'); assert.ok(complete.ingressResult?.kind === 'processed' && complete.ingressResult.admitted === 1); assert.equal(complete.candidateAccepted, true); assert.equal(complete.unsolicitedStored, false); assert.equal(complete.childSettled, true);
    } else if (mode === 'erase') {
      await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).candidateSelection!.erase(); }); const erased = await report(page); await save(mode, 'before-native-dispatch', erased); common(erased);
      assert.equal(erased.eraseObserved, true); assert.equal(erased.beforeEraseAborted, true); assert.equal(erased.childAborted, true); assert.equal(erased.childSettled, true); assert.equal(erased.victimStored, false); assert.equal(erased.staleResult, 'stale-scope');
      await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).candidateSelection!.fresh(); }); const fresh = await report(page); await save(mode, 'fresh-generation', fresh); common(fresh); assert.equal(fresh.freshReady, true); assert.ok(!fresh.freshIds.includes(fresh.victim)); assert.equal(fresh.staleResult, 'stale-scope'); assert.equal(fresh.candidateAccepted, true);
    } else {
      await page.evaluate(async () => { const f = (globalThis as unknown as BrowserGlobal).candidateSelection!; await f.holdWriter(); f.beginIngress(); }); await expect.poll(async () => (await report(page)).nativePending).toBe(true);
      await page.evaluate(async () => { const f = (globalThis as unknown as BrowserGlobal).candidateSelection!; f.cancel(); await f.probeBusy(); }); const held = await report(page); await save(mode, 'cancelled-held', held); common(held);
      assert.equal(held.childAborted, true); assert.equal(held.childSettled, false); assert.equal(held.ingressSettled, false); assert.equal(held.writerHeld, true); assert.equal(held.nativePending, true); assert.equal(held.busyReason, 'busy'); assert.equal(held.parentInventoryReason, 'busy'); assert.equal(held.payloadReads, 0); assert.equal(held.commits, 0);
      await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).candidateSelection!.releaseWriter(); }); await expect.poll(async () => (await report(page)).childSettled).toBe(true); const drained = await report(page); await save(mode, 'drained', drained); common(drained);
      assert.equal(drained.ingressSettled, true); assert.ok(drained.ingressResult?.kind === 'refused' && drained.ingressResult.reason === 'cancelled'); assert.equal(drained.payloadReads, 0); assert.equal(drained.commits, 0); assert.equal(drained.writerReleased, true);
    }
    assert.deepEqual(workers, []); assert.deepEqual(sockets, []); assert.deepEqual(local.unexpected, []); assert.deepEqual(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).violations), []);
  } finally { await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).candidateSelection?.close(); }).catch(() => {}); await local.close(); }
});
