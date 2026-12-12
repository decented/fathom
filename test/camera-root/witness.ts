import { familyFact } from '../../src/lib/app/records';
import { devicesToList } from '../../src/lib/app/list-device';
import { familyHost } from '../../src/lib/ui/settings/family-host.svelte';
import { browserSetupHistory } from '../fixtures/device-setup-browser-history';
import { retargetInputHost, pendingTargetInput, feedTargetInput, retireTargetInput, targetInputTransportState } from './input-transport';
import { retargetSourceHost, pendingSourceInput, retireSourceInput, sourceTransportState } from './source-transport';
import type { createDeviceSetupSourceDelivery } from '../../src/lib/ui/setup/device-setup-source-delivery.svelte';
import { retargetHelloHost,pendingHelloInput,retireHelloInput,helloTransportState } from './hello-transport';
import { parseFamilyRecord } from '../../src/lib/core/family/record';
import { page } from '$app/state';
import { mount, tick } from 'svelte';
import Host from './Host.svelte';
import { goto } from './navigation';
import { shell } from '../../src/lib/ui/shell/shell.svelte';
import { scenario } from '../fixtures/scenario';
import { sealedMeta } from '../sealed-meta';
import { utf8, fromHex } from '../../src/lib/core/bytes';
import { readFactTags } from '../../src/lib/core/events/fact-event';
import { verifySignedEvent } from '../../src/lib/core/events/event';
import { parseWire, wireJson } from '../../src/lib/core/events/wire';
import { rootKeyName, rootsIndexName } from '../../src/lib/core/keys/keyring';
import { rootFingerprint } from '../../src/lib/core/keys/vault';
import { insecureSeededRng } from '../../src/lib/core/ports';
import { META, dbName } from '../../src/lib/core/store/store';
import { startSessionPairing, writeDeviceKey, writeSignerUri, writerLockName } from '../../src/lib/app/key-names';
import { createProfile } from '../../src/lib/app/profiles';
import { openBrowserDeviceDb } from '../../src/lib/platform/browser/device-db';
import { profileKeyStore } from '../../src/lib/platform/browser/keystore';
import { idbGraceSlots } from '../../src/lib/platform/browser/keystore-storage';
import { webLocks } from '../../src/lib/platform/browser/locks';
import { openIdbStore } from '../../src/lib/platform/idb/idb-store';
import { checkDeviceSetupSignerRetirement } from '../../src/lib/platform/browser/device-setup-signer-retirement';
import { retireOrdinarySignerConnections } from '../../src/lib/platform/browser/signer';
import { ControlledSignetSocket } from '../fixtures/signet-sdk-transport';
import { RootSignetSocket } from './peer';
import { useWebSocketImplementation } from 'nostr-tools/pool';
import type { Fathom } from '../../src/lib/core/session';

// Only clocks, navigation and the documented SDK WebSocket seam are controlled.
// Actual production root, controllers, layout and all native storage/locks run.
Date.now = () => 1_800_000_000_000 + (new URL(location.href).searchParams.get('clock') === 'expired' ? 700_000 : 0);
let directoryOnline = false;
Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => directoryOnline });
globalThis.WebSocket = class { constructor() { throw Error('unexpected native SDK socket'); } } as unknown as typeof WebSocket;
useWebSocketImplementation(RootSignetSocket as unknown as typeof WebSocket);
const fixture = scenario(); fixture.standardFamily();
if (new URL(location.href).searchParams.get('mode') === 'directory' && new URL(location.href).searchParams.get('role') === 'source') for (const record of fixture.fx.recordEvents) fixture.fact('mumPhone', 'mum', 'family', familyFact(record).content);
const historySeed = new URL(location.href).searchParams.get('mode') === 'history' && new URL(location.href).searchParams.get('role') === 'source' ? browserSetupHistory(fixture) : null;
// A real signed history larger than one32-envelope pass exercises the actual
// native source UI's explicit continuation. Both contexts build the same chain.
if (new URL(location.href).searchParams.get('mode') === 'complete') {
  const original = fixture.fx.recordEvent, body = JSON.parse(original.content) as Record<string, unknown>;
  for (let version = 3; version <= 34; version++) {
    const event = fixture.fx.signAs('mum', { kind: 4464, created_at: original.created_at + version, tags: [], content: JSON.stringify({ ...body, version }) });
    const record = parseFamilyRecord(event); if (!record) throw Error('invalid extended fixture record');
    fixture.fx.recordEvents.push(event); fixture.fx.records.push(record); fixture.fx.recordEvent = event; fixture.fx.record = record;
  }
}
ControlledSignetSocket.configure(fixture.fx.people.mum.key.secretKey);
const locks = webLocks(navigator.locks), grace = idbGraceSlots(indexedDB), clock = { nowSeconds: () => Math.floor(Date.now() / 1000) };
const role = new URL(location.href).searchParams.get('role');
const report: Record<string, unknown> = { phase: 'initializing', violations: [], role, sdkStage: 'pair', sdkOwners: [], pageLoad: crypto.randomUUID() };
ControlledSignetSocket.observe = async request => {
  const stage = shell.setupMode === 'ordinary' ? 'ordinary' : report.sdkStage;
  const held = (await navigator.locks.query()).held ?? [];
  const kind = new URL(location.href).searchParams.get('mode') === 'directory' && request.method === 'sign_event' ? (JSON.parse(request.params[0]!) as { kind: number }).kind : null;
  const names = held.map(lock => lock.name);
  // A look at the page's locks cannot say who holds them: in a live session a sync round's write holds the same name for a moment. This request's answer waits here,
  // so a writer that asked for it inside its lock never lets go, and the lock is not granted; a writer that merely overlaps it finishes and is.
  const unreleased: string[] = [];
  if (kind !== null) for (const name of names) if (name?.startsWith('fathom-write-') || name?.startsWith('fathom-keystore-')) {
    try { await navigator.locks.request(name, { signal: AbortSignal.timeout(5000) }, () => {}); } catch { unreleased.push(name); }
  }
  (report.sdkOwners as unknown[]).push({ stage, method: request.method, names, unreleased, ...(kind !== null ? { kind } : {}) });
};
document.addEventListener('securitypolicyviolation', event => (report.violations as unknown[]).push({ directive: event.violatedDirective, blocked: event.blockedURI }));
let sourceProfile: string | null = null, sourceCore: Fathom | null = null, lastHelloTransferOutcome: unknown = null;
let capturedTarget: Extract<NonNullable<typeof shell.privateSetup>, { kind: 'camera' | 'pending' }>['value'] | null = null;
let capturedDelivery: ReturnType<typeof createDeviceSetupSourceDelivery> | null = null;
function keys(profileId: string) { return profileKeyStore({ idb: indexedDB, profileId, strings: localStorage, grace, locks, rp: { rpId: location.hostname, rpName: 'Fathom' } }); }
if (role === 'source') {
  const db = await openBrowserDeviceDb(), device = fixture.fx.devices.mumPhone;
  const rows = await db.profiles(), existing = rows.find(row => row.device === device.pubkey && row.person === fixture.fx.people.mum.pubkey);
  if (existing) {
    if (rows.length !== 1) throw Error('source reload must retain exactly the original profile');
    sourceProfile = existing.id; report.sourceSeeded = false;
  } else {
    if (rows.length !== 0) throw Error('foreign source profile cannot be reseeded');
    const row = await createProfile(db, { clock, rng: insecureSeededRng('root-native-source-row') }, { person: fixture.fx.people.mum.pubkey, device: device.pubkey, role: 'adult', name: 'Source person', colour: 'blue' }); sourceProfile = row.id;
    const key = keys(row.id); await key.unlockGrace(); await writeDeviceKey(key, device);
    if (new URL(location.href).searchParams.get('mode') === 'directory') { (await startSessionPairing(key, insecureSeededRng('root-native-source-session'))).secretKey.fill(0); await writeSignerUri(key, 'bunker://' + fixture.fx.people.mum.pubkey + '?relay=wss%3A%2F%2Frelay.primal.net'); }
    for (const vault of Object.values(fixture.fx.vaults)) {
      const fp = rootFingerprint(vault.root), raw = fromHex(vault.root, 32); try { await key.put(rootKeyName(vault.vaultId, fp), raw); } finally { raw.fill(0); }
      const fingerprints = historySeed?.vault === vault.vaultId ? [fp, historySeed.fp].sort() : [fp];
      const index = utf8(JSON.stringify(fingerprints)); try { await key.put(rootsIndexName(vault.vaultId), index); } finally { index.fill(0); }
    }
    if (historySeed) { const raw = fromHex(historySeed.raw, 32); try { await key.put(rootKeyName(historySeed.vault, historySeed.fp), raw); } finally { raw.fill(0); } }
    const store = await openIdbStore({ factory: indexedDB, devicePubkey: device.pubkey });
    await store.commit({ events: { put: fixture.events.map(event => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
      v: readFactTags(event)!.tierId, c: readFactTags(event)!.counter, authored: event.pubkey === device.pubkey, storedAt: clock.nowSeconds() })) },
      meta: await sealedMeta(key, { [META.anchor]: fixture.fx.people.mum.pubkey, [META.familyId]: fixture.fx.familyId, [META.records]: JSON.stringify(fixture.fx.recordEvents.map(wireJson)),
        [META.counter]: String(Math.max(0, ...fixture.events.filter(event => event.pubkey === device.pubkey).map(event => readFactTags(event)!.counter))) }) });
    await store.close(); key.lock();
    report.sourceSeeded = true;
  }
  await db.close();
}
const surface = document.querySelector('canvas')!, drawing = surface.getContext('2d')!; surface.width = surface.height = 512;
drawing.fillStyle = 'white'; drawing.fillRect(0, 0, surface.width, surface.height);
let stream: MediaStream | null = null, pulse: ReturnType<typeof setInterval> | null = null, acquisitions = 0;
Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async (constraints: MediaStreamConstraints) => {
  acquisitions++; report.constraints = constraints; stream = surface.captureStream(30);
  pulse = setInterval(() => { drawing.fillStyle = 'white'; drawing.fillRect(0, 0, 1, 1); }, 50); return stream;
} });
document.addEventListener('click', event => {
  const anchor = (event.target as Element | null)?.closest('a'); if (!anchor || anchor.target || !anchor.href.startsWith(location.origin + '/')) return;
  const href = anchor.getAttribute('href'); if (!href || href.startsWith('#')) return; event.preventDefault(); void goto(href);
});
mount(Host, { target: document.querySelector('#app')! });
async function targetReference() {
  const rows = await shell.db!.profiles(), row = rows.find(value => Object.hasOwn(value, 'deviceSetup'));
  if (!row || typeof row.deviceSetup !== 'string' || !/^[0-9a-f]{32}$/.test(row.deviceSetup)) throw Error('no exact actual target'); return row;
}
const sourceHandoffs: unknown[] = [];
let sourceHandoffActual: Promise<void> | null = null;
const actualSourceHandoff = shell.transferDeviceSetupSource.bind(shell), actualSourceStage = shell.stageDeviceSetupSource.bind(shell);
// The source carries on by itself after the words match (02 §3). A witness holds the steps after the first preparation here, at the screen's own calls, to look at the
// durable prepared state, or to go back or reload there, as it did between presses when each step had a button. A held step of an owner that has since left never runs.
let sourceHold: Promise<void> | null = null, releaseSourceHold = (): void => {}, sourceStages = 0;
shell.stageDeviceSetupSource = entry => {
  const hold = sourceStages++ > 0 ? sourceHold : null;
  return hold ? hold.then(() => actualSourceStage(entry)) : actualSourceStage(entry);
};
shell.transferDeviceSetupSource = entry => {
  if (sourceHold) { const actual = sourceHold.then(() => { if (shell.privateSetup?.entry === entry) return shell.transferDeviceSetupSource(entry); }); return actual; }
  const owner = shell.privateSetup, finishing = Reflect.get(shell, 'finishingSetup') as { entry?: unknown } | null;
  sourceHandoffs.push({ owner: owner?.kind, exactEntry: owner?.entry === entry, ready: !!owner?.value, finishing: !!finishing, finishingExact: finishing?.entry === entry, generation: Reflect.get(shell, 'generation'), updatedElsewhere: shell.updatedElsewhere, entryAborted: entry.signal.aborted });
  const actual = actualSourceHandoff(entry); sourceHandoffActual = actual; return actual;
};
const witness = {
  report,
  directoryReconnect() { if (role !== 'source' || new URL(location.href).searchParams.get('mode') !== 'directory') throw Error('not a directory source fixture'); directoryOnline = true; window.dispatchEvent(new Event('online')); },
  listDeviceQuestions() { return familyHost.queue.flatMap(item => item.request.kind === 'list-device' ? [{ person: item.request.person, device: item.request.device, name: item.request.name }] : []); },
  async directoryState() {
    const session = shell.snap.session; if (shell.setupMode !== 'ordinary' || !session) throw Error('no actual ordinary directory session'); await session.ready(); const snapshot = session.fathom().snapshot(); if (!snapshot) throw Error('no actual directory snapshot'); const record = snapshot.records.at(-1)!;
    return { profile: session.profile.id, person: session.profile.person, version: record.version, head: record.eventId, manager: record.managing, online: navigator.onLine, listable: devicesToList(snapshot, record), familyResumed: (Reflect.get(familyHost, 'resumed') as WeakSet<object>).has(session), familyPortsPresent: Reflect.get(familyHost, 'ports') !== null, sessionState: shell.snap.sessionState, devices: Object.fromEntries(Object.entries(record.devices).map(([person, devices]) => [person, [...devices]])), requests: ControlledSignetSocket.requests.map(request => ({ method: request.method, params: [...request.params] })), sdkOwners: report.sdkOwners };
  },
  async ordinarySettled() { const session = shell.snap.session; if (shell.setupMode !== 'ordinary' || !session) throw Error('no actual ordinary pending owner'); await session.settled(); },
  historyReference() { if (!historySeed) throw Error('not a historical source'); return historySeed.reference; },
  async ordinaryHistory(reference: { id: string; tier: string; epoch: string }) {
    const session = shell.snap.session; if (shell.setupMode !== 'ordinary' || !session) throw Error('no actual ordinary session'); await session.ready();
    const core = session.fathom(), snapshot = core.snapshot(); if (!snapshot) throw Error('no actual ordinary snapshot'); const fact = snapshot.ledger.facts.get(reference.id);
    return { profile: session.profile.id, readable: core.canReadEpoch(reference.tier, reference.epoch), accepted: snapshot.model.acceptedFactIds.has(reference.id), text: fact?.content.set?.text ?? null, epoch: fact?.epochId ?? null };
  },
  /** The note's ciphertext as catch-up would bring it: the setup data carries only what the install needs (02 §3), and this witness has no relays. */
  async ordinaryHistoryCatchUp(reference: { event: unknown }) {
    const session = shell.snap.session; if (shell.setupMode !== 'ordinary' || !session) throw Error('no actual ordinary session'); await session.ready();
    await session.fathom().receive([reference.event]);
  },
  async ordinaryHistoryWrite() {
    const session = shell.snap.session; if (shell.setupMode !== 'ordinary' || !session) throw Error('no actual ordinary writer'); await session.ready(); const core = session.fathom();
    const result = await core.save({ vaultOwner: core.person, tierName: 'private', content: { type: 'entry', item: '96'.repeat(16), op: 'create', set: { date: '2026-10-20', mode: 'write', text: 'current root after cold camera setup' } } });
    if (!result.ok) return result;
    return { ok: result.ok, epoch: core.snapshot()?.ledger.facts.get(result.event.id)?.epochId ?? null };
  },
  async sourceReady() { const session = shell.snap.session; if (session) { await session.ready(); sourceCore ??= session.fathom(); } return shell.snap.screen === 'open'; },
  async setPixels(data: string) {
    const image = new Image(); image.src = data; await image.decode(); surface.width = image.naturalWidth * 2; surface.height = image.naturalHeight * 2;
    drawing.imageSmoothingEnabled = false; drawing.fillStyle = 'white'; drawing.fillRect(0, 0, surface.width, surface.height); drawing.drawImage(image, 0, 0, surface.width, surface.height);
  },
  uri() { const owner = shell.privateSetup; return owner?.kind === 'camera' ? owner.value?.state.uri : owner?.kind === 'pending' ? owner.value?.initialState?.uri : null; },
  approve() { const uri = this.uri(); if (!uri) throw Error('actual SDK URI not shown'); RootSignetSocket.authorize(uri); },
  async hello() {
    const owner = shell.privateSetup, before = ControlledSignetSocket.requests.length;
    if (!owner?.value || owner.kind !== 'camera' && owner.kind !== 'pending') throw Error('no actual target hello controller');
    const result = owner.kind === 'camera' ? await owner.value.hello() : await (async () => {
      const row = await targetReference(); return owner.value!.hello({ profile: row.id, reservation: row.deviceSetup! });
    })();
    if (result.kind !== 'hello') throw Error('actual target hello held');
    if (Object.keys(result).sort().join(',') !== 'device,kind,profile,relays,reservation,source,wire' || !Object.isFrozen(result.relays)) throw Error('unexpected hello authority');
    if (ControlledSignetSocket.requests.length !== before) throw Error('hello connected a signer');
    report.helloRead = { controller: owner.kind, nativeRead: true, sdkRequests: 0 };
    return result;
  },
  holdSourceSteps() { sourceHold = new Promise(open => { releaseSourceHold = open; }); sourceStages = 0; },
  releaseSourceSteps() { sourceHold = null; releaseSourceHold(); },
  async sourceHandoffSettled(sequence: number) {
    for (let tries = 0; tries < 300 && sourceHandoffs.length < sequence; tries++) await new Promise(next => setTimeout(next, 50));
    if (sourceHandoffs.length !== sequence || !sourceHandoffActual) return { entered: false, owner: shell.privateSetup?.kind };
    await sourceHandoffActual; return { entered: true, owner: shell.privateSetup?.kind, failed: shell.privateSetup?.failed };
  },
  retargetSourceHost() { retargetSourceHost(); },
  pendingSourceInput() { return pendingSourceInput(); },
  retireSourceInput(id?: number) { retireSourceInput(id); },
  sourceWriterNames() { if (!sourceProfile) throw Error('not an actual source'); return [writerLockName(fixture.fx.devices.mumPhone.pubkey), 'fathom-write-' + dbName(fixture.fx.devices.mumPhone.pubkey), 'fathom-keystore-' + sourceProfile, 'fathom-keystore-io-' + sourceProfile]; },
  captureSourceDelivery() { const owner = shell.privateSetup; if (owner?.kind !== 'source-transfer' || !owner.value) throw Error('no actual mounted source delivery'); capturedDelivery = owner.value; },
  sourceDeliveryState() { const state = capturedDelivery?.state; return state && { phase: state.phase, result: state.result, known: state.known, error: state.error && { known: (state.error as { known?: unknown }).known ?? null, cause: (state.error as { cause?: { name?: string } }).cause?.name ?? null } }; },
  retargetHelloHost() { retargetHelloHost(); },
  pendingHelloInput() { return pendingHelloInput(); },
  retireHelloInput(id?: number) { retireHelloInput(id); },
  async helloWriterNames() { const row = await targetReference(); return [writerLockName(row.device),'fathom-write-' + dbName(row.device),'fathom-keystore-' + row.id,'fathom-keystore-io-' + row.id]; },
  helloTransferOutcome() { return lastHelloTransferOutcome; },
  async transferHello() {
    lastHelloTransferOutcome = null;
    const actual = Promise.resolve().then(async () => {
      const owner = shell.privateSetup; if (!owner?.value || owner.kind !== 'camera' && owner.kind !== 'pending') throw Error('no actual Root target transfer');
      if (owner.kind === 'camera') return owner.value.transferHello();
      const row = await targetReference(); return owner.value.transferHello({ profile: row.id,reservation: row.deviceSetup! });
    });
    return actual.then(value => { const result = { value }; lastHelloTransferOutcome = result; return result; },error => {
      const result = { error: { name: error instanceof Error ? error.name : null,known: error?.known ?? null,causeName: error?.cause?.name ?? null } }; lastHelloTransferOutcome = result; return result;
    });
  },
  async receive(wire: string) { const owner = shell.privateSetup; if (owner?.kind !== 'source' || !owner.value) throw Error('not in actual root source'); return owner.value.receive(wire); },
  async outgoing() {
    if (!sourceProfile) throw Error('not source');
    const store = await openIdbStore({ factory: indexedDB, devicePubkey: fixture.fx.devices.mumPhone.pubkey });
    try { return { events: await store.events(), queues: await store.outbox() }; } finally { await store.close(); }
  },
  retargetInputHost() { retargetInputHost(); },
  pendingTargetInput() { return pendingTargetInput(); },
  retireTargetInput(id?: number) { retireTargetInput(id); },
  captureTargetInput() { const owner = shell.privateSetup; if (!owner?.value || owner.kind !== 'camera' && owner.kind !== 'pending') throw Error('no actual mounted target'); capturedTarget = owner.value; },
  targetInitialState() { const owner = shell.privateSetup; return owner?.kind === 'pending' ? owner.value?.initialState : null; },
  targetInputState() { const state = capturedTarget?.state; return state && { phase: state.phase, input: state.input, error: state.error && { known: (state.error as { known?: unknown }).known ?? null, cause: (state.error as { cause?: { name?: string } }).cause?.name ?? null } }; },
  incoming(wires: readonly string[]) {
    report.injectedKinds = wires.reduce<Record<string, number>>((counts, wire) => { const event = verifySignedEvent(parseWire(wire))!; counts[event.kind] = (counts[event.kind] ?? 0) + 1; return counts; }, {});
    feedTargetInput(wires);
  },
  targetInputEvidence(wires: number, before: number, noWriterDuringInput: boolean) {
    const result = capturedTarget?.state.input?.result;
    if (result?.kind !== 'stored') throw Error('actual mounted target input did not store');
    report.collection = { received: result.received, noWriterDuringInput, inputOnly: true };
    report.ingress = { added: result.added, input: wires, directStoreWrites: false, sdkRequests: ControlledSignetSocket.requests.length - before };
    return { known: capturedTarget!.state.input!.known, result };
  },
  async packet() {
    const owner = shell.privateSetup; if (owner?.kind !== 'source' || !owner.value) throw Error('no actual source controller');
    return owner.value.packet();
  },
  phase() { report.sdkStage = 'phase'; },
  async state() {
    const owner = shell.privateSetup, rows = shell.db ? await shell.db.profiles() : [];
    let privateRetired = true; try { checkDeviceSetupSignerRetirement(); } catch { privateRetired = false; }
    const video = document.querySelector('video'); const pixels = drawing.getImageData(0, 0, surface.width, surface.height).data; let black = 0; for (let index = 0; index < pixels.length; index += 4) if (pixels[index]! < 64 && pixels[index + 3]! > 128) black++;
    return { pageLoad: report.pageLoad, sourceProfile, sourceSeeded: report.sourceSeeded, frame: { width: video?.videoWidth, height: video?.videoHeight, readyState: video?.readyState, time: video?.currentTime, paused: video?.paused, hidden: video?.hidden, display: video ? getComputedStyle(video).display : null, black, canvasWidth: surface.width, visibility: document.visibilityState }, virtualPath: page.url.pathname, screen: shell.snap.screen, mode: shell.setupMode, owner: owner?.kind, ownerFailed: owner?.failed, controllerPhase: owner?.value?.state.phase,
      sourceHandoffs: [...sourceHandoffs], sourceShellFinishing: !!Reflect.get(shell, 'finishingSetup'), sourceTransfer: sourceTransportState(), targetInput: targetInputTransportState(), helloTransfer: helloTransportState(), helloRead: report.helloRead, collection: report.collection, ingress: report.ingress, controllerError: owner?.value?.state.error instanceof Error ? { name: owner.value.state.error.name, message: owner.value.state.error.message, reason: (owner.value.state.error as Error & { reason?: string }).reason } : null, injectedKinds: report.injectedKinds, route: owner?.kind === 'pending' ? owner.value?.state.route : null, rows, acquisitions, constraints: report.constraints,
      tracks: stream?.getTracks().map(track => ({ kind: track.kind, state: track.readyState })) ?? [], previewDetached: !document.querySelector('video')?.srcObject,
      privateRetired, approvals: RootSignetSocket.approvals, requests: ControlledSignetSocket.requests.map(request => ({ method: request.method })), sdkOwners: report.sdkOwners,
      socketsClosed: ControlledSignetSocket.all.every(socket => socket.readyState === 3), peerErrors: ControlledSignetSocket.observerErrors,
      sourceCoreRetained: role === 'source' && shell.setupMode === 'ordinary' && shell.snap.session?.fathom() === sourceCore,
      sourceCoreReopened: role === 'source' && shell.setupMode === 'ordinary' && !!shell.snap.session && shell.snap.session.profile.id === sourceProfile && shell.snap.session.fathom() !== sourceCore,
      preparations: owner?.kind === 'source' ? owner.value?.state.preparations : null, selected: owner?.kind === 'source' ? owner.value?.state.selected : null, bound: owner?.kind === 'source' ? owner.value?.state.bound : null, staged: owner?.kind === 'source' ? owner.value?.state.staged : null, violations: report.violations };
  },
  async stop() { if (pulse) clearInterval(pulse); shell.stop(); await retireOrdinarySignerConnections(); },
};
(window as unknown as { rootWitness: typeof witness }).rootWitness = witness;
await tick(); report.phase = 'ready';
