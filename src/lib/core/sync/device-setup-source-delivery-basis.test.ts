import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { fromHex, utf8 } from '../bytes';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { deviceItemId } from '../facts/fields';
import { removalNamedDevices } from '../bindings/signer-only';
import { wireJson } from '../events/wire';
import { acceptedKeyPrimitives, loadKeyRing, rootKeyName, rootsIndexName } from '../keys/keyring';
import * as ringModule from '../keys/keyring';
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
  return { s, device, person, seed, keys, store, hooks, core, actual, clock, locks, writeLock, invocation, cold,
    get leases() { return leases; }, coldLeases() { leases.revoke(); leases = makeLeases(); }, get time() { return time; }, set time(value: number) { time = value; } };
}


function hello(h: Awaited<ReturnType<typeof harness>>, code: string, target = newDeviceKey(insecureSeededRng('source-hello-target')), nonce = 'first') {
  const scope = new OpeningScope(); cleanups.push(() => { target.secretKey.fill(0); });
  try { return { target, ...buildDeviceSetupHello({ device: target, recipient: h.device.pubkey, code, rng: insecureSeededRng('hello-' + nonce), clock: h.clock, scope, check: () => {} }) }; }
  finally { scope.cancel(); }
}


import { captureDeviceSetupSourceBoundTranscript } from './device-setup-source-bound-transcript';
import { deviceSetupSourceDeliveryRevision } from './device-setup-source-journal';

async function bound() {
  const h = await harness(), issued = await h.core.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
  const accepted = await h.core.acceptDeviceSetupSourceHello(hello(h, parseDeviceSetupQr(issued.qr).code).wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
  const result = await h.core.confirmDeviceSetupSource(accepted.candidate); if (result.kind !== 'bound') throw Error('fixture confirm');
  const cold = await h.cold(true), stored = cold.loaded.journals[0]!;
  const read = (value = stored) => captureDeviceSetupSourceBoundTranscript({ stored: value, device: h.device, codec: cold.codec, scope: cold.scope, check: () => {} });
  return Object.assign(h, { cold, stored, read });
}


import { prepareDeviceSetupSourceDeliveryBasis } from './device-setup-source-delivery-basis';
import { buildRecordWrap, wireDigest } from './record-wrap';

describe('fresh bound source delivery basis proposal', () => {
  it('keeps exact original binding and inventory under unchanged fresh actual authority', async () => {
    const h = await bound(), commit = vi.spyOn(h.store, 'commit'), plan = await h.invocation().basis();
    expect(plan.changed).toBe(false); expect(plan.priorOuterIds).toEqual([]); expect(plan.extensions).toEqual([]);
    expect(plan.inventory.roots.every(root => root.outgoing === null)).toBe(true); expect(plan.source.state.binding!.head).toBe(plan.delivery.head);
    expect(plan.directory.records.map(row => row.record)).toEqual(plan.chain.records.map(record => record.eventId)); expect(commit).not.toHaveBeenCalled();
  });

  it('advances only an actual ordinary anchored record extension while preserving immutable confirmation head/frontier', async () => {
    const h = await bound(), initial = h.read(), previous = h.core.snapshot()!.ledger.record.eventId;
    const content = { ...JSON.parse(h.s.fx.recordEvents.at(-1)!.content), version: 3 };
    const record = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify(content) }), scope = new OpeningScope();
    let wire: string;
    try { wire = buildRecordWrap({ record, device: h.device, recipient: h.device.pubkey, rng: insecureSeededRng('bound-extension'), clock: h.clock, scope }).wire; }
    finally { scope.cancel(); }
    expect(await h.core.acceptDeviceRecordEnvelope(wire, { expectedRecord: previous })).toEqual({ kind: 'accepted', change: 'advanced', recordId: record.id });
    h.s.fx.recordEvents.push(record); h.seed.records = JSON.stringify(h.s.fx.recordEvents.map(wireJson));
    const plan = await h.invocation().basis(); expect(plan.changed).toBe(true); expect(plan.delivery.head).toBe(record.id);
    expect(plan.source.state.binding).toEqual(initial.source.state.binding); expect(plan.source.qr.head).toBe(previous);
    expect(plan.extensions).toEqual([wireJson(record)]); expect(plan.chain.wires.slice(0, initial.chain.wires.length)).toEqual(initial.chain.wires);
    expect(plan.inventory.roots.every(root => root.outgoing === null)).toBe(true); expect(plan.directory.records).toHaveLength(3);
  });

  it('refuses a missing exact recipient binding in the fresh proof even when head/root digest are unchanged', async () => {
    const h = await bound(); await expect(h.invocation().basis((selected, proof) => {
      const devices = new Map(proof.ledger.devices); devices.delete(selected.source.state.candidate!.device);
      Object.defineProperty(proof.ledger, 'devices', { value: devices });
    })).rejects.toMatchObject({ reason: 'state-not-ready' });
  });

  it('holds while a pending removal names the new device: no root goes to it (04 §6)', async () => {
    const h = await bound(), target = h.read().source.state.candidate!.device;
    const removal = await h.core.save({ vaultOwner: h.person, tierName: 'family', content: { type: 'device', item: deviceItemId(target), op: 'edit', set: { removal: { cut: '0', by: 'device' } } } });
    if (!removal.ok) throw Error('fixture removal: ' + removal.reason);
    expect(removalNamedDevices(h.core.snapshot()!.ledger).has(target)).toBe(true);
    await expect(h.invocation().basis()).rejects.toMatchObject({ reason: 'state-not-ready' });
  });

  it('holds when genuine retained delivery extensions are ahead of the actual ordinary chain', async () => {
    const h = await bound(), initial = h.read(), content = JSON.parse(h.s.fx.recordEvents.at(-1)!.content);
    const next = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...content, version: 3 }) });
    const future = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...content, version: 4 }) });
    const scope = new OpeningScope();
    try {
      const wire = buildRecordWrap({ record: next, device: h.device, recipient: h.device.pubkey, rng: insecureSeededRng('bound-before-rollback'), clock: h.clock, scope }).wire;
      expect(await h.core.acceptDeviceRecordEnvelope(wire, { expectedRecord: initial.chain.pin.head })).toEqual({ kind: 'accepted', change: 'advanced', recordId: next.id });
    } finally { scope.cancel(); }
    h.s.fx.recordEvents.push(next); h.seed.records = JSON.stringify(h.s.fx.recordEvents.map(wireJson));
    const extensions = [wireJson(next), wireJson(future)], chain = extendDeviceSetupChain(initial.chain, extensions, () => {});
    const inventory = initial.inventory, source = initial.source;
    const delivery = { head: chain.pin.head, frontier: wireDigest(JSON.stringify(['fathom-device-setup-root-frontier-v1', source.qr.familyId,
      chain.pin.head, source.journal.person, source.journal.device, inventory.sourceBinding, inventory.roots.map(root => [root.vault, root.fp])])) };
    const revision = deviceSetupSourceDeliveryRevision(source.journal, source.state.candidate!, source.state.binding!, delivery);
    const proofs = new Map(h.stored.proofs), descriptors = source.journal.proofs.filter(value => value.slot !== 'inventory');
    for (const [slot, text, rev] of [['extensions', JSON.stringify(extensions), delivery.head], ['inventory', JSON.stringify(inventory), revision]] as const) {
      const bytes = utf8(text); proofs.set(slot, bytes); cleanups.push(() => { bytes.fill(0); });
      descriptors.push(h.cold.codec.sealProof(source.journal.ceremony, 'source', slot, rev, bytes).proof);
    }
    const journal = h.cold.codec.captureJournal(source.journal.ceremony, 'source', { ...source.journal,
      proofs: descriptors.sort((a, b) => a.slot < b.slot ? -1 : 1), state: { ...source.state, delivery } });
    const retained = h.read({ ...h.stored, journal, proofs });
    expect(retained.deliveryChain.records).toHaveLength(4); expect(h.core.snapshot()!.ledger.record.eventId).toBe(next.id);
    const commit = vi.spyOn(h.store, 'commit');
    await expect(h.invocation().basis(() => retained)).rejects.toMatchObject({ reason: 'state-not-ready' });
    expect(commit).not.toHaveBeenCalled();
  });
});
