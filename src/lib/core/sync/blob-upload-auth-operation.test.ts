import { sha256 } from '@noble/hashes/sha2.js';
import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex, toHex } from '../bytes';
import { verifySignedEvent } from '../events/event';
import { readFactTags } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import { rootKeyName } from '../keys/keyring';
import { rootFingerprint } from '../keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom } from '../session';
import { memoryStore } from '../store/memory';
import { dbName, META } from '../store/store';
import { planOutbox } from './outbox';
import type { BlobUploadAuthOperation, BlobUploadAuthResult } from './blob-upload-auth-types';

const NOW = 1_800_000_000, MEDIA = 'https://media.example', RELAY = 'wss://relay.example';
const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of closing.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
async function turn() { await setImmediate(); for (let i = 0; i < 80; i++) await Promise.resolve(); }
function observe(operation: BlobUploadAuthOperation) { closing.push(() => operation.settled.catch(() => {})); return operation; }

async function harness(beforeOutbox?: () => void) {
  const s = scenario(); s.standardFamily();
  const store = memoryStore(), keys = memoryKeyStore(), locks = inProcessLocks();
  for (const vault of Object.values(s.fx.vaults)) await keys.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  const records = [...s.fx.recordEvents];
  records.push(s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(records.at(-1)!.content), version: 3,
    storage: { mode: 2, relays: [RELAY], media: [MEDIA] } }) }));
  await store.commit({ events: { put: s.events.map(event => { const tags = readFactTags(event); return { id: event.id, wire: wireJson(event), kind: event.kind,
    author: event.pubkey, v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: true, storedAt: NOW }; }) }, meta: await sealedMeta(keys, {
      [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)),
    }) });
  const clock = fixedClock(NOW);
  let decision: 'upload' | 'unknown' = 'upload';
  const f = await openFathom({ store, keyStore: keys, locks, clock, rng: insecureSeededRng('owned-upload-auth'),
    device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey, signer: null, outboxEndpoints: browserEndpointCodec,
    outboxMediaPolicy: { revision: () => 'actual-fixture-consent', decide: () => decision } }); closing.push(() => f.close());
  const bytes = new Uint8Array(32).fill(37), hash = toHex(sha256(bytes));
  const saved = await f.save({ vaultOwner: s.fx.people.mum.pubkey, tierName: 'private', content: { type: 'entry', item: 'ac'.repeat(16), op: 'create',
    set: { date: '2026-01-01', mode: 'write', text: 'actual owned upload authentication', media: [{ media_id: 'bc'.repeat(16), type: 'photo', mime: 'image/jpeg',
      size: bytes.length, sha256: hash, key: 'cd'.repeat(32) }] } }, blobs: [{ sha256: hash, bytes }] }); expect(saved.ok).toBe(true);
  beforeOutbox?.();
  const port = f.outbox(), image = await port.read();
  const plan = planOutbox({ nowSec: NOW, snapshot: image, active: true, reserved: [], cursors: { event: null, blob: null } });
  const candidate = plan.dispatch.find(value => value.key.type === 'blob'); expect(candidate).toBeDefined();
  const prepared = await port.prepare(candidate!, image.configuration.revision); expect(prepared.kind).toBe('ready');
  if (prepared.kind !== 'ready') throw new Error(JSON.stringify(prepared));
  return { s, f, store, keys, locks, clock, port, token: prepared.attempt.token, hash, write: `fathom-write-${dbName(s.fx.devices.mumPhone.pubkey)}`,
    decision: (value: typeof decision) => { decision = value; } };
}
function signed(value: BlobUploadAuthResult) {
  expect(value.kind).toBe('signed'); if (value.kind !== 'signed') throw new Error(value.reason);
  return { value, event: verifySignedEvent(parseWire(value.eventWire))! };
}

describe('owned actual Core upload authentication', () => {
  it('returns one actual device credential with a separate physical completion and no durable mutation', async () => {
    const h = await harness(), before = await h.store.readAll(), counter = await h.store.meta(META.counter);
    const operation = observe(h.f.beginBlobUploadAuthentication(h.token)); expect(Object.isFrozen(operation)).toBe(true);
    const { value, event } = signed(await operation.result); await operation.settled;
    expect(event).toMatchObject({ id: value.eventId, kind: 24242, pubkey: h.s.fx.devices.mumPhone.pubkey,
      tags: [['t', 'upload'], ['x', h.hash], ['server', 'media.example'], ['expiration', String(NOW + 900)]] });
    expect(await h.store.readAll()).toEqual(before); expect(await h.store.meta(META.counter)).toBe(counter);
  });

  it('cancels promptly while the actual opaque read and physical completion remain pending', async () => {
    const h = await harness(), entered = deferred<void>(), release = deferred<void>(), caller = new AbortController(), read = h.store.readAll.bind(h.store);
    vi.spyOn(h.store, 'readAll').mockImplementationOnce(async () => { entered.resolve(); await release.promise; return read(); });
    const operation = observe(h.f.beginBlobUploadAuthentication(h.token, caller.signal));
    try {
      await entered.promise; caller.abort(); expect(await operation.result).toEqual({ kind: 'unavailable', reason: 'cancelled' });
      expect(await h.locks.withLock(h.write, async () => 'actual writer acquired')).toBe('actual writer acquired');
      let retired = false; void operation.settled.then(() => { retired = true; }); await turn(); expect(retired).toBe(false);
    } finally { release.resolve(); }
    await operation.settled;
  });

  it('owns the real queued writer after cancellation without later Store reads', async () => {
    const h = await harness(), entered = deferred<void>(), release = deferred<void>(), caller = new AbortController();
    const holding = h.locks.withLock(h.write, async () => { entered.resolve(); await release.promise; }); await entered.promise;
    const read = vi.spyOn(h.store, 'readAll'), operation = observe(h.f.beginBlobUploadAuthentication(h.token, caller.signal));
    try {
      caller.abort(); expect(await operation.result).toEqual({ kind: 'unavailable', reason: 'cancelled' });
      let retired = false; void operation.settled.then(() => { retired = true; }); await turn(); expect(retired).toBe(false); expect(read).not.toHaveBeenCalled();
    } finally { release.resolve(); }
    await holding; await operation.settled; expect(read).not.toHaveBeenCalled();
  });

  it('keeps real Core close prompt and still observes an actual read that outlives it', async () => {
    const h = await harness(), entered = deferred<void>(), release = deferred<void>(), read = h.store.readAll.bind(h.store);
    vi.spyOn(h.store, 'readAll').mockImplementationOnce(async () => { entered.resolve(); await release.promise; return read(); });
    const operation = observe(h.f.beginBlobUploadAuthentication(h.token));
    try {
      await entered.promise; await h.f.close(); expect(await operation.result).toEqual({ kind: 'unavailable', reason: 'closed' });
      let retired = false; void operation.settled.then(() => { retired = true; }); await turn(); expect(retired).toBe(false);
    } finally { release.resolve(); }
    await operation.settled;
  });

  it('retains four physical slots after logical cancellation and refuses a fifth before caller getters', async () => {
    const h = await harness(), entered = deferred<void>(), release = deferred<void>();
    const holding = h.locks.withLock(h.write, async () => { entered.resolve(); await release.promise; }); await entered.promise;
    const callers = Array.from({ length: 4 }, () => new AbortController());
    const overflow = new AbortController();
    const operations = callers.map(caller => observe(h.f.beginBlobUploadAuthentication(h.token, caller.signal)));
    try {
      callers[0]!.abort(); expect(await operations[0]!.result).toEqual({ kind: 'unavailable', reason: 'cancelled' });
      let actualOverflow: BlobUploadAuthResult | undefined;
      const nativeFifth = observe(h.f.beginBlobUploadAuthentication(h.token, overflow.signal));
      void nativeFifth.result.then(value => { actualOverflow = value; });
      await turn(); expect(actualOverflow).toEqual({ kind: 'unavailable', reason: 'auth-unavailable' }); await nativeFifth.settled;
      let touched = 0; const signal = Object.defineProperty({}, 'aborted', { get() { touched++; throw false; } }) as AbortSignal;
      const fifth = observe(h.f.beginBlobUploadAuthentication(h.token, signal));
      expect(await fifth.result).toEqual({ kind: 'unavailable', reason: 'auth-unavailable' }); await fifth.settled; expect(touched).toBe(0);
    } finally { overflow.abort(); for (const caller of callers) caller.abort(); release.resolve(); }
    await holding; await Promise.all(operations.map(operation => operation.settled));
    signed(await observe(h.f.beginBlobUploadAuthentication(h.token)).result);
  });

  it('rejects a non-native signal without invoking its getters or starting Store work', async () => {
    const h = await harness(), read = vi.spyOn(h.store, 'readAll'); let touched = 0;
    const signal = Object.defineProperty({}, 'aborted', { get() { touched++; throw false; } }) as AbortSignal;
    const operation = observe(h.f.beginBlobUploadAuthentication(h.token, signal));
    expect(await operation.result).toEqual({ kind: 'unavailable', reason: 'invalid-signal' }); await operation.settled;
    expect(touched).toBe(0); expect(read).not.toHaveBeenCalled();
  });

  it('uses actual abort state despite a caller shadowing the aborted property', async () => {
    const h = await harness(), caller = new AbortController(); caller.abort(); Object.defineProperty(caller.signal, 'aborted', { value: false });
    const read = vi.spyOn(h.store, 'readAll'), operation = observe(h.f.beginBlobUploadAuthentication(h.token, caller.signal));
    expect(await operation.result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); await operation.settled; expect(read).not.toHaveBeenCalled();
  });

  it('keeps cloned tokens invalid and repeats actual consent checks on cached credentials', async () => {
    const h = await harness(), copied = observe(h.f.beginBlobUploadAuthentication({ ...h.token }));
    expect(await copied.result).toEqual({ kind: 'unavailable', reason: 'invalid-token' }); await copied.settled;
    const first = signed(await observe(h.f.beginBlobUploadAuthentication(h.token)).result);
    h.decision('unknown'); const denied = observe(h.f.beginBlobUploadAuthentication(h.token));
    expect(await denied.result).toEqual({ kind: 'unavailable', reason: 'not-uploadable' }); await denied.settled;
    h.decision('upload'); const resumed = observe(h.f.beginBlobUploadAuthentication(h.token));
    expect(signed(await resumed.result).value.eventWire).toBe(first.value.eventWire); await resumed.settled;
  });

  it('fences actual abort after native listener cleanup before credential disclosure', async () => {
    const caller = new AbortController(), remove = AbortSignal.prototype.removeEventListener; let armed = true;
    const h = await harness(() => {
      vi.spyOn(AbortSignal.prototype, 'removeEventListener').mockImplementation(function (this: AbortSignal, ...args) {
        remove.apply(this, args); if (this === caller.signal && armed) { armed = false; caller.abort(); }
      });
    });
    const operation = observe(h.f.beginBlobUploadAuthentication(h.token, caller.signal));
    expect(await operation.result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); await operation.settled;
    const live = observe(h.f.beginBlobUploadAuthentication(h.token)); signed(await live.result); await live.settled;
  });

  it('rechecks actual consent after native listener cleanup rather than returning the cached credential', async () => {
    const caller = new AbortController(), remove = AbortSignal.prototype.removeEventListener; let armed = true, change = () => {};
    const h = await harness(() => {
      vi.spyOn(AbortSignal.prototype, 'removeEventListener').mockImplementation(function (this: AbortSignal, ...args) {
        remove.apply(this, args); if (this === caller.signal && armed) { armed = false; change(); }
      });
    }); change = () => h.decision('unknown');
    const operation = observe(h.f.beginBlobUploadAuthentication(h.token, caller.signal));
    expect(await operation.result).toEqual({ kind: 'unavailable', reason: 'not-uploadable' }); await operation.settled;
  });

  it.each([
    { name: 'expiry', now: NOW + 900, reason: 'authorization-expired' },
    { name: 'rollback', now: NOW - 1, reason: 'clock-rollback' },
    { name: 'invalid', now: Number.NaN, reason: 'invalid-clock' },
  ])('rechecks actual $name clock after native listener cleanup before credential disclosure', async ({ now, reason }) => {
    const caller = new AbortController(), remove = AbortSignal.prototype.removeEventListener; let armed = true, change = () => {};
    const h = await harness(() => {
      vi.spyOn(AbortSignal.prototype, 'removeEventListener').mockImplementation(function (this: AbortSignal, ...args) {
        remove.apply(this, args); if (this === caller.signal && armed) { armed = false; change(); }
      });
    }); change = () => { vi.spyOn(h.clock, 'nowSeconds').mockReturnValue(now); };
    const operation = observe(h.f.beginBlobUploadAuthentication(h.token, caller.signal));
    expect(await operation.result).toEqual({ kind: 'unavailable', reason }); await operation.settled;
  });

  it('keeps private scope observation inaccessible through extra public arguments', async () => {
    const h = await harness();
    for (const target of [h.f, h.port]) {
      let exposed = false;
      const method = Reflect.get(target, 'authenticateBlobUpload');
      const result = await Reflect.apply(method, target, [h.token, undefined, () => { exposed = true; }]) as BlobUploadAuthResult;
      signed(result); expect(exposed).toBe(false);
    }
  });
});
