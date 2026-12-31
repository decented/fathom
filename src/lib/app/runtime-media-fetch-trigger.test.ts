import { afterEach, describe, expect, it, vi } from 'vitest';
import { runtimeOutboxFixture, turn, until } from '../../../test/fixtures/runtime-outbox';
import { encryptMedia } from '../core/crypto/media';
import { insecureSeededRng } from '../core/ports';
import type { BlobFetchOutcome } from './blob-fetch';
import type { OutboxTransportAttachment } from './outbox-driver';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });
const MEDIA = 'https://media.example', MEDIA2 = 'https://other.example';

async function world(servers: string[] = [MEDIA], serveFrom?: (endpoint: string, ciphertext: ArrayBuffer) => BlobFetchOutcome) {
  // A cold dynamic import can outlast the fixture's polling turns.
  await import('./runtime-media-fetch');
  const h = await runtimeOutboxFixture(cleanup), tab = h.tab(), session = await tab.open();
  await h.mode(session.fathom(), 2, servers);
  const media = encryptMedia(Uint8Array.of(5, 6, 7, 8), insecureSeededRng('media-fetch-trigger'));
  const asked: { endpoint: string; sha256: string; size: number; servers: string[]; relays: number }[] = [], attachments: OutboxTransportAttachment[] = [];
  const serve = (endpoint: string): BlobFetchOutcome => serveFrom ? serveFrom(endpoint, media.ciphertext.slice().buffer) : { kind: 'fetched', body: media.ciphertext.slice().buffer };
  h.setLoad(async (attachment) => {
    attachments.push(attachment);
    return { ...h.transport(), fetchBlob: async (input: { endpoint: { id: string }; sha256: string; declaredSize: number }) => { const view = attachment.configuration(); asked.push({ endpoint: input.endpoint.id, sha256: input.sha256, size: input.declaredSize, servers: view?.media.map((target) => target.id) ?? [], relays: view?.relays.length ?? -1 }); return serve(input.endpoint.id); } };
  });
  const arrived: string[][] = [];
  session.subscribeBlobs((hashes) => arrived.push([...hashes]));
  // An entry that arrived from another device: its fact is here, its blob is not.
  const saved = await session.fathom().save({ vaultOwner: session.profile.person, tierName: 'private', content: { type: 'entry', item: 'ed'.repeat(16), op: 'create',
    set: { date: '2026-10-26', mode: 'write', text: 'A photo taken on another device', media: [{ media_id: 'ce'.repeat(16), type: 'photo', mime: 'image/jpeg', size: media.ciphertext.byteLength, sha256: media.sha256Hex, key: media.keyHex }] } } });
  if (!saved.ok) throw Error(JSON.stringify(saved));
  return { h, session, env: tab.env, media, asked, attachments, arrived, held: () => h.stores.mum.blobsHeld([media.sha256Hex]) };
}

describe('fetching a blob a received entry names (spec 05 §6)', () => {
  it('fetches it by itself from the first server in the record, stores it and tells the views', async () => {
    const f = await world();
    await until(async () => (await f.held()).has(f.media.sha256Hex));
    expect(f.asked).toEqual([{ endpoint: MEDIA, sha256: f.media.sha256Hex, size: f.media.ciphertext.byteLength, servers: [MEDIA], relays: 0 }]);
    expect(f.arrived).toEqual([[f.media.sha256Hex]]);
    expect(await f.h.stores.mum.blob(f.media.sha256Hex)).toMatchObject({ bytes: f.media.ciphertext });
    expect(f.attachments).toHaveLength(1);
    expect(f.h.errors).toEqual([]);
  });
  it('asks nothing more of the network once the blob is held, and nothing at all when it already was', async () => {
    const f = await world();
    await until(async () => (await f.held()).has(f.media.sha256Hex)); await turn();
    const before = f.asked.length;
    await f.session.fathom().save({ vaultOwner: f.session.profile.person, tierName: 'private', content: { type: 'entry', item: 'ee'.repeat(16), op: 'create', set: { date: '2026-10-27', mode: 'write', text: 'No media' } } });
    await turn(); expect(f.asked.length).toBe(before);
  });
  it('tries the record\'s next server when the first does not have it', async () => {
    const f = await world([MEDIA2, MEDIA], (endpoint, body) => endpoint === MEDIA2 ? { kind: 'refused', note: 'Not served (HTTP 404)' } : { kind: 'fetched', body });
    await until(async () => (await f.held()).has(f.media.sha256Hex));
    expect(f.asked.map((each) => each.endpoint)).toEqual([MEDIA2, MEDIA]);
  });
  it('leaves a server that stalled alone on the next pass when another gives the blob, also after the app comes back to the foreground', async () => {
    let has = false;
    const f = await world([MEDIA2, MEDIA], (endpoint, body) => endpoint === MEDIA2 ? { kind: 'error', code: 'timeout' } : has ? { kind: 'fetched', body } : { kind: 'refused', note: 'Not served (HTTP 404)' });
    await until(() => f.asked.length >= 2); await turn(); await turn();
    has = true;
    f.env.emit('visible'); await until(() => f.asked.length >= 3); await turn(); await turn();
    expect(f.asked.map((each) => each.endpoint)).toEqual([MEDIA2, MEDIA, MEDIA]);
  });
  it('looks again when a profile opens with an entry whose blob is still missing, without waiting for a change', async () => {
    let available = false;
    const f = await world([MEDIA], (_endpoint, body) => available ? { kind: 'fetched', body } : { kind: 'refused', note: 'Not served (HTTP 404)' });
    await until(() => f.asked.length >= 1); await turn();
    expect(await f.held()).toEqual(new Set());
    await f.session.close(); available = true;
    const reopened = await f.h.tab().open();
    await until(async () => (await f.held()).has(f.media.sha256Hex));
    expect(f.asked.length).toBeGreaterThanOrEqual(2); expect(reopened.closed).toBe(false);
  });
  it('waits out a blob no server had on focus and on every save, and looks again on foreground and reconnect', async () => {
    const f = await world([MEDIA], () => ({ kind: 'refused', note: 'Not served (HTTP 404)' }));
    await until(() => f.asked.length >= 1); await turn(); await turn();
    expect(f.asked).toHaveLength(1);
    f.env.emit('focus'); await turn(); await turn();
    await f.session.fathom().save({ vaultOwner: f.session.profile.person, tierName: 'private', content: { type: 'entry', item: 'ef'.repeat(16), op: 'create', set: { date: '2026-10-27', mode: 'write', text: 'Saved while waiting' } } });
    await turn(); await turn();
    expect(f.asked).toHaveLength(1);
    f.env.emit('online'); await until(() => f.asked.length === 2); await turn(); await turn();
    f.env.emit('visible'); await until(() => f.asked.length === 3);
  });
  it('does not fetch the same blob again at once when it could not be stored', async () => {
    const f = await world();
    vi.spyOn(f.session.fathom(), 'receiveBlobs').mockRejectedValue(Object.assign(new Error('The quota has been exceeded'), { name: 'QuotaExceededError' }));
    f.session.requestOutbox();
    await until(() => f.asked.length >= 1); await turn(); await turn();
    f.env.emit('focus'); await turn(); await turn();
    await f.session.fathom().save({ vaultOwner: f.session.profile.person, tierName: 'private', content: { type: 'entry', item: 'ef'.repeat(16), op: 'create', set: { date: '2026-10-27', mode: 'write', text: 'Saved after the failure' } } });
    await turn(); await turn();
    expect(f.asked).toHaveLength(1);
    expect(await f.held()).toEqual(new Set());
  });
  it('does not fetch in mode 1 or without a media server', async () => {
    const one = await runtimeOutboxFixture(cleanup, 1), session = await one.tab().open();
    one.setLoad(async (attachment) => { throw Error(`unexpected load ${String(attachment.role)}`); });
    const media = encryptMedia(Uint8Array.of(1), insecureSeededRng('mode-one'));
    await session.fathom().save({ vaultOwner: session.profile.person, tierName: 'private', content: { type: 'entry', item: 'f0'.repeat(16), op: 'create', set: { date: '2026-10-26', mode: 'write', text: 'x', media: [{ media_id: 'cf'.repeat(16), type: 'photo', mime: 'image/jpeg', size: 1, sha256: media.sha256Hex, key: media.keyHex }] } } });
    await turn(); expect(one.attachments).toEqual([]);
    await one.mode(session.fathom(), 2); await turn(); expect(one.attachments).toEqual([]);
  });
});
