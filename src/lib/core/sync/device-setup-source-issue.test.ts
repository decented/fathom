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
    return { scope, run: () => locks.withLock(writeLock, async () => {
      check(); const { issueDeviceSetupSource } = await import('./device-setup-source-issue'); check();
      return issueDeviceSetupSource({ snapshot: frozen, person, device, actual, keyStore: keys, keyPrimitives: acceptedKeyPrimitives,
        rawStore: store, seed, chain: s.fx.recordEvents.map(wireJson), clock, rng, leases, scope, check });
    }) };
  }
  async function cold(seal = false) {
    const scope = new OpeningScope(), vault = createMetaVault(await keys.get(metaKeyName), seal ? insecureSeededRng('source-cold-fixture') : null), codec = createDeviceSetupMetadata({ device, person, vault, scope, check: () => {} });
    const reads = new DeviceSetupReads(store, scope, () => {}), loaded = await loadDeviceSetupMetadata(reads, codec);
    cleanups.push(async () => { scope.cancel(); await reads.drain(); vault.wipe(); }); return { scope, vault, codec, loaded };
  }
  return { s, device, person, keys, store, hooks, core, actual, clock, locks, writeLock, invocation, cold,
    get leases() { return leases; }, coldLeases() { leases.revoke(); leases = makeLeases(); }, get time() { return time; }, set time(value: number) { time = value; } };
}

describe('private actual source QR issuance kernel, caller-held native writer', () => {
  for (const native of [false, true]) it(`issues through the actual session writer and revokes before Snapshot observers (${native ? 'native' : 'memory'})`, async () => {
    const h = await harness(native), result = await h.core.issueDeviceSetupSource(); expect(result.kind).toBe('issued'); if (result.kind !== 'issued') return;
    expect((await h.cold()).loaded.index.sequence).toBe(1); expect(result.signal.aborted).toBe(false);
    let observerSawRetired = false;
    h.core.subscribe(() => { observerSawRetired = result.signal.aborted; });
    const saved = await h.core.save({ vaultOwner: h.person, tierName: 'private', content: { type: 'entry', item: '82'.repeat(16), op: 'create',
      set: { date: '2026-10-20', mode: 'write', text: 'Replace actual Snapshot' } } });
    expect(saved).toMatchObject({ ok: true }); expect(observerSawRetired).toBe(true); expect(result.signal.aborted).toBe(true);
    expect((await h.core.issueDeviceSetupSource()).kind).toBe('issued');
    const cold = await h.cold(); expect(cold.loaded.index.sequence).toBe(2);
    expect(cold.loaded.journals.filter(value => value.journal.state.phase === 'aborted')).toHaveLength(1);
  });

  it('retires idle session codes synchronously at key-refresh entry before its native writer is available', async () => {
    const h = await harness(), result = await h.core.issueDeviceSetupSource(); expect(result.kind).toBe('issued'); if (result.kind !== 'issued') return;
    const entered = deferred<void>(), release = deferred<void>();
    const held = h.locks.withLock(h.writeLock, async () => { entered.resolve(); await release.promise; }); await entered.promise;
    const refresh = h.core.refreshKeys();
    try { expect(result.signal.aborted).toBe(true); } finally { release.resolve(); await held; await refresh; }
  });

  it('detaches an invocation caller signal from its returned idle ceremony and retires at close entry', async () => {
    const h = await harness(), caller = new AbortController(), result = await h.core.issueDeviceSetupSource({ signal: caller.signal });
    expect(result.kind).toBe('issued'); if (result.kind !== 'issued') return;
    caller.abort(); expect(result.signal.aborted).toBe(false);
    const closed = h.core.close(); expect(result.signal.aborted).toBe(true); await closed;
    expect(await h.core.issueDeviceSetupSource()).toEqual({ kind: 'refused', reason: 'closed' });
  });

  it('shares one actual close completion and writer cleanup when an idle abort listener reenters close', async () => {
    const h = await harness(), issued = await h.core.issueDeviceSetupSource(); expect(issued.kind).toBe('issued'); if (issued.kind !== 'issued') return;
    let nested!: Promise<void>; const lock = vi.spyOn(h.locks, 'withLock');
    issued.signal.addEventListener('abort', () => { nested = h.core.close(); }, { once: true });
    const outer = h.core.close();
    try {
      expect(issued.signal.aborted).toBe(true); expect(nested).toBe(outer); expect(h.core.close()).toBe(outer);
      expect(lock.mock.calls.filter(([name]) => name === h.writeLock)).toHaveLength(1);
    } finally { await outer; await nested; }
    expect(h.core.snapshot()).toBeNull();
  });

  it('reserves session source busy admission and logical scope before options getters can close or reenter', async () => {
    const h = await harness(); let nested!: ReturnType<typeof h.core.issueDeviceSetupSource>, closed!: Promise<void>;
    const get = vi.spyOn(h.keys, 'get'), commit = vi.spyOn(h.store, 'commit');
    const result = await h.core.issueDeviceSetupSource({ get signal() {
      nested = h.core.issueDeviceSetupSource(); closed = h.core.close(); return undefined;
    } });
    expect(await nested).toEqual({ kind: 'refused', reason: 'busy' }); expect(result).toEqual({ kind: 'refused', reason: 'closed' });
    expect(get).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled(); await closed;
  });

  it('keeps actual session cancellation, busy admission and the native writer through protected provider settlement', async () => {
    const h = await harness(), raw = (await h.keys.get(metaKeyName))!, entered = deferred<void>(), physical = deferred<Uint8Array | null>();
    const get = vi.spyOn(h.keys, 'get').mockImplementation(() => { entered.resolve(); return physical.promise; }), caller = new AbortController();
    const first = h.core.issueDeviceSetupSource({ signal: caller.signal }); let settled = false, nextEntered = false;
    void first.then(() => { settled = true; }); await entered.promise; caller.abort();
    const next = h.locks.withLock(h.writeLock, async () => { nextEntered = true; });
    try {
      expect(await h.core.issueDeviceSetupSource()).toEqual({ kind: 'refused', reason: 'busy' });
      await new Promise(resolve => setImmediate(resolve)); expect(settled).toBe(false); expect(nextEntered).toBe(false);
    } finally { physical.resolve(raw); }
    expect(await first).toEqual({ kind: 'refused', reason: 'cancelled' }); await next; get.mockRestore();
    expect([...raw].every(byte => byte === 0)).toBe(true);
  });

  it('rechecks current session after hostile caller-listener cleanup before handing off any QR', async () => {
    const h = await harness(), caller = new AbortController(); let closed!: Promise<void>;
    vi.spyOn(caller.signal, 'removeEventListener').mockImplementation(() => { closed = h.core.close(); });
    expect(await h.core.issueDeviceSetupSource({ signal: caller.signal })).toEqual({ kind: 'refused', reason: 'closed' });
    await closed; expect((await h.cold()).loaded.index.sequence).toBe(1);
  });

  it('guards the actual protected method getter before dispatch when it closes the session', async () => {
    const h = await harness(), descriptor = Object.getOwnPropertyDescriptor(h.keys, 'get')!, dispatched = vi.fn(async () => null);
    let closed!: Promise<void>;
    Object.defineProperty(h.keys, 'get', { configurable: true, get() { closed = h.core.close(); return dispatched; } });
    try {
      expect(await h.core.issueDeviceSetupSource()).toEqual({ kind: 'refused', reason: 'closed' }); expect(dispatched).not.toHaveBeenCalled();
    } finally { Object.defineProperty(h.keys, 'get', descriptor); await closed; }
  });

  it('reports a freshly missing required protected root despite the usable cached ordinary ring', async () => {
    const h = await harness(), own = h.s.fx.vaults.mum;
    await h.keys.delete(rootKeyName(own.vaultId, rootFingerprint(own.root)));
    expect(await h.core.issueDeviceSetupSource()).toEqual({ kind: 'refused', reason: 'no-root' });
    const cold = await h.cold(); expect(cold.loaded.index.sequence).toBe(0); expect(cold.loaded.journals).toHaveLength(0);
  });

  it('retains the actual protected provider failure through the real kernel logical guard', async () => {
    const h = await harness(), own = h.s.fx.vaults.mum, name = rootKeyName(own.vaultId, rootFingerprint(own.root)), get = h.keys.get.bind(h.keys), failure = Error('actual kernel protected failure');
    vi.spyOn(h.keys, 'get').mockImplementation(key => key === name ? Promise.reject(failure) : get(key));
    await expect(h.invocation().run()).rejects.toBe(failure);
  });

  it('preserves actual-byte scope refusal through the public kernel despite provider index overrides', async () => {
    const h = await harness(), own = h.s.fx.vaults.mum, name = rootsIndexName(own.vaultId), get = h.keys.get.bind(h.keys), raw = new Uint8Array(8 * 1024 * 1024 + 1).fill(7);
    Object.defineProperties(raw, { length: { value: 2 }, slice: { value: () => utf8('[]') }, fill: { value: () => raw } });
    vi.spyOn(h.keys, 'get').mockImplementation(key => key === name ? Promise.resolve(raw) : get(key));
    try {
      expect(await h.core.issueDeviceSetupSource()).toEqual({ kind: 'refused', reason: 'scope-too-large' });
      expect(Uint8Array.prototype.every.call(raw, byte => byte === 0)).toBe(true);
    } finally { Uint8Array.prototype.fill.call(raw, 0); }
  });

  for (const source of ['identity', 'unbound', 'child'] as const) it(`rejects actual ${source} source admission before protected reads or maintenance commits`, async () => {
    const h = await harness(false, insecureSeededRng('source-issue'), source);
    if (source === 'identity') expect(h.core.snapshot()!.ledger.devices.get(h.device.pubkey)?.person).toBe(h.person);
    const get = vi.spyOn(h.keys, 'get'), commit = vi.spyOn(h.store, 'commit');
    await expect(h.invocation().run()).rejects.toMatchObject({ reason: source === 'identity' ? 'invalid-local-state' : source === 'child' ? 'not-member' : 'sender-not-bound' });
    expect(get).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  });

  for (const changed of [NOW - 1, NOW + 600]) it(`withholds the committed QR if time changes across final cleanup (${changed < NOW ? 'rollback' : 'expiry'})`, async () => {
    const h = await harness(); let calls = 0;
    vi.spyOn(h.clock, 'nowSeconds').mockImplementation(() => {
      const value = h.time; if (++calls === 3) queueMicrotask(() => { h.time = changed; }); return value;
    });
    await expect(h.invocation().run()).rejects.toMatchObject({ reason: changed < NOW ? 'clock-rollback' : 'state-not-ready' });
    const cold = await h.cold(), stored = cold.loaded.journals[0]!.journal;
    expect(cold.loaded.index.sequence).toBe(1); expect(stored.state.phase).toBe('issued');
    expect(h.leases.byId(stored.ceremony, 1)).toBeNull();
  });

  for (const changed of [NOW - 1, NOW + 600]) it(`durably retires the newly committed code when its actual commit settles after ${changed < NOW ? 'rollback' : 'expiry'}`, async () => {
    const h = await harness(), commit = h.store.commit.bind(h.store);
    vi.spyOn(h.store, 'commit').mockImplementation(async write => {
      await commit(write);
      if (Object.keys(write.meta ?? {}).some(name => name.startsWith(DEVICE_SETUP_JOURNAL_META_PREFIX))) h.time = changed;
    });
    await expect(h.invocation().run()).rejects.toMatchObject({ reason: changed < NOW ? 'clock-rollback' : 'state-not-ready' });
    const cold = await h.cold(); expect(cold.loaded.index).toMatchObject({ sequence: 1, highWater: Math.max(NOW, changed) });
    expect(cold.loaded.journals[0]!.journal.state).toMatchObject({ phase: 'aborted', abort: changed < NOW ? 'clock-rollback' : 'expired' });
    expect(h.leases.byId(cold.loaded.journals[0]!.journal.ceremony, 1)).toBeNull();
  });

  for (const unsafe of [-1, NaN, 1.25, Number.MAX_SAFE_INTEGER + 1]) it(`refuses unsafe source time ${unsafe} without changing durable setup state`, async () => {
    const h = await harness(); h.time = unsafe;
    const commit = vi.spyOn(h.store, 'commit');
    await expect(h.invocation().run()).rejects.toMatchObject({ reason: 'invalid-local-state' });
    expect(commit).not.toHaveBeenCalled(); expect((await h.cold()).loaded.journals).toHaveLength(0);
  });

  it('rejects a queued invocation pinned to the previous actual Snapshot before any provider or commit', async () => {
    const h = await harness(), operation = h.invocation(), previous = h.core.snapshot();
    const saved = await h.core.save({ vaultOwner: h.person, tierName: 'private', content: { type: 'entry', item: '81'.repeat(16), op: 'create',
      set: { date: '2026-10-20', mode: 'write', text: 'After queued issue' } } });
    expect(saved).toMatchObject({ ok: true }); expect(h.core.snapshot()).not.toBe(previous);
    const get = vi.spyOn(h.keys, 'get'), commit = vi.spyOn(h.store, 'commit');
    await expect(operation.run()).rejects.toMatchObject({ name: 'AbortError' });
    expect(get).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  });

  it('refuses to issue while the store holds an erasure barrier, before any binding or journal (Ruling 3, interim)', async () => {
    const h = await harness(); await h.store.commit({ deleted: { put: [{ type: 'event', id: 'cd'.repeat(32), author: null, c: null, at: NOW }] } });
    const commit = vi.spyOn(h.store, 'commit');
    expect(await h.core.issueDeviceSetupSource()).toEqual({ kind: 'refused', reason: 'unsupported-history' });
    expect(commit.mock.calls.some(([write]) => write.events?.put?.length || write.outbox?.put?.length
      || Object.keys(write.meta ?? {}).some(name => name.startsWith(DEVICE_SETUP_JOURNAL_META_PREFIX)))).toBe(false);
    const cold = await h.cold(); expect(cold.loaded.index.sequence).toBe(0); expect(cold.loaded.journals).toHaveLength(0);
  });

  it('refuses to issue on a blob barrier row as well: the packet hold counts event and blob rows alike', async () => {
    const h = await harness(); await h.store.commit({ deleted: { put: [{ type: 'blob', id: 'ab'.repeat(32), author: null, c: null, at: NOW }] } });
    expect(await h.core.issueDeviceSetupSource()).toEqual({ kind: 'refused', reason: 'unsupported-history' });
    expect((await h.cold()).loaded.journals).toHaveLength(0);
  });

  it('a forward clock jump does not lock set-up for good: once its ceremony has ended, an earlier reading lowers highWater and a new code is issued (Ruling 5)', async () => {
    const h = await harness(); h.time = NOW + 86400;
    const jumped = await h.core.issueDeviceSetupSource(); expect(jumped.kind).toBe('issued'); if (jumped.kind !== 'issued') return;
    expect(await h.core.cancelDeviceSetupSource(jumped.ceremony)).toEqual({ kind: 'cancelled' });
    h.time = NOW;
    const again = await h.core.issueDeviceSetupSource(); expect(again.kind).toBe('issued'); if (again.kind !== 'issued') return;
    expect(again.expiresAt).toBe(NOW + 600);
    const cold = await h.cold(); expect(cold.loaded.index).toMatchObject({ sequence: 2, highWater: NOW });
    expect(cold.loaded.journals).toHaveLength(1); expect(cold.loaded.journals[0]!.journal.state).toMatchObject({ phase: 'issued', sequence: 2 });
  });

  it('with a set-up still in flight a reading before highWater refuses clock-rollback as before, and only once it has been retired does the next action lower it (Ruling 5)', async () => {
    const h = await harness(); h.time = NOW + 86400;
    const showing = await h.core.issueDeviceSetupSource(); expect(showing.kind).toBe('issued'); if (showing.kind !== 'issued') return;
    h.time = NOW;
    expect(await h.core.issueDeviceSetupSource()).toEqual({ kind: 'refused', reason: 'clock-rollback' });
    expect(showing.signal.aborted).toBe(true);
    const held = await h.cold(); expect(held.loaded.index).toMatchObject({ sequence: 1, highWater: NOW + 86400 });
    expect(held.loaded.journals[0]!.journal.state).toMatchObject({ phase: 'aborted', abort: 'clock-rollback' });
    const next = await h.core.issueDeviceSetupSource(); expect(next.kind).toBe('issued');
    const cold = await h.cold(); expect(cold.loaded.index).toMatchObject({ sequence: 2, highWater: NOW }); expect(cold.loaded.journals).toHaveLength(1);
  });

  it('never lowers highWater while an issued journal is stored, even one without its live lease: the next action retires it and refuses', async () => {
    const h = await harness(); h.time = NOW + 86400;
    const first = await h.invocation().run(); expect(first.kind).toBe('issued'); // its lease is this harness\'s, so the session knows nothing of it: cold
    h.time = NOW;
    expect(await h.core.issueDeviceSetupSource()).toEqual({ kind: 'refused', reason: 'clock-rollback' });
    expect((await h.cold()).loaded.index.highWater).toBe(NOW + 86400);
  });

  it('a code left open when the app was killed under a jumped clock does not lock the source screen: discovery answers, and the first issue retires it (V-02)', async () => {
    const h = await harness(); h.time = NOW + 86400;
    expect((await h.invocation().run()).kind).toBe('issued'); h.coldLeases(); h.time = NOW;
    const commit = vi.spyOn(h.store, 'commit');
    expect(await h.core.inspectDeviceSetupSourcePreparations()).toEqual({ kind: 'preparations', items: [] }); expect(commit).not.toHaveBeenCalled();
    expect(await h.core.issueDeviceSetupSource()).toEqual({ kind: 'refused', reason: 'clock-rollback' });
    expect((await h.cold()).loaded.journals[0]!.journal.state).toMatchObject({ phase: 'aborted', abort: 'clock-rollback' });
    expect((await h.core.issueDeviceSetupSource()).kind).toBe('issued'); expect((await h.cold()).loaded.index.highWater).toBe(NOW);
  });

  it('durably aborts existing codes when the clock rolls back during actual root proof reads', async () => {
    const h = await harness(), first = await h.invocation().run(), get = h.keys.get.bind(h.keys);
    vi.spyOn(h.keys, 'get').mockImplementation(async name => {
      const value = await get(name); if (name.startsWith('root:')) h.time = NOW - 1; return value;
    });
    await expect(h.invocation().run()).rejects.toMatchObject({ reason: 'clock-rollback' });
    const cold = await h.cold(); expect(first.signal.aborted).toBe(true);
    expect(cold.loaded.index).toMatchObject({ sequence: 1, highWater: NOW });
    expect(cold.loaded.journals[0]!.journal.state).toMatchObject({ phase: 'aborted', abort: 'clock-rollback' });
  });

  for (const native of [false, true]) it(`durably commits exact chain/index before returning a live QR without ordinary or protected writes (${native ? 'native' : 'memory'})`, async () => {
    const h = await harness(native), before = await h.store.readAll(), put = vi.spyOn(h.keys, 'put'), remove = vi.spyOn(h.keys, 'delete');
    const result = await h.invocation().run(), qr = parseDeviceSetupQr(result.qr), cold = await h.cold();
    expect(qr.person).toBe(h.person); expect(qr.device).toBe(h.device.pubkey); expect(qr.head).toBe(h.core.snapshot()!.ledger.record.eventId);
    expect(qr.expiresAt - qr.issuedAt).toBe(600); expect(result.signal.aborted).toBe(false);
    expect(h.leases.ceremony(result.ceremony)?.sequence).toBe(1); expect(cold.loaded.index).toMatchObject({ sequence: 1, highWater: NOW });
    const transcript = captureDeviceSetupSourceTranscript({ stored: cold.loaded.journals[0]!, device: h.device, codec: cold.codec, scope: cold.scope, check: () => {} });
    expect(transcript.source.state.qr).toBe(result.qr); expect(transcript.chain.wires).toEqual(h.s.fx.recordEvents.map(wireJson));
    expect(await h.store.readAll()).toEqual(before); expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
  });

  for (const native of [false, true]) it(`rolls final issuance index/sequence/journal/proofs back together on transaction abort (${native ? 'native' : 'memory'})`, async () => {
    const h = await harness(native);
    h.hooks.beforeComplete = write => { if (Object.keys(write.meta ?? {}).some(name => name.startsWith(DEVICE_SETUP_JOURNAL_META_PREFIX))) throw Error('issuance abort'); };
    await expect(h.invocation().run()).rejects.toThrow('issuance abort');
    const cold = await h.cold(); expect(cold.loaded.index.sequence).toBe(0); expect(cold.loaded.index.highWater).toBe(NOW); expect(cold.loaded.journals).toHaveLength(0);
    expect((await h.store.metaNames('device-setup:', 8192)).names).toEqual([DEVICE_SETUP_INDEX_META_NAME]);
    delete h.hooks.beforeComplete; expect((await h.invocation().run()).kind).toBe('issued');
  });

  it('does not revive a cold unconfirmed code, preserving its original proof while durably aborting it', async () => {
    const h = await harness(), first = await h.invocation().run(), before = await h.cold(), original = before.loaded.journals[0]!.proofs.get('chain')!.slice();
    h.coldLeases(); const next = await h.invocation().run(), after = await h.cold(); expect(first.signal.aborted).toBe(true); expect(next.qr).not.toBe(first.qr);
    expect(after.loaded.index.sequence).toBe(2); expect(after.loaded.journals.map(value => value.journal.state.phase).sort()).toEqual(['aborted', 'issued']);
    const retired = after.loaded.journals.find(value => value.journal.state.phase === 'aborted')!;
    expect(retired.journal.state.abort).toBe('retired'); expect(retired.proofs.get('chain')).toEqual(original); original.fill(0);
  });

  it('persists clock rollback retirement without lowering highwater or advancing issuance sequence', async () => {
    const h = await harness(), first = await h.invocation().run(); h.time = NOW - 1;
    await expect(h.invocation().run()).rejects.toMatchObject({ reason: 'clock-rollback' }); const cold = await h.cold();
    expect(first.signal.aborted).toBe(true); expect(cold.loaded.index).toMatchObject({ sequence: 1, highWater: NOW });
    expect(cold.loaded.journals[0]!.journal.state).toMatchObject({ phase: 'aborted', abort: 'clock-rollback' });
  });

  it('never reuses a pruned code under repeated randomness or revives an old handle when its ID recurs', async () => {
    const h = await harness(false, { bytes: size => new Uint8Array(size).fill(5) }), first = await h.invocation().run(), firstQr = parseDeviceSetupQr(first.qr);
    h.time += 601; const next = await h.invocation().run(), nextQr = parseDeviceSetupQr(next.qr), cold = await h.cold();
    expect(nextQr.code).not.toBe(firstQr.code); expect(first.signal.aborted).toBe(true); expect(h.leases.ceremony(first.ceremony)).toBeNull();
    expect(cold.loaded.index.sequence).toBe(2); expect(cold.loaded.journals).toHaveLength(1); expect(h.leases.ceremony(next.ceremony)?.sequence).toBe(2);
  });

  it('truthfully refuses a fifth live code without replacing any of the first four', async () => {
    const h = await harness(), issued = [];
    for (let index = 0; index < 4; index++) issued.push(await h.invocation().run());
    await expect(h.invocation().run()).rejects.toMatchObject({ reason: 'capacity' }); const cold = await h.cold();
    expect(cold.loaded.index.sequence).toBe(4); expect(cold.loaded.journals).toHaveLength(4);
    for (const result of issued) expect(h.leases.ceremony(result.ceremony)).not.toBeNull();
  });

  it('issues the final safe sequence once and then refuses without wrapping or replacing it', async () => {
    const h = await harness(), cold = await h.cold(true);
    await h.store.commit({ meta: { [DEVICE_SETUP_INDEX_META_NAME]: cold.codec.sealIndex({ ...cold.loaded.index, sequence: Number.MAX_SAFE_INTEGER - 1, highWater: NOW }) } });
    const last = await h.invocation().run(); expect(h.leases.ceremony(last.ceremony)?.sequence).toBe(Number.MAX_SAFE_INTEGER);
    await expect(h.invocation().run()).rejects.toMatchObject({ reason: 'scope-too-large' });
    const after = await h.cold(); expect(after.loaded.index.sequence).toBe(Number.MAX_SAFE_INTEGER); expect(after.loaded.journals).toHaveLength(1);
    expect(h.leases.ceremony(last.ceremony)).not.toBeNull();
  });

  it('holds all 64 retained unexpired aborted journals without evicting them or reading protected roots', async () => {
    const h = await harness(), cold = await h.cold(true), { codec } = cold, meta: Record<string, string> = {}, entries = [];
    for (let sequence = 1; sequence <= 64; sequence++) {
      const id = sequence.toString(16).padStart(32, '0'), chain = h.s.fx.recordEvents.map(wireJson), code = codec.code(sequence, new Uint8Array(16));
      const pin = captureDeviceSetupChain(chain, h.person, h.s.fx.familyId, () => {}).pin;
      const qr = encodeDeviceSetupQr({ v: 1, type: 'fathom-adult-device-setup', ...pin, person: h.person, device: h.device.pubkey, code,
        issuedAt: NOW, expiresAt: NOW + 600, relays: [] }, () => {});
      const bytes = utf8(JSON.stringify(chain)), proof = codec.sealProof(id, 'source', 'chain', pin.head, bytes); bytes.fill(0);
      const journal = codec.captureJournal(id, 'source', { v: 1, purpose: 'same-person-adult-device-setup', person: h.person, device: h.device.pubkey,
        ceremony: id, role: 'source', proofs: [proof.proof], state: { v: 1, phase: 'aborted', sequence, qr, candidate: null, binding: null, delivery: null, abort: 'cancelled' } });
      Object.assign(meta, proof.meta); meta[codec.journalName(id, 'source')] = codec.sealJournal(id, 'source', journal); entries.push({ id, role: 'source' as const });
    }
    meta[DEVICE_SETUP_INDEX_META_NAME] = codec.sealIndex({ ...cold.loaded.index, sequence: 64, highWater: NOW, entries }); await h.store.commit({ meta });
    const get = vi.spyOn(h.keys, 'get'), commit = vi.spyOn(h.store, 'commit');
    await expect(h.invocation().run()).rejects.toMatchObject({ reason: 'capacity' });
    expect(get.mock.calls.some(([name]) => name.startsWith('root:'))).toBe(false); expect(commit).not.toHaveBeenCalled();
    const after = await h.cold(); expect(after.loaded.index.sequence).toBe(64); expect(after.loaded.journals).toHaveLength(64);
  });

  it('keeps physical provider and native writer ownership after cancellation until actual protected settlement', async () => {
    const h = await harness(), raw = (await h.keys.get(metaKeyName))!, entered = deferred<void>(), physical = deferred<Uint8Array | null>();
    const get = vi.spyOn(h.keys, 'get').mockImplementation(() => { entered.resolve(); return physical.promise; }), operation = h.invocation();
    let settled = false, nextEntered = false;
    const first = operation.run(), rejected = expect(first).rejects.toMatchObject({ name: 'AbortError' }); void first.finally(() => { settled = true; }).catch(() => {});
    await entered.promise; operation.scope.cancel(); const next = h.locks.withLock(h.writeLock, async () => { nextEntered = true; });
    try { await new Promise(resolve => setImmediate(resolve)); expect(settled).toBe(false); expect(nextEntered).toBe(false); }
    finally { physical.resolve(raw); await rejected; await next; get.mockRestore(); }
    expect([...raw].every(byte => byte === 0)).toBe(true); expect((await h.cold()).loaded.journals).toHaveLength(0);
  });

  it('retains actual committed-but-unexposed state after late cancellation, then cold-retires it rather than returning a QR', async () => {
    const h = await harness(), operation = h.invocation(), commit = h.store.commit.bind(h.store);
    const observed = vi.spyOn(h.store, 'commit').mockImplementation(async write => {
      await commit(write); if (Object.keys(write.meta ?? {}).some(name => name.startsWith(DEVICE_SETUP_JOURNAL_META_PREFIX))) operation.scope.cancel();
    });
    await expect(operation.run()).rejects.toMatchObject({ name: 'AbortError' }); observed.mockRestore();
    expect((await h.cold()).loaded.index.sequence).toBe(1); const next = await h.invocation().run(), cold = await h.cold();
    expect(cold.loaded.index.sequence).toBe(2); expect(cold.loaded.journals.filter(value => value.journal.state.phase === 'aborted')).toHaveLength(1);
    expect(h.leases.ceremony(next.ceremony)?.sequence).toBe(2);
  });
});
