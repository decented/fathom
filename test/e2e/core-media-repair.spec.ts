import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { verifyEvent } from 'nostr-tools/pure';
import { test,expect,type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createServer,type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { mkdtemp,readFile,rm,cp,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname,extname,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fathomMessageRegistry } from '../../scripts/message-registry.mjs';
import type { NativeMediaRepairFixture,NativeMediaRepairReport,NativeMediaRepairMode } from './fixtures/core-media-repair';
test.describe.configure({mode:'serial'});
test.use({ignoreHTTPSErrors:true,launchOptions:{args:['--ignore-certificate-errors']}});
const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const PAGE_POLICY="default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'";
let directory='',assets='';let tls:{key:Buffer;cert:Buffer};
interface BrowserGlobal {mediaRepair?:NativeMediaRepairFixture;violations?:string[]}
async function listen(server:Server){await new Promise<void>((yes,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',yes);});return(server.address()as AddressInfo).port;}
async function localFixture(){
  const paths:string[]=[],unexpected:string[]=[];
  const server=createServer(tls,(request,response)=>{void(async()=>{
    const path=new URL(request.url??'/','https://fixture.invalid').pathname;paths.push(path);
    if(path==='/'){response.writeHead(200,{'content-type':'text/html','content-security-policy':PAGE_POLICY}).end('<!doctype html><title>Native local Core media repair</title>');return;}
    const file=resolve(assets,'.'+path);if(!file.startsWith(assets+'/')||!['.js','.css'].includes(extname(file))){unexpected.push(path);response.writeHead(404).end();return;}
    const body=await readFile(file);response.writeHead(200,{'content-type':extname(file)==='.js'?'text/javascript':'text/css','cache-control':'no-cache'}).end(body);
  })().catch(()=>{if(!response.headersSent)response.writeHead(404);response.end();});});
  return{origin:`https://127.0.0.1:${await listen(server)}`,paths,unexpected,async close(){server.closeAllConnections(); await new Promise<void>(yes=>server.close(()=>yes()));}};
}

test.beforeAll(async()=>{
  directory=await mkdtemp(resolve(process.env.FATHOM_CORE_MEDIA_REPAIR_TMPDIR??tmpdir(),'fathom-core-repair-native-'));assets=resolve(directory,'assets');const key=resolve(directory,'key.pem'),cert=resolve(directory,'cert.pem');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1'],{stdio:'ignore'});tls={key:await readFile(key),cert:await readFile(cert)};
  await build({root:ROOT,configFile:false,cacheDir:resolve(directory,'vite-cache'),logLevel:'silent',plugins: [fathomMessageRegistry(), svelte()],resolve:{alias:{'$lib':resolve(ROOT,'src/lib'),'$app/navigation':resolve(ROOT,'test/camera-root/navigation.ts'),'$app/state':resolve(ROOT,'test/camera-root/page.svelte.ts')}},define:{__SYNC_BUILD__:JSON.stringify(String(Date.now())),__APP_VERSION__:JSON.stringify(JSON.parse(await readFile(resolve(ROOT,'package.json'),'utf8')).version),'import.meta.env.VITE_FATHOM_TEST_SIGNER':'""'},worker:{format:'iife'},build:{outDir:assets,emptyOutDir:false,lib:{entry:{'core-media-repair':resolve(ROOT,'test/e2e/fixtures/core-media-repair.ts')},formats:['es'],fileName:(_format,name)=>name+'.js'}}});
  if(process.env.FATHOM_CORE_MEDIA_REPAIR_ASSETS)await cp(assets,process.env.FATHOM_CORE_MEDIA_REPAIR_ASSETS,{recursive:true});
});
// Owned private temp is deliberately retained by evidence runs, even on a build/copy failure.
test.afterAll(async()=>{if(directory&&process.env.FATHOM_CORE_MEDIA_REPAIR_KEEP_TMP!=='1')await rm(directory,{recursive:true,force:true});});

const report = (page: Page) => page.evaluate(() => (globalThis as unknown as BrowserGlobal).mediaRepair!.report());
async function save(mode: string, phase: string, value: unknown) {
  const path = process.env.FATHOM_CORE_MEDIA_REPAIR_EVIDENCE; if (!path) return;
  let reports: unknown[] = []; try { reports = (JSON.parse(await readFile(path, 'utf8')) as { reports: unknown[] }).reports; } catch {}
  reports.push({ mode, phase, value, scope: 'local Core media preparation with existing actual Runtime media consent prerequisite; historical receipt is fixture metadata, no repair Runtime/Source/network grant or actual media/relay ACK' });
  await writeFile(path, JSON.stringify({ reports }, null, 2) + '\n');
}
function common(value: NativeMediaRepairReport) {
  assert.equal(value.CoreAuthority, true); assert.equal(value.RuntimeRepairBridge, false); assert.equal(value.SourceHandoffBridge, false); assert.equal(value.NetworkGrant, false); assert.equal(value.NodeAuthBridge, false); assert.equal(value.pageOnlyDeviceKey, true);
  assert.equal(value.historicalReceiptSource, 'local-fixture-metadata'); assert.equal(value.actualRelayAck, false);
  assert.equal(value.nativeDatabasePresent, true); assert.equal(value.coreWritable, true); assert.equal(value.sessionClosed, false); assert.equal(value.sameCore, true);
  assert.equal(value.signed, true); assert.equal(value.modelAccepted, true); assert.equal(value.storedExactWire, true);
  assert.equal(value.preparationCommits, 0); assert.equal(value.pageSeedSecretWiped, true); assert.equal(value.actualMediaACK, false); assert.deepEqual(value.errors, []);
}
for (const mode of ['complete', 'erase', 'queued', 'read', 'blob'] as const) test('native Core media repair ' + mode, async ({ page }) => {
  const local = await localFixture(), workers: string[] = [], sockets: string[] = [], errors: string[] = [];
  page.on('worker', worker => workers.push(worker.url())); page.on('websocket', socket => sockets.push(socket.url())); page.on('pageerror', error => errors.push(String(error)));
  try {
    await page.goto(local.origin);
    await page.evaluate(async mode => {
      const global = globalThis as unknown as BrowserGlobal; global.violations = []; addEventListener('securitypolicyviolation', event => global.violations!.push(event.effectiveDirective + ':' + event.blockedURI));
      const path = '/core-media-repair.js', module = await import(/* @vite-ignore */ path) as { createNativeMediaRepairFixture(mode: NativeMediaRepairMode): Promise<NativeMediaRepairFixture> };
      global.mediaRepair = await module.createNativeMediaRepairFixture(mode);
    }, mode);
    const before = await report(page); await save(mode, 'before', before); common(before); assert.equal(before.started, false); assert.equal(before.ordinaryBefore, 'stale'); assert.equal(before.currentConsent, 'record'); assert.equal(createHash('sha256').update(Buffer.from(before.ciphertext)).digest('hex'), before.hash);
    if (mode === 'complete') {
      await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).mediaRepair!.complete(); });
      const value = await report(page); await save(mode, 'complete', value); common(value);
      assert.equal(value.settled, true); assert.equal(value.preparationQueueUnchanged, true); assert.equal(value.preparationCountersUnchanged, true);
      assert.equal(value.resultKind, 'ready'); assert.equal(value.preparedExactCiphertext, true); assert.equal(value.preparedFrozen, true); assert.equal(value.ordinaryAfter, 'stale');
      assert.equal(value.preparationBlobUnchanged, true); assert.deepEqual(value.preparedBytes, before.ciphertext); assert.equal(value.mediaReads, 1);
      assert(value.authEventWire); const credential = JSON.parse(value.authEventWire); assert(verifyEvent(credential)); assert.equal(credential.kind, 24242); assert.equal(credential.pubkey, value.device);
      assert(credential.tags.some((tag: string[]) => tag[0] === 'x' && tag[1] === value.hash)); assert(credential.tags.some((tag: string[]) => tag[0] === 'server' && tag[1] === 'localhost'));
    } else if (mode === 'erase') {
      await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).mediaRepair!.erase(); });
      const value = await report(page); await save(mode, 'erased-before-late-completion', value); common(value);
      assert.equal(value.resultKind, 'ready'); assert.equal(value.preparedExactCiphertext, true); assert.equal(value.preparationQueueUnchanged, true); assert.equal(value.preparationCountersUnchanged, true);
      assert.equal(value.lateCompletion, 'ignored'); assert.equal(value.victimStored, false); assert.equal(value.victimQueued, false);
    } else {
      if (mode === 'queued') await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).mediaRepair!.holdWriter(); });
      await page.evaluate(() => { (globalThis as unknown as BrowserGlobal).mediaRepair!.begin(); });
      if (mode === 'queued') await expect.poll(async () => (await report(page)).nativePending).toBe(true);
      else await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).mediaRepair!.waitForRead(); });
      await page.evaluate(async () => { const fixture = (globalThis as unknown as BrowserGlobal).mediaRepair!; fixture.cancel(); await fixture.probeBusy(); fixture.probeWriter(); });
      await expect.poll(async () => (await report(page)).nativePending).toBe(true);
      const held = await report(page); await save(mode, 'cancelled-held', held); common(held);
      assert.equal(held.signalAborted, true); assert.equal(held.settled, false); assert.equal(held.writerHeld, true); assert.equal(held.nativePending, true); assert.equal(held.probeRan, false);
      assert.equal(held.busyReason, 'busy'); assert.equal(held.busyGetterReads, 0); assert.equal(held.barrierReads, mode === 'blob' ? 1 : 0); assert.equal(held.metadataReads, mode === 'blob' ? 1 : 0); assert.equal(held.mediaReads, mode === 'blob' ? 1 : 0);
      assert.equal(held.preparationReads, mode === 'queued' ? 0 : 1); assert.equal(held.nativeReadComplete, mode !== 'queued'); assert.equal(held.readReturned, false);
      await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).mediaRepair!.release(); });
      const drained = await report(page); await save(mode, 'drained', drained); common(drained);
      assert.equal(drained.settled, true); assert.equal(drained.resultKind, 'refused'); assert.equal(drained.reason, 'cancelled'); assert.equal(drained.probeRan, true);
      assert.equal(drained.barrierReads, held.barrierReads); assert.equal(drained.metadataReads, held.metadataReads); assert.equal(drained.mediaReads, held.mediaReads); assert.equal(drained.preparationBlobUnchanged, true); assert.equal(drained.preparationReads, held.preparationReads); assert.equal(drained.preparationQueueUnchanged, true); assert.equal(drained.preparationCountersUnchanged, true);
      await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).mediaRepair!.fresh(); });
      const fresh = await report(page); await save(mode, 'fresh-same-core', fresh); common(fresh); assert.equal(fresh.freshReady, true);
    }
    assert.deepEqual(workers, []); assert.deepEqual(sockets, []); assert.deepEqual(errors, []); assert.deepEqual(local.unexpected, []);
    assert.deepEqual(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).violations), []);
  } catch (error) { await save(mode, 'failure-before-cleanup', await report(page).catch(() => null)); throw error; }
  finally { await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).mediaRepair?.close(); }).catch(() => {}); await local.close(); }
});
