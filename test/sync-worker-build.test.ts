import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkSyncWorkerBuild, WORKER_CSP, writeSyncWorkerHosting } from '../scripts/sync-worker-build.mjs';
import { SYNC_WORKER_CSP } from '../src/lib/platform/browser/sync-worker-policy';

const paths: string[] = [], ENTRY = '/_app/immutable/workers/sync-worker-entry-fixture.js';
afterEach(() => { for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'fathom-worker-build-')); paths.push(dir);
  mkdirSync(join(dir, '_app/immutable/workers'), { recursive: true });
  writeFileSync(join(dir, ENTRY), '/* fixed worker */');
  writeFileSync(join(dir, 'service-worker.js'), shell([ENTRY]));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>fixture</title>');
  return dir;
}
const shell = (assets: string[]) => `self.addEventListener('install', (event) => event.waitUntil(self.caches.open('fixture').then((cache) => cache.addAll(${JSON.stringify(assets)}.map((asset) => new Request(new URL(asset, self.location.origin))))))); self.addEventListener('fetch', (event) => event.respondWith(self.caches.open('fixture').then((cache) => cache.match(event.request))));`;
describe('sync worker deployment and precache artifacts', () => {
  it('shares the exact browser policy and preserves existing host rules', async () => {
    const dir = fixture(); expect(WORKER_CSP).toBe(SYNC_WORKER_CSP);
    writeFileSync(join(dir, '_headers'), '/\n  X-Frame-Options: DENY\n'); writeSyncWorkerHosting(dir);
    expect(readFileSync(join(dir, '_headers'), 'utf8')).toContain('/\n  X-Frame-Options: DENY\n\n');
    expect((await checkSyncWorkerBuild(dir)).ok).toBe(true);
    writeSyncWorkerHosting(dir);
    expect(readFileSync(join(dir, '_headers'), 'utf8').split(`Content-Security-Policy: ${WORKER_CSP}`).length).toBe(2);
  });
  it('preserves absolute-host stanzas and deduplicates only its whole relative generated rule across CRLF', async () => {
    const dir = fixture(); writeSyncWorkerHosting(dir);
    const generated = readFileSync(join(dir, '_headers'), 'utf8');
    writeFileSync(join(dir, '_headers'), generated.replaceAll('\n', '\r\n')); writeSyncWorkerHosting(dir);
    expect(readFileSync(join(dir, '_headers'), 'utf8')).toBe(generated);
    const absolute = `https://example.com${generated}`;
    writeFileSync(join(dir, '_headers'), absolute); writeSyncWorkerHosting(dir);
    expect(readFileSync(join(dir, '_headers'), 'utf8')).toContain(absolute.trimEnd());
    expect((await checkSyncWorkerBuild(dir)).ok).toBe(false); // overlapping policy needs explicit host configuration
  });

  it('rejects missing entries, headers, stale manifests and omitted precache code', async () => {
    const dir = fixture(); expect((await checkSyncWorkerBuild(dir)).ok).toBe(false); writeSyncWorkerHosting(dir);
    writeFileSync(join(dir, '_headers'), ''); expect((await checkSyncWorkerBuild(dir)).message).toContain('header');
    writeSyncWorkerHosting(dir); writeFileSync(join(dir, 'sync-worker-hosting.json'), '{}'); expect((await checkSyncWorkerBuild(dir)).message).toContain('stale');
    writeSyncWorkerHosting(dir); writeFileSync(join(dir, 'service-worker.js'), 'const build=[];'); expect((await checkSyncWorkerBuild(dir)).ok).toBe(false);
    writeFileSync(join(dir, '_app/immutable/workers/sync-worker-entry-second.js'), ''); expect(() => writeSyncWorkerHosting(dir)).toThrow('exactly one');
  });
  it('rejects commented-out, duplicate and inherited conflicting worker policies', async () => {
    const dir = fixture(); writeSyncWorkerHosting(dir);
    for (const headers of [`# ${ENTRY}\n  Content-Security-Policy: ${WORKER_CSP}\n`,
      `${ENTRY}\n  Content-Security-Policy: ${WORKER_CSP}\n  Content-Security-Policy: default-src 'none'\n`,
      `/*\n  Content-Security-Policy: default-src 'none'\n${ENTRY}\n  Content-Security-Policy: ${WORKER_CSP}\n`,
      `${ENTRY}\n  Content-Security-Policy: ${WORKER_CSP}\n/_app/immutable/:directory/*\n  ! Content-Security-Policy\n`]) {
      writeFileSync(join(dir, '_headers'), headers); expect((await checkSyncWorkerBuild(dir)).ok).toBe(false);
    }
    writeFileSync(join(dir, '_headers'), `/images/*\n  Content-Security-Policy: default-src 'none'\n${ENTRY}\n  Content-Security-Policy: ${WORKER_CSP}\n`);
    expect((await checkSyncWorkerBuild(dir)).ok).toBe(true);
  });

  it('rejects comment-only paths and external imports rather than guessing the worker graph', async () => {
    const dir = fixture(); writeSyncWorkerHosting(dir);
    writeFileSync(join(dir, 'service-worker.js'), `/* ${ENTRY} */ ${shell([])}`);
    expect((await checkSyncWorkerBuild(dir)).ok).toBe(false);
    writeFileSync(join(dir, ENTRY), 'import "../chunks/external.js";');
    expect(() => writeSyncWorkerHosting(dir)).toThrow('external worker imports');
    writeFileSync(join(dir, ENTRY), 'import("../chunks/external.js");');
    expect(() => writeSyncWorkerHosting(dir)).toThrow('external worker imports');
    writeFileSync(join(dir, ENTRY), 'self.importScripts("external.js");');
    expect(() => writeSyncWorkerHosting(dir)).toThrow('external worker imports');
    writeFileSync(join(dir, ENTRY), 'self["importScripts"]("external.js");');
    expect(() => writeSyncWorkerHosting(dir)).toThrow('external worker imports');
    writeFileSync(join(dir, ENTRY), '/* import("ignored.js") */');
    writeFileSync(join(dir, '_app/immutable/workers/extra.js'), '');
    expect(() => writeSyncWorkerHosting(dir)).toThrow('self-contained');
  });
});
