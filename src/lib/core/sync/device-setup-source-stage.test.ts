import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex, utf8 } from '../bytes';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { deviceItemId } from '../facts/fields';
import { wireJson } from '../events/wire';
import { acceptedKeyPrimitives, loadKeyRing, rootKeyName, rootsIndexName } from '../keys/keyring';
import * as ringModule from '../keys/keyring';
import * as epochModule from './epoch-trial';
import { epochId, tierKey } from '../keys/vault';
import { createMetaVault, DEVICE_SETUP_INDEX_META_NAME, DEVICE_SETUP_JOURNAL_META_PREFIX, metaKeyName } from '../keys/meta-seal';
import { rootFingerprint } from '../keys/vault';
import { foldedConfigs } from '../keys/vault-configs';
import { OpeningScope, openingAborted } from '../opening';
import { inProcessLocks, insecureSeededRng, memoryKeyStore, type Rng } from '../ports';
import { openFathom } from '../session';
import { memoryStore } from '../store/memory';
import { dbName, META, type StoreTestHooks } from '../store/store';
import { createDeviceSetupMetadata } from './device-setup-metadata';
import { captureDeviceSetupChain, extendDeviceSetupChain } from './device-setup-chain';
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
  const core = await openFathom({ store, keyStore: keys, locks, device, person, signer: null, rng, clock, outboxEndpoints: browserEndpointCodec }), snapshot = core.snapshot()!;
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
      stage: (fact: string, max = 8, known: (result: import('./device-setup-source-stage').KnownDeviceSetupSourceStaged) => void = () => {}) => locked(async args => {
        const { stageDeviceSetupSource } = await import('./device-setup-source-stage'); return stageDeviceSetupSource({ ...args, known }, fact, max);
      }),
      run: () => locked(async args => { const { issueDeviceSetupSource } = await import('./device-setup-source-issue'); check(); return issueDeviceSetupSource(args); }),
      basis: (modify?: (bound: ReturnType<typeof captureDeviceSetupSourceBoundTranscript>, proof: Awaited<ReturnType<typeof import('./device-setup-source-proof')['proveDeviceSetupSource']>>) => ReturnType<typeof captureDeviceSetupSourceBoundTranscript> | void) => locked(async args => {
        const { withDeviceSetupSourceWork } = await import('./device-setup-source-work'), { proveDeviceSetupSource } = await import('./device-setup-source-proof');
        return withDeviceSetupSourceWork(args, async work => { const selected = work.transcripts.find(value => value.kind === 'bound');
          if (!selected || selected.kind !== 'bound') throw Error('fixture bound metadata');
          const proof = await proveDeviceSetupSource({ ...args, reads: work.reads, scope: work.resources, check: work.caller });
          const retained = modify?.(selected, proof) ?? selected;
          return prepareDeviceSetupSourceDeliveryBasis({ bound: retained, proof, currentChain: work.chain, check: work.current });
        }, 'explicit', 'with-bound');
      }),
      auditBound: () => locked(async args => { const { withDeviceSetupSourceWork } = await import('./device-setup-source-work'); check();
        return withDeviceSetupSourceWork(args, async work => work.transcripts.map(value => ({ phase: value.source.state.phase, bound: 'inventory' in value })), 'explicit', 'with-bound'); }),
      hello: (wire: unknown) => locked(async args => { const { acceptDeviceSetupSourceHello } = await import('./device-setup-source-hello'); check(); return acceptDeviceSetupSourceHello(args, wire); }),
    };
  }
  async function cold(seal = false) {
    const scope = new OpeningScope(), vault = createMetaVault(await keys.get(metaKeyName), seal ? insecureSeededRng('source-cold-fixture') : null), codec = createDeviceSetupMetadata({ device, person, vault, scope, check: () => {} });
    const reads = new DeviceSetupReads(store, scope, () => {}), loaded = await loadDeviceSetupMetadata(reads, codec);
    cleanups.push(async () => { scope.cancel(); await reads.drain(); vault.wipe(); }); return { scope, vault, codec, loaded };
  }
  return { s, device, person, seed, rng, keys, store, hooks, core, actual, clock, locks, writeLock, invocation, cold,
    get leases() { return leases; }, coldLeases() { leases.revoke(); leases = makeLeases(); }, get time() { return time; }, set time(value: number) { time = value; } };
}


function hello(h: Awaited<ReturnType<typeof harness>>, code: string, target = newDeviceKey(insecureSeededRng('source-hello-target')), nonce = 'first') {
  const scope = new OpeningScope(); cleanups.push(() => { target.secretKey.fill(0); });
  try { return { target, ...buildDeviceSetupHello({ device: target, recipient: h.device.pubkey, code, rng: insecureSeededRng('hello-' + nonce), clock: h.clock, scope, check: () => {} }) }; }
  finally { scope.cancel(); }
}


import { captureDeviceSetupSourceBoundTranscript } from './device-setup-source-bound-transcript';
import { deviceSetupSourceDeliveryRevision } from './device-setup-source-journal';

async function bound(native = false, at?: number) {
  const h = await harness(native); if (at !== undefined) h.time = at;
  const issued = await h.core.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
  const request = hello(h, parseDeviceSetupQr(issued.qr).code);
  const accepted = await h.core.acceptDeviceSetupSourceHello(request.wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
  const result = await h.core.confirmDeviceSetupSource(accepted.candidate); if (result.kind !== 'bound') throw Error('fixture confirm');
  const cold = await h.cold(true), stored = cold.loaded.journals[0]!;
  const read = (value = stored) => captureDeviceSetupSourceBoundTranscript({ stored: value, device: h.device, codec: cold.codec, scope: cold.scope, check: () => {} });
  return Object.assign(h, { initialCold: cold, stored, read, target: request.target, confirmed: result });
}


import { prepareDeviceSetupSourceDeliveryBasis } from './device-setup-source-delivery-basis';
import { buildRecordWrap, wireDigest } from './record-wrap';

import { openDeviceSetupMessage } from './device-setup-message';
import * as messageModule from './device-setup-message';

describe('actual local bound source staging transaction', () => {
  it('stages one root under the total count bound with blocked queue and bound proof in one actual transaction', async () => {
    const h = await bound(), commit = vi.spyOn(h.store, 'commit'), known = vi.fn();
    const result = await h.invocation().stage(h.confirmed.fact, 1, known);
    expect(result).toMatchObject({ kind: 'staged', added: 1, retained: 1 }); expect(known).toHaveBeenCalledWith(result);
    expect(commit).toHaveBeenCalledTimes(1);
    const write = commit.mock.calls[0]![0]; expect(Object.keys(write).sort()).toEqual(['events', 'meta', 'outbox']);
    expect(write.events!.put).toHaveLength(1); expect(write.outbox!.put).toHaveLength(1);
    expect(write.outbox!.put![0]!).toMatchObject({ type: 'event', relays: {} });
    const scope = new OpeningScope();
    try {
      const opened = openDeviceSetupMessage(write.events!.put![0]!.wire, h.target, scope, () => {});
      expect(opened).toMatchObject({ kind: 'root', recipientBinding: h.confirmed.fact, sender: h.device.pubkey });
      const tuple = h.read().inventory.roots[0]!, vault = Object.values(h.s.fx.vaults).find(vault => vault.vaultId === tuple.vault)!;
      const expected = fromHex(vault.root, 32);
      try { expect(opened.kind).toBe('root'); if (opened.kind === 'root') { expect(opened.vault).toBe(tuple.vault); expect(opened.root).toEqual(expected); } }
      finally { expected.fill(0); }
    } finally { scope.cancel(); }
    const cold = await h.cold(), retained = captureDeviceSetupSourceBoundTranscript({ stored: cold.loaded.journals[0]!, device: h.device, codec: cold.codec, scope: cold.scope, check: () => {} });
    expect(retained.inventory.roots.filter(root => root.outgoing)).toHaveLength(1); expect(retained.directory!.records.every(record => !record.wire)).toBe(true);
    expect(retained.source.state.binding!.fact).toBe(h.confirmed.fact);
  });

  it('retains exact root, record and directory ciphertext on fresh retry without ordinary binding/counter writes', async () => {
    const h = await bound(); const first = await h.invocation().stage(h.confirmed.fact, 32);
    expect(first).toMatchObject({ kind: 'staged', pending: 0 });
    const before = await h.store.readAll(), commit = vi.spyOn(h.store, 'commit');
    const second = await h.invocation().stage(h.confirmed.fact, 32);
    expect(second).toMatchObject({ kind: 'staged', added: 0, pending: 0 }); expect(commit).not.toHaveBeenCalled();
    expect(await h.store.readAll()).toEqual(before);
    const cold = await h.cold(), retained = captureDeviceSetupSourceBoundTranscript({ stored: cold.loaded.journals[0]!, device: h.device, codec: cold.codec, scope: cold.scope, check: () => {} });
    expect(retained.directory!.records.every(record => record.wire)).toBe(true); expect(retained.directory!.hello).toBeNull();
    expect(retained.outerIds).toHaveLength(first.kind === 'staged' ? first.retained : 0);
  });

  it('rolls back ciphertext, outbox and journal together on actual native abort and permits retry', async () => {
    const h = await bound(true), before = await h.store.readAll(), cold = await h.cold();
    h.hooks.beforeComplete = write => { if (write.events?.put?.some(row => row.kind === 1059)) throw Error('stage native abort'); };
    await expect(h.invocation().stage(h.confirmed.fact, 1)).rejects.toThrow('stage native abort');
    expect(await h.store.readAll()).toEqual(before);
    expect((await h.cold()).loaded.journals[0]!.journal).toEqual(cold.loaded.journals[0]!.journal);
    h.hooks.beforeComplete = undefined; expect(await h.invocation().stage(h.confirmed.fact, 1)).toMatchObject({ kind: 'staged', added: 1 });
  });

  it('ignores an unknown binding selector before unrelated rollback maintenance', async () => {
    const h = await bound(), commit = vi.spyOn(h.store, 'commit'); h.time--;
    expect(await h.invocation().stage('cc'.repeat(32), 1)).toEqual({ kind: 'ignored' }); expect(commit).not.toHaveBeenCalled();
  });

  it('reports known actual staged durability despite a later known callback failure', async () => {
    const h = await bound();
    const result = await h.invocation().stage(h.confirmed.fact, 1, () => { throw Error('late callback'); });
    expect(result).toMatchObject({ kind: 'staged', added: 1 });
    expect((await h.store.events()).filter(row => row.kind === 1059)).toHaveLength(1);
  });

  it('atomically replaces an advanced delivery basis while preserving original binding and deleting only owned old ciphertext', async () => {
    const h = await bound(true); await h.invocation().stage(h.confirmed.fact, 32);
    const before = await h.cold(), previous = captureDeviceSetupSourceBoundTranscript({ stored: before.loaded.journals[0]!, device: h.device,
      codec: before.codec, scope: before.scope, check: () => {} });
    const oldIds = previous.outerIds, content = JSON.parse(h.s.fx.recordEvents.at(-1)!.content);
    const record = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...content, version: 3 }) });
    const scope = new OpeningScope();
    try {
      const wire = buildRecordWrap({ record, device: h.device, recipient: h.device.pubkey, rng: insecureSeededRng('stage-new-head'), clock: h.clock, scope }).wire;
      expect(await h.core.acceptDeviceRecordEnvelope(wire, { expectedRecord: previous.deliveryChain.pin.head })).toMatchObject({ kind: 'accepted', change: 'advanced' });
    } finally { scope.cancel(); }
    h.s.fx.recordEvents.push(record); h.seed.records = JSON.stringify(h.s.fx.recordEvents.map(wireJson));
    const beforeRows = await h.store.readAll(); h.hooks.beforeComplete = write => { if (write.events?.put?.some(row => row.kind === 1059)) throw Error('rebase abort'); };
    await expect(h.invocation().stage(h.confirmed.fact, 1)).rejects.toThrow('rebase abort');
    expect(await h.store.readAll()).toEqual(beforeRows);
    expect((await h.cold()).loaded.journals[0]!.journal).toEqual(before.loaded.journals[0]!.journal);
    h.hooks.beforeComplete = undefined; const commit = vi.spyOn(h.store, 'commit');
    expect(await h.invocation().stage(h.confirmed.fact, 1)).toMatchObject({ kind: 'staged', head: record.id, added: 1, retained: 1 });
    expect(commit).toHaveBeenCalledTimes(1); const write = commit.mock.calls[0]![0];
    expect(write.events!.del).toEqual(oldIds); expect(write.outbox!.del).toEqual(oldIds.map(id => 'event:' + id));
    const rows = await h.store.readAll(); expect(rows.events.some(row => oldIds.includes(row.id))).toBe(false); expect(rows.outbox.some(row => oldIds.includes(row.ref))).toBe(false);
    const after = await h.cold(), next = captureDeviceSetupSourceBoundTranscript({ stored: after.loaded.journals[0]!, device: h.device, codec: after.codec, scope: after.scope, check: () => {} });
    expect(next.source.state.binding).toEqual(previous.source.state.binding); expect(next.source.qr).toEqual(previous.source.qr);
    expect(next.deliveryChain.pin.head).toBe(record.id); expect(next.directory!.records).toHaveLength(3);
    expect(next.directory!.records.every(row => row.wire === null)).toBe(true); expect(next.directory!.hello).toBeNull();
    for (const proof of previous.source.journal.proofs.filter(proof => proof.slot === 'inventory' || proof.slot === 'directory')) {
      for (let chunk = 0; chunk < proof.chunks; chunk++) expect(await h.store.meta(before.codec.proofName(previous.source.journal.ceremony, 'source', proof, chunk))).toBeNull();
    }
  });

  it.each(['missing-event', 'received', 'moved', 'receipt'] as const)('refuses %s retained ciphertext before any actual stage write', async change => {
    const h = await bound(); await h.invocation().stage(h.confirmed.fact, 1);
    const row = (await h.store.events()).find(row => row.kind === 1059)!;
    if (change === 'missing-event') await h.store.commit({ events: { del: [row.id] } });
    if (change === 'received') await h.store.commit({ events: { put: [{ ...row, imported: true }] } });
    if (change === 'moved') await h.store.commit({ events: { del: [row.id] }, parked: { put: [{ id: row.id, wire: row.wire, author: row.author, reason: 'moved', since: NOW, nextRetry: null }] } });
    if (change === 'receipt') {
      const queue = (await h.store.outbox()).find(queue => queue.ref === row.id)!;
      await h.store.commit({ outbox: { put: [{ ...queue, relays: { 'wss://relay.example': { state: 'ok', attempts: 1, nextAt: null } } }] } });
    }
    const commit = vi.spyOn(h.store, 'commit');
    await expect(h.invocation().stage(h.confirmed.fact, 1)).rejects.toMatchObject({ reason: 'invalid-local-state' }); expect(commit).not.toHaveBeenCalled();
  });

  it.each(['construction', 'sealing', 'commit-lookup', 'clock-after-lookup'] as const)('reproves the exact recipient when a genuine conflict arrives during %s', async phase => {
    const h = await bound(), draw = h.rng.bytes.bind(h.rng), commit = h.store.commit.bind(h.store);
    const conflict = h.s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(h.target.pubkey), op: 'create',
      set: { device: h.target.pubkey, label: 'Conflict during stage', platform: 'web' } });
    let injected = false, built = false; const build = messageModule.buildDeviceSetupRoot;
    vi.spyOn(messageModule, 'buildDeviceSetupRoot').mockImplementation(args => { const result = build(args); built = true; return result; });
    const inject = () => { if (!injected) { injected = true; void commit({ events: { put: [{ id: conflict.id, wire: wireJson(conflict), kind: conflict.kind, author: conflict.pubkey,
      v: readFactTags(conflict)!.tierId, c: readFactTags(conflict)!.counter, authored: false, storedAt: NOW }] } }); } };
    vi.spyOn(h.rng, 'bytes').mockImplementation(size => {
      if (phase === 'construction' || phase === 'sealing' && built) inject();
      return draw(size);
    });
    if (phase === 'commit-lookup') Object.defineProperty(h.store, 'commit', { configurable: true, get() { inject(); return commit; } });
    if (phase === 'clock-after-lookup') {
      let looked = false;
      Object.defineProperty(h.store, 'commit', { configurable: true, get() { looked = true; return commit; } });
      vi.spyOn(h.clock, 'nowSeconds').mockImplementation(() => { if (looked) inject(); return h.time; });
    }
    await expect(h.invocation().stage(h.confirmed.fact, 1)).rejects.toMatchObject({ reason: 'state-not-ready' });
    expect(injected).toBe(true); expect((await h.store.events()).filter(row => row.kind === 1059)).toEqual([]);
    expect((await h.cold()).loaded.journals[0]!.journal).toEqual(h.stored.journal);
  });

  it('rechecks actual protected roots after the envelope builder callback', async () => {
    const h = await bound(), draw = h.rng.bytes.bind(h.rng); let injected = false;
    vi.spyOn(h.rng, 'bytes').mockImplementation(size => {
      if (!injected) { injected = true; void h.keys.put(rootKeyName(h.s.fx.vaults.mum.vaultId, rootFingerprint(h.s.fx.vaults.mum.root)), new Uint8Array(32).fill(9)); }
      return draw(size);
    });
    await expect(h.invocation().stage(h.confirmed.fact, 1)).rejects.toThrow(); expect(injected).toBe(true);
    expect((await h.store.events()).filter(row => row.kind === 1059)).toEqual([]);
  });

  it('exposes actual public staging with a single outbox observation and permanently blocked unknown-wrap dispatch', async () => {
    const h = await bound(), notify = vi.fn(), off = h.core.outbox().subscribe(notify); cleanups.push(off);
    expect(await h.core.stageDeviceSetupSource(h.confirmed.fact, { maxWraps: 1 })).toMatchObject({ kind: 'staged', added: 1 });
    expect(notify).toHaveBeenCalledTimes(1);
    const outer = (await h.store.events()).find(row => row.kind === 1059)!;
    const queued = (await h.store.outbox()).find(row => row.type === 'event' && row.ref === outer.id)!;
    expect(queued.id).toBe('event:' + outer.id);
    const view = await h.core.outbox().read();
    expect(await h.core.outbox().prepare({ key: { type: 'event', ref: queued.ref }, endpoint: 'wss://relay.example',
      order: { type: 'event', ref: queued.ref, endpoint: 'wss://relay.example', createdAt: queued.createdAt } }, view.configuration.revision)).toEqual({ kind: 'blocked', reason: 'unknown-wrap-provenance' });
  });

  it('rejects malformed public options before protected work and pins busy before option getters', async () => {
    const h = await bound(), get = vi.spyOn(h.keys, 'get');
    for (const maxWraps of [0, 33, NaN, Infinity, 1.5]) expect(await h.core.stageDeviceSetupSource(h.confirmed.fact, { maxWraps })).toEqual({ kind: 'refused', reason: 'invalid-options' });
    expect(await h.core.stageDeviceSetupSource('bad')).toEqual({ kind: 'refused', reason: 'invalid-options' }); expect(get).not.toHaveBeenCalled();
    let nested: ReturnType<typeof h.core.issueDeviceSetupSource> | null = null;
    expect(await h.core.stageDeviceSetupSource(h.confirmed.fact, { get maxWraps() { nested = h.core.issueDeviceSetupSource(); return 1; } })).toMatchObject({ kind: 'staged', added: 1 });
    expect(await nested).toEqual({ kind: 'refused', reason: 'busy' });
  });

  it('keeps public cancellation, close and the actual writer behind a delayed physical protected read', async () => {
    const h = await bound(), get = h.keys.get.bind(h.keys), entered = deferred<void>(), release = deferred<void>(), controller = new AbortController();
    vi.spyOn(h.keys, 'get').mockImplementation(async name => { if (name === metaKeyName) { entered.resolve(); await release.promise; } return get(name); });
    let settled = false, closed = false, next = false;
    const stage = h.core.stageDeviceSetupSource(h.confirmed.fact, { maxWraps: 1, signal: controller.signal }).then(result => { settled = true; return result; });
    await entered.promise; controller.abort(); const close = h.core.close().then(() => { closed = true; });
    const writer = h.locks.withLock(h.writeLock, async () => { next = true; });
    try {
      await new Promise(resolve => setImmediate(resolve)); expect(settled).toBe(false); expect(closed).toBe(false); expect(next).toBe(false);
      expect(await h.core.issueDeviceSetupSource()).toEqual({ kind: 'refused', reason: 'busy' });
    } finally { release.resolve(); }
    expect(await stage).toEqual({ kind: 'refused', reason: 'closed' }); await close; await writer;
    expect((await h.store.events()).filter(row => row.kind === 1059)).toEqual([]);
  });

  it('keeps public known staged durability when caller cancellation arrives at actual native commit completion', async () => {
    const h = await bound(true), controller = new AbortController();
    h.hooks.beforeComplete = write => { if (write.events?.put?.some(row => row.kind === 1059)) controller.abort(); };
    expect(await h.core.stageDeviceSetupSource(h.confirmed.fact, { maxWraps: 1, signal: controller.signal })).toMatchObject({ kind: 'staged', added: 1 });
    expect((await h.store.events()).filter(row => row.kind === 1059)).toHaveLength(1);
  });

  it('bounds actual randomness before copying an oversized buffer with a forged own length', async () => {
    const h = await bound(), commit = vi.spyOn(h.store, 'commit'), raw = new Uint8Array(1024).fill(7);
    Object.defineProperty(raw, 'length', { get: () => 32 }); vi.spyOn(h.rng, 'bytes').mockReturnValue(raw);
    expect(await h.core.stageDeviceSetupSource(h.confirmed.fact, { maxWraps: 1 })).toEqual({ kind: 'refused', reason: 'storage-error' });
    expect(commit).not.toHaveBeenCalled(); expect(Uint8Array.prototype.every.call(raw, (value: number) => value === 0)).toBe(true);
  });

  it('copies genuine intrinsic randomness without invoking provider length/iterator/slice overrides and drains every buffer', async () => {
    const h = await bound(), draw = h.rng.bytes.bind(h.rng), buffers: Uint8Array[] = [], override = vi.fn(() => { throw Error('provider override'); });
    vi.spyOn(h.rng, 'bytes').mockImplementation(size => {
      const raw = draw(size); buffers.push(raw);
      Object.defineProperties(raw, { length: { get: override }, slice: { value: override }, [Symbol.iterator]: { value: override } }); return raw;
    });
    expect(await h.core.stageDeviceSetupSource(h.confirmed.fact, { maxWraps: 1 })).toMatchObject({ kind: 'staged', added: 1 });
    expect(override).not.toHaveBeenCalled(); expect(buffers.length).toBeGreaterThan(0);
    expect(buffers.every(raw => Uint8Array.prototype.every.call(raw, (value: number) => value === 0))).toBe(true);
  });

  it.each([
    ['new-stage', 'conflict'], ['complete-retry', 'conflict'], ['new-stage', 'barrier'], ['complete-retry', 'barrier'], ['complete-retry', 'queue'],
  ] as const)('holds late protected-provider %s/%s changes without a stale stage or retry result', async (mode, change) => {
    const h = await bound(); if (mode === 'complete-retry') await h.invocation().stage(h.confirmed.fact, 32);
    const read = h.store.readAll.bind(h.store), get = h.keys.get.bind(h.keys), commit = h.store.commit.bind(h.store);
    const conflict = h.s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(h.target.pubkey), op: 'create',
      set: { device: h.target.pubkey, label: 'Late protected conflict', platform: 'web' } });
    let reads = 0, injected = false;
    const outer = (await h.store.events()).find(row => row.kind === 1059), queue = outer ? (await h.store.outbox()).find(row => row.ref === outer.id)! : null;
    vi.spyOn(h.store, 'readAll').mockImplementation(async () => { reads++; return read(); });
    vi.spyOn(h.keys, 'get').mockImplementation(async name => {
      if (!injected && reads === (mode === 'new-stage' ? 2 : 1)) {
        injected = true;
        if (change === 'conflict') await commit({ events: { put: [{ id: conflict.id, wire: wireJson(conflict), kind: conflict.kind, author: conflict.pubkey,
          v: readFactTags(conflict)!.tierId, c: readFactTags(conflict)!.counter, authored: false, storedAt: NOW }] } });
        else if (change === 'barrier') await commit({ deleted: { put: [{ id: h.read().inventory.sourceBinding, type: 'event', author: null, c: null, at: NOW }] } });
        else await commit({ outbox: { put: [{ ...queue!, relays: { 'wss://relay.example': { state: 'ok', attempts: 1, nextAt: null } } }] } });
      }
      return get(name);
    });
    const stageCommit = vi.spyOn(h.store, 'commit');
    await expect(h.invocation().stage(h.confirmed.fact, mode === 'new-stage' ? 1 : 32)).rejects.toMatchObject({ reason: 'state-not-ready' });
    expect(injected).toBe(true); expect(stageCommit).not.toHaveBeenCalled();
  });
});



it('another source code preserves a retained bound preparation through the complete bound audit', async () => {
  const h = await bound(), known = h.confirmed.fact;
  const issued = await h.core.issueDeviceSetupSource(); expect(issued.kind).toBe('issued');
  const descriptors = await h.invocation().auditBound(); expect(descriptors.some(value => value.phase === 'bound' && value.bound)).toBe(true);
  expect(await h.core.stageDeviceSetupSource(known, { maxWraps: 1 })).toMatchObject({ kind: 'staged', fact: known, added: 1 });
  if (issued.kind === 'issued') await h.core.cancelDeviceSetupSource(issued.ceremony);
});


it('protected preparation discovery returns immutable current binding selections without writes or randomness', async () => {
  const h = await bound(true); h.time += 1; const commit = vi.spyOn(h.store, 'commit'), put = vi.spyOn(h.keys, 'put'), remove = vi.spyOn(h.keys, 'delete'), random = vi.spyOn(h.rng, 'bytes');
  const result = await h.core.inspectDeviceSetupSourcePreparations();
  expect(result).toEqual({ kind: 'preparations', items: [{ fact: h.confirmed.fact, device: h.target.pubkey }] });
  if (result.kind !== 'preparations') throw Error('expected protected selections');
  expect(Object.isFrozen(result)).toBe(true); expect(Object.isFrozen(result.items)).toBe(true); expect(Object.isFrozen(result.items[0])).toBe(true);
  expect(commit).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(random).not.toHaveBeenCalled();
});
it('a fresh source Core discovers the original bound fact after the old controller and idle lease are gone', async () => {
  const h = await bound(true), saved = { pubkey: h.device.pubkey, secretKey: h.device.secretKey.slice() };
  await h.core.close();
  const reopened = await openFathom({ store: h.store, keyStore: h.keys, locks: h.locks, device: saved, person: h.person, signer: null, rng: h.rng, clock: h.clock, outboxEndpoints: browserEndpointCodec });
  cleanups.push(async () => { await reopened.close(); saved.secretKey.fill(0); });
  expect(await reopened.inspectDeviceSetupSourcePreparations()).toEqual({ kind: 'preparations', items: [{ fact: h.confirmed.fact, device: h.target.pubkey }] });
  expect(await reopened.stageDeviceSetupSource(h.confirmed.fact, { maxWraps: 1 })).toMatchObject({ kind: 'staged', fact: h.confirmed.fact, added: 1 });
});
it('a corrupt retained preparation holds read-only discovery without cleanup or staging writes', async () => {
  const h = await bound(); await h.store.commit({ meta: { [DEVICE_SETUP_INDEX_META_NAME]: 'bad' } }); const commit = vi.spyOn(h.store, 'commit');
  expect(await h.core.inspectDeviceSetupSourcePreparations()).toMatchObject({ kind: 'refused', reason: 'storage-error' }); expect(commit).not.toHaveBeenCalled();
});
it('read-only discovery rejects clock rollback without advancing or pruning the index, while an unconfirmed code is in flight (Ruling 5)', async () => {
  const h = await bound(), second = await h.core.issueDeviceSetupSource(); expect(second.kind).toBe('issued'); h.time = NOW - 1;
  const commit = vi.spyOn(h.store, 'commit');
  expect(await h.core.inspectDeviceSetupSourcePreparations()).toEqual({ kind: 'refused', reason: 'clock-rollback' }); expect(commit).not.toHaveBeenCalled();
});
it('a confirmed set-up whose clock was corrected before its packet is read is history: the read-only discovery and the packet still answer (Ruling 5)', async () => {
  const h = await bound(false, NOW + 86400), staged = await h.invocation().stage(h.confirmed.fact, 32);
  expect(staged).toMatchObject({ kind: 'staged', pending: 0 }); h.time = NOW; const commit = vi.spyOn(h.store, 'commit');
  expect(await h.core.inspectDeviceSetupSourcePreparations()).toEqual({ kind: 'preparations', items: [{ fact: h.confirmed.fact, device: h.target.pubkey }] });
  expect(await h.core.readDeviceSetupSourcePacket(h.confirmed.fact)).toMatchObject({ kind: 'packet' }); expect(commit).not.toHaveBeenCalled();
});
it('the packet read rejects clock rollback while an unconfirmed code is in flight, and writes nothing', async () => {
  const h = await bound(), second = await h.core.issueDeviceSetupSource(); expect(second.kind).toBe('issued'); h.time = NOW - 1;
  const commit = vi.spyOn(h.store, 'commit');
  expect(await h.core.readDeviceSetupSourcePacket(h.confirmed.fact)).toEqual({ kind: 'refused', reason: 'clock-rollback' }); expect(commit).not.toHaveBeenCalled();
});
it('absent source preparations stay absent through a read-only query', async () => {
  const h = await harness(), commit = vi.spyOn(h.store, 'commit'), random = vi.spyOn(h.rng, 'bytes');
  expect(await h.core.inspectDeviceSetupSourcePreparations()).toEqual({ kind: 'preparations', items: [] }); expect(commit).not.toHaveBeenCalled(); expect(random).not.toHaveBeenCalled();
});


it('a second complete ceremony authenticates and preserves the first bound journal', async () => {
  const h = await bound(), first = h.confirmed.fact, issued = await h.core.issueDeviceSetupSource(); expect(issued.kind).toBe('issued'); if (issued.kind !== 'issued') throw Error('expected second issue');
  const target = newDeviceKey(insecureSeededRng('second-bound-target')), request = hello(h, parseDeviceSetupQr(issued.qr).code, target);
  const candidate = await h.core.acceptDeviceSetupSourceHello(request.wire); expect(candidate.kind).toBe('candidate'); if (candidate.kind !== 'candidate') throw Error('expected second candidate');
  const confirmed = await h.core.confirmDeviceSetupSource(candidate.candidate); expect(confirmed.kind).toBe('bound'); if (confirmed.kind !== 'bound') throw Error('expected second binding');
  expect(confirmed.fact).not.toBe(first); expect(await h.core.inspectDeviceSetupSourcePreparations()).toEqual({ kind: 'preparations', items: [
    { fact: first, device: h.target.pubkey }, { fact: confirmed.fact, device: target.pubkey },
  ].sort((a, b) => a.fact.localeCompare(b.fact)) });
  expect(await h.core.stageDeviceSetupSource(first, { maxWraps: 1 })).toMatchObject({ kind: 'staged', fact: first, added: 1 });
  expect(await h.core.stageDeviceSetupSource(confirmed.fact, { maxWraps: 1 })).toMatchObject({ kind: 'staged', fact: confirmed.fact, added: 1 });
});
it('a retired bound ceremony and repeated hello cannot trigger maintenance or undo its binding', async () => {
  const h = await harness(), issued = await h.core.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
  const request = hello(h, parseDeviceSetupQr(issued.qr).code), candidate = await h.core.acceptDeviceSetupSourceHello(request.wire); if (candidate.kind !== 'candidate') throw Error('fixture hello');
  const bound = await h.core.confirmDeviceSetupSource(candidate.candidate); if (bound.kind !== 'bound') throw Error('fixture binding');
  h.time += 700; const commit = vi.spyOn(h.store, 'commit');
  expect(await h.core.cancelDeviceSetupSource(issued.ceremony)).toEqual({ kind: 'ignored' });
  expect(await h.core.acceptDeviceSetupSourceHello(request.wire)).toEqual({ kind: 'ignored' }); expect(commit).not.toHaveBeenCalled();
  expect(await h.core.inspectDeviceSetupSourcePreparations()).toEqual({ kind: 'preparations', items: [{ fact: bound.fact, device: request.target.pubkey }] });
});


it('read-only preparation discovery excludes a recipient after its actual accepted removal', async () => {
  const h = await bound(true), event = h.s.fx.signAs('mum', { kind: 4469, created_at: NOW, tags: [['p', h.target.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' });
  const removed = await h.core.save({ vaultOwner: h.person, tierName: 'family', content: { type: 'device', item: deviceItemId(h.target.pubkey), op: 'edit',
    set: { removal: { by: 'identity', cut: '0', event } } } });
  expect(removed.ok).toBe(true); expect(h.core.snapshot()!.ledger.devices.get(h.target.pubkey)?.cut).toBe('0');
  const commit = vi.spyOn(h.store, 'commit'), random = vi.spyOn(h.rng, 'bytes');
  expect(await h.core.inspectDeviceSetupSourcePreparations()).toEqual({ kind: 'preparations', items: [] });
  expect(commit).not.toHaveBeenCalled(); expect(random).not.toHaveBeenCalled();
});
it('preparation query pins busy before option getters and refuses stage-only options before protected reads', async () => {
  const h = await bound(), get = vi.spyOn(h.keys, 'get');
  expect(await h.core.inspectDeviceSetupSourcePreparations({ maxWraps: 1 } as never)).toEqual({ kind: 'refused', reason: 'invalid-options' });
  expect(get).not.toHaveBeenCalled(); let nested: ReturnType<typeof h.core.issueDeviceSetupSource> | null = null;
  expect(await h.core.inspectDeviceSetupSourcePreparations({ get signal() { nested = h.core.issueDeviceSetupSource(); return undefined; } }))
    .toMatchObject({ kind: 'preparations', items: [{ fact: h.confirmed.fact }] });
  expect(await nested).toEqual({ kind: 'refused', reason: 'busy' });
});
it('preparation query cancellation and close retain the actual writer until the native protected read settles', async () => {
  const h = await bound(true), get = h.keys.get.bind(h.keys), entered = deferred<void>(), release = deferred<void>(), controller = new AbortController();
  vi.spyOn(h.keys, 'get').mockImplementation(async name => { if (name === metaKeyName) { entered.resolve(); await release.promise; } return get(name); });
  const commit = vi.spyOn(h.store, 'commit'); let settled = false, closed = false, next = false;
  const query = h.core.inspectDeviceSetupSourcePreparations({ signal: controller.signal }).then(result => { settled = true; return result; });
  await entered.promise; controller.abort(); const close = h.core.close().then(() => { closed = true; });
  const writer = h.locks.withLock(h.writeLock, async () => { next = true; });
  try {
    await new Promise(resolve => setImmediate(resolve)); expect(settled).toBe(false); expect(closed).toBe(false); expect(next).toBe(false);
    expect(await h.core.inspectDeviceSetupSourcePreparations()).toEqual({ kind: 'refused', reason: 'busy' });
  } finally { release.resolve(); }
  expect(await query).toEqual({ kind: 'refused', reason: 'closed' }); await close; await writer; expect(commit).not.toHaveBeenCalled();
});

it('preparation query refuses a stale handoff when caller listener cleanup closes the actual Core', async () => {
  const h = await bound(), signal = new AbortController().signal; let close: Promise<void> | null = null;
  vi.spyOn(signal, 'removeEventListener').mockImplementation(() => { close = h.core.close(); });
  expect(await h.core.inspectDeviceSetupSourcePreparations({ signal })).toEqual({ kind: 'refused', reason: 'closed' }); await close;
});

it.each(['source', 'recipient'] as const)('preparation discovery excludes a retained reference if its %s binding fact differs from the current binding', async changed => {
  const h = await bound(), original = epochModule.liveEpochBinding, selected = changed === 'source' ? h.device.pubkey : h.target.pubkey;
  vi.spyOn(epochModule, 'liveEpochBinding').mockImplementation((ledger, device, person) => {
    const actual = original(ledger, device, person); return device === selected && actual ? { ...actual, bindingFactId: 'ff'.repeat(32) } : actual;
  });
  const commit = vi.spyOn(h.store, 'commit');
  expect(await h.core.inspectDeviceSetupSourcePreparations()).toEqual({ kind: 'preparations', items: [] }); expect(commit).not.toHaveBeenCalled();
});


// The ceremony stages no `{ kind: "directory" }` hello (M4 task 11c): nothing published or read it since the `devices` hello went to the identity lane (11b).
// One an earlier version staged is retired, with its queue row, at the next staging on the device, whichever retained journal holds it.
import { buildDeviceSetupDirectory as legacyDirectory } from './device-setup-message';
import { outboxKeyOf } from '../store/store';
import { verifySignedEvent } from '../events/event';
import { parseWire } from '../events/wire';

/** What an earlier version left in the bound journal of `fact`: a directory hello to the managing guardian, its directory slot entry, event and queue rows. */
async function legacyHello(h: Awaited<ReturnType<typeof bound>>, fact: string): Promise<string> {
  const cold = await h.cold(true);
  const read = (stored: typeof cold.loaded.journals[number]) => captureDeviceSetupSourceBoundTranscript({ stored, device: h.device, codec: cold.codec, scope: cold.scope, check: () => {} });
  const stored = cold.loaded.journals.find(value => value.journal.role === 'source' && value.journal.proofs.some(proof => proof.slot === 'directory') && read(value).source.state.binding?.fact === fact)!;
  const transcript = read(stored), ceremony = stored.journal.ceremony, scope = new OpeningScope();
  let built: ReturnType<typeof legacyDirectory>;
  try { built = legacyDirectory({ device: h.device, recipient: h.s.fx.people.mum.pubkey, member: h.person, add: transcript.source.state.candidate!.device,
    rng: insecureSeededRng('legacy-directory-hello-' + fact), clock: h.clock, scope, check: () => {} }); } finally { scope.cancel(); }
  const previous = stored.journal.proofs.find(proof => proof.slot === 'directory')!, meta: Record<string, string | null> = {};
  for (let index = 0; index < previous.chunks; index++) meta[cold.codec.proofName(ceremony, 'source', previous, index)] = null;
  const sealed = cold.codec.sealProof(ceremony, 'source', 'directory', previous.revision,
    utf8(JSON.stringify({ v: 1, records: transcript.directory!.records, hello: { inner: built.inner.id, wire: built.wire } })));
  Object.assign(meta, sealed.meta);
  const journal = cold.codec.captureJournal(ceremony, 'source', { ...stored.journal,
    proofs: [...stored.journal.proofs.filter(proof => proof !== previous), sealed.proof].sort((a, b) => a.slot < b.slot ? -1 : 1) });
  meta[cold.codec.journalName(ceremony, 'source')] = cold.codec.sealJournal(ceremony, 'source', journal);
  const id = built.event.id;
  await h.store.commit({ events: { put: [{ id, wire: built.wire, kind: 1059, author: built.event.pubkey, v: null, c: null, authored: false, storedAt: h.time }] },
    outbox: { put: [{ id: outboxKeyOf({ type: 'event', ref: id }), type: 'event', ref: id, relays: {}, createdAt: h.time }] }, meta });
  return id;
}
const toManager = async (h: Awaited<ReturnType<typeof bound>>) => (await h.store.readAll()).events
  .filter(row => row.kind === 1059 && verifySignedEvent(parseWire(row.wire))!.tags.some(tag => tag[0] === 'p' && tag[1] === h.s.fx.people.mum.pubkey));
const helloOf = async (h: Awaited<ReturnType<typeof bound>>, fact: string) => {
  const cold = await h.cold();
  return cold.loaded.journals.map(stored => captureDeviceSetupSourceBoundTranscript({ stored, device: h.device, codec: cold.codec, scope: cold.scope, check: () => {} }))
    .find(value => value.source.state.binding?.fact === fact)!.directory!.hello;
};

describe('no directory hello (M4 task 11c)', () => {
  it('stages roots and records only: nothing addressed to the managing guardian, and pending counts no hello', async () => {
    const h = await bound(), staged = await h.invocation().stage(h.confirmed.fact, 32);
    expect(staged).toMatchObject({ kind: 'staged', pending: 0 });
    if (staged.kind !== 'staged') return;
    const rows = await h.store.readAll();
    expect(rows.events.filter(row => row.kind === 1059)).toHaveLength(staged.retained);
    expect(await toManager(h)).toEqual([]);
    expect(await helloOf(h, h.confirmed.fact)).toBeNull();
    // The packet no longer waits for a hello.
    expect(await h.core.readDeviceSetupSourcePacket(h.confirmed.fact)).toMatchObject({ kind: 'packet' });
  });

  it('a hello an earlier version staged is retired with its queue row at the next staging, and its journal no longer names it', async () => {
    const h = await bound();
    expect(await h.invocation().stage(h.confirmed.fact, 32)).toMatchObject({ kind: 'staged', pending: 0 });
    const id = await legacyHello(h, h.confirmed.fact);
    expect((await toManager(h)).map(row => row.id)).toEqual([id]);
    expect(await helloOf(h, h.confirmed.fact)).not.toBeNull();
    const commit = vi.spyOn(h.store, 'commit');
    expect(await h.invocation().stage(h.confirmed.fact, 32)).toMatchObject({ kind: 'staged', added: 0, pending: 0 });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0]![0].events!.del).toEqual([id]);
    expect(commit.mock.calls[0]![0].outbox!.del).toEqual([outboxKeyOf({ type: 'event', ref: id })]);
    const rows = await h.store.readAll();
    expect(rows.events.some(row => row.id === id)).toBe(false);
    expect(rows.outbox.some(row => row.ref === id)).toBe(false);
    expect(await helloOf(h, h.confirmed.fact)).toBeNull();
    // Done once: the next staging writes nothing, and the packet reads.
    commit.mockClear();
    expect(await h.invocation().stage(h.confirmed.fact, 32)).toMatchObject({ kind: 'staged', added: 0 });
    expect(commit).not.toHaveBeenCalled();
    expect(await h.core.readDeviceSetupSourcePacket(h.confirmed.fact)).toMatchObject({ kind: 'packet' });
  });

  it('a later ceremony\'s staging retires the hello an earlier, finished ceremony\'s journal still holds', async () => {
    const h = await bound(), first = h.confirmed.fact;
    expect(await h.core.stageDeviceSetupSource(first, { maxWraps: 32 })).toMatchObject({ kind: 'staged', pending: 0 });
    const id = await legacyHello(h, first);
    const issued = await h.core.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('expected second issue');
    const target = newDeviceKey(insecureSeededRng('legacy-second-target')), request = hello(h, parseDeviceSetupQr(issued.qr).code, target, 'legacy-second');
    const candidate = await h.core.acceptDeviceSetupSourceHello(request.wire); if (candidate.kind !== 'candidate') throw Error('expected second candidate');
    const confirmed = await h.core.confirmDeviceSetupSource(candidate.candidate); if (confirmed.kind !== 'bound') throw Error('expected second binding');
    expect(await h.core.stageDeviceSetupSource(confirmed.fact, { maxWraps: 1 })).toMatchObject({ kind: 'staged', fact: confirmed.fact, added: 1 });
    const rows = await h.store.readAll();
    expect(rows.events.some(row => row.id === id)).toBe(false);
    expect(rows.outbox.some(row => row.ref === id)).toBe(false);
    expect(await toManager(h)).toEqual([]);
    expect(await helloOf(h, first)).toBeNull();
    expect(await helloOf(h, confirmed.fact)).toBeNull();
  });
});
