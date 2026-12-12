// Actual cold ordinary target reads authenticated historical facts.
import { build, preview } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fathomMessageRegistry } from '../../scripts/message-registry.mjs';
import { chromium, expect } from '@playwright/test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { PNG } from 'pngjs';
import jsQR from 'jsqr';
import { policyProblems } from '../../scripts/csp.mjs';
import { cameraPolicy, restrictToFixture } from '../camera/policy.mjs';
import { drainAutomaticHello } from '../camera-root/automatic-hello.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const temporary = await mkdtemp(join(tmpdir(), 'fathom-camera-history-')), outDir = join(temporary, 'build');
const evidence = process.env.FATHOM_HISTORY_EVIDENCE ?? join(tmpdir(), 'fathom-camera-history-evidence.json');
const waitFor = (page, predicate, arg, options = { timeout: 30000 }) => expect.poll(() => page.evaluate(predicate, arg), options).toBeTruthy();
const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
let server, browser, sourceContext, targetContext, source, target; const report = { errors: [], externalRequests: [] };
const state = page => page.evaluate(() => window.rootWitness.state());
try {
  await build({ configFile: false, root, publicDir: 'static', plugins: [cameraPolicy(), fathomMessageRegistry(), svelte()], logLevel: 'warn', worker: { format: 'iife' },
    resolve: { alias: { '$lib': join(root, 'src/lib'), '$app/navigation': join(root, 'test/camera-root/navigation.ts'), '$app/state': join(root, 'test/camera-root/page.svelte.ts') } },
    define: { 'import.meta.env.VITE_FATHOM_TARGET': JSON.stringify('web'), 'import.meta.env.VITE_FATHOM_TEST_SIGNER': '""', __APP_VERSION__: JSON.stringify(version), __SYNC_BUILD__: JSON.stringify('history-browser-fixture') },
    build: { outDir, emptyOutDir: true, rollupOptions: { input: join(root, 'test/camera-history/index.html') } } });
  assert.deepEqual(policyProblems(await readFile(join(outDir, 'test/camera-history/index.html'), 'utf8')), []);
  server = await preview({ configFile: false, root, logLevel: 'warn', build: { outDir }, preview: { host: '127.0.0.1', port: 0, strictPort: true } });
  const address = server.httpServer.address(); assert(address && typeof address !== 'string'); const origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ channel: 'chromium-headless-shell' }); sourceContext = await browser.newContext(); targetContext = await browser.newContext();
  source = await sourceContext.newPage(); target = await targetContext.newPage();
  for (const [label, page] of [['source', source], ['target', target]]) {
    page.on('pageerror', error => report.errors.push(label + ': ' + (error.stack ?? String(error))));
    page.on('console', message => { if (message.type() === 'error') report.errors.push(label + ': ' + message.text()); });
    await restrictToFixture(page, origin, report.externalRequests);
  }
  const back = async page => { await page.getByRole('button', { name: 'Back', exact: true }).click(); await waitFor(page, async () => { const state = await window.rootWitness.state(); return state.mode === 'ordinary' && !state.owner; }); };
  await source.goto(`${origin}/test/camera-history/index.html?role=source&mode=history`);
  await source.waitForFunction(() => window.rootWitness?.report.phase === 'ready', {}, { timeout: 15000 });
  await waitFor(source, () => window.rootWitness.sourceReady());
  const reference = await source.evaluate(() => window.rootWitness.historyReference()), initialHistory = await source.evaluate(ref => window.rootWitness.ordinaryHistory(ref), reference);
  assert.equal(initialHistory.readable, false, 'native source history has no ordinary read grant before declaration'); assert.equal(initialHistory.accepted, false); assert.equal(initialHistory.text, null);
  await source.getByRole('link', { name: 'Add another device', exact: false }).click();
  await source.getByRole('button', { name: 'Show the setup code', exact: true }).click();
  const pixels = await source.locator('svg.qr').screenshot({ path: evidence.replace(/\.json$/, '-source.png') });
  const rendered = PNG.sync.read(pixels), decoded = jsQR(new Uint8ClampedArray(rendered.data), rendered.width, rendered.height); assert(decoded, 'actual rendered source QR');
  await target.goto(`${origin}/test/camera-history/index.html?role=target&mode=history`);
  await target.waitForFunction(() => window.rootWitness?.report.phase === 'ready', {}, { timeout: 15000 });
  await target.getByRole('link', { name: 'Set up this device', exact: true }).click();
  await target.evaluate(data => window.rootWitness.setPixels(data), 'data:image/png;base64,' + pixels.toString('base64'));
  await target.getByRole('button', { name: 'Scan the other device’s code', exact: true }).click();
  await target.waitForFunction(() => !!window.rootWitness?.uri(), {}, { timeout: 15000 }); await target.evaluate(() => window.rootWitness.approve());
  const words = target.locator('p.words[aria-label="Device check words"]'); await words.waitFor({ timeout: 30000 }); const originalWords = (await words.textContent()).trim(); assert.equal(originalWords.split(' ').length, 4);
  // The screen sends its hello as soon as the words show (02 §3): the fixture's send waits to be let go, and every other command on this screen is refused busy until it is.
  await drainAutomaticHello({ target, source, waitFor, feed: false });
  const hello = await target.evaluate(() => window.rootWitness.hello());
  // The original real hello enters the existing source ceremony before expiry.
  const candidate = await source.evaluate(wire => window.rootWitness.receive(wire), hello.wire); assert.equal(candidate.kind, 'candidate');
  await source.locator('#source-words').waitFor(); assert.equal((await source.locator('#source-words').textContent()).trim(), originalWords);
  await source.evaluate(() => window.rootWitness.holdSourceSteps()); await source.getByRole('button', { name: 'The words match — link this device', exact: true }).click();
  await waitFor(source, async () => { const state = await window.rootWitness.state(); return state.controllerPhase === 'held' || state.controllerPhase === 'bound' && state.staged?.pending === 0; });
  const bound = await state(source); assert.equal(bound.controllerPhase, 'bound', 'actual historical declaration and binding must complete'); assert.equal(bound.staged.pending, 0);
  await back(source); const declaredHistory = await source.evaluate(ref => window.rootWitness.ordinaryHistory(ref), reference);
  assert.equal(declaredHistory.readable, true, 'actual atomic binding materializes ordinary historical root authority'); assert.equal(declaredHistory.accepted, true); assert.equal(declaredHistory.text, reference.text); assert.equal(declaredHistory.epoch, reference.epoch);
  await source.getByRole('link', { name: 'Add another device', exact: false }).click();
  await source.getByRole('button', { name: 'Prepare setup for device ' + hello.device.slice(-8), exact: true }).click();
  await waitFor(source, async () => { const state = await window.rootWitness.state(); return state.controllerPhase === 'held' || state.staged?.pending === 0; });
  assert.equal((await state(source)).controllerPhase, 'bound');
  const packet = await source.evaluate(() => window.rootWitness.packet()); assert.equal(packet.kind, 'packet'); assert(packet.wires.length > 0);
  const requestsBeforeInput = (await state(target)).requests.length;
  const receive = target.getByRole('button', { name: 'Receive setup data', exact: true });
  assert.equal(await receive.count(), 1, 'actual camera target must expose its rendered history Receive action');
  await target.evaluate(() => { window.rootWitness.retargetInputHost(); window.rootWitness.captureTargetInput(); }); await receive.click();
  await waitFor(target, () => !!window.rootWitness.pendingTargetInput() || window.rootWitness.targetInputState()?.phase === 'held', {}, { timeout: 15000 });
  const targetInput = await target.evaluate(() => window.rootWitness.pendingTargetInput()); assert(targetInput, 'actual historical mounted input producer');
  const writerNames = await target.evaluate(() => window.rootWitness.helloWriterNames()), noTargetWriters = writerNames.every(name => !targetInput.heldNames.includes(name)); assert(noTargetWriters, 'no target native writers during durable input');
  await source.evaluate(() => window.rootWitness.releaseSourceSteps());
  assert.equal((await source.evaluate(() => window.rootWitness.sourceHandoffSettled(1))).owner, 'source-transfer');
  await source.evaluate(() => window.rootWitness.captureSourceDelivery());
  let sourceInput;
  try {
    await waitFor(source, () => !!window.rootWitness.pendingSourceInput() || window.rootWitness.sourceDeliveryState()?.phase === 'held', {}, { timeout: 15000 });
    sourceInput = await source.evaluate(() => window.rootWitness.pendingSourceInput()); assert(sourceInput, 'actual native source output'); assert.deepEqual(sourceInput.wires, packet.wires);
    const names = await source.evaluate(() => window.rootWitness.sourceWriterNames()); assert(names.every(name => !sourceInput.heldNames.includes(name)), 'no source native writers during delivery');
    await target.evaluate(wires => window.rootWitness.incoming(wires), sourceInput.wires);
  } finally { await source.evaluate(() => window.rootWitness.retireSourceInput()).catch(() => {}); await target.evaluate(() => window.rootWitness.retireTargetInput()).catch(() => {}); }
  await waitFor(target, () => !!window.rootWitness.targetInputState()?.input?.result || window.rootWitness.targetInputState()?.phase === 'held');
  const accepted = await target.evaluate(({ count, before, noWriter }) => window.rootWitness.targetInputEvidence(count, before, noWriter), { count: sourceInput.wires.length, before: requestsBeforeInput, noWriter: noTargetWriters });
  assert.deepEqual(accepted.result, { kind: 'stored', received: packet.wires.length, added: packet.wires.length }); assert.deepEqual(accepted.known, { added: packet.wires.length, nativeStarted: true });
  const stored = await state(target); assert.equal(stored.rows[0].deviceSetup, hello.reservation); assert.equal(stored.requests.length, requestsBeforeInput); assert.notEqual(stored.screen, 'open');
  report.input = { actualSourceOutput: true, received: accepted.result.received, added: accepted.result.added, known: accepted.known, noNativeWriters: noTargetWriters, sdkRequests: stored.requests.length - requestsBeforeInput, directStoreWrites: false, explicitContinueRequired: true };
  await back(target); await target.getByRole('button', { name: 'Continue', exact: true }).click();
  await waitFor(target, async () => ['incoming', 'held'].includes((await window.rootWitness.state()).controllerPhase ?? '')); assert.equal((await state(target)).controllerPhase, 'incoming');
  await target.evaluate(() => window.rootWitness.phase()); await target.getByRole('button', { name: 'Continue', exact: true }).click();
  await waitFor(target, async () => { const state = await window.rootWitness.state(); return state.screen === 'open' || state.controllerPhase === 'held'; });
  assert.equal((await state(target)).screen, 'open', 'historical target must complete native installation before ordinary reads');
  await target.locator('#ordinary-ready').waitFor({ state: 'visible', timeout: 30000 }); const ready = await state(target);
  assert.equal(ready.screen, 'open'); assert.equal(ready.rows[0].id, hello.profile); assert.equal(Object.hasOwn(ready.rows[0], 'deviceSetup'), false); assert.equal(ready.privateRetired, true);
  const phaseOwners = ready.sdkOwners.filter(owner => owner.stage === 'phase'); assert(phaseOwners.length > 0);
  for (const owner of phaseOwners) { assert(owner.names.some(name => name.startsWith('fathom-db-'))); assert(owner.names.some(name => name.startsWith('fathom-write-'))); }
  assert.deepEqual(ready.peerErrors, []); assert.deepEqual(ready.violations, []);
  report.ready = { explicitContinue: true, ordinaryReady: true, sameProfile: true, markerCleared: true, privateRetired: true };
  // The setup data carries the old root and only the facts the install needs (02 §3): the key is here at once, the note comes by catch-up and the key must open it.
  const delivered = await target.evaluate(ref => window.rootWitness.ordinaryHistory(ref), reference); assert.equal(delivered.readable, true, 'setup data delivers the historical read grant'); assert.equal(delivered.text, null);
  await target.evaluate(ref => window.rootWitness.ordinaryHistoryCatchUp(ref), reference);
  const installedHistory = await target.evaluate(ref => window.rootWitness.ordinaryHistory(ref), reference);
  assert.equal(installedHistory.readable, true); assert.equal(installedHistory.accepted, true); assert.equal(installedHistory.text, reference.text, 'actual ordinary target reads promised historical note'); assert.equal(installedHistory.epoch, reference.epoch);
  const beforeReload = await state(target);
  await target.goto(`${origin}/test/camera-history/index.html?role=target&mode=history`);
  await target.waitForFunction(() => window.rootWitness?.report.phase === 'ready', {}, { timeout: 15000 }); await waitFor(target, () => window.rootWitness.sourceReady());
  const cold = await state(target), coldHistory = await target.evaluate(ref => window.rootWitness.ordinaryHistory(ref), reference);
  assert.notEqual(cold.pageLoad, beforeReload.pageLoad); assert.equal(cold.rows.length, 1); assert.equal(cold.rows[0].id, hello.profile); assert.equal(Object.hasOwn(cold.rows[0], 'deviceSetup'), false); assert.equal(cold.acquisitions, 0); assert(cold.sdkOwners.every(owner => owner.stage === 'ordinary'), 'cold reload cannot rerun private setup signer work');
  assert.equal(coldHistory.readable, true); assert.equal(coldHistory.accepted, true); assert.equal(coldHistory.text, reference.text, 'cold ordinary target reads promised historical note'); assert.equal(coldHistory.epoch, reference.epoch);
  const write = await target.evaluate(() => window.rootWitness.ordinaryHistoryWrite()); assert.equal(write.ok, true); assert.equal(write.epoch, reference.currentEpoch, 'historical read grant never selects the old root for new writes');
  report.history = { fact: reference.id, epoch: reference.epoch, sourceInitiallyUnreadable: !initialHistory.readable, materializedWithBinding: declaredHistory.readable, initialRead: installedHistory, coldRead: coldHistory, freshPage: cold.pageLoad !== beforeReload.pageLoad, cameraAcquisitions: cold.acquisitions, sdkRequests: cold.requests.length, setupSdkRequests: cold.sdkOwners.filter(owner => owner.stage !== 'ordinary').length, writeEpoch: write.epoch, currentEpoch: reference.currentEpoch };
  await back(source); await waitFor(source, () => window.rootWitness.sourceReady());
  await target.evaluate(() => window.rootWitness.stop()); await source.evaluate(() => window.rootWitness.stop());
  assert.deepEqual(report.errors, []); assert.deepEqual(report.externalRequests, []); report.passed = true;
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.error = String(error); if (target) report.target = await state(target).catch(String); if (source) report.source = await state(source).catch(String);
  if (target) await target.screenshot({ path: evidence.replace(/\.json$/, '-failed.png'), fullPage: true }).catch(() => {}); throw error;
} finally {
  await writeFile(evidence, JSON.stringify(report, null, 2) + '\n');
  if (target) await target.evaluate(() => window.rootWitness.retireTargetInput()).catch(() => {});
  if (source) await source.evaluate(() => window.rootWitness.retireSourceInput()).catch(() => {});
  if (targetContext) await targetContext.close(); if (sourceContext) await sourceContext.close(); if (browser) await browser.close();
  if (server) await new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve()));
  await rm(temporary, { recursive: true, force: true });
}
