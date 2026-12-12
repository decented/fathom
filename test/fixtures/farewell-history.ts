import { scenario } from './scenario';
import { sealedMeta } from '../sealed-meta';
import { browserEndpointCodec } from '../../src/lib/platform/browser/sync-endpoint';
import { fromHex } from '../../src/lib/core/bytes';
import { readFactTags } from '../../src/lib/core/events/fact-event';
import { newDeviceKey } from '../../src/lib/core/events/fact-event';
import { wireJson } from '../../src/lib/core/events/wire';
import { rootKeyName } from '../../src/lib/core/keys/keyring';
import { createMetaVault, metaKeyName } from '../../src/lib/core/keys/meta-seal';
import { rootFingerprint } from '../../src/lib/core/keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../../src/lib/core/ports';
import { openFathom } from '../../src/lib/core/session';
import { memoryStore } from '../../src/lib/core/store/memory';
import { META } from '../../src/lib/core/store/store';

/** Actual Core with signed accepted settings; old-relay lease is an explicit stand-in. No Runtime, network or phone. */
export async function farewellHistoryFixture(mode: 1 | 2 = 1, restorationTarget?: 'mumPhone' | 'dadPhone') {
  const thief = restorationTarget ? newDeviceKey(insecureSeededRng('farewell-retirement-thief')) : null;
  const thiefOwner: 'mum' | 'dad' = restorationTarget === 'dadPhone' ? 'dad' : 'mum';
  const s = scenario(thief ? { thief: { key: thief, owner: thiefOwner } } : {}); s.standardFamily();
  let targetCut: string | null = null;
  if (thief && restorationTarget) {
    s.bindChild(restorationTarget, thief);
    // Keep the thief's binding inside the target's eventual cut, so its removal
    // really applies until the owner's identity explicitly removes the thief.
    targetCut = s.closeBy(restorationTarget, restorationTarget).cut;
  }
  const records = [...s.fx.recordEvents], base = records.at(-1)!;
  const farewell = s.fx.signAs('mum', { kind: 4464, created_at: 1800000000, tags: [], content: JSON.stringify({ ...JSON.parse(base.content), version: records.length + 1, storage: mode === 1 ? { mode: 1 } : JSON.parse(base.content).storage }) });
  records.push(farewell);
  const keys = memoryKeyStore(), metadata = new Map<string, string | null>(), device = s.fx.devices.mumPhone;
  const store = memoryStore({ beforeComplete(write) {
    for (const [name, value] of Object.entries(write.meta ?? {})) if (name.startsWith('record-history:')) metadata.set(name, value);
  } });
  for (const vault of Object.values(s.fx.vaults)) await keys.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  await store.commit({ events: { put: s.events.map(event => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
    v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: 1800000000 })) },
    meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
  let active = true;
  const core = await openFathom({ store, keyStore: keys, locks: inProcessLocks(), device, person: s.fx.people.mum.pubkey,
    signer: null, rng: insecureSeededRng('farewell-proof'), clock: fixedClock(1800000000), outboxEndpoints: browserEndpointCodec,
    outboxRepairRelays: { current: () => active ? [{ record: farewell.id, relays: ['wss://relay.example'] }] : [] } });
  const vault = () => keys.get(metaKeyName).then(key => createMetaVault(key, insecureSeededRng('farewell-proof-tamper')));
  const opened = async () => {
    const v = await vault();
    try { return [...metadata].filter(([name, value]) => name.startsWith('record-history:p1:') && value !== null)
      .map(([name, value]) => ({ name, proof: JSON.parse(v.open(name, value!)) as import('../../src/lib/core/sync/record-history-evidence').RecordHistoryProof })); }
    finally { v.wipe(); }
  };
  return { s, core, store, keys, device, records, farewell, metadata, opened, vault, thief, thiefOwner, targetCut, expire() { active = false; },
    async close() { await core.close(); await store.close(); device.secretKey.fill(0); thief?.secretKey.fill(0); } };
}
