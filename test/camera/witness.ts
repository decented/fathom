import { scenario } from '../fixtures/scenario';
import { sealedMeta } from '../sealed-meta';
import { fromHex, utf8 } from '../../src/lib/core/bytes';
import { readFactTags } from '../../src/lib/core/events/fact-event';
import { wireJson } from '../../src/lib/core/events/wire';
import { rootKeyName, rootsIndexName } from '../../src/lib/core/keys/keyring';
import { rootFingerprint } from '../../src/lib/core/keys/vault';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../../src/lib/core/ports';
import { openFathom } from '../../src/lib/core/session';
import { META } from '../../src/lib/core/store/store';
import { openIdbStore } from '../../src/lib/platform/idb/idb-store';
import { captureDeviceSetupCamera, consumeDeviceSetupCameraScan } from '../../src/lib/platform/browser/device-setup-camera';
import { compactDeviceSetupQr } from '../../src/lib/core/sync/device-setup-qr';
import { create } from 'qrcode';

const report: Record<string, unknown> = { phase: 'initializing', violations: [] };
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
const core = await openFathom({ store, keyStore: keys, locks: inProcessLocks(), device, person, signer: null, rng: insecureSeededRng('camera-browser-source'), clock: { nowSeconds: () => 1800000000 } });
const issued = await core.issueDeviceSetupSource();
if (issued.kind !== 'issued') throw new Error('actual source refused: ' + JSON.stringify(issued));
const matrix = create(compactDeviceSetupQr(issued.qr), { errorCorrectionLevel: 'M' }).modules;
const surface = document.querySelector('canvas')!, ctx = surface.getContext('2d')!;
const edge = (matrix.size + 8) * 5; surface.width = edge; surface.height = edge;
const cancelMode = new URL(location.href).searchParams.get('mode') === 'cancel';
ctx.fillStyle = 'white'; ctx.fillRect(0, 0, edge, edge); ctx.fillStyle = 'black';
for (let y = 0; y < matrix.size; y++) for (let x = 0; x < matrix.size; x++) if (!cancelMode && matrix.get(y, x)) ctx.fillRect((x + 4) * 5, (y + 4) * 5, 5, 5);
let stream: MediaStream | null = null, acquisitions = 0; let pulse: ReturnType<typeof setInterval>;
Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async (constraints: MediaStreamConstraints) => {
  acquisitions++; report.constraints = constraints;
  stream = surface.captureStream(30); pulse = setInterval(() => { ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 1, 1); }, 50); return stream;
} });
report.phase = 'ready'; report.qrBytes = new TextEncoder().encode(issued.qr).length;
const button = document.querySelector('button')!, video = document.querySelector('video')!;
report.videoEvents = [];
for (const name of ['loadedmetadata', 'loadeddata', 'playing', 'pause', 'error']) video.addEventListener(name, () => {
  (report.videoEvents as string[]).push(name);
  if (name === 'playing') { report.frameWidth = video.videoWidth; report.frameHeight = video.videoHeight; }
});
const abort = new AbortController();
document.querySelector('#cancel')!.addEventListener('click', () => abort.abort());
button.addEventListener('click', async () => {
  report.phase = 'capturing';
  let phase = 'failed';
  try {
    const scan = await captureDeviceSetupCamera({ video, signal: abort.signal });
    const parsed = consumeDeviceSetupCameraScan(scan);
    report.exactQr = JSON.stringify(parsed) === issued.qr;
    report.actualSource = parsed.device === device.pubkey && parsed.person === person && parsed.head === core.snapshot()!.ledger.record.eventId;
    phase = 'complete';
  } catch (error) {
    report.error = String(error);
    if (cancelMode && error instanceof Error && error.name === 'AbortError') phase = 'cancelled';
  } finally {
    report.previewDetached = video.srcObject === null;
    report.tracks = (stream! as MediaStream).getTracks().map(track => ({ kind: track.kind, readyState: track.readyState }));
    report.acquisitions = acquisitions;
    clearInterval(pulse); await core.close(); await store.close(); report.phase = phase;
  }
});
