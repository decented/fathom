import { fromHex } from '../../../src/lib/core/bytes';
import { encryptMedia } from '../../../src/lib/core/crypto/media';
import { readFactTags } from '../../../src/lib/core/events/fact-event';
import { wireJson } from '../../../src/lib/core/events/wire';
import { rootKeyName } from '../../../src/lib/core/keys/keyring';
import { rootFingerprint } from '../../../src/lib/core/keys/vault';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../../../src/lib/core/ports';
import { openFathom } from '../../../src/lib/core/session';
import { memoryStore } from '../../../src/lib/core/store/memory';
import { META, type EventRow } from '../../../src/lib/core/store/store';
import type { AttemptOutcome } from '../../../src/lib/core/sync/outbox';
import { browserEndpointCodec } from '../../../src/lib/platform/browser/sync-endpoint';
import { scenario } from '../../fixtures/scenario';
import { sealedMeta } from '../../sealed-meta';

/** Portable real Core with signed configuration and saved encrypted bytes. Test-only. */
export async function createSavedUploadCoreFixture(endpoint: string) {
  const s = scenario(); s.standardFamily();
  const store = memoryStore(), keyStore = memoryKeyStore(), device = s.fx.devices.mumPhone;
  const person = s.fx.people.mum.pubkey, nowSeconds = (): number => Math.floor(Date.now() / 1000);
  for (const vault of Object.values(s.fx.vaults)) {
    await keyStore.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  }
  const records = [...s.fx.recordEvents];
  records.push(s.fx.signAs('mum', { kind: 4464, created_at: nowSeconds(), tags: [], content: JSON.stringify({
    ...JSON.parse(records[1]!.content) as object, version: 3, storage: { mode: 2, relays: [], media: [endpoint] },
  }) }));
  const rows: EventRow[] = s.events.map((event) => {
    const tags = readFactTags(event);
    return { id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: tags?.tierId ?? null,
      c: tags?.counter ?? null, authored: true, storedAt: nowSeconds() };
  });
  await store.commit({ events: { put: rows }, meta: await sealedMeta(keyStore, {
    [META.anchor]: person, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)),
  }) });
  const f = await openFathom({ store, keyStore, locks: inProcessLocks(), clock: { nowSeconds },
    rng: insecureSeededRng('browser-upload-core'), device, person, signer: null, outboxEndpoints: browserEndpointCodec,
    outboxMediaPolicy: { revision: () => 'explicit-fixture-consent', decide: () => 'upload' } });
  try {
    const media = encryptMedia(Uint8Array.from({ length: 257 }, (_, index) => index % 251), insecureSeededRng('browser-upload-body'));
    const saved = await f.save({ vaultOwner: person, tierName: 'private', content: { type: 'entry', item: 'ab'.repeat(16), op: 'create', set: {
      date: new Date().toISOString().slice(0, 10), mode: 'write', text: 'Local upload fixture',
      media: [{ media_id: 'cd'.repeat(16), type: 'photo', mime: 'image/jpeg', size: 257, sha256: media.sha256Hex, key: media.keyHex }],
    } }, blobs: [{ sha256: media.sha256Hex, bytes: media.ciphertext }] });
    if (!saved.ok) throw new Error('Fixture media save failed');
    const ref = media.sha256Hex;
    return {
      core: f, store, clock: { nowSeconds }, bytes: media.ciphertext, hash: ref, devicePubkey: device.pubkey,
      async receipt() {
        const metadata = (await store.blobMetadata([ref]))[0];
        const queue = (await store.outbox()).find((row) => row.type === 'blob' && row.ref === ref);
        return { blob: metadata?.servers[endpoint] ?? null, queue: queue?.relays[endpoint]?.state ?? null };
      },
      close: () => f.close(),
    };
  } catch (error) { await f.close(); throw error; }
}

/** Node-side original prepared-token fixture. No token/key crosses its closure. */
export async function createUploadCoreFixture(endpoint: string) {
  const saved = await createSavedUploadCoreFixture(endpoint);
  try {
    const outbox = saved.core.outbox(), snapshot = await outbox.read(), ref = saved.hash;
    const prepared = await outbox.prepare({ key: { type: 'blob', ref }, endpoint,
      order: { type: 'blob', ref, endpoint, createdAt: saved.clock.nowSeconds() } }, snapshot.configuration.revision);
    if (prepared.kind !== 'ready' || prepared.attempt.payload.kind !== 'blob') throw new Error('Fixture upload preparation failed');
    const token = prepared.attempt.token;
    return {
      bytes: prepared.attempt.payload.bytes, hash: ref, devicePubkey: saved.devicePubkey,
      authenticate: () => saved.core.authenticateBlobUpload(token),
      complete: (outcome: AttemptOutcome) => outbox.complete(token, outcome),
      receipt: saved.receipt,
      close: saved.close,
    };
  } catch (error) { await saved.close(); throw error; }
}
