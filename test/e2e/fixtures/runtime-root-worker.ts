import { sha256 } from '@noble/hashes/sha2.js';
import { scenario } from '../../fixtures/scenario';
import { sealedMeta } from '../../sealed-meta';
import { createApp } from '../../../src/lib/ui/shell/root';
import { createProfile } from '../../../src/lib/app/profiles';
import { writeDeviceKey } from '../../../src/lib/app/key-names';
import { fromHex, toHex, utf8, systemClock, readFactTags, wireJson } from '../../../src/lib/core';
import { rootKeyName, rootsIndexName } from '../../../src/lib/core/keys/keyring';
import { rootFingerprint } from '../../../src/lib/core/keys/vault';
import { insecureSeededRng } from '../../../src/lib/core/ports';
import { META, dbName } from '../../../src/lib/core/store/store';
import { openIdbStore } from '../../../src/lib/platform/idb/idb-store';
import { planOutbox } from '../../../src/lib/core/sync/outbox';
import type { RelayAuthResult } from '../../../src/lib/core/sync/device-auth';
import { mount, unmount } from 'svelte';
import RuntimeProductControls from './runtime-product-controls.svelte';

function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }

/** Browser-only witness. Actual Root, IndexedDB, Web Locks and fixed native
 * Worker adapter. The endpoint seeds a real signed record, not a transport seam. */
export async function createRuntimeRootWorkerFixture(endpoint: string, mediaOnly = false) {
  const s = scenario(); s.standardFamily();
  const app = await createApp(window, { liveSync: false, recordMediaConsent: false }), device = s.fx.devices.mumPhone, person = s.fx.people.mum.pubkey;
  const records = [...s.fx.recordEvents], media = location.origin;
  records.push(s.fx.signAs('mum', { kind: 4464, created_at: systemClock.nowSeconds(), tags: [], content: JSON.stringify({
    ...JSON.parse(records.at(-1)!.content), version: records.length + 1, storage: { mode: 2, relays: [endpoint], media: mediaOnly ? [media] : [] },
  }) }));
  const row = await createProfile(app.db, { rng: insecureSeededRng('native-runtime-root-profile'), clock: systemClock },
    { person, device: device.pubkey, role: 'guardian', name: 'Native Runtime', colour: 'blue', familyId: s.fx.familyId, anchor: person });
  const keys = app.keyStore(row.id); if (!(await keys.unlockGrace())) throw Error('native grace profile did not open');
  for (const vault of Object.values(s.fx.vaults)) {
    const fp = rootFingerprint(vault.root), bytes = fromHex(vault.root, 32);
    try { await keys.put(rootKeyName(vault.vaultId, fp), bytes); } finally { bytes.fill(0); }
    const index = utf8(JSON.stringify([fp])); try { await keys.put(rootsIndexName(vault.vaultId), index); } finally { index.fill(0); }
  }
  await writeDeviceKey(keys, device);
  const seed = await openIdbStore({ factory: indexedDB, devicePubkey: device.pubkey });
  try {
    await seed.commit({ events: { put: s.events.map(event => { const tags = readFactTags(event)!; return { id: event.id, wire: wireJson(event), kind: event.kind,
      author: event.pubkey, v: tags.tierId, c: tags.counter, authored: false, storedAt: systemClock.nowSeconds() }; }) },
      meta: await sealedMeta(keys, { [META.anchor]: person, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)),
        [META.counter]: String(Math.max(0, ...s.events.filter(event => event.pubkey === device.pubkey).map(event => readFactTags(event)!.counter))) }) });
  } finally { await seed.close(); keys.lock(); }
  const opened = await app.runtime.openProfile(row); if (!opened.ok) throw Error('native Runtime opening failed: ' + opened.reason);
  const session = opened.session; /* Spec 05 §6: stop automatic publishing at open, as Settings Stop sending does; requestOutbox() starts it. */ await session.stopOutbox(); await session.ready(); await session.settled(); const core = session.fathom();
  const bytes = new Uint8Array(32).fill(37), hash = toHex(sha256(bytes));
  const saved = await core.save({ vaultOwner: person, tierName: 'private', content: { type: 'entry', item: 'b7'.repeat(16), op: 'create',
    set: { date: '2026-01-01', mode: 'write', text: 'actual native Root Runtime publication', ...(mediaOnly ? { media: [{ media_id: 'c8'.repeat(16), type: 'photo' as const,
      mime: 'image/jpeg', size: bytes.length, sha256: hash, key: 'd9'.repeat(32) }] } : {}) } }, ...(mediaOnly ? { blobs: [{ sha256: hash, bytes }] } : {}) });
  if (!saved.ok) throw Error('native Runtime save failed: ' + saved.reason);
  const event = saved.event;
  const actualSnapshot = core.snapshot(), outbox = core.outbox(), view = await outbox.read();
  if (view.configuration.mode !== 2 || view.configuration.relays.length !== 1) throw Error('actual Core mode2 configuration missing');
  const target = view.configuration.relays[0]!;
  const authResults: RelayAuthResult[] = [], errors: string[] = [], completions: string[] = [], authSignals: AbortSignal[] = [];
  let authEntries = 0;
  const authenticate = core.authenticateRelay;
  core.authenticateRelay = (input, signal) => {
    authEntries++; authSignals.push(signal);
    const actual = authenticate.call(core, input, signal);
    void actual.then(value => authResults.push(value), error => errors.push(error instanceof Error ? error.name : typeof error));
    return actual;
  };
  let resets = 0;
  const reset = outbox.reset;
  outbox.reset = input => {
    const actual = reset.call(outbox, input);
    void actual.then(() => { resets++; }, error => errors.push(error instanceof Error ? error.name : typeof error));
    return actual;
  };
  // Warm only controller code; construction and private Core I/O remain gated.
  await import('../../../src/lib/ui/setup/device-setup-source.svelte');
  const complete = outbox.complete;
  outbox.complete = (token, outcome) => {
    const actual = complete.call(outbox, token, outcome);
    void actual.then(value => completions.push(value.kind), error => errors.push(error instanceof Error ? error.name : typeof error));
    return actual;
  };
  let holding: Promise<void> | null = null, unlock: (() => void) | null = null;
  const writer = 'fathom-write-' + dbName(device.pubkey);
  let source: ReturnType<typeof app.deviceSetup.source> | null = null, sourceReady = false, sourcePhase: string | null = null;
  let product: ReturnType<typeof mount> | null = null, productTarget: HTMLElement | null = null;
  const originalClosed = session.closed;
  const status = () => ({ resets, sourceControllerPreloaded: true, authEntries, authSettled: authResults.length, authResults: authResults.map(value => value.kind === 'signed' ? { kind: value.kind, eventId: value.eventId } : value),
    authAborted: authSignals.map(signal => signal.aborted), completions: [...completions], errors: [...errors], mode: app.deviceSetup.mode(), sourceReady, sourcePhase,
    sessionClosed: session.closed, sameSnapshot: core.snapshot() === actualSnapshot, coreWritable: core.writable,
    outboxStatus: session.syncStatus() });
  async function snapshot() {
    const observed = await outbox.read();
    const plan = planOutbox({ snapshot: observed, nowSec: systemClock.nowSeconds(), active: true, reserved: [], cursors: { event: null, blob: null } });
    const policy = plan.rows.map(value => ({ key: value.key, blocked: value.blocked ?? null }));
    const data = await session.withHost(async host => {
      const queues = await host.store.outbox(), events = await host.store.events(), blob = mediaOnly ? await host.store.blob(hash) : null;
      return { counter: await host.store.meta(META.counter), eventReceipt: queues.find(value => value.type === 'event' && value.ref === event.id)?.relays[target.id]?.state ?? null,
        eventPresent: events.some(value => value.id === event.id), blobReceipt: blob?.servers[media] ?? null,
        blobQueueReceipt: queues.find(value => value.type === 'blob' && value.ref === hash)?.relays[media]?.state ?? null,
        // Staged gift wraps (the publish lane's wrap half, M4 task 5) are not counted: these proofs are about the fact and blob queue.
        blobPresent: blob !== null, queueRows: queues.filter(value => !events.some(row => row.id === value.ref && row.kind === 1059)).length };
    });
    return { ...data, ...status(), policy, dispatchable: plan.dispatch.length, sameCore: session.fathom() === core, wire: wireJson(event), eventId: event.id, devicePubkey: device.pubkey,
      endpoint: target.url, profile: row.id, storage: 'native IndexedDB', mediaOnly, originalClosed };
  }
  async function releaseWriter() { const actual = holding; unlock?.(); if (actual) await actual; }
  return Object.freeze({
    status, snapshot,
    request() { session.requestOutbox(); },
    showProduct() {
      if (product) throw Error('product controls already mounted');
      productTarget = document.createElement('main'); document.body.append(productTarget);
      product = mount(RuntimeProductControls, { target: productTarget, props: { session } });
    },
    async holdWriter() {
      if (holding) throw Error('native writer already held');
      const entered = deferred(), leave = deferred(); unlock = leave.resolve;
      const actual = navigator.locks.request(writer, async () => { entered.resolve(); await leave.promise; }); holding = actual;
      void actual.catch(error => errors.push(error instanceof Error ? error.name : typeof error)); await entered.promise;
    },
    async pendingWriter() { return ((await navigator.locks.query()).pending ?? []).some(lock => lock.name === writer); },
    releaseWriter,
    beginSource() {
      if (source) throw Error('native Source already entered');
      source = app.deviceSetup.source();
      void source.ready.then(controller => { sourceReady = true; sourcePhase = controller.state.phase; }, error => errors.push(error instanceof Error ? error.name : typeof error));
    },
    async closeSource() { await source?.close(); source = null; },
    async close() {
      await releaseWriter(); if (product) await unmount(product); productTarget?.remove(); product = null; productTarget = null;
      await source?.close().catch(() => {}); app.controller.stop(); await app.dispose();
    },
  });
}
export type RuntimeRootWorkerFixture = Awaited<ReturnType<typeof createRuntimeRootWorkerFixture>>;
