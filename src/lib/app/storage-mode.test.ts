import { describe, expect, it } from 'vitest';
import { addChild, familyWorld, SAM, until } from '../../../test/fakes/family-world';
import { signDeterministic } from '../../../test/deterministic-sign';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { familyFact, latestRecordEvent, nextRecord } from './records';
import { STORAGE_MODE_NAME, STORAGE_TRANSITION_NAME, writeSealedJson } from './key-names';
import { memoryKeyStore, type KeyStore } from '../core/ports';
import { readOldRelays } from './old-relays';
import type { SessionHost, SessionKeyStore } from './runtime-ports';
import { beginStorageMode, cancelStorageMode, normalizeStorage, OLD_RELAY_REPAIR_DAYS, peekStorageMode, peekStorageTransitions, readStorageMode, readStorageTransitions, runStorageMode, runStorageSeed } from './storage-mode';

const signal = () => new AbortController().signal;
const A = 'wss://relay.one.example';
const B = 'wss://relay.two.example';
const C = 'wss://relay.three.example';
const M = 'https://media.one.example';
const two = { mode: 2 as const, relays: [B, A], media: [M] };

describe('storage choice (spec 05 §1)', () => {
  const codec = browserEndpointCodec;
  it('accepts mode 1 without servers', () => {
    expect(normalizeStorage(codec, { mode: 1 })).toEqual({ ok: true, storage: { mode: 1 } });
  });
  it('trims, canonicalises, sorts and removes duplicates', () => {
    expect(normalizeStorage(codec, { mode: 2, relays: [` ${B} `, A, 'wss://RELAY.one.example/', '', A], media: [`${M}/`, M] })).toEqual({
      ok: true, storage: { mode: 2, relays: [A, B], media: [M] },
    });
  });
  it('needs at least one relay, counting a repeated address once', () => {
    expect(normalizeStorage(codec, { mode: 2, relays: [A, A, 'wss://relay.one.example/'], media: [] })).toEqual({ ok: true, storage: { mode: 2, relays: [A], media: [] } });
    expect(normalizeStorage(codec, { mode: 2, relays: [' ', ''], media: [] })).toEqual({ ok: false, reason: 'too-few-relays' });
    expect(normalizeStorage(codec, { mode: 2, relays: [], media: [] })).toEqual({ ok: false, reason: 'too-few-relays' });
  });
  it('allows no media server at all', () => {
    expect(normalizeStorage(codec, { mode: 2, relays: [A, B], media: [] })).toMatchObject({ ok: true });
  });
  it.each([
    ['a relay that is not wss', { relays: [A, 'https://relay.example'], media: [] }, 'invalid-relay', 'https://relay.example'],
    ['a relay with a fragment', { relays: [A, 'wss://relay.example/#x'], media: [] }, 'invalid-relay', 'wss://relay.example/#x'],
    ['a relay that is not a URL', { relays: [A, 'not a url'], media: [] }, 'invalid-relay', 'not a url'],
    ['a media server that is not https', { relays: [A, B], media: ['http://media.example'] }, 'invalid-media', 'http://media.example'],
    ['a media server with a path', { relays: [A, B], media: ['https://media.example/path'] }, 'invalid-media', 'https://media.example/path'],
    ['an address too long for the record', { relays: [A, `wss://relay.example/${'a'.repeat(300)}`], media: [] }, 'invalid-relay', `wss://relay.example/${'a'.repeat(300)}`],
  ])('refuses %s', (_, lists, reason, value) => {
    expect(normalizeStorage(codec, { mode: 2, ...lists })).toEqual({ ok: false, reason, value });
  });
  it('checks the record limit on the canonical address, which canonicalisation can lengthen', () => {
    const raw = `wss://a.example/${'é'.repeat(100)}`;
    expect(raw.length).toBeLessThan(256);
    const r = normalizeStorage(codec, { mode: 2, relays: [A, raw], media: [] });
    expect(r).toEqual({ ok: false, reason: 'invalid-relay', value: raw });
    // the same for a media server's query-free origin: a long internationalised host
    const host = Array.from({ length: 4 }, () => 'é'.repeat(50)).join('.');
    const media = normalizeStorage(codec, { mode: 2, relays: [A, B], media: [`https://${host}`] });
    expect(media.ok && media.storage.mode === 2 ? media.storage.media.every((x) => x.length <= 256) : media).toBe(true);
    // every accepted address is within the record's limit as stored
    const ok = normalizeStorage(codec, { mode: 2, relays: [A, `wss://a.example/${'é'.repeat(20)}`], media: [] });
    expect(ok.ok && ok.storage.mode === 2 && ok.storage.relays.every((x) => x.length <= 256)).toBe(true);
  });
  it('allows 16 of each and refuses 17', () => {
    const relays = (n: number) => Array.from({ length: n }, (_, i) => `wss://relay${i}.example`);
    const media = (n: number) => Array.from({ length: n }, (_, i) => `https://media${i}.example`);
    expect(normalizeStorage(codec, { mode: 2, relays: relays(16), media: media(16) })).toMatchObject({ ok: true });
    expect(normalizeStorage(codec, { mode: 2, relays: relays(17), media: [] })).toEqual({ ok: false, reason: 'too-many-relays' });
    expect(normalizeStorage(codec, { mode: 2, relays: relays(2), media: media(17) })).toEqual({ ok: false, reason: 'too-many-media' });
  });
});

describe('switching the storage mode (spec 05 §1, 01 §4)', () => {
  it('turns on mode 2 after confirmation: one record version, the outbox seeded, no relay note, progress cleared', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    await addChild(w, s, 'sam', { ...SAM, profile: undefined });
    const before = s.snapshot()!.records.at(-1)!;
    const prev = latestRecordEvent(s.snapshot()!)!;
    const count = w.count(w.guardianSigner, 'sign_event', 4464);
    await s.withHost(async (h) => {
      expect(await beginStorageMode(h, two, browserEndpointCodec)).toEqual({ ok: true, changed: true });
      expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(count);
      expect(await readStorageMode(h.keyStore)).toMatchObject({ mode: 2, relays: [A, B], media: [M], record: null });
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(await readStorageMode(h.keyStore)).toBeNull();
      const queued = (await h.store.readAll()).outbox;
      expect(queued.length).toBeGreaterThan(0);
      expect(await readStorageTransitions(h.keyStore, w.clock.nowSeconds())).toEqual([]);
    });
    expect(w.confirms.at(-1)).toEqual({ kind: 'storage-mode', from: 1, mode: 2, relays: [A, B], media: [M] });
    expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(count + 1);
    const after = s.snapshot()!.records.at(-1)!;
    expect(after.version).toBe(before.version + 1);
    expect(after.storage).toEqual({ mode: 2, relays: [A, B], media: [M] });
    expect(JSON.parse(nextRecord(prev, { storage: after.storage }))).toMatchObject({ storage: { mode: 2, relays: [A, B], media: [M] }, children: JSON.parse(prev.content).children, vaults: JSON.parse(prev.content).vaults });
    expect(after.children).toEqual(before.children);
    expect(after.vaults).toEqual(before.vaults);
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('lets a solo adult switch; a no-op is neither confirmed nor signed', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian({ kind: 'solo', style: 'journal', name: 'Alex', colour: 'teal', deviceLabel: 'Phone', platform: 'web' });
    const s = await w.open(w.main.runtime, g);
    await s.withHost(async (h) => {
      expect(await beginStorageMode(h, { mode: 1 }, browserEndpointCodec)).toEqual({ ok: true, changed: false });
      expect(await beginStorageMode(h, two, browserEndpointCodec)).toEqual({ ok: true, changed: true });
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(await beginStorageMode(h, { mode: 2, relays: [A, B, `${A}/`], media: [`${M}/`] }, browserEndpointCodec)).toEqual({ ok: true, changed: false });
    });
    expect(w.confirms).toHaveLength(1);
    expect(s.snapshot()!.records.at(-1)!.storage.mode).toBe(2);
    await s.close();
  });

  it('edits the lists in mode 2, keeps the relays it left for 30 days, then switches back to mode 1', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    await s.withHost(async (h) => {
      await beginStorageMode(h, two, browserEndpointCodec);
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      const start = s.snapshot()!.records.at(-1)!.version;
      expect(await beginStorageMode(h, { mode: 2, relays: [A, C], media: [] }, browserEndpointCodec)).toEqual({ ok: true, changed: true });
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(w.confirms.at(-1)).toEqual({ kind: 'storage-mode', from: 2, mode: 2, relays: [A, C], media: [] });
      const rec = s.snapshot()!.records.at(-1)!;
      expect(rec.version).toBe(start + 1);
      expect(rec.storage).toEqual({ mode: 2, relays: [A, C], media: [] });
      const now = w.clock.nowSeconds();
      const [edit] = await readStorageTransitions(h.keyStore, now);
      expect(edit).toMatchObject({ record: rec.eventId, mode: 2, relays: [A, B], media: [M] });
      expect(edit!.at).toBeLessThanOrEqual(now);
      // switching back stops sync for every device and notes the relays it left
      expect(await beginStorageMode(h, { mode: 1 }, browserEndpointCodec)).toEqual({ ok: true, changed: true });
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(w.confirms.at(-1)).toEqual({ kind: 'storage-mode', from: 2, mode: 1, relays: [], media: [] });
      expect(s.snapshot()!.records.at(-1)!.storage).toEqual({ mode: 1 });
      expect((await readStorageTransitions(h.keyStore, now)).map((t) => t.relays)).toEqual([[A, B], [A, C]]);
      // the note is for 30 days only
      expect(await readStorageTransitions(h.keyStore, now + OLD_RELAY_REPAIR_DAYS * 86_400 + 1)).toEqual([]);
      expect(await readStorageMode(h.keyStore)).toBeNull();
    });
    await s.close();
  });

  it('refuses before saving progress or asking the signer: not managing, invalid, too few, too many, mode 3', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    const count = w.count(w.guardianSigner, 'sign_event', 4464);
    await s.withHost(async (h) => {
      expect(await beginStorageMode({ ...h, profile: { ...h.profile, person: 'ab'.repeat(32), role: 'guardian' } }, two, browserEndpointCodec)).toEqual({ ok: false, reason: 'not-managing-guardian' });
      expect(await beginStorageMode(h, { mode: 2, relays: [], media: [] }, browserEndpointCodec)).toEqual({ ok: false, reason: 'too-few-relays' });
      expect(await beginStorageMode(h, { mode: 2, relays: [A, 'http://relay.example'], media: [] }, browserEndpointCodec)).toEqual({ ok: false, reason: 'invalid-relay', value: 'http://relay.example' });
      expect(await beginStorageMode(h, { mode: 2, relays: [A, B], media: ['ftp://m.example'] }, browserEndpointCodec)).toEqual({ ok: false, reason: 'invalid-media', value: 'ftp://m.example' });
      expect(await beginStorageMode(h, { mode: 2, relays: Array.from({ length: 17 }, (_, i) => `wss://r${i}.example`), media: [] }, browserEndpointCodec)).toEqual({ ok: false, reason: 'too-many-relays' });
      const f = h.fathom();
      const snap = f.snapshot()!;
      const record = { ...snap.records.at(-1)!, storage: { mode: 3 as const, relay: A, media: M, self: 'ab'.repeat(32) } };
      const own = { ...h, fathom: () => ({ ...f, snapshot: () => ({ ...snap, records: [...snap.records.slice(0, -1), record] }) }) };
      expect(await beginStorageMode(own, two, browserEndpointCodec)).toEqual({ ok: false, reason: 'unsupported-mode' });
      expect(await readStorageMode(h.keyStore)).toBeNull();
    });
    expect(w.confirms).toEqual([]);
    expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(count);
    await s.close();
  });

  it('rechecks authorization when it runs, including a pending handover', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    const count = w.count(w.guardianSigner, 'sign_event', 4464);
    await s.withHost(async (h) => {
      await beginStorageMode(h, two, browserEndpointCodec);
      const outsider = { ...h, profile: { ...h.profile, person: 'ab'.repeat(32) } };
      expect(await runStorageMode(outsider, w.familyPorts, signal())).toEqual({ status: 'refused', detail: 'not-managing-guardian' });
      const f = h.fathom();
      const snap = f.snapshot()!;
      const record = { ...snap.records.at(-1)!, handoverTo: 'ab'.repeat(32) };
      const handover = { ...h, fathom: () => ({ ...f, snapshot: () => ({ ...snap, records: [...snap.records.slice(0, -1), record] }) }) };
      expect(await beginStorageMode(handover, two, browserEndpointCodec)).toEqual({ ok: false, reason: 'not-managing-guardian' });
      expect(await runStorageMode(handover, w.familyPorts, signal())).toEqual({ status: 'refused', detail: 'not-managing-guardian' });
      expect(await cancelStorageMode(h)).toBe(true);
    });
    expect(w.confirms).toEqual([]);
    expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(count);
    await s.close();
  });

  it('a declined confirmation changes nothing; an aborted one stays resumable', async () => {
    const w = familyWorld({ confirm: () => false });
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    const before = s.snapshot()!.records.at(-1)!.version;
    await s.withHost(async (h) => {
      await beginStorageMode(h, two, browserEndpointCodec);
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(await readStorageMode(h.keyStore)).toBeNull();
      await beginStorageMode(h, two, browserEndpointCodec);
      const ctl = new AbortController();
      w.control.confirm = () => { ctl.abort(); return false; };
      expect(await runStorageMode(h, w.familyPorts, ctl.signal)).toEqual({ status: 'waiting', cause: 'working' });
      expect(await readStorageMode(h.keyStore)).not.toBeNull();
      expect(await cancelStorageMode(h)).toBe(true);
    });
    expect(s.snapshot()!.records.at(-1)!.version).toBe(before);
    expect(s.snapshot()!.records.at(-1)!.storage).toEqual({ mode: 1 });
    await s.close();
  });

  it('keeps the approved template over a signer timeout and finishes on reopen without another confirmation or signature', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g);
    const count = w.count(w.guardianSigner, 'sign_event', 4464);
    w.control.checkpoint = (point) => { if (point === 'after-persist:storage-mode-template') throw Object.assign(new Error('asleep'), { name: 'SignerUnavailable' }); };
    await s.withHost(async (h) => {
      await beginStorageMode(h, two, browserEndpointCodec);
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'waiting', cause: 'signer' });
      expect((await readStorageMode(h.keyStore))!.record).not.toBeNull();
      expect(await cancelStorageMode(h)).toBe(false);
    });
    await s.close();
    w.control.checkpoint = null;
    s = await w.open(w.main.runtime, (await w.db.profile(g.id))!);
    expect(await s.withHost((h) => runStorageMode(h, w.familyPorts, signal()))).toEqual({ status: 'done' });
    expect(w.confirms.filter((r) => r.kind === 'storage-mode')).toHaveLength(1);
    expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(count + 1);
    expect(s.snapshot()!.records.at(-1)!.storage.mode).toBe(2);
    expect(await s.withHost((h) => runStorageMode(h, w.familyPorts, signal()))).toEqual({ status: 'done' });
    await s.close();
  });

  it('the switch is done once its record is accepted: a seeding refusal clears the progress and is a separate, retryable step', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    const count = w.count(w.guardianSigner, 'sign_event', 4464);
    await s.withHost(async (h) => {
      await beginStorageMode(h, two, browserEndpointCodec);
      const f = h.fathom();
      let reason: 'storage-error' | 'invalid-existing-queue' | null = 'storage-error';
      const flaky = { ...h, fathom: () => ({ ...f, seedOutboxHistory: (o: Parameters<typeof f.seedOutboxHistory>[0]) => (reason ? Promise.resolve({ kind: 'refused' as const, reason }) : f.seedOutboxHistory(o)), snapshot: () => f.snapshot(), saveMany: f.saveMany.bind(f), writable: true }) };
      expect(await runStorageMode(flaky as typeof h, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(s.snapshot()!.records.at(-1)!.storage.mode).toBe(2);
      expect(await readStorageMode(h.keyStore)).toBeNull();
      expect((await h.store.readAll()).outbox).toHaveLength(0);
      // the seeding step reports each refusal, and nothing is stuck: a new change can begin
      expect(await runStorageSeed(flaky as typeof h, w.familyPorts, signal())).toEqual({ status: 'refused', detail: 'seed: storage-error' });
      reason = 'invalid-existing-queue';
      expect(await runStorageSeed(flaky as typeof h, w.familyPorts, signal())).toEqual({ status: 'refused', detail: 'seed: invalid-existing-queue' });
      expect(await beginStorageMode(h, { mode: 1 }, browserEndpointCodec)).toEqual({ ok: true, changed: true });
      expect(await cancelStorageMode(h)).toBe(true);
      reason = null;
      // a later try (the next open, or Try again) finishes it, and repeating is harmless
      expect(await runStorageSeed(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      const rows = (await h.store.readAll()).outbox.length;
      expect(rows).toBeGreaterThan(0);
      expect(await runStorageSeed(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect((await h.store.readAll()).outbox).toHaveLength(rows);
    });
    expect(w.confirms.filter((r) => r.kind === 'storage-mode')).toHaveLength(1);
    expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(count + 1);
    await s.close();
  });

  it('a stopped session or second writer during seeding leaves the seeding step waiting, not refused', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    await s.withHost(async (h) => {
      await beginStorageMode(h, two, browserEndpointCodec);
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      const f = h.fathom();
      const gone = { ...h, fathom: () => ({ ...f, seedOutboxHistory: () => Promise.resolve({ kind: 'refused' as const, reason: 'not-writer' as const }), snapshot: () => f.snapshot(), writable: true }) };
      expect(await runStorageSeed(gone as typeof h, w.familyPorts, signal())).toEqual({ status: 'waiting', cause: 'working' });
    });
    await s.close();
  });

  it('seeds past one 1024-row batch, in as many batches as it takes', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian({ kind: 'solo', style: 'journal', name: 'Alex', colour: 'teal', deviceLabel: 'Phone', platform: 'web' });
    const s = await w.open(w.main.runtime, g);
    const N = 1100;
    await s.withHost(async (h) => {
      const f = h.fathom();
      for (let from = 0; from < N; from += 100) {
        const reqs = Array.from({ length: 100 }, (_, k) => ({ vaultOwner: g.person, tierName: 'private' as const, content: { type: 'entry' as const, item: (from + k + 1).toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text: 'x' } } }));
        expect((await f.saveMany(reqs)).ok).toBe(true);
      }
      expect((await h.store.readAll()).outbox).toHaveLength(0);
      const batches: number[] = [];
      const counted = { ...h, fathom: () => ({ ...f, seedOutboxHistory: async (o: Parameters<typeof f.seedOutboxHistory>[0]) => { const r = await f.seedOutboxHistory(o); if (r.kind === 'committed') batches.push(r.inserted.events + r.inserted.blobs); return r; }, snapshot: () => f.snapshot(), saveMany: f.saveMany.bind(f), writable: true }) };
      await beginStorageMode(h, two, browserEndpointCodec);
      expect(await runStorageMode(counted as typeof h, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(batches.length).toBeGreaterThanOrEqual(2);
      expect(batches[0]).toBe(1024);
      const rows = (await h.store.readAll()).outbox.length;
      expect(rows).toBeGreaterThanOrEqual(N);
      expect(batches.reduce((a, b) => a + b, 0)).toBe(rows);
    });
    await s.close();
  });

  it('drops unreadable progress instead of wedging: peek reads none, begin, cancel and run clear it', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    await s.withHost(async (h) => {
      const corrupt = () => writeSealedJson(h.keyStore, STORAGE_MODE_NAME, { v: 1, mode: 2, relays: ['wss://x.example/' + 'a'.repeat(300), 'wss://y.example'], media: [], base: null, previous: null, record: null });
      await corrupt();
      await expect(readStorageMode(h.keyStore)).rejects.toMatchObject({ name: 'Corrupt' });
      expect(await peekStorageMode(h.keyStore)).toBeNull();
      expect(await cancelStorageMode(h)).toBe(true);
      expect(await peekStorageMode(h.keyStore)).toBeNull();
      await corrupt();
      expect(await beginStorageMode(h, two, browserEndpointCodec)).toEqual({ ok: true, changed: true });
      expect(await readStorageMode(h.keyStore)).toMatchObject({ mode: 2, relays: [A, B] });
      await corrupt();
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(await readStorageMode(h.keyStore)).toBeNull();
    });
    expect(w.confirms).toEqual([]);
    expect(s.snapshot()!.records.at(-1)!.storage).toEqual({ mode: 1 });
    await s.close();
  });

  /** The host with its KeyStore's `put` replaced (the rest of the KeyStore is the session's own). */
  const withPut = (h: SessionHost, put: (ks: SessionKeyStore, name: string, value: Uint8Array) => Promise<void>): SessionHost => {
    const keyStore = new Proxy(h.keyStore, { get(target, key) {
      if (key === 'put') return (name: string, value: Uint8Array) => put(target, name, value);
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    } });
    return { profile: h.profile, fathom: () => h.fathom(), store: h.store, keyStore, device: h.device, signer: h.signer };
  };

  it('the relays a change left leave the configuration when their 30 days end, without waiting for another change (spec 05 §1)', async () => {
    const w = familyWorld({ outboxEndpoints: browserEndpointCodec });
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    let core: ReturnType<SessionHost['fathom']> | null = null;
    await s.withHost(async (h) => {
      await beginStorageMode(h, two, browserEndpointCodec);
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      await beginStorageMode(h, { mode: 2, relays: [A, C], media: [] }, browserEndpointCodec);
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      core = h.fathom();
    });
    const previous = async (): Promise<string[]> => ((await core!.outbox().read()).configuration.previous ?? []).map((target) => target.id);
    await until(async () => (await previous()).length > 0, 'the old relay in the configuration');
    expect(await previous()).toEqual([B]);
    let told = 0;
    const off = core!.outbox().subscribe(() => { told++; });
    await w.clock.advance(OLD_RELAY_REPAIR_DAYS * 86_400_000 - 60_000);
    await until(() => true);
    told = 0;
    await w.clock.advance(61_000);
    await until(() => told > 0, 'the expiry re-scoping the configuration');
    expect(await previous()).toEqual([]);
    off();
    await s.close();
  });

  it('a relay note that cannot be written is reported, and the switch still completes', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    const failure = new Error('the KeyStore is full');
    await s.withHost(async (h) => {
      await beginStorageMode(h, two, browserEndpointCodec);
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(await beginStorageMode(h, { mode: 2, relays: [A, C], media: [] }, browserEndpointCodec)).toEqual({ ok: true, changed: true });
      const failing = withPut(h, (ks, name, value) => name === STORAGE_TRANSITION_NAME ? Promise.reject(failure) : ks.put(name, value));
      expect(await runStorageMode(failing, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(await readStorageMode(h.keyStore)).toBeNull();
      expect(await readStorageTransitions(h.keyStore, w.clock.nowSeconds())).toEqual([]);
    });
    expect(s.snapshot()!.records.at(-1)!.storage).toEqual({ mode: 2, relays: [A, C], media: [] });
    expect(w.errors).toEqual([failure]);
    await s.close();
  });

  it('the old relays are read from the progress first, so a read while the switch writes its note and clears its progress still finds them', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    let progress: Uint8Array | null = null, note: Uint8Array | null = null;
    await s.withHost(async (h) => {
      await beginStorageMode(h, two, browserEndpointCodec);
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      await beginStorageMode(h, { mode: 2, relays: [A, C], media: [] }, browserEndpointCodec);
      // Keep the progress as it stands when the note is written, and the note.
      const watching = withPut(h, async (ks, name, value) => {
        if (name === STORAGE_TRANSITION_NAME) { progress = await ks.get(STORAGE_MODE_NAME); note = value.slice(); }
        await ks.put(name, value);
      });
      expect(await runStorageMode(watching, w.familyPorts, signal())).toEqual({ status: 'done' });
    });
    expect(progress).not.toBeNull();
    expect(note).not.toBeNull();
    const record = s.snapshot()!.records.at(-1)!.eventId;
    // A KeyStore holding the progress only; the switch writes its note and deletes its progress right after the first read returns its value.
    const held = memoryKeyStore();
    await held.put(STORAGE_MODE_NAME, progress!);
    let switched = false;
    const racing: KeyStore = { put: (name, value) => held.put(name, value), delete: (name) => held.delete(name), async get(name) {
      const value = await held.get(name);
      if (!switched) { switched = true; await held.put(STORAGE_TRANSITION_NAME, note!); await held.delete(STORAGE_MODE_NAME); }
      return value;
    } };
    expect(await readOldRelays(racing, w.clock.nowSeconds())).toEqual([expect.objectContaining({ record, relays: [A, B] })]);
    expect(switched).toBe(true);
    await s.close();
  });

  it('an unreadable relay note never sticks the switch: it is replaced by the new note and the progress is cleared', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    await s.withHost(async (h) => {
      await beginStorageMode(h, two, browserEndpointCodec);
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      await writeSealedJson(h.keyStore, STORAGE_TRANSITION_NAME, { v: 1, changes: [{ record: 'not-an-id', at: 'soon', mode: 2, relays: [], media: [] }] });
      await expect(readStorageTransitions(h.keyStore, w.clock.nowSeconds())).rejects.toMatchObject({ name: 'Corrupt' });
      expect(await peekStorageTransitions(h.keyStore, w.clock.nowSeconds())).toEqual([]);
      expect(await beginStorageMode(h, { mode: 2, relays: [A, C], media: [] }, browserEndpointCodec)).toEqual({ ok: true, changed: true });
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(await readStorageMode(h.keyStore)).toBeNull();
      const rec = s.snapshot()!.records.at(-1)!;
      expect(rec.storage).toEqual({ mode: 2, relays: [A, C], media: [] });
      expect(await readStorageTransitions(h.keyStore, w.clock.nowSeconds())).toEqual([expect.objectContaining({ record: rec.eventId, relays: [A, B], media: [M] })]);
      // and a later change can start (nothing is left running)
      expect(await beginStorageMode(h, { mode: 1 }, browserEndpointCodec)).toEqual({ ok: true, changed: true });
      expect(await cancelStorageMode(h)).toBe(true);
    });
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('the same servers in another order are not a change, and are not signed again', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    await s.withHost(async (h) => {
      await beginStorageMode(h, { mode: 2, relays: [A, B, C], media: [M, 'https://media.two.example'] }, browserEndpointCodec);
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      const version = s.snapshot()!.records.at(-1)!.version;
      const count = w.count(w.guardianSigner, 'sign_event', 4464);
      // a record from another device holding the same servers in another order
      const prev = latestRecordEvent(s.snapshot()!)!;
      const rec = s.snapshot()!.records.at(-1)!;
      const reordered = signDeterministic({ kind: 4464, tags: [], created_at: prev.created_at + 1, content: nextRecord(prev, { storage: { mode: 2, relays: [...rec.storage.mode === 2 ? rec.storage.relays : []].reverse(), media: [...rec.storage.mode === 2 ? rec.storage.media : []].reverse() } }) }, w.identity.secretKey);
      expect((await h.fathom().saveMany([familyFact(reordered)])).ok).toBe(true);
      expect(s.snapshot()!.records.at(-1)!.version).toBe(version + 1);
      expect(await beginStorageMode(h, { mode: 2, relays: [A, B, C], media: [M, 'https://media.two.example'] }, browserEndpointCodec)).toEqual({ ok: true, changed: false });
      expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(count);
      // and a run that finds it already held signs nothing
      await writeSealedJson(h.keyStore, STORAGE_MODE_NAME, { v: 1, mode: 2, relays: [C, B, A], media: ['https://media.two.example', M], base: null, previous: null, record: null });
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(count);
      expect(s.snapshot()!.records.at(-1)!.version).toBe(version + 1);
    });
    await s.close();
  });

  it('a record that changes while the change is signed is not overwritten: it waits and asks again against the winner', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    const prev = latestRecordEvent(s.snapshot()!)!;
    await s.withHost(async (h) => {
      await beginStorageMode(h, two, browserEndpointCodec);
      w.control.checkpoint = async (point) => {
        if (point !== 'after-persist:storage-mode-template') return;
        const p = (await readStorageMode(h.keyStore))!;
        const own = signDeterministic({ kind: 4464, tags: [], created_at: p.record!.createdAt, content: p.record!.content }, w.identity.secretKey);
        let competing;
        for (let i = 1; i < 100; i++) {
          const candidate = signDeterministic({ kind: 4464, tags: [], created_at: p.record!.createdAt - i, content: nextRecord(prev, {}) }, w.identity.secretKey);
          if (candidate.id < own.id) { competing = candidate; break; }
        }
        expect(competing).toBeDefined();
        expect((await h.fathom().saveMany([familyFact(competing!)])).ok).toBe(true);
      };
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'waiting', cause: 'working' });
      expect(s.snapshot()!.records.at(-1)!.storage).toEqual({ mode: 1 });
      expect((await readStorageMode(h.keyStore))!.record!.wire).not.toBeNull();
      w.control.checkpoint = null;
      expect(await runStorageMode(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(s.snapshot()!.records.at(-1)!.storage).toEqual({ mode: 2, relays: [A, B], media: [M] });
      expect(s.snapshot()!.records.at(-1)!.version).toBe(4);
    });
    expect(w.confirms.filter((r) => r.kind === 'storage-mode')).toHaveLength(2);
    await s.close();
  });

  it('a read-only tab cannot start or cancel a writer tab’s change', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const writer = await w.open(w.main.runtime, g);
    const reader = await w.open(w.tab().runtime, g);
    expect(reader.state().readOnly).toBe(true);
    await writer.withHost((h) => beginStorageMode(h, two, browserEndpointCodec));
    await reader.withHost(async (h) => {
      expect(await beginStorageMode(h, two, browserEndpointCodec)).toEqual({ ok: false, reason: 'read-only' });
      expect(await cancelStorageMode(h)).toBe(false);
      expect(await readStorageMode(h.keyStore)).not.toBeNull();
    });
    expect(await writer.withHost((h) => beginStorageMode(h, two, browserEndpointCodec))).toEqual({ ok: false, reason: 'running' });
    expect(await writer.withHost((h) => cancelStorageMode(h))).toBe(true);
    await reader.close();
    await writer.close();
  });
});
