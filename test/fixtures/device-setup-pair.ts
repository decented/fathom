import { IDBFactory } from 'fake-indexeddb';
import { fakeClock, fakeSigner } from '../fake-signer';
import { sealedMeta } from '../sealed-meta';
import { scenario } from './scenario';
import { fromHex, fromUtf8, utf8 } from '../../src/lib/core/bytes';
import { readFactTags } from '../../src/lib/core/events/fact-event';
import { openFact, sealFact } from '../../src/lib/core/events/seal';
import { wireJson } from '../../src/lib/core/events/wire';
import { rootKeyName, rootsIndexName } from '../../src/lib/core/keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../../src/lib/core/keys/vault';
import { OpeningScope } from '../../src/lib/core/opening';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../../src/lib/core/ports';
import { openFathom } from '../../src/lib/core/session';
import { memoryStore } from '../../src/lib/core/store/memory';
import { META } from '../../src/lib/core/store/store';
import { memoryDeviceDb } from '../../src/lib/app/device-db-memory';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY, initializeDeviceSetupTarget, type DeviceSetupTargetPorts } from '../../src/lib/app/device-setup-target';
import { readDeviceKey } from '../../src/lib/app/key-names';
import { profileKeyStore, type ProfileKeyStore, type DeviceSetupExistingKeyStore } from '../../src/lib/platform/browser/keystore';
import { memoryGraceSlots } from '../../src/lib/platform/browser/keystore-storage';
import { checkAllowAlways } from '../../src/lib/platform/browser/signer';
import { browserEndpointCodec } from '../../src/lib/platform/browser/sync-endpoint';
import { probeDeviceSetupStore } from '../../src/lib/platform/idb/device-setup-fresh-store';
import { claimDeviceSetupTargetStore } from '../../src/lib/platform/idb/device-setup-target-store';
import { openIdbStore } from '../../src/lib/platform/idb/idb-store';

/** A fresh native target over its own database and keys: what a new device does with the source's code, without a transport. */
export function deviceSetupTargetSide(s: ReturnType<typeof scenario>, clock: ReturnType<typeof fakeClock>, locks: ReturnType<typeof inProcessLocks>, factory = new IDBFactory()) {
  const person = s.fx.people.mum.pubkey;
  const db = memoryDeviceDb(), stores = new Map<string, ProfileKeyStore & DeviceSetupExistingKeyStore>(), slots = new Map<string, string>(), grace = memoryGraceSlots();
  const strings = { get length() { return slots.size; }, key: (index: number) => [...slots.keys()][index] ?? null, getItem: (key: string) => slots.get(key) ?? null,
    setItem(key: string, value: string) { slots.set(key, value); }, removeItem(key: string) { slots.delete(key); } };
  const keyStoreFor = (profileId: string) => { let store = stores.get(profileId); if (!store) { store = profileKeyStore({ idb: factory, locks, grace, strings,
    profileId, rp: { rpId: 'fathom.test', rpName: 'Fathom' } }); stores.set(profileId, store); } return store; };
  const targetScope = new OpeningScope(), signer = Object.assign(fakeSigner({ key: s.fx.people.mum.key, clock }), { close() {} });
  const ports: DeviceSetupTargetPorts = { db, locks, clock, rng: insecureSeededRng('pair-target'), keyStoreFor, checkAllowAlways,
    pairSigner: async () => ({ signer, bunkerUri: 'bunker://' + person + '?relay=wss%3A%2F%2Frelay.primal.net' }),
    probeStore: device => probeDeviceSetupStore(factory, device),
    claimStore: (device, meta, claimed, check) => claimDeviceSetupTargetStore({ factory, device, meta, claimed, check }),
  };
  const closing: (() => void | Promise<void>)[] = [];
  return { db, ports, targetScope, keyStoreFor,
    async target(qr: string) {
      const result = await initializeDeviceSetupTarget(ports, qr, { scope: targetScope, check() {}, onUri() {} });
      if (result.kind !== 'pending' || result.store !== 'claimed' || result.hello !== 'staged') throw new Error(`fixture target initialization: ${JSON.stringify(result)}`);
      const row = (await db.profile(result.profile))!, keys = keyStoreFor(row.id); await keys.unlockGrace();
      const device = (await readDeviceKey(keys))!; closing.push(() => { device.secretKey.fill(0); });
      const bootstrap = (await keys.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY))!;
      let original: { inner: string; wire: string }; try { original = JSON.parse(fromUtf8(bootstrap)); } finally { bootstrap.fill(0); }
      const store = await openIdbStore({ factory, devicePubkey: device.pubkey }); closing.push(() => store.close());
      return { result, row, keys, device, store, original };
    },
    async closeTarget() { targetScope.cancel(); for (const done of closing.reverse()) await done(); for (const keys of stores.values()) keys.lock(); },
  };
}

/** The roots a vault moved through before the one its record names, oldest last: what a family that has removed `count` devices has. */
export const earlierRoots = (count: number): string[] => Array.from({ length: count }, (_, i) => (0x40 + i).toString(16).repeat(32));

/** The set-up facts of a family with a history: `batches` of the source device's own, each over `covers` facts (one of them the batch before), and for each earlier root a `vault.config` change that lists every root and epoch so far, sealed under the root
 * before it, so each is readable only once the one before is held. */
function setupHistory(s: ReturnType<typeof scenario>, batches: number, roots: readonly string[], covers: number): void {
  const v = s.fx.vaults.mum, tier = v.tiers.private!, listed: Record<string, object> = {}, epochs: object[] = [], rng = insecureSeededRng('setup-history');
  const every = Math.max(1, Math.floor(batches / (roots.length + 1))); let sealed = v.root;
  const change = (raw: string, first: boolean): void => {
    const fp = rootFingerprint(raw); listed[fp] = {}; epochs.push({ id: epochId(1, raw), root_fp: fp });
    const tiers = { [tier]: { name: 'private', members: [v.owner], epochs: [...epochs] } }, roots = { ...listed };
    const plain = s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '31'.repeat(16), op: first ? 'create' : 'edit', set: first ? { vault: v.vaultId, roots, tiers } : { roots, tiers } });
    const opened = openFact(plain, s.fx.keyFor); if (!opened.ok) throw Error('fixture config');
    const epoch = epochId(1, sealed), key = tierKey(sealed, epoch, tier);
    try { s.events[s.events.indexOf(plain)] = sealFact({ key: s.fx.devices.mumPhone, tierId: tier, epochId: epoch, tierKey: key, content: opened.fact.content, counter: readFactTags(plain)!.counter, createdAt: plain.created_at, rng }); }
    finally { key.fill(0); }
    sealed = raw;
  };
  for (let i = 0, next = 0; i < batches || next < roots.length; i++) {
    if (next < roots.length && i >= (next + 1) * every) { change(roots[next]!, next === 0); next++; }
    if (i < batches) { s.unheld('mumPhone', covers - 1); s.batch('mumPhone'); }
  }
}

/** Actual source session and fresh native target initialization, without a transport. */
export async function deviceSetupPairFixture(options: { entries?: number; batches?: number; covers?: number; roots?: number } = {}) {
  const s = scenario(); s.standardFamily();
  // A large family's history: entries in the source person's private tier, none of which the packet names.
  for (let i = 0; i < (options.entries ?? 0); i++) s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: i.toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-10-20', mode: 'write', text: 'An ordinary entry, about as long as a short note in the log. '.repeat(4) + i } });
  const earlier = earlierRoots(options.roots ?? 0); if (options.batches || earlier.length) setupHistory(s, options.batches ?? 0, earlier, options.covers ?? 1);
  const clock = fakeClock(1_800_000_000_000), locks = inProcessLocks(), factory = new IDBFactory();
  const sourceKeys = memoryKeyStore(), sourceStore = memoryStore(), person = s.fx.people.mum.pubkey;
  for (const vault of Object.values(s.fx.vaults)) {
    const raws = vault === s.fx.vaults.mum ? [vault.root, ...earlier] : [vault.root];
    for (const raw of raws) { const bytes = fromHex(raw, 32); try { await sourceKeys.put(rootKeyName(vault.vaultId, rootFingerprint(raw)), bytes); } finally { bytes.fill(0); } }
    const index = utf8(JSON.stringify(raws.map(rootFingerprint))); try { await sourceKeys.put(rootsIndexName(vault.vaultId), index); } finally { index.fill(0); }
  }
  await sourceStore.commit({ events: { put: s.events.map(event => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
    v: readFactTags(event)!.tierId, c: readFactTags(event)!.counter, authored: event.pubkey === s.fx.devices.mumPhone.pubkey, storedAt: clock.nowSeconds() })) },
    meta: await sealedMeta(sourceKeys, { [META.anchor]: person, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)),
      [META.counter]: String(Math.max(0, ...s.events.filter(event => event.pubkey === s.fx.devices.mumPhone.pubkey).map(event => readFactTags(event)!.counter))) }) });
  const source = await openFathom({ store: sourceStore, keyStore: sourceKeys, locks, device: s.fx.devices.mumPhone, person,
    signer: null, rng: insecureSeededRng('pair-source'), clock, outboxEndpoints: browserEndpointCodec });
  const side = deviceSetupTargetSide(s, clock, locks, factory), { db, ports, targetScope, keyStoreFor, target, closeTarget } = side;
  return { s, clock, locks, factory, source, sourceKeys, sourceStore, db, ports, targetScope, keyStoreFor,
    target,
    async close() { await closeTarget(); await source.close(); await sourceStore.close(); await db.close(); },
  };
}
