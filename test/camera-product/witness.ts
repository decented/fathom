import { scenario } from '../fixtures/scenario';
import { sealedMeta } from '../sealed-meta';
import { fromHex, utf8 } from '../../src/lib/core/bytes';
import { readFactTags } from '../../src/lib/core/events/fact-event';
import { wireJson } from '../../src/lib/core/events/wire';
import { rootKeyName, rootsIndexName } from '../../src/lib/core/keys/keyring';
import { rootFingerprint } from '../../src/lib/core/keys/vault';
import { insecureSeededRng, memoryKeyStore } from '../../src/lib/core/ports';
import { openFathom } from '../../src/lib/core/session';
import { META } from '../../src/lib/core/store/store';
import { openIdbStore } from '../../src/lib/platform/idb/idb-store';
import { createDeviceSetupCameraTarget, createDeviceSetupTargetContinuation } from '../../src/lib/ui/setup/device-setup-target.svelte';
import { deviceSetupTargetPorts, deviceSetupTargetResumePorts, deviceSetupTargetPreparePorts, deviceSetupTargetInstallPorts, deviceSetupTargetCompletePorts, deviceSetupTargetRetirePorts } from '../../src/lib/ui/setup/device-setup-ports';
import { openBrowserDeviceDb } from '../../src/lib/platform/browser/device-db';
import { profileKeyStore } from '../../src/lib/platform/browser/keystore';
import { idbGraceSlots } from '../../src/lib/platform/browser/keystore-storage';
import { fakeSigner, fakeClock } from '../fake-signer';
import { readDeviceKey, writerLockName } from '../../src/lib/app/key-names';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from '../../src/lib/app/device-setup-target';
import { fromUtf8 } from '../../src/lib/core/bytes';
import { verifySignedEvent } from '../../src/lib/core/events/event';
import { parseWire } from '../../src/lib/core/events/wire';
import { OpeningScope } from '../../src/lib/core/opening';
import { prepareDeviceSetupTargetInstallationWithSigner } from '../../src/lib/app/device-setup-target-inspect';
import { installDeviceSetupTargetRootsWithSigner } from '../../src/lib/app/device-setup-target-install';
import { completeDeviceSetupTargetWithSigner } from '../../src/lib/app/device-setup-target-complete';
import { retireDeviceSetupTargetWithSigner } from '../../src/lib/app/device-setup-target-retire';
import { create } from 'qrcode';
import { webLocks } from '../../src/lib/platform/browser/locks';
import { mount, tick, unmount } from 'svelte';
import DeviceSetupSource from '../../src/lib/ui/setup/DeviceSetupSource.svelte';
import { createDeviceSetupSource } from '../../src/lib/ui/setup/device-setup-source.svelte';
import type { KnownDeviceSetupSourceBound } from '../../src/lib/core';
import type { DeviceSetupTargetInitResult } from '../../src/lib/app/device-setup-target';
import { compactDeviceSetupQr } from '../../src/lib/core/sync/device-setup-qr';
import DeviceSetupTarget from '../../src/lib/ui/setup/DeviceSetupTarget.svelte';
import { useWebSocketImplementation } from 'nostr-tools/pool';
import { ControlledSignetSocket } from '../fixtures/signet-sdk-transport';
import { dbName } from '../../src/lib/core/store/store';

const report: Record<string, unknown> = { phase: 'initializing', violations: [] };
const clock = fakeClock(1800000000 * 1000), locks = webLocks(navigator.locks);
(window as unknown as { cameraWitness: Record<string, unknown> }).cameraWitness = report;
document.addEventListener('securitypolicyviolation', event => (report.violations as unknown[]).push({ directive: event.violatedDirective, blocked: event.blockedURI }));
const source = scenario(); source.standardFamily();
const keys = memoryKeyStore(), device = source.fx.devices.mumPhone, person = source.fx.people.mum.pubkey;
const store = await openIdbStore({ factory: indexedDB, devicePubkey: device.pubkey });
for (const vault of Object.values(source.fx.vaults)) {
  const fp = rootFingerprint(vault.root);
  await keys.put(rootKeyName(vault.vaultId, fp), fromHex(vault.root, 32));
  await keys.put(rootsIndexName(vault.vaultId), utf8(JSON.stringify([fp])));
}
await store.commit({ events: { put: source.events.map(event => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
  v: readFactTags(event)!.tierId, c: readFactTags(event)!.counter, authored: event.pubkey === device.pubkey, storedAt: 1800000000 })) },
  meta: await sealedMeta(keys, { [META.anchor]: source.fx.people.mum.pubkey, [META.familyId]: source.fx.familyId,
    [META.records]: JSON.stringify(source.fx.recordEvents.map(wireJson)),
    [META.counter]: String(Math.max(0, ...source.events.filter(event => event.pubkey === device.pubkey).map(event => readFactTags(event)!.counter))) }) });
const core = await openFathom({ store, keyStore: keys, locks, device, person, signer: fakeSigner({key: source.fx.people.mum.key, clock}), rng: insecureSeededRng('camera-browser-source'), clock });
const sourceDialogue = createDeviceSetupSource(core, clock);
const issuedResult = await sourceDialogue.start();
if (issuedResult.kind !== 'issued') throw new Error('actual source refused: ' + JSON.stringify(issuedResult));
const issued = issuedResult;
let finishTransfer: ((bound: KnownDeviceSetupSourceBound) => Promise<void>) | null = null;
const sourceScreen = mount(DeviceSetupSource, { target: document.querySelector('#source-screen')!, props: { clock,
  controller: sourceDialogue,
  timers: { schedule(ms: number, fn: () => void) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } },
  onbound: async (bound: KnownDeviceSetupSourceBound) => { if (!finishTransfer) throw Error('source transfer handler not ready'); await finishTransfer(bound); },
} });
await tick(); report.sourceQrRendered = document.querySelector('#source-screen svg path')?.getAttribute('d') === sourceDialogue.state.qr?.path;
const matrix = create(compactDeviceSetupQr(issued.qr), { errorCorrectionLevel: 'M' }).modules;
const surface = document.querySelector('canvas')!, ctx = surface.getContext('2d')!;
const edge = (matrix.size + 8) * 5; surface.width = edge; surface.height = edge;
const mode = new URL(location.href).searchParams.get('mode'), cancelMode = mode === 'cancel', resumeMode = mode === 'resume';
ctx.fillStyle = 'white'; ctx.fillRect(0, 0, edge, edge); ctx.fillStyle = 'black';
for (let y = 0; y < matrix.size; y++) for (let x = 0; x < matrix.size; x++) if (!cancelMode && matrix.get(y, x)) ctx.fillRect((x + 4) * 5, (y + 4) * 5, 5, 5);
let stream: MediaStream | null = null, acquisitions = 0; let pulse: ReturnType<typeof setInterval>;
Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async (constraints: MediaStreamConstraints) => {
  acquisitions++; report.constraints = constraints;
  stream = surface.captureStream(30); pulse = setInterval(() => { ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 1, 1); }, 50); return stream;
} });
report.qrBytes = new TextEncoder().encode(issued.qr).length;

const stores = new Map<string, ReturnType<typeof profileKeyStore>>(), grace = idbGraceSlots(indexedDB), rng = insecureSeededRng('browser-camera-target');
const keyStoreFor = (profileId: string) => {
  let keys = stores.get(profileId);
  if (!keys) { keys = profileKeyStore({ idb: indexedDB, profileId, strings: localStorage, grace, locks, rp: { rpId: location.hostname, rpName: 'Fathom' } }); stores.set(profileId, keys); }
  return keys;
};
let db: Awaited<ReturnType<typeof openBrowserDeviceDb>> | null = null;
const coldStores = new Map<string, ReturnType<typeof profileKeyStore>>();
const coldKeyStoreFor = (profileId: string) => {
 let keys = coldStores.get(profileId);
 if (!keys) { keys = profileKeyStore({ idb: indexedDB, profileId, strings: localStorage, grace, locks, rp: { rpId: location.hostname, rpName: 'Fathom' } }); coldStores.set(profileId, keys); }
 return keys;
};
let continuation: ReturnType<typeof createDeviceSetupTargetContinuation> | null = null, targetKeys = keyStoreFor;
report.pairings = 0; report.reconnections = 0;
const identity = Object.assign(fakeSigner({ key: source.fx.people.mum.key, clock }), { close() {} });
const controller = createDeviceSetupCameraTarget(async () => {
  report.cameraDrainedBeforePorts = video.srcObject === null && (stream! as MediaStream).getTracks().every(track => track.readyState === 'ended');
  db = await openBrowserDeviceDb();
  const native = deviceSetupTargetPorts({ db, locks, rng, clock, factory: indexedDB, origin: location.origin, keyStoreFor });
  // Test Signet provider: actual identity cryptography; production uses the fixed
  // owned browser Signet adapter. All profile/key/Store ports below stay native.
  return { ...native, async pairSigner(args) {
    report.pairings = (report.pairings as number) + 1; args.onUri('nostrconnect://' + args.client.pubkey + '?relay=wss%3A%2F%2Frelay.primal.net');
    return { signer: identity, bunkerUri: 'bunker://' + person + '?relay=wss%3A%2F%2Frelay.primal.net' };
  } };
});
const timers = { schedule(ms: number, fn: () => void) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } };
const targetScreen = mount(DeviceSetupTarget, { target: document.querySelector('#target-screen')!, props: {
  entry: { kind: 'camera', controller }, clock, timers, onresult: targetResult, onerror: targetFailure,
} });
let targetScreenMounted = true, coldScreen: ReturnType<typeof mount> | null = null;
await tick();
const video = document.querySelector('video')!;
report.videoEvents = [];
for (const name of ['loadedmetadata', 'loadeddata', 'playing', 'pause', 'error']) video.addEventListener(name, () => {
  (report.videoEvents as string[]).push(name);
  if (name === 'playing') { report.frameWidth = video.videoWidth; report.frameHeight = video.videoHeight; }
});
report.phase = 'ready';
async function cleanup() {
  clearInterval(pulse); await controller.close(); if (continuation) await continuation.close();
  await sourceDialogue.close(); await unmount(sourceScreen);
  if (targetScreenMounted) { targetScreenMounted = false; await unmount(targetScreen); }
  if (coldScreen) { await unmount(coldScreen); coldScreen = null; }
  for (const keys of [...stores.values(), ...coldStores.values()]) keys.lock();
  if (db) await db.close(); await core.close(); await store.close();
}
function cameraReport() {
  report.previewDetached = video.srcObject === null;
  report.tracks = (stream?.getTracks() ?? []).map(track => ({ kind: track.kind, readyState: track.readyState }));
  report.acquisitions = acquisitions;
}
async function targetResult(initialized: DeviceSetupTargetInitResult) {
  try {
    cameraReport();
    if (initialized.kind !== 'pending' || initialized.hello !== 'staged' || !db) throw Error('native target initialization did not stage original hello');
    const row = (await db.profile(initialized.profile))!;
    report.pendingGate = row.deviceSetup === initialized.reservation;
    let hello = '';
    await keyStoreFor(row.id).withExistingDeviceSetupReadKey(async keys => {
      const raw = await keys.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY); if (!raw) throw Error('native target bootstrap missing');
      try { const bootstrap = JSON.parse(fromUtf8(raw)); hello = bootstrap.wire; report.exactQr = bootstrap.qr === issued.qr; } finally { raw.fill(0); }
    }, () => {});
    const candidate = await sourceDialogue.receive(hello);
    if (candidate.kind !== 'candidate') throw Error('actual source did not accept exact target hello');
    const initialDialogue = controller.state.dialogue; if (!initialDialogue) throw Error('kernel dialogue not published');
    let words = initialDialogue.words; report.wordsFromKernel = true;
    if (resumeMode) {
      await controller.close();
      targetScreenMounted = false; await unmount(targetScreen);
      continuation = createDeviceSetupTargetContinuation(async () => {
        const native = deviceSetupTargetResumePorts({ db: db!, locks, rng, clock, factory: indexedDB, keyStoreFor: coldKeyStoreFor });
        return { ...native, async connectSigner() {
          report.reconnections = (report.reconnections as number) + 1;
          return Object.assign(fakeSigner({ key: source.fx.people.mum.key, clock }), { close() {} });
        } };
      });
      let resumedResult!: (result: DeviceSetupTargetInitResult) => void, resumeError!: (error: unknown) => void;
      const resumeDone = new Promise<DeviceSetupTargetInitResult>((yes, no) => { resumedResult = yes; resumeError = no; });
      coldScreen = mount(DeviceSetupTarget, { target: document.querySelector('#target-screen')!, props: {
        entry: { kind: 'continue', controller: continuation, profile: row.id, reservation: initialized.reservation }, clock, timers,
        onresult: (result: DeviceSetupTargetInitResult) => resumedResult(result), onerror: (error: unknown) => resumeError(error),
      } });
      await tick(); report.phase = 'awaiting-cold-continuation';
      const resumed = await resumeDone;
      const coldDialogue = continuation.state.dialogue;
      if (resumed.kind !== 'pending' || resumed.held !== null || !coldDialogue) throw Error('cold dialogue not reconstructed');
      report.coldWordsMatch = coldDialogue.words.join(' ') === words.join(' ');
      report.coldContextMatch = coldDialogue.profile === row.id && coldDialogue.reservation === initialized.reservation && coldDialogue.device === row.device;
      let savedHello = '';
      await coldKeyStoreFor(row.id).withExistingDeviceSetupReadKey(async keys => {
        const raw = await keys.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY); if (!raw) throw Error('cold protected bootstrap missing');
        try { const saved = JSON.parse(fromUtf8(raw)); savedHello = saved.wire; report.coldQrMatch = saved.qr === issued.qr; }
        finally { raw.fill(0); }
      }, () => {});
      report.coldHelloUnchanged = savedHello === hello;
      report.noCameraOnResume = acquisitions === 1;
      words = coldDialogue.words; targetKeys = coldKeyStoreFor;
    }
    const sourceWords = sourceDialogue.state.words;
    if (!sourceWords || sourceWords.join(' ') !== candidate.words.join(' ')) throw Error('source controller did not publish the actual candidate words');
    report.sourceWordsFromController = true; await tick();
    await tick();
    report.targetWordsRendered = document.querySelector('#target-words')?.textContent === words.join(' ');
    report.wordsMatch = words.join(' ') === candidate.words.join(' '); report.wordCount = words.length; report.sourceBoundBeforeConfirmation = core.snapshot()!.ledger.devices.has(row.device);
    report.phase = 'awaiting-confirmation';
    finishTransfer = async bound => {
      report.phase = 'transferring';
      let targetStore: Awaited<ReturnType<typeof openIdbStore>> | null = null;
      const scope = new OpeningScope();
      let terminal = 'failed';
      try {
        if (bound.kind !== 'bound' || sourceDialogue.state.bound !== bound) throw Error('source confirmation did not bind exact candidate');
        report.sourceKnownBindingAfterRevocation = issued.signal.aborted && sourceDialogue.state.bound.fact === bound.fact;
        const staged = await core.stageDeviceSetupSource(bound.fact, { maxWraps: 32 });
        if (staged.kind !== 'staged' || staged.pending !== 0) throw Error('source transfer not fully staged');
        const incoming = (await store.events()).filter(event => event.kind === 4460 || event.kind === 1059 && verifySignedEvent(parseWire(event.wire))!.tags.some(tag => tag[0] === 'p' && tag[1] === row.device));
        targetStore = await openIdbStore({ factory: indexedDB, devicePubkey: row.device });
        await targetStore.commit({ events: { put: incoming.map(event => ({ ...event, authored: false, imported: true })) } });
        // Actual installed Signet SDK + actual nostr-tools pool, with only its
        // public WebSocket seam replaced by the controlled in-page peer. No
        // native or external socket may be constructed by this witness.
        globalThis.WebSocket = class { constructor() { throw Error('unexpected native SDK socket'); } } as unknown as typeof WebSocket;
        useWebSocketImplementation(ControlledSignetSocket as unknown as typeof WebSocket);
        ControlledSignetSocket.configure(source.fx.people.mum.key.secretKey);
        report.phaseSdkRequests = 0; report.phaseSdkWritersHeld = true;
        ControlledSignetSocket.observe = async () => {
          const held = (await navigator.locks.query()).held ?? [];
          const expected = [writerLockName(row.device), 'fathom-write-' + dbName(row.device)];
          report.phaseSdkRequests = (report.phaseSdkRequests as number) + 1;
          if (!expected.every(name => held.some(lock => lock.name === name))) report.phaseSdkWritersHeld = false;
        };
        const control = { scope, check() {} }, deps = { db: db!, locks, rng, factory: indexedDB, keyStoreFor: targetKeys };
        await prepareDeviceSetupTargetInstallationWithSigner(deviceSetupTargetPreparePorts(deps), row.id, initialized.reservation, source.fx.recordEvents.map(wireJson), control);
        await installDeviceSetupTargetRootsWithSigner(deviceSetupTargetInstallPorts(deps), row.id, initialized.reservation, control);
        await completeDeviceSetupTargetWithSigner(deviceSetupTargetCompletePorts(deps), row.id, initialized.reservation, control);
        report.gateUntilRetirement = (await db!.profile(row.id))!.deviceSetup === initialized.reservation;
        await retireDeviceSetupTargetWithSigner(deviceSetupTargetRetirePorts(deps), row.id, initialized.reservation, control);
        report.phaseSdkConnections = ControlledSignetSocket.requests.filter(request => request.method === 'connect').length;
        report.phaseSdkClosed = ControlledSignetSocket.all.every(socket => socket.readyState === 3);
        report.phaseSdkPeerErrors = [...ControlledSignetSocket.observerErrors];
        report.reservationRetired = !Object.hasOwn((await db!.profile(row.id))!, 'deviceSetup');
        const keys = targetKeys(row.id); await keys.unlockGrace(); const actualDevice = await readDeviceKey(keys); if (!actualDevice) throw Error('ordinary target device missing');
        try {
          const ordinary = await openFathom({ store: targetStore, keyStore: keys, locks, device: actualDevice, person: row.person, signer: null, rng, clock });
          try { report.ordinaryReady = ordinary.snapshot()!.ledger.devices.get(row.device)?.bindingFactId === bound.fact && ordinary.snapshot()!.records.at(-1)!.familyId === source.fx.familyId; }
          finally { await ordinary.close(); }
        } finally { actualDevice.secretKey.fill(0); keys.lock(); }
        terminal = 'complete';
      } catch (error) { report.error = String(error); }
      finally { scope.cancel(); if (targetStore) await targetStore.close(); await cleanup(); report.phase = terminal; }
    };
  } catch (error) {
    await targetFailure(error);
  }
}
async function targetFailure(error: unknown) {
  cameraReport(); report.error = String(error);
  const terminal = cancelMode && error instanceof Error && error.name === 'AbortError' ? 'cancelled' : 'failed';
  await cleanup(); report.phase = terminal;
}
