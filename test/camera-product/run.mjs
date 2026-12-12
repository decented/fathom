// Isolated browser witness for an unmounted camera adapter. The normal app and
// its 250000-byte initial budget stay separate. Everything here is loopback only.
import { build, preview } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fathomMessageRegistry } from '../../scripts/message-registry.mjs';
import { chromium } from '@playwright/test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { policyProblems } from '../../scripts/csp.mjs';
import { cameraPolicy, restrictToFixture } from '../camera/policy.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const temporary = await mkdtemp(join(tmpdir(), 'fathom-camera-product-browser-'));
const outDir = join(temporary, 'build');
const evidence = process.env['FATHOM_CAMERA_EVIDENCE'] ?? join(tmpdir(), 'fathom-camera-product-browser-evidence.json');
const reports = [];
let server, browser;
try {
  await build({ configFile: false, root, publicDir: 'static', plugins: [cameraPolicy(), fathomMessageRegistry(), svelte()], logLevel: 'warn', build: {
    outDir, emptyOutDir: true, rollupOptions: { input: join(root, 'test/camera-product/index.html') },
  } });
  assert.deepEqual(policyProblems(await readFile(join(outDir, 'test/camera-product/index.html'), 'utf8')), []);
  server = await preview({ configFile: false, root, logLevel: 'warn', build: { outDir }, preview: { host: '127.0.0.1', port: 0, strictPort: true } });
  const address = server.httpServer.address();
  assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ channel: 'chromium-headless-shell' });
  for (const mode of ['decode', 'resume', 'cancel']) {
    const context = await browser.newContext();
    const page = await context.newPage(), errors = [], externalRequests = [];
    page.on('pageerror', error => errors.push(String(error)));
    await restrictToFixture(page, origin, externalRequests);
    try {
      await page.goto(`${origin}/test/camera-product/index.html?mode=${mode}`);
      await page.waitForFunction(() => window.cameraWitness?.phase === 'ready', {}, { timeout: 15000 });
      await page.getByRole('button', { name: 'Scan the other device’s code' }).click();
      if (mode === 'cancel') {
        await page.waitForFunction(() => window.cameraWitness?.videoEvents?.includes('playing'), {}, { timeout: 15000 });
        await page.locator('#target-screen').getByRole('button', { name: 'Cancel', exact: true }).click();
      }
      if (mode === 'resume') {
        await page.waitForFunction(() => ['awaiting-cold-continuation','failed'].includes(window.cameraWitness?.phase), {}, { timeout: 30000 });
        assert.equal(await page.evaluate(() => window.cameraWitness.phase), 'awaiting-cold-continuation');
        await page.locator('#target-screen').getByRole('button', { name: 'Continue', exact: true }).click();
      }
      if (mode !== 'cancel') {
        await page.waitForFunction(() => ['awaiting-confirmation','failed'].includes(window.cameraWitness?.phase), {}, { timeout: 30000 });
        assert.equal(await page.evaluate(() => window.cameraWitness.phase), 'awaiting-confirmation');
        const sourceWords = await page.locator('#source-words').textContent(), targetWords = await page.locator('#target-words').textContent();
        assert.equal(sourceWords, targetWords); assert.equal(sourceWords.trim().split(' ').length, 4);
        await page.screenshot({ path: evidence.replace(/\.json$/, '') + '-' + mode + '.png', fullPage: true });
        await page.getByRole('button', { name: 'The words match — link this device' }).click();
      }
      await page.waitForFunction(() => ['complete', 'cancelled', 'failed'].includes(window.cameraWitness?.phase), {}, { timeout: 30000 });
      const report = { mode, ...await page.evaluate(() => window.cameraWitness), errors, externalRequests };
      reports.push(report);
      assert.equal(report.phase, mode !== 'cancel' ? 'complete' : 'cancelled');
      if (mode !== 'cancel') {
        for (const field of ['phaseSdkWritersHeld','phaseSdkClosed','sourceQrRendered','sourceWordsFromController','sourceKnownBindingAfterRevocation','targetWordsRendered','wordsFromKernel','exactQr','cameraDrainedBeforePorts','pendingGate','wordsMatch','gateUntilRetirement','reservationRetired','ordinaryReady']) assert.equal(report[field], true, field);
        assert.equal(report.phaseSdkConnections, 4); assert.equal(report.phaseSdkRequests, 12); assert.deepEqual(report.phaseSdkPeerErrors, []);
        assert.equal(report.wordCount, 4); assert.equal(report.sourceBoundBeforeConfirmation, false);
        assert.equal(report.pairings, 1); assert.equal(report.reconnections, mode === 'resume' ? 1 : 0);
        if (mode === 'resume') for (const field of ['coldWordsMatch','coldContextMatch','coldQrMatch','coldHelloUnchanged','noCameraOnResume']) assert.equal(report[field], true, field);
      }
      else { assert.equal(report.exactQr, undefined); assert.equal(await page.getByText('Setup has paused', { exact: false }).count(), 0, 'a person\u2019s own Cancel is not shown as a pause'); }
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
