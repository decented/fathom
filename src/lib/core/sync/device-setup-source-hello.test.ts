import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { fromHex, utf8 } from '../bytes';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { deviceItemId } from '../facts/fields';
import { wireJson } from '../events/wire';
import { acceptedKeyPrimitives, loadKeyRing, rootKeyName, rootsIndexName } from '../keys/keyring';
import { createMetaVault, DEVICE_SETUP_INDEX_META_NAME, DEVICE_SETUP_JOURNAL_META_PREFIX, metaKeyName } from '../keys/meta-seal';
import { rootFingerprint } from '../keys/vault';
import { foldedConfigs } from '../keys/vault-configs';
import { OpeningScope, openingAborted } from '../opening';
import { inProcessLocks, insecureSeededRng, memoryKeyStore, type Rng } from '../ports';
import { openFathom } from '../session';
import { memoryStore } from '../store/memory';
import { dbName, META, type StoreTestHooks } from '../store/store';
import { createDeviceSetupMetadata } from './device-setup-metadata';
import { captureDeviceSetupChain } from './device-setup-chain';
import { encodeDeviceSetupQr, parseDeviceSetupQr } from './device-setup-qr';
import { buildDeviceSetupHello } from './device-setup-message';
import type { DeviceSetupSourceInput } from './device-setup-source-work';
import { createDeviceSetupSourceLeases } from './device-setup-source-leases';
import { captureDeviceSetupSourceTranscript } from './device-setup-source-transcript';
import { DeviceSetupReads, loadDeviceSetupMetadata } from './device-setup-store';

const NOW = 1800000000, cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
async function harness(native = false, rng: Rng = insecureSeededRng('source-issue'), source: 'normal' | 'identity' | 'unbound' | 'child' = 'normal') {
  const s = scenario(); s.standardFamily();
  if (source === 'identity') s.fact('mumPhone', 'mum', 'family', { type: 'device', item: deviceItemId(s.fx.people.sam.pubkey), op: 'create',
    set: { device: s.fx.people.sam.pubkey, label: 'Mistaken identity device', platform: 'web' } });
  const device = source === 'identity' ? s.fx.people.sam.key : source === 'unbound' ? newDeviceKey(insecureSeededRng('unbound-source'))
    : source === 'child' ? s.fx.devices.samPhone : s.fx.devices.mumPhone;
  const person = source === 'child' ? s.fx.people.sam.pubkey : s.fx.people.mum.pubkey, keys = memoryKeyStore(), hooks: StoreTestHooks = {};
  const store = native ? await (await import('../../platform/idb/idb-store')).openIdbStore({ factory: new IDBFactory(), devicePubkey: device.pubkey, hooks }) : memoryStore(hooks);
  for (const vault of Object.values(s.fx.vaults)) {
    const fp = rootFingerprint(vault.root); await keys.put(rootKeyName(vault.vaultId, fp), fromHex(vault.root, 32)); await keys.put(rootsIndexName(vault.vaultId), utf8(JSON.stringify([fp])));
  }
  const seed = { anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records: JSON.stringify(s.fx.recordEvents.map(wireJson)) };
  await store.commit({ events: { put: s.events.map(event => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
    v: readFactTags(event)!.tierId, c: readFactTags(event)!.counter, authored: event.pubkey === device.pubkey, storedAt: NOW })) },
    meta: await sealedMeta(keys, { [META.anchor]: seed.anchor, [META.familyId]: seed.familyId, [META.records]: seed.records,
      [META.counter]: String(Math.max(0, ...s.events.filter(event => event.pubkey === device.pubkey).map(event => readFactTags(event)!.counter))) }) });
  let time = NOW; const clock = { nowSeconds: () => time }, locks = inProcessLocks(), writeLock = 'fathom-write-' + dbName(device.pubkey);
  const core = await openFathom({ store, keyStore: keys, locks, device, person, signer: null, rng, clock }), snapshot = core.snapshot()!;
  const actual = await loadKeyRing({ records: [snapshot.ledger.record], keyStore: keys, record: snapshot.ledger.record, vaultConfigs: foldedConfigs(snapshot), recipientPerson: person });
  const makeLeases = () => createDeviceSetupSourceLeases(() => {
    const value = core.snapshot(); return value ? { snapshot: value, session: core.keyAccessRevision.split(':')[0]!, revision: core.keyAccessRevision } : null;
  });
  let leases = makeLeases();
  cleanups.push(async () => { leases.revoke(); actual.close(); await core.close(); await store.close(); });
  function invocation() {
    const scope = new OpeningScope(), frozen = core.snapshot()!, revision = core.keyAccessRevision;
    const check = () => { scope.check(); if (!core.writable || core.snapshot() !== frozen || core.keyAccessRevision !== revision) throw openingAborted(); };
    const locked = <T>(run: (args: DeviceSetupSourceInput) => Promise<T>): Promise<T> => locks.withLock(writeLock, async () => {
      check(); return run({ snapshot: frozen, person, device, actual, keyStore: keys, keyPrimitives: acceptedKeyPrimitives,
        rawStore: store, seed, chain: s.fx.recordEvents.map(wireJson), clock, rng, leases, scope, check });
    });
    return { scope,
      run: () => locked(async args => { const { issueDeviceSetupSource } = await import('./device-setup-source-issue'); check(); return issueDeviceSetupSource(args); }),
      hello: (wire: unknown) => locked(async args => { const { acceptDeviceSetupSourceHello } = await import('./device-setup-source-hello'); check(); return acceptDeviceSetupSourceHello(args, wire); }),
    };
  }
  async function cold(seal = false) {
    const scope = new OpeningScope(), vault = createMetaVault(await keys.get(metaKeyName), seal ? insecureSeededRng('source-cold-fixture') : null), codec = createDeviceSetupMetadata({ device, person, vault, scope, check: () => {} });
    const reads = new DeviceSetupReads(store, scope, () => {}), loaded = await loadDeviceSetupMetadata(reads, codec);
    cleanups.push(async () => { scope.cancel(); await reads.drain(); vault.wipe(); }); return { scope, vault, codec, loaded };
  }
  return { s, device, person, keys, store, hooks, core, actual, clock, locks, writeLock, invocation, cold,
    get leases() { return leases; }, coldLeases() { leases.revoke(); leases = makeLeases(); }, get time() { return time; }, set time(value: number) { time = value; } };
}


function hello(h: Awaited<ReturnType<typeof harness>>, code: string, target = newDeviceKey(insecureSeededRng('source-hello-target')), nonce = 'first') {
  const scope = new OpeningScope(); cleanups.push(() => { target.secretKey.fill(0); });
  try { return { target, ...buildDeviceSetupHello({ device: target, recipient: h.device.pubkey, code, rng: insecureSeededRng('hello-' + nonce), clock: h.clock, scope, check: () => {} }) }; }
  finally { scope.cancel(); }
}

describe('private same-person source hello transition', () => {
  for (const candidate of [false, true]) it(`durably cancels an actual public ${candidate ? 'candidate' : 'issued'} ceremony without changing ordinary data`, async () => {
    const h = await harness(), issued = await h.core.issueDeviceSetupSource(); expect(issued.kind).toBe('issued'); if (issued.kind !== 'issued') return;
    if (candidate) expect((await h.core.acceptDeviceSetupSourceHello(hello(h, parseDeviceSetupQr(issued.qr).code).wire)).kind).toBe('candidate');
    const before = await h.cold(), rows = await h.store.readAll(), put = vi.spyOn(h.keys, 'put');
    expect(await h.core.cancelDeviceSetupSource(issued.ceremony)).toEqual({ kind: 'cancelled' }); expect(issued.signal.aborted).toBe(true);
    const after = await h.cold(); expect(after.loaded.journals[0]!.journal.state).toMatchObject({ phase: 'aborted', abort: 'cancelled' });
    expect(after.loaded.journals[0]!.journal.proofs).toEqual(before.loaded.journals[0]!.journal.proofs);
    expect(await h.store.readAll()).toEqual(rows); expect(put).not.toHaveBeenCalled();
    expect(await h.core.cancelDeviceSetupSource(issued.ceremony)).toEqual({ kind: 'cancelled' });
  });

  it('cancels its retired handle after refresh and cannot cancel another ceremony using a copied handle', async () => {
    const h = await harness(), first = await h.core.issueDeviceSetupSource(); expect(first.kind).toBe('issued'); if (first.kind !== 'issued') return;
    await h.core.refreshKeys(); expect(first.signal.aborted).toBe(true);
    expect(await h.core.cancelDeviceSetupSource(first.ceremony)).toEqual({ kind: 'cancelled' });
    const next = await h.core.issueDeviceSetupSource(); expect(next.kind).toBe('issued'); if (next.kind !== 'issued') return;
    const commit = vi.spyOn(h.store, 'commit'), get = vi.spyOn(h.keys, 'get');
    expect(await h.core.cancelDeviceSetupSource({ ...next.ceremony })).toEqual({ kind: 'ignored' });
    expect(commit).not.toHaveBeenCalled(); expect(get).not.toHaveBeenCalled(); expect(next.signal.aborted).toBe(false);
  });

  it('keeps cancellation busy and writer ownership through an actual cancelled protected read', async () => {
    const h = await harness(), issued = await h.core.issueDeviceSetupSource(); expect(issued.kind).toBe('issued'); if (issued.kind !== 'issued') return;
    const entered = deferred<void>(), release = deferred<void>(), get = h.keys.get.bind(h.keys), caller = new AbortController();
    vi.spyOn(h.keys, 'get').mockImplementation(async name => { const value = await get(name); if (name === metaKeyName) { entered.resolve(); await release.promise; } return value; });
    let settled = false, writer = false;
    const pending = h.core.cancelDeviceSetupSource(issued.ceremony, { signal: caller.signal }); void pending.then(() => { settled = true; });
    await entered.promise; caller.abort(); const next = h.locks.withLock(h.writeLock, async () => { writer = true; });
    try {
      expect(await h.core.issueDeviceSetupSource()).toEqual({ kind: 'refused', reason: 'busy' });
      expect(await h.core.cancelDeviceSetupSource(issued.ceremony, { get signal(): AbortSignal { throw Error('busy getter'); } })).toEqual({ kind: 'refused', reason: 'busy' });
      await new Promise(resolve => setImmediate(resolve)); expect(settled).toBe(false); expect(writer).toBe(false);
    } finally { release.resolve(); }
    expect(await pending).toEqual({ kind: 'refused', reason: 'cancelled' }); await next;
    expect(issued.signal.aborted).toBe(false); expect((await h.cold()).loaded.journals[0]!.journal.state.phase).toBe('issued');
  });

  it('cannot cancel a new sequence when a pruned ceremony ID recurs under repeated randomness', async () => {
    const h = await harness(false, { bytes: size => new Uint8Array(size).fill(5) }), old = await h.core.issueDeviceSetupSource();
    expect(old.kind).toBe('issued'); if (old.kind !== 'issued') return;
    h.time += 601; const next = await h.core.issueDeviceSetupSource(); expect(next.kind).toBe('issued'); if (next.kind !== 'issued') return;
    const before = await h.cold(); expect(before.loaded.journals).toHaveLength(1); expect(before.loaded.journals[0]!.journal.state.sequence).toBe(2);
    const commit = vi.spyOn(h.store, 'commit'); expect(await h.core.cancelDeviceSetupSource(old.ceremony)).toEqual({ kind: 'ignored' });
    expect(commit).not.toHaveBeenCalled(); expect(next.signal.aborted).toBe(false);
    expect((await h.cold()).loaded.journals[0]!.journal.state.phase).toBe('issued');
    expect(await h.core.cancelDeviceSetupSource(next.ceremony)).toEqual({ kind: 'cancelled' });
  });

  it('does not claim durable cancellation when the actual native transaction aborts', async () => {
    const h = await harness(true), issued = await h.core.issueDeviceSetupSource(); expect(issued.kind).toBe('issued'); if (issued.kind !== 'issued') return;
    h.hooks.beforeComplete = write => { if (Object.keys(write.meta ?? {}).some(name => name.startsWith(DEVICE_SETUP_JOURNAL_META_PREFIX))) throw Error('cancel abort'); };
    expect(await h.core.cancelDeviceSetupSource(issued.ceremony)).toEqual({ kind: 'refused', reason: 'storage-error' });
    expect(issued.signal.aborted).toBe(true); delete h.hooks.beforeComplete;
    expect((await h.cold()).loaded.journals[0]!.journal.state.phase).toBe('issued');
    expect(await h.core.cancelDeviceSetupSource(issued.ceremony)).toEqual({ kind: 'cancelled' });
    expect((await h.cold()).loaded.journals[0]!.journal.state).toMatchObject({ phase: 'aborted', abort: 'retired' });
  });

  it('closes actual public issue to hello and same-inner replay with original opaque candidate and four words', async () => {
    const h = await harness(), issued = await h.core.issueDeviceSetupSource(); expect(issued.kind).toBe('issued'); if (issued.kind !== 'issued') return;
    const built = hello(h, parseDeviceSetupQr(issued.qr).code), before = await h.store.readAll(), put = vi.spyOn(h.keys, 'put');
    const a = await h.core.acceptDeviceSetupSourceHello(built.wire); expect(a.kind).toBe('candidate'); if (a.kind !== 'candidate') return;
    const b = await h.core.acceptDeviceSetupSourceHello(hello(h, parseDeviceSetupQr(issued.qr).code, built.target, 'public-rewrap').wire);
    expect(b.kind).toBe('candidate'); if (b.kind !== 'candidate') return;
    expect(b.candidate).toBe(a.candidate); expect(b.words).toEqual(a.words); expect(a.signal).toBe(issued.signal); expect(a.words).toHaveLength(4);
    expect(Object.hasOwn(a, 'highWater')).toBe(false); expect(await h.store.readAll()).toEqual(before); expect(put).not.toHaveBeenCalled();
    const cold = await h.cold(); expect(cold.loaded.journals[0]!.journal.state.phase).toBe('candidate');
  });

  it('retains shared public issue/hello busy admission and native writer through actual cancelled root settlement', async () => {
    const h = await harness(), issued = await h.core.issueDeviceSetupSource(); expect(issued.kind).toBe('issued'); if (issued.kind !== 'issued') return;
    const built = hello(h, parseDeviceSetupQr(issued.qr).code), entered = deferred<void>(), release = deferred<void>(), get = h.keys.get.bind(h.keys), caller = new AbortController();
    const observed = vi.spyOn(h.keys, 'get').mockImplementation(async name => {
      const value = await get(name); if (name === rootKeyName(h.s.fx.vaults.mum.vaultId, rootFingerprint(h.s.fx.vaults.mum.root))) { entered.resolve(); await release.promise; } return value;
    });
    let settled = false, nextEntered = false;
    const pending = h.core.acceptDeviceSetupSourceHello(built.wire, { signal: caller.signal }); void pending.then(() => { settled = true; });
    await entered.promise; caller.abort(); const next = h.locks.withLock(h.writeLock, async () => { nextEntered = true; });
    try {
      expect(await h.core.issueDeviceSetupSource()).toEqual({ kind: 'refused', reason: 'busy' });
      expect(await h.core.acceptDeviceSetupSourceHello(built.wire, { get signal(): AbortSignal { throw Error('must remain busy'); } })).toEqual({ kind: 'refused', reason: 'busy' });
      await new Promise(resolve => setImmediate(resolve)); expect(settled).toBe(false); expect(nextEntered).toBe(false);
    } finally { release.resolve(); }
    expect(await pending).toEqual({ kind: 'refused', reason: 'cancelled' }); await next; observed.mockRestore(); expect(issued.signal.aborted).toBe(false);
    expect((await h.core.acceptDeviceSetupSourceHello(built.wire)).kind).toBe('candidate');
  });

  for (const action of ['close', 'rollback'] as const) it(`withholds public words after caller cleanup reentry (${action})`, async () => {
    const h = await harness(), issued = await h.core.issueDeviceSetupSource(); expect(issued.kind).toBe('issued'); if (issued.kind !== 'issued') return;
    h.time = NOW + 1; const built = hello(h, parseDeviceSetupQr(issued.qr).code), caller = new AbortController(); let closed: Promise<void> | null = null;
    vi.spyOn(caller.signal, 'removeEventListener').mockImplementation(() => { if (action === 'close') closed = h.core.close(); else h.time = NOW; });
    expect(await h.core.acceptDeviceSetupSourceHello(built.wire, { signal: caller.signal })).toEqual({ kind: 'refused', reason: action === 'close' ? 'closed' : 'clock-rollback' });
    await closed; expect(issued.signal.aborted).toBe(true); const cold = await h.cold(); expect(cold.loaded.index.highWater).toBe(NOW + 1);
    expect(cold.loaded.journals[0]!.journal.state.phase).toBe('candidate');
  });

  for (const target of ['identity', 'bound'] as const) it(`rejects an actual ${target} target before persisting any candidate`, async () => {
    const h = await harness(), issued = await h.invocation().run(), code = parseDeviceSetupQr(issued.qr).code;
    const built = hello(h, code, target === 'identity' ? h.s.fx.people.sam.key : h.s.fx.devices.dadPhone), commit = vi.spyOn(h.store, 'commit');
    // A real hello from a known key ends the ceremony with its own reason (M4 task 6 review, F5); the code is not spent here (closing retires it).
    await expect(h.invocation().hello(built.wire)).rejects.toMatchObject({ reason: 'known-device' }); expect(commit).not.toHaveBeenCalled();
    expect((await h.cold()).loaded.journals[0]!.journal.state.phase).toBe('issued');
  });

  it('rejects a target binding visible only in the fresh actual held-ledger proof', async () => {
    const h = await harness(), issued = await h.invocation().run(), built = hello(h, parseDeviceSetupQr(issued.qr).code), previous = h.core.snapshot();
    const fact = h.s.fact('mumPhone', 'mum', 'family', { type: 'device', item: deviceItemId(built.target.pubkey), op: 'create',
      set: { device: built.target.pubkey, label: 'Already held target', platform: 'web' } });
    await h.store.commit({ events: { put: [{ id: fact.id, wire: wireJson(fact), kind: fact.kind, author: fact.pubkey,
      v: readFactTags(fact)!.tierId, c: readFactTags(fact)!.counter, authored: true, storedAt: NOW }] } });
    expect(h.core.snapshot()).toBe(previous); expect(previous!.ledger.devices.has(built.target.pubkey)).toBe(false);
    const commit = vi.spyOn(h.store, 'commit'); await expect(h.invocation().hello(built.wire)).rejects.toMatchObject({ reason: 'known-device' });
    expect(commit).not.toHaveBeenCalled(); expect((await h.cold()).loaded.journals[0]!.journal.state.phase).toBe('issued');
  });

  for (const changed of [NOW - 1, NOW + 600]) it(`withholds candidate words when time changes across final cleanup (${changed < NOW ? 'rollback' : 'expiry'})`, async () => {
    const h = await harness(), issued = await h.invocation().run(), built = hello(h, parseDeviceSetupQr(issued.qr).code); let calls = 0;
    vi.spyOn(h.clock, 'nowSeconds').mockImplementation(() => { const value = h.time; if (++calls === 3) queueMicrotask(() => { h.time = changed; }); return value; });
    await expect(h.invocation().hello(built.wire)).rejects.toMatchObject({ reason: changed < NOW ? 'clock-rollback' : 'state-not-ready' });
    expect(issued.signal.aborted).toBe(true); const cold = await h.cold(); expect(cold.loaded.journals[0]!.journal.state.phase).toBe('candidate');
    expect(h.leases.byId(cold.loaded.journals[0]!.journal.ceremony, 1)).toBeNull();
  });

  for (const changed of [NOW - 1, NOW + 600]) it(`durably aborts candidate state if its actual commit settles after ${changed < NOW ? 'rollback' : 'expiry'}`, async () => {
    const h = await harness(), issued = await h.invocation().run(), built = hello(h, parseDeviceSetupQr(issued.qr).code), commit = h.store.commit.bind(h.store);
    vi.spyOn(h.store, 'commit').mockImplementation(async write => {
      await commit(write); if (Object.keys(write.meta ?? {}).some(name => name.startsWith(DEVICE_SETUP_JOURNAL_META_PREFIX))) h.time = changed;
    });
    await expect(h.invocation().hello(built.wire)).rejects.toMatchObject({ reason: changed < NOW ? 'clock-rollback' : 'state-not-ready' });
    const cold = await h.cold(); expect(cold.loaded.journals[0]!.journal.state).toMatchObject({ phase: 'aborted', abort: changed < NOW ? 'clock-rollback' : 'expired' });
    expect(cold.loaded.journals[0]!.proofs.has('hello')).toBe(true); expect(issued.signal.aborted).toBe(true);
  });

  it('retains the native writer through actual delayed root settlement after hello cancellation', async () => {
    const h = await harness(), issued = await h.invocation().run(), built = hello(h, parseDeviceSetupQr(issued.qr).code), get = h.keys.get.bind(h.keys);
    const entered = deferred<void>(), release = deferred<void>(); let raw: Uint8Array | null = null;
    vi.spyOn(h.keys, 'get').mockImplementation(async name => {
      const value = await get(name); if (name === rootKeyName(h.s.fx.vaults.mum.vaultId, rootFingerprint(h.s.fx.vaults.mum.root))) { raw = value; entered.resolve(); await release.promise; } return value;
    });
    const operation = h.invocation(), pending = operation.hello(built.wire), rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    let settled = false, nextEntered = false; void pending.finally(() => { settled = true; }).catch(() => {});
    await entered.promise; operation.scope.cancel(); const next = h.locks.withLock(h.writeLock, async () => { nextEntered = true; });
    try { await new Promise(resolve => setImmediate(resolve)); expect(settled).toBe(false); expect(nextEntered).toBe(false); }
    finally { release.resolve(); await rejected; await next; }
    expect((raw as Uint8Array | null)?.every(byte => byte === 0)).toBe(true); expect(issued.signal.aborted).toBe(false);
    expect((await h.cold()).loaded.journals[0]!.journal.state.phase).toBe('issued');
  });

  it('retains committed original hello after late invocation cancellation and resumes only its exact inner', async () => {
    const h = await harness(), issued = await h.invocation().run(), built = hello(h, parseDeviceSetupQr(issued.qr).code), operation = h.invocation(), commit = h.store.commit.bind(h.store);
    const observed = vi.spyOn(h.store, 'commit').mockImplementation(async write => {
      await commit(write); if (Object.keys(write.meta ?? {}).some(name => name.startsWith(DEVICE_SETUP_JOURNAL_META_PREFIX))) operation.scope.cancel();
    });
    await expect(operation.hello(built.wire)).rejects.toMatchObject({ name: 'AbortError' }); observed.mockRestore();
    expect((await h.cold()).loaded.journals[0]!.journal.state.phase).toBe('candidate'); expect(issued.signal.aborted).toBe(false);
    expect((await h.invocation().hello(built.wire)).kind).toBe('candidate');
  });

  for (const native of [false, true]) it(`atomically accepts first actual hello before words, retaining raw input and no ordinary or protected writes (${native ? 'native' : 'memory'})`, async () => {
    const h = await harness(native), issued = await h.invocation().run(), qr = parseDeviceSetupQr(issued.qr), built = hello(h, qr.code);
    const wire = ' \n' + built.wire + '\n ', before = await h.store.readAll(), put = vi.spyOn(h.keys, 'put');
    const result = await h.invocation().hello(wire); expect(result.kind).toBe('candidate'); if (result.kind !== 'candidate') return;
    const cold = await h.cold(), stored = cold.loaded.journals[0]!;
    expect(stored.journal.state).toMatchObject({ phase: 'candidate', candidate: { device: built.target.pubkey, inner: built.inner.id } });
    expect(cold.loaded.index.sequence).toBe(1); expect(result.words).toHaveLength(4); expect(result.signal.aborted).toBe(false);
    expect(h.leases.candidate(result.candidate)?.candidate?.inner).toBe(built.inner.id);
    const transcript = captureDeviceSetupSourceTranscript({ stored, device: h.device, codec: cold.codec, scope: cold.scope, check: () => {} });
    expect(transcript.helloWire).toBe(wire); expect(await h.store.readAll()).toEqual(before); expect(put).not.toHaveBeenCalled();
  });

  it('refuses as invalid-message (ignored by the ceremony), never scope-too-large, a wire too large in bytes or one that is not a wrap (02 §3)', async () => {
    const h = await harness(); await h.invocation().run(); const commit = vi.spyOn(h.store, 'commit');
    // Under the character cap at entry, over the envelope's byte bound: 100,000 three-byte characters.
    const multibyte = JSON.stringify({ kind: 1059, content: '\u20ac'.repeat(100_000) });
    for (const wire of [multibyte, 'junk', '\uD800']) await expect(h.invocation().hello(wire)).rejects.toMatchObject({ reason: 'invalid-message' });
    expect(await h.core.acceptDeviceSetupSourceHello(multibyte)).toEqual({ kind: 'refused', reason: 'invalid-message' });
    expect(commit).not.toHaveBeenCalled(); expect((await h.cold()).loaded.journals[0]!.journal.state.phase).toBe('issued');
  });

  it('verifies same-inner rewrap before returning the original handle without rewriting the first raw hello', async () => {
    const h = await harness(), issued = await h.invocation().run(), qr = parseDeviceSetupQr(issued.qr), first = hello(h, qr.code);
    const a = await h.invocation().hello(first.wire); expect(a.kind).toBe('candidate'); if (a.kind !== 'candidate') return;
    const wrapped = hello(h, qr.code, first.target, 'rewrap'); expect(wrapped.inner.id).toBe(first.inner.id); expect(wrapped.wire).not.toBe(first.wire);
    const commit = vi.spyOn(h.store, 'commit'), b = await h.invocation().hello(wrapped.wire); expect(b.kind).toBe('candidate'); if (b.kind !== 'candidate') return;
    expect(b.candidate).toBe(a.candidate); expect(b.words).toEqual(a.words); expect(commit).not.toHaveBeenCalled();
    const cold = await h.cold(); expect(new TextDecoder().decode(cold.loaded.journals[0]!.proofs.get('hello'))).toBe(first.wire);
    const bad = JSON.parse(wrapped.wire); bad.sig = '00'.repeat(64);
    await expect(h.invocation().hello(JSON.stringify(bad))).rejects.toMatchObject({ reason: 'invalid-message' }); expect(commit).not.toHaveBeenCalled();
  });

  for (const same of [false, true]) it(`durably spends a competing inner and preserves first hello (${same ? 'same device' : 'different device'})`, async () => {
    const h = await harness(), issued = await h.invocation().run(), code = parseDeviceSetupQr(issued.qr).code, first = hello(h, code);
    const accepted = await h.invocation().hello(first.wire); expect(accepted.kind).toBe('candidate'); if (accepted.kind !== 'candidate') return;
    h.time++; const second = hello(h, code, same ? first.target : newDeviceKey(insecureSeededRng('competing-target')), 'competing');
    expect(second.inner.id).not.toBe(first.inner.id);
    await expect(h.invocation().hello(second.wire)).rejects.toMatchObject({ reason: 'competing-hello' });
    const cold = await h.cold(); expect(cold.loaded.index.sequence).toBe(1);
    expect(cold.loaded.journals[0]!.journal.state).toMatchObject({ phase: 'aborted', abort: 'competing-hello', candidate: { device: first.target.pubkey, inner: first.inner.id } });
    expect(new TextDecoder().decode(cold.loaded.journals[0]!.proofs.get('hello'))).toBe(first.wire); expect(accepted.signal.aborted).toBe(true);
    expect(await h.invocation().hello(first.wire)).toEqual({ kind: 'ignored' });
  });

  for (const time of [NOW, NOW + 1, NOW - 1, NOW + 601]) it(`ignores a genuine unknown code without unrelated maintenance at time ${time}`, async () => {
    const h = await harness(), issued = await h.invocation().run(); h.time = time;
    const before = await h.cold(), built = hello(h, 'ef'.repeat(16)), get = vi.spyOn(h.keys, 'get'), commit = vi.spyOn(h.store, 'commit');
    expect(await h.invocation().hello(built.wire)).toEqual({ kind: 'ignored' });
    expect(get.mock.calls.some(([name]) => name.startsWith('root:'))).toBe(false); expect(commit).not.toHaveBeenCalled();
    const after = await h.cold(); expect(after.loaded.index).toEqual(before.loaded.index); expect(after.loaded.journals).toEqual(before.loaded.journals);
    expect(issued.signal.aborted).toBe(false);
  });

  it('retires a cold issued code before matching an otherwise valid hello', async () => {
    const h = await harness(), issued = await h.invocation().run(), built = hello(h, parseDeviceSetupQr(issued.qr).code); h.coldLeases();
    expect(await h.invocation().hello(built.wire)).toEqual({ kind: 'ignored' });
    expect((await h.cold()).loaded.journals[0]!.journal.state).toMatchObject({ phase: 'aborted', abort: 'retired' });
  });

  it('rolls the candidate phase and all original hello chunks back together on actual transaction abort', async () => {
    const h = await harness(true), issued = await h.invocation().run(), built = hello(h, parseDeviceSetupQr(issued.qr).code);
    h.hooks.beforeComplete = write => { if (Object.keys(write.meta ?? {}).some(name => name.startsWith(DEVICE_SETUP_JOURNAL_META_PREFIX))) throw Error('hello abort'); };
    await expect(h.invocation().hello(built.wire)).rejects.toThrow('hello abort');
    const cold = await h.cold(); expect(cold.loaded.journals[0]!.journal.state.phase).toBe('issued'); expect(cold.loaded.journals[0]!.proofs.has('hello')).toBe(false);
    expect(issued.signal.aborted).toBe(false); delete h.hooks.beforeComplete; expect((await h.invocation().hello(built.wire)).kind).toBe('candidate');
  });
});
