import { listDevices, scenario } from './scenario';
import { sealedMeta } from '../sealed-meta';
import { browserEndpointCodec } from '../../src/lib/platform/browser/sync-endpoint';
import { fromHex, utf8 } from '../../src/lib/core/bytes';
import { readFactTags, type DeviceKey } from '../../src/lib/core/events/fact-event';
import { openFact, sealFact } from '../../src/lib/core/events/seal';
import { wireJson } from '../../src/lib/core/events/wire';
import { epochIndexName, epochKeyName, rootKeyName } from '../../src/lib/core/keys/keyring';
import { createMetaVault, metaKeyName } from '../../src/lib/core/keys/meta-seal';
import { epochId, rootFingerprint, tierKey } from '../../src/lib/core/keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore, type Clock, type Locks } from '../../src/lib/core/ports';
import { openFathom } from '../../src/lib/core/session';
import { memoryStore } from '../../src/lib/core/store/memory';
import { META, type Store, type StoreTestHooks } from '../../src/lib/core/store/store';

/** Actual Core-created record/epoch evidence. Synthetic keys; no Root/Runtime/network. */
export async function prepareWrapOriginFixture(options: {
  count?: number; proof?: number; locks?: Locks; clock?: Clock;
  /** Synthetic loopback relay, authenticated in a genuine successor record. */
  relay?: string;
  /** More devices of Dad's that the record lists; the test binds them. */
  dadDevices?: readonly DeviceKey[];
  store?(device: DeviceKey, hooks: StoreTestHooks): Promise<Store>;
} = {}) {
  const count = options.count ?? 1, proof = options.proof ?? 1, s = scenario(), original = s.fx.sealWith;
  s.fx.sealWith = (...args) => {
    const event = original(...args);
    if (args[1] !== 'mum' || args[2] !== 'family' || args[3].type !== 'device') return event;
    const opened = openFact(event, s.fx.keyFor); if (!opened.ok) throw Error('Actual fixture binding must open');
    const v = s.fx.vaults.mum, epoch = epochId(proof, v.root), key = tierKey(v.root, epoch, v.tiers.family!);
    try { return sealFact({ key: s.fx.devices.mumPhone, tierId: v.tiers.family!, epochId: epoch, tierKey: key,
      content: opened.fact.content, counter: readFactTags(event)!.counter, createdAt: event.created_at, rng: insecureSeededRng('retained-origin-binding') }); }
    finally { key.fill(0); }
  };
  if (options.dadDevices) listDevices(s, 'dad', ...options.dadDevices);
  s.standardFamily(); s.fx.sealWith = original;
  const v = s.fx.vaults.mum, dad = s.fx.vaults.dad;
  s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '81'.repeat(16), op: 'create', set: { vault: v.vaultId, roots: {},
    tiers: { [v.tiers.family!]: { name: 'family', epochs: Array.from({ length: count }, (_, index) => ({ id: epochId(index + 1, v.root), root_fp: rootFingerprint(v.root) })) } } } });
  const device = s.fx.devices.mumPhone, keys = memoryKeyStore(), locks = options.locks ?? inProcessLocks();
  const metadata = new Map<string, string | null>();
  const hooks: StoreTestHooks = { beforeComplete(write) {
    for (const [name, value] of Object.entries(write.meta ?? {})) if (name.startsWith('record-fanout:') || name.startsWith('epoch-fanout:')) metadata.set(name, value);
  } };
  const store = options.store ? await options.store(device, hooks) : memoryStore(hooks);
  const records = options.relay === undefined ? s.fx.recordEvents : [...s.fx.recordEvents, s.fx.signAs('mum', {
    kind: 4464, created_at: 1800000000, tags: [], content: JSON.stringify({ ...JSON.parse(s.fx.recordEvent.content), version: 3,
      storage: { ...JSON.parse(s.fx.recordEvent.content).storage, relays: [options.relay] } }),
  })];
  await keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
  const recipientEpoch = epochId(1, dad.root), key = tierKey(dad.root, recipientEpoch, dad.tiers.family!);
  try { await keys.put(epochKeyName(dad.tiers.family!, recipientEpoch), key); } finally { key.fill(0); }
  await keys.put(epochIndexName(dad.tiers.family!), utf8(JSON.stringify([recipientEpoch])));
  await store.commit({ events: { put: s.events.map(event => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
    v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: 1800000000 })) },
    meta: await sealedMeta(keys, { [META.anchor]: v.owner, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
  const rng = insecureSeededRng('retained-wrap-origin'), core = await openFathom({ store, keyStore: keys, locks, device, person: v.owner,
    signer: null, rng, clock: options.clock ?? fixedClock(1800000000), outboxEndpoints: browserEndpointCodec });
  try {
    const head = core.snapshot()!.ledger.record.eventId;
    const recordStage = await core.ensureRecordFanout({ expectedRecord: head, maxWraps: 8 });
    if (recordStage.kind !== 'committed') throw Error('Actual record setup refused: ' + JSON.stringify(recordStage));
    const recordRows = (await store.events()).filter(row => row.kind === 1059), recordIds = new Set(recordRows.map(row => row.id));
    const epochStage = await core.ensureFamilyEpochFanout({ expectedRecord: head, maxWraps: 1 });
    if (epochStage.kind !== 'committed') throw Error('Actual epoch setup refused: ' + JSON.stringify(epochStage));
    const epochRow = (await store.events()).find(row => row.kind === 1059 && !recordIds.has(row.id))!;
    if (!epochRow) throw Error('Actual epoch setup did not retain wire');
    const held = async (row = epochRow) => ({ row, queue: (await store.outbox()).find(queue => queue.ref === row.id), barriers: await store.deletedRows() });
    const vault = async () => createMetaVault(await keys.get(metaKeyName), null);
    const opened = async (prefix: string) => {
      const actual = await vault();
      try { return [...metadata.keys()].filter(name => name.startsWith(prefix)).map(name => ({ name, value: JSON.parse(actual.open(name, metadata.get(name)!)) as Record<string, unknown> })); }
      finally { actual.wipe(); }
    };
    return { s, core, store, keys, locks, device, rng, metadata, head, recordRows, epochRow, recordStage, epochStage, held, vault, opened,
      async close() { await core.close(); await store.close(); device.secretKey.fill(0); } };
  } catch (error) { await core.close(); await store.close(); device.secretKey.fill(0); throw error; }
}
