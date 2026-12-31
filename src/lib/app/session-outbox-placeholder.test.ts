import { sha256 } from '@noble/hashes/sha2.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { sealedMeta } from '../../../test/sealed-meta';
import { fakeClock } from '../../../test/fake-signer';
import { fakeEnv } from '../../../test/fakes/runtime-fakes';
import { fromHex, toHex, inProcessLocks, memoryKeyStore, memoryStore, META, openFathom, readFactTags, rootFingerprint, rootKeyName, wireJson, type Fathom } from '../core';
import { type DeviceKey, newDeviceKey } from '../core/events/fact-event';
import { parseWire } from '../core/events/wire';
import type { Storage } from '../core/family/record';
import { insecureSeededRng } from '../core/ports';
import type { OutboxMediaPolicy } from '../core/sync/outbox-session';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { editProjectRequests, newProjectRequest, tierOf } from '../ui/plan/requests';
import { localQueueView } from '../views/sync-queue';
import type { OutboxSendInput } from './outbox-driver';
import { createSessionOutboxLifecycle } from './session-outbox-lifecycle';

// Spec 05 §5: a photo that is only on another device of the family never holds an entry back while the family names no media servers, or declines them for children.
const NOW = 1_800_000_000, RELAY = 'wss://relay.example', MEDIA = 'https://media.example';
const PROJECT = 'a1'.repeat(16), ENTRY = 'a2'.repeat(16);
const VALUES = { title: 'Treehouse', description: '', deadline: { kind: 'none' as const } };
const closes: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

/** Two devices of one person: `phone` took the photo; `laptop` has the entry and its placeholder, never the bytes. */
async function family(storage: Storage, consent: 'upload' | 'child-media-declined' = 'upload', startShared = false) {
  const laptopKey = newDeviceKey(insecureSeededRng('second-device'));
  const s = scenario({ laptop: { key: laptopKey, owner: 'mum' } }); s.standardFamily(); s.bindChild('mumPhone', laptopKey); s.batch('mumPhone');
  const mum = s.fx.people.mum.pubkey, clock = fakeClock(NOW * 1000);
  let records = [...s.fx.recordEvents];
  const nextRecord = (next: Storage) => s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(records.at(-1)!.content), version: records.length + 1, storage: next }) });
  records.push(nextRecord(storage));
  const policy: OutboxMediaPolicy = { revision: () => consent, decide: () => consent };
  async function device(key: DeviceKey, seed: string) {
    const store = memoryStore(), keyStore = memoryKeyStore(), env = fakeEnv(), sends: OutboxSendInput[] = [], errors: unknown[] = [];
    for (const vault of Object.values(s.fx.vaults)) await keyStore.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
    await store.commit({ events: { put: s.events.map(event => { const tags = readFactTags(event); return { id: event.id, wire: wireJson(event), kind: event.kind,
      author: event.pubkey, v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: event.pubkey === key.pubkey, storedAt: NOW }; }) },
      meta: await sealedMeta(keyStore, { [META.anchor]: mum, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
    const core: Fathom = await openFathom({ store, keyStore, locks: inProcessLocks(), clock, rng: insecureSeededRng(seed), device: key, person: mum, signer: null,
      outboxEndpoints: browserEndpointCodec, outboxMediaPolicy: policy }); closes.push(() => core.close());
    const owner = createSessionOutboxLifecycle({ core, current: () => core, clock, timers: clock, env, onError: error => errors.push(error),
      load: async () => ({ async send(input, signal) {
        sends.push(input);
        if (input.payload.kind === 'blob' && (await input.authorizeUpload!(signal)).kind !== 'signed') return { kind: 'unavailable', reason: 'authorization-unavailable' };
        return { kind: 'accepted' };
      }, pause() {}, async close() {}, subscribeConnection() { return () => {}; } }) });
    closes.push(() => owner.close());
    return { core, store, env, owner, sends, errors,
      events: () => sends.flatMap(({ payload }) => payload.kind === 'event' ? [payload.eventId] : []), blobs: () => sends.flatMap(({ payload }) => payload.kind === 'blob' ? [payload.sha256] : []) };
  }
  const phone = await device(s.fx.devices.mumPhone, 'phone'), laptop = await device(laptopKey, 'laptop');
  const bytes = new Uint8Array(32).fill(51), hash = toHex(sha256(bytes));
  const saved = await phone.core.saveMany([newProjectRequest(phone.core.snapshot()!, mum, PROJECT, { ...VALUES, projectId: '' } as Parameters<typeof newProjectRequest>[3], startShared),
    { vaultOwner: mum, tierName: startShared ? 'family' : 'private', content: { type: 'entry', item: ENTRY, op: 'create', set: { date: '2027-01-01', mode: 'write', text: 'The first plank', project_ids: [PROJECT],
      media: [{ media_id: 'bc'.repeat(16), type: 'photo', mime: 'image/jpeg', size: bytes.length, sha256: hash, key: 'cd'.repeat(32) }] } }, blobs: [{ sha256: hash, bytes }] }]);
  if (!saved.ok) throw Error(JSON.stringify(saved));
  await laptop.core.receive(saved.events.map(event => parseWire(wireJson(event))));
  const share = async (shared: boolean) => {
    const snap = laptop.core.snapshot()!;
    const result = await laptop.core.saveMany(editProjectRequests({ snap, owner: mum, id: PROJECT, values: VALUES as Parameters<typeof editProjectRequests>[0]['values'], shared, rng: insecureSeededRng(`share-${shared}`) }));
    if (!result.ok) throw Error(JSON.stringify(result));
    expect(tierOf(laptop.core.snapshot()!, mum, ENTRY, 'entry')).toBe(shared ? 'family' : 'private');
    return result.events;
  };
  return { mum, hash, bytes, phone, laptop, share,
    async rename(next: Storage) { records = [...records, nextRecord(next)]; for (const each of [phone, laptop]) await each.core.setFamily({ anchor: mum, familyId: s.fx.familyId, records }); } };
}
const waits = async (core: Fathom) => localQueueView(await core.outbox().read(), NOW).events;

describe('an entry whose photo is only on another device', () => {
  it.each([
    ['shared', 'no media servers', { mode: 2, relays: [RELAY], media: [] }, 'upload'],
    ['unshared', 'no media servers', { mode: 2, relays: [RELAY], media: [] }, 'upload'],
    ['shared', 'children’s media declined', { mode: 2, relays: [RELAY], media: [MEDIA] }, 'child-media-declined'],
    ['unshared', 'children’s media declined', { mode: 2, relays: [RELAY], media: [MEDIA] }, 'child-media-declined'],
  ] as const)('is sent when its project is %s from here (%s)', async (move, _name, storage, consent) => {
    const shared = move === 'shared', f = await family({ ...storage, relays: [...storage.relays], media: [...storage.media] }, consent, !shared);
    expect(await f.laptop.store.blob(f.hash)).toBeNull();
    f.laptop.owner.start(); await f.laptop.owner.settled();
    const events = await f.share(shared); await f.laptop.owner.settled();
    expect([...f.laptop.events()].sort()).toEqual(events.map(event => event.id).sort());
    expect((await waits(f.laptop.core)).blocked).toEqual([]);
    // The device that holds the photo takes the move and keeps the photo through the purge of the old entry.
    await f.phone.core.receive(events.map(event => parseWire(wireJson(event))));
    expect(tierOf(f.phone.core.snapshot()!, f.mum, ENTRY, 'entry')).toBe(shared ? 'family' : 'private');
    expect((await f.phone.store.blob(f.hash))?.bytes).toEqual(f.bytes);
    // Only a device that holds the bytes can upload them: this one asks no server for anything.
    expect(f.laptop.blobs()).toEqual([]); expect((await f.laptop.store.outbox()).filter(row => row.type === 'blob')).toEqual([]);
    expect(f.laptop.errors).toEqual([]);
  });

  it('stays sent once the family names a media server, and only the device that holds the photo uploads it', async () => {
    const f = await family({ mode: 2, relays: [RELAY], media: [] });
    f.laptop.owner.start(); const events = await f.share(true); await f.laptop.owner.settled();
    await f.phone.core.receive(events.map(event => parseWire(wireJson(event))));
    const before = f.laptop.sends.length;
    await f.rename({ mode: 2, relays: [RELAY], media: [MEDIA] });
    f.phone.owner.start(); await f.phone.owner.settled(); await f.laptop.owner.settled();
    expect(f.phone.blobs()).toEqual([f.hash]); expect(f.laptop.sends.slice(before)).toEqual([]);
    const row = (await f.laptop.store.outbox()).find(each => each.ref === events.find(event => f.laptop.core.snapshot()!.ledger.facts.get(event.id)?.content.item === ENTRY)!.id)!;
    expect(row.relays[RELAY]?.state).toBe('ok');
    // Every relay has it, so the panel does not show it as waiting for the photo as well.
    expect((await waits(f.laptop.core)).blocked).toEqual([]);
  });

  it('waits for the photo like any other when it was still unsent as the server was named, and goes once this device has it too', async () => {
    const f = await family({ mode: 2, relays: [RELAY], media: [] });
    f.laptop.env.set({ online: false }); f.laptop.owner.start();
    const events = await f.share(true), entry = events.find(event => f.laptop.core.snapshot()!.ledger.facts.get(event.id)?.content.item === ENTRY)!.id;
    await f.rename({ mode: 2, relays: [RELAY], media: [MEDIA] });
    f.laptop.env.set({ online: true }); await f.laptop.owner.settled();
    expect(f.laptop.events()).not.toContain(entry); expect(f.laptop.blobs()).toEqual([]);
    expect((await waits(f.laptop.core)).blocked).toEqual([{ reason: 'missing-media', count: 1 }]);
    // The photo is fetched from the server once the other device has sent it there: that server has it, which is what the entry waited for.
    await f.laptop.core.receiveBlobs([{ sha256: f.hash, bytes: f.bytes, server: MEDIA }]);
    await vi.waitFor(() => { expect(f.laptop.events()).toContain(entry); });
    expect((await waits(f.laptop.core)).blocked).toEqual([]);
    // Nor is it sent back there when the queue is completed (each opening and Check and repair now do that).
    await f.laptop.core.seedOutboxHistory({ expectedRecord: f.laptop.core.snapshot()!.ledger.record.eventId });
    await f.laptop.owner.settled();
    expect(f.laptop.blobs()).toEqual([]);
  });

  it.each([2, 3])('goes once this device has fetched the photo from one of %i servers, which it then sends to the others and not back', async (count) => {
    const servers = [MEDIA, 'https://second.example', 'https://third.example'].slice(0, count), f = await family({ mode: 2, relays: [RELAY], media: servers });
    f.laptop.owner.start(); await f.laptop.owner.settled();
    const entry = (await f.share(true)).find(event => f.laptop.core.snapshot()!.ledger.facts.get(event.id)?.content.item === ENTRY)!.id;
    await f.laptop.owner.settled(); expect(f.laptop.events()).not.toContain(entry);
    await f.laptop.core.receiveBlobs([{ sha256: f.hash, bytes: f.bytes, server: MEDIA }]);
    await vi.waitFor(() => { expect(f.laptop.events()).toContain(entry); }, { timeout: 5000 });
    await vi.waitFor(() => { expect(f.laptop.sends.filter(send => send.payload.kind === 'blob').map(send => new URL(send.endpoint.url).origin).sort()).toEqual(servers.slice(1).sort()); }, { timeout: 5000 });
    expect((await waits(f.laptop.core)).blocked).toEqual([]);
  });
});
