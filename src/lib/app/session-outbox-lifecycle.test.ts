import { sha256 } from '@noble/hashes/sha2.js';
import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { sealedMeta } from '../../../test/sealed-meta';
import { fakeClock } from '../../../test/fake-signer';
import { fakeEnv } from '../../../test/fakes/runtime-fakes';
import { fromHex, toHex, inProcessLocks, memoryKeyStore, memoryStore, META, openFathom, readFactTags, rootFingerprint, rootKeyName, wireJson, type Fathom, type VerifiedEvent } from '../core';
import { insecureSeededRng } from '../core/ports';
import { dbName, mustReachDisk, outboxKeyOf, type Write } from '../core/store/store';
import type { Storage } from '../core/family/record';
import type { AttemptOutcome } from '../core/sync/outbox';
import type { RelayAuthResult } from '../core/sync/device-auth';
import { verifySignedEvent } from '../core/events/event';
import { parseWire } from '../core/events/wire';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import type { OutboxTransport, OutboxTransportAttachment } from './outbox-driver';
import { createSessionOutboxLifecycle, deferredTransportPause, type SessionOutboxLifecyclePorts } from './session-outbox-lifecycle';
import type { WrapPublisher } from './wrap-publisher';

const RELAY = 'wss://relay.example', MEDIA = 'https://media.example', NOW = 1_800_000_000;
const closes: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), error => ({ error }));
async function flush() { for (let i = 0; i < 80; i++) await Promise.resolve(); }
async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 4000; i++) { if (await check()) return; if (i % 100 === 0) await setImmediate(); else await Promise.resolve(); }
  throw new Error('actual outbox work never entered');
}
async function harness(mode: 1 | 2 = 2, media = false, consent = media, relays: string[] = [RELAY], servers: string[] = [MEDIA]) {
  const s = scenario(); s.standardFamily();
  const store = memoryStore(), keyStore = memoryKeyStore(), locks = inProcessLocks(), clock = fakeClock(NOW * 1000), env = fakeEnv();
  for (const vault of Object.values(s.fx.vaults)) await keyStore.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  let records = [...s.fx.recordEvents];
  const storage = (value: 1 | 2): Storage => value === 1 ? { mode: 1 } : { mode: 2, relays, media: media ? servers : [] };
  const nextRecord = (value: 1 | 2) => s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [],
    content: JSON.stringify({ ...JSON.parse(records.at(-1)!.content), version: records.length + 1, storage: storage(value) }) });
  records.push(nextRecord(mode));
  const rows = s.events.map(event => { const tags = readFactTags(event); return { id: event.id, wire: wireJson(event), kind: event.kind,
    author: event.pubkey, v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: true, storedAt: NOW }; });
  await store.commit({ events: { put: rows }, meta: await sealedMeta(keyStore, { [META.anchor]: s.fx.people.mum.pubkey,
    [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
  const deps = { store, keyStore, locks, clock, rng: insecureSeededRng('actual-session-outbox'), device: s.fx.devices.mumPhone,
    person: s.fx.people.mum.pubkey, signer: null, outboxEndpoints: browserEndpointCodec,
    ...(consent ? { outboxMediaPolicy: { revision: () => 'explicit-fixture-media-consent', decide: () => 'upload' as const } } : {}) };
  const core = await openFathom(deps); closes.push(() => core.close());
  let selected: Fathom | null = core, load: SessionOutboxLifecyclePorts['load'];
  const transportEntered = deferred<void>();
  let send: OutboxTransport['send'] = async () => ({ kind: 'accepted' }), retire: () => Promise<void> = async () => {};
  const sends: { input: Parameters<OutboxTransport['send']>[0]; signal: AbortSignal }[] = [];
  const attachments: OutboxTransportAttachment[] = [], errors: unknown[] = [], retired: number[] = [];
  function transport(): OutboxTransport {
    const id = attachments.length;
    return { send(input, signal) { sends.push({ input, signal }); return send(input, signal); }, pause() {},
      close() { retired.push(id); return retire(); }, subscribeConnection() { return () => {}; } };
  }
  load = async attachment => { attachments.push(attachment); return transport(); };
  const make = (actual: Fathom = core) => {
    const owner = createSessionOutboxLifecycle({ core: actual, current: () => selected, clock, timers: clock, env,
      load: attachment => { transportEntered.resolve(); return load(attachment); }, onError: error => errors.push(error) });
    closes.push(() => owner.close().catch(() => {})); return owner;
  };
  const owner = make();
  let item = 0;
  async function save(): Promise<VerifiedEvent> {
    const result = await core.save({ vaultOwner: s.fx.people.mum.pubkey, tierName: 'private', content: { type: 'entry',
      item: (++item).toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'actual session-owned outbox' } } });
    expect(result.ok).toBe(true); if (!result.ok) throw new Error(JSON.stringify(result)); return result.event;
  }
  return { core, deps, owner, make, s, store, locks, clock, env, sends, attachments, errors, retired, transport, save, transportEntered: transportEntered.promise,
    select: (value: Fathom | null) => { selected = value; }, setLoad: (fn: typeof load) => { load = fn; },
    setSend: (fn: typeof send) => { send = fn; }, setRetire: (fn: typeof retire) => { retire = fn; },
    async mode(value: 1 | 2) { records = [...records, nextRecord(value)]; await core.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records }); },
  };
}

describe('explicit actual Core outbox lifetime', () => {
  it('constructs and observes without reading queue metadata, subscribing or loading transport', async () => {
    const h = await harness(), read = vi.spyOn(h.core, 'outbox');
    h.owner.changed(); await h.owner.settled(); await h.clock.advance(60000);
    expect(read).not.toHaveBeenCalled(); expect(h.attachments).toEqual([]); expect(h.env.listeners()).toBe(0);
    await h.owner.close(); expect(h.env.listeners()).toBe(0);
  });

  it('holds mode1 even after explicit start, then responds only to an actually accepted signed mode2 record', async () => {
    const h = await harness(1); await h.save(); h.owner.start(); await h.owner.settled();
    expect(h.attachments).toEqual([]); expect(h.sends).toEqual([]);
    await h.mode(2); await h.owner.settled();
    expect(h.attachments).toHaveLength(1); expect(h.sends).toEqual([]);
    const event = await h.save(); await h.owner.settled();
    expect(h.sends).toHaveLength(1); expect(h.sends[0]!.input.payload).toEqual({ kind: 'event', eventId: event.id, wire: wireJson(event) });
    expect((await h.store.outbox())[0]?.relays[RELAY]?.state).toBe('ok');
  });

  it('sends nothing of a save, and does not call it saved, before its commit is done, however long that takes', async () => {
    const h = await harness(); h.owner.start(); await h.owner.settled(); expect(h.attachments).toHaveLength(1);
    const commit = h.store.commit.bind(h.store), done = deferred<void>(), held: Write[] = []; closes.push(async () => { done.resolve(); });
    h.store.commit = async (w, options) => { await commit(w, options); if (mustReachDisk(w)) { held.push(w); await done.promise; } };
    let saved = false; const saving = h.save().then((event) => { saved = true; return event; });
    await until(() => held.length === 1); await h.clock.advance(300_000); for (let i = 0; i < 100; i++) await setImmediate();
    expect({ saved, sends: h.sends }).toEqual({ saved: false, sends: [] });
    done.resolve(); const event = await saving; await h.owner.settled();
    expect(held.map((w) => w.events!.put!.map((row) => row.id))).toEqual([[event.id]]);
    expect(h.sends.map((x) => x.input.payload)).toEqual([{ kind: 'event', eventId: event.id, wire: wireJson(event) }]);
  });

  it.each(['hidden', 'offline'] as const)('keeps an explicit %s start inert until the real environment becomes eligible', async state => {
    const h = await harness(); await h.save();
    h.env.set(state === 'hidden' ? { visible: false } : { online: false });
    h.owner.start(); await h.owner.settled(); expect(h.attachments).toEqual([]); expect(h.sends).toEqual([]);
    h.env.set(state === 'hidden' ? { visible: true } : { online: true }); await h.owner.settled();
    expect(h.attachments).toHaveLength(1); expect(h.sends).toHaveLength(1);
  });

  it('checks revocation after the actual device-auth method getter closes its owner', async () => {
    const h = await harness(); h.owner.start(); await h.owner.settled();
    const attachment = h.attachments[0]!, actual = h.core.authenticateRelay.bind(h.core), called = vi.fn(actual);
    Object.defineProperty(h.core, 'authenticateRelay', { configurable: true, get() { void h.owner.close(); return called; } });
    const result = await attachment.authenticate({ endpoint: RELAY, challenge: 'getter retirement' }, new AbortController().signal);
    expect(result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(called).not.toHaveBeenCalled();
  });

  it('uses exact stored ciphertext while the actual writer progresses before I/O terminal and no fact counter changes', async () => {
    const h = await harness(), event = await h.save(), before = await h.store.events(), counter = await h.store.meta(META.counter);
    const response = deferred<AttemptOutcome>(); closes.push(async () => { response.resolve({ kind: 'unavailable', reason: 'closed' }); });
    h.setSend(() => response.promise); h.owner.start(); await h.transportEntered; await until(() => h.sends.length === 1);
    // Unrelated short metadata reads may coincide with dispatch. Prove that the
    // actual exclusive writer can run before this real producer's terminal.
    const observedCounter = await h.locks.withLock(`fathom-write-${dbName(h.s.fx.devices.mumPhone.pubkey)}`, () => h.store.meta(META.counter));
    expect(observedCounter).toBe(counter); expect(h.sends[0]!.signal.aborted).toBe(false);
    response.resolve({ kind: 'accepted' }); await h.owner.settled();
    expect(h.sends).toHaveLength(1); expect(h.sends[0]!.input.payload).toEqual({ kind: 'event', eventId: event.id, wire: wireJson(event) });
    expect(await h.store.events()).toEqual(before); expect(await h.store.meta(META.counter)).toBe(counter);
    expect((await h.store.outbox())[0]?.relays[RELAY]).toEqual({ state: 'ok', attempts: 0, nextAt: null });
    await h.owner.close(); expect(h.retired).toHaveLength(1); expect(h.env.listeners()).toBe(0); expect(h.errors).toEqual([]);
  });

  it('refuses actual read-only Core ownership and never opens its lazy transport', async () => {
    const h = await harness(), readonly = await openFathom(h.deps); closes.push(() => readonly.close());
    expect(readonly.writable).toBe(false); h.select(readonly); const owner = h.make(readonly); owner.start(); await owner.settled();
    expect(h.attachments).toEqual([]); expect(h.sends).toEqual([]);
  });

  it('keeps a late factory and its actual close quarantined across hide and foreground', async () => {
    const h = await harness(), factory = deferred<OutboxTransport>(), closed = deferred<void>();
    h.setLoad(async attachment => { h.attachments.push(attachment); return factory.promise; });
    closes.push(async () => { factory.resolve(h.transport()); closed.resolve(); });
    h.setRetire(() => closed.promise); h.owner.start(); await h.transportEntered;
    h.env.set({ visible: false }); h.env.set({ visible: true }); await flush(); expect(h.attachments).toHaveLength(1);
    factory.resolve(h.transport()); await flush(); expect(h.retired).toHaveLength(1);
    expect(h.attachments).toHaveLength(1); expect(h.sends).toEqual([]);
    h.setLoad(async attachment => { h.attachments.push(attachment); return h.transport(); }); closed.resolve(); await h.owner.settled();
    expect(h.attachments).toHaveLength(2); await h.owner.close(); expect(h.retired).toHaveLength(2);
  });

  it('publishes shared close before adapter reentry and owns a late constructed adapter until its real terminal', async () => {
    const h = await harness(), factory = deferred<OutboxTransport>(), retired = deferred<void>();
    closes.push(async () => { factory.resolve(h.transport()); retired.resolve(); });
    h.setLoad(async attachment => { h.attachments.push(attachment); return factory.promise; }); h.setRetire(() => retired.promise);
    h.owner.start(); await h.transportEntered;
    let reentered: Promise<void> | undefined, complete = false;
    const actual = h.owner.close(); actual.then(() => { complete = true; }); expect(h.owner.close()).toBe(actual);
    h.setRetire(() => { reentered = h.owner.close(); return retired.promise; });
    factory.resolve(h.transport()); await flush(); expect(h.retired).toHaveLength(1);
    expect(reentered).toBe(actual); expect(complete).toBe(false); expect(h.sends).toEqual([]);
    retired.resolve(); await actual; expect(complete).toBe(true); h.owner.start(); expect(h.attachments).toHaveLength(1);
  });

  it('reserves the same actual Core across owner instances until physical retirement', async () => {
    const h = await harness(), factory = deferred<OutboxTransport>();
    closes.push(async () => { factory.resolve(h.transport()); });
    h.setLoad(async attachment => { h.attachments.push(attachment); return factory.promise; }); h.owner.start(); await h.transportEntered;
    const closing = h.owner.close(), next = h.make(); closes.push(async () => { factory.resolve(h.transport()); }); next.start(); await flush(); expect(h.attachments).toHaveLength(1);
    factory.resolve(h.transport()); await closing;
    h.setLoad(async attachment => { h.attachments.push(attachment); return h.transport(); }); next.start(); await next.settled();
    expect(h.attachments).toHaveLength(2);
  });

  it('aborts offline work and waits for its physical response before a fresh online send, with no stale ACK', async () => {
    const h = await harness(), event = await h.save(), first = deferred<AttemptOutcome>(), second = deferred<AttemptOutcome>();
    closes.push(async () => { first.resolve({ kind: 'unavailable', reason: 'closed' }); second.resolve({ kind: 'unavailable', reason: 'closed' }); });
    h.setSend(() => h.sends.length === 1 ? first.promise : second.promise);
    h.owner.start(); await h.transportEntered; await until(() => h.sends.length === 1); h.env.set({ online: false });
    expect(h.sends[0]!.signal.aborted).toBe(true); h.env.set({ online: true }); await flush(); expect(h.attachments).toHaveLength(1);
    first.resolve({ kind: 'accepted' }); await until(() => h.sends.length === 2);
    const row = (await h.store.outbox()).find(row => row.ref === event.id)!;
    expect(row.relays[RELAY]?.state).not.toBe('ok'); expect(row.relays[RELAY]?.attempts ?? 0).toBe(0);
    second.resolve({ kind: 'accepted' }); await h.owner.settled(); expect((await h.store.outbox())[0]?.relays[RELAY]?.state).toBe('ok');
    expect(h.sends.map(send => send.input.payload)).toEqual([h.sends[0]!.input.payload, h.sends[0]!.input.payload]);
  });

  it('cannot resurrect an erased actual source and typed queue from a late accepted response', async () => {
    const h = await harness(), event = await h.save(), response = deferred<AttemptOutcome>();
    closes.push(async () => { response.resolve({ kind: 'unavailable', reason: 'closed' }); }); h.setSend(() => response.promise);
    h.owner.start(); await h.transportEntered; await until(() => h.sends.length === 1);
    await h.store.commit({ events: { del: [event.id] }, outbox: { del: [outboxKeyOf({ type: 'event', ref: event.id })] },
      deleted: { put: [{ id: event.id, type: 'event', author: event.pubkey, c: readFactTags(event)!.counter, at: NOW }] } });
    response.resolve({ kind: 'accepted' }); await h.owner.settled();
    expect((await h.store.events()).some(row => row.id === event.id)).toBe(false); expect(await h.store.outbox()).toEqual([]);
    expect((await h.store.deletedRows()).some(row => row.type === 'event' && row.id === event.id)).toBe(true);
  });

  it('delegates real device authentication with exact challenge and no durable queue or counter change', async () => {
    const h = await harness(); h.owner.start(); await h.owner.settled(); const before = await h.store.readAll();
    const result = await h.attachments[0]!.authenticate({ endpoint: RELAY, challenge: 'actual scoped challenge' }, new AbortController().signal);
    expect(result.kind).toBe('signed');
    if (result.kind === 'signed') expect(verifySignedEvent(parseWire(result.eventWire))).toMatchObject({ id: result.eventId,
      kind: 22242, pubkey: h.s.fx.devices.mumPhone.pubkey, tags: [['relay', RELAY], ['challenge', 'actual scoped challenge']] });
    expect(await h.store.readAll()).toEqual(before); expect(h.errors).toEqual([]);
  });

  it('hides a real already-produced authentication signature after cancellation and drains its actual return', async () => {
    const h = await harness(); h.owner.start(); await h.owner.settled();
    const signed = deferred<RelayAuthResult>(), release = deferred<void>(), actual = h.core.authenticateRelay.bind(h.core);
    closes.push(async () => { release.resolve(); });
    vi.spyOn(h.core, 'authenticateRelay').mockImplementation(async (input, signal) => {
      const result = await actual(input, signal); signed.resolve(result); await release.promise; return result;
    });
    const result = h.attachments[0]!.authenticate({ endpoint: RELAY, challenge: 'real late signature' }, new AbortController().signal);
    expect((await signed.promise).kind).toBe('signed');
    let done = false; const closing = h.owner.close().then(() => { done = true; }); await flush(); expect(done).toBe(false);
    release.resolve(); expect(await result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); await closing;
  });

  it('revokes old attachment configuration and authentication when the selected Core changes', async () => {
    const h = await harness(); h.owner.start(); await h.owner.settled(); const attachment = h.attachments[0]!;
    const auth = vi.spyOn(h.core, 'authenticateRelay'); h.select(null); h.owner.changed();
    expect(attachment.active()).toBe(false); expect(attachment.configuration()).toBeNull();
    expect(await attachment.authenticate({ endpoint: RELAY, challenge: 'retired' }, new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    expect(auth).not.toHaveBeenCalled(); await h.owner.settled(); expect(h.retired).toHaveLength(1);
  });

  it('tracks the actual device-auth writer wait through cancellation even after transport close', async () => {
    const h = await harness(); h.owner.start(); await h.owner.settled(); const attachment = h.attachments[0]!;
    const release = await h.locks.tryHold(`fathom-write-${dbName(h.s.fx.devices.mumPhone.pubkey)}`); expect(release).not.toBeNull(); closes.push(async () => { release?.release(); });
    const actualAuth = vi.spyOn(h.core, 'authenticateRelay');
    const result = attachment.authenticate({ endpoint: RELAY, challenge: 'actual queued auth' }, new AbortController().signal);
    await until(() => actualAuth.mock.calls.length === 1); await setImmediate();
    let done = false; const closing = h.owner.close().then(() => { done = true; }); await flush();
    expect(done).toBe(false); release!.release(); expect(await result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); await closing;
  });

  it('holds actual media without trusted consent before transport while unrelated eligible text still sends', async () => {
    const h = await harness(2, true, false), bytes = new Uint8Array(32).fill(19), hash = toHex(sha256(bytes));
    const saved = await h.core.save({ vaultOwner: h.s.fx.people.mum.pubkey, tierName: 'private', content: { type: 'entry', item: '99'.repeat(16),
      op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'media waits for physical auth ownership', media: [{ media_id: 'bc'.repeat(16),
        type: 'photo', mime: 'image/jpeg', size: bytes.length, sha256: hash, key: 'cd'.repeat(32) }] } }, blobs: [{ sha256: hash, bytes }] });
    expect(saved.ok).toBe(true); const text = await h.save(), metadata = await h.core.outbox().read();
    expect(metadata.rows.find(row => row.row.type === 'blob' && row.row.ref === hash)?.media?.kind).toBe('blocked');
    const auth = vi.spyOn(h.core, 'beginBlobUploadAuthentication'); h.owner.start(); await h.owner.settled();
    expect(h.sends.map(send => send.input.payload.kind === 'event' ? send.input.payload.eventId : 'blob')).toEqual([text.id]);
    expect(auth).not.toHaveBeenCalled();
    const row = (await h.store.outbox()).find(row => row.type === 'blob' && row.ref === hash)!;
    expect(row.relays[MEDIA]?.state).not.toBe('ok'); expect(row.relays[MEDIA]?.attempts ?? 0).toBe(0);
  });

  it('keeps actual newly staged gift wraps blocked while publishing an eligible saved fact', async () => {
    const h = await harness(), event = await h.save();
    const staged = await h.core.ensureRecordFanout({ expectedRecord: h.core.snapshot()!.ledger.record.eventId });
    expect(staged.kind).toBe('committed');
    const wraps = (await h.store.events()).filter(row => row.kind === 1059); expect(wraps.length).toBeGreaterThan(0);
    h.owner.start(); await h.owner.settled();
    expect(h.sends.map(send => send.input.payload.kind === 'event' ? send.input.payload.eventId : null)).toEqual([event.id]);
    const snapshot = await h.core.outbox().read();
    for (const wrap of wraps) expect(snapshot.rows.find(row => row.row.ref === wrap.id)?.source).toEqual({ kind: 'blocked', reason: 'unknown-wrap-provenance' });
  });

  it('publishes the same close promise before a genuine admitted send abort callback reenters', async () => {
    const h = await harness(), response = deferred<AttemptOutcome>(); await h.save();
    closes.push(async () => { response.resolve({ kind: 'unavailable', reason: 'closed' }); }); h.setSend(() => response.promise);
    h.owner.start(); await h.transportEntered; await until(() => h.sends.length === 1);
    let reentered: Promise<void> | undefined;
    h.sends[0]!.signal.addEventListener('abort', () => { reentered = h.owner.close(); }, { once: true });
    const closing = h.owner.close(); expect(reentered).toBe(closing); expect(h.sends[0]!.signal.aborted).toBe(true);
    response.resolve({ kind: 'accepted' }); await closing;
    expect((await h.store.outbox())[0]?.relays[RELAY]?.state).not.toBe('ok');
  });

  it('checks retirement again after the actual adapter send method getter closes its owner', async () => {
    const h = await harness(); await h.save();
    h.setLoad(async attachment => {
      h.attachments.push(attachment); const transport = h.transport(), send = transport.send;
      Object.defineProperty(transport, 'send', { get() { void h.owner.close(); return send; } });
      return transport;
    });
    h.owner.start(); await h.owner.settled();
    expect(h.sends).toEqual([]); expect(h.retired).toHaveLength(1);
  });

  it('holds uncertain partial driver subscriptions when the actual adapter rejects construction', async () => {
    const h = await harness();
    h.setLoad(async attachment => {
      h.attachments.push(attachment); const transport = h.transport();
      transport.subscribeConnection = () => { throw false; }; return transport;
    });
    h.owner.start(); await h.owner.settled(); expect(h.retired).toHaveLength(1);
    h.env.set({ visible: false }); h.env.set({ visible: true }); h.owner.start(); await flush();
    expect(h.attachments).toHaveLength(1); const result = await outcome(h.owner.close());
    expect('error' in result).toBe(true); if ('error' in result) expect(result.error).toBe(false);
    const next = h.make(); next.start(); await flush(); expect(h.attachments).toHaveLength(1);
  });

  it.each([false, 0, '', undefined])('keeps an actual close failure sticky even when its cause is %s', async cause => {
    const h = await harness(); h.setRetire(async () => { throw cause; }); h.owner.start(); await h.owner.settled();
    h.env.set({ visible: false }); await h.owner.settled(); h.env.set({ visible: true }); h.owner.start(); await flush();
    expect(h.attachments).toHaveLength(1); const result = await outcome(h.owner.close()); expect('error' in result).toBe(true);
    if ('error' in result) expect(result.error).toBe(cause);
    expect(h.errors.some(error => Object.is(error, cause))).toBe(true);
    const next = h.make(); next.start(); await flush(); expect(h.attachments).toHaveLength(1);
  });

  it('refuses stale metadata after an actual mode2 record extension before any transport attachment, and reads again for the new record (R5-05)', async () => {
    const h = await harness(), original = h.core.outbox(), read = original.read.bind(original), gate = deferred<void>();
    closes.push(async () => { gate.resolve(); });
    let entered = false; const spy = vi.spyOn(original, 'read').mockImplementationOnce(async () => { const value = await read(); entered = true; await gate.promise; return value; });
    h.owner.start(); await until(() => entered); await h.mode(2); gate.resolve(); await h.owner.settled();
    // The stale read attaches nothing; the lane reads again for the record that moved and attaches with that, with no other trigger (R5-05: the notifications
    // of the record change came while the read was out, when there was no driver to nudge).
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2); expect(h.attachments).toHaveLength(1); expect(h.sends).toEqual([]);
  });
});

describe('the publish lane\'s transport pause around a gift wrap in flight (spec 05 §6)', () => {
  function harness(inFlight: boolean) {
    let settle!: () => void; const settled = new Promise<void>(yes => { settle = yes; });
    const wraps = { inFlight: () => inFlight, pause: vi.fn(() => settled) } as unknown as WrapPublisher;
    const pool = vi.fn(), state = { closing: false };
    const pausing = deferredTransportPause({ wraps: () => wraps, pause: pool, closing: () => state.closing, report: vi.fn() });
    return { wraps, pool, state, pausing, settle };
  }
  it('pauses the pool at once when no wrap is in flight', () => {
    const h = harness(false);
    h.pausing.pause();
    expect(h.wraps.pause).toHaveBeenCalledOnce(); expect(h.pool).toHaveBeenCalledOnce();
  });
  it('waits for a wrap in flight to settle before pausing the pool', async () => {
    const h = harness(true);
    h.pausing.pause(); await setImmediate();
    expect(h.pool).not.toHaveBeenCalled();
    h.settle(); await setImmediate();
    expect(h.pool).toHaveBeenCalledOnce();
  });
  it('drops a deferred pause once the driver has sent again (a configuration change pauses, then starts a new round)', async () => {
    const h = harness(true);
    h.pausing.pause(); h.pausing.resumed();
    h.settle(); await setImmediate();
    expect(h.pool).not.toHaveBeenCalled();
  });
  it('drops a deferred pause once the transport is closing', async () => {
    const h = harness(true);
    h.pausing.pause(); h.state.closing = true;
    h.settle(); await setImmediate();
    expect(h.pool).not.toHaveBeenCalled();
  });
});

describe('the back-off of a copy that failed (spec 05 §5)', () => {
  /** One saved fact whose send failed three times (5, 10 and 20 s): its next try is 20 s away, and the relay answers from here. */
  async function failedThreeTimes(answer: AttemptOutcome = { kind: 'error', code: 'connection' }) {
    const h = await harness(), event = await h.save();
    h.setSend(async () => answer); h.owner.start(); await h.owner.settled();
    for (const wait of [5_000, 10_000]) { await h.clock.advance(wait); await h.owner.settled(); }
    const receipt = async () => (await h.store.outbox()).find(row => row.ref === event.id)!.relays[RELAY]!;
    expect(h.sends).toHaveLength(3); expect(await receipt()).toMatchObject({ attempts: 3, nextAt: h.clock.nowSeconds() + 20 });
    h.setSend(async () => ({ kind: 'accepted' }));
    return { ...h, receipt };
  }

  it('starts again each time the app comes back, though each return makes a new driver', async () => {
    const h = await failedThreeTimes();
    h.env.set({ visible: false }); await h.owner.settled(); await h.clock.advance(1_000);
    h.env.set({ visible: true }); await h.owner.settled();
    expect(h.sends).toHaveLength(4); expect((await h.receipt()).state).toBe('ok');
  });

  it('starts again for a later owner over the same Core', async () => {
    const h = await failedThreeTimes(); await h.owner.close();
    const next = h.make(); next.start(); await next.settled();
    expect(h.sends).toHaveLength(4); expect((await h.receipt()).state).toBe('ok');
  });

  it('stays as it is when a new family record makes the new driver: nobody came back', async () => {
    const h = await failedThreeTimes(); await h.mode(2); await h.owner.settled();
    expect(h.attachments).toHaveLength(2); expect(h.sends).toHaveLength(3); expect((await h.receipt()).attempts).toBe(3);
  });

  it('starts again on Sync now, but not where the relay asked for the wait', async () => {
    const h = await failedThreeTimes(); h.owner.start(); await h.owner.settled();
    expect(h.sends).toHaveLength(4); expect((await h.receipt()).state).toBe('ok');
    const limited = await failedThreeTimes({ kind: 'refused', note: 'rate-limited: slow down' }); limited.owner.start(); await limited.owner.settled();
    expect(limited.sends).toHaveLength(3); expect(await limited.receipt()).toMatchObject({ state: 'refused', attempts: 3 });
  });

  describe('where the relay asked for the wait', () => {
    const limited = () => failedThreeTimes({ kind: 'refused', note: 'rate-limited: slow down' });
    it('stands when sending is stopped and asked for again while the app stays on the screen', async () => {
      const h = await limited(); await h.owner.close();
      const next = h.make(); next.start(); await next.settled();
      expect(h.sends).toHaveLength(3); expect(await h.receipt()).toMatchObject({ state: 'refused', attempts: 3 });
    });
    it('stands when the connection returns', async () => {
      const h = await limited(); h.env.set({ online: false }); await h.owner.settled();
      h.env.set({ online: true }); await h.owner.settled();
      expect(h.sends).toHaveLength(3); expect(await h.receipt()).toMatchObject({ state: 'refused', attempts: 3 });
    });
    it('ends when the app comes back, also to an owner made while it was away', async () => {
      const same = await limited(); same.env.set({ visible: false }); await same.owner.settled(); same.env.set({ visible: true }); await same.owner.settled();
      expect(same.sends).toHaveLength(4);
      const h = await limited(); h.env.set({ visible: false }); await h.owner.close();
      const next = h.make(); next.start(); await next.settled(); expect(h.sends).toHaveLength(3);
      h.env.set({ visible: true }); await next.settled(); expect(h.sends).toHaveLength(4);
    });
  });
});

it('an upload cut short on one media server is tried on the next one when the app comes back (spec 05 §5)', async () => {
  const STALLED = 'https://a.media.example', GOOD = 'https://b.media.example';
  const h = await harness(2, true, true, [RELAY], [STALLED, GOOD]), bytes = new Uint8Array(32).fill(19), hash = toHex(sha256(bytes));
  const saved = await h.core.save({ vaultOwner: h.s.fx.people.mum.pubkey, tierName: 'private', content: { type: 'entry', item: '99'.repeat(16),
    op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'one photo', media: [{ media_id: 'bc'.repeat(16),
      type: 'photo', mime: 'image/jpeg', size: bytes.length, sha256: hash, key: 'cd'.repeat(32) }] } }, blobs: [{ sha256: hash, bytes }] });
  expect(saved.ok).toBe(true);
  h.setSend((input, signal) => input.endpoint.id === STALLED
    ? new Promise(resolve => { signal.addEventListener('abort', () => resolve({ kind: 'unavailable', reason: 'cancelled' }), { once: true }); }) : Promise.resolve({ kind: 'accepted' }));
  h.owner.start(); await until(() => h.sends.length === 1); expect(h.sends[0]!.input.endpoint.id).toBe(STALLED);
  h.env.set({ visible: false }); await h.owner.settled(); h.env.set({ visible: true }); await until(() => h.sends.length >= 2);
  expect(h.sends[1]!.input.endpoint.id).toBe(GOOD);
  await until(async () => (await h.store.outbox()).find(row => row.type === 'blob' && row.ref === hash)?.relays[GOOD]?.state === 'ok');
});

describe('a relay that never answers (spec 05 §5, facts first)', () => {
  const DEAD = 'wss://silent.example', TIMEOUT_MS = 10_000;
  type Sent = { endpoint: string; kind: 'fact' | 'wrap' | 'upload'; id: string; at: number };
  /** The real Core, session, driver and wrap half over a transport on which DEAD takes `TIMEOUT_MS` of fake time per send and then times out. */
  async function silent(media = false) {
    const h = await harness(2, media, media, [RELAY, DEAD]), sent: Sent[] = [];
    const answer = (endpoint: string, signal: AbortSignal): Promise<AttemptOutcome> => endpoint === DEAD
      ? new Promise(resolve => { h.clock.schedule(TIMEOUT_MS, () => resolve({ kind: 'error', code: 'timeout' }));
        signal.addEventListener('abort', () => resolve({ kind: 'unavailable', reason: 'cancelled' }), { once: true }); }) : Promise.resolve({ kind: 'accepted' });
    const note = (kind: Sent['kind'], input: Parameters<OutboxTransport['send']>[0]): void => {
      sent.push({ endpoint: input.endpoint.id, kind, id: input.payload.kind === 'event' ? input.payload.eventId : input.payload.sha256, at: h.clock.nowSeconds() }); };
    h.setLoad(async attachment => {
      h.attachments.push(attachment);
      const publish = (input: Parameters<OutboxTransport['send']>[0], signal: AbortSignal) => { note('wrap', input); const result = answer(input.endpoint.id, signal); return { result, settled: result.then(() => {}) }; };
      return Object.assign(h.transport(), { send(input: Parameters<OutboxTransport['send']>[0], signal: AbortSignal): Promise<AttemptOutcome> {
        // A media server that takes the bytes and says nothing: only a stop ends the upload.
        if (input.payload.kind === 'blob') { note('upload', input); return new Promise(resolve => { signal.addEventListener('abort', () => resolve({ kind: 'unavailable', reason: 'cancelled' }), { once: true }); }); }
        note('fact', input); return answer(input.endpoint.id, signal); },
        beginFactPublication: publish, beginIdentityPublication: publish });
    });
    /** Real reads, proofs and modules loaded on first use take turns, not fake time: they get them while the clock stands still. */
    const turns = async (enough: () => boolean, most = 3_000): Promise<void> => { for (let n = 0; n < most && !enough(); n++) { await vi.dynamicImportSettled(); await setImmediate(); } };
    const pass = async (seconds: number): Promise<void> => { for (let i = 0; i < seconds; i++) { await h.clock.advance(1_000); await turns(() => false, 12); } };
    return { ...h, sent, pass, turns };
  }

  it('delays a staged gift wrap by at most the send in flight, however many facts that relay has not taken', async () => {
    const h = await silent();
    for (let i = 0; i < 70; i++) await h.save();
    // The other relay has every fact already.
    const rows = await h.store.outbox();
    await h.store.commit({ outbox: { put: rows.map(row => ({ ...row, relays: { [RELAY]: { state: 'ok' as const, attempts: 0, nextAt: null } } })) } });
    h.owner.start(); await h.turns(() => h.sent.length > 0);
    const started = h.sent[0]!.at; expect(h.sent[0]).toMatchObject({ endpoint: DEAD, kind: 'fact' });
    await h.pass(TIMEOUT_MS / 1000 + 1); await h.turns(() => h.sent.some(value => value.kind === 'wrap'));
    const first = h.sent.find(value => value.kind === 'wrap');
    expect(first?.endpoint).toBe(RELAY); expect(first!.at - started).toBeLessThanOrEqual(TIMEOUT_MS / 1000 + 1);
    // Facts first on each relay still: nothing but facts goes where facts are due.
    expect(h.sent.filter(value => value.kind === 'wrap' && value.endpoint === DEAD)).toEqual([]);
  }, 60_000);

  it('sends a staged gift wrap while an upload hangs on a media server', async () => {
    const h = await silent(true), bytes = new Uint8Array(32).fill(23), hash = toHex(sha256(bytes));
    expect((await h.core.save({ vaultOwner: h.s.fx.people.mum.pubkey, tierName: 'private', content: { type: 'entry', item: '98'.repeat(16),
      op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'one photo', media: [{ media_id: 'bd'.repeat(16),
        type: 'photo', mime: 'image/jpeg', size: bytes.length, sha256: hash, key: 'cd'.repeat(32) }] } }, blobs: [{ sha256: hash, bytes }] })).ok).toBe(true);
    h.owner.start(); await h.turns(() => h.sent.some(value => value.kind === 'upload'));
    const started = h.sent[0]!.at; expect(h.sent.map(value => value.kind)).toEqual(['upload']);
    await h.pass(3); await h.turns(() => h.sent.some(value => value.kind === 'wrap'));
    const first = h.sent.find(value => value.kind === 'wrap');
    expect(first).toBeDefined(); expect(first!.at - started).toBeLessThanOrEqual(3);
    expect(h.sent.filter(value => value.kind === 'upload')).toHaveLength(1);
  }, 60_000);
});
