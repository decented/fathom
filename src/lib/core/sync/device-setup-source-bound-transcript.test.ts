import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { fromHex, utf8 } from '../bytes';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { deviceItemId } from '../facts/fields';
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
      auditUnconfirmed: () => locked(async args => { const { withDeviceSetupSourceWork } = await import('./device-setup-source-work');
        return withDeviceSetupSourceWork(args, async () => undefined, 'explicit'); }),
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
  return { s, device, person, keys, store, hooks, core, actual, clock, locks, writeLock, invocation, cold,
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

describe('whole bound source transcript metadata integrity', () => {
  it('keeps unconfirmed-only admission closed and explicitly audits bound metadata before another ceremony', async () => {
    const h = await bound(), commit = vi.spyOn(h.store, 'commit');
    expect(await h.invocation().auditBound()).toEqual([{ phase: 'bound', bound: true }]); expect(commit).not.toHaveBeenCalled();
    await expect(h.invocation().auditUnconfirmed()).rejects.toHaveProperty('reason', 'state-not-ready'); expect(commit).not.toHaveBeenCalled();
    const issued = await h.core.issueDeviceSetupSource(); expect(issued.kind).toBe('issued');
    if (issued.kind === 'issued') await h.core.cancelDeviceSetupSource(issued.ceremony);
  });

  it('audits a genuine actual committed source binding against its own retained inventory/chain without new authority', async () => {
    const h = await bound(), result = h.read(); expect(result.source.state.phase).toBe('bound'); expect(result.inventory.roots.length).toBeGreaterThan(0);
    expect(result.directory).toBeNull(); expect(result.outerIds).toEqual([]); expect(result.deliveryChain.pin.head).toBe(result.source.state.binding!.head);
  });

  it('reowns and rehashes actual loaded inventory bytes and refuses invalid JSON/UTF8 links', async () => {
    const h = await bound(), raw = h.stored.proofs.get('inventory')!; raw[0] = raw[0]! ^ 1; expect(() => h.read()).toThrow();
  });

  it('refuses a genuinely sealed noncanonical inventory and an unknown directory DTO even with matching proof digests', async () => {
    const h = await bound(), source = h.read().source;
    for (const slot of ['inventory', 'directory'] as const) {
      const bytes = slot === 'inventory' ? utf8(' ' + new TextDecoder().decode(h.stored.proofs.get('inventory')!)) : utf8('{}');
      const revision = deviceSetupSourceDeliveryRevision(source.journal, source.state.candidate!, source.state.binding!, source.state.delivery!);
      const proof = h.cold.codec.sealProof(source.journal.ceremony, 'source', slot, revision, bytes), journal = h.cold.codec.captureJournal(source.journal.ceremony, 'source', {
        ...source.journal, proofs: [...source.journal.proofs.filter(value => value.slot !== slot), proof.proof].sort((a, b) => a.slot < b.slot ? -1 : 1) });
      const proofs = new Map(h.stored.proofs); proofs.set(slot, bytes); expect(() => h.read({ ...h.stored, journal, proofs })).toThrow();
    }
  });
});
