import { scenario } from './scenario';
import { sealedMeta } from '../sealed-meta';
import { browserEndpointCodec } from '../../src/lib/platform/browser/sync-endpoint';
import { fromHex, utf8 } from '../../src/lib/core/bytes';
import type { VerifiedEvent } from '../../src/lib/core/events/event';
import { type DeviceKey, readFactTags } from '../../src/lib/core/events/fact-event';
import { wireJson } from '../../src/lib/core/events/wire';
import { rootKeyName, rootsIndexName, storeEpochKey } from '../../src/lib/core/keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../../src/lib/core/keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore, type KeyStore } from '../../src/lib/core/ports';
import { openFathom, type Fathom } from '../../src/lib/core/session';
import { memoryStore } from '../../src/lib/core/store/memory';
import { META, type EventRow, type Store } from '../../src/lib/core/store/store';

// Ruling 6 fixtures: two guardians, Mum's calendar audience registered before Dad joined (its frozen config omits Dad), and one event in it.

export const AUDIENCE_NOW = 1800000000, AUDIENCE_EVENT = 'e7'.repeat(16);
export const audienceRow = (event: VerifiedEvent, storedAt = AUDIENCE_NOW): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
  v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt });
export async function putKey(keys: KeyStore, name: string, bytes: Uint8Array): Promise<void> { try { await keys.put(name, bytes); } finally { bytes.fill(0); } }
export const audienceRecord = (prev: VerifiedEvent, owner: string, id: string): string => {
  const body = JSON.parse(prev.content) as { version: number; vaults: { pubkey: string; tiers: Record<string, string> }[] };
  body.version += 1; for (const vault of body.vaults) if (vault.pubkey === owner) vault.tiers[`a:${id}`] = id;
  return JSON.stringify(body);
};

/** A world whose accepted record lists Mum as the only guardian and carries Mum's audience (`a:<id>`), with a later version, signed by Dad (not the managing
 * guardian, so never on the accepted chain), that lists Dad as a guardian too. Dad's devices are bound and batched as in the standard family, so only the
 * unaccepted version could make Dad a guardian. */
export function unacceptedGuardianWorld() {
  const s = scenario({}, { audience: (prev, owner, id) => {
    const body = JSON.parse(audienceRecord(prev, owner, id)) as { guardians: { pubkey: string; name: string }[]; vaults: { pubkey: string }[]; children: { links: { guardian: string }[] }[]; devices: Record<string, string[]> };
    const dad = body.guardians.find(g => g.name === 'Dad')!.pubkey;
    body.guardians = body.guardians.filter(g => g.pubkey !== dad); body.vaults = body.vaults.filter(v => v.pubkey !== dad); delete body.devices[dad];
    for (const child of body.children) child.links = child.links.filter(link => link.guardian !== dad);
    return JSON.stringify(body);
  } });
  s.standardFamily();
  const accepted = s.fx.recordEvents.at(-1)!, withDad = JSON.parse(s.fx.recordEvents[1]!.content) as { version: number; managing: string; vaults: { pubkey: string; tiers: Record<string, string> }[] };
  withDad.version = JSON.parse(accepted.content).version + 1; withDad.managing = s.fx.people.dad.pubkey;
  for (const vault of withDad.vaults) if (vault.pubkey === s.fx.people.mum.pubkey) Object.assign(vault.tiers, { [`a:${s.fx.vaults.mum.tiers.audience}`]: s.fx.vaults.mum.tiers.audience });
  const unaccepted = s.fx.signAs('dad', { kind: 4464, created_at: accepted.created_at + 1, tags: [], content: JSON.stringify(withDad) });
  s.fx.recordEvents.push(unaccepted);
  return { s, unaccepted };
}

/** Mum's audience (Mum and Sam) has epochs e1-e3 of Mum's root, and one event Mum wrote under e1. `successor`: Mum's vault was also re-rooted, so the
 * tier also has e1 of the successor root, which is current. `laptop`: a second device of Dad's, bound by his phone and then removed by it (the removal batched). */
export function adultAudienceWorld(successor = false, laptop?: DeviceKey) {
  const s = scenario(laptop ? { laptop: { key: laptop, owner: 'dad' } } : {}, { audience: audienceRecord }); s.standardFamily();
  if (laptop) { s.bindChild('dadPhone', laptop); s.batch('dadPhone'); s.removeByDevice('dadPhone', laptop, '0'); s.batch('dadPhone'); }
  const v = s.fx.vaults.mum, tier = v.tiers.audience!, fp = rootFingerprint(v.root), mum = s.fx.people.mum.pubkey, sam = s.fx.people.sam.pubkey;
  const next = successor ? 'f3'.repeat(32) : null, nextFp = next ? rootFingerprint(next) : null;
  const epochs = [...[1, 2, 3].map(n => ({ id: epochId(n, v.root), root_fp: fp })), ...(next ? [{ id: epochId(1, next), root_fp: nextFp! }] : [])];
  s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: v.vaultId, op: 'create', set: { vault: v.vaultId,
    roots: next ? { [nextFp!]: { current: true, n: 2 } } : {}, tiers: { [tier]: { name: `a:${tier}`, members: [mum, sam].sort(), epochs } } } });
  s.fact('mumPhone', 'mum', 'audience', { type: 'cal.event', item: AUDIENCE_EVENT, op: 'create', set: { summary: 'Swimming', start: { date: '2026-11-12' }, status: 'confirmed', audience: tier } });
  s.batch('mumPhone');
  return { s, v, tier, next, epochs: epochs.map(epoch => epoch.id) };
}
export type AdultAudienceWorld = ReturnType<typeof adultAudienceWorld>;

/** What `who`'s device holds after the join: its own root (Mum also her successor) and the other guardian's `family` epoch, never the other's root. */
export async function seedAdultKeys(w: AdultAudienceWorld, who: 'mum' | 'dad', keys: KeyStore): Promise<void> {
  const own = w.s.fx.vaults[who], other = w.s.fx.vaults[who === 'mum' ? 'dad' : 'mum'];
  const roots = [own.root, ...(who === 'mum' && w.next ? [w.next] : [])];
  for (const root of roots) await putKey(keys, rootKeyName(own.vaultId, rootFingerprint(root)), fromHex(root, 32));
  await putKey(keys, rootsIndexName(own.vaultId), utf8(JSON.stringify(roots.map(rootFingerprint))));
  const epoch = epochId(1, other.root), key = tierKey(other.root, epoch, other.tiers.family!);
  try { await storeEpochKey(keys, other.tiers.family!, epoch, key); } finally { key.fill(0); }
}

export const adultDevice = (w: AdultAudienceWorld, who: 'mum' | 'dad') => w.s.fx.devices[who === 'mum' ? 'mumPhone' : 'dadPhone'];
export async function adultStoreMeta(w: AdultAudienceWorld, who: 'mum' | 'dad', keys: KeyStore, device: DeviceKey = adultDevice(w, who)): Promise<Record<string, string>> {
  const counter = Math.max(0, ...w.s.events.filter(event => event.pubkey === device.pubkey).map(event => readFactTags(event)!.counter));
  return sealedMeta(keys, { [META.anchor]: w.s.fx.people.mum.pubkey, [META.familyId]: w.s.fx.familyId, [META.records]: JSON.stringify(w.s.fx.recordEvents.map(wireJson)), [META.counter]: String(counter) });
}

/** An ordinary core session for `who`, on memory storage holding the world's events and `extra` (facts that arrived from elsewhere); the caller closes `f`
 * and `store`. */
export async function openAdult(w: AdultAudienceWorld, who: 'mum' | 'dad', extra: readonly VerifiedEvent[] = [], device: DeviceKey = adultDevice(w, who),
  seed: (keys: KeyStore) => Promise<void> = keys => seedAdultKeys(w, who, keys)): Promise<{ f: Fathom; store: Store; keys: KeyStore }> {
  const keys = memoryKeyStore(), store = memoryStore();
  await seed(keys);
  await store.commit({ events: { put: [...w.s.events, ...extra].map(event => audienceRow(event)) }, meta: await adultStoreMeta(w, who, keys, device) });
  return { f: await reopenAdult(w, who, store, keys, device), store, keys };
}

/** A new core session for `who` on storage and keys an earlier one used (a cold reopen). */
export function reopenAdult(w: AdultAudienceWorld, who: 'mum' | 'dad', store: Store, keys: KeyStore, device: DeviceKey = adultDevice(w, who)): Promise<Fathom> {
  return openFathom({ store, keyStore: keys, device, person: w.s.fx.people[who].pubkey, signer: null, locks: inProcessLocks(),
    clock: fixedClock(AUDIENCE_NOW), rng: insecureSeededRng('adult-audience-' + who), outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 });
}

export const audienceWrapsTo = async (store: Store, device: string) => (await store.events()).filter(event => event.kind === 1059
  && (JSON.parse(event.wire) as { tags: string[][] }).tags.some(tag => tag[0] === 'p' && tag[1] === device));
