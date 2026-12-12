import { sha256 } from '@noble/hashes/sha2.js';
import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { sealedMeta } from '../../../test/sealed-meta';
import { fakeClock } from '../../../test/fake-signer';
import { fakeEnv } from '../../../test/fakes/runtime-fakes';
import { fromHex, toHex, inProcessLocks, memoryKeyStore, memoryStore, META, openFathom, readFactTags, rootFingerprint, rootKeyName, wireJson, type Fathom } from '../core';
import { insecureSeededRng } from '../core/ports';
import { dbName, outboxKeyOf } from '../core/store/store';
import { verifySignedEvent } from '../core/events/event';
import { parseWire } from '../core/events/wire';
import type { Storage } from '../core/family/record';
import type { BlobUploadAuthOperation, BlobUploadAuthResult } from '../core/sync/blob-upload-auth-types';
import type { AttemptOutcome } from '../core/sync/outbox';
import type { OutboxMediaPolicy } from '../core/sync/outbox-session';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import type { OutboxSendInput, OutboxTransport, OutboxTransportAttachment } from './outbox-driver';
import { createSessionOutboxLifecycle } from './session-outbox-lifecycle';

const NOW = 1_800_000_000, RELAY = 'wss://relay.example', MEDIA = 'https://media.example';
const closes: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
async function turn() { await setImmediate(); for (let i = 0; i < 80; i++) await Promise.resolve(); }
async function until(check: () => boolean) { for (let i = 0; i < 4000; i++) { if (check()) return; if (i % 100 === 0) await setImmediate(); else await Promise.resolve(); } throw Error('actual media work never entered'); }
function credential(value: BlobUploadAuthResult) {
  expect(value.kind).toBe('signed'); if (value.kind !== 'signed') throw Error(value.reason);
  return verifySignedEvent(parseWire(value.eventWire))!;
}

async function harness(consent: 'upload' | 'unknown' | 'child-media-declined' = 'upload', mediaServers = [MEDIA]) {
  const s = scenario(); s.standardFamily();
  const store = memoryStore(), keyStore = memoryKeyStore(), locks = inProcessLocks(), clock = fakeClock(NOW * 1000), env = fakeEnv();
  for (const vault of Object.values(s.fx.vaults)) await keyStore.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  let records = [...s.fx.recordEvents];
  const nextRecord = (storage: Storage) => s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(records.at(-1)!.content), version: records.length + 1, storage }) });
  records.push(nextRecord({ mode: 2, relays: [RELAY], media: mediaServers }));
  await store.commit({ events: { put: s.events.map(event => { const tags = readFactTags(event); return { id: event.id, wire: wireJson(event), kind: event.kind,
    author: event.pubkey, v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: true, storedAt: NOW }; }) },
    meta: await sealedMeta(keyStore, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
  const policy: OutboxMediaPolicy = { revision: () => 'actual-controlled-family-choice', decide: () => consent };
  const core = await openFathom({ store, keyStore, locks, clock, rng: insecureSeededRng('actual-owned-media'), device: s.fx.devices.mumPhone,
    person: s.fx.people.mum.pubkey, signer: null, outboxEndpoints: browserEndpointCodec, outboxMediaPolicy: policy }); closes.push(() => core.close());
  let selected: Fathom | null = core;
  const sends: { input: OutboxSendInput; signal: AbortSignal }[] = [], attachments: OutboxTransportAttachment[] = [], auth: BlobUploadAuthResult[] = [], errors: unknown[] = [];
  let send: OutboxTransport['send'] = async (input, signal) => {
    if (input.payload.kind === 'blob') {
      const value = await input.authorizeUpload!(signal); auth.push(value);
      if (value.kind !== 'signed') return { kind: 'unavailable', reason: 'authorization-unavailable' };
    }
    return { kind: 'accepted' };
  };
  const make = () => {
    const owner = createSessionOutboxLifecycle({ core, current: () => selected, clock, timers: clock, env, onError: error => errors.push(error),
      async load(attachment) { attachments.push(attachment); return { send(input, signal) { sends.push({ input, signal }); return send(input, signal); },
        pause() {}, async close() {}, subscribeConnection() { return () => {}; } }; } });
    closes.push(() => owner.close().catch(() => {})); return owner;
  };
  const owner = make(), bytes = new Uint8Array(32).fill(43), hash = toHex(sha256(bytes));
  async function media(item = '91'.repeat(16), body = bytes) {
    const sha256Hex = toHex(sha256(body));
    const saved = await core.save({ vaultOwner: s.fx.people.mum.pubkey, tierName: 'private', content: { type: 'entry', item, op: 'create',
      set: { date: '2026-01-01', mode: 'write', text: 'actual physically owned media', media: [{ media_id: 'bc'.repeat(16), type: 'photo', mime: 'image/jpeg',
        size: body.length, sha256: sha256Hex, key: 'cd'.repeat(32) }] } }, blobs: [{ sha256: sha256Hex, bytes: body }] });
    expect(saved.ok).toBe(true); if (!saved.ok) throw Error(JSON.stringify(saved)); return saved.event;
  }
  return { s, core, store, locks, clock, env, owner, make, media, bytes, hash, sends, attachments, auth, errors,
    write: `fathom-write-${dbName(s.fx.devices.mumPhone.pubkey)}`, setSend: (fn: typeof send) => { send = fn; },
    select: (value: Fathom | null) => { selected = value; }, decision: (value: typeof consent) => { consent = value; },
    async storage(storage: Storage) { records = [...records, nextRecord(storage)]; await core.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records }); } };
}

describe('actual Core media lifetime in the inert outbox owner', () => {
  it('waits for the second photo’s own quorum and releases its note when the missing receipt arrives', async () => {
    const other = 'https://other-media.example';
    const h = await harness('upload', [MEDIA, other]);
    const secondBytes = new Uint8Array(32).fill(44);
    const secondHash = toHex(sha256(secondBytes));
    let failSecondUpload = true;
    h.setSend(async (input, signal) => {
      if (input.payload.kind === 'blob') {
        const auth = credential(await input.authorizeUpload!(signal));
        expect(auth.tags).toContainEqual(['x', input.payload.sha256]);
        if (failSecondUpload && input.endpoint.id === other && input.payload.sha256 === secondHash) {
          return { kind: 'error', code: 'connection' };
        }
      }
      return { kind: 'accepted' };
    });
    const sentEvents = () => h.sends.flatMap(({ input }) => input.payload.kind === 'event' ? [input.payload.eventId] : []);
    const first = await h.media();
    h.owner.start(); await h.owner.settled();
    expect(sentEvents()).toEqual([first.id]);

    const second = await h.media('92'.repeat(16), secondBytes);
    await h.owner.settled();
    expect(sentEvents()).toEqual([first.id]);
    const row = (await h.store.outbox()).find(value => value.ref === secondHash)!;
    expect(row.relays[MEDIA]?.state).toBe('ok');
    expect(row.relays[other]?.nextAt).toBe(NOW + 5);

    failSecondUpload = false;
    await h.clock.advance(5_000); await h.owner.settled();
    expect(sentEvents()).toEqual([first.id, second.id]);
    expect((await h.store.blob(secondHash))?.servers).toEqual({ [MEDIA]: 'ok', [other]: 'ok' });
    expect(h.errors).toEqual([]);
  });

  it('authorizes exact actual bytes and stores media ACK before sending the dependent original event', async () => {
    const h = await harness(), event = await h.media(), counter = await h.store.meta(META.counter), old = vi.spyOn(h.core, 'authenticateBlobUpload');
    h.owner.start(); await h.owner.settled();
    expect(h.sends.map(value => value.input.payload.kind)).toEqual(['blob', 'event']);
    const input = h.sends[0]!.input; expect(input.payload).toEqual({ kind: 'blob', sha256: h.hash, bytes: h.bytes });
    expect('token' in input).toBe(false); expect(h.auth).toHaveLength(1);
    expect(credential(h.auth[0]!)).toMatchObject({ kind: 24242, pubkey: h.s.fx.devices.mumPhone.pubkey,
      tags: [['t', 'upload'], ['x', h.hash], ['server', 'media.example'], ['expiration', String(NOW + 900)]] });
    expect(h.sends[1]!.input.payload).toEqual({ kind: 'event', eventId: event.id, wire: wireJson(event) });
    const rows = await h.store.outbox(); expect(rows.find(row => row.type === 'blob')!.relays[MEDIA]?.state).toBe('ok');
    expect(rows.find(row => row.type === 'event')!.relays[RELAY]?.state).toBe('ok'); expect(await h.store.meta(META.counter)).toBe(counter);
    expect(old).not.toHaveBeenCalled(); expect(h.errors).toEqual([]);
  });

  it('keeps actual opaque auth reads owned after prompt cancellation and blocks another same-Core owner', async () => {
    const h = await harness(); await h.media();
    const entered = deferred<void>(), release = deferred<void>(), results: BlobUploadAuthResult[] = [], read = h.store.readAll.bind(h.store);
    h.setSend(async (input, signal) => {
      if (input.payload.kind !== 'blob') return { kind: 'accepted' };
      vi.spyOn(h.store, 'readAll').mockImplementationOnce(async () => { entered.resolve(); await release.promise; return read(); });
      results.push(await input.authorizeUpload!(signal)); return { kind: 'unavailable', reason: 'cancelled' };
    });
    h.owner.start(); let closing!: Promise<void>; const second = h.make();
    try {
      await entered.promise; closing = h.owner.close(); await until(() => results.length === 1);
      expect(results[0]).toEqual({ kind: 'unavailable', reason: 'cancelled' });
      expect(await h.locks.withLock(h.write, async () => 'actual writer progressed')).toBe('actual writer progressed');
      let done = false; void closing.then(() => { done = true; }); await turn(); expect(done).toBe(false);
      second.start(); await second.settled(); expect(h.attachments).toHaveLength(1);
    } finally { release.resolve(); }
    await closing; h.setSend(async () => ({ kind: 'unavailable', reason: 'cancelled' })); second.start(); await second.settled();
    expect(h.attachments).toHaveLength(2); expect((await h.store.outbox()).find(row => row.type === 'blob')!.relays[MEDIA]?.state).not.toBe('ok');
  });

  it('owns the actual queued auth writer and its physical operation after closing', async () => {
    const h = await harness(); await h.media();
    const entered = deferred<void>(), release = deferred<void>(), operations: BlobUploadAuthOperation[] = [], results: BlobUploadAuthResult[] = [];
    const begin = h.core.beginBlobUploadAuthentication.bind(h.core); let holding: Promise<unknown> | undefined;
    vi.spyOn(h.core, 'beginBlobUploadAuthentication').mockImplementation((...args) => { const operation = begin(...args); operations.push(operation); return operation; });
    h.setSend(async (input, signal) => {
      if (input.payload.kind !== 'blob') return { kind: 'accepted' };
      holding = h.locks.withLock(h.write, async () => { entered.resolve(); await release.promise; }); await entered.promise;
      results.push(await input.authorizeUpload!(signal)); return { kind: 'unavailable', reason: 'cancelled' };
    });
    h.owner.start(); let closing!: Promise<void>;
    try {
      await until(() => operations.length === 1); closing = h.owner.close(); await until(() => results.length === 1);
      expect(results[0]).toEqual({ kind: 'unavailable', reason: 'cancelled' });
      let physical = false, done = false; void operations[0]!.settled.then(() => { physical = true; }); void closing.then(() => { done = true; });
      await turn(); expect(physical).toBe(false); expect(done).toBe(false);
    } finally { release.resolve(); }
    await holding; await closing; await operations[0]!.settled;
  });

  it('waits actual cancelled auth before a foreground generation can load again', async () => {
    const h = await harness(); await h.media();
    const entered = deferred<void>(), release = deferred<void>(), read = h.store.readAll.bind(h.store), results: BlobUploadAuthResult[] = []; let first = true;
    h.setSend(async (input, signal) => {
      if (input.payload.kind !== 'blob') return { kind: 'accepted' };
      if (first) { first = false; vi.spyOn(h.store, 'readAll').mockImplementationOnce(async () => { entered.resolve(); await release.promise; return read(); }); }
      results.push(await input.authorizeUpload!(signal)); return { kind: 'unavailable', reason: 'cancelled' };
    });
    h.owner.start();
    try {
      await entered.promise; h.env.set({ visible: false }); await until(() => results.length === 1); h.env.set({ visible: true }); await turn();
      expect(results[0]).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(h.attachments).toHaveLength(1);
    } finally { release.resolve(); }
    await h.owner.settled(); expect(h.attachments).toHaveLength(2);
  });

  it('denies a retained upload callback after the actual send returns without a second Core auth call', async () => {
    const h = await harness(); await h.media(); const begin = vi.spyOn(h.core, 'beginBlobUploadAuthentication');
    h.owner.start(); await h.owner.settled(); const input = h.sends[0]!.input;
    expect(input.payload.kind).toBe('blob'); if (input.payload.kind !== 'blob') throw Error('actual blob missing');
    expect(await input.authorizeUpload!(new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    expect(begin).toHaveBeenCalledTimes(1); expect(h.auth).toHaveLength(1);
  });

  it('keeps unknown consent held and honors actual trusted device-only decline without uploading bytes', async () => {
    const unknown = await harness('unknown'); await unknown.media(); unknown.owner.start(); await unknown.owner.settled();
    expect(unknown.sends).toEqual([]);
    const declined = await harness('child-media-declined'), event = await declined.media(); declined.owner.start(); await declined.owner.settled();
    expect(declined.sends.map(value => value.input.payload)).toEqual([{ kind: 'event', eventId: event.id, wire: wireJson(event) }]);
    expect(declined.auth).toEqual([]); expect((await declined.store.outbox()).find(row => row.type === 'blob')!.relays[MEDIA]?.state).not.toBe('ok');
  });

  it('rechecks generation after the actual upload-auth method getter retires the owner', async () => {
    const h = await harness(); await h.media(); const original = h.core.beginBlobUploadAuthentication.bind(h.core);
    const called = vi.fn(original); let closing: Promise<void> | undefined;
    Object.defineProperty(h.core, 'beginBlobUploadAuthentication', { configurable: true, get() { closing = h.owner.close(); return called; } });
    h.owner.start(); await h.owner.settled(); await closing;
    expect(called).not.toHaveBeenCalled(); expect(h.auth).toEqual([{ kind: 'unavailable', reason: 'cancelled' }]);
    expect((await h.store.outbox()).find(row => row.type === 'blob')!.relays[MEDIA]?.state).not.toBe('ok');
  });

  it('hides a real already-produced upload credential after cancellation while its returning provider is pending', async () => {
    const h = await harness(); await h.media(); const produced = deferred<BlobUploadAuthResult>(), release = deferred<void>();
    const actual = h.core.beginBlobUploadAuthentication.bind(h.core);
    vi.spyOn(h.core, 'beginBlobUploadAuthentication').mockImplementation((...args) => {
      const operation = actual(...args);
      return Object.freeze({ result: operation.result.then(async value => { produced.resolve(value); await release.promise; return value; }), settled: operation.settled });
    });
    h.owner.start(); let closing!: Promise<void>;
    try {
      credential(await produced.promise); closing = h.owner.close();
      let done = false; void closing.then(() => { done = true; }); await turn(); expect(done).toBe(false); expect(h.auth).toEqual([]);
    } finally { release.resolve(); }
    await closing; expect(h.auth).toEqual([{ kind: 'unavailable', reason: 'cancelled' }]);
    expect((await h.store.outbox()).find(row => row.type === 'blob')!.relays[MEDIA]?.state).not.toBe('ok');
  });

  it('revokes an actual same-mode signed record change before replacing a pending physical send', async () => {
    const h = await harness(); await h.media(); const first = deferred<AttemptOutcome>(), second = deferred<AttemptOutcome>(), entered = deferred<void>(); let blobs = 0;
    h.setSend(async (input, signal) => {
      if (input.payload.kind !== 'blob') return { kind: 'accepted' };
      const value = await input.authorizeUpload!(signal); h.auth.push(value);
      if (value.kind !== 'signed') return { kind: 'unavailable', reason: 'authorization-unavailable' };
      if (++blobs === 1) { entered.resolve(); return first.promise; }
      return second.promise;
    });
    h.owner.start();
    try {
      await entered.promise; expect(blobs).toBe(1); const old = h.sends[0]!, before = h.core.snapshot()!.ledger.record.eventId;
      await h.storage({ mode: 2, relays: [RELAY], media: [MEDIA] }); expect(h.core.snapshot()!.ledger.record.eventId).not.toBe(before);
      expect(old.signal.aborted).toBe(true); await turn(); expect(h.attachments).toHaveLength(1);
      first.resolve({ kind: 'accepted' }); await until(() => blobs === 2); expect(h.attachments).toHaveLength(2);
      expect((await h.store.outbox()).find(row => row.type === 'blob')!.relays[MEDIA]?.state).not.toBe('ok');
      second.resolve({ kind: 'accepted' }); await h.owner.settled();
      expect((await h.store.outbox()).find(row => row.type === 'blob')!.relays[MEDIA]?.state).toBe('ok');
    } finally { first.resolve({ kind: 'unavailable', reason: 'cancelled' }); second.resolve({ kind: 'unavailable', reason: 'cancelled' }); }
  });

  it('does not publish or authenticate after a real mode1 change while native prepare admission waits', async () => {
    const h = await harness(); await h.media(); const entered = deferred<void>(), release = deferred<void>(), port = h.core.outbox(), prepare = port.prepare.bind(port);
    vi.spyOn(port, 'prepare').mockImplementationOnce(async (...args) => { entered.resolve(); await release.promise; return prepare(...args); });
    const auth = vi.spyOn(h.core, 'beginBlobUploadAuthentication'); h.owner.start();
    try { await entered.promise; await h.storage({ mode: 1 }); expect(h.sends).toEqual([]); }
    finally { release.resolve(); }
    await h.owner.settled(); expect(h.sends).toEqual([]); expect(auth).not.toHaveBeenCalled();
  });

  it('cannot recreate actual erased blob bytes or typed receipts from a late accepted response', async () => {
    const h = await harness(); await h.media(); const response = deferred<AttemptOutcome>(), entered = deferred<void>();
    h.setSend(async (input, signal) => {
      if (input.payload.kind !== 'blob') return { kind: 'accepted' };
      const value = await input.authorizeUpload!(signal); h.auth.push(value); entered.resolve();
      return value.kind === 'signed' ? response.promise : { kind: 'unavailable', reason: 'authorization-unavailable' };
    }); h.owner.start();
    try {
      await entered.promise; credential(h.auth[0]!);
      await h.store.commit({ blobs: { del: [h.hash] }, outbox: { del: [outboxKeyOf({ type: 'blob', ref: h.hash })] },
        deleted: { put: [{ id: h.hash, type: 'blob', author: null, c: null, l: null, at: NOW }] } });
      response.resolve({ kind: 'accepted' }); await h.owner.settled();
      expect(await h.store.blob(h.hash)).toBeNull(); expect((await h.store.outbox()).some(row => row.type === 'blob' && row.ref === h.hash)).toBe(false);
      expect((await h.store.deletedRows()).some(row => row.type === 'blob' && row.id === h.hash)).toBe(true);
    } finally { response.resolve({ kind: 'unavailable', reason: 'cancelled' }); }
  });
});
