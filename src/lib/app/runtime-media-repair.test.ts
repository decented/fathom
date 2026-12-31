import { afterEach, expect, it, vi } from 'vitest';
import { runtimeMediaFixture, MEDIA } from '../../../test/fixtures/runtime-media';
import { META } from '../core';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });

it('repairs one held media ciphertext after historical local ACK with separate explicit permission and actual profile choice', async () => {
  const f = await runtimeMediaFixture(cleanup), core = f.session.fathom();
  const first = await f.prepare(); expect(first.kind).toBe('ready');
  if (first.kind !== 'ready') throw Error('actual historical local receipt fixture');
  const port = core.outbox(); expect(await port.complete(first.attempt.token, { kind: 'accepted' })).toEqual({ kind: 'applied' });
  expect(await f.prepare()).toEqual({ kind: 'stale' });
  const configuration = (await port.read()).configuration, before = await f.h.stores.mum.readAll(), counter = await f.h.stores.mum.meta(META.counter);
  const credentials: string[] = [];
  f.h.setSend(async (input, signal) => {
    expect(input.endpoint.id).toBe(MEDIA); expect(input.payload).toEqual({ kind: 'blob', sha256: f.media.sha256Hex, bytes: f.media.ciphertext });
    if (input.payload.kind !== 'blob' || !input.authorizeUpload) throw Error('actual blob authority missing');
    const credential = await input.authorizeUpload(signal); credentials.push(credential.kind);
    expect(credential.kind).toBe('signed');
    return { kind: 'accepted' };
  });
  const operation = f.session.repairMedia({ expectedRecord: core.snapshot()!.ledger.record.eventId, configurationRevision: configuration.revision,
    endpoint: MEDIA, sha256: f.media.sha256Hex, publishHeldMediaCiphertext: true });
  expect(await operation.result).toMatchObject({ kind: 'finished', remotePossession: 'unverified', progress: { prepared: 1, attempted: 1, accepted: 1, applied: 1 } });
  await operation.settled;
  expect(credentials).toEqual(['signed']); expect(f.h.sends).toHaveLength(1); expect(f.session.mediaConsentState()).toBe('record');
  expect(await f.h.stores.mum.readAll()).toEqual(before); expect(await f.h.stores.mum.meta(META.counter)).toBe(counter);
  expect(await f.prepare()).toEqual({ kind: 'stale' });
});

it.each(['null', 'array', 'missing', 'false', 'truthy', 'inherited', 'extra', 'symbol', 'hidden', 'throwing-keys'] as const)('refuses %s media repair permission before actual preparation, payload or signing', async kind => {
  const f = await runtimeMediaFixture(cleanup), core = f.session.fathom(), configuration = (await core.outbox().read()).configuration;
  const approved = { expectedRecord: core.snapshot()!.ledger.record.eventId, configurationRevision: configuration.revision,
    endpoint: MEDIA, sha256: f.media.sha256Hex, publishHeldMediaCiphertext: true };
  let options: unknown = { ...approved };
  if (kind === 'null') options = null;
  else if (kind === 'array') options = [];
  else if (kind === 'missing') options = { expectedRecord: approved.expectedRecord, configurationRevision: approved.configurationRevision, endpoint: approved.endpoint, sha256: approved.sha256 };
  else if (kind === 'false') options = { ...approved, publishHeldMediaCiphertext: false };
  else if (kind === 'truthy') options = { ...approved, publishHeldMediaCiphertext: 1 };
  else if (kind === 'inherited') options = Object.create(approved);
  else if (kind === 'extra') options = { ...approved, policy: () => 'upload' };
  else if (kind === 'symbol') options = { ...approved, [Symbol('permission')]: true };
  else if (kind === 'hidden') Object.defineProperty(options, 'key', { value: new Uint8Array(32) });
  else options = new Proxy(approved, { ownKeys() { throw undefined; } });
  const prepare = vi.spyOn(core, 'prepareMediaRepair'), bytes = vi.spyOn(f.h.stores.mum, 'blob'), sign = vi.spyOn(core, 'authenticateBlobUpload');
  const operation = f.session.repairMedia(options as never);
  expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'permission-required' }); await operation.settled;
  expect(prepare).not.toHaveBeenCalled(); expect(bytes).not.toHaveBeenCalled(); expect(sign).not.toHaveBeenCalled();
  expect(f.h.attachments).toEqual([]); expect(f.h.sends).toEqual([]);
});

it('an upload slot another upload has is no answer from the server: not an error, no receipt and no back-off', async () => {
  const f = await runtimeMediaFixture(cleanup), core = f.session.fathom(), before = await f.h.stores.mum.outbox(), configuration = (await core.outbox().read()).configuration;
  f.h.setSend(async () => ({ kind: 'error', code: 'upload-slot-busy' }));
  const operation = f.session.repairMedia({ expectedRecord: core.snapshot()!.ledger.record.eventId, configurationRevision: configuration.revision,
    endpoint: MEDIA, sha256: f.media.sha256Hex, publishHeldMediaCiphertext: true });
  expect(await operation.result).toMatchObject({ kind: 'finished', progress: { attempted: 1, errors: 0, unavailable: 1, ignored: 1 } }); await operation.settled;
  expect(await f.h.stores.mum.outbox()).toEqual(before);
});

it('says which status a server refused an upload with', async () => {
  const f = await runtimeMediaFixture(cleanup), core = f.session.fathom(), configuration = (await core.outbox().read()).configuration;
  f.h.setSend(async () => ({ kind: 'refused', note: 'Upload refused (HTTP 413)' }));
  const operation = f.session.repairMedia({ expectedRecord: core.snapshot()!.ledger.record.eventId, configurationRevision: configuration.revision,
    endpoint: MEDIA, sha256: f.media.sha256Hex, publishHeldMediaCiphertext: true });
  expect(await operation.result).toMatchObject({ kind: 'finished', httpStatus: 413, progress: { refused: 1, applied: 1 } }); await operation.settled;
});

it('does not let explicit repair permission replace the media consent', async () => {
  const f = await runtimeMediaFixture(cleanup, 'mum', { recordMediaConsent: false }), core = f.session.fathom(), configuration = (await core.outbox().read()).configuration;
  const bytes = vi.spyOn(f.h.stores.mum, 'blob'), sign = vi.spyOn(core, 'authenticateBlobUpload');
  const operation = f.session.repairMedia({ expectedRecord: core.snapshot()!.ledger.record.eventId, configurationRevision: configuration.revision,
    endpoint: MEDIA, sha256: f.media.sha256Hex, publishHeldMediaCiphertext: true });
  expect(await operation.result).toMatchObject({ kind: 'blocked', reason: 'consent-unknown' }); await operation.settled;
  expect(f.session.mediaConsentState()).toBe('unknown'); expect(bytes).not.toHaveBeenCalled(); expect(sign).not.toHaveBeenCalled();
  expect(f.h.attachments).toEqual([]); expect(f.h.sends).toEqual([]);
});

it('does not let the media consent replace explicit repair permission', async () => {
  const f = await runtimeMediaFixture(cleanup), core = f.session.fathom();
  const configuration = (await core.outbox().read()).configuration, prepare = vi.spyOn(core, 'prepareMediaRepair');
  const operation = f.session.repairMedia({ expectedRecord: core.snapshot()!.ledger.record.eventId, configurationRevision: configuration.revision,
    endpoint: MEDIA, sha256: f.media.sha256Hex, publishHeldMediaCiphertext: false } as never);
  expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'permission-required' }); await operation.settled;
  expect(prepare).not.toHaveBeenCalled(); expect(f.session.mediaConsentState()).toBe('record');
  expect(f.h.attachments).toEqual([]); expect(f.h.sends).toEqual([]);
});

