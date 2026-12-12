// Actual root/layout/picker/native controller witness. One loopback job, three
// sequential modes. The isolated router port and public SDK socket seam are
// fixtures; production root composition and native lifecycle owners are real.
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
import { drainAutomaticHello } from './automatic-hello.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const temporary = await mkdtemp(join(tmpdir(), 'fathom-camera-root-browser-')), outDir = join(temporary, 'build');
const evidence = process.env.FATHOM_ROOT_EVIDENCE ?? join(tmpdir(), 'fathom-camera-root-browser-evidence.json');
// This Playwright version tests waitForFunction's immediate return value; an
// async predicate returns a truthy Promise even when its result is false.
const waitFor = (page, predicate, arg, options = { timeout: 30000 }) => expect.poll(() => page.evaluate(predicate, arg), options).toBeTruthy();
const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
let server, browser; const reports = [];
try {
  await build({ configFile: false, root, publicDir: 'static', plugins: [cameraPolicy(), fathomMessageRegistry(), svelte()], logLevel: 'warn', worker: { format: 'iife' },
    resolve: { alias: { '$lib': join(root, 'src/lib'), '$app/navigation': join(root, 'test/camera-root/navigation.ts'), '$app/state': join(root, 'test/camera-root/page.svelte.ts') } },
    define: { 'import.meta.env.VITE_FATHOM_TARGET': JSON.stringify('web'), 'import.meta.env.VITE_FATHOM_TEST_SIGNER': '""', __APP_VERSION__: JSON.stringify(version), __SYNC_BUILD__: JSON.stringify('root-browser-fixture') },
    build: { outDir, emptyOutDir: true, rollupOptions: { input: join(root, 'test/camera-root/index.html') } } });
  assert.deepEqual(policyProblems(await readFile(join(outDir, 'test/camera-root/index.html'), 'utf8')), []);
  server = await preview({ configFile: false, root, logLevel: 'warn', build: { outDir }, preview: { host: '127.0.0.1', port: 0, strictPort: true } });
  const address = server.httpServer.address(); assert(address && typeof address !== 'string'); const origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ channel: 'chromium-headless-shell' });
  for (const mode of ['complete', 'cold-remove', 'cancel']) {
    const sourceContext = await browser.newContext(), targetContext = await browser.newContext();
    const source = await sourceContext.newPage(), target = await targetContext.newPage(), errors = [], externalRequests = [];
    for (const [label, page] of [['source', source], ['target', target]]) {
      page.on('pageerror', error => errors.push(label + ': ' + (error.stack ?? String(error))));
      page.on('console', message => { if (message.type() === 'error') errors.push(label + ': ' + message.text()); });
      await restrictToFixture(page, origin, externalRequests);
    }
    const state = page => page.evaluate(() => window.rootWitness.state());
    const back = async page => { await page.getByRole('button', { name: 'Back', exact: true }).click(); await waitFor(page, async () => { const state = await window.rootWitness.state(); return state.mode === 'ordinary' && !state.owner; }, {}, { timeout: 30000 }); };
    const targetWords = () => target.locator('p.words[aria-label="Device check words"]');
    const transferHello = async expected => {
      await target.evaluate(() => window.rootWitness.retargetHelloHost());
      const before = (await state(target)).requests.length, actual = target.evaluate(() => window.rootWitness.transferHello());
      let request, result;
      try {
        await waitFor(target,() => !!window.rootWitness.pendingHelloInput() || !!window.rootWitness.helloTransferOutcome(),{}, { timeout: 15000 });
        request = await target.evaluate(() => window.rootWitness.pendingHelloInput()); assert(request,'actual Root transfer must enter the fixed host producer'); assert.equal(request.wire,expected.wire);
        const names = await target.evaluate(() => window.rootWitness.helloWriterNames());
        assert(names.every(name => !request.heldNames.includes(name)),'hello I/O must have no native profile, Store or key writer');
        await source.evaluate(wire => window.rootWitness.receive(wire),request.wire);
      } finally {
        await target.evaluate(() => window.rootWitness.retireHelloInput()).catch(() => {}); result = await actual;
      }
      assert.deepEqual(result.value,{ kind: 'finished',delivery: 'unverified',profile: expected.profile,reservation: expected.reservation,device: expected.device,source: expected.source });
      assert.equal((await state(target)).requests.length,before); return result.value;
    };
    const automaticHello = options => drainAutomaticHello({ target, source, waitFor, ...options });
    const beginTargetInput = async () => {
      await target.evaluate(() => { window.rootWitness.retargetInputHost(); window.rootWitness.captureTargetInput(); });
      const before = (await state(target)).requests.length;
      assert.equal(await target.getByRole('button', { name: 'Receive setup data', exact: true }).count(), 1, 'actual mounted target must expose its rendered Receive action');
      await target.getByRole('button', { name: 'Receive setup data', exact: true }).click();
      await waitFor(target, () => !!window.rootWitness.pendingTargetInput() || ['held', 'closed'].includes(window.rootWitness.targetInputState()?.phase ?? ''), {}, { timeout: 15000 });
      const request = await target.evaluate(() => window.rootWitness.pendingTargetInput()); assert(request, 'rendered Receive must enter the fixed actual target producer');
      const names = await target.evaluate(() => window.rootWitness.helloWriterNames());
      const noNativeWriters = names.every(name => !request.heldNames.includes(name)); assert(noNativeWriters, 'target input I/O must have no native profile, Store or key writer');
      return { request, before, noNativeWriters };
    };
    let report = { mode };
    try {
      await source.goto(`${origin}/test/camera-root/index.html?role=source&mode=${mode}`);
      await source.waitForFunction(() => window.rootWitness?.report.phase === 'ready', {}, { timeout: 15000 });
      await waitFor(source, async () => window.rootWitness && await window.rootWitness.sourceReady(), {}, { timeout: 30000 });
      await source.getByRole('link', { name: 'Add another device', exact: false }).click();
      await source.getByRole('button', { name: 'Show the setup code', exact: true }).click();
      const pixels = await source.locator('svg.qr').screenshot({ path: evidence.replace(/\.json$/, '') + '-source-' + mode + '.png' });
      const rendered = PNG.sync.read(pixels), decoded = jsQR(new Uint8ClampedArray(rendered.data), rendered.width, rendered.height);
      assert(decoded, 'the actual source SVG screenshot must be decodable without resampling');
      assert(/^[0-9A-Z $%*+\-./:]+$/.test(decoded.data) && decoded.data.length < 520, 'the drawn setup code is the compact alphanumeric form, not JSON'); // the target's own scan below proves it is a valid code
      await target.goto(`${origin}/test/camera-root/index.html?role=target&mode=${mode}`);
      await target.waitForFunction(() => window.rootWitness?.report.phase === 'ready', {}, { timeout: 15000 });
      await target.getByRole('link', { name: 'Set up this device', exact: true }).click();
      if (mode !== 'cancel') await target.evaluate(data => window.rootWitness.setPixels(data), 'data:image/png;base64,' + pixels.toString('base64'));
      await target.getByRole('button', { name: 'Scan the other device’s code', exact: true }).click();
      if (mode === 'cancel') {
        await waitFor(target, async () => (await window.rootWitness.state()).acquisitions === 1, {}, { timeout: 15000 });
        await back(target);
        await waitFor(target, async () => { const state = await window.rootWitness.state(); return state.mode === 'ordinary' && !state.owner; }, {}, { timeout: 30000 });
        const cancelled = await state(target); assert.equal(cancelled.rows.length, 0); assert.equal(cancelled.requests.length, 0); assert.equal(cancelled.privateRetired, true);
        assert(cancelled.tracks.length > 0 && cancelled.tracks.every(track => track.state === 'ended')); report.cancelled = cancelled;
      } else {
        await target.waitForFunction(() => !!window.rootWitness?.uri(), {}, { timeout: 15000 }); await target.evaluate(() => window.rootWitness.approve());
        await targetWords().waitFor({ state: 'visible', timeout: 30000 }); const originalWords = (await targetWords().textContent()).trim(); assert.equal(originalWords.split(' ').length, 4);
        const camera = await state(target); assert.equal(camera.previewDetached, true); assert(camera.tracks.every(track => track.state === 'ended')); assert(camera.approvals > 0); assert.equal(camera.socketsClosed, true); report.camera = camera;
        // The camera screen sends its hello on its own once the words show (M4 task 6); the fixed host producer receives it.
        const automaticWire = await automaticHello();
        await waitFor(target, async () => { try { return (await window.rootWitness.hello()).kind === 'hello'; } catch { return false; } }, {}, { timeout: 15000 });
        const cameraHello = await target.evaluate(() => window.rootWitness.hello()); assert.equal(cameraHello.kind, 'hello'); assert.equal(automaticWire, cameraHello.wire);
        const emptyInput = await beginTargetInput();
        await target.evaluate(() => window.rootWitness.retireTargetInput());
        await target.locator('#device-setup-target-input').waitFor();
        const emptyState = await target.evaluate(() => window.rootWitness.targetInputState());
        assert.deepEqual(emptyState.input, { known: { added: null, nativeStarted: false }, result: { kind: 'waiting', received: 0 } });
        assert.equal((await state(target)).requests.length, emptyInput.before); assert.notEqual((await state(target)).screen, 'open'); assert.equal((await state(target)).mode, 'target');
        report.cameraInput = { mountedRoot: true, action: 'Receive setup data', noNativeWriters: emptyInput.noNativeWriters, sdkRequests: 0, result: emptyState.input.result, known: emptyState.input.known };
        await back(target); const returned = await state(target); assert.equal(returned.virtualPath, '/', 'target exit must expose the refreshed picker at the ordinary route'); assert.equal(returned.screen, 'picker'); await target.getByRole('heading', { name: 'Finish setting up this device', exact: true }).waitFor();
        if (mode === 'cold-remove') {
          await target.reload(); await target.waitForFunction(() => window.rootWitness?.report.phase === 'ready', {}, { timeout: 15000 });
          await target.getByRole('heading', { name: 'Finish setting up this device', exact: true }).waitFor();
        }
        await target.getByRole('button', { name: 'Continue', exact: true }).click();
        await targetWords().waitFor({ state: 'visible', timeout: 30000 }); assert.equal((await targetWords().textContent()).trim(), originalWords);
        // The continuation screen sends its hello on its own too (M4 task 6): the fixed host producer receives the same wire, which the source already has.
        assert.equal(await automaticHello({ feed: false }), cameraHello.wire);
        const hello = await target.evaluate(() => window.rootWitness.hello()); assert.deepEqual(hello, cameraHello);
        report.targetHello = { originalUnchanged: true, cameraController: true, pendingController: true, nativeRead: true, sdkRequests: 0, coldPage: mode === 'cold-remove' };
        await transferHello(hello);
        report.targetHelloTransfer = { camera: true,pending: true,originalUnchanged: true,delivery: 'unverified',noNativeWriters: true,sdkRequests: 0,hostRetargetIgnored: true };

        await source.locator('#source-words').waitFor({ state: 'visible' }); assert.equal((await source.locator('#source-words').textContent()).trim(), originalWords);
        await target.screenshot({ path: evidence.replace(/\.json$/, '') + '-' + mode + '.png', fullPage: true });
        if (mode === 'cold-remove') {
          report.cold = await state(target); assert.equal(report.cold.acquisitions, 0);
          const pendingTransfer = target.evaluate(() => window.rootWitness.transferHello());
          await waitFor(target,() => !!window.rootWitness.pendingHelloInput() || !!window.rootWitness.helloTransferOutcome(),{}, { timeout: 15000 });
          const pendingInput = await target.evaluate(() => window.rootWitness.pendingHelloInput()); assert(pendingInput,'cancelled Root transfer must enter the fixed host producer'); assert.equal(pendingInput.wire,hello.wire);
          try {
            await target.getByRole('button',{ name: 'Back',exact: true }).click();
            await waitFor(target,async () => (await window.rootWitness.state()).controllerPhase === 'closing',{}, { timeout: 15000 });
            const waiting = await state(target); assert.notEqual(waiting.mode,'ordinary'); assert.equal(waiting.helloTransfer.pending,true); assert.equal(waiting.helloTransfer.aborted,true); assert.equal(await targetWords().count(),0);
          } finally { await target.evaluate(() => window.rootWitness.retireHelloInput()).catch(() => {}); }
          const cancelledTransfer = await pendingTransfer; assert.equal(cancelledTransfer.value,undefined); assert.deepEqual(cancelledTransfer.error.known,{ dispatched: true,settled: true,fulfilled: true });
          await waitFor(target,async () => { const state = await window.rootWitness.state(); return state.mode === 'ordinary' && !state.owner; },{}, { timeout: 30000 });
          report.helloTransferCancellation = { displayHidden: true,ordinaryWaitedForProducer: true,known: cancelledTransfer.error.known,successfulData: false };
          await target.getByRole('button', { name: 'Continue', exact: true }).click();
          await targetWords().waitFor({ state: 'visible', timeout: 30000 }); assert.equal((await targetWords().textContent()).trim(), originalWords);
          assert.equal(await automaticHello({ feed: false }), hello.wire);
          const inputCancellation = await beginTargetInput();
          await target.evaluate(wires => window.rootWitness.incoming(wires), [hello.wire]);
          const inputBack = target.getByRole('button', { name: 'Back', exact: true }).click();
          try {
            await waitFor(target, () => window.rootWitness.pendingTargetInput()?.aborted === true, {}, { timeout: 15000 });
            const waiting = await state(target); assert.notEqual(waiting.mode, 'ordinary'); assert.equal(waiting.targetInput.pending, true); assert.equal(await targetWords().count(), 0);
            const held = await target.evaluate(() => window.rootWitness.targetInputState()); assert.equal(held.input.result, null); assert.deepEqual(held.input.known, { added: null, nativeStarted: false });
          } finally { await target.evaluate(() => window.rootWitness.retireTargetInput()).catch(() => {}); await inputBack; }
          await waitFor(target, async () => { const state = await window.rootWitness.state(); return state.mode === 'ordinary' && !state.owner; }, {}, { timeout: 30000 });
          const inputCancelled = await target.evaluate(() => window.rootWitness.targetInputState()); assert.equal(inputCancelled.input.result, null); assert.deepEqual(inputCancelled.input.known, { added: null, nativeStarted: false }); assert.equal(inputCancelled.error.cause, 'AbortError');
          assert.equal((await state(target)).rows[0].id, hello.profile);
          report.targetInputCancellation = { displayHidden: true, ordinaryWaitedForProducer: true, known: inputCancelled.input.known, successfulData: false, sameProfile: true, noNativeWriters: inputCancellation.noNativeWriters };
          const requestsBefore = (await state(target)).requests.length;
          await target.getByRole('button', { name: 'Remove set-up', exact: true }).click();
          await target.getByRole('heading', { name: 'Remove this set-up?', exact: true }).waitFor(); await target.getByRole('button', { name: 'Remove set-up', exact: true }).click();
          await target.getByText('The saved setup has been removed from this device.', { exact: true }).waitFor({ timeout: 30000 });
          assert.equal((await state(target)).requests.length, requestsBefore); await back(target);
          await target.getByText(/That set-up was removed\. To stop it asking for signatures/).waitFor(); report.removed = await state(target); assert.equal(report.removed.rows.length, 0);
        } else {
          await source.evaluate(() => window.rootWitness.holdSourceSteps()); await source.getByRole('button', { name: 'The words match — link this device', exact: true }).click();
          await waitFor(source, async device => { const data = await window.rootWitness.outgoing(); const state = await window.rootWitness.state(); return state.controllerPhase === 'bound' && data.events.some(event => event.kind === 1059 && JSON.parse(event.wire).tags.some(tag => tag[0] === 'p' && tag[1] === device)); }, hello.device, { timeout: 30000 });
          const partial = await state(source); assert.equal(partial.staged.kind, 'staged'); assert.equal(partial.staged.fact, partial.bound.fact); assert.equal(partial.staged.added, 32); assert(partial.staged.pending > 0);
          const originalProfile = partial.sourceProfile, originalPage = partial.pageLoad, retained = await source.evaluate(() => window.rootWitness.outgoing());
          assert.equal(partial.sourceSeeded, true); await back(source); assert.equal((await state(source)).sourceCoreRetained, true);
          await source.reload(); await source.waitForFunction(() => window.rootWitness?.report.phase === 'ready', {}, { timeout: 15000 });
          await waitFor(source, async () => window.rootWitness && await window.rootWitness.sourceReady(), {}, { timeout: 30000 });
          const reopened = await state(source); assert.notEqual(reopened.pageLoad, originalPage); assert.equal(reopened.sourceProfile, originalProfile); assert.equal(reopened.sourceSeeded, false); assert.equal(reopened.rows.length, 1);
          await source.getByRole('link', { name: 'Add another device', exact: false }).click();
          await waitFor(source, async fact => { const state = await window.rootWitness.state(); return state.controllerPhase === 'preparations' && state.preparations?.some(value => value.fact === fact); }, partial.bound.fact, { timeout: 30000 });
          const discovered = await state(source); assert.equal(discovered.bound, null); assert.equal(discovered.staged, null); assert.equal(discovered.requests.length, 0); assert.equal(await source.locator('svg.qr').count(), 0);
          assert.deepEqual(discovered.preparations, [{ fact: partial.bound.fact, device: hello.device }]);
          assert.deepEqual(await source.evaluate(() => window.rootWitness.outgoing()), retained, 'cold discovery cannot reseed, issue, stage or rewrite outbox data');
          await source.evaluate(() => window.rootWitness.holdSourceSteps());
          await source.getByRole('button', { name: 'Prepare setup for device ' + hello.device.slice(-8), exact: true }).click();
          await waitFor(source, async () => { const state = await window.rootWitness.state(); return state.controllerPhase === 'bound' && state.staged?.pending === 0; }, {}, { timeout: 30000 });
          const prepared = await state(source); assert.equal(prepared.bound, null); assert.deepEqual(prepared.selected, { fact: partial.bound.fact, device: hello.device });
          assert.equal(prepared.sourceProfile, originalProfile); assert.equal(prepared.requests.length, 0);
          report.sourceCold = { originalProfile, reopenedProfile: prepared.sourceProfile, freshPage: reopened.pageLoad !== originalPage, reseeded: reopened.sourceSeeded, discoveredFact: discovered.preparations[0].fact, selectedFact: prepared.selected.fact, confirmationReceipt: prepared.bound, sourceSdkRequests: prepared.requests.length, retainedBeforePass: partial.staged.retained };
          assert.equal(prepared.staged.fact, partial.staged.fact); assert(prepared.staged.added > 0 && prepared.staged.added <= 32); assert.equal(prepared.staged.retained, partial.staged.retained + partial.staged.pending); assert.equal(prepared.staged.pending, 0);
          assert.equal((await source.locator('#device-setup-source-preparation').textContent()).trim(), 'Setup data is prepared on this device. It still needs to be sent.'); report.sourcePreparation = { firstAdded: partial.staged.added, firstPending: partial.staged.pending, secondAdded: prepared.staged.added, finalPending: prepared.staged.pending };
          const beforePacket = await source.evaluate(() => window.rootWitness.outgoing());
          const packet = await source.evaluate(() => window.rootWitness.packet()); assert.equal(packet.kind, 'packet'); assert.equal(packet.fact, prepared.selected.fact); assert.equal(packet.device, hello.device);
          assert(packet.wires.length > 0);
          assert.deepEqual(await source.evaluate(() => window.rootWitness.outgoing()), beforePacket, 'source packet read cannot stage or rewrite actual Store rows');
          const mountedInput = await beginTargetInput();
          await source.evaluate(() => window.rootWitness.retargetSourceHost());
          await source.evaluate(() => window.rootWitness.releaseSourceSteps());
          const firstHandoff = await source.evaluate(() => window.rootWitness.sourceHandoffSettled(1));
          assert.equal(firstHandoff.entered, true, 'rendered source action must call its current Root/Shell handoff'); assert.equal(firstHandoff.owner, 'source-transfer', 'actual source handoff must admit the new delivery owner');
          await source.evaluate(() => window.rootWitness.captureSourceDelivery());
          let sourceInput;
          try {
            await waitFor(source, () => !!window.rootWitness.pendingSourceInput() || ['held', 'closed'].includes(window.rootWitness.sourceDeliveryState()?.phase ?? ''), {}, { timeout: 15000 });
            sourceInput = await source.evaluate(() => window.rootWitness.pendingSourceInput()); assert(sourceInput, 'actual mounted source native proof must enter its fixed producer');
            const names = await source.evaluate(() => window.rootWitness.sourceWriterNames());
            assert(names.every(name => !sourceInput.heldNames.includes(name)), 'source I/O must have no native profile, Store or key writer');
            assert.deepEqual(sourceInput.wires, packet.wires, 'native Core proof must preserve every original ciphertext occurrence');
            await target.evaluate(events => window.rootWitness.incoming(events), sourceInput.wires);
          } finally { await source.evaluate(() => window.rootWitness.retireSourceInput()).catch(() => {}); await target.evaluate(() => window.rootWitness.retireTargetInput()).catch(() => {}); }
          await waitFor(target, () => !!window.rootWitness.targetInputState()?.input?.result || window.rootWitness.targetInputState()?.phase === 'held', {}, { timeout: 30000 });
          const targetDelivery = await target.evaluate(({ count, before, noWriter }) => window.rootWitness.targetInputEvidence(count, before, noWriter), { count: sourceInput.wires.length, before: mountedInput.before, noWriter: mountedInput.noNativeWriters });
          assert.deepEqual(targetDelivery.known, { added: sourceInput.wires.length, nativeStarted: true });
          assert.equal(Object.hasOwn((await state(target)).rows[0], 'deviceSetup'), true); assert.notEqual((await state(target)).screen, 'open');
          report.targetInput = { mountedRoot: true, action: 'Receive setup data', noNativeWriters: mountedInput.noNativeWriters, sdkRequests: (await state(target)).requests.length - mountedInput.before, hostRetargetIgnored: true, explicitContinueRequired: true, known: targetDelivery.known };
          const incoming = sourceInput.wires;
          await source.locator('#device-setup-source-delivery').waitFor();
          assert.equal((await source.locator('#device-setup-source-delivery').textContent()).trim(), 'Sending finished. Check the other device to finish setup.');
          const delivered = await source.evaluate(() => window.rootWitness.sourceDeliveryState());
          assert.equal(delivered.phase, 'finished'); assert.equal(delivered.result.delivery, 'unverified'); assert.equal(delivered.result.fact, packet.fact);
          assert.deepEqual(delivered.known, { dispatched: true, settled: true, fulfilled: true });
          assert.deepEqual(await source.evaluate(() => window.rootWitness.outgoing()), beforePacket, 'actual native delivery cannot stage or rewrite source rows');
          report.sourcePacket = { fact: delivered.result.fact, device: delivered.result.device, wires: incoming.length, filteredByFixture: false };
          report.sourceTransfer = { mountedRoot: true, nativeCoreProof: true, originalCoreRetired: true, noNativeWriters: true, hostRetargetIgnored: true, delivery: delivered.result.delivery, sdkRequests: (await state(source)).requests.length };
          await back(target); const requestsBefore = (await state(target)).requests.length;
          await target.getByRole('button', { name: 'Continue', exact: true }).click();
          await waitFor(target, async () => ['incoming', 'held'].includes((await window.rootWitness.state()).controllerPhase ?? '')); const routed = await state(target); assert.equal(routed.controllerPhase, 'incoming', JSON.stringify(routed.controllerError)); await target.getByText('Setup data from your other device is saved on this device. Continue to finish setup. If the other device is still sending, press Receive setup data first.', { exact: true }).waitFor(); assert.equal(routed.requests.length, requestsBefore);
          await target.evaluate(() => window.rootWitness.phase()); await target.getByRole('button', { name: 'Continue', exact: true }).click();
          await target.locator('#ordinary-ready').waitFor({ state: 'visible', timeout: 30000 }); report.ready = await state(target);
          assert.equal(report.ready.screen, 'open'); assert.equal(report.ready.rows.length, 1); assert.equal(Object.hasOwn(report.ready.rows[0], 'deviceSetup'), false); assert.equal(report.ready.privateRetired, true);
          report.targetPreparation = { passiveRequests: routed.requests.length - requestsBefore, action: 'Continue', injectedOriginalChain: false, ordinaryReady: report.ready.screen === 'open' };
          report.targetIngress = report.ready.ingress; assert.equal(report.targetIngress.directStoreWrites, false); assert.equal(report.targetIngress.sdkRequests, 0); assert.equal(report.targetIngress.added, incoming.length); assert.equal(report.targetIngress.input, incoming.length);
          report.targetCollection = report.ready.collection; assert.deepEqual(report.targetCollection, { received: incoming.length, noWriterDuringInput: true, inputOnly: true });
          const phaseOwners = report.ready.sdkOwners.filter(item => item.stage === 'phase'); assert(phaseOwners.length > 0);
          for (const owner of phaseOwners) assert(owner.names.includes('fathom-db-' + 'fathom-' + hello.device.slice(0, 16)) || owner.names.some(name => name.startsWith('fathom-db-')));
          for (const owner of phaseOwners) assert(owner.names.some(name => name.startsWith('fathom-write-')));
          // The exact same native source profile reopens through normal runtime
          // after delivery. A second real producer is then cancelled by Back.
          await back(source); await waitFor(source, () => window.rootWitness.sourceReady(), {}, { timeout: 15000 });
          const resumedSource = await state(source); assert.equal(resumedSource.sourceCoreRetained, false); assert.equal(resumedSource.sourceCoreReopened, true, 'source Back must reopen the same native profile through a new ordinary Core'); assert.equal(resumedSource.sourceProfile, originalProfile); assert.equal(resumedSource.sourceSeeded, false);
          await source.getByRole('link', { name: 'Add another device', exact: false }).click();
          await source.getByRole('button', { name: 'Prepare setup for device ' + hello.device.slice(-8), exact: true }).click();
          await source.evaluate(() => window.rootWitness.releaseSourceSteps());
          const nextHandoff = await source.evaluate(() => window.rootWitness.sourceHandoffSettled(2));
          assert.equal(nextHandoff.entered, true, 'repeat source action must call its current Root/Shell handoff'); assert.equal(nextHandoff.owner, 'source-transfer', 'repeat source handoff must admit the new delivery owner');
          await source.evaluate(() => window.rootWitness.captureSourceDelivery());
          await waitFor(source, () => !!window.rootWitness.pendingSourceInput(), {}, { timeout: 15000 });
          const cancellingSource = source.getByRole('button', { name: 'Back', exact: true }).click();
          try {
            await waitFor(source, () => window.rootWitness.pendingSourceInput()?.aborted === true, {}, { timeout: 15000 });
            const waiting = await state(source); assert.notEqual(waiting.mode, 'ordinary'); assert.equal(waiting.sourceTransfer.pending, true); assert.equal(await source.locator('#device-setup-source-delivery').count(), 0);
            const heldDelivery = await source.evaluate(() => window.rootWitness.sourceDeliveryState()); assert.equal(heldDelivery.result, null); assert.deepEqual(heldDelivery.known, { dispatched: true, settled: false, fulfilled: false });
          } finally { await source.evaluate(() => window.rootWitness.retireSourceInput()).catch(() => {}); await cancellingSource; }
          await waitFor(source, () => window.rootWitness.sourceReady(), {}, { timeout: 15000 });
          const cancelledDelivery = await source.evaluate(() => window.rootWitness.sourceDeliveryState()); assert.equal(cancelledDelivery.result, null); assert.deepEqual(cancelledDelivery.known, { dispatched: true, settled: true, fulfilled: true }); assert.equal(cancelledDelivery.error.cause, 'AbortError');
          report.sourceTransferCancellation = { displayHidden: true, ordinaryWaitedForProducer: true, known: cancelledDelivery.known, successfulData: false, sameProfile: (await state(source)).sourceProfile === originalProfile };
        }
        assert.equal((await state(source)).requests.length, 0, 'source private actions do not ask an identity SDK');
      }
      if (mode === 'complete') await waitFor(source, async () => (await window.rootWitness.state()).sourceCoreReopened, {}, { timeout: 15000 });
      else { await back(source); await waitFor(source, async () => (await window.rootWitness.state()).sourceCoreRetained, {}, { timeout: 15000 }); }
      report.source = await state(source);
      report.beforeStopErrors = [...errors]; await target.evaluate(() => window.rootWitness.stop()); await source.evaluate(() => window.rootWitness.stop()); const final = await state(target); assert.equal(final.socketsClosed, true); assert.equal(final.privateRetired, true); assert.deepEqual(final.peerErrors, []); assert.deepEqual(final.violations, []); assert.deepEqual(report.source.violations, []);
      assert.deepEqual(errors, []); assert.deepEqual(externalRequests, []); report = { ...report, passed: true, errors, externalRequests }; reports.push(report);
    } catch (error) {
      await target.screenshot({ path: evidence.replace(/\.json$/, '') + '-failed-' + mode + '.png', fullPage: true }).catch(() => {});
      await source.screenshot({ path: evidence.replace(/\.json$/, '') + '-source-failed-' + mode + '.png', fullPage: true }).catch(() => {});
      reports.push({ ...report, failed: true, error: String(error), source: await state(source).catch(String), target: await state(target).catch(String), errors, externalRequests }); throw error;
    } finally { await sourceContext.close(); await targetContext.close(); }
  }
  console.log(JSON.stringify({ passed: reports.length, reports }, null, 2));
} finally {
  await writeFile(evidence, JSON.stringify({ reports }, null, 2) + '\n'); if (browser) await browser.close();
  if (server) await new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve()));
  await rm(temporary, { recursive: true, force: true });
}
