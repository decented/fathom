import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkWorkerPrecache } from '../scripts/sync-worker-probe-runner.mjs';

const paths: string[] = [], ENTRY = '/_app/immutable/workers/sync-worker-entry-fixture.js';
const BYTES = '/* exact emitted worker */\nself.workerProof = true;';
afterEach(() => { for (const dir of paths.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture(script: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'fathom-worker-probe-')); paths.push(dir);
  mkdirSync(join(dir, '_app/immutable/workers'), { recursive: true });
  writeFileSync(join(dir, ENTRY), BYTES); writeFileSync(join(dir, 'index.html'), '<title>fixture</title>');
  writeFileSync(join(dir, 'service-worker.js'), script); return dir;
}
function shell(assets: string[], afterInstall = '', fetchBody = `self.caches.open('shell').then(c => c.match(event.request)).then(r => r || fetch(event.request))`): string {
  return `self.addEventListener('install', event => event.waitUntil(self.caches.open('shell').then(c => c.addAll(${JSON.stringify(assets)}))${afterInstall}));
    self.addEventListener('fetch', event => event.respondWith(${fetchBody}));`;
}

describe('bounded semantic emitted shell precache probe', () => {
  it('executes install and actual fetch, requiring stored exact worker bytes', async () => {
    await expect(checkWorkerPrecache(fixture(shell([ENTRY, '/'])), [ENTRY])).resolves.toBeUndefined();
  });
  it('refuses a comment-only worker path', async () => {
    await expect(checkWorkerPrecache(fixture(`/* ${ENTRY} */ ${shell([])}`), [ENTRY])).rejects.toThrow('exact shell cache keys');
  });
  it('does not alias a query-bearing cache key to the exact worker asset', async () => {
    await expect(checkWorkerPrecache(fixture(shell([ENTRY + '?old=1'])), [ENTRY])).rejects.toThrow('exact shell cache keys');
  });
  it('does not count a cache deleted during installation', async () => {
    await expect(checkWorkerPrecache(fixture(shell([ENTRY], ".then(() => self.caches.delete('shell'))")), [ENTRY])).rejects.toThrow('exact shell cache keys');
  });
  it('requires actual fetch handling even when the exact asset was cached', async () => {
    const script = `self.addEventListener('install',e=>e.waitUntil(self.caches.open('shell').then(c=>c.addAll([${JSON.stringify(ENTRY)}]))));`;
    await expect(checkWorkerPrecache(fixture(script), [ENTRY])).rejects.toThrow('did not respond');
  });
  it('refuses wrong response bytes or a response served from another empty cache', async () => {
    await expect(checkWorkerPrecache(fixture(shell([ENTRY], '', "new Response('wrong')")), [ENTRY])).rejects.toThrow('exact emitted worker bytes');
    await expect(checkWorkerPrecache(fixture(shell([ENTRY], '', "self.caches.open('other').then(c => c.match(event.request)).then(r => r || fetch(event.request))")), [ENTRY])).rejects.toThrow('network fallback');
  });
  it('models cache put, delete and keys without merging namespaces or consuming stored response bodies', async () => {
    const script = `self.addEventListener('install', e => e.waitUntil((async()=>{
      const a=await caches.open('discarded'); await a.addAll([${JSON.stringify(ENTRY)}]); await caches.delete('discarded');
      const b=await caches.open('shell'); await b.put(${JSON.stringify(ENTRY)},new Response(${JSON.stringify(BYTES)}));
      const keys=await b.keys(); if(keys.length!==1 || (await caches.keys()).join()!=='shell') throw Error('wrong namespace keys');
      await (await b.match(${JSON.stringify(ENTRY)})).text();
    })())); self.addEventListener('fetch', e=>e.respondWith(caches.match(e.request)));`;
    await expect(checkWorkerPrecache(fixture(script), [ENTRY])).resolves.toBeUndefined();
  });
  it('refuses cache deletion queued in a fetch lifetime and explicit network even when caught', async () => {
    const deleted = `self.addEventListener('install',e=>e.waitUntil(caches.open('shell').then(c=>c.addAll([${JSON.stringify(ENTRY)}]))));
      self.addEventListener('fetch', e=>{
        const response=caches.open('shell').then(c=>c.match(e.request));
        e.respondWith(response); e.waitUntil(response.then(()=>caches.delete('shell')));
      });`;
    await expect(checkWorkerPrecache(fixture(deleted), [ENTRY])).rejects.toThrow('exact shell cache keys');
    const network = shell([ENTRY], ".then(() => fetch('/network').catch(() => {}))");
    await expect(checkWorkerPrecache(fixture(network), [ENTRY])).rejects.toThrow('network fallback');
  });
  it('fails installation when addAll requests an absent built file', async () => {
    await expect(checkWorkerPrecache(fixture(shell([ENTRY, '/missing.js'])), [ENTRY])).rejects.toThrow();
  });
  it('hard-terminates an asynchronous infinite VM microtask without blocking this test process', async () => {
    const script = "self.addEventListener('install',e=>e.waitUntil(Promise.resolve().then(()=>{for(;;){}})));";
    await expect(checkWorkerPrecache(fixture(script), [ENTRY])).rejects.toThrow('timed out');
    // A successful subsequent probe demonstrates the terminated worker cannot retain
    // global listeners/timers or poison later checks in this process.
    await expect(checkWorkerPrecache(fixture(shell([ENTRY])), [ENTRY])).resolves.toBeUndefined();
  });
});
