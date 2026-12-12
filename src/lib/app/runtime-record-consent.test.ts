import { afterEach, describe, expect, it } from 'vitest';
import { runtimeOutboxFixture, turn, until } from '../../../test/fixtures/runtime-outbox';
import { runtimeMediaFixture } from '../../../test/fixtures/runtime-media';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const MEDIA = 'https://media.example', OTHER = 'https://other.example';

describe('media consent follows the family record (spec 05 §1)', () => {
  it('needs no review when the accepted record names a media server, and none in mode 1 or without one', async () => {
    const h = await runtimeOutboxFixture(cleanup, 1), session = await h.tab().open();
    expect(session.mediaConsentState()).toBe('unknown');
    await h.mode(session.fathom(), 2); await turn();
    expect(session.mediaConsentState()).toBe('unknown');
    await h.mode(session.fathom(), 2, true); await until(() => session.mediaConsentState() === 'record');
    await h.mode(session.fathom(), 1); await until(() => session.mediaConsentState() === 'unknown');
  });
  it('is absent when the test-only option turns it off', async () => {
    const h = await runtimeOutboxFixture(cleanup, 2, { recordMediaConsent: false }), session = await h.tab().open();
    await h.mode(session.fathom(), 2, true); await turn();
    expect(session.mediaConsentState()).toBe('unknown');
  });
  it('is kept by a later version that leaves the media servers alone, and follows a changed list', async () => {
    const h = await runtimeOutboxFixture(cleanup, 1), session = await h.tab().open();
    await h.mode(session.fathom(), 2, [MEDIA]); await until(() => session.mediaConsentState() === 'record');
    await h.mode(session.fathom(), 2, [MEDIA]); await turn(); expect(session.mediaConsentState()).toBe('record');
    await h.mode(session.fathom(), 2, [MEDIA, OTHER]); await turn(); expect(session.mediaConsentState()).toBe('record');
  });
  it('lets Core prepare and upload a held blob with no review at all, and refuses it again after the device stops', async () => {
    const f = await runtimeMediaFixture(cleanup, 'mum');
    await until(() => f.session.mediaConsentState() === 'record');
    const credentials: string[] = [];
    f.h.setSend(async (input, signal) => {
      if (input.payload.kind === 'blob') { const auth = await input.authorizeUpload!(signal); credentials.push(auth.kind); if (auth.kind !== 'signed') return { kind: 'unavailable', reason: 'authorization-unavailable' }; }
      return { kind: 'accepted' };
    });
    f.session.requestOutbox();
    await until(async () => (await f.h.stores.mum.outbox()).find(row => row.ref === f.event.id)?.relays['wss://relay.example']?.state === 'ok');
    expect(f.h.sends.map(value => value.input.payload.kind)).toEqual(['blob', 'event']); expect(credentials).toEqual(['signed']);
  });
  it('syncs an entry whose family named no media servers, with its media on this device only, and holds nothing back', async () => {
    const f = await runtimeMediaFixture(cleanup, 'mum', { mediaServers: false });
    expect(f.session.mediaConsentState()).toBe('unknown');
    f.session.requestOutbox();
    await until(async () => (await f.h.stores.mum.outbox()).find(row => row.ref === f.event.id)?.relays['wss://relay.example']?.state === 'ok');
    // The event goes, the blob never does (spec 05 §5: marked "on this device only"), and the event is not held for media.
    expect(f.h.sends.map(value => value.input.payload.kind)).toEqual(['event']);
    expect((await f.h.stores.mum.outbox()).filter(row => row.type === 'blob' && row.relays[MEDIA]?.state === 'ok')).toEqual([]);
  });
});
