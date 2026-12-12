// Isolated browser witness for an unmounted camera adapter. The normal app and
// its 250000-byte initial budget stay separate. Everything here is loopback only.
import { build, preview } from 'vite';
import { chromium } from '@playwright/test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { policyProblems } from '../../scripts/csp.mjs';
import { cameraPolicy, restrictToFixture } from './policy.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const temporary = await mkdtemp(join(tmpdir(), 'fathom-camera-browser-'));
const outDir = join(temporary, 'build');
const evidence = process.env['FATHOM_CAMERA_EVIDENCE'] ?? join(tmpdir(), 'fathom-camera-browser-evidence.json');
const reports = [];
let server, browser;
try {
  await build({ configFile: false, root, publicDir: 'static', plugins: [cameraPolicy()], logLevel: 'warn', build: {
    outDir, emptyOutDir: true, rollupOptions: { input: join(root, 'test/camera/index.html') },
  } });
  assert.deepEqual(policyProblems(await readFile(join(outDir, 'test/camera/index.html'), 'utf8')), []);
  server = await preview({ configFile: false, root, logLevel: 'warn', build: { outDir }, preview: { host: '127.0.0.1', port: 0, strictPort: true } });
  const address = server.httpServer.address();
  assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ channel: 'chromium-headless-shell' });
  for (const mode of ['decode', 'cancel']) {
    const context = await browser.newContext();
    const page = await context.newPage(), errors = [], externalRequests = [];
    page.on('pageerror', error => errors.push(String(error)));
    await restrictToFixture(page, origin, externalRequests);
    try {
      await page.goto(`${origin}/test/camera/index.html?mode=${mode}`);
      await page.waitForFunction(() => window.cameraWitness?.phase === 'ready', {}, { timeout: 15000 });
      await page.getByRole('button', { name: 'Scan simulated camera' }).click();
      if (mode === 'cancel') {
        await page.waitForFunction(() => window.cameraWitness?.videoEvents?.includes('playing'), {}, { timeout: 15000 });
        await page.getByRole('button', { name: 'Cancel scan' }).click();
      }
      await page.waitForFunction(() => ['complete', 'cancelled', 'failed'].includes(window.cameraWitness?.phase), {}, { timeout: 15000 });
      const report = { mode, ...await page.evaluate(() => window.cameraWitness), errors, externalRequests };
      reports.push(report);
      assert.equal(report.phase, mode === 'decode' ? 'complete' : 'cancelled');
      if (mode === 'decode') { assert.equal(report.exactQr, true); assert.equal(report.actualSource, true); }
      else assert.equal(report.exactQr, undefined);
      assert(report.frameWidth > 0 && report.frameHeight > 0);
      assert.equal(report.previewDetached, true); assert.equal(report.acquisitions, 1);
      assert(report.tracks.length > 0 && report.tracks.every(track => track.kind === 'video' && track.readyState === 'ended'));
      assert.equal(report.constraints.audio, false);
      assert.deepEqual(report.violations, []); assert.deepEqual(errors, []); assert.deepEqual(externalRequests, []);
    } catch (error) {
      reports.push({ mode, failed: true, error: String(error), state: await page.evaluate(() => window.cameraWitness), errors, externalRequests });
      throw error;
    } finally { await context.close(); }
  }
  console.log(JSON.stringify({ passed: reports.length, reports }, null, 2));
} finally {
  await writeFile(evidence, JSON.stringify({ reports }, null, 2) + '\n');
  if (browser) await browser.close();
  if (server) await new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve()));
  await rm(temporary, { recursive: true, force: true });
}
